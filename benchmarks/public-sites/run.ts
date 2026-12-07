// Opt-in live checks through the same MCP connection used by browser clients.
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { publicScript } from '#benchmarks/experiments.ts';
import type { SiteId } from '#benchmarks/public-sites/sites/index.ts';
import { profileLauncher } from '#benchmarks/shared/profile-launcher.ts';
import {
  readReportRuntime,
  reportDirectory,
  reportEnvironment,
  type RunOutcome,
} from '#benchmarks/shared/run-report.ts';
import { STELZ_VERSION } from '#src/versions.ts';
import { dedicatedProxyInputs } from '#tests/helpers/dedicated-proxy.ts';
import { routeProfileTools } from '#tests/helpers/mcp-client.ts';
import { proxyRedactor } from '#tests/helpers/proxy-acceptance-helpers.ts';
import { assertTestHome } from '#tests/helpers/test-home.ts';

import {
  type Call,
  checkSite,
  errorMessage,
  textResult,
  uuid,
  writePrivate,
} from './check-site.ts';
import {
  lockPublicProfile,
  type NetworkMode,
  parsePublicNetwork,
  PUBLIC_PROFILE,
} from './profile.ts';

const SITES = publicScript.tasks;
import { persist } from './report.ts';
import { type Verdict } from './site.ts';

const ROOT = resolve(import.meta.dir, '../..');
const cliArgs = [
  '--no-env-file',
  process.env.STELZ_TEST_CLI || join(ROOT, 'src/cli/cli.ts'),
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
  startedAt?: string;
  finishedAt?: string;
  snapshot?: string;
  screenshot?: string;
  warnings?: string[];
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
export type RunOptions = {
  profile: string;
  home: string;
  networkMode: NetworkMode;
  site?: SiteId;
  launch?: (
    environment: PublicReport['environment'],
    markStart: () => void,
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
  /** Resolved from MCP status before the checks. Default false. */
  humanHandoff?: boolean;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  log?: (message: string) => void;
};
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

export function publicRunPassed(report: PublicReport, site?: SiteId): boolean {
  const expectedIds = site ? [site] : SITES.map(({ id }) => id);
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
        (site.evidenceWithheld || (!!site.screenshot && !!site.snapshot)),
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
  const child = Bun.spawn([process.execPath, ...cliArgs, ...args], {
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

async function connectMcp(
  profile: string,
  home: string,
): Promise<PublicConnection> {
  const client = routeProfileTools(
    new Client({ name: 'stelz-public-sites', version: STELZ_VERSION }),
    profile,
  );
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...cliArgs, 'mcp', '--tools', 'core,tab_evaluate'],
        env: serviceEnvironment(home),
        stderr: 'inherit',
      }),
    );
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  return {
    call: (name, args, timeout = 180_000) =>
      client.callTool({ name, arguments: args }, undefined, {
        timeout,
      }) as Promise<ToolReply>,
    close: () => client.close(),
  };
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

async function checkReady(report: PublicReport, call: Call) {
  const status = await call('profile_status');
  if (
    status.profileId !== report.profile ||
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
    (report.initialInstanceId && status.instanceId !== report.initialInstanceId)
  ) {
    throw Error('The selected Camoufox browser lifetime changed.');
  }
  const proxied = report.environment.networkMode === 'proxy';
  if (
    status.verificationRequired !== proxied ||
    (proxied && status.verificationStatus !== 'verified')
  ) {
    throw Error(
      'Profile network verification does not match the public test mode.',
    );
  }
  return status;
}

const activePhases = ['ready', 'paused', 'blocked', 'verification_failed'];
const stoppablePhases = [...activePhases, 'stopping', 'stopped'];
async function finishRun(
  report: PublicReport,
  options: RunOptions,
  connection: PublicConnection | undefined,
  acquired: boolean,
  startAttempted: boolean,
  stamp: () => string,
  message: (error: unknown) => string,
  log: (message: string) => void,
) {
  const { profile, serviceHome: home, initialInstanceId } = report;
  const attempt = async (stage: string, action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      report.errors.push(stage + ': ' + message(error));
    }
  };
  const saveFinished = () => {
    if (options.signal?.aborted) {
      report.interrupted = message(options.signal.reason);
    }
    report.finishedAt = stamp();
    return attempt('Report', () => persist(report));
  };
  // Save evidence before the lifecycle command closes the browser.
  await saveFinished();

  const status = async () =>
    textResult(await connection!.call('profile_status', {}));
  const recordLifetime = (current: Record<string, unknown>) => {
    report.finalInstanceId =
      typeof current.instanceId === 'string' ? current.instanceId : undefined;
    return (
      current.profileId === profile &&
      report.finalInstanceId === initialInstanceId
    );
  };
  if (acquired || startAttempted) {
    const shutdownStatus = acquired
      ? status
      : () => (options.status ?? profileStatus)(profile, home);
    await attempt('Stop', async () => {
      const current = await shutdownStatus();
      const original = recordLifetime(current);
      if (
        current.profileId !== profile ||
        (initialInstanceId &&
          (!original ||
            current.controlError ||
            !stoppablePhases.includes(String(current.phase))))
      ) {
        throw Error(
          'The original Camoufox browser lifetime cannot be verified. No stop was requested.',
        );
      }
      // Keep control through shutdown. After a failed start, the CLI verifies process ownership.
      if (current.phase !== 'stopped') {
        if (options.stop) {
          await options.stop(profile, home);
        } else {
          await profileCommand(home, 'stop', profile);
        }
      }
      const stopped = await shutdownStatus();
      if (
        stopped.profileId !== profile ||
        stopped.phase !== 'stopped' ||
        stopped.controlError ||
        (initialInstanceId && stopped.instanceId !== initialInstanceId)
      ) {
        throw Error('The selected Camoufox browser did not confirm shutdown.');
      }
      report.stopped = true;
      // Shutdown ends the controller lease.
      report.released = acquired;
      log('Stopped Camoufox profile: ' + profile + '.');
    });
    if (acquired && !report.stopped) {
      await attempt('Release', async () => {
        const reply = textResult(await connection!.call('profile_release', {}));
        if (reply.released !== true) {
          throw Error('The profile did not acknowledge controller release.');
        }
        report.released = true;
      });
    }
  } else if (connection && initialInstanceId) {
    await attempt('Final status', async () => {
      const current = await status();
      if (
        !recordLifetime(current) ||
        !activePhases.includes(String(current.phase))
      ) {
        report.errors.push(
          'The original Camoufox browser lifetime was not preserved.',
        );
      }
    });
  }
  await attempt('Disconnect', () => connection?.close());
  await saveFinished();
}

export async function runPublicSites(
  options: RunOptions,
): Promise<PublicReport> {
  const { profile, signal, now = Date.now, log = console.log } = options;
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(profile)) {
    throw Error('Select a valid disposable test profile ID.');
  }
  const sites = options.site
    ? SITES.filter(({ id }) => id === options.site)
    : SITES;
  if (!sites.length) {
    throw Error('Unknown public site ID.');
  }
  const stamp = () => new Date(now()).toISOString();
  const home = assertTestHome(options.home);
  const outputDir = resolve(
    options.outputDir ?? reportDirectory('public-sites-'),
  );
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const report: PublicReport = {
    schemaVersion: 2,
    environment: publicEnvironment(options.networkMode),
    limitation: 'A pass does not guarantee immunity from detection.',
    browser: 'Camoufox',
    profile,
    serviceHome: home,
    outputDir,
    startedAt: stamp(),
    released: false,
    stopped: false,
    initialTabIds: [],
    errors: [],
    results: sites.map(({ id, name, url }) => ({
      id,
      name,
      url,
      status: 'INCONCLUSIVE',
      outcome: 'incomplete',
      reason: 'The run ended before this check started.',
      details: {},
      errors: [],
    })),
  };
  persist(report);
  for (const file of ['report.json', 'report.md']) {
    log('Report: ' + join(outputDir, file));
  }
  const message = (error: unknown) => {
    const text = errorMessage(error);
    return (options.redact?.(text) ?? text).replace(
      /([?&]token=)[^\s'"&#]+/gi,
      '$1[redacted]',
    );
  };
  let connection: PublicConnection | undefined;
  let startAttempted = false;
  let acquired = false;
  let stage = '';
  try {
    signal?.throwIfAborted();
    if (options.launch) {
      stage = 'Launch: ';
      report.initialInstanceId = await options.launch(
        report.environment,
        () => {
          startAttempted = true;
        },
      );
    }
    stage = '';
    const client = (connection = await (
      options.connect ?? (() => connectMcp(profile, home))
    )());
    const call: Call = async (name, args = {}) => {
      signal?.throwIfAborted();
      return textResult(await client.call(name, args));
    };
    const ready = await checkReady(report, call);
    report.initialInstanceId = ready.instanceId as string;
    const humanHandoff = ready.humanHandoff === true;
    const lease = await call('profile_acquire');
    if (typeof lease.controlHandle !== 'string' || !lease.controlHandle) {
      throw Error('The profile did not return a control handle.');
    }
    acquired = true;
    report.initialTabIds = tabIds(await call('tab_list'));
    persist(report);

    let halt = false;
    let withholdEvidence = false;
    for (const [index, rules] of sites.entries()) {
      signal?.throwIfAborted();
      const site = report.results[index]!;
      site.startedAt = stamp();
      site.evidenceWithheld = withholdEvidence || undefined;
      log('Checking ' + site.name + ' in Camoufox...');
      halt = await checkSite({
        site,
        rules,
        report,
        client,
        options: { ...options, humanHandoff },
        message,
        checkReady: (call) => checkReady(report, call),
      });
      withholdEvidence = !!site.evidenceWithheld;
      site.finishedAt = stamp();
      persist(report);
      log(site.status + ': ' + site.name + '. ' + site.reason);
      if (halt) {
        break;
      }
    }
    if (!halt && !signal?.aborted) {
      await checkReady(report, call);
      const finalTabIds = (report.finalTabIds = tabIds(await call('tab_list')));
      const required = [
        ...report.initialTabIds,
        ...report.results.flatMap(({ tabId }) => (tabId ? [tabId] : [])),
      ];
      if (required.some((id) => !finalTabIds.includes(id))) {
        report.errors.push(
          'A pre-existing tab or suite tab disappeared during the run.',
        );
      }
    }
  } catch (error) {
    report.errors.push(stage + message(error));
  } finally {
    await finishRun(
      report,
      options,
      connection,
      acquired,
      startAttempted,
      stamp,
      message,
      log,
    );
  }
  return report;
}

export function parsePublicArgs(args: string[]): {
  help: boolean;
  site?: SiteId;
} {
  const [flag, id, ...extra] = args.filter((argument) => argument !== '--');
  if (flag === undefined) {
    return { help: false };
  }
  if (id === undefined && (flag === '--help' || flag === '-h')) {
    return { help: true };
  }
  if (flag === '--site' && id !== undefined && !extra.length) {
    const site = SITES.find((site) => site.id === id);
    if (!site) {
      throw Error('Unknown public site ID.');
    }
    return { help: false, site: site.id };
  }
  throw Error(
    'Use: bun run bench:public [--site <id>]. Existing profiles are not supported.',
  );
}

if (import.meta.main) {
  try {
    const args = parsePublicArgs(process.argv.slice(2));
    if (args.help) {
      console.log(
        'Use: PUBLIC_TEST_NETWORK=direct|proxy bun run bench:public [--site <id>]\n' +
          'Site IDs: ' +
          SITES.map(({ id }) => id).join(', ') +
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
      const launcher = profileLauncher(
        {
          async create(id) {
            const created = JSON.parse(
              await command('profile', 'create', id, '--direct', '--json'),
            );
            return {
              created: created.created === true,
              valid:
                created.profile?.storage === 'native' &&
                created.profile.proxyConfigured === false,
            };
          },
          async start(id) {
            return JSON.parse(await command('start', id));
          },
          async stop(id) {
            const stopped = JSON.parse(await command('stop', id));
            return stopped.phase === 'stopped';
          },
        },
        abort.signal,
      );
      try {
        const report = await runPublicSites({
          profile,
          home,
          networkMode,
          site: args.site,
          redact,
          signal: abort.signal,
          stop: async (id) => {
            if (!(await launcher.stop(id))) {
              throw Error('The benchmark profile did not confirm shutdown.');
            }
          },
          launch: async (environment, markStart) => {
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
              await launcher.create(profile);
            } else {
              launcher.adopt(profile);
            }
            Object.assign(environment, readReportRuntime(home));
            mayBeRunning = (await status()).phase !== 'stopped';
            if (mayBeRunning) {
              throw Error(
                'The public test profile must be stopped before launch.',
              );
            }
            await command('profile', 'config', profile, '--allow-scripts');
            environment.scriptsOptIn =
              'The dedicated public-check profile enables scripts for read-only DOM checks on every site. Sites whose results a script could change are read once after a script-free completion signal. Each check has a 120-second deadline.';
            markStart();
            mayBeRunning = true;
            const started = await launcher.start(profile);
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
        if (!mayBeRunning) {
          try {
            if (proxy) {
              rmSync(secrets, { force: true });
            }
          } finally {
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
