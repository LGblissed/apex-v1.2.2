// Regime lens (protocol regime-markout-bridge/3): joins audited fill outcomes with the strictly pre-fill
// turbulence probability of a named risk model.
//
//   fill → outcome (computeMarkouts, one engine, one clock) → pre-fill probability (risk lab) → regime band
//
// • Outcomes are never recomputed here. The caller passes rows produced by computeMarkouts, so the markout
//   definition (reference, clock, fee handling, coverage reasons) is the one shown everywhere else.
// • The probability is from the latest scheduled Risk Lab grid issue strictly before the fill.
//   The join abstains if any close from that issue through the last pre-fill minute is missing.
// • The risk model is an explicit input and is part of every result. Nothing silently swaps the model.
// • Results are descriptive associations on the supplied fills. They do not say that volatility caused a
//   result, that avoiding those fills would have helped, or that any rule has value after costs.
import { evaluateRisk, RISK_MODELS } from './predictive-review.js';
import { mulberry32 } from '../markout.js';

const MIN = 60_000;

export const REGIME_PROTOCOL = 'regime-markout-bridge/3';
export const REGIME_TARGET = Object.freeze({ horizonMinutes: 5, thresholdBps: 50 });
// Fixed cut-points on the 5 min / 50 bps event probability. They are NOT tuned per dataset.
export const REGIME_BANDS = Object.freeze([
  { id: 'calm', label: 'Calm', rule: 'p < 3%', lo: 0, hi: 0.03 },
  { id: 'moderate', label: 'Moderate', rule: '3% ≤ p < 12%', lo: 0.03, hi: 0.12 },
  { id: 'turbulent', label: 'Turbulent', rule: 'p ≥ 12%', lo: 0.12, hi: Infinity },
]);
export const ROLES = Object.freeze(['all', 'maker', 'taker', 'unknown']);

export function regimeOf(p) {
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error('A probability between zero and one is required to classify a regime.');
  return p < REGIME_BANDS[0].hi ? 'calm' : p < REGIME_BANDS[1].hi ? 'moderate' : 'turbulent';
}

const roleOf = (row) => (row.liquidity === 'maker' || row.liquidity === 'taker' ? row.liquidity : 'unknown');
const preFillMinute = (ts) => Math.floor((ts - 1) / MIN) * MIN;

function emptyBucket(band) {
  return { band, fills: 0, notional: 0, g: 0, a: 0, nFills: 0, nNotional: 0, n: 0, values: [] };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((x, y) => x - y), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function finalize(b, totalNotional) {
  const { band } = b;
  return {
    id: band.id, label: band.label, rule: band.rule,
    fills: b.fills, notional: b.notional, notionalShare: totalNotional > 0 ? b.notional / totalNotional : null,
    grossBps: b.notional > 0 ? b.g / b.notional : null,
    absBps: b.notional > 0 ? b.a / b.notional : null,
    medianGrossBps: median(b.values),
    afterFeeBps: b.nNotional > 0 ? b.n / b.nNotional : null,
    feeKnownFills: b.nFills, feeKnownNotional: b.nNotional,
  };
}

/** Deterministic block bootstrap of the turbulent-minus-calm contrast. */
function blockContrast(joined, value, { blockMs, replicates, seed, weight = (j) => j.notional }) {
  const blocks = new Map();
  for (const j of joined) {
    if (j.band === 'moderate') continue;
    const v = value(j);
    if (v === null) continue;
    const key = Math.floor(j.ts / blockMs);
    const b = blocks.get(key) ?? { cw: 0, cv: 0, cn: 0, tw: 0, tv: 0, tn: 0 };
    const w = weight(j);
    if (j.band === 'calm') { b.cw += w; b.cv += w * v; b.cn++; }
    else { b.tw += w; b.tv += w * v; b.tn++; }
    blocks.set(key, b);
  }
  const list = [...blocks.values()];
  const sum = list.reduce((a, b) => ({ cw: a.cw + b.cw, cv: a.cv + b.cv, cn: a.cn + b.cn, tw: a.tw + b.tw, tv: a.tv + b.tv, tn: a.tn + b.tn }),
    { cw: 0, cv: 0, cn: 0, tw: 0, tv: 0, tn: 0 });
  const out = { calmFills: sum.cn, turbulentFills: sum.tn, calmBps: null, turbulentBps: null, differenceBps: null, ciLow: null, ciHigh: null, blocks: list.length, replicates: 0 };
  if (sum.cw > 0) out.calmBps = sum.cv / sum.cw;
  if (sum.tw > 0) out.turbulentBps = sum.tv / sum.tw;
  if (out.calmBps === null || out.turbulentBps === null) return out;
  out.differenceBps = out.turbulentBps - out.calmBps;
  if (replicates <= 0 || list.length < 8) return out; // too few blocks for an honest interval
  const rand = mulberry32(seed);
  const diffs = [];
  for (let r = 0; r < replicates; r++) {
    let cw = 0, cv = 0, tw = 0, tv = 0;
    for (let k = 0; k < list.length; k++) {
      const b = list[Math.floor(rand() * list.length)];
      cw += b.cw; cv += b.cv; tw += b.tw; tv += b.tv;
    }
    if (cw > 0 && tw > 0) diffs.push(tv / tw - cv / cw);
  }
  if (diffs.length >= replicates * 0.9) {
    diffs.sort((x, y) => x - y);
    out.ciLow = diffs[Math.floor(0.025 * (diffs.length - 1))];
    out.ciHigh = diffs[Math.ceil(0.975 * (diffs.length - 1))];
    out.replicates = diffs.length;
  }
  return out;
}

/**
 * @param rows   outcome rows from computeMarkouts for ONE market and ONE horizon
 *               (needs ts, notional, grossBps, afterEntryFeeBps, feeBps, liquidity, i)
 * @param risk   result of evaluateRisk(minutePrices, REGIME_TARGET) for the same market
 * @param opts   { model: 'hedge'|'rough'|'roughA3'|'ewma'|'rolling60', bootstrap: replicates, blockMs, seed, includeFills }
 */
export function evaluateRegimeLens(rows, risk, { model = 'hedge', bootstrap = 2000, blockMs = 3_600_000, seed = 413, includeFills = false } = {}) {
  const entry = RISK_MODELS.find((m) => m.id === model);
  if (!entry) throw new Error('Unknown risk model: ' + model);
  if (risk?.protocol?.horizonMinutes !== REGIME_TARGET.horizonMinutes || risk.protocol.thresholdBps !== REGIME_TARGET.thresholdBps ||
      !Array.isArray(risk.issues) || !(risk.minuteCloses instanceof Set)) {
    throw new Error('Supply a Risk Lab result for the 5-minute / 50 bps grid.');
  }
  if (!Number.isSafeInteger(bootstrap) || bootstrap < 0 || bootstrap > 10_000 || !Number.isSafeInteger(blockMs) || blockMs <= 0) {
    throw new Error('Use 0–10,000 bootstrap replicates and a positive integer block duration.');
  }
  const scope = rows.length ? { market: rows[0].market, markoutHorizonMs: rows[0].h } : null;
  if (scope && rows.some((r) => r.market !== scope.market || r.h !== scope.markoutHorizonMs)) {
    throw new Error('Regime Lens requires markouts for one market and one horizon.');
  }

  const step = REGIME_TARGET.horizonMinutes * MIN;
  const issues = new Map(risk.issues.map((issue) => [issue.ts, issue]));

  const tables = Object.fromEntries(ROLES.map((role) => [role, Object.fromEntries(REGIME_BANDS.map((band) => [band.id, emptyBucket(band)]))]));
  const missing = { warmup: 0, lookback: 0, outsideSeries: 0 };
  const joined = [], unjoined = [];
  for (const row of rows) {
    const priorMinute = preFillMinute(row.ts);
    const issueAt = Math.floor(priorMinute / step) * step;
    const issue = issues.get(issueAt);
    const p = issue?.[entry.field];
    let reason = null;
    if (priorMinute < risk.range.startMs || priorMinute > risk.range.endMs) reason = 'outsideSeries';
    else if (!issue) reason = 'lookback';
    else if (p === null) reason = 'warmup';
    else {
      for (let t = issueAt; t <= priorMinute; t += MIN) {
        if (!risk.minuteCloses.has(t)) { reason = 'lookback'; break; }
      }
    }
    const role = roleOf(row);
    const outcome = {
      i: row.i, ts: row.ts, role, notional: row.notional, grossBps: row.grossBps,
      afterFeeBps: row.afterEntryFeeBps, feeBps: row.feeBps, refTs: row.refTs, refAgeMs: row.refAgeMs,
    };
    if (reason !== null) {
      missing[reason]++;
      if (includeFills) unjoined.push({ ...outcome, issueAt, reason });
      continue;
    }
    const band = regimeOf(p);
    joined.push({ ...outcome, p, band, issueAt, riskMaturesAt: issue.maturity, riskAgeMs: row.ts - issueAt, trainingLabels: issue.trainingLabels });
    for (const table of [tables.all, tables[role]]) {
      const b = table[band];
      b.fills++; b.notional += row.notional; b.g += row.grossBps * row.notional; b.a += Math.abs(row.grossBps) * row.notional; b.values.push(row.grossBps);
      if (row.afterEntryFeeBps !== null) { b.nFills++; b.nNotional += row.notional; b.n += row.afterEntryFeeBps * row.notional; }
    }
  }

  const byRole = {}, contrast = {};
  for (const role of ROLES) {
    const total = REGIME_BANDS.reduce((s, band) => s + tables[role][band.id].notional, 0);
    byRole[role] = REGIME_BANDS.map((band) => finalize(tables[role][band.id], total));
    const subset = role === 'all' ? joined : joined.filter((j) => j.role === role);
    if (!subset.length) continue;
    const base = { blockMs, replicates: bootstrap, seed: seed + ROLES.indexOf(role) };
    contrast[role] = {
      gross: blockContrast(subset, (j) => j.grossBps, base),
      grossPerFill: blockContrast(subset, (j) => j.grossBps, { ...base, seed: base.seed + 500, weight: () => 1 }),
      abs: blockContrast(subset, (j) => Math.abs(j.grossBps), { ...base, seed: base.seed + 700 }),
      afterFee: blockContrast(subset, (j) => j.afterFeeBps, { ...base, seed: base.seed + 1000 }),
    };
  }

  return {
    protocol: REGIME_PROTOCOL,
    model: { id: model, label: entry.label },
    target: REGIME_TARGET,
    scope,
    riskProtocol: risk.protocol.version,
    bands: REGIME_BANDS.map(({ id, label, rule }) => ({ id, label, rule })),
    coverage: { outcomes: rows.length, joined: joined.length, missing },
    byRole, contrast,
    method: `Notional-weighted mean markout per regime band, plus a per-fill (equal-weight) contrast and the median. Interval: deterministic bootstrap of ${blockMs / MIN}-minute UTC blocks, percentile 95%. Descriptive only.`,
    ...(includeFills ? { fills: joined, unjoined } : {}),
  };
}

/** Run the lens under every risk model so a result is never reported for one model alone. */
export function regimeSensitivity(rows, risk, { bootstrap = 0 } = {}) {
  return RISK_MODELS.map((m) => {
    const lens = evaluateRegimeLens(rows, risk, { model: m.id, bootstrap });
    return { model: m.id, label: m.label, joined: lens.coverage.joined, all: lens.contrast.all?.gross ?? null, maker: lens.contrast.maker?.gross ?? null, taker: lens.contrast.taker?.gross ?? null };
  });
}

/** Convenience: evaluate risk on a minute series and run the lens. */
export function runRegimeLens(rows, minutePoints, options = {}) {
  const risk = evaluateRisk(minutePoints, REGIME_TARGET);
  return { risk, lens: evaluateRegimeLens(rows, risk, options) };
}

export function regimeLensCSV(lens) {
  const header = ['role', 'regime', 'rule', 'fills', 'notional', 'notional_share', 'gross_bps', 'abs_bps', 'after_fee_bps', 'fee_known_fills', 'model', 'risk_horizon_minutes', 'risk_threshold_bps', 'protocol'];
  const f = (v) => (v === null || v === undefined ? '' : String(v));
  const lines = [header.join(',')];
  for (const role of ROLES) for (const b of lens.byRole[role]) {
    lines.push([role, b.id, '"' + b.rule + '"', b.fills, b.notional, f(b.notionalShare), f(b.grossBps), f(b.absBps), f(b.afterFeeBps), b.feeKnownFills, lens.model.id, lens.target.horizonMinutes, lens.target.thresholdBps, lens.protocol].join(','));
  }
  return lines.join('\n') + '\n';
}

/** One honest sentence for a contrast object produced above (values in bps). */
export function describeContrast(c, { unit = 'bps', worseWhenNegative = true } = {}) {
  if (!c || c.differenceBps === null) return 'Not enough fills in both calm and turbulent regimes.';
  const fmt = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1));
  const d = c.differenceBps;
  const word = d === 0 ? 'no different' : (d < 0) === worseWhenNegative ? `${fmt(Math.abs(d))} ${unit} worse` : `${fmt(Math.abs(d))} ${unit} better`;
  if (c.ciLow === null) return `Turbulent fills were ${word} than calm fills; no interval available.`;
  const excludesZero = c.ciLow > 0 || c.ciHigh < 0;
  return `Turbulent fills were ${word} than calm fills (95% interval ${fmt(c.ciLow)} to ${fmt(c.ciHigh)} ${unit}, ${c.blocks} time blocks) — ${excludesZero ? 'the interval excludes zero' : 'the interval includes zero, so the sign is not established'}.`;
}
