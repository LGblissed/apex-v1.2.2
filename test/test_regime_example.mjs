import test from 'node:test';
import assert from 'node:assert/strict';
import { generatedRegimeExample, REGIME_DEMO_MARKET } from '../samples/regime-example.js';
import { computeMarkouts } from '../markout.js';
import { evaluateRisk } from '../adapters/predictive-review.js';
import { evaluateRegimeLens, REGIME_TARGET } from '../adapters/regime-markout.js';

const build = (seed) => {
  const { series, fills } = generatedRegimeExample({ seed });
  const results = computeMarkouts(fills, series, [300_000], { maxGapMs: 60_000 });
  const risk = evaluateRisk(series[REGIME_DEMO_MARKET], REGIME_TARGET);
  const rows = results.rows.filter((r) => r.market === REGIME_DEMO_MARKET && r.h === 300_000);
  return { series, fills, rows, risk };
};

test('the generated demo is deterministic and minute-aligned', () => {
  const a = generatedRegimeExample();
  const b = generatedRegimeExample();
  assert.deepEqual(a.fills.slice(0, 20), b.fills.slice(0, 20));
  assert.equal(a.series[REGIME_DEMO_MARKET].length, b.series[REGIME_DEMO_MARKET].length);
  for (const p of a.series[REGIME_DEMO_MARKET]) assert.equal(p.ts % 60_000, 0);
});

test('the planted maker effect is detected in at least 3 of 4 seeds', () => {
  let makerDetected = 0;
  for (const seed of [20261208, 1, 2, 3]) {
    const { rows, risk } = build(seed);
    assert.ok(rows.length > 1000);
    const lens = evaluateRegimeLens(rows, risk, { model: 'hedge', bootstrap: 400 });
    const maker = lens.contrast.maker.gross;
    if (maker.differenceBps < 0 && maker.ciHigh < 0) makerDetected++;
  }
  assert.ok(makerDetected >= 3, `maker effect detected in ${makerDetected}/4 seeds`);
});
