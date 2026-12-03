import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  assessSite,
  PIXELSCAN_DOM_READ,
  TURNSTILE_DOM_READ,
} from '../../benchmarks/public-site-verdicts.ts';
import {
  parsePublicArgs,
  PUBLIC_SITES,
  type PublicConnection,
  type PublicReport,
  publicRunPassed,
  runPublicSites,
  type ToolReply,
} from '../../benchmarks/public-sites.ts';
import { createTestHome } from '../helpers/test-home.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});
function outputDir() {
  const directory = mkdtempSync(join(tmpdir(), 'stelz-public-sites-'));
  directories.push(directory);
  return directory;
}
const png = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+afooAAAAASUVORK5CYII=',
};
const reply = (value: unknown, image = true): ToolReply => ({
  content: [
    { type: 'text', text: JSON.stringify(value) },
    ...(image ? [png] : []),
  ],
});
const failure = (text: string): ToolReply => ({
  isError: true,
  content: [{ type: 'text', text }],
});
const id = (number: number) =>
  '00000000-0000-4000-8000-' + String(number).padStart(12, '0');
const flightHeading =
  '- heading "Web Scraping Prevention Test" [level=1]\n- heading "Search for today\'s flights" [level=2]\n- button "Search" [e21]\n';
const flightCards =
  '- text: Departure November 3, 2026 United SFO San Francisco 11:05 AM JFK New York 06:20 PM Arrival November 8, 2026 Price per adult $ 289 Total $ 598\n- heading "Learn more" [level=3]';
const clearSignals = [
  'Incognito Mode',
  'Bot',
  'VPN',
  'Browser Tampering',
  'Developer Tools',
  'Virtual Machine',
  'Privacy Settings',
  'IP Blocklist',
  'Proxy Detection',
  'High-Activity Device',
  'Rare Device',
];
const rebrowserChecks = [
  'navigatorWebdriver',
  'viewport',
  'pwInitScripts',
  'platformMismatch',
  'mobileEmulation',
  'bypassCsp',
  'popupBlocking',
  'nativeTampering',
  'workerConsistency',
];
const recaptchaLog = String.raw`- list:
  - listitem [e3]: reCAPTCHA script loading
  - listitem [e5]: "Received token from reCAPTCHA service, sending to our backend with: fetch('/recaptcha-v3-verify.php?action=examples%2Fv3scores&token=${'synthetic-fixture-token-'.repeat(9)}')"
  - listitem [e6]: "Received response from our backend: { \"success\": true, \"hostname\": \"demo.invalid\", \"challenge_ts\": \"2026-01-01T00:00:00Z\", \"apk_package_name\": \"\", \"score\": 0.9, \"action\": \"examples/v3scores\", \"error-codes\": [] }"`;

const twoCaptchaCheck =
  '- main:\n  - heading "reCAPTCHA v3 demo" [level=1]\n  - button "Check" [e20]';
const twoCaptchaResult = String.raw`- main:
  - paragraph: Captcha is passed successfully!
  - code: "{ \"success\": true, \"score\": 0, \"action\": \"demo_action\" }"
  - button "Reset" [e20]`;
const demoDiff =
  '# Diff from your last snapshot. + is a new or changed line, - is a removed line. Note that refs on unchanged lines may have shifted; target by role and name.\n - main:\n-  - button "Check"\n' +
  twoCaptchaResult.replace(/^- main:\n/, '').replace(/^/gm, '+');
const demoAction = (body = demoDiff): ToolReply => ({
  content: [
    {
      type: 'text',
      text: `{"ok":true,"url":"${PUBLIC_SITES[5]!.url}","refsAvailable":true}
{"url":"${PUBLIC_SITES[5]!.url}","refsCount":3,"truncated":false,"viewId":"v9"}
${body}`,
    },
  ],
});

const turnstileHeadings =
  '- heading "Cloudflare turnstile demo" [level=1]\n- heading "Non-interactive challenge" [level=2]';
const turnstileReply = (issued: boolean) =>
  reply({ ok: true, result: { fields: 1, issued } }, false);

const pixelscan = PUBLIC_SITES[2]!;
const pixelscanSnapshot =
  '- heading "Fingerprint Scan" [level=1]\n- button "Restart" [e57]';
const pixelscanResult = {
  headline: 'Your Browser Fingerprint is consistent',
  cards: Object.entries({
    Browser: 'Firefox on Mac OS',
    Location: 'Exampleland / Sample City',
    Proxy: 'No proxy detected',
    Fingerprint: 'No masking detected',
    'Bot check': 'No automated behavior detected',
  }).map(([label, value]) => ({ label, value, failed: false })),
};
const pixelscanReply = (result = pixelscanResult) =>
  reply({ ok: true, result }, false);
const pixelscanScanning = {
  ...pixelscanResult,
  headline: 'Your Browser Fingerprint is scanning…',
  cards: pixelscanResult.cards.map((card) => {
    if (card.label === 'Fingerprint') {
      return { ...card, failed: true };
    }
    return card.label === 'Bot check'
      ? { ...card, value: 'Collecting Data…' }
      : card;
  }),
};

const snapshots = [
  [
    '- heading "Fingerprint Playground" [level=1]',
    '- heading "SMART SIGNALS" [level=3]',
    '- table:',
    ...clearSignals.map(
      (name) =>
        '  - row "' +
        name +
        ' Not detected":\n    - cell "' +
        name +
        '":\n    - cell "Not detected"',
    ),
    '- heading "MOBILE SMART SIGNALS" [level=3]',
  ].join('\n'),
  flightHeading + flightCards,
  pixelscanSnapshot,
  [
    '- heading "🕵️ rebrowser-bot-detector" [level=1]',
    '- text: These tests are designed for Chromium based browsers only.',
    '- table:',
    '  - row "Test name Time since load Notes"',
    '- heading "JSON" [level=3]',
    // popupBlocking is a native advisory, so the report must show a warning.
    '- textbox [e1]: ' +
      JSON.stringify(
        JSON.stringify(
          rebrowserChecks.map((type) => ({
            type,
            rating: type === 'popupBlocking' ? 0.5 : -1,
            note: 'No detection.',
          })),
        ),
      ),
  ].join('\n'),
  recaptchaLog,
  twoCaptchaCheck,
  turnstileHeadings,
];
type Call = { name: string; args: Record<string, unknown>; timeout?: number };
type State = {
  profileId: string;
  instanceId: string;
  phase: string;
  controllerHeld: boolean;
  closed: boolean;
  humanDone: boolean;
  opened: string[];
  calls: Call[];
  stops: Array<{ profile: string; home: string }>;
  events: string[];
};
type Override = (
  call: Call,
  state: State,
) => ToolReply | undefined | Promise<ToolReply | undefined>;
type Mock = ReturnType<typeof mockConnection>;
const verdicts = PUBLIC_SITES.map(() => 'PASS' as const);
const tabsAfterRun = [
  id(900),
  ...PUBLIC_SITES.map((_, index) => id(index + 1)),
];
function mockConnection(override?: Override) {
  const state: State = {
    profileId: 'test',
    instanceId: 'original-browser',
    phase: 'ready',
    controllerHeld: false,
    closed: false,
    humanDone: false,
    opened: [],
    calls: [],
    stops: [],
    events: [],
  };
  const connection: PublicConnection = {
    async call(name, args, timeout) {
      const call = { name, args, timeout };
      state.calls.push(call);
      state.events.push(name);
      const replaced = await override?.(call, state);
      if (replaced) {
        return replaced;
      }
      if (name === 'profile_status') {
        return reply({
          profileId: state.profileId,
          phase: state.phase,
          instanceId: state.instanceId,
          verificationRequired: false,
        });
      }
      if (name === 'profile_acquire') {
        state.controllerHeld = true;
        return reply({ acquired: true, controlHandle: 'test-control-handle' });
      }
      if (name === 'profile_release') {
        state.controllerHeld = false;
        return reply({ released: true });
      }
      if (name === 'profile_pause') {
        state.phase = 'paused';
        return reply({ paused: true });
      }
      if (name === 'profile_resume') {
        state.phase = 'ready';
        return reply({ resumed: true });
      }
      if (name === 'tab_list') {
        return reply({
          tabs: [id(900), ...state.opened].map((tabId) => ({ tabId })),
        });
      }
      if (name === 'tab_create') {
        const tabId = id(state.opened.length + 1);
        state.opened.push(tabId);
        return reply({ tabId });
      }
      if (name === 'tab_click' && args.tabId === id(6)) {
        return demoAction();
      }
      if (name === 'tab_click' || name === 'tab_wait') {
        return reply({ ok: true });
      }
      if (name === 'tab_snapshot') {
        const index = state.opened.indexOf(String(args.tabId));
        const demoClicked = state.calls.some(
          (call) => call.name === 'tab_click' && call.args.tabId === id(6),
        );
        const snapshot =
          index === 5 && demoClicked ? twoCaptchaResult : snapshots[index];
        return reply({
          url: PUBLIC_SITES[index]!.url,
          snapshot,
          hasMore: false,
        });
      }
      if (name === 'tab_screenshot') {
        return { content: [png] };
      }
      if (name === 'tab_evaluate') {
        return args.expression === TURNSTILE_DOM_READ
          ? turnstileReply(true)
          : pixelscanReply();
      }
      throw Error('Unexpected tool: ' + name);
    },
    async close() {
      state.events.push('disconnect');
      state.closed = true;
    },
  };
  return { connection, state };
}
function run(
  mock: Mock,
  options: Partial<Parameters<typeof runPublicSites>[0]> = {},
) {
  let clock = 0;
  const { stop, ...rest } = options;
  const output = options.outputDir ?? outputDir(),
    home = options.home ?? createTestHome('service', output);
  return runPublicSites({
    profile: 'test',
    home,
    networkMode: 'direct',
    outputDir: output,
    connect: async () => mock.connection,
    log: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 2,
    pollMs: 1,
    ...rest,
    stop: async (profile, home) => {
      mock.state.stops.push({ profile, home });
      mock.state.events.push('stop');
      if (stop) {
        await stop(profile, home);
      } else {
        mock.state.phase = 'stopped';
      }
      if (mock.state.phase === 'stopped') {
        mock.state.controllerHeld = false;
      }
    },
  });
}
const called = (mock: Mock, name: string) =>
  mock.state.calls.some((call) => call.name === name);
const siteSnapshotCalls = (mock: Mock, tab: string) =>
  mock.state.calls.filter(
    (call) => call.name === 'tab_snapshot' && call.args.tabId === tab,
  );
function savedReport(directory: string): PublicReport {
  return JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8'));
}
// The explicit stop ran once with the controller retained, so no release RPC was sent, and the connection closed.
function expectShutdown(mock: Mock, report: PublicReport) {
  expect(report.stopped).toBe(true);
  expect(report.released).toBe(true);
  expect(report.finalInstanceId).toBe('original-browser');
  expect(mock.state.stops).toHaveLength(1);
  expect(mock.state.phase).toBe('stopped');
  expect(called(mock, 'profile_release')).toBe(false);
  expect(mock.state.closed).toBe(true);
}
// Stop did not confirm, so cleanup fell back to one release RPC and never claimed shutdown.
function expectFallbackRelease(mock: Mock, report: PublicReport) {
  expect(report.stopped).toBe(false);
  expect(report.errors.some((error) => error.startsWith('Stop: '))).toBe(true);
  expect(
    mock.state.calls.filter((call) => call.name === 'profile_release'),
  ).toHaveLength(1);
  expect(mock.state.events.slice(-2)).toEqual([
    'profile_release',
    'disconnect',
  ]);
  expect(report.released).toBe(true);
  expect(mock.state.closed).toBe(true);
  expect(savedReport(report.outputDir)).toEqual(report);
  expect(publicRunPassed(report)).toBe(false);
}
const pending = () => {
  let done!: () => void;
  const promise = new Promise<void>((resolve) => {
    done = resolve;
  });
  return { promise, done };
};

test('a full run uses one controller, saves private evidence before stopping the selected profile, and reports every site', async () => {
  const directory = outputDir(),
    home = createTestHome('service-home', directory) + '/nested/..',
    mock = mockConnection();
  const browserBuild = {
    version: '152.0',
    build: 'test.1',
    release: 'test-release',
    executableSha256: 'a'.repeat(64),
  };
  const scriptsOptIn =
    'The dedicated profile enables scripts for read-only Pixelscan and Turnstile DOM checks.';
  mock.state.profileId = 'selected-profile';
  const report = await run(mock, {
    profile: 'selected-profile',
    home,
    outputDir: directory,
    launch: async (environment, markStart, includesDomRead) => {
      expect(includesDomRead).toBe(true);
      environment.browserBuild = browserBuild;
      environment.scriptsOptIn = scriptsOptIn;
      markStart();
      return mock.state.instanceId;
    },
    connect: async () => {
      expect(savedReport(directory)).toMatchObject({
        profile: 'selected-profile',
        stopped: false,
        released: false,
      });
      return mock.connection;
    },
    stop: async (profile, serviceHome) => {
      expect({ profile, serviceHome }).toEqual({
        profile: 'selected-profile',
        serviceHome: resolve(home),
      });
      expect(mock.state.controllerHeld).toBe(true);
      expect(mock.state.closed).toBe(false);
      expect(mock.state.calls.at(-1)!.name).toBe('profile_status');
      const saved = savedReport(directory);
      expect(saved).toMatchObject({
        schemaVersion: 2,
        environment: {
          os: platform(),
          osRelease: release(),
          browserBuild,
          networkMode: 'direct',
          profileSetup: 'persistent native',
          scriptsOptIn,
        },
        stopped: false,
        released: false,
        initialInstanceId: 'original-browser',
        initialTabIds: [id(900)],
        finalTabIds: tabsAfterRun,
      });
      expect(saved.results.map((site) => site.status)).toEqual(verdicts);
      expect(saved.results.map((site) => site.outcome)).toEqual(
        PUBLIC_SITES.map(() => 'auto'),
      );
      expect(
        saved.results
          .slice(4)
          .map(({ score, tokenIssued }) => [score, tokenIssued]),
      ).toEqual([
        [0.9, true],
        [0, false],
        [undefined, true],
      ]);
      expect(JSON.stringify(saved)).not.toContain('synthetic-fixture-token');
      expect(JSON.stringify(saved)).not.toContain('Exampleland / Sample City');
      for (const site of saved.results) {
        expect(readFileSync(site.screenshot!).subarray(0, 8)).toEqual(
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        );
        expect(statSync(site.screenshot!).mode & 0o777).toBe(0o600);
        expect(
          JSON.parse(readFileSync(site.snapshot!, 'utf8')).pages,
        ).toHaveLength(1);
      }
      expect(await Bun.file(saved.results[5]!.snapshot!).json()).toMatchObject({
        pages: [{ snapshot: demoDiff }],
      });
      const markdown = readFileSync(join(directory, 'report.md'), 'utf8');
      for (const [key, value] of Object.entries(browserBuild)) {
        expect(markdown).toContain(`  - ${key}: ${value}`);
      }
      expect(markdown).not.toContain('synthetic-fixture-token');
      expect(markdown).toContain('- Score: 0.9\n\n- Token issued: true');
      expect(markdown).toContain('- Score: 0\n\n- Token issued: false');
      expect(markdown).toContain(saved.results[5]!.reason);
      expect(markdown).toContain('[PNG](./pixelscan.png)');
      expect(markdown).toContain('- scriptsOptIn: ' + scriptsOptIn);
      expect(markdown).toContain('- Pixelscan clear cards: Browser, Location');
      expect(markdown).toContain('- Pixelscan failed cards: None');
      expect(markdown).toContain('[Snapshot](./2captcha-demo.snapshot.json)');
      for (const file of ['report.json', 'report.md']) {
        expect(statSync(join(directory, file)).mode & 0o777).toBe(0o600);
      }
      expect(markdown).toContain('Warning: popupBlocking');
      expect(markdown).toContain(saved.limitation);
      mock.state.phase = 'stopped';
    },
  });
  expectShutdown(mock, report);
  expect(publicRunPassed(report)).toBe(true);
  expect(publicRunPassed({ ...report, stopped: false })).toBe(false);
  expect(report.errors).toEqual([]);
  expect(report.results[3]!.reason).toContain('Partial coverage');
  expect(mock.state.stops).toEqual([
    { profile: 'selected-profile', home: resolve(home) },
  ]);
  expect(mock.state.calls.slice(0, 3).map((call) => call.name)).toEqual([
    'profile_status',
    'profile_acquire',
    'tab_list',
  ]);
  expect(mock.state.events.slice(-4)).toEqual([
    'profile_status',
    'stop',
    'profile_status',
    'disconnect',
  ]);
  expect(mock.state.events.lastIndexOf('tab_list')).toBeLessThan(
    mock.state.events.indexOf('stop'),
  );
  expect(
    mock.state.calls
      .filter((call) => call.name === 'tab_create')
      .map((call) => call.args),
  ).toEqual(PUBLIC_SITES.map((site) => ({ url: site.url })));
  expect(
    mock.state.calls.every(
      (call) => !/close_tab|stop|start|recheck|scroll/.test(call.name),
    ),
  ).toBe(true);
  const evaluations = mock.state.calls.filter(
    ({ name }) => name === 'tab_evaluate',
  );
  expect(evaluations).toMatchObject([
    {
      args: {
        tabId: id(3),
        expression: PIXELSCAN_DOM_READ,
        timeoutMs: 1_000,
      },
      timeout: 2,
    },
    {
      args: {
        tabId: id(7),
        expression: TURNSTILE_DOM_READ,
        timeoutMs: 1_000,
      },
      timeout: 2,
    },
  ]);
  expect(
    mock.state.calls[mock.state.calls.indexOf(evaluations[0]!) - 1],
  ).toMatchObject({
    name: 'tab_snapshot',
    args: { tabId: id(3) },
  });
  // The flight screenshot follows native scrolling to an observed test-area control.
  const click = mock.state.calls.findIndex((call) => call.name === 'tab_click');
  expect(mock.state.calls[click - 1]!.name).toBe('tab_snapshot');
  expect(mock.state.calls[click]!.args).toEqual({ tabId: id(2), ref: 'e21' });
  expect(mock.state.calls[click + 1]!.name).toBe('tab_snapshot');
  expect(report.results[1]!.screenshotFramed).toBe(true);
  const demoCalls = mock.state.calls.filter(({ args }) => args.tabId === id(6));
  expect(demoCalls.map(({ name }) => name)).toEqual([
    'tab_snapshot',
    'tab_click',
    'tab_screenshot',
  ]);
  expect(demoCalls[1]!.args.target).toEqual({ role: 'button', name: 'Check' });
  expect(savedReport(directory)).toEqual(report);
});

test('Pixelscan polls one DOM query on the expected page and sleeps when Restart matches', async () => {
  let clock = 0;
  let snapshots = 0;
  let reads = 0;
  const output = outputDir();
  const mock = mockConnection(({ name, args }) => {
    if (name === 'tab_snapshot') {
      snapshots++;
      return reply({
        url:
          snapshots === 1 ? 'https://example.invalid/redirect' : pixelscan.url,
        snapshot: pixelscanSnapshot,
      });
    }
    if (name === 'tab_wait') {
      expect(args.target).toEqual({ role: 'button', name: 'Restart' });
      return reply({ found: true }, false);
    }
    if (name === 'tab_evaluate') {
      reads++;
      expect(snapshots).toBe(reads + 1);
      expect(clock).toBe(reads);
      expect(args.expression).toBe(PIXELSCAN_DOM_READ);
      return pixelscanReply(reads === 1 ? pixelscanScanning : pixelscanResult);
    }
  });
  const report = await run(mock, {
    site: pixelscan.id,
    outputDir: output,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 3,
  });
  expect(reads).toBe(2);
  expect(mock.state.events.filter((name) => name === 'tab_wait')).toHaveLength(
    1,
  );
  expect(report.results).toMatchObject([
    { id: pixelscan.id, status: 'PASS', details: { failedCards: 'None' } },
  ]);
  expect(publicRunPassed(report, pixelscan.id)).toBe(true);
  expect(publicRunPassed(report)).toBe(false);
  expect(readFileSync(report.results[0]!.snapshot!, 'utf8')).toContain(
    'Restart',
  );
});

test('an MCP timeout at the site deadline keeps the last Pixelscan observation', async () => {
  let clock = 0;
  const timeoutError = 'MCP error -32001: Request timed out';
  const mock = mockConnection(({ name, timeout }) => {
    if (name === 'tab_snapshot') {
      return reply({ url: pixelscan.url, snapshot: pixelscanSnapshot });
    }
    if (name === 'tab_evaluate') {
      if (clock > 0) {
        clock += timeout!;
        throw Error(timeoutError);
      }
      return pixelscanReply(pixelscanScanning);
    }
  });
  const report = await run(mock, {
    site: pixelscan.id,
    timeoutMs: undefined,
    pollMs: 60_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  expect(
    mock.state.calls
      .filter(({ name }) => name === 'tab_evaluate')
      .map(({ timeout }) => timeout),
  ).toEqual([120_000, 60_000]);
  expect(report.results).toMatchObject([
    {
      status: 'INCONCLUSIVE',
      outcome: 'incomplete',
      reason:
        'Deadline 120 s reached. Pixelscan scan unfinished (Bot check collecting); clear: Browser, Location, Proxy; Fingerprint advisory.',
      details: {
        clearCards: 'Browser, Location, Proxy',
        failedCards: 'Fingerprint',
        pendingCards: 'Bot check',
      },
      warnings: ['Fingerprint: Masking detected'],
      errors: [timeoutError],
      snapshot: expect.any(String),
      screenshot: expect.any(String),
    },
  ]);
});

test.each([
  {
    response: reply(
      {
        ok: true,
        result: {
          ...pixelscanResult,
          cards: [{ ...pixelscanResult.cards[0], failed: 'false' }],
        },
      },
      false,
    ),
    diagnostic: 'invalid Pixelscan DOM result',
  },
  {
    response: failure('Evaluate timed out.'),
    diagnostic: 'Evaluate timed out.',
  },
])(
  'a failed or invalid Pixelscan read is inconclusive without retry ($diagnostic)',
  async ({ response, diagnostic }) => {
    const mock = mockConnection(({ name }) => {
      if (name === 'tab_snapshot') {
        return reply({ url: pixelscan.url, snapshot: pixelscanSnapshot });
      }
      if (name === 'tab_evaluate') {
        return response;
      }
    });
    const report = await run(mock, { site: pixelscan.id });
    expect(
      mock.state.events.filter((name) => name === 'tab_evaluate'),
    ).toHaveLength(1);
    const site = savedReport(report.outputDir).results[0]!;
    expect(site).toMatchObject({
      status: 'INCONCLUSIVE',
      errors: [expect.stringContaining(diagnostic)],
      snapshot: expect.any(String),
      screenshot: expect.any(String),
    });
    expect(site.details.failedCards).toBeUndefined();
  },
);

test('2Captcha waits for a delayed result after an unchanged action diff', async () => {
  const mock = mockConnection(({ name, args }) => {
    if (name === 'tab_click' && args.tabId === id(6)) {
      return demoAction('# No change since your last snapshot.');
    }
  });
  const site = (await run(mock)).results[5]!;
  expect(site.score).toBe(0);
  const calls = mock.state.calls.filter(({ args }) => args.tabId === id(6));
  expect(calls.map(({ name }) => name)).toEqual([
    'tab_snapshot',
    'tab_click',
    'tab_wait',
    'tab_snapshot',
  ]);
  expect(calls[2]!.args.contains).toBe('Captcha is passed successfully!');
});

test('report write failures cannot skip shutdown or disconnect', async () => {
  const directory = outputDir(),
    blockedWrite = join(directory, 'report.tmp.json');
  let blocked = false;
  const mock = mockConnection(({ name }) => {
    if (name === 'tab_snapshot' && !blocked) {
      mkdirSync(blockedWrite);
      blocked = true;
    }
    return undefined;
  });
  const report = await run(mock, { outputDir: directory });
  expect(statSync(blockedWrite).isDirectory()).toBe(true);
  const reportErrors = report.errors.filter((error) =>
    error.startsWith('Report: '),
  );
  expect(reportErrors).toHaveLength(2);
  expect(reportErrors.every((error) => error.includes(blockedWrite))).toBe(
    true,
  );
  expectShutdown(mock, report);
  expect(mock.state.events.slice(-4)).toEqual([
    'profile_status',
    'stop',
    'profile_status',
    'disconnect',
  ]);
});

test.each([
  [
    'a failed test-area activation',
    'tab_click',
    'Test-area activation failed.',
  ],
  ['an unavailable site', 'tab_snapshot', 'Site unavailable.'],
] as const)(
  '%s is reported as an error and the other sites still run',
  async (_label, tool, text) => {
    const mock = mockConnection(({ name, args }) =>
      name === tool && args.tabId === id(2) ? failure(text) : undefined,
    );
    const report = await run(mock);
    expect(report.results.map((site) => site.status)).toEqual(
      verdicts.map((verdict, index) => (index === 1 ? 'ERROR' : verdict)),
    );
    expect(report.results[1]!.errors).toContain(text);
    expect(report.results[1]!.screenshotFramed).not.toBe(true);
    expect(mock.state.opened).toHaveLength(PUBLIC_SITES.length);
    expectShutdown(mock, report);
  },
);

test.each([
  ['a stopped profile', () => undefined, 'stopped'],
  [
    'a controller conflict',
    ({ name }: Call) =>
      name === 'profile_acquire'
        ? failure('Profile has an active controller.')
        : undefined,
    'ready',
  ],
  [
    'an unacknowledged acquisition',
    ({ name }: Call) =>
      name === 'profile_acquire' ? reply({ acquired: false }) : undefined,
    'ready',
  ],
  [
    'a missing instance',
    ({ name }: Call) =>
      name === 'profile_status'
        ? reply({ profileId: 'test', phase: 'ready' })
        : undefined,
    'ready',
  ],
] as const)(
  '%s at entry cannot create tabs, stop a browser, or release another controller',
  async (_label, override, phase) => {
    const mock = mockConnection(override);
    mock.state.phase = phase;
    const report = await run(mock);
    expect(publicRunPassed(report)).toBe(false);
    expect(report.stopped).toBe(false);
    expect(report.released).toBe(false);
    expect(report.errors.length).toBeGreaterThan(0);
    expect(mock.state.opened).toHaveLength(0);
    expect(mock.state.stops).toHaveLength(0);
    expect(called(mock, 'profile_release')).toBe(false);
    expect(mock.state.closed).toBe(true);
  },
);

test('a failed connection cannot stop or release a profile', async () => {
  const mock = mockConnection(),
    report = await run(mock, {
      connect: async () => {
        throw Error('MCP connection failed.');
      },
    });
  expect(report.errors).toContain('MCP connection failed.');
  expect(report.stopped).toBe(false);
  expect(report.released).toBe(false);
  expect(mock.state.calls).toHaveLength(0);
  expect(mock.state.stops).toHaveLength(0);
  expect(publicRunPassed(report)).toBe(false);
});

test.each(['stopped', 'failed', 'replacement'] as const)(
  'reports shutdown after an unsuccessful launch or connection: %s',
  async (shutdown) => {
    const mock = mockConnection();
    mock.state.phase = 'starting';
    const report = await run(mock, {
      launch: async (_environment, markStart) => {
        markStart();
        if (shutdown === 'replacement') {
          return 'original-browser';
        }
        throw Error('Start returned no lifetime ID.');
      },
      connect: async () => {
        throw Error('Connection failed.');
      },
      status: async (profileId) => ({
        profileId,
        phase: mock.state.phase,
        instanceId: 'replacement-browser',
      }),
      stop: async () => {
        if (shutdown === 'failed') {
          throw Error('Stop fixture failed.');
        }
        mock.state.phase = 'stopped';
      },
    });
    const errors =
      shutdown === 'replacement'
        ? ['Connection failed.', expect.stringContaining('Stop: The original')]
        : ['Launch: Start returned no lifetime ID.'];
    if (shutdown === 'failed') {
      errors.push('Stop: Stop fixture failed.');
    }
    expect(report.errors).toEqual(errors);
    expect(report.stopped).toBe(shutdown === 'stopped');
    expect(mock.state.stops).toHaveLength(shutdown === 'replacement' ? 0 : 1);
    expect(savedReport(report.outputDir)).toEqual(report);
  },
);

test.each([
  [
    'an unavailable tab inventory',
    () =>
      ({ name }: Call) =>
        name === 'tab_list' ? failure('Tab inventory unavailable.') : undefined,
    'Tab inventory unavailable.',
  ],
  [
    'a disappeared original tab',
    () => {
      let listings = 0;
      return ({ name }: Call, state: State) =>
        name === 'tab_list' && ++listings > 1
          ? reply({ tabs: state.opened.map((tabId) => ({ tabId })) })
          : undefined;
    },
    'tab disappeared',
  ],
] as const)(
  'an acquired profile is still stopped after %s',
  async (_label, makeOverride, error) => {
    const mock = mockConnection(makeOverride());
    const report = await run(mock);
    expect(report.errors.join(' ')).toContain(error);
    expect(mock.state.events.lastIndexOf('tab_list')).toBeLessThan(
      mock.state.events.indexOf('stop'),
    );
    expectShutdown(mock, report);
  },
);

test.each(['changed profile', 'changed instance', 'missing instance'] as const)(
  'cleanup refuses to stop an acquired browser with a %s',
  async (condition) => {
    const mock = mockConnection(({ name }, state) => {
      if (name === 'tab_list') {
        if (condition === 'changed profile') {
          state.profileId = 'other-profile';
        }
        if (condition === 'changed instance') {
          state.instanceId = 'replacement-browser';
        }
      }
      if (
        condition === 'missing instance' &&
        name === 'profile_status' &&
        called(mock, 'tab_list')
      ) {
        return reply({ profileId: 'test', phase: state.phase });
      }
    });
    const report = await run(mock);
    expect(report.stopped).toBe(false);
    expect(report.errors.some((error) => error.startsWith('Stop: '))).toBe(
      true,
    );
    expect(mock.state.stops).toHaveLength(0);
    expect(mock.state.opened).toHaveLength(0);
    expect(mock.state.closed).toBe(true);
    expect(publicRunPassed(report)).toBe(false);
  },
);

test.each(['blocked', 'verification_failed'])(
  'a %s service stops new browser actions and is shut down',
  async (phase) => {
    const mock = mockConnection(({ name }, state) => {
      if (name === 'tab_snapshot') {
        state.phase = phase;
        return failure('Service action deadline exceeded.');
      }
    });
    const report = await run(mock);
    expect(report.results.map((site) => site.status)).toEqual([
      'ERROR',
      ...PUBLIC_SITES.slice(1).map(() => 'INCONCLUSIVE' as const),
    ]);
    expect(mock.state.opened).toHaveLength(1);
    const failureIndex = mock.state.calls.findIndex(
      (call) => call.name === 'tab_snapshot',
    );
    expect(
      mock.state.calls
        .slice(failureIndex + 1)
        .every((call) => call.name.startsWith('profile_')),
    ).toBe(true);
    expectShutdown(mock, report);
  },
);

test('a failed status request after an action failure prevents screenshot fallbacks and falls back to release', async () => {
  let actionFailed = false;
  const mock = mockConnection(({ name }) => {
    if (name === 'tab_snapshot') {
      actionFailed = true;
      return failure('Action failed.');
    }
    if (name === 'profile_status' && actionFailed) {
      throw Error('Status is unreachable.');
    }
  });
  const report = await run(mock);
  expect(called(mock, 'tab_screenshot')).toBe(false);
  expect(mock.state.opened).toHaveLength(1);
  expect(report.results[0]!.status).toBe('ERROR');
  expect(report.errors.join(' ')).toContain('Status is unreachable');
  expect(mock.state.stops).toHaveLength(0);
  expectFallbackRelease(mock, report);
});

test('an already stopped acquired lifetime is confirmed without another stop or release', async () => {
  const mock = mockConnection(({ name }, state) => {
    if (name === 'tab_snapshot') {
      state.phase = 'stopped';
      state.controllerHeld = false;
      return failure('The browser window was closed.');
    }
  });
  const report = await run(mock);
  expect(report.stopped).toBe(true);
  expect(report.released).toBe(true);
  expect(report.finalInstanceId).toBe('original-browser');
  expect(mock.state.stops).toHaveLength(0);
  expect(called(mock, 'profile_release')).toBe(false);
  expect(publicRunPassed(report)).toBe(false);
});

test('late MCP responses are awaited but cannot pass the site deadline', async () => {
  let clock = 0;
  const mock = mockConnection(({ name, args }) => {
    if (name === 'tab_snapshot' && args.tabId === id(1)) {
      clock += 10;
    }
    return undefined;
  });
  const report = await run(mock, { now: () => clock, timeoutMs: 5 });
  expect(report.results[0]).toMatchObject({
    status: 'INCONCLUSIVE',
    observedVerdict: 'PASS',
  });
  expect(report.results[0]!.reason).toBe(
    'Deadline 0.005 s reached. ' +
      assessSite(PUBLIC_SITES[0]!.id, snapshots[0]!).reason,
  );
});

test('a Turnstile-only run opts into DOM reads and polls on the normal interval', async () => {
  let clock = 0;
  const turnstile = PUBLIC_SITES[6]!;
  const mock = mockConnection(({ name, args }) => {
    if (name === 'tab_snapshot') {
      return reply({ url: turnstile.url, snapshot: turnstileHeadings });
    }
    if (name === 'tab_evaluate') {
      expect(args.expression).toBe(TURNSTILE_DOM_READ);
      return turnstileReply(clock === 1);
    }
  });
  const report = await run(mock, {
    site: turnstile.id,
    launch: async (_environment, markStart, includesDomRead) => {
      expect(includesDomRead).toBe(true);
      markStart();
      return mock.state.instanceId;
    },
    now: () => clock,
    sleep: async (ms) => {
      mock.state.events.push('sleep');
      clock += ms;
    },
  });
  const firstSnapshot = mock.state.events.indexOf('tab_snapshot');
  expect(mock.state.events.slice(firstSnapshot, firstSnapshot + 5)).toEqual([
    'tab_snapshot',
    'tab_evaluate',
    'sleep',
    'tab_snapshot',
    'tab_evaluate',
  ]);
  expect(called(mock, 'tab_wait')).toBe(false);
  expect(savedReport(report.outputDir).results[0]).toMatchObject({
    status: 'PASS',
    tokenIssued: true,
  });
});

test('tab creation time counts toward the site deadline and request timeouts explain absent evidence', async () => {
  let clock = 0;
  const mock = mockConnection(({ name, timeout }) => {
    if (name === 'profile_status' && timeout !== undefined) {
      expect(timeout).toBe(5);
      clock += 1;
    }
    if (name === 'tab_create') {
      clock += timeout ?? 10;
      if (timeout !== undefined) {
        expect(timeout).toBe(4);
        throw Error('Request timed out.');
      }
    }
    return undefined;
  });
  const report = await run(mock, { now: () => clock, timeoutMs: 5 });
  expect(report.results.every((site) => site.status === 'INCONCLUSIVE')).toBe(
    true,
  );
  expect(called(mock, 'tab_snapshot')).toBe(false);
  const { results } = savedReport(report.outputDir);
  for (const result of results) {
    expect(result.reason).toBe(
      'Deadline 0.005 s reached. No page observation.',
    );
    expect(result.errors).toEqual(['Request timed out.']);
    expect(result.snapshot).toBeUndefined();
  }
  expectShutdown(mock, report);
});

test('pagination joins the windows of one view before assessing a complete result', async () => {
  const mock = mockConnection(({ name, args }) => {
    if (name !== 'tab_snapshot' || args.tabId !== id(2)) {
      return;
    }
    // A window ends at a line break, and nextOffset skips the break.
    return reply({
      url: PUBLIC_SITES[1]!.url,
      snapshot: args.offset ? flightCards : flightHeading.slice(0, -1),
      viewId: 'v1',
      nextOffset: args.offset ? null : flightHeading.length,
    });
  });
  const report = await run(mock);
  expect(report.results[1]!.status).toBe('PASS');
  const calls = siteSnapshotCalls(mock, id(2));
  expect(calls.map((call) => call.args.offset)).toEqual([
    undefined,
    flightHeading.length,
    undefined,
    flightHeading.length,
  ]);
  // The first window asks for the screenshot and the whole page. A later window pages that view and asks for nothing else.
  expect(calls[0]!.args).toEqual({
    tabId: id(2),
    maxChars: 80_000,
    collapse: false,
    includeScreenshot: true,
  });
  expect(calls[1]!.args).toEqual({
    tabId: id(2),
    maxChars: 80_000,
    offset: flightHeading.length,
    viewId: 'v1',
  });
  expect(
    JSON.parse(readFileSync(report.results[1]!.snapshot!, 'utf8')).pages,
  ).toHaveLength(2);
});

test('non-advancing pagination fails instead of reading indefinitely', async () => {
  const mock = mockConnection(({ name, args }) =>
    name === 'tab_snapshot' && args.tabId === id(2)
      ? reply({
          url: PUBLIC_SITES[1]!.url,
          snapshot: flightHeading,
          hasMore: true,
          nextOffset: 0,
        })
      : undefined,
  );
  const report = await run(mock);
  expect(report.results[1]!.status).toBe('ERROR');
  expect(report.results[1]!.reason).toContain('pagination did not advance');
  expect(siteSnapshotCalls(mock, id(2))).toHaveLength(1);
});

test('loading can resolve later, and stale loading screenshots cannot prove the final verdict', async () => {
  let observed = 0;
  const mock = mockConnection(({ name, args }) => {
    if (name === 'tab_snapshot' && args.tabId === id(2)) {
      return reply(
        {
          url: PUBLIC_SITES[1]!.url,
          snapshot:
            ++observed === 1 ? flightHeading + '- text: Loading' : snapshots[1],
        },
        observed === 1,
      );
    }
    if (name === 'tab_screenshot' && args.tabId === id(2)) {
      return { content: [{ ...png, data: 'not-a-png' }] };
    }
  });
  const report = await run(mock, { pollMs: 10, timeoutMs: 30 });
  expect(observed).toBe(2);
  expect(report.results[1]).toMatchObject({
    status: 'ERROR',
    observedVerdict: 'PASS',
  });
  expect(report.results[1]!.screenshot).toBeUndefined();
  expect(report.results[1]!.errors.join(' ')).toContain('invalid PNG bytes');
  expect(publicRunPassed(report)).toBe(false);
});

test.each([
  [
    'an unfinished verdict',
    { snapshot: flightHeading + '- text: Loading' },
    'Deadline 0.02 s reached.',
  ],
  [
    'an unexpected redirect to a disabled detector URL',
    {
      url: PUBLIC_SITES[1]!.url + '?disableBotDetection=1',
      snapshot: snapshots[1],
    },
    'Unexpected final URL',
  ],
] as const)(
  '%s keeps the evidence and never becomes a pass',
  async (_label, page, reason) => {
    const mock = mockConnection(({ name, args }) =>
      name === 'tab_snapshot' && args.tabId === id(2)
        ? reply({ url: PUBLIC_SITES[1]!.url, ...page })
        : undefined,
    );
    const report = await run(mock, { pollMs: 10, timeoutMs: 20 });
    expect(report.results[1]!.status).toBe('INCONCLUSIVE');
    expect(report.results[1]!.reason).toContain(reason);
    expect(report.results[1]!.screenshot).toBeDefined();
    expect(report.results[3]!.status).toBe('PASS');
    expect(publicRunPassed(report)).toBe(false);
  },
);

const challengeMock = () =>
  mockConnection(({ name, args }, state) =>
    name === 'tab_snapshot' && args.tabId === id(1) && !state.humanDone
      ? reply({
          url: PUBLIC_SITES[0]!.url,
          snapshot:
            '- heading "Verify you are human" [level=1]\n- button "Verify"',
        })
      : undefined,
  );

test('human confirmation pauses and resumes the same profile before a fresh observation', async () => {
  const mock = challengeMock();
  const report = await run(mock, {
    confirmHuman: async () => {
      expect(mock.state.phase).toBe('paused');
      expect(mock.state.controllerHeld).toBe(true);
      expect(mock.state.stops).toHaveLength(0);
      mock.state.humanDone = true;
      return true;
    },
  });
  const names = mock.state.calls.map((call) => call.name),
    resume = names.indexOf('profile_resume');
  expect(resume).toBeGreaterThan(names.indexOf('profile_pause'));
  expect(names.slice(resume + 1, resume + 3)).toEqual([
    'profile_status',
    'tab_snapshot',
  ]);
  expect(report.results[0]).toMatchObject({
    outcome: 'human-assisted',
    evidenceWithheld: true,
  });
  const preHandoff = readFileSync(report.results[0]!.snapshot!, 'utf8');
  expect(preHandoff).toContain('Verify you are human');
  expect(preHandoff).not.toContain('SMART SIGNALS');
  expect(statSync(report.results[0]!.screenshot!).isFile()).toBe(true);
  for (const site of report.results.slice(1)) {
    expect(site.snapshot).toBeUndefined();
    expect(site.screenshot).toBeUndefined();
    expect(site.evidenceWithheld).toBe(true);
  }
  expectShutdown(mock, report);
});

test.each([[false], [true]])(
  'a failed native-wait handoff screenshot still permits a pause (budget expired: %s)',
  async (expired) => {
    let clock = 0;
    const tabId = id(3);
    const mock = mockConnection(({ name, args }, state) => {
      if (args.tabId !== tabId || state.humanDone) {
        return;
      }
      if (name === 'tab_snapshot') {
        return reply(
          {
            url: 'https://example.invalid/auth',
            snapshot: '- heading "Verify you are human" [level=1]',
          },
          false,
        );
      }
      if (name === 'tab_screenshot') {
        clock += expired ? 2 : 0;
        return failure('Image unavailable.');
      }
    });
    const report = await run(mock, {
      now: () => clock,
      confirmHuman: async () => {
        expect(mock.state.phase).toBe('paused');
        mock.state.humanDone = !expired;
        return !expired;
      },
    });
    const names = mock.state.events;
    const fallback = mock.state.calls.findIndex(
      ({ name, args }) => name === 'tab_screenshot' && args.tabId === tabId,
    );
    expect(names.slice(fallback, fallback + 2)).toEqual([
      'tab_screenshot',
      'profile_pause',
    ]);
    const site = savedReport(report.outputDir).results[2]!;
    expect(site).toMatchObject({
      status: expired ? 'INCONCLUSIVE' : 'PASS',
      outcome: expired ? 'incomplete' : 'human-assisted',
      errors: expired ? ['Image unavailable.'] : [],
      evidenceWithheld: true,
    });
    expect(site.warnings).toContain('Handoff screenshot: Image unavailable.');
    expect(site.screenshot).toBeUndefined();
    const evidence = readFileSync(site.snapshot!, 'utf8');
    expect(evidence).toContain('Verify you are human');
    expect(evidence).not.toContain('Fingerprint Scan');
    expect(
      mock.state.calls.filter(
        ({ name, args }) => name === 'tab_evaluate' && args.tabId === tabId,
      ),
    ).toHaveLength(expired ? 0 : 1);
    if (!expired) {
      expect(names.indexOf('tab_evaluate')).toBeGreaterThan(
        names.indexOf('profile_resume'),
      );
      expect(
        siteSnapshotCalls(mock, tabId).at(-1)!.args.includeScreenshot,
      ).toBe(false);
      expect(publicRunPassed(report)).toBe(true);
    }
  },
);

test.each(['ended', 'interrupted'])(
  'unconfirmed authentication stays paused while waiting and stops when %s',
  async (ending) => {
    const mock = challengeMock(),
      abort = new AbortController(),
      entered = pending();
    let finish!: (confirmed: boolean) => void;
    const confirmation = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const running = run(mock, {
      signal: abort.signal,
      confirmHuman: async () => {
        entered.done();
        return confirmation;
      },
    });
    await entered.promise;
    expect(mock.state.phase).toBe('paused');
    expect(mock.state.controllerHeld).toBe(true);
    expect(mock.state.closed).toBe(false);
    expect(mock.state.stops).toHaveLength(0);
    if (ending === 'interrupted') {
      abort.abort('SIGINT');
    }
    finish(false);
    const report = await running;
    expect(report.results[0]!.status).toBe('INCONCLUSIVE');
    expect(report.results[0]!.reason).toContain(
      'The run ended before authentication was confirmed.',
    );
    expect(called(mock, 'profile_resume')).toBe(false);
    expect(mock.state.opened).toHaveLength(1);
    expect(report.interrupted).toBe(
      ending === 'interrupted' ? 'SIGINT' : undefined,
    );
    expectShutdown(mock, report);
  },
);

test('interrupts await in-flight operations and save reports before stopping the browser', async () => {
  const abort = new AbortController(),
    directory = outputDir(),
    started = pending(),
    release = pending();
  let inFlight = false;
  const mock = mockConnection(async ({ name, args }) => {
    if (name === 'tab_snapshot' && args.tabId === id(1)) {
      inFlight = true;
      started.done();
      await release.promise;
      inFlight = false;
    }
    return undefined;
  });
  const running = run(mock, {
    signal: abort.signal,
    outputDir: directory,
    stop: async () => {
      expect(inFlight).toBe(false);
      expect(mock.state.controllerHeld).toBe(true);
      expect(savedReport(directory)).toMatchObject({
        interrupted: 'SIGINT',
        stopped: false,
        released: false,
      });
      mock.state.phase = 'stopped';
    },
  });
  await started.promise;
  abort.abort('SIGINT');
  expect(inFlight).toBe(true);
  expect(mock.state.stops).toHaveLength(0);
  expect(mock.state.closed).toBe(false);
  release.done();
  const report = await running;
  expect(report.interrupted).toBe('SIGINT');
  expect(mock.state.opened).toHaveLength(1);
  expect(mock.state.events.slice(-4)).toEqual([
    'profile_status',
    'stop',
    'profile_status',
    'disconnect',
  ]);
  expect(savedReport(directory)).toEqual(report);
  expectShutdown(mock, report);
});

test.each([
  'command rejected',
  'still ready',
  'changed profile',
  'missing instance',
  'status unavailable',
] as const)(
  'cleanup falls back to release without claiming shutdown when stop has %s',
  async (outcome) => {
    const mock = mockConnection(({ name }, state) => {
      if (name === 'profile_status' && state.stops.length) {
        if (outcome === 'status unavailable') {
          throw Error('Shutdown status is unreachable.');
        }
        if (outcome === 'missing instance') {
          return reply({ profileId: 'test', phase: 'stopped' });
        }
      }
    });
    const report = await run(mock, {
      stop: async () => {
        if (outcome === 'command rejected') {
          throw Error('Explicit shutdown failed.');
        }
        if (outcome === 'still ready') {
          return;
        }
        mock.state.phase = 'stopped';
        if (outcome === 'changed profile') {
          mock.state.profileId = 'other-profile';
        }
      },
    });
    expect(report.results.map((site) => site.status)).toEqual(verdicts);
    expect(report.finalInstanceId).toBe('original-browser');
    expect(mock.state.stops).toEqual([
      { profile: 'test', home: report.serviceHome },
    ]);
    if (outcome === 'command rejected') {
      expect(report.errors).toContain('Stop: Explicit shutdown failed.');
    }
    expectFallbackRelease(mock, report);
  },
);

test('cleanup disconnects and records both failures when stop and fallback release fail', async () => {
  const mock = mockConnection(({ name }) =>
    name === 'profile_release' ? failure('Release failed.') : undefined,
  );
  const report = await run(mock, {
    stop: async () => {
      throw Error('Explicit shutdown failed.');
    },
  });
  expect(report.errors).toContain('Stop: Explicit shutdown failed.');
  expect(report.errors).toContain('Release: Release failed.');
  expect(report.stopped).toBe(false);
  expect(report.released).toBe(false);
  expect(mock.state.events.slice(-3)).toEqual([
    'stop',
    'profile_release',
    'disconnect',
  ]);
  expect(mock.state.closed).toBe(true);
  expect(savedReport(report.outputDir)).toEqual(report);
  expect(publicRunPassed(report)).toBe(false);
});

test('CLI arguments accept one known site and reject profile selection', () => {
  expect(parsePublicArgs([])).toEqual({ help: false });
  expect(parsePublicArgs(['--help']).help).toBe(true);
  expect(parsePublicArgs(['--site', 'pixelscan'])).toEqual({
    help: false,
    site: 'pixelscan',
  });
  for (const args of [
    ['--profile', 'profile-02'],
    ['--profile'],
    ['--profile', '../bad'],
    ['--unknown'],
    ['--site'],
    ['--site', 'unknown'],
    ['--site', 'pixelscan', '--site', 'rebrowser'],
  ]) {
    expect(() => parsePublicArgs(args)).toThrow();
  }
});

test('unowned service directories fail before connecting or running cleanup', async () => {
  const home = outputDir(),
    mock = mockConnection();
  await expect(run(mock, { home })).rejects.toThrow(
    'unowned service directory',
  );
  expect(mock.state.calls).toEqual([]);
  expect(mock.state.stops).toEqual([]);
});

test('score demos read the rendered result and ignore examples and site keys', () => {
  const noToken = recaptchaLog.replace(/&token=[\w-]+/, '&sitekey=fixture');
  expect(assessSite('recaptcha-demo', noToken)).toMatchObject({
    verdict: 'PASS',
    score: 0.9,
    tokenIssued: false,
  });
  expect(
    assessSite(
      '2captcha-demo',
      twoCaptchaCheck +
        String.raw`
  - paragraph: Captcha is passed successfully!
  - article:
    - code: "{ \"score\": 0.9, \"token\": \"example\" }"`,
    ),
  ).toMatchObject({ verdict: 'INCONCLUSIVE', tokenIssued: false });
});
