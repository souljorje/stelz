export const tasks = [
  'click',
  'short',
  'long',
  'select',
  'press',
  'scroll',
  'drag',
] as const;
export type TaskId = (typeof tasks)[number];

export const shortText = 'willow moss';
// 221 ASCII characters: even the minimum planned 48 ms per character exceeds 10 s.
export const longText = 'river stone willow moss '.repeat(9) + 'cedar';
export const scrollAmount = 2100;
export const drag = { start: { x: 44, y: 210 }, end: { x: 244, y: 210 } };
export const settledMs = 250;
export const sampleMs = 3000;
export const timerMs = 50;
export const conditions = [
  'foreground',
  'covered',
  'foreground-return',
] as const;
export type Condition = (typeof conditions)[number];

export const readyLabel = 'Probe ready';
export const completeLabel = 'Probe complete';
export const stepLabels = {
  click: 'Click the button',
  short: 'Enter the short text',
  long: 'Enter the long text',
  select: 'Choose an option',
  press: 'Press the key',
  scroll: 'Scroll to the marker',
  drag: 'Drag the handle',
} satisfies Record<TaskId, string>;
