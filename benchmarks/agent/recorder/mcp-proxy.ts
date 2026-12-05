// Forward MCP stdio unchanged. Observe complete lines for metrics.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  createWriteStream,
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

import type { TrajectoryStep } from '#benchmarks/agent/runners/contracts.ts';

import {
  fingerprintIndex,
  fingerprints,
  redactArguments,
} from './redactions.ts';

type Message = {
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown; arguments?: unknown };
  result?: { isError?: unknown; content?: { type?: string; text?: string }[] };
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

export const recordingPaths = (prefix: string) => ({
  trajectory: prefix + '.jsonl',
  status: prefix + '.status',
  hashes: join(dirname(prefix), 'recording.hashes'),
});

export const journalIdentity = ({ dev, ino }: BigIntStats) => `${dev}:${ino}`;

async function main([prefix, ...command]: string[]) {
  const publicFlag = '--public-site=';
  const siteId = command[0]?.startsWith(publicFlag)
    ? command.shift()!.slice(publicFlag.length)
    : null;
  const [separator, executable, ...args] = command;
  if (!prefix || separator !== '--' || !executable) {
    throw Error(
      'Usage: mcp-proxy.ts <prefix> [--public-site=ID] -- <command...>',
    );
  }
  const publicSite = siteId
    ? await import('#benchmarks/agent/tasks/public-sites.ts')
    : null;
  const inScope = publicSite?.publicScope(siteId!);
  const { trajectory, status, hashes } = recordingPaths(prefix);
  const requests = new Map<Id, Call>();
  const failures = new Set<number>();
  let journal: number | undefined;
  let index = fingerprintIndex();
  let outsideScope = false;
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

  function fromClient(line: Buffer) {
    const message = parse(line);
    if (
      message?.id == null ||
      message.method !== 'tools/call' ||
      typeof message.params?.name !== 'string'
    ) {
      return;
    }
    const value = message.params.arguments;
    remember([value]);
    const args =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const name = message.params.name;
    if (inScope && !outsideScope && !inScope(name, args)) {
      outsideScope = true;
      try {
        receipt('!');
      } catch {
        writeFailed('trajectory');
      }
    }
    requests.set(message.id, {
      tool:
        publicSite && !publicSite.publicAgentTools.includes(name)
          ? publicSite.publicOutOfScopeTool
          : name,
      arguments: publicSite ? {} : args,
      began: performance.now(),
    });
  }

  function fromServer(line: Buffer) {
    const message = parse(line);
    if (
      message?.id == null ||
      message.method ||
      !('result' in message || 'error' in message)
    ) {
      return;
    }
    const call = requests.get(message.id);
    if (!call) {
      return;
    }
    requests.delete(message.id);
    const durationMs = Math.round(performance.now() - call.began);
    const blocks = message.result?.content;
    const content = Array.isArray(blocks) ? blocks : [];
    const texts = content.flatMap((block) =>
      block?.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    );
    remember([message.result, message.error, ...texts.map(parse)]);
    try {
      const { redactText } = index;
      const safe = !failures.has(1);
      const step: TrajectoryStep = {
        tool: safe ? redactText(call.tool) : '[redacted]',
        arguments: safe ? redactArguments(call.arguments, redactText) : {},
        status:
          'error' in message || message.result?.isError ? 'error' : 'success',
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
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => server.kill(signal));
  }
  // The pipes forward bytes independently of the observers' line boundaries.
  try {
    const closed = once(server, 'close');
    observeLines(process.stdin, fromClient);
    observeLines(server.stdout, fromServer);
    // Automatic pipe endings initialize Bun's stdout and duplicate fd 1.
    process.stdin.once('end', () => server.stdin.end());
    server.stdout.once('end', () => output.end());
    process.stdin.pipe(server.stdin, { end: false });
    server.stdout.pipe(output, { end: false });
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
        receipt(`-${id}`);
      } catch {
        writeFailed('redaction');
      }
    }
    return (
      code || (signal ? 128 + constants.signals[signal] : failures.size ? 1 : 0)
    );
  } finally {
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
