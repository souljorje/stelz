import { dlopen, ptr } from 'bun:ffi';
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

import type { RunStatus } from '#benchmarks/agent/runners/contracts.ts';

export type OpenEvent =
  | { type: 'call' | 'blocked' }
  | { type: 'reply'; observationBytes: number; observationImages: number }
  | { type: 'navigation'; at: number }
  | { type: 'level'; at: number; level: number };

// Bun's hrtime starts at process launch. The recorder and runner need the same origin.
const darwin = process.platform === 'darwin';
const clockId = darwin ? 6 : 1; // CLOCK_MONOTONIC on macOS and Linux
const { clock_gettime } = dlopen(
  darwin ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6',
  { clock_gettime: { args: ['i32', 'ptr'], returns: 'i32' } },
).symbols;
const timespec = new BigInt64Array(2);

export function monotonicMs() {
  if (clock_gettime(clockId, ptr(timespec)) !== 0) {
    throw Error('Could not read the monotonic clock.');
  }
  return Number(timespec[0]! * 1_000n + timespec[1]! / 1_000_000n);
}

type Timeout = 'setup_failed' | 'stalled';
type Progress = {
  level: number | null;
  elapsedMs: number;
  toolCalls: number;
};

export function openClock(
  began: number,
  setupMs: number,
  progress: (row: Progress) => void,
) {
  let level: number | null = null;
  let highestLevel: number | null = null;
  let toolCalls = 0;
  let observationBytes = 0;
  let observationImages = 0;
  let timeout: Timeout = 'setup_failed';
  let deadline = began + setupMs;
  let heartbeat = Infinity;
  let reason: Timeout | 'left-page' | undefined;

  function log(at: number) {
    heartbeat = at + 60_000;
    progress({ level, elapsedMs: Math.max(0, at - began), toolCalls });
  }

  const check = (at: number) =>
    (reason ??= at >= deadline ? timeout : undefined);

  return {
    accept(event: OpenEvent, active = true) {
      if (event.type === 'call') {
        toolCalls++;
      } else if (event.type === 'reply') {
        observationBytes += event.observationBytes;
        observationImages += event.observationImages;
      } else if (event.type === 'blocked') {
        if (active) {
          reason ??= 'left-page';
        }
      } else if ('at' in event) {
        if (active) {
          check(event.at);
        }
        if (event.type === 'navigation') {
          timeout = 'stalled';
          deadline = event.at + 180_000;
          heartbeat = event.at + 60_000;
        } else if (timeout === 'stalled') {
          if (event.level > (highestLevel ?? 0)) {
            highestLevel = event.level;
            deadline = event.at + 180_000;
          }
          if (level !== event.level && active && !reason) {
            level = event.level;
            log(event.at);
          }
        }
      }
    },
    tick(at: number) {
      if (!reason && at >= heartbeat) {
        log(at);
      }
      return check(at);
    },
    result: () => ({
      highestLevel,
      toolCalls,
      observationBytes,
      observationImages,
      reason,
    }),
  };
}

export function monitorOpenAttempt(
  file: string,
  operator: AbortSignal,
  issues: string[],
  setupMs: number,
  log?: string,
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([operator, stop.signal]);
  const began = monotonicMs();
  let ended: { at: number; interrupted: boolean } | undefined;
  let offset = 0;
  let partial = '';
  const decoder = new StringDecoder();
  const buffer = Buffer.alloc(4096);

  function issue(name: string) {
    if (!issues.includes(name)) {
      issues.push(name);
    }
  }
  const clock = openClock(began, setupMs, (progress) => {
    const row =
      JSON.stringify({ time: new Date().toISOString(), ...progress }) + '\n';
    process.stderr.write(row);
    if (!log) {
      return;
    }
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
    const flags = O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK;
    try {
      const fd = openSync(log, flags, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.mode & 0o077) {
          throw Error('The progress log must be a private file.');
        }
        appendFileSync(fd, row);
      } finally {
        closeSync(fd);
      }
    } catch {
      issue('progress_log_unavailable');
    }
  });
  function read(active: boolean) {
    let fd: number | undefined;
    try {
      fd = openSync(file, 'r');
      for (
        let bytes;
        (bytes = readSync(fd, buffer, 0, buffer.length, offset));
      ) {
        offset += bytes;
        const lines = (
          partial + decoder.write(buffer.subarray(0, bytes))
        ).split('\n');
        partial = lines.pop()!;
        for (const line of lines) {
          try {
            clock.accept(JSON.parse(line) as OpenEvent, active);
          } catch {
            issue('open_evidence_unavailable');
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        issue('open_evidence_unavailable');
      }
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
    }
  }
  const markEnd = () =>
    (ended ??= { at: monotonicMs(), interrupted: operator.aborted });
  signal.addEventListener('abort', markEnd, { once: true });
  const timer = setInterval(() => {
    if (signal.aborted) {
      return;
    }
    read(true);
    const reason = clock.tick(monotonicMs());
    if (reason) {
      stop.abort(reason);
    }
  }, 500);

  return {
    signal,
    end() {
      clearInterval(timer);
      signal.removeEventListener('abort', markEnd);
      const { at } = markEnd();
      if (!signal.aborted) {
        read(true);
        clock.tick(at);
      }
    },
    finish(status?: RunStatus) {
      read(false);
      const { reason, ...activity } = clock.result();
      return {
        ...activity,
        elapsedMs: ended!.at - began,
        stopReason:
          reason ??
          (ended!.interrupted
            ? 'operator_interrupt'
            : status === 'completed'
              ? 'agent_completed'
              : 'agent_failed'),
      } as const;
    },
  };
}

export type OpenRun = ReturnType<
  ReturnType<typeof monitorOpenAttempt>['finish']
>;

export function openReport(
  finalLevel: number | null,
  run?: OpenRun,
  interrupted?: boolean,
) {
  const highest = run?.highestLevel ?? null;
  return {
    stopReason:
      run?.stopReason ?? (interrupted ? 'operator_interrupt' : 'setup_failed'),
    elapsedMs: run?.elapsedMs ?? 0,
    toolCalls: run?.toolCalls ?? 0,
    highestLevel:
      finalLevel === null ? highest : Math.max(highest ?? 0, finalLevel),
    finalLevel,
  };
}

export type OpenReport = ReturnType<typeof openReport>;
