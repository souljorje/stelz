import {
  assessment,
  detailsFor,
  type Field,
  fields,
  key,
  pending,
  type PublicSite,
  section,
} from '../verdicts.ts';

const SIGNALS = [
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

function binary(field: Field): 'clear' | 'detected' | 'unknown' {
  if (field.busy) {
    return 'unknown';
  }
  const value = key(
    field.value.replace(
      /^[\p{S}\uFE0F\u200D\s]+|[\p{S}\uFE0F\u200D\s]+$/gu,
      '',
    ),
  );
  const label = key(field.label);
  if (
    [
      'no',
      'false',
      'not detected',
      'not a bot',
      'you are not a bot',
      `${label} not detected`,
      `no ${label} detected`,
    ].includes(value)
  ) {
    return 'clear';
  }
  if (
    [
      'yes',
      'true',
      'detected',
      'you are a bot',
      'bot detected',
      'automation detected',
      'tampering detected',
      `${label} detected`,
    ].includes(value)
  ) {
    return 'detected';
  }
  if (
    field.label === 'VPN' &&
    /^you are using a vpn(?: 🌐)?(?: \(timezone mismatch\))?$/.test(value)
  ) {
    return 'detected';
  }
  if (
    field.label === 'Proxy Detection' &&
    /^your ip is used by (?:a |an )?(?:residential|public|datacenter|data center|mobile) proxy(?: \(confidence: (?:low|medium|high), ml score: [\d.]+\))?$/.test(
      value,
    )
  ) {
    return 'detected';
  }
  return 'unknown';
}

export default {
  id: 'fingerprint-playground',
  name: 'Fingerprint Playground',
  url: 'https://demo.fingerprint.com/playground',
  assess({ nodes }) {
    const scope = section(
      nodes,
      'SMART SIGNALS',
      /^(?:mobile smart signals|how to use this demo|json responses?)$/,
    );
    if (!scope) {
      return assessment(
        'INCONCLUSIVE',
        'The desktop SMART SIGNALS section is absent.',
      );
    }
    const observed = fields(scope, SIGNALS, { rowsOnly: true });
    const details = detailsFor(observed);
    const advisory = (field: Field) =>
      field.label === 'Proxy Detection' &&
      binary(field) === 'detected' &&
      /\(confidence: low, ml score: [\d.]+\)$/i.test(field.value);
    const warnings = observed
      .filter(advisory)
      .map((field) => field.label + ': ' + field.value);
    const detected = observed.find(
      (field) => binary(field) === 'detected' && !advisory(field),
    );
    if (detected) {
      return assessment(
        'FAIL',
        `${detected.label} reports detection.`,
        details,
        warnings,
      );
    }
    const missing = SIGNALS.filter(
      (label) => !observed.some((field) => field.label === label),
    );
    const unknown = observed
      .filter((field) => binary(field) === 'unknown')
      .map((field) => field.label);
    if (missing.length) {
      details.missingSignals = missing.join(', ');
    }
    if (unknown.length) {
      details.unknownSignals = unknown.join(', ');
    }
    if (
      missing.length ||
      unknown.length ||
      scope.some((node) => node.busy || pending(node.text))
    ) {
      return assessment(
        'INCONCLUSIVE',
        'Desktop SMART SIGNALS are incomplete or unknown.',
        details,
        warnings,
      );
    }
    return assessment(
      'PASS',
      warnings.length
        ? 'Desktop SMART SIGNALS pass with a low-confidence proxy warning.'
        : 'All 11 desktop SMART SIGNALS report no detection.',
      details,
      warnings,
    );
  },
} as const satisfies PublicSite;
