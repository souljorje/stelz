import type { TaskId } from './tasks.ts';

const lifecycle = [
  'focus',
  'blur',
  'visibilitychange',
  'load',
  'pagehide',
] as const;
export const lifecycleEvents = lifecycle;
export const eventGroups = {
  lifecycle,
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
export const wheelDeltas = units.flatMap(
  (unit) =>
    [
      [`wheelX (${unit})`, `Wheel Δx (${unit})`],
      [`wheelY (${unit})`, `Wheel Δy (${unit})`],
    ] as const,
);

export const measurements = {
  common: {
    loadToFirstInput: 'Load to first task input (ms)',
    actionGap: 'Prior completion to first attributed input (ms)',
    duration: 'First attributed input to completion (ms)',
  },
  click: {
    loadToFirstPageInput: 'Load to first page input (ms)',
    approachMoves: 'Click approach moves',
    approachPath: 'Click approach path (CSS px)',
    approachAverageSpeed: 'Click approach average speed (CSS px/s)',
    approachDuration: 'Click approach duration (ms)',
    approachStraightness: 'Click approach straightness (ratio)',
    clickOffset: 'Click offset from button center (CSS px)',
    buttonHold: 'Press to release (ms)',
  },
  key: {
    downGap: 'Keydown interval (ms)',
    keyHold: 'Key hold (ms)',
  },
  scroll: {
    wheelGap: 'Wheel interval (ms)',
    scrollGap: 'Scroll interval (ms)',
    scrollX: 'Scroll Δx (CSS px)',
    scrollY: 'Scroll Δy (CSS px)',
    ...Object.fromEntries(wheelDeltas),
  },
  drag: {
    dragPath: 'Held pointer path (CSS px)',
    dragDuration: 'Press to release (ms)',
    dragAverageSpeed: 'Gesture speed (CSS px/s)',
    dragSegmentSpeed: 'Held move segment speed (CSS px/s)',
    dragStartSpeed: 'First third segment speed (CSS px/s)',
    dragMiddleSpeed: 'Middle third segment speed (CSS px/s)',
    dragEndSpeed: 'Last third segment speed (CSS px/s)',
  },
};
export const metricNames = [
  ...new Set(Object.values(measurements).flatMap(Object.keys)),
];
export const taskGroups = {
  click: 'click',
  short: 'key',
  long: 'key',
  select: 'key',
  press: 'key',
  scroll: 'scroll',
  drag: 'drag',
} as const satisfies Record<TaskId, keyof typeof measurements>;
