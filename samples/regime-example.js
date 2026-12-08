// GENERATED demonstration data for the Regime lens. Nothing here comes from a venue.
// Prices follow a two-state volatility process (calm ~6 bps/min, stressed ~20 bps/min). Fills are drawn at random times;
// MAKER fills are planted with adverse selection ONLY while the hidden state is "stressed" (side opposite to the next 5 minutes
// with probability `adverse`); TAKER fills have no timing edge. Real books are rarely this clean, so read the demo as a
// check that the lens can see a planted effect, not as evidence about any market.
import { mulberry32 } from '../markout.js';

export const REGIME_DEMO_MARKET = 'GEN-PERP';

export function generatedRegimeExample({ seed = 20261208, minutes = 4320, fills = 1800, adverse = 0.72, makerShare = 0.4 } = {}) {
  const rand = mulberry32(seed);
  const gaussian = () => {
    let u = rand();
    while (u === 0) u = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  const MIN = 60_000;
  const t0 = Date.UTC(2026, 0, 5, 0, 0, 0);
  const sigma = [0.0006, 0.0020];
  let state = 0, px = 100;
  const series = [], hidden = [];
  for (let i = 0; i <= minutes; i++) {
    if (i) {
      if (rand() < 0.012) state = 1 - state;
      px *= Math.exp(gaussian() * sigma[state]);
    }
    series.push({ ts: t0 + i * MIN, px });
    hidden.push(state);
  }
  const out = [];
  for (let k = 0; k < fills; k++) {
    const minute = 20 + Math.floor(rand() * (minutes - 40));
    const ts = t0 + minute * MIN + 1000 + Math.floor(rand() * 58) * 1000;
    const mid = series[minute].px;
    const future = series[minute + 5].px;
    const up = future > mid ? 1 : -1;
    const maker = rand() < makerShare;
    let side;
    if (maker) side = rand() < (hidden[minute] === 1 ? adverse : 0.5) ? -up : up; // adverse = market moves against the maker
    else side = rand() < 0.5 ? 1 : -1;
    const fillPx = mid * (1 + side * (maker ? -1 : 1) * 0.00005);
    out.push({
      ts, market: REGIME_DEMO_MARKET, side, px: fillPx, qty: 1 + Math.floor(rand() * 10),
      feeBps: maker ? 0 : 2, liquidity: maker ? 'maker' : 'taker',
    });
  }
  out.sort((a, b) => a.ts - b.ts);
  return { series: { [REGIME_DEMO_MARKET]: series }, fills: out, truth: { adverse, makerShare, sigma } };
}
