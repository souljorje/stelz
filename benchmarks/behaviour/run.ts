import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { type Result, runBatch } from '#benchmarks/agent/core.ts';
import { bbOpenCode } from '#benchmarks/agent/runners/bb-opencode.ts';
import { command } from '#benchmarks/agent/runners/contracts.ts';
import { reportEnvironment } from '#benchmarks/shared/run-report.ts';
import pkg from '#package.json';

import { runCoverage } from './coverage.ts';
import {
  agentTask,
  createProbeStack,
  createSession,
  runInput,
} from './driver.ts';
import {
  buildPage,
  fixtureSha256,
  type ProbeEvidence,
  startProbe,
} from './fixture.ts';
import {
  type Mode,
  type ModeResult,
  modes,
  publish,
  scriptedPasses,
} from './report.ts';
import { tasks } from './tasks.ts';

const runner = {
  agent: 'bb-opencode',
  stack: 'stelz',
  model: 'opencode-go/deepseek-v4.1-flash',
  effort: 'low',
};
const agentTimeoutMs = 300_000;

function isMode(value: string | undefined): value is Mode {
  return modes.some((mode) => mode === value);
}

function issue(error: unknown, signal: AbortSignal, fallback: string) {
  if (signal.aborted) {
    return String(signal.reason);
  }
  if (
    error instanceof Error &&
    /^(mcp_[a-z_]+_failed|task_[a-z]+_incomplete|[a-z_]+_(?:unverified|observed|timeout|ready))$/.test(
      error.message,
    )
  ) {
    return error.message;
  }
  return fallback;
}

async function agent(
  result: ModeResult,
  js: string,
  gitCommit: string | null,
  signal: AbortSignal,
) {
  let evidence: ProbeEvidence | null = null;
  const trial = result.trials[0]!;
  result.environment = { ...result.environment, ...runner, agentTimeoutMs };
  try {
    const batch = await runBatch({
      tasks: [agentTask],
      repetitions: 1,
      timeoutMs: agentTimeoutMs,
      agent: bbOpenCode(),
      createStack: createProbeStack,
      createFixture: () => {
        const site = startProbe(js, 'agent');
        evidence = site.evidence;
        return site;
      },
      runner,
      gitCommit,
      signal,
    });
    if (batch.exitCode === 0) {
      trial.status = 'complete';
    }
    const path = join(batch.directory, agentTask.id + '-1', 'result.json');
    if (signal.aborted && !evidence) {
      trial.issue = String(signal.reason);
      return;
    }
    const run = JSON.parse(readFileSync(path, 'utf8')) as Result;
    const {
      runner: metadata,
      environment,
      outcome,
      reason,
      evaluation,
      timing,
      phases,
      rankingExclusions,
      issues,
      cleanup,
      metrics,
      usage,
    } = run;
    result.agent = {
      runner: metadata,
      environment,
      outcome,
      reason,
      evaluation,
      timing,
      phases,
      rankingExclusions,
      issues,
      cleanup,
      metrics,
      usage,
    };
    if (
      outcome !== 'auto' ||
      cleanup.browserStopped !== true ||
      rankingExclusions.length ||
      !tasks.every((id) => run.evaluation.checks[id])
    ) {
      trial.status = 'incomplete';
    }
    trial.issue =
      trial.status === 'complete'
        ? null
        : (reason ??
          (issues.length ? 'agent_harness_issues' : 'agent_incomplete'));
  } catch {
    trial.status = 'incomplete';
    trial.issue = issue(null, signal, 'agent_batch_failed');
  } finally {
    trial.evidence = evidence;
  }
}

async function local(result: ModeResult, js: string, signal: AbortSignal) {
  const session = createSession(signal);
  try {
    await session.start();
    for (const trial of result.trials) {
      if (signal.aborted) {
        break;
      }
      const site = startProbe(
        js,
        trial.pass === 'human' ? 'human' : 'scripted',
      );
      trial.evidence = site.evidence;
      try {
        if (trial.pass === 'agent') {
          throw Error('Unexpected agent trial');
        }
        await runInput(session, site, trial.pass, signal);
        trial.status = 'complete';
        trial.issue = null;
      } catch (error) {
        trial.issue = issue(error, signal, 'input_trial_failed');
        // Do not send further actions after an MCP failure with uncertain input.
        if (trial.issue.startsWith('mcp_')) {
          break;
        }
      } finally {
        await site.stop();
      }
    }
    if (
      result.mode === 'scripted' &&
      !signal.aborted &&
      !result.trials.some(({ issue }) => issue?.startsWith('mcp_'))
    ) {
      result.coverage = await runCoverage(session, js, signal);
    }
  } catch (error) {
    result.issues.push(
      issue(error, signal, 'session_start_or_coverage_failed'),
    );
  } finally {
    Object.assign(result.environment, session.environment);
    try {
      await session.close();
    } catch {
      result.issues.push('browser_stop_unverified');
    }
  }
}

async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      mode: { type: 'string' },
      'out-dir': { type: 'string' },
    },
  });
  if (!isMode(values.mode) || values['out-dir'] === '') {
    throw Error('Use --mode scripted|agent|human [--out-dir DIRECTORY].');
  }
  const mode = values.mode;
  const node = (await command(['node', '--version'])).trim();
  if (!/^v26\./.test(node)) {
    throw Error('Use Node 26 on PATH.');
  }
  const selected = values['out-dir'];
  const directory = selected
    ? resolve(selected)
    : mkdtempSync(join(tmpdir(), 'stelz-behaviour-'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  delete process.env.STELZ_TEST_SEED_HOME;
  const interrupt = new AbortController();
  const onInt = () => interrupt.abort('interrupted_sigint');
  const onTerm = () => interrupt.abort('interrupted_sigterm');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const { signal } = interrupt;
  try {
    const [git, dirty, js] = await Promise.all([
      command(['git', 'rev-parse', 'HEAD']).catch(() => ''),
      command(['git', 'status', '--porcelain'])
        .then((output) => Boolean(output.trim()))
        .catch(() => null),
      buildPage(),
    ]);
    const gitCommit = git.trim() || null;
    const result: ModeResult = {
      schemaVersion: 1,
      mode,
      startedAt: new Date().toISOString(),
      environment: {
        ...reportEnvironment(gitCommit),
        dirtyWorktree: dirty,
        fixtureSha256: fixtureSha256(js),
        node,
        bun: Bun.version,
        sourceStelzVersion: pkg.version,
        camoufoxLauncher: pkg.dependencies.camoufox,
        camofoxBrowser: pkg.dependencies['@askjo/camofox-browser'],
        playwright: pkg.dependencies['playwright-core'],
      },
      trials: (mode === 'scripted' ? scriptedPasses : [mode]).map((pass) => ({
        pass,
        status: 'incomplete',
        issue: 'not_run',
        evidence: null,
      })),
      issues: [],
      coverage: null,
      agent: null,
    };
    if (mode === 'agent') {
      await agent(result, js, gitCommit, signal);
    } else {
      await local(result, js, signal);
    }
    if (signal.aborted && !result.issues.includes(String(signal.reason))) {
      result.issues.push(String(signal.reason));
    }
    console.log(join(directory, mode + '.json'));
    console.log(publish(directory, result));
    return result.issues.length ||
      result.trials.some(({ status }) => status !== 'complete') ||
      result.coverage?.issues.length
      ? 1
      : 0;
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

process.exitCode = await main(process.argv.slice(2)).catch((error) => {
  console.error(
    error instanceof Error ? error.message : 'Behaviour probe failed.',
  );
  return 2;
});
