import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { claudeCode } from '#benchmarks/agent/runners/harnesses/claude-code.ts';
import { codex } from '#benchmarks/agent/runners/harnesses/codex.ts';
import type {
  AttemptOutput,
  Harness,
} from '#benchmarks/agent/runners/harnesses/contracts.ts';
import { openCode } from '#benchmarks/agent/runners/harnesses/opencode.ts';
import { pi } from '#benchmarks/agent/runners/harnesses/pi.ts';
import { writeReportJson } from '#benchmarks/shared/run-report.ts';
import { readDarwinPidInfo } from '#src/runtime/darwin-process.ts';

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

// Darwin's PROC_PIDVNODEPATHINFO holds two vnode paths with 152-byte headers.
const vnodeHeader = 152;
const vnodePath = 1024;
const vnodeInfo = Buffer.alloc(2 * (vnodeHeader + vnodePath));

function processDirectory(pid: number) {
  if (process.platform === 'darwin') {
    if (readDarwinPidInfo(pid, 9, vnodeInfo)) {
      const end = vnodeInfo.indexOf(0, vnodeHeader);
      return vnodeInfo.toString(
        'utf8',
        vnodeHeader,
        end < 0 ? vnodeHeader + vnodePath : end,
      );
    }
    return;
  }
  try {
    return readlinkSync('/proc/' + pid + '/cwd');
  } catch {
    return;
  }
}

function workspaceProcesses(
  pid: number,
  workspace: string,
  recorderPrefix?: string,
  known = new Set<number>(),
) {
  const command = Bun.spawnSync(
    ['/bin/ps', '-axo', 'pid=,ppid=,pgid=,command='],
    {
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: 3000,
    },
  );
  if (command.exitCode !== 0) {
    throw Error('Process listing failed.');
  }
  const processes = command.stdout
    .toString()
    .split('\n')
    .flatMap((line) => {
      const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return row
        ? [
            {
              pid: Number(row[1]),
              parent: Number(row[2]),
              group: Number(row[3]),
              argv: row[4]!,
            },
          ]
        : [];
    });
  const owned = new Set(
    processes
      .filter(
        (entry) =>
          entry.group === pid ||
          known.has(entry.pid) ||
          entry.argv.includes(workspace) ||
          (!!recorderPrefix && entry.argv.includes(recorderPrefix)),
      )
      .map((entry) => entry.pid),
  );
  for (let previous = -1; owned.size !== previous;) {
    previous = owned.size;
    for (const entry of processes) {
      if (owned.has(entry.parent) || entry.parent === pid) {
        owned.add(entry.pid);
      }
    }
  }
  for (const entry of processes) {
    const cwd = processDirectory(entry.pid);
    if (
      cwd === workspace ||
      cwd?.startsWith(workspace + '/') ||
      cwd === workspace + ' (deleted)'
    ) {
      owned.add(entry.pid);
    }
  }
  return owned;
}

export async function stopGroup(pid: number) {
  if (signalGroup(pid, 'SIGTERM')) {
    for (
      let elapsed = 0;
      elapsed < graceMs && signalGroup(pid, 0);
      elapsed += 50
    ) {
      await sleep(50);
    }
    if (signalGroup(pid, 'SIGKILL')) {
      for (
        let elapsed = 0;
        elapsed < graceMs && signalGroup(pid, 0);
        elapsed += 50
      ) {
        await sleep(50);
      }
    }
  }
  return !signalGroup(pid, 0);
}

async function launch(
  harness: Harness,
  input: Parameters<AgentAdapter['run']>[0],
): Promise<AgentRun> {
  const { evidence, effort, instruction, model, signal, timeoutMs, workspace } =
    input;
  const out: AttemptOutput = {
    finalAnswer: null,
    usage: null,
    loadedExtras: new Set(),
  };
  if (signal.aborted) {
    return { status: 'interrupted', finalAnswer: null, cleanedUp: true };
  }
  const extras = harness.inspect?.() ?? [];
  if (extras.length) {
    return {
      status: 'failed',
      finalAnswer: null,
      cleanedUp: true,
      loadedExtras: extras,
      issues: ['harness_loaded_extras'],
    };
  }
  const ws = {
    path: join(workspace, `agent-${input.phase ?? 0}`),
    tools: input.mcp.tools ?? [],
    mcp: input.mcp.command,
  };
  mkdirSync(ws.path, { mode: 0o700 });
  harness.prepare(ws, input.mcp.command);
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
    // The recorder's first argument is its attempt-specific trace prefix.
    const recorderPrefix = input.mcp.command[3];
    let known: Set<number> | undefined;
    let remaining: Set<number> | undefined;
    try {
      known = workspaceProcesses(pid, ws.path, recorderPrefix);
    } catch {
      // Stop the process group even when the process list is unavailable.
    }
    const groupStopped = await stopGroup(pid).catch(() => false);
    try {
      remaining = workspaceProcesses(pid, ws.path, recorderPrefix, known);
      cleanedUp = groupStopped && !!known && remaining.size === 0;
    } catch {
      cleanedUp = false;
    }
    if (evidence) {
      writeReportJson(join(evidence, 'cleanup.json'), {
        pid,
        groupStopped,
        before: known ? [...known] : null,
        remaining: remaining ? [...remaining] : null,
      });
    }
  }
  if (!cleanedUp) {
    child.stdout.destroy();
    child.stderr.destroy();
  }
  await stdout;
  const loadedExtras = [...out.loadedExtras];
  const status = signal.aborted
    ? 'interrupted'
    : timedOut
      ? 'timeout'
      : code === 0 && !out.error && !loadedExtras.length
        ? 'completed'
        : 'failed';
  return {
    status,
    cleanedUp,
    loadedExtras,
    usage: out.usage,
    finalAnswer: out.finalAnswer,
    humanInterventions: 0,
    issues: [
      ...(loadedExtras.length ? ['harness_loaded_extras'] : []),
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
  await harness.preflight?.();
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
    run: (input) => launch(harness, input),
  };
}
