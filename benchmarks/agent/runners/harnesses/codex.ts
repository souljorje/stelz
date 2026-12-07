import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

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
const builtins = new Set([
  'imagegen',
  'openai-docs',
  'skill-creator',
  'skill-installer',
  '.codex-system-skills.marker',
]);

export function codexExtras(path: string) {
  const extras: string[] = [];
  const directory = lstatSync(path, { throwIfNoEntry: false });
  if (!directory) {
    return extras;
  }
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    !lstatSync(dirname(path)).isDirectory()
  ) {
    return ['codex_home_unverified'];
  }
  if (
    ['AGENTS.md', 'AGENTS.override.md', 'plugins', 'hooks.json'].some((name) =>
      existsSync(join(path, name)),
    )
  ) {
    extras.push('codex_user_configuration');
  }
  const config = join(path, 'config.toml');
  if (existsSync(config)) {
    const settings = lstatSync(config).isFile()
      ? Bun.TOML.parse(readFileSync(config, 'utf8'))
      : { plugins: true };
    if (
      Object.hasOwn(settings, 'mcp_servers') ||
      Object.hasOwn(settings, 'plugins')
    ) {
      extras.push('codex_configured_extensions');
    }
  }
  const skills = join(path, 'skills');
  const system = join(skills, '.system');
  if (
    (existsSync(skills) &&
      (!lstatSync(skills).isDirectory() ||
        readdirSync(skills).some((name) => name !== '.system'))) ||
    (existsSync(system) &&
      (!lstatSync(system).isDirectory() ||
        readdirSync(system, { withFileTypes: true }).some(
          (entry) => entry.isSymbolicLink() || !builtins.has(entry.name),
        )))
  ) {
    extras.push('codex_user_skills');
  }
  return extras;
}

export const codex: Harness = {
  id: 'codex',
  binary: 'codex',
  efforts: () => ['low', 'medium', 'high', 'xhigh'],
  inspect: () => codexExtras(home),
  async preflight() {
    if (codexExtras(home).length) {
      throw Error('The benchmark Codex home contains extra configuration.');
    }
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
    const item = object(event.item);
    if (
      event.type === 'item.completed' &&
      item.type === 'agent_message' &&
      typeof item.text === 'string'
    ) {
      out.finalAnswer = item.text;
    }
    if (
      (event.type === 'item.started' || event.type === 'item.completed') &&
      item.type === 'mcp_tool_call' &&
      item.server !== 'stelz'
    ) {
      out.loadedExtras.add('other_mcp_server');
    }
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
