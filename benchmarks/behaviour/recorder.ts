import {
  type EventName,
  eventNames,
  lifecycleEvents,
  units,
} from './metrics.ts';
import { settledMs, tasks } from './tasks.ts';

type LifeEvent = (typeof lifecycleEvents)[number];
type Pointer = { x: number; y: number; at: number };
const distance = (a: Pointer, b: Pointer) => Math.hypot(a.x - b.x, a.y - b.y);
export type Distribution = ReturnType<typeof summarize>;

function summarize(values: number[]) {
  const count = values.length;
  if (!count) {
    return { count, min: null, median: null, max: null };
  }
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(count / 2);
  return {
    count,
    min: sorted[0]!,
    median: (sorted[Math.floor((count - 1) / 2)]! + sorted[middle]!) / 2,
    max: sorted.at(-1)!,
  };
}

const blankCount = () => ({ count: 0, trusted: 0 });
const counts = () =>
  Object.fromEntries(eventNames.map((name) => [name, blankCount()]));
function increment(
  event: { count: number; trusted: number },
  trusted: boolean,
) {
  event.count++;
  event.trusted += Number(trusted);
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
  let events = counts();
  let firstInput: number | null = null;
  const values = new Map<string, number[]>();
  let previousCompletion: number | null = null;
  let approach: Approach | null = null;
  let press: Pointer | null = null;
  let lastMove: Pointer | null = null;
  let path = 0;
  let dragSpeeds: { at: number; speed: number }[] = [];
  const previous = new Map<string, number>();
  let loadAt: number | null = null;
  let firstPageInput: number | null = null;
  const held = new Map<string, number>();
  const life = Object.fromEntries(
    lifecycleEvents.map((name) => [
      name,
      { ...blankCount(), times: [] as number[] },
    ]),
  );
  const task = () => tasks[index];

  function sample(name: string, value: number) {
    const series = values.get(name);
    const entries = series ?? [];
    entries.push(value);
    values.set(name, entries);
  }
  function gap(metric: string, at: number) {
    const prior = previous.get(metric);
    if (prior !== undefined) {
      sample(metric, at - prior);
    }
    previous.set(metric, at);
  }
  function event(name: EventName, at: number, trusted: boolean, input = false) {
    if (task()) {
      increment(events[name]!, trusted);
      firstInput ??= input ? at : null;
    }
  }
  function snapshot(completion?: number) {
    const measures = Object.fromEntries(
      [...values].map(([name, values]) => [name, summarize(values)]),
    );
    const times = {
      loadToFirstPageInput: task() === 'click' ? [loadAt, firstPageInput] : [],
      loadToFirstInput: [loadAt, firstInput],
      actionGap: [previousCompletion, firstInput],
      duration: [firstInput, completion],
    };
    for (const [name, [from, to]] of Object.entries(times)) {
      if (from != null && to != null) {
        measures[name] = summarize([to - from]);
      }
    }
    return { events, measures };
  }

  return {
    task,
    event,
    snapshot,
    pageInput(at: number) {
      firstPageInput ??= loadAt === null ? null : at;
    },
    lifecycle(name: LifeEvent, at: number, trusted: boolean) {
      loadAt = name === 'load' ? at : loadAt;
      const entry = life[name]!;
      increment(entry, trusted);
      entry.times.push(at);
      event(name, at, trusted);
    },
    life() {
      return Object.fromEntries(
        Object.entries(life).map(([name, { times, ...counts }]) => [
          name,
          { ...counts, fromNavigationMs: summarize(times) },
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
        gap('downGap', at);
        held.set(code, held.get(code) ?? at);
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
      } else if (lastMove) {
        const length = distance(lastMove, point);
        path += length;
        const elapsed = point.at - lastMove.at;
        if (task() === 'drag' && elapsed > 0) {
          dragSpeeds.push({ at: point.at, speed: (length * 1000) / elapsed });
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
          const moves = events.pointermove!;
          moves.count += approach.count;
          moves.trusted += approach.trusted;
          firstInput ??= approach.first.at;
          const length = approach.path + distance(approach.last, point);
          const duration = point.at - approach.first.at;
          sample('approachMoves', approach.count);
          sample('approachPath', length);
          sample('approachDuration', duration);
          if (duration > 0) {
            sample('approachAverageSpeed', (length * 1000) / duration);
          }
          const direct = distance(approach.first, point);
          if (length > 0) {
            sample('approachStraightness', direct / length);
          }
        } else {
          sample('approachMoves', 0);
        }
      }
      approach = null;
      press = lastMove = point;
      path = 0;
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
          const thirds = ['dragStartSpeed', 'dragMiddleSpeed', 'dragEndSpeed'];
          for (const { at, speed } of dragSpeeds) {
            sample('dragSegmentSpeed', speed);
            const progress = (at - press.at) / duration;
            const third = Number(progress > 1 / 3) + Number(progress > 2 / 3);
            sample(thirds[third]!, speed);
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
    scroll(
      name: 'wheel' | 'scroll',
      at: number,
      trusted: boolean,
      x: number,
      y: number,
      mode = 0,
    ) {
      event(name, at, trusted, true);
      gap(name + 'Gap', at);
      const unit = name === 'wheel' ? ` (${units[mode] ?? 'unknown'})` : '';
      sample(name + 'X' + unit, x);
      sample(name + 'Y' + unit, y);
    },
    finish(at: number) {
      const result = snapshot(at);
      previousCompletion = at;
      index++;
      events = counts();
      values.clear();
      firstInput = null;
      held.clear();
      approach = press = lastMove = null;
      previous.clear();
      return result;
    },
  };
}

type Recorder = ReturnType<typeof createRecorder>;
export type TaskSample = ReturnType<Recorder['finish']>;
export type Lifecycle = ReturnType<Recorder['life']>;
