import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { evaluatePublicPage } from '#benchmarks/agent/evaluators/public-site.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import {
  clearPublicSnapshot,
  publicReadTools,
  publicRules,
  publicScope,
  publicTasks,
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
    expect(task.instruction).not.toMatch(/tab_snapshot|profile_release/);
    if (rules.captcha) {
      expect(task.instruction).toContain('Solve the captcha.');
      expect(task.instruction).toContain(
        'Stop page actions when the verification passes.',
      );
      // The prompt stays generic. The solve loop comes from the Stelz tools and skill.
      expect(task.instruction).not.toMatch(
        /tab_click|tab_screenshot|coordinates/,
      );
      for (const step of rules.steps ?? []) {
        if ('click' in step) {
          expect(task.instruction).not.toContain(step.click.name);
        }
      }
      continue;
    }
    expect(task.instruction).toContain(
      'After the declared steps, stop page actions.',
    );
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

test('the stop-at-authentication line follows the human handoff switch', () => {
  for (const task of publicTasks(false)) {
    expect(task.instruction).toContain(
      'Stop if an action fails. Do not retry an action.',
    );
    expect(task.instruction).not.toContain(
      'Stop if the page requests human authentication.',
    );
  }
  for (const task of publicTasks(true)) {
    expect(task.instruction).toContain(
      'Stop if the page requests human authentication.',
    );
  }
});

test('the pre-click page check follows the human handoff switch', () => {
  const id = 'cleantalk-recaptcha';
  const data = {
    url: publicRules(id).url,
    truncated: false,
    snapshot: '- heading "Verify you are human"',
  };
  expect(clearPublicSnapshot(id, data, true)).toBe(false);
  expect(clearPublicSnapshot(id, data, false)).toBe(true);
  // The URL and truncation checks stay on regardless of the switch.
  expect(clearPublicSnapshot(id, { ...data, url: wrongUrl }, false)).toBe(
    false,
  );
  expect(clearPublicSnapshot(id, { ...data, truncated: true }, false)).toBe(
    false,
  );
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

test('a captcha task lists no steps and its scope caps the solve loop', () => {
  const id = 'nopecha-recaptcha-easy';
  const task = tasks.find((task) => task.id === id)!;
  expect(task.instruction).not.toMatch(/I'm not a robot|tab_click/);
  const inScope = publicScope(id);
  expect(inScope('tab_navigate', { tabId, url: publicRules(id).url })).toBe(
    true,
  );
  expect(inScope('tab_navigate', { tabId, url: publicRules(id).url })).toBe(
    false,
  );
  const shot = { tabId, scale: 'css' as const };
  expect(inScope('tab_screenshot', { tabId })).toBe(false);
  expect(inScope('tab_screenshot', shot)).toBe(true);
  expect(inScope('tab_screenshot', { ...shot, tabId: otherTabId })).toBe(false);
  expect(inScope('tab_click', { tabId, coordinates: { x: -1, y: 10 } })).toBe(
    false,
  );
  expect(
    inScope('tab_click', {
      tabId,
      coordinates: { x: 31, y: 121 },
      target: { role: 'checkbox', name: 'x' },
    }),
  ).toBe(false);
  expect(inScope('tab_click', { tabId, coordinates: { x: 31, y: 121 } })).toBe(
    true,
  );
  expect(
    inScope('tab_click', {
      tabId,
      target: { role: 'checkbox', name: "I'm not a robot" },
    }),
  ).toBe(true);
  for (let n = 0; n < 14; n++) {
    expect(inScope('tab_click', { tabId, coordinates: { x: 5, y: 5 } })).toBe(
      true,
    );
  }
  // The click cap is 16 total.
  expect(inScope('tab_click', { tabId, coordinates: { x: 5, y: 5 } })).toBe(
    false,
  );
  expect(inScope('tab_evaluate', { tabId, expression: '1' })).toBe(false);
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

test('Stelz reuses the public lifetime and revokes scripts before the next agent', async () => {
  const task = tasks.find(({ id }) => id === 'turnstile-demo')!;
  const rules = publicRules(task.id);
  const workspace = mkdtempSync(join(tmpdir(), 'benchmark-handoff-'));
  const signal = new AbortController().signal;
  const events: string[] = [];
  let controller: string | null = null;
  let scripts = false;
  const ready = { phase: 'ready', instanceId };
  const created = {
    created: true,
    profile: { proxyConfigured: false, storage: 'native' },
  };
  const deps: NonNullable<Parameters<typeof createStelzStack>[1]> = {
    prepareRuntime: async () => ({}),
    async run(argv, options) {
      const [command, action, profile, flag] = argv.slice(3);
      if (command === 'profile') {
        expect(controller).toBeNull();
        scripts = flag === '--allow-scripts';
        if (action === 'config') {
          expect(['--allow-scripts', '--no-allow-scripts']).toContain(flag);
          events.push(scripts ? 'grant' : 'revoke');
        }
        const home = assertTestHome(options!.env!.STELZ_HOME!);
        writeFileSync(
          join(home, 'profiles.json'),
          JSON.stringify({
            profiles: [{ id: profile, allowScripts: scripts }],
          }),
        );
        return JSON.stringify(
          action === 'create'
            ? created
            : { ok: true, profile: { id: profile, allowScripts: scripts } },
        );
      }
      if (command === 'setup') {
        return '{}';
      }
      events.push(command!);
      return JSON.stringify(
        command === 'stop' ? { phase: 'stopped' } : { ...ready, controller },
      );
    },
    async connect(_command, name, _signal, work) {
      const read = name === 'stelz-benchmark-public-read';
      expect(scripts).toBe(read);
      const client = new Client({ name, version: '1' });
      const replies: Record<string, object> = {
        profile_acquire: { ...ready, controlHandle: privateHandle },
        tab_list: {
          tabs: [{ tabId, url: read ? rules.url : 'about:blank' }],
        },
        tab_snapshot: { url: rules.url, snapshot: '- heading "Demo"' },
        tab_evaluate: { ok: true, result: 'issued' },
        profile_release: { released: true },
      };
      client.callTool = async ({ name }) => {
        if (name === 'profile_acquire') {
          events.push(name);
          controller = 'reader';
        } else if (name === 'profile_release') {
          events.push(name);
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
    expect(mcp.instructions).toContain(
      `The initial tab and target tab are both "${tabId}".`,
    );
    controller = 'agent';
    const deadline = performance.now() + 2_000;
    await expect(
      stack.evaluatePublicSite!(task, deadline),
    ).rejects.toMatchObject({
      evidence: { phaseAgentReleased: false },
    });
    controller = null;
    await stack.evaluatePublicSite!(task, deadline);
    expect((await stack.start(task)).instructions).toBe(mcp.instructions);
    expect(scripts).toBe(false);
    await stack.stop();
    expect(events).toEqual([
      'start',
      'connect-tab',
      'profile_acquire',
      'profile_release',
      'status',
      'status',
      'grant',
      'connect-read',
      'profile_acquire',
      'profile_release',
      'revoke',
      'status',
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
    humanHandoff?: boolean;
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
            humanHandoff: options.humanHandoff ?? false,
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
    {
      snapshot: '- heading "Verify you are human"',
      humanHandoff: true,
    },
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

test('the private reader reads a challenge page when human handoff is off', async () => {
  const target = page('turnstile-demo', {
    snapshot: '- heading "Verify you are human"',
    humanHandoff: false,
    readings: ['issued'],
  });
  const result = await target.run();
  expect(result.verdict).toBe('PASS');
  expect(target.calls).toContain('tab_evaluate');
  expect(target.calls.at(-1)).toBe('profile_release');
});
