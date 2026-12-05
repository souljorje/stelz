import {
  type EventName,
  eventNames,
  lifecycleEvents,
  units,
} from './metrics.ts';
import { settledMs, type TaskId, tasks } from './tasks.ts';

type LifeEvent = (typeof lifecycleEvents)[number];
type Pointer = { x: number; y: number; at: number };
const distance = (a: Pointer, b: Pointer) => Math.hypot(a.x - b.x, a.y - b.y);

export type Distribution = {
  count: number;
  min: number | null;
  median: number | null;
  max: number | null;
};

export function summarize(values: number[]): Distribution {
  const count = values.length;
  if (!count) {
    return { count, min: null, median: null, max: null };
  }
  const sorted = values.toSorted((a, b) => a - b);
  return {
    count,
    min: sorted[0]!,
    median:
      (sorted[Math.floor((count - 1) / 2)]! + sorted[Math.floor(count / 2)]!) /
      2,
    max: sorted.at(-1)!,
  };
}

const counts = () =>
  Object.fromEntries(
    eventNames.map((name) => [name, { count: 0, trusted: 0 }]),
  );
const series = () => new Map<string, number[]>();
const increment = (
  values: ReturnType<typeof counts>,
  name: EventName,
  trusted: boolean,
  count = 1,
  trustedCount = trusted ? count : 0,
) => {
  values[name]!.count += count;
  values[name]!.trusted += trustedCount;
};

function trial() {
  return {
    events: counts(),
    values: series(),
    firstInput: null as number | null,
  };
}

type Approach = {
  first: Pointer;
  last: Pointer;
  path: number;
  count: number;
  trusted: number;
};

export function createRecorder() {
  let index = 0;
  let current = trial();
  let previousCompletion: number | null = null;
  let approach: Approach | null = null;
  let press: Pointer | null = null;
  let lastMove: Pointer | null = null;
  let path = 0;
  let dragSpeeds: { at: number; speed: number }[] = [];
  let lastDown: number | null = null;
  let lastWheel: number | null = null;
  let lastScroll: number | null = null;
  let loadAt: number | null = null;
  let firstPageInput: number | null = null;
  const held = new Map<string, number>();
  const lifeCounts = counts();
  const lifeTimes = new Map<LifeEvent, number[]>(
    lifecycleEvents.map((name) => [name, []]),
  );
  const task = () => tasks[index] as TaskId | undefined;

  function sample(name: string, value: number) {
    const values = current.values.get(name);
    if (values) {
      values.push(value);
    } else {
      current.values.set(name, [value]);
    }
  }

  function event(name: EventName, at: number, trusted: boolean, input = false) {
    if (!task()) {
      return;
    }
    increment(current.events, name, trusted);
    if (input) {
      current.firstInput ??= at;
    }
  }

  function snapshot(completion?: number) {
    const measures = Object.fromEntries(
      [...current.values].map(([name, values]) => [name, summarize(values)]),
    );
    const first = current.firstInput;
    if (task() === 'click' && firstPageInput !== null && loadAt !== null) {
      measures.loadToFirstPageInput = summarize([firstPageInput - loadAt]);
    }
    if (first !== null) {
      if (loadAt !== null) {
        measures.loadToFirstInput = summarize([first - loadAt]);
      }
      if (previousCompletion !== null) {
        measures.actionGap = summarize([first - previousCompletion]);
      }
      if (completion !== undefined) {
        measures.duration = summarize([completion - first]);
      }
    }
    return { events: current.events, measures };
  }

  return {
    task,
    event,
    snapshot,
    pageInput(at: number) {
      if (loadAt !== null) {
        firstPageInput ??= at;
      }
    },
    lifecycle(name: LifeEvent, at: number, trusted: boolean) {
      if (name === 'load') {
        loadAt = at;
      }
      increment(lifeCounts, name, trusted);
      lifeTimes.get(name)!.push(at);
      event(name, at, trusted);
    },
    life() {
      return Object.fromEntries(
        lifecycleEvents.map((name) => [
          name,
          {
            ...lifeCounts[name]!,
            fromNavigationMs: summarize(lifeTimes.get(name)!),
          },
        ]),
      );
    },
    key(
      name: 'keydown' | 'keypress' | 'keyup',
      at: number,
      trusted: boolean,
      code: string,
    ) {
      event(name, at, trusted, true);
      if (name === 'keydown') {
        if (lastDown !== null) {
          sample('downGap', at - lastDown);
        }
        lastDown = at;
        if (!held.has(code)) {
          held.set(code, at);
        }
      } else if (name === 'keyup') {
        const down = held.get(code);
        if (down !== undefined) {
          sample('keyHold', at - down);
          held.delete(code);
        }
      }
    },
    keysReleased: () => held.size === 0,
    move(point: Pointer, trusted: boolean) {
      if (task() === 'click' && !press) {
        // Commit only the final uninterrupted approach, when the button receives a down.
        if (!approach || point.at - approach.last.at > settledMs) {
          approach = {
            first: point,
            last: point,
            path: 0,
            count: 1,
            trusted: Number(trusted),
          };
        } else {
          approach.path += distance(approach.last, point);
          approach.last = point;
          approach.count++;
          approach.trusted += Number(trusted);
        }
      } else if (
        press &&
        lastMove &&
        (task() === 'drag' || task() === 'click')
      ) {
        const length = distance(lastMove, point);
        path += length;
        if (task() === 'drag' && point.at > lastMove.at) {
          dragSpeeds.push({
            at: point.at,
            speed: (length * 1000) / (point.at - lastMove.at),
          });
        }
        event('pointermove', point.at, trusted);
        lastMove = point;
      }
    },
    down(point: Pointer, trusted: boolean, onTarget: boolean) {
      if (!onTarget) {
        approach = null;
        return;
      }
      if (task() === 'click') {
        if (approach && point.at - approach.last.at <= settledMs) {
          increment(
            current.events,
            'pointermove',
            false,
            approach.count,
            approach.trusted,
          );
          current.firstInput ??= approach.first.at;
          const length = approach.path + distance(approach.last, point);
          const duration = point.at - approach.first.at;
          sample('approachMoves', approach.count);
          sample('approachPath', length);
          sample('approachDuration', duration);
          if (duration > 0) {
            sample('approachAverageSpeed', (length * 1000) / duration);
          }
          if (length > 0) {
            sample(
              'approachStraightness',
              distance(approach.first, point) / length,
            );
          }
        } else {
          sample('approachMoves', 0);
        }
      }
      approach = null;
      press = lastMove = point;
      path = 0;
      dragSpeeds = [];
      event('pointerdown', point.at, trusted, true);
    },
    up(point: Pointer, trusted: boolean) {
      if (!press || !lastMove) {
        return false;
      }
      const duration = point.at - press.at;
      event('pointerup', point.at, trusted);
      if (task() === 'click') {
        sample('buttonHold', duration);
      }
      if (task() === 'drag') {
        const totalPath = path + distance(lastMove, point);
        sample('dragPath', totalPath);
        sample('dragDuration', duration);
        if (duration > 0) {
          sample('dragAverageSpeed', (totalPath * 1000) / duration);
          for (const { at, speed } of dragSpeeds) {
            sample('dragSegmentSpeed', speed);
            const progress = (at - press.at) / duration;
            sample(
              progress <= 1 / 3
                ? 'dragStartSpeed'
                : progress <= 2 / 3
                  ? 'dragMiddleSpeed'
                  : 'dragEndSpeed',
              speed,
            );
          }
        }
      }
      press = lastMove = null;
      dragSpeeds = [];
      return true;
    },
    cancel(at: number, trusted: boolean) {
      if (press) {
        event('pointercancel', at, trusted);
      }
      press = lastMove = null;
      dragSpeeds = [];
    },
    click(at: number, trusted: boolean, offset: number) {
      event('click', at, trusted, true);
      sample('clickOffset', offset);
    },
    wheel(at: number, trusted: boolean, mode: number, x: number, y: number) {
      event('wheel', at, trusted, true);
      if (lastWheel !== null) {
        sample('wheelGap', at - lastWheel);
      }
      lastWheel = at;
      const unit = units[mode] ?? 'unknown';
      sample(`wheelX (${unit})`, x);
      sample(`wheelY (${unit})`, y);
    },
    scroll(at: number, trusted: boolean, x: number, y: number) {
      event('scroll', at, trusted, true);
      if (lastScroll !== null) {
        sample('scrollGap', at - lastScroll);
      }
      lastScroll = at;
      sample('scrollX', x);
      sample('scrollY', y);
    },
    finish(at: number) {
      const result = snapshot(at);
      previousCompletion = at;
      index++;
      current = trial();
      held.clear();
      approach = press = lastMove = null;
      lastDown = lastWheel = lastScroll = null;
      return result;
    },
  };
}

export type TaskSample = ReturnType<
  ReturnType<typeof createRecorder>['finish']
>;
export type Lifecycle = ReturnType<ReturnType<typeof createRecorder>['life']>;
