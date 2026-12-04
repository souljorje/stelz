// Golden replies for the recorder's stdio test.
import { appendFileSync, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';

export const handle = 'private-test-response-handle';
export const handleText = '{"controlHandle":"private-test-response-handle"}';
export const mixedText = 'Résultat ✓\n日本語';
export const errorText = 'Échec — 完了';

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

if (import.meta.main) {
  const [trace, eofOrder] = process.argv.slice(2);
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
