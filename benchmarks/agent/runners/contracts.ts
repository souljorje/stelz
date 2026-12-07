// Shared benchmark types. See ../README.md for the adapter contracts.
import type { PublicVerdict } from '#benchmarks/agent/evaluators/public-site.ts';

type Instruction = (context: {
  url: string;
  fileReferences: Record<string, string>;
}) => string;

export type Task = {
  id: string;
  version: number;
  summary: string;
  createFixture?: () => Fixture;
  startUrl?: string;
  inputFiles?: Record<string, { name: string; base64: string }>;
  requires: string[];
  tools?: readonly string[];
  instruction: Instruction;
  postRestartInstruction?: Instruction;
  evaluation: {
    type: 'fixture-state' | 'public-site';
    checks: string[];
  };
};

export type Fixture = {
  url: string;
  afterRestart?(): void;
  state(): Record<string, boolean>;
  stop(): void | Promise<void>;
};

export type McpConfig = {
  name: string;
  command: string[];
  instructions: string;
  tools?: readonly string[];
};

export type Usage = {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
};

export const usageKeys = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'costUsd',
] as const;

export type RunStatus = 'completed' | 'failed' | 'timeout' | 'interrupted';

export type AgentRun = {
  status: RunStatus;
  usage?: Usage | null;
  issues?: string[];
  cleanedUp: boolean;
  loadedExtras?: string[];
};

export type AgentAdapter = {
  harness: string;
  harnessVersion?: string | null;
  provider: string | null;
  run(input: {
    instruction: string;
    mcp: McpConfig;
    model: string;
    effort: string;
    timeoutMs: number;
    workspace: string;
    evidence?: string;
    phase?: number;
    signal: AbortSignal;
  }): Promise<AgentRun>;
};

export type BrowserTarget = Omit<McpConfig, 'command'> & {
  command(recording: string): string[];
  fileReferences?: Record<string, string>;
  capturePhaseScreenshot?: (
    steps: readonly NumberedStep[],
  ) => Promise<PhaseScreenshot | null>;
  evaluate?: (task: Task, deadline: number) => Promise<PublicVerdict>;
};

export type BrowserStack = {
  readonly environment: Record<string, unknown>;
  readonly capabilities: readonly string[];
  start(task: Task): Promise<BrowserTarget>;
  restart(): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
};

export type PhaseScreenshot = { step: number; png: Uint8Array };

export type StackFactory = (input: {
  workspace: string;
  signal: AbortSignal;
}) => BrowserStack;

/** One recorded tool call: one line of a trajectory file. Any recorder can write it. */
export type TrajectoryStep = {
  tool: string;
  arguments: Record<string, unknown>;
  status: 'success' | 'error';
  durationMs: number;
  observationBytes: number;
  observationImages: number;
};

export type NumberedStep = TrajectoryStep & { step: number };

/** A lifecycle step failed its checks. The evidence goes into the result. */
export class LifecycleFailure extends Error {
  constructor(
    message: string,
    readonly evidence: Record<string, unknown>,
  ) {
    super(message);
  }
}
