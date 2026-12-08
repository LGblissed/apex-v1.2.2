import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fetchPhoenixReference, fillsFromCSV, isPhoenixTradeCSV, seriesFromCSV } from '../adapters/sources.js';

const header = '"timestamp","market","type","action","size","price","fee_usdc","realized_pnl_usdc"';
const generic = 'ts,market,side,px,qty,fee_bps,liquidity';
const ts = Date.parse('2026-12-02T12:03:10.123Z');
const nowMs = ts + 30 * 60_000;
const fill = { market: 'SOL', ts };

function mockCandles(t, makePayload) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin, 'https://perp-api.phoenix.trade');
    assert.equal(url.pathname, '/v1/candles_v2/SOL');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.redirect, 'error');
    const request = Object.fromEntries(url.searchParams);
    assert.equal(request.includePartial, 'false');
    assert.equal(request.timeframe, '1m');
    const from = Number(request.from);
    const to = Number(request.to);
    assert.equal(from % 60_000, 0);
    assert.equal(to % 60_000, 0);
    assert.ok(from < ts && to > ts + 15 * 60_000);
    return Response.json(makePayload({ symbol: 'SOL', timeframe: '1m', from, to, page: { hasMore: false } }));
  });
}

test('native Phoenix CSV maps sides, absolute size and observed fees without inventing liquidity', () => {
  const rows = [
    '"2026-12-02T12:03:10.123456Z","SOL","market","close_short",0.2,100,0.01,2',
    '"2026-12-02T12:03:11.000001Z","kBONK","limit","open_short",5,10,-0.001,0',
    '"2026-12-02T12:03:12Z","SOL","limit","open_long",0.25,100,0,0',
    '"2026-12-02T12:03:13Z","SOL","limit","close_long",0.25,100,,0',
  ];
  const csv = '\uFEFF' + [header, ...rows].join('\r\n') + '\r\n';
  assert.equal(isPhoenixTradeCSV(csv), true);
  const fills = fillsFromCSV(csv);
  assert.deepEqual(fills.map(row => row.side), ['buy', 'sell', 'buy', 'sell']);
  assert.deepEqual(fills.map(row => row.feeQuote), [0.01, -0.001, 0, undefined]);
  assert.deepEqual(fills.map(row => row.liquidity), ['unknown', 'unknown', 'unknown', 'unknown']);
  assert.equal(fills[0].ts, ts);
  assert.equal(fills[0].qty, 0.2);
  assert.equal(fills[1].market, 'kBONK');
  assert.equal(fills[1].tradeType, 'limit');
});

test('original CSV files remain supported and preserve observed fees', () => {
  const originalFills = readFileSync(new URL('../samples/fills.csv', import.meta.url), 'utf8');
  const originalPrices = readFileSync(new URL('../samples/prices.csv', import.meta.url), 'utf8');
  assert.equal(isPhoenixTradeCSV(originalFills), false);
  const fills = fillsFromCSV(originalFills);
  const prices = seriesFromCSV(originalPrices);
  assert.equal(fills[0].market, 'SOL-PERP');
  assert.equal(fills[0].feeBps, 1);
  assert.equal(prices['SOL-PERP'][0].px, 150);
});

test('malformed inputs expose file location and missing values stay missing', () => {
  assert.throws(() => fillsFromCSV(generic + '\n' + ts + ',SOL,bad,100,1,,maker'), /line 2.*side/);
  assert.throws(() => fillsFromCSV(generic + '\n' + ts + ',SOL,buy,"100"suffix,1,,maker'), /line 2.*closing quote/);
  assert.throws(() => fillsFromCSV(generic + '\n' + ts + ',SOL,buy,100,1,,maker,extra'), /line 2.*columns/);
  assert.throws(() => fillsFromCSV(generic + '\n' + ts + ',SOL,buy,100,0,,maker'), /line 2.*quantity/);
  assert.throws(() => fillsFromCSV(generic + '\n' + ts + ',SOL,buy,100,1,NaN,maker'), /line 2.*fee_bps/);
  assert.throws(() => seriesFromCSV('ts,market,market,px\n' + ts + ',SOL,BTC,10'), /unique/);
  assert.throws(() => seriesFromCSV('ts,market,px\n2026-02-30T00:00:00Z,SOL,10'), /timezone/);
  assert.throws(() => seriesFromCSV('ts,market,px\n2026-12-02T12:03:10,SOL,10'), /timezone/);
  assert.throws(() => seriesFromCSV('ts,market,px\n1760000000,SOL,10'), /millisecond/);
  assert.equal(fillsFromCSV(generic + '\n' + ts + ',SOL,buy,100,1,,maker')[0].feeBps, undefined);
});

test('quoted CSV records and prototype-like symbols are treated as plain data', () => {
  const inputs = 'ts,market,px,notes\n' + ts + ',constructor,100,"a,b\nwith ""quotes"""';
  const series = seriesFromCSV(inputs);
  assert.deepEqual(series.constructor, [{ ts, px: 100 }]);
  assert.equal(Object.getPrototypeOf(series), null);
});

test('historical candles become available at bar close, exclude external and partial data', async t => {
  mockCandles(t, response => ({
    ...response,
    bars: [
      { time: response.from + 180_000, isFinal: true, close: 800, markClose: 102 },
      { time: response.from, isFinal: true, close: 900, markClose: 100 },
      { time: response.from + 60_000, isFinal: true, markClose: 99, externalSource: 'example' },
      { time: response.from + 120_000, isFinal: false, markClose: 99 },
    ],
  }));
  const actual = await fetchPhoenixReference([fill], { nowMs });
  const open = Math.floor(ts / 60_000) * 60_000 - 120_000;
  assert.deepEqual(actual.series.SOL, [{ ts: open + 60_000, px: 100 }, { ts: open + 240_000, px: 102 }]);
  assert.equal(actual.maxGapMs, 60_000);
  assert.match(actual.warnings[0], /2 nonfinal/);
  assert.equal(actual.urls.length, 1);
});

test('unbounded or mismatched Phoenix input fails visibly', async t => {
  mockCandles(t, response => ({ ...response, symbol: 'BTC', bars: [] }));
  await assert.rejects(fetchPhoenixReference([fill], { nowMs }), /Unexpected Phoenix/);
  await assert.rejects(fetchPhoenixReference([{ ...fill, market: '../../../private' }], { nowMs }), /valid market/);
  const nineWindows = Array.from({ length: 9 }, (_, i) => ({ ...fill, ts: ts - i * 86_400_000 }));
  await assert.rejects(fetchPhoenixReference(nineWindows, { nowMs }), /eight trading windows/);
});

test('distant fill windows request short reference spans instead of an empty multiweek range', async () => {
  const requests = [];
  const old = { ...fill, ts: ts - 50 * 86_400_000 };
  const loadPage = async url => {
    const from = Number(url.searchParams.get('from'));
    const to = Number(url.searchParams.get('to'));
    requests.push({ from, to });
    return { symbol: 'SOL', timeframe: '1m', from, to, bars: [{ time: from, isFinal: true, markClose: 100 }], page: { hasMore: false } };
  };
  const result = await fetchPhoenixReference([fill, old], { nowMs, loadPage });
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ from, to }) => to - from < 30 * 60_000));
  assert.ok(result.series.SOL[0].ts < old.ts && result.series.SOL[1].ts < ts);
});

test('rate limits and incomplete pages stay distinct from an empty benchmark', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  await assert.rejects(fetchPhoenixReference([fill], { nowMs }), /rate limit/);
  fetch.mock.restore();
  mockCandles(t, response => ({ ...response, page: { hasMore: true }, bars: [] }));
  await assert.rejects(fetchPhoenixReference([fill], { nowMs }), /incomplete/);
});
