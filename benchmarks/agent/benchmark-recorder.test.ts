import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  journalIdentity,
  recordingPaths,
} from '#benchmarks/agent/recorder/mcp-proxy.ts';
import { publicOutOfScopeTool } from '#benchmarks/agent/tasks/public-sites.ts';

import {
  errorText,
  goldenReplies,
  handle,
  handleText,
  mixedText,
} from './benchmark-mcp.ts';

const server = [
  process.execPath,
  '--no-env-file',
  join(import.meta.dir, './benchmark-mcp.ts'),
];
const proxy = join(import.meta.dir, './recorder/mcp-proxy.ts');
const frame = (message: object) =>
  JSON.stringify({ jsonrpc: '2.0', ...message });
const request = (id: number, name: string, args: object = {}) =>
  frame({ id, method: 'tools/call', params: { name, arguments: args } });
const requestOnlySecret = 'private-test-authorization';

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
  request(4, requestOnlySecret, [{ authorization: requestOnlySecret }]) + '\n',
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
  afterHandshake?: () => void,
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
    afterHandshake?.();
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
    return {
      code: await child.exited,
      sent: readFileSync(trace),
      received: Buffer.concat(chunks),
    };
  } finally {
    child.kill();
  }
}

test.each([
  ['client', 'local'],
  ['server', 'local'],
  ['client', 'public'],
] as const)(
  'the recorder preserves raw MCP traffic and completed calls (%s closes first, %s mode)',
  async (eofOrder, mode) => {
    const directory = mkdtempSync(join(tmpdir(), 'stelz-test-recorder-'));
    const prefix = join(directory, 'phase-0');
    const { trajectory, status, hashes } = recordingPaths(prefix);
    try {
      writeFileSync(status, '00\n');
      writeFileSync(hashes, '');
      const flags = mode === 'public' ? ['--public-site=rebrowser'] : [];
      const { code, sent, received } = await transcript(
        [
          process.execPath,
          '--no-env-file',
          proxy,
          prefix,
          ...flags,
          '--',
          ...server,
        ],
        join(directory, 'proxied'),
        eofOrder,
      );
      const goldenRequests =
        handshake +
        calls +
        tail +
        (eofOrder === 'server' ? '\n' + afterServerEof : '');
      expect(sent).toEqual(Buffer.from(goldenRequests));
      expect(received).toEqual(Buffer.from(goldenReplies));
      expect(code).toBe(0);
      const jsonl = readFileSync(trajectory, 'utf8');
      expect(jsonl).not.toContain(handle);
      expect(jsonl).not.toContain(requestOnlySecret);
      expect(jsonl).not.toContain('AAAA');
      expect(jsonl).not.toContain('Résultat');
      const id = journalIdentity(statSync(hashes, { bigint: true }));
      const receipts = readFileSync(status, 'utf8');
      const journal = readFileSync(hashes, 'utf8');
      const steps = jsonl
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(steps[0]).toMatchObject({
        status: 'success',
        observationBytes: Buffer.byteLength(handleText + mixedText),
        observationImages: 1,
      });
      expect(steps[1]).toMatchObject({
        status: 'error',
        observationBytes: Buffer.byteLength(errorText),
        observationImages: 0,
      });
      if (mode === 'public') {
        expect(receipts).toBe(`00\n+\n!\n-${id}\n`);
        expect(journal).toBe('');
        expect(jsonl).not.toContain(errorText);
        expect(steps.map(({ tool }) => tool)).toEqual([
          'tab_click',
          publicOutOfScopeTool,
          publicOutOfScopeTool,
          publicOutOfScopeTool,
          publicOutOfScopeTool,
        ]);
        for (const step of steps) {
          expect(step.arguments).toEqual({});
        }
        return;
      }
      expect(receipts).toBe(`00\n+\n-${id}\n`);
      expect(journal).toMatch(/^(\d+:[a-f0-9]{64}\n){2}$/);
      expect(steps).toMatchObject([
        {
          tool: 'tab_click',
          arguments: {
            tabId: 'echo-answer',
            ref: 'é1',
            text: ['Copy [redacted]'],
          },
        },
        {
          tool: '[redacted]',
          arguments: {},
        },
        {
          tool: 'profile_status',
          observationBytes: 0,
          observationImages: 0,
          status: 'error',
        },
        {
          tool: 'profile_status',
          observationBytes: 0,
          observationImages: 0,
        },
        {
          tool: 'wait_for_eof',
          observationBytes: 3,
          observationImages: 0,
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

test('an undelivered journal failure flag leaves an unfinished recorder receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stelz-test-recorder-'));
  const prefix = join(directory, 'phase-0');
  const { status, hashes } = recordingPaths(prefix);
  const pending = join(directory, 'pending-status');
  try {
    writeFileSync(status, '00\n');
    writeFileSync(hashes, '');
    const { code, received } = await transcript(
      [process.execPath, '--no-env-file', proxy, prefix, '--', ...server],
      join(directory, 'proxied'),
      'client',
      () => {
        rmSync(hashes);
        mkdirSync(hashes);
        renameSync(status, pending);
        mkdirSync(status);
      },
    );
    expect(code).toBe(1);
    expect(received).toEqual(Buffer.from(goldenReplies));
    expect(readFileSync(pending, 'utf8')).toBe('00\n+\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the recorder leaves replacement journals empty and forwards every frame', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stelz-test-recorder-'));
  const prefix = join(directory, 'phase-0');
  const { status, hashes } = recordingPaths(prefix);
  try {
    writeFileSync(status, '00\n');
    writeFileSync(hashes, '');
    const { code, received } = await transcript(
      [process.execPath, '--no-env-file', proxy, prefix, '--', ...server],
      join(directory, 'proxied'),
      'client',
      () => {
        rmSync(hashes);
        writeFileSync(hashes, '', { flag: 'wx' });
      },
    );
    expect(code).toBe(1);
    expect(received).toEqual(Buffer.from(goldenReplies));
    expect(readFileSync(hashes, 'utf8')).toBe('');
    expect(readFileSync(status, 'utf8')).toBe('01\n+\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
