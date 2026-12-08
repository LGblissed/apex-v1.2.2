import {test} from 'node:test';
import assert from 'node:assert/strict';
import {evaluateRisk,generatedRiskSeries,parseRiskCSV} from '../adapters/predictive-review.js';
import {analyzeFinancialReplay} from '../adapters/financial-window.js';
import {generatedFinancialReplay} from '../samples/financial-example.js';
const points=generatedRiskSeries();const M=60000;
test('causal prefix survives arbitrary future prices and changed missingness',()=>{const cut=points[1200].ts;const prefix=evaluateRisk(points.slice(0,1201));const altered=points.map(p=>p.ts<=cut?p:{...p,px:p.px*10}).filter(p=>p.ts<=cut||p.ts%180000!==0);const changed=evaluateRisk(altered);const project=r=>r.issues.filter(x=>x.ts<=cut).map(({ts,pBase,pRolling,pModel,bin,trainingLabels})=>({ts,pBase,pRolling,pModel,bin,trainingLabels}));assert.deepEqual(project(prefix),project(changed));assert.ok(prefix.scored.length>0);});
test('no overlapping target durations; baseline independently reconstructed from matured labels',()=>{const r=evaluateRisk(points);let y=0,n=0;for(let i=0;i<r.issues.length;i++){const x=r.issues[i];if(i)assert.ok(x.ts>=r.issues[i-1].maturity);assert.equal(x.trainingLabels,n);if(x.pBase!==null)assert.equal(x.pBase,(y+1)/(n+2));if(x.status==='matured'){n++;y+=x.outcome;}}assert.equal(n,r.coverage.matured);assert.equal(r.coverage.pending,1);});
test('missing targets abstain and do not turn into zeros',()=>{const t=points[500].ts;const r=evaluateRisk(points.filter(x=>x.ts!==t));const x=r.issues.find(x=>x.maturity===t);assert.equal(x.status,'missing');assert.equal(x.outcome,undefined);assert.ok(r.coverage.noContext>0);assert.equal(r.coverage.missingIssueCloses,1);});
test('strict time, duplicates, input schema and limited warmup',()=>{assert.throws(()=>evaluateRisk([points[0],points[0]]));assert.throws(()=>evaluateRisk([{ts:0,px:1},{ts:60000,px:0}]));assert.throws(()=>parseRiskCSV('time,px\n0,1'));assert.equal(evaluateRisk(points.slice(0,50)).scores,null);assert.deepEqual(parseRiskCSV('available_at_ms,price\n0,10\n60000,11'),[{ts:0,px:10},{ts:60000,px:11}]);});
test('independent score recomputation and calibration counts',()=>{const r=evaluateRisk(points);const n=r.scored.length;const avg=f=>r.scored.reduce((a,x)=>a+f(x),0)/n;assert.ok(Math.abs(r.scores.brierModel-avg(x=>(x.pModel-x.outcome)**2))<1e-14);assert.ok(Math.abs(r.scores.logBase-avg(x=>-Math.log(x.outcome?x.pBase:1-x.pBase)))<1e-14);assert.equal(r.daily.reduce((a,d)=>a+d.n,0),n);assert.equal(r.reliability.reduce((a,d)=>a+d.n,0),n);});
test('planted volatility regime is detectable; null is not guaranteed improvement',()=>{const r=evaluateRisk(points);assert.ok(r.scores.brierGain>.01);const ns=Array.from({length:20},(_,i)=>evaluateRisk(generatedRiskSeries(i+1,false)).scores.brierGain);assert.ok(ns.some(g=>g<0));assert.ok(ns.reduce((a,x)=>a+x,0)/ns.length<.005);});
test('snapshot cash path and drawdown, unknown costs degrade only net',()=>{const r=analyzeFinancialReplay(generatedFinancialReplay);assert.deepEqual(r.trajectory.map(x=>Math.round(x.gross)),[0,-20,180]);assert.deepEqual(r.trajectory.map(x=>Math.round(x.net)),[0,-21,179]);assert.equal(r.snapshotRisk.maxGrossDrawdown,20);assert.equal(r.snapshotRisk.maxNetDrawdown,21);assert.ok(Math.abs(r.snapshotRisk.maxObservedNotional-1800)<1e-8);assert.equal(r.markout.effectiveHorizonMs.median,30000);const bad=structuredClone(generatedFinancialReplay);bad.fills[1].fee=null;const a=analyzeFinancialReplay(bad);assert.equal(a.trajectory.at(-1).net,null);assert.equal(a.snapshotRisk.maxNetDrawdown,null);assert.ok(Math.abs(a.trajectory.at(-1).gross-180)<1e-8);});
import {thresholdCoherence,RISK_MODELS} from '../adapters/predictive-review.js';
test('each named model emits on the same scored UTC grid', () => {
  const r = evaluateRisk(points);
  for (const issue of r.issues) {
    assert.equal(issue.ts % (5 * M), 0);
    for (const { field } of RISK_MODELS) {
      if (issue.pModel === null) assert.equal(issue[field], null);
      else assert.ok(issue[field] > 0 && issue[field] < 1);
    }
  }
  assert.equal(r.minuteCloses.size, points.length);
  assert.ok(!JSON.stringify(r).includes('minuteCloses'));
});
test('a single missing minute suspends issues until 15 contiguous returns exist on the grid again', () => {
  const hole = points[1500].ts;
  const r = evaluateRisk(points.filter(p => p.ts !== hole));
  assert.ok(!r.minuteCloses.has(hole));
  const next = r.issues.find(issue => issue.ts >= hole);
  assert.equal(next.ts, Math.ceil((hole + 16 * M) / (5 * M)) * 5 * M);
});
test('finite positive prices at opposite numerical extremes yield finite risks', () => {
  const series = points.map((point, i) => ({ ts: point.ts, px: i % 2 ? Number.MIN_VALUE : Number.MAX_VALUE }));
  const r = evaluateRisk(series);
  assert.ok(r.scored.length > 0);
  assert.ok(r.scored.every(issue => RISK_MODELS.every(({ field }) => Number.isFinite(issue[field]))));
});
test('the A3 challenger is scored on the same issues and never changes the hedge',()=>{
  const r=evaluateRisk(points);
  assert.ok(Number.isFinite(r.scores.brierRoughA3)&&Number.isFinite(r.scores.logRoughA3));
  const n=r.scored.length;const avg=f=>r.scored.reduce((a,x)=>a+f(x),0)/n;
  assert.ok(Math.abs(r.scores.brierRoughA3-avg(x=>(x.pRoughA3-x.outcome)**2))<1e-14);
  assert.ok(Math.abs(r.scores.brierEwma-avg(x=>(x.pEwmaRate-x.outcome)**2))<1e-14);
  // hedge weights are a convex mixture of exactly three experts
  const w=r.diagnostics.finalVovkWeights;assert.ok(Math.abs(w.rolling60+w.ewmaRate+w.roughVolL1-1)<2e-6);
});
test('cross-threshold coherence is reported as a diagnostic and does not alter any score',()=>{
  const before=evaluateRisk(points,{thresholdBps:50}).scores.brierModel;
  const c=thresholdCoherence(points,{horizonMinutes:5,model:'pModel'});
  assert.equal(c.horizonMinutes,5);assert.ok(c.commonIssues>100);assert.ok(c.violations>=0&&c.violations<=c.commonIssues);assert.ok(c.maxInversion>=0&&c.maxInversion<1);
  assert.equal(evaluateRisk(points,{thresholdBps:50}).scores.brierModel,before);
  assert.throws(()=>thresholdCoherence(points,{model:'secret'}));
});
