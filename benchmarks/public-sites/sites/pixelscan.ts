import { fail, pass, pending, site } from '#benchmarks/public-sites/site.ts';

export const PIXELSCAN_CARDS = [
  'Browser',
  'Location',
  'Proxy',
  'Fingerprint',
  'Bot check',
] as const;
type Label = (typeof PIXELSCAN_CARDS)[number];
type Card = {
  label: Label | 'unknown';
  state: 'complete' | 'pending' | 'collecting';
  failed: boolean;
};
type Scan = { complete: boolean; cards: Card[] };

const scan = (
  states: Partial<Record<Label, Card['state']>> = {},
  failed: readonly Label[] = [],
  complete = true,
): Scan => ({
  complete,
  cards: PIXELSCAN_CARDS.map((label) => ({
    label,
    state: states[label] ?? 'complete',
    failed: failed.includes(label),
  })),
});
const clearCards = scan().cards;

export default site({
  id: 'pixelscan',
  name: 'Pixelscan',
  checks: 'Fingerprint consistency',
  url: 'https://pixelscan.net/fingerprint-check',
  steps: [
    // Bot check needs a foreground tab.
    { scroll: { direction: 'up', amount: 1 } },
    // A stalled scan may never present Restart.
    { waitFor: { role: 'button', name: 'Restart' }, optional: true },
  ],
  mode: 'poll',
  read: (): Scan => {
    const scan = document.querySelector('pxlscn-consistency-check');
    const headline =
      scan?.querySelector<HTMLElement>('.status-text')?.innerText.trim() ?? '';
    const cards = [
      ...(scan?.querySelectorAll(
        '.checks-grid[aria-label="Fingerprint checks"] .checker-card',
      ) ?? []),
    ].map((card): Card => {
      const text = card
        .querySelector<HTMLElement>('.checker-card__label')
        ?.innerText.trim();
      const label =
        text === 'Browser' ||
        text === 'Location' ||
        text === 'Proxy' ||
        text === 'Fingerprint' ||
        text === 'Bot check'
          ? text
          : 'unknown';
      const value =
        card
          .querySelector<HTMLElement>('.checker-card__value-wrapper')
          ?.innerText.trim() ?? '';
      const waiting =
        /^(?:(?:loading|scanning|checking|initializing)(?: (?:your |the )?(?:browser|fingerprint|location|proxy|bot|scan|results|data)(?: results| checks)?)?|pending|in progress|please wait|not started|waiting for results)[\s.!…]*$/i;
      const state = /^collecting data[\s.!…]*$/i.test(value)
        ? 'collecting'
        : !value || waiting.test(value)
          ? 'pending'
          : 'complete';
      return {
        label,
        state,
        failed: card.classList.contains('checker-card--failed'),
      };
    });
    return {
      complete: /(?:^|\s)(?:consistent|inconsistent)$/i.test(headline),
      cards,
    };
  },
  verdict({ complete, cards }) {
    if (cards.some(({ failed }) => typeof failed !== 'boolean')) {
      throw Error('Invalid Pixelscan DOM result.');
    }
    if (
      cards.length !== PIXELSCAN_CARDS.length ||
      PIXELSCAN_CARDS.some(
        (label) => cards.filter((card) => card.label === label).length !== 1,
      )
    ) {
      return pending('The Pixelscan card layout is invalid.');
    }
    const clear = cards
      .filter(({ state, failed }) => state === 'complete' && !failed)
      .map(({ label }) => label);
    const failed = cards
      .filter((card) => card.failed)
      .map(({ label }) => label);
    const waiting = cards.filter(({ state }) => state !== 'complete');
    const blocking = failed.filter((label) => label !== 'Fingerprint');
    const masking = failed.includes('Fingerprint');
    const details = {
      clearCards: clear.join(', ') || 'None',
      failedCards: failed.join(', ') || 'None',
      pendingCards: waiting.map(({ label }) => label).join(', ') || 'None',
    };
    const result =
      !complete || waiting.length
        ? pending(
            `Pixelscan scan unfinished. Clear: ${details.clearCards}. Failed: ${details.failedCards}. Pending: ${waiting.map(({ label, state }) => `${label} ${state}`).join(', ') || 'None'}.`,
          )
        : blocking.length
          ? fail(
              'Pixelscan reports failed checks: ' + blocking.join(', ') + '.',
            )
          : pass(
              masking
                ? 'Pixelscan passes with a masking advisory.'
                : 'Pixelscan reports no failed checks.',
            );
    return {
      ...result,
      details,
      ...(masking && { warnings: ['Fingerprint: Masking detected'] }),
    };
  },
  examples: [
    [scan(), 'PASS', 'no failed checks'],
    [
      scan({}, ['Fingerprint']),
      'PASS',
      'masking advisory',
      { warnings: ['Fingerprint: Masking detected'] },
    ],
    [scan({}, ['Browser', 'Fingerprint']), 'FAIL', 'failed checks: Browser'],
    [{ complete: false, cards: [] }, 'INCONCLUSIVE', 'card layout is invalid'],
    [
      { complete: false, cards: clearCards.slice(1) },
      'INCONCLUSIVE',
      'card layout is invalid',
    ],
    [
      { complete: true, cards: [...clearCards.slice(1), clearCards[1]!] },
      'INCONCLUSIVE',
      'card layout is invalid',
    ],
    [
      scan({ 'Bot check': 'collecting' }, ['Fingerprint', 'Bot check'], false),
      'INCONCLUSIVE',
      'Clear: Browser, Location, Proxy. Failed: Fingerprint, Bot check. Pending: Bot check collecting.',
      {
        details: {
          clearCards: 'Browser, Location, Proxy',
          failedCards: 'Fingerprint, Bot check',
          pendingCards: 'Bot check',
        },
      },
    ],
    [
      scan({ 'Bot check': 'collecting' }, ['Proxy', 'Fingerprint']),
      'INCONCLUSIVE',
      'Bot check collecting',
    ],
    [scan({ 'Bot check': 'pending' }), 'INCONCLUSIVE', 'Bot check pending'],
    [scan({}, [], false), 'INCONCLUSIVE', 'Pending: None'],
  ],
});
