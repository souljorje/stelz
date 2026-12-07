// Generic runner core. Adapters supply the agent and the browser stack. See README.md.
import {
  existsSync,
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
import type { PublicVerdict } from '#benchmarks/agent/evaluators/public-site.ts';
import { recordingPath } from '#benchmarks/agent/recorder/mcp-proxy.ts';
import {
  type AgentAdapter,
  type AgentRun,
  type Fixture,
  LifecycleFailure,
  type McpConfig,
  type NumberedStep,
  type StackFactory,
  type Task,
  type TrajectoryStep,
  type Usage,
} from '#benchmarks/agent/runners/contracts.ts';
import {
  assertResult,
  type Result,
  schemaVersion,
} from '#benchmarks/agent/schema/result.ts';
import {
  monitorNeal,
  neal,
  type NealTarget,
  nealTools,
} from '#benchmarks/agent/tasks/neal.ts';
import {
  publicAgentTools,
  publicOutOfScopeTool,
} from '#benchmarks/agent/tasks/public-sites.ts';
import { pending } from '#benchmarks/public-sites/site.ts';
import {
  classifyOutcome,
  reportDirectory,
  reportEnvironment,
  writeReportPair,
} from '#benchmarks/shared/run-report.ts';

const recorder = join(import.meta.dir, 'recorder/mcp-proxy.ts');
export type BatchInput = {
  tasks: Task[];
  repetitions: number;
  timeoutMs: number;
  agent: AgentAdapter;
  createStack: StackFactory;
  runner: { agent: string; stack: string; model: string; effort: string };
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

const recorded = (
  mcp: McpConfig,
  prefix: string,
  publicSite?: string,
  target?: NealTarget,
) => [
  process.execPath,
  '--no-env-file',
  recorder,
  prefix,
  ...(publicSite ? [`--public-site=${publicSite}`] : []),
  ...(target ? [target.profileId, target.tabId] : []),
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
): Promise<Result> {
  const { agent, signal } = input;
  const isPublic = task.evaluation.type === 'public-site';
  const open = task.id === neal.id;
  const permittedTools = open ? nealTools : publicAgentTools;
  let progress:
    ReturnType<ReturnType<typeof monitorNeal>['finish']> | undefined;
  let finalLevel: number | null = null;
  let publicSite: PublicVerdict | undefined = isPublic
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
  const prefix = join(workspace, 'phase-');
  const prompts = [task.instruction];
  if (task.postRestartInstruction !== undefined) {
    prompts.push(task.postRestartInstruction);
  }
  const phases: Phase[] = prompts.map(() => ({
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
  let instructions = [task.summary ?? task.id];
  let fixture: Fixture | undefined;
  let stack: ReturnType<StackFactory> | undefined;
  let started = false;
  let stage = 'prepare';
  let current = phases[0]!;
  let nextStep = 0;

  try {
    stack =
      shared?.stack ??
      input.createStack({ workspace: shared?.workspace ?? workspace, signal });
    signal.throwIfAborted();
    if (shared) {
      shared.stack = stack;
    }
    const capabilities = [...stack.capabilities];
    environment.capabilities = capabilities;
    signal.throwIfAborted();
    if (task.requires.every((name) => capabilities.includes(name))) {
      stage = 'start';
      fixture = task.createFixture?.();
      started = true;
      const {
        fileReferences = {},
        humanHandoff,
        nealTarget,
        readLevel,
        capturePhaseScreenshot,
        evaluatePublicSite,
        ...mcp
      } = await stack.start(task);
      const url = fixture?.url ?? task.startUrl;
      if (!url) {
        throw Error(`Task ${task.id} has no start page.`);
      }
      instructions = prompts.map((prompt) =>
        prompt({ url, fileReferences, humanHandoff }),
      );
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
        const recording = prefix + index;
        const progressFile = recording + '.progress.jsonl';
        const monitor = open
          ? monitorNeal(progressFile, remaining, signal)
          : undefined;
        const evidence = join(base, `phase-${index + 1}`);
        stage = 'agent';
        const runBegin = performance.now();
        try {
          phase.run = await agent.run({
            instruction: [
              isPublic
                ? `Use only the ${mcp.name} MCP tools.`
                : preamble(mcp.name),
              mcp.instructions,
              instructions[index],
            ].join('\n'),
            mcp: {
              ...mcp,
              command: recorded(
                mcp,
                recording,
                isPublic ? task.id : undefined,
                nealTarget,
              ),
            },
            model: input.runner.model,
            effort: input.runner.effort,
            timeoutMs: monitor ? null : remaining,
            workspace,
            phase: index,
            evidence,
            title: `${task.id} #${repetition} phase ${index + 1}`,
            signal: monitor?.signal ?? signal,
            omitFinalAnswer: true,
          });
        } finally {
          if (monitor) {
            progress = monitor.finish(phase.run?.status);
            if (!progress.readable) {
              issues.push('open_evidence_unavailable');
            }
            if (existsSync(progressFile)) {
              writeFileSync(
                join(base, 'progress.jsonl'),
                readFileSync(progressFile),
                { mode: 0o600 },
              );
            }
          }
          phase.durationMs = Math.round(performance.now() - runBegin);
          phase.recording = readTrajectory(
            recordingPath(recording),
            issues,
          ).map((step) => ({
            ...step,
            step: nextStep++,
            screenshot: null,
          }));
        }
        const { run } = phase;
        phase.status = signal.aborted ? 'interrupted' : run.status;
        if (
          progress?.stopReason === 'stalled' ||
          progress?.stopReason === 'setup_failed'
        ) {
          phase.status = 'timeout';
        } else if (progress?.stopReason === 'left-page') {
          phase.status = 'failed';
        }
        issues.push(...(run.issues ?? []));
        cleanup.agentCleanedUp =
          (cleanup.agentCleanedUp ?? true) && run.cleanedUp;
        if (run.loadedExtras?.length) {
          phase.status = 'failed';
          issues.push('harness_loaded_extras');
          if (isPublic) {
            publicSite = pending(
              'The harness loaded extra tools or configuration.',
            );
          }
          break;
        }
        if (isPublic) {
          if (
            phase.recording.some(({ tool }) => !permittedTools.includes(tool))
          ) {
            issues.push('out_of_scope_tool');
          }
          const navigated = phase.recording.some(
            ({ tool, status }) =>
              tool === 'tab_navigate' && status === 'success',
          );
          if (!run.cleanedUp) {
            publicSite = pending('Agent cleanup is unverified.');
          } else if (open || navigated) {
            if (!open && phase.status === 'interrupted') {
              break;
            }
            try {
              if (open && readLevel) {
                finalLevel = await readLevel();
              } else if (evaluatePublicSite) {
                publicSite = await evaluatePublicSite(task, deadline);
              } else {
                throw Error('Public site evaluation is unavailable.');
              }
            } catch (error) {
              if (error instanceof LifecycleFailure) {
                lifecycle.push(error.evidence);
                const revocationFailed =
                  error.message === 'script_revocation_unverified';
                issues.push(
                  revocationFailed
                    ? 'script_revocation_unverified'
                    : 'phase_control_unverified',
                );
                publicSite = pending(
                  revocationFailed
                    ? 'Script revocation is unverified.'
                    : 'Control release is unverified.',
                );
              } else if (open || !signal.aborted) {
                issues.push('public_site_read_failed');
                publicSite = pending('The read-only page check failed.');
              }
            }
          } else {
            publicSite = pending('The agent did not confirm navigation.');
          }
          break;
        }
        if (phase.status !== 'completed' || !run.cleanedUp) {
          break;
        }
        stage = 'capture';
        if (capturePhaseScreenshot && phase.recording.length) {
          try {
            const shot = await capturePhaseScreenshot(phase.recording);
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
  const history = phases.flatMap(({ recording }, phase) =>
    (recording ?? []).map(({ status, tool, arguments: args, ...step }) => ({
      ...step,
      phase,
      tool:
        isPublic && !permittedTools.includes(tool)
          ? publicOutOfScopeTool
          : tool,
      arguments: isPublic ? {} : args,
      action_status:
        status === 'success' ? ('SUCCESS' as const) : ('FAILED' as const),
    })),
  );

  // The shared browser keeps its service files in the suite workspace.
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
    console.error(
      `Retained workspace ${workspace}. It can contain private page data and logs. Stop the browser, then delete the folder.`,
    );
  }
  await setImmediate();
  if (started && signal.aborted && !open) {
    current.status = 'interrupted';
  }
  const exclusions = new Set(
    runs.flatMap((run) => run.rankingExclusions ?? []),
  );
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
      'trajectory_step_invalid',
      'trajectory_unavailable',
      'workspace_remove_failed',
    ]) {
      if (issues.includes(issue)) {
        exclusions.add(issue);
      }
    }
  }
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
    humanInterventions:
      phases.reduce((total, phase) => {
        const steps = phase.recording ?? [];
        return (
          total +
          Math.min(
            steps.filter(
              ({ tool, status }) =>
                tool === 'profile_pause' && status === 'success',
            ).length,
            steps.filter(
              ({ tool, status }) =>
                tool === 'profile_resume' && status === 'success',
            ).length,
          )
        );
      }, 0) + (sum(runs, (run) => run.humanInterventions) ?? 0),
  };
  const openTask: Result['openTask'] = open
    ? {
        stopReason:
          progress?.stopReason ??
          (signal.aborted ? 'operator_interrupt' : 'setup_failed'),
        elapsedMs: progress?.elapsedMs ?? 0,
        toolCalls: progress?.toolCalls ?? history.length,
        finalLevel,
        highestLevel:
          finalLevel === null
            ? (progress?.highestLevel ?? null)
            : Math.max(finalLevel, progress?.highestLevel ?? 0),
      }
    : undefined;
  const pageComplete = open
    ? finalLevel !== null
    : !signal.aborted &&
      (publicSite?.verdict === 'PASS' || publicSite?.verdict === 'FAIL');
  const { outcome, reason, checks } = publicSite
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
    task_version: task.version,
    task: instructions.join('\n\n'),
    agent_final_answer: null,
    action_history: history,
    repetition,
    runner: {
      ...input.runner,
      harness: agent.harness,
      harnessVersion: agent.harnessVersion ?? null,
      provider: agent.provider,
    },
    environment,
    outcome,
    reason,
    evaluation: { type: task.evaluation.type, checks },
    ...(openTask ? { openTask } : publicSite && { publicSite }),
    timing: { startedAt, elapsedMs },
    ...(usage && { usage }),
    metrics,
    phases: phases.map(({ status, durationMs, run }) => ({
      status,
      durationMs,
      harnessRef: isPublic ? null : (run?.harnessRef ?? null),
      ...(run?.loadedExtras && { loadedExtras: run.loadedExtras }),
    })),
    lifecycle,
    rankingExclusions: [...exclusions],
    issues: [...new Set(issues)],
    cleanup,
  };
  assertResult(result, `result (${task.id} #${repetition})`);
  const paths = writeReportPair(
    join(base, 'result'),
    result,
    [
      `# ${task.id} #${repetition}`,
      '',
      `Outcome **${outcome}**${reason ? ` (${reason})` : ''}.`,
      ...(openTask
        ? [
            `Final level ${openTask.finalLevel ?? 'unavailable'}. Stop reason ${openTask.stopReason}.`,
          ]
        : publicSite
          ? [
              `Page verdict **${publicSite.verdict}**. ${publicSite.reason}`,
              ...(publicSite.score === undefined
                ? []
                : [`Score ${publicSite.score}.`]),
              `Agent phase ${phases[0]!.status}.`,
            ]
          : []),
      `Steps ${history.length}. Observation bytes ${result.metrics.observationBytes}. Images ${result.metrics.observationImages}. ` +
        `Tokens ${usage?.totalTokens ?? 'unavailable'}. Elapsed ${(elapsedMs / 1000).toFixed(1)} s.`,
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
  if (input.repetitions !== 1 && input.tasks.some(({ id }) => id === neal.id)) {
    throw Error('Use one repetition for the open public task.');
  }
  const directory = realpathSync(reportDirectory('agent-', input.outputRoot));
  const results: Result[] = [];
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
    /^(start_failed|prepare_failed|phase_control_unverified|script_revocation_unverified)$/;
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
      `Agent ${input.runner.agent}, model ${input.runner.model} (${input.runner.effort}), stack ${input.runner.stack}.`,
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
    (shared && !sharedBrowserCleanup.workspaceRemoved) ||
    results.some(
      ({ outcome, issues }) => outcome === 'incomplete' || issues.length,
    )
      ? 1
      : 0;
  return { directory, summaryPath: paths.json, exitCode };
}
