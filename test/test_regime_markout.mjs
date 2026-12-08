import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generatedRiskSeries, evaluateRisk } from '../adapters/predictive-review.js';
import { computeMarkouts } from '../markout.js';
import {
  evaluateRegimeLens, regimeSensitivity, regimeOf, regimeLensCSV, describeContrast, REGIME_TARGET, REGIME_BANDS, REGIME_PROTOCOL,
} from '../adapters/regime-markout.js';

const MIN = 60_000;
const STEP = 5 * MIN;
const series = generatedRiskSeries(413, true, 4000);

// A deterministic fill stream over the generated minute series; the roles alternate.
function makeFills(points, { every = 7, offsetMs = 15_000 } = {}) {
  const fills = [];
  for (let i = 400; i < points.length - 30; i += every) {
    fills.push({
      ts: points[i].ts + offsetMs, market: 'GEN', side: i % 2 ? 'buy' : 'sell', px: points[i].px * (1 + ((i % 5) - 2) * 1e-4),
      qty: 1 + (i % 4), feeBps: i % 3 === 0 ? null : 1, liquidity: i % 4 === 0 ? 'maker' : i % 4 === 1 ? 'taker' : 'unknown',
    });
  }
  return fills;
}
const outcomesFor = (fills, points, h = 5 * MIN) => computeMarkouts(fills, { GEN: points }, [h], { maxGapMs: MIN });

test('regime bands are fixed cut-points and classify the boundaries as documented', () => {
  assert.equal(regimeOf(0), 'calm');
  assert.equal(regimeOf(0.0299999), 'calm');
  assert.equal(regimeOf(0.03), 'moderate');
  assert.equal(regimeOf(0.1199999), 'moderate');
  assert.equal(regimeOf(0.12), 'turbulent');
  assert.equal(regimeOf(1), 'turbulent');
  assert.throws(() => regimeOf(Number.NaN));
  assert.throws(() => regimeOf(1.01));
  assert.deepEqual(REGIME_TARGET, { horizonMinutes: 5, thresholdBps: 50 });
  assert.equal(REGIME_BANDS.length, 3);
});

test('arithmetic: table cells equal a hand computation on fabricated probabilities and outcomes', () => {
  // Fabricated grid emissions with probabilities chosen to exercise each band.
  const risk = {
    protocol: { version: 'risk-event/2', ...REGIME_TARGET },
    issues: [0.01, 0.05, 0.2, 0.2].map((p, i) => ({ ts: i * STEP, maturity: (i + 1) * STEP, pModel: p })),
    minuteCloses: new Set(Array.from({ length: 16 }, (_, i) => i * MIN)),
    range: { startMs: 0, endMs: 3 * STEP },
  };
  const row = (i, ts, notional, grossBps, afterEntryFeeBps, liquidity) => ({ i, ts, notional, grossBps, afterEntryFeeBps, feeBps: 1, liquidity });
  const rows = [
    row(0, MIN, 100, 10, 9, 'maker'),
    row(1, STEP + 5, 300, -4, null, 'maker'),
    row(2, 2 * STEP + 1, 200, -30, -31, 'taker'),
    row(3, 3 * STEP, 100, 20, 19, 'maker'), // exactly on the grid: previous issue
  ];
  const lens = evaluateRegimeLens(rows, risk, { model: 'hedge', bootstrap: 0 });
  assert.equal(lens.protocol, REGIME_PROTOCOL);
  assert.deepEqual(lens.coverage, { outcomes: 4, joined: 4, missing: { warmup: 0, lookback: 0, outsideSeries: 0 } });
  const cell = (role, band) => lens.byRole[role].find((b) => b.id === band);
  assert.equal(cell('maker', 'calm').fills, 1);
  assert.equal(cell('maker', 'calm').grossBps, 10);
  assert.equal(cell('maker', 'moderate').grossBps, -4);
  assert.equal(cell('maker', 'moderate').afterFeeBps, null);              // no fee-known fill in that cell
  assert.equal(cell('maker', 'turbulent').grossBps, 20);
  assert.equal(cell('taker', 'turbulent').grossBps, -30);
  assert.equal(cell('all', 'turbulent').fills, 2);
  assert.ok(Math.abs(cell('all', 'turbulent').grossBps - (-30 * 200 + 20 * 100) / 300) < 1e-12);
  assert.ok(Math.abs(cell('all', 'turbulent').absBps - (30 * 200 + 20 * 100) / 300) < 1e-12);
  assert.equal(cell('all', 'turbulent').medianGrossBps, -5);
  assert.ok(Math.abs(cell('all', 'turbulent').notionalShare - 300 / 700) < 1e-12);
  // roles partition 'all'
  for (const band of ['calm', 'moderate', 'turbulent']) {
    const sum = ['maker', 'taker', 'unknown'].reduce((s, role) => s + cell(role, band).fills, 0);
    assert.equal(sum, cell('all', band).fills);
  }
});

test('join integrity on a real minute series: every outcome is joined or counted missing, never dropped silently', () => {
  const fills = makeFills(series);
  const out = outcomesFor(fills, series);
  const risk = evaluateRisk(series, REGIME_TARGET);
  const lens = evaluateRegimeLens(out.rows, risk, { model: 'hedge', bootstrap: 0 });
  const missing = lens.coverage.missing.warmup + lens.coverage.missing.lookback + lens.coverage.missing.outsideSeries;
  assert.equal(lens.coverage.outcomes, out.rows.length);
  assert.equal(lens.coverage.joined + missing, out.rows.length);
  assert.ok(lens.coverage.joined > 300);
  const total = lens.byRole.all.reduce((s, b) => s + b.fills, 0);
  assert.equal(total, lens.coverage.joined);
});

test('strictly pre-fill and prefix-invariant: future prices cannot change earlier joins or their outcomes', () => {
  const cut = series[2500].ts;
  const fills = makeFills(series).filter((f) => f.ts + 6 * MIN <= cut);
  const early = series.filter((p) => p.ts <= cut);
  const altered = series.map((p) => (p.ts <= cut ? p : { ...p, px: p.px * 7 }));
  const run = (points) => {
    const out = outcomesFor(fills, points);
    return evaluateRegimeLens(out.rows, evaluateRisk(points, REGIME_TARGET), { model: 'rough', bootstrap: 0, includeFills: true });
  };
  const a = run(early), b = run(altered);
  assert.deepEqual(a.fills, b.fills);
  assert.deepEqual(a.byRole, b.byRole);
  const risk = evaluateRisk(early, REGIME_TARGET);
  const scored = new Map(risk.scored.map((s) => [s.ts, s]));
  for (const j of a.fills) {
    assert.ok(j.issueAt < j.ts && j.ts <= j.riskMaturesAt);
    assert.equal(j.issueAt % STEP, 0);
    assert.equal(j.p, scored.get(j.issueAt).pRough);
    assert.equal(j.riskAgeMs, j.ts - j.issueAt);
    assert.ok(j.refTs > j.ts);
  }
});

test('the model is explicit: different models give the same outcomes, may differ in bands, and never swap silently', () => {
  const fills = makeFills(series);
  const out = outcomesFor(fills, series);
  const risk = evaluateRisk(series, REGIME_TARGET);
  const hedge = evaluateRegimeLens(out.rows, risk, { model: 'hedge', bootstrap: 0, includeFills: true });
  const rough = evaluateRegimeLens(out.rows, risk, { model: 'rough', bootstrap: 0, includeFills: true });
  assert.equal(hedge.model.id, 'hedge');
  assert.equal(rough.model.id, 'rough');
  assert.deepEqual(hedge.fills.map((j) => [j.i, j.grossBps]), rough.fills.map((j) => [j.i, j.grossBps])); // same audited outcomes
  assert.ok(hedge.fills.some((j, k) => j.p !== rough.fills[k].p));                                           // different forecasts
  assert.throws(() => evaluateRegimeLens(out.rows, risk, { model: 'sonnet-secret' }), /Unknown risk model/);
  const sens = regimeSensitivity(out.rows, risk);
  assert.deepEqual(sens.map((s) => s.model), ['hedge', 'rough', 'roughA3', 'ewma', 'rolling60']);
  assert.ok(sens.every((s) => s.joined > 300));
});

test('after a data gap the lens waits for an eligible grid issue', () => {
  const gapStart = 2000, gapEnd = 2100;
  const gapped = series.filter((_, i) => i < gapStart || i > gapEnd);
  const resume = series[gapEnd + 1].ts;
  const risk = evaluateRisk(gapped, REGIME_TARGET);
  const during = { i: 0, ts: resume + 3 * MIN, notional: 100, grossBps: 1, afterEntryFeeBps: 1, feeBps: 0, liquidity: 'maker' };
  const later = { i: 1, ts: resume + 40 * MIN, notional: 100, grossBps: 1, afterEntryFeeBps: 1, feeBps: 0, liquidity: 'maker' };
  const lens = evaluateRegimeLens([during, later], risk, { model: 'hedge', bootstrap: 0, includeFills: true });
  assert.equal(lens.coverage.missing.lookback, 1);
  assert.equal(lens.coverage.joined, 1);
  assert.equal(lens.fills[0].i, 1);
  assert.equal(lens.unjoined[0].reason, 'lookback');
  const first = risk.issues.find((issue) => issue.ts >= resume);
  assert.equal(first.ts, Math.ceil((resume + 15 * MIN) / STEP) * STEP);
});

test('an off-grid gap disqualifies the next fill without rewriting the earlier emitted probability', () => {
  const at = series[2000].ts;
  assert.equal(at % STEP, 0);
  const hole = at + MIN;
  const risk = evaluateRisk(series.filter((p) => p.ts !== hole), REGIME_TARGET);
  const row = (i, ts) => ({ i, ts, notional: 100, grossBps: 1, afterEntryFeeBps: 1, feeBps: 0, liquidity: 'maker' });
  const lens = evaluateRegimeLens([row(0, at), row(1, hole), row(2, hole + 1)], risk, { bootstrap: 0, includeFills: true });
  const issue = risk.issues.find((i) => i.ts === at);
  assert.deepEqual(lens.fills.map((f) => f.issueAt), [at - STEP, at]);
  assert.equal(lens.fills[1].p, issue.pModel);
  assert.equal(lens.unjoined[0].i, 2);
  assert.equal(lens.unjoined[0].reason, 'lookback');
});

test('bootstrap is deterministic, labelled as descriptive, and absent when there are too few blocks', () => {
  const fills = makeFills(series);
  const out = outcomesFor(fills, series);
  const risk = evaluateRisk(series, REGIME_TARGET);
  const a = evaluateRegimeLens(out.rows, risk, { model: 'hedge', bootstrap: 300, seed: 5 });
  const b = evaluateRegimeLens(out.rows, risk, { model: 'hedge', bootstrap: 300, seed: 5 });
  const c = evaluateRegimeLens(out.rows, risk, { model: 'hedge', bootstrap: 300, seed: 6 });
  assert.deepEqual(a.contrast, b.contrast);
  assert.notDeepEqual(a.contrast.all.gross.ciLow, c.contrast.all.gross.ciLow);
  const g = a.contrast.all.gross;
  if (g.ciLow !== null) assert.ok(g.ciLow <= g.differenceBps + 1e-9 || g.ciHigh >= g.differenceBps - 1e-9);
  assert.match(a.method, /Descriptive only/);
  // too few hourly blocks -> no interval is reported
  const few = evaluateRegimeLens(out.rows.slice(0, 12), risk, { model: 'hedge', bootstrap: 300 });
  for (const role of Object.values(few.contrast)) assert.equal(role.gross.ciLow, null);
});

test('plain-language reading never claims more than the interval supports', () => {
  assert.match(describeContrast(null), /Not enough fills/);
  const inconclusive = { differenceBps: -17.2, ciLow: -53.5, ciHigh: 11.4, blocks: 99 };
  assert.match(describeContrast(inconclusive), /includes zero, so the sign is not established/);
  const established = { differenceBps: -18.3, ciLow: -44.3, ciHigh: -2.1, blocks: 117 };
  assert.match(describeContrast(established), /excludes zero/);
  assert.match(describeContrast({ differenceBps: 3, ciLow: null, ciHigh: null, blocks: 4 }), /no interval/);
});

test('CSV export has one row per role and regime', () => {
  const fills = makeFills(series);
  const out = outcomesFor(fills, series);
  const lens = evaluateRegimeLens(out.rows, evaluateRisk(series, REGIME_TARGET), { model: 'hedge', bootstrap: 0 });
  const lines = regimeLensCSV(lens).trim().split('\n');
  assert.equal(lines.length, 1 + 4 * 3);
  assert.match(lines[0], /^role,regime,rule,fills,notional/);
});
