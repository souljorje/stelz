import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { type Result, runBatch } from '#benchmarks/agent/core.ts';
import { bbOpenCode } from '#benchmarks/agent/runners/bb-opencode.ts';
import { command } from '#benchmarks/agent/runners/contracts.ts';
import { oneOf } from '#benchmarks/shared/benchmark-data.ts';
import { reportEnvironment } from '#benchmarks/shared/run-report.ts';
import pkg from '#package.json';

import {
  agentTask,
  createProbeStack,
  createSession,
  runInput,
} from './driver.ts';
import { buildPage, fixtureSha256, startProbe } from './fixture.ts';
import {
  agentMetadata,
  type ModeResult,
  modes,
  publish,
  schemaVersion,
  scriptedPasses,
} from './report.ts';
const runner = {
  agent: 'bb-opencode',
  stack: 'stelz',
  model: 'opencode-go/deepseek-v4.1-flash',
  effort: 'low',
};
const agentTimeoutMs = 300_000;
function issue(error: unknown, signal: AbortSignal, fallback: string) {
  const code = error instanceof Error ? error.message : '';
  return signal.aborted
    ? String(signal.reason)
    : /^[a-z_]+$/.test(code)
      ? code
      : fallback;
}

async function agent(result: ModeResult, js: string, signal: AbortSignal) {
  const trial = result.trials[0]!;
  Object.assign(result.environment, runner, { agentTimeoutMs });
  try {
    const batch = await runBatch({
      tasks: [agentTask],
      repetitions: 1,
      timeoutMs: agentTimeoutMs,
      agent: bbOpenCode(),
      createStack: createProbeStack,
      createFixture: () => {
        const site = startProbe(js, false);
        trial.evidence = site.evidence;
        return site;
      },
      runner,
      gitCommit: result.environment.gitCommit as string | null,
      signal,
    });
    const path = join(batch.directory, agentTask.id + '-1/result.json');
    const run = (await Bun.file(path).json()) as Result;
    result.agent = agentMetadata(run);
    Object.assign(result.environment, run.environment);
    const success = batch.exitCode === 0 && run.outcome === 'auto';
    const complete =
      success && run.cleanup.browserStopped && !run.rankingExclusions.length;
    trial.status = complete ? 'complete' : 'incomplete';
    trial.issue = complete ? null : (run.reason ?? 'agent_incomplete');
  } catch {
    trial.issue = issue(null, signal, 'agent_batch_failed');
  }
}
async function local(result: ModeResult, js: string, signal: AbortSignal) {
  const session = createSession(signal);
  try {
    await session.start();
    for (const trial of result.trials) {
      if (signal.aborted || trial.pass === 'agent') {
        break;
      }
      const site = startProbe(js, trial.pass === 'human');
      trial.evidence = site.evidence;
      try {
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
  } catch (error) {
    result.issues.push(issue(error, signal, 'session_failed'));
  } finally {
    Object.assign(result.environment, session.environment);
    await session
      .close()
      .catch(() => result.issues.push('browser_stop_unverified'));
  }
}

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { mode: { type: 'string' }, 'out-dir': { type: 'string' } },
  });
  const mode = oneOf(values.mode, modes, '--mode scripted|agent|human');
  const node = (await command(['node', '--version'])).trim();
  assert(node.startsWith('v26.'), 'Use Node 26 on PATH.');
  const directory = values['out-dir']
    ? resolve(values['out-dir'])
    : mkdtempSync(join(tmpdir(), 'stelz-behaviour-'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  delete process.env.STELZ_TEST_SEED_HOME;
  const interrupt = new AbortController();
  const onInt = () => interrupt.abort('interrupted_sigint');
  const onTerm = () => interrupt.abort('interrupted_sigterm');
  process.on('SIGINT', onInt).on('SIGTERM', onTerm);
  const { signal } = interrupt;
  try {
    const git = await command(['git', 'rev-parse', 'HEAD']).catch(() => '');
    const dirty = await command(['git', 'status', '--porcelain']).catch(
      () => null,
    );
    const js = await buildPage();
    const result: ModeResult = {
      schemaVersion,
      mode,
      startedAt: new Date().toISOString(),
      environment: {
        ...reportEnvironment(git),
        dirtyWorktree: dirty === null ? null : !!dirty.trim(),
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
      agent: null,
    };
    await (mode === 'agent' ? agent : local)(result, js, signal);
    result.issues.push(...(signal.aborted ? [String(signal.reason)] : []));
    console.log(join(directory, mode + '.json'));
    console.log(publish(directory, result));
    const complete = result.trials.every((t) => t.status === 'complete');
    return result.issues.length || !complete ? 1 : 0;
  } finally {
    process.off('SIGINT', onInt).off('SIGTERM', onTerm);
  }
}

process.exitCode = await main().catch((error) => {
  console.error(String(error));
  return 2;
});
