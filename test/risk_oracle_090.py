"""Independent Python stdlib prequential oracle for MARKOUT 0.9.0 Risk Lab (Rough-Vol L1 + Bipower + Vovk Hedge)."""
import csv, json, sys, math
from collections import defaultdict
from datetime import datetime, timezone

def clip_p(p, eps=1e-6): return min(1.0 - eps, max(eps, p))
def sigmoid(x): return 1.0 / (1.0 + math.exp(-x)) if x >= 0 else math.exp(x) / (1.0 + math.exp(x))
def log_loss(p, y):
    c = clip_p(p)
    return -(y * math.log(c) + (1.0 - y) * math.log1p(-c))

def solve_linear(A, b):
    n = len(b)
    M = [row[:] + [b[i]] for i, row in enumerate(A)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(M[r][col]))
        M[col], M[piv] = M[piv], M[col]
        d = M[col][col] if abs(M[col][col]) > 1e-12 else 1e-12
        for r in range(col + 1, n):
            f = M[r][col] / d
            for c in range(col, n + 1):
                M[r][c] -= f * M[col][c]
    x = [0.0] * n
    for r in range(n - 1, -1, -1):
        s = M[r][n] - sum(M[r][c] * x[c] for c in range(r + 1, n))
        x[r] = s / (M[r][r] if abs(M[r][r]) > 1e-12 else 1e-12)
    return x

def run_oracle(points, h_min=5, b_bps=50):
    MIN = 60000; h_ms = h_min * MIN; thresh = b_bps / 10000.0
    by = {ts: px for ts, px in points}
    a5, a15, a60, a240 = [1.0 - math.exp(-math.log(2.0) / hl) for hl in (5, 15, 60, 240)]
    ew5 = ew15 = ew60 = ew240 = ewrv = ewbv = None
    pr = pp = pt = None
    L2 = 5.0; FG = 0.997
    models = {
        d: ([0.0] * d, [[L2 if r == c else 0.0 for c in range(d)] for r in range(d)])
        for d in (5, 6)
    }
    vw = [1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0]
    FS = 0.005; RG = 0.97; en = 1.0; ed = 2.0
    st08 = [[0, 0] for _ in range(4)]
    tot = ev = 0; rec = []; rev = 0; pend = None
    issues = []; scored = []

    def pred_r(x):
        w, _ = models[len(x)]
        return clip_p(sigmoid(sum(wi * xi for wi, xi in zip(w, x))))

    def upd_r(x, y):
        D = len(x)
        w, H = models[D]
        p = pred_r(x); g = [(p - y) * xi for xi in x]; v = p * (1.0 - p)
        for r in range(D):
            for c in range(D):
                H[r][c] = FG * H[r][c] + (1.0 - FG) * (L2 if r == c else 0.0) + v * x[r] * x[c]
        step = solve_linear(H, g)
        for r in range(D): w[r] -= step[r]

    for ts, px in points:
        if pend is not None and ts >= pend['maturity']:
            row = pend; pend = None
            end = by.get(row['maturity'])
            row['status'] = 'missing' if end is None else 'matured'
            if end is not None:
                y = 1 if abs(math.log(end) - math.log(row['price'])) >= thresh else 0
                row['outcome'] = y
                if row['pModel'] is not None:
                    scored.append(row)
                    ls = [log_loss(row['pRolling'], y), log_loss(row['pEwmaRate'], y), log_loss(row['pRough'], y)]
                    wn = [vw[k] * math.exp(-ls[k]) for k in range(3)]; swn = sum(wn)
                    for k in range(3): vw[k] = (1.0 - FS) * (wn[k] / swn) + FS / 3.0
                tot += 1; ev += y; rec.append(y); rev += y
                if len(rec) > 60: rev -= rec.pop(0)
                en = RG * en + y; ed = RG * ed + 1.0
                st08[row['bin']][0] += 1; st08[row['bin']][1] += y
                upd_r(row['x'], y)
                upd_r(row['x'][:5], y)
        if pp is not None and ts - pt == MIN:
            r = math.log(px / pp); ar = abs(r); r2 = r * r
            bv = (math.pi / 2.0) * ar * abs(pr) if pr is not None else r2
            if ew5 is None:
                ew5 = ew15 = ew60 = ew240 = max(ar, 1e-5); ewrv = max(r2, 1e-10); ewbv = max(bv, 1e-10)
            else:
                ew5 = a5 * ar + (1.0 - a5) * ew5; ew15 = a15 * ar + (1.0 - a15) * ew15
                ew60 = a60 * ar + (1.0 - a60) * ew60; ew240 = a240 * ar + (1.0 - a240) * ew240
                ewrv = a15 * r2 + (1.0 - a15) * ewrv; ewbv = a15 * bv + (1.0 - a15) * ewbv
            pr = r
        else:
            pr = None
        pp = px; pt = ts
        if ts % h_ms != 0: continue
        ss = 0.0; ok = True
        for j in range(15):
            a = by.get(ts - j * MIN); b = by.get(ts - (j + 1) * MIN)
            if a is None or b is None: ok = False; break
            d = math.log(a) - math.log(b); ss += d * d
        if not ok: continue
        sc = math.sqrt((ss / 15.0) * h_min) / thresh
        bn = 0 if sc < 0.5 else (1 if sc < 1.0 else (2 if sc < 2.0 else 3))
        cs = math.sqrt(math.pi / 2.0) * math.sqrt(h_min) / thresh
        x = [1.0, math.log(max(ew5*cs,1e-3)), math.log(max(ew15*cs,1e-3)), math.log(max(ew60*cs,1e-3)), math.log(max(ew240*cs,1e-3)), max(-2.0, min(1.0, math.log(max(ewbv,1e-12)/max(ewrv,1e-12))))]
        ready = tot >= 60
        base = (ev + 1.0) / (tot + 2.0); roll = (rev + 1.0) / (len(rec) + 2.0); pe = clip_p(en / ed)
        s0 = st08[bn]; leg = (s0[1] + 20.0 * base) / (s0[0] + 20.0)
        prg = pred_r(x); pv = vw[0] * roll + vw[1] * pe + vw[2] * prg
        row = dict(ts=ts, maturity=ts+h_ms, price=px, bin=bn, trainingLabels=tot, x=x, status='pending',
                   pBase=base if ready else None, pRolling=roll if ready else None, pEwmaRate=pe if ready else None,
                   pLegacy080=leg if ready else None, pRoughA3=pred_r(x[:5]) if ready else None,
                   pRough=prg if ready else None, pModel=pv if ready else None)
        issues.append(row); pend = row
    return issues, scored


def close(observed, expected):
    if expected is None:
        assert observed is None, observed
    else:
        assert abs(observed - expected) < 1e-11, (observed, expected)


def verify_report(points, h, issues, scored, scores, ref):
    assert ref['protocol']['version'] == 'risk-event/2'
    assert ref['range'] == {'startMs': points[0][0], 'endMs': points[-1][0], 'observations': len(points)}
    n = len(scored)
    grid = sum(ts % (h * 60000) == 0 for ts, _ in points)
    expected_coverage = dict(grid=grid, noContext=grid - len(issues), warmup=sum(a['pModel'] is None for a in issues),
                             issued=len(issues), scored=n)
    for key in ('matured', 'missing', 'pending'):
        expected_coverage[key] = sum(a['status'] == key for a in issues)
    assert all(ref['coverage'][key] == value for key, value in expected_coverage.items()), expected_coverage
    assert len(ref['issues']) == len(issues) and len(ref['scored']) == n
    probabilities = ['pBase', 'pRolling', 'pEwmaRate', 'pLegacy080', 'pRough', 'pModel']
    if ref['issues'] and 'pRoughA3' in ref['issues'][0]:
        probabilities.append('pRoughA3')
    for a, b in zip(issues, ref['issues'], strict=True):
        for key in ('ts', 'maturity', 'price', 'bin', 'trainingLabels', 'status', 'outcome'):
            assert a.get(key) == b.get(key), ('issue', key, a['ts'])
        for key in probabilities:
            close(b[key], a[key])

    by_day = defaultdict(list)
    bins = [[] for _ in range(5)]
    cumulative = 0
    for a, b in zip(scored, ref['scored'], strict=True):
        for key in ('ts', 'maturity', 'outcome'):
            assert a[key] == b[key], ('scored issue', key, a['ts'])
        for key in probabilities:
            close(b[key], a[key])
        y = a['outcome']
        model_loss = (a['pModel'] - y) ** 2
        base_gain = (a['pBase'] - y) ** 2 - model_loss
        roll_gain = (a['pRolling'] - y) ** 2 - model_loss
        log_gain = log_loss(a['pBase'], y) - log_loss(a['pModel'], y)
        cumulative += base_gain
        close(b['brierGain'], base_gain)
        close(b['brierGainVsRolling'], roll_gain)
        close(b['cumulativeGain'], cumulative)
        day = datetime.fromtimestamp(a['ts'] / 1000, timezone.utc).date().isoformat()
        by_day[day].append((y, base_gain, roll_gain, log_gain))
        bins[min(4, int(a['pModel'] * 5))].append(a)

    if n:
        assert ref['scores']['n'] == n
        close(ref['scores']['eventRate'], sum(a['outcome'] for a in scored) / n)
        for k, v in scores.items():
            close(ref['scores'][k], v)
    else:
        assert ref['scores'] is None
    for (day, entries), row in zip(by_day.items(), ref['daily'], strict=True):
        assert (day, len(entries), sum(v[0] for v in entries)) == (row['day'], row['n'], row['events'])
        for idx, key in enumerate(('brierGain', 'brierGainVsRolling', 'logGain'), 1):
            close(row[key], math.fsum(v[idx] for v in entries) / len(entries))
    for idx, (entries, row) in enumerate(zip(bins, ref['reliability'], strict=True)):
        assert (idx / 5, (idx + 1) / 5, len(entries)) == (row['lo'], row['hi'], row['n'])
        close(row['meanP'], math.fsum(a['pModel'] for a in entries) / len(entries) if entries else None)
        close(row['frequency'], sum(a['outcome'] for a in entries) / len(entries) if entries else None)


if __name__ == '__main__':
    pts = [(int(r['available_at_ms']), float(r['price'])) for r in csv.DictReader(open(sys.argv[1]))]
    ref = json.load(open(sys.argv[2])) if len(sys.argv) > 2 else None
    h = ref['protocol']['horizonMinutes'] if ref else 5
    b = ref['protocol']['thresholdBps'] if ref else 50
    issues, scored = run_oracle(pts, h, b)
    n = len(scored)
    names = [('Base', 'pBase'), ('Rolling', 'pRolling'), ('Legacy080', 'pLegacy080'), ('Rough', 'pRough'), ('Model', 'pModel')]
    if ref and ref['scores'] and 'brierRoughA3' in ref['scores']:
        names.extend([('RoughA3', 'pRoughA3'), ('Ewma', 'pEwmaRate')])
    scores = {}
    if n:
        for name, key in names:
            scores['brier' + name] = math.fsum((a[key] - a['outcome']) ** 2 for a in scored) / n
            scores['log' + name] = math.fsum(log_loss(a[key], a['outcome']) for a in scored) / n
    if ref:
        verify_report(pts, h, issues, scored, scores, ref)
    print(f"PASS Risk Lab oracle: {len(issues)} issues, {n} scored, keyed audit tables and model scores")
