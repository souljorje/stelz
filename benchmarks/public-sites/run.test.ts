import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import cleanTalk from '#benchmarks/public-sites/sites/cleantalk-recaptcha.ts';
import { type SiteId, SITES } from '#benchmarks/public-sites/sites/index.ts';
import pixelscan from '#benchmarks/public-sites/sites/pixelscan.ts';
import { createTestHome } from '#tests/helpers/test-home.ts';

import { SITE_DEADLINE_MS } from './check-site.ts';
import {
  parsePublicArgs,
  publicRunPassed,
  runPublicSites,
  type ToolReply,
} from './run.ts';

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
    setPhase: (value: string) => {
      phase = value;
    },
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

test('a navigation timeout leaves no page observation', async () => {
  const run = mock('turnstile-demo', ({ name, timeout }) => {
    if (name === 'tab_create') {
      run.advance(timeout!);
      throw Error('Request timed out.');
    }
  });
  const result = (await runPublicSites({ ...run.options, timeoutMs: 5 }))
    .results[0]!;
  expect(result).toMatchObject({
    status: 'INCONCLUSIVE',
    reason: 'Deadline 0.005 s reached. No page observation.',
    errors: ['Request timed out.'],
  });
  expect(result.snapshot).toBeUndefined();
});

test('a captcha check clicks the probed point and fails only at the deadline', async () => {
  const run = mock('nopecha-recaptcha-easy', ({ name, args }) => {
    if (name === 'tab_snapshot') {
      return reply({
        url: 'https://nopecha.com/demo/recaptcha#easy',
        snapshot: '- iframe\n- iframe',
        viewId: 'view',
        nextOffset: null,
      });
    }
    if (name === 'tab_evaluate') {
      run.advance(100);
      return String(args.expression).includes('anchor')
        ? reply({ ok: true, result: { x: 31, y: 121 } })
        : reply({ ok: true, result: 'pending' });
    }
  });
  const report = await runPublicSites({
    ...run.options,
    timeoutMs: 500,
    pollMs: 100,
  });
  expect(report.results[0]).toMatchObject({
    status: 'FAIL',
    outcome: 'auto',
    reason: expect.stringContaining('The captcha was not passed.'),
  });
  expect(run.calls.some(({ name }) => name === 'tab_wait')).toBe(false);
  expect(run.calls).toContainEqual(
    expect.objectContaining({
      name: 'tab_click',
      args: { tabId, coordinates: { x: 31, y: 121 }, observe: 'none' },
    }),
  );
});

test('a snapshot arriving after the deadline cannot trigger a DOM read', async () => {
  const run = mock('fingerprint-playground', ({ name }) => {
    if (name === 'tab_snapshot') {
      run.advance(10);
    }
  });
  const report = await runPublicSites({ ...run.options, timeoutMs: 5 });
  expect(report.results[0]!.status).toBe('INCONCLUSIVE');
  expect(run.events).not.toContain('tab_evaluate');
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

test('shutdown keeps control until stop confirms the original browser', async () => {
  const run = mock();
  const report = await runPublicSites(run.options);
  expect(run.events.slice(-4)).toEqual([
    'profile_status',
    'stop',
    'profile_status',
    'disconnect',
  ]);
  expect(report).toMatchObject({
    stopped: true,
    released: true,
    finalInstanceId: 'original',
  });
});

test('failed shutdown releases the controller before disconnecting', async () => {
  const run = mock();
  const report = await runPublicSites({
    ...run.options,
    stop: async () => {
      throw Error('Stop failed.');
    },
  });
  expect(run.events.slice(-2)).toEqual(['profile_release', 'disconnect']);
  expect(report).toMatchObject({
    stopped: false,
    released: true,
    errors: ['Stop: Stop failed.'],
  });
});

test('a changed browser lifetime cannot be stopped', async () => {
  let statusCalls = 0;
  const run = mock('turnstile-demo', ({ name }) => {
    if (name === 'profile_status' && ++statusCalls === 4) {
      return reply({
        profileId: 'test',
        instanceId: 'replacement',
        phase: 'ready',
      });
    }
  });
  const report = await runPublicSites(run.options);
  expect(run.events).not.toContain('stop');
  expect(report).toMatchObject({
    stopped: false,
    released: true,
    finalInstanceId: 'replacement',
  });
});

test('a report write failure still stops and disconnects', async () => {
  const run = mock('turnstile-demo', ({ name }) => {
    if (name === 'tab_evaluate') {
      rmSync(run.options.outputDir, { recursive: true });
    }
  });
  const report = await runPublicSites(run.options);
  expect(run.events.slice(-4)).toEqual([
    'profile_status',
    'stop',
    'profile_status',
    'disconnect',
  ]);
  expect(report.errors.some((error) => error.startsWith('Report: '))).toBe(
    true,
  );
});

test('capture preserves paginated snapshot evidence and its first-page PNG', async () => {
  const run = mock('turnstile-demo', ({ name, args }) => {
    if (name !== 'tab_snapshot') {
      return;
    }
    return reply(
      {
        url: run.rules.url,
        snapshot: args.offset ? '- paragraph: Result ready' : snapshot,
        viewId: 'view',
        nextOffset: args.offset ? null : snapshot.length + 1,
      },
      !args.offset,
    );
  });
  const result = (await runPublicSites(run.options)).results[0]!;
  const { pages } = JSON.parse(readFileSync(result.snapshot!, 'utf8'));
  expect(pages.map(({ snapshot }: { snapshot: string }) => snapshot)).toEqual([
    snapshot,
    '- paragraph: Result ready',
  ]);
  expect(readFileSync(result.screenshot!)).toEqual(
    Buffer.from(png.data, 'base64'),
  );
  expect(
    [result.snapshot!, result.screenshot!].map(
      (file) => statSync(file).mode & 0o777,
    ),
  ).toEqual([0o600, 0o600]);
});

test('snapshot pagination stops when the offset does not advance', async () => {
  const run = mock('turnstile-demo', ({ name }) => {
    if (name === 'tab_snapshot') {
      return reply(
        {
          url: run.rules.url,
          snapshot,
          viewId: 'view',
          nextOffset: 0,
        },
        true,
      );
    }
  });
  const result = (await runPublicSites(run.options)).results[0]!;
  expect(result.status).toBe('ERROR');
  expect(result.errors).toEqual(['MCP snapshot pagination did not advance.']);
});

test('a quoted challenge split across snapshot pages still pauses', async () => {
  const first = '- alert: "Authentication ';
  const run = mock('turnstile-demo', ({ name, args }) => {
    if (name === 'tab_snapshot') {
      return reply(
        {
          url: run.rules.url,
          snapshot: args.offset ? 'required"' : first,
          viewId: 'view',
          nextOffset: args.offset ? null : first.length,
        },
        args.includeScreenshot === true,
      );
    }
  });
  run.setHandoff(true);
  await runPublicSites({ ...run.options, confirmHuman: async () => false });
  expect(run.events).toContain('profile_pause');
  expect(run.events).not.toContain('tab_evaluate');
});

test.each(['tab_click', 'tab_snapshot'])(
  'a flight %s failure gives ERROR and later sites still run',
  async (tool) => {
    const run = mock('fingerprint-web-scraping', ({ name, args }) =>
      name === tool && args.tabId === tabId.replace(/01$/, '02')
        ? failure('Site unavailable.')
        : undefined,
    );
    const report = await runPublicSites({ ...run.options, site: undefined });
    expect(report.results.map(({ id, status }) => [id, status])).toEqual(
      SITES.map(({ id }) => [id, id === run.rules.id ? 'ERROR' : 'PASS']),
    );
  },
);

test.each(['blocked', 'verification_failed'])(
  'a %s profile halts the batch after a snapshot error',
  async (phase) => {
    const run = mock(SITES[0]!.id, ({ name }) => {
      if (name === 'tab_snapshot') {
        run.setPhase(phase);
        return failure('Service action deadline exceeded.');
      }
    });
    const report = await runPublicSites({ ...run.options, site: undefined });
    expect(report.results.map(({ status }) => status)).toEqual(
      SITES.map((_, index) => (index === 0 ? 'ERROR' : 'INCONCLUSIVE')),
    );
    const snapshotIndex = run.events.indexOf('tab_snapshot');
    expect(
      run.events
        .slice(snapshotIndex + 1)
        .some((name) => name.startsWith('tab_')),
    ).toBe(false);
    expect(report).toMatchObject({ stopped: true, released: true });
  },
);

test('unreachable status after a snapshot error halts the batch and falls back to release', async () => {
  let snapshotFailed = false;
  const run = mock(SITES[0]!.id, ({ name }) => {
    if (name === 'tab_snapshot') {
      snapshotFailed = true;
      return failure('Action failed.');
    }
    if (name === 'profile_status' && snapshotFailed) {
      throw Error('Status is unreachable.');
    }
  });
  const report = await runPublicSites({ ...run.options, site: undefined });
  expect(report.results.map(({ status }) => status)).toEqual(
    SITES.map((_, index) => (index === 0 ? 'ERROR' : 'INCONCLUSIVE')),
  );
  expect(run.events.slice(run.events.indexOf('tab_snapshot'))).toEqual([
    'tab_snapshot',
    'profile_status',
    'profile_status',
    'profile_release',
    'disconnect',
  ]);
  expect(report).toMatchObject({
    stopped: false,
    released: true,
    errors: expect.arrayContaining(['Status is unreachable.']),
  });
});

test('a browser that stops during a site error is confirmed without stop or release', async () => {
  const run = mock(SITES[0]!.id, ({ name }) => {
    if (name === 'tab_snapshot') {
      run.setPhase('stopped');
      return failure('The browser window was closed.');
    }
  });
  const report = await runPublicSites({ ...run.options, site: undefined });
  expect(report.results[0]).toMatchObject({
    status: 'ERROR',
    errors: ['The browser window was closed.'],
  });
  expect(run.events.slice(run.events.indexOf('tab_snapshot'))).toEqual([
    'tab_snapshot',
    'profile_status',
    'profile_status',
    'profile_status',
    'disconnect',
  ]);
  expect(report).toMatchObject({
    stopped: true,
    released: true,
    finalInstanceId: 'original',
  });
  expect(publicRunPassed(report)).toBe(false);
});

test('a completed flight cannot pass with a stale screenshot', async () => {
  let reads = 0;
  const run = mock('fingerprint-web-scraping', ({ name, args }) => {
    if (name === 'tab_snapshot') {
      return reply(
        {
          url: run.rules.url,
          snapshot: args.offset ? snapshot : '- button "Search" [e1]',
        },
        reads === 0,
      );
    }
    if (name === 'tab_evaluate') {
      return reply({ ok: true, result: ++reads === 1 ? 'loading' : 'flight' });
    }
    if (name === 'tab_screenshot') {
      return { content: [{ ...png, data: 'not-a-png' }] };
    }
  });
  const result = (await runPublicSites(run.options)).results[0]!;
  expect(result).toMatchObject({ status: 'ERROR', observedVerdict: 'PASS' });
  expect(result.screenshot).toBeUndefined();
});

test.each([false, true])(
  'an unfinished flight with redirected=%s stays inconclusive',
  async (redirected) => {
    const run = mock('fingerprint-web-scraping', ({ name }) => {
      if (name === 'tab_snapshot') {
        return reply(
          {
            url: run.rules.url + (redirected ? '?disableBotDetection=1' : ''),
            snapshot: '- button "Search" [e1]',
          },
          true,
        );
      }
      if (name === 'tab_evaluate') {
        return reply({ ok: true, result: 'loading' });
      }
    });
    const result = (
      await runPublicSites({ ...run.options, pollMs: 10, timeoutMs: 20 })
    ).results[0]!;
    expect(result).toMatchObject({
      status: 'INCONCLUSIVE',
      reason:
        'Deadline 0.02 s reached. ' +
        (redirected
          ? 'Unexpected final URL.'
          : 'The flight results are still loading.'),
      screenshot: expect.any(String),
    });
  },
);

test('CleanTalk scrolls, waits, clicks v3 once, and withholds its raw evidence', async () => {
  let clicked = false;
  const zero = cleanTalk.examples.find(([reading]) => reading.score === 0)![0];
  const privateText = 'Request IP: 192.0.2.1';
  const run = mock(cleanTalk.id, ({ name, args }) => {
    if (name === 'tab_wait') {
      run.advance(Number(args.timeout));
      return reply({ found: false, reason: 'timeout' });
    }
    if (name === 'tab_click') {
      clicked = true;
    }
    if (name === 'tab_snapshot' && clicked) {
      return reply({ url: cleanTalk.url, snapshot: '- text: ' + privateText });
    }
    if (name === 'tab_evaluate') {
      return reply({ ok: true, result: zero });
    }
  });
  const report = await runPublicSites(run.options);
  const [result] = report.results;
  const calls = run.calls.filter(({ args }) => args.tabId === result!.tabId);
  expect(calls.map(({ name }) => name)).toEqual([
    'tab_snapshot',
    'tab_scroll',
    'tab_snapshot',
    'tab_wait',
    'tab_snapshot',
    'tab_click',
    'tab_snapshot',
    'tab_evaluate',
  ]);
  expect(calls[1]!.args).toMatchObject({ direction: 'up', amount: 1 });
  expect(calls[3]!.args).toMatchObject({
    contains: 'Your reCAPTCHA score is ready',
    timeout: 10_000,
  });
  expect(calls[5]!.timeout).toBe(SITE_DEADLINE_MS - 10_000);
  expect(calls[5]!.args).toMatchObject({
    target: { role: 'button', name: 'Run v3 Score Test' },
    observe: 'none',
  });
  expect(
    calls
      .filter(({ name }) => name === 'tab_snapshot')
      .map(({ args }) => args.includeScreenshot),
  ).toEqual([false, false, false, false]);
  const json = readFileSync(join(report.outputDir, 'report.json'), 'utf8');
  const [published] = JSON.parse(json).results;
  expect(published).toMatchObject({
    status: 'PASS',
    score: 0,
    details: { Success: 'true', 'Action match': 'false' },
  });
  for (const field of ['tokenIssued', 'success', 'actionMatch']) {
    expect(published).not.toHaveProperty(field);
  }
  expect(
    readdirSync(report.outputDir).some((file) => file.startsWith(cleanTalk.id)),
  ).toBe(false);
  expect(json).not.toContain(privateText);
  expect(
    readFileSync(join(report.outputDir, 'report.md'), 'utf8'),
  ).not.toContain(privateText);
  expect(publicRunPassed(report, cleanTalk.id)).toBe(true);
});

test('an explicit wait leaves the site deadline margin', async () => {
  const run = mock(cleanTalk.id, ({ name }) => {
    if (name === 'tab_scroll') {
      run.advance(1_000);
    }
  });
  await runPublicSites({ ...run.options, timeoutMs: 8_000 });
  expect(run.calls.find(({ name }) => name === 'tab_wait')).toMatchObject({
    args: { timeout: 6_750 },
    timeout: 7_000,
  });
});

test('poll mode waits between reads and stops at the first verdict', async () => {
  let reads = 0;
  const run = mock('turnstile-demo', ({ name }) => {
    if (name === 'tab_evaluate') {
      return reply({ ok: true, result: ++reads === 1 ? 'pending' : 'issued' });
    }
  });
  const result = (await runPublicSites({ ...run.options, pollMs: 500 }))
    .results[0]!;
  const calls = run.calls.filter(({ name }) => name === 'tab_evaluate');
  expect(calls.map(({ timeout }) => timeout)).toEqual([
    SITE_DEADLINE_MS,
    SITE_DEADLINE_MS - 500,
  ]);
  expect(calls[1]!.args.expression).toBe(calls[0]!.args.expression);
  expect(result.status).toBe('PASS');
});

test('Pixelscan scrolls once before waiting for Restart', async () => {
  const run = mock('pixelscan');
  await runPublicSites(run.options);
  expect(
    run.calls.filter(
      ({ name }) => name === 'tab_scroll' || name === 'tab_wait',
    ),
  ).toMatchObject([
    { name: 'tab_scroll', args: { tabId, direction: 'up', amount: 1 } },
    {
      name: 'tab_wait',
      args: { tabId, target: { role: 'button', name: 'Restart' } },
    },
  ]);
});

test('an unmatched optional wait still permits the read', async () => {
  const run = mock('pixelscan', ({ name }) => {
    if (name === 'tab_wait') {
      return reply({ found: false });
    }
  });
  const report = await runPublicSites(run.options);
  expect(
    run.events.filter((name) => name === 'tab_wait' || name === 'tab_evaluate'),
  ).toEqual(['tab_wait', 'tab_evaluate']);
  expect(report.results[0]!.status).toBe('PASS');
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
function challengeRun(prompt = verifyPrompt, screenshotFailure?: number) {
  let resumed = false;
  const run = mock('turnstile-demo', ({ name, args }) => {
    if (name === 'profile_resume') {
      resumed = true;
    }
    if (name === 'tab_snapshot') {
      return reply(
        {
          url: SITES.find(({ id }) => id === 'turnstile-demo')!.url,
          snapshot: resumed ? snapshot : prompt,
          nextOffset: null,
        },
        args.includeScreenshot === true && screenshotFailure === undefined,
      );
    }
    if (name === 'tab_screenshot' && screenshotFailure !== undefined) {
      run.advance(screenshotFailure);
      return failure('Image unavailable.');
    }
  });
  run.setHandoff(true);
  return run;
}

test.each([false, true])(
  'a failed handoff screenshot still pauses (deadline expired: %s)',
  async (expired) => {
    const run = challengeRun(verifyPrompt, expired ? 20 : 0);
    const report = await runPublicSites({
      ...run.options,
      timeoutMs: 20,
      confirmHuman: async () => true,
    });
    const pause = run.events.indexOf('profile_pause');
    expect(run.events[pause - 1]).toBe('tab_screenshot');
    expect(report.results[0]).toMatchObject({
      status: expired ? 'INCONCLUSIVE' : 'PASS',
      outcome: expired ? 'incomplete' : 'human-assisted',
      warnings: ['Handoff screenshot: Image unavailable.'],
    });
  },
);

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

test('interrupting pending human confirmation ends the run without resuming', async () => {
  const run = challengeRun();
  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const running = runPublicSites({
    ...run.options,
    signal: abort.signal,
    confirmHuman: async (_site, _prompt, signal) => {
      entered.resolve();
      return new Promise<boolean>((resolve) => {
        signal!.addEventListener('abort', () => resolve(false), { once: true });
      });
    },
  });
  await entered.promise;
  expect(run.events.at(-1)).toBe('profile_pause');
  abort.abort('SIGINT');
  const report = await running;
  expect(report.results[0]).toMatchObject({
    status: 'INCONCLUSIVE',
    reason: expect.stringContaining(
      'The run ended before authentication was confirmed.',
    ),
  });
  expect(run.events).not.toContain('profile_resume');
  expect(report).toMatchObject({ interrupted: 'SIGINT', stopped: true });
});

test('handoff retains only the evidence captured before the pause', async () => {
  const run = challengeRun();
  const result = (
    await runPublicSites({
      ...run.options,
      confirmHuman: async () => true,
    })
  ).results[0]!;
  expect(result).toMatchObject({
    evidenceWithheld: true,
    outcome: 'human-assisted',
  });
  expect(
    run.calls
      .filter(({ name }) => name === 'tab_snapshot')
      .map(({ args }) => args.includeScreenshot),
  ).toEqual([true, false]);
  expect(readFileSync(result.snapshot!, 'utf8')).toContain(
    verifyPrompt.split('"')[1]!,
  );
});

test('an unmarked directory is rejected before connecting', async () => {
  const run = mock();
  mkdirSync(run.options.outputDir);
  await expect(
    runPublicSites({ ...run.options, home: run.options.outputDir }),
  ).rejects.toThrow('unowned service directory');
  expect(run.events).toEqual([]);
});

test.each(['--help', '-h'])('CLI accepts %s', (flag) => {
  expect(parsePublicArgs([flag])).toEqual({ help: true });
});

test.each(SITES.map(({ id }) => id))('CLI accepts the %s site', (id) => {
  expect(parsePublicArgs(['--', '--site', id])).toEqual({
    help: false,
    site: id,
  });
});

test.each(['unknown', '--help'])('CLI rejects the unknown site %s', (id) => {
  expect(() => parsePublicArgs(['--site', id])).toThrow(
    'Unknown public site ID.',
  );
});

test.each(
  [
    ['--profile', 'test'],
    ['--site=pixelscan'],
    ['--site'],
    ['--help', '--site', 'pixelscan'],
  ].map((flags) => [flags.join(' '), flags] as const),
)('CLI rejects %s', (_, flags) => {
  expect(() => parsePublicArgs(flags)).toThrow(
    'Existing profiles are not supported.',
  );
});
