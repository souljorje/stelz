import { describe, expect, test } from 'bun:test';

import { pixelscanCards as cards } from '../captures/snapshots.ts';
import pixelscan from './pixelscan.ts';

describe('Pixelscan DOM result', () => {
  const withValue = (label: string, value: string) =>
    cards.map((card) => (card.label === label ? { ...card, value } : card));
  const masking = withValue('Fingerprint', 'Masking detected').map((card) => ({
    ...card,
    failed: card.label === 'Fingerprint',
  }));
  const advisory = ['Fingerprint: Masking detected'];

  test('requires each expected card exactly once', () => {
    for (const invalid of [cards.slice(1), [...cards.slice(1), cards[1]!]]) {
      const result = pixelscan.domRead.assess({
        ok: true,
        result: {
          headline: 'Your Browser Fingerprint is consistent',
          cards: invalid,
        },
      });
      expect(result.verdict).toBe('INCONCLUSIVE');
      expect(result.details).toEqual({});
      expect(result.reason).toContain('layout');
      expect(result.warnings).toBeUndefined();
    }
  });

  test.each([
    {
      name: 'Browser and Fingerprint failed',
      cards: masking.map((card) =>
        card.label === 'Browser' ? { ...card, failed: true } : card,
      ),
      suffix: 'inconsistent',
      verdict: 'FAIL',
      clearCards: 'Location, Proxy, Bot check',
      failedCards: 'Browser, Fingerprint',
      warnings: advisory,
    },
    {
      name: 'only Fingerprint failed',
      cards: masking,
      suffix: 'inconsistent',
      verdict: 'PASS',
      clearCards: 'Browser, Location, Proxy, Bot check',
      failedCards: 'Fingerprint',
      warnings: advisory,
    },
    {
      name: 'all clear',
      verdict: 'PASS',
      clearCards: 'Browser, Location, Proxy, Fingerprint, Bot check',
      failedCards: 'None',
    },
  ])('$name yields $verdict', (fixture) => {
    const result = pixelscan.domRead.assess({
      ok: true,
      result: {
        headline:
          'Your Browser Fingerprint is ' + (fixture.suffix ?? 'consistent'),
        cards: fixture.cards ?? cards,
      },
    });
    expect(result.verdict).toBe(fixture.verdict);
    expect(result.details).toEqual({
      clearCards: fixture.clearCards,
      failedCards: fixture.failedCards,
    });
    expect(result.warnings).toEqual(fixture.warnings);
  });

  test('unfinished scans report card states using labels only', () => {
    const observed = masking.map((card) => {
      if (card.label === 'Bot check') {
        return { ...card, value: 'Collecting Data…' };
      }
      return card.label === 'Proxy' ? { ...card, failed: true } : card;
    });
    const result = pixelscan.domRead.assess({
      ok: true,
      result: {
        headline: 'Your Browser Fingerprint is inconsistent',
        cards: observed,
      },
    });
    expect(result).toEqual({
      verdict: 'INCONCLUSIVE',
      reason:
        'Pixelscan scan unfinished (Bot check collecting); clear: Browser, Location; failed: Proxy; Fingerprint advisory.',
      details: {
        clearCards: 'Browser, Location',
        failedCards: 'Proxy, Fingerprint',
        pendingCards: 'Bot check',
      },
      warnings: advisory,
    });
    expect(JSON.stringify(result)).not.toContain('Exampleland / Sample City');
    const scan = (suffix: string, botCheck: string) =>
      pixelscan.domRead.assess({
        ok: true,
        result: {
          headline: `Fingerprint is ${suffix}`,
          cards: withValue('Bot check', botCheck),
        },
      });
    for (const value of [' ', 'Pending']) {
      expect(scan('consistent', value)).toMatchObject({
        verdict: 'INCONCLUSIVE',
        details: { pendingCards: 'Bot check' },
      });
    }
    expect(scan('scanning…', 'Clear')).toMatchObject({
      verdict: 'INCONCLUSIVE',
      details: { pendingCards: 'None' },
    });
  });
});
