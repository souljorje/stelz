// Opt-in live checks through the same MCP connection used by browser clients.
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { parseAria } from '../src/browser/aria.ts';
import { STELZ_VERSION } from '../src/versions.ts';
import { dedicatedProxyInputs } from '../tests/helpers/dedicated-proxy.ts';
import {
  parseToolText,
  routeProfileTools,
} from '../tests/helpers/mcp-client.ts';
import { proxyRedactor } from '../tests/helpers/proxy-acceptance-helpers.ts';
import {
  classifyOutcome,
  readReportRuntime,
  reportEnvironment,
  type RunOutcome,
  writeReportPair,
} from '../tests/helpers/run-report.ts';
import { assertTestHome } from '../tests/helpers/test-home.ts';
import {
  lockPublicProfile,
  type NetworkMode,
  parsePublicNetwork,
  PUBLIC_PROFILE,
} from './public-profile.ts';
import {
  type Assessment,
  assessPixelscanCards,
  assessSite,
  assessTurnstileToken,
  PIXELSCAN_DOM_READ,
  RECAPTCHA_RESPONSE,
  type SiteId,
  TURNSTILE_DOM_READ,
  TWO_CAPTCHA_SUCCESS,
  type Verdict,
} from './public-site-verdicts.ts';

const ROOT = resolve(import.meta.dir, '..');
const cli = process.env.STELZ_TEST_CLI || join(ROOT, 'src/cli/cli.ts');

// Recorded checks finished within 9 s or remained unfinished after 150 s.
export const SITE_DEADLINE_MS = 120_000;

const DOM_READS: Partial<
  Record<
    SiteId,
    {
      expression: string;
      assess: (result: Record<string, unknown>) => Assessment;
    }
  >
> = {
  pixelscan: { expression: PIXELSCAN_DOM_READ, assess: assessPixelscanCards },
  'turnstile-demo': {
    expression: TURNSTILE_DOM_READ,
    assess: assessTurnstileToken,
  },
};

export const PUBLIC_SITES: ReadonlyArray<{
  id: SiteId;
  name: string;
  url: string;
  screenshotHeading?: string;
  screenshotControl?: string;
}> = [
  {
    id: 'fingerprint-playground',
    name: 'Fingerprint Playground',
    url: 'https://demo.fingerprint.com/playground',
  },
  {
    id: 'fingerprint-web-scraping',
    name: 'Fingerprint web scraping',
    url: 'https://demo.fingerprint.com/web-scraping',
    screenshotHeading: "Search for today's flights",
    screenshotControl: 'Search',
  },
  {
    id: 'pixelscan',
    name: 'Pixelscan',
    url: 'https://pixelscan.net/fingerprint-check',
  },
  {
    id: 'rebrowser',
    name: 'Rebrowser',
    url: 'https://bot-detector.rebrowser.net/',
  },
  {
    id: 'recaptcha-demo',
    name: 'reCAPTCHA v3 score demo',
    url: 'https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php',
  },
  {
    id: '2captcha-demo',
    name: '2Captcha reCAPTCHA v3 demo',
    url: 'https://2captcha.com/demo/recaptcha-v3',
  },
  {
    id: 'turnstile-demo',
    name: 'Turnstile non-interactive demo',
    url: 'https://peet.ws/turnstile-test/non-interactive.html',
  },
];

export type ToolReply = {
  isError?: boolean;
  content: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }>;
};
export type PublicConnection = {
  call(
    name: string,
    args: Record<string, unknown>,
    timeout?: number,
  ): Promise<ToolReply>;
  close(): Promise<void>;
};
export type SiteResult = {
  id: SiteId;
  name: string;
  url: string;
  status: Verdict;
  outcome: RunOutcome;
  reason: string;
  details: Record<string, string>;
  errors: string[];
  observedVerdict?: Verdict;
  tabId?: string;
  finalUrl?: string;
  startedAt?: string;
  finishedAt?: string;
  snapshot?: string;
  screenshot?: string;
  warnings?: string[];
  screenshotHeading?: string;
  screenshotControl?: string;
  screenshotFramed?: boolean;
  evidenceWithheld?: boolean;
  score?: number;
  tokenIssued?: boolean;
};
export type PublicReport = {
  schemaVersion: 2;
  environment: ReturnType<typeof publicEnvironment> & { scriptsOptIn?: string };
  limitation: string;
  browser: 'Camoufox';
  profile: string;
  serviceHome: string;
  outputDir: string;
  startedAt: string;
  finishedAt?: string;
  interrupted?: string;
  initialInstanceId?: string;
  finalInstanceId?: string;
  initialTabIds: string[];
  finalTabIds?: string[];
  released: boolean;
  stopped: boolean;
  results: SiteResult[];
  errors: string[];
};
type RunOptions = {
  profile: string;
  home: string;
  networkMode: NetworkMode;
  site?: SiteId;
  launch?: (
    environment: PublicReport['environment'],
    markStart: () => void,
    includesDomRead: boolean,
  ) => Promise<string>;
  redact?: (text: string) => string;
  outputDir?: string;
  signal?: AbortSignal;
  connect?: () => Promise<PublicConnection>;
  status?: (profile: string, home: string) => Promise<Record<string, unknown>>;
  stop?: (profile: string, home: string) => Promise<void>;
  confirmHuman?: (
    site: SiteResult,
    prompt: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  log?: (message: string) => void;
};
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function summaryText(text: string) {
  return text.replace(/([?&]token=)[^\s'"&#]+/gi, '$1[redacted]');
}

function textResult(reply: ToolReply): Record<string, unknown> {
  const text = reply.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
  if (reply.isError) {
    throw Error(text || 'MCP tool failed without an error message.');
  }
  const value: unknown = parseToolText(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Error('MCP tool returned an invalid JSON object.');
  }
  return value as Record<string, unknown>;
}

function screenshotBytes(reply: ToolReply): Buffer {
  if (reply.isError) {
    throw Error(
      reply.content.map((block) => block.text ?? '').join('\n') ||
        'Screenshot failed.',
    );
  }
  const image = reply.content.find(
    (block) => block.type === 'image' && block.mimeType === 'image/png',
  );
  if (!image?.data) {
    throw Error('MCP response contains no PNG screenshot.');
  }
  const bytes = Buffer.from(image.data, 'base64');
  if (
    bytes.length < 33 ||
    !bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    !bytes.readUInt32BE(16) ||
    !bytes.readUInt32BE(20)
  ) {
    throw Error('MCP screenshot contains invalid PNG bytes.');
  }
  return bytes;
}

function tabIds(value: Record<string, unknown>): string[] {
  if (!Array.isArray(value.tabs)) {
    throw Error('MCP tab listing contains no tabs array.');
  }
  return value.tabs.map((tab: { tabId?: unknown; id?: unknown }) => {
    const id = tab.tabId ?? tab.id;
    if (typeof id !== 'string' || !uuid.test(id)) {
      throw Error('MCP tab listing contains an invalid tab ID.');
    }
    return id;
  });
}

function samePage(requested: string, actual: string): boolean {
  try {
    const a = new URL(requested),
      b = new URL(actual);
    return (
      a.origin === b.origin &&
      a.pathname.replace(/\/$/, '') === b.pathname.replace(/\/$/, '') &&
      !b.searchParams.has('disableBotDetection')
    );
  } catch {
    return false;
  }
}

function observedButton(snapshot: string, name: string): string | undefined {
  return parseAria(snapshot).find(
    (node) =>
      node.role === 'button' &&
      node.name === name &&
      node.ref &&
      !node.attributes.includes('disabled') &&
      !node.attributes.includes('disabled=true'),
  )?.ref;
}

function writePrivate(file: string, value: string | Buffer) {
  writeFileSync(file + '.tmp', value, { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
const md = (value: string) =>
  value
    .replace(/[\\`*_[\]<>|]/g, (character) => '\\' + character)
    .replace(/\r?\n/g, ' ');
function persist(report: PublicReport) {
  const { browserBuild, ...environment } = report.environment;
  const lines = [
    '# Camoufox public-site checks',
    '',
    'Report schema: ' + report.schemaVersion,
    '',
    ...Object.entries(environment).map(
      ([key, value]) => '- ' + key + ': ' + md(String(value ?? 'Unavailable')),
    ),
    ...(browserBuild
      ? [
          '- browserBuild:',
          ...Object.entries(browserBuild).map(
            ([key, value]) => '  - ' + key + ': ' + md(value ?? 'Unavailable'),
          ),
        ]
      : ['- browserBuild: Unavailable']),
    '',
    report.limitation,
    '',
    'Started: ' + report.startedAt,
    '',
    'Browser stopped: ' + (report.stopped ? 'yes' : 'no'),
    '',
    '| Site | Status | Outcome | Reason |',
    '| --- | --- | --- | --- |',
    ...report.results.map(
      (site) =>
        '| ' +
        md(site.name) +
        ' | ' +
        site.status +
        ' | ' +
        site.outcome +
        ' | ' +
        md(site.reason) +
        ' |',
    ),
  ];
  if (report.errors.length) {
    lines.push(
      '',
      'Run errors:',
      ...report.errors.map((error) => '- ' + md(error)),
    );
  }
  for (const site of report.results) {
    lines.push('', '## ' + md(site.name));
    for (const [state, cards] of [
      ['clear', site.details.clearCards],
      ['failed', site.details.failedCards],
      ['pending', site.details.pendingCards],
    ]) {
      if (cards !== undefined) {
        lines.push('', `- Pixelscan ${state} cards: ` + md(cards));
      }
    }
    if (site.score !== undefined) {
      lines.push('', '- Score: ' + site.score);
    }
    if (site.tokenIssued !== undefined) {
      lines.push('', '- Token issued: ' + site.tokenIssued);
    }
    for (const warning of site.warnings ?? []) {
      lines.push('', '- Warning: ' + md(warning));
    }
    if (site.errors.length) {
      lines.push('', ...site.errors.map((error) => '- Error: ' + md(error)));
    }
    if (site.evidenceWithheld) {
      lines.push('', 'Post-handoff evidence withheld.');
    }
    if (site.snapshot) {
      lines.push('', '[Snapshot](./' + site.id + '.snapshot.json)');
    }
    if (site.screenshot) {
      lines.push('', '[PNG](./' + site.id + '.png)');
    }
  }
  const base = join(report.outputDir, 'report');
  const paths = writeReportPair(base + '.tmp', report, lines.join('\n') + '\n');
  renameSync(paths.json, base + '.json');
  renameSync(paths.markdown, base + '.md');
}

export function publicRunPassed(report: PublicReport, site?: SiteId): boolean {
  const expectedIds = site ? [site] : PUBLIC_SITES.map(({ id }) => id);
  return (
    !!report.finishedAt &&
    report.released &&
    report.stopped &&
    !report.errors.length &&
    !report.interrupted &&
    report.results.length === expectedIds.length &&
    expectedIds.every((id) => report.results.some((site) => site.id === id)) &&
    report.results.every(
      (site) =>
        site.status === 'PASS' &&
        site.outcome !== 'incomplete' &&
        !site.errors.length &&
        (site.evidenceWithheld ||
          (!!site.screenshot &&
            !!site.snapshot &&
            (!site.screenshotControl || site.screenshotFramed === true))),
    )
  );
}

function serviceEnvironment(home: string): Record<string, string> {
  const env: Record<string, string> = { STELZ_HOME: assertTestHome(home) };
  for (const key of [
    'PATH',
    'HOME',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TMPDIR',
    'CAMOUFOX_EXECUTABLE',
  ]) {
    if (process.env[key]) {
      env[key] = process.env[key]!;
    }
  }
  return env;
}

async function profileCommand(
  home: string,
  ...args: string[]
): Promise<string> {
  const child = Bun.spawn([process.execPath, '--no-env-file', cli, ...args], {
    cwd: ROOT,
    env: serviceEnvironment(home),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code) {
    throw Error(
      error.trim() || out.trim() || 'The public test profile command failed.',
    );
  }
  return out;
}

async function profileStatus(
  profile: string,
  home: string,
): Promise<Record<string, unknown>> {
  return JSON.parse(await profileCommand(home, 'status', profile));
}

async function stopProfile(profile: string, home: string): Promise<void> {
  const status = JSON.parse(await profileCommand(home, 'stop', profile));
  if (status.profileId !== profile || status.phase !== 'stopped') {
    throw Error('The lifecycle command did not confirm a stopped profile.');
  }
}

async function connectMcp(
  profile: string,
  home: string,
  includesDomRead: boolean,
): Promise<PublicConnection> {
  const client = routeProfileTools(
    new Client({ name: 'stelz-public-sites', version: STELZ_VERSION }),
    profile,
  );
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          '--no-env-file',
          cli,
          'mcp',
          ...(includesDomRead ? ['--tools', 'core,tab_evaluate'] : []),
        ],
        env: serviceEnvironment(home),
        stderr: 'inherit',
      }),
    );
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  return {
    call: async (name, args, timeout = 180_000) =>
      (await client.callTool({ name, arguments: args }, undefined, {
        timeout,
      })) as ToolReply,
    close: () => client.close(),
  };
}

async function sleep(ms: number, signal?: AbortSignal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    throw signal?.aborted ? Error(errorMessage(signal.reason)) : error;
  }
}

async function confirmHuman(
  site: SiteResult,
  prompt: string,
  signal?: AbortSignal,
): Promise<boolean> {
  console.log(
    'WAITING_FOR_HUMAN: ' +
      site.name +
      '. ' +
      prompt +
      ' Complete this action in the same Camoufox window.',
  );
  if (!process.stdin.isTTY || !process.stdout.isTTY || signal?.aborted) {
    return false;
  }
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (
      (
        await input.question(
          'Type done to resume, or press Enter to end the run: ',
          { signal },
        )
      )
        .trim()
        .toLowerCase() === 'done'
    );
  } catch {
    return false;
  } finally {
    input.close();
  }
}

const publicEnvironment = (networkMode: NetworkMode) => ({
  ...reportEnvironment(
    Bun.spawnSync(['git', 'rev-parse', 'HEAD'], {
      cwd: ROOT,
      stderr: 'ignore',
    }).stdout.toString(),
  ),
  stelzVersion: STELZ_VERSION,
  browserBuild: null as ReturnType<typeof readReportRuntime>['browserBuild'],
  profileSetup: 'persistent native' as const,
  networkMode,
});

export async function runPublicSites(
  options: RunOptions,
): Promise<PublicReport> {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(options.profile)) {
    throw Error('Select a valid disposable test profile ID.');
  }
  const sites = options.site
    ? PUBLIC_SITES.filter(({ id }) => id === options.site)
    : PUBLIC_SITES;
  if (!sites.length) {
    throw Error('Unknown public site ID.');
  }
  const includesDomRead = sites.some(({ id }) => DOM_READS[id]);
  const timeout = options.timeoutMs ?? SITE_DEADLINE_MS;
  const now = options.now ?? Date.now,
    stamp = () => new Date(now()).toISOString();
  const poll = options.pollMs ?? 2_000;
  const wait = options.sleep ?? sleep,
    signal = options.signal,
    log = options.log ?? console.log;
  const home = assertTestHome(options.home);
  const outputDir = resolve(
    options.outputDir ?? mkdtempSync(join(tmpdir(), 'stelz-public-sites-')),
  );
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const report: PublicReport = {
    schemaVersion: 2,
    environment: publicEnvironment(options.networkMode),
    limitation: 'A pass does not guarantee immunity from detection.',
    browser: 'Camoufox',
    profile: options.profile,
    serviceHome: home,
    outputDir,
    startedAt: stamp(),
    released: false,
    stopped: false,
    initialTabIds: [],
    errors: [],
    results: sites.map((site) => ({
      ...site,
      status: 'INCONCLUSIVE',
      outcome: 'incomplete',
      reason: 'The run ended before this check started.',
      details: {},
      errors: [],
    })),
  };
  let connection: PublicConnection | undefined,
    startAttempted = false,
    acquired = false,
    ready = false,
    halt = false,
    withholdEvidence = false,
    stage = '',
    requestDeadline = Infinity;
  const safeText = (value: string) =>
    summaryText(options.redact?.(value) ?? value);
  const message = (error: unknown) => safeText(errorMessage(error));
  const checkAbort = () => {
    if (signal?.aborted) {
      throw Error(errorMessage(signal.reason));
    }
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    checkAbort();
    return textResult(await connection!.call(name, args));
  };
  const checkReady = async () => {
    ready = false;
    const status = await call('profile_status');
    if (
      status.profileId !== options.profile ||
      status.phase !== 'ready' ||
      status.controlError
    ) {
      throw Error(
        'Profile is ' +
          String(status.phase) +
          '. Start or restore it explicitly before running the suite.',
      );
    }
    if (
      typeof status.instanceId !== 'string' ||
      (report.initialInstanceId &&
        status.instanceId !== report.initialInstanceId)
    ) {
      throw Error('The selected Camoufox browser lifetime changed.');
    }
    if (
      status.verificationRequired !== (options.networkMode === 'proxy') ||
      (options.networkMode === 'proxy' &&
        status.verificationStatus !== 'verified')
    ) {
      throw Error(
        'Profile network verification does not match the public test mode.',
      );
    }
    ready = true;
    return status;
  };
  persist(report);
  for (const file of ['report.json', 'report.md']) {
    log('Report: ' + join(outputDir, file));
  }
  /** Save the report, stop the browser of the check, release control, and disconnect. Each failure goes in the report. */
  async function finish() {
    if (signal?.aborted) {
      report.interrupted = message(signal.reason);
    }
    // Save every artifact before the explicit lifecycle command closes the browser.
    report.finishedAt = stamp();
    try {
      persist(report);
    } catch (error) {
      report.errors.push('Report: ' + message(error));
    }
    if (connection || startAttempted) {
      if (acquired || startAttempted) {
        const shutdownStatus = async () =>
          acquired
            ? textResult(await connection!.call('profile_status', {}))
            : (options.status ?? profileStatus)(options.profile, home);
        try {
          const current = await shutdownStatus();
          report.finalInstanceId =
            typeof current.instanceId === 'string'
              ? current.instanceId
              : undefined;
          if (
            current.profileId !== options.profile ||
            (report.initialInstanceId &&
              (report.finalInstanceId !== report.initialInstanceId ||
                current.controlError ||
                ![
                  'ready',
                  'paused',
                  'blocked',
                  'verification_failed',
                  'stopping',
                  'stopped',
                ].includes(String(current.phase))))
          ) {
            throw Error(
              'The original Camoufox browser lifetime cannot be verified. No stop was requested.',
            );
          }
          // Retain the controller until shutdown so another client cannot acquire it between release and stop.
          // After a failed start, the CLI verifies process ownership before stopping.
          if (current.phase !== 'stopped') {
            await (options.stop ?? stopProfile)(options.profile, home);
          }
          const stopped = await shutdownStatus();
          if (
            stopped.profileId !== options.profile ||
            (report.initialInstanceId &&
              stopped.instanceId !== report.initialInstanceId) ||
            stopped.phase !== 'stopped' ||
            stopped.controlError
          ) {
            throw Error(
              'The selected Camoufox browser did not confirm shutdown.',
            );
          }
          report.stopped = true;
          // Shutdown ends the service's controller lease. A release RPC would target a stopped service.
          report.released = acquired;
          log('Stopped Camoufox profile: ' + options.profile + '.');
        } catch (error) {
          report.errors.push('Stop: ' + message(error));
        }
        if (acquired && !report.stopped) {
          try {
            const release = textResult(
              await connection!.call('profile_release', {}),
            );
            if (release.released !== true) {
              throw Error(
                'The profile did not acknowledge controller release.',
              );
            }
            report.released = true;
          } catch (error) {
            report.errors.push('Release: ' + message(error));
          }
        }
      } else if (connection && report.initialInstanceId) {
        try {
          const status = textResult(
            await connection.call('profile_status', {}),
          );
          report.finalInstanceId =
            typeof status.instanceId === 'string'
              ? status.instanceId
              : undefined;
          if (
            status.profileId !== options.profile ||
            report.finalInstanceId !== report.initialInstanceId ||
            !['ready', 'paused', 'blocked', 'verification_failed'].includes(
              String(status.phase),
            )
          ) {
            report.errors.push(
              'The original Camoufox browser lifetime was not preserved.',
            );
          }
        } catch (error) {
          report.errors.push('Final status: ' + message(error));
        }
      }
      try {
        await connection?.close();
      } catch (error) {
        report.errors.push('Disconnect: ' + message(error));
      }
    }
    if (signal?.aborted) {
      report.interrupted = message(signal.reason);
    }
    report.finishedAt = stamp();
    try {
      persist(report);
    } catch (error) {
      report.errors.push('Report: ' + message(error));
    }
  }
  try {
    checkAbort();
    if (options.launch) {
      stage = 'Launch: ';
      report.initialInstanceId = await options.launch(
        report.environment,
        () => {
          startAttempted = true;
        },
        includesDomRead,
      );
    }
    stage = '';
    const client = await (
      options.connect ??
      (() => connectMcp(options.profile, home, includesDomRead))
    )();
    connection = {
      close: () => client.close(),
      call(name, args) {
        // A detected challenge requires handoff even after the observation deadline.
        if (name === 'profile_pause') {
          return client.call(name, args);
        }
        const remaining = requestDeadline - now();
        if (remaining <= 0) {
          throw Error('The site deadline expired before ' + name + '.');
        }
        return client.call(
          name,
          args,
          Number.isFinite(remaining) ? remaining : undefined,
        );
      },
    };
    report.initialInstanceId = String((await checkReady()).instanceId);
    const lease = await call('profile_acquire');
    if (typeof lease.controlHandle !== 'string' || !lease.controlHandle) {
      throw Error('The profile did not return a control handle.');
    }
    acquired = true;
    report.initialTabIds = tabIds(await call('tab_list'));
    persist(report);
    for (const site of report.results) {
      checkAbort();
      site.startedAt = stamp();
      site.reason = 'The check ended before a verdict was available.';
      log('Checking ' + site.name + ' in Camoufox...');
      let lastImageError: string | undefined,
        previousScreenshot: string | undefined,
        handoffImageWarning: string | undefined,
        lastObservationReason: string | undefined;
      const domRead = DOM_READS[site.id];
      const deadline = now() + timeout;
      requestDeadline = deadline;
      const toolFailure = domRead ? 'INCONCLUSIVE' : 'ERROR';
      let deadlineReached = false;
      const markDeadline = () => {
        deadlineReached = true;
        site.status = 'INCONCLUSIVE';
        site.outcome = 'incomplete';
        site.reason = `Deadline ${timeout / 1000} s reached. ${lastObservationReason ?? 'No page observation.'}`;
      };
      let controlObserved = false,
        framePending = false,
        humanAssisted = false,
        demoClicked = false,
        readingDom = false;
      let actionView: Record<string, unknown> | undefined;
      site.evidenceWithheld = withholdEvidence || undefined;
      const resultMarker =
        site.id === 'recaptcha-demo'
          ? RECAPTCHA_RESPONSE
          : site.id === '2captcha-demo'
            ? TWO_CAPTCHA_SUCCESS
            : undefined;
      const capture = (reply: ToolReply) => {
        const file = join(outputDir, site.id + '.png');
        writePrivate(file, screenshotBytes(reply));
        site.screenshot = file;
        lastImageError = undefined;
      };
      const waitForPage = async (condition: Record<string, unknown>) => {
        const result = await call('tab_wait', {
          tabId: site.tabId,
          ...condition,
          timeout: Math.min(poll, 60_000, Math.max(0, deadline - now())),
        });
        if (result.reason === 'paused' || result.reason === 'releasing') {
          throw Error(
            'The page wait ended while the profile was ' + result.reason + '.',
          );
        }
      };
      try {
        await checkReady();
        const tab = await call('tab_create', { url: site.url });
        if (typeof tab.tabId !== 'string' || !uuid.test(tab.tabId)) {
          throw Error('MCP returned an invalid tab ID.');
        }
        site.tabId = tab.tabId;
        while (true) {
          checkAbort();
          if (now() >= deadline && !framePending && !actionView) {
            markDeadline();
            break;
          }
          const pages: Record<string, unknown>[] = [];
          const parts: string[] = [];
          const fromAction = actionView !== undefined;
          const diff = fromAction && actionView?.baseline !== true;
          let offset = 0,
            previousUrl: string | undefined,
            viewId: string | undefined;
          if (!withholdEvidence) {
            previousScreenshot = site.screenshot ?? previousScreenshot;
            site.screenshot = undefined;
          }
          while (true) {
            checkAbort();
            // The first call takes the snapshot and the screenshot. Each later call pages that view.
            const args = {
              tabId: site.tabId,
              maxChars: 80_000,
              ...(offset
                ? { offset, viewId }
                : { collapse: false, includeScreenshot: !withholdEvidence }),
            };
            const reply = actionView
              ? undefined
              : await connection.call('tab_snapshot', args);
            const value = actionView ?? textResult(reply!);
            actionView = undefined;
            if (
              typeof value.snapshot !== 'string' ||
              typeof value.url !== 'string'
            ) {
              throw Error('MCP returned an invalid snapshot.');
            }
            if (previousUrl && previousUrl !== value.url) {
              throw Error('The page changed during snapshot pagination.');
            }
            previousUrl = value.url;
            viewId =
              typeof value.viewId === 'string' ? value.viewId : undefined;
            // The MCP header has no hasMore. More text remains while nextOffset is set.
            const hasMore =
              value.nextOffset !== null && value.nextOffset !== undefined;
            pages.push({
              url: value.url,
              snapshot: value.snapshot,
              offset,
              hasMore,
              nextOffset: value.nextOffset,
            });
            if (reply && !offset && !withholdEvidence) {
              try {
                capture(reply);
              } catch (error) {
                lastImageError = message(error);
              }
            }
            if (!withholdEvidence) {
              site.finalUrl = summaryText(value.url);
              site.snapshot = join(outputDir, site.id + '.snapshot.json');
              writePrivate(
                site.snapshot,
                JSON.stringify({ capturedAt: stamp(), pages }, null, 2) + '\n',
              );
            }
            parts.push(value.snapshot);
            if (!hasMore) {
              break;
            }
            // A window ends at a line break and nextOffset skips it, so the next offset is at most one character past the text.
            if (
              typeof value.nextOffset !== 'number' ||
              !Number.isInteger(value.nextOffset) ||
              value.nextOffset <= offset ||
              value.nextOffset - offset > value.snapshot.length + 1 ||
              pages.length >= 100
            ) {
              throw Error('MCP snapshot pagination did not advance.');
            }
            offset = value.nextOffset;
          }
          const body = parts.join('\n');
          // Assess the diff context and additions. The evidence above keeps the raw body.
          const snapshot = diff
            ? body.replace(/^[-#].*(?:\n|$)|^[+ ]/gm, '')
            : body;
          if (framePending) {
            site.screenshotFramed = withholdEvidence ? undefined : true;
            framePending = false;
          }
          const expectedPage = samePage(site.url, previousUrl!);
          let assessment = assessSite(site.id, snapshot, expectedPage);
          const { challenge } = assessment;
          if (domRead && expectedPage && !challenge) {
            lastObservationReason ??= assessment.reason;
            readingDom = true;
            const result = await call('tab_evaluate', {
              tabId: site.tabId,
              expression: domRead.expression,
              timeoutMs: 1_000,
            });
            assessment = domRead.assess(result);
            readingDom = false;
          }
          lastObservationReason = assessment.reason;
          site.status = assessment.verdict;
          site.reason = assessment.reason;
          site.details = assessment.details;
          site.warnings = handoffImageWarning
            ? [handoffImageWarning, ...(assessment.warnings ?? [])]
            : assessment.warnings;
          site.score = assessment.score;
          site.tokenIssued = assessment.tokenIssued;
          site.observedVerdict = assessment.verdict;
          if (challenge) {
            site.reason =
              'Human authentication is required: ' + safeText(challenge);
            if (!withholdEvidence && !site.screenshot) {
              try {
                capture(
                  await connection.call('tab_screenshot', {
                    tabId: site.tabId,
                  }),
                );
              } catch (error) {
                handoffImageWarning = 'Handoff screenshot: ' + message(error);
                site.warnings = [handoffImageWarning, ...(site.warnings ?? [])];
                if (now() >= deadline) {
                  site.errors.push(message(error));
                }
              }
            }
            await call('profile_pause');
            ready = false;
            withholdEvidence = true;
            site.evidenceWithheld = true;
            if (now() >= deadline) {
              markDeadline();
            }
            persist(report);
            const confirmed = await (options.confirmHuman ?? confirmHuman)(
              site,
              challenge,
              signal,
            );
            if (now() >= deadline || !confirmed || signal?.aborted) {
              if (now() >= deadline) {
                markDeadline();
              } else {
                site.reason +=
                  '. The run ended before authentication was confirmed.';
              }
              halt = true;
              break;
            }
            humanAssisted = true;
            await call('profile_resume');
            await checkReady();
            controlObserved = false;
            site.screenshotFramed = undefined;
            continue;
          }
          if (now() >= deadline) {
            markDeadline();
            break;
          }
          if (
            site.screenshotControl &&
            !controlObserved &&
            expectedPage &&
            snapshot.replace(/[‘’]/g, "'").includes(site.screenshotHeading!)
          ) {
            checkAbort();
            const ref = observedButton(snapshot, site.screenshotControl);
            if (ref) {
              // Native locator clicks scroll the observed control into view before activating it.
              await call('tab_click', { tabId: site.tabId, ref });
              controlObserved = true;
              framePending = true;
              continue;
            }
          }
          if (site.id === '2captcha-demo' && expectedPage && !demoClicked) {
            const target = { role: 'button', name: 'Check' };
            if (observedButton(snapshot, target.name)) {
              const action = await call('tab_click', {
                tabId: site.tabId,
                target,
              });
              demoClicked = true;
              if (typeof action.snapshot !== 'string') {
                throw Error('MCP returned no action observation.');
              }
              // A bare comment has no snapshot header. A diff, even when empty, has one.
              if (!action.snapshot.startsWith('# ')) {
                actionView = parseToolText(action.snapshot);
              }
            } else {
              site.reason = 'The demo did not show its Check button.';
              await waitForPage({ target });
            }
            continue;
          }
          if (site.screenshotControl && !controlObserved && expectedPage) {
            site.status = 'INCONCLUSIVE';
            site.reason =
              'Waiting for an observed test-area control before capturing the result.';
          }
          persist(report);
          if (site.status !== 'INCONCLUSIVE') {
            if (site.status === 'ERROR') {
              site.errors.push(site.reason);
            }
            site.outcome = classifyOutcome(
              site.status !== 'ERROR',
              humanAssisted,
            );
            break;
          }
          if (now() >= deadline) {
            markDeadline();
            break;
          }
          if (expectedPage && site.id === 'pixelscan') {
            // Restart can appear while the Pixelscan result is incomplete.
            await waitForPage({ target: { role: 'button', name: 'Restart' } });
          }
          if (
            expectedPage &&
            resultMarker &&
            (fromAction || !snapshot.includes(resultMarker))
          ) {
            await waitForPage({ contains: resultMarker });
          } else {
            await wait(Math.min(poll, Math.max(0, deadline - now())), signal);
          }
        }
      } catch (error) {
        if (now() >= deadline) {
          markDeadline();
          site.errors.push(message(error));
        } else {
          site.status = toolFailure;
          site.reason = message(error);
          if (readingDom) {
            site.reason = site.name + ' DOM read: ' + site.reason;
          }
          if (domRead && !site.tabId) {
            site.reason += ' No tab was returned for page evidence.';
          }
          site.errors.push(site.reason);
        }
        try {
          if (now() < requestDeadline) {
            await checkReady();
          }
        } catch (error) {
          if (now() >= deadline) {
            markDeadline();
            site.errors.push(message(error));
          }
          halt = true;
          report.errors.push(message(error));
        }
      }
      // Prefer the image captured with the snapshot.
      if (
        !withholdEvidence &&
        !site.screenshot &&
        site.tabId &&
        ready &&
        !halt &&
        !signal?.aborted &&
        now() < requestDeadline
      ) {
        try {
          capture(
            await connection.call('tab_screenshot', { tabId: site.tabId }),
          );
        } catch (error) {
          lastImageError = message(error);
        }
        if (now() >= deadline) {
          markDeadline();
        }
      }
      if (!withholdEvidence && !site.screenshot && site.tabId) {
        const error =
          'Screenshot: ' + (lastImageError ?? 'No screenshot was captured.');
        site.errors.push(deadlineReached ? (lastImageError ?? error) : error);
        if (!deadlineReached) {
          if (site.status !== 'ERROR') {
            site.reason = domRead ? site.reason + ' ' + error : error;
          }
          site.status = toolFailure;
          site.outcome = 'incomplete';
        }
      }
      if (domRead || deadlineReached) {
        site.screenshot ??= previousScreenshot;
      }
      requestDeadline = Infinity;
      site.finishedAt = stamp();
      persist(report);
      log(site.status + ': ' + site.name + '. ' + site.reason);
      if (halt) {
        break;
      }
    }
    if (!halt && !signal?.aborted) {
      await checkReady();
      report.finalTabIds = tabIds(await call('tab_list'));
      const required = [
        ...report.initialTabIds,
        ...report.results.flatMap((site) => (site.tabId ? [site.tabId] : [])),
      ];
      if (required.some((id) => !report.finalTabIds!.includes(id))) {
        report.errors.push(
          'A pre-existing tab or suite tab disappeared during the run.',
        );
      }
    }
  } catch (error) {
    report.errors.push(stage + message(error));
  } finally {
    requestDeadline = Infinity;
    await finish();
  }
  return report;
}

export function parsePublicArgs(args: string[]): {
  help: boolean;
  site?: SiteId;
} {
  const flags = args.filter((argument) => argument !== '--');
  if (!flags.length) {
    return { help: false };
  }
  if (flags.length === 1 && ['--help', '-h'].includes(flags[0]!)) {
    return { help: true };
  }
  if (flags.length === 2 && flags[0] === '--site') {
    const site = PUBLIC_SITES.find(({ id }) => id === flags[1]);
    if (!site) {
      throw Error('Unknown public site ID.');
    }
    return { help: false, site: site.id };
  }
  throw Error(
    'Use: bun run test:public [--site <id>]. Existing profiles are not supported.',
  );
}

if (import.meta.main) {
  try {
    const args = parsePublicArgs(process.argv.slice(2));
    if (args.help) {
      console.log(
        'Use: PUBLIC_TEST_NETWORK=direct|proxy bun run test:public [--site <id>]\n' +
          'Site IDs: ' +
          PUBLIC_SITES.map(({ id }) => id).join(', ') +
          '\nSee docs/development/public-site-checks.md.',
      );
    } else {
      const networkMode = parsePublicNetwork(process.env.PUBLIC_TEST_NETWORK);
      const route =
        networkMode === 'proxy'
          ? dedicatedProxyInputs(process.env.PROXY_TEST_ENV, 'public')
          : undefined;
      const proxy = route?.PROXY_TEST_URL;
      const expected = route?.PROXY_TEST_EXPECTED_IP;
      const { home, release, needsProfile } = lockPublicProfile(
          process.env.PUBLIC_TEST_HOME,
          networkMode === 'proxy'
            ? { networkMode, proxy: proxy!, expected }
            : { networkMode },
        ),
        profile = PUBLIC_PROFILE;
      let mayBeRunning = false;
      const redact = proxy ? proxyRedactor([proxy]) : undefined;
      const secrets = join(home, 'secrets.env');
      const command = profileCommand.bind(null, home);
      const abort = new AbortController(),
        onInt = () => abort.abort('SIGINT'),
        onTerm = () => abort.abort('SIGTERM');
      process.once('SIGINT', onInt);
      process.once('SIGTERM', onTerm);
      const status = () => profileStatus(profile, home);
      try {
        const report = await runPublicSites({
          profile,
          home,
          networkMode,
          site: args.site,
          redact,
          signal: abort.signal,
          launch: async (environment, markStart, includesDomRead) => {
            if (proxy) {
              writePrivate(
                secrets,
                `PUBLIC_TEST_PROXY_URL=${JSON.stringify(proxy)}\n` +
                  (expected
                    ? `PUBLIC_TEST_EXPECTED_IP=${JSON.stringify(expected)}\n`
                    : ''),
              );
            }
            await command('setup', '--yes');
            if (needsProfile) {
              await command('profile', 'create', profile, '--direct');
            }
            Object.assign(environment, readReportRuntime(home));
            mayBeRunning = (await status()).phase !== 'stopped';
            if (mayBeRunning) {
              throw Error(
                'The public test profile must be stopped before launch.',
              );
            }
            if (includesDomRead) {
              await command('profile', 'config', profile, '--allow-scripts');
              environment.scriptsOptIn = `The dedicated public-check profile enables scripts for read-only Pixelscan and Turnstile DOM checks. Each check has a ${SITE_DEADLINE_MS / 1000}-second deadline.`;
            }
            markStart();
            mayBeRunning = true;
            const started = JSON.parse(await command('start', profile));
            if (typeof started.instanceId !== 'string' || !started.instanceId) {
              throw Error('Start did not return a browser lifetime ID.');
            }
            return started.instanceId;
          },
        });
        if (report.stopped) {
          mayBeRunning = false;
        }
        for (const error of report.errors) {
          console.error(error);
        }
        process.exitCode = report.interrupted
          ? 130
          : publicRunPassed(report, args.site)
            ? 0
            : 1;
      } finally {
        if (mayBeRunning) {
          mayBeRunning =
            (await status().catch(() => undefined))?.phase !== 'stopped';
        }
        try {
          if (!mayBeRunning && proxy) {
            rmSync(secrets, { force: true });
          }
        } finally {
          if (!mayBeRunning) {
            release();
          }
        }
        process.off('SIGINT', onInt);
        process.off('SIGTERM', onTerm);
      }
    }
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
