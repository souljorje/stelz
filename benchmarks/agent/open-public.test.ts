import { expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  monitorOpenAttempt,
  monotonicMs,
} from '#benchmarks/agent/open-progress.ts';
import {
  journalIdentity,
  recordingPaths,
} from '#benchmarks/agent/recorder/mcp-proxy.ts';
import {
  openPublic,
  type OpenPublicId,
} from '#benchmarks/agent/tasks/open-public.ts';
import { publicTasks } from '#benchmarks/agent/tasks/public-sites.ts';

import {
  handle,
  openFixtureClient,
  privateSnapshotText,
} from './benchmark-mcp.ts';

test('the CLI lists both open tasks and accepts each explicit selector', () => {
  function list(args: string[]) {
    const result = Bun.spawnSync([
      process.execPath,
      '--no-env-file',
      join(import.meta.dir, 'run.ts'),
      '--list',
      ...args,
    ]);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim().split('\n');
  }
  const open = ['friendly-captcha', 'neal-not-a-robot'];
  const local = list([]);
  expect(list(['--suite', 'public-sites'])).toEqual([
    ...publicTasks().map(({ id }) => id),
    ...open,
  ]);
  for (const id of open) {
    expect(local).not.toContain(id);
    expect(list(['--suite', 'public-sites', '--task', id])).toEqual([id]);
  }
});

function recorderFixture(id: OpenPublicId, mode: string) {
  const dir = mkdtempSync(join(tmpdir(), 'open-recorder-'));
  const prefix = join(dir, 'phase');
  const trace = join(dir, 'requests');
  const paths = recordingPaths(prefix);
  writeFileSync(paths.status, '00\n');
  writeFileSync(paths.hashes, '');
  const client = openFixtureClient([
    process.execPath,
    '--no-env-file',
    join(import.meta.dir, 'recorder/mcp-proxy.ts'),
    prefix,
    `--public-site=${id}`,
    '--public-profile=fixed',
    '--public-tab=original',
    '--',
    process.execPath,
    '--no-env-file',
    join(import.meta.dir, 'benchmark-mcp.ts'),
    trace,
    `open-${mode}`,
    ...(id === 'friendly-captcha' ? [openPublic[id].url] : []),
  ]);
  const args = {
    profileId: 'fixed',
    tabId: 'original',
    controlHandle: handle,
  };
  return {
    ...client,
    args,
    url: openPublic[id].url,
    paths,
    trace,
    dispose() {
      client.child.kill();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test.each(['friendly-captcha', 'neal-not-a-robot'] as const)(
  '%s keeps the fixed profile and tab on origin and withholds off-origin replies',
  async (id) => {
    const neal = id === 'neal-not-a-robot';
    const { child, call, request, args, url, paths, trace, dispose } =
      recorderFixture(id, neal ? 'departure' : 'friendly');
    try {
      const listed = await request('tools/list');
      expect(
        listed.result.tools.map(({ name }: { name: string }) => name).sort(),
      ).toEqual([
        'profile_acquire',
        'tab_click',
        'tab_drag',
        ...(neal ? ['tab_navigate'] : []),
        'tab_press',
        'tab_screenshot',
        'tab_scroll',
        'tab_snapshot',
        'tab_type',
        'tab_wait',
      ]);
      expect(
        (await call('profile_acquire', { profileId: 'other' })).error,
      ).toBeDefined();
      expect(
        (await call('profile_acquire', { profileId: 'fixed' })).result,
      ).toBeDefined();
      for (const [name, values] of [
        ['tab_snapshot', { ...args, tabId: 'other' }],
        ['tab_snapshot', { ...args, controlHandle: 'wrong' }],
        ['tab_navigate', { ...args, url: 'https://elsewhere.example/' }],
        ['tab_evaluate', { ...args, expression: 'private fixture script' }],
        ['tab_init_script', args],
      ] as const) {
        expect((await call(name, values)).error).toBeDefined();
      }
      if (neal) {
        expect(
          (await call('tab_navigate', { ...args, url })).result,
        ).toBeDefined();
      }
      expect(
        (await call('tab_snapshot', args)).result.content[0].text,
      ).toContain(privateSnapshotText);
      // An ordinary link action may change the path within the same origin.
      expect(
        (await call('tab_click', { ...args, ref: 'same-origin' })).result,
      ).toBeDefined();
      expect(
        (await call('tab_press', { ...args, key: 'Enter' })).result,
      ).toBeDefined();
      expect((await call('tab_screenshot', args)).result.content[0].type).toBe(
        'image',
      );
      const withheld = await call('tab_screenshot', {
        ...args,
        fullPage: true,
      });
      expect(withheld.error).toBeDefined();
      expect(JSON.stringify(withheld)).not.toMatch(/AAAB|elsewhere/);
      expect((await call('tab_snapshot', args)).error).toBeDefined();
      child.stdin.end();
      expect(await child.exited).toBe(0);
      const journal = journalIdentity(statSync(paths.hashes, { bigint: true }));
      expect(readFileSync(paths.status, 'utf8')).toBe(
        `00\n+\n!\n${neal ? 'v\n' : ''}r\n-${journal}\n`,
      );
      const requests = readFileSync(trace, 'utf8');
      expect(requests).not.toMatch(
        /tab_evaluate|tab_init_script|"tabId":"other"|private fixture script|elsewhere/,
      );
      const evidence = readFileSync(paths.openEvents, 'utf8');
      expect(evidence).toContain('left-page');
      for (const privateValue of [
        handle,
        'AAAB',
        privateSnapshotText,
        'elsewhere.example',
      ]) {
        expect(evidence).not.toContain(privateValue);
      }
    } finally {
      dispose();
    }
  },
);

test('Neal keeps a setup deadline until navigation or the first known level', () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-setup-'));
  const events = join(dir, 'events.jsonl');
  let now = 0;
  const monitor = monitorOpenAttempt(
    'neal-not-a-robot',
    events,
    new AbortController().signal,
    [],
    30_000,
    undefined,
    { now: () => now },
  );
  try {
    now = 29_999;
    monitor.poll();
    expect(monitor.signal.aborted).toBe(false);
    now = 30_000;
    monitor.poll();
    expect(monitor.signal.aborted).toBe(true);
    expect(monitor.finish()).toEqual({
      elapsedMs: 30_000,
      reason: 'setup_failed',
    });
  } finally {
    monitor.end();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Neal uses the recorder clock for 60-second heartbeats and 180-second stalls', async () => {
  const began = monotonicMs();
  const fixture = recorderFixture('neal-not-a-robot', 'clock');
  const dir = mkdtempSync(join(tmpdir(), 'open-progress-'));
  const events = fixture.paths.openEvents;
  const log = join(dir, 'progress.jsonl');
  const lines: string[] = [];
  const issues: string[] = [];
  let now = began;
  let navigation: number;
  const monitor = monitorOpenAttempt(
    'neal-not-a-robot',
    events,
    new AbortController().signal,
    issues,
    30_000,
    log,
    {
      now: () => now,
      emit: (line) => {
        lines.push(line);
      },
    },
  );
  function poll(elapsed: number, level?: number) {
    now = navigation + elapsed;
    if (level !== undefined) {
      appendFileSync(
        events,
        JSON.stringify({
          type: 'level',
          at: now,
          level,
        }) + '\n',
      );
    }
    monitor.poll();
  }
  try {
    const { call, args, url, child } = fixture;
    await call('profile_acquire', { profileId: args.profileId });
    const before = monotonicMs();
    expect((await call('tab_navigate', { ...args, url })).result).toBeDefined();
    child.stdin.end();
    expect(await child.exited).toBe(0);
    navigation = readFileSync(events, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find(({ type }) => type === 'navigation').at;
    expect(navigation).toBeGreaterThanOrEqual(before);
    expect(navigation).toBeLessThanOrEqual(monotonicMs());
    const setupElapsed = navigation - began;
    poll(59_999);
    expect(lines).toHaveLength(0);
    poll(60_000);
    poll(70_000, 1);
    poll(100_000, 1);
    poll(130_000);
    poll(240_000, 2);
    poll(300_000, 1);
    poll(360_000, 2);
    poll(419_999);
    expect(monitor.signal.aborted).toBe(false);
    poll(420_000);
    expect(monitor.finish()).toEqual({
      elapsedMs: setupElapsed + 420_000,
      reason: 'stalled',
    });
    expect(monitor.signal.aborted).toBe(true);
    expect(
      lines.map((line) => {
        const row = JSON.parse(line);
        expect(new Date(row.time).toISOString()).toBe(row.time);
        return [row.elapsedMs - setupElapsed, row.level, row.toolCalls];
      }),
    ).toEqual([
      [60_000, null, 2],
      [70_000, 1, 2],
      [130_000, 1, 2],
      [240_000, 2, 2],
      [300_000, 1, 2],
      [360_000, 2, 2],
      [420_000, 2, 2],
    ]);
    expect(readFileSync(log, 'utf8')).toBe(lines.join(''));
    expect(lines.join('')).not.toMatch(/Private fixture label|Tokens|costUsd/);
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(issues).toEqual([]);
  } finally {
    monitor.end();
    fixture.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
