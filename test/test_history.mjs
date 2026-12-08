import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { convertPhoenixHistory } from '../adapters/phoenix-history.js';
import { fillsFromCSV } from '../adapters/sources.js';
import { verifyCapture } from '../scripts/phoenix-history.mjs';

// Modeled Phoenix API records, with the SDK's human-readable decimal convention.
const open = {
  userId: 1, traderId: 7, traderPdaIndex: 0, subaccountIndex: 0,
  marketSymbol: 'SOL', liquidity: 'taker', tradeType: 'market', instructionType: 'PlaceMarketOrder',
  timestamp: '2026-12-05T20:00:00.1234Z', slot: 100, slotIndex: 0, instructionIndex: 1, eventIndex: 0,
  baseLotsBefore: '1.000000', baseLotsAfter: '1.200000', baseLotsDelta: '0.200000',
  price: '56.3000', fees: '0.00402', realizedPnl: '0.000000',
};
const flip = {
  ...open, slot: 101, timestamp: '2026-12-05T20:00:03Z',
  baseLotsBefore: '1.2', baseLotsAfter: '-0.3', baseLotsDelta: '-1.5',
  price: '56.50', fees: '-0.0002', realizedPnl: '0.123456', liquidity: 'maker', tradeType: 'limit',
};
const firstPage = data => ({ data, source: 'raw-trades-1.json' });

test('API prices, base sizes and fees preserve the native human-unit CSV layout', () => {
  const result = convertPhoenixHistory([firstPage([flip, open])]);
  assert.equal(result.csv,
    '"timestamp","market","type","action","size","price","fee_usdc","realized_pnl_usdc"\n' +
    '"2026-12-05T20:00:00.123400Z","SOL","market","open_long",0.2,56.3,0.00402,0\n' +
    '"2026-12-05T20:00:03.000000Z","SOL","limit","close_long",1.5,56.5,-0.0002,0.123456\n');
  const [buy, sell] = fillsFromCSV(result.csv);
  assert.deepEqual([buy.side, buy.qty, buy.feeQuote], ['buy', 0.2, 0.00402]);
  assert.deepEqual([sell.side, sell.qty, sell.feeQuote], ['sell', 1.5, -0.0002]);
  assert.equal(result.lines[0].responseIndex, 1);
  assert.equal(result.lines[1].responseIndex, 0);
  assert.equal(result.lines[1].liquidity, 'maker');
  const audit = fillsFromCSV(result.auditCsv);
  assert.deepEqual(audit.map(fill => fill.authority), ['phoenix-user-1-trader-7', 'phoenix-user-1-trader-7']);
  assert.equal(buy.authority, undefined);
  assert.deepEqual(audit.map(fill => [fill.liquidity, fill.tradeType]), [['taker', 'market'], ['maker', 'limit']]);
});

test('audit CSV preserves two API authorities with the same local account indices', () => {
  const other = { ...flip, userId: 2, traderId: 8 };
  const result = convertPhoenixHistory([firstPage([open, other])]);
  const audit = fillsFromCSV(result.auditCsv);
  assert.deepEqual(audit.map(fill => fill.authority), ['phoenix-user-1-trader-7', 'phoenix-user-2-trader-8']);
  assert.equal(result.positionWindows.length, 2);
  assert.ok(result.positionWindows.every(window => window.discontinuities.length === 0));
});

test('inventory checks use observed nonzero positions and segregate subaccounts', () => {
  const separated = { ...flip, subaccountIndex: 1, baseLotsBefore: '-2', baseLotsAfter: '-2.2', baseLotsDelta: '-0.2' };
  const gap = {
    ...flip, slot: 102, timestamp: '2026-12-05T20:00:04Z',
    baseLotsBefore: '-1', baseLotsAfter: '-0.5', baseLotsDelta: '0.5',
  };
  const { positionWindows } = convertPhoenixHistory([firstPage([gap, separated, flip, open])]);
  const primary = positionWindows.find(window => window.subaccountIndex === 0);
  const secondary = positionWindows.find(window => window.subaccountIndex === 1);
  assert.equal(primary.earliestObservedBefore, '1');
  assert.equal(primary.latestObservedAfter, '-0.5');
  assert.equal(primary.discontinuities.length, 1);
  assert.equal(primary.discontinuities[0].previous.after, '-0.3');
  assert.equal(primary.discontinuities[0].next.before, '-1');
  assert.equal(secondary.earliestObservedBefore, '-2');
  assert.equal(secondary.discontinuities.length, 0);
});

test('repeated records are deduplicated and unsupported fill types remain traceable', () => {
  const noChange = { ...open, slot: 102, baseLotsAfter: '1.0', baseLotsDelta: '0' };
  const forced = { ...flip, slot: 103, tradeType: 'liquidation' };
  const result = convertPhoenixHistory([firstPage([flip, open]), { source: 'raw-trades-2.json', data: [open, noChange, forced] }]);
  assert.deepEqual(result.counts, {
    retrieved: 5, duplicates: 1, zeroPositionChanges: 1, unmappedTradeTypes: 1, converted: 2,
  });
  assert.deepEqual(result.excluded.map(item => item.reason), ['duplicate_event', 'unchanged_position', 'unmapped_trade_type']);
  assert.equal(result.positionWindows[0].observations, 4);
});

test('inconsistent data fail closed with a raw response pointer', () => {
  const convert = data => convertPhoenixHistory([firstPage(data)]);
  assert.throws(() => convert([{ ...open, baseLotsAfter: '1.21' }]), /raw-trades-1\.json#0.*reconciliation/);
  assert.throws(() => convert([open, { ...open, fees: '0.000001' }]), /same event coordinates/);
  assert.throws(() => convert([{ ...open, fees: '0.0000008' }]), /precision for fees/);
  assert.throws(() => convert([{ ...open, fees: 0 }]), /decimal string for fees/);
  assert.throws(() => convert([{ ...open, timestamp: '2026-12-05T20:00:00.123456789Z' }]), /native export format/);
});

test('a stable fill identifier survives replay and cannot point to two different Solana events', () => {
  const fillId = '78123456-1234-3abc-8123-1234567890ab';
  const trade = { ...open, fillId };
  const output = convertPhoenixHistory([firstPage([trade, trade])]);
  assert.equal(output.counts.duplicates, 1);
  assert.equal(fillsFromCSV(output.auditCsv)[0].fillId, fillId);
  assert.throws(() => convertPhoenixHistory([firstPage([trade, { ...flip, fillId }])]), /conflicting event coordinates/);
});

test('verified bytes from an empty trade page cannot establish audit coverage', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'markout-empty-'));
  const bodyName = 'raw-trades-1.json';
  const paths = [bodyName, 'capture-manifest.json', 'api-derived-trades.csv'].map(name => join(directory, name));
  const body = Buffer.from('{"data":[],"hasMore":false}');
  try {
    writeFileSync(paths[0], body);
    writeFileSync(paths[1], JSON.stringify({
      hasMoreTrades: false,
      requests: [{ source: bodyName, status: 200, sha256: createHash('sha256').update(body).digest('hex') }],
    }));
    writeFileSync(paths[2], convertPhoenixHistory([]).csv);
    await assert.rejects(verifyCapture(directory), /empty trade page.*unverified/);
  } finally {
    for (const path of paths) unlinkSync(path);
    rmdirSync(directory);
  }
});
