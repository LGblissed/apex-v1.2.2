import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeMarkouts, feeBpsOf, pairedRows, priceAt, summarize, summarizeBy, synthetic,
} from '../markout.js';
import { fetchPhoenixReference, fillsFromCSV } from '../adapters/sources.js';

const point = (ts, px) => ({ ts, px });
const fill = (attributes = {}) => ({ ts: 1000, market: 'SOL', side: 'buy', px: 100, qty: 1, ...attributes });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

test('as-of finds exact and prior prices and rejects stale points', () => {
  const prices = [point(10, 1), point(20, 2), point(30, 3)];
  assert.equal(priceAt(prices, 20), 2);
  assert.equal(priceAt(prices, 25, 5), 2);
  assert.equal(priceAt(prices, 25, 4), null);
  assert.equal(priceAt(prices, 9), null);
  assert.equal(priceAt([], 9), null);
  assert.equal(priceAt(prices, 31), null);
  assert.equal(priceAt([point(0, 100), point(90_000, 200)], 60_001), null);
  assert.equal(priceAt([point(0, 100), point(90_000, 200)], 60_000), 100);
});

test('a short horizon requires a fresh observation strictly after execution', () => {
  const references = { SOL: [point(0, 100), point(1000, 101), point(2001, 102)] };
  const withSimultaneousOnly = computeMarkouts([fill()], references, [1_000], { maxGapMs: 60_000 });
  assert.equal(withSimultaneousOnly.misses[0].reason, 'preFillReference');
  assert.throws(() => computeMarkouts([fill()], references, [1_000], { maxGapMs: Infinity }), /finite and nonnegative/);
});

test('markout attributes execution versus prior reference and subsequent drift', () => {
  const prior = point(900, 99);
  const sameTime = point(1000, 80);
  const outcome = point(1090, 102);
  const following = point(1110, 50);
  const prices = { SOL: [following, sameTime, prior, outcome] };
  const fills = [fill({ feeBps: 4 }), fill({ side: 'sell', feeBps: -2 })];
  const { rows, coverage } = computeMarkouts(fills, prices, [100], { maxGapMs: 100 });
  const [buy, sell] = rows;
  assert.equal(buy.refTs, 1090);
  assert.equal(buy.refPx, 102);
  assert.equal(buy.refAgeMs, 10);
  assert.equal(buy.entryRefTs, 900);
  assert.equal(buy.entryRefPx, 99);
  close(buy.grossBps, 200);
  close(buy.entryBps, -100);
  close(buy.driftBps, 300);
  close(buy.entryBps + buy.driftBps, buy.grossBps);
  close(buy.afterEntryFeeBps, 196);
  close(sell.grossBps, -200);
  close(sell.entryBps, 100);
  close(sell.driftBps, -300);
  close(sell.afterEntryFeeBps, -198);
  assert.equal(coverage[0].maxReferenceAgeMs, 10);
});

test('fees distinguish unknown, explicit zero, positive cost and maker rebate', () => {
  assert.equal(feeBpsOf(fill()), null);
  assert.equal(feeBpsOf(fill({ feeBps: 0 })), 0);
  assert.equal(feeBpsOf(fill({ qty: 2, feeQuote: 0.1 })), 5);
  assert.equal(feeBpsOf(fill({ feeBps: -1 })), -1);
  const prices = { SOL: [point(0, 100), point(2000, 101)] };
  const { rows, coverage } = computeMarkouts([fill(), fill({ feeBps: 0 })], prices, [1000]);
  assert.equal(rows[0].afterEntryFeeBps, null);
  assert.equal(rows[1].afterEntryFeeBps, rows[1].grossBps);
  assert.equal(coverage[0].feeKnown, 1);
  const [unknown] = summarize([rows[0]]);
  assert.equal(unknown.meanAfterEntryFeeBps, null);
});

test('coverage accounts for every unmatched opportunity without extrapolation', () => {
  const prices = {
    SOL: [point(1100, 110)],
    BTC: [point(0, 90), point(900, 90), point(1000, 100), point(1020, 103), point(1200, 120)],
    ETH: [point(0, 100), point(1200, 120)],
    DOGE: [point(1005, 101), point(1005, 102), point(1200, 120)],
  };
  const fills = [
    fill({ market: 'MISSING' }), fill({ ts: 0 }), fill({ ts: 1190, market: 'BTC' }),
    fill({ market: 'BTC' }), fill({ market: 'ETH' }), fill({ market: 'DOGE' }),
    fill({ ts: 1100, market: 'ETH' }),
  ];
  const { rows, dropped, misses, coverage } = computeMarkouts(fills, prices, [100], { maxGapMs: 30 });
  assert.equal(rows.length, 1);
  assert.equal(dropped, 6);
  assert.deepEqual(misses.map((m) => m.reason), [
    'missingMarket', 'beforeSeries', 'beyondSeries', 'staleReference',
    'preFillReference', 'staleReference',
  ]);
  assert.equal(rows[0].entryBps, null);
  assert.equal(rows[0].entryReason, 'staleReference');
  assert.deepEqual(coverage[0], {
    h: 100, attempted: 7, matched: 1, missingMarket: 1, beforeSeries: 1, beyondSeries: 1,
    staleReference: 2, preFillReference: 1, ambiguousReference: 0,
    feeKnown: 0, decomposed: 0, maxReferenceAgeMs: 0,
  });
});

test('simultaneous different prices are ambiguous while equal duplicates are harmless', () => {
  const prices = { SOL: [point(900, 100), point(1100, 102), point(1100, 101), point(1200, 105)] };
  assert.equal(computeMarkouts([fill()], prices, [100]).misses[0].reason, 'ambiguousReference');
  const reversed = { SOL: prices.SOL.toReversed() };
  assert.equal(computeMarkouts([fill()], reversed, [100]).misses[0].reason, 'ambiguousReference');
  const duplicate = { SOL: [point(900, 100), point(1100, 102), point(1100, 102)] };
  const row = computeMarkouts([fill()], duplicate, [100]).rows[0];
  assert.equal(row.refPx, 102);
});

test('valid outcome survives an ambiguous entry reference', () => {
  const prices = { SOL: [point(900, 100), point(900, 102), point(1100, 102)] };
  const row = computeMarkouts([fill()], prices, [100]).rows[0];
  assert.equal(row.entryBps, null);
  assert.equal(row.driftBps, null);
  assert.equal(row.entryReason, 'ambiguousReference');
  close(row.grossBps, 200);
});

test('summary computes fee and attribution effects on their matching subsets', () => {
  const prices = { SOL: [point(900, 98), point(1100, 102), point(1200, 102)] };
  const fills = [fill({ px: 100, qty: 3, feeBps: 5, liquidity: 'maker' }), fill({ ts: 900, px: 105 })];
  const { rows } = computeMarkouts(fills, prices, [200]);
  const [summary] = summarize(rows);
  assert.equal(summary.n, 2);
  close(summary.meanGrossBps, 300 / 405 * 200 + 105 / 405 * (-3 / 105 * 10_000));
  close(summary.meanGrossWithFeeBps - summary.meanFeeBps, summary.meanAfterEntryFeeBps);
  close(summary.meanEntryBps + summary.meanDriftBps, summary.meanGrossWithEntryBps);
  assert.equal(summary.feeKnown, 1);
  assert.equal(summary.decomposed, 1);
  const [equal] = summarize(rows, { weight: 'equal' });
  close(equal.meanGrossBps, (200 - 3 / 105 * 10_000) / 2);
  assert.equal(summarizeBy(rows, 'liquidity').maker[0].n, 1);
});

test('paired horizons hold the same fills and exclude incomplete outcomes', () => {
  const prices = { SOL: [point(900, 100), point(1100, 101), point(1200, 102), point(1300, 103)] };
  const { rows } = computeMarkouts([fill(), fill({ ts: 1150 })], prices, [100, 200]);
  assert.deepEqual(rows.map((r) => [r.i, r.h]), [[0, 100], [0, 200], [1, 100]]);
  assert.deepEqual(pairedRows(rows, [100, 200]).map((r) => [r.i, r.h]), [[0, 100], [0, 200]]);
  assert.equal(pairedRows(rows, [100]).length, 2);
  assert.deepEqual(pairedRows(rows, [100, 300]), []);
});

test('scaling the quote unit and splitting a fill preserve notional-weighted results', () => {
  const prices = { SOL: [point(900, 100), point(1100, 101)] };
  const fills = [fill({ qty: 4, feeQuote: 0.1 }), fill({ side: -1, feeBps: 2 })];
  const [base] = summarize(computeMarkouts(fills, prices, [100]).rows);
  const split = [
    fill({ qty: 1, feeQuote: 0.025 }), fill({ qty: 3, feeQuote: 0.075 }), fills[1],
  ];
  const scaledPrices = { SOL: prices.SOL.map(({ ts, px }) => point(ts, 100 * px)) };
  const scaledFills = split.map((f) => ({ ...f, px: f.px * 100, feeQuote: f.feeQuote == null ? null : f.feeQuote * 100 }));
  const [different] = summarize(computeMarkouts(scaledFills, scaledPrices, [100]).rows);
  close(base.meanGrossBps, different.meanGrossBps);
  close(base.meanAfterEntryFeeBps, different.meanAfterEntryFeeBps);
  close(base.meanDriftBps, different.meanDriftBps);
});

test('invalid inputs fail explicitly and suspicious market labels are treated as data', () => {
  const prices = { SOL: [point(1100, 101)] };
  for (const invalid of [
    fill({ ts: NaN }), fill({ px: Infinity }), fill({ qty: 0 }), fill({ market: '' }),
    fill({ side: 'unknown' }), fill({ feeBps: '0' }), fill({ feeQuote: NaN }),
  ]) {
    assert.throws(() => computeMarkouts([invalid], prices, [100]));
  }
  assert.throws(() => computeMarkouts([fill()], { SOL: [point(1100, 0)] }, [100]), /Invalid reference point/);
  assert.throws(() => computeMarkouts([fill()], prices, [100, 100]), /Horizons/);
  assert.throws(() => computeMarkouts([fill()], prices, [100], { maxGapMs: -1 }), /reference age/);
  const special = [fill({ market: '__proto__', liquidity: '__proto__' })];
  assert.equal(computeMarkouts(special, prices, [100]).coverage[0].missingMarket, 1);
  const { rows } = computeMarkouts(special, { ['__proto__']: prices.SOL }, [100]);
  assert.equal(summarizeBy(rows, 'liquidity').__proto__[0].n, 1);
});

test('seeded simulator creates an explicit adverse maker scenario', () => {
  const simulation = synthetic({ seed: 6, nFills: 4000, makerShare: 0.5, adverse: 0.7, adverseHorizonMs: 10_000 });
  const { rows } = computeMarkouts(simulation.fills, simulation.series, [10_000]);
  const { maker, taker } = summarizeBy(rows, 'liquidity');
  assert.ok(maker[0].meanGrossBps < -1.5);
  assert.ok(Math.abs(taker[0].meanGrossBps) < 1);
});

test('native Phoenix fill and modeled mark closes join without candle look-ahead', async (t) => {
  const minute = 60_000;
  const barOpen = Date.parse('2026-12-02T12:03:00Z');
  const native = [
    'timestamp,market,type,action,size,price,fee_usdc,realized_pnl_usdc',
    '2026-12-02T12:03:10.123456Z,SOL,market,close_short,0.2,100,0.01,2',
  ].join('\n');
  t.mock.method(globalThis, 'fetch', async (url) => Response.json({
    symbol: 'SOL',
    timeframe: '1m',
    from: Number(url.searchParams.get('from')),
    to: Number(url.searchParams.get('to')),
    page: { hasMore: false },
    bars: [
      { time: barOpen - minute, isFinal: true, markClose: 99 },
      { time: barOpen, isFinal: true, markClose: 102 },
      { time: barOpen + minute, isFinal: true, markClose: 110 },
    ],
  }));
  const fills = fillsFromCSV(native);
  const source = await fetchPhoenixReference(fills, { nowMs: barOpen + 30 * minute });
  const { rows, misses } = computeMarkouts(fills, source.series, [10_000, minute], { maxGapMs: source.maxGapMs });
  assert.equal(misses[0].reason, 'preFillReference');
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.side, 1);
  assert.equal(row.entryRefTs, barOpen);
  assert.equal(row.refTs, barOpen + minute);
  assert.equal(row.refAgeMs, 10_123);
  close(row.feeBps, 5);
  close(row.grossBps, 200);
  close(row.entryBps, -100);
  close(row.driftBps, 300);
  close(row.afterEntryFeeBps, 195);
});
