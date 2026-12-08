const startMs = Date.UTC(2026, 11, 3, 0, 0);
const minute = 60_000;
const book = 'SOL:generated:0:0';
// Deliberately synthetic: two separate short episodes, adverse 60s markouts,
// and positive net window PnL. All observations are constructed, not live data.
export const generatedFinancialReplay = {
  schema: 'markout-financial-window/1', label: 'Generated two-episode example',
  scope: { market: 'SOL', account: 'generated', pda: 0, subaccount: 0 },
  startMs, endMs: startMs + 10 * minute, markoutHorizonMs: minute,
  states: [
    { ts: startMs, book, position: '-10', virtualQuote: '1000', mark: '100', unrealized: '0', realized: '0', takerFees: '0', funding: '0' },
    { ts: startMs + 5 * minute, book, position: '0', virtualQuote: '0', mark: '99', unrealized: '0', realized: '-20', takerFees: '1', funding: '0' },
    { ts: startMs + 10 * minute, book, position: '-20', virtualQuote: '2000', mark: '90', unrealized: '200', realized: '-20', takerFees: '3', funding: '2' },
  ],
  fills: [
    { ts: startMs + 90_000, book, id: 'generated-close', order: [1, 0, 0, 0], source: 'archive', liquidity: 'taker', before: '-10', after: '0', delta: '10', price: '102', quoteBefore: '1000', quoteAfter: '0', realized: '-20', fee: '1' },
    { ts: startMs + 390_000, book, id: 'generated-open', order: [2, 0, 0, 0], source: 'archive', liquidity: 'taker', before: '0', after: '-20', delta: '-20', price: '100', quoteBefore: '0', quoteAfter: '2000', realized: '0', fee: '2' },
  ],
  funding: [{ ts: startMs + 8 * minute, book, position: '-20', payment: '2' }],
  prices: [100, 101, 101, 100, 99, 99, 99, 101, 98, 95, 90].map((p, i) => ({ ts: startMs + i * minute, mark: String(i === 1 ? 102 : i === 6 ? 100 : p), trade: String(p) })),
};
