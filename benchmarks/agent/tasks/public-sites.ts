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

export function reachedPublicPage(id: string, url: unknown) {
  return typeof url === 'string' && samePage(publicRules(id).url, url);
}

export function clearPublicSnapshot(
  id: string,
  data?: { url?: unknown; snapshot?: unknown; truncated?: unknown },
  humanHandoff = false,
) {
  return (
    data?.truncated === false &&
    typeof data.snapshot === 'string' &&
    reachedPublicPage(id, data.url) &&
    (!humanHandoff || !humanChallenge(parseAria(data.snapshot)))
  );
}

function instruction(step: Step, privateEvidence?: true) {
  if ('click' in step) {
    return `Call tab_click once with target ${JSON.stringify(step.click)}${privateEvidence ? ' and observe "none"' : ''}.`;
  }
  if ('scroll' in step) {
    const { direction, amount } = step.scroll;
    return `Call tab_scroll ${direction} once${amount === undefined ? '' : ` with amount ${amount}`}.`;
  }
  const condition = JSON.stringify(waitCondition(step.waitFor));
  const timeout = step.timeoutMs ?? (step.optional ? 2_000 : 10_000);
  const ifAbsent = step.optional ? 'Continue' : 'Report';
  return `Call tab_wait once with ${condition} and timeout ${timeout}. ${ifAbsent} if absent.`;
}

export function publicInstruction(rules: Rules, humanHandoff: boolean): string {
  return [
    'Call tab_navigate on the supplied tab with URL {{url}}.',
    `The private evaluator checks ${rules.checks}.`,
    'Stop if an action fails. Do not retry an action.',
    ...(humanHandoff
      ? ['Stop if the page requests human authentication.']
      : []),
    ...(rules.steps ?? []).map((step) =>
      instruction(step, rules.privateEvidence),
    ),
    'After the declared steps, stop page actions. Leave the tab open for the private evaluator. Give a short status. Omit identifiers, tokens, and page text.',
  ].join('\n');
}

export function publicTasks(humanHandoff = false): Task[] {
  return SITES.map((rules) => ({
    id: rules.id,
    summary: rules.name,
    startUrl: rules.url,
    requires: [],
    instruction: publicInstruction(rules, humanHandoff),
    evaluation: { type: 'public-site', checks: [], description: rules.checks },
  }));
}

export function publicScope(id: string) {
  const { url, steps = [], privateEvidence } = publicRules(id);
  const ordered = steps.some(
    (step) => 'waitFor' in step && step.timeoutMs !== undefined,
  );
  const remaining = [...steps];
  let tabId: string | undefined;
  return (name: string, args: Record<string, unknown>) => {
    if (name === 'profile_acquire') {
      return true;
    }
    if (name === 'tab_navigate') {
      if (
        tabId ||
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
    if (!tabId || args.tabId !== tabId) {
      return false;
    }
    const index = remaining.findIndex((step) => {
      const target = args.target as
        { role?: unknown; name?: unknown } | undefined;
      if (name === 'tab_wait') {
        if (
          !('waitFor' in step) ||
          (step.timeoutMs !== undefined && args.timeout !== step.timeoutMs)
        ) {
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
        (!privateEvidence || args.observe === 'none') &&
        (args.button === undefined || args.button === 'left')
      );
    });
    if (index < 0 || (ordered && index !== 0)) {
      return false;
    }
    remaining.splice(index, 1);
    return true;
  };
}
