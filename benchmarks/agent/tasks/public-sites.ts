import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import {
  humanChallenge,
  type Rules,
  samePage,
  waitCondition,
} from '#benchmarks/public-sites/check-site.ts';
import type { Step } from '#benchmarks/public-sites/site.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';
import { parseAria } from '#src/browser/aria.ts';

import {
  isOpenPublic,
  neal,
  openAgentTools,
  type PublicTarget,
} from './open-public.ts';

export const publicAgentTools: readonly string[] = [
  'profile_acquire',
  'tab_navigate',
  'tab_click',
  'tab_scroll',
  'tab_wait',
];
export const publicOutOfScopeTool = '[out-of-scope]';
export const publicTransportTools = [
  ...publicAgentTools,
  'tab_snapshot',
  'profile_release',
];

export const publicPageTools = [
  'profile_acquire',
  'profile_release',
  'tab_snapshot',
];

export const publicReadTools = [
  ...publicPageTools,
  'tab_list',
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

export function reachedPublicPage(id: string, url: unknown) {
  return typeof url === 'string' && samePage(publicRules(id).url, url);
}

export function clearPublicSnapshot(
  id: string,
  data?: { url?: unknown; snapshot?: unknown; truncated?: unknown },
) {
  return (
    data?.truncated === false &&
    typeof data.snapshot === 'string' &&
    reachedPublicPage(id, data.url) &&
    !humanChallenge(parseAria(data.snapshot))
  );
}

function instruction(step: Step) {
  if ('click' in step) {
    return `Call tab_click once with target ${JSON.stringify(step.click)}.`;
  }
  if ('scroll' in step) {
    const { direction, amount } = step.scroll;
    return `Call tab_scroll ${direction} once${amount === undefined ? '' : ` with amount ${amount}`}.`;
  }
  const condition = JSON.stringify(waitCondition(step.waitFor));
  const timeout = step.optional ? 2_000 : 10_000;
  const ifAbsent = step.optional ? 'Continue' : 'Report';
  return `Call tab_wait once with ${condition} and timeout ${timeout}. ${ifAbsent} if absent.`;
}

export function publicTasks(includeOpen = false): Task[] {
  const sites = includeOpen ? [...SITES, neal] : SITES;
  return sites.map((rules) => ({
    id: rules.id,
    summary: rules.name,
    startUrl: rules.url,
    requires: [],
    instruction: [
      'Call tab_navigate on the supplied tab with URL {{url}}.',
      ...('goal' in rules
        ? rules.goal
        : [
            `The private evaluator checks ${rules.checks}.`,
            'Stop if the page requests human authentication or an action fails. Do not retry an action.',
            ...(rules.steps ?? []).map(instruction),
            'After the declared steps, stop page actions. Leave the tab open for the private evaluator. Give a short status. Omit identifiers, tokens, and page text.',
          ]),
    ].join('\n'),
    evaluation: { type: 'public-site', checks: [], description: rules.checks },
  }));
}

export function publicScope(id: string, fixed?: PublicTarget) {
  const open = isOpenPublic(id);
  const { url, steps = [] } = open
    ? { url: neal.url, steps: [] }
    : publicRules(id);
  const remaining = [...steps];
  let tabId = fixed?.tabId;
  return (name: string, args: Record<string, unknown>, loaded = !open) => {
    if ((open && !fixed) || (fixed && args.profileId !== fixed.profileId)) {
      return false;
    }
    if (name === 'profile_acquire') {
      return true;
    }
    if (name === 'tab_navigate') {
      if (
        (fixed ? loaded || args.tabId !== tabId : tabId) ||
        Object.hasOwn(args, 'macro') ||
        typeof args.tabId !== 'string' ||
        !args.tabId ||
        args.url !== url
      ) {
        return false;
      }
      tabId = args.tabId;
      return true;
    }
    if (!tabId || args.tabId !== tabId || !loaded) {
      return false;
    }
    if (open) {
      return openAgentTools.includes(name);
    }
    const index = remaining.findIndex((step) => {
      const target = args.target as
        { role?: unknown; name?: unknown } | undefined;
      if (name === 'tab_wait') {
        if (!('waitFor' in step)) {
          return false;
        }
        const expected = step.waitFor;
        return 'text' in expected
          ? !target && args.contains === expected.text
          : args.contains === undefined &&
              target?.role === expected.role &&
              target.name === expected.name &&
              !Object.hasOwn(target, 'nth');
      }
      if (name === 'tab_scroll') {
        return (
          'scroll' in step &&
          args.direction === step.scroll.direction &&
          (step.scroll.amount === undefined ||
            args.amount === step.scroll.amount)
        );
      }
      return (
        name === 'tab_click' &&
        'click' in step &&
        target?.role === step.click.role &&
        target.name === step.click.name &&
        !Object.hasOwn(target, 'nth') &&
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
