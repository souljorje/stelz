export const signalNames = [
  'Incognito Mode',
  'Bot',
  'VPN',
  'Browser Tampering',
  'Developer Tools',
  'Virtual Machine',
  'Privacy Settings',
  'IP Blocklist',
  'Proxy Detection',
  'High-Activity Device',
  'Rare Device',
];
export const pixelscanCards = Object.entries({
  Browser: 'Firefox on Mac OS',
  Location: 'Exampleland / Sample City',
  Proxy: 'No proxy detected',
  Fingerprint: 'No masking detected',
  'Bot check': 'No automated behavior detected',
}).map(([label, value]) => ({ label, value, failed: false }));
export const heading = (name: string, level = 2) =>
  `- heading ${JSON.stringify(name)} [level=${level}]`;
export const row = (label: string, value: string) =>
  `- row ${JSON.stringify(`${label} ${value}`)}:\n  - cell ${JSON.stringify(label)}\n  - cell ${JSON.stringify(value)}`;

export function playground(
  overrides: Record<string, string> = {},
  omit: string[] = [],
): string {
  return [
    heading('SMART SIGNALS', 3),
    ...signalNames
      .filter((name) => !omit.includes(name))
      .map((name) => row(name, overrides[name] ?? 'Not detected')),
  ].join('\n');
}

export const recaptchaLog = String.raw`- list:
  - listitem [e3]: reCAPTCHA script loading
  - listitem [e5]: "Received token from reCAPTCHA service, sending to our backend with: fetch('/recaptcha-v3-verify.php?action=examples%2Fv3scores&token=${'synthetic-fixture-token-'.repeat(9)}')"
  - listitem [e6]: "Received response from our backend: { \"success\": true, \"hostname\": \"demo.invalid\", \"challenge_ts\": \"2026-01-01T00:00:00Z\", \"apk_package_name\": \"\", \"score\": 0.9, \"action\": \"examples/v3scores\", \"error-codes\": [] }"`;

export const twoCaptchaCheck =
  '- main:\n  - heading "reCAPTCHA v3 demo" [level=1]\n  - button "Check" [e20]';
