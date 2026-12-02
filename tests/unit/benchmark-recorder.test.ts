import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const server = [
  process.execPath,
  '--no-env-file',
  join(import.meta.dir, '../../benchmarks/fixtures/fake-mcp-server.ts'),
];
const proxy = join(import.meta.dir, '../../benchmarks/recorder/mcp-proxy.ts');
const handle = 'private-test-response-handle';
const frame = (message: object) =>
  JSON.stringify({ jsonrpc: '2.0', ...message });
const request = (id: number, name: string, args: object = {}) =>
  frame({ id, method: 'tools/call', params: { name, arguments: args } });

const handshake = [
  '  ' + frame({ id: 1, method: 'initialize', params: {} }) + '\r\n',
  frame({ method: 'notifications/initialized' }) + '\n',
  frame({ id: 2, method: 'tools/list' }) + '\n',
].join('');
const calls = [
  ' ' + frame({ id: 3, result: { roots: [] } }) + '\r\n',
  request(3, 'tab_click', {
    tabId: 'echo-answer',
    ref: 'é1',
    text: [`Copy ${handle}`],
  }) + '\n',
  request(4, handle) + '\n',
  request(5, 'wait_for_eof') + '\n',
  frame({ method: 'notifications/cancelled', params: { requestId: 5 } }) + '\n',
  request(6, 'profile_status') + '\n',
].join('');
const tail = request(7, 'profile_status', { tabId: 'final-tab' });
const afterServerEof = frame({ method: 'notifications/initialized' });
type EofOrder = 'client' | 'server';

async function transcript(
  command: string[],
  trace: string,
  eofOrder: EofOrder,
) {
  const child = Bun.spawn([...command, trace, eofOrder], {
    stdin: 'pipe',
    stdout: 'pipe',
    signal: AbortSignal.timeout(4_000),
  });
  const chunks: Uint8Array[] = [];
  const reader = child.stdout.getReader();
  async function readUntil(text: string) {
    while (!Buffer.concat(chunks).includes(text)) {
      const { value, done } = await reader.read();
      if (done) {
        throw Error(`Server ended before ${text}`);
      }
      chunks.push(value);
    }
  }
  try {
    child.stdin.write(handshake);
    child.stdin.flush();
    await readUntil('"method":"roots/list"');
    child.stdin.write(calls);
    child.stdin.flush();
    await readUntil('"id":6,');
    if (eofOrder === 'client') {
      child.stdin.write(tail);
      child.stdin.end();
    } else {
      child.stdin.write(tail + '\n');
      child.stdin.flush();
    }
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
    }
    if (eofOrder === 'server') {
      child.stdin.write(afterServerEof);
      child.stdin.end();
    }
    expect(await child.exited).toBe(0);
    return { sent: readFileSync(trace), received: Buffer.concat(chunks) };
  } finally {
    child.kill();
  }
}

test.each(['client', 'server'] as const)(
  'the recorder preserves raw MCP traffic and completed calls (%s closes first)',
  async (eofOrder) => {
    const directory = mkdtempSync(join(tmpdir(), 'stelz-test-recorder-'));
    const out = join(directory, 'trajectory.jsonl');
    try {
      const direct = await transcript(
        server,
        join(directory, 'direct'),
        eofOrder,
      );
      const proxied = await transcript(
        [
          process.execPath,
          '--no-env-file',
          proxy,
          '--out',
          out,
          '--',
          ...server,
        ],
        join(directory, 'proxied'),
        eofOrder,
      );
      const sent =
        handshake +
        calls +
        tail +
        (eofOrder === 'server' ? '\n' + afterServerEof : '');
      expect(direct.sent.equals(Buffer.from(sent))).toBe(true);
      expect(proxied.sent.equals(direct.sent)).toBe(true);
      expect(proxied.received.equals(direct.received)).toBe(true);
      const responses = direct.received.toString('utf8').split(/\r?\n/);
      expect(responses).toHaveLength(9);
      expect(responses[1]).toContain('日本語');
      expect(responses[2]).toContain('Independent notification');
      expect(responses[3]).toContain('roots/list');
      const jsonl = readFileSync(out, 'utf8');
      expect(jsonl).not.toContain(handle);
      const steps = jsonl
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(steps).toMatchObject([
        {
          tool: 'tab_click',
          arguments: {
            tabId: 'echo-answer',
            ref: 'é1',
            text: ['Copy [redacted]'],
          },
          status: 'success',
          observationBytes: Buffer.byteLength(responses[4]!),
        },
        {
          tool: '[redacted]',
          status: 'error',
          observationBytes: Buffer.byteLength(responses[5]!),
        },
        {
          tool: 'profile_status',
          observationBytes: Buffer.byteLength(responses[6]!),
        },
        {
          tool: 'profile_status',
          observationBytes: Buffer.byteLength(responses[7]!),
        },
        {
          tool: 'wait_for_eof',
          observationBytes: Buffer.byteLength(responses[8]!),
        },
      ]);
      for (const step of steps) {
        expect(step.durationMs).toBeGreaterThanOrEqual(0);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
