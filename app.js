import { computeMarkouts, summarize, pairedRows, synthetic, feeBpsOf, sideSign, DEFAULT_HORIZONS_MS } from './markout.js';
import { fillsFromCSV, seriesFromCSV, isPhoenixTradeCSV, fetchPhoenixReference } from './adapters/sources.js';
import { compareHorizonOutcomes, boundedMarkout } from './adapters/horizon-review.js';
import { compareReferences } from './adapters/reference-review.js';
import { reviewInventory, scopeInventoryFills } from './adapters/inventory-review.js';
import { analyzeFinancialReplay } from './adapters/financial-window.js';
import { makeReplayBundle, readReplayInput, redactedReplaySummary, resolveReplayView } from './adapters/evidence-replay.js';
import { evaluateRisk, parseRiskCSV, generatedRiskSeries, thresholdCoherence, RISK_MODELS } from './adapters/predictive-review.js';
import { evaluateMultiScale } from './adapters/multiscale-risk.js';
import { compareOnCommonIssues } from './adapters/risk-compare.js';
import { evaluateRegimeLens, regimeSensitivity, regimeLensCSV, describeContrast, REGIME_TARGET } from './adapters/regime-markout.js';
import { generatedRegimeExample } from './samples/regime-example.js';
import { generatedFinancialReplay } from './samples/financial-example.js';

const $ = (id) => document.getElementById(id);
const sourceButtons = [...document.querySelectorAll('[data-source]')];
const count = new Intl.NumberFormat('en-US');
const share = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
const quoteFormat = new Intl.NumberFormat('en-US', { signDisplay: 'exceptZero', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const maxFileBytes = 5 * 1024 * 1024;
const maxFills = 25_000;
const fillPageSize = 100;
const phoenixHorizons = [60_000, 300_000, 900_000];
const roles = { all: 'All fills', maker: 'Maker', taker: 'Taker', unknown: 'Unknown role' };
const tradeTypes = { limit: 'Limit', market: 'Market order', liquidation: 'Liquidation', adl: 'Auto-deleveraging', take_profit_stop_loss: 'Take profit / stop loss' };
const missLabels = {
  missingMarket: 'no market reference', beforeSeries: 'before start of reference',
  beyondSeries: 'beyond reference range', staleReference: 'stale reference',
  preFillReference: 'no post-fill reference', ambiguousReference: 'conflicting reference prices',
};
const simulationCases = {
  timing: { label: 'Favourable timing', options: { seed: 2, nFills: 4_000, skill: .65, skillHorizonMs: 60_000, takerFeeBps: 1, spreadBps: 1 } },
  maker: { label: 'Maker adverse selection', options: { seed: 6, nFills: 3_000, makerShare: .6, adverse: .68, adverseHorizonMs: 10_000, makerFeeBps: -.5, takerFeeBps: 2.5 } },
  random: { label: 'Random fill direction', options: { seed: 20, nFills: 400, skill: .5 } },
  gap: { label: 'Incomplete price history', trimPoints: 2_700, options: { seed: 2, nFills: 2_000, skill: .65, skillHorizonMs: 60_000, takerFeeBps: 1 } },
};

let dataset;
let request;
let review;
let fillPage = 0;
let fillSelection = '';
let positionScopes;
let historicalCase;
let currentReplaySource;
let replaySelection;
let currentCasePrices;
let riskReview;
const caseNumberFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ledgerNumberFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 6, maximumFractionDigits: 6 });
const chartNumberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const caseDateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

function horizonLabel(ms) {
  return ms < 60_000 ? `${ms / 1_000}s` : `${ms / 60_000}m`;
}

function signed(value) {
  return Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}` : '—';
}

function measure(value) {
  return Number.isFinite(value) ? `${signed(value)} bps` : '—';
}

function notionalShare(value) {
  return Number.isFinite(value) ? share.format(value) : '—';
}

function fillCount(value) {
  return `${count.format(value)} ${value === 1 ? 'fill' : 'fills'}`;
}

function quoteChange(value) {
  return Number.isFinite(value) ? quoteFormat.format(value) : '—';
}

function price(value) {
  return Number.isFinite(value) ? value.toLocaleString('en-US', { maximumSignificantDigits: 10 }) : '—';
}

function time(ts) {
  return Number.isFinite(ts) ? new Date(ts).toISOString().replace('T', ' ').replace('Z', ' UTC') : '—';
}

function shortTime(ts) {
  return new Date(ts).toISOString().slice(5, 23).replace('T', ' ');
}

function age(ms) {
  return Number.isFinite(ms) ? `${(ms / 1_000).toLocaleString('en-US', { maximumFractionDigits: 3 })} s` : '—';
}

function sign(value) {
  return value > 0 ? 'positive' : value < 0 ? 'negative' : '';
}

function tradeSide(fill) {
  return sideSign(fill.side) > 0 ? 'buy' : 'sell';
}

function metric(id, value, unit) {
  const element = $(id);
  const amount = Number.isFinite(value) ? unit === '%' ? Math.round(value) : signed(value) : '—';
  element.replaceChildren(String(amount));
  element.dataset.sign = unit === 'bps' ? sign(value) : '';
  if (Number.isFinite(value)) {
    const suffix = document.createElement('small');
    suffix.textContent = unit === '%' ? '%' : ` ${unit}`;
    element.append(suffix);
  }
}

function choices(element, entries, selected) {
  element.replaceChildren(...entries.map(([value, label]) => new Option(label, value, false, String(value) === String(selected))));
  element.disabled = entries.length <= 1;
}

function definitionList(element, values) {
  element.replaceChildren(...values.map(([name, value]) => {
    const group = document.createElement('div');
    const term = document.createElement('dt');
    const definition = document.createElement('dd');
    term.textContent = name;
    definition.textContent = value;
    group.append(term, definition);
    return group;
  }));
}

function addCells(row, cells) {
  for (const [text, value] of cells) {
    const cell = document.createElement('td');
    cell.textContent = text;
    cell.dataset.sign = sign(value);
    row.append(cell);
  }
}

function setStatus(status = '', error = '') {
  $('status').textContent = status;
  $('error').textContent = error;
  $('error').hidden = !error;
}

function selectSource(source) {
  request?.abort();
  $('results').hidden = true;
  $('risk-results').hidden = true;
  $('case-results').hidden = source !== 'case' || !historicalCase;
  setStatus();
  for (const button of sourceButtons) {
    const active = button.dataset.source === source;
    button.setAttribute('aria-pressed', active);
    $(`${button.dataset.source}-form`).hidden = !active;
  }
  if (!$('case-results').hidden) drawCaseTrajectory();
}

async function load(producer, pending, present = showDataset) {
  request?.abort();
  const current = new AbortController();
  request = current;
  setStatus(pending);
  const timeout = setTimeout(() => {
    if (request === current) {
      request = undefined;
      setStatus('', 'The data request timed out. Try again or use a reference CSV.');
      current.abort();
    }
  }, 25_000);
  try {
    const data = await producer(current.signal);
    if (!current.signal.aborted) present(data);
  } catch (error) {
    if (!current.signal.aborted) {
      setStatus('', error?.message || 'Unable to load the dataset.');
    }
  } finally {
    clearTimeout(timeout);
    if (request === current) request = undefined;
  }
}

function caseNumber(value, format = caseNumberFormat) {
  if (!Number.isFinite(value)) return 'Unavailable';
  const prefix = value > 0 ? '+' : value < 0 ? '−' : '';
  return `${prefix}${format.format(Math.abs(value))}`;
}

function caseMetric(id, value, unit) {
  const element = $(id);
  const suffix = document.createElement('small');
  suffix.textContent = Number.isFinite(value) ? ` ${unit}` : '';
  element.replaceChildren(caseNumber(value), suffix);
  element.dataset.sign = sign(value);
}

function shortDate(ts) {
  return caseDateFormat.format(ts);
}

function downloadJSON(filename, data, indent = 2) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, indent)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function showHistoricalCase({ source, frozen = false, generated = false, view, digestVerified = false }) {
  const reviewed = analyzeFinancialReplay(source, { includeFillEvidence: true });
  const { scope, startMs, endMs, markout, ledger, evidence, trajectory, replayFills } = reviewed;
  const initial = resolveReplayView(view, reviewed);
  historicalCase = { ...reviewed, generated, frozen, digestVerified };
  currentReplaySource = source;
  currentCasePrices = {points:source.prices.map(p=>({ts:p.ts,px:Number(p.trade)})),label:generated?'Generated window trade closes':'Supplied window trade closes (historical; unverified availability)'};
  const matchesTutorial = !generated && scope.account === generatedFinancialReplay.scope.account &&
    JSON.stringify(source) === JSON.stringify(generatedFinancialReplay);
  $('case-source').textContent = generated ? `GENERATED CASE / ${scope.market}`
    : frozen ? `FROZEN REPLAY / PHOENIX ${scope.market}`
    : `UPLOADED LOCAL CASE / ${scope.market}${matchesTutorial ? ' · MATCHES GENERATED TUTORIAL' : ''}`;
  $('case-title').textContent = markout.afterFeeBps < 0 && ledger.net > 0
    ? 'Adverse markout, positive window PnL' : 'Execution and marked change';
  $('case-account').textContent = `${generated ? 'Synthetic account' : 'Declared account'} · PDA ${scope.pda} · Subaccount ${scope.subaccount}`;
  const withFees = markout.afterFeeBps !== null;
  $('case-fill-label').textContent = withFees ? 'Markout after entry fees' : 'Gross markout';
  $('case-window-label').textContent = ledger.net === null ? 'Gross marked change' : 'Net marked change';
  caseMetric('case-fill-value', withFees ? markout.afterFeeBps : markout.grossBps, 'bps');
  caseMetric('case-window-value', ledger.net ?? ledger.gross, 'USDC');
  const markoutFees = withFees ? ` · ${count.format(markout.feeKnown)} with fees` : '';
  $('case-fill-scope').textContent = `${markout.horizonMs / 1_000}s target · ${count.format(markout.matched)} / ${count.format(markout.count)} matched${markoutFees} · Notional-weighted trade closes`;
  const netScope = ledger.net === null ? 'Net unavailable: incomplete fees or funding' : 'After supplied fees and matched funding';
  $('case-window-scope').textContent = `${count.format(evidence.fillCount)} fills · ${netScope}`;
  const clock=markout.effectiveHorizonMs;
  $('case-clock').textContent=clock.median===null?'No matched outcomes.':`Target ${markout.horizonMs/1000}s; elapsed time from fill to reference: min ${clock.min/1000}s, median ${clock.median/1000}s, max ${clock.max/1000}s. Maximum reference age ${markout.maxReferenceAgeMs/1000}s. Not an executable exit.`;
  $('case-role-rows').replaceChildren(...markout.roles.map(r=>{const tr=document.createElement('tr');addCells(tr,[[r.role,null],[`${r.matched} / ${r.attempted}`,null],[r.feeKnown,null],[caseNumber(r.grossBps),r.grossBps],[caseNumber(r.afterFeeBps),r.afterFeeBps]]);return tr;}));
  for (const [id, value] of [['case-drawdown', reviewed.snapshotRisk.maxGrossDrawdown], ['case-net-drawdown', reviewed.snapshotRisk.maxNetDrawdown], ['case-peak-exposure', reviewed.snapshotRisk.maxObservedNotional]]) {
    $(id).textContent = value === null ? 'Unavailable' : `${caseNumberFormat.format(value)} USDC`;
  }
  const { episodes } = reviewed.episodeReview;
  const episodeReading = episodes.length === 2 && evidence.flatGap && ledger.net !== null && episodes.every(e => e.net !== null)
    ? `The first ${episodes[0].side.toLowerCase()} contributed ${caseNumber(episodes[0].net)} USDC through its close. After a flat period, the second ${episodes[1].side.toLowerCase()} contributed ${caseNumber(episodes[1].net)} USDC${episodes[1].openAtEnd ? ' by the window cutoff and remained open' : ' through its close'}.`
    : 'The window combines captured exposure, changes in position, execution and any available costs.';
  $('case-reading').textContent = episodeReading;
  $('case-verdict-limit').textContent = 'Markout measures price movement after the selected fills. The marked window values the entire captured position path.';
  $('case-ledger-scope').textContent = `${time(startMs)} inclusive to ${time(endMs)} exclusive`;
  const markLabel = generated ? 'Generated mark' : frozen ? 'Venue mark' : 'Supplied mark';
  const tradeLabel = generated ? 'Generated trade close' : 'Trade close';
  choices($('case-reference'), [['mark', markLabel], ['trade', tradeLabel]], initial.reference);
  $('case-reference').disabled = !ledger.references.mark || !ledger.references.trade;
  renderCaseLedger();
  renderEpisodes();
  renderClaims();

  $('case-evidence-scope').textContent = generated ? 'Generated inputs for a reproducible accounting example.'
    : 'Accounting checks on the supplied data.';
  const fundingCoverage = evidence.fundingCount === null ? 'Funding coverage unavailable' : `${count.format(evidence.fundingCount)} funding events reconcile with the snapshots`;
  const stateCoverage = 'supplied five-minute intervals pass the state and flow checks';
  const chainCoverage = 'sample IDs present in the file. Receipts are unqueried here';
  const flatInterval = evidence.flatGap ? [[
    'Flat position interval', `${time(evidence.flatGap.startMs)} to ${time(evidence.flatGap.endMs)} in the captured fill path.`,
  ]] : [];
  definitionList($('case-evidence'), [
    [generated ? 'Generated opening and closing positions' : 'Opening and closing snapshots', `${caseNumber(ledger.openingPosition)} ${scope.market} at ${time(startMs)} · ${caseNumber(ledger.endingPosition)} ${scope.market} at ${time(endMs)}`],
    ...flatInterval,
    ...(generated ? [
      ['Generated state checks', `${count.format(evidence.stateIntervals)} five-minute intervals pass accounting checks.`],
      ['Phoenix average-cost check', costOracleLine(historicalCase.costOracle)],
      ['Generated fee and funding', `${count.format(evidence.knownFeeCount)} fill fee(s) and ${count.format(evidence.fundingCount)} funding event(s).`],
    ] : [
      ['Recovered boundary fills', `${count.format(evidence.recoveredFills)} fills supplement the original page for the financial window.`],
      ['State reconciliation', `${count.format(evidence.stateIntervals)} ${stateCoverage}.`],
      ['Phoenix average-cost check', costOracleLine(historicalCase.costOracle)],
      ['Fee and funding coverage', `${count.format(evidence.knownFeeCount)} / ${count.format(evidence.fillCount)} fill fees observed · ${fundingCoverage}.`],
      ['Provided transaction samples', `${count.format(evidence.chainSampleCount)} ${chainCoverage}.`],
    ]),
    ['Bundle integrity', digestVerified ? 'SHA-256 matched this payload and view.' : 'Opened directly as a replay input. No bundle hash was supplied.'],
  ]);
  $('case-limits').textContent = generated ? 'The example uses a synthetic price and position path.'
    : 'Offsetting omitted fills can evade balance checks. The opening exposure figure is an accounting term priced across the window.';
  $('case-export').textContent = generated ? 'Export evidence and review' : 'Export redacted method summary';
  $('case-export-note').textContent = generated ? 'The generated report contains synthetic values and timing.'
    : 'The summary omits private results. The local bundle contains the supplied case, including any identifiers, plus your selected view.';
  $('case-fill-index').max = replayFills.length;
  const cursor = $('case-cursor');
  $('case-trajectory-title').textContent = `${scope.market} price and position`;
  $('case-price-title').textContent = markLabel;
  $('case-price-chart').setAttribute('aria-label', `${markLabel} across the window`);
  $('case-price-unit').textContent = `USDC per ${scope.market}`;
  $('case-position-unit').textContent = scope.market;
  cursor.max = Math.max(0, trajectory.length - 1);
  $('case-trajectory').hidden = trajectory.length < 2;
  $('case-results').hidden = false;
  setStatus();
  setReplaySelection(initial.kind, initial.index);
}

function renderEpisodes() {
  const { episodeReview: review, ledger } = historicalCase;
  const episodes = review.episodes;
  const useNet = ledger.net !== null;
  const scale = episodes.reduce((m,e) => Math.max(m, Math.abs(useNet ? e.net : e.gross)), 1e-12);
  const visual = $('episode-visual');
  // Keep the visual bounded for imported high-turnover books. Full report in export.
  const shown = episodes.slice(0, 12);
  visual.replaceChildren(...shown.map(e => {
    const card = document.createElement('div'); card.className = 'episode-item';
    const title = document.createElement('div'); title.className = 'episode-label';
    title.textContent = `#${e.index} ${e.side} · ${e.inherited ? 'Carried in' : 'Opened in window'} · ${e.openAtEnd ? 'Still open' : 'Closed'}`;
    const value = useNet ? e.net : e.gross;
    const amount = document.createElement('strong'); amount.textContent = `${caseNumber(value)} USDC ${useNet ? 'net' : 'gross'}`; amount.dataset.sign = sign(value);
    const track = document.createElement('div'); track.className = 'episode-track';
    const bar = document.createElement('span'); bar.className = 'episode-bar'; bar.dataset.sign = sign(value); bar.style.width = `${Math.abs(value) / scale * 50}%`; track.append(bar);
    card.append(title, amount, track); return card;
  }));
  $('episode-rows').replaceChildren(...episodes.slice(0, 200).map(e => {
    const row = document.createElement('tr'); const h = document.createElement('th'); h.scope = 'row';
    h.textContent = `#${e.index} ${e.side} | ${time(e.startMs)} → ${time(e.endMs)}`;
    row.append(h); addCells(row, [e.gross, e.fees === null ? null : -e.fees, e.funding, e.net].map(x => [caseNumber(x), x])); return row;
  }));
  $('episode-check').textContent = `${episodes.length} captured episode(s) · Gross reconciliation residual: ${caseNumber(review.grossResidual, ledgerNumberFormat)} USDC (≤ 0.000001 tolerance). ${review.flatFunding === null ? 'Funding unavailable.' : `Funding while flat: ${caseNumber(review.flatFunding)} USDC (separate from episodes).`} Fees on flips are allocated by quantity. ${episodes.length > 12 ? 'Chart shows first 12; ' : ''}${episodes.length > 200 ? 'table first 200; ' : ''}Export includes every episode. Inherited and still-open episodes are window contributions, not lifetime returns.`;
}
function costOracleLine(oracle) {
  if (!oracle) return 'Not computed.';
  const kinds = `${count.format(oracle.totalFills)} fills: ${oracle.counts.expand} expand, ${oracle.counts.reduce} reduce, ${oracle.counts.close} close, ${oracle.counts.flip} flip`;
  if (oracle.certified) return `Compatible within ${oracle.toleranceUsdc} USDC (${kinds}; largest residual ${oracle.maxRealizedErrorUsdc.toExponential(1)} USDC). Checks the supplied fields only, not their source or completeness.`;
  const first = oracle.firstViolations[0];
  return `Differs: ${count.format(oracle.violations)} of ${count.format(oracle.totalFills)} fills fall outside ${oracle.toleranceUsdc} USDC${first ? `; first at fill ${first.index + 1} (${first.category.replace('_', ' ')})` : ''}.`;
}
function currentClaims() {
  const { ledger, evidence, feeEvidence: f, costOracle, generated, frozen, digestVerified } = historicalCase;
  const mode = generated ? 'Constructed inputs' : frozen ? 'Archived case' : 'Supplied input';
  return [
    ['Gross window', 'Reconciled', `${evidence.stateIntervals} intervals; position, virtual quote, realized and marked bridge. ${mode}.`],
    ['Taker fees', f.takerIntervals === evidence.stateIntervals ? 'Counter-matched' : 'Partial', `${f.taker.known}/${f.taker.count} fees supplied; ${f.takerIntervals}/${evidence.stateIntervals} intervals counter-matched.`],
    ['Maker fees', f.maker.count === 0 ? 'Not applicable' : 'Known subtotal', `${f.maker.known}/${f.maker.count} fees supplied; ${caseNumber(f.maker.observedQuote)} USDC observed. No maker-fee counter exists in this schema, so this is what was supplied, not a reconciled total.`],
    ['Cost allocation', costOracle?.certified ? 'Average-cost consistent' : 'Differs', `${costOracleLine(costOracle)} The cash identity alone cannot tell average cost from FIFO; this is a separate check.`],
    ['Funding', ledger.funding === null ? 'Unavailable' : 'Reconciled', ledger.funding === null ? 'No funding event series.' : `${evidence.fundingCount} events matched to position and state counters.`],
    ['Net window', ledger.net === null ? 'Unavailable' : 'Conditional', 'Gross less supplied fill fees plus reconciled funding; not authenticated equity or account return.'],
    ['Payload integrity', digestVerified ? 'Hash matched' : 'Direct input', 'SHA-256 checks the supplied bundle payload and view. Account ownership and venue authenticity require separate evidence.'],
    ['Solana receipts', 'Unqueried', `${evidence.chainSampleCount} matching sample IDs are declared in the input. The browser has evaluated no receipts.`],
    ['Completeness', 'Unestablished', 'Offsetting omitted fills can escape interval reconciliation.'],
  ];
}

function renderClaims() {
  $('claim-matrix').replaceChildren(...currentClaims().map(([name, status, detail]) => {
    const item = document.createElement('div'); const a = document.createElement('strong'); a.textContent = name;
    const b = document.createElement('span'); b.className = 'claim-status'; b.textContent = status;
    const c = document.createElement('p'); c.textContent = detail; item.append(a,b,c); return item;
  }));
}
$('case-export').addEventListener('click', () => {
  if (!historicalCase) return;
  const view = { ...replaySelection, reference: $('case-reference').value };
  if (!historicalCase.generated) {
    downloadJSON('markout-redacted-summary.json', redactedReplaySummary(historicalCase, view));
    return;
  }
  const { sampleFills, ...report } = historicalCase;
  downloadJSON('markout-window-review.json', {
    schema: 'markout-review/1',
    ...report,
    view,
    attributionView: caseAttributionView(),
    claims: currentClaims().map(([name, status, detail]) => ({ name, status, detail })),
    provenanceWarning: 'Derived report from supplied inputs. Venue records and completeness are unverified.',
  });
});
$('case-bundle-export').addEventListener('click', async () => {
  if (!historicalCase) return;
  const source = currentReplaySource;
  const view = { ...replaySelection, reference: $('case-reference').value };
  try {
    const bundle = await makeReplayBundle(source, view);
    if (source === currentReplaySource && !$('case-results').hidden) {
      downloadJSON(historicalCase.generated ? 'markout-generated-bundle.json' : 'markout-private-bundle.json', bundle, 0);
    }
  } catch (error) {
    if (source === currentReplaySource && !$('case-results').hidden) setStatus('', error.message);
  }
});
$('case-example-download').addEventListener('click', () => downloadJSON('markout-generated-case.json', generatedFinancialReplay));
$('case-drill-execution').addEventListener('click', () => {
  if (replaySelection.kind !== 'fill') setReplaySelection('fill', 0);
  $('case-inspector').focus({ preventScroll: true });
});

function setReplaySelection(kind, index) {
  const view = resolveReplayView({ kind, index }, historicalCase);
  replaySelection = { kind: view.kind, index: view.index };
  const fill = view.kind === 'fill' ? historicalCase.replayFills[view.index] : null;
  $('case-fill-index').value = fill ? view.index + 1 : '';
  $('case-prev-fill').disabled = fill !== null && view.index === 0;
  $('case-next-fill').disabled = fill !== null && view.index === historicalCase.replayFills.length - 1;
  $('case-cursor').value = fill ? Math.floor((fill.ts - historicalCase.startMs) / 300_000) : view.index;
  renderReplayInspector();
  drawCaseTrajectory();
}

function renderReplayInspector() {
  const { replayFills, trajectory, scope, generated, episodeReview } = historicalCase;
  const { kind, index } = replaySelection;
  const transaction = $('case-fill-transaction');
  transaction.removeAttribute('href');
  transaction.hidden = true;
  if (kind === 'snapshot') {
    const point = trajectory[index];
    $('case-fill-selection').textContent = `Snapshot ${index + 1} of ${trajectory.length} · ${time(point.ts)}`;
    definitionList($('case-fill-evidence'), [
      ['Position at observation', `${caseNumber(point.position)} ${scope.market}`],
      ['Mark at observation', `${price(point.mark)} USDC`],
      ['Gross marked change', `${caseNumber(point.gross)} USDC`],
    ]);
    $('case-fill-method').textContent = 'Select a fill number to inspect its execution, before and after balances, and reference prices.';
    return;
  }
  const fill = replayFills[index];
  const { outcome } = fill;
  const reference = $('case-reference').value;
  const before = fill.priorReference;
  $('case-fill-selection').textContent = `Fill ${index + 1} of ${replayFills.length} · ${fill.side} · ${time(fill.ts)}`;
  const coverage = outcome.reason === 'outsideOriginalCohort'
    ? 'Recovered position event. Outside the original markout cohort.'
    : (missLabels[outcome.reason] ?? outcome.reason);
  definitionList($('case-fill-evidence'), [
    ['Scope and fill ID', `${scope.market} · ${generated ? 'generated' : 'declared'} ${scope.account} · PDA ${scope.pda} / ${scope.subaccount} · ${fill.id}`],
    ['Execution', `${fill.side} ${price(fill.quantity)} ${scope.market} at ${price(fill.price)} USDC · ${fill.role}`],
    ['Position across fill', `${caseNumber(fill.before)} → ${caseNumber(fill.after)} ${scope.market}`],
    ['Inventory episode', fill.episodes.map(number => {
      const episode = episodeReview.episodes[number - 1];
      return `#${number} ${episode.side}${episode.inherited ? ', carried in' : ''}${episode.openAtEnd ? ', open at cutoff' : ''}`;
    }).join(' / ')],
    ['Entry fee', fill.fee === null ? 'Unavailable' : `${caseNumber(fill.fee, ledgerNumberFormat)} USDC`],
    [`Pre-fill ${reference === 'mark' ? 'mark' : 'trade'} reference`, before
      ? `${price(before[reference])} USDC · ${time(before.ts)} · ${age(before.ageMs)} earlier` : 'Unavailable within the prior one-minute limit'],
    ['Markout target', time(fill.targetMs)],
    ['Observed markout reference', coverage ?? `${price(outcome.refPrice)} USDC · ${time(outcome.refTs)} · ${age(outcome.elapsedMs)} after fill · ${age(outcome.refAgeMs)} before target`],
    ['Gross / after entry fee markout', coverage ? 'Unavailable' : `${measure(outcome.grossBps)} / ${measure(outcome.afterFeeBps)}`],
    ['Receipt evidence', generated ? 'Generated example' : `Unqueried${fill.sampleClaim ? ' · sample ID declared in input' : ''}`],
  ]);
  $('case-fill-method').textContent = 'Gross markout applies the fill side to the reference price move as a percentage of the fill price. After-fee markout subtracts the observed entry fee in bps.';
  if (!generated && fill.signature) {
    transaction.href = `https://explorer.solana.com/tx/${fill.signature}`;
    transaction.hidden = false;
  }
}

function caseAttributionView() {
  const { ledger } = historicalCase;
  const reference = $('case-reference').value;
  const alternative = reference === 'mark' ? 'trade' : 'mark';
  const selected = ledger.references[reference];
  const other = ledger.references[alternative];
  return {
    reference,
    alternative,
    available: Boolean(selected),
    executionDeltaUsdc: selected && other ? other.execution - selected.execution : null,
    grossUsdc: ledger.gross,
    netUsdc: ledger.net,
  };
}

function renderCaseLedger() {
  const { ledger, generated } = historicalCase;
  const reference = ledger.references[$('case-reference').value];
  const { openingExposure, positionChanges, execution } = reference ?? {};
  const components = [
    ['Opening position carried to terminal mark (algebraic)', openingExposure], ['Offset from subsequent position changes', positionChanges],
    ['Execution vs. reference', execution], ['Gross marked change', ledger.gross],
    [generated ? 'Generated fill fees' : 'Disclosed fill fees', ledger.fees === null ? null : -ledger.fees],
    [generated ? 'Generated funding' : 'Matched funding', ledger.funding], ['Marked change after fees and funding', ledger.net],
  ];
  $('case-ledger-rows').replaceChildren(...components.map(([label, amount], index) => {
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = label;
    row.append(heading);
    addCells(row, [[caseNumber(amount, ledgerNumberFormat), amount]]);
    if (index === components.length - 1) row.className = 'case-ledger-total';
    return row;
  }));
  $('case-ledger-note-title').textContent = reference ? 'Same endpoints, different attribution' : 'Reference allocation unavailable';
  $('case-ledger-note').textContent = reference
    ? 'This is an algebraic allocation, not the observed PnL of the opening episode. Execution uses the latest price strictly before each fill. Switching the reference reallocates terms while the gross total stays fixed.'
    : 'The split requires a fresh reference available before each fill. The gross marked change still follows from the snapshots and execution cash flows.';
  const view = caseAttributionView();
  const basis = view.alternative === 'trade' ? 'trade closes' : 'mark prices';
  $('case-reference-delta').textContent = view.executionDeltaUsdc === null ? ''
    : `Switching to ${basis} changes execution attribution by ${quoteChange(view.executionDeltaUsdc)} USDC. Gross stays at ${quoteChange(view.grossUsdc)} USDC.`;
  $('case-ledger-check').textContent = `Realized PnL ${caseNumber(ledger.realized, ledgerNumberFormat)} plus change in unrealized PnL ${caseNumber(ledger.unrealizedChange, ledgerNumberFormat)} equals ${caseNumber(ledger.gross, ledgerNumberFormat)} USDC gross.`;
}

function chartPalette() {
  const styles = getComputedStyle(document.documentElement);
  return (name, fallback) => styles.getPropertyValue(`--chart-${name}`).trim() || fallback;
}

function drawCasePlot(canvas, field, color, selection, palette) {
  const { trajectory, replayFills, startMs, endMs } = historicalCase;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  const top = 12;
  const bottom = height - 23;
  const left = 59;
  const right = width - 14;
  const values = trajectory.map((point) => point[field]);
  const isPrice = field === 'mark';
  if (isPrice) for (const fill of replayFills) values.push(fill.price);
  let min = Infinity, max = -Infinity;
  for (const value of values) { if (value < min) min = value; if (value > max) max = value; }
  const pad = (max - min) * .06 || .5;
  const x = (ts) => left + (ts - startMs) / (endMs - startMs) * (right - left);
  const y = (value) => top + (max + pad - value) / (max - min + 2 * pad) * (bottom - top);

  ctx.font = palette('font', '11px Consolas, monospace');
  ctx.fillStyle = palette('axis', '#52635a');
  ctx.strokeStyle = palette('grid', '#d8dfd3');
  ctx.textAlign = 'right';
  for (const tick of max === min ? [max] : [max, (min + max) / 2, min]) {
    ctx.beginPath();
    ctx.moveTo(left, y(tick));
    ctx.lineTo(right, y(tick));
    ctx.stroke();
    ctx.fillText(chartNumberFormat.format(tick), left - 5, y(tick) + 3);
  }
  ctx.textAlign = 'left';
  const sameDate = shortDate(startMs) === shortDate(endMs);
  const axisDate = ts => sameDate ? new Date(ts).toISOString().slice(11, 16) : shortDate(ts);
  ctx.fillText(axisDate(startMs), left, height - 5);
  ctx.textAlign = 'right';
  ctx.fillText(`${axisDate(endMs)} UTC`, right, height - 5);
  ctx.fillStyle = color;
  for (const point of trajectory) ctx.fillRect(x(point.ts) - 2, y(point[field]) - 2, 4, 4);

  const isFill = selection.kind === 'fill';
  const focus = isFill ? replayFills[selection.index] : trajectory[selection.index];
  const cursorX = x(focus.ts);
  ctx.beginPath();
  ctx.moveTo(cursorX, top);
  ctx.lineTo(cursorX, bottom);
  ctx.strokeStyle = palette('cursor', '#58745f');
  ctx.lineWidth = 1;
  ctx.stroke();
  if (isPrice) {
    const buyColor = palette('buy', '#116849');
    const sellColor = palette('sell', '#a13d37');
    const triangle = (fill, focused) => {
      const radius = focused ? 7 : 4;
      const sign = fill.side === 'Buy' ? 1 : -1;
      const px = x(fill.ts), py = y(fill.price);
      ctx.beginPath();
      ctx.moveTo(px, py - sign * radius);
      ctx.lineTo(px - radius, py + sign * radius);
      ctx.lineTo(px + radius, py + sign * radius);
      ctx.lineTo(px, py - sign * radius);
      ctx.fillStyle = fill.side === 'Buy' ? buyColor : sellColor;
      ctx.fill();
    };
    const stride = Math.ceil(replayFills.length / 160);
    for (let i = 0; i < replayFills.length; i += stride) triangle(replayFills[i], false);
    if (isFill) triangle(focus, true);
  }
  if (!isFill) {
    ctx.fillStyle = color;
    ctx.fillRect(cursorX - 4, y(focus[field]) - 4, 8, 8);
  }
}

function drawCaseTrajectory() {
  if ($('case-results').hidden || !replaySelection || $('case-trajectory').hidden) return;
  const cursor = $('case-cursor');
  const point = historicalCase.trajectory[Number(cursor.value)];
  const fill = replaySelection.kind === 'fill' ? historicalCase.replayFills[replaySelection.index] : null;
  const market = historicalCase.scope.market;
  const description = `${time(point.ts)} · Mark ${price(point.mark)} USDC per ${market} · Position ${caseNumber(point.position)} ${market} · Gross marked change ${caseNumber(point.gross)} USDC · Net ${caseNumber(point.net)} USDC`;
  $('case-cursor-detail').textContent = fill
    ? `Cursor at fill ${replaySelection.index + 1} · ${time(fill.ts)} · ${caseNumber(fill.before)} → ${caseNumber(fill.after)} ${market}. Previous snapshot: ${description}`
    : description;
  cursor.setAttribute('aria-valuetext', description);
  const palette = chartPalette();
  drawCasePlot($('case-price-chart'), 'mark', palette('mark', '#386e81'), replaySelection, palette);
  drawCasePlot($('case-position-chart'), 'position', palette('position', '#185b45'), replaySelection, palette);
  drawCasePlot($('case-pnl-chart'), 'gross', palette('pnl', '#73528b'), replaySelection, palette);
}

function showDataset(data) {
  const { fills, series, title, label, detail, urls = [], horizons, maxGapMs, comparison } = data;
  if (!fills.length) throw new Error('No fills are available in this dataset.');
  if (fills.length > maxFills) throw new Error(`Import up to ${count.format(maxFills)} fills at a time. Split the export by date.`);
  if (!Object.values(series).some((points) => points.length)) throw new Error('The dataset contains no reference prices.');
  dataset = {
    ...data,
    results: computeMarkouts(fills, series, horizons, { maxGapMs }),
    comparisonRows: comparison ? computeMarkouts(fills, comparison.series, horizons, { maxGapMs }).rows : null,
  };
  const markets = [...new Set(fills.map((fill) => fill.market))].sort();
  const preferred = Number(horizons.includes(data.reviewHorizon) ? data.reviewHorizon : horizons[0]);
  $('data-label').textContent = label;
  $('results-title').textContent = title;
  const profileSource = comparison ? ` · Profile reference A ${comparison.primaryLabel}` : '';
  $('source-detail').textContent = `${detail} · ${fillCount(fills.length)}${profileSource}`;
  $('source-links').replaceChildren(...urls.flatMap((link, index) => {
    const item = typeof link === 'string' ? { url: link, label: `Reference source${urls.length > 1 ? ` ${index + 1}` : ''}` } : link;
    const href = new URL(item.url, location.href);
    if (href.protocol !== 'https:' && href.origin !== location.origin) return [];
    const anchor = document.createElement('a');
    anchor.href = href.href;
    anchor.textContent = item.label;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    return anchor;
  }));
  choices($('market'), markets.map((market) => [market, market]));
  choices($('horizon'), horizons.map((h) => [h, horizonLabel(h)]), preferred);
  $('paired').checked = false;
  $('paired').disabled = horizons.length < 2;
  fillSelection = '';
  setStatus((data.warnings ?? []).join(' '));
  $('results').hidden = false;
  refreshRoles();
}

function refreshRoles() {
  const marketFills = dataset.fills.filter((fill) => fill.market === $('market').value);
  const matching = new Set(marketFills.map((fill) => fill.liquidity ?? 'unknown'));
  choices($('role'), [['all', roles.all], ...Object.entries(roles).filter(([role]) => matching.has(role))]);
  const types = new Set(marketFills.map((fill) => fill.tradeType).filter(Boolean));
  $('type-filter').hidden = !types.size;
  choices($('trade-type'), [['all', 'All types'], ...[...types].map((type) => [type, tradeTypes[type] ?? type])]);
  refreshPositionScopes(marketFills);
  refreshReview();
}

function refreshPositionScopes(fills) {
  $('position-review').hidden = !fills.some((fill) => [fill.positionBefore, fill.positionAfter, fill.traderPdaIndex, fill.subaccountIndex].some(Number.isFinite));
  if ($('position-review').hidden) return;

  positionScopes = scopeInventoryFills(fills);
  const { accounts } = positionScopes;
  $('position-account-control').hidden = !accounts.size;
  $('position-reference-control').hidden = !accounts.size || !dataset.comparison;
  choices($('position-account'), Array.from(accounts, ([key, [fill]], i) => [
    key, `Declared account ${i + 1} · PDA ${fill.traderPdaIndex} · Subaccount ${fill.subaccountIndex}`,
  ]));
  const references = dataset.comparison ? [
    ['a', `A · ${dataset.comparison.primaryLabel}`], ['b', `B · ${dataset.comparison.alternativeLabel}`],
  ] : [['a', dataset.referenceLabel ?? 'Primary price reference']];
  choices($('position-reference'), references, dataset.comparison ? 'b' : 'a');
  renderPositionReview();
}

function renderPositionReview() {
  const market = $('market').value;
  const fills = positionScopes.accounts.get($('position-account').value);
  if (!fills) {
    $('position-scope').textContent = `${market} · ${fillCount(positionScopes.unscoped)} without complete declared account scope`;
    $('position-continuity').textContent = 'Account valuation requires a declared authority, PDA and subaccount. The fill markout remains available.';
    $('position-valuation-detail').textContent = 'Use a scoped capture or supply an authority column where you know the account source.';
    $('position-observations').replaceChildren();
    $('position-valuation').replaceChildren();
    return;
  }

  const first = fills[0];
  const last = fills.at(-1);
  const snapshotCount = fills.filter((fill) => Number.isFinite(fill.positionBefore) && Number.isFinite(fill.positionAfter)).length;
  const adjacency = { compared: 0, gaps: 0 };
  for (let i = 1; i < fills.length; i++) {
    const prior = fills[i - 1];
    const next = fills[i];
    if (Number.isFinite(prior.positionAfter) && Number.isFinite(next.positionBefore)) {
      adjacency.compared++;
      if (prior.positionAfter !== next.positionBefore) adjacency.gaps++;
    }
  }
  $('position-scope').textContent = `${market} · ${fillCount(fills.length)} in this declared account. Authority is supplied by the input.`;
  definitionList($('position-observations'), [
    ['First captured fill', time(first.ts)], ['Position before first fill (base)', price(first.positionBefore)],
    ['Last captured fill', time(last.ts)], ['Position after last fill (base)', price(last.positionAfter)],
    ['Fills with both balances', `${count.format(snapshotCount)} / ${count.format(fills.length)}`],
  ]);
  const adjacencyDetail = fills.length > 1
    ? `${count.format(adjacency.compared - adjacency.gaps)} / ${count.format(fills.length - 1)} adjacent links agree · ${count.format(adjacency.gaps)} mismatched · ${count.format(fills.length - 1 - adjacency.compared)} missing balances.`
    : 'A single fill supplies no adjacent link to check.';
  $('position-continuity').textContent = adjacencyDetail;
  if (positionScopes.unscoped) {
    $('position-valuation').replaceChildren();
    $('position-valuation-detail').textContent = `${fillCount(positionScopes.unscoped)} in this market lack a complete account identifier. Their position changes cannot be assigned to an account.`;
    return;
  }

  const useAlternative = $('position-reference').value === 'b';
  const reference = useAlternative ? dataset.comparison.series : dataset.series;
  const label = useAlternative ? dataset.comparison.alternativeLabel : dataset.comparison?.primaryLabel ?? dataset.referenceLabel ?? 'Primary price reference';
  const result = reviewInventory(fills, reference, { maxGapMs: dataset.maxGapMs });
  $('position-valuation-detail').textContent = result.available
    ? `The model values the balance reported before the first captured fill using a price from ${age(result.startTs - result.openingReference.ts)} earlier. Account activity can change the balance between those times. The terminal mark is the last available reference in this market. Amounts use quote units. Fees are reported for ${count.format(result.feeKnown)} of ${count.format(result.fillCount)} fills.`
    : result.detail;
  definitionList($('position-valuation'), result.available ? [
    ['Reference', label],
    ['Earlier price used for opening valuation', `${price(result.openingReference.px)} · ${time(result.openingReference.ts)}`],
    ['Terminal valuation price', `${price(result.terminalReference.px)} · ${time(result.terminalReference.ts)}`],
    ['Move on opening inventory', quoteChange(result.openingInventoryMoveQuote)],
    ['Move on captured fills', quoteChange(result.capturedInventoryMoveQuote)],
    ['Execution vs. pre-fill reference', quoteChange(result.executionQuote)],
    ['Marked change before fees', quoteChange(result.modeledMarkedChangeQuote)],
    ['Marked change after reported fees', quoteChange(result.afterObservedFeesQuote)],
    ['Arithmetic reconciliation residual', result.identityResidualQuote.toExponential(2)],
  ] : []);
}

function refreshReview({ preserveFill = false } = {}) {
  const market = $('market').value;
  const role = $('role').value;
  const tradeType = $('trade-type').value;
  const activeHorizon = Number($('horizon').value);
  const { fills, horizons, results } = dataset;
  const entries = fills.map((fill, i) => ({ fill, i })).filter(({ fill }) => fill.market === market && (role === 'all' || (fill.liquidity ?? 'unknown') === role) && (tradeType === 'all' || fill.tradeType === tradeType));
  const allowed = new Set(entries.map(({ i }) => i));
  const includedRows = results.rows.filter((row) => allowed.has(row.i));
  const matchedRows = $('paired').checked ? pairedRows(includedRows, horizons) : includedRows;
  const profiles = new Map(summarize(matchedRows).map((profile) => [profile.h, profile]));
  const selected = profiles.get(activeHorizon);
  const allSelectedRows = includedRows.filter((row) => row.h === activeHorizon);
  const selectedRows = matchedRows.filter((row) => row.h === activeHorizon);
  const selectedMisses = results.misses.filter((miss) => allowed.has(miss.i) && miss.h === activeHorizon);
  review = {
    activeHorizon, entries: entries.sort((a, b) => b.fill.ts - a.fill.ts || b.i - a.i), profiles,
    outcomes: new Map(selectedRows.map((row) => [row.i, row])),
    references: new Map(allSelectedRows.map((row) => [row.i, row])),
    comparisonReferences: dataset.comparisonRows ? new Map(dataset.comparisonRows.filter((row) => row.h === activeHorizon && allowed.has(row.i)).map((row) => [row.i, row])) : null,
    missing: new Map(selectedMisses.map((miss) => [miss.i, miss.reason])),
  };

  metric('gross-value', selected?.meanGrossBps, 'bps');
  metric('net-value', selected?.meanAfterEntryFeeBps, 'bps');
  metric('coverage-value', entries.length ? selectedRows.length / entries.length * 100 : null, '%');
  $('gross-caption').textContent = `${horizonLabel(activeHorizon)} · Notional-weighted mean`;
  const known = selected?.feeKnown ?? 0;
  const subset = known > 0 && known < selectedRows.length ? ` · Gross on this subset ${measure(selected.meanGrossWithFeeBps)}` : '';
  $('net-caption').textContent = `${count.format(known)} of ${count.format(selectedRows.length)} matched fills have an observed fee${subset}`;
  $('coverage-caption').textContent = `${count.format(selectedRows.length)} / ${count.format(entries.length)} fills ${$('paired').checked ? 'matched at every horizon' : 'matched at this horizon'}`;

  const coverage = new Map();
  for (const miss of selectedMisses) coverage.set(miss.reason, (coverage.get(miss.reason) ?? 0) + 1);
  const excluded = allSelectedRows.length - selectedRows.length;
  const reasons = [...coverage.entries()].map(([reason, n]) => `${count.format(n)} ${missLabels[reason] ?? reason}`);
  if (excluded) reasons.push(`${count.format(excluded)} excluded by same-fills filter`);
  $('coverage-detail').textContent = [`Max reference age ${age(dataset.maxGapMs)}`, ...reasons].join(' · ');

  const decompCount = selected?.decomposed ?? 0;
  $('drivers-caption').textContent = decompCount ? `${count.format(decompCount)} of ${count.format(selectedRows.length)} matched fills have a separate reference before execution. Each mean below uses that same subset.` : 'A separate reference before execution is needed to separate fill price from the later market move.';
  definitionList($('drivers'), [
    ['Fill vs. pre-fill reference', measure(selected?.meanEntryBps)],
    ['Signed reference move', measure(selected?.meanDriftBps)],
    ['Gross subtotal', measure(selected?.meanGrossWithEntryBps)],
  ]);

  renderHorizonTable();
  renderHorizonChecks(entries, includedRows, horizons[0], activeHorizon);
  renderReferenceComparison(entries, includedRows, activeHorizon);
  renderRoleComparison(entries, selectedRows, activeHorizon, role);
  drawChart();
  const preservedIndex = preserveFill ? review.entries.findIndex(({ i }) => String(i) === fillSelection) : -1;
  fillPage = preservedIndex >= 0 ? Math.floor(preservedIndex / fillPageSize) : 0;
  if (preservedIndex < 0) fillSelection = '';
  refreshFillPage();
  renderRegimeLens();
}

function renderReferenceComparison(entries, rows, horizon) {
  const { comparison, comparisonRows } = dataset;
  $('reference-comparison').hidden = !comparison;
  if (!comparison) return;
  const result = compareReferences(entries, rows, comparisonRows, horizon);
  $('reference-comparison-coverage').textContent = `${horizonLabel(horizon)} horizon · ${count.format(result.paired)} / ${count.format(result.attempted)} fills matched in both references · ${notionalShare(result.pairedNotionalShare)} of fill notional`;
  definitionList($('reference-comparison-results'), [
    [`A · ${comparison.primaryLabel}`, measure(result.meanABps)],
    [`B · ${comparison.alternativeLabel}`, measure(result.meanBBps)],
    ['Mean difference (B − A)', measure(result.meanDifferenceBps)],
  ]);
  const matching = `A matched ${fillCount(result.matchedA)} · B matched ${fillCount(result.matchedB)}.`;
  const paired = result.paired > 0
    ? `Mean absolute difference ${measure(result.meanAbsoluteDifferenceBps)} · ${fillCount(result.oppositeSigns)} with opposite gross signs. Each fill’s fee cancels in the paired difference.`
    : 'Paired differences require eligible prices from both references for the same fill.';
  const separation = result.differentReferenceTimes > 0
    ? ` ${count.format(result.differentReferenceTimes)} pairs used different reference timestamps, up to ${age(result.maxReferenceSeparationMs)} apart.` : '';
  $('reference-comparison-detail').textContent = `${matching} ${paired}${separation}`;
}

function renderHorizonChecks(entries, availableRows, from, to) {
  const { attempted, fromMatched, toMatched, paired, pairedNotionalShare, meanChangeBps, meanFromBps, meanToBps, changeWithDifferentFillsBps } = compareHorizonOutcomes(entries, availableRows, from, to);
  const { matched, clipped, observedNotionalShare, matchedMeanBps, lowerBps, upperBps, capBps, missingMeanForZeroBps } = boundedMarkout(entries, availableRows, to);
  $('horizon-change-label').textContent = `Paired markout change · ${horizonLabel(from)} → ${horizonLabel(to)}`;
  $('horizon-change-value').textContent = from === to ? 'Baseline horizon' : measure(meanChangeBps);
  $('horizon-change-support').textContent = from === to
    ? 'Choose a longer horizon to measure the change on matching fills.'
    : `${count.format(paired)} / ${count.format(attempted)} fills matched at both horizons · ${notionalShare(pairedNotionalShare)} of fill notional`;
  $('horizon-paired-means').textContent = from !== to && paired ? `Paired means ${signed(meanFromBps)} → ${measure(meanToBps)}` : '';
  const differingFills = paired < fromMatched || paired < toMatched;
  $('horizon-own-cohort').textContent = differingFills && Number.isFinite(changeWithDifferentFillsBps)
    ? `Change using each horizon’s own fills ${measure(changeWithDifferentFillsBps)}` : '';

  $('sensitivity-label').textContent = `Coverage sensitivity · ${horizonLabel(to)}`;
  $('sensitivity-value').textContent = Number.isFinite(lowerBps) ? `${signed(lowerBps)} to ${measure(upperBps)}` : '—';
  const clippedHint = clipped > 0 ? ` (${count.format(clipped)} clipped)` : '';
  $('sensitivity-support').textContent = `${count.format(matched)} / ${count.format(entries.length)} observed · ${notionalShare(observedNotionalShare)} of fill notional · Capped observed mean ${measure(matchedMeanBps)}${clippedHint}`;
  const tippingNote = Math.abs(missingMeanForZeroBps) > capBps ? ' (outside the assumed cap)' : '';
  $('sensitivity-tipping').textContent = Number.isFinite(missingMeanForZeroBps)
    ? `Missing-fill mean needed for 0 bps overall ${measure(missingMeanForZeroBps)}${tippingNote}` : '';
  $('sensitivity-method').textContent = `The range weights all selected fills by notional. It clips observed markouts to ±${capBps} bps and sets missing markouts to −${capBps} bps for the lower bound and +${capBps} bps for the upper bound.`;
}

function renderRoleComparison(entries, selectedRows, activeHorizon, role) {
  const present = new Set(entries.map(({ fill }) => fill.liquidity ?? 'unknown'));
  $('role-comparison').hidden = role !== 'all' || !present.has('maker') || !present.has('taker');
  if ($('role-comparison').hidden) return;
  $('role-comparison-caption').textContent = `${horizonLabel(activeHorizon)} horizon · After-fee values use matched fills with known fees`;
  $('role-rows').replaceChildren(...Object.entries(roles).filter(([name]) => present.has(name)).map(([name, label]) => {
    const row = document.createElement('tr');
    const eligible = entries.filter(({ fill }) => (fill.liquidity ?? 'unknown') === name).length;
    const [profile] = summarize(selectedRows.filter((result) => result.liquidity === name));
    addCells(row, [
      [label], [`${count.format(profile?.n ?? 0)} / ${count.format(eligible)}`], [signed(profile?.meanGrossBps), profile?.meanGrossBps],
      [count.format(profile?.feeKnown ?? 0)], [signed(profile?.meanAfterEntryFeeBps), profile?.meanAfterEntryFeeBps],
    ]);
    return row;
  }));
}

function renderHorizonTable() {
  const rows = dataset.horizons.map((h) => {
    const data = review.profiles.get(h);
    const row = document.createElement('tr');
    row.dataset.selected = h === review.activeHorizon;
    const heading = document.createElement('td');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = horizonLabel(h);
    button.setAttribute('aria-label', `Review ${horizonLabel(h)} horizon`);
    button.setAttribute('aria-pressed', h === review.activeHorizon);
    button.addEventListener('click', () => {
      $('horizon').value = h;
      refreshReview({ preserveFill: true });
      $('horizon-rows').querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
    });
    heading.append(button);
    row.append(heading);
    addCells(row, [[count.format(data?.n ?? 0)], [signed(data?.meanGrossBps), data?.meanGrossBps], [signed(data?.meanAfterEntryFeeBps), data?.meanAfterEntryFeeBps]]);
    return row;
  });
  $('horizon-rows').replaceChildren(...rows);
}

function drawChart() {
  if ($('results').hidden || !review) return;
  const canvas = $('chart');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const resolution = window.devicePixelRatio || 1;
  canvas.width = width * resolution;
  canvas.height = height * resolution;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(resolution, resolution);

  const entries = dataset.horizons.map((h) => [h, review.profiles.get(h)?.meanGrossBps]);
  const points = entries.map(([, value]) => value).filter(Number.isFinite);
  const palette = chartPalette();
  const axis = palette('axis', '#52635a');
  ctx.font = palette('font', '11px Consolas, monospace');
  ctx.fillStyle = axis;
  if (!points.length) {
    ctx.fillText('No matched fills for this selection', 10, height / 2);
    return;
  }

  const bound = Math.max(...points.map(Math.abs), 1);
  const min = Math.min(...points, 0) - bound * .15;
  const max = Math.max(...points, 0) + bound * .15;
  const top = 7;
  const bottom = height - 29;
  const steps = [max, 0, min];
  const left = Math.max(...steps.map((tick) => ctx.measureText(tick.toFixed(1)).width)) + 11;
  const slot = (width - left - 8) / entries.length;
  const y = (value) => top + (max - value) / (max - min) * (bottom - top);

  const grid = palette('grid', '#e0e7db');
  const zero = palette('zero', '#9baa99');
  steps.forEach((tick) => {
    ctx.strokeStyle = tick === 0 ? zero : grid;
    ctx.beginPath();
    ctx.moveTo(left, y(tick));
    ctx.lineTo(width - 3, y(tick));
    ctx.stroke();
    ctx.textAlign = 'right';
    ctx.fillText(tick.toFixed(1), left - 5, y(tick) + 4);
  });

  const negative = palette('negative', '#a66351');
  const positive = palette('positive', '#76a381');
  const selection = palette('selected', '#1b2922');
  entries.forEach(([h, value], i) => {
    const x = left + slot * (i + .5);
    const selected = h === review.activeHorizon;
    ctx.textAlign = 'center';
    ctx.fillStyle = axis;
    ctx.fillText(horizonLabel(h), x, height - 9);
    if (!Number.isFinite(value)) return;
    ctx.fillStyle = value < 0 ? negative : positive;
    const barWidth = Math.min(32, slot * .5);
    ctx.fillRect(x - barWidth / 2, Math.min(y(0), y(value)), barWidth, Math.max(1, Math.abs(y(value) - y(0))));
    if (selected) {
      ctx.strokeStyle = selection;
      ctx.strokeRect(x - barWidth / 2, Math.min(y(0), y(value)), barWidth, Math.max(1, Math.abs(y(value) - y(0))));
    }
  });
}

function refreshFillPage() {
  const total = review.entries.length;
  const offset = fillPage * fillPageSize;
  const page = review.entries.slice(offset, offset + fillPageSize);
  choices($('fill'), page.map(({ fill, i }) => {
    const outcome = review.outcomes.has(i) ? '' : ' · excluded';
    return [i, `#${i + 1} · ${shortTime(fill.ts)} · ${tradeSide(fill)}${outcome}`];
  }), fillSelection);
  $('prev-fills').hidden = total <= fillPageSize;
  $('next-fills').hidden = total <= fillPageSize;
  $('prev-fills').disabled = offset === 0;
  $('next-fills').disabled = offset + page.length >= total;
  $('inspection-caption').textContent = `Fills ${count.format(offset + Number(page.length > 0))}–${count.format(offset + page.length)} of ${count.format(total)} · newest first · UTC`;
  renderFill();
}

function renderFill() {
  fillSelection = $('fill').value;
  const index = fillSelection ? Number(fillSelection) : -1;
  const fill = dataset.fills[index];
  const link = $('transaction');
  if (!fill) {
    $('fill-details').replaceChildren();
    $('fill-empty').textContent = 'No fills for this selection.';
    $('fill-empty').hidden = false;
    link.hidden = true;
    $('fill-pre-reference').hidden = true;
    $('download').disabled = true;
    return;
  }
  $('download').disabled = false;
  const row = review.outcomes.get(index);
  const raw = review.references.get(index);
  const alternative = review.comparisonReferences?.get(index);
  const target = fill.ts + review.activeHorizon;
  const details = [
    ['Execution', time(fill.ts)], ['Fill price', price(fill.px)], ['Target', time(target)],
    ['Horizon reference', time(raw?.refTs)], ['Reference price', price(raw?.refPx)], ['Reference age', age(raw?.refAgeMs)],
    ['Gross markout', measure(raw?.grossBps)], ['Observed fill fee', measure(feeBpsOf(fill))],
    ['After fill fee', measure(raw?.afterEntryFeeBps)],
  ];
  if (fill.tradeType) details.splice(1, 0, ['Trade type', tradeTypes[fill.tradeType] ?? fill.tradeType]);
  if (fill.fillId) details.push(['Fill ID', fill.fillId]);
  if (review.comparisonReferences) {
    details.push(
      ['Reference B time', time(alternative?.refTs)], ['Reference B price', price(alternative?.refPx)],
      ['Reference B age', age(alternative?.refAgeMs)], ['Reference B gross markout', measure(alternative?.grossBps)],
      ['Gross difference (B − A)', measure(pairedDifference(raw, alternative))],
    );
  }
  for (const [label, value] of [
    ['Position before (base)', fill.positionBefore], ['Position after (base)', fill.positionAfter],
    ['Trader PDA index', fill.traderPdaIndex], ['Subaccount index', fill.subaccountIndex],
  ]) {
    if (Number.isFinite(value)) details.push([label, price(value)]);
  }
  if (fill.sourceLine) details.push(['Fill CSV line', String(fill.sourceLine)]);
  definitionList($('fill-details'), details);
  $('fill-pre-reference').hidden = !raw || !Number.isFinite(raw.entryRefPx);
  if (!$('fill-pre-reference').hidden) {
    definitionList($('fill-pre-details'), [
      ['Pre-fill reference time', time(raw.entryRefTs)], ['Pre-fill reference price', price(raw.entryRefPx)],
      ['Fill vs. pre-fill reference', measure(raw.entryBps)], ['Signed reference move', measure(raw.driftBps)],
    ]);
  }
  const reason = review.missing.get(index);
  $('fill-empty').textContent = reason ? `Excluded at this horizon · ${missLabels[reason] ?? reason}.` : 'Excluded from the aggregate by the same-fills filter.';
  $('fill-empty').hidden = Boolean(row);
  const signature = fill.signature ?? fill.txSignature;
  link.hidden = typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature);
  if (link.hidden) link.removeAttribute('href');
  else link.href = `https://explorer.solana.com/tx/${signature}`;
}

function pairedDifference(primary, alternative) {
  return primary && alternative ? alternative.grossBps - primary.grossBps : null;
}

function csvCell(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (value == null) return '';
  const text = String(value);
  const safe = /^[\t\r\n]|^\s*[=+@-]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

function exportReview() {
  const headers = ['dataset', 'source_label', 'source_csv_line', 'horizon_ms', 'max_reference_age_ms', 'fill_number', 'market', 'side', 'role', 'trade_type', 'execution_time_ms', 'fill_price', 'base_quantity', 'target_time_ms', 'reference_time_ms', 'reference_price', 'reference_age_ms', 'gross_bps', 'fill_fee_bps', 'after_fill_fee_bps', 'pre_fill_reference_time_ms', 'pre_fill_reference_price', 'fill_vs_reference_bps', 'signed_reference_move_bps', 'included', 'exclusion_reason', 'solana_signature', 'fill_id', 'reference_name_a', 'reference_name_b', 'reference_b_time_ms', 'reference_b_price', 'reference_b_age_ms', 'reference_b_gross_bps', 'gross_difference_b_minus_a_bps', 'position_before_base', 'position_after_base', 'trader_pda_index', 'subaccount_index'];
  const lines = review.entries.map(({ fill, i }) => {
    const row = review.references.get(i);
    const alternative = review.comparisonReferences?.get(i);
    const included = review.outcomes.has(i);
    return [
      dataset.title, dataset.label, fill.sourceLine, review.activeHorizon, dataset.maxGapMs, i + 1, fill.market, tradeSide(fill), fill.liquidity, fill.tradeType,
      fill.ts, fill.px, fill.qty, fill.ts + review.activeHorizon, row?.refTs, row?.refPx, row?.refAgeMs,
      row?.grossBps, feeBpsOf(fill), row?.afterEntryFeeBps, row?.entryRefTs, row?.entryRefPx, row?.entryBps, row?.driftBps,
      included, review.missing.get(i) ?? (included ? '' : 'same-fills filter'), fill.signature ?? fill.txSignature,
      fill.fillId, dataset.comparison?.primaryLabel, dataset.comparison?.alternativeLabel, alternative?.refTs,
      alternative?.refPx, alternative?.refAgeMs, alternative?.grossBps, pairedDifference(row, alternative),
      fill.positionBefore, fill.positionAfter, fill.traderPdaIndex, fill.subaccountIndex,
    ].map(csvCell).join(',');
  });
  const url = URL.createObjectURL(new Blob([[headers.join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `markout-${horizonLabel(review.activeHorizon)}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function sampleDataset(fillsCsv, pricesCsv) {
  return {
    fills: fillsFromCSV(fillsCsv), series: seriesFromCSV(pricesCsv), horizons: DEFAULT_HORIZONS_MS,
    title: 'Sample fills and prices', label: 'SYNTHETIC CSV', detail: 'Bundled example files · generated data',
    maxGapMs: 1_000, reviewHorizon: 60_000,
  };
}

function loadSimulation() {
  const { label, options, trimPoints } = simulationCases[$('simulation-case').value];
  return load(() => {
    const { fills, series } = synthetic(options);
    if (trimPoints) {
      for (const points of Object.values(series)) points.length -= trimPoints;
    }
    return {
      fills, series, horizons: DEFAULT_HORIZONS_MS, maxGapMs: 1_000, title: label, label: 'SIMULATION',
      detail: trimPoints ? 'Generated data · last 45 minutes of prices omitted' : 'Generated prices and fills',
      reviewHorizon: options.adverseHorizonMs ?? options.skillHorizonMs ?? 60_000,
    };
  }, 'Generating sample…');
}

async function fileText(file, name) {
  if (!file) throw new Error(`Choose a ${name} CSV.`);
  if (file.size > maxFileBytes) throw new Error(`The ${name} CSV is larger than 5 MB. Split it by date.`);
  return file.text();
}

async function fetchText(path, signal) {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status}).`);
  return response.text();
}

function showRisk(points,label){
  const horizonMinutes=Number($('risk-horizon').value),thresholdBps=Number($('risk-threshold').value);
  const r=evaluateRisk(points,{horizonMinutes,thresholdBps});
  let multi = null;
  let ridgeError = null;
  try {
    multi = evaluateMultiScale(points, { horizonMinutes, thresholdBps });
  } catch (error) {
    ridgeError = error.message;
  }
  const compare=compareOnCommonIssues(r,multi);
  const coherence=['pModel','pRough'].map(model=>thresholdCoherence(points,{horizonMinutes,model}));
  riskReview={...r,source:label,compare,coherence,ridgeStatus:ridgeError ? 'error' : multi?.status,ridgeError};
  const f=x=>x===null||x===undefined?'Unavailable':x.toFixed(4);
  $('risk-source').textContent=`${label} · ${time(r.range.startMs)} – ${time(r.range.endMs)} · ${r.protocol.horizonMinutes} min / ${r.protocol.thresholdBps} log-return bps`;
  $('risk-baseline').textContent=f(r.scores?.brierBase);$('risk-model').textContent=f(r.scores?.brierModel);
  $('risk-verdict').textContent=!r.scores?'Insufficient mature outcomes for scoring':r.scores.brierGain>0?(r.scores.brierModel<r.scores.brierRolling?'Lower Brier loss than both baselines on this replay (not proof of future advantage)':'Lower Brier loss than expanding baseline, but rolling baseline matches or wins'):r.scores.brierGain<0?'Higher Brier loss on this replay — baseline wins':'Equal Brier loss on this replay';
  const c=r.coverage;$('risk-coverage').textContent=`${c.scored} scored / ${c.issued} context-valid issues; ${c.warmup} warmup, ${c.missing} missing target closes, ${c.pending} pending, ${c.noContext} missing lookback, ${c.missingIssueCloses} missing grid closes. ${r.scores?`Observed event rate ${(100*r.scores.eventRate).toFixed(1)}%.`:'No score reported.'}`;
  $('risk-log').textContent=r.scores?`Log loss: expanding ${f(r.scores.logBase)} · rolling-60 ${f(r.scores.logRolling)} · EWMA ${f(r.scores.logEwma)} · four-bin context ${f(r.scores.logLegacy080)} · multi-scale ${f(r.scores.logRoughA3)} · multi-scale + bipower ${f(r.scores.logRough)} · ensemble ${f(r.scores.logModel)}. Ensemble Brier gain vs rolling-60: ${f(r.scores.brierGainVsRolling)}.`:'';
  renderRiskCompare(compare,multi,coherence,horizonMinutes,ridgeError);
  const make=values=>{const row=document.createElement('tr');addCells(row,values.map(v=>[v,null]));return row;};
  $('risk-reliability').replaceChildren(...r.reliability.map(b=>make([`${Math.round(100*b.lo)}–${Math.round(100*b.hi)}%`,b.n,b.meanP===null?'—':`${(100*b.meanP).toFixed(1)}%`,b.frequency===null?'—':`${(100*b.frequency).toFixed(1)}%`])));
  $('risk-daily').replaceChildren(...r.daily.map(d=>make([d.day,d.n,d.events,f(d.brierGain),f(d.logGain)])));
  $('risk-results').hidden=false;setStatus();
}
function renderRiskCompare(compare,multi,coherence,horizonMinutes,ridgeError){
  const f=x=>x===null||x===undefined?'—':x.toFixed(4);
  const gain=g=>g===null||g===undefined?'—':g.low===null?`${(g.mean>=0?'+':'')}${g.mean.toFixed(4)} (too few issues for an interval)`:`${g.mean>=0?'+':''}${g.mean.toFixed(4)} [${g.low.toFixed(4)}, ${g.high.toFixed(4)}]${g.low>0?'':g.high<0?'':' · includes 0'}`;
  const make=values=>{const row=document.createElement('tr');addCells(row,values.map(v=>[v,null]));return row;};
  $('risk-compare').replaceChildren(...compare.models.map(m=>make([m.label,f(m.brier),f(m.logLoss),m.id==='rolling60'?'reference':gain(m.brierGainVsRolling)])));
  const ridgeNote = {
    'single-class': ' Ridge abstained because training requires both outcomes.',
    'insufficient-history': ' Ridge requires 288 matured labels after a 6-hour lookback.',
    'awaiting-outcomes': ' Ridge has no matured evaluation outcomes.',
  };
  const ridge = ridgeError ? ` Ridge error: ${ridgeError}` : ridgeNote[multi?.status] ?? '';
  const mismatch=compare.outcomeMismatch?` ${compare.outcomeMismatch} issue(s) were dropped because the two engines disagreed on the outcome.`:'';
  $('risk-compare-note').textContent=compare.n?`${count.format(compare.n)} ${compare.population}; event rate ${(100*compare.eventRate).toFixed(1)}%. ${compare.method}${ridge}${mismatch} Differences describe this replay and its evaluation population.`:`No common scored issues.${ridge}`;
  const [hedge,rough]=coherence;
  $('risk-coherence').textContent=`Cross-threshold check (${horizonMinutes} min): the 25, 50 and 100 bps events are nested, so P25 ≥ P50 ≥ P100 must hold at each issue. Ensemble inverted at ${hedge.violations} of ${count.format(hedge.commonIssues)} issues (largest ${(100*hedge.maxInversion).toFixed(1)} points); multi-scale + bipower at ${rough.violations}. Each threshold is modelled separately, so this is reported, not repaired.`;
}
function runRisk(producer, label) {
  return load(async () => ({ points: await producer(), label }), 'Evaluating mature risk outcomes…',
    ({ points, label }) => showRisk(points, label));
}
$('risk-generated').addEventListener('click',()=>runRisk(()=>generatedRiskSeries(),'GENERATED / clustered volatility control'));
$('risk-null').addEventListener('click',()=>runRisk(()=>generatedRiskSeries(413,false),'GENERATED / constant volatility control'));
$('risk-case').addEventListener('click',()=>{if(!currentCasePrices){setStatus('','Open a historical or generated window first.');return;}runRisk(()=>currentCasePrices.points,currentCasePrices.label);});
$('risk-form').addEventListener('submit', event => {
  event.preventDefault();
  const file = $('risk-file').files[0];
  runRisk(async () => parseRiskCSV(await fileText(file, 'minute prices')), 'UPLOADED / supplied market prices');
});
$('risk-export').addEventListener('click', () => {
  if (riskReview) downloadJSON('markout-risk-review.json', riskReview);
});
// ---------- Regime lens ----------
let regimeLens;
function minuteSeries(points) {
  if (!points || points.length < 400 || points.length > 75_000) return null;
  let previous = -1;
  for (const point of points) {
    if (point.ts % 60_000 !== 0 || point.ts <= previous) return null;
    previous = point.ts;
  }
  return points;
}
function regimeUnavailable(text) {
  regimeLens = undefined;
  $('regime-unavailable').textContent = text;
  $('regime-unavailable').hidden = false;
  $('regime-body').hidden = true;
  $('regime-export').disabled = true;
  $('regime-evidence-export').disabled = true;
  $('regime-scope').textContent = '';
}
function renderRegimeLens() {
  $('regime-lens').hidden = false;
  if (!$('regime-model').options.length) choices($('regime-model'), RISK_MODELS.map((m) => [m.id, m.label]), 'hedge');
  $('regime-model').disabled = false;
  const market = $('market').value;
  const horizon = Number($('horizon').value);
  const points = minuteSeries(dataset.series[market]);
  if (!points) return regimeUnavailable('The regime lens needs 1-minute closes for the selected market, aligned to the minute (between 400 and 75,000 observations). Use Fetch Phoenix prices, a 1-minute closes CSV, or Load regime demo.');
  if (horizon < 60_000) return regimeUnavailable('Choose a review horizon of at least 1 minute. The lens joins markouts measured on minute closes.');
  let risk;
  try {
    dataset.regimeRisk ??= new Map();
    if (!dataset.regimeRisk.has(market)) dataset.regimeRisk.set(market, evaluateRisk(points, REGIME_TARGET));
    risk = dataset.regimeRisk.get(market);
  } catch (error) {
    return regimeUnavailable(error.message);
  }
  const rows = dataset.results.rows.filter((row) => row.market === market && row.h === horizon);
  const marketFills = dataset.fills.filter((fill) => fill.market === market).length;
  const model = $('regime-model').value || 'hedge';
  const lens = evaluateRegimeLens(rows, risk, { model, bootstrap: 1000, includeFills: true });
  const sensitivity = regimeSensitivity(rows, risk);
  regimeLens = {
    ...lens,
    sensitivity,
    source: dataset.label,
    market,
    horizonMs: horizon,
    maxReferenceAgeMs: dataset.maxGapMs,
    marketFills,
    markoutMisses: dataset.results.misses.filter(miss => miss.market === market && miss.h === horizon),
  };
  $('regime-unavailable').hidden = true;
  $('regime-body').hidden = false;
  $('regime-export').disabled = false;
  $('regime-evidence-export').disabled = false;
  $('regime-scope').textContent = `${market} · ${horizonLabel(horizon)} markout · ${lens.model.label} · ${REGIME_TARGET.horizonMinutes}-minute absolute endpoint log move ≥ ${REGIME_TARGET.thresholdBps} bps`;

  const roleNames = { all: 'All fills', maker: 'Maker', taker: 'Taker', unknown: 'Unknown role' };
  const interval = (c) => (c.ciLow === null ? '' : ` (95% ${signed(c.ciLow)} to ${signed(c.ciHigh)})`);
  const cards = ['all', 'maker', 'taker'].filter((role) => lens.contrast[role]).map((role) => {
    const { gross, grossPerFill, abs } = lens.contrast[role];
    const card = document.createElement('article');
    card.className = 'case-stat';
    const title = document.createElement('h4');
    title.textContent = `${roleNames[role]}: turbulent − calm`;
    const big = document.createElement('p');
    big.className = 'case-number';
    big.dataset.sign = sign(gross.differenceBps);
    big.textContent = gross.differenceBps === null ? '—' : `${signed(gross.differenceBps)} bps`;
    const reading = document.createElement('p');
    reading.className = 'muted';
    reading.textContent = describeContrast(gross);
    const detail = document.createElement('p');
    detail.className = 'muted';
    detail.textContent = [
      grossPerFill.differenceBps === null ? '' : `Per fill, equal weight: ${measure(grossPerFill.differenceBps)}${interval(grossPerFill)}.`,
      abs.calmBps === null || abs.turbulentBps === null ? '' : `Mean |markout| ${abs.calmBps.toFixed(1)} → ${abs.turbulentBps.toFixed(1)} bps${interval(abs).replace('(95%', '(difference 95%')}.`,
    ].filter(Boolean).join(' ');
    card.append(title, big, reading, detail);
    return card;
  });
  $('regime-contrast').replaceChildren(...cards);

  const body = [];
  for (const role of ['all', 'maker', 'taker', 'unknown']) {
    const bands = lens.byRole[role];
    if (role === 'unknown' && !bands.some((band) => band.fills)) continue;
    bands.forEach((band, index) => {
      const row = document.createElement('tr');
      addCells(row, [
        [index === 0 ? roleNames[role] : ''], [`${band.label} (${band.rule})`], [count.format(band.fills)],
        [band.notionalShare === null ? '—' : share.format(band.notionalShare)],
        [signed(band.grossBps), band.grossBps], [signed(band.medianGrossBps), band.medianGrossBps],
        [band.absBps === null ? '—' : band.absBps.toFixed(2)], [signed(band.afterFeeBps), band.afterFeeBps],
      ]);
      body.push(row);
    });
  }
  $('regime-rows').replaceChildren(...body);

  const m = lens.coverage.missing;
  const abstained = m.warmup + m.lookback + m.outsideSeries;
  $('regime-coverage').textContent = `${count.format(lens.coverage.joined)} of ${count.format(marketFills)} ${market} fills joined. ${count.format(rows.length)} fills have a ${horizonLabel(horizon)} markout${abstained ? ` and ${count.format(abstained)} of those have no risk assignment (${m.warmup} warm-up, ${m.lookback} coverage gaps, ${m.outsideSeries} outside the price series)` : ''}. The lens uses all fill roles for this market; after-fee columns use known fees.`;
  $('regime-sensitivity').replaceChildren(...sensitivity.map((entry) => {
    const row = document.createElement('tr');
    const cell = (c) => (c?.differenceBps == null ? ['—'] : [measure(c.differenceBps), c.differenceBps]);
    addCells(row, [[entry.label], [count.format(entry.joined)], cell(entry.all), cell(entry.maker), cell(entry.taker)]);
    if (entry.model === model) row.className = 'selected-model';
    return row;
  }));
  $('regime-caveat').textContent = 'Bands use fixed probability cut-points that are not tuned to the data. The risk model sees prices only, never why you traded. Fills within the same hour share one price path, so intervals resample UTC hours and are unreliable with few hours. Nothing here shows that volatility caused a result, or that skipping those fills would have paid after costs.';
}
$('regime-model').addEventListener('change', () => { if (dataset) renderRegimeLens(); });
$('regime-evidence-export').addEventListener('click', () => {
  if (regimeLens) downloadJSON('markout-regime-evidence.json', regimeLens);
});
$('regime-export').addEventListener('click', () => {
  if (!regimeLens) return;
  const url = URL.createObjectURL(new Blob([regimeLensCSV(regimeLens)], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'markout-regime-lens.csv';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('regime-demo').addEventListener('click', () => load(() => {
  const { series, fills } = generatedRegimeExample();
  return {
    fills, series, horizons: phoenixHorizons, maxGapMs: 60_000, reviewHorizon: 300_000, title: 'Regime demo', label: 'GENERATED / PLANTED MAKER ADVERSE SELECTION',
    detail: 'Generated 1-minute closes and fills. Not a real market: makers are given adverse selection only in the stressed state',
  };
}, 'Generating the regime demo…'));
for (const button of sourceButtons) button.addEventListener('click', () => selectSource(button.dataset.source));
$('case-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const file = $('case-file').files[0];
  load(async () => {
    if (!file) throw new Error('Choose a historical case JSON file.');
    if (file.size > maxFileBytes + 1024 * 1024) throw new Error('The replay bundle exceeds 6 MB.');
    const parsed = await readReplayInput(await file.text());
    if (file.size > maxFileBytes && !parsed.digestVerified) throw new Error('A plain case JSON must fit within 5 MB.');
    return parsed;
  }, 'Opening the historical case…', showHistoricalCase);
});
$('case-generated').addEventListener('click', () => {
  load(() => ({ source: generatedFinancialReplay, generated: true }), 'Opening the generated case…', showHistoricalCase);
});
$('case-reference').addEventListener('change', () => {
  renderCaseLedger();
  renderReplayInspector();
});
$('case-cursor').addEventListener('input', () => setReplaySelection('snapshot', Number($('case-cursor').value)));
$('case-fill-index').addEventListener('change', () => {
  const input = $('case-fill-index');
  const index = Number(input.value) - 1;
  if (Number.isSafeInteger(index) && index >= 0 && index < historicalCase.replayFills.length) {
    setReplaySelection('fill', index);
  } else {
    input.value = replaySelection.kind === 'fill' ? replaySelection.index + 1 : '';
  }
});
for (const [id, step] of [['case-prev-fill', -1], ['case-next-fill', 1]]) {
  $(id).addEventListener('click', () => {
    setReplaySelection('fill', replaySelection.kind === 'fill' ? replaySelection.index + step : 0);
  });
}
$('simulation-form').addEventListener('submit', (event) => {
  event.preventDefault();
  loadSimulation();
});
function loadBundledSamples() {
  return load(async (signal) => {
    const [fillsCsv, pricesCsv] = await Promise.all(['./samples/fills.csv', './samples/prices.csv'].map((path) => fetchText(path, signal)));
    return sampleDataset(fillsCsv, pricesCsv);
  }, 'Loading bundled sample files…');
}
$('csv-sample').addEventListener('click', loadBundledSamples);
$('case-explore-sample').addEventListener('click', () => {
  selectSource('csv');
  loadBundledSamples();
});
$('csv-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const usePhoenix = event.submitter?.value === 'phoenix';
  const fillsFile = $('fills-file').files[0];
  const pricesFile = $('prices-file').files[0];
  const alternativeFile = $('comparison-prices-file').files[0];
  const minuteCloses = $('csv-resolution').value === '1m';
  const selectedAge = Number($('csv-age').value);
  load(async (signal) => {
    const fillsCsv = await fileText(fillsFile, 'fills');
    const phoenixFormat = isPhoenixTradeCSV(fillsCsv);
    const fills = fillsFromCSV(fillsCsv);
    if (fills.length > maxFills) throw new Error(`Import up to ${count.format(maxFills)} fills at a time. Split the export by date.`);
    let alternativeSeries;
    if (alternativeFile) {
      try {
        alternativeSeries = seriesFromCSV(await fileText(alternativeFile, 'comparison prices'));
      } catch (error) {
        throw new Error(`Comparison prices: ${error.message}`, { cause: error });
      }
    }
    if (usePhoenix) {
      if (!phoenixFormat) throw new Error('Fetching Phoenix prices requires a Phoenix-format fills CSV. Standard fills CSVs require a reference CSV.');
      const { series, label, detail, urls, maxGapMs, warnings } = await fetchPhoenixReference(fills, { signal });
      return {
        fills, series, horizons: phoenixHorizons, maxGapMs, title: 'Imported fills + Phoenix prices', label: 'USER-SUPPLIED FILLS',
        detail: [label, detail].filter(Boolean).join(' · '), urls, warnings, reviewHorizon: 300_000, referenceLabel: label,
        comparison: alternativeSeries ? { series: alternativeSeries, primaryLabel: label, alternativeLabel: alternativeFile.name } : null,
      };
    }
    const pricesCsv = await fileText(pricesFile, 'prices');
    return {
      fills, series: seriesFromCSV(pricesCsv), horizons: minuteCloses ? phoenixHorizons : DEFAULT_HORIZONS_MS, maxGapMs: selectedAge,
      title: phoenixFormat ? 'Phoenix-format fills' : 'Imported fills and prices', label: 'USER-SUPPLIED DATA',
      detail: minuteCloses ? '1-minute closes from your CSV' : 'Sampled prices from your CSV', reviewHorizon: minuteCloses ? 300_000 : 60_000, referenceLabel: pricesFile.name,
      comparison: alternativeSeries ? { series: alternativeSeries, primaryLabel: pricesFile.name, alternativeLabel: alternativeFile.name } : null,
    };
  }, usePhoenix ? 'Requesting market price history from Phoenix…' : 'Analyzing local files…');
});
function setResolutionAge() {
  $('csv-age').value = $('csv-resolution').value === '1m' ? '60000' : '1000';
}
$('csv-resolution').addEventListener('change', setResolutionAge);
const minuteReferenceNames = new Set(['phoenix-mark-closes-1m.csv', 'phoenix-trade-closes-1m.csv', 'markout-phoenix-prices.csv']);
function suggestMinuteResolution() {
  const filenames = ['prices-file', 'comparison-prices-file'].map((id) => $(id).files[0]?.name);
  if (filenames.some((name) => minuteReferenceNames.has(name))) {
    $('csv-resolution').value = '1m';
    setResolutionAge();
  }
}
$('prices-file').addEventListener('change', suggestMinuteResolution);
$('comparison-prices-file').addEventListener('change', suggestMinuteResolution);
$('market').addEventListener('change', refreshRoles);
$('position-account').addEventListener('change', renderPositionReview);
$('position-reference').addEventListener('change', renderPositionReview);
$('role').addEventListener('change', () => refreshReview());
$('trade-type').addEventListener('change', () => refreshReview());
$('horizon').addEventListener('change', () => refreshReview({ preserveFill: true }));
$('paired').addEventListener('change', () => refreshReview({ preserveFill: true }));
$('fill').addEventListener('change', renderFill);
for (const [id, direction] of [['prev-fills', -1], ['next-fills', 1]]) {
  $(id).addEventListener('click', () => {
    fillPage += direction;
    fillSelection = '';
    refreshFillPage();
  });
}
$('download').addEventListener('click', exportReview);
document.querySelector('.header-link').addEventListener('click', () => { $('method').open = true; });
new ResizeObserver(drawChart).observe($('chart').parentElement);
new ResizeObserver(drawCaseTrajectory).observe($('case-trajectory'));
window.addEventListener('apex-lab:redraw', () => {
  drawCaseTrajectory();
  drawChart();
});

selectSource('case');
$('simulation-case').value = 'maker';
const embeddedCase = $('embedded-case').textContent.trim();
if (embeddedCase) {
  $('case-load-help').textContent = 'The frozen replay opens offline. Load another case file to replace this view.';
  load(() => ({ source: JSON.parse(embeddedCase), frozen: true }), 'Opening the frozen replay…', showHistoricalCase);
} else {
  load(() => ({ source: generatedFinancialReplay, generated: true }), 'Opening the generated example…', showHistoricalCase);
}
