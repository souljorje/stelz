// Record MCP stdio. Public runs restrict the exposed tools and navigation URL.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, createWriteStream } from 'node:fs';
import { constants } from 'node:os';
import { finished } from 'node:stream/promises';

import type { TrajectoryStep } from '#benchmarks/agent/runners/contracts.ts';
import { publicOutOfScopeTool } from '#benchmarks/agent/tasks/public-sites.ts';

import { redactArguments, sensitiveStrings } from './redactions.ts';

type Message = {
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown; arguments?: unknown };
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

type PublicScope = { url: string; tools: readonly string[] };

export const recorderCommand = (
  prefix: string,
  command: string[],
  scope?: PublicScope,
) => [
  process.execPath,
  '--no-env-file',
  import.meta.path,
  prefix,
  ...(scope ? [JSON.stringify(scope)] : []),
  '--',
  ...command,
];

export const recordingPath = (prefix: string) => prefix + '.jsonl';
export const recorderPidsPath = (prefix: string) => prefix + '.pids';

async function main([prefix, ...command]: string[]) {
  const scope: PublicScope | undefined =
    command[0] === '--' ? undefined : JSON.parse(command.shift()!);
  const [separator, executable, ...args] = command;
  if (!prefix || separator !== '--' || !executable) {
    throw Error(
      'The benchmark recorder needs an output prefix and MCP command.',
    );
  }
  const trajectory = recordingPath(prefix);
  const requests = new Map<Id, Call>();
  const secrets = new Set<string>();
  let trajectoryFailed = false;
  function remember(...values: unknown[]) {
    if (scope) {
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
    const allowed =
      !scope ||
      (scope.tools.includes(name) &&
        (name !== 'tab_navigate' ||
          (args.url === scope.url && !Object.hasOwn(args, 'macro'))));
    requests.set(message.id, {
      tool: allowed ? name : publicOutOfScopeTool,
      arguments: scope ? {} : args,
      began: performance.now(),
    });
    if (!allowed) {
      const error = {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32602, message: 'Call is outside the declared task.' },
      };
      fromServer(error);
      write(error);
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
    const durationMs = Math.round(performance.now() - call.began);
    const blocks = message.result?.content;
    const content = Array.isArray(blocks) ? blocks : [];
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
    stdio: ['pipe', 'pipe', scope ? 'ignore' : 'inherit'],
  });
  if (server.pid) {
    appendFileSync(pidFile, server.pid + '\n', { mode: 0o600 });
  }
  server.stdin.on('error', () => {
    /* The server can close its input first. */
  });
  const output = createWriteStream('', { fd: 1 });
  const close = () => {
    process.stdin.pause();
    server.stdin.end();
  };
  const outputClosed = finished(output).catch(() => {
    server.stdout.resume();
    close();
  });
  const write = (message: object) =>
    output.write(JSON.stringify(message) + '\n');
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, close);
  }
  try {
    const closed = once(server, 'close');
    if (scope) {
      observeLines(process.stdin, (line) => {
        if (!server.stdin.writableEnded && fromClient(parse(line))) {
          server.stdin.write(line.toString('utf8') + '\n');
        }
      });
      observeLines(server.stdout, (line) => {
        const message = parse(line);
        if (!message) {
          return;
        }
        fromServer(message);
        if (Array.isArray(message.result?.tools)) {
          message.result.tools = message.result.tools.filter(({ name }) =>
            scope.tools.includes(name),
          );
        }
        if (typeof message.result?.instructions === 'string') {
          message.result.instructions =
            'Use the profile, tab, and goal in the benchmark prompt.';
        }
        if (!output.destroyed && !output.writableEnded) {
          write(message);
        }
      });
    } else {
      observeLines(process.stdin, (line) => fromClient(parse(line)));
      observeLines(server.stdout, (line) => fromServer(parse(line)));
      process.stdin.pipe(server.stdin, { end: false });
      server.stdout.pipe(output, { end: false });
    }
    process.stdin.once('end', close);
    server.stdout.once('end', () => output.end());
    const [code, signal] = (await closed) as [
      number | null,
      NodeJS.Signals | null,
    ];
    await outputClosed;
    return (
      code ||
      (signal ? 128 + constants.signals[signal] : 0) ||
      (trajectoryFailed ? 1 : 0)
    );
  } finally {
    process.stdin.unpipe(server.stdin);
    process.stdin.pause();
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
