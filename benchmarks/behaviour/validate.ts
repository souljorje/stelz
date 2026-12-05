import {
  check,
  count,
  nullable,
  number,
  object,
} from '#benchmarks/shared/benchmark-data.ts';

import type { Cadence, WindowState } from './coverage-page.ts';
import { eventNames, lifecycleEvents, metricNames } from './metrics.ts';
import type { Lifecycle, TaskSample } from './recorder.ts';

function finite(value: unknown, field: string) {
  check(typeof value === 'number' && Number.isFinite(value), field);
  return value;
}

function bool(value: unknown, field: string) {
  check(typeof value === 'boolean', field);
  return value;
}

function eventCount(value: unknown, field: string) {
  const parsed = object(value, field);
  const n = count(parsed.count, field);
  const trusted = count(parsed.trusted, field);
  check(trusted <= n, field);
  return { count: n, trusted };
}

function distribution(value: unknown, field: string, signed = false) {
  const parsed = object(value, field);
  const n = count(parsed.count, field);
  const numeric = signed ? finite : number;
  const min = nullable(parsed.min, (v) => numeric(v, field));
  const median = nullable(parsed.median, (v) => numeric(v, field));
  const max = nullable(parsed.max, (v) => numeric(v, field));
  check(
    n === 0
      ? min === null && median === null && max === null
      : min !== null &&
          median !== null &&
          max !== null &&
          min <= median &&
          median <= max,
    field,
  );
  return { count: n, min, median, max };
}

export function taskSample(value: unknown): TaskSample {
  const parsed = object(value, 'task sample');
  const events = object(parsed.events, 'events');
  const measures = object(parsed.measures, 'measurements');
  return {
    events: Object.fromEntries(
      eventNames.map((name) => [name, eventCount(events[name], name)]),
    ),
    measures: Object.fromEntries(
      metricNames.map((name) => [
        name,
        Object.hasOwn(measures, name)
          ? distribution(measures[name], name, /^(wheel|scroll)[XY]/.test(name))
          : { count: 0, min: null, median: null, max: null },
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
  const parsed = object(value, 'view');
  return {
    focus: bool(parsed.focus, 'focus'),
    visible: bool(parsed.visible, 'visible'),
  };
}

function bounds(value: unknown): WindowState {
  const data = object(value, 'window');
  return {
    focused: bool(data.focused, 'window focus'),
    visible: bool(data.visible, 'window visibility'),
    x: finite(data.x, 'window x'),
    y: finite(data.y, 'window y'),
    outerWidth: number(data.outerWidth, 'outer width'),
    outerHeight: number(data.outerHeight, 'outer height'),
    innerWidth: number(data.innerWidth, 'inner width'),
    innerHeight: number(data.innerHeight, 'inner height'),
    viewportX: nullable(data.viewportX, (value) => finite(value, 'viewport x')),
    viewportY: nullable(data.viewportY, (value) => finite(value, 'viewport y')),
    probeOpener: bool(data.probeOpener, 'probe opener'),
    screenWidth: number(data.screenWidth, 'screen width'),
    screenHeight: number(data.screenHeight, 'screen height'),
    pixelRatio: number(data.pixelRatio, 'pixel ratio'),
  };
}

export function cadence(value: unknown): Cadence {
  const data = object(value, 'cadence');
  const elapsedMs = number(data.elapsedMs, 'cadence elapsed');
  check(elapsedMs > 0, 'cadence elapsed');
  return {
    start: bounds(data.start),
    end: bounds(data.end),
    elapsedMs,
    startedAtUnixMs: count(data.startedAtUnixMs, 'cadence start time'),
    rafCount: count(data.rafCount, 'frame count'),
    timerCount: count(data.timerCount, 'timer count'),
    focusChanges: count(data.focusChanges, 'focus changes'),
    visibilityChanges: count(data.visibilityChanges, 'visibility changes'),
  };
}
