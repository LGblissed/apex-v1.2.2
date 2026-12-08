"""Independent exact-Fraction Phoenix average-cost transition oracle (stdlib only), protocol phoenix-average-cost/2.

Usage:
    python -I test/cost_oracle.py FILLS.csv|REPLAY.json [TOLERANCE_USDC]      # default tolerance 0.000001 (1 micro-USDC)
    python -I test/cost_oracle.py --selftest

Same semantics as adapters/cost-oracle.js: ONE declared tolerance; quantity errors are lots and fail
on any non-zero value; zero-size fills and non-positive prices are invalid transitions.
CSV columns: before, after, delta, price, v_before, v_after, realized.
JSON: {"fills":[{before, after, delta, price, quoteBefore, quoteAfter, realized}, ...]} or a bare list.
"""
import csv, json, sys
from fractions import Fraction

DEFAULT_TOLERANCE = '0.000001'


def verify_fill(qb, vb, d, p, qa, va, r, tolerance=Fraction(DEFAULT_TOLERANCE)):
    """Return (category, quantity_error, realized_error, quote_error); errors are Fractions or None."""
    qb, vb, d, p, qa, va, r = (Fraction(str(x)) for x in (qb, vb, d, p, qa, va, r))
    if qb + d != qa:
        return 'quantity_mismatch', abs(qb + d - qa), None, None
    if d == 0 or p <= 0:
        return 'invalid_transition', Fraction(0), None, None
    if qb == 0 and abs(vb) > tolerance:
        return 'invalid_transition', Fraction(0), None, abs(vb)
    if qb == 0:
        cat, exp_r, exp_va = 'expand', Fraction(0), -d * p
    elif (qb > 0 and d > 0) or (qb < 0 and d < 0):
        cat, exp_r, exp_va = 'expand', Fraction(0), vb - d * p
    elif qa == 0:
        cat, exp_r, exp_va = 'close', vb - d * p, Fraction(0)
    elif (qb > 0 and qa > 0) or (qb < 0 and qa < 0):
        cat = 'reduce'
        exp_va = vb * qa / qb
        exp_r = -(exp_va - vb) - d * p
    else:
        cat, exp_r, exp_va = 'flip', vb + qb * p, -qa * p
    return cat, Fraction(0), abs(r - exp_r), abs(va - exp_va)


def audit(rows, tolerance):
    tol = Fraction(str(tolerance))
    assert tol >= 0, 'Cost tolerance must be nonnegative'
    counts = {k: 0 for k in ('expand', 'reduce', 'close', 'flip', 'quantity_mismatch', 'invalid_transition')}
    max_r = max_v = max_q = Fraction(0)
    violations = 0
    for row in rows:
        cat, qerr, rerr, verr = verify_fill(*row, tolerance=tol)
        counts[cat] += 1
        bad = False
        if qerr > 0:
            bad = True
            max_q = max(max_q, qerr)
        if cat == 'invalid_transition':
            bad = True
        if rerr is not None:
            max_r = max(max_r, rerr)
        if verr is not None:
            max_v = max(max_v, verr)
        if (rerr is not None and rerr > tol) or (verr is not None and verr > tol):
            bad = True
        violations += bad
    return counts, violations, max_r, max_v, max_q


def selftest():
    f = lambda *a: a  # before, v_before, delta, price, after, v_after, realized
    avg = [f('0', '0', '1', '100', '1', '-100', '0'), f('1', '-100', '1', '110', '2', '-210', '0'),
           f('2', '-210', '-1', '130', '1', '-105', '25'), f('1', '-105', '-1', '140', '0', '0', '35')]
    fifo = [avg[0], avg[1], f('2', '-210', '-1', '130', '1', '-110', '30'), f('1', '-110', '-1', '140', '0', '0', '30')]
    opus = [f('-10', '1000', '5', '90', '-5', '470', '80'), f('-5', '470', '5', '90', '0', '0', '20')]
    drift = [f('0', '0', '1', '100', '1', '-99.99995', '-0.00005')]
    assert audit(avg, DEFAULT_TOLERANCE)[1] == 0
    assert audit(fifo, DEFAULT_TOLERANCE)[1] == 1
    assert audit(opus, DEFAULT_TOLERANCE)[1] == 1
    assert audit(drift, DEFAULT_TOLERANCE)[1] == 1, '50 micro-USDC drift must fail at 1 micro-USDC'
    assert audit(drift, '0.0001')[1] == 0
    assert audit([f('0', '0', '1', '100', '2', '-100', '0')], '1000')[1] == 1, 'lots never hide behind a money tolerance'
    assert audit([f('1', '-100', '0', '100', '1', '-100', '0')], '1')[1] == 1
    assert audit([f('0', '2', '1', '100', '1', '-98', '0')], DEFAULT_TOLERANCE)[1] == 1
    assert audit([f('0', '0', '0.000000000000000001', '0.1', '0.000000000000000001',
                    '0.000001', '0')], DEFAULT_TOLERANCE)[1] == 1
    print('PASS selftest: average-cost, FIFO, Opus, 50 micro-USDC drift, lots and invalid transitions')


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--selftest':
        selftest()
        sys.exit(0)
    path = sys.argv[1]
    tol = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_TOLERANCE
    rows = []
    if path.endswith('.json'):
        data = json.load(open(path))
        fills = data['fills'] if isinstance(data, dict) else data
        rows = [(x['before'], x['quoteBefore'], x['delta'], x['price'], x['after'], x['quoteAfter'], x['realized']) for x in fills]
    else:
        with open(path) as fh:
            for x in csv.DictReader(fh):
                rows.append((x['before'], x['v_before'], x['delta'], x['price'], x['after'], x['v_after'], x['realized']))
    counts, viols, max_r, max_v, max_q = audit(rows, tol)
    assert rows, 'FAIL: no fill transitions to check'
    assert viols == 0, f'FAIL: {viols} violation(s) at tolerance {tol} USDC (max_r={float(max_r):.3e}, max_v={float(max_v):.3e}, max_lots={float(max_q):.3e})'
    print(f'PASS Phoenix average-cost oracle: {len(rows)} fills at tolerance {tol} USDC; counts={counts}; max_realized_err={float(max_r):.3e}; max_quote_err={float(max_v):.3e}')
