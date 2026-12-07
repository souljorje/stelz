import { localTasks } from '#benchmarks/agent/tasks/local/index.ts';
import { neal } from '#benchmarks/agent/tasks/neal.ts';
import { publicTasks } from '#benchmarks/agent/tasks/public-sites.ts';

const defaults = {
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
};

export const openAgent = {
  ...defaults,
  tasks: [neal],
};
