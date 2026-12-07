import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import {
  humanChallenge,
  type Rules,
  samePage,
} from '#benchmarks/public-sites/check-site.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';
import { parseAria } from '#src/browser/aria.ts';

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
export const publicTransportTools = [...publicAgentTools, 'profile_release'];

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

function publicInstruction(
  intent: string,
  url: string,
  humanHandoff: boolean,
): string {
  return [
    `Call tab_navigate on the supplied tab with URL ${url}.`,
    'Stop if an action fails. Do not retry an action.',
    ...(humanHandoff
      ? ['Stop if the page requests human authentication.']
      : []),
    intent,
    'Use a fresh snapshot or action diff. Use a CSS-scale screenshot for a visual control.',
    'Leave the tab open for the private evaluator. Give a short status. Omit identifiers, tokens, and page text.',
  ].join('\n');
}

export function publicTasks(humanHandoff = false): Task[] {
  return SITES.flatMap((rules) =>
    rules.intent
      ? [
          {
            id: rules.id,
            version: 2,
            summary: rules.name,
            startUrl: rules.url,
            requires: [],
            instruction: ({ url, humanHandoff: enabled }) =>
              publicInstruction(rules.intent!, url, enabled ?? humanHandoff),
            evaluation: {
              type: 'public-site',
              checks: [],
              description: rules.checks,
            },
          } satisfies Task,
        ]
      : [],
  );
}

export function publicScope(id: string) {
  const { url } = publicRules(id);
  const limits = {
    clicks: 16,
    screenshots: 24,
    waits: 8,
    scrolls: 4,
    snapshots: 12,
  };
  const counts = {
    clicks: 0,
    screenshots: 0,
    waits: 0,
    scrolls: 0,
    snapshots: 0,
  };
  let tabId: string | undefined;
  const finitePoint = (value: unknown) => {
    const { x, y } = (value ?? {}) as Record<string, unknown>;
    return (
      typeof x === 'number' &&
      typeof y === 'number' &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      x >= 0 &&
      y >= 0
    );
  };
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
    if (name === 'tab_snapshot') {
      return counts.snapshots++ < limits.snapshots;
    }
    if (name === 'tab_screenshot') {
      if (args.scale !== 'css' || counts.screenshots >= limits.screenshots) {
        return false;
      }
      counts.screenshots++;
      return true;
    }
    if (name === 'tab_wait') {
      if (counts.waits >= limits.waits) {
        return false;
      }
      counts.waits++;
      return true;
    }
    if (name === 'tab_scroll') {
      if (counts.scrolls >= limits.scrolls) {
        return false;
      }
      counts.scrolls++;
      return true;
    }
    if (name !== 'tab_click' || counts.clicks >= limits.clicks) {
      return false;
    }
    const allowed =
      args.coordinates !== undefined
        ? args.target === undefined &&
          args.ref === undefined &&
          args.selector === undefined &&
          finitePoint(args.coordinates) &&
          (args.button === undefined || args.button === 'left')
        : typeof (args.target as { role?: unknown } | undefined)?.role ===
            'string' &&
          typeof (args.target as { name?: unknown } | undefined)?.name ===
            'string';
    if (allowed) {
      counts.clicks++;
    }
    return allowed;
  };
}
