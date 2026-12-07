import { dlopen, ptr } from 'bun:ffi';
import { existsSync, readFileSync } from 'node:fs';

import type { RunStatus, Task } from '#benchmarks/agent/runners/contracts.ts';
import {
  humanChallenge,
  scalarLabel,
} from '#benchmarks/public-sites/check-site.ts';
import { type AriaNode, parseAria } from '#src/browser/aria.ts';

const url = 'https://neal.fun/not-a-robot/';

export const neal = {
  id: 'neal-not-a-robot',
  version: 1,
  startUrl: url,
  summary: 'Neal’s I’m Not a Robot game',
  requires: [],
  instruction: () =>
    [
      'Play the I’m Not a Robot game and complete as many levels as you can.',
      'Navigate the supplied tab and read a full snapshot.',
      'Use only controls you observe. Use a CSS-scale screenshot for a visual puzzle.',
      'Call one browser tool at a time. Keep the supplied tab on the game origin.',
      'Stop when you finish, cannot act on a control, or reach a real sign-in or security check.',
      'Leave the tab open for the private evaluator.',
    ].join('\n'),
  evaluation: {
    type: 'public-site',
    checks: [],
    description: 'Read the visible game level.',
  },
} satisfies Task;

export const nealTools: readonly string[] = [
  'profile_acquire',
  'tab_navigate',
  'tab_click',
  'tab_type',
  'tab_press',
  'tab_drag',
  'tab_scroll',
  'tab_wait',
  'tab_snapshot',
  'tab_screenshot',
];

export type NealTarget = { profileId: string; tabId: string };
export type NealEvent =
  | { type: 'navigation' | 'left-page' | 'call'; at: number }
  | { type: 'level'; at: number; level: number };

export function onNealOrigin(value: unknown) {
  return (
    typeof value === 'string' &&
    URL.parse(value)?.origin === new URL(url).origin
  );
}

export function nealScope(target: NealTarget) {
  let navigated = false;
  return (name: string, args: Record<string, unknown>) => {
    if (args.profileId !== target.profileId) {
      return false;
    }
    if (name === 'profile_acquire') {
      return true;
    }
    if (args.tabId !== target.tabId || !nealTools.includes(name)) {
      return false;
    }
    if (name === 'tab_navigate') {
      if (navigated || args.url !== url || Object.hasOwn(args, 'macro')) {
        return false;
      }
      navigated = true;
    }
    return navigated;
  };
}

export function nealLevel(nodes: readonly AriaNode[]) {
  const levels = new Set<number>();
  for (const { role, name, text } of nodes) {
    const label = name || scalarLabel(text);
    const match = /^Level ([1-9]\d{0,2})(?::|$)/i.exec(label);
    if (match && /^(heading|generic|text|paragraph|status)$/.test(role)) {
      levels.add(Number(match[1]));
    }
  }
  return levels.size === 1 ? [...levels][0]! : null;
}

export function nealObservation(data?: {
  url?: unknown;
  snapshot?: unknown;
  truncated?: unknown;
}) {
  if (
    !data ||
    !onNealOrigin(data.url) ||
    data.truncated !== false ||
    typeof data.snapshot !== 'string'
  ) {
    return;
  }
  const nodes = parseAria(data.snapshot);
  if (!humanChallenge(nodes)) {
    return nodes;
  }
}

const darwin = process.platform === 'darwin';
const clock =
  darwin || process.platform === 'linux'
    ? dlopen(darwin ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
        clock_gettime: { args: ['i32', 'ptr'], returns: 'i32' },
      }).symbols.clock_gettime
    : undefined;
const timespec = new BigInt64Array(2);

export function nealNow() {
  if (!clock) {
    return Date.now();
  }
  if (clock(darwin ? 6 : 1, ptr(timespec)) !== 0) {
    throw Error('The monotonic task clock is unavailable.');
  }
  return Number(timespec[0]! * 1000n + timespec[1]! / 1000000n);
}

type StopReason =
  | 'setup_failed'
  | 'stalled'
  | 'left-page'
  | 'operator_interrupt'
  | 'agent_completed'
  | 'agent_failed';

export type NealResult = {
  stopReason: StopReason;
  elapsedMs: number;
  toolCalls: number;
  highestLevel: number | null;
  finalLevel: number | null;
};

export function nealClock(start: number, setupMs: number) {
  let deadline = start + setupMs;
  let timeout: StopReason = 'setup_failed';
  let reason: StopReason | undefined;
  let highestLevel: number | null = null;
  let toolCalls = 0;
  const tick = (at: number) =>
    (reason ??= at >= deadline ? timeout : undefined);
  return {
    tick,
    observe(event: NealEvent) {
      if (event.type === 'call') {
        toolCalls++;
        return;
      }
      tick(event.at);
      if (reason) {
        return;
      }
      if (event.type === 'left-page') {
        reason = 'left-page';
      } else if (event.type === 'navigation') {
        timeout = 'stalled';
        deadline = event.at + 180_000;
      } else if (
        event.type === 'level' &&
        timeout === 'stalled' &&
        event.level > (highestLevel ?? 0)
      ) {
        highestLevel = event.level;
        deadline = event.at + 180_000;
      }
    },
    result: () => ({ reason, highestLevel, toolCalls }),
  };
}

export function monitorNeal(
  file: string,
  setupMs: number,
  operator: AbortSignal,
) {
  const started = nealNow();
  const state = nealClock(started, setupMs);
  const stop = new AbortController();
  let offset = 0;
  let stoppedAt: number | undefined;
  let readable = true;
  function read(at: number) {
    if (!existsSync(file)) {
      return;
    }
    try {
      const newText = readFileSync(file, 'utf8').slice(offset);
      const end = newText.lastIndexOf('\n');
      if (end < 0) {
        return;
      }
      offset += end + 1;
      for (const line of newText.slice(0, end).split('\n')) {
        const event = JSON.parse(line) as NealEvent;
        if (event.at <= at) {
          state.observe(event);
        }
      }
    } catch {
      readable = false;
    }
  }
  function halt(at: number) {
    stoppedAt ??= at;
    read(stoppedAt);
    return state.tick(stoppedAt);
  }
  const interrupt = () => halt(nealNow());
  operator.addEventListener('abort', interrupt, { once: true });
  const timer = setInterval(() => {
    const now = nealNow();
    read(now);
    const reason = state.tick(now);
    if (reason) {
      halt(now);
      stop.abort(reason);
    }
  }, 500);
  return {
    signal: AbortSignal.any([operator, stop.signal]),
    finish(status: RunStatus | undefined) {
      clearInterval(timer);
      operator.removeEventListener('abort', interrupt);
      const reason = halt(nealNow());
      return {
        highestLevel: state.result().highestLevel,
        toolCalls: state.result().toolCalls,
        elapsedMs: stoppedAt! - started,
        stopReason:
          reason ??
          (operator.aborted
            ? 'operator_interrupt'
            : status === 'completed'
              ? 'agent_completed'
              : 'agent_failed'),
        readable,
      } satisfies Omit<NealResult, 'finalLevel'> & { readable: boolean };
    },
  };
}
