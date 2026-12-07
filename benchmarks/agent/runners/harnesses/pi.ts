import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { writeReportJson } from '#benchmarks/shared/run-report.ts';

import {
  addUsage,
  array,
  count,
  type Harness,
  object,
  writeMcp,
} from './contracts.ts';

function endpoint() {
  const value =
    process.env.STELZ_BENCHMARK_PI_ENDPOINT ?? 'http://127.0.0.1:11234/v1';
  const url = URL.parse(value);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw Error('Pi needs a loopback MLX endpoint without credentials.');
  }
  return url.href.replace(/\/$/, '');
}
const smallWindow = 32768;
const agentDir = (path: string) => join(path, 'pi');

export const pi: Harness = {
  id: 'pi',
  binary: 'pi',
  efforts: () => ['off', 'low', 'medium', 'high'],
  async preflight(model) {
    if (!model.startsWith('mlx/') || model.length === 4) {
      throw Error('Pi requires --model mlx/<local model id>.');
    }
    const listing = await fetch(endpoint() + '/models', {
      signal: AbortSignal.timeout(3000),
    })
      .then(async (reply) => (reply.ok ? reply.json() : null))
      .catch(() => null);
    if (!listing) {
      throw Error('Pi could not read the local MLX model list.');
    }
    const entry = array(object(listing).data)
      .map(object)
      .find(({ id }) => id === model.slice(4));
    const window = count(
      entry?.context_window ??
        entry?.contextWindow ??
        entry?.max_model_len ??
        entry?.context_length,
    );
    return { contextWindow: window || smallWindow };
  },
  prepare(ws) {
    const path = agentDir(ws.path);
    const id = ws.model.slice(4);
    const contextWindow = ws.contextWindow ?? smallWindow;
    mkdirSync(path, { mode: 0o700 });
    writeMcp(path, ws.mcp, { exposure: 'direct' });
    writeReportJson(join(path, 'models.json'), {
      providers: {
        mlx: {
          baseUrl: endpoint(),
          api: 'openai-completions',
          apiKey: 'local',
          models: [
            {
              id,
              name: id,
              reasoning: true,
              input: ['text', 'image'],
              contextWindow,
              maxTokens: Math.min(4096, contextWindow),
            },
          ],
        },
      },
    });
    if (contextWindow <= smallWindow) {
      writeReportJson(join(path, 'settings.json'), {
        compaction: {
          modelOverrides: {
            [ws.model]: { reserveTokens: 10240, keepRecentTokens: 3000 },
          },
        },
      });
    }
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
    if (message.stopReason === 'error') {
      out.error = 'harness_error';
    }
  },
};
