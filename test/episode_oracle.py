"""Independent rational check of episode gross and net on a normalized replay.
Usage: python -I test/episode_oracle.py CASE.json REVIEW.json
No network or writes. This verifies accounting, not source authenticity.
"""
import json, sys
from fractions import Fraction as F
from pathlib import Path
x,y=(json.loads(Path(p).read_text()) for p in sys.argv[1:])
q=F(x['states'][0]['position']); mark=F(x['states'][0]['mark']); last=F(x['states'][-1]['mark'])
# Each nonzero inventory segment holds a signed cash ledger. Boundary value is
# injected as a synthetic opening cost, not assumed to be the historic cost.
segments=[]; a=None
if q: a={'start':x['startMs'],'cash':q*mark,'fees':F(0),'funding':F(0)}
for f in x['fills']:
    d,p=F(f['delta']),F(f['price']); after=q+d; fee=None if f['fee'] is None else F(f['fee'])
    def add(obj,qty,cost):
        obj['cash']+=qty*p
        obj['fees']=None if obj['fees'] is None or cost is None else obj['fees']+cost
    if q==0: a={'start':f['ts'],'cash':F(0),'fees':F(0),'funding':F(0)}
    if q*after<0:
        c=None if fee is None else fee*(-q)/d
        add(a,-q,c); a.update(end=f['ts'],gross=-a['cash']); segments.append(a)
        a={'start':f['ts'],'cash':F(0),'fees':F(0),'funding':F(0)}; add(a,after,None if fee is None else fee-c)
    else:
        add(a,d,fee)
        if after==0: a.update(end=f['ts'],gross=-a['cash']); segments.append(a); a=None
    q=after
if a is not None: a.update(end=x['endMs'],gross=q*last-a['cash']); segments.append(a)
flat=F(0)
for f in x.get('funding') or []:
    match=next((a for a in segments if a['start']<=f['ts']<a['end']),None)
    if match is None: flat+=F(f['payment'])
    else: match['funding']+=F(f['payment'])
rows=y['episodeReview']['episodes']; assert len(rows)==len(segments)
for a,b in zip(segments,rows):
    assert (a['start'],a['end'])==(b['startMs'],b['endMs'])
    assert abs(float(a['gross'])-b['gross'])<1e-6
    if a['fees'] is not None and x.get('funding') is not None: assert abs(float(a['gross']-a['fees']+a['funding'])-b['net'])<1e-6
assert abs(float(sum(a['gross'] for a in segments))-y['ledger']['gross'])<1e-6
if x.get('funding') is not None: assert abs(float(flat)-y['episodeReview']['flatFunding'])<1e-6
print('Rational episode oracle: matched',len(rows),'episodes; gross conservation within 1 micro-USDC; normalized input only.')
