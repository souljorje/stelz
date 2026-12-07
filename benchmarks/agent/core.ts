// Generic runner core. Adapters supply the agent and the browser stack. See README.md.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { evaluate } from '#benchmarks/agent/evaluators/fixture-state.ts';
import { recordingPath } from '#benchmarks/agent/recorder/mcp-proxy.ts';
import {
  type AgentAdapter,
  type AgentRun,
  type BrowserTarget,
  type Fixture,
  LifecycleFailure,
  type NumberedStep,
  type StackFactory,
  type Task,
  type TrajectoryStep,
  type Usage,
  usageKeys,
} from '#benchmarks/agent/runners/contracts.ts';
import { type Result, schemaVersion } from '#benchmarks/agent/schema/result.ts';
import { publicOutOfScopeTool } from '#benchmarks/agent/tasks/public-sites.ts';
import { pending } from '#benchmarks/public-sites/site.ts';
import {
  classifyOutcome,
  reportDirectory,
  reportEnvironment,
  writeReportPair,
} from '#benchmarks/shared/run-report.ts';

export type BatchInput = {
  tasks: Task[];
  repetitions: number;
  timeoutMs: number;
  agent: AgentAdapter;
  createStack: StackFactory;
  runner: Omit<Result['runner'], 'harnessVersion'>;
  gitCommit: string | null;
  signal: AbortSignal;
  outputRoot?: string;
};

const preamble = (name: string) =>
  [
    `Use only the tools of MCP server "${name}".`,
    'Do not use shell, fetch, filesystem tools, page scripts, or other MCP servers.',
    'End with a short final answer that states the result read on the page.',
  ].join('\n');

function sum<T>(runs: T[], value: (run: T) => number | null | undefined) {
  const values = runs.map(value);
  return runs.length && values.every((n) => typeof n === 'number')
    ? (values as number[]).reduce((total, n) => total + n, 0)
    : null;
}

function readTrajectory(file: string): TrajectoryStep[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const step = JSON.parse(line) as TrajectoryStep;
        if (
          !step ||
          typeof step.tool !== 'string' ||
          !['success', 'error'].includes(step.status) ||
          ![
            step.durationMs,
            step.observationBytes,
            step.observationImages,
          ].every((value) => Number.isSafeInteger(value) && value >= 0) ||
          !step.arguments ||
          typeof step.arguments !== 'object' ||
          Array.isArray(step.arguments)
        ) {
          throw Error('Invalid benchmark trajectory.');
        }
        return step;
      });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

type RecordedStep = NumberedStep & { screenshot: string | null };
type Phase = Result['phases'][number] & {
  run?: AgentRun;
  recording: RecordedStep[];
};
type SharedStack = { workspace: string; stack?: ReturnType<StackFactory> };
type Issue = Result['issues'][number];

const stopsBatch = (issue: Issue) =>
  issue === 'infrastructure' ||
  issue === 'cleanup_leftover' ||
  issue === 'isolation_leak';

function removeWorkspace(workspace: string, safe: boolean) {
  if (safe) {
    try {
      rmSync(workspace, { recursive: true, force: true });
      return true;
    } catch {
      // Report the retained workspace.
    }
  }
  console.error(`Retained benchmark workspace ${workspace}.`);
  return false;
}

async function captureScreenshot(
  target: BrowserTarget,
  recording: RecordedStep[],
  directory: string,
  signal: AbortSignal,
) {
  if (!recording.length) {
    return;
  }
  const shot = await target.capturePhaseScreenshot?.(recording);
  if (!shot || signal.aborted) {
    return;
  }
  const step = recording.find(({ step }) => step === shot.step);
  if (!step) {
    throw Error('Invalid screenshot step.');
  }
  const file = String(step.step).padStart(4, '0') + '.png';
  writeFileSync(join(directory, file), shot.png, { flag: 'wx', mode: 0o600 });
  step.screenshot = file;
}

function phaseUsage(phases: Phase[]) {
  return phases.some(({ run }) => run?.usage)
    ? (Object.fromEntries(
        usageKeys.map((key) => [
          key,
          sum(phases, ({ run }) => run?.usage?.[key]),
        ]),
      ) as Usage)
    : null;
}

async function attempt(
  task: Task,
  repetition: number,
  directory: string,
  input: BatchInput,
  shared?: SharedStack,
): Promise<Result> {
  const { agent, signal } = input;
  const isPublic = task.evaluation.type === 'public-site';
  let publicSite = isPublic
    ? pending('The page check did not run.')
    : undefined;
  const startedAt = new Date().toISOString();
  const begin = performance.now();
  const base = join(directory, `${task.id}-${repetition}`);
  const trajectory = join(base, 'trajectory');
  mkdirSync(isPublic ? base : trajectory, { recursive: true, mode: 0o700 });
  const workspace = realpathSync(
    mkdtempSync(join(tmpdir(), 'benchmark-work-')),
  );
  const prompts = [
    task.instruction,
    ...(task.postRestartInstruction ? [task.postRestartInstruction] : []),
  ];
  const phases: Phase[] = prompts.map(() => ({
    status: 'not_run',
    durationMs: null,
    recording: [],
  }));
  const lifecycle: Result['lifecycle'] = [];
  const issues = new Set<Issue>();
  const environment: Result['environment'] = {
    ...reportEnvironment(input.gitCommit),
    capabilities: null,
  };
  let instructions = [task.summary];
  let fixture: Fixture | undefined;
  let stack: ReturnType<StackFactory> | undefined;
  let current = phases[0]!;
  let safe = true;

  async function runPhases(
    browser: ReturnType<StackFactory>,
    target: BrowserTarget,
  ) {
    const { name, tools, fileReferences = {}, command } = target;
    const url = fixture?.url ?? task.startUrl;
    if (!url) {
      throw Error('The benchmark task needs a start page.');
    }
    instructions = prompts.map((prompt) => prompt({ url, fileReferences }));
    const deadline = performance.now() + input.timeoutMs;
    let nextStep = 0;
    for (const [index, phase] of phases.entries()) {
      current = phase;
      signal.throwIfAborted();
      if (index && performance.now() < deadline) {
        lifecycle.push(await browser.restart());
        fixture?.afterRestart?.();
        signal.throwIfAborted();
      }
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        phase.status = 'timeout';
        issues.add('timeout');
        break;
      }
      const recording = join(workspace, `phase-${index}`);
      const mcp = {
        name,
        tools,
        instructions: target.instructions,
        command: command(recording),
      };
      const runBegin = performance.now();
      safe = false;
      try {
        phase.run = await agent.run({
          instruction: [
            isPublic ? `Use only the ${name} MCP tools.` : preamble(name),
            target.instructions,
            instructions[index],
          ].join('\n'),
          mcp,
          model: input.runner.model,
          effort: input.runner.effort,
          timeoutMs: remaining,
          workspace,
          phase: index,
          evidence: join(base, `phase-${index + 1}`),
          signal,
        });
        safe = phase.run.cleanedUp;
      } finally {
        phase.durationMs = Math.round(performance.now() - runBegin);
      }
      const { run } = phase;
      phase.status = signal.aborted ? 'interrupted' : run.status;
      phase.loadedExtras = run.loadedExtras;
      if (run.issue) {
        issues.add(run.issue);
      }
      if (phase.status === 'timeout') {
        issues.add('timeout');
      }
      if (!safe) {
        issues.add('cleanup_leftover');
      }
      if (run.loadedExtras?.length) {
        phase.status = 'failed';
        issues.add('isolation_leak');
      }
      phase.recording = readTrajectory(recordingPath(recording)).map(
        (step) => ({
          ...step,
          step: nextStep++,
          screenshot: null,
          ...(isPublic && {
            tool: tools?.includes(step.tool) ? step.tool : publicOutOfScopeTool,
            arguments: {},
          }),
        }),
      );
      if (
        isPublic &&
        phase.recording.some(({ tool }) => tool === publicOutOfScopeTool)
      ) {
        issues.add('out_of_scope_tool');
      }
      if ([...issues].some(stopsBatch)) {
        break;
      }
      signal.throwIfAborted();
      if (isPublic) {
        if (
          phase.recording.some(
            ({ tool, status }) =>
              tool === 'tab_navigate' && status === 'success',
          )
        ) {
          if (!target.evaluate) {
            throw Error('Public site evaluation is unavailable.');
          }
          publicSite = await target.evaluate(task, deadline);
        } else {
          publicSite = pending('The agent did not confirm navigation.');
        }
        break;
      }
      if (phase.status !== 'completed') {
        break;
      }
      await captureScreenshot(target, phase.recording, trajectory, signal);
      signal.throwIfAborted();
    }
  }

  try {
    signal.throwIfAborted();
    stack =
      shared?.stack ??
      input.createStack({ workspace: shared?.workspace ?? workspace, signal });
    if (shared) {
      shared.stack = stack;
    }
    environment.capabilities = [...stack.capabilities];
    if (task.requires.every((name) => stack!.capabilities.includes(name))) {
      fixture = task.createFixture?.();
      await runPhases(stack, await stack.start(task));
    }
  } catch (error) {
    current.status = signal.aborted ? 'interrupted' : 'failed';
    if (error instanceof LifecycleFailure) {
      lifecycle.push(error.evidence);
    }
    if (!signal.aborted || error instanceof LifecycleFailure) {
      issues.add('infrastructure');
    }
  }
  Object.assign(environment, stack?.environment);
  const elapsedMs = Math.round(performance.now() - begin);
  let state: Record<string, boolean> = {};
  try {
    state = fixture?.state() ?? {};
  } catch {
    issues.add('infrastructure');
  }
  for (const stop of [
    () => fixture?.stop(),
    () => (shared ? undefined : stack?.stop()),
  ]) {
    try {
      await stop();
    } catch {
      safe = false;
    }
  }
  if (!safe) {
    issues.add('cleanup_leftover');
  }
  const cleanup = removeWorkspace(workspace, safe);
  if (safe && !cleanup) {
    issues.add('infrastructure');
  }
  await setImmediate();
  if (signal.aborted) {
    current.status = 'interrupted';
  }

  const history = phases.flatMap(({ recording }, phase) =>
    recording.map(({ status, ...step }) => ({
      ...step,
      phase,
      action_status:
        status === 'success' ? ('SUCCESS' as const) : ('FAILED' as const),
    })),
  );
  const metrics = {
    observationBytes: history.reduce(
      (total, step) => total + step.observationBytes,
      0,
    ),
    observationImages: history.reduce(
      (total, step) => total + step.observationImages,
      0,
    ),
    humanInterventions: phases.reduce((total, { recording }) => {
      const count = (name: string) =>
        recording.filter(
          ({ tool, status }) => tool === name && status === 'success',
        ).length;
      return total + Math.min(count('profile_pause'), count('profile_resume'));
    }, 0),
  };
  const pageComplete =
    !signal.aborted &&
    (publicSite?.verdict === 'PASS' || publicSite?.verdict === 'FAIL');
  const verdict = publicSite
    ? {
        outcome: classifyOutcome(pageComplete, metrics.humanInterventions > 0),
        reason: pageComplete ? null : 'public_site_incomplete',
        checks: {},
      }
    : evaluate(task, { environment, phases, metrics }, state);
  const failure = [...issues].find(stopsBatch);
  const usage = phaseUsage(phases);
  return {
    schemaVersion,
    task_id: task.id,
    task_version: task.version,
    task: instructions.join('\n\n'),
    agent_final_answer: null,
    action_history: history,
    repetition,
    runner: { ...input.runner, harnessVersion: agent.harnessVersion ?? null },
    environment,
    outcome: failure ? 'incomplete' : verdict.outcome,
    reason: failure ?? verdict.reason,
    evaluation: { type: task.evaluation.type, checks: verdict.checks },
    ...(publicSite && { publicSite }),
    timing: { startedAt, elapsedMs },
    ...(usage && { usage }),
    metrics,
    phases: phases.map(({ status, durationMs, loadedExtras }) => ({
      status,
      durationMs,
      loadedExtras,
    })),
    lifecycle,
    rankingExclusions: [
      ...[...issues].filter(
        (issue) => stopsBatch(issue) || issue === 'out_of_scope_tool',
      ),
      ...(signal.aborted ? ['interrupted'] : []),
    ],
    issues: [...issues],
    cleanup,
  };
}

function writeAttempt(directory: string, result: Result) {
  const {
    task_id: id,
    repetition,
    outcome,
    reason,
    publicSite,
    metrics,
    usage,
    timing,
    action_history: history,
  } = result;
  const base = join(directory, `${id}-${repetition}`);
  const paths = writeReportPair(
    join(base, 'result'),
    result,
    [
      `# ${id} #${repetition}`,
      '',
      `Outcome **${outcome}**${reason ? ` (${reason})` : ''}.`,
      ...(publicSite
        ? [
            `Page verdict **${publicSite.verdict}**. ${publicSite.reason}`,
            ...(publicSite.score === undefined
              ? []
              : [`Score ${publicSite.score}.`]),
            `Agent phase ${result.phases[0]!.status}.`,
          ]
        : []),
      `Steps ${history.length}. Observation bytes ${metrics.observationBytes}. Images ${metrics.observationImages}. ` +
        `Tokens ${usage?.totalTokens ?? 'unavailable'}. Elapsed ${(timing.elapsedMs / 1000).toFixed(1)} s.`,
      ...(result.issues.length ? [`Issues ${result.issues.join(', ')}.`] : []),
      ...(result.rankingExclusions.length
        ? [`Ranking exclusions ${result.rankingExclusions.join(', ')}.`]
        : []),
      publicSite
        ? 'See the [JSON result](./result.json).'
        : 'See the [JSON result](./result.json) and the [screenshots](./trajectory/).',
      '',
    ].join('\n'),
  );
  console.log(paths.json);
  console.log(paths.markdown);
  if (history.some(({ screenshot }) => screenshot)) {
    console.log(join(base, 'trajectory'));
  }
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
  const directory = realpathSync(reportDirectory('agent-', input.outputRoot));
  const results: Result[] = [];
  let aborted = false;
  const shared: SharedStack | undefined =
    input.tasks.length &&
    input.tasks.every(({ evaluation }) => evaluation.type === 'public-site')
      ? { workspace: mkdtempSync(join(tmpdir(), 'benchmark-public-')) }
      : undefined;
  let sharedBrowserCleanup = true;
  try {
    attempts: for (const task of input.tasks) {
      for (let n = 1; n <= input.repetitions; n++) {
        await setImmediate();
        if (input.signal.aborted) {
          break attempts;
        }
        console.error(`Running ${task.id} #${n}`);
        const result = await attempt(task, n, directory, input, shared);
        results.push(result);
        writeAttempt(directory, result);
        if (result.issues.some(stopsBatch)) {
          aborted = true;
          break attempts;
        }
      }
    }
  } finally {
    if (shared) {
      let stopped = true;
      try {
        await shared.stack?.stop();
      } catch {
        stopped = false;
      }
      sharedBrowserCleanup = removeWorkspace(shared.workspace, stopped);
      if (!sharedBrowserCleanup) {
        aborted = true;
        const last = results.at(-1);
        if (last) {
          const issue: Issue = stopped ? 'infrastructure' : 'cleanup_leftover';
          last.issues = [...new Set([...last.issues, issue])];
          last.rankingExclusions = [
            ...new Set([...last.rankingExclusions, issue]),
          ];
          last.outcome = 'incomplete';
          last.reason = issue;
          last.cleanup = false;
          writeAttempt(directory, last);
        }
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
      `Agent ${input.runner.provider}, model ${input.runner.model} (${input.runner.effort}), stack ${input.runner.stack}.`,
      ...(aborted ? ['', '**The batch was aborted.**'] : []),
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
