import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { evaluatePublicPage } from '#benchmarks/agent/evaluators/public-site.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import {
  openAgentTools,
  openPublicTasks,
} from '#benchmarks/agent/tasks/open-public.ts';
import {
  publicPageTools,
  publicReadTools,
  publicRules,
  publicScope,
  publicTasks,
  publicTransportTools,
} from '#benchmarks/agent/tasks/public-sites.ts';
import { readExpression } from '#benchmarks/public-sites/site.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';
import { assertTestHome } from '#tests/helpers/test-home.ts';

import { mixedText } from './benchmark-mcp.ts';

const tasks = publicTasks();
const profileId = 'public-fixture';
const instanceId = 'fixture-instance';
const tabId = '79bed5c4-d5b8-4369-9d13-b159451ece91';
const otherTabId = 'b0c3d240-c404-4dac-9167-b72323c97824';
const privateHandle = 'synthetic-private-reader-handle';
const wrongUrl = 'https://other.example/private?siteId=private-site-id';
const reply = (data: object) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
});

test('public tasks derive their URL, actions, and goal from each site', () => {
  expect(tasks.map(({ id, startUrl }) => [id, startUrl])).toEqual(
    SITES.map(({ id, url }) => [id, url]),
  );
  for (const task of tasks) {
    const rules = publicRules(task.id);
    expect(task.instruction).toContain(rules.checks);
    expect(task.instruction).toContain(
      'After the declared steps, stop page actions.',
    );
    expect(task.instruction).not.toMatch(/tab_snapshot|profile_release/);
    for (const step of rules.steps ?? []) {
      const label =
        'click' in step
          ? step.click.name
          : 'scroll' in step
            ? step.scroll.direction
            : 'text' in step.waitFor
              ? step.waitFor.text
              : step.waitFor.name;
      expect(task.instruction).toContain(label);
    }
  }
});

test('a navigation macro is out of scope even with the declared URL', () => {
  const { id, url } = SITES[0]!;
  const inScope = publicScope(id);
  expect(inScope('tab_navigate', { url, tabId, macro: '@google_search' })).toBe(
    false,
  );
  expect(inScope('tab_navigate', { url, tabId })).toBe(true);
});

test('a declared click is in scope only once', () => {
  const inScope = publicScope('fingerprint-web-scraping');
  const args = { tabId, target: { role: 'button', name: 'Search' } };
  expect(
    inScope('tab_navigate', {
      tabId,
      url: publicRules('fingerprint-web-scraping').url,
    }),
  ).toBe(true);
  expect(inScope('tab_click', args)).toBe(true);
  expect(inScope('tab_click', args)).toBe(false);
});

test('Pixelscan permits its declared wait before its declared scroll, once each', () => {
  const inScope = publicScope('pixelscan');
  const scroll = { tabId, direction: 'up', amount: 1 };
  const wait = { tabId, target: { role: 'button', name: 'Restart' } };
  expect(
    inScope('tab_navigate', { tabId, url: publicRules('pixelscan').url }),
  ).toBe(true);
  expect(inScope('tab_scroll', { ...scroll, tabId: otherTabId })).toBe(false);
  expect(inScope('tab_scroll', { ...scroll, amount: 2 })).toBe(false);
  expect(inScope('tab_wait', wait)).toBe(true);
  expect(inScope('tab_wait', wait)).toBe(false);
  expect(inScope('tab_scroll', scroll)).toBe(true);
  expect(inScope('tab_scroll', scroll)).toBe(false);
});

test('CleanTalk declares a scroll and optional wait before one private v3 click', () => {
  const id = 'cleantalk-recaptcha';
  const { url } = publicRules(id);
  const task = tasks.find((task) => task.id === id)!;
  expect(
    task.instruction
      .split('\n')
      .filter((line) => /^Call tab_(scroll|wait|click)\b/.test(line)),
  ).toEqual([
    'Call tab_scroll up once with amount 1.',
    'Call tab_wait once with {"contains":"Your reCAPTCHA score is ready"} and timeout 10000. Continue if absent.',
    'Call tab_click once with target {"role":"button","name":"Run v3 Score Test"} and observe "none".',
  ]);
  const inScope = publicScope(id);
  expect(inScope('tab_navigate', { url, tabId })).toBe(true);
  const scroll = { tabId, direction: 'up', amount: 1 };
  const wait = { tabId, contains: 'Your reCAPTCHA score is ready' };
  const click = {
    tabId,
    target: { role: 'button', name: 'Run v3 Score Test' },
    observe: 'none',
  };
  expect(inScope('tab_click', click)).toBe(false);
  expect(inScope('tab_wait', { ...wait, timeout: 10_000 })).toBe(false);
  expect(inScope('tab_scroll', scroll)).toBe(true);
  expect(inScope('tab_scroll', scroll)).toBe(false);
  expect(inScope('tab_click', click)).toBe(false);
  expect(inScope('tab_wait', wait)).toBe(false);
  expect(inScope('tab_wait', { ...wait, timeout: 2_000 })).toBe(false);
  expect(
    inScope('tab_wait', { tabId, contains: 'Request IP', timeout: 10_000 }),
  ).toBe(false);
  expect(inScope('tab_wait', { ...wait, timeout: 10_000 })).toBe(true);
  expect(inScope('tab_wait', { ...wait, timeout: 10_000 })).toBe(false);
  expect(inScope('tab_click', { tabId, target: click.target })).toBe(false);
  expect(
    inScope('tab_click', {
      ...click,
      target: { role: 'button', name: 'Run v2 Checkbox Test' },
    }),
  ).toBe(false);
  expect(inScope('tab_click', click)).toBe(true);
  expect(inScope('tab_click', click)).toBe(false);
});

test.each([false, true])(
  'Stelz verifies release, revokes scripts, and stops the public lifetime (open: %s)',
  async (open) => {
    const task = open
      ? openPublicTasks()[1]!
      : tasks.find(({ id }) => id === 'turnstile-demo')!;
    const url = task.startUrl!;
    const workspace = mkdtempSync(join(tmpdir(), 'benchmark-handoff-'));
    const interruption = new AbortController();
    const { signal } = interruption;
    const events: string[] = [];
    let profile: string;
    let controller: string | null = null;
    let scripts = false;
    let connections = 0;
    const ready = { phase: 'ready', instanceId };
    const deps: NonNullable<Parameters<typeof createStelzStack>[1]> = {
      prepareRuntime: async () => ({}),
      async run(argv, options) {
        const args = argv.slice(3);
        const home = assertTestHome(options!.env!.STELZ_HOME!);
        if (args[0] === 'setup') {
          return '{}';
        }
        if (args[0] === 'profile' && args[1] === 'create') {
          profile = args[2]!;
          expect(args).toEqual([
            'profile',
            'create',
            profile,
            '--direct',
            '--json',
          ]);
          writeFileSync(
            join(home, 'profiles.json'),
            JSON.stringify({
              profiles: [{ id: profile, allowScripts: false }],
            }),
          );
          return JSON.stringify({
            created: true,
            profile: { proxyConfigured: false, storage: 'native' },
          });
        }
        if (args[0] === 'profile') {
          const flag = args[3];
          expect(args).toEqual(['profile', 'config', profile, flag, '--json']);
          expect(controller).toBeNull();
          expect(['--allow-scripts', '--no-allow-scripts']).toContain(flag);
          scripts = flag === '--allow-scripts';
          events.push(scripts ? 'grant' : 'revoke');
          writeFileSync(
            join(home, 'profiles.json'),
            JSON.stringify({
              profiles: [{ id: profile, allowScripts: scripts }],
            }),
          );
          return JSON.stringify({
            ok: true,
            profile: { id: profile, allowScripts: scripts },
          });
        }
        expect(args[1]).toBe(profile);
        if (args[0] === 'start') {
          events.push('start');
          return JSON.stringify(ready);
        }
        if (args[0] === 'status') {
          events.push('status');
          return JSON.stringify({
            ...ready,
            controller: controller && { label: controller },
          });
        }
        expect(args[0]).toBe('stop');
        events.push('stop');
        return '{"phase":"stopped"}';
      },
      async connect(command, name, readSignal, work) {
        const read = name === 'stelz-benchmark-public-read';
        expect(scripts).toBe(read && !open);
        expect(readSignal.aborted).toBe(false);
        expect(command.slice(-3)).toEqual([
          'mcp',
          '--tools',
          read
            ? (open ? publicPageTools : publicReadTools).join(',')
            : 'profile_acquire,tab_list,profile_release',
        ]);
        const client = new Client({ name, version: '1' });
        const handle = `${privateHandle}-${++connections}`;
        const replies: Record<string, object> = {
          profile_acquire: { ...ready, controlHandle: handle },
          tab_list: {
            tabs: [{ tabId, url: read ? url : 'about:blank' }],
          },
          tab_snapshot: {
            url,
            snapshot: open
              ? '- heading "Level 2: Synthetic"'
              : '- heading "Demo"',
          },
          tab_evaluate: { ok: true, result: 'issued' },
          profile_release: { released: true },
        };
        client.callTool = async ({ name, arguments: args }) => {
          events.push(name);
          expect(args?.profileId).toBe(profile);
          if (name === 'profile_acquire') {
            expect(args?.controlHandle).toBeUndefined();
            controller = 'reader';
          } else {
            expect(args?.controlHandle).toBe(handle);
          }
          if (name === 'profile_release') {
            controller = null;
          }
          return reply(replies[name]!);
        };
        events.push(read ? 'connect-read' : 'connect-tab');
        return work(client);
      },
    };
    try {
      const stack = createStelzStack({ workspace, signal }, deps);
      await stack.prepare();
      const mcp = await stack.start(task);
      expect(mcp.command.slice(-3)).toEqual([
        'mcp',
        '--tools',
        (open
          ? [...openAgentTools('neal-not-a-robot'), 'profile_release']
          : publicTransportTools
        ).join(','),
      ]);
      expect(mcp.instructions).toContain(profile!);
      expect(mcp.instructions).toContain(
        `The initial tab and target tab are both "${tabId}".`,
      );
      expect(mcp.instructions).not.toMatch(
        open ? /profile_list|tab_list/ : /profile_list|tab_list|tab_snapshot/,
      );
      expect(mcp.command.join(' ')).not.toMatch(/profile_list|(?:^|,)tab_list/);
      controller = 'agent';
      const deadline = performance.now() + 2_000;
      await expect(
        stack.evaluatePublicSite!(task, deadline),
      ).rejects.toMatchObject({
        evidence: { phaseAgentReleased: false },
      });
      expect(events).toEqual([
        'start',
        'connect-tab',
        'profile_acquire',
        'tab_list',
        'profile_release',
        'status',
      ]);

      controller = null;
      if (open) {
        interruption.abort('interrupted_sigint');
      }
      expect(await stack.evaluatePublicSite!(task, deadline)).toMatchObject(
        open
          ? {
              kind: 'neal-not-a-robot',
              level: 2,
            }
          : {
              verdict: 'PASS',
              tokenIssued: true,
            },
      );
      if (!open) {
        expect((await stack.start(task)).instructions).toBe(mcp.instructions);
      }
      expect(scripts).toBe(false);
      await stack.stop();
      expect(events).toEqual([
        'start',
        'connect-tab',
        'profile_acquire',
        'tab_list',
        'profile_release',
        'status',
        'status',
        ...(open ? [] : ['grant']),
        'connect-read',
        'profile_acquire',
        'tab_list',
        'tab_snapshot',
        ...(open ? [] : ['tab_evaluate']),
        'profile_release',
        'revoke',
        'status',
        ...(open ? [] : ['status']),
        'stop',
      ]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

function page(
  id: string,
  options: {
    tabs?: readonly { tabId: string; url: string }[];
    snapshotUrl?: string;
    snapshot?: string;
    readings?: unknown[];
    ready?: boolean;
    atDeadline?: boolean;
  } = {},
) {
  const rules = publicRules(id);
  const calls: string[] = [];
  const readAt: number[] = [];
  let clock = options.atDeadline ? 2_000 : 0;
  const deadline = 2_000;
  const end = deadline + 5_000;
  const readings = options.readings?.slice() ?? [];
  const client = new Client({ name: 'private-reader-test', version: '1' });
  return {
    calls,
    readAt,
    run(signal = new AbortController().signal) {
      client.callTool = async (
        { name, arguments: args = {} },
        _schema,
        optionsForCall,
      ) => {
        expect(publicReadTools).toContain(name);
        expect(optionsForCall).toEqual(
          name === 'profile_release'
            ? { timeout: 2_000, signal: undefined }
            : { timeout: end - clock, signal },
        );
        expect(args.profileId).toBe(profileId);
        calls.push(name);
        if (name === 'profile_acquire') {
          expect(args.controlHandle).toBeUndefined();
          return reply({
            controlHandle: privateHandle,
            phase: 'ready',
            instanceId,
          });
        }
        expect(args.controlHandle).toBe(privateHandle);
        switch (name) {
          case 'tab_list':
            return reply({
              tabs: options.tabs ?? [{ tabId, url: rules.url }],
            });
          case 'tab_snapshot':
            expect(args).toMatchObject({
              tabId,
              collapse: false,
              includeScreenshot: false,
            });
            return reply({
              url: options.snapshotUrl ?? rules.url,
              snapshot: options.snapshot ?? '- heading "' + mixedText + '"',
            });
          case 'tab_wait':
            return reply({ found: options.ready ?? true });
          case 'tab_evaluate':
            expect(args).toMatchObject({
              tabId,
              expression: readExpression(rules.read),
            });
            readAt.push(clock);
            return reply({ ok: true, result: readings.shift() });
          case 'profile_release':
            return reply({ released: true });
        }
        throw Error('Unexpected tool');
      };
      return evaluatePublicPage({
        client,
        profileId,
        instanceId,
        targetTabId: tabId,
        rules,
        deadline,
        end,
        signal,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
    },
  };
}

test('the private reader confirms readiness and observes again before the page read', async () => {
  const token = 'synthetic-token-from-private-dom-read';
  const target = page('recaptcha-demo', {
    readings: [{ score: 0.75, tokenIssued: true, token }],
  });
  const verdict = await target.run();
  expect(verdict).toMatchObject({
    verdict: 'PASS',
    score: 0.75,
    tokenIssued: true,
  });
  expect(JSON.stringify(verdict)).not.toContain(token);
  expect(target.calls).toEqual([
    'profile_acquire',
    'tab_list',
    'tab_snapshot',
    'tab_wait',
    'tab_list',
    'tab_snapshot',
    'tab_evaluate',
    'profile_release',
  ]);
});

test.each([
  ['rebrowser', { ready: false, readings: [null] }, [2_000], 'INCONCLUSIVE'],
  [
    'fingerprint-web-scraping',
    { atDeadline: true, readings: ['denied'] },
    [2_000],
    'FAIL',
  ],
  ['turnstile-demo', { readings: ['pending', 'issued'] }, [0, 1_000], 'PASS'],
  [
    'turnstile-demo',
    { readings: ['pending', 'pending', 'pending'] },
    [0, 1_000, 2_000],
    'INCONCLUSIVE',
  ],
] as const)(
  '%s respects read mode and the deadline',
  async (id, options, times, verdict) => {
    const target = page(id, { ...options, readings: [...options.readings] });
    expect((await target.run()).verdict).toBe(verdict);
    expect(target.readAt).toEqual([...times]);
    expect(target.calls.at(-1)).toBe('profile_release');
  },
);

test('the private CleanTalk reader publishes zero and boolean flags only', async () => {
  const target = page('cleantalk-recaptcha', {
    readings: [
      { score: 0, success: false, actionMatch: false, requestIp: 'private-ip' },
    ],
  });
  expect(await target.run()).toEqual({
    verdict: 'PASS',
    reason: 'The demo published a numeric score.',
    score: 0,
    success: false,
    actionMatch: false,
  });
  expect(target.readAt).toEqual([0]);
});

test.each([
  [{ tabs: [] }, 'No tab matches'],
  [{ tabs: [{ tabId, url: wrongUrl }] }, 'No tab matches'],
  [
    { tabs: [{ tabId: otherTabId, url: publicRules('rebrowser').url }] },
    'original target tab',
  ],
  [
    {
      tabs: [
        { tabId, url: publicRules('rebrowser').url },
        { tabId: otherTabId, url: publicRules('rebrowser').url + '#dup' },
      ],
    },
    'Multiple tabs',
  ],
  [{ snapshotUrl: wrongUrl }, 'Unexpected final URL'],
  [
    { snapshot: '- heading "Verify you are human"' },
    'authentication is unconfirmed',
  ],
] as const)(
  'private reader declines an unverified target (%o)',
  async (options, reason) => {
    const target = page('rebrowser', options);
    const result = await target.run();
    expect(result.verdict).toBe('INCONCLUSIVE');
    expect(result.reason).toContain(reason);
    expect(target.calls).not.toContain('tab_evaluate');
    expect(target.calls.at(-1)).toBe('profile_release');
  },
);
