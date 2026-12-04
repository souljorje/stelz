import { describe, expect, test } from 'bun:test';

import { heading } from '../captures/snapshots.ts';
import { assessSnapshot } from '../verdicts.ts';
import fingerprintWebScraping from './fingerprint-web-scraping.ts';

const flight = `- group:
  - text: Departure
  - text: London 08:10
  - text: Arrival
  - text: Paris 10:30
  - text: Price per adult
  - text: €120.50
  - text: Total
  - text: €241.00`;
const flights = (content = flight) =>
  `${heading('Search for today’s flights')}\n${content}\n${heading('Learn more')}`;

const scraping = (snapshot: string) =>
  assessSnapshot(fingerprintWebScraping, snapshot).verdict;

describe('flight results', () => {
  test('accepts every native card shape', () => {
    const result = assessSnapshot(fingerprintWebScraping, flights());
    expect(result.verdict).toBe('PASS');
    expect(result.details.Total).toBe('€241.00');
    const native =
      '- text: Departure November 3, 2026 United SFO San Francisco 11:05 AM JFK New York 06:20 PM Arrival November 8, 2026 Price per adult $ 289 Total $ 598';
    for (const snapshot of [
      flights().replace('today’s', "today's"),
      flights(
        `- article:\n  - paragraph: Departure: TBS 09:00\n  - paragraph: Arrival: CDG 13:00\n  - paragraph: Price per adult: USD 299.00\n  - paragraph: Total: 598.00 USD`,
      ),
      flights(
        `- listitem "Departure TBS 09:00 Arrival CDG 13:00 Price per adult $299 Total $598"`,
      ),
      flights(
        `- group:\n  - text: Departure London\n  - text: Arrival Paris\n  - text: Price per adult $120\n  - text: Total $240`,
      ),
      flights(native),
      flights(native.replace('- text:', '- generic:')),
    ]) {
      expect(scraping(snapshot)).toBe('PASS');
    }
  });

  test('fails explicit native results and reports operational errors', () => {
    for (const message of [
      'You are a bot',
      'Browser tampering detected',
      'Access denied: automated request',
    ]) {
      const result = assessSnapshot(
        fingerprintWebScraping,
        flights(`- alert: ${message}\n${flight}`),
      );
      expect(result.verdict).toBe('FAIL');
      expect(result.details.result).toBe(message);
    }
    for (const message of [
      'Network error',
      'Failed to load flights',
      'Request timed out',
      'Error: failed to search flights',
    ]) {
      expect(scraping(flights(`- alert: ${message}`))).toBe('ERROR');
    }
  });

  test('ignores explanatory help and sample JSON', () => {
    const help = `${heading('Flight demo')}\n- paragraph: Bot detected means a request was blocked.\n- code: '{"result":"You are a bot"}'\n${flights()}\n- paragraph: Access denied\n- paragraph: Network error`;
    expect(scraping(help)).toBe('PASS');
    expect(
      scraping(
        flights(`- paragraph: Bot detected means the check failed.\n${flight}`),
      ),
    ).toBe('PASS');
    expect(scraping(`${heading('About flights')}\n${flight}`)).toBe(
      'INCONCLUSIVE',
    );
    expect(
      scraping(
        flights(
          `- paragraph: If you are a bot, access is denied.\n- code: '{"Departure":"London","Arrival":"Paris","Price per adult":"$12","Total":"$24"}'`,
        ),
      ),
    ).toBe('INCONCLUSIVE');
  });

  test('stays inconclusive for incomplete, uncombined, loading, or misplaced cards and uses the latest result section', () => {
    const native =
      '- text: Departure November 3, 2026 United SFO San Francisco 11:05 AM JFK New York 06:20 PM Arrival November 8, 2026 Price per adult $ 289 Total $ 598';
    for (const card of [
      flight.replace('  - text: Total\n  - text: €241.00', ''),
      flight.replace('€120.50', 'Loading...'),
      flight.replace('€120.50', '120.50').replace('€241.00', '241.00'),
      `- row "Departure Arrival Price per adult Total":\n  - columnheader "Departure"\n  - columnheader "Arrival"\n  - columnheader "Price per adult"\n  - columnheader "Total"`,
      `- text: Departure\n- text: Arrival\n- text: Price per adult\n- text: Total`,
      `- group:\n  - text: Departure: London\n  - text: Arrival: Paris\n- group:\n  - text: Departure: Rome\n  - text: Price per adult: $120\n  - text: Total: $240`,
      `- group:\n  - text: Departure: London\n  - text: Arrival: Paris\n  - text: Price per adult: $120\n- group:\n  - text: Total: $240`,
      native.replace('- text: Departure', '- text: Example: Departure'),
      native.replace('- text:', '- code:'),
      `- status: Loading...\n${flight}`,
    ]) {
      expect(scraping(flights(card))).toBe('INCONCLUSIVE');
    }
    expect(scraping(`${flights()}\n${flights('- status: Loading...')}`)).toBe(
      'INCONCLUSIVE',
    );
    expect(scraping(`${flights('- status: Loading...')}\n${flights()}`)).toBe(
      'PASS',
    );
  });
});
