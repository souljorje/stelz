// Forward MCP stdio unchanged. Observe complete lines for metrics.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  closeSync,
  createWriteStream,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { constants } from 'node:os';
import { finished } from 'node:stream/promises';

import type { TrajectoryStep } from '../runners/contracts.ts';
import { fingerprints, redactArguments, textRedactor } from './redactions.ts';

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
  startedAt: string;
  began: number;
};

function observeLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: Buffer, bytes: number) => void,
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
      onLine(buffer.subarray(start, last), last - start);
      start = end + 1;
    }
    rest = buffer.subarray(start);
  });
  stream.once('end', () => {
    if (rest.length) {
      onLine(rest, rest.length);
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

function options(argv: string[]) {
  const split = argv.indexOf('--');
  const flags = argv.slice(0, split);
  const value = (flag: string) => {
    const index = flags.indexOf(flag);
    return index === -1 ? undefined : flags[index + 1];
  };
  const out = value('--out');
  const server = argv.slice(split + 1);
  if (split === -1 || !out || !server.length) {
    throw Error('Usage: mcp-proxy.ts --out <file> -- <command...>');
  }
  return {
    out,
    redactions: value('--redactions'),
    status: value('--status'),
    server,
  };
}

async function main() {
  const {
    out,
    redactions,
    status,
    server: [executable, ...args],
  } = options(process.argv.slice(2));
  const requests = new Map<Id, Call>();
  const remembered = new Set<string>();
  const failures = new Set<number>();
  let redactText = textRedactor(remembered);
  function writeFailed(kind: 'trajectory' | 'redaction') {
    const offset = kind === 'trajectory' ? 0 : 1;
    if (failures.has(offset)) {
      return;
    }
    failures.add(offset);
    process.stderr.write(`Benchmark recorder ${kind} write failed.\n`);
    if (status) {
      try {
        const fd = openSync(status, 'r+');
        try {
          writeSync(fd, '1', offset, 'utf8');
        } finally {
          closeSync(fd);
        }
      } catch {
        process.stderr.write(
          'Benchmark recorder could not update its status.\n',
        );
      }
    }
  }
  if (redactions) {
    try {
      for (const entry of readFileSync(redactions, 'utf8').split('\n')) {
        if (entry) {
          remembered.add(entry);
        }
      }
      redactText = textRedactor(remembered);
    } catch {
      remembered.clear();
      writeFailed('redaction');
    }
  }
  function remember(...values: unknown[]) {
    try {
      const entries = new Set(values.flatMap((value) => fingerprints(value)));
      const fresh = [...entries].filter((entry) => !remembered.has(entry));
      if (!fresh.length) {
        return;
      }
      fresh.forEach((entry) => remembered.add(entry));
      redactText = textRedactor(remembered);
      if (redactions) {
        appendFileSync(redactions, fresh.join('\n') + '\n', { mode: 0o600 });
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
    const args = message.params.arguments;
    remember(args);
    requests.set(message.id, {
      tool: message.params.name,
      arguments:
        args && typeof args === 'object' && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {},
      startedAt: new Date().toISOString(),
      began: performance.now(),
    });
  }

  function fromServer(line: Buffer, observationBytes: number) {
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
    const content = message.result?.content;
    const textPayloads = Array.isArray(content)
      ? content.flatMap((block) =>
          block?.type === 'text' && typeof block.text === 'string'
            ? [parse(block.text)]
            : [],
        )
      : [];
    remember(message.result, message.error, ...textPayloads);
    try {
      const step: TrajectoryStep = {
        tool: redactText(call.tool),
        arguments: redactArguments(call.arguments, redactText),
        status:
          'error' in message || message.result?.isError ? 'error' : 'success',
        startedAt: call.startedAt,
        durationMs,
        observationBytes,
      };
      appendFileSync(out, JSON.stringify(step) + '\n', { mode: 0o600 });
    } catch {
      writeFailed('trajectory');
    }
  }

  const server = spawn(executable!, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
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
    return (
      code || (signal ? 128 + constants.signals[signal] : failures.size ? 1 : 0)
    );
  } finally {
    process.stdin.unpipe(server.stdin);
    process.stdin.pause();
  }
}

if (import.meta.main) {
  process.exit(await main());
}
