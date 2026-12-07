import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import { localTasks } from '#benchmarks/agent/tasks/local/index.ts';
import { publicTasks } from '#benchmarks/agent/tasks/public-sites.ts';

const defaults = {
  stack: 'stelz',
  provider: 'opencode',
  model: 'opencode-go/deepseek-v4.1-flash',
  effort: 'low',
} as const;

function preset(tasks: Task[], repetitions = 1) {
  return { ...defaults, tasks, repetitions };
}

export const agentPresets = {
  smoke: preset(localTasks.filter(({ id }) => id === 'shortcut')),
  regression: preset(localTasks),
  evaluation: preset(publicTasks()),
  publication: preset(localTasks, 3),
};
