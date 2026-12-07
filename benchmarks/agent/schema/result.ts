import type { PublicVerdict } from '#benchmarks/agent/evaluators/public-site.ts';
import type { RunStatus, Usage } from '#benchmarks/agent/runners/contracts.ts';
import type { NealResult } from '#benchmarks/agent/tasks/neal.ts';
import type { RunOutcome } from '#benchmarks/shared/run-report.ts';

export const schemaVersion = 2;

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
