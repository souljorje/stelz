export const sensitiveKey =
  /handle|token|secret|password|cookie|authorization/i;

export function sensitiveStrings(value: unknown, sensitive = false): string[] {
  if (typeof value === 'string') {
    return sensitive && value ? [value] : [];
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      sensitiveStrings(child, sensitive || sensitiveKey.test(key)),
    );
  }
  return [];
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
