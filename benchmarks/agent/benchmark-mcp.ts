// Golden replies for the recorder's stdio test.
import { appendFileSync, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';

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
        ? {
            controlHandle: recoveryFailed ? undefined : handle,
            // Only the challenge-refusal mode turns the profile's human handoff on.
            humanHandoff: mode === 'public-challenge',
          }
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
            ...(clickCheckMode === 'public-challenge' ||
            clickCheckMode === 'public-challenge-open'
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
  const [trace, eofOrder] = process.argv.slice(2);
  if (eofOrder?.startsWith('public')) {
    await publicReplies(trace!, eofOrder);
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
