import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { neal } from '#benchmarks/agent/tasks/open-public.ts';
import { publicTasks } from '#benchmarks/agent/tasks/public-sites.ts';

import { monitorOpenAttempt, openClock, openReport } from './open-progress.ts';

const bun = [process.execPath, '--no-env-file'];

test('Neal is opt-in and lists with any repetition count', () => {
  expect(publicTasks().map(({ id }) => id)).not.toContain(neal.id);
  const args = [
    ...bun,
    join(import.meta.dir, 'run.ts'),
    ...`--suite public-sites --task ${neal.id} --repetitions 2`.split(' '),
  ];
  const list = Bun.spawnSync([...args, '--list']);
  expect(list.stdout.toString()).toBe(neal.id + '\n');
  expect(Bun.spawnSync(args).exitCode).toBe(2);
});

test('Neal uses navigation and new highs for the progress clock', () => {
  const setup = openClock(0, 30_000, () => {});
  expect(setup.tick(29_999)).toBeUndefined();
  setup.accept({ type: 'navigation', at: 30_000 });
  expect(setup.tick(30_000)).toBe('setup_failed');

  const rows: [number, number | null][] = [];
  const clock = openClock(0, 30_000, (row) =>
    rows.push([row.elapsedMs, row.level]),
  );
  clock.accept({ type: 'navigation', at: 100 });
  expect(clock.tick(60_100)).toBeUndefined();
  clock.accept({ type: 'level', at: 70_000, level: 2 });
  clock.tick(130_000);
  clock.accept({ type: 'level', at: 140_000, level: 1 });
  clock.accept({ type: 'level', at: 200_000, level: 2 });
  expect(clock.tick(249_999)).toBeUndefined();
  expect(clock.tick(250_000)).toBe('stalled');
  expect(clock.result().highestLevel).toBe(2);
  expect(rows).toEqual([
    [60_100, null],
    [70_000, 2],
    [130_000, 2],
    [140_000, 1],
    [200_000, 2],
  ]);
});

test('Neal counts split events once across the active read and final drain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-progress-'));
  const file = join(dir, 'events.jsonl');
  const issues: string[] = [];
  try {
    writeFileSync(
      file,
      '{"type":"call"}\n{"type":"reply","observationBytes":13,"observationImages":1}\n' +
        ' '.repeat(5000) +
        '{"type":"ca',
    );
    const monitor = monitorOpenAttempt(
      file,
      AbortSignal.any([]),
      issues,
      30_000,
    );
    monitor.end();
    appendFileSync(
      file,
      'll"}\n{"type":"call"}\n{"type":"reply","observationBytes":5,"observationImages":2}\n{"type":"blocked"}\n{"type":"call"}',
    );
    expect(monitor.finish('completed')).toMatchObject({
      toolCalls: 3,
      observationBytes: 18,
      observationImages: 3,
      stopReason: 'agent_completed',
    });
    expect(issues).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Neal promotes the highest level after the final read', () => {
  const counts = {
    elapsedMs: 10,
    toolCalls: 2,
    stopReason: 'operator_interrupt',
  } as const;
  expect(
    openReport(4, {
      ...counts,
      highestLevel: 3,
      observationBytes: 10,
      observationImages: 1,
    }),
  ).toEqual({
    ...counts,
    highestLevel: 4,
    finalLevel: 4,
  });
});
