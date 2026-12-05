import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { evaluatePublicPage } from '#benchmarks/agent/evaluators/public-site.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import {
  publicAgentTools,
  publicReadTools,
  publicRules,
  publicScope,
  publicTasks,
} from '#benchmarks/agent/tasks/public-sites.ts';
import { readExpression } from '#benchmarks/public-sites/site.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';
import { assertTestHome } from '#tests/helpers/test-home.ts';

import { mixedText } from './benchmark-mcp.ts';
import { loadTasks } from './core.ts';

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
  expect(inScope('tab_navigate', { url, macro: '@google_search' })).toBe(false);
  expect(inScope('tab_navigate', { url })).toBe(true);
});

test('a declared click is in scope only once', () => {
  const inScope = publicScope('fingerprint-web-scraping');
  const args = { target: { role: 'button', name: 'Search' } };
  expect(inScope('tab_click', args)).toBe(true);
  expect(inScope('tab_click', args)).toBe(false);
});

test('Stelz verifies agent release before granting scripts and releases the private evaluator', async () => {
  const task = tasks.find(({ id }) => id === 'turnstile-demo')!;
  const rules = publicRules(task.id);
  const workspace = mkdtempSync(join(tmpdir(), 'benchmark-handoff-'));
  const signal = new AbortController().signal;
  const events: string[] = [];
  let profile: string;
  let controller: string | null = 'agent';
  let scripts = false;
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
          JSON.stringify({ profiles: [{ id: profile, allowScripts: false }] }),
        );
        return JSON.stringify({
          created: true,
          profile: { proxyConfigured: false, storage: 'native' },
        });
      }
      if (args[0] === 'profile') {
        expect(args).toEqual([
          'profile',
          'config',
          profile,
          '--allow-scripts',
          '--json',
        ]);
        expect(controller).toBeNull();
        events.push('grant');
        scripts = true;
        return JSON.stringify({
          ok: true,
          profile: { id: profile, allowScripts: true },
        });
      }
      expect(args[1]).toBe(profile);
      if (args[0] === 'start') {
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
    async connect(command, name, _, work) {
      expect(scripts).toBe(true);
      expect(command.slice(-3)).toEqual([
        'mcp',
        '--tools',
        publicReadTools.join(','),
      ]);
      const client = new Client({ name, version: '1' });
      const replies: Record<string, object> = {
        profile_acquire: { ...ready, controlHandle: privateHandle },
        tab_list: { tabs: [{ tabId, url: rules.url }] },
        tab_snapshot: { url: rules.url, snapshot: '- heading "Demo"' },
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
          expect(args?.controlHandle).toBe(privateHandle);
        }
        if (name === 'profile_release') {
          controller = null;
        }
        return reply(replies[name]!);
      };
      events.push('connect');
      return work(client);
    },
  };
  try {
    const local = createStelzStack(
      { workspace: join(workspace, 'local'), signal },
      deps,
    );
    await local.prepare();
    const localTask = loadTasks(join(import.meta.dir, 'tasks/local')).find(
      ({ id }) => id === 'dynamic-tabs',
    )!;
    const localMcp = await local.start(localTask);
    expect(localMcp.command.slice(-3)).toEqual(['mcp', '--tools', 'full']);
    expect(localMcp.instructions).toContain(
      'For tab_select, pass option with the visible option label.',
    );
    await local.stop();
    events.length = 0;

    const stack = createStelzStack({ workspace, signal }, deps);
    await stack.prepare();
    const mcp = await stack.start(task);
    expect(mcp.command.slice(-3)).toEqual([
      'mcp',
      '--tools',
      publicAgentTools.join(','),
    ]);
    expect(scripts).toBe(false);
    const deadline = performance.now() + 2_000;
    await expect(
      stack.evaluatePublicSite!(task, deadline),
    ).rejects.toMatchObject({
      evidence: { phaseAgentReleased: false },
    });
    expect(events).toEqual(['status']);

    controller = null;
    expect(await stack.evaluatePublicSite!(task, deadline)).toMatchObject({
      verdict: 'PASS',
      tokenIssued: true,
    });
    await stack.stop();
    expect(events).toEqual([
      'status',
      'status',
      'grant',
      'connect',
      'profile_acquire',
      'tab_list',
      'tab_snapshot',
      'tab_evaluate',
      'profile_release',
      'status',
      'stop',
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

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

test.each([
  [{ tabs: [] }, 'No tab matches'],
  [{ tabs: [{ tabId, url: wrongUrl }] }, 'No tab matches'],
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
