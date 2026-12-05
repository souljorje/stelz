// Benchmark CLI. See docs/development/testing.md#agent-benchmark.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { startFixture } from '#benchmarks/agent/fixtures/local.ts';
import { bbOpenCode } from '#benchmarks/agent/runners/bb-opencode.ts';
import { command } from '#benchmarks/agent/runners/contracts.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import {
  isOpenPublic,
  openPublicTasks,
} from '#benchmarks/agent/tasks/open-public.ts';
import { publicTasks } from '#benchmarks/agent/tasks/public-sites.ts';

import { loadTasks, runBatch } from './core.ts';

const adapters = {
  agents: { 'bb-opencode': bbOpenCode },
  stacks: { stelz: createStelzStack },
};

function options(args: string[]) {
  const { values: selected, tokens } = parseArgs({
    args,
    strict: true,
    tokens: true,
    options: {
      suite: { type: 'string', default: 'local' },
      agent: { type: 'string', default: 'bb-opencode' },
      model: { type: 'string', default: 'opencode-go/deepseek-v4.1-flash' },
      effort: { type: 'string', default: 'low' },
      stack: { type: 'string', default: 'stelz' },
      task: { type: 'string', multiple: true, default: [] },
      repetitions: { type: 'string', default: '1' },
      'timeout-seconds': { type: 'string', default: '300' },
      'progress-log': { type: 'string' },
      list: { type: 'boolean', default: false },
    },
  });
  for (const token of tokens) {
    if (token.kind === 'option' && token.value === '') {
      throw Error(`Expected a value for ${token.rawName}.`);
    }
  }
  function positiveInteger(flag: 'repetitions' | 'timeout-seconds') {
    const value = selected[flag];
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
      throw Error(`Use a positive integer for --${flag}.`);
    }
    return n;
  }
  const tasks = selected.task;
  const repetitions = positiveInteger('repetitions');
  const timeoutSeconds = positiveInteger('timeout-seconds');
  for (const [kind, name] of [
    ['agents', selected.agent],
    ['stacks', selected.stack],
  ] as const) {
    if (!Object.hasOwn(adapters[kind], name)) {
      throw Error(
        `Unknown ${kind.slice(0, -1)}: ${name}. Use ${Object.keys(adapters[kind]).join(', ')}.`,
      );
    }
  }
  const directory = join(import.meta.dir, 'tasks', selected.suite);
  const isPublic = selected.suite === 'public-sites';
  if (
    !/^[a-z0-9-]+$/.test(selected.suite) ||
    (!isPublic && !existsSync(directory))
  ) {
    throw Error(`Unknown suite: ${selected.suite}.`);
  }
  const all = isPublic
    ? [...publicTasks(), ...openPublicTasks()]
    : loadTasks(directory);
  for (const id of tasks) {
    if (!all.some((task) => task.id === id)) {
      throw Error(`Unknown task ID: ${id}. Run with --list.`);
    }
  }
  const chosen = all.filter((task) =>
    tasks.length
      ? tasks.includes(task.id)
      : selected.list || !isOpenPublic(task.id),
  );
  if (
    !selected.list &&
    repetitions !== 1 &&
    chosen.some(({ id }) => isOpenPublic(id))
  ) {
    throw Error('Use one repetition for open public tasks.');
  }
  return {
    agent: selected.agent,
    stack: selected.stack,
    model: selected.model,
    effort: selected.effort,
    tasks: chosen,
    repetitions,
    timeoutSeconds,
    list: selected.list,
    progressLog: selected['progress-log'],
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
    const gitCommit =
      (await command(['git', 'rev-parse', 'HEAD']).catch(() => '')).trim() ||
      null;
    const { exitCode } = await runBatch({
      tasks: config.tasks,
      repetitions: config.repetitions,
      timeoutMs: config.timeoutSeconds * 1000,
      agent: adapters.agents[config.agent as keyof typeof adapters.agents](),
      createStack:
        adapters.stacks[config.stack as keyof typeof adapters.stacks],
      createFixture: startFixture,
      runner: {
        agent: config.agent,
        stack: config.stack,
        model: config.model,
        effort: config.effort,
      },
      gitCommit,
      signal: interruption.signal,
      progressLog: config.progressLog,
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
