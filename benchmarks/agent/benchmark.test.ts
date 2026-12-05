import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { evaluate } from '#benchmarks/agent/evaluators/fixture-state.ts';
import { startFixture } from '#benchmarks/agent/fixtures/local.ts';
import { monotonicMs } from '#benchmarks/agent/open-progress.ts';
import {
  journalIdentity,
  recordingPaths,
} from '#benchmarks/agent/recorder/mcp-proxy.ts';
import { fingerprints } from '#benchmarks/agent/recorder/redactions.ts';
import {
  bbOpenCode,
  countInterventions,
  outOfScope,
  usageOf,
} from '#benchmarks/agent/runners/bb-opencode.ts';
import {
  type AgentAdapter,
  type AgentRun,
  type BrowserStack,
  LifecycleFailure,
  type Task,
} from '#benchmarks/agent/runners/contracts.ts';
import { openPublicTasks } from '#benchmarks/agent/tasks/open-public.ts';
import {
  publicOutOfScopeTool,
  publicTasks,
} from '#benchmarks/agent/tasks/public-sites.ts';

import { handle, openFixtureClient } from './benchmark-mcp.ts';
import {
  type BatchInput,
  loadTasks,
  type Result,
  runBatch,
  summarize,
  validResult,
} from './core.ts';

const taskDirectory = join(import.meta.dir, 'tasks/local');
const loadedTasks = loadTasks(taskDirectory);
const tasks = Object.fromEntries(loadedTasks.map((task) => [task.id, task]));
const publicCases = Object.fromEntries(
  publicTasks().map((task) => [task.id, task]),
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

test.each([
  { patch: { id: '../outside' }, error: 'Invalid task' },
  { patch: { startUrl: 'https://example.test/' }, error: 'Invalid task' },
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

const completed = {
  status: 'completed' as const,
  harnessRef: null,
  durationMs: 1,
};
const usage = {
  inputTokens: 10,
  outputTokens: 5,
  reasoningTokens: 2,
  cacheReadTokens: 1,
  cacheWriteTokens: 2,
  totalTokens: 20,
  costUsd: 0.125,
};

test.each([
  [false, 0, 'incomplete', 'fixture_incomplete'],
  [true, 1, 'human-assisted', null],
] as const)(
  'fixture evaluator checks state %s with %i interventions',
  (matched, interventions, outcome, reason) => {
    const verdict = evaluate(
      tasks.shortcut!,
      {
        environment: { capabilities: ['key-combination'] },
        phases: [completed],
        metrics: {
          humanInterventions: interventions,
          observationBytes: 0,
          observationImages: 0,
        },
      },
      { visited: true, shortcutMatched: matched },
    );
    expect(verdict).toEqual({
      outcome,
      reason,
      checks: { visited: true, shortcutMatched: matched },
    });
  },
);

const done: AgentRun = {
  status: 'completed',
  finalAnswer: null,
  cleanedUp: true,
};

function fakeStack(overrides: Partial<BrowserStack> = {}): BrowserStack {
  return {
    environment: {},
    capabilities: ['browser-restart', 'key-combination'],
    prepare: async () => {},
    start: async () => ({
      name: 'fake',
      command: ['true'],
      instructions: 'Fake stack notes.',
    }),
    restart: async () => ({ newInstance: true }),
    stop: async () => {},
    ...overrides,
  };
}

async function checkBatch(
  input: Partial<BatchInput> & { run?: AgentAdapter['run'] },
  check: (
    result: Result,
    summary: Record<string, unknown>,
    batch: Awaited<ReturnType<typeof runBatch>>,
  ) => void,
) {
  const { run, ...config } = input;
  const task = config.tasks?.[0] ?? tasks.shortcut!;
  const batch = await runBatch({
    tasks: [task],
    repetitions: 1,
    timeoutMs: 30_000,
    signal: new AbortController().signal,
    createStack: () => fakeStack(),
    createFixture: () => ({
      url: 'http://fixture.test/',
      state: () =>
        Object.fromEntries(task.evaluation.checks.map((key) => [key, true])),
      stop() {},
    }),
    agent: { harness: 'fake', provider: null, run: run ?? (async () => done) },
    runner: { agent: 'fake', stack: 'fake', model: 'm', effort: 'low' },
    gitCommit: 'fake-commit',
    ...config,
  });
  try {
    const result = JSON.parse(
      readFileSync(join(batch.directory, `${task.id}-1/result.json`), 'utf8'),
    );
    const summary = JSON.parse(readFileSync(batch.summaryPath, 'utf8'));
    check(result, summary, batch);
  } finally {
    rmSync(batch.directory, { recursive: true, force: true });
  }
}

test.each([
  [
    'completed',
    'cleantalk-recaptcha',
    { verdict: 'PASS', score: 0, success: true, actionMatch: false },
  ],
  ['timeout', 'fingerprint-web-scraping', { verdict: 'FAIL' }],
] as const)(
  'the core evaluates privately after a public %s phase',
  async (status, id, verdict) => {
    const task = publicCases[id]!;
    const events: string[] = [];
    const privatePrefix = 'synthetic-private-';
    const tool = status === 'completed' ? privatePrefix + 'tool' : 'tab_click';
    const publicSite = { ...verdict, reason: 'Synthetic verdict.' };
    await checkBatch(
      {
        tasks: [task],
        createStack: () =>
          fakeStack({
            async start() {
              return {
                name: 'fake',
                command: ['true'],
                instructions: `${privatePrefix}profile ${privatePrefix}tab`,
              };
            },
            async evaluatePublicSite(input, deadline) {
              expect(input).toBe(task);
              expect(deadline).toBeGreaterThan(0);
              events.push('read');
              return publicSite;
            },
            async capturePhaseScreenshot() {
              events.push('capture');
              return null;
            },
            async stop() {
              events.push('stop');
            },
          }),
        async run({ mcp, instruction, omitFinalAnswer }) {
          expect(omitFinalAnswer).toBe(true);
          expect(instruction).toContain(task.startUrl!);
          expect(instruction).toContain(
            `${privatePrefix}profile ${privatePrefix}tab`,
          );
          expect(mcp.command.slice(4, 6)).toEqual([
            `--public-site=${id}`,
            '--',
          ]);

          const paths = recordingPaths(mcp.command[3]!);
          const journal = journalIdentity(
            statSync(paths.hashes, { bigint: true }),
          );
          writeFileSync(paths.status, `00\n+\n!\nv\nr\n-${journal}\n`);
          writeFileSync(
            paths.trajectory,
            JSON.stringify({
              tool,
              arguments: {
                controlHandle: privatePrefix + 'handle',
                tabId: privatePrefix + 'tab',
                token: privatePrefix + 'token',
              },
              status: 'error',
              durationMs: 1,
              observationBytes: 9,
              observationImages: 1,
            }) + '\n',
          );
          events.push('agent-cleaned');
          return {
            ...done,
            status,
            usage,
            finalAnswer: privatePrefix + 'answer',
            harnessRef: privatePrefix + 'session',
          };
        },
      },
      (result, summary, { directory, exitCode, summaryPath }) => {
        expect(events).toEqual(['agent-cleaned', 'read', 'stop']);
        expect(exitCode).toBe(1);
        expect(validResult(result)).toBe(true);
        expect(summary).toMatchObject({
          complete: 1,
          excluded: 1,
          sharedBrowserCleanup: {
            browserStopped: true,
            workspaceRemoved: true,
          },
        });
        expect(result).toMatchObject({
          outcome: 'auto',
          phases: [{ status, harnessRef: null }],
          agent_final_answer: null,
          publicSite,
          usage,
          issues: ['out_of_scope_tool'],
          rankingExclusions: ['out_of_scope_tool'],
        });
        expect(result.action_history).toEqual([
          {
            step: 0,
            phase: 0,
            tool: status === 'completed' ? publicOutOfScopeTool : 'tab_click',
            arguments: {},
            action_status: 'FAILED',
            durationMs: 1,
            observationBytes: 9,
            observationImages: 1,
            screenshot: null,
          },
        ]);
        const dir = join(directory, `${id}-1`);
        const files = readdirSync(dir).sort();
        expect(files).toEqual(['result.json', 'result.md']);
        for (const path of [
          ...files.map((file) => join(dir, file)),
          summaryPath,
          join(directory, 'summary.md'),
        ]) {
          expect(readFileSync(path, 'utf8')).not.toContain(privatePrefix);
        }
      },
    );
  },
);

test.each([
  [true, 4],
  [true, null],
  [false, null],
] as const)(
  'Neal waits without a phase cap and evaluates after an interrupt only with verified release (%s, final level %s)',
  async (released, finalLevel) => {
    const task = openPublicTasks().find(({ id }) => id === 'neal-not-a-robot')!;
    const operator = new AbortController();
    const calls: string[] = [];
    await checkBatch(
      {
        tasks: [task],
        signal: operator.signal,
        createStack: ({ workspace }) =>
          fakeStack({
            async start() {
              return {
                name: 'fake',
                command: [
                  process.execPath,
                  '--no-env-file',
                  join(import.meta.dir, 'benchmark-mcp.ts'),
                  join(workspace, 'fixture-requests'),
                  'open-interrupt',
                ],
                instructions: 'Private controller routing.',
                publicTarget: {
                  profileId: 'private-profile',
                  tabId: 'private-tab',
                },
              };
            },
            async evaluatePublicSite() {
              expect(operator.signal.aborted).toBe(true);
              calls.push('read');
              return { kind: 'neal-not-a-robot', level: finalLevel };
            },
            async stop() {
              expect(operator.signal.aborted).toBe(true);
              calls.push('stop');
            },
          }),
        async run({ mcp, signal, timeoutMs, restrictTools, onAgentEnd }) {
          expect(timeoutMs).toBeNull();
          expect(restrictTools).toBe(true);
          const paths = recordingPaths(mcp.command[3]!);
          if (released && finalLevel !== null) {
            const { child, call, send, receive } = openFixtureClient(
              mcp.command,
            );
            const args = {
              profileId: 'private-profile',
              tabId: 'private-tab',
              controlHandle: handle,
            };
            try {
              await call('profile_acquire', { profileId: args.profileId });
              await call('tab_navigate', { ...args, url: task.startUrl });
              await call('tab_snapshot', args);
              send('tools/call', {
                name: 'tab_click',
                arguments: { ...args, ref: 'e1' },
              });
              expect((await receive()).method).toBe('fixture/action-pending');
              operator.abort('interrupted_sigint');
              expect(signal.aborted).toBe(true);
              await onAgentEnd!();
              expect(await child.exited).toBe(0);
              expect(readFileSync(paths.status, 'utf8')).toContain('\nr\n');
              calls.push('cleaned');
              return { ...done, status: 'interrupted', usage };
            } finally {
              child.kill();
            }
          }
          const journal = journalIdentity(
            statSync(paths.hashes, { bigint: true }),
          );
          writeFileSync(
            paths.status,
            `00\n+\nv\n${released ? 'r' : 'x'}\n-${journal}\n`,
          );
          const at = monotonicMs();
          const rows = [
            { type: 'navigation', at },
            { type: 'call', at },
            { type: 'level', at, level: 3 },
          ];
          writeFileSync(
            paths.openEvents,
            rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
          );
          operator.abort('interrupted_sigint');
          expect(signal.aborted).toBe(true);
          calls.push('cleaned');
          return { ...done, status: 'interrupted', usage };
        },
      },
      (result, summary, { exitCode }) => {
        expect(calls).toEqual(
          released ? ['cleaned', 'read', 'stop'] : ['cleaned', 'stop'],
        );
        expect(exitCode).toBe(1);
        expect(validResult(result)).toBe(true);
        expect(result.publicSite).toBeUndefined();
        expect(result).toMatchObject({
          outcome: finalLevel === null ? 'incomplete' : 'auto',
          openTask: {
            highestLevel: finalLevel ?? 3,
            finalLevel,
            finalReadAvailable: finalLevel !== null,
            stopReason: 'operator_interrupt',
            toolCalls: finalLevel === null ? 1 : 4,
          },
        });
        expect(result.usage).toBeUndefined();
        expect(JSON.stringify(result)).not.toMatch(
          /private-profile|private-tab|Private controller routing/,
        );
        expect(summary).toMatchObject({
          sharedBrowserCleanup: {
            browserStopped: true,
            workspaceRemoved: true,
          },
        });
      },
    );
  },
);

test.each([
  ['recorder_cleanup_unverified', '00\n+\n', true],
  ['phase_control_unverified', '00\n+\nv\nx\n-ID\n', true],
  ['recorder_status_unavailable', null, true],
  ['agent_cleanup_unverified', '00\n', false],
] as const)(
  'public handoff requires verified cleanup (%s)',
  async (issue, receipt, cleanedUp) => {
    const events: string[] = [];
    let workDir: string | undefined;
    try {
      await checkBatch(
        {
          tasks: [publicCases.rebrowser!],
          repetitions: cleanedUp ? 1 : 2,
          createStack: () =>
            fakeStack({
              async evaluatePublicSite() {
                events.push('evaluate');
                throw Error('Unexpected evaluation');
              },
              async stop() {
                events.push('stop');
              },
            }),
          async run({ mcp, workspace }) {
            workDir = workspace;
            const { status, hashes } = recordingPaths(mcp.command[3]!);
            if (receipt === null) {
              rmSync(status);
            } else {
              writeFileSync(
                status,
                receipt.replace(
                  '-ID',
                  '-' + journalIdentity(statSync(hashes, { bigint: true })),
                ),
              );
            }
            return { ...done, cleanedUp };
          },
        },
        (result, summary, { exitCode }) => {
          expect(events).toEqual(['stop']);
          expect(summary).toMatchObject({
            attempted: 1,
            sharedBrowserCleanup: {
              browserStopped: true,
              workspaceRemoved: true,
            },
          });
          expect(exitCode).toBe(1);
          expect(existsSync(workDir!)).toBe(false);
          expect(result).toMatchObject({
            outcome: 'incomplete',
            publicSite: {
              verdict: 'INCONCLUSIVE',
              reason:
                issue === 'phase_control_unverified'
                  ? 'Control release is unverified.'
                  : `${cleanedUp ? 'Recorder' : 'Agent'} cleanup is unverified.`,
            },
            issues: [issue],
            rankingExclusions: [issue],
            cleanup: {
              agentCleanedUp: cleanedUp,
              browserStopped: null,
              workspaceRemoved: true,
            },
          });
        },
      );
    } finally {
      if (workDir) {
        rmSync(workDir, { recursive: true, force: true });
      }
    }
  },
);

test.each(['complete', 'interrupted', 'stop failure'] as const)(
  'the public batch shares a suite workspace and reports final cleanup (%s)',
  async (end) => {
    const controller = new AbortController();
    const events: string[] = [];
    let suiteWorkspace: string | undefined;
    const workspaces: string[] = [];
    try {
      await checkBatch(
        {
          tasks: [publicCases.rebrowser!],
          repetitions: 2,
          signal: controller.signal,
          createStack({ workspace }) {
            expect(suiteWorkspace).toBeUndefined();
            suiteWorkspace = workspace;
            return fakeStack({
              async prepare() {
                events.push('prepare');
              },
              async stop() {
                events.push('stop');
                if (end === 'stop failure') {
                  throw Error('Synthetic stop failure');
                }
              },
            });
          },
          async run({ workspace }) {
            workspaces.push(workspace);
            events.push('agent');
            if (end === 'interrupted') {
              controller.abort('synthetic interruption');
            }
            return done;
          },
        },
        (result, summary) => {
          const attempted = end === 'interrupted' ? 1 : 2;
          expect(events).toEqual([
            'prepare',
            ...Array.from({ length: attempted }, () => 'agent'),
            'stop',
          ]);
          expect(new Set(workspaces).size).toBe(attempted);
          expect(workspaces).not.toContain(suiteWorkspace);
          expect(workspaces.every((workspace) => !existsSync(workspace))).toBe(
            true,
          );
          expect(existsSync(suiteWorkspace!)).toBe(end === 'stop failure');
          expect(result.cleanup).toMatchObject({
            browserStopped: null,
            workspaceRemoved: true,
          });
          expect(summary).toMatchObject({
            attempted,
            aborted: end === 'interrupted',
            sharedBrowserCleanup: {
              browserStopped: end !== 'stop failure',
              workspaceRemoved: end !== 'stop failure',
            },
          });
        },
      );
    } finally {
      if (suiteWorkspace) {
        rmSync(suiteWorkspace, { recursive: true, force: true });
      }
    }
  },
);

test('a public script revocation failure is reported and stops the batch', async () => {
  const evidence = { phaseScriptsRevoked: false };
  const issue = 'script_revocation_unverified';
  await checkBatch(
    {
      tasks: [publicCases.rebrowser!],
      repetitions: 2,
      createStack: () =>
        fakeStack({
          async evaluatePublicSite() {
            throw new LifecycleFailure(issue, evidence);
          },
        }),
      async run({ mcp }) {
        const { status, hashes } = recordingPaths(mcp.command[3]!);
        const journal = journalIdentity(statSync(hashes, { bigint: true }));
        writeFileSync(status, `00\n+\nv\nr\n-${journal}\n`);
        return done;
      },
    },
    (result, summary, { exitCode }) => {
      expect(result).toMatchObject({
        publicSite: {
          verdict: 'INCONCLUSIVE',
          reason: 'Script revocation is unverified.',
        },
        lifecycle: [evidence],
        issues: [issue],
        rankingExclusions: [issue],
      });
      expect(summary).toMatchObject({
        attempted: 1,
        aborted: true,
        sharedBrowserCleanup: { browserStopped: true, workspaceRemoved: true },
      });
      expect(exitCode).toBe(1);
    },
  );
});

test('the core validates and reports two phases with an exact restart and private screenshots', async () => {
  const task = tasks['session-restart']!;
  const calls: string[] = [];
  const secret = 'synthetic-control-handle';
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  let restarted = false;
  let phase = 0;
  let deadline = 0;
  await checkBatch(
    {
      tasks: [task],
      createFixture: () => ({
        url: 'http://fixture.test/',
        afterRestart() {
          calls.push('fixture-restart');
          restarted = true;
        },
        state: () => ({
          visited: true,
          signedInOnce: true,
          firstCheckpoint: true,
          browserRestarted: restarted,
          sameSessionAfterRestart: restarted && phase === 2,
          privateState: true,
        }),
        stop() {
          calls.push('fixture-stop');
        },
      }),
      createStack: () => {
        const stack = fakeStack();
        return fakeStack({
          async start() {
            calls.push('start');
            return stack.start(task);
          },
          async restart() {
            calls.push('restart');
            return { newInstance: true };
          },
          async stop() {
            calls.push('stop');
          },
          async capturePhaseScreenshot(steps) {
            const { step } = steps[0]!;
            calls.push(`capture-${step}`);
            return { step, png };
          },
        });
      },
      async run({ instruction, mcp, timeoutMs }) {
        const index = phase++;
        calls.push(`run-${index}`);
        expect(instruction).toContain(
          index
            ? 'http://fixture.test/checkpoint'
            : 'Open http://fixture.test/',
        );
        expect(instruction).not.toContain('{{');
        if (!index) {
          deadline = timeoutMs!;
          await Bun.sleep(5);
        } else {
          expect(timeoutMs).toBeLessThan(deadline);
          expect(restarted).toBe(true);
        }
        const paths = recordingPaths(mcp.command[3]!);
        const id = journalIdentity(statSync(paths.hashes, { bigint: true }));
        writeFileSync(paths.status, `00\n+\n-${id}\n`);
        if (!index) {
          writeFileSync(
            paths.hashes,
            fingerprints({ controlHandle: secret }).join('\n') + '\n',
          );
        }
        writeFileSync(
          paths.trajectory,
          JSON.stringify({
            tool: 'tab_navigate',
            arguments: { tabId: 't', note: secret },
            status: 'success',
            durationMs: 1,
            observationBytes: 9,
            observationImages: index,
          }) + '\n',
        );
        calls.push(`agent-cleanup-${index}`);
        return { ...done, usage, finalAnswer: `Done with ${secret}` };
      },
    },
    (result, _, { directory, exitCode }) => {
      expect(validResult(result)).toBe(true);
      expect(exitCode).toBe(0);
      expect(calls).toEqual([
        'start',
        'run-0',
        'agent-cleanup-0',
        'capture-0',
        'restart',
        'fixture-restart',
        'run-1',
        'agent-cleanup-1',
        'capture-1',
        'fixture-stop',
        'stop',
      ]);
      expect(result.outcome).toBe('auto');
      expect(result.evaluation.checks).toEqual(
        Object.fromEntries(task.evaluation.checks.map((key) => [key, true])),
      );
      expect(result.phases.map(({ status }) => status)).toEqual([
        'completed',
        'completed',
      ]);
      expect(result.lifecycle).toEqual([{ newInstance: true }]);
      expect(result.agent_final_answer).toBe('Done with [redacted]');
      expect(result.usage).toEqual({
        inputTokens: 20,
        outputTokens: 10,
        reasoningTokens: 4,
        cacheReadTokens: 2,
        cacheWriteTokens: 4,
        totalTokens: 40,
        costUsd: 0.25,
      });
      expect(result.metrics.observationBytes).toBe(18);
      expect(result.metrics.observationImages).toBe(1);
      expect(
        result.action_history.map(({ step, phase, screenshot }) => [
          step,
          phase,
          screenshot,
        ]),
      ).toEqual([
        [0, 0, '0000.png'],
        [1, 1, '0001.png'],
      ]);
      for (const step of result.action_history) {
        const path = join(
          directory,
          'session-restart-1/trajectory',
          step.screenshot!,
        );
        expect(readFileSync(path)).toEqual(png);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(step.arguments.note).toBe('[redacted]');
      }
    },
  );
});

test('the core skips an unsupported task before fixture or browser startup', async () => {
  await checkBatch(
    {
      tasks: [tasks.upload!],
      createFixture() {
        throw Error('Unexpected fixture');
      },
      createStack: () =>
        fakeStack({
          async start() {
            throw Error('Unexpected browser');
          },
        }),
    },
    (result, _, { exitCode }) => {
      expect(exitCode).toBe(1);
      expect(result.reason).toBe('unsupported_capability');
      expect(result.phases[0]?.status).toBe('not_run');
      expect(result).not.toHaveProperty('usage');
    },
  );
});

test('the core renders an opaque file reference from the stack', async () => {
  const instruction = 'Attach {{files.sample}} at {{url}}.';
  const task = { ...tasks.upload!, instruction };
  const reference = 'fake:sample#1';
  const rendered = `Attach ${reference} at http://fixture.test/.`;
  await checkBatch(
    {
      tasks: [task],
      createStack: () => {
        const stack = fakeStack({ capabilities: task.requires });
        return {
          ...stack,
          async start(input) {
            expect(input.inputFiles).toEqual(task.inputFiles);
            return {
              ...(await stack.start(input)),
              fileReferences: { sample: reference },
            };
          },
        };
      },
      async run({ instruction }) {
        expect(instruction).toEndWith(rendered);
        return done;
      },
    },
    (result, _, { exitCode }) => {
      expect(exitCode).toBe(0);
      expect(result.task).toBe(rendered);
    },
  );
});

test.each([
  'trajectory failure',
  'journal failure',
  'unfinished receipt',
  'missing receipt',
  'wrong journal',
] as const)(
  'the core verifies recorder status %s before writing free text',
  async (flag) => {
    const redactionFailed = flag !== 'trajectory failure';
    const answer = redactionFailed ? 'Used an unjournaled handle.' : 'Done.';
    await checkBatch(
      {
        async run({ mcp }) {
          const { status, trajectory, hashes } = recordingPaths(
            mcp.command[3]!,
          );
          const id = journalIdentity(statSync(hashes, { bigint: true }));
          writeFileSync(
            status,
            {
              'trajectory failure': `10\n+\n-${id}\n`,
              'journal failure': '01\n+\n',
              'unfinished receipt': '00\n+\n',
              'missing receipt': '00\n',
              'wrong journal': `00\n+\n-0:${id}\n`,
            }[flag],
          );
          writeFileSync(
            trajectory,
            JSON.stringify({
              tool: 'unsafe tool',
              arguments: { text: 'unsafe argument' },
              status: 'success',
              durationMs: 1,
              observationBytes: 0,
              observationImages: 0,
            }),
          );
          return { ...done, finalAnswer: answer };
        },
      },
      (result, _, { exitCode }) => {
        expect(exitCode).toBe(1);
        expect(result.outcome).toBe('auto');
        expect(result.issues).toEqual([
          redactionFailed
            ? 'answer_redaction_unavailable'
            : 'trajectory_write_failed',
        ]);
        expect(result.agent_final_answer).toBe(redactionFailed ? null : answer);
        if (redactionFailed) {
          expect(result.action_history[0]).toMatchObject({
            tool: '[redacted]',
            arguments: {},
          });
        }
      },
    );
  },
);

test.each(['failed', 'interrupted', 'timeout'] as const)(
  'the core handles a %s phase and stops the browser',
  async (status) => {
    const controller = new AbortController();
    let stopped = false;
    const task = tasks['session-restart']!;
    await checkBatch(
      {
        tasks: [task],
        signal: controller.signal,
        createStack: () =>
          fakeStack({
            async restart() {
              throw Error('Unexpected restart');
            },
            async stop() {
              stopped = true;
            },
          }),
        async run() {
          if (status === 'interrupted') {
            controller.abort('interrupted_test');
          }
          return { ...done, status };
        },
      },
      (result, summary, { exitCode }) => {
        expect(exitCode).toBe(1);
        expect(stopped).toBe(true);
        expect(result.reason).toBe(status);
        expect(result.phases[1]?.status).toBe('not_run');
        expect(result.cleanup.workspaceRemoved).toBe(true);
        if (status === 'interrupted') {
          expect(result.rankingExclusions).toEqual(['interrupted']);
          expect(summary.interruption).toBe('interrupted_test');
        }
      },
    );
  },
);

test('an unverified stop after failed startup retains the workspace and stops the batch', async () => {
  let workspace = '';
  try {
    await checkBatch(
      {
        repetitions: 2,
        createStack(input) {
          workspace = input.workspace;
          return fakeStack({
            async start() {
              throw Error('Startup failed');
            },
            async stop() {
              throw Error('Stop unverified');
            },
          });
        },
      },
      (result, summary, { exitCode }) => {
        expect(exitCode).toBe(1);
        expect(summary).toMatchObject({ aborted: true, attempted: 1 });
        expect(result.issues).toEqual([
          'start_failed',
          'browser_stop_unverified',
        ]);
        expect(result.cleanup.workspaceRemoved).toBe(false);
        expect(statSync(workspace).isDirectory()).toBe(true);
      },
    );
  } finally {
    if (workspace) {
      rmSync(workspace, { recursive: true, force: true });
    }
  }
});

test.each([
  'completed',
  'uncapped',
  'failed',
  'interrupted',
  'timeout',
  'missed-failure',
  'lost',
  'unowned',
  'post-stop-unowned',
  'post-stop-show-failed',
] as const)(
  'BB handles %s with bounded waits and verified cleanup',
  async (scenario) => {
    const workspace = realpathSync(
      mkdtempSync(join(tmpdir(), 'stelz-test-bb-')),
    );
    const calls: string[] = [];
    const controller = new AbortController();
    const id = 'thr_test';
    const title = 'shortcut #1 phase 1';
    const deadlineElapsed =
      scenario === 'timeout' || scenario === 'missed-failure';
    const uncapped = scenario === 'uncapped';
    const postStopUnverified =
      scenario === 'post-stop-unowned' || scenario === 'post-stop-show-failed';
    let stopped = false;
    let startedAt = 0;
    let stoppedAt = 0;
    let cancelled = false;
    let recorderDrained = false;
    const thread = {
      id,
      projectId: 'p',
      providerId: 'acp-opencode',
      visibility: 'hidden',
      title: '',
    };
    const agent = bbOpenCode({
      async run(args, config) {
        const [, area, action] = args;
        if (area === 'status') {
          return JSON.stringify({
            project: { id: 'p' },
            thread: { environment: { hostId: 'h' } },
          });
        }
        calls.push(action!);
        switch (action) {
          case 'spawn':
            if (uncapped) {
              expect(config?.timeout).toBe(60_000);
              const workspaceConfig = JSON.parse(
                readFileSync(join(workspace, 'opencode.json'), 'utf8'),
              );
              expect(workspaceConfig).toMatchObject({
                permissions: [
                  { action: '*', resource: '*', effect: 'deny' },
                  { action: 'execute', resource: '*', effect: 'allow' },
                  { action: 'fake_*', resource: '*', effect: 'allow' },
                ],
                policies: [
                  { action: 'tool.use', resource: 'shell:*', effect: 'deny' },
                ],
              });
            }
            thread.title = args[args.indexOf('--title') + 1]!;
            startedAt = Date.now();
            if (scenario === 'lost' || scenario === 'unowned') {
              throw Error('Lost spawn response');
            }
            return JSON.stringify({ id });
          case 'list':
            expect(args).toContain('--project');
            expect(args).toContain('--machine');
            return JSON.stringify([thread]);
          case 'wait': {
            if (uncapped) {
              expect(config?.timeout).toBeGreaterThan(0);
              expect(config?.timeout).toBeLessThanOrEqual(60_000);
            }
            const eventType = args[args.indexOf('--event') + 1];
            if (
              eventType === 'turn/completed' &&
              (scenario === 'failed' ||
                scenario === 'completed' ||
                uncapped ||
                postStopUnverified)
            ) {
              // Completion from an automatic retry can win the CLI race.
              return JSON.stringify({
                threadId: id,
                matched: true,
                target: { kind: 'event', eventType },
              });
            }
            if (deadlineElapsed) {
              await Bun.sleep(config!.timeout! + 1);
              throw Error('CLI timed out');
            }
            const signal = config!.signal!;
            return new Promise((_, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  cancelled = true;
                  reject(signal.reason);
                },
                { once: true },
              );
              if (scenario === 'interrupted' && eventType === 'turn/failed') {
                controller.abort('interrupted_test');
              }
            });
          }
          case 'log': {
            const failed = {
              seq: 1,
              createdAt: scenario === 'timeout' ? stoppedAt : startedAt,
              type: 'turn/failed',
              data: {},
            };
            const completed = {
              seq: 2,
              createdAt: startedAt,
              type: 'turn/completed',
              data: { status: 'completed' },
            };
            return JSON.stringify(
              scenario === 'failed'
                ? [failed, completed]
                : scenario === 'completed' || uncapped || postStopUnverified
                  ? [completed]
                  : deadlineElapsed
                    ? [failed]
                    : [],
            );
          }
          case 'output':
            return JSON.stringify({ output: 'Done.' });
          case 'show':
            if (stopped && scenario === 'post-stop-show-failed') {
              throw Error('Lost ownership check response');
            }
            return JSON.stringify({
              thread: { ...thread, status: stopped ? 'error' : 'active' },
              environment: {
                path:
                  scenario === 'unowned' ||
                  (stopped && scenario === 'post-stop-unowned')
                    ? tmpdir()
                    : workspace,
                hostId: 'h',
              },
            });
          case 'stop':
            if (scenario === 'interrupted') {
              expect(recorderDrained).toBe(true);
            }
            stopped = true;
            stoppedAt = Date.now();
            return '{}';
          case 'interactions':
            return '[]';
          case 'archive':
            return JSON.stringify({ threadId: id, archivedAt: 1 });
          default:
            throw Error(`Unexpected BB command ${action}`);
        }
      },
      database: join(workspace, 'missing.db'),
    });
    try {
      const run = await agent.run({
        instruction: 'Do the task.',
        mcp: { name: 'fake', command: ['true'], instructions: '' },
        model: 'm',
        effort: 'low',
        timeoutMs: uncapped ? null : deadlineElapsed ? 100 : 10_000,
        restrictTools: uncapped,
        omitFinalAnswer: uncapped,
        workspace,
        title,
        signal: controller.signal,
        ...(scenario === 'interrupted' && {
          async onAgentEnd() {
            await Bun.sleep(1);
            recorderDrained = true;
          },
        }),
      });
      expect(thread.title).toMatch(
        /^bench: shortcut #1 phase 1 \([a-f0-9-]+\)$/,
      );
      if (scenario === 'unowned') {
        expect(run.cleanedUp).toBe(false);
        expect(calls).not.toContain('stop');
        expect(calls).not.toContain('archive');
        return;
      }
      if (postStopUnverified) {
        expect(stopped).toBe(true);
        expect(run.cleanedUp).toBe(false);
        expect(run.issues).toContain('thread_ownership_unverified');
        expect(calls).not.toContain('archive');
        return;
      }
      expect(run.status).toBe(
        scenario === 'lost' || scenario === 'missed-failure'
          ? 'failed'
          : uncapped
            ? 'completed'
            : scenario,
      );
      expect(run.cleanedUp).toBe(true);
      expect(calls.filter((action) => action === 'log')).toHaveLength(1);
      expect(calls.includes('output')).toBe(scenario === 'completed');
      expect(run.finalAnswer).toBe(scenario === 'completed' ? 'Done.' : null);
      expect(stopped).toBe(true);
      expect(calls.at(-1)).toBe('archive');
      if (
        scenario === 'completed' ||
        uncapped ||
        scenario === 'failed' ||
        scenario === 'interrupted'
      ) {
        expect(cancelled).toBe(true);
      }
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
    sample('shortcut', 'incomplete', 300, {
      phases: [{ ...completed, status: 'timeout' }],
    }),
    sample('long-form', 'incomplete', 50, {
      usage: { ...cost(2), totalTokens: 50 },
    }),
  ];
  expect(summarize([...excluded, ...eligible])).toMatchObject({
    attempted: 5,
    excluded: 2,
    complete: 2,
    incomplete: 3,
    tasks: [
      {
        task_id: 'shortcut',
        attempted: 3,
        excluded: 1,
        completionRate: 0.5,
        tokens: { observations: 1, unavailable: 1, mean: 100 },
        costUsd: { observations: 1, unavailable: 1, mean: 1 },
      },
      {
        completionRate: null,
        tokens: { observations: 0, unavailable: 0, mean: null },
      },
      {},
    ],
  });
});
