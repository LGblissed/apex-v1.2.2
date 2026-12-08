import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  auditAverageCostLedger, verifyAverageCostTransition, toleranceToScale, COST_PROTOCOL, DEFAULT_TOLERANCE_USDC,
} from '../adapters/cost-oracle.js';
import { analyzeFinancialReplay } from '../adapters/financial-window.js';
import { generatedFinancialReplay } from '../samples/financial-example.js';

const leg = (before, after, delta, price, quoteBefore, quoteAfter, realized, id) =>
  ({ id, before, after, delta, price, quoteBefore, quoteAfter, realized });

// Four fills, flat at both ends. Both allocations satisfy the cash identity, the position path,
// the virtual-quote endpoints and the TOTAL realized (60). Only the average-cost rule separates them.
const AVERAGE = [
  leg('0', '1', '1', '100', '0', '-100', '0', 'f1'),
  leg('1', '2', '1', '110', '-100', '-210', '0', 'f2'),
  leg('2', '1', '-1', '130', '-210', '-105', '25', 'f3'),
  leg('1', '0', '-1', '140', '-105', '0', '35', 'f4'),
];
const FIFO = [
  leg('0', '1', '1', '100', '0', '-100', '0', 'f1'),
  leg('1', '2', '1', '110', '-100', '-210', '0', 'f2'),
  leg('2', '1', '-1', '130', '-210', '-110', '30', 'f3'),
  leg('1', '0', '-1', '140', '-110', '0', '30', 'f4'),
];

test('one declared tolerance: default is 1 micro-USDC and is reported in the result', () => {
  assert.equal(DEFAULT_TOLERANCE_USDC, '0.000001');
  const res = auditAverageCostLedger(AVERAGE);
  assert.equal(res.protocol, COST_PROTOCOL);
  assert.equal(res.toleranceUsdc, '0.000001');
  assert.equal(toleranceToScale('0.000001'), 10n ** 12n);
  assert.equal(toleranceToScale(1e-6), 10n ** 12n);
  assert.equal(toleranceToScale(0), 0n);
  assert.throws(() => toleranceToScale(-1));
  assert.throws(() => toleranceToScale('abc'));
  assert.throws(() => toleranceToScale(Number.NaN));
});

test('certifies a native average-cost ledger across expand, reduce, close and flip', () => {
  const fills = [
    ...AVERAGE,
    leg('0', '-10', '-10', '100', '0', '1000', '0', 'f5'),
    leg('-10', '5', '15', '90', '1000', '-450', '100', 'f6'),
  ];
  const res = auditAverageCostLedger(fills);
  assert.equal(res.certified, true);
  assert.equal(res.violations, 0);
  assert.deepEqual(res.counts, { expand: 3, reduce: 1, close: 1, flip: 1, quantity_mismatch: 0, invalid_transition: 0 });
});

test('FIFO and average-cost books share cash identity and gross, but only average cost certifies', () => {
  const asReplay = (fills) => {
    const book = 'SOL:cost:0:0', minute = 60_000;
    const states = [
      { position: '0', virtualQuote: '0', mark: '100', unrealized: '0', realized: '0' },
      { position: '0', virtualQuote: '0', mark: '100', unrealized: '0', realized: '60' },
    ].map((s, i) => ({ ts: i * 5 * minute, book, takerFees: '0', funding: '0', ...s }));
    return {
      schema: 'markout-financial-window/1', label: 'Cost basis test',
      scope: { market: 'SOL', account: 'cost', pda: 0, subaccount: 0 }, startMs: 0, endMs: 5 * minute, states,
      fills: fills.map((f, i) => ({ ...f, id: 'f' + i, ts: (i + 1) * minute, book, order: [i + 1, 0, 0, 0], source: 'archive', liquidity: 'maker', fee: '0' })),
      funding: [], prices: Array.from({ length: 6 }, (_, i) => ({ ts: i * minute, mark: '100', trade: '100' })),
    };
  };
  const a = analyzeFinancialReplay(asReplay(AVERAGE));
  const f = analyzeFinancialReplay(asReplay(FIFO));
  assert.equal(a.ledger.gross, 60);
  assert.equal(f.ledger.gross, 60); // the window-level accounting cannot tell them apart
  assert.equal(a.costOracle.certified, true);
  assert.equal(f.costOracle.certified, false);
  assert.equal(f.costOracle.firstViolations[0].category, 'reduce');
  assert.equal(f.costOracle.firstViolations[0].index, 2);
  assert.ok(Math.abs(f.costOracle.maxRealizedErrorUsdc - 5) < 1e-9);
});

test('Opus counterexample: a perturbed virtual quote that still balances is rejected', () => {
  const res = auditAverageCostLedger([
    leg('-10', '-5', '5', '90', '1000', '470', '80', 'o1'),
    leg('-5', '0', '5', '90', '470', '0', '20', 'o2'),
  ]);
  assert.equal(res.certified, false);
  assert.equal(res.violations, 1);
  assert.ok(Math.abs(res.maxRealizedErrorUsdc - 30) < 1e-9);
});

test('a flip realizes the whole old position and opens the residual at the fill price', () => {
  const ok = auditAverageCostLedger([leg('-2', '1', '3', '90', '200', '-90', '20', 'x')]);
  assert.equal(ok.certified, true);
  assert.equal(ok.counts.flip, 1);
  // Residual opened at the old entry price instead: the cash identity can still balance.
  const wrong = auditAverageCostLedger([leg('-2', '1', '3', '90', '200', '-100', '30', 'y')]);
  assert.equal(wrong.certified, false);
  assert.equal(wrong.firstViolations[0].category, 'flip');
});

test('regression (Neon audit): a 50 micro-USDC drift balances cash but must not certify at the declared 1 micro-USDC', () => {
  const drift = leg('0', '1', '1', '100', '0', '-99.99995', '-0.00005', 'drift');
  // cash identity d·p + dV + R = 100 + (-99.99995) + (-0.00005) = 0, so a cash-only check passes
  const strict = auditAverageCostLedger([drift]);
  assert.equal(strict.certified, false);
  assert.equal(strict.toleranceUsdc, '0.000001');
  assert.ok(Math.abs(strict.maxRealizedErrorUsdc - 0.00005) < 1e-12);
  assert.ok(Math.abs(strict.maxVirtualQuoteErrorUsdc - 0.00005) < 1e-12);
  // The looser policy is available only when asked for, and is then reported next to the verdict.
  const loose = auditAverageCostLedger([drift], { toleranceUsdc: '0.0001' });
  assert.equal(loose.certified, true);
  assert.equal(loose.toleranceUsdc, '0.0001');
  // Legacy numeric second argument keeps meaning "tolerance in USDC".
  assert.equal(auditAverageCostLedger([drift], 1e-4).certified, true);
  assert.equal(auditAverageCostLedger([drift], 1e-6).certified, false);
  // sub-tolerance residue stays certified
  const tiny = leg('0', '1', '1', '100', '0', '-99.9999995', '-0.0000005', 'tiny');
  assert.equal(auditAverageCostLedger([tiny]).certified, true);
});

test('quantity errors are lots, not dollars, and any non-zero error fails regardless of the money tolerance', () => {
  const r = verifyAverageCostTransition(leg('0', '2', '1', '100', '0', '-100', '0'));
  assert.equal(r.category, 'quantity_mismatch');
  assert.equal(r.ok, false);
  assert.equal(r.quantityErrorBase, 1);
  assert.equal(r.realizedErrorUsdc, null);
  assert.equal(r.virtualQuoteErrorUsdc, null);
  const tinyLots = auditAverageCostLedger([leg('0', '1.000000000000000001', '1', '100', '0', '-100', '0')], { toleranceUsdc: '1000' });
  assert.equal(tinyLots.certified, false);
  assert.equal(tinyLots.counts.quantity_mismatch, 1);
  assert.equal(tinyLots.maxRealizedErrorUsdc, 0);
  assert.ok(tinyLots.maxQuantityErrorBase > 0);
});

test('preconditions: a zero-size fill or a non-positive price is an invalid transition, not a trivial pass', () => {
  assert.equal(verifyAverageCostTransition(leg('1', '1', '0', '100', '-100', '-100', '0')).category, 'invalid_transition');
  assert.equal(verifyAverageCostTransition(leg('0', '1', '1', '0', '0', '0', '0')).ok, false);
  assert.equal(auditAverageCostLedger([]).certified, false);
  const flatWithQuote = verifyAverageCostTransition(leg('0', '1', '1', '100', '2', '-98', '0'));
  assert.equal(flatWithQuote.category, 'invalid_transition');
  assert.equal(flatWithQuote.ok, false);
  assert.equal(flatWithQuote.virtualQuoteErrorUsdc, 2);
});

test('monetary tolerance is inclusive without rounding away sub-scale errors', () => {
  assert.equal(verifyAverageCostTransition(leg('0', '1', '1', '100', '0', '-99.999999', '0')).ok, true);
  assert.equal(verifyAverageCostTransition(leg(
    '0', '0.000000000000000001', '0.000000000000000001', '0.1', '0', '0.000001', '0',
  )).ok, false);
});

test('financial replay exposes certified costOracle metadata with the declared tolerance', () => {
  const rev = analyzeFinancialReplay(generatedFinancialReplay);
  assert.equal(rev.costOracle.certified, true);
  assert.equal(rev.costOracle.totalFills, 2);
  assert.equal(rev.costOracle.toleranceUsdc, '0.000001');
});
