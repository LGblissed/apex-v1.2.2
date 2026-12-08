import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewInventory, scopeInventoryFills } from '../adapters/inventory-review.js';
import { fillsFromCSV } from '../adapters/sources.js';
import { computeMarkouts } from '../markout.js';

const point = (ts, px) => ({ ts, px });
const fill = (fields = {}) => ({
  ts: 2000, market: 'SOL', authority: 'demo-A', traderPdaIndex: 0, subaccountIndex: 0,
  side: 'sell', px: 105, qty: 3, positionBefore: 2, positionAfter: -1, feeQuote: 0.1, ...fields,
});
const secondFill = (fields = {}) => fill({
  ts: 3000, side: 'buy', px: 107, qty: 2, positionBefore: -1, positionAfter: 1,
  feeQuote: undefined, feeBps: 5, ...fields,
});
const references = {
  SOL: [point(1000, 102), point(2100, 104), point(4000, 110), point(5000, 115)],
};
const opts = { endTs: 4200, maxGapMs: 1000 };
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} ≠ ${expected}`);

test('nonzero opening inventory and both sides of a flip reconcile to marked change', () => {
  const result = reviewInventory([secondFill(), fill()], references, opts);
  assert.equal(result.available, true);
  assert.equal(result.authorityEvidence, 'declared');
  assert.equal(result.openingPosition, 2);
  assert.equal(result.endingPosition, 1);
  assert.equal(result.fillCount, 2);
  assert.equal(result.startTs, 2000);
  assert.equal(result.endTs, 4200);
  assert.deepEqual(result.openingReference, point(1000, 102));
  assert.deepEqual(result.terminalReference, point(4000, 110));
  assert.equal(result.maxFillReferenceAgeMs, 1000);
  assert.equal(result.terminalReferenceAgeMs, 200);

  close(result.executionQuote, 3);
  close(result.openingInventoryMoveQuote, 16);
  close(result.capturedInventoryMoveQuote, -12);
  // Direct interval accounting: the position goes from -1 to +1 after the two executions.
  const holdingMove = -1 * (104 - 102) + 1 * (110 - 104);
  close(result.modeledMarkedChangeQuote, result.executionQuote + holdingMove);
  close(result.modeledMarkedChangeQuote, 7);
  close(result.identityResidualQuote, 0);
  assert.equal(result.feeKnown, 2);
  close(result.observedFeesQuote, 0.207);
  close(result.afterObservedFeesQuote, 6.793);
});

test('closing a carried position leaves zero ending units and declines to infer the entry cost', () => {
  const sold = fill({ qty: 2, positionAfter: 0, feeQuote: -0.01 });
  const result = reviewInventory([sold], references, opts);
  assert.equal(result.available, true);
  assert.equal(result.endingPosition, 0);
  close(result.executionQuote, 6);
  close(result.openingInventoryMoveQuote, 16);
  close(result.capturedInventoryMoveQuote, -16);
  close(result.modeledMarkedChangeQuote, 6);
  close(result.afterObservedFeesQuote, 6.01);
  assert.equal(Object.hasOwn(result, 'realizedPnl'), false);
});

test('opposite inventory and fill directions invert all gross valuation components', () => {
  const fills = [fill(), secondFill()];
  const reflected = fills.map((f) => ({
    ...f, side: f.side === 'buy' ? 'sell' : 'buy',
    positionBefore: -f.positionBefore, positionAfter: -f.positionAfter,
  }));
  const initial = reviewInventory(fills, references, opts);
  const inverse = reviewInventory(reflected, references, opts);
  for (const key of ['executionQuote', 'openingInventoryMoveQuote', 'capturedInventoryMoveQuote', 'modeledMarkedChangeQuote']) {
    close(initial[key], -inverse[key]);
  }
  close(initial.observedFeesQuote, inverse.observedFeesQuote);
});

test('unknown fill fees withhold the fee-adjusted aggregate while explicit zero is counted', () => {
  const result = reviewInventory([fill({ feeQuote: 0 }), secondFill({ feeBps: undefined })], references, opts);
  assert.equal(result.available, true);
  assert.equal(result.feeKnown, 1);
  assert.equal(result.observedFeesQuote, null);
  assert.equal(result.afterObservedFeesQuote, null);
  close(result.modeledMarkedChangeQuote, 7);
});

test('explicit fee bps takes priority over the quote fee when both are present', () => {
  const result = reviewInventory([fill({ feeBps: 10, feeQuote: 42 })], references, opts);
  assert.equal(result.available, true);
  close(result.observedFeesQuote, 0.315);
});

test('market, authority, PDA, subaccount and observed opening positions are all required', () => {
  for (const fields of [{ market: 'BTC' }, { authority: 'demo-B' }, { authority: undefined },
    { traderPdaIndex: 1 }, { subaccountIndex: 2 }, { traderPdaIndex: undefined }]) {
    assert.equal(reviewInventory([fill(), secondFill(fields)], references, opts).reason, 'uncertain_scope');
  }
  assert.equal(reviewInventory([fill({ positionBefore: undefined })], references, opts).reason, 'missing_positions');
  assert.equal(reviewInventory([], references, opts).reason, 'no_fills');
});

test('CSV authority separates compatible balances and legacy CSV retains descriptive markout', () => {
  const rows = [
    '2026-12-05T20:00:01Z,SOL,buy,100,1,0,1,0,0',
    '2026-12-05T20:00:02Z,SOL,sell,100,1,1,0,0,0',
  ];
  const header = 'ts,market,side,px,qty,position_before,position_after,trader_pda_index,subaccount_index';
  const start = Date.parse('2026-12-05T20:00:00Z');
  const prices = { SOL: [point(start, 90), point(start + 1500, 100), point(start + 3000, 100)] };
  const mixed = fillsFromCSV([header + ',authority', rows[0] + ',demo-A', rows[1] + ',demo-B'].join('\n'));
  const complete = scopeInventoryFills(mixed);
  assert.equal(complete.accounts.size, 2);
  assert.equal(complete.unscoped, 0);
  assert.equal(reviewInventory(mixed, prices).reason, 'uncertain_scope');
  const byAccount = [...complete.accounts.values()];
  assert.equal(reviewInventory(byAccount[0], prices).available, true);
  assert.equal(reviewInventory(byAccount[1], prices).available, true);

  const legacy = fillsFromCSV([header, ...rows].join('\n'));
  assert.equal(scopeInventoryFills(legacy).unscoped, 2);
  assert.equal(reviewInventory(legacy, prices).reason, 'uncertain_scope');
  assert.equal(computeMarkouts(legacy, prices, [1_000], { maxGapMs: 1_000 }).rows.length, 2);
  assert.deepEqual(scopeInventoryFills([mixed[0], legacy[1]]).unscoped, 1);
});

test('position jumps or inconsistent sides defeat the accounting identity gate', () => {
  const jumped = secondFill({ positionBefore: 0, positionAfter: 2 });
  assert.equal(reviewInventory([fill(), jumped], references, opts).reason, 'position_discontinuity');
  assert.equal(reviewInventory([fill({ side: 'buy' })], references, opts).reason, 'inconsistent_position_delta');
  assert.equal(reviewInventory([fill({ qty: 4 })], references, opts).reason, 'inconsistent_position_delta');
  assert.equal(reviewInventory([fill({ side: 'unknown' })], references, opts).reason, 'invalid_fill');
  const preciseSmallerThanFloat = fill({ positionBefore: 1e30, positionAfter: 1e30, qty: 1 });
  assert.equal(reviewInventory([preciseSmallerThanFloat], references, opts).reason, 'inconsistent_position_delta');
});

test('simultaneous events need explicit source order and use the same strictly earlier mark', () => {
  const refs = { SOL: [point(1000, 102), point(2000, 50), point(4000, 110), point(5000, 115)] };
  const equalTime = secondFill({ ts: 2000 });
  assert.equal(reviewInventory([fill(), equalTime], refs, opts).reason, 'ambiguous_fill_order');
  const reviewed = reviewInventory([{
    ...equalTime, sourceLine: 3,
  }, fill({ sourceLine: 2 })], refs, opts);
  assert.equal(reviewed.available, true);
  assert.equal(reviewed.openingReference.px, 102);
  close(reviewed.executionQuote, 9 - 10);
  close(reviewed.identityResidualQuote, 0);
});

test('before-fill and terminal freshness and duplicate marks are handled independently', () => {
  const fills = [fill(), secondFill()];
  assert.equal(reviewInventory(fills, references, { ...opts, maxGapMs: 950 }).reason, 'uncertain_fill_reference');
  assert.equal(reviewInventory(fills, references, { ...opts, endTs: 3000 }).reason, 'uncertain_terminal_reference');
  assert.equal(reviewInventory(fills, references, { ...opts, endTs: 3600 }).reason, 'uncertain_terminal_reference');
  assert.equal(reviewInventory(fills, references, { ...opts, endTs: 6000 }).reason, 'uncertain_terminal_reference');

  const ambiguousBefore = { SOL: [...references.SOL, point(2100, 97)] };
  assert.equal(reviewInventory(fills, ambiguousBefore, opts).reason, 'uncertain_fill_reference');
  const ambiguousTerminal = { SOL: [...references.SOL, point(4000, 98)] };
  assert.equal(reviewInventory(fills, ambiguousTerminal, opts).reason, 'uncertain_terminal_reference');
  const duplicate = { SOL: [...references.SOL, point(2100, 104), point(4000, 110)] };
  close(reviewInventory(fills, duplicate, opts).modeledMarkedChangeQuote, 7);
});

test('a known excluded event only blocks its own market, account and valuation window', () => {
  const fills = [fill(), secondFill()];
  const otherBook = { ts: 2500, market: 'SOL', traderPdaIndex: 0, subaccountIndex: 1 };
  const otherAuthority = { ...otherBook, subaccountIndex: 0, authority: 'demo-B' };
  const laterEvent = { ts: 4500, market: 'SOL', traderPdaIndex: 0, subaccountIndex: 0 };
  const inside = { ...laterEvent, ts: 3500 };
  assert.equal(reviewInventory(fills, references, { ...opts, excludedPositionChanges: [otherBook, laterEvent] }).available, true);
  assert.equal(reviewInventory(fills, references, { ...opts, excludedPositionChanges: [otherAuthority] }).available, true);
  assert.equal(reviewInventory(fills, references, { ...opts, excludedPositionChanges: [inside] }).reason, 'excluded_position_changes');
  assert.equal(reviewInventory(fills, references, { ...opts, excludedPositionChanges: [inside, { market: 'BTC' }] }).reason, 'excluded_position_changes');
  assert.equal(reviewInventory(fills, references, { ...opts, excludedPositionChanges: [{ market: 'BTC' }] }).available, true);
  assert.equal(reviewInventory(fills, references, { ...opts, excludedPositionChanges: [null] }).reason, 'excluded_position_changes');
  assert.equal(reviewInventory(fills, references, { ...opts, excludedPositionChanges: 2 }).reason, 'excluded_position_changes');
});

test('valuation is withheld when independent float bridges disagree above one micro-USDC', () => {
  const huge = fill({ side: 'buy', positionBefore: 1e16, positionAfter: 1e16 + 20, qty: 21, px: 105 });
  const result = reviewInventory([huge], references, opts);
  assert.equal(result.reason, 'identity_residual');
});
