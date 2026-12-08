import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundedMarkout, compareHorizonOutcomes } from '../adapters/horizon-review.js';
import { computeMarkouts } from '../markout.js';

const early = 60_000;
const late = 300_000;
const price = 100;
const closeTo = (value, target) => assert.ok(Math.abs(value - target) < 1e-10, value + ' !== ' + target);
const entry = (i, qty, side = 'buy') => ({ i, fill: { px: price, qty, side } });
const mark = (i, h, grossBps) => ({ i, h, grossBps, refPx: price * (1 + grossBps / 10_000) });

test('opposite conclusions from changing membership and from following the same fill', () => {
  const entries = [entry(0, 1), entry(1, 1)];
  const rows = [mark(0, early, 10), mark(1, early, -30), mark(0, late, 5)];
  const result = compareHorizonOutcomes(entries, rows, early, late);
  assert.equal(result.fromMatched, 2);
  assert.equal(result.toMatched, 1);
  assert.equal(result.paired, 1);
  assert.equal(result.pairedNotionalShare, 0.5);
  assert.equal(result.meanFromBps, 10);
  assert.equal(result.meanToBps, 5);
  closeTo(result.meanChangeBps, -5);
  assert.equal(result.changeWithDifferentFillsBps, 15);
});

test('count coverage can hide the notional weight that drives uncertainty', () => {
  const entries = Array.from({ length: 10 }, (_, i) => entry(i, i === 9 ? 11 : 1));
  const rows = entries.slice(0, 9).map(({ i }) => mark(i, late, 10));
  const result = boundedMarkout(entries, rows, late, 20);
  assert.equal(result.matched, 9);
  assert.equal(result.attempted, 10);
  closeTo(result.observedNotionalShare, 0.45);
  closeTo(result.lowerBps, -6.5);
  closeTo(result.upperBps, 15.5);
  closeTo(result.missingMeanForZeroBps, -90 / 11);
});

test('bounds are attained by endpoint completions and observed tails are capped', () => {
  const entries = [entry(0, 1), entry(1, 4)];
  const observed = [mark(0, late, 200)];
  const uncertainty = boundedMarkout(entries, observed, late, 50);
  assert.equal(uncertainty.clipped, 1);
  closeTo(uncertainty.matchedMeanBps, 50);
  closeTo(uncertainty.lowerBps, -30);
  closeTo(uncertainty.upperBps, 50);
  const low = boundedMarkout(entries, [...observed, mark(1, late, -60)], late, 50);
  const high = boundedMarkout(entries, [...observed, mark(1, late, 60)], late, 50);
  closeTo(low.lowerBps, uncertainty.lowerBps);
  closeTo(high.upperBps, uncertainty.upperBps);
  assert.equal(low.lowerBps, low.upperBps);
  assert.equal(high.lowerBps, high.upperBps);
});

test('known fill fees cancel from paired changes and repeated horizon is exactly zero', () => {
  const fill = { ts: 100, market: 'X', px: 100, qty: 1, side: 'sell', feeBps: 14 };
  const prices = { X: [{ ts: 50, px: 103 }, { ts: 100 + early, px: 102 }, { ts: 100 + late, px: 99 }] };
  const { rows } = computeMarkouts([fill], prices, [early, late]);
  const entries = [{ i: 0, fill }];
  const result = compareHorizonOutcomes(entries, rows, early, late);
  closeTo(result.meanChangeBps, rows[1].afterEntryFeeBps - rows[0].afterEntryFeeBps);
  assert.equal(compareHorizonOutcomes(entries, rows, late, late).meanChangeBps, 0);
});

test('no observations leave the whole cap possible and missing cohorts stay unavailable', () => {
  const entries = [entry(0, 1)];
  const bound = boundedMarkout(entries, [], late);
  assert.equal(bound.matchedMeanBps, null);
  assert.equal(bound.lowerBps, -50);
  assert.equal(bound.upperBps, 50);
  assert.equal(boundedMarkout([], [], late).lowerBps, null);
  assert.equal(compareHorizonOutcomes(entries, [mark(0, early, 10)], early, late).meanChangeBps, null);
  assert.throws(() => boundedMarkout(entries, [mark(0, late, 5), mark(0, late, 6)], late), /distinct/);
});
