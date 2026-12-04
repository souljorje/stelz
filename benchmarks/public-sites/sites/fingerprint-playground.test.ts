import { describe, expect, test } from 'bun:test';

import {
  heading,
  playground,
  row,
  signalNames,
} from '../captures/snapshots.ts';
import { assessSnapshot } from '../verdicts.ts';
import fingerprintPlayground from './fingerprint-playground.ts';

const verdict = (snapshot: string) =>
  assessSnapshot(fingerprintPlayground, snapshot).verdict;

const signals = (overrides: Record<string, string> = {}, omit: string[] = []) =>
  verdict(playground(overrides, omit));

test('the native low-confidence residential-proxy flag is advisory', () => {
  const warning =
    'Your IP is used by a residential proxy (confidence: low, ML score: 0.731)';
  const result = assessSnapshot(
    fingerprintPlayground,
    playground({ 'Proxy Detection': warning }),
  );
  expect(result.verdict).toBe('PASS');
  expect(result.details['Proxy Detection']).toBe(warning);
  expect(result.warnings).toEqual(['Proxy Detection: ' + warning]);
  expect(signals({ 'Proxy Detection': warning, Bot: 'You are a bot' })).toBe(
    'FAIL',
  );
  expect(signals({ 'Proxy Detection': warning.replace('low', 'medium') })).toBe(
    'FAIL',
  );
  expect(signals({ 'Proxy Detection': warning }, ['Bot'])).toBe('INCONCLUSIVE');
  expect(signals({ 'Proxy Detection': 'Unknown proxy result' })).toBe(
    'INCONCLUSIVE',
  );
});

describe('desktop SMART SIGNALS', () => {
  test('passes only with all 11 clear binary rows, including native decorations', () => {
    const result = assessSnapshot(
      fingerprintPlayground,
      playground({
        Bot: 'You are not a bot',
        VPN: 'No',
        'Rare Device': 'false',
      }),
    );
    expect(result.verdict).toBe('PASS');
    expect(Object.keys(result.details)).toHaveLength(11);
    expect(signals({ Bot: '✅ Not detected', VPN: 'No ✓' })).toBe('PASS');
    expect(signals({ 'Developer Tools': 'Yes 🔧' })).toBe('FAIL');
    expect(signals({ 'Developer Tools': 'Maybe 🔧' })).toBe('INCONCLUSIVE');
  });

  test('fails a native detection for every signal and every positive flag', () => {
    for (const name of signalNames) {
      expect(signals({ [name]: 'Yes' })).toBe('FAIL');
    }
    for (const value of ['Detected', 'You are a bot', 'Bot detected', 'true']) {
      expect(signals({ Bot: value })).toBe('FAIL');
    }
    expect(signals({ Bot: 'Detected' }, ['VPN'])).toBe('FAIL');
    expect(verdict(`${playground()}\n${row('Bot', 'Yes')}`)).toBe('FAIL');
  });

  test('recognizes the native VPN result and keeps its wording scoped', () => {
    const value = 'You are using a VPN 🌐 (timezone mismatch)';
    for (const text of ['You are using a VPN', value]) {
      const result = assessSnapshot(
        fingerprintPlayground,
        playground({ VPN: text }),
      );
      expect(result.verdict).toBe('FAIL');
      expect(result.reason).toBe('VPN reports detection.');
      expect(result.details.VPN).toBe(text);
    }
    for (const text of [
      'You are not using a VPN',
      `${value} (example)`,
      'You are using a VPN (unknown reason)',
    ]) {
      expect(signals({ VPN: text })).toBe('INCONCLUSIVE');
    }
    expect(signals({ Bot: value })).toBe('INCONCLUSIVE');
    expect(
      verdict(
        `${playground()}\n${heading('How to use this demo')}\n${row('VPN', value)}`,
      ),
    ).toBe('PASS');
  });

  test('does not pass when a signal is absent or its value is unknown', () => {
    for (const name of signalNames) {
      const result = assessSnapshot(
        fingerprintPlayground,
        playground({}, [name]),
      );
      expect(result.verdict).toBe('INCONCLUSIVE');
      expect(result.details.missingSignals).toContain(name);
    }
    for (const value of [
      'Unknown',
      'Loading...',
      'Low risk',
      '',
      'Not detected (example)',
    ]) {
      const result = assessSnapshot(
        fingerprintPlayground,
        playground({ Bot: value }),
      );
      expect(result.verdict).toBe('INCONCLUSIVE');
      expect(result.details.unknownSignals).toContain('Bot');
    }
  });

  test('handles row names, nested cells, YAML key quoting, refs, and whitespace', () => {
    const named = [
      heading('  SMART   SIGNALS  ', 3),
      ...signalNames.map(
        (name) =>
          `  - row ${JSON.stringify(`${name.replace('-', '‑')}  |  No`)} [ref=e12]`,
      ),
    ].join('\r\n');
    const cells = [
      heading('SMART SIGNALS', 3),
      ...signalNames.map(
        (name) =>
          `- row:\n  - cell:\n    - text: ${name}\n  - cell:\n    - generic: Not detected`,
      ),
    ].join('\n');
    const quotedRows = [
      heading('SMART SIGNALS', 3),
      ...signalNames.map((name) => `- 'row "${name}: Not detected"':`),
    ].join('\n');
    for (const snapshot of [named, cells, quotedRows]) {
      expect(verdict(snapshot)).toBe('PASS');
    }
    // Result cells count, not aggregate row help.
    expect(
      verdict(
        playground().replace(
          'row "Bot Not detected"',
          'row "Bot Not detected You are a bot means automation was found"',
        ),
      ),
    ).toBe('PASS');
  });

  test.each(['MOBILE SMART SIGNALS', 'How to use this demo', 'JSON responses'])(
    'stops at %s',
    (boundary) => {
      expect(
        verdict(
          `${playground()}\n${heading(boundary, 3)}\n${row('Bot', 'You are a bot')}\n${row('VPN', 'Yes')}`,
        ),
      ).toBe('PASS');
      expect(
        verdict(
          `${playground({}, ['Bot'])}\n${heading(boundary, 3)}\n${row('Bot', 'No')}`,
        ),
      ).toBe('INCONCLUSIVE');
    },
  );

  test('keeps informational signals and help separate and does not pass loading, busy, or mixed snapshots', () => {
    const extras = [
      row('Suspect Score', '100'),
      row('Identification confidence', '0.1'),
      row('Geolocation', 'Denied'),
      row('Velocity', 'High'),
      row('Visitor ID', 'bot-detected'),
    ].join('\n');
    expect(
      verdict(
        `${heading('About this demo')}\n${row('Bot', 'Detected')}\n${playground()}\n${extras}\n- paragraph: Bot detection reports Yes if you are a bot.\n- code: '{"bot":{"result":"Detected"}}'`,
      ),
    ).toBe('PASS');
    for (const snapshot of [
      `${heading('SMART SIGNALS', 3)}\n- paragraph: Bot Not detected\n- code: '{"Bot":"No"}'`,
      `${playground()}\n${playground({}, ['Rare Device'])}`,
      `${playground()}\n- status: Loading...`,
      playground().replace(
        'row "Bot Not detected":',
        'row "Bot Not detected" [busy]:',
      ),
    ]) {
      expect(verdict(snapshot)).toBe('INCONCLUSIVE');
    }
  });
});
