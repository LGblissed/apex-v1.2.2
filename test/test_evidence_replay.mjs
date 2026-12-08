import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeFinancialReplay } from '../adapters/financial-window.js';
import { makeReplayBundle, readReplayInput, redactedReplaySummary, resolveReplayView } from '../adapters/evidence-replay.js';
import { generatedFinancialReplay } from '../samples/financial-example.js';

const inspect = input => analyzeFinancialReplay(input, { includeFillEvidence: true });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} disagrees with ${expected}`);

test('one replay follows independently derived fill, clock, episode and ledger figures', () => {
  const result = inspect(generatedFinancialReplay);
  const [first, second] = result.replayFills;
  near(result.markout.afterFeeBps, -33 / 3020 * 10_000);
  assert.equal(result.ledger.net, 179);
  near(result.ledger.gross, 180);
  assert.deepEqual(result.episodeReview.episodes.map(episode => episode.net), [-21, 200]);
  assert.deepEqual([first.episodes, second.episodes], [[1], [2]]);
  assert.deepEqual([first.before, first.after, second.before, second.after], [-10, 0, 0, -20]);
  assert.deepEqual([first.priorReference.mark, first.priorReference.trade], [102, 101]);
  assert.deepEqual([first.priorReference.ageMs, first.outcome.elapsedMs, first.outcome.refAgeMs], [30_000, 30_000, 30_000]);
  assert.equal(first.targetMs, first.ts + 60_000);
  near(first.outcome.afterFeeBps, -11 / 1020 * 10_000);
  near(second.outcome.afterFeeBps, -22 / 2000 * 10_000);
  assert.equal(result.ledger.references.trade.execution - result.ledger.references.mark.execution, 10);
  const { replayFills, ...rest } = result;
  assert.deepEqual(rest, analyzeFinancialReplay(generatedFinancialReplay));
});

test('recovered fills and stale prior references do not become fabricated markout observations', () => {
  const input = structuredClone(generatedFinancialReplay);
  input.fills[0].source = 'preceding page';
  input.prices = input.prices.filter(point => point.ts !== input.startMs + 60_000);
  const review = inspect(input);
  const [first, second] = review.replayFills;
  assert.equal(first.outcome.reason, 'outsideOriginalCohort');
  assert.equal(first.priorReference, null);
  assert.equal(first.targetMs, null);
  assert.ok(second.priorReference.ts < second.ts);
  assert.equal(review.ledger.references.mark, null);
  assert.equal(review.ledger.net, 179);
  assert.equal(review.markout.matched, 1);
});

test('a bundle round-trips view and data, and rejects mutated data or view', async () => {
  const view = { kind: 'fill', index: 1, reference: 'trade' };
  const bundle = await makeReplayBundle(generatedFinancialReplay, view);
  const opened = await readReplayInput(JSON.stringify(bundle));
  assert.equal(opened.digestVerified, true);
  const review = inspect(opened.source);
  assert.deepEqual(resolveReplayView(opened.view, review), view);
  assert.equal(review.ledger.net, 179);
  assert.deepEqual(resolveReplayView({ ...view, index: 100_000 }, review), { ...view, index: 0 });
  for (const change of [
    payload => { payload.view.index = 0; },
    payload => { payload.replay.label = 'Different source'; },
  ]) {
    const changed = structuredClone(bundle);
    change(changed.payload);
    await assert.rejects(readReplayInput(JSON.stringify(changed)), /integrity check failed/);
  }
});

test('the redacted export projects method and availability while excluding values and identifying data', () => {
  const input = structuredClone(generatedFinancialReplay);
  input.funding = null;
  const review = inspect(input);
  const summary = redactedReplaySummary(review, { kind: 'fill', index: 1, reference: 'trade' });
  assert.deepEqual(summary.available, { gross: true, net: false, afterFeeMarkout: true });
  assert.deepEqual(summary.view, { reference: 'trade' });
  for (const path of ['scope', 'markout', 'ledger', 'replayFills', 'trajectory', 'startMs', 'endMs', 'integrity']) {
    assert.equal(Object.hasOwn(summary, path), false);
  }
  assert.equal(review.ledger.net, null);
  near(review.ledger.gross, 180);
});
