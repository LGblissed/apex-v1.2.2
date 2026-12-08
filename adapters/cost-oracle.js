// Phoenix average-cost transition verifier in exact BigInt arithmetic (protocol phoenix-average-cost/2).
//
// Why it exists: the cash identity  R + dV + d·p = 0  holds for FIFO books, for perturbed virtual-quote
// books and for the true average-cost book alike, so a window can reconcile while its per-fill realized
// split is wrong. This module checks each fill transition against the average-cost entry rule that
// Phoenix documents (virtual quote V = −q · entry price; reductions keep the entry price).
//
// Scope of a PASS: every supplied transition is compatible with the rule within ONE declared tolerance
// (default 1 micro-USDC, the same value used by the Python oracle, the CLI, the tests and the UI).
// It authenticates neither the source of the fields nor the completeness of the fill set.

export const COST_PROTOCOL = 'phoenix-average-cost/2';
export const DEFAULT_TOLERANCE_USDC = '0.000001';

const SCALE = 10n ** 18n;
const NUMBER_SCALE = Number(SCALE);

function toBigDecimal(value) {
  if (typeof value === 'bigint') return value;
  const s = String(value).trim();
  const m = /^(-?)(\d{1,24})(?:\.(\d{1,18}))?$/.exec(s);
  if (!m) throw new Error('Invalid decimal for cost oracle: ' + s);
  const [, sign, whole, frac = ''] = m;
  return (sign ? -1n : 1n) * (BigInt(whole) * SCALE + BigInt(frac.padEnd(18, '0')));
}

const absBig = (x) => (x < 0n ? -x : x);

/** Parse a tolerance (decimal string or finite non-negative number) into 1e18-scaled USDC. */
export function toleranceToScale(value = DEFAULT_TOLERANCE_USDC) {
  let text = typeof value === 'number' ? (Number.isFinite(value) ? value.toFixed(18) : '') : String(value).trim();
  if (!/^\d{1,12}(?:\.\d{1,18})?$/.test(text)) throw new Error('Cost tolerance must be a non-negative decimal in USDC.');
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
  return toBigDecimal(text || '0');
}

/**
 * Verify a single fill transition. Inputs are 1e18-scaled BigInts (as produced by financial-window.js)
 * or decimal strings. State convention: virtual quote V = −q · entry price.
 * Result categories: expand | reduce | close | flip | quantity_mismatch | invalid_transition.
 * Quantity is measured in base lots and never mixed with USDC errors.
 */
export function verifyAverageCostTransition(fill, toleranceScale = toleranceToScale()) {
  const qb = toBigDecimal(fill.before);
  const qa = toBigDecimal(fill.after);
  const d = toBigDecimal(fill.delta);
  const p = toBigDecimal(fill.px ?? fill.price);
  const vb = toBigDecimal(fill.quoteBefore ?? fill.v_before);
  const va = toBigDecimal(fill.quoteAfter ?? fill.v_after);
  const r = toBigDecimal(fill.realized);

  if (qb + d !== qa) {
    return {
      ok: false, category: 'quantity_mismatch',
      quantityErrorBase: Number(absBig(qb + d - qa)) / NUMBER_SCALE,
      realizedErrorUsdc: null, virtualQuoteErrorUsdc: null,
    };
  }
  if (d === 0n || p <= 0n) {
    return { ok: false, category: 'invalid_transition', quantityErrorBase: 0, realizedErrorUsdc: null, virtualQuoteErrorUsdc: null };
  }
  if (qb === 0n && absBig(vb) > toleranceScale) {
    return {
      ok: false, category: 'invalid_transition', quantityErrorBase: 0,
      realizedErrorUsdc: null, virtualQuoteErrorUsdc: Number(absBig(vb)) / NUMBER_SCALE,
    };
  }

  let category;
  let denominator = SCALE;
  let expectedQuote;
  let expectedRealized;
  if (qb === 0n) {
    category = 'expand';
    expectedRealized = 0n;
    expectedQuote = -(d * p);
  } else if ((qb > 0n && d > 0n) || (qb < 0n && d < 0n)) {
    category = 'expand'; // opening from flat or adding to the position: realizes nothing
    expectedRealized = 0n;
    expectedQuote = vb * denominator - d * p;
  } else if (qa === 0n) {
    category = 'close';
    expectedQuote = 0n;
    expectedRealized = vb * denominator - d * p;
  } else if ((qb > 0n && qa > 0n) || (qb < 0n && qa < 0n)) {
    // Reduce at the original entry price. Cross-multiply so tolerance is tested without rounding.
    category = 'reduce';
    const quantity = absBig(qb);
    denominator *= quantity;
    expectedQuote = vb * absBig(qa) * SCALE;
    expectedRealized = vb * denominator - expectedQuote - d * p * quantity;
  } else {
    category = 'flip'; // zero-crossing: realize the whole old position, open the residual at the fill price
    expectedRealized = vb * denominator + qb * p;
    expectedQuote = -(qa * p);
  }

  const rErr = absBig(r * denominator - expectedRealized);
  const vErr = absBig(va * denominator - expectedQuote);
  const tolerance = toleranceScale * denominator;
  const errorScale = Number(denominator) * NUMBER_SCALE;
  return {
    ok: rErr <= tolerance && vErr <= tolerance,
    category, quantityErrorBase: 0,
    realizedErrorUsdc: Number(rErr) / errorScale,
    virtualQuoteErrorUsdc: Number(vErr) / errorScale,
  };
}

/**
 * Audit a fill sequence. `options.toleranceUsdc` defaults to DEFAULT_TOLERANCE_USDC (1 micro-USDC).
 * A legacy numeric second argument is still read as the tolerance in USDC.
 */
export function auditAverageCostLedger(fills, options = {}) {
  const requested = typeof options === 'object' && options !== null ? options.toleranceUsdc : options;
  const toleranceUsdc = requested === undefined ? DEFAULT_TOLERANCE_USDC : String(requested);
  const toleranceScale = toleranceToScale(requested === undefined ? DEFAULT_TOLERANCE_USDC : requested);
  const counts = { expand: 0, reduce: 0, close: 0, flip: 0, quantity_mismatch: 0, invalid_transition: 0 };
  let violations = 0;
  let maxRealizedErrorUsdc = 0;
  let maxVirtualQuoteErrorUsdc = 0;
  let maxQuantityErrorBase = 0;
  const firstViolations = [];

  for (let i = 0; i < fills.length; i++) {
    const res = verifyAverageCostTransition(fills[i], toleranceScale);
    counts[res.category]++;
    if (res.realizedErrorUsdc !== null && res.realizedErrorUsdc > maxRealizedErrorUsdc) maxRealizedErrorUsdc = res.realizedErrorUsdc;
    if (res.virtualQuoteErrorUsdc !== null && res.virtualQuoteErrorUsdc > maxVirtualQuoteErrorUsdc) maxVirtualQuoteErrorUsdc = res.virtualQuoteErrorUsdc;
    if (res.quantityErrorBase > maxQuantityErrorBase) maxQuantityErrorBase = res.quantityErrorBase;
    if (!res.ok) {
      violations++;
      if (firstViolations.length < 5) firstViolations.push({ index: i, id: fills[i].id ?? null, ...res });
    }
  }

  return {
    protocol: COST_PROTOCOL,
    certified: fills.length > 0 && violations === 0,
    scope: 'supplied fields only; not source authentication or completeness',
    totalFills: fills.length,
    violations,
    toleranceUsdc,
    counts,
    maxRealizedErrorUsdc,
    maxVirtualQuoteErrorUsdc,
    maxQuantityErrorBase,
    firstViolations,
  };
}
