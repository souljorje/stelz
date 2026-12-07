import { join } from 'node:path';

import {
  addUsage,
  array,
  count,
  type Harness,
  object,
  writeMcp,
} from './contracts.ts';

export const claudeCode: Harness = {
  id: 'claude-code',
  binary: 'claude',
  efforts: () => ['low', 'medium', 'high', 'xhigh', 'max'],
  prepare: (ws, mcp) => writeMcp(ws.path, mcp),
  command: ({ ws, model, effort, prompt }) => ({
    argv: [
      '-p',
      prompt,
      '--model',
      model,
      '--effort',
      effort,
      '--mcp-config',
      join(ws.path, 'mcp.json'),
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--tools',
      '',
      '--allowedTools',
      'mcp__stelz',
      '--permission-mode',
      'dontAsk',
      '--no-session-persistence',
      '--output-format',
      'stream-json',
      '--verbose',
    ],
  }),
  read(value, out) {
    const event = object(value);
    if (event.type === 'system' && event.subtype === 'init') {
      for (const item of array(event.mcp_servers)) {
        const { name, status } = object(item);
        if (name !== 'stelz') {
          out.loadedExtras.add('other_mcp_server');
        } else if (status !== 'connected') {
          out.error = 'stelz_mcp_unavailable';
        }
      }
      if (
        !array(event.mcp_servers).some((item) => object(item).name === 'stelz')
      ) {
        out.error = 'stelz_mcp_unavailable';
      }
      if (
        array(event.plugins).some((item) => object(item).path !== 'builtin')
      ) {
        out.loadedExtras.add('user_plugin');
      }
    }
    if (event.type === 'result') {
      const usage = object(event.usage);
      addUsage(out, {
        inputTokens: count(usage.input_tokens),
        cacheReadTokens: count(usage.cache_read_input_tokens),
        cacheWriteTokens: count(usage.cache_creation_input_tokens),
        outputTokens: count(usage.output_tokens),
        costUsd:
          typeof event.total_cost_usd === 'number'
            ? event.total_cost_usd
            : null,
      });
      out.finalAnswer = typeof event.result === 'string' ? event.result : null;
      if (event.is_error === true) {
        out.error = 'harness_error';
      }
    }
  },
};
