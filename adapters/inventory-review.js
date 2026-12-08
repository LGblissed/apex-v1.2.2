import { DEFAULT_MAX_GAP_MS, sideSign } from '../markout.js';
import { isDeclaredAuthority } from './sources.js';

export const INVENTORY_SOURCES = Object.freeze({
  accounting: 'https://docs.phoenix.trade/phoenix/margin-and-risk/entry-price-pnl',
  exportFormat: 'https://docs.phoenix.trade/history-export',
  funding: 'https://docs.phoenix.trade/phoenix/margin-and-risk/funding-rate',
  snapshots: 'https://github.com/Ellipsis-Labs/rise-public/blob/master/rust/types/src/trades.rs#L85-L141',
});
const PHOENIX_QUOTE_UNIT = 1e-6;

function unavailable(reason, detail) {
  return { available: false, reason, detail };
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function validIndex(index) {
  return Number.isSafeInteger(index) && index >= 0;
}

function hasInventoryScope(fill) {
  return fill && typeof fill.market === 'string' && fill.market.trim() &&
    isDeclaredAuthority(fill.authority) && validIndex(fill.traderPdaIndex) && validIndex(fill.subaccountIndex);
}

export function scopeInventoryFills(fills) {
  const accounts = new Map();
  let unscoped = 0;
  for (const fill of fills) {
    if (!hasInventoryScope(fill)) {
      unscoped++;
      continue;
    }
    const { market, authority, traderPdaIndex, subaccountIndex } = fill;
    const key = JSON.stringify([market, authority, traderPdaIndex, subaccountIndex]);
    if (!accounts.has(key)) accounts.set(key, []);
    accounts.get(key).push(fill);
  }
  return { accounts, unscoped };
}

function knownFee(fill) {
  if (fill.feeBps != null) {
    if (!Number.isFinite(fill.feeBps)) return null;
    const converted = (fill.feeBps / 10_000) * (fill.px * fill.qty);
    return Number.isFinite(converted) ? converted : null;
  }
  return Number.isFinite(fill.feeQuote) ? fill.feeQuote : null;
}

function checkedSeries(input) {
  if (!Array.isArray(input) ||
      input.some((point) => !point || !validTimestamp(point.ts) || !(point.px > 0) || !Number.isFinite(point.px))) {
    return null;
  }
  const result = [];
  for (const point of [...input].sort((a, b) => a.ts - b.ts)) {
    const last = result.at(-1);
    if (last?.ts === point.ts) {
      if (last.px !== point.px) last.px = null;
    } else {
      result.push({ ts: point.ts, px: point.px });
    }
  }
  return result;
}

function sum(values) {
  let total = 0;
  let leftover = 0;
  for (const value of values) {
    const corrected = value - leftover;
    const next = total + corrected;
    leftover = (next - total) - corrected;
    total = next;
  }
  return total;
}

function overlapsExcluded(excluded, scope, start, end) {
  if (!Array.isArray(excluded)) return excluded !== 0;
  return excluded.some((event) => {
    if (!event) return true;
    for (const key of ['market', 'authority', 'traderPdaIndex', 'subaccountIndex']) {
      if (event[key] != null && event[key] !== scope[key]) return false;
    }
    return !validTimestamp(event.ts) || (event.ts >= start && event.ts <= end);
  });
}

/**
 * Marked change implied by the observed inventory of one linear perp book,
 * holding the captured position between the fills supplied by the caller.
 *
 * With qT = q0 + sum(dq), execution plus opening and captured inventory move is
 * sum(dq * (m_i - p_i)) + q0 * (mT - m0) + sum(dq * (mT - m_i)).
 * Expanding terms gives qT * mT - q0 * m0 - sum(dq * p_i).
 *
 * The start mark is strictly before the first fill. The end target is after
 * the last fill and uses a mark at or before that target. The caller supplies
 * any known size-changing events excluded from this interval.
 */
export function reviewInventory(fills, seriesByMarket, {
  maxGapMs = DEFAULT_MAX_GAP_MS,
  endTs,
  excludedPositionChanges = 0,
} = {}) {
  if (!Array.isArray(fills) || !fills.length) return unavailable('no_fills', 'This window has no captured fills.');
  if (!validIndex(maxGapMs)) {
    return unavailable('invalid_reference_age', 'Use a finite maximum reference age in whole milliseconds.');
  }
  if (fills.some((fill) => !fill || !validTimestamp(fill.ts) ||
      !(fill.px > 0) || !Number.isFinite(fill.px) || !(fill.qty > 0) || !Number.isFinite(fill.qty))) {
    return unavailable('invalid_fill', 'Every captured fill needs an execution time, positive price and positive quantity.');
  }
  const { accounts, unscoped } = scopeInventoryFills(fills);
  if (unscoped || accounts.size !== 1) {
    return unavailable('uncertain_scope', 'Inventory review requires one market and one declared authority with its PDA and subaccount indices.');
  }
  const { market, authority, traderPdaIndex, subaccountIndex } = fills[0];
  if (fills.some((fill) => !Number.isFinite(fill.positionBefore) || !Number.isFinite(fill.positionAfter))) {
    return unavailable('missing_positions', 'Every captured fill needs observed before and after position snapshots.');
  }

  const ordered = [...fills].sort((a, b) => a.ts - b.ts || (a.sourceLine ?? 0) - (b.sourceLine ?? 0));
  const deltas = [];
  for (const [index, fill] of ordered.entries()) {
    const prior = ordered[index - 1];
    if (prior?.ts === fill.ts && (!validIndex(prior.sourceLine) || !validIndex(fill.sourceLine) ||
        prior.sourceLine >= fill.sourceLine)) {
      return unavailable('ambiguous_fill_order', 'Simultaneous fills need distinct source-order positions.');
    }
    if (prior && prior.positionAfter !== fill.positionBefore) {
      return unavailable('position_discontinuity', 'Adjacent captured position snapshots disagree.');
    }
    let delta;
    try {
      delta = sideSign(fill.side) * fill.qty;
    } catch {
      return unavailable('invalid_fill', 'Every captured fill needs a recognized buy or sell side.');
    }
    // Positions and size went through decimal-to-Number parsing. Tolerate
    // subtraction roundoff without accepting changes below that resolution.
    const { positionBefore, positionAfter } = fill;
    const scale = Math.max(Math.abs(positionBefore), Math.abs(positionAfter), Math.abs(delta));
    const tolerance = (4 * Number.EPSILON) * scale;
    if (Math.abs(delta) <= tolerance || Math.abs(positionAfter - positionBefore - delta) > tolerance) {
      return unavailable('inconsistent_position_delta', 'Fill side or size disagrees with its observed position change.');
    }
    deltas.push(delta);
  }

  const series = checkedSeries(Object.hasOwn(seriesByMarket ?? {}, market) ? seriesByMarket[market] : []);
  if (!series || series.length < 2) {
    return unavailable('insufficient_reference', 'The selected market needs valid benchmark observations.');
  }
  const lastFill = ordered.at(-1);
  const terminalTarget = endTs ?? series.at(-1).ts;
  if (!validTimestamp(terminalTarget) || terminalTarget <= lastFill.ts || terminalTarget > series.at(-1).ts) {
    return unavailable('uncertain_terminal_reference', 'Use a terminal target after the last fill and within the benchmark range.');
  }
  const terminalReference = series.findLast((point) => point.ts <= terminalTarget);
  if (!terminalReference || terminalReference.ts <= lastFill.ts ||
      terminalReference.px === null || terminalTarget - terminalReference.ts > maxGapMs) {
    return unavailable('uncertain_terminal_reference', 'A fresh, unambiguous terminal mark after the last fill is required.');
  }
  const scope = { market, authority, traderPdaIndex, subaccountIndex };
  if (overlapsExcluded(excludedPositionChanges, scope, ordered[0].ts, terminalTarget)) {
    return unavailable('excluded_position_changes', 'Known or unquantified position changes were excluded from this window.');
  }

  let priorIndex = -1;
  let maxFillReferenceAgeMs = 0;
  const fillReferences = [];
  for (const fill of ordered) {
    while (series[priorIndex + 1]?.ts < fill.ts) priorIndex++;
    const reference = series[priorIndex];
    if (!reference || reference.px === null || fill.ts - reference.ts > maxGapMs) {
      return unavailable('uncertain_fill_reference', 'Each fill needs its own fresh, unambiguous pre-fill benchmark.');
    }
    maxFillReferenceAgeMs = Math.max(maxFillReferenceAgeMs, fill.ts - reference.ts);
    fillReferences.push(reference);
  }

  const openingPosition = ordered[0].positionBefore;
  const endingPosition = lastFill.positionAfter;
  const openingReference = fillReferences[0];
  const executionQuote = sum(ordered.map((fill, index) => deltas[index] * (fillReferences[index].px - fill.px)));
  const openingInventoryMoveQuote = openingPosition * (terminalReference.px - openingReference.px);
  const capturedInventoryMoveQuote = sum(fillReferences.map((reference, index) =>
    deltas[index] * (terminalReference.px - reference.px)));
  const modeledMarkedChangeQuote = sum([executionQuote, openingInventoryMoveQuote, capturedInventoryMoveQuote]);
  const modeledCashFlows = sum(ordered.map((fill, index) => deltas[index] * fill.px));
  const identityResidualQuote = modeledMarkedChangeQuote -
    (endingPosition * terminalReference.px - openingPosition * openingReference.px - modeledCashFlows);
  const fees = ordered.map(knownFee).filter((value) => value !== null);
  const observedFeesQuote = fees.length === ordered.length ? sum(fees) : null;
  const afterObservedFeesQuote = observedFeesQuote === null ? null : modeledMarkedChangeQuote - observedFeesQuote;
  const result = {
    executionQuote, openingInventoryMoveQuote, capturedInventoryMoveQuote, modeledMarkedChangeQuote,
    observedFeesQuote, afterObservedFeesQuote, identityResidualQuote,
  };
  if (Object.values(result).some((value) => value !== null && !Number.isFinite(value))) {
    return unavailable('numeric_range', 'The captured values exceed the supported numeric range.');
  }
  // The Phoenix export reports USDC to at most six decimals. Withhold results
  // whose independently evaluated bridge disagrees by more than one quote unit.
  if (Math.abs(identityResidualQuote) > PHOENIX_QUOTE_UNIT) {
    return unavailable('identity_residual', 'The two valuation formulas disagree by more than one micro-USDC.');
  }
  return {
    available: true, ...scope, authorityEvidence: 'declared',
    fillCount: ordered.length, startTs: ordered[0].ts, endTs: terminalTarget,
    openingPosition, endingPosition, openingReference, terminalReference,
    maxFillReferenceAgeMs, terminalReferenceAgeMs: terminalTarget - terminalReference.ts, feeKnown: fees.length,
    ...result,
  };
}
