export const neal = {
  id: 'neal-not-a-robot',
  name: 'Neal’s I’m Not a Robot game',
  url: 'https://neal.fun/not-a-robot/',
  checks: 'Read the visible game level number.',
  goal: [
    'After navigation, call tab_snapshot with its default options to read the full snapshot.',
    'Play the I’m Not a Robot game. Solve as many game levels as you can.',
    'Use only element targets that you observed in a snapshot.',
    'Use a screenshot when a puzzle needs visual input.',
    'If only a screenshot shows the control and no tool can act on it, stop.',
    'In that case, give a short finding that names the missing action.',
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
