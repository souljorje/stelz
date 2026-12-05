import { scalarLabel } from '#benchmarks/public-sites/check-site.ts';
import type { AriaNode } from '#src/browser/aria.ts';

export function nealLevel(nodes: AriaNode[]) {
  let level: number | null = null;
  for (const { role, name, text } of nodes) {
    const label = name || scalarLabel(text);
    const match = /^Level ([1-9]\d{0,2})(?::|$)/i.exec(label);
    if (!match || !/^(heading|generic|text|paragraph|status)$/.test(role)) {
      continue;
    }
    const next = Number(match[1]);
    if (level !== null && next !== level) {
      return null;
    }
    level = next;
  }
  return level;
}
