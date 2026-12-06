// Golden replies for the recorder's stdio test.
import { appendFileSync, createWriteStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers/promises';

import { openAgentTools } from '#benchmarks/agent/tasks/open-public.ts';

export const handle = 'private-test-response-handle';
export const handleText = '{"controlHandle":"private-test-response-handle"}';
export const mixedText = 'Résultat ✓\n日本語';
export const errorText = 'Échec — 完了';
export const snapshotValidationText = 'maxChars must be at least 1000.';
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

async function publicReplies(
  trace: string,
  mode: string,
  closeRequest: string,
) {
  const open = mode.startsWith('open-');
  let url = '';
  let guardError = false;
  let heldSnapshot: string | undefined;
  let heldAcquire: { id: number; response: string } | undefined;
  let acquisitions = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    appendFileSync(trace, line + '\n');
    const name = request.params?.name;
    const args = request.params?.arguments;
    const guardMode = name === 'tab_snapshot' ? mode : undefined;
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
    if (open && name === 'tab_screenshot' && args.fullPage) {
      url = 'https://elsewhere.example/';
    }
    if (open && name === 'tab_screenshot' && args.format === 'png') {
      guardError = true;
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
                open && args.diff
                  ? undefined
                  : guardMode === 'public-other-page'
                    ? 'https://other.example/'
                    : url,
              truncated: guardMode === 'public-truncated',
            }),
            `- heading "${privateSnapshotText}"`,
            ...(open ? ['- generic: "Level 1: Checkbox"'] : []),
            ...(guardMode === 'public-challenge'
              ? ['- heading "Verify you are human"']
              : []),
          ].join('\n')
        : open && name === 'tab_click'
          ? [
              JSON.stringify(body),
              JSON.stringify({ url, truncated: false }),
              '-- generic: "Level 1: Checkbox"',
              '+- generic: "Level 3: Puzzle"',
            ].join('\n')
          : JSON.stringify(body);
    const selectorError =
      open && name === 'tab_click' && args.target
        ? `No element matches the target: role "${args.target.role}" and name "${args.target.name}".`
        : undefined;
    const invalidSnapshot =
      open && name === 'tab_snapshot' && args.maxChars === 500;
    const result =
      request.method === 'initialize'
        ? { instructions: 'Call tab_list, tab_snapshot, and profile_release.' }
        : request.method === 'tools/list'
          ? {
              tools: (open
                ? [...openAgentTools, 'profile_release', 'tab_evaluate']
                : [
                    'profile_acquire',
                    'profile_release',
                    'tab_snapshot',
                    'tab_wait',
                    'tab_scroll',
                  ]
              ).map((name) => ({ name })),
            }
          : {
              isError:
                guardMode === 'public-unavailable' ||
                recoveryFailed ||
                selectorError !== undefined ||
                (name === 'tab_snapshot' && guardError) ||
                invalidSnapshot,
              content:
                open && name === 'tab_screenshot'
                  ? [{ type: 'image', data: 'AAAB' }]
                  : [
                      {
                        type: 'text',
                        text:
                          selectorError ??
                          (invalidSnapshot ? snapshotValidationText : text),
                      },
                    ],
            };
    const response =
      JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        ...(open && args?.maxChars === 800
          ? {
              error: {
                code: -32603,
                message: `Snapshot for "${url}" failed at https://elsewhere.example/private-page (http://other.example/path).`,
              },
            }
          : { result }),
      }) + '\n';
    if (name === 'tab_snapshot') {
      guardError = false;
    }
    if (mode === 'open-drain' && name === 'tab_click') {
      process.stdout.write(
        '{"jsonrpc":"2.0","method":"fixture/action-pending"}\n',
      );
      while (!existsSync(closeRequest) && !process.stdin.readableEnded) {
        await setImmediate();
      }
    }
    if (recovering && (acquisitions === 2 || acquisitions === 4)) {
      heldAcquire = { id: request.id, response };
      process.stdout.write(
        `{"jsonrpc":"2.0","method":"fixture/acquire-pending","params":{"requestId":${request.id}}}\n`,
      );
      continue;
    }
    if (guardMode === 'public-shutdown' || guardMode === 'public-cancel') {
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
  const [trace, eofOrder, closeRequest] = process.argv.slice(2);
  if (eofOrder?.startsWith('public') || eofOrder?.startsWith('open-')) {
    await publicReplies(trace!, eofOrder, closeRequest!);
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
