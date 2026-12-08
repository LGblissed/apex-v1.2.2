import { computeMarkouts, summarize } from '../markout.js';
import { auditAverageCostLedger, DEFAULT_TOLERANCE_USDC } from './cost-oracle.js';

const SCALE = 10n ** 18n;
const MICRO_USDC = SCALE ** 2n / 1_000_000n;
const MINUTE = 60_000;
const BUCKET = 300_000;
const ORIGINS = new Set(['archive', 'preceding page']);
const B58_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function decimal(value, label) {
  const match = typeof value === 'string' && /^(-?)(\d{1,24})(?:\.(\d{1,18}))?$/.exec(value);
  requireThat(match, 'Invalid decimal for ' + label + '.');
  const [, sign, whole, fraction = ''] = match;
  return (sign ? -1n : 1n) * (BigInt(whole) * SCALE + BigInt(fraction.padEnd(18, '0')));
}

function positive(value, label) {
  const result = decimal(value, label);
  requireThat(result > 0n, label + ' must be positive.');
  return result;
}

function epoch(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function index(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function closeEnough(actual, expected, message) {
  const error = actual - expected;
  requireThat(error >= -MICRO_USDC && error <= MICRO_USDC, message);
}

const size = value => Number(value) / Number(SCALE);
const dollars = value => Number(value) / Number(SCALE ** 2n);

function checkScope(metadata) {
  requireThat(metadata?.schema === 'markout-financial-window/1', 'Use a MARKOUT financial replay JSON.');
  const { scope, startMs, endMs, label } = metadata;
  requireThat(typeof scope?.market === 'string' && /^[a-z0-9_.-]{1,24}$/i.test(scope.market) &&
    typeof scope.account === 'string' && scope.account.length > 0 && scope.account.length <= 48 &&
    index(scope.pda) && index(scope.subaccount), 'Invalid replay account scope.');
  requireThat(epoch(startMs) && epoch(endMs) && endMs > startMs && (endMs - startMs) % BUCKET === 0 &&
    (endMs - startMs) / BUCKET <= 10_000, 'Use a nonempty window of five-minute state intervals.');
  requireThat(typeof label === 'string' && label.length > 0 && label.length <= 120, 'Invalid replay label.');
  return [scope.market, scope.account, scope.pda, scope.subaccount].join(':');
}

function parseStates(states, startMs, endMs, book) {
  requireThat(Array.isArray(states) && states.length === 1 + (endMs - startMs) / BUCKET,
    'State observations must bracket every five-minute interval.');
  return states.map((row, i) => {
    requireThat(row?.ts === startMs + i * BUCKET && row.book === book, 'State clock or book mismatch.');
    const position = decimal(row.position, 'state position');
    const virtualQuote = decimal(row.virtualQuote, 'state virtual quote');
    const mark = positive(row.mark, 'state mark');
    const unrealized = decimal(row.unrealized, 'state unrealized PnL');
    closeEnough(unrealized * SCALE, position * mark + virtualQuote * SCALE,
      'Reported unrealized PnL does not match position, mark and virtual quote.');
    return {
      ts: row.ts, position, virtualQuote, mark, unrealized,
      realized: decimal(row.realized, 'state cumulative realized PnL'),
      takerFees: decimal(row.takerFees, 'state cumulative taker fees'),
      funding: decimal(row.funding, 'state cumulative funding'),
    };
  });
}

function compareOrder(left, right) {
  for (let i = 0; i < 4; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function parseFills(fills, startMs, endMs, book) {
  requireThat(Array.isArray(fills) && fills.length > 0 && fills.length <= 25_000, 'The replay must contain captured fills.');
  const ids = new Set();
  return fills.map((row, i) => {
    const previous = fills[i - 1];
    requireThat(epoch(row?.ts) && row.ts >= startMs && row.ts < endMs && row.book === book,
      'Fill outside the replay book or half-open time window.');
    requireThat(typeof row.id === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(row.id) && !ids.has(row.id),
      'Duplicate or invalid fill identifier.');
    ids.add(row.id);
    requireThat(Array.isArray(row.order) && row.order.length === 4 && row.order.every(index) &&
      (!previous || (row.ts >= previous.ts && compareOrder(previous.order, row.order) < 0)),
      'Fills must follow their observed event order.');
    requireThat((row.liquidity === 'maker' || row.liquidity === 'taker') && ORIGINS.has(row.source),
      'Invalid fill role or provenance.');
    const before = decimal(row.before, 'fill position before');
    const after = decimal(row.after, 'fill position after');
    const delta = decimal(row.delta, 'fill base change');
    requireThat(delta !== 0n && before + delta === after, 'Fill base change disagrees with its reported positions.');
    const px = positive(row.price, 'fill price');
    const quoteBefore = decimal(row.quoteBefore, 'fill virtual quote before');
    const quoteAfter = decimal(row.quoteAfter, 'fill virtual quote after');
    const realized = decimal(row.realized, 'fill realized PnL');
    const fee = row.fee == null ? null : decimal(row.fee, 'observed fill fee');
    closeEnough((realized + quoteAfter - quoteBefore) * SCALE + delta * px, 0n,
      'Execution cash, virtual quote and realized PnL disagree for a fill.');
    return { ...row, before, after, delta, px, quoteBefore, quoteAfter, realized, fee };
  });
}

function parseFunding(events, startMs, endMs, book) {
  if (events == null) return null;
  requireThat(Array.isArray(events) && events.length <= 25_000, 'Invalid funding events.');
  return events.map((row, i) => {
    requireThat(epoch(row?.ts) && row.ts >= startMs && row.ts < endMs && row.book === book &&
      (i === 0 || row.ts > events[i - 1].ts), 'Funding clock, duplicate or book mismatch.');
    return { ts: row.ts, position: decimal(row.position, 'funded position'), payment: decimal(row.payment, 'funding payment') };
  });
}

function reconcileBuckets(states, fills, funding) {
  let fillIndex = 0;
  let fundingIndex = 0;
  let signedCash = 0n;
  let allFees = 0n;
  let totalFunding = 0n;
  let knownFeeCount = 0;
  let verifiedTakerIntervals = 0;
  for (let i = 1; i < states.length; i++) {
    const left = states[i - 1];
    const right = states[i];
    let position = left.position;
    let virtualQuote = left.virtualQuote;
    let realized = 0n;
    let takerFees = 0n;
    let bucketFunding = 0n;
    let takerFeesKnown = true;
    function consumeFunding(beforeTs) {
      while (funding && funding[fundingIndex]?.ts < beforeTs) {
        const event = funding[fundingIndex++];
        requireThat(event.position === position, 'Funding event inventory disagrees with the captured position path.');
        bucketFunding += event.payment;
      }
    }
    while (fills[fillIndex]?.ts < right.ts) {
      const fill = fills[fillIndex++];
      consumeFunding(fill.ts);
      requireThat(funding?.[fundingIndex]?.ts !== fill.ts, 'Funding and fill ordering at the same timestamp is ambiguous.');
      requireThat(fill.before === position && fill.quoteBefore === virtualQuote,
        'Adjacent fills or state boundaries disagree on position or virtual quote.');
      position = fill.after;
      virtualQuote = fill.quoteAfter;
      signedCash += fill.delta * fill.px;
      realized += fill.realized;
      if (fill.fee !== null) {
        knownFeeCount++;
        allFees += fill.fee;
        if (fill.liquidity === 'taker') takerFees += fill.fee;
      } else if (fill.liquidity === 'taker') {
        takerFeesKnown = false;
      }
    }
    consumeFunding(right.ts);
    requireThat(position === right.position && virtualQuote === right.virtualQuote &&
      realized === right.realized - left.realized, 'An interval fails position, virtual quote or realized PnL reconciliation.');
    if (takerFeesKnown) {
      requireThat(takerFees === right.takerFees - left.takerFees, 'An interval fails observed taker fee reconciliation.');
      verifiedTakerIntervals++;
    }
    if (funding !== null) {
      requireThat(bucketFunding === right.funding - left.funding, 'An interval fails funding reconciliation.');
      totalFunding += bucketFunding;
    }
  }
  requireThat(fillIndex === fills.length && (funding === null || fundingIndex === funding.length),
    'Unprocessed fills or funding events remain.');
  return {
    signedCash, fees: knownFeeCount === fills.length ? allFees : null,
    funding: funding === null ? null : totalFunding, knownFeeCount, verifiedTakerIntervals,
  };
}

function parsePrices(prices, startMs, endMs) {
  requireThat(Array.isArray(prices) && prices.length > 1 && prices.length <= 75_000, 'The replay needs time-stamped minute closes.');
  return prices.map((row, i) => {
    requireThat(epoch(row?.ts) && row.ts % MINUTE === 0 && row.ts >= startMs - MINUTE && row.ts <= endMs &&
      (i === 0 || row.ts > prices[i - 1].ts), 'Invalid minute reference availability clock.');
    return { ts: row.ts, mark: positive(row.mark, 'venue mark close'), trade: positive(row.trade, 'traded close') };
  });
}

function valuationReferences(fills, prices, first, last, gross, fillReferences) {
  const opening = first.position * (last.mark - first.mark);
  const execution = { mark: 0n, trade: 0n };
  const changes = { mark: 0n, trade: 0n };
  let at = -1;
  let complete = true;
  for (const fill of fills) {
    while (prices[at + 1]?.ts < fill.ts) at++;
    const reference = prices[at];
    if (!reference || fill.ts - reference.ts > MINUTE) {
      if (!fillReferences) return { mark: null, trade: null };
      complete = false;
      fillReferences.push(null);
      continue;
    }
    fillReferences?.push({ ts: reference.ts, ageMs: fill.ts - reference.ts, mark: size(reference.mark), trade: size(reference.trade) });
    for (const key of ['mark', 'trade']) {
      execution[key] += fill.delta * (reference[key] - fill.px);
      changes[key] += fill.delta * (last.mark - reference[key]);
    }
  }
  if (!complete) return { mark: null, trade: null };
  function describe(key) {
    closeEnough(opening + changes[key] + execution[key], gross, 'Interior benchmark attribution does not sum to gross PnL.');
    return { openingExposure: dollars(opening), positionChanges: dollars(changes[key]), execution: dollars(execution[key]) };
  }
  return { mark: describe('mark'), trade: describe('trade') };
}

function archivedMarkout(fills, prices, market, horizonMs, fillOutcomes) {
  requireThat(index(horizonMs) && horizonMs >= MINUTE && horizonMs % MINUTE === 0,
    'The replay markout horizon must use complete minute references.');
  const original = fills.filter(fill => fill.source === 'archive');
  const cohort = original.map(fill => ({
    ts: fill.ts, market, side: fill.delta > 0n ? 1 : -1,
    px: size(fill.px), qty: Math.abs(size(fill.delta)), liquidity: fill.liquidity, feeQuote: fill.fee === null ? null : size(fill.fee),
  }));
  requireThat(cohort.length > 0, 'The replay has no original markout cohort.');
  const tradeCloses = { [market]: prices.map(point => ({ ts: point.ts, px: size(point.trade) })) };
  const { rows, coverage, misses } = computeMarkouts(cohort, tradeCloses, [horizonMs], { maxGapMs: MINUTE });
  if (fillOutcomes) {
    for (const row of misses) fillOutcomes.set(original[row.i].id, { reason: row.reason });
    for (const row of rows) fillOutcomes.set(original[row.i].id, {
      refTs: row.refTs, refPrice: row.refPx, refAgeMs: row.refAgeMs,
      elapsedMs: row.refTs - row.ts, grossBps: row.grossBps, feeBps: row.feeBps,
      afterFeeBps: row.afterEntryFeeBps,
    });
  }
  const [summary] = summarize(rows);
  const feeKnown = rows.filter(row => row.feeBps !== null).length;
  const effective = rows.map(row => row.refTs-row.ts).sort((a,b)=>a-b);
  const median = effective.length ? (effective[Math.floor((effective.length-1)/2)]+effective[Math.floor(effective.length/2)])/2 : null;
  const roles = ['maker','taker'].map(role=>{const group=rows.filter(row=>row.liquidity===role);const [s]=summarize(group);return {role,attempted:cohort.filter(f=>f.liquidity===role).length,matched:group.length,feeKnown:group.filter(row=>row.feeBps!==null).length,grossBps:s?.meanGrossBps??null,afterFeeBps:s?.meanAfterEntryFeeBps??null};});
  return {
    horizonMs, effectiveHorizonMs:{min:effective[0]??null,median,max:effective.at(-1)??null},roles, matched: rows.length, count: cohort.length, feeKnown, maxReferenceAgeMs: coverage[0].maxReferenceAgeMs,
    grossBps: summary?.meanGrossBps ?? null, feeBps: summary?.meanFeeBps ?? null,
    afterFeeBps: summary?.meanAfterEntryFeeBps ?? null,
  };
}

function longestFlatGap(fills) {
  let longest = null;
  let duration = 0;
  for (let i = 1; i < fills.length; i++) {
    const left = fills[i - 1];
    const right = fills[i];
    const gap = right.ts - left.ts;
    if (left.after === 0n && right.before === 0n && gap > duration) {
      longest = { startMs: left.ts, endMs: right.ts };
      duration = gap;
    }
  }
  return longest;
}

// Cash-flow attribution across captured nonzero inventory episodes. No interior
// mark or inferred entry cost is needed: only the fixed window boundary marks.
// A flip is two legs at the same price. Fees split by absolute quantity, with
// the remainder assigned to the opening leg at the input decimal precision.
function episodeReview(states, fills, funding, totals, gross, fillEpisodes) {
  const first = states[0], last = states.at(-1);
  const episodes = [];
  let active = null, fi = 0, flatFunding = 0n;
  const start = (ts, q, openingValue, inherited) => ({ startMs: ts, endMs: null,
    side: q > 0n ? 'Long' : 'Short', inherited, openAtEnd: false,
    openingValue, cash: 0n, terminalValue: 0n, fees: 0n, funding: 0n,
    feeKnown: true, legs: 0 });
  const finish = (ts, terminalValue, openAtEnd) => {
    active.endMs = ts; active.terminalValue = terminalValue; active.openAtEnd = openAtEnd;
    episodes.push(active); active = null;
  };
  const leg = (delta, px, fee) => {
    active.cash += delta * px; active.legs++;
    if (fee === null) active.feeKnown = false; else active.fees += fee;
  };
  const consume = ts => {
    while (funding && funding[fi]?.ts < ts) {
      const f = funding[fi++];
      if (active) active.funding += f.payment; else flatFunding += f.payment;
    }
  };
  if (first.position !== 0n) active = start(first.ts, first.position, first.position * first.mark, true);
  for (const f of fills) {
    consume(f.ts);
    if (f.before === 0n) active = start(f.ts, f.after, 0n, false);
    const flip = f.before * f.after < 0n;
    fillEpisodes?.push(flip ? [episodes.length + 1, episodes.length + 2] : [episodes.length + 1]);
    if (flip) {
      const closing = -f.before;
      const closeFee = f.fee === null ? null : f.fee * closing / f.delta;
      leg(closing, f.px, closeFee); finish(f.ts, 0n, false);
      active = start(f.ts, f.after, 0n, false);
      leg(f.after, f.px, f.fee === null ? null : f.fee - closeFee);
    } else {
      leg(f.delta, f.px, f.fee);
      if (f.after === 0n) finish(f.ts, 0n, false);
    }
  }
  consume(last.ts);
  if (active) finish(last.ts, last.position * last.mark, true);
  const sumGross = episodes.reduce((s, e) => s + e.terminalValue - e.openingValue - e.cash, 0n);
  closeEnough(sumGross, gross, 'Episode gross fails window conservation.');
  const sumFees = episodes.reduce((s, e) => s + e.fees, 0n);
  const sumFunding = episodes.reduce((s, e) => s + e.funding, flatFunding);
  if (totals.fees !== null) requireThat(sumFees === totals.fees, 'Episode fee conservation failed.');
  if (funding !== null) requireThat(sumFunding === totals.funding, 'Episode funding conservation failed.');
  return {
    episodes: episodes.map((e, i) => {
      const g = e.terminalValue - e.openingValue - e.cash;
      return { index: i + 1, startMs: e.startMs, endMs: e.endMs, side: e.side,
        inherited: e.inherited, openAtEnd: e.openAtEnd, legs: e.legs, gross: dollars(g),
        fees: e.feeKnown ? size(e.fees) : null, funding: funding === null ? null : size(e.funding),
        net: e.feeKnown && funding !== null ? dollars(g + (e.funding - e.fees) * SCALE) : null };
    }),
    flatFunding: funding === null ? null : size(flatFunding),
    grossResidual: dollars(sumGross - gross),
  };
}

function feeEvidence(fills, totals) {
  const roles = {};
  for (const role of ['maker', 'taker']) {
    const subset = fills.filter(f => f.liquidity === role);
    const observed = subset.filter(f => f.fee !== null);
    roles[role] = { count: subset.length, known: observed.length,
      observedQuote: size(observed.reduce((s, f) => s + f.fee, 0n)) };
  }
  return { ...roles, takerIntervals: totals.verifiedTakerIntervals };
}

/** Reconstruct a bounded, half-open historical window from normalized observations. */
// Exact cash-flow path at observed state boundaries. Does not interpolate equity.
function snapshotPath(states, fills, funding, gross) {
  const first=states[0];let fi=0,ei=0,cash=0n,fees=0n,paid=0n,known=true,peak=0n,maxDD=0n,peakNet=0n,maxNetDD=0n;
  const path=states.map(state=>{
    while(fills[fi]?.ts<state.ts){const f=fills[fi++];cash+=f.delta*f.px;if(f.fee===null)known=false;else fees+=f.fee;}
    while(funding?.[ei]?.ts<state.ts)paid+=funding[ei++].payment;
    const g=state.position*state.mark-first.position*first.mark-cash;
    if(g>peak)peak=g;if(peak-g>maxDD)maxDD=peak-g;
    const net=known&&funding!==null?g+(paid-fees)*SCALE:null;
    if(net!==null){if(net>peakNet)peakNet=net;if(peakNet-net>maxNetDD)maxNetDD=peakNet-net;}
    return {ts:state.ts,position:size(state.position),mark:size(state.mark),gross:dollars(g),net:net===null?null:dollars(net),grossDrawdown:dollars(peak-g)};
  });
  closeEnough(states.at(-1).position*states.at(-1).mark-first.position*first.mark-cash,gross,'Snapshot cash-flow path fails terminal bridge.');
  return {path,maxGrossDrawdown:dollars(maxDD),maxNetDrawdown:known&&funding!==null?dollars(maxNetDD):null,maxObservedNotional:states.reduce((m,r)=>Math.max(m,Math.abs(dollars(r.position*r.mark))),0)};
}

export function analyzeFinancialReplay(input, { includeFillEvidence = false } = {}) {
  const book = checkScope(input);
  const { scope, startMs, endMs } = input;
  const states = parseStates(input.states, startMs, endMs, book);
  const fills = parseFills(input.fills, startMs, endMs, book);
  const funding = parseFunding(input.funding, startMs, endMs, book);
  const prices = parsePrices(input.prices, startMs, endMs);
  const totals = reconcileBuckets(states, fills, funding);
  const first = states[0];
  const last = states.at(-1);
  const realized = last.realized - first.realized;
  const unrealizedChange = last.unrealized - first.unrealized;
  const gross = (realized + unrealizedChange) * SCALE;
  closeEnough(last.position * last.mark - first.position * first.mark - totals.signedCash, gross,
    'Marked cash-flow bridge disagrees with realized and unrealized PnL.');
  const fillReferences = includeFillEvidence ? [] : null;
  const fillEpisodes = includeFillEvidence ? [] : null;
  const fillOutcomes = includeFillEvidence ? new Map() : null;
  const references = valuationReferences(fills, prices, first, last, gross, fillReferences);
  const snapshot = snapshotPath(states,fills,funding,gross);
  const costOracle = auditAverageCostLedger(fills, { toleranceUsdc: DEFAULT_TOLERANCE_USDC });
  const markedNet = totals.fees === null || totals.funding === null
    ? null : dollars(gross - (totals.fees - totals.funding) * SCALE);
  const recovered = fills.filter(fill => fill.source === 'preceding page');
  const original = fills.filter(fill => fill.source === 'archive');
  const sampleIds = new Set(Array.isArray(input.chainSampledFillIds) ? input.chainSampledFillIds : []);
  const matchedSamples = fills.filter(fill => sampleIds.has(fill.id));
  const samples = matchedSamples.length
    ? matchedSamples.slice(0, 8)
    : [recovered[0], original[0], original.length > 1 ? original.at(-1) : null].filter(Boolean);
  const markout = archivedMarkout(fills, prices, scope.market, input.markoutHorizonMs ?? MINUTE, fillOutcomes);
  const episodes = episodeReview(states, fills, funding, totals, gross, fillEpisodes);
  return {
    label: input.label, scope, startMs, endMs,
    markout,
    ledger: {
      openingPosition: size(first.position), endingPosition: size(last.position),
      openingMark: size(first.mark), terminalMark: size(last.mark),
      realized: size(realized), unrealizedChange: size(unrealizedChange), gross: dollars(gross),
      fees: totals.fees === null ? null : size(totals.fees), funding: totals.funding === null ? null : size(totals.funding),
      net: markedNet, references: { mark: references.mark, trade: references.trade },
    },
    evidence: {
      stateIntervals: states.length - 1, fundingCount: funding?.length ?? null,
      recoveredFills: recovered.length, fillCount: fills.length, knownFeeCount: totals.knownFeeCount,
      verifiedTakerIntervals: totals.verifiedTakerIntervals,
      chainSampleCount: matchedSamples.length, flatGap: longestFlatGap(fills),
    },
    episodeReview: episodes,
    feeEvidence: feeEvidence(fills, totals),
    costOracle,
    snapshotRisk: { maxGrossDrawdown:snapshot.maxGrossDrawdown, maxNetDrawdown:snapshot.maxNetDrawdown, maxObservedNotional:snapshot.maxObservedNotional },
    trajectory: snapshot.path,
    ...(includeFillEvidence ? {
      replayFills: fills.map((fill, i) => ({
        id: fill.id,
        ts: fill.ts,
        source: fill.source,
        side: fill.delta > 0n ? 'Buy' : 'Sell',
        role: fill.liquidity,
        quantity: Math.abs(size(fill.delta)),
        price: size(fill.px),
        before: size(fill.before),
        after: size(fill.after),
        fee: fill.fee === null ? null : size(fill.fee),
        episodes: fillEpisodes[i],
        priorReference: fillReferences[i],
        targetMs: fill.source === 'archive' ? fill.ts + markout.horizonMs : null,
        outcome: fillOutcomes.get(fill.id) ?? { reason: 'outsideOriginalCohort' },
        signature: B58_SIGNATURE.test(fill.signature ?? '') ? fill.signature : undefined,
        sampleClaim: sampleIds.has(fill.id),
      })),
    } : {}),
    sampleFills: samples.map(fill => ({
      ts: fill.ts, side: fill.delta > 0n ? 'Buy' : 'Sell', quantity: Math.abs(size(fill.delta)),
      price: size(fill.px), fee: fill.fee === null ? null : size(fill.fee), source: fill.source,
      signature: B58_SIGNATURE.test(fill.signature ?? '') ? fill.signature : undefined,
    })),
  };
}
