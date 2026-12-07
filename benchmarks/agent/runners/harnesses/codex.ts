import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { benchmarkHome } from '#benchmarks/shared/run-report.ts';

import { addUsage, count, type Harness, object, stdio } from './contracts.ts';

const home = join(benchmarkHome, 'codex-home');
const blockedFeatures = [
  'features.shell_tool',
  'features.unified_exec',
  'features.multi_agent',
  'agents.enabled',
  'features.apps',
  'features.remote_plugin',
  'features.view_image',
];
export const codex: Harness = {
  id: 'codex',
  binary: 'codex',
  efforts: () => ['low', 'medium', 'high', 'xhigh'],
  async preflight() {
    if (!existsSync(join(home, 'auth.json'))) {
      throw Error(
        'The dedicated Codex home needs its user-created login link. Run ln -s ~/.codex/auth.json ~/.local/share/stelz-benchmarks/codex-home/auth.json.',
      );
    }
  },
  prepare(ws) {
    mkdirSync(join(ws.path, 'home'), { mode: 0o700 });
    mkdirSync(join(ws.path, 'work'), { mode: 0o700 });
  },
  command({ ws, model, effort, prompt }) {
    const { command, args } = stdio(ws.mcp);
    const config = [
      'model_reasoning_effort=' + effort,
      ...blockedFeatures.map((key) => key + '=false'),
      'web_search="disabled"',
      'mcp_servers.stelz.command=' + JSON.stringify(command),
      'mcp_servers.stelz.args=' + JSON.stringify(args),
      'mcp_servers.stelz.env={}',
      'mcp_servers.stelz.startup_timeout_sec=60',
      'mcp_servers.stelz.tool_timeout_sec=240',
    ];
    return {
      argv: [
        'exec',
        '--ignore-user-config',
        '--ephemeral',
        '--skip-git-repo-check',
        '--approve-for-me',
        '--json',
        '-m',
        model,
        ...config.flatMap((entry) => ['-c', entry]),
        prompt,
      ],
      cwd: join(ws.path, 'work'),
      env: { CODEX_HOME: home, HOME: join(ws.path, 'home') },
    };
  },
  read(value, out) {
    const event = object(value);
    if (event.type === 'turn.completed') {
      const usage = object(event.usage);
      const input = count(usage.input_tokens);
      const output = count(usage.output_tokens);
      const read = count(usage.cached_input_tokens);
      const write = count(usage.cache_write_input_tokens);
      const reasoning = count(usage.reasoning_output_tokens);
      addUsage(out, {
        inputTokens:
          input === null
            ? null
            : Math.max(0, input - (read ?? 0) - (write ?? 0)),
        outputTokens:
          output === null ? null : Math.max(0, output - (reasoning ?? 0)),
        cacheReadTokens: read,
        cacheWriteTokens: write,
        reasoningTokens: reasoning,
      });
    }
    if (event.type === 'turn.failed') {
      out.error = 'harness_error';
    }
  },
};
