import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateMultiScale,fitRidgeLogistic,predictRidgeLogistic,PROTOCOL_V2} from '../adapters/multiscale-risk.js';
import {generatedRiskSeries} from '../adapters/predictive-review.js';

test('ridge logistic recovers a planted coefficient direction', () => {
  let s=7;const u=()=>{s=(Math.imul(s,1664525)+1013904223)>>>0;return (s+.5)/4294967296;};
  const X=[],y=[];for(let i=0;i<4000;i++){const a=(u()-.5)*4,b=(u()-.5)*4;X.push([a,b]);y.push(u()<1/(1+Math.exp(-(1.2*a-.4)))?1:0);}
  const m=fitRidgeLogistic(X,y);
  assert.ok(predictRidgeLogistic(m,[2,0])>.85&&predictRidgeLogistic(m,[-2,0])<.1);
  assert.ok(Math.abs(predictRidgeLogistic(m,[0,-2])-predictRidgeLogistic(m,[0,2]))<.05,'irrelevant feature has little effect');
});

test('future invariance: changing prices after a cutoff leaves every earlier issue unchanged', () => {
  const pts=generatedRiskSeries(413,true,5761),cut=pts[3600].ts;
  const a=evaluateMultiScale(pts);
  const mutated=pts.map(p=>p.ts>cut?{ts:p.ts,px:p.px*(1+.03*Math.sin(p.ts))}:p);
  const b=evaluateMultiScale(mutated);
  const early=r=>r.issues.filter(i=>i.ts<=cut);
  assert.ok(early(a).length>300);
  assert.deepEqual(early(a).map(i=>[i.ts,i.pBase,i.pRolling,i.pContext,i.pMulti]),early(b).map(i=>[i.ts,i.pBase,i.pRolling,i.pContext,i.pMulti]));
});

test('planted clustered volatility is detected; constant volatility is not an automatic win', () => {
  const c=evaluateMultiScale(generatedRiskSeries(413,true,7201)),n=evaluateMultiScale(generatedRiskSeries(413,false,7201));
  assert.ok(c.scores.multi.brier<c.scores.expanding.brier-.02&&c.scores.multi.brier<c.scores.rolling.brier-.02);
  assert.ok(Math.abs(n.scores.multi.brier-n.scores.expanding.brier)<.004,'no meaningful gain without a mechanism');
});

test('a missing minute removes affected issues from scoring instead of bridging the gap', () => {
  const pts=generatedRiskSeries(413,true,5761);
  const full=evaluateMultiScale(pts),gap=evaluateMultiScale(pts.filter((_,i)=>i!==2500));
  assert.ok(gap.coverage.noFeatures>full.coverage.noFeatures);
  assert.ok(gap.scores.n<full.scores.n);
});

test('protocol is frozen and scoring set is common to every model', () => {
  assert.equal(Object.isFrozen(PROTOCOL_V2),true);
  const r=evaluateMultiScale(generatedRiskSeries(413,true,7201));
  assert.ok(r.scored.every(s=>[s.pBase,s.pRolling,s.pContext,s.pMulti].every(p=>p>0&&p<1)));
  assert.equal(r.scores.n,r.scored.length);
});

test('single-class history abstains until both outcomes are observed', () => {
  assert.equal(fitRidgeLogistic([[1], [2]], [0, 0]), null);
  assert.equal(fitRidgeLogistic([[1], [2]], [1, 1]), null);
  const minute = 60_000;
  const quiet = Array.from({ length: 2_301 }, (_, n) => ({ ts: n * minute, px: 100 }));
  const r = evaluateMultiScale(quiet);
  assert.equal(r.status, 'single-class');
  assert.equal(r.scores, null);
  assert.ok(r.coverage.matured >= PROTOCOL_V2.minTrainLabels);
  assert.ok(r.issues.every(issue => issue.pMulti === null));

  const mixed = quiet.map(point => point.ts >= 2_000 * minute ? { ...point, px: 102 } : point);
  const recovered = evaluateMultiScale(mixed);
  assert.equal(recovered.status, 'scored');
  assert.ok(recovered.scored[0].ts >= 2_000 * minute);
});

test('a long sparse calendar gap neither allocates a dense array nor invents features', () => {
  const r = evaluateMultiScale([{ ts: 0, px: 100 }, { ts: 3_000_000_000 * 60_000, px: 102 }]);
  assert.equal(r.status, 'insufficient-history');
  assert.deepEqual(r.issues, []);
  assert.equal(r.coverage.noFeatures, 2);
});
