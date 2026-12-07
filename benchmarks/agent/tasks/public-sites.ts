import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import type { Rules } from '#benchmarks/public-sites/check-site.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';

export const publicAgentTools: readonly string[] = [
  'profile_acquire',
  'tab_navigate',
  'tab_click',
  'tab_screenshot',
  'tab_snapshot',
  'tab_scroll',
  'tab_wait',
];
export const publicOutOfScopeTool = '[out-of-scope]';

export const publicReadTools = [
  'profile_acquire',
  'profile_release',
  'tab_list',
  'tab_snapshot',
  'tab_wait',
  'tab_evaluate',
];

export function publicRules(id: string): Rules {
  const rules = SITES.find((site) => site.id === id);
  if (!rules) {
    throw Error('Unknown public site.');
  }
  return rules;
}

export function publicTasks(): Task[] {
  return SITES.flatMap(({ id, url, name, intent }) =>
    intent
      ? [
          {
            id,
            version: 2,
            summary: name,
            startUrl: url,
            requires: [],
            tools: publicAgentTools,
            instruction: () => `Open ${url}. ${intent}`,
            evaluation: { type: 'public-site', checks: [] },
          },
        ]
      : [],
  );
}
