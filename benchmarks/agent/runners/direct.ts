import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { recorderPidsPath } from '#benchmarks/agent/recorder/mcp-proxy.ts';
import { claudeCode } from '#benchmarks/agent/runners/harnesses/claude-code.ts';
import { codex } from '#benchmarks/agent/runners/harnesses/codex.ts';
import type {
  AttemptOutput,
  Harness,
} from '#benchmarks/agent/runners/harnesses/contracts.ts';
import { openCode } from '#benchmarks/agent/runners/harnesses/opencode.ts';
import { pi } from '#benchmarks/agent/runners/harnesses/pi.ts';
import { writeReportJson } from '#benchmarks/shared/run-report.ts';

import type { AgentAdapter, AgentRun } from './contracts.ts';

export const harnesses = {
  opencode: openCode,
  'claude-code': claudeCode,
  codex,
  pi,
};
const graceMs = 750;

function environment(overrides?: Record<string, string>) {
  const allowed = [
    'HOME',
    'LOGNAME',
    'USER',
    'PATH',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'XDG_DATA_HOME',
  ];
  const entries = allowed.flatMap((key) =>
    process.env[key] ? [[key, process.env[key]!]] : [],
  );
  return { ...Object.fromEntries(entries), ...overrides };
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
    return false;
  }
}

function recordedPids(prefix: string) {
  try {
    return [
      ...new Set(
        readFileSync(recorderPidsPath(prefix), 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const pid = Number(line);
            if (!Number.isSafeInteger(pid) || pid <= 0) {
              throw Error('Invalid benchmark process record.');
            }
            return pid;
          }),
      ),
    ];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export async function stopGroup(pid: number) {
  async function send(signal: 'SIGTERM' | 'SIGKILL') {
    if (signalGroup(pid, signal)) {
      for (
        let elapsed = 0;
        elapsed < graceMs && signalGroup(pid, 0);
        elapsed += 50
      ) {
        await sleep(50);
      }
    }
  }
  await send('SIGTERM');
  await send('SIGKILL');
  return !signalGroup(pid, 0);
}

async function launch(
  harness: Harness,
  input: Parameters<AgentAdapter['run']>[0],
  contextWindow?: number,
): Promise<AgentRun> {
  const { evidence, effort, instruction, model, signal, timeoutMs, workspace } =
    input;
  const out: AttemptOutput = {
    usage: null,
    loadedExtras: new Set(),
  };
  if (signal.aborted) {
    return { status: 'interrupted', cleanedUp: true };
  }
  const ws = {
    path: join(workspace, `agent-${input.phase ?? 0}`),
    tools: input.mcp.tools ?? [],
    mcp: input.mcp.command,
    model,
    contextWindow,
  };
  mkdirSync(ws.path, { mode: 0o700 });
  harness.prepare(ws);
  const config = harness.command({ ws, effort, model, prompt: instruction });
  if (evidence) {
    mkdirSync(evidence, { mode: 0o700 });
  }
  const streamFile = join(evidence ?? ws.path, 'harness.jsonl');
  const errorFile = join(evidence ?? ws.path, 'harness.stderr.log');
  for (const file of [streamFile, errorFile]) {
    writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  }
  const child = spawn(harness.binary, config.argv, {
    cwd: config.cwd ?? ws.path,
    env: environment(config.env),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timeout =
    timeoutMs === null
      ? undefined
      : AbortSignal.timeout(Math.max(1, timeoutMs));
  const stop = timeout ? AbortSignal.any([signal, timeout]) : signal;
  const exits = new AbortController();
  const interrupted = stop.aborted
    ? Promise.resolve(null)
    : once(stop, 'abort', { signal: exits.signal }).then(
        () => null,
        () => null,
      );
  const saveRaw = (file: string) => (chunk: Buffer) => {
    try {
      appendFileSync(file, chunk);
    } catch {
      out.error = 'harness_stream_failed';
    }
  };
  child.stdout.on('data', saveRaw(streamFile));
  child.stderr.on('data', saveRaw(errorFile));
  const stdout = (async () => {
    for await (const line of createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    })) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      harness.read(event, out);
    }
  })().catch(() => {
    out.error = 'harness_stream_failed';
  });
  const code = await Promise.race([
    once(child, 'exit')
      .then(([code]) => code as number | null)
      .catch(() => {
        out.error = 'harness_spawn_failed';
        return null;
      }),
    interrupted,
  ]);
  const timedOut = timeout?.aborted;
  exits.abort();
  let cleanedUp = !child.pid;
  if (child.pid) {
    const pid = child.pid;
    const groupStopped = await stopGroup(pid).catch(() => false);
    let recorded: number[] | null = null;
    let remaining: number[] | null = null;
    try {
      // The recorder's first argument is its attempt-specific trace prefix.
      recorded = recordedPids(input.mcp.command[3]!);
      remaining = recorded.filter(running);
      for (
        let elapsed = 0;
        remaining.length && elapsed < graceMs;
        elapsed += 50
      ) {
        await sleep(50);
        remaining = remaining.filter(running);
      }
    } catch {
      // A missing process check is a cleanup failure.
    }
    cleanedUp = groupStopped && remaining?.length === 0;
    if (evidence) {
      writeReportJson(join(evidence, 'cleanup.json'), {
        pid,
        groupStopped,
        recorded,
        remaining,
      });
    }
  }
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    stdout,
    new Promise<void>((resolve) => {
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        out.error = 'harness_stream_failed';
        resolve();
      }, graceMs);
    }),
  ]);
  clearTimeout(drainTimer);
  const loadedExtras = [...out.loadedExtras];
  const status = signal.aborted
    ? 'interrupted'
    : timedOut
      ? 'timeout'
      : code === 0 && !out.error
        ? 'completed'
        : 'failed';
  return {
    status,
    cleanedUp,
    loadedExtras,
    usage: out.usage,
    issues: [
      ...(out.error
        ? [out.error]
        : code && !stop.aborted
          ? ['harness_error']
          : []),
      ...(!cleanedUp ? ['harness_cleanup_unverified'] : []),
    ],
  };
}

export async function directRunner(
  harness: Harness,
  model: string,
  effort: string,
): Promise<AgentAdapter> {
  if (!harness.efforts(model).includes(effort)) {
    throw Error(`Unsupported effort for ${harness.id}: ${effort}.`);
  }
  const modelInfo = await harness.preflight?.(model);
  const version = Bun.spawnSync([harness.binary, '--version'], {
    env: environment(),
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: 15000,
  });
  if (version.exitCode !== 0) {
    throw Error(`Cannot read the version of ${harness.id}.`);
  }
  return {
    harness: harness.id,
    harnessVersion: version.stdout.toString().trim(),
    provider: harness.id,
    run: (input) => launch(harness, input, modelInfo?.contextWindow),
  };
}
