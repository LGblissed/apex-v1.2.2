// Descriptive fill markouts for linear perpetuals.
// Reference timestamps express when the price was available, e.g. a candle close.

export const DEFAULT_HORIZONS_MS = Object.freeze([1_000, 10_000, 60_000, 300_000, 900_000]);
export const DEFAULT_MAX_GAP_MS = 60_000;

export function sideSign(side) {
  if (side === 1 || side === -1) return side;
  const value = String(side).trim().toLowerCase();
  if (['buy', 'long', 'bid', 'b', '1'].includes(value)) return 1;
  if (['sell', 'short', 'ask', 's', '-1'].includes(value)) return -1;
  throw new Error(`Unknown fill side: ${side}`);
}

function positiveFinite(value) {
  return Number.isFinite(value) && value > 0;
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

// Last observation at or before the query (strictly before when inclusive is false).
function observationAt(series, ts, inclusive = true) {
  let low = 0;
  let high = series.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const point = series[mid];
    if (point.ts < ts || (inclusive && point.ts === ts)) low = mid + 1;
    else high = mid;
  }
  return series[low - 1] ?? null;
}

/** Last fresh price at or before ts, within the range of an ordered series. */
export function priceAt(series, ts, maxGapMs = DEFAULT_MAX_GAP_MS) {
  if (!series?.length || !validTimestamp(ts) || ts > series.at(-1).ts ||
      !Number.isFinite(maxGapMs) || maxGapMs < 0) return null;
  const point = observationAt(series, ts);
  return point && ts - point.ts <= maxGapMs ? point.px : null;
}

export function feeBpsOf(fill) {
  const { feeBps, feeQuote, px, qty } = fill;
  if (feeBps != null) {
    if (!Number.isFinite(feeBps)) throw new Error('Entry fee in bps must be finite');
    return feeBps;
  }
  if (feeQuote == null) return null;
  const notional = px * qty;
  const converted = (feeQuote / notional) * 10_000;
  if (!positiveFinite(notional) || !Number.isFinite(feeQuote) || !Number.isFinite(converted)) {
    throw new Error('Entry fee in quote units needs a finite amount and positive finite notional');
  }
  return converted;
}

function prepareSeries(seriesByMarket) {
  const byMarket = new Map();
  for (const [market, input] of Object.entries(seriesByMarket)) {
    if (!Array.isArray(input)) throw new Error(`Reference series for ${market} must be an array`);
    const series = input.map((point, index) => {
      if (!point || !validTimestamp(point.ts) || !positiveFinite(point.px)) {
        throw new Error(`Invalid reference point ${index + 1} for ${market}`);
      }
      return point;
    }).sort((a, b) => a.ts - b.ts);
    const observations = [];
    for (const point of series) {
      const previous = observations.at(-1);
      if (previous?.ts === point.ts) {
        // A tie has no implied sequence. Equal prices are interchangeable.
        if (previous.px !== point.px) previous.px = null;
      } else {
        observations.push({ ts: point.ts, px: point.px });
      }
    }
    byMarket.set(market, observations);
  }
  return byMarket;
}

function coverageRow(h, attempted) {
  return {
    h, attempted, matched: 0, missingMarket: 0, beforeSeries: 0, beyondSeries: 0,
    staleReference: 0, preFillReference: 0, ambiguousReference: 0,
    feeKnown: 0, decomposed: 0, maxReferenceAgeMs: null,
  };
}

/**
 * A matched outcome requires a reference in (fill time, target time], within
 * maxGapMs of the target. The data must reach the target; we do not extrapolate.
 * Attribution additionally requires a fresh reference strictly before the fill.
 * Markouts are in bps of fill price. Fees are deducted only when supplied.
 */
export function computeMarkouts(fills, seriesByMarket, horizonsMs = DEFAULT_HORIZONS_MS, opts = {}) {
  const maxGapMs = opts.maxGapMs ?? DEFAULT_MAX_GAP_MS;
  if (!Number.isFinite(maxGapMs) || maxGapMs < 0) throw new Error('Maximum reference age must be finite and nonnegative');
  if (!Array.isArray(horizonsMs) || !horizonsMs.length ||
      horizonsMs.some((h) => !Number.isSafeInteger(h) || h <= 0) ||
      new Set(horizonsMs).size !== horizonsMs.length) {
    throw new Error('Horizons must be unique positive integer milliseconds');
  }

  const byMarket = prepareSeries(seriesByMarket);
  const rows = [];
  const misses = [];
  const coverage = horizonsMs.map((h) => coverageRow(h, fills.length));
  fills.forEach((f, i) => {
    if (!f || !validTimestamp(f.ts) || typeof f.market !== 'string' || !f.market.trim() ||
        !positiveFinite(f.px) || !positiveFinite(f.qty) || !positiveFinite(f.px * f.qty)) {
      throw new Error(`Invalid fill ${i + 1}: require a timestamp, market, positive price and quantity`);
    }
    const { ts, market, px, qty } = f;
    const side = sideSign(f.side);
    const feeBps = feeBpsOf(f);
    const notional = px * qty;
    const series = byMarket.get(market);
    const entry = series?.length ? observationAt(series, ts, false) : null;
    let entryReason = null;
    if (!entry) entryReason = 'beforeSeries';
    else if (ts - entry.ts > maxGapMs) entryReason = 'staleReference';
    else if (entry.px === null) entryReason = 'ambiguousReference';
    const entryBps = entryReason === null ? (side * (entry.px - px) / px) * 10_000 : null;

    for (const count of coverage) {
      const { h } = count;
      const target = ts + h;
      if (!validTimestamp(target)) throw new Error(`Invalid target time for fill ${i + 1}`);
      let reason = null;
      let ref = null;
      if (!series?.length) reason = 'missingMarket';
      else if (target < series[0].ts) reason = 'beforeSeries';
      else if (target > series.at(-1).ts) reason = 'beyondSeries';
      else {
        ref = observationAt(series, target);
        if (ref.ts <= ts) reason = 'preFillReference';
        else if (target - ref.ts > maxGapMs) reason = 'staleReference';
        else if (ref.px === null) reason = 'ambiguousReference';
      }
      if (reason !== null) {
        count[reason]++;
        misses.push({ i, h, market, ts, reason });
        continue;
      }

      const grossBps = (side * (ref.px - px) / px) * 10_000;
      const driftBps = entryBps === null ? null : (side * (ref.px - entry.px) / px) * 10_000;
      const afterEntryFeeBps = feeBps === null ? null : grossBps - feeBps;
      if ([grossBps, entryBps, driftBps, afterEntryFeeBps].some((v) => v !== null && !Number.isFinite(v))) {
        throw new Error(`Markout outside supported numeric range for fill ${i + 1}`);
      }
      const refAgeMs = target - ref.ts;
      count.matched++;
      if (feeBps !== null) count.feeKnown++;
      if (entryBps !== null) count.decomposed++;
      count.maxReferenceAgeMs = Math.max(count.maxReferenceAgeMs ?? 0, refAgeMs);
      rows.push({
        i, h, market, liquidity: f.liquidity ?? 'unknown', ts, side, notional,
        feeBps, grossBps, afterEntryFeeBps, entryBps, driftBps,
        refTs: ref.ts, refPx: ref.px, refAgeMs,
        entryRefTs: entryBps === null ? null : entry.ts,
        entryRefPx: entryBps === null ? null : entry.px,
        entryRefAgeMs: entryBps === null ? null : ts - entry.ts,
        entryReason,
      });
    }
  });
  return { rows, dropped: misses.length, coverage, misses };
}

function weightedMean(rows, key, weight) {
  if (!rows.length) return null;
  // Normalize weights by the maximum to keep sums within range for large notionals.
  const maxWeight = weight === 'equal' ? 1 : rows.reduce((max, row) => Math.max(max, row.notional), 0);
  let totalWeight = 0;
  let sum = 0;
  for (const row of rows) {
    const w = weight === 'equal' ? 1 : row.notional / maxWeight;
    totalWeight += w;
    sum += w * key(row);
  }
  const result = sum / totalWeight;
  if (!Number.isFinite(result)) throw new Error('Summary outside supported numeric range');
  return result;
}

/** Descriptive means only; fee and attribution columns use their own known subsets. */
export function summarize(rows, { weight = 'notional' } = {}) {
  if (weight !== 'notional' && weight !== 'equal') throw new Error('Unknown summary weight');
  const byHorizon = new Map();
  for (const row of rows) {
    if (!byHorizon.has(row.h)) byHorizon.set(row.h, []);
    byHorizon.get(row.h).push(row);
  }
  return [...byHorizon.entries()].sort((a, b) => a[0] - b[0]).map(([h, rs]) => {
    const feeRows = rs.filter((r) => r.feeBps !== null);
    const attributedRows = rs.filter((r) => r.entryBps !== null);
    return {
      h, n: rs.length, feeKnown: feeRows.length, decomposed: attributedRows.length,
      meanGrossBps: weightedMean(rs, (r) => r.grossBps, weight),
      meanGrossWithFeeBps: weightedMean(feeRows, (r) => r.grossBps, weight),
      meanAfterEntryFeeBps: weightedMean(feeRows, (r) => r.afterEntryFeeBps, weight),
      meanFeeBps: weightedMean(feeRows, (r) => r.feeBps, weight),
      meanGrossWithEntryBps: weightedMean(attributedRows, (r) => r.grossBps, weight),
      meanEntryBps: weightedMean(attributedRows, (r) => r.entryBps, weight),
      meanDriftBps: weightedMean(attributedRows, (r) => r.driftBps, weight),
      hitRate: weightedMean(rs, (r) => Number(r.grossBps > 0), weight),
      meanReferenceAgeMs: weightedMean(rs, (r) => r.refAgeMs, weight),
    };
  });
}

export function summarizeBy(rows, key, opts = {}) {
  const groups = new Map();
  for (const row of rows) {
    const value = row[key];
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(row);
  }
  return Object.fromEntries([...groups].map(([value, rs]) => [value, summarize(rs, opts)]));
}

/** Keep only fills matched at every selected horizon so changes use the same cohort. */
export function pairedRows(rows, horizonsMs) {
  const horizons = new Set(horizonsMs);
  const selected = rows.filter((row) => horizons.has(row.h));
  const matchesByFill = new Map();
  for (const row of selected) {
    if (!matchesByFill.has(row.i)) matchesByFill.set(row.i, new Set());
    matchesByFill.get(row.i).add(row.h);
  }
  return selected.filter((row) => matchesByFill.get(row.i).size === horizons.size);
}

// Seeded simulated fills for demos and regression checks.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function synthetic({
  seed = 42, seconds = 6 * 3600, startPx = 150, volBpsPerSec = 2.5, nFills = 2000,
  skill = 0.5, skillHorizonMs = 60_000, makerShare = 0, adverse = 0.5, adverseHorizonMs = 10_000,
  spreadBps = 0, takerFeeBps = 0, makerFeeBps = 0, market = 'SOL-PERP', t0 = 1_765_000_000_000,
} = {}) {
  const random = mulberry32(seed);
  const gaussian = () => {
    let u = random();
    while (u === 0) u = random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
  };
  const lastFillSecond = seconds - Math.ceil(Math.max(skillHorizonMs, adverseHorizonMs, 900_000) / 1000);
  if (!Number.isSafeInteger(seconds) || lastFillSecond < 1) throw new Error('Simulation duration must cover the longest horizon');
  const series = [];
  let px = startPx;
  for (let k = 0; k <= seconds; k++) {
    series.push({ ts: t0 + k * 1000, px });
    px *= Math.exp((volBpsPerSec / 10_000) * gaussian());
  }
  const fills = [];
  for (let j = 0; j < nFills; j++) {
    const k = 1 + Math.floor(random() * lastFillSecond);
    const { ts, px: mid } = series[k];
    const maker = random() < makerShare;
    const future = priceAt(series, ts + (maker ? adverseHorizonMs : skillHorizonMs));
    const up = future > mid ? 1 : -1;
    const followsMove = random() < (maker ? 1 - adverse : skill);
    const side = followsMove ? up : -up;
    const halfSpread = spreadBps / 20_000;
    const fillPx = maker ? mid * (1 - side * halfSpread) : mid * (1 + side * halfSpread);
    fills.push({
      ts, market, side, px: fillPx, qty: 1 + Math.floor(random() * 10),
      feeBps: maker ? makerFeeBps : takerFeeBps, liquidity: maker ? 'maker' : 'taker',
    });
  }
  fills.sort((a, b) => a.ts - b.ts);
  return { series: { [market]: series }, fills };
}
