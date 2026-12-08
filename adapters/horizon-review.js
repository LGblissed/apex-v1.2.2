import { sideSign } from '../markout.js';

export const MARKOUT_CAP_BPS = 50;

export function weightedFills(entries) {
  const notionals = new Map();
  let largest = 0;
  for (const { i, fill } of entries) {
    const notional = fill.px * fill.qty;
    if (!Number.isSafeInteger(i) || i < 0 || notionals.has(i) || !Number.isFinite(notional) || notional <= 0) {
      throw new Error('Horizon review requires distinct fill indices and positive finite notionals.');
    }
    notionals.set(i, notional);
    largest = Math.max(largest, notional);
  }
  let total = 0;
  for (const [i, notional] of notionals) {
    const weight = notional / largest;
    notionals.set(i, weight);
    total += weight;
  }
  return { weights: notionals, total };
}

export function outcomesAt(rows, h, weights) {
  if (!Number.isSafeInteger(h) || h <= 0) throw new Error('Horizon must be positive integer milliseconds.');
  const selected = new Map();
  for (const row of rows) {
    if (row.h === h && weights.has(row.i)) {
      if (selected.has(row.i) || !Number.isFinite(row.grossBps) || !Number.isFinite(row.refPx) || row.refPx <= 0) {
        throw new Error('Horizon review requires distinct, valid outcomes for each fill and horizon.');
      }
      selected.set(row.i, row);
    }
  }
  return selected;
}

function weightedOutcomes(weights, outcomes) {
  let sum = 0;
  let total = 0;
  for (const [i, row] of outcomes) {
    const weight = weights.get(i);
    sum += weight * row.grossBps;
    total += weight;
  }
  return total ? sum / total : null;
}

/** Compare reference movement over two horizons using only fills present at both. */
export function compareHorizonOutcomes(entries, rows, fromMs, toMs) {
  if (toMs < fromMs) throw new Error('Comparison horizon must follow its baseline.');
  const { weights, total } = weightedFills(entries);
  const from = outcomesAt(rows, fromMs, weights);
  const to = fromMs === toMs ? from : outcomesAt(rows, toMs, weights);
  let paired = 0;
  let commonWeight = 0;
  let sumFrom = 0;
  let sumTo = 0;
  let change = 0;
  for (const { i, fill } of entries) {
    const earlier = from.get(i);
    const later = to.get(i);
    if (!earlier || !later) continue;
    const weight = weights.get(i);
    paired++;
    commonWeight += weight;
    sumFrom += weight * earlier.grossBps;
    sumTo += weight * later.grossBps;
    change += weight * (sideSign(fill.side) * (later.refPx - earlier.refPx) / fill.px) * 10_000;
  }
  const meanChangeBps = commonWeight ? change / commonWeight : null;
  const allFrom = weightedOutcomes(weights, from);
  const allTo = weightedOutcomes(weights, to);
  const changeWithDifferentFillsBps = allFrom === null || allTo === null ? null : allTo - allFrom;
  if ([meanChangeBps, changeWithDifferentFillsBps].some(value => value !== null && !Number.isFinite(value)) ||
      !Number.isFinite(sumFrom) || !Number.isFinite(sumTo)) throw new Error('Horizon comparison exceeds the supported numeric range.');
  return {
    attempted: entries.length, fromMatched: from.size, toMatched: to.size, paired,
    pairedNotionalShare: total ? commonWeight / total : null,
    meanFromBps: commonWeight ? sumFrom / commonWeight : null,
    meanToBps: commonWeight ? sumTo / commonWeight : null,
    meanChangeBps,
    changeWithDifferentFillsBps,
  };
}

/**
 * Sharp range for the captured fills' notional-weighted capped gross score.
 * Observed scores are capped at ±capBps. Each missing score can be anywhere in that interval.
 */
export function boundedMarkout(entries, rows, horizonMs, capBps = MARKOUT_CAP_BPS) {
  if (!Number.isFinite(capBps) || capBps <= 0 || capBps > 10_000) throw new Error('The markout cap must be between zero and 10,000 bps.');
  const { weights, total } = weightedFills(entries);
  const selected = outcomesAt(rows, horizonMs, weights);
  let sum = 0;
  let observed = 0;
  let missing = 0;
  let clipped = 0;
  for (const [i, weight] of weights) {
    const row = selected.get(i);
    if (row) {
      const bounded = Math.max(-capBps, Math.min(capBps, row.grossBps));
      sum += (weight / total) * bounded;
      observed += weight;
      if (bounded !== row.grossBps) clipped++;
    } else {
      missing += weight;
    }
  }
  const share = total ? observed / total : null;
  const missingImpact = total ? (missing / total) * capBps : null;
  return {
    attempted: entries.length, matched: selected.size, clipped, capBps,
    observedNotionalShare: share,
    matchedMeanBps: share ? sum / share : null,
    lowerBps: total ? Math.max(-capBps, sum - missingImpact) : null,
    upperBps: total ? Math.min(capBps, sum + missingImpact) : null,
    missingMeanForZeroBps: missing ? -(sum / (missing / total)) : null,
  };
}
