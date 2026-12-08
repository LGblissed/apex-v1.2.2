"""Independent stdlib oracle for risk-event/2. Recomputes every probability from past prices only (no shared state)."""
import csv, json, math, sys
from collections import defaultdict
from datetime import datetime, timezone
rows = list(csv.DictReader(open(sys.argv[1])))
prices = {int(r['available_at_ms']): float(r['price']) for r in rows}
r = json.load(open(sys.argv[2])); P = r['protocol']; H = P['horizonMinutes'] * 60000; THR = P['thresholdBps'] / 10000; MIN = 60000
ts = sorted(prices)
def ret2(t): return (math.log(prices[t]) - math.log(prices[t - MIN])) ** 2
def rv(t, W):
    if any((t - k * MIN) not in prices or (t - (k + 1) * MIN) not in prices for k in range(W)): return None
    return sum(ret2(t - k * MIN) for k in range(W)) / W
def feats(t):
    out = []
    for W in P['windows']:
        v = rv(t, W)
        if v is None: return None
        out.append(math.log(max(math.sqrt(P['horizonMinutes'] * v) / THR, 1e-6)))
    return out
def tod(t):
    h = ((t // MIN) % 1440) / 60
    return [math.sin(2*math.pi*h/24), math.cos(2*math.pi*h/24), math.sin(4*math.pi*h/24), math.cos(4*math.pi*h/24)]
def chol_solve(A, b):
    n = len(b); L = [[0.0]*n for _ in range(n)]
    for i in range(n):
        for j in range(i + 1):
            s = A[i][j] - sum(L[i][k]*L[j][k] for k in range(j))
            L[i][j] = math.sqrt(s) if i == j else s / L[j][j]
    y = [0.0]*n
    for i in range(n): y[i] = (b[i] - sum(L[i][k]*y[k] for k in range(i))) / L[i][i]
    x = [0.0]*n
    for i in reversed(range(n)): x[i] = (y[i] - sum(L[k][i]*x[k] for k in range(i+1, n))) / L[i][i]
    return x
def fit(X, y, lam):
    n, d = len(X), len(X[0]); mu = [sum(row[j] for row in X)/n for j in range(d)]
    sd = [math.sqrt(sum((row[j]-mu[j])**2 for row in X)/n) + 1e-9 for j in range(d)]
    Z = [[1.0] + [(row[j]-mu[j])/sd[j] for j in range(d)] for row in X]; k = d + 1; w = [0.0]*k
    for _ in range(60):
        g = [0.0]*k; Hm = [[0.0]*k for _ in range(k)]
        for z, yy in zip(Z, y):
            p = 1/(1+math.exp(-sum(a*b for a, b in zip(z, w)))); wt = p*(1-p) + 1e-9
            for a in range(k):
                g[a] += z[a]*(p-yy)
                for b in range(k): Hm[a][b] += wt*z[a]*z[b]
        for a in range(1, k): Hm[a][a] += lam; g[a] += lam*w[a]
        step = chol_solve(Hm, g); w = [a-b for a, b in zip(w, step)]
        if max(abs(s) for s in step) < 1e-10: break
    return mu, sd, w
def predict(m, x):
    mu, sd, w = m; return 1/(1+math.exp(-(w[0] + sum(w[j+1]*(x[j]-mu[j])/sd[j] for j in range(len(x))))))
issues = []; X = []; Y = []; model = pending = None; last = 0; recent = []; stat = [[0, 0] for _ in range(4)]; total = events = 0; scored = []
grid = no_features = missing = 0
for t in ts:
    if pending is not None and pending['ts'] + H <= t:
        a = pending
        pending = None
        end = a['ts'] + H
        if end not in prices:
            a['status'] = 'missing'
            missing += 1
        else:
            y = int(abs(math.log(prices[end]) - math.log(prices[a['ts']])) >= THR)
            a.update(y=y, status='matured')
            if a['p'] is not None:
                scored.append(a)
            total += 1
            events += y
            recent = (recent + [y])[-P['rollingLabels']:]
            stat[a['bin']][0] += 1
            stat[a['bin']][1] += y
            X.append(a['f'] + tod(a['ts']))
            Y.append(y)
            if len(Y) >= P['minTrainLabels'] and 0 < events < total and (last == 0 or len(Y) - last >= P['refitEvery']):
                model = fit(X, Y, P['ridge'])
                last = len(Y)
    if t % H: continue
    grid += 1
    f = feats(t)
    if f is None:
        no_features += 1
        continue
    ss = sum(ret2(t - k*MIN) for k in range(15)); z = math.sqrt(ss/15*P['horizonMinutes'])/THR
    b = 0 if z < .5 else 1 if z < 1 else 2 if z < 2 else 3; base = (events+1)/(total+2)
    ready = model is not None and total >= P['minTrainLabels']
    pending = {'ts': t, 'f': f, 'bin': b, 'status': 'pending',
        'p': ({'Base': base, 'Rolling': (sum(recent)+1)/(len(recent)+2),
        'Context': (stat[b][1]+P['shrinkage']*base)/(stat[b][0]+P['shrinkage']), 'Multi': predict(model, f + tod(t))} if ready else None)}
    issues.append(pending)

assert P['version'] == 'risk-event/2'
assert r['range'] == {'startMs': ts[0], 'endMs': ts[-1], 'observations': len(ts)}
assert r['coverage'] == dict(grid=grid, noFeatures=no_features, issued=len(issues), missing=missing,
                             pending=int(pending is not None), scored=len(scored), matured=total)
assert len(issues) == len(r['issues']), ('issue count', len(issues), len(r['issues']))
assert len(scored) == len(r['scored']), ('scored count', len(scored), len(r['scored']))
names = ('Base', 'Rolling', 'Context', 'Multi')
worst = 0.0
for a, s in zip(issues, r['issues'], strict=True):
    assert (a['ts'], a['ts'] + H, a['status'], a['bin']) == (s['ts'], s['maturity'], s['status'], s['bin'])
    assert a.get('y') == s.get('outcome') and prices[a['ts']] == s['price']
    for k in names:
        if a['p'] is None:
            assert s['p' + k] is None, ('warm-up probability', a['ts'], k)
        else:
            worst = max(worst, abs(a['p'][k] - s['p' + k]))
for a, s in zip(scored, r['scored'], strict=True):
    assert a['ts'] == s['ts'] and a['y'] == s['outcome']
    for k in names:
        worst = max(worst, abs(a['p'][k] - s['p' + k]))
assert worst < 1e-6, worst


def close(a, b):
    assert abs(a - b) < 1e-9, (a, b)


def clipped(p):
    return min(1 - 1e-9, max(1e-9, p))


def brier(a, k):
    return (clipped(a['p'][k]) - a['y']) ** 2


def log_loss(a, k):
    p = clipped(a['p'][k])
    return -math.log(p) if a['y'] else -math.log1p(-p)


status = 'scored' if scored else ('awaiting-outcomes' if model is not None
                                 else 'single-class' if total >= P['minTrainLabels'] else 'insufficient-history')
if 'status' in r:
    assert r['status'] == status
if scored:
    assert r['scores']['n'] == len(scored)
    close(r['scores']['eventRate'], sum(a['y'] for a in scored) / len(scored))
    for js, k in zip(('expanding', 'rolling', 'context', 'multi'), names, strict=True):
        close(r['scores'][js]['brier'], math.fsum(brier(a, k) for a in scored) / len(scored))
        close(r['scores'][js]['log'], math.fsum(log_loss(a, k) for a in scored) / len(scored))
else:
    assert r['scores'] is None

by_day = defaultdict(list)
bins = [[] for _ in range(5)]
for a in scored:
    by_day[datetime.fromtimestamp(a['ts'] / 1000, timezone.utc).date().isoformat()].append(a)
    bins[min(4, int(a['p']['Multi'] * 5))].append(a)
assert len(r['daily']) == len(by_day)
for (day, entries), reported in zip(by_day.items(), r['daily'], strict=True):
    assert (day, len(entries), sum(a['y'] for a in entries)) == (reported['day'], reported['n'], reported['events'])
    for k in names:
        close(reported['brier'][k], math.fsum(brier(a, k) for a in entries) / len(entries))
for k, (entries, reported) in enumerate(zip(bins, r['reliability'], strict=True)):
    assert (k / 5, (k + 1) / 5, len(entries)) == (reported['lo'], reported['hi'], reported['n'])
    if entries:
        close(reported['frequency'], sum(a['y'] for a in entries) / len(entries))
        close(reported['meanP'], math.fsum(a['p']['Multi'] for a in entries) / len(entries))
    else:
        assert reported['meanP'] is None and reported['frequency'] is None
print(f"PASS risk-event/2 oracle: {len(scored)} scored, {len(issues)} issues, Brier, log loss and audit tables (max p diff {worst:.2e})")
