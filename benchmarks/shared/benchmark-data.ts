import { readFileSync } from 'node:fs';

export const outcomes = ['auto', 'human-assisted', 'incomplete'] as const;
export const verdicts = [
  'PASS',
  'FAIL',
  'INCONCLUSIVE',
  'UNSUPPORTED',
  'ERROR',
] as const;
export function check(condition: unknown, field: string): asserts condition {
  if (!condition) {
    throw Error('Invalid benchmark data for ' + field + '.');
  }
}

export function object(value: unknown, field: string) {
  check(value && typeof value === 'object' && !Array.isArray(value), field);
  return value as Record<string, unknown>;
}

export function report(value: unknown, field: string) {
  const data = object(value, field);
  check(data.schemaVersion === 2, field + ' schemaVersion');
  return data;
}

export function list(value: unknown, field: string): unknown[] {
  check(Array.isArray(value), field);
  return value;
}

export function match(value: unknown, pattern: RegExp, field: string) {
  check(typeof value === 'string' && pattern.exec(value)?.[0] === value, field);
  return value;
}

export function identifier(value: unknown, field: string) {
  return match(value, /^[a-z0-9][a-z0-9-]{0,63}$/, field);
}

export function oneOf<T extends string>(
  value: unknown,
  options: readonly T[],
  field: string,
) {
  const selected = options.find((option) => option === value);
  check(selected !== undefined, field);
  return selected;
}

function finiteNumber(value: unknown, field: string) {
  check(typeof value === 'number' && Number.isFinite(value), field);
  return value;
}

export function number(value: unknown, field: string) {
  const n = finiteNumber(value, field);
  check(n >= 0, field);
  return n;
}

export function count(value: unknown, field: string) {
  const n = number(value, field);
  check(Number.isSafeInteger(n), field);
  return n;
}

export function nullable<T>(
  value: unknown,
  project: (value: unknown) => T,
): T | null {
  return value === null ? null : project(value);
}

export function distribution(
  value: unknown,
  field: string,
  { signed = false } = {},
) {
  const {
    count: samples,
    min: low,
    median: middle,
    max: high,
  } = object(value, field);
  const n = count(samples, field);
  if (n === 0) {
    check(low === null && middle === null && high === null, field);
    return { count: 0, median: null, min: null, max: null };
  }
  const parse = signed ? finiteNumber : number;
  const min = parse(low, field);
  const median = parse(middle, field);
  const max = parse(high, field);
  check(min <= median && median <= max, field);
  return { count: n, median, min, max };
}

export function readJson(path: string, label = path): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw Error('Cannot read benchmark JSON for ' + label + '.');
  }
}
