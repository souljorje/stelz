// A deterministic stdio MCP server with canned replies and optional raw input tracing.
import { appendFileSync, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';

const [trace, eofOrder] = process.argv.slice(2);
const output = createWriteStream('', { fd: 1 });
if (trace) {
  process.stdin.on('data', (chunk) =>
    appendFileSync(trace, chunk, { mode: 0o600 }),
  );
}

function reply(
  method: string,
  params: { name?: string; arguments?: { tabId?: string } } = {},
) {
  if (method === 'initialize') {
    return {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake', version: '1' },
    };
  }
  if (method === 'tools/list') {
    return {
      tools: [
        {
          name: 'tab_click',
          description: 'Clic sur l’élément ✓ 日本語',
          inputSchema: { type: 'object' },
        },
      ],
    };
  }
  if (params.arguments?.tabId === 'echo-answer') {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            controlHandle: 'private-test-response-handle',
          }),
        },
      ],
    };
  }
  return {
    content: [{ type: 'text', text: `Résultat ✓ ${params.name} — 完了` }],
    isError:
      params.name !== 'tab_click' &&
      params.name !== 'profile_status' &&
      params.name !== 'wait_for_eof',
  };
}

const frame = (message: object) =>
  JSON.stringify({ jsonrpc: '2.0', ...message });
const atEof: string[] = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) {
    continue;
  }
  const response = frame({ id, result: reply(method, params) });
  if (params?.name === 'wait_for_eof') {
    atEof.push(response);
  } else {
    output.write(response + '\r\n');
  }
  if (trace && method === 'tools/list') {
    output.write(
      frame({
        method: 'notifications/message',
        params: { level: 'info', data: 'Independent notification' },
      }) + '\n',
    );
    output.write(frame({ id: 3, method: 'roots/list' }) + '\n');
  }
  if (eofOrder === 'server' && params?.arguments?.tabId === 'final-tab') {
    output.end(atEof.join('\n'));
  }
}
if (!output.writableEnded) {
  output.end(atEof.join('\n'));
}
