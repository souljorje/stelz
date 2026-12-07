import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import { localTasks } from '#benchmarks/agent/tasks/local/index.ts';
import { neal } from '#benchmarks/agent/tasks/neal.ts';
import { publicTasks } from '#benchmarks/agent/tasks/public-sites.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';

export type Experiment<T> = {
  tasks: readonly T[];
  stack: string;
  repetitions: number;
} & (
  | { driver: 'agent'; provider: string; model: string; effort: string }
  | { driver: 'script'; provider: null; model: null; effort: null }
);

const defaults = {
  driver: 'agent',
  stack: 'stelz',
  provider: 'opencode',
  model: 'opencode-go/deepseek-v4.1-flash',
  effort: 'low',
  repetitions: 1,
} as const;

export const agentPresets = {
  smoke: {
    ...defaults,
    tasks: localTasks.filter(({ id }) => id === 'shortcut'),
  },
  regression: { ...defaults, tasks: localTasks },
  evaluation: { ...defaults, tasks: publicTasks() },
  publication: { ...defaults, tasks: localTasks, repetitions: 3 },
} satisfies Record<string, Experiment<Task>>;

export const openAgent = {
  ...defaults,
  tasks: [neal],
} satisfies Experiment<Task>;

export const publicScript = {
  tasks: SITES,
  stack: 'stelz',
  driver: 'script',
  repetitions: 1,
  provider: null,
  model: null,
  effort: null,
} satisfies Experiment<(typeof SITES)[number]>;
