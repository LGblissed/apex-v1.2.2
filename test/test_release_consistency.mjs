import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('every Solana signature check accepts the same Base58 length range', () => {
  const files = ['app.js', 'adapters/sources.js', 'adapters/phoenix-history.js', 'adapters/financial-window.js'];
  const ranges = files.flatMap((path) => [...read(path).matchAll(/\[1-9A-HJ-NP-Za-km-z\]\{(\d+),(\d+)\}/g)]
    .map(([, low, high]) => `${path}:{${low},${high}}`));
  assert.ok(ranges.length >= files.length, ranges.join(' '));
  assert.deepEqual(new Set(ranges.map((entry) => entry.split(':')[1])), new Set(['{64,88}']), ranges.join(' '));
});

test('replay plots compute their range without spreading the series into Math.min or Math.max', () => {
  const source = read('app.js');
  const start = source.indexOf('function drawCasePlot(');
  assert.ok(start >= 0, 'drawCasePlot not found');
  const end = source.indexOf('\nfunction ', start + 1);
  assert.doesNotMatch(source.slice(start, end), /Math\.(?:min|max)\(\s*\.\.\./);
});

test('bundled sample paths stay single literals so the offline build can inline them', () => {
  const source = read('app.js');
  for (const path of ["'./samples/fills.csv'", "'./samples/prices.csv'"]) assert.equal(source.split(path).length, 2, path);
  assert.doesNotMatch(read('index.html'), /id="case-explore-sample"[^>]*data-source=/);
});
