import { realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

type CommandOptions = {
  input?: string;
  timeout?: number;
  signal?: AbortSignal;
};

export function bbClient(
  run: (args: string[], config?: CommandOptions) => Promise<string>,
) {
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

export function threadEvents(bb: BbClient) {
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
  function completedTurns() {
    return events.filter(
      ({ type, data }) =>
        type === 'turn/completed' && data.status === 'completed',
    ).length;
  }
  return {
    events: events as readonly Event[],
    get turnFailed() {
      return turnFailed;
    },
    get sessionId() {
      return sessionId;
    },
    completedTurns,
    collect,
    async wait(
      id: string,
      count: number,
      deadline: number,
      signal: AbortSignal,
    ) {
      while (Date.now() < deadline) {
        try {
          await collect(id, {
            signal,
            timeout: Math.max(1, Math.min(15_000, deadline - Date.now())),
          });
        } catch (error) {
          signal.throwIfAborted();
          if (Date.now() >= deadline) {
            break;
          }
          throw error;
        }
        if (turnFailed) {
          return 'bb_turn_failed';
        }
        if (completedTurns() >= count) {
          return null;
        }
        await sleep(
          Math.min(1000, Math.max(0, deadline - Date.now())),
          undefined,
          {
            signal,
          },
        );
      }
      return 'timeout';
    },
  };
}

export type ThreadOwner = {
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

export async function ownsThread(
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

export async function recoverOwnedThread(bb: BbClient, owner: ThreadOwner) {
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

export async function stopAndWaitForThread(bb: BbClient, id: string) {
  await bb(['thread', 'stop', id], { timeout: 15_000 });
  await bb(['thread', 'wait', id, '--timeout', '15s'], { timeout: 18_000 });
}
