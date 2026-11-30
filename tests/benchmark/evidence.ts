import { Database } from 'bun:sqlite';
import { realpathSync } from 'node:fs';

import { parseToolText } from '../helpers/mcp-client.ts';
import { classifyOutcome, type RunOutcome } from '../helpers/run-report.ts';
import type { WorkflowId } from './workflows.ts';

export type Selection = {
  harness: string;
  provider: string;
  model: string;
  reasoning: string;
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

type NativeModel = { providerID?: string; id?: string; variant?: string };
function modelMatches(model: NativeModel | null, selection: Selection) {
  return (
    !!model &&
    `${model.providerID}/${model.id}` === selection.model &&
    (model.variant ?? 'default') === selection.reasoning
  );
}

type ToolRow = {
  name: string;
  status: string;
  nested: string | null;
  snapshot: string | null;
  profileSeen: 0 | 1;
};

type ToolReceipt = {
  tool: string;
  status: string;
  input?: Record<string, unknown>;
};

export function isScopedStelzCall(
  { tool, input }: ToolReceipt,
  profileId: string,
  fixtureOrigin: string,
): boolean {
  return (
    /^stelz\.[a-z][a-z0-9_]*$/.test(tool) &&
    (input?.profileId === undefined || input.profileId === profileId) &&
    (typeof input?.url !== 'string' ||
      URL.parse(input.url)?.origin === fixtureOrigin) &&
    (tool !== 'stelz.tab_navigate' ||
      (typeof input?.url === 'string' && input.macro === undefined))
  );
}

export type Interaction = {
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

// Sort object keys so a different argument order cannot hide a repeat.
function argumentKey(input: unknown): string {
  return JSON.stringify(input, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
}

export function countRetries(calls: ToolReceipt[]): number | null {
  const failures = new Map<string, Set<string | undefined>>();
  let sawInput = false;
  let count = 0;
  for (const { tool, status, input } of calls) {
    const key = input && argumentKey(input);
    sawInput ||= key !== undefined;
    const failed = failures.get(tool) ?? new Set<string | undefined>();
    if (failed.has(undefined) || (key === undefined && failed.size)) {
      return null;
    }
    if (failed.has(key)) {
      count++;
    }
    if (status === 'error' || status === 'failed') {
      failed.add(key);
      failures.set(tool, failed);
    } else if (status === 'completed') {
      failed.delete(key);
    }
  }
  return sawInput ? count : null;
}

const probeControls: Partial<Record<WorkflowId, RegExp>> = {
  upload:
    /^\s*- (?:(?:button|textbox) "Sample file"(?: |$)|text: Sample file$)/m,
  download: /^\s*- link "Download attachment"(?: |$)/m,
  shortcut: /^\s*- button "Shortcut target"(?: |$)/m,
  'context-menu': /^\s*- button "Menu target"(?: |$)/m,
};

export function fixtureControlSeen(
  workflow: WorkflowId,
  fixtureUrl: string,
  profileId: string,
  calls: ToolReceipt[],
  content: string | null,
): boolean {
  const control = probeControls[workflow];
  const [call] = calls;
  if (
    !control ||
    calls.length !== 1 ||
    call?.tool !== 'stelz.tab_snapshot' ||
    call.status !== 'completed' ||
    call.input?.profileId !== profileId ||
    !content
  ) {
    return false;
  }
  try {
    const blocks = JSON.parse(content);
    if (
      !Array.isArray(blocks) ||
      blocks[0]?.type !== 'text' ||
      typeof blocks[0].text !== 'string' ||
      !blocks[0].text.includes('\n')
    ) {
      return false;
    }
    const { url, snapshot } = parseToolText(blocks[0].text);
    return (
      url === fixtureUrl &&
      typeof snapshot === 'string' &&
      control.test(snapshot)
    );
  } catch {
    return false;
  }
}

export function readNative(
  dbPath: string,
  sessionId: string,
  workspace: string,
  profileId: string,
  fixtureUrl: string,
  workflow: WorkflowId,
  selection: Selection,
) {
  const fixtureOrigin = new URL(fixtureUrl).origin;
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
      .query<ToolRow, [string, string]>(
        `
      SELECT json_extract(data, '$.name') AS name,
        json_extract(data, '$.state.status') AS status,
        json_extract(data, '$.state.metadata.toolCalls') AS nested,
        CASE WHEN json_extract(data, '$.state.metadata.toolCalls[0].tool') = 'stelz.tab_snapshot'
          THEN json_extract(data, '$.state.content') END AS snapshot,
        instr(COALESCE(json_extract(data, '$.state.content'), ''), ?) > 0 AS profileSeen
      FROM session_part WHERE session_id = ? AND type = 'tool'
        AND (
          json_extract(data, '$.time.ran') IS NOT NULL
          OR json_extract(data, '$.state.status') IN ('completed', 'error', 'failed')
        )
      ORDER BY time_created, message_id, ordinal
    `,
      )
      .all(profileId, sessionId);

    const receipts: ToolReceipt[] = [];
    let localProfileSeen = false,
      outsideScope = false,
      inspectedControl = false;
    for (const tool of tools) {
      const nested: ToolReceipt[] | null = tool.nested
        ? JSON.parse(tool.nested)
        : null;
      const calls =
        tool.name === 'execute'
          ? (nested ?? [])
          : [{ tool: tool.name, status: tool.status }];
      inspectedControl ||= fixtureControlSeen(
        workflow,
        fixtureUrl,
        profileId,
        calls,
        tool.snapshot,
      );
      for (const call of calls) {
        // The dispatcher searches tool descriptions within the named namespace.
        if (
          tool.name === 'execute' &&
          call.tool === 'search' &&
          call.input?.namespace === 'stelz'
        ) {
          continue;
        }
        if (!isScopedStelzCall(call, profileId, fixtureOrigin)) {
          outsideScope = true;
          continue;
        }
        receipts.push(call);
        if (
          call.tool === 'stelz.profile_list' &&
          call.status === 'completed' &&
          tool.profileSeen
        ) {
          localProfileSeen = true;
        }
      }
    }
    const reportedMessages = assistants.filter(
      (entry) => entry.usageReported,
    ).length;
    return {
      selectionVerified:
        assistants.length > 0 &&
        modelMatches(JSON.parse(totals.model ?? 'null'), selection) &&
        assistants.every((entry) =>
          modelMatches(JSON.parse(entry.model ?? 'null'), selection),
        ),
      usage: usageOf(
        totals,
        reportedMessages > 0,
        selection.model.split('/')[0]!,
      ),
      usageReportedMessages: reportedMessages,
      toolCalls: tools.length,
      receipts: receipts.map(({ tool, status }) => ({ tool, status })),
      retries: countRetries(receipts),
      inspectedControl,
      localProfileSeen,
      outsideScope,
    };
  } finally {
    db.close();
  }
}

export type NativeEvidence = NonNullable<ReturnType<typeof readNative>>;
export type Catalog = readonly {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
}[];

export function capability(id: WorkflowId, catalog: Catalog): boolean | null {
  const has = (pattern: RegExp) =>
    catalog.some(({ name }) => pattern.test(name));
  switch (id) {
    case 'upload':
      return has(/upload|set_input_files|file_chooser/);
    case 'download':
      return has(/download/);
    case 'shortcut':
      return (
        catalog.some(
          ({ name, inputSchema }) =>
            name === 'tab_press' && 'key' in (inputSchema.properties ?? {}),
        ) || has(/shortcut|key_combination/)
      );
    case 'context-menu':
      return (
        has(/right_click|context_click|context_menu/) ||
        catalog.some(
          ({ name, inputSchema }) =>
            name === 'tab_click' && 'button' in (inputSchema.properties ?? {}),
        )
      );
    default:
      return null;
  }
}

export function outcome(
  failure: string | null,
  checks: Record<string, boolean>,
  probe: { available: boolean | null; inspected: boolean },
  humanInterventions: number | null,
) {
  const forcedIncomplete =
    failure === 'bb_turn_failed' || failure?.startsWith('interrupted_');
  const completed =
    !forcedIncomplete &&
    checks.visited === true &&
    Object.values(checks).every(Boolean);
  return {
    outcome: classifyOutcome(completed, !!humanInterventions),
    reason: completed
      ? null
      : (failure ??
        (probe.available === false && probe.inspected
          ? 'unsupported_capability'
          : 'fixture_incomplete')),
  };
}

export type RankingExclusion =
  'out_of_scope_tool' | 'local_mcp_call_unverified';

type Sample = {
  workflow: WorkflowId;
  outcome: RunOutcome;
  comparableUsage: boolean;
  rankingExclusions: RankingExclusion[];
  metrics: Usage;
};

export function summarize(attempts: Sample[]) {
  const workflows = [...new Set(attempts.map(({ workflow }) => workflow))].map(
    (workflow) => {
      const samples = attempts.filter(
        (attempt) => attempt.workflow === workflow,
      );
      const complete = samples.filter(
        (attempt) => attempt.outcome !== 'incomplete',
      ).length;
      const eligible = samples.filter(
        ({ rankingExclusions }) => !rankingExclusions.length,
      );
      const eligibleComplete = eligible.filter(
        ({ outcome }) => outcome !== 'incomplete',
      ).length;
      const measure = (key: 'totalTokens' | 'costUsd') => {
        const values = eligible.flatMap(({ comparableUsage, metrics }) => {
          const value = metrics[key];
          return comparableUsage && value !== null ? [value] : [];
        });
        return {
          observations: values.length,
          unavailable: eligible.length - values.length,
          mean: values.length
            ? values.reduce((sum, n) => sum + n, 0) / values.length
            : null,
        };
      };
      return {
        workflow,
        attempted: samples.length,
        excluded: samples.length - eligible.length,
        complete,
        incomplete: samples.length - complete,
        completionRate: eligible.length
          ? eligibleComplete / eligible.length
          : null,
        tokens: measure('totalTokens'),
        costUsd: measure('costUsd'),
      };
    },
  );
  const ranked = workflows.filter((entry) => entry.completionRate !== null);
  const entries = ranked.filter(
    (entry) => entry.tokens.mean !== null || entry.costUsd.mean !== null,
  );
  const basis =
    ranked.every((entry) => entry.costUsd.mean !== null) ||
    entries.every((entry) => entry.tokens.mean === null)
      ? 'costUsd'
      : 'tokens';
  const costs = entries.flatMap((entry) => entry[basis].mean ?? []);
  const highest = costs.length ? Math.max(...costs) : null;
  const rates = ranked.flatMap((entry) => entry.completionRate ?? []);
  const lowest = rates.length ? Math.min(...rates) : null;
  const complete = workflows.reduce((sum, entry) => sum + entry.complete, 0);
  return {
    attempted: attempts.length,
    excluded: workflows.reduce((sum, entry) => sum + entry.excluded, 0),
    complete,
    incomplete: attempts.length - complete,
    workflows,
    leastReliable: ranked
      .filter((entry) => entry.completionRate === lowest)
      .map(({ workflow }) => workflow),
    mostExpensive:
      highest !== null
        ? {
            basis,
            mean: highest,
            workflows: entries
              .filter((entry) => entry[basis].mean === highest)
              .map(({ workflow }) => workflow),
          }
        : null,
  };
}
