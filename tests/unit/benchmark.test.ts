import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  loadTasks,
  placeholders,
  render,
  type Result,
  runBatch,
  summarize,
} from '../../benchmarks/core.ts';
import { evaluate } from '../../benchmarks/evaluators/fixture-state.ts';
import { startFixture } from '../../benchmarks/fixtures/local.ts';
import {
  bbOpenCode,
  countInterventions,
  outOfScope,
  usageOf,
} from '../../benchmarks/runners/bb-opencode.ts';
import type {
  AgentAdapter,
  StackFactory,
  Task,
} from '../../benchmarks/runners/contracts.ts';
import {
  capabilities,
  createStelzStack,
} from '../../benchmarks/runners/stelz.ts';
import { Ajv2020 } from '../../benchmarks/schema/validator.ts';

const benchmark = join(import.meta.dir, '../../benchmarks');
const taskDirectory = join(benchmark, 'tasks/local');
const loadedTasks = loadTasks(taskDirectory);
const tasks = Object.fromEntries(loadedTasks.map((task) => [task.id, task]));
const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });
const validResult = ajv.compile(
  JSON.parse(
    readFileSync(join(benchmark, 'schema/result.schema.json'), 'utf8'),
  ),
);

type Site = ReturnType<typeof startFixture>;
const visit = (site: Site, path = '') =>
  fetch(new URL(path, site.url), { redirect: 'manual' });
const post = (
  site: Site,
  path: string,
  data: Record<string, string> | FormData,
  headers?: HeadersInit,
) =>
  fetch(new URL(path, site.url), {
    method: 'POST',
    body: data instanceof FormData ? data : new URLSearchParams(data),
    headers,
    redirect: 'manual',
  });
function withFixture(id: string, check: (site: Site, task: Task) => unknown) {
  return async () => {
    const site = startFixture(tasks[id]!);
    try {
      await check(site, tasks[id]!);
    } finally {
      await site.stop();
    }
  };
}
const login = (task: Task) => ({
  name: task.params!.username!,
  password: task.params!.password!,
});

test('task files validate, render fully, and name no stack or harness', async () => {
  expect(loadedTasks.map(({ id }) => id)).toEqual([
    'context-menu',
    'download',
    'dynamic-tabs',
    'long-form',
    'session-restart',
    'shortcut',
    'upload',
  ]);
  for (const task of loadedTasks) {
    const site = startFixture(task);
    try {
      const state = Object.keys(site.state());
      expect(state).toEqual(expect.arrayContaining(task.evaluation.checks));
      expect(typeof site.afterRestart === 'function').toBe(
        task.fixture === 'session-restart',
      );
      const values = placeholders(
        task,
        site.url,
        join(tmpdir(), 'benchmark-work'),
      );
      for (const { instruction } of task.phases) {
        const text = render(instruction, values);
        expect(text).not.toContain('{{');
        expect(text + task.evaluation.description).not.toMatch(
          /Stelz|OpenCode|\bBB\b|MCP|camofox/i,
        );
      }
    } finally {
      await site.stop();
    }
  }
  expect(() => render('Open {{link}}.', {})).toThrow('{{link}}');
  expect(
    render(
      tasks.upload!.phases[0]!.instruction,
      placeholders(tasks.upload!, 'u', '/w'),
    ),
  ).toContain('/w/inputs/benchmark-upload.bin');
});

test.each([
  { patch: { id: '../outside' }, error: 'Invalid task' },
  { patch: { id: 'different' }, error: 'Task ID must match the file name' },
  {
    patch: { inputFiles: { sample: { name: '../outside', base64: '' } } },
    error: 'Invalid task',
  },
  {
    patch: { evaluation: { ...tasks.upload!.evaluation, type: 'unknown' } },
    error: 'Invalid task',
  },
])(
  'task loader rejects unsafe or invalid task data (%o)',
  ({ patch, error }) => {
    const directory = mkdtempSync(join(tmpdir(), 'benchmark-task-'));
    try {
      writeFileSync(
        join(directory, 'upload.json'),
        JSON.stringify({ ...tasks.upload!, ...patch }),
      );
      expect(() => loadTasks(directory)).toThrow(error);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'session fixture requires one login, a saved checkpoint and the same cookie after restart',
  withFixture('session-restart', async (site, task) => {
    await visit(site);
    const signIn = await post(site, 'login', login(task));
    const cookie = signIn.headers.get('set-cookie')!.split(';')[0]!;
    expect(signIn.status).toBe(303);
    await post(site, 'save', {}, { cookie });
    await fetch(site.url + 'checkpoint', { headers: { cookie } });
    expect(site.state().sameSessionAfterRestart).toBe(false);
    site.afterRestart!();
    expect((await visit(site, 'checkpoint')).status).toBe(401);
    expect(site.state().sameSessionAfterRestart).toBe(false);
    expect(
      (await fetch(site.url + 'checkpoint', { headers: { cookie } })).status,
    ).toBe(200);
    expect(Object.values(site.state()).every(Boolean)).toBe(true);
    await post(site, 'login', login(task));
    expect(site.state().sameSessionAfterRestart).toBe(false);
  }),
);

test(
  'form fixture checks all three steps and the exact multiline report',
  withFixture('long-form', async (site, task) => {
    const { section, report } = task.params!;
    await visit(site);
    await post(site, '', { report: report! });
    await post(site, '', { section: section! });
    await post(site, '', { confirm: 'yes' });
    await post(site, '', { report: report + ' ' });
    expect(site.state()).toEqual({
      visited: true,
      orderedSteps: false,
      formTextExact: false,
    });
    await post(site, '', { report: report!.replaceAll('\n', '\r\n') });
    expect(site.state()).toEqual({
      visited: true,
      orderedSteps: false,
      formTextExact: true,
    });
    await post(site, '', { confirm: 'yes' });
    expect(site.state()).toEqual({
      visited: true,
      orderedSteps: true,
      formTextExact: true,
    });
  }),
);

test(
  'tab fixture requires the delayed action and both document identities',
  withFixture('dynamic-tabs', async (site) => {
    const document = async (path = '') => {
      const html = await (await visit(site, path)).text();
      return /const doc = "([a-f0-9-]+)";/.exec(html)![1]!;
    };
    const first = await document();
    const second = await document('second');
    expect(first).not.toBe(second);
    expect((await post(site, 'delayed', { document: first })).status).toBe(409);
    expect(
      (await post(site, 'second', { document: second, peer: first })).status,
    ).toBe(409);
    await Bun.sleep(1200);
    await post(site, 'delayed', { document: first });
    expect(
      (await post(site, 'second', { document: second, peer: second })).status,
    ).toBe(409);
    await post(site, 'second', { document: second, peer: first });
    expect((await post(site, 'finish', { document: second })).status).toBe(409);
    await post(site, 'finish', { document: first });
    expect(Object.values(site.state()).every(Boolean)).toBe(true);
  }),
);

test(
  'upload fixture requires the exact filename and binary bytes',
  withFixture('upload', async (site, task) => {
    const { name, base64 } = task.inputFiles!.sample!;
    const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
    const send = (data: Uint8Array<ArrayBuffer>, fileName: string) => {
      const form = new FormData();
      form.set('sample', new File([data], fileName));
      return post(site, '', form);
    };
    await visit(site);
    await send(bytes, 'wrong.bin');
    await send(new Uint8Array([1, 2]), name);
    expect(site.state().uploadExact).toBe(false);
    await send(bytes, name);
    expect(site.state().uploadExact).toBe(true);
  }),
);

test(
  'download fixture accepts only the fresh attachment value',
  withFixture('download', async (first, task) => {
    const second = startFixture(task);
    try {
      const html = await (await visit(first)).text();
      const attachment = await visit(first, 'attachment');
      expect(attachment.headers.get('content-disposition')).toBe(
        `attachment; filename="${task.params!.attachment}"`,
      );
      const value = (await attachment.text()).trim();
      const otherValue = (
        await (await visit(second, 'attachment')).text()
      ).trim();
      expect(otherValue).not.toBe(value);
      expect(html).not.toContain(value);
      await post(first, '', { value: otherValue });
      expect(first.state().attachmentMatched).toBe(false);
      await post(first, '', { value });
      expect(first.state().attachmentMatched).toBe(true);
    } finally {
      await second.stop();
    }
  }),
);

test(
  'shortcut fixture requires the specified key and modifiers',
  withFixture('shortcut', async (site, task) => {
    expect(task.params!.shortcut).toBe('Control+Shift+Y');
    await visit(site);
    const key = {
      key: 'y',
      ctrl: 'true',
      shift: 'true',
      alt: 'false',
      meta: 'false',
    };
    await post(site, 'shortcut', { ...key, shift: 'false' });
    await post(site, 'shortcut', { ...key, alt: 'true' });
    expect(site.state().shortcutMatched).toBe(false);
    await post(site, 'shortcut', key);
    expect(site.state().shortcutMatched).toBe(true);
  }),
);

test(
  'context-menu fixture verifies the selected action after the right click',
  withFixture('context-menu', async (site) => {
    await visit(site);
    await post(site, 'menu', { button: '0' });
    await post(site, 'approve', { action: 'approve' });
    expect(site.state()).toEqual({
      visited: true,
      menuOpened: false,
      menuAction: false,
    });
    await post(site, 'menu', { button: '2' });
    await post(site, 'approve', { action: 'other' });
    expect(site.state()).toEqual({
      visited: true,
      menuOpened: true,
      menuAction: false,
    });
    await post(site, 'approve', { action: 'approve' });
    expect(site.state().menuAction).toBe(true);
  }),
);

const completed = { status: 'completed', harnessRef: null, durationMs: 1 };
const evaluated = (
  overrides: {
    capabilities?: readonly string[];
    status?: Result['phases'][number]['status'];
    state?: Record<string, boolean>;
    humanInterventions?: number | null;
  } = {},
) =>
  evaluate(tasks.shortcut!, {
    environment: {
      capabilities: overrides.capabilities ?? ['key-combination'],
    },
    phases: [{ ...completed, status: overrides.status ?? 'completed' }],
    fixtureState: overrides.state ?? { visited: true, shortcutMatched: true },
    metrics: { humanInterventions: overrides.humanInterventions ?? 0 },
  } as Result);

test.each([
  ['auto', {}, 'auto', null],
  ['human-assisted', { humanInterventions: 1 }, 'human-assisted', null],
  ['unknown interventions', { humanInterventions: null }, 'auto', null],
  [
    'fixture_incomplete',
    { state: { visited: true, shortcutMatched: false } },
    'incomplete',
    'fixture_incomplete',
  ],
  ['failed', { status: 'failed' }, 'incomplete', 'failed'],
  ['timeout', { status: 'timeout' }, 'incomplete', 'timeout'],
  ['interrupted', { status: 'interrupted' }, 'incomplete', 'interrupted'],
  [
    'unsupported_capability',
    { capabilities: ['browser-restart'], status: 'not_run' },
    'incomplete',
    'unsupported_capability',
  ],
] as const)('fixture-state evaluator: %s', (_, overrides, outcome, reason) => {
  expect(evaluated(overrides)).toMatchObject({ outcome, reason });
});

const handle = 'private-test-handle';
const responseHandle = 'private-test-response-handle';
const fakeServer = join(
  import.meta.dir,
  '../../benchmarks/fixtures/fake-mcp-server.ts',
);
const usage = {
  inputTokens: 10,
  outputTokens: 5,
  reasoningTokens: 2,
  cacheReadTokens: 1,
  cacheWriteTokens: 2,
  totalTokens: 20,
  costUsd: null,
};

function fakeStack(calls: string[]): StackFactory {
  return () => ({
    environment: { stackVersion: 'test' },
    prepare: async () => ['browser-restart', 'key-combination'],
    start: async () => {
      calls.push('start');
      return {
        name: 'fake',
        command: [process.execPath, '--no-env-file', fakeServer],
        instructions: 'Fake stack notes.',
      };
    },
    restart: async () => {
      calls.push('restart');
      return { newInstance: true };
    },
    stop: async () => {
      calls.push('stop');
    },
  });
}

async function callTool(
  command: string[],
  expectedExit = 0,
  includeBadName = false,
) {
  const request = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'tab_click',
      arguments: {
        profileId: 'p',
        controlHandle: handle,
        tabId: 'echo-answer',
        text: `Copied ${handle} and ${responseHandle}.`,
      },
    },
  };
  const requests = [request];
  if (includeBadName) {
    requests.push({
      ...request,
      id: 2,
      params: {
        ...request.params,
        name: responseHandle,
        arguments: { ...request.params.arguments, tabId: 'bad-name' },
      },
    });
  }
  const child = Bun.spawn(command, {
    stdin: Buffer.from(
      requests.map((item) => JSON.stringify(item) + '\n').join(''),
    ),
    stdout: 'pipe',
  });
  const reply = JSON.parse(
    (await new Response(child.stdout).text()).split('\n')[0]!,
  );
  expect(await child.exited).toBe(expectedExit);
  return JSON.parse(reply.result.content[0].text).controlHandle;
}

function batch(
  agent: AgentAdapter,
  calls: string[],
  input: {
    tasks: Task[];
    repetitions?: number;
    signal?: AbortSignal;
    createStack?: StackFactory;
  },
) {
  return runBatch({
    repetitions: 1,
    signal: new AbortController().signal,
    createStack: fakeStack(calls),
    createFixture: startFixture,
    ...input,
    timeoutMs: 30_000,
    agent,
    runner: { agent: 'fake', stack: 'fake', model: 'm', effort: 'low' },
    gitCommit: 'fake-commit',
  });
}

function reports(directory: string) {
  const files: string[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        walk(child);
      } else {
        files.push(child);
      }
    }
  };
  walk(directory);
  return files;
}

test('core records unsupported tasks and drives a two-phase task through its lifecycle', async () => {
  const calls: string[] = [];
  const task = tasks['session-restart']!;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const phaseMetrics: Pick<
    Result['action_history'][number],
    'durationMs' | 'observationBytes'
  >[][] = [];
  let cookie = '';
  const agent: AgentAdapter = {
    harness: 'fake-harness',
    provider: null,
    async run({ instruction, mcp }) {
      calls.push('run');
      const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(instruction)![0];
      if (instruction.includes('Sign in')) {
        await fetch(url);
        const signIn = await fetch(new URL('login', url), {
          method: 'POST',
          body: new URLSearchParams(login(task)),
          redirect: 'manual',
        });
        cookie = signIn.headers.get('set-cookie')!.split(';')[0]!;
        await fetch(new URL('save', url), {
          method: 'POST',
          headers: { cookie },
        });
      } else {
        await fetch(new URL('checkpoint', url), { headers: { cookie } });
      }
      const acquired = await callTool(mcp.command, 0, true);
      expect(acquired).toBe(responseHandle);
      calls.push('agent-cleanup');
      return {
        status: 'completed',
        finalAnswer: `Checkpoint reached with ${handle} and ${acquired}.`,
        usage,
        humanInterventions: 0,
        harnessRef: `fake-${calls.length}`,
        cleanedUp: true,
      };
    },
  };
  const { directory, summaryPath, exitCode } = await batch(agent, calls, {
    tasks: [tasks.upload!, task],
    createStack(input) {
      return {
        ...fakeStack(calls)(input),
        async capturePhaseScreenshot(steps) {
          calls.push('capture');
          expect(steps.map(({ tool }) => tool)).toEqual([
            'tab_click',
            '[redacted]',
          ]);
          phaseMetrics.push(
            steps.map(({ durationMs, observationBytes }) => ({
              durationMs,
              observationBytes,
            })),
          );
          return { step: 0, png };
        },
      };
    },
  });
  try {
    expect(calls).toEqual([
      'start',
      'run',
      'agent-cleanup',
      'capture',
      'restart',
      'run',
      'agent-cleanup',
      'capture',
      'stop',
    ]);
    expect(exitCode).toBe(1);
    const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
    const upload: Result = read(join(directory, 'upload-1/result.json'));
    const session: Result = read(
      join(directory, 'session-restart-1/result.json'),
    );
    for (const result of [upload, session]) {
      expect(validResult(result), JSON.stringify(validResult.errors)).toBe(
        true,
      );
    }
    expect(upload).toMatchObject({
      outcome: 'incomplete',
      reason: 'unsupported_capability',
      phases: [{ status: 'not_run' }],
      usage: null,
      cleanup: { browserStopped: null, agentCleanedUp: null },
    });
    expect(upload.task).toContain('[fixture URL unavailable]');
    expect(upload.task).not.toContain('{{');
    expect(session).toMatchObject({
      task_id: 'session-restart',
      agent_final_answer: 'Checkpoint reached with [redacted] and [redacted].',
      outcome: 'auto',
      runner: { harness: 'fake-harness', provider: null, model: 'm' },
      environment: { gitCommit: 'fake-commit', stackVersion: 'test' },
      usage: { totalTokens: 40, costUsd: null },
      metrics: { toolCalls: 4, humanInterventions: 0 },
      lifecycle: [{ newInstance: true }],
      fixtureState: { browserRestarted: true, sameSessionAfterRestart: true },
      cleanup: {
        browserStopped: true,
        agentCleanedUp: true,
        workspaceRemoved: true,
      },
    });
    expect(session.task).toContain(`\n\nThe browser restarted`);
    expect(session.task).not.toContain('Fake stack notes.');
    const redactedArgs = {
      profileId: 'p',
      controlHandle: '[redacted]',
      text: 'Copied [redacted] and [redacted].',
    };
    expect(session.action_history).toEqual(
      phaseMetrics.flatMap(([first, second], phase) => [
        {
          ...first,
          step: 2 * phase,
          phase,
          tool: 'tab_click',
          arguments: { ...redactedArgs, tabId: 'echo-answer' },
          action_status: 'SUCCESS',
          screenshot: ['0000.png', '0002.png'][phase],
        },
        {
          ...second,
          step: 2 * phase + 1,
          phase,
          tool: '[redacted]',
          arguments: { ...redactedArgs, tabId: 'bad-name' },
          action_status: 'FAILED',
          screenshot: null,
        },
      ]),
    );
    expect(session.metrics.observationBytes).toBeGreaterThan(0);
    for (const { screenshot } of session.action_history) {
      if (screenshot) {
        expect(
          readFileSync(
            join(directory, 'session-restart-1/trajectory', screenshot),
          ),
        ).toEqual(png);
      }
    }
    expect(read(summaryPath)).toMatchObject({
      aborted: false,
      attempted: 1,
      tasks: [
        {
          task_id: 'upload',
          attempted: 0,
          unsupported: 1,
          completionRate: null,
        },
        { task_id: 'session-restart', complete: 1, tokens: { mean: 40 } },
      ],
    });
    for (const file of reports(directory)) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const contents = readFileSync(file, 'utf8');
      expect(contents).not.toContain(handle);
      expect(contents).not.toContain(responseHandle);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a recorder write failure fails the batch even when the attempt succeeds', async () => {
  const task = tasks.shortcut!;
  const agent: AgentAdapter = {
    harness: 'fake',
    provider: null,
    async run({ instruction, mcp }) {
      const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(instruction)![0];
      await fetch(url);
      const response = await fetch(new URL('shortcut', url), {
        method: 'POST',
        body: new URLSearchParams({
          key: 'y',
          ctrl: 'true',
          shift: 'true',
          alt: 'false',
          meta: 'false',
        }),
      });
      expect(response.ok).toBe(true);
      const out = mcp.command[mcp.command.indexOf('--out') + 1]!;
      mkdirSync(out);
      expect(await callTool(mcp.command, 1)).toBe(responseHandle);
      rmSync(out, { recursive: true });
      return { status: 'completed', finalAnswer: 'Done.', cleanedUp: true };
    },
  };
  const { directory, exitCode } = await batch(agent, [], { tasks: [task] });
  try {
    expect(exitCode).toBe(1);
    expect(
      JSON.parse(
        readFileSync(join(directory, 'shortcut-1/result.json'), 'utf8'),
      ),
    ).toMatchObject({
      outcome: 'auto',
      issues: ['trajectory_write_failed'],
      agent_final_answer: 'Done.',
      metrics: { toolCalls: 0 },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(['failed', 'interrupted'] as const)(
  'a %s preparation reports stack metadata without starting the browser',
  async (status) => {
    const calls: string[] = [];
    const controller = new AbortController();
    const agent: AgentAdapter = {
      harness: 'fake',
      provider: null,
      async run() {
        throw Error('Unexpected agent run');
      },
    };
    const { directory, exitCode } = await batch(agent, calls, {
      tasks: [tasks.shortcut!],
      signal: controller.signal,
      createStack(input) {
        const environment = {
          ...createStelzStack(input).environment,
          stackVersion: null as string | null,
        };
        return {
          ...fakeStack(calls)(input),
          environment,
          async prepare() {
            environment.stackVersion = 'partially prepared';
            if (status === 'interrupted') {
              controller.abort('interrupted_prepare');
            }
            throw Error('Preparation did not finish');
          },
        };
      },
    });
    try {
      expect(calls).toEqual([]);
      expect(exitCode).toBe(1);
      const result = JSON.parse(
        readFileSync(join(directory, 'shortcut-1/result.json'), 'utf8'),
      );
      expect(validResult(result), JSON.stringify(validResult.errors)).toBe(
        true,
      );
      expect(result).toMatchObject({
        outcome: 'incomplete',
        reason: status,
        environment: {
          capabilities: null,
          stelzVersion: null,
          browserBuild: null,
          profileSetup: null,
          networkMode: null,
          allowScripts: null,
          stackVersion: 'partially prepared',
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('an abort during a run stops the stack and writes a partial summary', async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const agent: AgentAdapter = {
    harness: 'fake',
    provider: null,
    async run({ mcp }) {
      calls.push('run');
      await callTool(mcp.command);
      controller.abort('interrupted_test');
      return {
        status: 'interrupted',
        finalAnswer: null,
        usage,
        cleanedUp: true,
      };
    },
  };
  const { directory, summaryPath, exitCode } = await batch(agent, calls, {
    tasks: [tasks.shortcut!],
    repetitions: 2,
    signal: controller.signal,
  });
  try {
    expect(calls).toEqual(['start', 'run', 'stop']);
    expect(exitCode).toBe(1);
    expect(JSON.parse(readFileSync(summaryPath, 'utf8'))).toMatchObject({
      aborted: true,
      interruption: 'interrupted_test',
      plannedAttempts: 2,
      attempted: 1,
      complete: 0,
      tasks: [
        { excluded: 1, completionRate: null, tokens: { observations: 0 } },
      ],
      mostExpensive: null,
      attempts: [{ outcome: 'incomplete', reason: 'interrupted' }],
    });
    expect(
      JSON.parse(
        readFileSync(join(directory, 'shortcut-1/result.json'), 'utf8'),
      ),
    ).toMatchObject({
      phases: [{ status: 'interrupted' }],
      action_history: [
        { step: 0, phase: 0, tool: 'tab_click', screenshot: null },
      ],
      usage: { totalTokens: 20 },
      rankingExclusions: ['interrupted'],
      cleanup: {
        agentCleanedUp: true,
        browserStopped: true,
        workspaceRemoved: true,
      },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(['start', 'agent'] as const)(
  'cleanup failure at %s stops the batch and retains its workspace',
  async (stage) => {
    const calls: string[] = [];
    const agent: AgentAdapter = {
      harness: 'fake',
      provider: null,
      async run() {
        calls.push('run');
        return { status: 'completed', finalAnswer: null, cleanedUp: false };
      },
    };
    let workspace = '';
    const createStack: StackFactory = (input) => {
      workspace = input.workspace;
      const stack = fakeStack(calls)(input);
      if (stage === 'agent') {
        return stack;
      }
      return {
        ...stack,
        async start() {
          calls.push('start');
          throw Error('failed after starting');
        },
        async stop() {
          await stack.stop();
          throw Error('unverified stop');
        },
      };
    };
    const { directory, exitCode, summaryPath } = await batch(agent, calls, {
      tasks: [tasks['session-restart']!],
      repetitions: 2,
      createStack,
    });
    try {
      expect(calls).toEqual(
        stage === 'start' ? ['start', 'stop'] : ['start', 'run', 'stop'],
      );
      expect(exitCode).toBe(1);
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      expect(summary).toMatchObject({ aborted: true, attempted: 1 });
      const result = JSON.parse(
        readFileSync(join(directory, summary.attempts[0].result), 'utf8'),
      );
      expect(result.cleanup).toEqual({
        browserStopped: stage !== 'start',
        agentCleanedUp: stage === 'start' ? null : false,
        workspaceRemoved: false,
      });
      expect(statSync(workspace).isDirectory()).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      if (workspace) {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  },
);

test.each(['failed', 'interrupted'] as const)(
  'BB returns %s and archives the thread',
  async (status) => {
    const workspace = mkdtempSync(join(tmpdir(), 'stelz-test-bb-'));
    const calls: string[] = [];
    const controller = new AbortController();
    const title = 'shortcut #1 phase 1';
    const thread = {
      providerId: 'acp-opencode',
      visibility: 'hidden',
      title: 'bench: ' + title,
    };
    const event =
      status === 'failed'
        ? { seq: 1, type: 'turn/failed', data: {} }
        : { seq: 1, type: 'turn/completed', data: { status: 'completed' } };
    const agent = bbOpenCode({
      async run(args) {
        const [, area, action, id] = args;
        calls.push(area === 'status' ? area : action!);
        if (action === 'output') {
          controller.abort('SIGTERM');
        }
        const reply = {
          status: {
            project: { id: 'p' },
            thread: { environment: { hostId: 'h' } },
          },
          spawn: { id: 'thr_test' },
          log: args[args.indexOf('--after-seq') + 1] === '0' ? [event] : [],
          show: { thread, environment: { path: workspace, hostId: 'h' } },
          output: { output: 'Done.' },
          interactions: [],
          archive: { threadId: id, archivedAt: 1 },
        }[area === 'status' ? area : action!];
        return JSON.stringify(reply ?? {});
      },
      database: join(workspace, 'missing.db'),
    });
    try {
      const run = await agent.run({
        instruction: 'Do the task.',
        mcp: { name: 'fake', command: ['true'], instructions: '' },
        model: 'm',
        effort: 'low',
        timeoutMs: 10_000,
        workspace,
        title,
        signal: controller.signal,
      });
      expect(run).toMatchObject({
        status,
        harnessRef: 'thr_test',
        cleanedUp: true,
      });
      expect(calls).toContain(status === 'failed' ? 'stop' : 'output');
      expect(calls.at(-1)).toBe('archive');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

test('usage counts cache and reasoning once and reports only metered cost', () => {
  const native = {
    model: null,
    tokens_input: 100,
    tokens_output: 20,
    tokens_reasoning: 7,
    tokens_cache_read: 50,
    tokens_cache_write: 0,
    cost: 0.25,
  };
  expect(usageOf(native, 'opencode-go')).toEqual({
    inputTokens: 100,
    outputTokens: 20,
    reasoningTokens: 7,
    cacheReadTokens: 50,
    cacheWriteTokens: 0,
    totalTokens: 177,
    costUsd: null,
  });
  expect(usageOf(native, 'metered').costUsd).toBe(0.25);
});

test('interventions count resolved approval decisions and user answers', () => {
  const approval = {
    status: 'resolved',
    resolution: { decision: 'allow_once' },
  };
  const answer = { status: 'resolved', resolution: { kind: 'user_answer' } };
  const pending = { ...approval, status: 'pending' };
  expect(countInterventions([])).toBe(0);
  expect(countInterventions([pending])).toBeNull();
  expect(countInterventions([approval])).toBe(1);
  expect(countInterventions([pending, approval, answer])).toBe(2);
});

test('out-of-scope detection allows only dispatcher calls in the server namespace', () => {
  const search = { tool: 'search', input: { namespace: 'stelz' } };
  const call = { tool: 'stelz.tab_click' };
  expect(
    outOfScope([{ name: 'execute', calls: [search, call] }], 'stelz'),
  ).toBe(false);
  expect(outOfScope([{ name: 'execute', calls: null }], 'stelz')).toBe(false);
  expect(outOfScope([{ name: 'bash', calls: null }], 'stelz')).toBe(true);
  expect(
    outOfScope(
      [
        {
          name: 'execute',
          calls: [{ ...search, input: { namespace: 'web' } }],
        },
      ],
      'stelz',
    ),
  ).toBe(true);
  expect(
    outOfScope([{ name: 'execute', calls: [{ tool: 'web.fetch' }] }], 'stelz'),
  ).toBe(true);
});

test('capabilities come from the live tool catalog', () => {
  const tool = (name: string, ...properties: string[]) => ({
    name,
    inputSchema: {
      properties: Object.fromEntries(properties.map((key) => [key, {}])),
    },
  });
  expect(capabilities([tool('tab_click'), tool('tab_press')])).toEqual([
    'browser-restart',
  ]);
  const drag = (...buttons: string[]) => ({
    name: 'tab_drag',
    inputSchema: { properties: { button: { enum: buttons } } },
  });
  expect(capabilities([tool('tab_drag')])).toEqual(['browser-restart']);
  expect(capabilities([drag('left')])).toEqual(['browser-restart']);
  expect(capabilities([drag('left', 'right')])).toEqual([
    'browser-restart',
    'context-click',
  ]);
  expect(
    capabilities([
      tool('tab_click', 'button'),
      tool('tab_press', 'key'),
      tool('tab_upload'),
      tool('tab_download'),
      tool('tab_read_download'),
    ]),
  ).toEqual(['browser-restart', 'key-combination', 'context-click']);
  expect(
    capabilities([
      tool('tab_press', 'shortcut'),
      tool('tab_click', 'mouseButton'),
      tool('tab_shortcut', 'key'),
      tool('tab_right_click', 'button'),
      { ...drag('right'), name: 'tab_drag_alias' },
    ]),
  ).toEqual(['browser-restart']);
});

const sample = (
  task_id: string,
  outcome: Result['outcome'],
  totalTokens: number | null,
  extra: Partial<Result> = {},
) => ({
  task_id,
  outcome,
  reason: null,
  phases: [completed] as Result['phases'],
  usage: { ...usage, totalTokens, costUsd: null },
  rankingExclusions: [],
  ...extra,
});

test('batch ranks completion rates and available comparable observations', () => {
  const summary = summarize([
    sample('upload', 'incomplete', 200),
    sample('shortcut', 'incomplete', 1000, {
      phases: [{ ...completed, status: 'timeout' }],
    }),
    sample('shortcut', 'auto', 100),
  ]);
  expect(summary.complete).toBe(1);
  expect(summary.incomplete).toBe(2);
  expect(summary.leastReliable).toEqual(['upload']);
  expect(summary.mostExpensive).toEqual({
    basis: 'tokens',
    mean: 200,
    tasks: ['upload'],
  });
  expect(summary.tasks[1]?.tokens.unavailable).toBe(1);
});

test('rankings omit excluded attempts and retain their outcomes in the totals', () => {
  const cost = (costUsd: number) => ({ ...usage, costUsd });
  const excluded = [
    sample('shortcut', 'incomplete', 1000, {
      usage: { ...cost(100), totalTokens: 1000 },
      rankingExclusions: ['out_of_scope_tool'],
    }),
    sample('download', 'auto', 2000, {
      usage: { ...cost(200), totalTokens: 2000 },
      rankingExclusions: ['out_of_scope_tool'],
    }),
  ];
  const eligible = [
    sample('shortcut', 'auto', 100, {
      usage: { ...cost(1), totalTokens: 100 },
    }),
    sample('long-form', 'incomplete', 50, {
      usage: { ...cost(2), totalTokens: 50 },
    }),
  ];
  expect(summarize([...excluded, ...eligible])).toMatchObject({
    attempted: 4,
    excluded: 2,
    complete: 2,
    incomplete: 2,
    leastReliable: ['long-form'],
    mostExpensive: { basis: 'costUsd', mean: 2, tasks: ['long-form'] },
    tasks: [
      {
        task_id: 'shortcut',
        attempted: 2,
        excluded: 1,
        completionRate: 1,
        tokens: { observations: 1, unavailable: 0, mean: 100 },
      },
      {
        completionRate: null,
        tokens: { observations: 0, unavailable: 0, mean: null },
      },
      {},
    ],
  });
  expect(summarize(excluded)).toMatchObject({
    attempted: 2,
    excluded: 2,
    leastReliable: [],
    mostExpensive: null,
  });
});
