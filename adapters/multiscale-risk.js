// Multi-scale volatility event model (protocol risk-event/2). Chronological, causal, additive to risk-event/1.
// Fixed BEFORE it was scored on the SOL holdout; see experiments/PREREG.md (sha256 recorded in experiments/FROZEN.txt).
// Target: |log(P_{t+h}/P_t)| >= threshold at UTC-aligned issue times. Features use closes through t only.
// Output is a probability of a large absolute move, not a direction, order, PnL or liquidation forecast.
import { rememberRiskSeries } from './risk-series.js';

export const PROTOCOL_V2 = Object.freeze({
  version: 'risk-event/2', windows: Object.freeze([15, 60, 360]), ridge: 2, refitEvery: 72, minTrainLabels: 288,
  shrinkage: 20, rollingLabels: 60, timeOfDay: true,
});
const MIN = 60000;
const check = (ok, msg) => { if (!ok) throw new Error(msg); };
const day = ts => new Date(ts).toISOString().slice(0, 10);

function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    check(Math.abs(M[c][c]) > 1e-14, 'Singular system in the ridge logistic fit.');
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

// Ridge logistic regression by IRLS, intercept unpenalized, features standardized with training moments.
export function fitRidgeLogistic(X, y, lambda = PROTOCOL_V2.ridge) {
  // An unpenalized intercept has no finite optimum when the labels have only one class.
  if (!y.includes(0) || !y.includes(1)) return null;
  const n = X.length, d = X[0].length;
  const mu = new Array(d).fill(0), sd = new Array(d).fill(0);
  for (const row of X) for (let j = 0; j < d; j++) mu[j] += row[j] / n;
  for (const row of X) for (let j = 0; j < d; j++) sd[j] += (row[j] - mu[j]) ** 2 / n;
  for (let j = 0; j < d; j++) sd[j] = Math.sqrt(sd[j]) + 1e-9;
  const Z = X.map(row => [1, ...row.map((v, j) => (v - mu[j]) / sd[j])]);
  const k = d + 1;
  let w = new Array(k).fill(0);
  for (let it = 0; it < 50; it++) {
    const g = new Array(k).fill(0), H = Array.from({ length: k }, () => new Array(k).fill(0));
    for (let i = 0; i < n; i++) {
      const z = Z[i];
      let s = 0;
      for (let j = 0; j < k; j++) s += z[j] * w[j];
      const p = 1 / (1 + Math.exp(-s)), wt = p * (1 - p) + 1e-9, r = p - y[i];
      for (let a = 0; a < k; a++) {
        g[a] += z[a] * r;
        const za = z[a] * wt;
        for (let b = a; b < k; b++) H[a][b] += za * z[b];
      }
    }
    for (let a = 0; a < k; a++) { for (let b = 0; b < a; b++) H[a][b] = H[b][a]; if (a > 0) { H[a][a] += lambda; g[a] += lambda * w[a]; } }
    const step = solve(H, g);
    let big = 0;
    for (let j = 0; j < k; j++) { w[j] -= step[j]; big = Math.max(big, Math.abs(step[j])); }
    if (big < 1e-9) break;
  }
  return { mu, sd, w };
}
export function predictRidgeLogistic(model, x) {
  let s = model.w[0];
  for (let j = 0; j < x.length; j++) s += model.w[j + 1] * (x[j] - model.mu[j]) / model.sd[j];
  return 1 / (1 + Math.exp(-s));
}
function timeOfDay(ts) {
  const h = ((ts / MIN) % 1440) / 60;
  return [Math.sin(2 * Math.PI * h / 24), Math.cos(2 * Math.PI * h / 24), Math.sin(4 * Math.PI * h / 24), Math.cos(4 * Math.PI * h / 24)];
}
const loss = (p, y) => -(y * Math.log(p) + (1 - y) * Math.log1p(-p));
const clip = p => Math.min(1 - 1e-9, Math.max(1e-9, p));

export function evaluateMultiScale(points, { horizonMinutes = 5, thresholdBps = 50 } = {}) {
  check([5, 15].includes(horizonMinutes) && [25, 50, 100].includes(thresholdBps), 'Unsupported protocol parameters.');
  check(Array.isArray(points) && points.length >= 2 && points.length <= 75000, 'Use 2–75,000 minute observations.');
  let prior = -1;
  const by = new Map();
  for (const p of points) {
    check(Number.isSafeInteger(p.ts) && p.ts >= 0 && p.ts <= 8.64e15 && p.ts % MIN === 0 && p.ts > prior && Number.isFinite(p.px) && p.px > 0,
      'Prices must be positive, strictly increasing in unique minute availability timestamps.');
    prior = p.ts; by.set(p.ts, p.px);
  }
  // Prefix sums are indexed by observations. Long calendar gaps use no extra storage.
  const cs = new Float64Array(points.length + 1);
  const contiguous = new Int32Array(points.length);
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1], current = points[i];
    cs[i + 1] = cs[i];
    if (current.ts - previous.ts === MIN) {
      contiguous[i] = contiguous[i - 1] + 1;
      cs[i + 1] += (Math.log(current.px) - Math.log(previous.px)) ** 2;
    }
  }
  const h = horizonMinutes * MIN, thr = thresholdBps / 10000;
  const rv = (i, W) => contiguous[i] < W ? null : (cs[i + 1] - cs[i + 1 - W]) / W;
  const features = i => {
    const out = [];
    for (const W of PROTOCOL_V2.windows) {
      const v = rv(i, W);
      if (v === null) return null;
      out.push(Math.log(Math.max(Math.sqrt(horizonMinutes * v) / thr, 1e-6)));
    }
    return out;
  };
  const stats = Array.from({ length: 4 }, () => ({ n: 0, y: 0 }));
  let total = 0, events = 0, pending = null, model = null, lastFit = 0, recent = [], recentEvents = 0, noFeatures = 0, missing = 0, grid = 0;
  const X = [], Y = [], issues = [], scored = [];
  const mature = now => {
    if (!pending || pending.maturity > now) return;
    const row = pending; pending = null;
    const end = by.get(row.maturity);
    if (end === undefined) { row.status = 'missing'; missing++; return; }
    const y = Number(Math.abs(Math.log(end) - Math.log(row.price)) >= thr);
    row.outcome = y; row.status = 'matured';
    if (row.pRolling !== undefined && row.pMulti !== null) scored.push({ ts: row.ts, outcome: y, pBase: row.pBase, pRolling: row.pRolling, pContext: row.pContext, pMulti: row.pMulti });
    total++; events += y; recent.push(y); recentEvents += y;
    if (recent.length > PROTOCOL_V2.rollingLabels) recentEvents -= recent.shift();
    stats[row.bin].n++; stats[row.bin].y += y;
    X.push([...row.features, ...timeOfDay(row.ts)]); Y.push(y);
    if (Y.length >= PROTOCOL_V2.minTrainLabels && events > 0 && events < total &&
      (lastFit === 0 || Y.length - lastFit >= PROTOCOL_V2.refitEvery)) {
      model = fitRidgeLogistic(X, Y); lastFit = Y.length;
    }
  };
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    mature(point.ts);
    if (point.ts % h !== 0) continue;
    grid++;
    const f = features(i);
    if (f === null) { noFeatures++; continue; }
    const ss = cs[i + 1] - cs[i + 1 - 15], z = Math.sqrt(ss / 15 * horizonMinutes) / thr;
    const bin = z < .5 ? 0 : z < 1 ? 1 : z < 2 ? 2 : 3, base = (events + 1) / (total + 2), st = stats[bin];
    const ready = model !== null && total >= PROTOCOL_V2.minTrainLabels;
    const row = { ts: point.ts, maturity: point.ts + h, price: point.px, bin, features: f, status: 'pending',
      pBase: ready ? base : null, pRolling: ready ? (recentEvents + 1) / (recent.length + 2) : null,
      pContext: ready ? (st.y + PROTOCOL_V2.shrinkage * base) / (st.n + PROTOCOL_V2.shrinkage) : null,
      pMulti: ready ? predictRidgeLogistic(model, [...f, ...timeOfDay(point.ts)]) : null };
    issues.push(row); pending = row;
  }
  const n = scored.length, names = ['Base', 'Rolling', 'Context', 'Multi'];
  const acc = () => ({ brier: 0, log: 0 }), tot = Object.fromEntries(names.map(k => [k, acc()]));
  const daily = new Map(), reliability = Array.from({ length: 5 }, (_, k) => ({ lo: k / 5, hi: (k + 1) / 5, n: 0, sumP: 0, events: 0 }));
  for (const s of scored) {
    const d = daily.get(day(s.ts)) ?? { day: day(s.ts), n: 0, events: 0, brier: Object.fromEntries(names.map(k => [k, 0])) };
    d.n++; d.events += s.outcome;
    for (const k of names) {
      const p = clip(s['p' + k]);
      tot[k].brier += (p - s.outcome) ** 2; tot[k].log += loss(p, s.outcome); d.brier[k] += (p - s.outcome) ** 2;
    }
    daily.set(d.day, d);
    const b = reliability[Math.min(4, Math.floor(s.pMulti * 5))]; b.n++; b.sumP += s.pMulti; b.events += s.outcome;
  }
  const mean = k => ({ brier: tot[k].brier / n, log: tot[k].log / n });
  let status = 'scored';
  if (!n) {
    if (model !== null) status = 'awaiting-outcomes';
    else if (total >= PROTOCOL_V2.minTrainLabels) status = 'single-class';
    else status = 'insufficient-history';
  }
  return rememberRiskSeries({
    status,
    protocol: { ...PROTOCOL_V2, horizonMinutes, thresholdBps, target: 'absolute log return >= threshold',
      model: 'ridge logistic on log realized-volatility at 15/60/360 minutes plus time-of-day harmonics, refit causally',
      baselines: 'expanding Beta(1,1) rate; last-60 matured labels; four-bin volatility context (risk-event/1)' },
    range: { startMs: points[0].ts, endMs: points.at(-1).ts, observations: points.length },
    coverage: { grid, noFeatures, issued: issues.length, missing, pending: pending ? 1 : 0, scored: n, matured: total },
    scores: n ? { n, eventRate: scored.reduce((a, s) => a + s.outcome, 0) / n,
      expanding: mean('Base'), rolling: mean('Rolling'), context: mean('Context'), multi: mean('Multi'),
      gainVsRollingBrier: mean('Rolling').brier - mean('Multi').brier, gainVsExpandingBrier: mean('Base').brier - mean('Multi').brier } : null,
    daily: [...daily.values()].map(d => ({ day: d.day, n: d.n, events: d.events, brier: Object.fromEntries(names.map(k => [k, d.brier[k] / d.n])) })),
    reliability: reliability.map(b => ({ lo: b.lo, hi: b.hi, n: b.n, meanP: b.n ? b.sumP / b.n : null, frequency: b.n ? b.events / b.n : null })),
    issues: issues.map(({ features, ...rest }) => rest), scored,
  }, points);
}
