import { expect, test } from 'bun:test';

import { compareResults } from './compare.ts';

const sample = (median: number | null, min = median, max = median) => ({
  count: median === null ? 0 : 3,
  median,
  min,
  max,
});
const results = (a: object[], b: object = {}, c: object[] = []) => ({
  schemaVersion: 2,
  a: { tasks: a },
  b: { load: { tiers: [] }, ...b },
  c: { checks: c },
});

test('marks only medians outside the unrounded base range', () => {
  const comparison = compareResults(
    results([
      {
        id: 'future-task',
        elapsedMs: sample(1010, 1001, 1013),
        toolCalls: sample(5, 2, 7),
        totalTokens: sample(70, 60, 80),
        cacheReadTokens: sample(30, 20, 40),
      },
    ]),
    results([
      {
        id: 'future-task',
        elapsedMs: sample(1014),
        toolCalls: sample(2),
        totalTokens: sample(80),
        cacheReadTokens: sample(19),
      },
    ]),
  );
  expect(comparison).toContain(
    '| `future-task` | unavailable → unavailable | 1.01 s → 1.01 s ↑ | 5 → 2 | 70 → 80 | 30 → 19 ↓ |',
  );
});

test('compares completion, times, comparable RSS, and verdicts with missing rows or values', () => {
  const comparison = compareResults(
    results(
      [
        {
          id: 'new-first',
          attempted: 3,
          unsupported: 0,
          outcomes: { auto: 3, 'human-assisted': 0, incomplete: 0 },
          elapsedMs: sample(null),
        },
        { id: 'removed', toolCalls: sample(2) },
      ],
      {
        startupMs: { cold: sample(2000), warm: sample(1200) },
        actionsMs: { click: sample(100), type: sample(null) },
        load: {
          tiers: [
            { targetProfiles: 2, actualProfiles: 1, rssBytes: sample(2 ** 30) },
          ],
        },
      },
      [
        { id: 'site', verdict: 'PASS' },
        { id: 'old-site', verdict: 'ERROR' },
      ],
    ),
    results(
      [
        { id: 'added', toolCalls: sample(1) },
        {
          id: 'new-first',
          attempted: 3,
          unsupported: 0,
          outcomes: { auto: 1, 'human-assisted': 1, incomplete: 1 },
          elapsedMs: sample(2000),
        },
      ],
      {
        startupMs: { cold: sample(1000), warm: sample(1200) },
        actionsMs: { click: sample(200), type: sample(300) },
        load: {
          tiers: [
            { targetProfiles: 2, actualProfiles: 2, rssBytes: sample(2 ** 31) },
          ],
        },
      },
      [
        { id: 'new-site', verdict: 'UNSUPPORTED' },
        { id: 'site', verdict: 'FAIL' },
      ],
    ),
  );
  expect(comparison).toContain(
    '3/3 automatic, 0 human-assisted, 0 incomplete → 1/3 automatic, 1 human-assisted, 1 incomplete | unavailable → 2.00 s |',
  );
  expect(comparison).toContain(
    '| `removed` | unavailable → unavailable | unavailable → unavailable | 2 → unavailable |',
  );
  expect(comparison).toContain(
    '| `added` | unavailable → unavailable | unavailable → unavailable | unavailable → 1 |',
  );
  expect(comparison).toContain('| Cold Start | 2.00 s → 1.00 s ↓ |');
  expect(comparison).toContain('| Warm Start | 1.20 s → 1.20 s |');
  expect(comparison).toContain('| Click | 0.10 s → 0.20 s ↑ |');
  expect(comparison).toContain('| Type | unavailable → 0.30 s |');
  expect(comparison).toContain('| RSS (2 profiles) | unavailable → 2.00 GiB |');
  expect(comparison).toContain('| `site` | PASS → FAIL |');
  expect(comparison).toContain('| `old-site` | ERROR → unavailable |');
  expect(comparison).toContain('| `new-site` | unavailable → UNSUPPORTED |');
});

test('counts unsupported skips separately from incomplete attempts', () => {
  const comparison = compareResults(
    results([
      {
        id: 'mixed',
        attempted: 0,
        unsupported: 3,
        outcomes: { auto: 0, 'human-assisted': 0, incomplete: 3 },
      },
      {
        id: 'skipped',
        attempted: 0,
        unsupported: 3,
        outcomes: { auto: 0, 'human-assisted': 0, incomplete: 3 },
      },
    ]),
    results([
      {
        id: 'mixed',
        attempted: 2,
        unsupported: 1,
        outcomes: { auto: 1, 'human-assisted': 0, incomplete: 2 },
      },
    ]),
  );
  expect(comparison).toContain(
    '| `mixed` | 0/0 automatic, 0 incomplete, 3 unsupported → 1/2 automatic, 1 incomplete, 1 unsupported |',
  );
  expect(comparison).toContain(
    '| `skipped` | 0/0 automatic, 3 unsupported → unavailable |',
  );
});

test('shows zero against an unavailable outcome in an existing task', () => {
  const comparison = compareResults(
    results([
      {
        id: 'task',
        attempted: 1,
        outcomes: { auto: 1, incomplete: 0 },
      },
    ]),
    results([
      {
        id: 'task',
        attempted: 1,
        outcomes: { auto: 1, 'human-assisted': 0 },
      },
    ]),
  );
  expect(comparison).toContain(
    '| `task` | 1/1 automatic, unavailable human-assisted, 0 incomplete → 1/1 automatic, 0 human-assisted, unavailable incomplete |',
  );
});
