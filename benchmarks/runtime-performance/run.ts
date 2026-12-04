import { dlopen, ptr } from 'bun:ffi';
// Local runtime baseline. Run from the worktree root under the browser lock.
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import type { ToolResult } from '../../src/browser/catalog.ts';
import {
  readDarwinBsdInfo,
  readDarwinPidInfo,
} from '../../src/runtime/darwin-process.ts';
import type { Running } from '../../src/runtime/runtime.ts';
import type { Link, ProfileStatus } from '../../src/sdk/client.ts';
import { STELZ_VERSION } from '../../src/versions.ts';
import { fixture } from '../../tests/helpers/fixture.ts';
import { createTestHome } from '../../tests/helpers/test-home.ts';
import {
  classifyOutcome,
  readReportRuntime,
  reportEnvironment,
  writeReportPair,
} from '../shared/run-report.ts';

const ROOT = resolve(import.meta.dir, '../..');
const WINDOW_MS = 15_000;
const INTERVAL_MS = 500;
const actions = [
  'navigate',
  'snapshot',
  'click',
  'type',
  'scroll',
  'wait',
  'screenshot',
] as const;
const events = [
  'server started',
  'launching camoufox',
  'camoufox launched',
  'session created',
] as const;
const phaseNames = [
  'SDK entry to supervisor birth',
  'Supervisor birth to Node server birth',
  'Node server birth to listen',
  'Server listen to launcher entry',
  'Launcher entry to browser launched',
  'Browser launched to context prepared and verified',
  'Session created to Ready',
  'Ready to SDK return',
];
const roles = ['supervisor', 'server', 'browserDescendants'] as const;
type Action = (typeof actions)[number];
type ActionTimes = Partial<Record<Action, number>>;
type Role = (typeof roles)[number];
type Outcome = 'auto' | 'incomplete';
type Issue = {
  phase: string;
  reason: string;
  profileId?: string;
  repetition?: number;
  tier?: number;
  failedActionsMs?: ActionTimes;
};
type Startup = {
  kind: 'cold' | 'warm';
  wallMs?: number;
  markersEpochMs?: Record<string, number>;
  lifetimeId?: string;
  phasesMs?: Record<string, number>;
};
type LogEntry = {
  ts: string;
  msg: string;
  pid?: number;
  userId?: string;
};
type Repetition = {
  repetition: number;
  profileId: string;
  outcome: Outcome;
  starts: Startup[];
  acquisitionMs?: number;
  actionsMs: ActionTimes;
  failedActionsMs: ActionTimes;
};
type ProcessSample = {
  key: string;
  role: Role;
  rssBytes: number;
  cpuTicks: number;
};
type Usage = {
  rssBytes: number;
  cpuCorePercent: number;
  cpuTimeDeltaNs: number;
  processCount: number;
  unmatchedProcesses: number;
};
type ProfileUsage = {
  profileId: string;
  total: Usage;
  byRole: Record<Role, Usage>;
};
type ResourceSample = {
  elapsedMs: number;
  intervalMs: number;
  profiles: ProfileUsage[];
  total: Usage;
};
type Tier = {
  targetProfiles: number;
  attemptedProfiles: number;
  actualProfiles: number;
  outcome: Outcome;
  samples: ResourceSample[];
  cycles: Record<string, number>;
  cyclesWithinWindow: Record<string, number>;
  windowMs?: number;
};

const args = parseArgs({
  options: {
    repetitions: { type: 'string' },
    'max-profiles': { type: 'string' },
  },
});
function positiveInteger(value: string | undefined, flag: string) {
  const n = Number(value);
  assert(
    /^\d+$/.test(value ?? '') && Number.isSafeInteger(n) && n > 0,
    `Specify a positive integer for --${flag}.`,
  );
  return n;
}
const repetitions = positiveInteger(args.values.repetitions, 'repetitions');
const maxProfiles = positiveInteger(
  args.values['max-profiles'],
  'max-profiles',
);
const tiers = [1];
while (tiers.at(-1)! < maxProfiles) {
  tiers.push(Math.min(tiers.at(-1)! * 2, maxProfiles));
}

const output = mkdtempSync(join(tmpdir(), 'stelz-runtime-performance-'));
const loadStart = loadavg();
const startedAt = new Date().toISOString();
// Set the isolated service environment before any runtime module captures it.
for (const name of Object.keys(process.env)) {
  if (
    /^(stelz_|camofox_|camoufox_|proxy_|(?:http|https|all|no)_proxy$|node_options$)/i.test(
      name,
    )
  ) {
    delete process.env[name];
  }
}

function command(argv: string[]) {
  const result = Bun.spawnSync(argv, {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  assert(
    result.exitCode === 0,
    result.stderr.toString().trim() || `Failed to run ${argv.join(' ')}.`,
  );
  return result.stdout.toString().trim();
}
function errorText(error: unknown): string {
  if (error instanceof AggregateError) {
    return error.errors.map(errorText).join(' | ');
  }
  return error instanceof Error ? error.message : String(error);
}
function timestamp(epoch: string | undefined) {
  const match = /^darwin:(\d+):(\d+)$/.exec(epoch ?? '');
  assert(match, 'Missing Darwin process birth time.');
  return Number(match[1]) * 1000 + Number(match[2]) / 1000;
}
function* serverLogs(directory: string): Generator<LogEntry> {
  const logFile = join(directory, 'server.log');
  for (const path of [logFile + '.1', logFile]) {
    try {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (line.startsWith('{')) {
          yield JSON.parse(line);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}
function measureStartup(
  sample: Startup,
  profileId: string,
  home: string,
  running: Running,
  started: ProfileStatus,
  entryMs: number,
  returnMs: number,
  previousId?: string,
) {
  const directory = join(home, 'profiles', profileId);
  const statusFile = join(directory, 'status.json');
  const state = JSON.parse(readFileSync(statusFile, 'utf8'));
  assert(
    running.instanceId && running.instanceId !== previousId,
    'Start did not create a new service lifetime.',
  );
  assert(
    state.phase === 'ready' &&
      state.profileId === profileId &&
      state.instanceId === started.instanceId,
    'Ready evidence does not match the measured browser.',
  );
  sample.lifetimeId = running.instanceId;
  const supervisor = timestamp(running.supervisorStart);
  const server = timestamp(running.serverStart);
  const logs = [...serverLogs(directory)];
  const logStart = logs.findIndex(
    ({ msg, pid, ts }) =>
      msg === 'server started' &&
      pid === running.serverPid &&
      Date.parse(ts) >= server &&
      Date.parse(ts) <= returnMs,
  );
  assert(
    logStart >= 0,
    'Missing server-start marker for the owned Node process.',
  );
  const current = logs
    .slice(logStart)
    .filter(({ ts }) => Date.parse(ts) <= returnMs);
  const eventTimes = events.map((event) => {
    const matching = current.filter(
      ({ msg, userId }) =>
        msg === event && (event !== 'session created' || userId === profileId),
    );
    assert(
      matching.length === 1,
      `Expected one "${event}" marker for this lifetime. Found ${matching.length}.`,
    );
    return Date.parse(matching[0]!.ts);
  });
  const ready = statSync(statusFile).mtimeMs;
  const points = [entryMs, supervisor, server, ...eventTimes, ready, returnMs];
  sample.markersEpochMs = Object.fromEntries(
    [
      'sdkEntry',
      'supervisorBirth',
      'serverBirth',
      ...events,
      'readyStatusMtime',
      'sdkReturn',
    ].map((name, index) => [name, points[index]!]),
  );
  sample.phasesMs = Object.fromEntries(
    phaseNames.map((name, index) => {
      const delta = points[index + 1]! - points[index]!;
      // Date.now() and log timestamps have millisecond precision.
      assert(
        Number.isFinite(delta) && delta >= -1,
        `Out-of-order startup markers for ${name} (${delta} ms).`,
      );
      return [name, Math.max(0, delta)];
    }),
  );
}

function checkScreenshot(result: ToolResult) {
  const image = result.payload as {
    type?: string;
    mimeType?: string;
    data?: string;
  };
  assert(
    result.kind === 'image' &&
      image?.type === 'image' &&
      image.mimeType === 'image/png' &&
      typeof image.data === 'string' &&
      image.data.length > 0,
    'Screenshot did not return a nonempty PNG image.',
  );
}

function darwinSampler() {
  const { symbols: proc } = dlopen('/usr/lib/libproc.dylib', {
    proc_listchildpids: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
  });
  const { symbols: mach } = dlopen('/usr/lib/libSystem.B.dylib', {
    mach_timebase_info: { args: ['ptr'], returns: 'i32' },
  });
  const timebase = new Uint32Array(2);
  assert(
    mach.mach_timebase_info(ptr(timebase)) === 0 && timebase[0] && timebase[1],
    'Cannot read the Mach timebase.',
  );
  const nsPerTick = timebase[0] / timebase[1];

  // The layout of PROC_PIDTASKINFO comes from Darwin's sys/proc_info.h.
  const task = Buffer.alloc(96);
  function tree(record: Running, profileId: string) {
    const samples: ProcessSample[] = [];
    const seen = new Set<number>();
    function visit(
      pid: number,
      parent: number | undefined,
      role: Role,
      ownedStart?: string,
    ) {
      assert(
        !seen.has(pid),
        `${profileId}: process tree contains PID ${pid} twice.`,
      );
      seen.add(pid);
      const info = readDarwinBsdInfo(pid);
      const valid =
        info?.pid === pid &&
        !info.zombie &&
        (parent === undefined || info.parent === parent) &&
        readDarwinPidInfo(pid, 4, task);
      if (ownedStart) {
        assert(
          valid && info.start === ownedStart,
          `${profileId}: cannot sample the owned ${role} PID ${pid}.`,
        );
      }
      if (!valid) {
        return;
      } // A short-lived descendant can exit during the scan.
      samples.push({
        key: `${pid}:${info.start}`,
        role,
        rssBytes: Number(task.readBigUInt64LE(8)),
        cpuTicks: Number(task.readBigUInt64LE(16) + task.readBigUInt64LE(24)),
      });

      if (role === 'supervisor') {
        return;
      }
      let children = new Int32Array(32);
      let count = proc.proc_listchildpids(
        pid,
        ptr(children),
        children.byteLength,
      );
      while (count === children.length) {
        children = new Int32Array(children.length * 2);
        count = proc.proc_listchildpids(
          pid,
          ptr(children),
          children.byteLength,
        );
      }
      if (count < 0) {
        assert(
          !ownedStart,
          `${profileId}: cannot list children of the owned ${role} PID ${pid}.`,
        );
        return;
      }
      for (const child of children.subarray(0, count)) {
        visit(child, pid, 'browserDescendants');
      }
    }
    assert(
      record.pid &&
        record.supervisorStart &&
        record.serverPid &&
        record.serverStart,
      `${profileId}: missing owned process roots.`,
    );
    visit(record.pid, undefined, 'supervisor', record.supervisorStart);
    visit(record.serverPid, record.pid, 'server', record.serverStart);
    assert(
      roles.every((role) => samples.some((sample) => sample.role === role)),
      `${profileId}: process tree is missing the server or browser descendants.`,
    );
    return samples;
  }
  return {
    tree,
    nsPerTick,
    timebase: { numerator: timebase[0], denominator: timebase[1] },
  };
}

function sumUsage(items: Usage[]): Usage {
  return items.reduce(
    (sum, item) => ({
      rssBytes: sum.rssBytes + item.rssBytes,
      cpuCorePercent: sum.cpuCorePercent + item.cpuCorePercent,
      cpuTimeDeltaNs: sum.cpuTimeDeltaNs + item.cpuTimeDeltaNs,
      processCount: sum.processCount + item.processCount,
      unmatchedProcesses: sum.unmatchedProcesses + item.unmatchedProcesses,
    }),
    {
      rssBytes: 0,
      cpuCorePercent: 0,
      cpuTimeDeltaNs: 0,
      processCount: 0,
      unmatchedProcesses: 0,
    },
  );
}
function usage(
  before: ProcessSample[],
  after: ProcessSample[],
  intervalMs: number,
  nsPerTick: number,
): Usage {
  const prior = new Map(before.map(({ key, cpuTicks }) => [key, cpuTicks]));
  let ticks = 0,
    rssBytes = 0;
  for (const { key, cpuTicks, rssBytes: rss } of after) {
    const previous = prior.get(key);
    if (previous !== undefined) {
      assert(cpuTicks >= previous, 'Process CPU counter decreased.');
      ticks += cpuTicks - previous;
      prior.delete(key);
    }
    rssBytes += rss;
  }
  const cpuTimeDeltaNs = ticks * nsPerTick;
  return {
    rssBytes,
    cpuTimeDeltaNs,
    cpuCorePercent: cpuTimeDeltaNs / (intervalMs * 10_000),
    processCount: after.length,
    unmatchedProcesses: after.length - before.length + 2 * prior.size,
  };
}

const interruption = new AbortController();
const issues: Issue[] = [];
function issue(
  phase: string,
  error: unknown,
  context: Omit<Issue, 'phase' | 'reason'> = {},
) {
  if (interruption.signal.aborted && error === interruption.signal.reason) {
    return;
  }
  issues.push({ ...context, phase, reason: errorText(error) });
}
function interrupt(signal: 'SIGINT' | 'SIGTERM') {
  if (interruption.signal.aborted) {
    return;
  }
  const error = Error(`Benchmark interrupted by ${signal}.`);
  issue('interruption', error);
  interruption.abort(error);
  process.exitCode = signal === 'SIGINT' ? 130 : 143;
}
const onInterrupt = () => interrupt('SIGINT');
const onTerminate = () => interrupt('SIGTERM');
process.on('SIGINT', onInterrupt);
process.on('SIGTERM', onTerminate);
const runs: Repetition[] = [];
const resourceTiers: Tier[] = [];
const owned = new Set<string>();
const cpuInfo = cpus();
const environment = {
  stelzVersion: STELZ_VERSION,
  browserBuild: null as ReturnType<typeof readReportRuntime>['browserBuild'],
  osVersion: null as string | null,
  logicalCores: cpuInfo.length,
  bun: Bun.version,
  node: null as string | null,
  profileSetup: {
    storage: 'native',
    scriptsAllowed: false,
    typingMode: 'default',
  },
  networkMode: 'direct',
  machTimebase: null as ReturnType<typeof darwinSampler>['timebase'] | null,
};

let gitCommit: string | null = null;
let home: string | undefined;
let runPhase = 'environment';
let http: Awaited<ReturnType<typeof fixture>> | undefined;
try {
  assert(
    process.platform === 'darwin' && process.arch === 'arm64',
    'This benchmark requires native macOS arm64.',
  );
  gitCommit = command(['git', 'rev-parse', 'HEAD']);
  environment.osVersion = command(['/usr/bin/sw_vers', '-productVersion']);
  environment.node = command(['node', '--version']);
  const sampler = darwinSampler();
  environment.machTimebase = sampler.timebase;

  runPhase = 'setup';
  const serviceHome = (home = createTestHome('service', output));
  process.env.STELZ_HOME = serviceHome;
  const { projectCache } = await import('../../tests/helpers/runtime-cache.ts');
  const cache = projectCache();
  const { browserExecutable, isPreparedModel, pairedBrowser } =
    await import('../../src/browser/camoufox.ts');
  const { prepareGeoip } = await import('../../src/browser/geoip-setup.ts');
  const { setup } = await import('../../src/browser/setup.ts');
  process.env.CAMOUFOX_EXECUTABLE = browserExecutable(
    join(cache, 'browsers', pairedBrowser()),
  );
  const modelPath = join(cache, 'fpgen');
  assert(
    isPreparedModel(modelPath),
    `Missing or invalid prepared fingerprint model in ${modelPath}.`,
  );
  console.error('Building and staging the local runtime.');
  command([process.execPath, '--no-env-file', 'run', 'build']);
  await setup({
    // Skip the remote release plan. The configured browser is pinned, and both asset callbacks are local.
    yes: true,
    prepareGeoip: (stage) =>
      prepareGeoip(stage, cache, {
        progress: () => {},
        request: Object.assign(
          async () => {
            throw Error('Runtime performance setup uses local assets only.');
          },
          { preconnect: () => {} },
        ),
      }).catch((error) => {
        throw Error(
          `Missing or invalid location data in ${join(cache, 'geoip')}. Prepare the project cache with the browser suite. ${errorText(error)}`,
        );
      }),
    async prepareModel(stage) {
      const target = join(stage, 'fpgen');
      cpSync(modelPath, target, { recursive: true });
      assert(
        isPreparedModel(target),
        'The cached fingerprint model failed validation after staging.',
      );
      return 'reused';
    },
  });
  const { stelzVersion, browserBuild } = readReportRuntime(serviceHome);
  environment.stelzVersion = stelzVersion ?? STELZ_VERSION;
  environment.browserBuild = browserBuild;

  interruption.signal.throwIfAborted();
  runPhase = 'fixture';
  http = await fixture(0);
  const origin = http.url;
  const sdk = await import('../../src/sdk/index.ts');
  const { createSdk } = await import('../../src/sdk/client.ts');
  const { connectLocal } = await import('../../src/sdk/local-connection.ts');
  const { ensureProfile } =
    await import('../../src/profiles/profile-configuration.ts');
  const {
    assertRunning,
    running,
    status: runtimeStatus,
    stop: stopRuntime,
  } = await import('../../src/runtime/runtime.ts');

  async function create(profileId: string) {
    interruption.signal.throwIfAborted();
    const { created, profile } = await ensureProfile({
      id: profileId,
      direct: true,
    });
    if (created) {
      owned.add(profileId);
    }
    assert(
      created &&
        !profile.proxyEnv &&
        !profile.expectedIPEnv &&
        !profile.allowScripts,
      `${profileId}: expected a new direct profile with scripts off.`,
    );
  }
  async function stop(profileId: string) {
    assert(
      owned.has(profileId),
      `${profileId}: refusing to stop a profile this run did not create.`,
    );
    assert(
      (await stopRuntime(profileId)).phase === 'stopped',
      `${profileId}: stop did not finish cleanly.`,
    );
  }
  async function startReady(profileId: string) {
    interruption.signal.throwIfAborted();
    const status = await sdk.start(profileId);
    assert(
      status.phase === 'ready',
      `${profileId}: start returned ${status.phase}.`,
    );
    return status;
  }
  async function startup(
    profileId: string,
    sample: Startup,
    state: { phase: string },
    previousId?: string,
  ) {
    state.phase = `${sample.kind} start`;
    const entry = Date.now(),
      begin = performance.now();
    const status = await startReady(profileId);
    sample.wallMs = performance.now() - begin;
    const returned = Date.now();
    state.phase = `${sample.kind} startup evidence`;
    assertRunning(profileId);
    const record = running(profileId);
    assert(record, 'Missing owned process record.');
    measureStartup(
      sample,
      profileId,
      serviceHome,
      record,
      status,
      entry,
      returned,
      previousId,
    );
  }

  async function job(
    profileId: string,
    state: { phase: string; failedActionsMs: ActionTimes },
    end?: number,
    run?: Repetition,
    tier?: Tier,
  ) {
    interruption.signal.throwIfAborted();
    // The SDK has no Page.screenshot method. Use its existing link and lease for that tool call.
    let screenshot: ((tabId: string) => ReturnType<Link['call']>) | undefined;
    const client = createSdk(async (label) => {
      const link = await connectLocal(label);
      return {
        ...link,
        async call(name, data, signal) {
          const result = await link.call(name, data, signal);
          if (name === 'profile_acquire') {
            const { controlHandle } = result.payload as {
              controlHandle: string;
            };
            screenshot = (tabId) =>
              link.call('tab_screenshot', { profileId, controlHandle, tabId });
          }
          return result;
        },
      };
    });
    async function time<T>(
      action: Action,
      work: () => Promise<T>,
      verify?: (result: T) => void | Promise<void>,
    ) {
      interruption.signal.throwIfAborted();
      state.phase = action;
      const start = performance.now();
      let wallMs: number | undefined;
      try {
        const value = await work();
        wallMs = performance.now() - start;
        if (verify) {
          await verify(value);
        }
        if (run) {
          run.actionsMs[action] = wallMs;
        }
      } catch (error) {
        state.failedActionsMs[action] = wallMs ?? performance.now() - start;
        throw error;
      }
    }
    state.phase = 'acquire';
    const start = performance.now();
    await client.acquire(
      profileId,
      async (browser) => {
        if (run) {
          run.acquisitionMs = performance.now() - start;
        }
        interruption.signal.throwIfAborted();
        state.phase = 'tab list';
        const [tab, ...extra] = await browser.tabs();
        assert(tab && extra.length === 0, 'Expected one work tab.');
        const page = browser.page(tab.tabId);
        let cycles = 0;
        while (end === undefined ? cycles === 0 : performance.now() < end) {
          const marker = `${profileId}-${tier?.targetProfiles ?? 0}-${cycles + 1}-page`;
          const url = `${origin}/?profile=${marker}`;
          await time(
            'navigate',
            () => page.navigate(url),
            async () => {
              await time(
                'snapshot',
                () => page.snapshot(),
                (initial) => {
                  state.phase = 'snapshot verification';
                  assert(
                    initial.includes(`Camoufox acceptance fixture — ${marker}`),
                    `The snapshot did not show the fixture marker ${marker}.`,
                  );
                  assert(
                    initial.includes('Mark done') &&
                      initial.includes('Echo: none') &&
                      initial.includes('Scroll position: x=0 y=0'),
                    'The snapshot did not show the initial fixture state.',
                  );
                },
              );
            },
          );

          await time(
            'click',
            () => page.click('button', 'Mark done'),
            async () => {
              assert(
                (await page.snapshot()).includes('Marked'),
                'The click did not mark the item.',
              );
            },
          );

          let typed = '';
          await time(
            'type',
            () => page.type('textbox', 'Note', 'runtime benchmark'),
            async () => {
              typed = await page.snapshot();
              assert(
                typed.includes('Echo: runtime benchmark'),
                'The page did not echo the typed text.',
              );
            },
          );
          const scrollY = (text: string) =>
            Number(/Scroll position: x=\d+ y=(\d+)/.exec(text)?.[1]);
          await time(
            'scroll',
            () => page.scroll('down', 500),
            async () => {
              assert(
                scrollY(await page.snapshot()) > scrollY(typed),
                'The scroll did not move the feed down.',
              );
            },
          );

          await time('wait', () =>
            page.expectText('Echo: runtime benchmark', { timeoutMs: 2000 }),
          );
          assert(screenshot, 'Acquisition did not bind the screenshot call.');
          await time(
            'screenshot',
            () => screenshot!(tab.tabId),
            checkScreenshot,
          );
          cycles++;
          if (tier) {
            tier.cycles[profileId] = cycles;
          }
          if (tier && end !== undefined && performance.now() <= end) {
            tier.cyclesWithinWindow[profileId] = cycles;
          }
        }
        state.phase = 'release';
      },
      { label: 'Runtime performance benchmark' },
    );
  }

  try {
    runPhase = 'repetitions';
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      const profileId = `startup-${repetition}`;
      const run: Repetition = {
        repetition,
        profileId,
        outcome: 'incomplete',
        starts: [],
        actionsMs: {},
        failedActionsMs: {},
      };
      runs.push(run);
      const state = { phase: 'create', failedActionsMs: run.failedActionsMs };
      console.error(
        `Measuring startup and actions (${repetition}/${repetitions}).`,
      );
      try {
        await create(profileId);
        const cold: Startup = { kind: 'cold' };
        run.starts.push(cold);
        await startup(profileId, cold, state);
        state.phase = 'cold stop';
        await stop(profileId);
        const warm: Startup = { kind: 'warm' };
        run.starts.push(warm);
        await startup(profileId, warm, state, cold.lifetimeId);
        await job(profileId, state, undefined, run);
        run.outcome = 'auto';
      } catch (error) {
        issue(state.phase, error, { repetition, profileId });
      } finally {
        if (owned.has(profileId)) {
          try {
            await stop(profileId);
            owned.delete(profileId);
          } catch (error) {
            run.outcome = 'incomplete';
            issue('cleanup stop', error, { repetition, profileId });
          }
        }
      }
      if (owned.size || interruption.signal.aborted) {
        break;
      }
    }

    runPhase = 'resource ladder';
    const active = new Map<
      string,
      { record: Running; browserInstanceId: string }
    >();
    function checkTierReady(tier: Tier) {
      const ready = [];
      for (const [id, { record, browserInstanceId }] of active) {
        try {
          const status = runtimeStatus(id);
          assert(
            status.phase === 'ready',
            `Profile status is ${status.phase}.`,
          );
          assert(
            'instanceId' in status &&
              status.instanceId === browserInstanceId &&
              running(id)?.instanceId === record.instanceId,
            'Ready status does not match the measured lifetime.',
          );
          ready.push({ id, tree: sampler.tree(record, id) });
        } catch (error) {
          issue('resource readiness', error, {
            tier: tier.targetProfiles,
            profileId: id,
          });
        }
      }
      tier.actualProfiles = ready.length;
      return ready;
    }
    for (const targetProfiles of owned.size ? [] : tiers) {
      if (interruption.signal.aborted) {
        break;
      }
      console.error(`Measuring ${targetProfiles} active profiles.`);
      const tier: Tier = {
        targetProfiles,
        attemptedProfiles: active.size,
        actualProfiles: 0,
        outcome: 'incomplete',
        samples: [],
        cycles: {},
        cyclesWithinWindow: {},
      };
      resourceTiers.push(tier);
      const issueCount = issues.length;
      let profileId: string | undefined;
      let phase = 'create';
      try {
        while (active.size < targetProfiles) {
          profileId = `load-${active.size + 1}`;
          tier.attemptedProfiles++;
          phase = 'create';
          await create(profileId);
          phase = 'start';
          const started = await startReady(profileId);
          const record = running(profileId);
          assert(
            record && typeof started.instanceId === 'string',
            'Missing process record or browser lifetime from start.',
          );
          active.set(profileId, {
            record,
            browserInstanceId: started.instanceId,
          });
        }
      } catch (error) {
        issue(phase, error, { tier: targetProfiles, profileId });
      }

      let before = checkTierReady(tier);
      if (
        tier.actualProfiles < targetProfiles ||
        issues.length !== issueCount
      ) {
        break;
      }

      try {
        let last = performance.now();
        const begin = last,
          end = begin + WINDOW_MS;
        const jobs = Array.from(active.keys(), async (id) => {
          const failedActionsMs: ActionTimes = {};
          const state = { phase: 'acquire', failedActionsMs };
          tier.cycles[id] = 0;
          tier.cyclesWithinWindow[id] = 0;
          try {
            await job(id, state, end, undefined, tier);
          } catch (error) {
            issue(state.phase, error, {
              tier: targetProfiles,
              profileId: id,
              failedActionsMs: Object.keys(failedActionsMs).length
                ? failedActionsMs
                : undefined,
            });
          }
        });
        try {
          // Start each interval at the last read. A late wake never adds catch-up reads.
          while (last + INTERVAL_MS < end) {
            await Bun.sleep(
              Math.max(0, last + INTERVAL_MS - performance.now()),
            );
            interruption.signal.throwIfAborted();
            if (performance.now() >= end) {
              break;
            }
            const after = Array.from(active, ([id, { record }]) => ({
              id,
              tree: sampler.tree(record, id),
            }));
            const now = performance.now();
            if (now > end) {
              break;
            }
            const intervalMs = now - last;
            const profiles = after.map(({ id, tree }, index) => {
              const byRole = Object.fromEntries(
                roles.map((role) => [
                  role,
                  usage(
                    before[index]!.tree.filter(
                      (process) => process.role === role,
                    ),
                    tree.filter((process) => process.role === role),
                    intervalMs,
                    sampler.nsPerTick,
                  ),
                ]),
              ) as Record<Role, Usage>;
              return {
                profileId: id,
                byRole,
                total: sumUsage(Object.values(byRole)),
              };
            });
            tier.samples.push({
              elapsedMs: now - begin,
              intervalMs,
              profiles,
              total: sumUsage(profiles.map(({ total }) => total)),
            });
            tier.windowMs = now - begin;
            before = after;
            last = now;
          }
          assert(
            tier.samples.length > 0,
            'No resource sample finished inside the window.',
          );
        } catch (error) {
          issue('resource sample', error, { tier: targetProfiles });
        } finally {
          // A running action may finish outside the resource window. Its SDK job releases control before stop.
          await Promise.all(jobs);
        }
        for (const [id, count] of Object.entries(tier.cyclesWithinWindow)) {
          if (!count) {
            issue(
              'resource workload',
              'No workload cycle finished inside the sampling window.',
              {
                tier: targetProfiles,
                profileId: id,
              },
            );
          }
        }
      } finally {
        checkTierReady(tier);
      }
      if (issues.length === issueCount) {
        tier.outcome = 'auto';
      }
      if (tier.outcome === 'incomplete') {
        break;
      }
    }
  } finally {
    for (const profileId of owned) {
      try {
        await stop(profileId);
        owned.delete(profileId);
      } catch (error) {
        issue('cleanup stop', error, { profileId });
      }
    }
  }
} catch (error) {
  issue(runPhase, error);
} finally {
  try {
    await http?.stop();
    if (home && !issues.length) {
      rmSync(home, { recursive: true });
    }
  } catch (error) {
    issue('cleanup fixture or home', error);
  }
}

function stats(values: Array<number | undefined>) {
  const sorted = values
    .filter((value) => value !== undefined)
    .sort((a, b) => a - b);
  const count = sorted.length;
  if (!count) {
    return { count: 0, median: null, min: null, max: null };
  }
  const median =
    (sorted[Math.floor((count - 1) / 2)]! + sorted[Math.floor(count / 2)]!) / 2;
  return { count, median, min: sorted[0]!, max: sorted[count - 1]! };
}
function usageStats(values: Usage[]) {
  return {
    cpuCorePercent: stats(values.map(({ cpuCorePercent }) => cpuCorePercent)),
    rssBytes: stats(values.map(({ rssBytes }) => rssBytes)),
  };
}
const startups = (['cold', 'warm'] as const).map((kind) => {
  const samples = runs.flatMap(({ starts }) =>
    starts.filter((sample) => sample.kind === kind),
  );
  return {
    kind,
    wallMs: stats(samples.map(({ wallMs }) => wallMs)),
    phasesMs: Object.fromEntries(
      phaseNames.map((name) => [
        name,
        stats(samples.map(({ phasesMs }) => phasesMs?.[name])),
      ]),
    ),
  };
});
const acquisitionMs = stats(runs.map((run) => run.acquisitionMs));
const actionsMs = Object.fromEntries(
  actions.map((name) => [name, stats(runs.map((run) => run.actionsMs[name]))]),
);
const tierStats = resourceTiers.map(({ targetProfiles, outcome, samples }) => ({
  targetProfiles,
  outcome,
  total: usageStats(samples.map(({ total }) => total)),
  profiles: Object.fromEntries(
    Object.entries(
      Object.groupBy(
        samples.flatMap(({ profiles }) => profiles),
        ({ profileId }) => profileId,
      ),
    ).map(([id, values]) => [
      id,
      usageStats(values!.map(({ total }) => total)),
    ]),
  ),
  byRole: Object.fromEntries(
    roles.map((role) => [
      role,
      usageStats(
        samples.map(({ profiles }) =>
          sumUsage(profiles.map(({ byRole }) => byRole[role])),
        ),
      ),
    ]),
  ),
}));
const largestLatencyCosts = [
  ...startups.flatMap(({ kind, phasesMs }) =>
    Object.entries(phasesMs).map(([name, value]) => ({
      name: `${kind} startup — ${name}`,
      ...value,
    })),
  ),
  { name: 'acquisition', ...acquisitionMs },
  ...Object.entries(actionsMs).map(([name, value]) => ({ name, ...value })),
]
  .filter(({ median }) => median !== null)
  .sort((a, b) => b.median! - a.median!)
  .slice(0, 3);
const highestSuccessfulTier =
  resourceTiers.findLast(({ outcome }) => outcome === 'auto')?.targetProfiles ??
  null;
const report = {
  schemaVersion: 2,
  outcome: classifyOutcome(issues.length === 0),
  startedAt,
  finishedAt: new Date().toISOString(),
  environment: { ...reportEnvironment(gitCommit, cpuInfo), ...environment },
  loadAverage: { minutes: [1, 5, 15], start: loadStart, end: loadavg() },
  parameters: {
    repetitions,
    maxProfiles,
    tiers,
    windowMs: WINDOW_MS,
    intervalMs: INTERVAL_MS,
  },
  highestSuccessfulTier,
  repetitions: runs,
  tiers: resourceTiers,
  issues,
  statistics: { startups, acquisitionMs, actionsMs, tiers: tierStats },
  largestLatencyCosts,
  ...(issues.length && home ? { diagnosticHome: home } : {}),
};
const { architecture, cpuModel, browserBuild } = report.environment;
const browserLabel =
  [browserBuild?.version, browserBuild?.build].filter(Boolean).join('-') ||
  browserBuild?.release ||
  'unavailable';
const ms = (value: number | null) => (value === null ? '—' : value.toFixed(1));
const gib = (value: number | null) =>
  value === null ? '—' : (value / 2 ** 30).toFixed(2);
const markdown = [
  '# Stelz runtime performance',
  '',
  `${environment.stelzVersion} at ${gitCommit ?? 'unknown commit'} with Camoufox ${browserLabel}.`,
  `${cpuModel} · macOS ${environment.osVersion} · ${architecture}.`,
  '',
  `Outcome **${report.outcome}**. Completed ${runs.filter(({ outcome }) => outcome === 'auto').length}/${repetitions} repetitions.`,
  `Highest successful tier **${highestSuccessfulTier ?? 'none'}**.`,
  '',
  `Cold SDK start median ${ms(startups[0]!.wallMs.median)} ms. Warm SDK start median ${ms(startups[1]!.wallMs.median)} ms.`,
  '',
  '## Three largest latency costs',
  '',
  ...largestLatencyCosts.map(
    ({ name, median, min, max, count }, index) =>
      `${index + 1}. ${name} — median ${ms(median)} ms (range ${ms(min)}–${ms(max)} ms, n=${count}).`,
  ),
  ...(largestLatencyCosts.length ? [] : ['No latency samples.']),
  '',
  '## Active resources',
  '',
  '| Target | Attempted | Ready | Outcome | Samples | Median CPU (core %) | Median RSS (GiB) |',
  '| ---: | ---: | ---: | --- | ---: | ---: | ---: |',
  ...resourceTiers.map(
    (tier, index) =>
      `| ${tier.targetProfiles} | ${tier.attemptedProfiles} | ${tier.actualProfiles} | ${tier.outcome} | ${tier.samples.length} | ${ms(tierStats[index]!.total.cpuCorePercent.median)} | ${gib(tierStats[index]!.total.rssBytes.median)} |`,
  ),
  '',
  ...tierStats
    .filter(({ targetProfiles }) => targetProfiles === highestSuccessfulTier)
    .map(
      ({ byRole, total }) =>
        `At the highest successful tier, peak total RSS was ${gib(total.rssBytes.max)} GiB and peak CPU was ${ms(total.cpuCorePercent.max)} core %. Browser descendants used a median ${gib(byRole.browserDescendants!.rssBytes.median)} GiB and ${ms(byRole.browserDescendants!.cpuCorePercent.median)} core %.`,
    ),
  '',
  'RSS is summed across processes and can count shared pages more than once.',
  ...(issues.length
    ? [
        '',
        '## Incomplete stages',
        '',
        ...issues.map(({ phase, reason, profileId, repetition, tier }) => {
          const serverLog =
            profileId && report.diagnosticHome
              ? join(
                  basename(report.diagnosticHome),
                  'profiles',
                  profileId,
                  'server.log',
                )
              : undefined;
          const link =
            serverLog && existsSync(join(output, serverLog))
              ? ` [Server log](${serverLog})`
              : '';
          return `- ${[repetition && `repetition ${repetition}`, tier && `tier ${tier}`, profileId, phase].filter(Boolean).join(' / ')} — ${reason
            .split('\nCall log:', 1)[0]!
            .replace(/\n<(?:launching|launched)>[^\n]*/g, '')
            .replace(/\s+/g, ' ')
            .trim()}${link}`;
        }),
      ]
    : []),
  '',
].join('\n');
const paths = writeReportPair(
  join(output, 'runtime-performance'),
  report,
  markdown,
);
console.log(paths.json);
console.log(paths.markdown);
process.off('SIGINT', onInterrupt);
process.off('SIGTERM', onTerminate);
process.exitCode ??= issues.length ? 1 : 0;
