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

import {
  reportEnvironment,
  type RunOutcome,
  writeReportPair,
} from '../tests/helpers/run-report.ts';
import { evaluate } from './evaluators/fixture-state.ts';
import { journalIdentity, recordingPaths } from './recorder/mcp-proxy.ts';
import { fingerprintIndex, redactArguments } from './recorder/redactions.ts';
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
} from './runners/contracts.ts';
import resultSchema from './schema/result.schema.json';
import taskSchema from './schema/task.schema.json';
import { Ajv2020 } from './schema/validator.ts';

const schemaVersion = 2;
const recorder = join(import.meta.dir, 'recorder/mcp-proxy.ts');
const ajv = new Ajv2020();
const validTask = ajv.compile<Task>(taskSchema);
const validResult = ajv.compile<Result>(resultSchema);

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

export function placeholders(task: Task, url: string, workspace: string) {
  const values: Record<string, string> = { url, workspace };
  for (const [key, { name }] of Object.entries(task.inputFiles ?? {})) {
    values[`files.${key}`] = join(workspace, 'inputs', name);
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

const recorded = (mcp: McpConfig, prefix: string) => [
  process.execPath,
  '--no-env-file',
  recorder,
  prefix,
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

async function attempt(
  task: Task,
  repetition: number,
  directory: string,
  input: BatchInput,
): Promise<Result> {
  const { agent, signal } = input;
  const startedAt = new Date().toISOString();
  const begin = performance.now();
  const base = join(directory, `${task.id}-${repetition}`);
  const trajectory = join(base, 'trajectory');
  mkdirSync(trajectory, { recursive: true, mode: 0o700 });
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
  const renderInstructions = (url: string) => {
    const values = placeholders(task, url, workspace);
    return templates.map((template) => render(template, values));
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

  try {
    stack = input.createStack({ workspace, signal });
    const files = Object.values(task.inputFiles ?? {});
    if (files.length) {
      const inputs = join(workspace, 'inputs');
      mkdirSync(inputs, { mode: 0o700 });
      for (const { name, base64 } of files) {
        writeFileSync(join(inputs, name), Buffer.from(base64, 'base64'), {
          flag: 'wx',
          mode: 0o600,
        });
      }
    }
    journal = openSync(hashes, 'wx+', 0o600);
    journalId = journalIdentity(fstatSync(journal, { bigint: true }));
    instructions = renderInstructions(
      task.startUrl ?? '[fixture URL unavailable]',
    );
    signal.throwIfAborted();
    await stack.prepare();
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
        instructions = renderInstructions(fixture.url);
      }
      started = true;
      const mcp = await stack.start(task);
      const deadline = performance.now() + input.timeoutMs;
      for (const [index, phase] of phases.entries()) {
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
        try {
          phase.run = await agent.run({
            instruction: [
              preamble(mcp.name),
              mcp.instructions,
              instructions[index],
            ].join('\n'),
            mcp: { ...mcp, command: recorded(mcp, recording) },
            model: input.runner.model,
            effort: input.runner.effort,
            timeoutMs: remaining,
            workspace,
            title: `${task.id} #${repetition} phase ${index + 1}`,
            signal,
          });
        } finally {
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
              if (
                status[1] === '1' ||
                starts !== ends ||
                starts + ends !== receipts.length ||
                (!starts &&
                  (phase.recording.length || phase.run?.finalAnswer != null))
              ) {
                issues.push('answer_redaction_unavailable');
              }
            } else {
              issues.push('recorder_status_unavailable');
            }
          } catch {
            issues.push('recorder_status_unavailable');
          }
        }
        const { run } = phase;
        phase.status = signal.aborted ? 'interrupted' : run.status;
        issues.push(...(run.issues ?? []));
        cleanup.agentCleanedUp =
          (cleanup.agentCleanedUp ?? true) && run.cleanedUp;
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
  if (started && stack) {
    try {
      await stack.stop();
      cleanup.browserStopped = true;
    } catch {
      cleanup.browserStopped = false;
      issues.push('browser_stop_unverified');
    }
  }
  const runs = phases.flatMap(({ run }) => (run ? [run] : []));
  const usage = runs.some((run) => run.usage)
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
      tool: redactText ? redactText(tool) : '[redacted]',
      arguments: redactText ? redactArguments(args, redactText) : {},
      action_status:
        status === 'success' ? ('SUCCESS' as const) : ('FAILED' as const),
    })),
  );
  const finalAnswer = phases.at(-1)?.run?.finalAnswer ?? null;
  const answer =
    redactText && finalAnswer !== null ? redactText(finalAnswer) : null;

  if (cleanup.browserStopped !== false && cleanup.agentCleanedUp !== false) {
    try {
      rmSync(workspace, { recursive: true, force: true });
      cleanup.workspaceRemoved = true;
    } catch {
      issues.push('workspace_remove_failed');
    }
  }
  if (!cleanup.workspaceRemoved) {
    cleanup.workspaceRemoved = false;
    console.error(`Retained workspace ${workspace}`);
  }
  await setImmediate();
  if (started && signal.aborted) {
    current.status = 'interrupted';
  }
  const exclusions = new Set(
    runs.flatMap((run) => run.rankingExclusions ?? []),
  );
  if (phases.some(({ status }) => status === 'interrupted')) {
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
  const { outcome, reason, checks } = evaluate(
    task,
    { environment, phases, metrics },
    state,
  );
  const result: Result = {
    schemaVersion,
    task_id: task.id,
    task: instructions.join('\n\n'),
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
    timing: { startedAt, elapsedMs },
    ...(usage && { usage }),
    metrics,
    phases: phases.map(({ status, durationMs, run }) => ({
      status,
      durationMs,
      harnessRef: run?.harnessRef ?? null,
    })),
    lifecycle,
    rankingExclusions: [...exclusions],
    issues: [...new Set(issues)],
    cleanup,
  };
  if (!validResult(result)) {
    throw Error(
      `Invalid result for ${task.id}: ${ajv.errorsText(validResult.errors)}.`,
    );
  }
  const paths = writeReportPair(
    join(base, 'result'),
    result,
    [
      `# ${task.id} #${repetition}`,
      '',
      `Outcome **${outcome}**${reason ? ` (${reason})` : ''}.`,
      `Steps ${history.length}. Observation bytes ${result.metrics.observationBytes}. Images ${result.metrics.observationImages}. ` +
        `Tokens ${usage?.totalTokens ?? 'unavailable'}. Elapsed ${(elapsedMs / 1000).toFixed(1)} s.`,
      ...(result.issues.length ? [`Issues ${result.issues.join(', ')}.`] : []),
      ...(result.rankingExclusions.length
        ? [`Ranking exclusions ${result.rankingExclusions.join(', ')}.`]
        : []),
      'See the [JSON result](./result.json) and the [screenshots](./trajectory/).',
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
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), 'benchmark-results-')),
  );
  const results: Result[] = [];
  let aborted = false;
  attempts: for (const task of input.tasks) {
    for (let n = 1; n <= input.repetitions; n++) {
      await setImmediate();
      if (input.signal.aborted) {
        break attempts;
      }
      console.error(`Running ${task.id} #${n}`);
      const result = await attempt(task, n, directory, input);
      results.push(result);
      // A cleanup failure can leave a browser or an agent session behind.
      if (
        result.cleanup.browserStopped === false ||
        result.cleanup.agentCleanedUp === false
      ) {
        aborted = true;
        break attempts;
      }
    }
  }
  aborted ||= input.signal.aborted;
  const summary = summarize(results);
  const base = join(directory, 'summary');
  const paths = writeReportPair(
    base,
    {
      schemaVersion,
      runner: results[0]?.runner ?? input.runner,
      aborted,
      interruption: input.signal.aborted ? String(input.signal.reason) : null,
      plannedAttempts: input.tasks.length * input.repetitions,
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
      ...(aborted ? ['', '**The batch stopped early.**'] : []),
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
    results.some(
      ({ outcome, issues }) => outcome === 'incomplete' || issues.length,
    )
      ? 1
      : 0;
  return { directory, summaryPath: paths.json, exitCode };
}
