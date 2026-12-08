// Keep the exact observed input for comparisons inside this session. Exported
// result JSON is a report and carries no claim that a series was authenticated.
const inputs = new WeakMap();

export function rememberRiskSeries(result, points) {
  const pairs = new Float64Array(2 * points.length);
  for (const [index, point] of points.entries()) {
    pairs[2 * index] = point.ts;
    pairs[2 * index + 1] = point.px;
  }
  inputs.set(result, pairs);
  return result;
}

export function assertSameRiskSeries(left, right) {
  const a = inputs.get(left);
  const b = inputs.get(right);
  if (!a || !b) throw new Error('Compare results computed by both engines in this session.');
  if (a.length !== b.length || a.some((value, index) => value !== b[index])) {
    throw new Error('Compare model scores from the same minute price series.');
  }
}
