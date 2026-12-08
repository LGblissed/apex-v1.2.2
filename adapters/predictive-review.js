// Chronological risk-event calibration laboratory (protocol risk-event/2). No order, leverage, direction or PnL forecast.
// Target: Y = 1{ |log(P_{t+h}/P_t)| >= threshold } at UTC-aligned issue times. This is an end-point event, not a
// barrier event: two paths that end at the same price share a label.
// Times represent availability, not candle opening. All parameters are fixed before scoring.
//
// Experts, all strictly causal (features use closes through the issue time; labels enter only once matured):
//   expanding   Beta(1,1) event rate                                    (baseline)
//   rolling60   Beta(1,1) rate over the last 60 matured labels          (baseline)
//   ewma        exponentially weighted event rate, gamma = 0.97
//   legacy080   four causal L2 realized-volatility bins (0.8.0 model)
//   roughA3     online Newton logistic on a 4-scale L1 cascade (5/15/60/240 min), 5 features, no bipower
//   rough       roughA3 + log(bipower/realized variance) at 15 min, 6 features ("A4")
//   hedge       Vovk fixed-share mixture of {rolling60, ewma, rough}  (headline model of the Risk Lab)
// roughA3 is a challenger only: it never enters the hedge, so adding it does not change any hedge number.
//
// A probability is issued on the UTC grid after warm-up and after 15 contiguous one-minute returns.
// The Regime Lens joins these same emissions to fills. A data gap suspends eligibility.
import { rememberRiskSeries } from './risk-series.js';

export const PROTOCOL = Object.freeze({
  version: 'risk-event/2',
  lookbackMinutes: 15,
  warmupLabels: 60,
  shrinkage: 20,
  rollingLabels: 60,
  scalesMinutes: Object.freeze([5, 15, 60, 240]),
  onlineL2: 5.0,
  onlineForget: 0.997,
  ewmaRateGamma: 0.97,
  vovkFixedShare: 0.005,
});

export const RISK_MODELS = Object.freeze([
  { id: 'hedge', label: 'Adaptive ensemble (fixed-share hedge)', short: 'Hedge', field: 'pModel' },
  { id: 'rough', label: 'Multi-scale L1 + bipower (online Newton)', short: 'Multi-scale + bipower', field: 'pRough' },
  { id: 'roughA3', label: 'Multi-scale L1, no bipower', short: 'Multi-scale', field: 'pRoughA3' },
  { id: 'ewma', label: 'Exponentially weighted event rate', short: 'EWMA rate', field: 'pEwmaRate' },
  { id: 'rolling60', label: 'Rolling-60 event rate', short: 'Rolling-60', field: 'pRolling' },
]);

const MIN = 60000;
const EPS = 1e-6;
const check = (ok, msg) => { if (!ok) throw new Error(msg); };
const clipP = p => Math.min(1 - EPS, Math.max(EPS, p));
const sigmoid = x => x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
const loss = (p, y) => { const c = clipP(p); return -(y * Math.log(c) + (1 - y) * Math.log1p(-c)); };
const day = ts => new Date(ts).toISOString().slice(0, 10);

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (piv !== col) [M[col], M[piv]] = [M[piv], M[col]];
    const d = Math.abs(M[col][col]) > 1e-12 ? M[col][col] : 1e-12;
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / d;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let c = r + 1; c < n; c++) s -= M[r][c] * x[c];
    x[r] = s / (Math.abs(M[r][r]) > 1e-12 ? M[r][r] : 1e-12);
  }
  return x;
}

// Online Newton logistic regression with exponential forgetting of the curvature matrix.
class OnlineNewtonLogistic {
  constructor(dim, l2, forget) {
    this.D = dim; this.L2 = l2; this.FG = forget;
    this.w = new Array(dim).fill(0);
    this.H = Array.from({ length: dim }, (_, r) => Array.from({ length: dim }, (_, c) => r === c ? l2 : 0));
  }
  predict(x) { let z = 0; for (let k = 0; k < this.D; k++) z += this.w[k] * x[k]; return clipP(sigmoid(z)); }
  update(x, y) {
    const { D, L2, FG, H, w } = this;
    const p = this.predict(x), v = p * (1 - p);
    const g = x.map(xi => (p - y) * xi);
    for (let r = 0; r < D; r++) {
      for (let c = 0; c < D; c++) H[r][c] = FG * H[r][c] + (1 - FG) * (r === c ? L2 : 0) + v * x[r] * x[c];
    }
    const step = solveLinear(H, g);
    for (let r = 0; r < D; r++) w[r] -= step[r];
  }
}

export function parseRiskCSV(text) {
  const lines = text.replace(/^﻿/, '').trim().split(/\r?\n/);
  const header = lines.shift()?.split(',').map(s => s.trim().toLowerCase());
  check(header?.join(',') === 'available_at_ms,price', 'Use exactly available_at_ms,price (UTC epoch milliseconds, one market).');
  return lines.map((line, i) => {
    const a = line.split(',');
    check(a.length === 2 && /^\d+$/.test(a[0].trim()) && a[1].trim() !== '', `Invalid CSV row ${i + 2}`);
    return { ts: Number(a[0]), px: Number(a[1]) };
  });
}

export function generatedRiskSeries(seed = 413, clustered = true, n = 2401) {
  let s = seed >>> 0;
  const u = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s + .5) / 4294967296; };
  let p = 100; const start = Date.UTC(2026, 0, 1); let regime = 0;
  return Array.from({ length: n }, (_, i) => {
    if (i) {
      if (u() < .018) regime = 1 - regime;
      const z = Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
      p *= Math.exp(z * (clustered ? (regime ? .0035 : .0005) : .0018));
    }
    return { ts: start + i * MIN, px: p };
  });
}

export function evaluateRisk(points, { horizonMinutes = 5, thresholdBps = 50 } = {}) {
  check([5, 15].includes(horizonMinutes) && [25, 50, 100].includes(thresholdBps), 'Unsupported protocol parameters.');
  check(Array.isArray(points) && points.length >= 2 && points.length <= 75000, 'Use 2–75,000 minute observations.');
  let prior = -1; const by = new Map();
  for (const p of points) {
    check(Number.isSafeInteger(p.ts) && p.ts >= 0 && p.ts <= 8.64e15 && p.ts % MIN === 0 && p.ts > prior && Number.isFinite(p.px) && p.px > 0,
      'Prices must be positive, strictly increasing in unique minute availability timestamps.');
    prior = p.ts; by.set(p.ts, p.px);
  }

  const horizon = horizonMinutes * MIN, threshold = thresholdBps / 10000, look = PROTOCOL.lookbackMinutes;
  const [a5, a15, a60, a240] = PROTOCOL.scalesMinutes.map(hl => 1 - Math.exp(-Math.LN2 / hl));
  let ew5 = null, ew15 = null, ew60 = null, ew240 = null, ewRv15 = null, ewBv15 = null;
  let prevR = null, prevPx = null, prevTs = null;

  // Challenger A3 (5 features) and A4 "rough" (6 features, with bipower ratio).
  const rough = new OnlineNewtonLogistic(6, PROTOCOL.onlineL2, PROTOCOL.onlineForget);
  const roughA3 = new OnlineNewtonLogistic(5, PROTOCOL.onlineL2, PROTOCOL.onlineForget);

  // Vovk fixed-share hedge over [Rolling-60, EWMA-Rate, Rough]
  const vw = [1 / 3, 1 / 3, 1 / 3];
  const FS = PROTOCOL.vovkFixedShare, RG = PROTOCOL.ewmaRateGamma;
  let ewNum = 1.0, ewDen = 2.0;

  // Legacy 0.8.0 4-bin L2 stats + shared accounting
  const stats = Array.from({ length: 4 }, () => ({ n: 0, y: 0 }));
  let total = 0, events = 0, pending = null; const recent = []; let recentEvents = 0;
  const issues = [], scored = [], daily = new Map();
  const reliability = Array.from({ length: 5 }, (_, i) => ({ lo: i / 5, hi: (i + 1) / 5, n: 0, sumP: 0, events: 0 }));

  let noContext = 0, warmup = 0, missing = 0, grid = 0;
  let brierBase = 0, brierModel = 0, brierRolling = 0, brierLegacy080 = 0, brierRough = 0, brierA3 = 0, brierEwma = 0;
  let logBase = 0, logModel = 0, logRolling = 0, logLegacy080 = 0, logRough = 0, logA3 = 0, logEwma = 0;
  let cumulative = 0;

  function buildFeatures() {
    const cs = Math.sqrt(Math.PI / 2) * Math.sqrt(horizonMinutes) / threshold;
    return [
      1.0,
      Math.log(Math.max(ew5 * cs, 1e-3)),
      Math.log(Math.max(ew15 * cs, 1e-3)),
      Math.log(Math.max(ew60 * cs, 1e-3)),
      Math.log(Math.max(ew240 * cs, 1e-3)),
      Math.max(-2.0, Math.min(1.0, Math.log(Math.max(ewBv15, 1e-12) / Math.max(ewRv15, 1e-12)))),
    ];
  }

  function mature(now) {
    if (!pending || pending.maturity > now) return;
    const row = pending; pending = null; const end = by.get(row.maturity);
    if (end === undefined) { row.status = 'missing'; missing++; return; }
    const y = Number(Math.abs(Math.log(end) - Math.log(row.price)) >= threshold);
    row.outcome = y; row.status = 'matured';
    if (row.pModel !== null) {
      const b0 = (row.pBase - y) ** 2, b1 = (row.pModel - y) ** 2, bR = (row.pRolling - y) ** 2;
      const bL = (row.pLegacy080 - y) ** 2, bG = (row.pRough - y) ** 2, b3 = (row.pRoughA3 - y) ** 2, bE = (row.pEwmaRate - y) ** 2;
      const l0 = loss(row.pBase, y), l1 = loss(row.pModel, y), lR = loss(row.pRolling, y);
      const lL = loss(row.pLegacy080, y), lG = loss(row.pRough, y), l3 = loss(row.pRoughA3, y), lE = loss(row.pEwmaRate, y);
      brierBase += b0; brierModel += b1; brierRolling += bR; brierLegacy080 += bL; brierRough += bG; brierA3 += b3; brierEwma += bE;
      logBase += l0; logModel += l1; logRolling += lR; logLegacy080 += lL; logRough += lG; logA3 += l3; logEwma += lE;
      cumulative += b0 - b1;
      const d = day(row.ts), d0 = daily.get(d) ?? { day: d, n: 0, events: 0, brierGain: 0, logGain: 0, brierGainVsRolling: 0 };
      d0.n++; d0.events += y; d0.brierGain += b0 - b1; d0.logGain += l0 - l1; d0.brierGainVsRolling += bR - b1; daily.set(d, d0);
      const b = reliability[Math.min(4, Math.floor(row.pModel * 5))]; b.n++; b.sumP += row.pModel; b.events += y;
      scored.push({
        ts: row.ts, maturity: row.maturity, outcome: y,
        pBase: row.pBase, pRolling: row.pRolling, pEwmaRate: row.pEwmaRate, pLegacy080: row.pLegacy080,
        pRoughA3: row.pRoughA3, pRough: row.pRough, pModel: row.pModel,
        brierGain: b0 - b1, brierGainVsRolling: bR - b1, cumulativeGain: cumulative,
      });
      // Update fixed-share weights strictly AFTER scoring
      const ls = [lR, lE, lG];
      const wn = [vw[0] * Math.exp(-ls[0]), vw[1] * Math.exp(-ls[1]), vw[2] * Math.exp(-ls[2])];
      const swn = wn[0] + wn[1] + wn[2];
      for (let k = 0; k < 3; k++) vw[k] = (1 - FS) * (wn[k] / swn) + FS / 3;
    }
    total++; events += y; recent.push(y); recentEvents += y;
    if (recent.length > PROTOCOL.rollingLabels) recentEvents -= recent.shift();
    ewNum = RG * ewNum + y; ewDen = RG * ewDen + 1;
    stats[row.bin].n++; stats[row.bin].y += y;
    rough.update(row._x, y);
    roughA3.update(row._x.slice(0, 5), y);
  }

  for (const point of points) {
    mature(point.ts); // target has now arrived (or been missed); never update earlier

    // Update strictly causal 1-minute L1 multi-scale & bipower states
    if (prevPx !== null && point.ts - prevTs === MIN) {
      const r = Math.log(point.px) - Math.log(prevPx), ar = Math.abs(r), r2 = r * r;
      const bv = prevR !== null ? (Math.PI / 2) * ar * Math.abs(prevR) : r2;
      if (ew5 === null) {
        ew5 = ew15 = ew60 = ew240 = Math.max(ar, 1e-5);
        ewRv15 = Math.max(r2, 1e-10); ewBv15 = Math.max(bv, 1e-10);
      } else {
        ew5 = a5 * ar + (1 - a5) * ew5; ew15 = a15 * ar + (1 - a15) * ew15;
        ew60 = a60 * ar + (1 - a60) * ew60; ew240 = a240 * ar + (1 - a240) * ew240;
        ewRv15 = a15 * r2 + (1 - a15) * ewRv15; ewBv15 = a15 * bv + (1 - a15) * ewBv15;
      }
      prevR = r;
    } else {
      prevR = null;
    }
    prevPx = point.px; prevTs = point.ts;

    if (point.ts % horizon !== 0) continue;
    grid++;
    let ss = 0, valid = true;
    for (let j = 0; j < look; j++) {
      const a = by.get(point.ts - j * MIN), b = by.get(point.ts - (j + 1) * MIN);
      if (a === undefined || b === undefined) { valid = false; break; }
      ss += (Math.log(a) - Math.log(b)) ** 2;
    }
    if (!valid) { noContext++; continue; }

    const scale = Math.sqrt(ss / look * horizonMinutes) / threshold;
    const bin = scale < .5 ? 0 : scale < 1 ? 1 : scale < 2 ? 2 : 3;
    const x = buildFeatures();
    const base = (events + 1) / (total + 2), st = stats[bin];
    const pRoll = (recentEvents + 1) / (recent.length + 2);
    const pEw = clipP(ewNum / ewDen);
    const pLeg = (st.y + PROTOCOL.shrinkage * base) / (st.n + PROTOCOL.shrinkage);
    const pRough = rough.predict(x);
    const pA3 = roughA3.predict(x.slice(0, 5));
    const pVovk = vw[0] * pRoll + vw[1] * pEw + vw[2] * pRough;
    const ready = total >= PROTOCOL.warmupLabels; if (!ready) warmup++;

    const row = {
      ts: point.ts, maturity: point.ts + horizon, price: point.px, bin, trainingLabels: total,
      pBase: ready ? base : null,
      pRolling: ready ? pRoll : null,
      pEwmaRate: ready ? pEw : null,
      pLegacy080: ready ? pLeg : null,
      pRoughA3: ready ? pA3 : null,
      pRough: ready ? pRough : null,
      pModel: ready ? pVovk : null,
      status: 'pending',
      _x: x,
    };
    issues.push(row); pending = row;
  }

  // Strip internal feature vector before exporting clean issue records
  const cleanIssues = issues.map(({ _x, ...rest }) => rest);
  const n = scored.length;
  const result = {
    protocol: {
      ...PROTOCOL, horizonMinutes, thresholdBps,
      target: 'absolute log return >= threshold (end-point event, not a barrier event)',
      schedule: 'UTC aligned nonoverlapping endpoints',
      baseline: 'expanding Beta(1,1) event rate',
      challenger: 'last 60 matured labels, Beta(1,1) event rate',
      legacy080: 'four causal realized-volatility L2 bins, shrinkage to baseline',
      model: 'fixed-share hedge over {Rolling-60, EWMA-Rate, multi-scale L1 + bipower online Newton}',
    },
    range: { startMs: points[0].ts, endMs: points.at(-1).ts, observations: points.length },
    coverage: {
      grid, missingIssueCloses: Math.floor(points.at(-1).ts / horizon) - Math.ceil(points[0].ts / horizon) + 1 - grid,
      noContext, warmup, issued: cleanIssues.length, missing, pending: pending ? 1 : 0, scored: n, matured: total,
    },
    scores: n ? {
      n, eventRate: scored.reduce((a, r) => a + r.outcome, 0) / n,
      brierBase: brierBase / n, brierRolling: brierRolling / n, brierEwma: brierEwma / n, brierLegacy080: brierLegacy080 / n,
      brierRoughA3: brierA3 / n, brierRough: brierRough / n, brierModel: brierModel / n,
      logBase: logBase / n, logRolling: logRolling / n, logEwma: logEwma / n, logLegacy080: logLegacy080 / n,
      logRoughA3: logA3 / n, logRough: logRough / n, logModel: logModel / n,
      brierGain: (brierBase - brierModel) / n, brierGainVsRolling: (brierRolling - brierModel) / n,
      logGain: (logBase - logModel) / n, logGainVsRolling: (logRolling - logModel) / n,
    } : null,
    diagnostics: {
      finalRoughWeights: rough.w.map(v => Number(v.toFixed(6))),
      finalVovkWeights: { rolling60: Number(vw[0].toFixed(6)), ewmaRate: Number(vw[1].toFixed(6)), roughVolL1: Number(vw[2].toFixed(6)) },
    },
    daily: [...daily.values()].map(d => ({
      ...d, brierGain: d.brierGain / d.n, logGain: d.logGain / d.n, brierGainVsRolling: d.brierGainVsRolling / d.n,
    })),
    reliability: reliability.map(b => ({
      lo: b.lo, hi: b.hi, n: b.n, meanP: b.n ? b.sumP / b.n : null, frequency: b.n ? b.events / b.n : null,
    })),
    issues: cleanIssues, scored,
  };
  // The lens needs close availability to reject a gap after issue time. The exported forecast log
  // contains the issues and scores, without duplicating the timestamp index of the price input.
  Object.defineProperty(result, 'minuteCloses', { value: new Set(by.keys()) });
  return rememberRiskSeries(result, points);
}

/**
 * Cross-threshold coherence. The three events {|r| >= 25, 50, 100 bps} are nested, so a single joint law
 * needs P25 >= P50 >= P100 at every issue. Each threshold is modelled separately, so this is a diagnostic:
 * it counts inversions, it does not repair them. Returned scores are NOT altered.
 */
export function thresholdCoherence(points, { horizonMinutes = 5, model = 'pModel' } = {}) {
  check(['pModel', 'pRough', 'pRoughA3', 'pEwmaRate', 'pRolling'].includes(model), 'Unknown model field.');
  const runs = [25, 50, 100].map(thresholdBps => new Map(evaluateRisk(points, { horizonMinutes, thresholdBps })
    .issues.filter(i => i[model] !== null).map(i => [i.ts, i[model]])));
  let common = 0, violations = 0, maxInversion = 0;
  for (const [ts, p25] of runs[0]) {
    const p50 = runs[1].get(ts), p100 = runs[2].get(ts);
    if (p50 === undefined || p100 === undefined) continue;
    common++;
    const inversion = Math.max(p50 - p25, p100 - p50, 0);
    if (inversion > 0) { violations++; if (inversion > maxInversion) maxInversion = inversion; }
  }
  return { horizonMinutes, model, commonIssues: common, violations, maxInversion };
}
