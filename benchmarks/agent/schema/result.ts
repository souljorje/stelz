import { createRequire } from 'node:module';

import type { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';

import type { PublicVerdict } from '#benchmarks/agent/evaluators/public-site.ts';
import type { RunStatus, Usage } from '#benchmarks/agent/runners/contracts.ts';
import type { NealResult } from '#benchmarks/agent/tasks/neal.ts';
import type { RunOutcome } from '#benchmarks/shared/run-report.ts';

import resultSchema from './result.schema.json';

type Ajv = NonNullable<ConstructorParameters<typeof AjvJsonSchemaValidator>[0]>;

// Resolve the SDK's Ajv in both hoisted and isolated installs.
const sdkRequire = createRequire(
  import.meta.resolve('@modelcontextprotocol/sdk/validation/ajv'),
);
const Ajv2020 = sdkRequire('ajv/dist/2020.js') as new (
  options?: Partial<Ajv['opts']>,
) => Ajv;

export const schemaVersion = 2;
const ajv = new Ajv2020();
export const validResult = ajv.compile<Result>(resultSchema);

export function assertResult(
  result: unknown,
  field: string,
): asserts result is Result {
  if (!validResult(result)) {
    throw Error(`Invalid benchmark data for ${field}.`);
  }
}

export type Result = {
  schemaVersion: number;
  task_id: string;
  task_version?: number;
  task: string;
  agent_final_answer: string | null;
  action_history: {
    step: number;
    phase: number;
    tool: string;
    arguments: Record<string, unknown>;
    action_status: 'SUCCESS' | 'FAILED';
    durationMs: number;
    observationBytes: number;
    observationImages: number;
    screenshot: string | null;
  }[];
  repetition: number;
  runner: Record<
    'agent' | 'harness' | 'provider' | 'model' | 'effort' | 'stack',
    string | null
  > & { harnessVersion?: string | null };
  environment: Record<string, unknown> & { capabilities: string[] | null };
  outcome: RunOutcome;
  reason: string | null;
  evaluation: { type: string; checks: Record<string, boolean> };
  publicSite?: PublicVerdict;
  openTask?: NealResult;
  timing: { startedAt: string; elapsedMs: number };
  usage?: Usage;
  metrics: {
    observationBytes: number;
    observationImages: number;
    humanInterventions: number | null;
  };
  phases: {
    status: RunStatus | 'not_run';
    harnessRef: string | null;
    durationMs: number | null;
    loadedExtras?: string[];
  }[];
  lifecycle: Record<string, unknown>[];
  rankingExclusions: string[];
  issues: string[];
  cleanup: {
    browserStopped: boolean | null;
    agentCleanedUp: boolean | null;
    workspaceRemoved: boolean | null;
  };
};
