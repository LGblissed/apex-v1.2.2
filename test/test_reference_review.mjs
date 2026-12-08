import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareReferences, describeConcentration } from '../adapters/reference-review.js';

const horizon = 60_000;
const block = 900_000;
const at = (i, qty, side = 'buy', ts = 0) => ({ i, fill: { px: 100, qty, side, ts } });
const outcome = (i, refPx, side = 1, refTs = horizon) => ({
  i, h: horizon, refPx, refTs, grossBps: 100 * side * (refPx - 100),
});

test('benchmark comparison holds membership fixed when each reference misses different fills', () => {
  const fills = [at(0, 1), at(1, 3), at(2, 6)];
  const a = [outcome(0, 110), outcome(1, 99)];
  const b = [outcome(1, 101), outcome(2, 120)];
  const result = compareReferences(fills, a, b, horizon);
  assert.equal(result.matchedA, 2);
  assert.equal(result.matchedB, 2);
  assert.equal(result.paired, 1);
  assert.ok(Math.abs(result.pairedNotionalShare - 0.3) < 1e-12);
  assert.equal(result.meanABps, -100);
  assert.equal(result.meanBBps, 100);
  assert.equal(result.meanDifferenceBps, 200);
  assert.equal(result.meanAbsoluteDifferenceBps, 200);
  assert.equal(result.oppositeSigns, 1);
});

test('absolute differences surface cancelled effects and track disagreements in reference time', () => {
  const fills = [at(0, 1), at(1, 1, 'sell'), at(2, 1)];
  const a = [outcome(0, 99), outcome(1, 99, -1), outcome(2, 100)];
  const b = [outcome(0, 101), outcome(1, 101, -1, 58_000), outcome(2, 100)];
  const result = compareReferences(fills, a, b, horizon);
  assert.equal(result.meanDifferenceBps, 0);
  assert.equal(result.meanAbsoluteDifferenceBps, 400 / 3);
  assert.equal(result.oppositeSigns, 2);
  assert.equal(result.differentReferenceTimes, 1);
  assert.equal(result.maxReferenceSeparationMs, 2_000);
});

test('absent overlap is unavailable, while identical observations yield measured zero', () => {
  const fills = [at(0, 1), at(1, 1)];
  const row = outcome(0, 99);
  const noOverlap = compareReferences(fills, [row], [outcome(1, 98)], horizon);
  assert.equal(noOverlap.paired, 0);
  assert.equal(noOverlap.meanDifferenceBps, null);
  assert.equal(noOverlap.maxReferenceSeparationMs, null);
  const same = compareReferences(fills, [row], [row], horizon);
  assert.equal(same.meanDifferenceBps, 0);
  assert.equal(same.maxReferenceSeparationMs, 0);
  assert.throws(() => compareReferences(fills, [row, row], [row], horizon), /distinct/);
});

test('notional concentration is invariant to splitting a matched fill in one block', () => {
  const original = describeConcentration(
    [at(0, 3), at(1, 1, 'buy', block), at(2, 100)],
    [outcome(0, 99), outcome(1, 99)], horizon, block,
  );
  const split = describeConcentration(
    [at(0, 2), at(1, 1), at(2, 1, 'buy', block)],
    [outcome(0, 99), outcome(1, 99), outcome(2, 99)], horizon, block,
  );
  assert.equal(original.occupiedBlocks, 2);
  assert.equal(original.largestBlockNotionalShare, 0.75);
  assert.equal(original.largestBlockStartMs, 0);
  assert.equal(original.notionalEquivalentBlocks, 1.6);
  assert.equal(split.notionalEquivalentBlocks, original.notionalEquivalentBlocks);
});
