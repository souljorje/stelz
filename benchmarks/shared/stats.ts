export function stats(values: readonly (number | undefined)[]) {
  const sorted = values
    .filter((value) => value !== undefined)
    .sort((a, b) => a - b);
  const count = sorted.length;
  if (!count) {
    return { count: 0, median: null, min: null, max: null };
  }
  const median =
    (sorted[Math.floor((count - 1) / 2)]! + sorted[Math.floor(count / 2)]!) / 2;
  return { count, median, min: sorted[0]!, max: sorted[count - 1]! };
}
