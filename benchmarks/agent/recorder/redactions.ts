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

export function fingerprintIndex(entries: Iterable<string> = []) {
  const byLength = new Map<number, Set<string>>();
  let lengths: number[] = [];
  function add(entry: string) {
    const match = /^([1-9]\d*):([a-f0-9]{64})$/.exec(entry);
    if (!match || !Number.isSafeInteger(Number(match[1]))) {
      throw Error('Invalid redaction fingerprint.');
    }
    const length = Number(match[1]);
    const hash = match[2]!;
    let hashes = byLength.get(length);
    if (!hashes) {
      hashes = new Set();
      byLength.set(length, hashes);
      lengths = [...byLength.keys()].sort((a, b) => b - a);
    }
    if (hashes.has(hash)) {
      return false;
    }
    hashes.add(hash);
    return true;
  }
  for (const entry of entries) {
    if (entry) {
      add(entry);
    }
  }
  function redactText(text: string) {
    let sanitized = '',
      start = 0;
    for (let i = 0; lengths.length && i < text.length; i++) {
      const match = lengths.find(
        (length) =>
          i + length <= text.length &&
          byLength.get(length)!.has(digest(text.slice(i, i + length))),
      );
      if (match !== undefined) {
        sanitized += text.slice(start, i) + '[redacted]';
        start = i + match;
        i = start - 1;
      }
    }
    return sanitized + text.slice(start);
  }
  return { add, redactText };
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
