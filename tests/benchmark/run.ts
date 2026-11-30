import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  arch,
  cpus,
  homedir,
  platform,
  release,
  tmpdir,
  totalmem,
} from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { STELZ_VERSION } from '../../src/versions.ts';
import { useRuntimeCache } from '../helpers/runtime-cache.ts';
import { assertTestHome, createTestHome } from '../helpers/test-home.ts';
import {
  capability,
  countInterventions,
  type Interaction,
  type NativeEvidence,
  outcome,
  type RankingExclusion,
  readNative,
  type Selection,
  summarize,
  usageOf,
} from './evidence.ts';
import { startFixture } from './fixture.ts';
import {
  taskCatalog,
  type TaskInput,
  uploadBytes,
  uploadName,
  type WorkflowId,
  workflowIds,
} from './workflows.ts';

const schemaVersion = 1;
const root = resolve(import.meta.dir, '../..');
const cli = [process.execPath, '--no-env-file', join(root, 'src/cli/cli.ts')];
const defaults: Selection = {
  harness: 'bb',
  provider: 'acp-opencode',
  model: 'opencode-go/deepseek-v4.1-flash',
  reasoning: 'low',
};

function options(args: string[]) {
  const selection = { ...defaults },
    workflows = new Set<WorkflowId>();
  let repetitions = 1,
    timeoutSeconds = 300,
    list = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--list') {
      list = true;
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith('--')) {
      throw Error(`Expected a value for ${flag}.`);
    }
    if (flag === '--workflow') {
      if (!workflowIds.includes(value as WorkflowId)) {
        throw Error('Unknown workflow ID. Run with --list.');
      }
      workflows.add(value as WorkflowId);
    } else if (flag === '--repetitions' || flag === '--timeout-seconds') {
      const n = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
        throw Error(`Use a positive integer for ${flag}.`);
      }
      if (flag === '--repetitions') {
        repetitions = n;
      } else {
        timeoutSeconds = n;
      }
    } else {
      const key = flag?.slice(2) as keyof Selection;
      if (!flag?.startsWith('--') || !Object.hasOwn(selection, key)) {
        throw Error('Unknown benchmark option.');
      }
      selection[key] = value;
    }
  }
  if (selection.harness !== 'bb') {
    throw Error('The benchmark supports the bb harness.');
  }
  return {
    selection,
    workflows: workflowIds.filter((id) => !workflows.size || workflows.has(id)),
    repetitions,
    timeoutSeconds,
    list,
  };
}

class AttemptFailure extends Error {}
class CommandFailure extends Error {
  constructor(readonly code: string | null) {
    super('Command failed');
  }
}

async function command(
  args: string[],
  config: {
    env?: Record<string, string>;
    input?: string;
    timeout?: number;
    signal?: AbortSignal;
  } = {},
) {
  const timeout = AbortSignal.timeout(config.timeout ?? 60_000);
  config.signal?.throwIfAborted();
  const p = Bun.spawn(args, {
    cwd: root,
    // Finish in-flight lifecycle commands even if the terminal interrupts the runner.
    detached: true,
    env: config.env,
    stdin: config.input === undefined ? 'ignore' : Buffer.from(config.input),
    stdout: 'pipe',
    stderr: 'ignore',
    signal: config.signal ? AbortSignal.any([timeout, config.signal]) : timeout,
    killSignal: config.signal ? 'SIGKILL' : 'SIGTERM',
  });
  const [out, exit] = await Promise.all([
    new Response(p.stdout).text(),
    p.exited,
  ]);
  config.signal?.throwIfAborted();
  if (exit) {
    let code: string | null = null;
    try {
      const value: unknown = JSON.parse(out).error?.code;
      if (typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value)) {
        code = value;
      }
    } catch {
      /* This command has no machine-readable error. */
    }
    throw new CommandFailure(code);
  }
  return out;
}
function bbClient(run: typeof command) {
  return async <T>(
    args: string[],
    config?: Parameters<typeof command>[1],
  ): Promise<T> => JSON.parse(await run(['bb', ...args, '--json'], config));
}

type Event = {
  seq: number;
  type: string;
  data: {
    providerThreadId?: string;
    status?: string;
    execution?: {
      model?: string;
      reasoningLevel?: string;
      permissionMode?: string;
    };
  };
};
type Thread = {
  thread: {
    providerId: string;
    visibility: string;
    title: string;
  };
  environment: { path: string; hostId: string } | null;
};
function completedTurns(events: Event[]) {
  return events.filter(
    ({ type, data }) =>
      type === 'turn/completed' && data.status === 'completed',
  ).length;
}

function prompt(
  id: WorkflowId,
  input: TaskInput & { profileId: string },
  turn: 1 | 2,
) {
  return [
    'Use only Stelz MCP for this task. In OpenCode, use the tool dispatcher only to call Stelz.',
    'For every dispatcher search, set namespace to "stelz". Read the tool schema before you call an unfamiliar tool.',
    'Do not use browser alternatives, shell, fetch, page scripts, or filesystem tools.',
    'Use only the given loopback fixture and profile. Use no other MCP server.',
    `Call profile_list first. Use only profile ${input.profileId}, which the operator started.`,
    'Call profile_acquire. Pass the profile ID and handle from this connection to each owned tool.',
    'Pass the tabId from tab_list and the full fixture URL to tab_navigate.',
    'Read a fresh snapshot after navigation or on a new tab. Read action diffs after actions.',
    'Use tab_wait for delayed changes. Keep scripts off.',
    'Call profile_release before you finish. Leave the browser open.',
    'If the action is unavailable, reach the fixture and call tab_snapshot by itself to inspect the relevant control. Then report the limitation.',
    ...(id === 'long-form'
      ? [
          'For tab_select, pass option with the visible option label. For tab_type, pass mode: "instant" and the full report as text in one call.',
        ]
      : []),
    taskCatalog[id].prompt(input, turn),
  ].join('\n');
}

const hostEnvironment = {
  os: platform(),
  osRelease: release(),
  architecture: arch(),
  cpuModel: cpus()[0]?.model || null,
  memoryBytes: totalmem(),
};
type BrowserStatus = {
  phase?: string;
  instanceId?: string;
  serverPid?: number;
  supervisorPid?: number;
  ownership?: { server?: string; supervisor?: string };
  controller?: object | null;
  controlError?: string;
};
const stopped = (status: BrowserStatus) =>
  status.phase === 'stopped' &&
  (!status.serverPid || status.ownership?.server === 'missing') &&
  (!status.supervisorPid || status.ownership?.supervisor === 'missing');

function writeReport(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

async function inspectCatalog(mcpCommand: string[], signal: AbortSignal) {
  const [executable, ...args] = mcpCommand;
  const transport = new StdioClientTransport({
    command: executable!,
    args,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'stelz-benchmark-catalog', version: '1' });
  try {
    await client.connect(transport, { timeout: 15_000, signal });
    const tools = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, {
        timeout: 15_000,
        signal,
      });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  } finally {
    await client.close();
  }
}

const defaultRunner = { command, useRuntimeCache, inspectCatalog };
type Runner = typeof defaultRunner;

async function attempt(
  id: WorkflowId,
  n: number,
  directory: string,
  config: ReturnType<typeof options>,
  gitCommit: string | null,
  bbContext: { projectId: string; hostId: string } | null,
  signal: AbortSignal,
  runner: Runner,
) {
  const bb = bbClient(runner.command);
  const startedAt = new Date().toISOString(),
    begin = performance.now();
  const base = join(directory, `${id}-${n}`);
  const profileId = `bench-${crypto.randomUUID()}`;
  const title = `bench: ${id} #${n}`;
  const { selection } = config;
  const environment = {
    stelzVersion: STELZ_VERSION,
    gitCommit,
    browserBuild: null as {
      version?: string;
      release?: string;
      executableSha256?: string;
    } | null,
    ...hostEnvironment,
    profileId,
    profileSetup: 'fresh-native',
    networkMode: 'direct',
    allowScripts: false,
  };
  const cleanup = {
    browserStopped: null as boolean | null,
    threadStopped: null as boolean | null,
    threadArchived: null as boolean | null,
    workspaceRemoved: null as boolean | null,
    issues: [] as string[],
  };
  let workspace: string | null = null,
    home: string | null = null,
    threadId: string | null = null;
  let serviceEnv: Record<string, string> = {};
  let fixture: ReturnType<typeof startFixture> | undefined;
  let browserStartAttempted = false;
  let catalogAvailable: boolean | null = null,
    selectionVerified: boolean | null = null;
  let sessionId: string | null = null,
    native: NativeEvidence | null = null;
  const events: Event[] = [];
  let bbTurnFailed = false;
  let humanInterventions: number | null = null;
  let stage = 'setup',
    failure: string | null = null,
    commandCode: string | null = null;
  const expectedTurns = id === 'session-restart' ? 2 : 1;
  const evidenceIssues: string[] = [];
  const rankingExclusions: RankingExclusion[] = [];
  const lifecycle = {
    phaseBeforeRestart: null as string | null,
    stoppedBetweenTurns: null as boolean | null,
    newBrowserInstance: null as boolean | null,
    phaseAfterRestart: null as string | null,
  };
  async function stelz<T>(...args: string[]): Promise<T> {
    assertTestHome(home!);
    return JSON.parse(
      await runner.command([...cli, ...args], {
        env: serviceEnv,
        timeout: args[0] === 'setup' ? 180_000 : 90_000,
        signal: args[0] === 'setup' ? signal : undefined,
      }),
    );
  }
  async function activeStelz<T>(...args: string[]) {
    signal.throwIfAborted();
    const result = await stelz<T>(...args);
    signal.throwIfAborted();
    return result;
  }
  async function collectEvents(
    id: string,
    config?: Parameters<typeof command>[1],
  ) {
    const after = events.at(-1)?.seq ?? 0;
    const observed = await bb<Event[]>(
      ['thread', 'log', id, '--all', '--after-seq', String(after)],
      config,
    );
    events.push(...observed);
    bbTurnFailed ||= observed.some(({ type }) => type === 'turn/failed');
    const ids = [
      ...new Set(
        events.flatMap(({ data }) =>
          typeof data.providerThreadId === 'string' &&
          /^ses_[A-Za-z0-9]+$/.test(data.providerThreadId)
            ? [data.providerThreadId]
            : [],
        ),
      ),
    ];
    sessionId = ids.length === 1 ? ids[0]! : null;
  }
  async function waitForTurn(id: string, count: number, deadline: number) {
    while (Date.now() < deadline) {
      try {
        await collectEvents(id, {
          signal,
          timeout: Math.max(1, Math.min(15_000, deadline - Date.now())),
        });
      } catch (error) {
        signal.throwIfAborted();
        if (Date.now() >= deadline) {
          break;
        }
        throw error;
      }
      if (bbTurnFailed) {
        throw new AttemptFailure('bb_turn_failed');
      }
      if (completedTurns(events) >= count) {
        return;
      }
      await sleep(
        Math.min(1000, Math.max(0, deadline - Date.now())),
        undefined,
        { signal },
      );
    }
    throw new AttemptFailure('timeout');
  }
  function ownsThread(detail: Thread) {
    try {
      return (
        detail.thread.providerId === selection.provider &&
        detail.thread.title === title &&
        detail.thread.visibility === 'hidden' &&
        !!detail.environment &&
        bbContext?.hostId === detail.environment.hostId &&
        realpathSync(detail.environment.path) === workspace
      );
    } catch {
      return false;
    }
  }
  async function findOwnedThread() {
    if (!bbContext) {
      return null;
    }
    const matches = await bb<Array<Thread['thread'] & { id: string }>>(
      [
        'thread',
        'list',
        '--include-hidden',
        '--project',
        bbContext.projectId,
        '--machine',
        bbContext.hostId,
      ],
      { timeout: 5000 },
    );
    const owned = [];
    for (const match of matches) {
      if (
        match.title !== title ||
        match.visibility !== 'hidden' ||
        match.providerId !== selection.provider
      ) {
        continue;
      }
      const detail = await bb<Thread>(['thread', 'show', match.id], {
        timeout: 5000,
      }).catch(() => null);
      if (detail && ownsThread(detail)) {
        owned.push(match.id);
      }
    }
    return owned.length === 1 ? owned[0]! : null;
  }
  function collectNative() {
    if (!sessionId || !workspace || !fixture) {
      return null;
    }
    const data = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
    const db =
      process.env.STELZ_BENCH_OPENCODE_DB || join(data, 'opencode/opencode.db');
    return readNative(
      db,
      sessionId,
      workspace,
      profileId,
      fixture.url,
      id,
      selection,
    );
  }
  try {
    signal.throwIfAborted();
    if (!bbContext) {
      throw new AttemptFailure('bb_project_unavailable');
    }
    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'stelz-bench-work-')));
    home = createTestHome('service', workspace);
    const scratch = join(workspace, 'tmp');
    mkdirSync(scratch, { mode: 0o700 });
    serviceEnv = { STELZ_HOME: home, TMPDIR: scratch };
    for (const key of [
      'PATH',
      'HOME',
      'LANG',
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR',
      'XAUTHORITY',
    ]) {
      if (process.env[key]) {
        serviceEnv[key] = process.env[key]!;
      }
    }
    Object.assign(serviceEnv, await runner.useRuntimeCache(home, signal));
    await activeStelz('setup', '--yes', '--json');
    delete serviceEnv.STELZ_RUNTIME;
    const versions = JSON.parse(
      readFileSync(join(home, 'runtime/versions.json'), 'utf8'),
    );
    environment.browserBuild = {
      version: versions.browserVersion?.version,
      release: versions.browserVersion?.release,
      executableSha256: versions.executableSha256,
    };
    const created = await activeStelz<{
      created: boolean;
      profile: { proxyConfigured: boolean; storage: string };
    }>('profile', 'create', profileId, '--direct', '--json');
    if (
      !created.created ||
      created.profile.proxyConfigured ||
      created.profile.storage !== 'native'
    ) {
      throw new AttemptFailure('profile_configuration_mismatch');
    }
    const restricted = await activeStelz<{
      profile: { allowScripts: boolean };
    }>('profile', 'config', profileId, '--no-allow-scripts', '--json');
    if (restricted.profile.allowScripts !== false) {
      throw new AttemptFailure('profile_configuration_mismatch');
    }
    const mcpCommand = [
      '/usr/bin/env',
      '-i',
      ...Object.entries(serviceEnv).map(([key, value]) => `${key}=${value}`),
      ...cli,
      'mcp',
      '--tools',
      'full',
    ];
    writeReport(join(workspace, 'opencode.json'), {
      mcp: {
        servers: {
          stelz: {
            type: 'local',
            command: mcpCommand,
            enabled: true,
            timeout: 180_000,
          },
        },
      },
    });
    stage = 'catalog';
    catalogAvailable = capability(
      id,
      await runner.inspectCatalog(mcpCommand, signal),
    );
    signal.throwIfAborted();
    stage = 'fixture';
    fixture = startFixture(id);
    const uploadPath = join(workspace, uploadName);
    if (id === 'upload') {
      writeFileSync(uploadPath, uploadBytes, { mode: 0o600 });
    }
    const input = { profileId, url: fixture.url, uploadPath, workspace };

    stage = 'browser_start';
    browserStartAttempted = true;
    const first = await activeStelz<BrowserStatus>(
      'start',
      profileId,
      '--json',
    );
    if (first.phase !== 'ready' || !first.instanceId) {
      throw new AttemptFailure('browser_not_ready');
    }

    stage = 'thread_spawn';
    const deadline = Date.now() + config.timeoutSeconds * 1000;
    threadId = (
      await bb<{ id: string }>(
        [
          'thread',
          'spawn',
          '--project',
          bbContext.projectId,
          '--machine',
          bbContext.hostId,
          '--environment',
          workspace,
          '--title',
          title,
          '--visibility',
          'hidden',
          '--provider',
          selection.provider,
          '--model',
          selection.model,
          '--reasoning-level',
          selection.reasoning,
          '--permission-mode',
          'accept-edits',
          '--prompt-file',
          '-',
        ],
        { input: prompt(id, input, 1) },
      )
    ).id;
    if (!threadId) {
      throw new AttemptFailure('thread_id_unavailable');
    }
    signal.throwIfAborted();
    stage = 'agent_turn';
    await waitForTurn(threadId, 1, deadline);

    if (id === 'session-restart') {
      stage = 'restart_precondition';
      const before = await activeStelz<BrowserStatus>(
        'status',
        profileId,
        '--json',
      );
      lifecycle.phaseBeforeRestart = before.phase ?? null;
      const interim = fixture.checks();
      if (!interim.signedInOnce || !interim.firstCheckpoint) {
        throw new AttemptFailure('restart_checkpoint_missing');
      }
      const firstNative = collectNative();
      if (
        !firstNative?.receipts.some(
          ({ tool, status }) =>
            tool === 'stelz.profile_release' && status === 'completed',
        ) ||
        before.phase !== 'ready' ||
        before.instanceId !== first.instanceId ||
        before.controller ||
        before.controlError
      ) {
        throw new AttemptFailure('restart_release_unverified');
      }
      stage = 'browser_restart';
      await activeStelz('stop', profileId);
      const between = await activeStelz<BrowserStatus>(
        'status',
        profileId,
        '--json',
      );
      lifecycle.stoppedBetweenTurns = stopped(between);
      if (!lifecycle.stoppedBetweenTurns) {
        throw new AttemptFailure('restart_stop_unverified');
      }
      const after = await activeStelz<BrowserStatus>(
        'start',
        profileId,
        '--json',
      );
      lifecycle.phaseAfterRestart = after.phase ?? null;
      lifecycle.newBrowserInstance =
        !!after.instanceId && after.instanceId !== before.instanceId;
      if (after.phase !== 'ready' || !lifecycle.newBrowserInstance) {
        throw new AttemptFailure('restart_new_instance_unverified');
      }
      fixture.afterRestart();
      if (Date.now() >= deadline) {
        throw new AttemptFailure('timeout');
      }
      stage = 'second_turn';
      signal.throwIfAborted();
      await bb(
        [
          'thread',
          'tell',
          threadId,
          '--mode',
          'auto',
          '--model',
          selection.model,
          '--reasoning-level',
          selection.reasoning,
          '--permission-mode',
          'accept-edits',
          '--message-file',
          '-',
        ],
        { input: prompt(id, input, 2) },
      );
      signal.throwIfAborted();
      await waitForTurn(threadId, 2, deadline);
    }
  } catch (error) {
    failure =
      error instanceof AttemptFailure ? error.message : `${stage}_failed`;
    commandCode = error instanceof CommandFailure ? error.code : null;
    if (!threadId && stage === 'thread_spawn') {
      // The spawn RPC can create the thread even if its CLI response is lost.
      for (const delay of [0, 300, 600]) {
        if (delay) {
          await sleep(delay);
        }
        threadId = await findOwnedThread().catch(() => null);
        if (threadId) {
          break;
        }
      }
      if (!threadId) {
        cleanup.threadArchived = false;
        cleanup.issues.push('thread_spawn_unverified');
      }
    }
  }

  const elapsedMs = Math.round(performance.now() - begin);
  function noteInterruption() {
    if (signal.aborted && failure !== 'bb_turn_failed') {
      failure = (signal.reason as AttemptFailure).message;
    }
  }
  async function stopThread(id: string) {
    cleanup.threadStopped = false;
    try {
      await bb(['thread', 'stop', id], { timeout: 15_000 });
      await bb(['thread', 'wait', id, '--timeout', '15s'], { timeout: 18_000 });
      cleanup.threadStopped = true;
    } catch {
      cleanup.issues.push('thread_stop_failed');
    }
  }
  noteInterruption();
  if (threadId && failure) {
    await stopThread(threadId);
  }
  if (threadId) {
    if (failure) {
      try {
        await collectEvents(threadId, { timeout: 15_000 });
        if (bbTurnFailed && !signal.aborted) {
          failure = 'bb_turn_failed';
        }
      } catch {
        evidenceIssues.push('bb_events_unavailable');
      }
    }
    try {
      native = collectNative();
    } catch {
      evidenceIssues.push('opencode_evidence_unavailable');
    }
    if (!native && !evidenceIssues.includes('opencode_evidence_unavailable')) {
      evidenceIssues.push('opencode_session_unavailable');
    }
    try {
      const detail = await bb<Thread>(['thread', 'show', threadId], {
        timeout: 15_000,
      });
      const requested = events.filter(
        ({ type }) => type === 'client/turn/requested',
      );
      const bbVerified =
        ownsThread(detail) &&
        requested.length === expectedTurns &&
        requested.every(
          ({ data }) =>
            data.execution?.model === selection.model &&
            data.execution.reasoningLevel === selection.reasoning &&
            data.execution.permissionMode === 'accept-edits',
        );
      selectionVerified = bbVerified && !!native?.selectionVerified;
    } catch {
      evidenceIssues.push('bb_selection_unavailable');
    }
    try {
      const interactions = await bb<Interaction[]>(
        ['thread', 'interactions', 'list', threadId],
        { timeout: 15_000 },
      );
      humanInterventions = countInterventions(interactions);
    } catch {
      evidenceIssues.push('bb_interactions_unavailable');
    }
    if (!native?.localProfileSeen) {
      rankingExclusions.push('local_mcp_call_unverified');
    }
    if (native?.outsideScope) {
      rankingExclusions.push('out_of_scope_tool');
    }
    failure ??=
      rankingExclusions[0] ??
      (selectionVerified !== true ? 'selection_unverified' : null);
  }

  const checks: Record<string, boolean> = fixture?.checks() ?? {};
  const inspected =
    checks.visited === true &&
    native?.inspectedControl === true &&
    (id !== 'download' || checks.attachmentServed === true);
  fixture?.stop();
  if (browserStartAttempted) {
    cleanup.browserStopped = false;
    try {
      await stelz('stop', profileId);
      cleanup.browserStopped = stopped(
        await stelz<BrowserStatus>('status', profileId, '--json'),
      );
    } catch {
      /* Preserve the test home for recovery. */
    }
    if (!cleanup.browserStopped) {
      cleanup.issues.push('browser_stop_unverified');
    }
  }
  noteInterruption();
  if (threadId && signal.aborted && cleanup.threadStopped === null) {
    await stopThread(threadId);
  }
  const result = outcome(
    failure,
    checks,
    { available: catalogAvailable, inspected },
    humanInterventions,
  );
  if (failure && result.outcome !== 'incomplete') {
    evidenceIssues.push(failure);
  }
  const metrics = {
    elapsedMs,
    ...(native?.usage ?? usageOf(null, false, '')),
    toolCalls: native?.toolCalls ?? null,
    stelzMcpCalls: native?.receipts.length ?? null,
    retries: native?.retries ?? null,
    humanInterventions,
  };
  const finishedTurns = events.length ? completedTurns(events) : null;
  const record = {
    schemaVersion,
    workflow: id,
    repetition: n,
    startedAt,
    selection,
    selectionVerified,
    ...result,
    rankingExclusions,
    stage: failure ? stage : null,
    commandCode,
    environment,
    metrics,
    comparableUsage:
      selectionVerified === true &&
      finishedTurns === expectedTurns &&
      !bbTurnFailed &&
      !signal.aborted &&
      failure !== 'timeout',
    checks,
    capability: { available: catalogAvailable, inspected },
    lifecycle,
    evidence: {
      threadId,
      sessionId,
      finishedTurns,
      expectedTurns,
      localProfileSeen: native?.localProfileSeen ?? null,
      usageReportedMessages: native?.usageReportedMessages ?? null,
      issues: evidenceIssues,
      toolNames: native
        ? [...new Set(native.receipts.map(({ tool }) => tool))]
        : null,
    },
    cleanup,
  };
  function save() {
    writeReport(base + '.json', record);
    writeFileSync(
      base + '.md',
      [
        `# ${id} #${n}`,
        '',
        `Outcome **${record.outcome}**${record.reason ? ` (${record.reason})` : ''}.`,
        ...(failure && record.outcome !== 'incomplete'
          ? [`Execution issue ${failure}.`]
          : []),
        ...(rankingExclusions.length
          ? [`Ranking exclusions ${rankingExclusions.join(', ')}.`]
          : []),
        `Elapsed ${(elapsedMs / 1000).toFixed(1)} s. Tokens ${metrics.totalTokens ?? 'unavailable'}. ` +
          `Stelz MCP calls ${metrics.stelzMcpCalls ?? 'unavailable'}.`,
        `BB thread ${threadId ?? 'unavailable'}. See the [JSON record](./${id}-${n}.json).`,
        ...(cleanup.issues.length
          ? [`Cleanup issues ${cleanup.issues.join(', ')}.`]
          : []),
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
  }
  save();
  if (threadId && cleanup.threadStopped !== false) {
    cleanup.threadArchived = false;
    try {
      const archived = await bb<{ threadId: string; archivedAt: number }>(
        ['thread', 'archive', threadId],
        { timeout: 15_000 },
      );
      cleanup.threadArchived =
        archived.threadId === threadId && !!archived.archivedAt;
    } catch {
      /* Report archive failure below. */
    }
    if (!cleanup.threadArchived) {
      cleanup.issues.push('thread_archive_failed');
    }
  }
  if (
    workspace &&
    cleanup.browserStopped !== false &&
    cleanup.threadStopped !== false &&
    cleanup.threadArchived !== false
  ) {
    cleanup.workspaceRemoved = false;
    try {
      rmSync(workspace, { recursive: true, force: true });
      cleanup.workspaceRemoved = true;
    } catch {
      cleanup.issues.push('workspace_remove_failed');
    }
  }
  if (workspace && !cleanup.workspaceRemoved) {
    console.error(`Retained workspace ${workspace}`);
  }
  save();
  console.log(base + '.json');
  console.log(base + '.md');
  return record;
}

export async function runBenchmark(args: string[], runner = defaultRunner) {
  const config = options(args);
  if (config.list) {
    console.log(workflowIds.join('\n'));
    return 0;
  }
  const interruption = new AbortController();
  const onInt = () =>
    interruption.abort(new AttemptFailure('interrupted_sigint'));
  const onTerm = () =>
    interruption.abort(new AttemptFailure('interrupted_sigterm'));
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    return await batch(config, runner, interruption.signal);
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

async function batch(
  config: ReturnType<typeof options>,
  runner: Runner,
  signal: AbortSignal,
) {
  const bb = bbClient(runner.command);
  delete process.env.STELZ_TEST_SEED_HOME;
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), 'stelz-bench-results-')),
  );
  const gitCommit =
    (
      await runner
        .command(['git', 'rev-parse', 'HEAD'], { signal })
        .catch(() => '')
    ).trim() || null;
  let context: { projectId: string; hostId: string } | null = null;
  try {
    const status = await bb<{
      project?: { id: string };
      thread?: { environment?: { hostId: string } };
    }>(['status'], { signal });
    const projectId = process.env.STELZ_BENCH_PROJECT || status.project?.id,
      hostId = status.thread?.environment?.hostId;
    if (projectId && hostId) {
      context = { projectId, hostId };
    }
    if (!context) {
      const gitDir = (
        await runner.command(
          ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
          { signal },
        )
      ).trim();
      const sourceRoot = realpathSync(dirname(gitDir));
      const projects = await bb<
        {
          id: string;
          sources: { type: string; path: string; hostId: string }[];
        }[]
      >(['project', 'list'], { signal });
      const matches = projects.flatMap((project) =>
        project.sources
          .filter(
            (source) =>
              source.type === 'local_path' &&
              source.path === sourceRoot &&
              (!projectId || projectId === project.id),
          )
          .map((source) => ({ projectId: project.id, hostId: source.hostId })),
      );
      if (matches.length === 1) {
        context = matches[0]!;
      }
    }
  } catch {
    /* Each attempt records the missing BB context. */
  }
  const records: Awaited<ReturnType<typeof attempt>>[] = [];
  let aborted = false;
  attempts: for (const id of config.workflows) {
    for (let n = 1; n <= config.repetitions; n++) {
      await setImmediate();
      if (signal.aborted) {
        break attempts;
      }
      console.error(`Running ${id} #${n}`);
      const record = await attempt(
        id,
        n,
        directory,
        config,
        gitCommit,
        context,
        signal,
        runner,
      );
      records.push(record);
      if (
        record.cleanup.browserStopped === false ||
        record.cleanup.threadStopped === false ||
        record.cleanup.threadArchived === false
      ) {
        aborted = true;
        break attempts;
      }
    }
  }
  aborted ||= signal.aborted;
  const summaryPath = join(directory, 'summary.json');
  writeReport(summaryPath, {
    schemaVersion,
    selection: config.selection,
    aborted,
    interruption: signal.aborted
      ? (signal.reason as AttemptFailure).message
      : null,
    plannedAttempts: config.workflows.length * config.repetitions,
    ...summarize(records),
    attempts: records.map(({ workflow, repetition, rankingExclusions }) => ({
      workflow,
      repetition,
      rankingExclusions,
      json: `${workflow}-${repetition}.json`,
      markdown: `${workflow}-${repetition}.md`,
    })),
  });
  console.log(summaryPath);
  return aborted ||
    records.some(
      ({ outcome, stage, cleanup }) =>
        outcome === 'incomplete' || stage !== null || cleanup.issues.length,
    )
    ? 1
    : 0;
}

if (import.meta.main) {
  process.exitCode = await runBenchmark(process.argv.slice(2));
}
