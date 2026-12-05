import {
  check,
  count,
  distribution,
  object,
} from '#benchmarks/shared/benchmark-data.ts';

import { eventNames, lifecycleEvents, metricNames } from './metrics.ts';
import type { Lifecycle, TaskSample } from './recorder.ts';

function eventCount(value: unknown, field: string) {
  const data = object(value, field);
  const n = count(data.count, field);
  const trusted = count(data.trusted, field);
  check(trusted <= n, field);
  return { count: n, trusted };
}

const empty = { count: 0, min: null, median: null, max: null };

export function taskSample(value: unknown): TaskSample {
  const sample = object(value, 'task sample');
  const events = object(sample.events, 'events');
  const measures = object(sample.measures, 'measurements');
  return {
    events: Object.fromEntries(
      eventNames.map((name) => [name, eventCount(events[name], name)]),
    ),
    measures: Object.fromEntries(
      metricNames.map((name) => [
        name,
        measures[name] === undefined
          ? empty
          : distribution(measures[name], name, {
              signed: /^(wheel|scroll)[XY]/.test(name),
            }),
      ]),
    ),
  };
}

export function lifecycle(value: unknown): Lifecycle {
  const parsed = object(value, 'lifecycle');
  return Object.fromEntries(
    lifecycleEvents.map((name) => {
      const entry = object(parsed[name], name);
      const times = distribution(entry.fromNavigationMs, name);
      const counts = eventCount(entry, name);
      check(times.count === counts.count, name);
      return [name, { ...counts, fromNavigationMs: times }];
    }),
  );
}

export function view(value: unknown) {
  const { focus, visible } = object(value, 'view');
  check(typeof focus === 'boolean' && typeof visible === 'boolean', 'view');
  return { focus, visible };
}
