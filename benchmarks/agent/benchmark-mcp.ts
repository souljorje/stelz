// Golden replies for the recorder's stdio test.
import { appendFileSync, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

export const handle = 'private-test-response-handle';
export const handleText = '{"controlHandle":"private-test-response-handle"}';
export const mixedText = 'Résultat ✓\n日本語';
export const errorText = 'Échec — 完了';
export const privateSnapshotText = 'private-test-snapshot';

const replies = [
  '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}}}}\r\n',
  '  {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\r\n' +
    '{"jsonrpc":"2.0","method":"notifications/message","params":{"data":"Independent notification 日本語"}}\n' +
    '{"jsonrpc":"2.0","id":3,"method":"roots/list"}\n',
  '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\\"controlHandle\\":\\"private-test-response-handle\\"}"},{"type":"image","mimeType":"image/png","data":"AAAA"},{"type":"text","text":"Résultat ✓\\n日本語"}]}}\r\n',
  '{"jsonrpc":"2.0","id":4,"result":{"isError":true,"content":[{"type":"text","text":"Échec — 完了"}]}}\n',
  '{"jsonrpc":"2.0","id":6,"error":{"code":-32603,"message":"Framing error"}}\r\n',
  '{"jsonrpc":"2.0","id":7,"result":{"content":[]}}\n',
  '{"jsonrpc":"2.0","id":5,"result":{"content":[{"type":"text","text":"EOF"}]}}',
];

export const goldenReplies = replies.join('');

export function openFixtureClient(command: string[]) {
  const child = Bun.spawn(command, {
    stdin: 'pipe',
    stdout: 'pipe',
    signal: AbortSignal.timeout(8_000),
  });
  const lines = createInterface({ input: Readable.from(child.stdout) })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  function send(method: string, params?: object) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method, id: ++id, params }) + '\n',
    );
    child.stdin.flush();
    return id;
  }
  async function receive() {
    const next = await lines.next();
    if (next.done) {
      throw Error('The fixture recorder closed its output.');
    }
    return JSON.parse(next.value);
  }
  async function request(method: string, params?: object) {
    const requestId = send(method, params);
    const reply = await receive();
    if (reply.id !== requestId) {
      throw Error('The fixture returned an unexpected reply.');
    }
    return reply;
  }
  return {
    child,
    send,
    receive,
    request,
    call: (name: string, args: object) =>
      request('tools/call', { name, arguments: args }),
  };
}

async function openReplies(trace: string, mode: string, startUrl = '') {
  let url = startUrl;
  let challenge = 'image';
  let labellingComplete = false;
  let inFlight: string | undefined;
  for await (const line of createInterface({ input: process.stdin })) {
    appendFileSync(trace, line + '\n');
    const { id, method, params } = JSON.parse(line);
    if (id == null) {
      continue;
    }
    const { name, arguments: args } = params ?? {};
    if (name === 'tab_navigate') {
      url = args.url;
    }
    const friendly = mode === 'open-friendly';
    const clickRef = friendly && name === 'tab_click' ? args.ref : undefined;
    if (clickRef === 'rpc-error') {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Input refused' },
        }) + '\n',
      );
      continue;
    }
    if (clickRef === 'e3') {
      challenge = 'text';
    } else if (clickRef === 'e4') {
      challenge = 'labelling';
    } else if (clickRef === 'e5') {
      labellingComplete = true;
    }
    const snapshot = [
      JSON.stringify({ url, truncated: false }),
      ...(friendly
        ? [
            ...(challenge === 'labelling'
              ? ['- button "Labelling CAPTCHA hCaptcha ●"']
              : []),
            labellingComplete
              ? '- heading "Challenge complete"'
              : `- paragraph: Solve the ${challenge} CAPTCHA below.`,
          ]
        : mode === 'open-clock'
          ? ['- heading "I am Not a Robot"']
          : ['- heading "Level 1: Checkbox"']),
      `- text: ${privateSnapshotText}`,
    ].join('\n');
    const value =
      name === 'profile_acquire'
        ? { controlHandle: handle }
        : name === 'profile_release'
          ? { released: true }
          : {
              ok: clickRef !== 'refused',
              ...(name === 'tab_navigate' && { url }),
            };
    const result =
      method === 'tools/list'
        ? {
            tools: [
              'profile_acquire',
              'profile_release',
              'tab_navigate',
              'tab_click',
              'tab_type',
              'tab_press',
              'tab_drag',
              'tab_scroll',
              'tab_wait',
              'tab_snapshot',
              'tab_screenshot',
              'tab_list',
              'tab_evaluate',
              'tab_init_script',
            ].map((name) => ({ name })),
          }
        : name === 'tab_screenshot'
          ? {
              content: [{ type: 'image', data: 'AAAB', mimeType: 'image/png' }],
            }
          : {
              ...(clickRef === 'tool-error' && { isError: true }),
              content: [
                {
                  type: 'text',
                  text:
                    name === 'tab_snapshot' ? snapshot : JSON.stringify(value),
                },
              ],
            };
    if (name === 'tab_click' && args.ref === 'same-origin') {
      url = new URL('/same-origin', url).href;
    }
    if (name === 'tab_screenshot' && args.fullPage) {
      url = 'https://elsewhere.example/';
    }
    const response = JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n';
    if (mode === 'open-interrupt' && name === 'tab_click') {
      inFlight = response;
      process.stdout.write(
        '{"jsonrpc":"2.0","method":"fixture/action-pending"}\n',
      );
      continue;
    }
    if (name === 'profile_release' && inFlight) {
      // Model a release queued behind a normal action that exceeds 2.5 seconds.
      await sleep(2_700);
      process.stdout.write(inFlight);
      inFlight = undefined;
    }
    process.stdout.write(response);
  }
}

async function publicReplies(trace: string, mode: string) {
  let url = '';
  let heldSnapshot: string | undefined;
  let heldAcquire: { id: number; response: string } | undefined;
  let acquisitions = 0;
  let snapshots = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    appendFileSync(trace, line + '\n');
    const name = request.params?.name;
    const args = request.params?.arguments;
    const clickCheckMode =
      name === 'tab_snapshot' && ++snapshots === 2 ? mode : undefined;
    if (request.method === 'fixture/reply-acquire') {
      if (heldAcquire) {
        process.stdout.write(heldAcquire.response);
        heldAcquire = undefined;
      }
      continue;
    }
    const recovering =
      mode === 'public-reacquire' && name === 'profile_acquire';
    if (recovering) {
      acquisitions++;
    }
    const recoveryFailed = recovering && acquisitions === 3;
    if (name === 'tab_navigate') {
      url = args.url;
    }
    if (request.method === 'notifications/cancelled') {
      if (heldAcquire && request.params?.requestId === heldAcquire.id) {
        heldAcquire = undefined;
      }
      if (mode === 'public-cancel' && heldSnapshot) {
        process.stdout.write(heldSnapshot);
        heldSnapshot = undefined;
        process.stdout.write(
          '{"jsonrpc":"2.0","method":"fixture/snapshot-replied"}\n',
        );
      }
      continue;
    }
    const body =
      name === 'profile_acquire'
        ? { controlHandle: recoveryFailed ? undefined : handle }
        : name === 'profile_release'
          ? { released: mode !== 'public-refuse' }
          : name === 'tab_wait'
            ? { found: true, waitedMs: 15, matched: '- text "private line"' }
            : { ok: true, url: args?.url };
    const text =
      name === 'tab_snapshot'
        ? [
            JSON.stringify({
              url:
                clickCheckMode === 'public-other-page'
                  ? 'https://other.example/'
                  : url,
              truncated: clickCheckMode === 'public-truncated',
            }),
            `- heading "${privateSnapshotText}"`,
            '- button "Run v3 Score Test" [ref=e1]',
            ...(clickCheckMode === 'public-challenge'
              ? ['- heading "Verify you are human"']
              : []),
          ].join('\n')
        : JSON.stringify(body);
    const result =
      request.method === 'initialize'
        ? { instructions: 'Call tab_list, tab_snapshot, and profile_release.' }
        : request.method === 'tools/list'
          ? {
              tools: [
                'profile_acquire',
                'profile_release',
                'tab_snapshot',
                'tab_click',
              ].map((name) => ({ name })),
            }
          : {
              isError:
                clickCheckMode === 'public-unavailable' || recoveryFailed,
              content: [{ type: 'text', text }],
            };
    const response =
      JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n';
    if (recovering && (acquisitions === 2 || acquisitions === 4)) {
      heldAcquire = { id: request.id, response };
      process.stdout.write(
        `{"jsonrpc":"2.0","method":"fixture/acquire-pending","params":{"requestId":${request.id}}}\n`,
      );
      continue;
    }
    if (
      clickCheckMode === 'public-shutdown' ||
      clickCheckMode === 'public-cancel'
    ) {
      heldSnapshot = response;
      process.stdout.write(
        '{"jsonrpc":"2.0","method":"fixture/snapshot-pending"}\n',
      );
      continue;
    }
    if (name === 'profile_release' && heldSnapshot) {
      process.stdout.write(heldSnapshot);
    }
    process.stdout.write(response);
  }
}

if (import.meta.main) {
  const [trace, eofOrder, startUrl] = process.argv.slice(2);
  if (eofOrder?.startsWith('public')) {
    await publicReplies(trace!, eofOrder);
    process.exit(0);
  }
  if (eofOrder?.startsWith('open-')) {
    await openReplies(trace!, eofOrder, startUrl);
    process.exit(0);
  }
  const output = createWriteStream('', { fd: 1 });
  process.stdin.on('data', (chunk) => appendFileSync(trace!, chunk));
  const frames = new Map(
    [1, 2, 3, 4, 6, 7].map((id, index) => [id, replies[index]!]),
  );
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method && frames.has(id)) {
      output.write(frames.get(id)!);
    }
    if (id === 7 && eofOrder === 'server') {
      output.end(replies.at(-1));
    }
  }
  if (!output.writableEnded) {
    output.end(replies.at(-1));
  }
}
