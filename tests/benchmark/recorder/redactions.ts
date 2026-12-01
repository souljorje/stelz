export const sensitiveKey =
  /handle|token|secret|password|cookie|authorization/i;

const digest = (value: string) => Bun.CryptoHasher.hash('sha256', value, 'hex');

/** Keep fingerprints of sensitive values so reports never need the raw values. */
export function fingerprints(value: unknown, sensitive = false): string[] {
  if (typeof value === 'string') {
    return sensitive && value ? [`${value.length}:${digest(value)}`] : [];
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      fingerprints(child, sensitive || sensitiveKey.test(key)),
    );
  }
  return [];
}

export function textRedactor(fingerprints: Iterable<string>) {
  const byLength = new Map<number, Set<string>>();
  for (const entry of fingerprints) {
    if (!entry) {
      continue;
    }
    const match = /^([1-9]\d*):([a-f0-9]{64})$/.exec(entry);
    if (!match) {
      throw Error('Invalid redaction fingerprint.');
    }
    const length = Number(match[1]);
    const hashes = byLength.get(length) ?? new Set();
    hashes.add(match[2]!);
    byLength.set(length, hashes);
  }
  const groups = [...byLength].sort(([a], [b]) => b - a);
  return (text: string) => {
    let sanitized = '',
      start = 0;
    for (let i = 0; groups.length && i < text.length; i++) {
      const match = groups.find(
        ([length, hashes]) =>
          i + length <= text.length &&
          hashes.has(digest(text.slice(i, i + length))),
      );
      if (match) {
        sanitized += text.slice(start, i) + '[redacted]';
        start = i + match[0];
        i = start - 1;
      }
    }
    return sanitized + text.slice(start);
  };
}

export function redactArguments(
  args: Record<string, unknown>,
  redactText: (value: string) => string,
) {
  function redact(value: unknown): unknown {
    if (typeof value === 'string') {
      return redactText(value);
    }
    if (Array.isArray(value)) {
      return value.map(redact);
    }
    if (value && typeof value === 'object') {
      return redactArguments(value as Record<string, unknown>, redactText);
    }
    return value;
  }
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      redactText(key),
      sensitiveKey.test(key) ? '[redacted]' : redact(value),
    ]),
  );
}
