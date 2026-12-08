import test from 'node:test';
import assert from 'node:assert/strict';
import { blockBootstrapMean, compareOnCommonIssues } from '../adapters/risk-compare.js';
import { evaluateRisk, generatedRiskSeries } from '../adapters/predictive-review.js';
import { evaluateMultiScale } from '../adapters/multiscale-risk.js';

test('block bootstrap is deterministic and brackets the mean', () => {
  const values = Array.from({ length: 400 }, (_, i) => Math.sin(i / 7) * 0.01 + 0.002);
  const a = blockBootstrapMean(values, { block: 12, replicates: 400, seed: 7 });
  const b = blockBootstrapMean(values, { block: 12, replicates: 400, seed: 7 });
  assert.deepEqual(a, b);
  assert.ok(a.low <= a.mean && a.mean <= a.high);
});

test('block bootstrap refuses an interval when there are too few blocks', () => {
  const r = blockBootstrapMean([0.1, 0.2, 0.3], { block: 24 });
  assert.equal(r.low, null);
  assert.equal(r.high, null);
  assert.ok(Math.abs(r.mean - 0.2) < 1e-12);
});

test('every model is scored on the same issues and rolling-60 is the reference', () => {
  const series = generatedRiskSeries();
  const risk = evaluateRisk(series, { horizonMinutes: 5, thresholdBps: 50 });
  let multi = null;
  try { multi = evaluateMultiScale(series, { horizonMinutes: 5, thresholdBps: 50 }); } catch { multi = null; }
  const compare = compareOnCommonIssues(risk, multi);
  assert.ok(compare.n > 0);
  assert.ok(compare.n <= risk.scored.length);
  const rolling = compare.models.find((m) => m.id === 'rolling60');
  assert.equal(rolling.brierGainVsRolling, null);
  for (const m of compare.models) {
    assert.ok(m.brier >= 0 && m.brier <= 1, m.id);
    assert.ok(m.logLoss >= 0, m.id);
  }
});

test('without a second engine the comparison falls back to the adaptive engine alone', () => {
  const risk = evaluateRisk(generatedRiskSeries(), { horizonMinutes: 5, thresholdBps: 50 });
  const compare = compareOnCommonIssues(risk, null);
  assert.equal(compare.n, risk.scored.length);
  assert.match(compare.population, /adaptive engine/);
  assert.ok(!compare.models.some((m) => m.id === 'ridge'));
});

test('a matching timestamp and outcome cannot pair predictions for different event definitions', () => {
  const series = generatedRiskSeries();
  const risk = evaluateRisk(series, { horizonMinutes: 5, thresholdBps: 50 });
  const multi = evaluateMultiScale(series, { horizonMinutes: 5, thresholdBps: 25 });
  assert.throws(() => compareOnCommonIssues(risk, multi), /same horizon and threshold/);
});

test('duplicates are rejected on either side, including adaptive-only comparisons', () => {
  const series = generatedRiskSeries();
  const risk = evaluateRisk(series);
  const ridge = evaluateMultiScale(series);
  const duplicated = result => ({ ...result, scored: [result.scored[0], ...result.scored] });
  assert.throws(() => compareOnCommonIssues(duplicated(risk), ridge), /duplicate adaptive scored issue/i);
  assert.throws(() => compareOnCommonIssues(duplicated(risk), null), /duplicate adaptive scored issue/i);
  assert.throws(() => compareOnCommonIssues(risk, duplicated(ridge)), /duplicate ridge scored issue/i);
});

test('same labels and UTC range cannot serve as price-series identity', () => {
  const series = generatedRiskSeries();
  const risk = evaluateRisk(series);
  const equivalent = evaluateMultiScale(series.map(point => ({ ...point })));
  assert.equal(compareOnCommonIssues(risk, equivalent).n, 120);
  const rescaled = evaluateMultiScale(series.map(point => ({ ...point, px: point.px * 2 })));
  assert.deepEqual(equivalent.scored.map(row => row.outcome), rescaled.scored.map(row => row.outcome));
  assert.throws(() => compareOnCommonIssues(risk, rescaled), /same minute price series/i);
  assert.throws(() => compareOnCommonIssues(JSON.parse(JSON.stringify(risk)), equivalent), /computed by both engines in this session/i);
});

test('scored rows require chronological grid, valid maturity, binary labels and finite probabilities', () => {
  const risk = evaluateRisk(generatedRiskSeries());
  for (const [change, error] of [
    [{ ts: risk.scored[0].ts + 1 }, /issue or maturity clock/i],
    [{ maturity: risk.scored[0].maturity - 1 }, /issue or maturity clock/i],
    [{ outcome: true }, /outcome or probability/i],
    [{ pModel: NaN }, /outcome or probability/i],
  ]) {
    const scored = [{ ...risk.scored[0], ...change }, ...risk.scored.slice(1)];
    assert.throws(() => compareOnCommonIssues({ ...risk, scored }, null), error);
  }
});
