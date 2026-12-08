import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeFinancialReplay } from '../adapters/financial-window.js';

const book = 'SOL:example:0:0';
const minute = 60_000;

function replay() {
  return {
    schema: 'markout-financial-window/1', label: 'Accounting test',
    scope: { market: 'SOL', account: 'example', pda: 0, subaccount: 0 },
    startMs: 0, endMs: 10 * minute,
    states: [
      { ts: 0, book, position: '-2', virtualQuote: '200', mark: '100', unrealized: '0', realized: '0', takerFees: '0', funding: '0' },
      { ts: 5 * minute, book, position: '-1', virtualQuote: '100', mark: '94', unrealized: '6', realized: '5', takerFees: '0.2', funding: '0.1' },
      { ts: 10 * minute, book, position: '0', virtualQuote: '0', mark: '92', unrealized: '0', realized: '15', takerFees: '0.2', funding: '0.1' },
    ],
    fills: [
      { id: 'earlier', ts: 2 * minute, book, order: [1, 0, 0, 0], source: 'preceding page', liquidity: 'taker',
        before: '-2', after: '-1', delta: '1', price: '95', quoteBefore: '200', quoteAfter: '100', realized: '5', fee: '0.2' },
      { id: 'original', ts: 5 * minute, book, order: [2, 0, 0, 0], source: 'archive', liquidity: 'maker',
        before: '-1', after: '0', delta: '1', price: '90', quoteBefore: '100', quoteAfter: '0', realized: '10', fee: '0' },
    ],
    funding: [{ ts: 2.5 * minute, book, position: '-1', payment: '0.1' }],
    prices: Array.from({ length: 11 }, (_, i) => ({ ts: i * minute, mark: String(100 - i), trade: String(99 - i) })),
  };
}

test('reconstructs an open start and assigns an exact-boundary fill to the following interval', () => {
  const result = analyzeFinancialReplay(replay());
  const { ledger, evidence, markout } = result;
  assert.equal(ledger.openingPosition, -2);
  assert.equal(ledger.endingPosition, 0);
  assert.equal(ledger.realized, 15);
  assert.equal(ledger.unrealizedChange, 0);
  assert.equal(ledger.gross, 15);
  assert.equal(ledger.fees, 0.2);
  assert.equal(ledger.funding, 0.1);
  assert.equal(ledger.net, 14.9);
  assert.equal(evidence.stateIntervals, 2);
  assert.equal(evidence.recoveredFills, 1);
  assert.equal(evidence.chainSampleCount, 0);
  assert.equal(markout.matched, 1);
  assert.equal(markout.feeKnown, 1);
  assert.equal(markout.feeBps, 0);
  assert.ok(Math.abs(markout.afterFeeBps - (93 - 90) / 90 * 10_000) < 1e-10);
});

test('only strictly earlier minute closes allocate trading and exposure, with fixed valuation endpoints', () => {
  const input = replay();
  const { ledger } = analyzeFinancialReplay(input);
  assert.deepEqual(ledger.references, {
    mark: { openingExposure: 16, positionChanges: -11, execution: 10 },
    trade: { openingExposure: 16, positionChanges: -9, execution: 8 },
  });
  input.prices[5].mark = '800';
  input.prices[10].trade = '900';
  const amended = analyzeFinancialReplay(input).ledger;
  assert.deepEqual(amended.references, ledger.references);
  assert.equal(amended.net, ledger.net);
  input.prices = input.prices.filter(row => row.ts !== 4 * minute);
  const gap = analyzeFinancialReplay(input).ledger;
  assert.equal(gap.references.mark, null);
  assert.equal(gap.gross, ledger.gross);
});

test('unknown fill fees and funding propagate through the net, while observed zero is retained', () => {
  const input = replay();
  input.fills[1].fee = null;
  const unknownFee = analyzeFinancialReplay(input);
  assert.equal(unknownFee.ledger.fees, null);
  assert.equal(unknownFee.ledger.net, null);
  assert.equal(unknownFee.markout.afterFeeBps, null);
  assert.equal(unknownFee.markout.feeKnown, 0);
  assert.equal(unknownFee.evidence.verifiedTakerIntervals, 2);
  const noFunding = replay();
  noFunding.funding = null;
  const unknownFunding = analyzeFinancialReplay(noFunding);
  assert.equal(unknownFunding.ledger.funding, null);
  assert.equal(unknownFunding.ledger.net, null);
  assert.equal(unknownFunding.ledger.gross, 15);
});

test('fails closed for empty, omitted, or duplicate executions and cross-book rows', () => {
  const empty = replay();
  empty.fills = [];
  assert.throws(() => analyzeFinancialReplay(empty), /contain captured fills/);
  const omitted = replay();
  omitted.fills.shift();
  omitted.funding = null;
  assert.throws(() => analyzeFinancialReplay(omitted), /interval fails position/);
  const duplicate = replay();
  duplicate.fills[1].id = duplicate.fills[0].id;
  assert.throws(() => analyzeFinancialReplay(duplicate), /Duplicate/);
  const wrongBook = replay();
  wrongBook.fills[0].book += ':other';
  assert.throws(() => analyzeFinancialReplay(wrongBook), /replay book/);
});

test('checks funding at the event inventory and rejects unchanged totals assigned to the wrong interval', () => {
  const wrongPosition = replay();
  wrongPosition.funding[0].position = '-2';
  assert.throws(() => analyzeFinancialReplay(wrongPosition), /Funding event inventory/);
  const sameClock = replay();
  sameClock.funding[0].ts = sameClock.fills[0].ts;
  assert.throws(() => analyzeFinancialReplay(sameClock), /same timestamp is ambiguous/);
  const wrongInterval = replay();
  wrongInterval.funding[0].ts = 6 * minute;
  wrongInterval.funding[0].position = '0';
  assert.throws(() => analyzeFinancialReplay(wrongInterval), /interval fails funding/);
});

test('rejects incompatible realized, mark, taker fee or execution cash evidence', () => {
  const modifications = [
    [input => { input.states[2].realized = '16'; }, /realized PnL reconciliation/],
    [input => { input.states[1].mark = '98'; }, /Reported unrealized PnL/],
    [input => { input.fills[0].fee = '0'; }, /observed taker fee/],
    [input => { input.fills[0].price = '94'; }, /Execution cash/],
    [input => { input.fills[1].ts--; }, /interval fails position/],
  ];
  for (const [change, error] of modifications) {
    const input = replay();
    change(input);
    assert.throws(() => analyzeFinancialReplay(input), error);
  }
});

test('episode attribution separates inherited and closed exposure from algebraic carry', () => {
  const input = replay();
  const r = analyzeFinancialReplay(input);
  assert.deepEqual(r.episodeReview.episodes.map(e => [e.inherited,e.openAtEnd,e.gross,e.net]), [[true,false,15,14.9]]);
  assert.equal(r.episodeReview.flatFunding,0);
  assert.equal(r.episodeReview.grossResidual,0);
  assert.notEqual(r.ledger.references.mark.openingExposure,r.episodeReview.episodes[0].gross);
  input.prices = input.prices.filter(p => p.ts !== 4 * minute);
  assert.deepEqual(analyzeFinancialReplay(input).episodeReview,r.episodeReview);
});

test('flip splits cash and signed rebate by quantity and preserves window sum', () => {
  const input = replay();
  input.fills = [{ ...input.fills[0], source:'archive', before:'-2', after:'1', delta:'3', price:'95', quoteBefore:'200', quoteAfter:'-95', realized:'10', fee:'-0.3', liquidity:'maker' }];
  input.states[1] = {...input.states[1], position:'1', virtualQuote:'-95', unrealized:'-1', realized:'10', takerFees:'0', funding:'0.1'};
  input.states[2] = {...input.states[2], position:'1', virtualQuote:'-95', unrealized:'-3', realized:'10', takerFees:'0', funding:'0.1'};
  input.funding[0].position = '1';
  const r = analyzeFinancialReplay(input);
  const [a,b] = r.episodeReview.episodes;
  assert.deepEqual([a.side,a.gross,a.fees,a.net],['Short',10,-0.2,10.2]);
  assert.deepEqual([b.side,b.gross,b.fees,b.net],['Long',-3,-0.1,-2.8]);
  assert.ok(Math.abs(a.net+b.net-r.ledger.net)<1e-10);
  assert.equal(a.endMs,b.startMs);
  input.fills[0].fee=null;
  const missing=analyzeFinancialReplay(input);
  assert.equal(missing.ledger.net,null);
  assert.ok(missing.episodeReview.episodes.every(e=>e.net===null));
});

test('maker fee mutation changes conditional net but not taker counter evidence', () => {
  const input=replay(); const before=analyzeFinancialReplay(input);
  input.fills[1].fee='1000'; input.chainSampledFillIds=['earlier','original'];
  const after=analyzeFinancialReplay(input);
  assert.equal(after.ledger.net,before.ledger.net-1000);
  assert.equal(after.ledger.gross,before.ledger.gross);
  assert.equal(after.feeEvidence.takerIntervals,before.feeEvidence.takerIntervals);
  assert.equal(after.feeEvidence.maker.observedQuote,1000);
  assert.equal(after.evidence.chainSampleCount,2);
});

test('flat funding is separately attributed instead of assigned to nonexistent exposure', () => {
  const input=replay(); input.funding.push({ts:6*minute,book,position:'0',payment:'0.4'});
  input.states[2].funding='0.5';
  const r=analyzeFinancialReplay(input);
  assert.equal(r.episodeReview.flatFunding,0.4);
  assert.ok(Math.abs(r.episodeReview.episodes[0].net+0.4-r.ledger.net)<1e-10);
});
