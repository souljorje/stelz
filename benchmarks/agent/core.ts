// Generic runner core. Adapters supply the agent and the browser stack. See README.md.
import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { evaluate } from '#benchmarks/agent/evaluators/fixture-state.ts';
import { invalidFriendly } from '#benchmarks/agent/evaluators/friendly.ts';
import {
  openActivity,
  type OpenRead,
  type OpenReport,
  type OpenStopReason,
} from '#benchmarks/agent/evaluators/open-public.ts';
import type { PublicVerdict } from '#benchmarks/agent/evaluators/public-site.ts';
import { monitorOpenAttempt } from '#benchmarks/agent/open-progress.ts';
import {
  drainOpenRecorder,
  journalIdentity,
  recordingPaths,
} from '#benchmarks/agent/recorder/mcp-proxy.ts';
import {
  fingerprintIndex,
  redactArguments,
} from '#benchmarks/agent/recorder/redactions.ts';
import {
  type AgentAdapter,
  type AgentRun,
  type Fixture,
  type FixtureFactory,
  LifecycleFailure,
  type McpConfig,
  type NumberedStep,
  type RunStatus,
  type StackFactory,
  type Task,
  type TrajectoryStep,
  type Usage,
} from '#benchmarks/agent/runners/contracts.ts';
import resultSchema from '#benchmarks/agent/schema/result.schema.json';
import taskSchema from '#benchmarks/agent/schema/task.schema.json';
import { Ajv2020 } from '#benchmarks/agent/schema/validator.ts';
import { isOpenPublic } from '#benchmarks/agent/tasks/open-public.ts';
import {
  publicAgentTools,
  publicOutOfScopeTool,
} from '#benchmarks/agent/tasks/public-sites.ts';
import { pending } from '#benchmarks/public-sites/site.ts';
import {
  classifyOutcome,
  reportEnvironment,
  type RunOutcome,
  writeReportPair,
} from '#benchmarks/shared/run-report.ts';

const schemaVersion = 2;
const recorder = join(import.meta.dir, 'recorder/mcp-proxy.ts');
const ajv = new Ajv2020();
const validTask = ajv.compile<Task>(taskSchema);
export const validResult = ajv.compile<Result | typeof invalidFriendly>(
  resultSchema,
);

function assertTask(task: unknown, label: string): asserts task is Task {
  if (!validTask(task)) {
    throw Error(`Invalid task ${label}: ${ajv.errorsText(validTask.errors)}.`);
  }
}

export type Result = {
  schemaVersion: number;
  task_id: string;
  task: string;
  agent_final_answer: string | null;
  action_history: {
    step: number;
    phase: number;
    tool: string;
    arguments: Record<string, unknown>;
    action_status: 'SUCCESS' | 'FAILED';
    durationMs: number;
    observationBytes: number;
    observationImages: number;
    screenshot: string | null;
  }[];
  repetition: number;
  runner: Record<
    'agent' | 'harness' | 'provider' | 'model' | 'effort' | 'stack',
    string | null
  >;
  environment: Record<string, unknown> & { capabilities: string[] | null };
  outcome: RunOutcome;
  reason: string | null;
  evaluation: { type: string; checks: Record<string, boolean> };
  publicSite?: PublicVerdict;
  openTask?: OpenReport;
  timing: { startedAt: string; elapsedMs: number };
  usage?: Usage;
  metrics: {
    observationBytes: number;
    observationImages: number;
    humanInterventions: number | null;
  };
  phases: {
    status: RunStatus | 'not_run';
    harnessRef: string | null;
    durationMs: number | null;
  }[];
  lifecycle: Record<string, unknown>[];
  rankingExclusions: string[];
  issues: string[];
  cleanup: {
    browserStopped: boolean | null;
    agentCleanedUp: boolean | null;
    workspaceRemoved: boolean | null;
  };
};

type InvalidAttempt = Pick<
  Result,
  'task_id' | 'repetition' | 'runner' | 'cleanup' | 'issues'
> &
  typeof invalidFriendly;

export type BatchInput = {
  tasks: Task[];
  repetitions: number;
  timeoutMs: number;
  agent: AgentAdapter;
  createStack: StackFactory;
  createFixture?: FixtureFactory;
  runner: { agent: string; stack: string; model: string; effort: string };
  gitCommit: string | null;
  signal: AbortSignal;
  progressLog?: string;
};

/** Load the task files of one directory in file-name order. */
export function loadTasks(directory: string): Task[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      let task: unknown;
      try {
        task = JSON.parse(readFileSync(join(directory, name), 'utf8'));
      } catch {
        throw Error(`Cannot read task JSON: ${name}.`);
      }
      assertTask(task, name);
      if (task.id !== basename(name, '.json')) {
        throw Error(`Task ID must match the file name: ${name}.`);
      }
      return task;
    });
}

function placeholders(
  task: Task,
  url: string,
  workspace: string,
  fileReferences: Record<string, string> = {},
) {
  const values: Record<string, string> = { url, workspace };
  for (const [key, reference] of Object.entries(fileReferences)) {
    values[`files.${key}`] = reference;
  }
  for (const [key, value] of Object.entries(task.params ?? {})) {
    values[`params.${key}`] = value;
  }
  return values;
}

export function render(template: string, values: Record<string, string>) {
  return template.replace(/\{\{([^{}]*)\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) {
      throw Error(`Unknown placeholder {{${key}}}.`);
    }
    return values[key]!;
  });
}

const preamble = (name: string) =>
  [
    `Use only the tools of MCP server "${name}".`,
    'Do not use shell, fetch, filesystem tools, page scripts, or other MCP servers.',
    'End with a short final answer that states the result read on the page.',
  ].join('\n');

const recorded = (mcp: McpConfig, prefix: string, publicSite?: string) => [
  process.execPath,
  '--no-env-file',
  recorder,
  prefix,
  ...(publicSite ? [`--public-site=${publicSite}`] : []),
  ...(mcp.publicTarget
    ? [
        `--public-profile=${mcp.publicTarget.profileId}`,
        `--public-tab=${mcp.publicTarget.tabId}`,
      ]
    : []),
  '--',
  ...mcp.command,
];

const usageKeys = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'costUsd',
] as const;

function sum<T>(runs: T[], value: (run: T) => number | null | undefined) {
  const values = runs.map(value);
  return runs.length && values.every((n) => typeof n === 'number')
    ? (values as number[]).reduce((total, n) => total + n, 0)
    : null;
}

function readTrajectory(file: string, issues: string[]): TrajectoryStep[] {
  let lines: string[];
  try {
    lines = readFileSync(file, 'utf8').split('\n');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      issues.push('trajectory_unavailable');
    }
    return [];
  }
  return lines.flatMap((line) => {
    if (!line) {
      return [];
    }
    try {
      return [JSON.parse(line) as TrajectoryStep];
    } catch {
      issues.push('trajectory_step_invalid');
      return [];
    }
  });
}

type Phase = {
  status: Result['phases'][number]['status'];
  durationMs: number | null;
  run?: AgentRun;
  recording?: (NumberedStep & { screenshot: string | null })[];
};

type SharedStack = { workspace: string; stack?: ReturnType<StackFactory> };

async function attempt(
  task: Task,
  repetition: number,
  directory: string,
  input: BatchInput,
  shared?: SharedStack,
): Promise<Result | InvalidAttempt> {
  const { agent, signal } = input;
  const isPublic = task.evaluation.type === 'public-site';
  const openId = isPublic && isOpenPublic(task.id) ? task.id : undefined;
  let publicSite: PublicVerdict | undefined =
    isPublic && !openId ? pending('The page check did not run.') : undefined;
  let openRead: OpenRead | undefined;
  let invalid = false;
  let activity: ReturnType<typeof openActivity> | undefined;
  let openElapsed = 0;
  let stopReason: OpenStopReason = 'setup_failed';
  const startedAt = new Date().toISOString();
  const begin = performance.now();
  const base = join(directory, `${task.id}-${repetition}`);
  const trajectory = join(base, 'trajectory');
  mkdirSync(isPublic ? base : trajectory, { recursive: true, mode: 0o700 });
  const workspace = realpathSync(
    mkdtempSync(join(tmpdir(), 'benchmark-work-')),
  );
  const prefix = join(workspace, 'phase-');
  const { hashes } = recordingPaths(prefix);
  const templates = [task.instruction];
  if (task.postRestartInstruction !== undefined) {
    templates.push(task.postRestartInstruction);
  }
  const phases: Phase[] = templates.map(() => ({
    status: 'not_run',
    durationMs: null,
  }));
  const lifecycle: Record<string, unknown>[] = [];
  const issues: string[] = [];
  const cleanup: Result['cleanup'] = {
    browserStopped: null,
    agentCleanedUp: null,
    workspaceRemoved: null,
  };
  const environment: Result['environment'] = {
    ...reportEnvironment(input.gitCommit),
    capabilities: null,
  };
  let instructions = templates;
  let fixture: Fixture | undefined;
  let stack: ReturnType<StackFactory> | undefined;
  let started = false;
  let stage = 'prepare';
  let current = phases[0]!;
  let nextStep = 0;
  let journal: number | undefined;
  let journalId: string | undefined;

  async function readPublic(deadline: number, beforeAgent = false) {
    try {
      if (!stack?.evaluatePublicSite) {
        throw Error('Public site evaluation is unavailable.');
      }
      const result = await stack.evaluatePublicSite(
        task,
        deadline,
        openId === 'friendly-captcha'
          ? {
              beforeAgent,
              onProviderPresent: () => {
                invalid = true;
              },
            }
          : undefined,
      );
      invalid ||=
        'kind' in result &&
        result.kind === 'friendly-captcha' &&
        result.provider === 'present';
      return result;
    } catch (error) {
      if (error instanceof LifecycleFailure) {
        lifecycle.push(error.evidence);
        if (error.message === 'script_revocation_unverified') {
          issues.push('script_revocation_unverified');
          return pending('Script revocation is unverified.');
        }
        issues.push('phase_control_unverified');
        return pending('Control release is unverified.');
      }
      if (openId || !signal.aborted) {
        issues.push('public_site_read_failed');
      }
      return pending('The read-only page check failed.');
    }
  }

  try {
    stack =
      shared?.stack ??
      input.createStack({ workspace: shared?.workspace ?? workspace, signal });
    journal = openSync(hashes, 'wx+', 0o600);
    journalId = journalIdentity(fstatSync(journal, { bigint: true }));
    signal.throwIfAborted();
    if (!shared?.stack) {
      await stack.prepare();
      if (shared) {
        shared.stack = stack;
      }
    }
    const capabilities = [...stack.capabilities];
    environment.capabilities = capabilities;
    signal.throwIfAborted();
    if (task.requires.every((name) => capabilities.includes(name))) {
      stage = 'start';
      if (task.fixture) {
        if (!input.createFixture) {
          throw Error(`No fixture factory for task ${task.id}.`);
        }
        fixture = input.createFixture(task);
      }
      started = true;
      const { fileReferences, ...mcp } = await stack.start(task);
      const values = placeholders(
        task,
        fixture?.url ?? task.startUrl!,
        workspace,
        fileReferences,
      );
      instructions = templates.map((template) => render(template, values));
      const deadline = performance.now() + input.timeoutMs;
      let readyForAgent = true;
      if (openId === 'friendly-captcha') {
        const before = await readPublic(deadline, true);
        readyForAgent =
          !invalid &&
          'kind' in before &&
          before.kind === openId &&
          before.provider === 'clear';
      }
      for (const [index, phase] of readyForAgent ? phases.entries() : []) {
        current = phase;
        stage = 'phase';
        signal.throwIfAborted();
        if (performance.now() >= deadline) {
          phase.status = 'timeout';
          break;
        }
        if (index === 1) {
          stage = 'restart';
          lifecycle.push(await stack.restart());
          fixture?.afterRestart?.();
          signal.throwIfAborted();
        }
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) {
          phase.status = 'timeout';
          break;
        }
        stage = 'recorder';
        const recording = prefix + index;
        const paths = recordingPaths(recording);
        // Reserve one byte each for trajectory and hash journal write failures.
        writeFileSync(paths.status, '00\n', { flag: 'wx', mode: 0o600 });
        stage = 'agent';
        const runBegin = performance.now();
        let recorderCleanedUp = false;
        let agentReleased: boolean | null = null;
        let navigated = openId === 'friendly-captcha';
        const monitor =
          openId &&
          monitorOpenAttempt(
            openId,
            paths.openEvents,
            signal,
            issues,
            remaining,
            input.progressLog,
          );
        let draining: Promise<void> | undefined;
        const finishAgent =
          monitor &&
          (() => {
            monitor.end();
            return (draining ??= drainOpenRecorder(paths, journalId!).catch(
              () => {
                issues.push('recorder_status_unavailable');
              },
            ));
          });
        if (monitor) {
          activity = monitor.activity;
        }
        try {
          phase.run = await agent.run({
            instruction: [
              isPublic
                ? `Use only the ${mcp.name} MCP tools. Search for the needed tools together in the dispatcher.`
                : preamble(mcp.name),
              mcp.instructions,
              instructions[index],
            ].join('\n'),
            mcp: {
              ...mcp,
              command: recorded(mcp, recording, isPublic ? task.id : undefined),
            },
            model: input.runner.model,
            effort: input.runner.effort,
            timeoutMs: openId === 'neal-not-a-robot' ? null : remaining,
            workspace,
            title: `${task.id} #${repetition} phase ${index + 1}`,
            signal: monitor ? monitor.signal : signal,
            ...(monitor && {
              restrictTools: true,
              onAgentEnd: finishAgent,
            }),
            ...(isPublic && { omitFinalAnswer: true }),
          });
        } finally {
          if (monitor) {
            await finishAgent!();
            const { reason, elapsedMs } = monitor.finish();
            openElapsed = elapsedMs;
            stopReason =
              reason ??
              (phase.run?.status === 'completed'
                ? 'agent_completed'
                : phase.run?.status === 'timeout'
                  ? 'agent_timeout'
                  : 'agent_failed');
          }
          phase.durationMs = Math.round(performance.now() - runBegin);
          phase.recording = readTrajectory(paths.trajectory, issues).map(
            (step) => ({
              ...step,
              step: nextStep++,
              screenshot: null,
            }),
          );
          try {
            const [status = '', ...receipts] = readFileSync(
              paths.status,
              'utf8',
            )
              .trimEnd()
              .split('\n');
            if (/^[01]{2}$/.test(status)) {
              if (status[0] === '1') {
                issues.push('trajectory_write_failed');
              }
              const starts = receipts.filter((mark) => mark === '+').length;
              const ends = receipts.filter(
                (mark) => mark === `-${journalId}`,
              ).length;
              const publicMarks = isPublic
                ? receipts.filter((mark) => /^[!rvx]$/.test(mark))
                : [];
              const count = (mark: string) =>
                publicMarks.filter((entry) => entry === mark).length;
              agentReleased = count('x') ? false : count('r') ? true : null;
              navigated ||= count('v') > 0;
              if (count('!')) {
                issues.push('out_of_scope_tool');
              }
              if (
                status[1] === '1' ||
                starts !== ends ||
                count('!') > starts ||
                count('r') + count('x') > starts ||
                count('v') > starts ||
                starts + ends + publicMarks.length !== receipts.length ||
                (!starts &&
                  (phase.recording.length ||
                    (!isPublic && phase.run?.finalAnswer != null)))
              ) {
                issues.push(
                  isPublic
                    ? 'recorder_cleanup_unverified'
                    : 'answer_redaction_unavailable',
                );
              } else {
                recorderCleanedUp = true;
              }
            } else {
              issues.push('recorder_status_unavailable');
            }
          } catch {
            issues.push('recorder_status_unavailable');
          }
        }
        const { run } = phase;
        phase.status =
          signal.aborted || stopReason === 'left-page'
            ? 'interrupted'
            : openId === 'neal-not-a-robot' && stopReason === 'setup_failed'
              ? 'timeout'
              : run.status;
        issues.push(...(run.issues ?? []));
        cleanup.agentCleanedUp =
          (cleanup.agentCleanedUp ?? true) && run.cleanedUp;
        if (isPublic) {
          if (!run.cleanedUp) {
            publicSite = pending('Agent cleanup is unverified.');
          } else if (!recorderCleanedUp) {
            publicSite = pending('Recorder cleanup is unverified.');
          } else if (!agentReleased) {
            if (
              agentReleased === false ||
              phase.recording.length ||
              navigated
            ) {
              issues.push('phase_control_unverified');
            }
            publicSite = pending('Control release is unverified.');
          } else if (!navigated) {
            publicSite = pending('The agent did not confirm navigation.');
          } else if (openId || phase.status !== 'interrupted') {
            const result = await readPublic(
              openId ? performance.now() : deadline,
            );
            if ('kind' in result) {
              if (stopReason !== 'left-page') {
                openRead = result;
              }
            } else {
              publicSite = result;
            }
          }
          break;
        }
        if (phase.status !== 'completed' || !run.cleanedUp) {
          break;
        }
        stage = 'capture';
        if (stack.capturePhaseScreenshot && phase.recording.length) {
          try {
            const shot = await stack.capturePhaseScreenshot(phase.recording);
            if (shot && !signal.aborted) {
              const step = phase.recording.find(
                (entry) => entry.step === shot.step,
              );
              if (!step) {
                throw Error('Invalid screenshot step');
              }
              const file = String(step.step).padStart(4, '0') + '.png';
              writeFileSync(join(trajectory, file), shot.png, {
                flag: 'wx',
                mode: 0o600,
              });
              step.screenshot = file;
            }
          } catch (error) {
            if (error instanceof LifecycleFailure) {
              lifecycle.push(error.evidence);
              issues.push('phase_control_unverified');
              phase.status = 'failed';
              break;
            }
            if (!signal.aborted) {
              issues.push('phase_screenshot_failed');
            }
          }
        }
        signal.throwIfAborted();
      }
    }
  } catch (error) {
    if (error instanceof LifecycleFailure) {
      lifecycle.push(error.evidence);
    }
    if (stage === 'agent') {
      cleanup.agentCleanedUp = false;
    }
    current.status = signal.aborted ? 'interrupted' : 'failed';
    if (!signal.aborted) {
      issues.push(`${stage}_failed`);
    }
  } finally {
    Object.assign(environment, stack?.environment);
  }
  const elapsedMs = Math.round(performance.now() - begin);
  let state: Record<string, boolean> = {};
  try {
    state = fixture?.state() ?? {};
  } catch {
    issues.push('fixture_state_failed');
  }
  try {
    await fixture?.stop();
  } catch {
    issues.push('fixture_stop_failed');
  }
  if (started && stack && !shared) {
    try {
      await stack.stop();
      cleanup.browserStopped = true;
    } catch {
      cleanup.browserStopped = false;
      issues.push('browser_stop_unverified');
    }
  }
  const runs = phases.flatMap(({ run }) => (run ? [run] : []));
  const usage =
    !openId && runs.some((run) => run.usage)
      ? (Object.fromEntries(
          usageKeys.map((key) => [
            key,
            runs.length === phases.length
              ? sum(runs, (run) => run.usage?.[key])
              : null,
          ]),
        ) as Usage)
      : null;
  let redactText: ((text: string) => string) | undefined;
  if (journal !== undefined) {
    try {
      if (
        !isPublic &&
        phases.some(({ recording }) => recording) &&
        cleanup.agentCleanedUp !== false &&
        !issues.includes('answer_redaction_unavailable') &&
        !issues.includes('recorder_status_unavailable')
      ) {
        if (journalIdentity(statSync(hashes, { bigint: true })) !== journalId) {
          throw Error('Recorder journal changed');
        }
        redactText = fingerprintIndex(
          readFileSync(journal, 'utf8').split('\n'),
        ).redactText;
      }
    } catch {
      issues.push('answer_redaction_unavailable');
    } finally {
      closeSync(journal);
    }
  }
  const history = phases.flatMap(({ recording }, phase) =>
    (recording ?? []).map(({ status, tool, arguments: args, ...step }) => ({
      ...step,
      phase,
      tool: isPublic
        ? publicAgentTools.includes(tool)
          ? tool
          : publicOutOfScopeTool
        : redactText
          ? redactText(tool)
          : '[redacted]',
      arguments: redactText ? redactArguments(args, redactText) : {},
      action_status:
        status === 'success' ? ('SUCCESS' as const) : ('FAILED' as const),
    })),
  );
  const finalAnswer = phases.at(-1)?.run?.finalAnswer ?? null;
  const answer =
    redactText && finalAnswer !== null ? redactText(finalAnswer) : null;

  // The shared browser keeps its service files in the suite workspace.
  if (
    cleanup.browserStopped !== false &&
    (isPublic || cleanup.agentCleanedUp !== false)
  ) {
    try {
      rmSync(workspace, { recursive: true, force: true });
      cleanup.workspaceRemoved = true;
    } catch {
      issues.push('workspace_remove_failed');
    }
  }
  if (!cleanup.workspaceRemoved) {
    cleanup.workspaceRemoved = false;
    if (!invalid) {
      console.error(
        `Retained workspace ${workspace}. It can contain private page data and logs. Stop the browser, then delete the folder.`,
      );
    }
  }
  await setImmediate();
  if (started && signal.aborted) {
    current.status = 'interrupted';
  }
  const exclusions = new Set(
    runs.flatMap((run) => run.rankingExclusions ?? []),
  );
  if (openId) {
    exclusions.add('open_task');
    publicSite = undefined;
    if (stopReason === 'setup_failed' && signal.aborted) {
      stopReason = 'operator_interrupt';
    }
  }
  if (isPublic) {
    if (cleanup.agentCleanedUp === false) {
      issues.push('agent_cleanup_unverified');
    }
    for (const issue of [
      'out_of_scope_tool',
      'agent_cleanup_unverified',
      'browser_stop_unverified',
      'phase_control_unverified',
      'script_revocation_unverified',
      'recorder_cleanup_unverified',
      'recorder_status_unavailable',
      'trajectory_write_failed',
      'trajectory_step_invalid',
      'trajectory_unavailable',
      'workspace_remove_failed',
    ]) {
      if (issues.includes(issue)) {
        exclusions.add(issue);
      }
    }
  }
  if (
    (!openId || signal.aborted) &&
    phases.some(({ status }) => status === 'interrupted')
  ) {
    exclusions.add('interrupted');
  }
  const metrics = {
    observationBytes: history.reduce(
      (total, step) => total + step.observationBytes,
      0,
    ),
    observationImages: history.reduce(
      (total, step) => total + step.observationImages,
      0,
    ),
    humanInterventions: sum(runs, (run) => run.humanInterventions),
  };
  const openTask = openId
    ? (activity ?? openActivity()).report(
        openId,
        openRead,
        stopReason,
        openElapsed,
      )
    : undefined;
  const pageComplete = openTask
    ? openTask.kind === 'friendly-captcha'
      ? openTask.tableAvailable
      : openTask.finalReadAvailable
    : !signal.aborted &&
      (publicSite?.verdict === 'PASS' || publicSite?.verdict === 'FAIL');
  const { outcome, reason, checks } = isPublic
    ? {
        outcome: classifyOutcome(
          pageComplete,
          (metrics.humanInterventions ?? 0) > 0,
        ),
        reason: pageComplete ? null : 'public_site_incomplete',
        checks: {},
      }
    : evaluate(task, { environment, phases, metrics }, state);
  const result: Result = {
    schemaVersion,
    task_id: task.id,
    task: openId ? (task.summary ?? task.id) : instructions.join('\n\n'),
    agent_final_answer: answer,
    action_history: history,
    repetition,
    runner: {
      ...input.runner,
      harness: agent.harness,
      provider: agent.provider,
    },
    environment,
    outcome,
    reason,
    evaluation: { type: task.evaluation.type, checks },
    ...(publicSite && { publicSite }),
    ...(openTask && { openTask }),
    timing: { startedAt, elapsedMs },
    ...(usage && { usage }),
    metrics,
    phases: phases.map(({ status, durationMs, run }) => ({
      status,
      durationMs,
      harnessRef: isPublic ? null : (run?.harnessRef ?? null),
    })),
    lifecycle,
    rankingExclusions: [...exclusions],
    issues: [...new Set(issues)],
    cleanup,
  };
  if (!validResult(invalid ? invalidFriendly : result)) {
    throw Error(
      `Invalid result for ${task.id}: ${ajv.errorsText(validResult.errors)}.`,
    );
  }
  if (invalid) {
    const message = `INVALID (${invalidFriendly.reason}).`;
    writeReportPair(join(base, 'result'), invalidFriendly, message + '\n');
    console.error(message);
    return {
      ...invalidFriendly,
      task_id: task.id,
      repetition,
      runner: result.runner,
      cleanup,
      issues: result.issues,
    };
  }
  const paths = writeReportPair(
    join(base, 'result'),
    result,
    [
      `# ${task.id} #${repetition}`,
      '',
      `Outcome **${outcome}**${reason ? ` (${reason})` : ''}.`,
      ...(publicSite
        ? [
            `Page verdict **${publicSite.verdict}**. ${publicSite.reason}`,
            ...(publicSite.score === undefined
              ? []
              : [`Score ${publicSite.score}.`]),
            `Agent phase ${phases[0]!.status}.`,
          ]
        : []),
      ...(openTask
        ? [
            openTask.kind === 'friendly-captcha'
              ? `Comparison simulation. Solved ${openTask.solved ?? 'unknown'} of 5.`
              : `Game. Highest level ${openTask.highestLevel ?? 'unknown'}. Final level ${openTask.finalLevel ?? 'unknown'}.`,
            `Stop reason ${openTask.stopReason}.`,
          ]
        : []),
      ...(openTask?.kind === 'friendly-captcha'
        ? [
            '',
            '| Demo | State | Seconds | Clicks | Agent actions |',
            '| --- | --- | --- | --- | --- |',
            ...openTask.rows.map(
              ({ challenge, state, seconds, clicks, actions }) =>
                `| ${challenge} | ${state} | ${seconds ?? 'unknown'} | ${clicks ?? 'unknown'} | ${actions} |`,
            ),
            '',
          ]
        : []),
      ...(!openId
        ? [
            `Steps ${history.length}. Observation bytes ${result.metrics.observationBytes}. Images ${result.metrics.observationImages}. ` +
              `Tokens ${usage?.totalTokens ?? 'unavailable'}. Elapsed ${(elapsedMs / 1000).toFixed(1)} s.`,
          ]
        : []),
      ...(result.issues.length ? [`Issues ${result.issues.join(', ')}.`] : []),
      ...(result.rankingExclusions.length
        ? [`Ranking exclusions ${result.rankingExclusions.join(', ')}.`]
        : []),
      isPublic
        ? 'See the [JSON result](./result.json).'
        : 'See the [JSON result](./result.json) and the [screenshots](./trajectory/).',
      '',
    ].join('\n'),
  );
  console.log(paths.json);
  console.log(paths.markdown);
  if (history.some(({ screenshot }) => screenshot)) {
    console.log(trajectory);
  }
  return result;
}

type Sample = Pick<
  Result,
  'task_id' | 'outcome' | 'reason' | 'phases' | 'usage' | 'rankingExclusions'
>;

export function summarize(attempts: Sample[]) {
  const tasks = Array.from(
    Map.groupBy(attempts, ({ task_id }) => task_id),
    ([task_id, samples]) => {
      const complete = samples.filter(
        ({ outcome }) => outcome !== 'incomplete',
      ).length;
      const attempted = samples.filter(
        ({ reason }) => reason !== 'unsupported_capability',
      );
      const eligible = attempted.filter(
        ({ rankingExclusions }) => !rankingExclusions.length,
      );
      const eligibleComplete = eligible.filter(
        ({ outcome }) => outcome !== 'incomplete',
      ).length;
      const measure = (key: 'totalTokens' | 'costUsd') => {
        const values = eligible.flatMap(({ phases, usage }) => {
          const value = usage?.[key] ?? null;
          return phases.every(({ status }) => status === 'completed') &&
            usage?.totalTokens != null &&
            value !== null
            ? [value]
            : [];
        });
        return {
          observations: values.length,
          unavailable: eligible.length - values.length,
          mean: values.length
            ? values.reduce((total, n) => total + n, 0) / values.length
            : null,
        };
      };
      return {
        task_id,
        attempted: attempted.length,
        unsupported: samples.length - attempted.length,
        excluded: attempted.length - eligible.length,
        complete,
        incomplete: samples.length - complete,
        completionRate: eligible.length
          ? eligibleComplete / eligible.length
          : null,
        tokens: measure('totalTokens'),
        costUsd: measure('costUsd'),
      };
    },
  );
  const complete = tasks.reduce((total, entry) => total + entry.complete, 0);
  return {
    attempted: tasks.reduce((total, entry) => total + entry.attempted, 0),
    excluded: tasks.reduce((total, entry) => total + entry.excluded, 0),
    complete,
    incomplete: attempts.length - complete,
    tasks,
  };
}

export async function runBatch(input: BatchInput) {
  for (const [index, task] of input.tasks.entries()) {
    assertTask(task, `#${index + 1}`);
  }
  if (
    input.repetitions !== 1 &&
    input.tasks.some(({ id }) => isOpenPublic(id))
  ) {
    throw Error('Use one repetition for open public tasks.');
  }
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), 'benchmark-results-')),
  );
  const results: (Result | InvalidAttempt)[] = [];
  let aborted = false;
  const shared: SharedStack | undefined =
    input.tasks.length &&
    input.tasks.every(({ evaluation }) => evaluation.type === 'public-site')
      ? { workspace: mkdtempSync(join(tmpdir(), 'benchmark-public-')) }
      : undefined;
  const sharedBrowserCleanup = {
    browserStopped: null as boolean | null,
    workspaceRemoved: false,
  };
  const reuseBlocked =
    /^(start_failed|prepare_failed|phase_control_unverified|script_revocation_unverified|recorder_(cleanup_unverified|status_unavailable))$/;
  try {
    attempts: for (const task of input.tasks) {
      for (let n = 1; n <= input.repetitions; n++) {
        await setImmediate();
        if (input.signal.aborted) {
          break attempts;
        }
        if (task.id !== 'friendly-captcha') {
          console.error(`Running ${task.id} #${n}`);
        }
        const result = await attempt(task, n, directory, input, shared);
        results.push(result);
        // A cleanup failure can leave a browser or an agent session behind.
        if (
          result.cleanup.browserStopped === false ||
          result.cleanup.agentCleanedUp === false ||
          (shared &&
            (!result.cleanup.workspaceRemoved ||
              result.issues.some((issue) => reuseBlocked.test(issue))))
        ) {
          aborted = true;
          break attempts;
        }
      }
    }
  } finally {
    if (shared) {
      sharedBrowserCleanup.browserStopped =
        (await shared.stack?.stop().then(
          () => true,
          () => false,
        )) ?? null;
      if (sharedBrowserCleanup.browserStopped !== false) {
        try {
          rmSync(shared.workspace, { recursive: true, force: true });
          sharedBrowserCleanup.workspaceRemoved = true;
        } catch {
          // Report the retained workspace below.
        }
      }
      if (!sharedBrowserCleanup.workspaceRemoved) {
        console.error(`Retained public suite workspace ${shared.workspace}.`);
      }
    }
  }
  aborted ||= input.signal.aborted;
  const summary = summarize(
    results.filter((result): result is Result => result.outcome !== 'invalid'),
  );
  const base = join(directory, 'summary');
  const paths = writeReportPair(
    base,
    {
      schemaVersion,
      runner: results[0]?.runner ?? input.runner,
      aborted,
      interruption: input.signal.aborted ? String(input.signal.reason) : null,
      plannedAttempts: input.tasks.length * input.repetitions,
      ...(shared && { sharedBrowserCleanup }),
      ...summary,
      attempts: results.map(({ task_id, repetition, outcome, reason }) => ({
        task_id,
        repetition,
        outcome,
        reason,
        result: `${task_id}-${repetition}/result.json`,
      })),
    },
    [
      `# Benchmark summary`,
      '',
      `Agent ${input.runner.agent}, model ${input.runner.model} (${input.runner.effort}), stack ${input.runner.stack}.`,
      ...(aborted ? ['', '**The batch was aborted.**'] : []),
      ...results
        .filter(({ outcome }) => outcome === 'invalid')
        .map(() => `INVALID (${invalidFriendly.reason}).`),
      '',
      '| Task | Attempted | Complete | Unsupported | Excluded | Completion rate | Mean tokens |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...summary.tasks.map(
        (entry) =>
          `| ${entry.task_id} | ${entry.attempted} | ${entry.complete} | ${entry.unsupported} | ${entry.excluded} | ` +
          `${entry.completionRate ?? 'n/a'} | ${entry.tokens.mean ?? 'n/a'} |`,
      ),
      '',
    ].join('\n'),
  );
  console.log(paths.json);
  console.log(paths.markdown);
  const exitCode =
    aborted ||
    (shared && !sharedBrowserCleanup.workspaceRemoved) ||
    results.some(
      ({ outcome, issues }) =>
        outcome === 'incomplete' || outcome === 'invalid' || issues.length,
    )
      ? 1
      : 0;
  return { directory, summaryPath: paths.json, exitCode };
}
