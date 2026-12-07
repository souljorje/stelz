import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { writeReportJson } from '#benchmarks/shared/run-report.ts';

import {
  addUsage,
  checkTool,
  count,
  type Harness,
  object,
} from './contracts.ts';

export const openCode: Harness = {
  id: 'opencode',
  binary: 'opencode',
  efforts: (model) =>
    model === 'opencode-go/deepseek-v4.1-flash'
      ? ['default', 'low', 'high', 'max']
      : ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  prepare(ws, command) {
    mkdirSync(join(ws.path, 'config'), { mode: 0o700 });
    writeReportJson(join(ws.path, 'opencode.json'), {
      mcp: {
        servers: {
          stelz: {
            type: 'local',
            command,
            environment: {},
            enabled: true,
            timeout: 180000,
          },
        },
      },
      permissions: [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'stelz_*', resource: '*', effect: 'allow' },
      ],
    });
  },
  command: ({ ws, model, effort, prompt }) => ({
    argv: [
      'run',
      '--format',
      'json',
      '--standalone',
      '--auto',
      '--archived',
      '-m',
      `${model}#${effort}`,
      prompt,
    ],
    env: {
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_CONFIG_DIR: join(ws.path, 'config'),
      XDG_CONFIG_HOME: join(ws.path, 'config'),
    },
  }),
  read(value, out) {
    const event = object(value);
    const part = object(event.part);
    if (event.type === 'tool_use') {
      checkTool(out, part.tool ?? part.name, 'stelz_');
    }
    if (event.type === 'step_start') {
      out.finalAnswer = null;
    }
    if (event.type === 'text' && typeof part.text === 'string') {
      out.finalAnswer = (out.finalAnswer ?? '') + part.text;
    }
    if (event.type === 'step_finish') {
      const tokens = object(part.tokens);
      const cache = object(tokens.cache);
      addUsage(out, {
        inputTokens: count(tokens.input),
        outputTokens: count(tokens.output),
        reasoningTokens: count(tokens.reasoning),
        cacheReadTokens: count(cache.read),
        cacheWriteTokens: count(cache.write),
        costUsd:
          typeof part.cost === 'number' && part.cost > 0 ? part.cost : null,
      });
    }
    if (event.type === 'error') {
      out.error = 'harness_error';
    }
  },
};
