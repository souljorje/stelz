import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { writeReportJson } from '#benchmarks/shared/run-report.ts';

import {
  addUsage,
  array,
  checkTool,
  count,
  type Harness,
  object,
  writeMcp,
} from './contracts.ts';

const endpoint = 'http://127.0.0.1:11234/v1';
const qwen = 'mlx-community/Qwen4-35B-A3B-oQ4e-mtp';
const agentDir = (path: string) => join(path, 'pi');

export const pi: Harness = {
  id: 'pi',
  binary: 'pi',
  efforts: () => ['off', 'low', 'medium', 'high'],
  async preflight() {
    const ready = await fetch(endpoint + '/models', {
      signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    if (!ready?.ok) {
      throw Error('Pi needs the local MLX server at 127.0.0.1:11234.');
    }
  },
  prepare(ws, mcp) {
    const path = agentDir(ws.path);
    mkdirSync(path, { mode: 0o700 });
    writeMcp(path, mcp, { exposure: 'direct' });
    writeReportJson(join(path, 'models.json'), {
      providers: {
        mlx: {
          baseUrl: endpoint,
          api: 'openai-completions',
          apiKey: 'local',
          models: [
            {
              id: qwen,
              name: 'Qwen4 35B',
              reasoning: true,
              input: ['text', 'image'],
              contextWindow: 32768,
              maxTokens: 4096,
            },
          ],
        },
      },
    });
    writeReportJson(join(path, 'settings.json'), {
      compaction: {
        modelOverrides: {
          ['mlx/' + qwen]: { reserveTokens: 10240, keepRecentTokens: 3000 },
        },
      },
    });
  },
  command: ({ ws, model, effort, prompt }) => ({
    argv: [
      '--agent-dir',
      agentDir(ws.path),
      '--model',
      model,
      '--thinking',
      effort,
      '--mode',
      'json',
      '-p',
      '--no-session',
      '--no-context-files',
      '--no-skills',
      '--no-builtin-tools',
      '--tools',
      ws.tools.map((name) => 'mcp__stelz__' + name).join(','),
      '--approve',
      prompt,
    ],
    env: { PI_OFFLINE: '1' },
  }),
  read(value, out) {
    const event = object(value);
    if (event.type === 'tool_execution_start') {
      checkTool(out, event.toolName, 'mcp__stelz__');
    }
    const message = object(event.message);
    if (event.type !== 'message_end' || message.role !== 'assistant') {
      return;
    }
    const usage = object(message.usage);
    addUsage(out, {
      inputTokens: count(usage.input),
      outputTokens: count(usage.output),
      cacheReadTokens: count(usage.cacheRead),
      cacheWriteTokens: count(usage.cacheWrite),
      costUsd:
        typeof object(usage.cost).total === 'number'
          ? (object(usage.cost).total as number)
          : null,
    });
    const text = array(message.content)
      .map(object)
      .filter(({ type }) => type === 'text')
      .map(({ text }) => (typeof text === 'string' ? text : ''))
      .join('');
    if (text) {
      out.finalAnswer = text;
    }
    if (message.stopReason === 'error') {
      out.error = 'harness_error';
    }
  },
};
