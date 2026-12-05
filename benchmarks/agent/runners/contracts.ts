// Shared benchmark types and the subprocess helper. See ../README.md for the adapter contracts.
import { resolve } from 'node:path';

import type { HandoffEvent } from '#benchmarks/agent/evaluators/handoff.ts';
import type { PublicVerdict } from '#benchmarks/agent/evaluators/public-site.ts';

export const root = resolve(import.meta.dir, '../../..');

export type Task = {
  id: string;
  summary?: string;
  fixture?: string;
  startUrl?: string;
  params?: Record<string, string>;
  inputFiles?: Record<string, { name: string; base64: string }>;
  requires: string[];
  instruction: string;
  postRestartInstruction?: string;
  postHandoffInstruction?: string;
  evaluation: {
    type: 'fixture-state' | 'public-site';
    checks: string[];
    description: string;
  };
};

export type Fixture = {
  url: string;
  afterRestart?(): void;
  handoff?: {
    events(): readonly HandoffEvent[];
    paused(): void;
    complete(signal: AbortSignal): Promise<void>;
    resumed(): void;
  };
  state(): Record<string, boolean>;
  stop(): void | Promise<void>;
};

export type FixtureFactory = (task: Task) => Fixture;

export type McpConfig = {
  name: string;
  command: string[];
  instructions: string;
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

export type RunStatus = 'completed' | 'failed' | 'timeout' | 'interrupted';

export type AgentRun = {
  status: RunStatus;
  finalAnswer: string | null;
  usage?: Usage | null;
  humanInterventions?: number | null;
  rankingExclusions?: string[];
  issues?: string[];
  harnessRef?: string | null;
  cleanedUp: boolean;
};

export type AgentAdapter = {
  harness: string;
  provider: string | null;
  run(input: {
    instruction: string;
    mcp: McpConfig;
    model: string;
    effort: string;
    timeoutMs: number;
    workspace: string;
    title: string;
    signal: AbortSignal;
    omitFinalAnswer?: boolean;
  }): Promise<AgentRun>;
};

export type BrowserStack = {
  /** Metadata from preparation. Use null for unknown fields. */
  readonly environment: Record<string, unknown>;
  readonly capabilities: readonly string[];
  prepare(): Promise<void>;
  /** Return file references by input key for the instruction templates. */
  start(
    task: Task,
  ): Promise<McpConfig & { fileReferences?: Record<string, string> }>;
  capturePhaseScreenshot?(
    steps: readonly NumberedStep[],
  ): Promise<PhaseScreenshot | null>;
  evaluatePublicSite?(task: Task, deadline: number): Promise<PublicVerdict>;
  handoffPaused?(): Promise<boolean>;
  resumeHandoff?(
    fixture: NonNullable<Fixture['handoff']>,
    signal: AbortSignal,
  ): Promise<void>;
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

export type CommandOptions = {
  env?: Record<string, string>;
  input?: string;
  timeout?: number;
  signal?: AbortSignal;
};

export async function command(args: string[], config: CommandOptions = {}) {
  const timeout = AbortSignal.timeout(config.timeout ?? 60_000);
  config.signal?.throwIfAborted();
  const p = Bun.spawn(args, {
    cwd: root,
    // Finish in-flight lifecycle commands even if the terminal interrupts the runner.
    detached: true,
    env: config.env,
    stdin: config.input === undefined ? 'ignore' : Buffer.from(config.input),
    stdout: 'pipe',
    stderr: 'ignore',
    signal: config.signal ? AbortSignal.any([timeout, config.signal]) : timeout,
    killSignal: config.signal ? 'SIGKILL' : 'SIGTERM',
  });
  const [out, exit] = await Promise.all([
    new Response(p.stdout).text(),
    p.exited,
  ]);
  config.signal?.throwIfAborted();
  if (exit) {
    let code: string | null = null;
    try {
      const value: unknown = JSON.parse(out).error?.code;
      if (typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value)) {
        code = value;
      }
    } catch {
      /* This command has no machine-readable error. */
    }
    throw Error(code ? `Command failed: ${code}` : 'Command failed');
  }
  return out;
}
