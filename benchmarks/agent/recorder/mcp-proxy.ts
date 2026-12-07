// Forward local MCP stdio unchanged. In public runs, restrict tools and release control.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, createWriteStream } from 'node:fs';
import { constants } from 'node:os';
import { finished } from 'node:stream/promises';

import type { TrajectoryStep } from '#benchmarks/agent/runners/contracts.ts';
import type { NealEvent, NealTarget } from '#benchmarks/agent/tasks/neal.ts';
import { parseToolText } from '#tests/helpers/mcp-client.ts';

import { redactArguments, sensitiveStrings } from './redactions.ts';

type Message = {
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown; arguments?: unknown; requestId?: unknown };
  result?: {
    isError?: unknown;
    content?: { type?: string; text?: string }[];
    tools?: { name: string }[];
    instructions?: string;
  };
  error?: unknown;
};
type Id = NonNullable<Message['id']>;
type Call = {
  tool: string;
  arguments: Record<string, unknown>;
  began: number;
};

function observeLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: Buffer) => void,
) {
  let rest: Buffer = Buffer.alloc(0);
  stream.on('data', (chunk: Buffer) => {
    const buffer = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let start = 0;
    for (
      let end = buffer.indexOf(10);
      end !== -1;
      end = buffer.indexOf(10, start)
    ) {
      const last = buffer[end - 1] === 13 ? end - 1 : end;
      onLine(buffer.subarray(start, last));
      start = end + 1;
    }
    rest = buffer.subarray(start);
  });
  stream.once('end', () => {
    if (rest.length) {
      onLine(rest);
    }
  });
}

function parse(line: Buffer | string): Message | null {
  try {
    const value: unknown = JSON.parse(line.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

function toolData(message: Message, parseText = JSON.parse) {
  const block = message.result?.content?.[0];
  if (
    !('error' in message) &&
    !message.result?.isError &&
    block?.type === 'text'
  ) {
    try {
      return parseText(block.text ?? '');
    } catch {
      // No tool acknowledgement.
    }
  }
}

export const recorderCommand = (
  prefix: string,
  command: string[],
  site?: string,
  target?: NealTarget,
) => [
  process.execPath,
  '--no-env-file',
  import.meta.path,
  prefix,
  ...(site ? [`--public-site=${site}`] : []),
  ...(target ? [target.profileId, target.tabId] : []),
  '--',
  ...command,
];

export const recordingPath = (prefix: string) => prefix + '.jsonl';
export const recorderPidsPath = (prefix: string) => prefix + '.pids';

async function main([prefix, ...command]: string[]) {
  const publicFlag = '--public-site=';
  const siteId = command[0]?.startsWith(publicFlag)
    ? command.shift()!.slice(publicFlag.length)
    : null;
  const candidate = siteId
    ? await import('#benchmarks/agent/tasks/neal.ts')
    : null;
  const open = candidate && candidate.neal.id === siteId ? candidate : null;
  const nealTarget = open
    ? { profileId: command.shift()!, tabId: command.shift()! }
    : undefined;
  const [separator, executable, ...args] = command;
  if (
    !prefix ||
    separator !== '--' ||
    !executable ||
    (nealTarget && (!nealTarget.profileId || !nealTarget.tabId))
  ) {
    throw Error(
      'Usage: mcp-proxy.ts <prefix> [--public-site=ID] -- <command...>',
    );
  }
  const publicSite = siteId
    ? await import('#benchmarks/agent/tasks/public-sites.ts')
    : null;
  const inScope = open
    ? open.nealScope(nealTarget!)
    : publicSite?.publicScope(siteId!);
  const permitted = open?.nealTools ?? publicSite?.publicAgentTools;
  const trajectory = recordingPath(prefix);
  const requests = new Map<Id, Call | null>();
  const secrets = new Set<string>();
  let trajectoryFailed = false;
  let leftPage = false;
  let acquired:
    | {
        id: Id;
        profileId: string;
        pending: boolean;
        handle?: string;
        cancelled?: boolean;
      }
    | undefined;
  let guard: { id: string; action?: Message & { id: Id } } | undefined;
  let navigated = false;
  let humanHandoff = false;
  let releaseId: string | undefined;
  let released = false;
  let shutdown: ReturnType<typeof setTimeout> | undefined;
  function mark(type: NealEvent['type'], level?: number) {
    if (!open) {
      return;
    }
    try {
      appendFileSync(
        prefix + '.progress.jsonl',
        JSON.stringify({
          type,
          at: open.nealNow(),
          ...(level === undefined ? {} : { level }),
        }) + '\n',
        { mode: 0o600 },
      );
    } catch {
      trajectoryFailed = true;
    }
  }

  function observeNeal(
    data:
      { url?: unknown; snapshot?: unknown; truncated?: unknown } | undefined,
  ) {
    if (!open) {
      return;
    }
    if (
      typeof data?.url === 'string' &&
      !open.onNealOrigin(data.url) &&
      !leftPage
    ) {
      leftPage = true;
      mark('left-page');
    }
    const nodes = open.nealObservation(data);
    const level = nodes ? open.nealLevel(nodes) : null;
    if (level !== null) {
      mark('level', level);
    }
    return nodes;
  }
  function remember(...values: unknown[]) {
    if (publicSite) {
      return;
    }
    for (const value of values) {
      for (const secret of sensitiveStrings(value)) {
        secrets.add(secret);
      }
    }
  }

  function redactText(text: string) {
    for (const secret of [...secrets].sort(
      (left, right) => right.length - left.length,
    )) {
      text = text.replaceAll(secret, '[redacted]');
    }
    return text;
  }

  function fromClient(message: Message | null) {
    if (publicSite && message?.id != null && message.method !== undefined) {
      if (requests.has(message.id)) {
        return false;
      }
      requests.set(message.id, null);
    }
    if (
      message?.id == null ||
      message.method !== 'tools/call' ||
      typeof message.params?.name !== 'string'
    ) {
      return true;
    }
    const value = message.params.arguments;
    remember(value);
    const args =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const name = message.params.name;
    const actsOnPage =
      name === 'tab_click' ||
      name === 'tab_scroll' ||
      (open &&
        name.startsWith('tab_') &&
        name !== 'tab_navigate' &&
        name !== 'tab_snapshot');
    mark('call');
    const allowed =
      !inScope ||
      (!guard &&
        !leftPage &&
        (!open || ![...requests.values()].some(Boolean)) &&
        (name !== 'profile_acquire' ||
          (typeof args.profileId === 'string' &&
            (!acquired ||
              (!acquired.pending && acquired.profileId === args.profileId)))) &&
        (!name.startsWith('tab_') || name === 'tab_navigate' || navigated) &&
        inScope(name, args));
    requests.set(message.id, {
      tool:
        publicSite && !permitted?.includes(name)
          ? publicSite.publicOutOfScopeTool
          : name,
      arguments: publicSite ? {} : args,
      began: performance.now(),
    });
    if (!allowed) {
      rejectCall(message.id, 'Call is outside the declared task.');
      return false;
    }
    if (publicSite && name === 'profile_acquire') {
      acquired = {
        id: message.id,
        profileId: args.profileId as string,
        pending: true,
        handle: acquired?.handle,
      };
    }
    if (publicSite && actsOnPage) {
      const { profileId, controlHandle, tabId } = args;
      guard = {
        id: sendTool('tab_snapshot', {
          profileId,
          controlHandle,
          tabId,
          collapse: false,
          maxChars: 80_000,
        }),
        action: { ...message, id: message.id },
      };
      return false;
    }
    return true;
  }

  function fromServer(message: Message | null) {
    if (
      message?.id == null ||
      message.method ||
      !('result' in message || 'error' in message)
    ) {
      return;
    }
    const call = requests.get(message.id);
    requests.delete(message.id);
    if (!call) {
      return;
    }
    let success = !('error' in message || message.result?.isError);
    if (publicSite && success && call.tool === 'tab_navigate') {
      const data = toolData(message);
      navigated =
        data?.ok === true &&
        (open
          ? open.onNealOrigin(data.url)
          : publicSite.reachedPublicPage(siteId!, data.url));
      if (open && navigated) {
        mark('navigation');
      }
      success = navigated;
    }
    const durationMs = Math.round(performance.now() - call.began);
    const blocks = message.result?.content;
    const content = Array.isArray(blocks) ? blocks : [];
    const wait = publicSite && call.tool === 'tab_wait' && toolData(message);
    if (content[0] && wait && Object.hasOwn(wait, 'matched')) {
      delete wait.matched;
      content[0].text = JSON.stringify(wait);
    }
    const texts = content.flatMap((block) =>
      block?.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    );
    remember(message.result, message.error, ...texts.map(parse));
    try {
      const step: TrajectoryStep = {
        tool: redactText(call.tool),
        arguments: redactArguments(call.arguments, redactText),
        status: success ? 'success' : 'error',
        durationMs,
        observationBytes: texts.reduce(
          (total, text) => total + Buffer.byteLength(text),
          0,
        ),
        observationImages: content.filter((block) => block?.type === 'image')
          .length,
      };
      appendFileSync(trajectory, JSON.stringify(step) + '\n', { mode: 0o600 });
    } catch {
      if (!trajectoryFailed) {
        process.stderr.write('Benchmark recorder trajectory write failed.\n');
        trajectoryFailed = true;
      }
    }
  }

  const pidFile = recorderPidsPath(prefix);
  appendFileSync(pidFile, process.pid + '\n', { mode: 0o600 });
  const server = spawn(executable!, args, {
    stdio: ['pipe', 'pipe', publicSite ? 'ignore' : 'inherit'],
  });
  if (server.pid) {
    appendFileSync(pidFile, server.pid + '\n', { mode: 0o600 });
  }
  server.stdin.on('error', () => {
    /* The server can close its input first. */
  });
  // Own fd 1 so EOF reaches the client while the server can still read stdin.
  const output = createWriteStream('', { fd: 1 });
  const outputClosed = finished(output).catch(() => {
    server.stdout.resume();
    if (publicSite) {
      closePublic();
    }
  });
  const send = (message: object) =>
    server.stdin.write(JSON.stringify(message) + '\n');
  function sendTool(name: string, args: Record<string, unknown>) {
    const id = crypto.randomUUID();
    send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    return id;
  }
  function sendRelease() {
    // The server may suppress a cancelled reply. Release with the cached handle.
    if (
      !shutdown ||
      releaseId ||
      (acquired?.pending && !(acquired.cancelled && acquired.handle))
    ) {
      return;
    }
    if (!acquired?.handle) {
      server.stdin.end();
      return;
    }
    releaseId = sendTool('profile_release', {
      profileId: acquired.profileId,
      controlHandle: acquired.handle,
    });
  }
  function closePublic() {
    if (!shutdown) {
      process.stdin.pause();
      shutdown = setTimeout(() => server.kill('SIGKILL'), 2_500);
      sendRelease();
    }
  }
  const write = (message: object) =>
    output.write(JSON.stringify(message) + '\n');
  function rejectCall(id: Id, message: string) {
    const call = requests.get(id);
    if (call && publicSite) {
      call.tool = publicSite.publicOutOfScopeTool;
    }
    const error = { jsonrpc: '2.0', id, error: { code: -32602, message } };
    fromServer(error);
    write(error);
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, publicSite ? closePublic : () => server.kill(signal));
  }
  try {
    const closed = once(server, 'close');
    if (publicSite) {
      observeLines(process.stdin, (line) => {
        const message = parse(line);
        if (!message || shutdown) {
          return;
        }
        if (message.method === 'notifications/cancelled') {
          const requestId = message.params?.requestId;
          if (guard?.action && requestId === guard.action.id) {
            requests.delete(guard.action.id);
            guard.action = undefined;
            return;
          }
          if (acquired?.pending && requestId === acquired.id) {
            acquired.cancelled = true;
          }
        }
        if (fromClient(message)) {
          server.stdin.write(line.toString('utf8') + '\n');
        }
      });
      observeLines(server.stdout, (line) => {
        const message = parse(line);
        if (!message) {
          return;
        }
        if (releaseId && message.id === releaseId && !message.method) {
          released = toolData(message)?.released === true;
          server.stdin.end();
          return;
        }
        if (guard && message.id === guard.id && !message.method) {
          const { action } = guard;
          guard = undefined;
          if (
            action &&
            !shutdown &&
            !process.stdin.readableEnded &&
            !output.destroyed
          ) {
            const data = toolData(message, parseToolText);
            if (
              open
                ? observeNeal(data)
                : publicSite.clearPublicSnapshot(siteId!, data, humanHandoff)
            ) {
              send(action);
            } else {
              rejectCall(action.id, 'The pre-action page check failed.');
            }
          }
          return;
        }
        if (
          acquired?.pending &&
          message.id === acquired.id &&
          !message.method &&
          ('result' in message || 'error' in message)
        ) {
          acquired.pending = false;
          const data = toolData(message);
          // The acquire result carries the profile's humanHandoff switch.
          humanHandoff = data?.humanHandoff === true;
          const handle = data?.controlHandle;
          if (typeof handle === 'string' && handle) {
            acquired.handle = handle;
          }
          sendRelease();
        }
        const tracked = message.id == null ? null : requests.get(message.id);
        if (open && tracked?.tool.startsWith('tab_')) {
          const data = toolData(message, parseToolText);
          if (
            tracked.tool !== 'tab_navigate' ||
            !open.onNealOrigin(data?.url)
          ) {
            observeNeal(data?.observation ?? data);
          }
          if (leftPage) {
            rejectCall(message.id!, 'The tab left the game origin.');
            return;
          }
        }
        fromServer(message);
        if (Array.isArray(message.result?.tools)) {
          message.result.tools = message.result.tools.filter(({ name }) =>
            permitted?.includes(name),
          );
        }
        if (typeof message.result?.instructions === 'string') {
          message.result.instructions =
            'Use the profile, tab, and goal in the benchmark prompt. The recorder releases control.';
        }
        if (!output.writableEnded) {
          write(message);
        }
      });
      server.stdout.once('end', () => output.end());
      process.stdin.once('end', closePublic);
    } else {
      // The pipes forward bytes independently of the observers' line boundaries.
      observeLines(process.stdin, (line) => fromClient(parse(line)));
      observeLines(server.stdout, (line) => fromServer(parse(line)));
      process.stdin.once('end', () => server.stdin.end());
      server.stdout.once('end', () => output.end());
      process.stdin.pipe(server.stdin, { end: false });
      server.stdout.pipe(output, { end: false });
    }
    const [code, signal] = (await closed) as [
      number | null,
      NodeJS.Signals | null,
    ];
    await outputClosed;
    return (
      code ||
      (signal ? 128 + constants.signals[signal] : 0) ||
      (trajectoryFailed || (acquired?.handle && !released) ? 1 : 0)
    );
  } finally {
    clearTimeout(shutdown);
    process.stdin.unpipe(server.stdin);
    process.stdin.pause();
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
