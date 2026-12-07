import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type SiteId, SITES } from '#benchmarks/public-sites/sites/index.ts';
import pixelscan from '#benchmarks/public-sites/sites/pixelscan.ts';
import { createTestHome } from '#tests/helpers/test-home.ts';

import { SITE_DEADLINE_MS } from './check-site.ts';
import { publicRunPassed, runPublicSites, type ToolReply } from './run.ts';

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

const tabId = '00000000-0000-4000-8000-000000000001';
const snapshot = '- heading "Demo"';
const png = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+afooAAAAASUVORK5CYII=',
};
const reply = (value: unknown, image = false): ToolReply => ({
  content: [
    { type: 'text', text: JSON.stringify(value) },
    ...(image ? [png] : []),
  ],
});
const failure = (text: string): ToolReply => ({
  isError: true,
  content: [{ type: 'text', text }],
});
type Call = { name: string; args: Record<string, unknown>; timeout?: number };
type Handler = (
  call: Call,
) => ToolReply | undefined | Promise<ToolReply | undefined>;

function mock(site: SiteId = 'turnstile-demo', handle?: Handler) {
  const rules = SITES.find(({ id }) => site === id)!;
  const parent = mkdtempSync(join(tmpdir(), 'stelz-public-run-test-'));
  directories.push(parent);
  const home = createTestHome('public-profile', parent);
  const outputDir = join(parent, 'report');
  const calls: Call[] = [];
  const events: string[] = [];
  let now = 0;
  let phase = 'ready';
  let humanHandoff = false;
  const tabs = new Map<string, (typeof SITES)[number]>();
  const options = {
    profile: 'test',
    home,
    networkMode: 'direct' as const,
    site,
    outputDir,
    log: () => {},
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    connect: async () => ({
      async call(
        name: string,
        args: Record<string, unknown>,
        timeout?: number,
      ) {
        const call = { name, args, timeout };
        calls.push(call);
        events.push(name);
        const response = await handle?.(call);
        if (response) {
          return response;
        }
        switch (name) {
          case 'profile_status':
            return reply({
              profileId: 'test',
              instanceId: 'original',
              phase,
              verificationRequired: false,
              humanHandoff,
            });
          case 'profile_acquire':
            return reply({ controlHandle: 'test-handle' });
          case 'profile_release':
            return reply({ released: true });
          case 'profile_pause':
            phase = 'paused';
            return reply({ phase });
          case 'profile_resume':
            phase = 'ready';
            return reply({ phase });
          case 'tab_list':
            return reply({
              tabs: [...tabs.keys()].map((tabId) => ({ tabId })),
            });
          case 'tab_create': {
            const id =
              tabId.slice(0, -2) + String(tabs.size + 1).padStart(2, '0');
            tabs.set(
              id,
              SITES.find(({ url }) => url === args.url)!,
            );
            return reply({ tabId: id });
          }
          case 'tab_snapshot': {
            const site = tabs.get(String(args.tabId))!;
            const step = site.steps?.find((step) => 'click' in step);
            return reply(
              {
                url: site.url,
                snapshot:
                  step && 'click' in step
                    ? `- ${step.click.role} "${step.click.name}" [e1]`
                    : snapshot,
                viewId: 'view',
                nextOffset: null,
              },
              args.includeScreenshot === true,
            );
          }
          case 'tab_screenshot':
            return { content: [png] };
          case 'tab_wait':
            return reply({ found: true });
          case 'tab_click':
          case 'tab_scroll':
            return reply({ ok: true });
          case 'tab_evaluate':
            return reply({
              ok: true,
              result: tabs.get(String(args.tabId))!.examples[0][0],
            });
          default:
            throw Error('Unexpected MCP tool ' + name);
        }
      },
      close: async () => {
        events.push('disconnect');
      },
    }),
    stop: async () => {
      events.push('stop');
      phase = 'stopped';
    },
  };
  return {
    options,
    rules,
    calls,
    events,
    setHandoff: (value: boolean) => {
      humanHandoff = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('the deadline includes navigation and keeps the last DOM observation', async () => {
  let reads = 0;
  const run = mock('turnstile-demo', ({ name }) => {
    if (name === 'tab_create') {
      run.advance(150);
    }
    if (name === 'tab_evaluate') {
      if (++reads === 2) {
        run.advance(400);
      }
      return reply({ ok: true, result: reads === 1 ? 'pending' : 'issued' });
    }
  });
  const report = await runPublicSites({
    ...run.options,
    timeoutMs: 600,
    pollMs: 100,
  });
  expect(SITE_DEADLINE_MS).toBe(120_000);
  expect(report.results[0]).toMatchObject({
    status: 'INCONCLUSIVE',
    outcome: 'incomplete',
    tokenIssued: false,
    reason:
      'Deadline 0.6 s reached. The Turnstile widget has not issued a token.',
  });
  expect(
    run.calls
      .filter(({ name }) => name === 'tab_evaluate')
      .map(({ timeout }) => timeout),
  ).toEqual([450, 350]);
});

test('a timed-out Pixelscan read preserves the previous card states', async () => {
  const [scan] = pixelscan.examples.find(([reading]) =>
    reading.cards.some(({ state }) => state === 'collecting'),
  )!;
  let reads = 0;
  const run = mock('pixelscan', ({ name, timeout }) => {
    if (name === 'tab_evaluate') {
      if (++reads === 2) {
        run.advance(timeout!);
        throw Error('Request timed out.');
      }
      return reply({ ok: true, result: scan });
    }
  });
  const result = (await runPublicSites(run.options)).results[0]!;
  expect(result).toMatchObject({
    status: 'INCONCLUSIVE',
    outcome: 'incomplete',
    reason: expect.stringMatching(
      /^Deadline 120 s reached\. Pixelscan scan unfinished\./,
    ),
    details: { pendingCards: 'Bot check' },
  });
});

test('both reports persist the finished outcome', async () => {
  const run = mock();
  const report = await runPublicSites(run.options);
  const json = join(report.outputDir, 'report.json');
  const markdown = join(report.outputDir, 'report.md');
  expect(JSON.parse(readFileSync(json, 'utf8'))).toEqual(
    JSON.parse(JSON.stringify(report)),
  );
  expect(readFileSync(markdown, 'utf8')).toContain(
    '| Turnstile non-interactive demo | PASS | auto |',
  );
  expect([json, markdown].map((file) => statSync(file).mode & 0o777)).toEqual([
    0o600, 0o600,
  ]);
  expect(publicRunPassed(report, run.options.site)).toBe(true);
});

test.each([
  failure('Evaluate timed out.'),
  reply({ ok: false }),
  reply({
    ok: true,
    result: { complete: true, cards: [{ label: 'Browser', failed: 'false' }] },
  }),
])(
  'an unsuccessful or invalid Pixelscan read is inconclusive without retry',
  async (response) => {
    const run = mock('pixelscan', ({ name }) => {
      if (name === 'tab_evaluate') {
        return response;
      }
    });
    const result = (await runPublicSites(run.options)).results[0]!;
    expect(result).toMatchObject({
      status: 'INCONCLUSIVE',
      reason: 'The read-only DOM check failed.',
    });
    expect(run.events.filter((name) => name === 'tab_evaluate')).toHaveLength(
      1,
    );
  },
);

test.each([
  '- paragraph: CAPTCHA and authentication help prevent bot traffic.',
  '- link "CAPTCHA"\n- link "Authentication"\n- button "Sign in"',
  '- heading "How CAPTCHA works" [level=1]\n- paragraph: Verify you are human when a challenge appears.',
  '- heading "JSON responses" [level=1]\n- code: \'{"heading":"Verify you are human"}\'',
  '- heading "FAQ" [level=2]\n- heading "Verify you are human" [level=3]',
  '- code:\n  - heading "Verify you are human" [level=1]',
  '- text: |\n    - heading "Verify you are human" [level=1]\n    - checkbox "I am not a robot"',
  '- heading "Sign in" [level=1]',
  '- heading "FAQ" [level=2]\n- alert: "Authentication required"',
  '- alert "Security notice": "Authentication is needed when a challenge appears."',
])('challenge examples do not pause the profile (%s)', async (example) => {
  const run = mock('turnstile-demo', ({ name }) => {
    if (name === 'tab_snapshot') {
      return reply(
        { url: run.rules.url, snapshot: example, nextOffset: null },
        true,
      );
    }
  });
  run.setHandoff(true);
  const result = (await runPublicSites(run.options)).results[0]!;
  expect(run.events).not.toContain('profile_pause');
  expect(result.status).toBe('PASS');
});

test('a challenge does not pause when human handoff is off', async () => {
  const run = mock('pixelscan', ({ name }) => {
    if (name === 'tab_snapshot') {
      return reply(
        {
          url: run.rules.url,
          snapshot: '- heading "Verify you are human"',
          nextOffset: null,
        },
        true,
      );
    }
  });
  const report = await runPublicSites(run.options);
  expect(run.events).not.toContain('profile_pause');
  expect(run.events).toContain('tab_scroll');
  expect(run.events).toContain('tab_wait');
  expect(run.events).toContain('tab_evaluate');
  expect(report.results[0]!.status).toBe('PASS');
});

const verifyPrompt = '- heading "Verify you’re human."';
function challengeRun(prompt: string) {
  const run = mock('turnstile-demo', ({ name, args }) => {
    if (name === 'tab_snapshot') {
      return reply(
        { url: run.rules.url, snapshot: prompt, nextOffset: null },
        args.includeScreenshot === true,
      );
    }
  });
  run.setHandoff(true);
  return run;
}

test.each([
  verifyPrompt,
  '- heading "Verify you are human" [level=1]',
  '- heading "Authentication required" [level=1]',
  '- alert: Authentication required',
  '- alert: "Authentication required"',
  '- alert "Security notice": "Authentication required"',
  String.raw`- alert: "Authentication\nrequired"`,
  String.raw`- alert: "Authentication\x0brequired"`,
  "- alert: 'Verify you''re human'",
  '- button "Verify you are human" [e1]',
  `- 'dialog "Authentication required:"':`,
  `- checkbox "I'm not a robot"`,
  '- iframe "reCAPTCHA"',
  '- generic: Verifying you are human. This may take a few seconds.',
  '- form "Sign in":\n  - textbox "Email address"\n  - textbox "Password"\n  - button "Sign in"',
  '- heading "Sign in" [level=1]\n- textbox "Email"\n- button "Continue"',
  '- textbox "Verification code"\n- button "Verify"',
  snapshot + '\n- dialog "Verify you are human"',
])('verification and sign-in pause before a DOM read (%s)', async (prompt) => {
  const run = challengeRun(prompt);
  const report = await runPublicSites({
    ...run.options,
    confirmHuman: async () => {
      expect(run.events.at(-1)).toBe('profile_pause');
      return false;
    },
  });
  expect(run.events).toContain('profile_pause');
  expect(run.events).not.toContain('tab_evaluate');
  expect(run.events).not.toContain('profile_resume');
  expect(report.results[0]!.status).toBe('INCONCLUSIVE');
});
