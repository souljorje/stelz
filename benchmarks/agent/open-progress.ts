import { dlopen, ptr } from 'bun:ffi';
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';

import {
  openActivity,
  type OpenEvent,
  type OpenStopReason,
} from '#benchmarks/agent/evaluators/open-public.ts';
import type { OpenPublicId } from '#benchmarks/agent/tasks/open-public.ts';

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
export const progressIntervalMs = 60_000;
export const stallMs = 180_000;

export function nealClock() {
  let lastAdvance: number | null = null;
  let highest = 0;
  let level: number | null = null;
  let lastProgress: number | null = null;
  return {
    navigate(at: number) {
      lastAdvance ??= at;
      lastProgress ??= at;
    },
    observe(next: number, at: number) {
      lastProgress ??= at;
      if (next > highest) {
        highest = next;
        lastAdvance = at;
      }
      const changed = level !== next;
      level = next;
      if (changed) {
        lastProgress = at;
      }
      return changed;
    },
    tick(at: number) {
      const heartbeat =
        lastProgress !== null && at - lastProgress >= progressIntervalMs;
      if (heartbeat) {
        lastProgress = at;
      }
      return {
        level,
        heartbeat,
        stalled: lastAdvance !== null && at - lastAdvance >= stallMs,
      };
    },
  };
}

export function monitorOpenAttempt(
  id: OpenPublicId,
  file: string,
  operator: AbortSignal,
  issues: string[],
  setupMs: number,
  log?: string,
  {
    now = monotonicMs,
    emit = (row: string) => {
      process.stderr.write(row);
    },
  } = {},
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([operator, stop.signal]);
  const activity = openActivity();
  const neal = id === 'neal-not-a-robot' ? nealClock() : undefined;
  const began = now();
  let setupDeadline = neal ? began + setupMs : null;
  let ended: number | undefined;
  let cursor = 0;
  let leftPage = false;

  function progress(level: number | null, at: number) {
    const row =
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        elapsedMs: Math.max(0, at - began),
        toolCalls: activity.toolCalls(),
      }) + '\n';
    emit(row);
    if (log) {
      try {
        const fd = openSync(
          log,
          constants.O_WRONLY |
            constants.O_APPEND |
            constants.O_CREAT |
            constants.O_NOFOLLOW |
            constants.O_NONBLOCK,
          0o600,
        );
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
        if (!issues.includes('progress_log_unavailable')) {
          issues.push('progress_log_unavailable');
        }
      }
    }
  }
  function halt(reason: OpenStopReason) {
    ended ??= now();
    stop.abort(reason);
  }
  function poll(final = false) {
    try {
      const tail = readFileSync(file, 'utf8').slice(cursor);
      const complete = tail.slice(0, tail.lastIndexOf('\n') + 1);
      cursor += complete.length;
      for (const line of complete.trimEnd().split('\n')) {
        if (!line) {
          continue;
        }
        const event = JSON.parse(line) as OpenEvent;
        activity.observe(event);
        const confirmed = event.type === 'navigation' || event.type === 'level';
        if (confirmed && setupDeadline !== null) {
          if (event.at >= setupDeadline && !final && !signal.aborted) {
            halt('setup_failed');
          }
          setupDeadline = null;
        }
        if (event.type === 'navigation') {
          neal?.navigate(event.at);
        } else if (event.type === 'level') {
          if (neal?.observe(event.level, event.at) && !signal.aborted) {
            progress(event.level, event.at);
          }
        } else if (event.type === 'blocked') {
          leftPage = true;
          if (!signal.aborted) {
            halt(event.reason);
          }
        }
      }
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
        !issues.includes('open_evidence_unavailable')
      ) {
        issues.push('open_evidence_unavailable');
      }
    }
    if (!final && !signal.aborted && neal) {
      const at = now();
      if (setupDeadline !== null && at >= setupDeadline) {
        halt('setup_failed');
        return;
      }
      const { level, heartbeat, stalled } = neal.tick(at);
      if (heartbeat) {
        progress(level, at);
      }
      if (stalled) {
        halt('stalled');
      }
    }
  }
  const timer = setInterval(poll, 500);
  const interrupted = () => {
    ended ??= now();
  };
  function end() {
    clearInterval(timer);
    operator.removeEventListener('abort', interrupted);
    ended ??= now();
  }
  operator.addEventListener('abort', interrupted, { once: true });
  return {
    signal,
    activity,
    poll,
    end,
    finish() {
      end();
      poll(true);
      const reason: OpenStopReason | undefined = leftPage
        ? 'left-page'
        : stop.signal.aborted
          ? stop.signal.reason
          : operator.aborted
            ? 'operator_interrupt'
            : undefined;
      return { reason, elapsedMs: ended! - began };
    },
  };
}
