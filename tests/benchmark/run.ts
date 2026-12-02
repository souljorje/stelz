// Benchmark CLI. See docs/development/testing.md#agent-benchmark.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { loadTasks, runBatch } from './core.ts';
import { startFixture } from './fixtures/local.ts';
import { bbOpenCode } from './runners/bb-opencode.ts';
import { command } from './runners/contracts.ts';
import { createStelzStack } from './runners/stelz.ts';

const adapters = {
  agents: { 'bb-opencode': bbOpenCode },
  stacks: { stelz: createStelzStack },
};

function options(args: string[]) {
  const selected = {
    suite: 'local',
    agent: 'bb-opencode',
    model: 'opencode-go/deepseek-v4.1-flash',
    effort: 'low',
    stack: 'stelz',
  };
  const tasks: string[] = [];
  let repetitions = 1,
    timeoutSeconds = 300,
    list = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (flag === '--list') {
      list = true;
      continue;
    }
    const key = flag.slice(2) as keyof typeof selected;
    const numeric = flag === '--repetitions' || flag === '--timeout-seconds';
    if (
      flag !== '--task' &&
      !numeric &&
      (!flag.startsWith('--') || !Object.hasOwn(selected, key))
    ) {
      throw Error(`Unknown benchmark option: ${flag}.`);
    }
    const value = args[++index];
    if (!value || value.startsWith('--')) {
      throw Error(`Expected a value for ${flag}.`);
    }
    if (flag === '--task') {
      tasks.push(value);
    } else if (numeric) {
      const n = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
        throw Error(`Use a positive integer for ${flag}.`);
      }
      if (flag === '--repetitions') {
        repetitions = n;
      } else {
        timeoutSeconds = n;
      }
    } else {
      selected[key] = value;
    }
  }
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
  if (!/^[a-z0-9-]+$/.test(selected.suite) || !existsSync(directory)) {
    throw Error(`Unknown suite: ${selected.suite}.`);
  }
  const all = loadTasks(directory);
  for (const id of tasks) {
    if (!all.some((task) => task.id === id)) {
      throw Error(`Unknown task ID: ${id}. Run with --list.`);
    }
  }
  return {
    ...selected,
    tasks: all.filter((task) => !tasks.length || tasks.includes(task.id)),
    repetitions,
    timeoutSeconds,
    list,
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
      createFixture: config.suite === 'local' ? startFixture : undefined,
      runner: {
        agent: config.agent,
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
