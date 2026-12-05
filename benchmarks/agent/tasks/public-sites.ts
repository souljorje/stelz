import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import { type Rules, samePage } from '#benchmarks/public-sites/check-site.ts';
import type { Step } from '#benchmarks/public-sites/site.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';

export const publicAgentTools: readonly string[] = [
  'profile_list',
  'profile_acquire',
  'profile_release',
  'tab_list',
  'tab_navigate',
  'tab_snapshot',
  'tab_click',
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

function instruction(step: Step) {
  if ('click' in step) {
    return `Click the ${step.click.role} named "${step.click.name}" once.`;
  }
  if ('scroll' in step) {
    const { direction, amount } = step.scroll;
    return `Scroll ${direction} once${amount === undefined ? '' : ` with amount ${amount}`}.`;
  }
  const target = step.waitFor;
  const condition =
    'text' in target
      ? `the text "${target.text}"`
      : `the ${target.role} named "${target.name}"`;
  return step.optional
    ? `Wait briefly for ${condition}. Continue if it stays absent.`
    : `Wait for ${condition}.`;
}

export function publicTasks(): Task[] {
  return SITES.map((rules) => ({
    id: rules.id,
    summary: rules.name,
    startUrl: rules.url,
    requires: [],
    instruction: [
      'Navigate the startup tab to {{url}}.',
      'Stop interacting with the page if it asks for human authentication.',
      'Use role and name for clicks. Use only the actions specified below.',
      ...(rules.steps ?? []).map(instruction),
      `Observe the result for this check: ${rules.checks}.`,
      'Give a short status. Omit identifiers, tokens, and copied page text.',
    ].join('\n'),
    evaluation: { type: 'public-site', checks: [], description: rules.checks },
  }));
}

export function publicScope(id: string) {
  const { url, steps = [] } = publicRules(id);
  const remaining = [...steps];
  let navigated = false;
  return (name: string, args: Record<string, unknown>) => {
    if (name === 'tab_navigate') {
      if (
        navigated ||
        Object.hasOwn(args, 'macro') ||
        typeof args.url !== 'string' ||
        !samePage(url, args.url)
      ) {
        return false;
      }
      navigated = true;
      return true;
    }
    if (name !== 'tab_click' && name !== 'tab_scroll') {
      return publicAgentTools.includes(name);
    }
    const target = args.target as
      { role?: unknown; name?: unknown } | undefined;
    const index = remaining.findIndex((step) => {
      if (name === 'tab_scroll') {
        return (
          'scroll' in step &&
          args.direction === step.scroll.direction &&
          (step.scroll.amount === undefined ||
            args.amount === step.scroll.amount)
        );
      }
      return (
        'click' in step &&
        target?.role === step.click.role &&
        target.name === step.click.name &&
        (args.button === undefined || args.button === 'left')
      );
    });
    if (index < 0) {
      return false;
    }
    remaining.splice(index, 1);
    return true;
  };
}
