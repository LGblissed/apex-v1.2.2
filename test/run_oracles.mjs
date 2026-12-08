// Prepare GENERATED fixtures and the verification manifest for run_oracles.py.
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatedRiskSeries, evaluateRisk } from '../adapters/predictive-review.js';
import { evaluateMultiScale } from '../adapters/multiscale-risk.js';
import { analyzeFinancialReplay } from '../adapters/financial-window.js';
import { generatedFinancialReplay } from '../samples/financial-example.js';

const here = dirname(fileURLToPath(import.meta.url));
const [dir] = process.argv.slice(2);
if (!dir) throw new Error('Run python -I test/run_oracles.py to prepare and verify the generated fixtures.');
const cases = [];
const check = (name, args, expected = 'pass') => cases.push({ name, args, expected });
const writeJson = (name, data) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(data));
  return file;
};
const writeCsv = (name, points) => {
  const file = join(dir, name);
  writeFileSync(file, 'available_at_ms,price\n' + points.map((p) => `${p.ts},${p.px.toPrecision(17)}`).join('\n') + '\n');
  return file;
};

check('cost oracle self-test (average cost vs FIFO vs perturbed books)', [join(here, 'cost_oracle.py'), '--selftest']);

for (const [label, clustered, seed, horizon, bps] of [['clustered 5m/50bps', true, 413, 5, 50], ['constant 15m/25bps', false, 977, 15, 25]]) {
  const raw = generatedRiskSeries(seed, clustered, 7201);
  const csv = writeCsv(`risk-${seed}.csv`, raw);
  const points = raw.map((p) => ({ ts: p.ts, px: Number(p.px.toPrecision(17)) }));
  const risk = evaluateRisk(points, { horizonMinutes: horizon, thresholdBps: bps });
  const riskOracle = join(here, 'risk_oracle_090.py');
  check(`risk engine vs independent oracle (${label})`, [riskOracle, csv, writeJson(`risk-${seed}.json`, risk)]);
  const ms = evaluateMultiScale(points);
  const msOracle = join(here, 'multiscale_oracle.py');
  check(`multi-scale ridge vs independent oracle (${clustered ? 'clustered' : 'constant'} series, protocol default 5m/50bps)`,
    [msOracle, csv, writeJson(`ms-${seed}.json`, ms)]);
  if (clustered) {
    check('risk oracle rejects missing scored rows', [riskOracle, csv,
      writeJson('risk-missing-scored.json', { ...risk, scored: [] })], 'AssertionError');
    check('multiscale oracle rejects an altered log loss', [msOracle, csv,
      writeJson('ms-altered-score.json', { ...ms, scores: { ...ms.scores, multi: { ...ms.scores.multi, log: 999 } } })],
    'AssertionError');
    check('multiscale oracle rejects missing calibration rows', [msOracle, csv,
      writeJson('ms-missing-calibration.json', { ...ms, reliability: [] })], 'zip() argument');
  }
}

const caseFile = writeJson('case.json', generatedFinancialReplay);
const review = analyzeFinancialReplay(generatedFinancialReplay);
const reviewFile = writeJson('review.json', review);
const pathOracle = join(here, 'path_oracle.py');
check('episode accounting vs rational oracle (generated replay)', [join(here, 'episode_oracle.py'), caseFile, reviewFile]);
check('snapshot paths and drawdowns vs rational oracle (generated replay)', [pathOracle, caseFile, reviewFile]);
check('snapshot oracle rejects a truncated trajectory', [pathOracle, caseFile,
  writeJson('review-truncated.json', { ...review, trajectory: review.trajectory.slice(0, -1) })], 'trajectory length');

console.log(JSON.stringify(cases));
