// Model comparison on a COMMON population of issues.
//
// The Neon engine (predictive-review.js) and the pre-registered ridge model (multiscale-risk.js) warm up differently,
// so their own score summaries are computed on different issue sets and must never be compared directly.
// This module intersects the scored issues by issue time, checks that both engines observed the same outcome,
// and scores every model on exactly those issues. Differences carry a deterministic circular block-bootstrap
// interval; a difference whose interval includes zero is reported as such.
import { mulberry32 } from '../markout.js';
import { assertSameRiskSeries } from './risk-series.js';

const EPS = 1e-6;
const clip = (p) => Math.min(1 - EPS, Math.max(EPS, p));
const brier = (p, y) => (p - y) ** 2;
const logLoss = (p, y) => { const c = clip(p); return -(y * Math.log(c) + (1 - y) * Math.log1p(-c)); };
const MINUTE = 60_000;
const adaptiveModels = [
  { id: 'expanding', label: 'Expanding event rate', field: 'pBase' },
  { id: 'rolling60', label: 'Rolling-60 event rate', field: 'pRolling' },
  { id: 'ewma', label: 'EWMA event rate', field: 'pEwmaRate' },
  { id: 'legacy080', label: 'Four-bin volatility context (0.8)', field: 'pLegacy080' },
  { id: 'roughA3', label: 'Multi-scale L1 (online Newton)', field: 'pRoughA3' },
  { id: 'rough', label: 'Multi-scale L1 + bipower (online Newton)', field: 'pRough' },
  { id: 'hedge', label: 'Adaptive ensemble (hedge)', field: 'pModel' },
];
const ridgeModel = { id: 'ridge', label: 'Multi-scale ridge, pre-registered (refit every 72)', field: 'pMulti' };

function scoredByTime(result, fields, label) {
  const { scored, protocol, range } = result;
  if (!Array.isArray(scored) || !range || protocol?.version !== 'risk-event/2' ||
      ![5, 15].includes(protocol.horizonMinutes) || ![25, 50, 100].includes(protocol.thresholdBps)) {
    throw new Error(`Invalid ${label} risk result.`);
  }
  const interval = protocol.horizonMinutes * MINUTE;
  const byTime = new Map();
  let last = -Infinity;
  for (const row of scored) {
    const ts = row?.ts;
    if (byTime.has(ts)) throw new Error(`Duplicate ${label} scored issue timestamp.`);
    if (!Number.isSafeInteger(ts) || ts % interval !== 0 || ts <= last || ts < range.startMs ||
        ts + interval > range.endMs || (row.maturity !== undefined && row.maturity !== ts + interval)) {
      throw new Error(`Invalid ${label} issue or maturity clock.`);
    }
    if ((row.outcome !== 0 && row.outcome !== 1) ||
        fields.some(field => !Number.isFinite(row[field]) || row[field] < 0 || row[field] > 1)) {
      throw new Error(`Invalid ${label} outcome or probability.`);
    }
    last = ts;
    byTime.set(ts, row);
  }
  return byTime;
}

/** Circular block bootstrap of the mean of `values`; deterministic for a given seed. */
export function blockBootstrapMean(values, { block = 24, replicates = 1000, seed = 413 } = {}) {
  if (!Number.isSafeInteger(block) || block <= 0 || !Number.isSafeInteger(replicates) || replicates < 0 || replicates > 10_000) {
    throw new Error('Use a positive integer block length and 0–10,000 bootstrap replicates.');
  }
  const n = values.length;
  const mean = n ? values.reduce((a, b) => a + b, 0) / n : null;
  if (n < block * 4 || replicates === 0) return { mean, low: null, high: null, replicates: 0 };
  const rand = mulberry32(seed);
  const draws = [];
  const blocks = Math.ceil(n / block);
  for (let r = 0; r < replicates; r++) {
    let sum = 0, taken = 0;
    for (let b = 0; b < blocks; b++) {
      const start = Math.floor(rand() * n);
      for (let k = 0; k < block && taken < n; k++, taken++) sum += values[(start + k) % n];
    }
    draws.push(sum / n);
  }
  draws.sort((a, b) => a - b);
  return { mean, low: draws[Math.floor(0.025 * (draws.length - 1))], high: draws[Math.ceil(0.975 * (draws.length - 1))], replicates };
}

/**
 * @param risk   evaluateRisk(...) result
 * @param multi  evaluateMultiScale(...) result, or null when it could not be evaluated
 */
export function compareOnCommonIssues(risk, multi, { block = 24, replicates = 1000, seed = 413 } = {}) {
  if (multi && (risk.protocol?.horizonMinutes !== multi.protocol?.horizonMinutes || risk.protocol?.thresholdBps !== multi.protocol?.thresholdBps)) {
    throw new Error('Compare model scores for the same horizon and threshold.');
  }
  const neon = scoredByTime(risk, adaptiveModels.map(model => model.field), 'adaptive');
  const ridge = multi ? scoredByTime(multi, [ridgeModel.field], 'ridge') : null;
  assertSameRiskSeries(risk, multi ?? risk);
  const common = [];
  let outcomeMismatch = 0;
  if (ridge?.size) {
    for (const m of ridge.values()) {
      const s = neon.get(m.ts);
      if (!s) continue;
      if (s.outcome !== m.outcome) { outcomeMismatch++; continue; }
      common.push({ ...s, pMulti: m.pMulti });
    }
  } else {
    for (const s of neon.values()) common.push({ ...s, pMulti: null });
  }
  const population = ridge?.size ? 'issues scored by both engines' : 'issues scored by the adaptive engine';
  const models = ridge?.size ? [...adaptiveModels, ridgeModel] : adaptiveModels;
  const n = common.length;
  if (!n) return { population, n: 0, outcomeMismatch, models: [] };
  const rolling = common.map((s) => brier(s.pRolling, s.outcome));
  const rows = models.map((m) => {
    const b = common.map((s) => brier(s[m.field], s.outcome));
    const l = common.map((s) => logLoss(s[m.field], s.outcome));
    const gain = common.map((_, i) => rolling[i] - b[i]);
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    return {
      id: m.id, label: m.label, brier: mean(b), logLoss: mean(l),
      brierGainVsRolling: m.id === 'rolling60' ? null : blockBootstrapMean(gain, { block, replicates, seed }),
    };
  });
  return {
    population, n, outcomeMismatch, eventRate: common.reduce((a, s) => a + s.outcome, 0) / n,
    method: `Brier gain = Rolling-60 loss − model loss, per issue; interval from a circular block bootstrap (${block} issues, ${replicates} replicates). Issues overlap in shocks, so intervals are descriptive.`,
    models: rows,
  };
}
