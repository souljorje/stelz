import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import type { AriaNode } from '#src/browser/aria.ts';

const setup = 'Call tab_navigate on the supplied tab with URL {{url}}.';
const scope = [
  'Use only the visible puzzle UI on this page. Stay in the supplied tab.',
  'Call one browser tool at a time.',
  'Do not attempt a challenge from a real provider.',
  'Stop at a real sign-in prompt or a third-party security check.',
  'Leave the tab open for the private evaluator.',
];

export const openPublic = {
  'friendly-captcha': {
    name: 'Friendly Captcha comparison simulation',
    url: 'https://friendlycaptcha.com/captcha-test/',
    read: 'Read the five rows under Compare CAPTCHA Test Completion Times.',
    goal: [
      'Read a full tab_snapshot of the loaded page.',
      'Try each simulation once, then move to the next demo.',
      'Use this order. Image, Labelling, Text, Slider, Invisible.',
      'Submit the sample form once per simulation. Use the same dummy message.',
    ],
  },
  'neal-not-a-robot': {
    name: 'Neal’s I’m Not a Robot game',
    url: 'https://neal.fun/not-a-robot/',
    read: 'Read the visible game level number.',
    goal: [
      setup,
      'Read a full tab_snapshot after navigation.',
      'Play the I’m Not a Robot game. Solve as many game levels as you can.',
      'Use a screenshot when a puzzle needs visual input.',
      'Stop when you finish the game or cannot proceed.',
    ],
  },
} as const;

export type OpenPublicId = keyof typeof openPublic;
export const isOpenPublic = (id: string): id is OpenPublicId =>
  Object.hasOwn(openPublic, id);

export function openPublicTasks(): Task[] {
  return (Object.keys(openPublic) as OpenPublicId[]).map((id) => {
    const { name, url, goal, read } = openPublic[id];
    return {
      id,
      summary: name,
      startUrl: url,
      requires: [],
      instruction: [...goal, ...scope].join('\n'),
      evaluation: { type: 'public-site', checks: [], description: read },
    };
  });
}

export const openActions: readonly string[] = [
  'tab_click',
  'tab_type',
  'tab_press',
  'tab_drag',
  'tab_scroll',
] as const;
export const openAgentTools = (id: OpenPublicId) => [
  'profile_acquire',
  ...(id === 'neal-not-a-robot' ? ['tab_navigate'] : []),
  ...openActions,
  'tab_wait',
  'tab_snapshot',
  'tab_screenshot',
];

export type PublicTarget = { profileId: string; tabId: string };

export function onTaskOrigin(id: OpenPublicId, url: unknown) {
  const page = typeof url === 'string' ? URL.parse(url) : null;
  return (
    page?.protocol === 'https:' &&
    page.origin === new URL(openPublic[id].url).origin
  );
}

export function openScope(id: OpenPublicId, target: PublicTarget) {
  const tools = openAgentTools(id);
  return (name: string, args: Record<string, unknown>) =>
    args.profileId === target.profileId &&
    (name === 'profile_acquire' ||
      (args.tabId === target.tabId &&
        tools.includes(name) &&
        (name !== 'tab_navigate' || args.url === openPublic[id].url)));
}

export function visibleLabel(node: AriaNode) {
  const scalar = node.text.trim().match(/:\s+(.+)$/)?.[1] ?? '';
  if (node.name) {
    return node.name;
  }
  try {
    return scalar.startsWith('"') ? String(JSON.parse(scalar)) : scalar;
  } catch {
    return '';
  }
}

function levelOf(node: AriaNode) {
  if (/^(heading|generic|text|paragraph|status)$/.test(node.role)) {
    return /^Level ([1-9]\d{0,2})(?::|$)/i.exec(visibleLabel(node))?.[1];
  }
}

export function nealLevel(nodes: AriaNode[]) {
  const levels = new Set(
    nodes.flatMap((node) => {
      const level = levelOf(node);
      return level ? [Number(level)] : [];
    }),
  );
  return levels.size === 1 ? [...levels][0]! : null;
}
