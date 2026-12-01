// Agent adapter: one hidden bb thread per run with the OpenCode provider.
// The OpenCode database is read only for usage and selection checks. The recorder supplies the action history.
import { Database } from 'bun:sqlite';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { writeReportJson } from '../../helpers/run-report.ts';
import {
  type AgentAdapter,
  type AgentRun,
  command,
  type CommandOptions,
  type Usage,
} from './contracts.ts';

type Run = (args: string[], config?: CommandOptions) => Promise<string>;

function bbClient(run: Run) {
  return async <T>(args: string[], config?: CommandOptions): Promise<T> =>
    JSON.parse(await run(['bb', ...args, '--json'], config));
}

type BbClient = ReturnType<typeof bbClient>;
type Event = {
  seq: number;
  type: string;
  data: {
    providerThreadId?: string;
    status?: string;
    execution?: {
      model?: string;
      reasoningLevel?: string;
      permissionMode?: string;
    };
  };
};

function threadEvents(bb: BbClient) {
  const events: Event[] = [];
  let turnFailed = false;
  let sessionId: string | null = null;
  async function collect(id: string, config?: CommandOptions) {
    const after = events.at(-1)?.seq ?? 0;
    const observed = await bb<Event[]>(
      ['thread', 'log', id, '--all', '--after-seq', String(after)],
      config,
    );
    events.push(...observed);
    turnFailed ||= observed.some(({ type }) => type === 'turn/failed');
    const ids = new Set(
      events.flatMap(({ data }) =>
        typeof data.providerThreadId === 'string' &&
        /^ses_[A-Za-z0-9]+$/.test(data.providerThreadId)
          ? [data.providerThreadId]
          : [],
      ),
    );
    sessionId = ids.size === 1 ? [...ids][0]! : null;
  }
  function completedTurn() {
    return events.some(
      ({ type, data }) =>
        type === 'turn/completed' && data.status === 'completed',
    );
  }
  return {
    events: events as readonly Event[],
    get turnFailed() {
      return turnFailed;
    },
    get sessionId() {
      return sessionId;
    },
    collect,
    async wait(id: string, deadline: number, signal: AbortSignal) {
      const remaining = () => Math.ceil(deadline - performance.now());
      while (remaining() > 0) {
        try {
          await collect(id, {
            signal,
            timeout: Math.max(1, Math.min(15_000, remaining())),
          });
        } catch (error) {
          signal.throwIfAborted();
          if (remaining() <= 0) {
            break;
          }
          throw error;
        }
        if (turnFailed) {
          return 'bb_turn_failed';
        }
        if (completedTurn()) {
          return null;
        }
        await sleep(Math.min(1_000, Math.max(0, remaining())), undefined, {
          signal,
        });
      }
      return 'timeout';
    },
  };
}

type ThreadOwner = {
  projectId: string;
  hostId: string;
  providerId: string;
  title: string;
  workspace: string;
};
type ThreadSummary = { providerId: string; visibility: string; title: string };
type Thread = {
  thread: ThreadSummary;
  environment: { path: string; hostId: string } | null;
};

function matchesThread(thread: ThreadSummary, owner: ThreadOwner) {
  return (
    thread.providerId === owner.providerId &&
    thread.title === owner.title &&
    thread.visibility === 'hidden'
  );
}

async function ownsThread(
  bb: BbClient,
  id: string,
  owner: ThreadOwner,
  timeout = 15_000,
) {
  const detail = await bb<Thread>(['thread', 'show', id], { timeout });
  try {
    return (
      matchesThread(detail.thread, owner) &&
      detail.environment?.hostId === owner.hostId &&
      realpathSync(detail.environment.path) === owner.workspace
    );
  } catch {
    return false;
  }
}

async function findOwnedThread(bb: BbClient, owner: ThreadOwner) {
  const matches = await bb<Array<ThreadSummary & { id: string }>>(
    [
      'thread',
      'list',
      '--include-hidden',
      '--project',
      owner.projectId,
      '--machine',
      owner.hostId,
    ],
    { timeout: 5000 },
  );
  const owned = [];
  for (const match of matches) {
    if (
      matchesThread(match, owner) &&
      (await ownsThread(bb, match.id, owner, 5000).catch(() => false))
    ) {
      owned.push(match.id);
    }
  }
  return owned.length === 1 ? owned[0]! : null;
}

async function recoverOwnedThread(bb: BbClient, owner: ThreadOwner) {
  // The spawn RPC can create the thread even if its CLI response is lost.
  for (const delay of [0, 300, 600]) {
    if (delay) {
      await sleep(delay);
    }
    const id = await findOwnedThread(bb, owner).catch(() => null);
    if (id) {
      return id;
    }
  }
  return null;
}

async function stopAndWaitForThread(bb: BbClient, id: string) {
  await bb(['thread', 'stop', id], { timeout: 15_000 });
  await bb(['thread', 'wait', id, '--timeout', '15s'], { timeout: 18_000 });
}

type NativeTotals = {
  model: string | null;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  cost: number;
};

export function usageOf(
  totals: NativeTotals | null,
  reported: boolean,
  provider: string,
): Usage {
  const value = (number: number | undefined) =>
    reported &&
    typeof number === 'number' &&
    Number.isFinite(number) &&
    number >= 0
      ? number
      : null;
  const inputTokens = value(totals?.tokens_input),
    outputTokens = value(totals?.tokens_output),
    reasoningTokens = value(totals?.tokens_reasoning),
    cacheReadTokens = value(totals?.tokens_cache_read),
    cacheWriteTokens = value(totals?.tokens_cache_write);
  const tokens = [
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
  ];
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: tokens.every((n) => n !== null)
      ? tokens.reduce((sum, n) => sum + n, 0)
      : null,
    costUsd:
      provider !== 'opencode-go' && (totals?.cost ?? 0) > 0
        ? value(totals?.cost)
        : null,
  };
}

type Interaction = {
  status?: string;
  resolution?: { kind?: string; decision?: string } | null;
};

export function countInterventions(interactions: Interaction[]): number | null {
  const count = interactions.filter(
    ({ status, resolution }) =>
      status === 'resolved' &&
      (resolution?.kind === 'user_answer' ||
        resolution?.decision === 'allow_once' ||
        resolution?.decision === 'allow_for_session' ||
        resolution?.decision === 'deny'),
  ).length;
  return count || (interactions.length === 0 ? 0 : null);
}

// OpenCode calls MCP tools through its dispatcher tool. Nested calls are in its metadata.
const dispatcher = 'execute';
type NativeTool = {
  name: string;
  calls: { tool: string; input?: Record<string, unknown> }[] | null;
};

/** True when the session used a tool other than the dispatcher, or a dispatcher call outside the MCP server namespace. */
export function outOfScope(tools: NativeTool[], namespace: string) {
  return tools.some(
    ({ name, calls }) =>
      name !== dispatcher ||
      (calls ?? []).some(
        ({ tool, input }) =>
          !(tool === 'search' && input?.namespace === namespace) &&
          !tool.startsWith(`${namespace}.`),
      ),
  );
}

type NativeModel = { providerID?: string; id?: string; variant?: string };
type Selection = { model: string; effort: string };
function modelMatches(model: NativeModel | null, selection: Selection) {
  return (
    !!model &&
    `${model.providerID}/${model.id}` === selection.model &&
    (model.variant ?? 'default') === selection.effort
  );
}

function readNative(
  dbPath: string,
  sessionId: string,
  workspace: string,
  namespace: string,
  selection: Selection,
) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const totals = db
      .query<NativeTotals & { directory: string }, [string]>(
        'SELECT directory, model, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost FROM session_v2 WHERE id = ?',
      )
      .get(sessionId);
    if (!totals || realpathSync(totals.directory) !== workspace) {
      return null;
    }
    const assistants = db
      .query<{ model: string | null; usageReported: 0 | 1 }, [string]>(
        `
      SELECT json_extract(data, '$.model') AS model,
        COALESCE(
          json_extract(data, '$.tokens.input') + json_extract(data, '$.tokens.output')
          + COALESCE(json_extract(data, '$.tokens.reasoning'), 0)
          + COALESCE(json_extract(data, '$.tokens.cache.read'), 0)
          + COALESCE(json_extract(data, '$.tokens.cache.write'), 0) > 0, 0
        ) AS usageReported
      FROM session_message WHERE session_id = ? AND type = 'assistant'
    `,
      )
      .all(sessionId);
    const tools = db
      .query<{ name: string; nested: string | null }, [string]>(
        `
      SELECT json_extract(data, '$.name') AS name,
        json_extract(data, '$.state.metadata.toolCalls') AS nested
      FROM session_part WHERE session_id = ? AND type = 'tool'
        AND (
          json_extract(data, '$.time.ran') IS NOT NULL
          OR json_extract(data, '$.state.status') IN ('completed', 'error', 'failed')
        )
    `,
      )
      .all(sessionId);
    const reported = assistants.some((entry) => entry.usageReported);
    return {
      selectionVerified:
        assistants.length > 0 &&
        modelMatches(JSON.parse(totals.model ?? 'null'), selection) &&
        assistants.every((entry) =>
          modelMatches(JSON.parse(entry.model ?? 'null'), selection),
        ),
      usage: reported
        ? usageOf(totals, true, selection.model.split('/')[0]!)
        : null,
      outsideScope: outOfScope(
        tools.map(({ name, nested }) => ({
          name,
          calls: nested ? JSON.parse(nested) : null,
        })),
        namespace,
      ),
    };
  } finally {
    db.close();
  }
}

async function resolveContext(bb: BbClient, run: Run, signal: AbortSignal) {
  try {
    const options = { signal, timeout: 15_000 };
    const status = await bb<{
      project?: { id: string };
      thread?: { environment?: { hostId: string } };
    }>(['status'], options);
    const projectId = process.env.STELZ_BENCH_PROJECT || status.project?.id,
      hostId = status.thread?.environment?.hostId;
    if (projectId && hostId) {
      return { projectId, hostId };
    }
    const gitDir = (
      await run(
        ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
        options,
      )
    ).trim();
    const sourceRoot = realpathSync(dirname(gitDir));
    const projects = await bb<
      {
        id: string;
        sources: { type: string; path: string; hostId: string }[];
      }[]
    >(['project', 'list'], options);
    const matches = projects.flatMap((project) =>
      project.sources
        .filter(
          (source) =>
            source.type === 'local_path' &&
            source.path === sourceRoot &&
            (!projectId || projectId === project.id),
        )
        .map((source) => ({ projectId: project.id, hostId: source.hostId })),
    );
    return matches.length === 1 ? matches[0]! : null;
  } catch {
    return null;
  }
}

const provider = 'acp-opencode';
const harnessNotes = (namespace: string) =>
  [
    'In OpenCode, call MCP tools only through the tool dispatcher.',
    `For every dispatcher search, set namespace to "${namespace}". Read the tool schema before you call an unfamiliar tool.`,
  ].join('\n');

function openCodeDatabase() {
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
  return (
    process.env.STELZ_BENCH_OPENCODE_DB || join(data, 'opencode/opencode.db')
  );
}

export function bbOpenCode({
  run = command as Run,
  database = openCodeDatabase(),
} = {}): AgentAdapter {
  const bb = bbClient(run);
  let context: ReturnType<typeof resolveContext> | undefined;
  return {
    harness: 'bb',
    provider,
    async run({
      instruction,
      mcp,
      model,
      effort,
      timeoutMs,
      workspace,
      title,
      signal,
    }) {
      const deadline = performance.now() + timeoutMs;
      const noThread = (status: AgentRun['status']): AgentRun => ({
        status,
        finalAnswer: null,
        cleanedUp: true,
      });
      if (signal.aborted) {
        return noThread('interrupted');
      }
      const issues: string[] = [];
      context ??= resolveContext(bb, run, signal);
      const bbContext = await context;
      if (signal.aborted) {
        return noThread('interrupted');
      }
      if (performance.now() >= deadline) {
        return noThread('timeout');
      }
      if (!bbContext) {
        issues.push('bb_project_unavailable');
        return { ...noThread('failed'), issues };
      }
      writeReportJson(join(workspace, 'opencode.json'), {
        mcp: {
          servers: {
            [mcp.name]: {
              type: 'local',
              command: mcp.command,
              enabled: true,
              timeout: 180_000,
            },
          },
        },
      });
      const owner: ThreadOwner = {
        ...bbContext,
        providerId: provider,
        title: `bench: ${title}`,
        workspace,
      };
      const events = threadEvents(bb);
      let status: AgentRun['status'] = 'failed',
        threadId: string | null = null;
      if (signal.aborted) {
        return noThread('interrupted');
      }
      const spawnTimeout = Math.ceil(deadline - performance.now());
      if (spawnTimeout <= 0) {
        return noThread('timeout');
      }
      try {
        threadId =
          (
            await bb<{ id: string }>(
              [
                'thread',
                'spawn',
                '--project',
                bbContext.projectId,
                '--machine',
                bbContext.hostId,
                '--environment',
                workspace,
                '--title',
                owner.title,
                '--visibility',
                'hidden',
                '--provider',
                provider,
                '--model',
                model,
                '--reasoning-level',
                effort,
                '--permission-mode',
                'accept-edits',
                '--prompt-file',
                '-',
              ],
              {
                input: harnessNotes(mcp.name) + '\n' + instruction,
                timeout: spawnTimeout,
                signal,
              },
            )
          ).id || null;
        if (!threadId) {
          throw Error('thread_id_unavailable');
        }
        const reason = await events.wait(threadId, deadline, signal);
        status =
          reason === null
            ? 'completed'
            : reason === 'timeout'
              ? 'timeout'
              : 'failed';
      } catch {
        status = signal.aborted
          ? 'interrupted'
          : performance.now() >= deadline
            ? 'timeout'
            : 'failed';
        threadId ??= await recoverOwnedThread(bb, owner);
        if (!threadId) {
          issues.push('thread_spawn_unverified');
          return { status, finalAnswer: null, issues, cleanedUp: false };
        }
      }

      let stopped = true;
      if (status !== 'completed') {
        try {
          await stopAndWaitForThread(bb, threadId);
        } catch {
          stopped = false;
          issues.push('thread_stop_failed');
        }
        try {
          await events.collect(threadId, { timeout: 15_000 });
          if (events.turnFailed && !signal.aborted) {
            status = 'failed';
          }
        } catch {
          issues.push('bb_events_unavailable');
        }
      }
      let finalAnswer: string | null = null;
      if (status === 'completed') {
        try {
          finalAnswer =
            (
              await bb<{ output: string | null }>(
                ['thread', 'output', threadId],
                {
                  timeout: 15_000,
                },
              )
            ).output ?? null;
        } catch {
          issues.push('final_answer_unavailable');
        }
      }
      let native: ReturnType<typeof readNative> = null;
      try {
        native = events.sessionId
          ? readNative(database, events.sessionId, workspace, mcp.name, {
              model,
              effort,
            })
          : null;
        if (!native) {
          issues.push('opencode_session_unavailable');
        }
      } catch {
        issues.push('opencode_evidence_unavailable');
      }
      try {
        const requested = events.events.filter(
          ({ type }) => type === 'client/turn/requested',
        );
        const verified =
          (await ownsThread(bb, threadId, owner)) &&
          requested.length === 1 &&
          requested.every(
            ({ data }) =>
              data.execution?.model === model &&
              data.execution.reasoningLevel === effort &&
              data.execution.permissionMode === 'accept-edits',
          ) &&
          !!native?.selectionVerified;
        if (!verified) {
          issues.push('selection_unverified');
        }
      } catch {
        issues.push('bb_selection_unavailable');
      }
      let humanInterventions: number | null = null;
      try {
        humanInterventions = countInterventions(
          await bb<Interaction[]>(
            ['thread', 'interactions', 'list', threadId],
            {
              timeout: 15_000,
            },
          ),
        );
      } catch {
        issues.push('bb_interactions_unavailable');
      }
      let archived = false;
      try {
        const result = await bb<{ threadId: string; archivedAt: number }>(
          ['thread', 'archive', threadId],
          { timeout: 15_000 },
        );
        archived = result.threadId === threadId && !!result.archivedAt;
      } catch {
        /* Reported below. */
      }
      if (!archived) {
        issues.push('thread_archive_failed');
      }
      return {
        status: signal.aborted ? 'interrupted' : status,
        finalAnswer,
        usage: native?.usage ?? null,
        humanInterventions,
        rankingExclusions: native?.outsideScope ? ['out_of_scope_tool'] : [],
        issues,
        harnessRef: threadId,
        cleanedUp: stopped && archived,
      };
    },
  };
}
