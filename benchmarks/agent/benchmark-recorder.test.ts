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
import { publicRules } from '#benchmarks/agent/tasks/public-sites.ts';

import {
  errorText,
  goldenReplies,
  handle,
  handleText,
  mixedText,
  privateSnapshotText,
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
const cancel = (requestId: number | string) =>
  frame({ method: 'notifications/cancelled', params: { requestId } });
const jsonLines = (text: string) =>
  text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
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
  cancel(5) + '\n',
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

test.each(['client', 'server'] as const)(
  'the local recorder preserves raw MCP traffic and completed calls (%s closes first)',
  async (eofOrder) => {
    const directory = mkdtempSync(join(tmpdir(), 'stelz-test-recorder-'));
    const prefix = join(directory, 'phase-0');
    const { trajectory, status, hashes } = recordingPaths(prefix);
    try {
      writeFileSync(status, '00\n');
      writeFileSync(hashes, '');
      const { code, sent, received } = await transcript(
        [process.execPath, '--no-env-file', proxy, prefix, '--', ...server],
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
      const steps = jsonLines(jsonl);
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

test.each([
  ['EOF', 'public-ack'],
  ['SIGTERM', 'public-ack'],
  ['EOF', 'public-refuse'],
  ['EOF', 'public-challenge'],
  ['EOF', 'public-challenge-open'],
  ['EOF', 'public-truncated'],
  ['EOF', 'public-other-page'],
  ['EOF', 'public-unavailable'],
  ['EOF', 'public-shutdown'],
  ['SIGTERM', 'public-shutdown'],
  ['EOF', 'public-cancel'],
  ['EOF', 'public-reacquire'],
] as const)(
  'the public recorder enforces scope and verifies release on %s (%s)',
  async (close, mode) => {
    const fullTranscript = mode === 'public-ack' && close === 'EOF';
    const cancelsClick = mode === 'public-cancel';
    const holdsSnapshot = mode === 'public-shutdown' || cancelsClick;
    const reacquires = mode === 'public-reacquire';
    const challengeOpen = mode === 'public-challenge-open';
    const checksClick =
      fullTranscript ||
      !['public-ack', 'public-refuse', 'public-reacquire'].includes(mode);
    const directory = mkdtempSync(join(tmpdir(), 'stelz-test-recorder-'));
    const prefix = join(directory, 'phase-0');
    const trace = join(directory, 'server-trace');
    const { trajectory, status, hashes } = recordingPaths(prefix);
    const id = 'cleantalk-recaptcha';
    writeFileSync(status, '00\n');
    writeFileSync(hashes, '');
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        proxy,
        prefix,
        `--public-site=${id}`,
        '--',
        ...server,
        trace,
        mode,
      ],
      {
        stdin: 'pipe',
        stdout: 'pipe',
        signal: AbortSignal.timeout(5_000),
      },
    );
    const output = child.stdout.getReader();
    let received = '';
    async function send(line: string, replyMarker: number | string) {
      child.stdin.write(line + '\n');
      child.stdin.flush();
      const marker =
        typeof replyMarker === 'number' ? `"id":${replyMarker},` : replyMarker;
      while (!received.includes(marker)) {
        const { value, done } = await output.read();
        if (done) {
          throw Error('Missing synthetic response');
        }
        received += Buffer.from(value).toString('utf8');
      }
    }
    try {
      const profileId = 'private-test-profile';
      const tabId = 'private-test-tab';
      const args = { profileId, tabId, controlHandle: handle };
      if (fullTranscript) {
        await send(frame({ id: 0, method: 'initialize' }), 0);
        await send(frame({ id: 1, method: 'tools/list' }), 1);
      }
      await send(request(2, 'profile_acquire', { profileId }), 2);
      if (reacquires) {
        await send(
          request(7, 'profile_acquire', { profileId }),
          'fixture/acquire-pending',
        );
        await send(request(8, 'profile_acquire', { profileId }), 8);
        await send(frame({ method: 'fixture/reply-acquire' }), 7);
        await send(request(9, 'profile_acquire', { profileId: 'other' }), 9);
        await send(request(10, 'profile_acquire', { profileId }), 10);
        await send(
          request(11, 'profile_acquire', { profileId }),
          '"requestId":11',
        );
        child.stdin.write(cancel(11) + '\n');
        child.stdin.flush();
      }
      const snapshot = { ...args, collapse: false, maxChars: 80_000 };
      if (checksClick) {
        await send(
          request(3, 'tab_navigate', { ...args, url: publicRules(id).url }),
          3,
        );
        await send(
          request(12, 'tab_scroll', { ...args, direction: 'up', amount: 1 }),
          12,
        );
        const wait = request(13, 'tab_wait', {
          ...args,
          contains: 'Your reCAPTCHA score is ready',
          timeout: 10_000,
        });
        await send(
          fullTranscript ? wait + '\n' + request(13, 'tab_snapshot') : wait,
          13,
        );
        if (fullTranscript) {
          await send(request(4, 'tab_snapshot', snapshot), 4);
          await send(request(5, 'profile_release', args), 5);
        }
        await send(
          request(6, 'tab_click', {
            ...args,
            target: { role: 'button', name: 'Run v3 Score Test' },
            observe: 'none',
          }),
          holdsSnapshot ? 'fixture/snapshot-pending' : 6,
        );
        if (cancelsClick) {
          await send(
            `${cancel(6)}\n${cancel('6')}`,
            'fixture/snapshot-replied',
          );
        }
      }
      if (close === 'EOF') {
        child.stdin.end();
      } else {
        child.kill(close);
      }
      expect((await output.read()).done).toBe(true);
      expect(await child.exited).toBe(0);
      const forwarded = jsonLines(readFileSync(trace, 'utf8'));
      const release = forwarded.at(-1);
      expect(release.params).toEqual({
        name: 'profile_release',
        arguments: { profileId, controlHandle: handle },
      });
      expect(received).not.toContain(release.id);
      if (reacquires) {
        expect(
          forwarded
            .filter(({ params }) => params?.name === 'profile_acquire')
            .map(({ id }) => id),
        ).toEqual([2, 7, 10, 11]);
        expect(forwarded.at(-2)).toEqual(JSON.parse(cancel(11)));
        expect(received).not.toContain('"id":11,');
      }
      if (checksClick && !fullTranscript && challengeOpen) {
        // Human handoff is off: the declared click goes through despite the challenge.
        expect(
          forwarded.some(({ params }) => params?.name === 'tab_click'),
        ).toBe(true);
        expect(received).not.toContain('The pre-action page check failed.');
      }
      if (checksClick && !fullTranscript && !challengeOpen) {
        expect(
          forwarded.some(({ params }) => params?.name === 'tab_click'),
        ).toBe(false);
        if (holdsSnapshot) {
          expect(received).not.toContain('"id":6,');
          if (cancelsClick) {
            expect(forwarded.at(-2)).toEqual(JSON.parse(cancel('6')));
          }
        } else {
          expect(received).toContain('The pre-action page check failed.');
          expect(received).not.toContain('Verify you are human');
        }
      }
      const journal = journalIdentity(statSync(hashes, { bigint: true }));
      const receipts = readFileSync(status, 'utf8');
      expect(receipts).toBe(
        `00\n+\n${checksClick ? 'v\n' : ''}${reacquires || (checksClick && !holdsSnapshot && !challengeOpen) ? '!\n' : ''}${mode === 'public-refuse' ? 'x' : 'r'}\n-${journal}\n`,
      );
      if (!fullTranscript) {
        return;
      }
      const responses = jsonLines(received);
      expect(responses.find(({ id }) => id === 1).result.tools).toEqual([
        { name: 'profile_acquire' },
        { name: 'tab_click' },
      ]);
      expect(responses.find(({ id }) => id === 13).result.content).toEqual([
        { type: 'text', text: '{"found":true,"waitedMs":15}' },
      ]);
      expect(received).toContain('The recorder releases control.');
      expect(received).toContain('outside the declared task');
      expect(received).not.toMatch(/tab_snapshot|profile_release/);
      expect(received).not.toContain(privateSnapshotText);
      expect(forwarded.slice(2).map(({ params }) => params.name)).toEqual([
        'profile_acquire',
        'tab_navigate',
        'tab_snapshot',
        'tab_scroll',
        'tab_wait',
        'tab_snapshot',
        'tab_click',
        'profile_release',
      ]);
      for (const check of forwarded.filter(
        ({ params }) => params?.name === 'tab_snapshot',
      )) {
        expect(check.params.arguments).toEqual(snapshot);
        expect(received).not.toContain(check.id);
      }
      expect(readFileSync(hashes, 'utf8')).toBe('');
      const steps = jsonLines(readFileSync(trajectory, 'utf8'));
      expect(
        steps.map(({ tool, status, arguments: args }) => [tool, status, args]),
      ).toEqual([
        ['profile_acquire', 'success', {}],
        ['tab_navigate', 'success', {}],
        ['tab_scroll', 'success', {}],
        ['tab_wait', 'success', {}],
        ['[out-of-scope]', 'error', {}],
        ['[out-of-scope]', 'error', {}],
        ['tab_click', 'success', {}],
      ]);
    } finally {
      child.kill();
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
