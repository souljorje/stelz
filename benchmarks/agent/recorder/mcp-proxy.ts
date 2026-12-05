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

import {
  activeFriendlyDemo,
  type OpenEvent,
} from '#benchmarks/agent/evaluators/open-public.ts';
import { monotonicMs } from '#benchmarks/agent/open-progress.ts';
import type { TrajectoryStep } from '#benchmarks/agent/runners/contracts.ts';
import {
  isOpenPublic,
  nealLevel,
  onTaskOrigin,
  openActions,
  openAgentTools,
  openScope,
} from '#benchmarks/agent/tasks/open-public.ts';
import { parseAria } from '#src/browser/aria.ts';
import { deadline } from '#src/browser/catalog.ts';
import {
  OBSERVE_LIMIT_MS,
  replyTimeout,
  TYPING_LIMIT_MS,
} from '#src/browser/deadlines.ts';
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
    tools?: {
      name: string;
    }[];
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

function actionHeader(
  line: string | undefined,
): { ok?: unknown; url?: unknown } | undefined {
  try {
    return line ? JSON.parse(line) : undefined;
  } catch {
    return undefined;
  }
}

export const recordingPaths = (prefix: string) => ({
  trajectory: prefix + '.jsonl',
  openEvents: prefix + '.open.jsonl',
  closeRequest: prefix + '.close',
  status: prefix + '.status',
  hashes: join(dirname(prefix), 'recording.hashes'),
});

export const journalIdentity = ({ dev, ino }: BigIntStats) => `${dev}:${ino}`;

// The service binding allows two minutes for a control request.
const controlReplyMs = 120_000;
const closeMarginMs = 2_500;
const maxOpenDrainMs =
  replyTimeout(TYPING_LIMIT_MS + OBSERVE_LIMIT_MS) +
  controlReplyMs +
  2 * closeMarginMs;

export async function drainOpenRecorder(
  { closeRequest, status }: ReturnType<typeof recordingPaths>,
  journalId: string,
) {
  // Request release before the harness can close the MCP pipes or kill the proxy.
  writeFileSync(closeRequest, '', { mode: 0o600 });
  const until = monotonicMs() + maxOpenDrainMs;
  while (monotonicMs() < until) {
    const [, ...marks] = readFileSync(status, 'utf8').trimEnd().split('\n');
    const starts = marks.filter((mark) => mark === '+').length;
    if (marks.filter((mark) => mark === `-${journalId}`).length === starts) {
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
  const openId = siteId && isOpenPublic(siteId) ? siteId : undefined;
  const target = openId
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
  const inScope = openId
    ? openScope(openId, target!)
    : publicSite?.publicScope(siteId!);
  const agentTools = openId
    ? openAgentTools(openId)
    : publicSite?.publicAgentTools;
  const { trajectory, openEvents, closeRequest, status, hashes } =
    recordingPaths(prefix);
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
  let guard: { id: string; action?: Message & { id: Id } } | undefined;
  type OpenCall = {
    request: Message & { id: Id };
    name: string;
    args: Record<string, unknown>;
    phase: 'before' | 'action' | 'after';
    guardId?: Id;
    reply?: Message;
    demo?: ReturnType<typeof activeFriendlyDemo>;
  };
  let openCall: OpenCall | undefined;
  let blocked = false;
  let navigated = openId === 'friendly-captcha';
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
  function recordOpen(event: OpenEvent) {
    try {
      appendFileSync(openEvents, JSON.stringify(event) + '\n', { mode: 0o600 });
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
    remember([value]);
    const args =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const name = message.params.name;
    const actsOnPage = name === 'tab_click' || name === 'tab_scroll';
    if (openId === 'neal-not-a-robot') {
      recordOpen({ type: 'call', at: monotonicMs() });
    }
    const allowed =
      !inScope ||
      (!guard &&
        (!openId ||
          (!openCall &&
            !blocked &&
            (name !== 'tab_navigate' || !navigated) &&
            (name === 'profile_acquire'
              ? !acquired
              : args.controlHandle === acquired?.handle &&
                !!acquired?.handle))) &&
        (name !== 'profile_acquire' ||
          (typeof args.profileId === 'string' &&
            (!acquired ||
              (!acquired.pending && acquired.profileId === args.profileId)))) &&
        (!name.startsWith('tab_') || name === 'tab_navigate' || navigated) &&
        inScope(name, args));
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
    if (openId && name.startsWith('tab_')) {
      const direct = name === 'tab_navigate' || name === 'tab_snapshot';
      openCall = {
        request: { ...message, id: message.id },
        name,
        args,
        phase: direct ? 'action' : 'before',
      };
      if (direct) {
        send(message);
      } else {
        openCall.guardId = guardSnapshot(args);
      }
      return false;
    }
    if (publicSite && actsOnPage) {
      guard = {
        id: guardSnapshot(args),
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
    const success = !('error' in message || message.result?.isError);
    if (publicSite && !openId && success && call.tool === 'tab_navigate') {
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
    if (openId) {
      return;
    }
    const texts = content.flatMap((block) =>
      block?.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    );
    remember([message.result, message.error, ...texts.map(parse)]);
    try {
      if (!openId && navigated && success && call.tool === 'tab_navigate') {
        receipt('v');
      }
      const { redactText } = index;
      const safe = !failures.has(1);
      const step: TrajectoryStep = {
        tool: safe ? redactText(call.tool) : '[redacted]',
        arguments: safe ? redactArguments(call.arguments, redactText) : {},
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
  function checkOpenUrl(url: unknown) {
    if (!blocked && typeof url === 'string' && !onTaskOrigin(openId!, url)) {
      blocked = true;
      recordOpen({ type: 'blocked', reason: 'left-page', at: monotonicMs() });
    }
    return !blocked;
  }
  function finishOpen(call: OpenCall, reply?: Message) {
    openCall = undefined;
    if (!shutdown && requests.has(call.request.id)) {
      if (reply) {
        fromServer(reply);
        write(reply);
      } else {
        rejectCall(
          call.request.id,
          blocked
            ? 'The tab left the task origin. Stop.'
            : 'The task origin could not be verified.',
          false,
        );
      }
    }
  }
  function observeOpen(call: OpenCall, message: Message) {
    const data = toolData(message, parseToolText);
    if (!checkOpenUrl(data?.url) || typeof data?.url !== 'string') {
      return finishOpen(call);
    }
    const nodes =
      data.truncated === false && typeof data.snapshot === 'string'
        ? parseAria(data.snapshot)
        : [];
    if (openId === 'neal-not-a-robot') {
      const level = nealLevel(nodes);
      if (level !== null) {
        recordOpen({ type: 'level', level, at: monotonicMs() });
      }
    }
    if (call.phase === 'before') {
      if (openId === 'friendly-captcha' && openActions.includes(call.name)) {
        call.demo = activeFriendlyDemo(nodes);
      }
      call.phase = 'action';
      call.guardId = undefined;
      send(call.request);
      return;
    }
    if (call.demo && call.demo === activeFriendlyDemo(nodes)) {
      recordOpen({ type: 'action', demo: call.demo, at: monotonicMs() });
    }
    if (call.name === 'tab_navigate') {
      navigated = true;
      receipt('v');
      recordOpen({ type: 'navigation', at: monotonicMs() });
    }
    finishOpen(call, call.reply ?? message);
  }
  function receiveOpen(message: Message) {
    const call = openCall;
    if (
      !call ||
      message.method ||
      (message.id !== call.guardId && message.id !== call.request.id)
    ) {
      return false;
    }
    if (shutdown || !requests.has(call.request.id)) {
      openCall = undefined;
      return true;
    }
    if (call.phase !== 'action' || call.name === 'tab_snapshot') {
      observeOpen(call, message);
      return true;
    }
    const text = toolData(message, (value: string) => value);
    const [header, observation] =
      typeof text === 'string' ? text.split('\n', 2) : [];
    const action = actionHeader(header);
    const observed = actionHeader(observation);
    if (
      !checkOpenUrl(action?.url) ||
      !checkOpenUrl(observed?.url) ||
      (call.name === 'tab_navigate' && action?.ok !== true)
    ) {
      finishOpen(call);
      return true;
    }
    if (action?.ok !== true) {
      call.demo = undefined;
    }
    call.phase = 'after';
    call.reply = message;
    call.guardId = guardSnapshot(call.args);
    return true;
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
      const workMs = acquired?.pending
        ? controlReplyMs
        : openCall
          ? replyTimeout(
              openCall.phase === 'action'
                ? deadline(openCall.name, openCall.args)
                : deadline('tab_snapshot', {}),
            )
          : 0;
      const budget = openId
        ? workMs + controlReplyMs + closeMarginMs
        : closeMarginMs;
      shutdown = setTimeout(() => server.kill('SIGKILL'), budget);
      sendRelease();
    }
  }
  function checkCloseRequest() {
    if (openId && !shutdown && existsSync(closeRequest)) {
      closePublic();
    }
  }
  const closePoll = openId ? setInterval(checkCloseRequest, 100) : undefined;
  const write = (message: object) =>
    output.write(JSON.stringify(message) + '\n');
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
        checkCloseRequest();
        const message = parse(line);
        if (!message || shutdown) {
          return;
        }
        if (message.method === 'notifications/cancelled') {
          const requestId = message.params?.requestId;
          if (openCall && requestId === openCall.request.id) {
            requests.delete(openCall.request.id);
            // Keep the slot occupied until the in-flight call ends.
            return;
          }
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
        if (openId && receiveOpen(message)) {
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
            if (
              publicSite.clearPublicSnapshot(
                siteId!,
                toolData(message, parseToolText),
              )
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
          const handle = toolData(message)?.controlHandle;
          if (typeof handle === 'string' && handle) {
            acquired.handle = handle;
          }
          sendRelease();
        }
        fromServer(message);
        if (Array.isArray(message.result?.tools)) {
          message.result.tools = message.result.tools.filter(({ name }) =>
            agentTools!.includes(name),
          );
        }
        if (typeof message.result?.instructions === 'string') {
          message.result.instructions =
            'Use the profile, tab, and steps in the benchmark prompt. The recorder releases control.';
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
