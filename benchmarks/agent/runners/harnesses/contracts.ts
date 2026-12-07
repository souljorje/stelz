import { join } from 'node:path';

import type { Usage } from '#benchmarks/agent/runners/contracts.ts';
import { writeReportJson } from '#benchmarks/shared/run-report.ts';

export type Workspace = {
  path: string;
  tools: readonly string[];
  mcp: string[];
};

export type AttemptOutput = {
  finalAnswer: string | null;
  usage: Usage | null;
  loadedExtras: Set<string>;
  error?: string;
};

export type Harness = {
  id: string;
  binary: string;
  efforts: (model: string) => readonly string[];
  prepare: (ws: Workspace, mcp: string[]) => void;
  command: (run: {
    model: string;
    effort: string;
    prompt: string;
    ws: Workspace;
  }) => { argv: string[]; env?: Record<string, string>; cwd?: string };
  read: (event: unknown, out: AttemptOutput) => void;
  preflight?: () => Promise<void>;
  inspect?: () => string[];
};

export function stdio([command, ...args]: string[]) {
  return { command: command!, args, env: {} };
}

export function writeMcp(path: string, command: string[], extras = {}) {
  writeReportJson(join(path, 'mcp.json'), {
    mcpServers: { stelz: { ...stdio(command), ...extras } },
  });
}

export const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const array = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
export const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

const usageKeys = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'costUsd',
] as const;

export function addUsage(out: AttemptOutput, values: Partial<Usage>) {
  const total = Object.fromEntries(
    usageKeys.map((key) => {
      const previous = out.usage?.[key] ?? null;
      const amount = values[key] ?? null;
      return [
        key,
        amount === null && previous === null
          ? null
          : (previous ?? 0) + (amount ?? 0),
      ];
    }),
  ) as Omit<Usage, 'totalTokens'>;
  const { inputTokens, outputTokens } = total;
  out.usage = {
    ...total,
    totalTokens:
      inputTokens === null || outputTokens === null
        ? null
        : inputTokens +
          outputTokens +
          (total.reasoningTokens ?? 0) +
          (total.cacheReadTokens ?? 0) +
          (total.cacheWriteTokens ?? 0),
  };
}

export function checkTool(out: AttemptOutput, name: unknown, prefix: string) {
  if (typeof name === 'string' && !name.startsWith(prefix)) {
    out.loadedExtras.add('tool:' + name.replace(/[^\w.-]/g, '_').slice(0, 100));
  }
}
