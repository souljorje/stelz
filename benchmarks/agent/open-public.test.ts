import { expect, test } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

import {
  drainOpenRecorder,
  journalIdentity,
  recordingPaths,
} from '#benchmarks/agent/recorder/mcp-proxy.ts';
import { neal, openAgentTools } from '#benchmarks/agent/tasks/open-public.ts';
import { publicTasks } from '#benchmarks/agent/tasks/public-sites.ts';

import { handle } from './benchmark-mcp.ts';
import { monotonicMs, openClock, type OpenEvent } from './open-progress.ts';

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

test.each(['open-scope', 'open-drain'])('Neal recorder %s', async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'open-recorder-'));
  const prefix = join(dir, 'phase');
  const paths = recordingPaths(prefix);
  const trace = join(dir, 'requests');
  writeFileSync(paths.status, '00\n');
  writeFileSync(paths.hashes, '');
  const journal = journalIdentity(statSync(paths.hashes, { bigint: true }));
  const child = Bun.spawn(
    [
      ...bun,
      join(import.meta.dir, 'recorder/mcp-proxy.ts'),
      prefix,
      `--public-site=${neal.id}`,
      '--public-profile=fixed',
      '--public-tab=original',
      '--',
      ...bun,
      join(import.meta.dir, 'benchmark-mcp.ts'),
      trace,
      mode,
    ],
    { stdin: 'pipe', stdout: 'pipe', signal: AbortSignal.timeout(8_000) },
  );
  const lines = createInterface({ input: Readable.from(child.stdout) })[
    Symbol.asyncIterator
  ]();
  let serial = 0;
  function send(method: string, params?: object, id?: number) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
    );
    child.stdin.flush();
  }
  const receive = async () => JSON.parse((await lines.next()).value!);
  async function request(method: string, params?: object) {
    const id = ++serial;
    send(method, params, id);
    const reply = await receive();
    expect(reply.id).toBe(id);
    return reply;
  }
  const call = (name: string, args: object) =>
    request('tools/call', { name, arguments: args });
  const reject = async (name: string, args: object) =>
    expect((await call(name, args)).error).toBeDefined();
  const args = { profileId: 'fixed', tabId: 'original', controlHandle: handle };
  try {
    if (mode === 'open-scope') {
      const { result } = await request('tools/list');
      expect(result.tools).toEqual(openAgentTools.map((name) => ({ name })));
      await reject('profile_acquire', { profileId: 'other' });
    }
    await call('profile_acquire', { profileId: args.profileId });
    if (mode === 'open-scope') {
      for (const extra of [
        { tabId: 'other' },
        { url: neal.url + '#other' },
        { macro: '@search' },
        { controlHandle: 'wrong' },
      ]) {
        await reject('tab_navigate', { ...args, url: neal.url, ...extra });
      }
      await reject('tab_snapshot', args);
    }
    const began = monotonicMs();
    const navigation = await call('tab_navigate', { ...args, url: neal.url });
    expect(navigation.result).toBeDefined();
    if (mode === 'open-scope') {
      expect((await call('tab_click', args)).result).toBeDefined();
      const recorded = readFileSync(paths.openEvents, 'utf8').trim();
      const events: OpenEvent[] = recorded
        .split('\n')
        .map((line) => JSON.parse(line));
      const nav = events.find((event) => event.type === 'navigation')!;
      expect(nav.at >= began && nav.at <= monotonicMs()).toBe(true);
      const levels = events.filter((event) => event.type === 'level');
      expect(levels[0]?.at).toBe(nav.at);
      expect(levels.map(({ level }) => level)).toEqual([1, 1, 3, 1]);
      await reject('tab_evaluate', args);
      const screenshot = await call('tab_screenshot', args);
      expect(screenshot.result.content[0].type).toBe('image');
      const withheld = await call('tab_screenshot', {
        ...args,
        fullPage: true,
      });
      expect(withheld.error.message).toBe(
        'The tab left the task origin. Stop.',
      );
      expect(JSON.stringify(withheld)).not.toMatch(/AAAB|elsewhere/);
      await reject('tab_snapshot', args);
      expect(readFileSync(trace, 'utf8')).not.toMatch(
        /tab_evaluate|"profileId":"other"|"tabId":"other"|wrong|@search/,
      );
      child.stdin.end();
    } else {
      const requestId = ++serial;
      send('tools/call', { name: 'tab_click', arguments: args }, requestId);
      expect((await receive()).method).toBe('fixture/action-pending');
      send('notifications/cancelled', { requestId });
      await reject('tab_snapshot', args);
      await drainOpenRecorder(paths, journal);
      expect((await lines.next()).done).toBe(true);
      expect(readFileSync(paths.openEvents, 'utf8')).toContain('"level":3,');
    }
    expect(await child.exited).toBe(0);
    expect(readFileSync(paths.status, 'utf8')).toBe(
      `00\n+\n${mode === 'open-scope' ? '!\nv' : 'v\n!'}\nr\n-${journal}\n`,
    );
  } finally {
    child.kill();
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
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
