import type { TaskId } from './tasks.ts';

export const lifecycleEvents = [
  'focus',
  'blur',
  'visibilitychange',
  'load',
  'pagehide',
] as const;
export const eventGroups = {
  lifecycle: lifecycleEvents,
  controlFocus: ['focusin', 'focusout'],
  pointer: [
    'pointermove',
    'pointerdown',
    'pointerup',
    'pointercancel',
    'click',
  ],
  key: ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'change'],
  scroll: ['wheel', 'scroll'],
} as const;
export const eventNames = Object.values(eventGroups).flat();
export type EventName = (typeof eventNames)[number];
export const units = ['px', 'line', 'page', 'unknown'] as const;
const wheelDeltas = units.flatMap((unit) => [
  [`wheelX (${unit})`, `Wheel Δx (${unit})`],
  [`wheelY (${unit})`, `Wheel Δy (${unit})`],
]);
type MetricLabel = string | [string, number, string?];
const measurements: Record<string, Record<string, MetricLabel>> = {
  common: {
    loadToFirstInput: 'Load to first task input (ms)',
    actionGap: ['Prior completion to first attributed input (ms)', 10],
    duration: ['First attributed input to completion (ms)', 10],
  },
  click: {
    loadToFirstPageInput: ['Load to first page input (ms)', 10],
    approachMoves: ['Click approach moves', 1, 'moves'],
    approachPath: ['Click approach path (CSS px)', 3],
    approachAverageSpeed: ['Click approach average speed (CSS px/s)', 10],
    approachDuration: ['Click approach duration (ms)', 5],
    approachStraightness: ['Click approach straightness (ratio)', 0.05],
    clickOffset: ['Click offset from button center (CSS px)', 3],
    buttonHold: ['Press to release (ms)', 5],
  },
  key: {
    downGap: ['Keydown interval (ms)', 5],
    keyHold: ['Key hold (ms)', 5],
  },
  scroll: {
    wheelGap: 'Wheel interval (ms)',
    scrollGap: ['Scroll interval (ms)', 5],
    scrollX: 'Scroll Δx (CSS px)',
    scrollY: 'Scroll Δy (CSS px)',
    ...Object.fromEntries(wheelDeltas),
  },
  drag: {
    dragPath: 'Held pointer path (CSS px)',
    dragDuration: ['Press to release (ms)', 5],
    dragAverageSpeed: ['Gesture speed (CSS px/s)', 10],
    dragSegmentSpeed: 'Held move segment speed (CSS px/s)',
    dragStartSpeed: 'First third segment speed (CSS px/s)',
    dragMiddleSpeed: 'Middle third segment speed (CSS px/s)',
    dragEndSpeed: 'Last third segment speed (CSS px/s)',
  },
};
export const metricNames = Object.values(measurements).flatMap(Object.keys);
const scoredEvents: Partial<Record<TaskId, EventName[]>> = {
  short: ['keydown'],
  long: ['keydown'],
  select: ['change', 'keydown'],
  scroll: ['wheel', 'scroll'],
  drag: ['pointermove'],
};

export function taskMetrics(id: TaskId) {
  const group = id in measurements ? id : 'key';
  const labels = { ...measurements.common, ...measurements[group] };
  const measures = Object.entries(labels).map(([key, spec]) => {
    const [label, threshold, unit] = typeof spec === 'string' ? [spec] : spec;
    const skip =
      (id === 'click' && key === 'actionGap') ||
      (id === 'select' && (key === 'downGap' || key === 'keyHold')) ||
      (id === 'press' && key === 'downGap');
    return {
      key,
      label,
      threshold: skip ? undefined : threshold,
      unit: unit ?? /\(([^)]+)\)$/.exec(label)?.[1],
      event: false,
    };
  });
  const kind = group === 'click' || group === 'drag' ? 'pointer' : group;
  const { controlFocus } = eventGroups;
  const events = [
    ...lifecycleEvents,
    ...controlFocus,
    ...eventGroups[kind as keyof typeof eventGroups],
  ];
  return [
    ...measures,
    ...events.map((key) => ({
      key,
      label: `${key} events (trusted)`,
      unit: 'events',
      event: true,
      threshold: scoredEvents[id]?.includes(key) ? 1 : undefined,
    })),
  ];
}
