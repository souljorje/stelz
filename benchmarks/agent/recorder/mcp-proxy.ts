// Forward local MCP stdio unchanged. In public runs, restrict tools and release control.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { nealLevel } from '#benchmarks/agent/evaluators/open-public.ts';
import {
  monotonicMs,
  type OpenEvent,
} from '#benchmarks/agent/open-progress.ts';
import type { TrajectoryStep } from '#benchmarks/agent/runners/contracts.ts';
import {
  isOpenPublic,
  onTaskOrigin,
  openAgentTools,
} from '#benchmarks/agent/tasks/open-public.ts';
import { parseAria } from '#src/browser/aria.ts';
import { deadline } from '#src/browser/catalog.ts';
import { CONTROL_REPLY_MS, replyTimeout } from '#src/browser/deadlines.ts';
import { parseToolText } from '#tests/helpers/mcp-client.ts';

import {
  fingerprintIndex,
  fingerprints,
  redactArguments,
} from './redactions.ts';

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
  error?: { code: number; message: string; data?: unknown };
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

function parse<T = Message>(line?: Buffer | string): T | null {
  try {
    const value: unknown = JSON.parse(line?.toString('utf8') ?? '');
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as T)
      : null;
  } catch {
    return null;
  }
}

const isToolError = (message: Message) =>
  'error' in message || !!message.result?.isError;

function redactErrorUrls(text: string) {
  return text.replace(/\bhttps?:\/\/[^\s"'`<>\\]+/gi, (match) => {
    if (onTaskOrigin(match.replace(/[),;!?\]}]+$/, ''))) {
      return match;
    }
    const punctuation = match.match(/[),.;!?\]}]+$/)?.[0] ?? '';
    return '[off-origin URL]' + punctuation;
  });
}

function toolData(message: Message, parseText = JSON.parse) {
  const block = message.result?.content?.[0];
  if (!isToolError(message) && block?.type === 'text') {
    try {
      return parseText(block.text ?? '');
    } catch {
      // No tool acknowledgement.
    }
  }
}

export const recordingPaths = (prefix: string) => ({
  trajectory: prefix + '.jsonl',
  closeRequest: prefix + '.close',
  status: prefix + '.status',
  hashes: join(dirname(prefix), 'recording.hashes'),
});

export const journalIdentity = ({ dev, ino }: BigIntStats) => `${dev}:${ino}`;

const closeMarginMs = 2_500;
const maxOpenDrainMs =
  replyTimeout(deadline('tab_type', {})) + CONTROL_REPLY_MS + 2 * closeMarginMs;

export function readReceipts(status: string, journalId: string | undefined) {
  const [flags = '', ...marks] = readFileSync(status, 'utf8')
    .trimEnd()
    .split('\n');
  const count = (mark: string) =>
    marks.filter((entry) => entry === mark).length;
  const starts = count('+');
  const ends = count(`-${journalId}`);
  return { flags, count, total: marks.length, starts, ends };
}

export async function drainOpenRecorder(
  { closeRequest, status }: ReturnType<typeof recordingPaths>,
  journalId: string,
) {
  // Request release before the harness can close the MCP pipes or kill the proxy.
  writeFileSync(closeRequest, '', { mode: 0o600 });
  const until = performance.now() + maxOpenDrainMs;
  while (performance.now() < until) {
    const { starts, ends } = readReceipts(status, journalId);
    if (starts === ends) {
      return;
    }
    await sleep(100);
  }
}

async function main([prefix, ...command]: string[]) {
  const publicFlag = '--public-site=';
  const siteId = command[0]?.startsWith(publicFlag)
    ? command.shift()!.slice(publicFlag.length)
    : null;
  const open = siteId !== null && isOpenPublic(siteId);
  const target = open
    ? {
        profileId: command.shift()?.match(/^--public-profile=(.+)$/)?.[1] ?? '',
        tabId: command.shift()?.match(/^--public-tab=(.+)$/)?.[1] ?? '',
      }
    : undefined;
  const [separator, executable, ...args] = command;
  if (
    !prefix ||
    separator !== '--' ||
    !executable ||
    (target && (!target.profileId || !target.tabId))
  ) {
    throw Error(
      'Usage: mcp-proxy.ts <prefix> [--public-site=ID] -- <command...>',
    );
  }
  const publicSite = siteId
    ? await import('#benchmarks/agent/tasks/public-sites.ts')
    : null;
  const inScope = publicSite?.publicScope(siteId!, target);
  const agentTools = open ? openAgentTools : publicSite?.publicAgentTools;
  const { trajectory, closeRequest, status, hashes } = recordingPaths(prefix);
  const requests = new Map<Id, Call | null>();
  const failures = new Set<number>();
  let journal: number | undefined;
  let index = fingerprintIndex();
  let outsideScope = false;
  let acquired:
    | {
        id: Id;
        profileId: string;
        pending: boolean;
        handle?: string;
        cancelled?: boolean;
      }
    | undefined;
  let guard:
    | {
        request: Message & { id: Id };
        name: string;
        args: Record<string, unknown>;
        snapshotId?: Id;
        reply?: Message;
      }
    | undefined;
  let blocked = false;
  let navigated = false;
  let releaseId: string | undefined;
  let released = false;
  let shutdown: ReturnType<typeof setTimeout> | undefined;
  function receipt(mark: string) {
    const fd = openSync(status, fsConstants.O_WRONLY | fsConstants.O_APPEND);
    try {
      writeFileSync(fd, mark + '\n');
    } finally {
      closeSync(fd);
    }
  }
  // Record each start before forwarding bytes. A missing end leaves redaction unverified.
  receipt('+');
  function writeFailed(kind: 'trajectory' | 'redaction') {
    const offset = kind === 'trajectory' ? 0 : 1;
    if (failures.has(offset)) {
      return;
    }
    failures.add(offset);
    process.stderr.write(`Benchmark recorder ${kind} write failed.\n`);
    try {
      const fd = openSync(status, 'r+');
      try {
        writeSync(fd, '1', offset, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      process.stderr.write('Benchmark recorder could not update its status.\n');
    }
  }
  function appendRecording(entry: OpenEvent | TrajectoryStep) {
    try {
      appendFileSync(trajectory, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch {
      writeFailed('trajectory');
    }
  }
  try {
    journal = openSync(hashes, fsConstants.O_RDWR | fsConstants.O_APPEND);
    if (!publicSite) {
      index = fingerprintIndex(readFileSync(journal, 'utf8').split('\n'));
    }
  } catch {
    writeFailed('redaction');
  }
  function remember(values: unknown[]) {
    if (publicSite || journal === undefined || failures.has(1)) {
      return;
    }
    try {
      const fresh = values
        .flatMap((value) => fingerprints(value))
        .filter(index.add);
      if (fresh.length) {
        writeFileSync(journal, fresh.join('\n') + '\n');
      }
    } catch {
      writeFailed('redaction');
    }
  }

  function fromClient(message: Message | null) {
    if (publicSite && message?.id != null && message.method !== undefined) {
      if (requests.has(message.id) || message.id === guard?.request.id) {
        return false;
      }
      requests.set(message.id, null);
    }
    if (message?.method !== 'tools/call') {
      return true;
    }
    if (message.id == null || typeof message.params?.name !== 'string') {
      return !open;
    }
    const value = message.params.arguments;
    remember([value]);
    const args =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const name = message.params.name;
    const actsOnPage = name === 'tab_click' || name === 'tab_scroll';
    if (open) {
      appendRecording({ type: 'call' });
    }
    const allowed =
      !inScope ||
      (!guard &&
        !blocked &&
        (name === 'profile_acquire'
          ? typeof args.profileId === 'string' &&
            (!acquired ||
              (!acquired.pending && acquired.profileId === args.profileId))
          : !open ||
            (!!acquired?.handle && args.controlHandle === acquired.handle)) &&
        inScope(name, args, navigated));
    requests.set(message.id, {
      tool:
        publicSite && !agentTools!.includes(name)
          ? publicSite.publicOutOfScopeTool
          : name,
      arguments: publicSite ? {} : args,
      began: performance.now(),
    });
    if (!allowed) {
      rejectCall(message.id, 'Call is outside the declared task.', !blocked);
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
    if (publicSite && (actsOnPage || (open && name.startsWith('tab_')))) {
      guard = { request: { ...message, id: message.id }, name, args };
      if (open && (name === 'tab_navigate' || name === 'tab_snapshot')) {
        send(message);
      } else {
        guard.snapshotId = guardSnapshot(args);
      }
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
    const success = !isToolError(message);
    if (publicSite && !open && success && call.tool === 'tab_navigate') {
      const data = toolData(message);
      navigated =
        data?.ok === true && publicSite.reachedPublicPage(siteId!, data.url);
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
    const counts = {
      observationBytes: texts.reduce(
        (total, text) => total + Buffer.byteLength(text),
        0,
      ),
      observationImages: content.filter((block) => block?.type === 'image')
        .length,
    };
    if (open) {
      return { type: 'reply', ...counts } as const;
    }
    remember([message.result, message.error, ...texts.map(parse)]);
    try {
      if (navigated && success && call.tool === 'tab_navigate') {
        receipt('v');
      }
      const { redactText } = index;
      const safe = !failures.has(1);
      const step: TrajectoryStep = {
        tool: safe ? redactText(call.tool) : '[redacted]',
        arguments: safe ? redactArguments(call.arguments, redactText) : {},
        status: success ? 'success' : 'error',
        durationMs,
        ...counts,
      };
      appendRecording(step);
    } catch {
      writeFailed('trajectory');
    }
  }

  const server = spawn(executable!, args, {
    stdio: ['pipe', 'pipe', publicSite ? 'ignore' : 'inherit'],
  });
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
  function guardSnapshot({
    profileId,
    controlHandle,
    tabId,
  }: Record<string, unknown>) {
    return sendTool('tab_snapshot', {
      profileId,
      controlHandle,
      tabId,
      collapse: false,
      maxChars: 80_000,
    });
  }
  function receiveGuard(message: Message) {
    const call = guard;
    if (
      !call ||
      message.method ||
      message.id !== (call.snapshotId ?? call.request.id)
    ) {
      return false;
    }
    guard = undefined;
    const { id } = call.request;
    const live = !shutdown && requests.has(id);
    const data = toolData(message, parseToolText);
    if (!open) {
      if (live && !process.stdin.readableEnded && !output.destroyed) {
        if (publicSite!.clearPublicSnapshot(siteId!, data)) {
          send(call.request);
        } else {
          rejectCall(id, 'The pre-action page check failed.');
        }
      }
      return true;
    }
    const failed = isToolError(message);
    const privateCheck = call.snapshotId !== undefined;
    const snapshot = privateCheck || call.name === 'tab_snapshot';
    const navigation = call.name === 'tab_navigate';
    const observation = snapshot
      ? data
      : toolData(message, (text: string) =>
          parseToolText(parseToolText(text).snapshot),
        );
    const offOrigin = (url: unknown) =>
      typeof url === 'string' && !onTaskOrigin(url);
    if (!blocked && (offOrigin(data?.url) || offOrigin(observation?.url))) {
      blocked = true;
      appendRecording({ type: 'blocked' });
    }
    const missingOrigin = (snapshot || navigation) && !onTaskOrigin(data?.url);
    const unverified = privateCheck
      ? failed || missingOrigin
      : !failed && (missingOrigin || (navigation && data?.ok !== true));
    if (blocked || unverified) {
      if (live) {
        rejectCall(
          id,
          blocked
            ? 'The tab left the task origin. Stop.'
            : 'The task origin could not be verified.',
          false,
        );
      }
      return true;
    }
    const at = monotonicMs();
    if (call.reply && navigation) {
      navigated = true;
      receipt('v');
      appendRecording({ type: 'navigation', at });
    }
    if (
      !failed &&
      typeof observation?.url === 'string' &&
      observation.truncated === false &&
      typeof observation.snapshot === 'string'
    ) {
      const diff = !snapshot || (!call.snapshotId && call.args.diff === true);
      const text =
        diff && !observation.baseline
          ? (observation.snapshot.match(/(?<=^\+).+/gm)?.join('\n') ?? '')
          : observation.snapshot;
      const level = nealLevel(parseAria(text));
      if (level !== null) {
        appendRecording({ type: 'level', level, at });
      }
    }
    if (!live) {
      return true;
    }
    if (!snapshot && !(failed && navigation)) {
      call.reply = message;
      call.snapshotId = guardSnapshot(call.args);
      guard = call;
    } else if (call.snapshotId && !call.reply) {
      call.snapshotId = undefined;
      guard = call;
      send(call.request);
    } else {
      write(call.reply ?? message);
    }
    return true;
  }
  function sendRelease() {
    // The server may suppress a cancelled reply. Release with the cached handle.
    if (
      !shutdown ||
      releaseId ||
      (open && guard) ||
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
    if (shutdown) {
      return;
    }
    process.stdin.pause();
    let budget = closeMarginMs;
    if (open) {
      budget += CONTROL_REPLY_MS;
      if (guard) {
        const tool = guard.snapshotId ? 'tab_snapshot' : guard.name;
        budget += replyTimeout(deadline(tool, guard.args));
      } else if (acquired?.pending) {
        budget += CONTROL_REPLY_MS;
      }
    }
    shutdown = setTimeout(() => server.kill('SIGKILL'), budget);
    sendRelease();
  }
  function checkCloseRequest() {
    if (open && !shutdown && existsSync(closeRequest)) {
      closePublic();
    }
  }
  const closePoll = open ? setInterval(checkCloseRequest, 100) : undefined;
  function write(message: Message) {
    const { id } = message;
    if (
      open &&
      id != null &&
      !message.method &&
      (!requests.has(id) || (shutdown && requests.get(id)))
    ) {
      return;
    }
    if (open && isToolError(message)) {
      for (const block of message.result?.content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          block.text = redactErrorUrls(block.text);
        }
      }
      if (message.error) {
        message.error = JSON.parse(
          JSON.stringify(message.error, (_key, value: unknown) =>
            typeof value === 'string' ? redactErrorUrls(value) : value,
          ),
        );
      }
    }
    const event = fromServer(message);
    if (!output.writableEnded) {
      output.write(
        JSON.stringify(message) + '\n',
        event &&
          ((error) => {
            if (!error) {
              appendRecording(event);
            }
          }),
      );
    }
  }
  function rejectCall(id: Id, message: string, outOfScope = true) {
    if (outOfScope && !outsideScope) {
      outsideScope = true;
      try {
        receipt('!');
      } catch {
        writeFailed('trajectory');
      }
    }
    const error = { jsonrpc: '2.0', id, error: { code: -32602, message } };
    write(error);
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, publicSite ? closePublic : () => server.kill(signal));
  }
  try {
    const closed = once(server, 'close');
    if (publicSite) {
      observeLines(process.stdin, (line) => {
        checkCloseRequest();
        const message = parse(line);
        if (!message || shutdown) {
          return;
        }
        if (message.method === 'notifications/cancelled') {
          const requestId = message.params?.requestId;
          if (guard && requestId === guard.request.id) {
            requests.delete(guard.request.id);
            // Keep the slot occupied until the in-flight reply arrives.
            return;
          }
          if (acquired?.pending && requestId === acquired.id) {
            acquired.cancelled = true;
            if (open) {
              requests.delete(acquired.id);
            }
          }
        }
        if (fromClient(message)) {
          server.stdin.write(line.toString('utf8') + '\n');
        }
      });
      observeLines(server.stdout, (line) => {
        checkCloseRequest();
        const message = parse(line);
        if (!message) {
          return;
        }
        if (releaseId && message.id === releaseId && !message.method) {
          released = toolData(message)?.released === true;
          server.stdin.end();
          return;
        }
        if (receiveGuard(message)) {
          sendRelease();
          return;
        }
        if (
          acquired?.pending &&
          message.id === acquired.id &&
          !message.method &&
          ('result' in message || 'error' in message)
        ) {
          acquired.pending = false;
          const handle = toolData(message)?.controlHandle;
          if (typeof handle === 'string' && handle) {
            acquired.handle = handle;
          }
          sendRelease();
        }
        if (Array.isArray(message.result?.tools)) {
          message.result.tools = message.result.tools.filter(({ name }) =>
            agentTools!.includes(name),
          );
        }
        if (typeof message.result?.instructions === 'string') {
          message.result.instructions =
            'Use the profile, tab, and steps in the benchmark prompt. The recorder releases control.';
        }
        write(message);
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
    if (journal !== undefined && !failures.has(1)) {
      try {
        const id = journalIdentity(fstatSync(journal, { bigint: true }));
        if (journalIdentity(statSync(hashes, { bigint: true })) !== id) {
          throw Error('Recorder journal changed');
        }
        if (acquired) {
          receipt(released ? 'r' : 'x');
        }
        receipt(`-${id}`);
      } catch {
        writeFailed('redaction');
      }
    }
    return (
      code || (signal ? 128 + constants.signals[signal] : failures.size ? 1 : 0)
    );
  } finally {
    clearInterval(closePoll);
    clearTimeout(shutdown);
    if (journal !== undefined) {
      closeSync(journal);
    }
    process.stdin.unpipe(server.stdin);
    process.stdin.pause();
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
