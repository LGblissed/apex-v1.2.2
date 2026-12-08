import { sideSign } from '../markout.js';
import { outcomesAt, weightedFills } from './horizon-review.js';

/** Compare benchmarks at the same horizon with the same fills and notional weights. */
export function compareReferences(entries, rowsA, rowsB, horizonMs) {
  const { weights, total } = weightedFills(entries);
  const a = outcomesAt(rowsA, horizonMs, weights);
  const b = outcomesAt(rowsB, horizonMs, weights);
  let paired = 0;
  let commonWeight = 0;
  let sumA = 0;
  let sumB = 0;
  let difference = 0;
  let absoluteDifference = 0;
  let oppositeSigns = 0;
  let differentReferenceTimes = 0;
  let maxReferenceSeparationMs = 0;
  for (const { i, fill } of entries) {
    const baseline = a.get(i);
    const alternate = b.get(i);
    if (!baseline || !alternate) continue;
    const weight = weights.get(i);
    const change = (sideSign(fill.side) * (alternate.refPx - baseline.refPx) / fill.px) * 10_000;
    const separation = Math.abs(alternate.refTs - baseline.refTs);
    if (!Number.isSafeInteger(separation)) throw new Error('Benchmark comparison requires valid reference timestamps.');
    paired++;
    commonWeight += weight;
    sumA += weight * baseline.grossBps;
    sumB += weight * alternate.grossBps;
    difference += weight * change;
    absoluteDifference += weight * Math.abs(change);
    if (Math.sign(baseline.grossBps) === -Math.sign(alternate.grossBps) && baseline.grossBps !== 0) oppositeSigns++;
    if (separation) differentReferenceTimes++;
    maxReferenceSeparationMs = Math.max(maxReferenceSeparationMs, separation);
  }
  function average(value) {
    if (!commonWeight) return null;
    const result = value / commonWeight;
    if (!Number.isFinite(result)) throw new Error('Benchmark comparison exceeds the supported numeric range.');
    return result;
  }
  return {
    attempted: entries.length, matchedA: a.size, matchedB: b.size, paired,
    pairedNotionalShare: total ? commonWeight / total : null,
    meanABps: average(sumA), meanBBps: average(sumB),
    meanDifferenceBps: average(difference), meanAbsoluteDifferenceBps: average(absoluteDifference),
    oppositeSigns, differentReferenceTimes,
    maxReferenceSeparationMs: paired ? maxReferenceSeparationMs : null,
  };
}

/** Measure observed notional concentration in fixed UTC intervals. */
export function describeConcentration(entries, rows, horizonMs, blockMs) {
  if (!Number.isSafeInteger(blockMs) || blockMs <= 0) throw new Error('Block size must be positive integer milliseconds.');
  const { weights } = weightedFills(entries);
  const outcomes = outcomesAt(rows, horizonMs, weights);
  const blocks = new Map();
  let total = 0;
  for (const { i, fill } of entries) {
    if (!outcomes.has(i)) continue;
    if (!Number.isSafeInteger(fill.ts)) throw new Error('Concentration requires valid fill timestamps.');
    const start = Math.floor(fill.ts / blockMs) * blockMs;
    const weight = weights.get(i);
    blocks.set(start, (blocks.get(start) ?? 0) + weight);
    total += weight;
  }
  let sumSquares = 0;
  let largest = 0;
  let largestBlockStartMs = null;
  for (const [start, weight] of blocks) {
    const share = total ? weight / total : 0;
    sumSquares += share * share;
    if (share > largest || (share === largest && start < largestBlockStartMs)) {
      largest = share;
      largestBlockStartMs = start;
    }
  }
  return {
    blockMs, matched: outcomes.size, occupiedBlocks: blocks.size,
    notionalEquivalentBlocks: sumSquares ? 1 / sumSquares : null,
    largestBlockNotionalShare: total ? largest : null, largestBlockStartMs,
  };
}
