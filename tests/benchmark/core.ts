// Generic runner core. Adapters supply the agent and the browser stack. See README.md.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import {
  reportEnvironment,
  type RunOutcome,
  writeReportPair,
} from '../helpers/run-report.ts';
import { type Evaluator, fixtureState } from './evaluators/fixture-state.ts';
import { startFixture } from './fixtures/local.ts';
import { redactArguments, textRedactor } from './recorder/redactions.ts';
import {
  type AgentAdapter,
  type AgentRun,
  LifecycleFailure,
  type McpConfig,
  type RunStatus,
  type StackFactory,
  type Task,
  type TrajectoryStep,
  type Usage,
} from './runners/contracts.ts';
import taskSchema from './schema/task.schema.json';
import { Ajv2020 } from './schema/validator.ts';

const schemaVersion = 2;
const evaluators: Record<string, Evaluator> = {
  'fixture-state': fixtureState,
};
const recorder = join(import.meta.dir, 'recorder/mcp-proxy.ts');
const ajv = new Ajv2020();
const validTask = ajv.compile<Task>(taskSchema);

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
  timing: { startedAt: string; elapsedMs: number; agentMs: number };
  usage: Usage | null;
  metrics: {
    toolCalls: number;
    observationBytes: number;
    humanInterventions: number | null;
  };
  phases: {
    status: RunStatus | 'not_run';
    harnessRef: string | null;
    durationMs: number | null;
  }[];
  lifecycle: Record<string, unknown>[];
  fixtureState: Record<string, boolean> | null;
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

const recorded = (
  mcp: McpConfig,
  out: string,
  redactions: string,
  status: string,
) => [
  process.execPath,
  '--no-env-file',
  recorder,
  '--out',
  out,
  '--redactions',
  redactions,
  '--status',
  status,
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
  if (!existsSync(file)) {
    return [];
  }
  let lines: string[];
  try {
    lines = readFileSync(file, 'utf8').split('\n');
  } catch {
    issues.push('trajectory_unavailable');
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

function appendTrajectory(
  history: Result['action_history'],
  phase: number,
  steps: TrajectoryStep[],
) {
  for (const step of steps) {
    history.push({
      step: history.length,
      phase,
      tool: step.tool,
      arguments: step.arguments,
      action_status: step.status === 'success' ? 'SUCCESS' : 'FAILED',
      durationMs: step.durationMs,
      observationBytes: step.observationBytes,
      screenshot: null,
    });
  }
}

async function attempt(
  task: Task,
  repetition: number,
  directory: string,
  input: BatchInput,
): Promise<Result> {
  const { agent, signal } = input;
  const startedAt = new Date().toISOString(),
    begin = performance.now();
  const base = join(directory, `${task.id}-${repetition}`);
  const trajectory = join(base, 'trajectory');
  mkdirSync(trajectory, { recursive: true, mode: 0o700 });
  const workspace = realpathSync(
    mkdtempSync(join(tmpdir(), 'benchmark-work-')),
  );
  const redactions = join(workspace, 'redactions');
  const recordings: {
    file: string;
    status: string;
    read?: true;
  }[] = [];
  const history: Result['action_history'] = [];
  const phases: Result['phases'] = task.phases.map(() => ({
    status: 'not_run',
    harnessRef: null,
    durationMs: null,
  }));
  const runs: AgentRun[] = [];
  const lifecycle: Record<string, unknown>[] = [];
  const issues: string[] = [];
  const cleanup: Result['cleanup'] = {
    browserStopped: null,
    agentCleanedUp: null,
    workspaceRemoved: null,
  };
  let environment: Result['environment'] = {
    ...reportEnvironment(input.gitCommit),
    capabilities: null,
  };
  let fixture: ReturnType<typeof startFixture> | null = null;
  let instructions = task.phases.map(({ instruction }) => instruction);
  const renderPhases = (url: string) => {
    const values = placeholders(task, url, workspace);
    return task.phases.map(({ instruction }) => render(instruction, values));
  };
  let started = false,
    stage = 'prepare',
    agentMs = 0,
    phaseIndex = 0;
  let stack: ReturnType<StackFactory> | undefined;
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
    writeFileSync(redactions, '', { flag: 'wx', mode: 0o600 });
    instructions = renderPhases(task.startUrl ?? '[fixture URL unavailable]');
    signal.throwIfAborted();
    const prepared = await stack.prepare();
    environment = {
      ...environment,
      ...prepared.environment,
      capabilities: prepared.capabilities,
    };
    signal.throwIfAborted();
    // An attempt without a required capability is recorded, not started.
    if (task.requires.every((name) => prepared.capabilities.includes(name))) {
      stage = 'start';
      fixture = task.fixture ? startFixture(task) : null;
      if (fixture) {
        instructions = renderPhases(fixture.url);
      }
      started = true;
      const mcp = await stack.start(task);
      const deadline = performance.now() + input.timeoutMs;
      for (const [index, phase] of task.phases.entries()) {
        phaseIndex = index;
        stage = 'phase';
        signal.throwIfAborted();
        if (performance.now() >= deadline) {
          phases[index]!.status = 'timeout';
          break;
        }
        if (phase.lifecycle === 'restart-browser') {
          stage = 'restart';
          lifecycle.push(await stack.restart());
          fixture?.afterRestart();
          signal.throwIfAborted();
        }
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) {
          phases[index]!.status = 'timeout';
          break;
        }
        const status = join(workspace, `recorder-${index}.status`);
        const recording: (typeof recordings)[number] = {
          file: join(workspace, `trajectory-${index}.jsonl`),
          status,
        };
        // Reserve one byte each for trajectory and redaction write failures.
        stage = 'recorder';
        writeFileSync(status, '00', { flag: 'wx', mode: 0o600 });
        recordings.push(recording);
        stage = 'agent';
        const runBegin = performance.now();
        const run = await agent.run({
          instruction: [
            preamble(mcp.name),
            mcp.instructions,
            instructions[index],
          ].join('\n'),
          mcp: {
            ...mcp,
            command: recorded(mcp, recording.file, redactions, status),
          },
          model: input.runner.model,
          effort: input.runner.effort,
          timeoutMs: remaining,
          workspace,
          title: `${task.id} #${repetition} phase ${index + 1}`,
          signal,
        });
        const durationMs = Math.round(performance.now() - runBegin);
        agentMs += durationMs;
        runs.push(run);
        phases[index] = {
          status: signal.aborted ? 'interrupted' : run.status,
          harnessRef: run.harnessRef ?? null,
          durationMs,
        };
        issues.push(...(run.issues ?? []));
        cleanup.agentCleanedUp =
          (cleanup.agentCleanedUp ?? true) && run.cleanedUp;
        if (phases[index]!.status !== 'completed' || !run.cleanedUp) {
          break;
        }
        if (stack.capturePhaseScreenshot) {
          const steps = readTrajectory(recording.file, issues);
          const offset = history.length;
          appendTrajectory(history, index, steps);
          recording.read = true;
          if (steps.length) {
            try {
              const shot = await stack.capturePhaseScreenshot(steps);
              if (shot && !signal.aborted) {
                if (!steps[shot.step]) {
                  throw Error('Invalid screenshot step');
                }
                const action = history[offset + shot.step]!;
                const file = String(action.step).padStart(4, '0') + '.png';
                writeFileSync(join(trajectory, file), shot.png, {
                  flag: 'wx',
                  mode: 0o600,
                });
                action.screenshot = file;
              }
            } catch (error) {
              if (error instanceof LifecycleFailure) {
                lifecycle.push(error.evidence);
                issues.push('phase_control_unverified');
                phases[index]!.status = 'failed';
                break;
              }
              if (!signal.aborted) {
                issues.push('phase_screenshot_failed');
              }
            }
          }
        }
        if (signal.aborted) {
          phases[index]!.status = 'interrupted';
          break;
        }
      }
    }
  } catch (error) {
    if (stage === 'prepare') {
      environment = {
        ...environment,
        ...stack?.environment,
        capabilities: environment.capabilities,
      };
    }
    if (error instanceof LifecycleFailure) {
      lifecycle.push(error.evidence);
    }
    if (stage === 'agent') {
      cleanup.agentCleanedUp = false;
    }
    phases[phaseIndex]!.status = signal.aborted ? 'interrupted' : 'failed';
    if (!signal.aborted) {
      issues.push(`${stage}_failed`);
    }
  }
  const elapsedMs = Math.round(performance.now() - begin);
  const state = fixture?.state() ?? null;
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
  for (const [phase, recording] of recordings.entries()) {
    if (!recording.read) {
      appendTrajectory(history, phase, readTrajectory(recording.file, issues));
    }
    try {
      const status = readFileSync(recording.status, 'utf8');
      if (!/^[01]{2}$/.test(status)) {
        throw Error('Invalid recorder status');
      }
      if (status[0] === '1') {
        issues.push('trajectory_write_failed');
      }
      if (status[1] === '1') {
        issues.push('answer_redaction_unavailable');
      }
    } catch {
      issues.push('recorder_status_unavailable');
    }
  }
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
  let answer: string | null = null;
  const finalAnswer = runs.at(-1)?.finalAnswer ?? null;
  if (history.length || finalAnswer !== null) {
    try {
      const redactText = textRedactor(
        readFileSync(redactions, 'utf8').split('\n'),
      );
      for (const step of history) {
        step.tool = redactText(step.tool);
        step.arguments = redactArguments(step.arguments, redactText);
      }
      if (
        finalAnswer !== null &&
        runs.length === task.phases.length &&
        !issues.includes('answer_redaction_unavailable') &&
        !issues.includes('recorder_status_unavailable')
      ) {
        answer = redactText(finalAnswer);
      }
    } catch {
      issues.push('answer_redaction_unavailable');
    }
  }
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
    phases[phaseIndex]!.status = 'interrupted';
  }
  const exclusions = new Set(
    runs.flatMap((run) => run.rankingExclusions ?? []),
  );
  if (phases.some(({ status }) => status === 'interrupted')) {
    exclusions.add('interrupted');
  }
  const result: Result = {
    schemaVersion,
    task_id: task.id,
    task: instructions.join('\n\n'),
    agent_final_answer: answer,
    action_history: history,
    repetition,
    runner: {
      agent: input.runner.agent,
      harness: agent.harness,
      provider: agent.provider,
      model: input.runner.model,
      effort: input.runner.effort,
      stack: input.runner.stack,
    },
    environment,
    outcome: 'incomplete',
    reason: null,
    evaluation: { type: task.evaluation.type, checks: {} },
    timing: { startedAt, elapsedMs, agentMs },
    usage,
    metrics: {
      toolCalls: history.length,
      observationBytes: history.reduce(
        (total, step) => total + step.observationBytes,
        0,
      ),
      humanInterventions: sum(runs, (run) => run.humanInterventions),
    },
    phases,
    lifecycle,
    fixtureState: state,
    rankingExclusions: [...exclusions],
    issues: [...new Set(issues)],
    cleanup,
  };
  const evaluate = evaluators[task.evaluation.type];
  if (!evaluate) {
    throw Error(`Unknown evaluation type: ${task.evaluation.type}.`);
  }
  const { outcome, reason, checks } = await evaluate(task, result);
  Object.assign(result, { outcome, reason });
  result.evaluation.checks = checks;
  const paths = writeReportPair(
    join(base, 'result'),
    result,
    [
      `# ${task.id} #${repetition}`,
      '',
      `Outcome **${outcome}**${reason ? ` (${reason})` : ''}.`,
      `Steps ${history.length}. Observation bytes ${result.metrics.observationBytes}. ` +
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
  const tasks = [...new Set(attempts.map(({ task_id }) => task_id))].map(
    (task_id) => {
      const samples = attempts.filter((attempt) => attempt.task_id === task_id);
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
  const ranked = tasks.filter((entry) => entry.completionRate !== null);
  const entries = ranked.filter(
    (entry) => entry.tokens.mean !== null || entry.costUsd.mean !== null,
  );
  const basis =
    ranked.every((entry) => entry.costUsd.mean !== null) ||
    entries.every((entry) => entry.tokens.mean === null)
      ? 'costUsd'
      : 'tokens';
  const costs = entries.flatMap((entry) => entry[basis].mean ?? []);
  const highest = costs.length ? Math.max(...costs) : null;
  const rates = ranked.flatMap((entry) => entry.completionRate ?? []);
  const lowest = rates.length ? Math.min(...rates) : null;
  const complete = tasks.reduce((total, entry) => total + entry.complete, 0);
  return {
    attempted: tasks.reduce((total, entry) => total + entry.attempted, 0),
    excluded: tasks.reduce((total, entry) => total + entry.excluded, 0),
    complete,
    incomplete: attempts.length - complete,
    tasks,
    leastReliable: ranked
      .filter((entry) => entry.completionRate === lowest)
      .map(({ task_id }) => task_id),
    mostExpensive:
      highest !== null
        ? {
            basis,
            mean: highest,
            tasks: entries
              .filter((entry) => entry[basis].mean === highest)
              .map(({ task_id }) => task_id),
          }
        : null,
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
