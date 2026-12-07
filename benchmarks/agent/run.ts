// Benchmark CLI. See docs/development/testing.md#agent-benchmark.
import { parseArgs } from 'node:util';

import { bbOpenCode } from '#benchmarks/agent/runners/bb-opencode.ts';
import { command } from '#benchmarks/agent/runners/contracts.ts';
import { directRunner, harnesses } from '#benchmarks/agent/runners/direct.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import { agentPresets, openAgent } from '#benchmarks/experiments.ts';

import { runBatch } from './core.ts';

const adapters = {
  agents: { ...harnesses, 'bb-opencode': null },
  stacks: { stelz: createStelzStack },
};

function options(args: string[]) {
  const { values: selected, tokens } = parseArgs({
    args,
    strict: true,
    tokens: true,
    options: {
      suite: { type: 'string' },
      scope: { type: 'string' },
      agent: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      stack: { type: 'string' },
      task: { type: 'string', multiple: true, default: [] },
      repetitions: { type: 'string' },
      'timeout-seconds': { type: 'string', default: '300' },
      list: { type: 'boolean', default: false },
    },
  });
  for (const token of tokens) {
    if (token.kind === 'option' && token.value === '') {
      throw Error(`Expected a value for ${token.rawName}.`);
    }
  }
  function positiveInteger(value: string, flag: string) {
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
      throw Error(`Use a positive integer for --${flag}.`);
    }
    return n;
  }
  if (
    selected.suite &&
    !['local', 'public-sites', 'open-public'].includes(selected.suite)
  ) {
    throw Error(`Unknown suite: ${selected.suite}.`);
  }
  const scope =
    selected.scope ??
    (selected.suite === 'public-sites' ? 'evaluation' : 'regression');
  if (!Object.hasOwn(agentPresets, scope)) {
    throw Error(`Unknown scope: ${scope}.`);
  }
  const preset = agentPresets[scope as keyof typeof agentPresets];
  const provider = selected.provider ?? selected.agent ?? preset.provider;
  const stack = selected.stack ?? preset.stack;
  const tasks = selected.task;
  const repetitions = positiveInteger(
    selected.repetitions ?? String(preset.repetitions),
    'repetitions',
  );
  const timeoutSeconds = positiveInteger(
    selected['timeout-seconds'],
    'timeout-seconds',
  );
  for (const [kind, name] of [
    ['agents', provider],
    ['stacks', stack],
  ] as const) {
    if (!Object.hasOwn(adapters[kind], name)) {
      throw Error(
        `Unknown ${kind.slice(0, -1)}: ${name}. Use ${Object.keys(adapters[kind]).join(', ')}.`,
      );
    }
  }
  const all =
    selected.suite === 'open-public'
      ? openAgent.tasks
      : selected.suite === 'public-sites'
        ? [
            ...agentPresets.evaluation.tasks,
            ...(selected.list || tasks.includes(openAgent.tasks[0]!.id)
              ? openAgent.tasks
              : []),
          ]
        : selected.suite === 'local'
          ? agentPresets.regression.tasks
          : preset.tasks;
  for (const id of tasks) {
    if (!all.some((task) => task.id === id)) {
      throw Error(`Unknown task ID: ${id}. Run with --list.`);
    }
  }
  return {
    driver: preset.driver,
    provider,
    stack,
    model: selected.model ?? preset.model,
    effort: selected.effort ?? preset.effort,
    tasks: all.filter((task) => !tasks.length || tasks.includes(task.id)),
    repetitions,
    timeoutSeconds,
    list: selected.list,
  };
}

async function main(args: string[]) {
  const config = options(args);
  if (config.list) {
    console.log(config.tasks.map(({ id }) => id).join('\n'));
    return 0;
  }
  delete process.env.STELZ_TEST_SEED_HOME;
  const interruption = new AbortController();
  const onInt = () => interruption.abort('interrupted_sigint');
  const onTerm = () => interruption.abort('interrupted_sigterm');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    const [gitCommit, agent] = await Promise.all([
      command(['git', 'rev-parse', 'HEAD'])
        .then((value) => value.trim())
        .catch(() => null),
      config.provider === 'bb-opencode'
        ? command(['bb', '--version']).then((value) => ({
            ...bbOpenCode(),
            harnessVersion: value.trim(),
          }))
        : directRunner(
            harnesses[config.provider as keyof typeof harnesses],
            config.model,
            config.effort,
          ),
    ]);
    const { exitCode } = await runBatch({
      tasks: config.tasks,
      repetitions: config.repetitions,
      timeoutMs: config.timeoutSeconds * 1000,
      agent,
      createStack:
        adapters.stacks[config.stack as keyof typeof adapters.stacks],
      runner: {
        agent: config.provider,
        stack: config.stack,
        model: config.model,
        effort: config.effort,
      },
      gitCommit,
      signal: interruption.signal,
    });
    return exitCode;
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

process.exitCode = await main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  return 2;
});
