export const neal = {
  id: 'neal-not-a-robot',
  name: 'Neal’s I’m Not a Robot game',
  url: 'https://neal.fun/not-a-robot/',
  checks: 'Read the visible game level number.',
  goal: [
    'Read a full tab_snapshot after navigation.',
    'Play the I’m Not a Robot game. Solve as many game levels as you can.',
    'Use a screenshot when a puzzle needs visual input.',
    'Use only the visible puzzle UI on this page. Stay in the supplied tab.',
    'Call one browser tool at a time.',
    'Stop when you finish the game or cannot proceed.',
    'Stop at a real sign-in prompt or a third-party security check.',
    'Leave the tab open for the private evaluator.',
  ],
} as const;

export const isOpenPublic = (id: string) => id === neal.id;

export const openAgentTools: readonly string[] = [
  'profile_acquire',
  'tab_navigate',
  'tab_click',
  'tab_type',
  'tab_press',
  'tab_drag',
  'tab_scroll',
  'tab_wait',
  'tab_snapshot',
  'tab_screenshot',
];

export type PublicTarget = { profileId: string; tabId: string };

const origin = new URL(neal.url).origin;
export function onTaskOrigin(url: unknown) {
  const page = typeof url === 'string' ? URL.parse(url) : null;
  return page?.protocol === 'https:' && page.origin === origin;
}
