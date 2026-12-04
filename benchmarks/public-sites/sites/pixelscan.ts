import {
  type Assessment,
  assessment,
  pending,
  type PublicSite,
} from '../verdicts.ts';

const NAME = 'Pixelscan';

export const PIXELSCAN_CARDS = [
  'Browser',
  'Location',
  'Proxy',
  'Fingerprint',
  'Bot check',
];
const PIXELSCAN_DOM_READ = `(() => {
  const scan = document.querySelector('pxlscn-consistency-check');
  const text = (root, selector) => root?.querySelector(selector)?.innerText.trim() ?? '';
  return {
    headline: text(scan, '.status-text'),
    cards: Array.from(
      scan?.querySelectorAll('.checks-grid[aria-label="Fingerprint checks"] .checker-card') ?? [],
      (card) => ({
        label: text(card, '.checker-card__label'),
        value: text(card, '.checker-card__value-wrapper'),
        failed: card.classList.contains('checker-card--failed'),
      }),
    ),
  };
})()`;
type PixelscanCard = { label: string; value: string; failed: boolean };

function isPixelscanCard(card: unknown): card is PixelscanCard {
  return (
    !!card &&
    typeof card === 'object' &&
    'label' in card &&
    typeof card.label === 'string' &&
    'value' in card &&
    typeof card.value === 'string' &&
    'failed' in card &&
    typeof card.failed === 'boolean'
  );
}

function assessPixelscanCards({
  ok,
  result,
}: Record<string, unknown>): Assessment {
  if (
    ok !== true ||
    !result ||
    typeof result !== 'object' ||
    !('headline' in result) ||
    typeof result.headline !== 'string' ||
    !('cards' in result) ||
    !Array.isArray(result.cards) ||
    !result.cards.every(isPixelscanCard)
  ) {
    throw Error('MCP returned an invalid Pixelscan DOM result.');
  }
  const { headline, cards } = result;
  const labels = new Set(cards.map(({ label }) => label));
  if (
    cards.length !== PIXELSCAN_CARDS.length ||
    !PIXELSCAN_CARDS.every((label) => labels.has(label))
  ) {
    return assessment('INCONCLUSIVE', 'The Pixelscan card layout is invalid.');
  }
  const clearCards: string[] = [];
  const failedCards: string[] = [];
  const pendingCards: string[] = [];
  const pendingStates: string[] = [];
  for (const { label, value, failed } of cards) {
    const collecting = /^collecting data[\s.!…]*$/i.test(value.trim());
    const unfinished = !value.trim() || pending(value) || collecting;
    if (unfinished) {
      pendingCards.push(label);
      pendingStates.push(`${label} ${collecting ? 'collecting' : 'pending'}`);
    }
    if (failed) {
      failedCards.push(label);
    } else if (!unfinished) {
      clearCards.push(label);
    }
  }
  const details = {
    clearCards: clearCards.join(', ') || 'None',
    failedCards: failedCards.join(', ') || 'None',
  };
  const masking = failedCards.includes('Fingerprint');
  const failed = failedCards.filter((label) => label !== 'Fingerprint');
  const warnings = masking ? ['Fingerprint: Masking detected'] : [];
  if (
    pendingCards.length ||
    !/(?:^|\s)(?:consistent|inconsistent)$/i.test(headline.trim())
  ) {
    const states = [
      pendingStates.length ? ` (${pendingStates.join(', ')})` : '',
      clearCards.length ? `; clear: ${details.clearCards}` : '',
      failed.length ? `; failed: ${failed.join(', ')}` : '',
      masking ? '; Fingerprint advisory' : '',
    ];
    return assessment(
      'INCONCLUSIVE',
      `Pixelscan scan unfinished${states.join('')}.`,
      { ...details, pendingCards: pendingCards.join(', ') || 'None' },
      warnings,
    );
  }
  return assessment(
    failed.length ? 'FAIL' : 'PASS',
    failed.length
      ? 'Pixelscan reports failed checks: ' + failed.join(', ') + '.'
      : masking
        ? 'Pixelscan passes with a masking advisory.'
        : 'Pixelscan reports no failed checks.',
    details,
    warnings,
  );
}

export default {
  id: 'pixelscan',
  name: NAME,
  url: 'https://pixelscan.net/fingerprint-check',
  // Restart can appear while the result is incomplete.
  waitTarget: { role: 'button', name: 'Restart' },
  domRead: {
    reportName: NAME,
    expression: PIXELSCAN_DOM_READ,
    assess: assessPixelscanCards,
  },
  reportDetails: [
    ['clearCards', 'Pixelscan clear cards'],
    ['failedCards', 'Pixelscan failed cards'],
    ['pendingCards', 'Pixelscan pending cards'],
  ],
  assess() {
    return assessment('INCONCLUSIVE', 'Waiting for the Pixelscan DOM result.');
  },
} as const satisfies PublicSite;
