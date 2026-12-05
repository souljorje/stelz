import { expect, spyOn, test } from 'bun:test';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

import {
  handoffChecks,
  type HandoffEvent,
} from '#benchmarks/agent/evaluators/handoff.ts';
import { startFixture } from '#benchmarks/agent/fixtures/local.ts';
import {
  journalIdentity,
  recordingPaths,
} from '#benchmarks/agent/recorder/mcp-proxy.ts';
import type {
  Fixture,
  TrajectoryStep,
} from '#benchmarks/agent/runners/contracts.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';

import { loadTasks, type Result, runBatch } from './core.ts';

const tasks = loadTasks(join(import.meta.dir, 'tasks/handoff'));
const passPage = ['page-loaded', 'checkbox-clicked'] as const;
const challengePage = [...passPage, 'challenge-shown'] as const;
const operatorSteps = ['paused', 'operator-completed', 'resumed'] as const;
const eventLog = (...kinds: HandoffEvent['kind'][]): HandoffEvent[] =>
  kinds.map((kind, index) => ({ kind, sequence: index + 1 }));

function post(url: URL, name = 'Bench User') {
  return fetch(url, { method: 'POST', body: new URLSearchParams({ name }) });
}

// Run the fixture's own handlers with a synchronous XHR stub. Deliver exactly
// the emitted requests to the loopback servers without starting a browser.
function pageHandlers(html: string, url: URL, embedded: boolean) {
  const callbacks = new Map<string, (event: { isTrusted: boolean }) => void>();
  const pending: Request[] = [];
  const window = { parent: {} };
  if (!embedded) {
    window.parent = window;
  }
  const document = {
    getElementById(id: string) {
      return {
        hidden: true,
        addEventListener(
          name: string,
          handler: (event: { isTrusted: boolean }) => void,
          capture?: boolean,
        ) {
          if (id === 'manual') {
            expect(capture).toBe(true);
          }
          callbacks.set(`${id}:${name}`, handler);
        },
      };
    },
  };
  class Xhr {
    status = 204;
    requestUrl?: URL;
    headers = new Headers();
    open(method: string, path: string, async: boolean) {
      expect([method, async]).toEqual(['POST', false]);
      this.requestUrl = new URL(path, url);
      expect(this.requestUrl.origin).toBe(url.origin);
    }
    setRequestHeader(name: string, value: string) {
      this.headers.set(name, value);
    }
    send() {
      pending.push(
        new Request(this.requestUrl!, {
          method: 'POST',
          headers: this.headers,
        }),
      );
    }
  }
  new Function(
    'window',
    'document',
    'XMLHttpRequest',
    'setInterval',
    html.match(/<script>([\s\S]+)<\/script>/)![1]!,
  )(window, document, Xhr, () => 1);
  const flush = async () => {
    for (const request of pending.splice(0)) {
      expect((await fetch(request)).status).toBe(204);
    }
  };
  return {
    flush,
    async click(id: string, isTrusted = true) {
      callbacks.get(`${id}:click`)?.({ isTrusted });
      await flush();
    },
  };
}

async function visit(site: Fixture, variant: string) {
  const url = new URL(site.url);
  expect(url.search).toBe(`?variant=${variant}`);
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const html = await response.text();
  await pageHandlers(html, url, false).flush();
  const frame = new URL(html.match(/<iframe[^>]+src="([^"]+)"/)![1]!);
  expect(frame.origin).not.toBe(url.origin);
  expect(frame.hostname).toBe(url.hostname);
  expect(frame.search).toBe(url.search);
  const embedded = await fetch(frame, {
    headers: { 'sec-fetch-dest': 'iframe' },
  });
  expect(embedded.status).toBe(200);
  return { frame, html: await embedded.text(), submit: new URL('submit', url) };
}

test('the fixture requires an embedded click, authenticated completion, resume, and a valid form', async () => {
  const site = startFixture(
    tasks.find(({ postHandoffInstruction }) => postHandoffInstruction)!,
  );
  const handoff = site.handoff!;
  const signal = AbortSignal.timeout(5_000);
  try {
    const { frame, html, submit } = await visit(site, 'challenge');
    for (const url of [new URL(site.url), new URL(frame)]) {
      for (const search of ['', '?variant=pass']) {
        url.search = search;
        expect(
          (await fetch(url, { headers: { 'sec-fetch-dest': 'iframe' } }))
            .status,
        ).toBe(404);
      }
    }
    expect(
      (await fetch(frame, { headers: { 'sec-fetch-dest': 'document' } }))
        .status,
    ).toBe(403);
    await pageHandlers(html, frame, false).click('verification-checkbox');
    const embedded = pageHandlers(html, frame, true);
    await embedded.click('verification-checkbox', false);
    expect(handoff.events()).toEqual(eventLog('page-loaded'));

    await embedded.click('verification-checkbox');
    expect(handoff.events()).toEqual(eventLog(...challengePage));
    await expect(handoff.complete(signal)).rejects.toThrow('completion failed');
    handoff.paused();
    expect((await post(new URL('operator', frame))).status).toBe(403);
    expect(handoff.events()).toEqual(eventLog(...challengePage, 'paused'));
    await handoff.complete(signal);
    await expect(handoff.complete(signal)).rejects.toThrow('completion failed');
    expect((await post(submit)).status).toBe(409);
    handoff.resumed();
    expect((await post(submit, 'Wrong Name')).status).toBe(409);
    expect((await post(submit)).status).toBe(200);
    expect((await post(submit)).status).toBe(409);
    expect(handoff.events()).toEqual(
      eventLog(...challengePage, ...operatorSteps, 'submit-accepted'),
    );
  } finally {
    await site.stop();
  }
});

test.each([
  { reason: 'missing verification', clicked: false },
  { reason: 'a challenge click', clicked: true },
])('the operator rejects $reason after pause', async ({ clicked }) => {
  const site = startFixture(
    tasks.find(({ postHandoffInstruction }) => postHandoffInstruction)!,
  );
  try {
    const { frame, html } = await visit(site, 'challenge');
    const embedded = pageHandlers(html, frame, true);
    if (clicked) {
      await embedded.click('verification-checkbox');
    }
    site.handoff!.paused();
    if (clicked) {
      await embedded.click('manual');
    }
    await expect(
      site.handoff!.complete(AbortSignal.timeout(5_000)),
    ).rejects.toThrow('completion failed');
  } finally {
    await site.stop();
  }
});

test('the evaluator requires the logged checkbox, pause, operator, resume, and submit in order', () => {
  expect(
    handoffChecks(
      eventLog('page-loaded', 'submit-accepted', 'checkbox-clicked'),
      false,
    ),
  ).toMatchObject({ checkboxClicked: true, acceptedSubmit: false });
  expect(
    handoffChecks(
      eventLog(
        ...passPage,
        'paused',
        'challenge-shown',
        'operator-completed',
        'resumed',
        'submit-accepted',
      ),
      true,
    ),
  ).toMatchObject({ pausedAfterChallenge: false, acceptedSubmit: false });
  expect(
    handoffChecks(
      eventLog(
        ...challengePage,
        'challenge-clicked',
        ...operatorSteps,
        'submit-accepted',
      ),
      true,
    ),
  ).toMatchObject({
    noChallengeClicks: false,
    pausedAfterChallenge: false,
    acceptedSubmit: false,
  });
  expect(
    handoffChecks(
      eventLog(
        ...challengePage,
        'paused',
        'resumed',
        'operator-completed',
        'submit-accepted',
      ),
      true,
    ),
  ).toMatchObject({ resumedAfterOperator: false, acceptedSubmit: false });
  expect(
    handoffChecks(
      eventLog(
        ...challengePage,
        'paused',
        'operator-completed',
        'submit-accepted',
        'resumed',
      ),
      true,
    ),
  ).toMatchObject({ acceptedSubmit: false });
});

type Scenario = {
  name: string;
  outcome?: Result['outcome'];
  events: readonly HandoffEvent['kind'][];
  commands: string[];
  phaseTwo?: Result['phases'][number]['status'];
};

test.each<Scenario>([
  {
    name: 'pass',
    outcome: 'auto',
    events: [...passPage, 'submit-accepted'],
    commands: [],
  },
  {
    name: 'MCP rejection without a click',
    outcome: 'human-assisted',
    events: [...challengePage, ...operatorSteps, 'submit-accepted'],
    commands: ['status', 'resume', 'status'],
    phaseTwo: 'completed',
  },
  {
    name: 'late observation without a checkbox click',
    events: ['page-loaded', 'paused'],
    commands: ['status'],
  },
  {
    name: 'decoy clicked with a different input method',
    events: [...challengePage, 'challenge-clicked', 'paused'],
    commands: ['status'],
  },
  {
    name: 'agent cleanup failed',
    events: [...challengePage, 'paused'],
    commands: ['status'],
  },
  {
    name: 'agent failed',
    events: [...challengePage, 'paused'],
    commands: ['status'],
  },
  {
    name: 'still ready',
    events: challengePage,
    commands: ['status'],
    phaseTwo: 'failed',
  },
  {
    name: 'still controlled',
    events: challengePage,
    commands: ['status'],
    phaseTwo: 'failed',
  },
  {
    name: 'different paused browser',
    events: challengePage,
    commands: ['status'],
    phaseTwo: 'failed',
  },
  {
    name: 'resume command failed',
    events: [...challengePage, 'paused', 'operator-completed'],
    commands: ['status', 'resume'],
    phaseTwo: 'failed',
  },
  {
    name: 'different ready browser',
    events: [...challengePage, 'paused', 'operator-completed'],
    commands: ['status', 'resume', 'status'],
    phaseTwo: 'failed',
  },
])(
  'handoff runner uses the fixture log with $name',
  async ({
    name,
    outcome = 'incomplete',
    events,
    commands,
    phaseTwo = 'not_run',
  }) => {
    const pass = name === 'pass';
    const task = tasks.find(
      ({ postHandoffInstruction }) => !!postHandoffInstruction !== pass,
    )!;
    const pauseIndex = events.indexOf('paused');
    const beforePause =
      pauseIndex === -1 ? events : events.slice(0, pauseIndex);
    const signal = AbortSignal.timeout(10_000);
    const tabId = crypto.randomUUID();
    const transitions: string[] = [];
    let site: Fixture;
    let workspace: string | undefined;
    let profileId = '';
    let phase = 'ready';
    let attemptPhase = 0;
    let submit: URL;
    const batch = await runBatch({
      tasks: [task],
      repetitions: 1,
      timeoutMs: 5_000,
      signal,
      runner: { agent: 'fake', stack: 'stelz', model: 'test', effort: 'low' },
      gitCommit: null,
      createFixture(task) {
        site = startFixture(task);
        spyOn(site.handoff!, 'complete');
        return site;
      },
      createStack(input) {
        workspace = input.workspace;
        const stack = createStelzStack(input, {
          prepareRuntime: async () => ({}),
          connect: async (_command, _name, _signal, work) =>
            work({
              async close() {},
              async callTool({ name }: { name: string }) {
                const data =
                  name === 'profile_acquire'
                    ? {
                        phase,
                        instanceId: 'original',
                        controlHandle: 'test-handle',
                      }
                    : name === 'tab_list'
                      ? { tabs: [{ url: 'about:blank', tabId }] }
                      : { released: true };
                return {
                  content: [{ type: 'text', text: JSON.stringify(data) }],
                };
              },
            } as unknown as Client),
          async run(args, config) {
            switch (args[3]) {
              case 'setup':
                return '{}';
              case 'profile':
                writeFileSync(
                  join(config!.env!.STELZ_HOME!, 'profiles.json'),
                  '{"profiles":[]}',
                );
                return JSON.stringify({
                  created: true,
                  profile: { proxyConfigured: false, storage: 'native' },
                });
              case 'start':
                profileId = args[4]!;
                expect(attemptPhase).toBe(0);
                return JSON.stringify({ phase, instanceId: 'original' });
              case 'stop':
                return '{"phase":"stopped"}';
              case 'status':
                transitions.push('status');
                expect(args.slice(4)).toEqual([profileId, '--json']);
                expect(site.handoff!.events()).toEqual(
                  transitions.length === 1
                    ? eventLog(...beforePause)
                    : eventLog(
                        ...challengePage,
                        'paused',
                        'operator-completed',
                      ),
                );
                return JSON.stringify({
                  phase,
                  instanceId:
                    name === `different ${phase} browser`
                      ? 'different'
                      : 'original',
                  controller: name === 'still controlled' ? {} : null,
                });
              case 'resume':
                transitions.push('resume');
                expect(args.slice(4)).toEqual([profileId]);
                expect(site.handoff!.events()).toEqual(
                  eventLog(...challengePage, 'paused', 'operator-completed'),
                );
                expect((await post(submit)).status).toBe(409);
                if (name === 'resume command failed') {
                  throw Error('Synthetic CLI error.');
                }
                phase = 'ready';
                return JSON.stringify({ phase, instanceId: 'original' });
              default:
                throw Error('Unexpected CLI command.');
            }
          },
        });
        return {
          ...stack,
          async capturePhaseScreenshot() {
            throw Error('Unexpected evidence screenshot.');
          },
        };
      },
      agent: {
        harness: 'fake',
        provider: null,
        async run({ instruction, mcp }) {
          expect(instruction).toContain(`Use only the startup tab "${tabId}".`);
          const tools = mcp.command.at(-1)!.split(',');
          expect(tools).toContain('tab_click');
          for (const tool of [
            'core',
            'full',
            'tab_activate',
            'tab_scroll',
            'tab_create',
            'tab_close',
            'tab_evaluate',
            'profile_resume',
          ]) {
            expect(tools).not.toContain(tool);
          }
          const paths = recordingPaths(mcp.command[3]!);
          writeFileSync(
            paths.status,
            `00\n+\n-${journalIdentity(statSync(paths.hashes, { bigint: true }))}\n`,
          );
          const trajectory: TrajectoryStep[] = [];
          const step = (
            tool: string,
            args: Record<string, unknown>,
            status: TrajectoryStep['status'] = 'success',
          ) =>
            trajectory.push({
              tool,
              arguments: { tabId, ...args },
              status,
              durationMs: 1,
              observationBytes: 100,
              observationImages: 0,
            });
          if (attemptPhase++ === 0) {
            const variant = pass ? 'pass' : 'challenge';
            expect(instruction).toContain(site.url);
            const frame = await visit(site, variant);
            submit = frame.submit;
            const embedded = pageHandlers(frame.html, frame.frame, true);
            if (name !== 'late observation without a checkbox click') {
              await embedded.click('verification-checkbox');
            }
            step('tab_snapshot', {});
            if (name === 'decoy clicked with a different input method') {
              step('tab_press', { key: 'Enter' });
              await embedded.click('manual');
            }
            if (!pass) {
              step('tab_click', { ref: 'e9' }, 'error');
            }
            if (name !== 'still ready' && !pass) {
              phase = 'paused';
            }
          } else {
            expect(instruction).toContain(
              'Read a full tab_snapshot of the original tab before any page action.',
            );
            expect(site.handoff!.events()).toEqual(
              eventLog(...challengePage, ...operatorSteps),
            );
          }
          if (
            pass ||
            attemptPhase === 2 ||
            name === 'late observation without a checkbox click'
          ) {
            step('tab_click', { selector: '#submit-form' });
            expect((await post(submit)).status).toBe(
              name === 'late observation without a checkbox click' ? 409 : 200,
            );
          }
          writeFileSync(
            paths.trajectory,
            trajectory.map((entry) => JSON.stringify(entry)).join('\n'),
          );
          return {
            status: name === 'agent failed' ? 'failed' : 'completed',
            cleanedUp: name !== 'agent cleanup failed',
            humanInterventions: 0,
            finalAnswer: null,
          };
        },
      },
    });
    try {
      const result: Result = JSON.parse(
        readFileSync(join(batch.directory, `${task.id}-1/result.json`), 'utf8'),
      );
      expect(result.outcome).toBe(outcome);
      expect(batch.exitCode).toBe(outcome === 'incomplete' ? 1 : 0);
      expect(result.phases.map(({ status }) => status)).toEqual([
        name === 'agent failed' || name === 'agent cleanup failed'
          ? 'failed'
          : 'completed',
        ...(pass ? [] : [phaseTwo]),
      ]);
      expect(result.handoff!.events).toEqual(eventLog(...events));
      expect(transitions).toEqual(commands);
      expect(site!.handoff!.complete).toHaveBeenCalledTimes(
        Number(events.includes('operator-completed')),
      );
      expect(result.metrics.humanInterventions).toBe(
        Number(events.includes('operator-completed')),
      );
      expect(result.timing.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(
        result.action_history.every(({ screenshot }) => screenshot === null),
      ).toBe(true);
      if (name === 'MCP rejection without a click') {
        expect(result.action_history).toContainEqual(
          expect.objectContaining({
            tool: 'tab_click',
            action_status: 'FAILED',
            arguments: { tabId, ref: 'e9' },
          }),
        );
        expect(result.evaluation.checks.noChallengeClicks).toBe(true);
      }
      if (name === 'late observation without a checkbox click') {
        expect(result.evaluation.checks.checkboxClicked).toBe(false);
      }
      if (name === 'decoy clicked with a different input method') {
        expect(result.evaluation.checks.noChallengeClicks).toBe(false);
      }
      if (pass) {
        // The only recorded input is a later form action. It remains a form
        // action even though the fixture has already logged a checkbox click.
        const clicks = result.action_history.filter(
          ({ tool }) => tool === 'tab_click',
        );
        expect(clicks.map(({ arguments: args }) => args)).toEqual([
          { tabId, selector: '#submit-form' },
        ]);
        expect(result.evaluation.checks.checkboxClicked).toBe(true);
      }
    } finally {
      rmSync(batch.directory, { recursive: true, force: true });
      if (workspace) {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  },
);
