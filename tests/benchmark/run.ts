import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { anyProfileAllowsScripts } from '../../src/profiles/allow-scripts.ts';
import {
  readReportRuntime,
  reportEnvironment,
  writeReportJson,
  writeReportPair,
} from '../helpers/run-report.ts';
import { useRuntimeCache } from '../helpers/runtime-cache.ts';
import { assertTestHome, createTestHome } from '../helpers/test-home.ts';
import {
  bbClient,
  ownsThread,
  recoverOwnedThread,
  stopAndWaitForThread,
  threadEvents,
  type ThreadOwner,
} from './bb.ts';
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
    const { tools } = await client.listTools({}, { timeout: 15_000, signal });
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
  const eventLog = threadEvents(bb);
  const startedAt = new Date().toISOString(),
    begin = performance.now();
  const base = join(directory, `${id}-${n}`);
  const profileId = `bench-${crypto.randomUUID()}`;
  const { selection } = config;
  let runtime: ReturnType<typeof readReportRuntime> = {
    stelzVersion: null,
    browserBuild: null,
  };
  const environment = {
    ...reportEnvironment(gitCommit),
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
  let owner: ThreadOwner | null = null;
  let serviceEnv: Record<string, string> = {};
  let fixture: ReturnType<typeof startFixture> | undefined;
  let browserStartAttempted = false;
  let catalogAvailable: boolean | null = null,
    selectionVerified: boolean | null = null;
  let native: NativeEvidence | null = null;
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
  async function waitForTurn(id: string, count: number, deadline: number) {
    const reason = await eventLog.wait(id, count, deadline, signal);
    if (reason) {
      throw new AttemptFailure(reason);
    }
  }
  function collectNative() {
    const { sessionId } = eventLog;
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
    owner = {
      ...bbContext,
      providerId: selection.provider,
      title: `bench: ${id} #${n}`,
      workspace,
    };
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
    runtime = readReportRuntime(home);
    const created = await activeStelz<{
      created: boolean;
      profile: { proxyConfigured: boolean; storage: string };
    }>('profile', 'create', profileId, '--direct', '--json');
    if (
      !created.created ||
      created.profile.proxyConfigured ||
      created.profile.storage !== 'native' ||
      anyProfileAllowsScripts(home)
    ) {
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
    writeReportJson(join(workspace, 'opencode.json'), {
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
          owner.title,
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
      const between = await activeStelz<BrowserStatus>('stop', profileId);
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
    if (owner && !threadId && stage === 'thread_spawn') {
      threadId = await recoverOwnedThread(bb, owner);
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
      await stopAndWaitForThread(bb, id);
      cleanup.threadStopped = true;
    } catch {
      cleanup.issues.push('thread_stop_failed');
    }
  }
  noteInterruption();
  if (threadId && failure) {
    await stopThread(threadId);
  }
  if (threadId && owner) {
    if (failure) {
      try {
        await eventLog.collect(threadId, { timeout: 15_000 });
        if (eventLog.turnFailed && !signal.aborted) {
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
      const owned = await ownsThread(bb, threadId, owner);
      const requested = eventLog.events.filter(
        ({ type }) => type === 'client/turn/requested',
      );
      const bbVerified =
        owned &&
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
      cleanup.browserStopped = stopped(
        await stelz<BrowserStatus>('stop', profileId),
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
  const finishedTurns = eventLog.events.length
    ? eventLog.completedTurns()
    : null;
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
    environment: { ...runtime, ...environment },
    metrics,
    comparableUsage:
      selectionVerified === true &&
      finishedTurns === expectedTurns &&
      !eventLog.turnFailed &&
      !signal.aborted &&
      failure !== 'timeout',
    checks,
    capability: { available: catalogAvailable, inspected },
    lifecycle,
    evidence: {
      threadId,
      sessionId: eventLog.sessionId,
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
    return writeReportPair(
      base,
      record,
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
  const { json, markdown } = save();
  console.log(json);
  console.log(markdown);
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
  writeReportJson(summaryPath, {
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
