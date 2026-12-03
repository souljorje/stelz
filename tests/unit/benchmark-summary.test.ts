import { expect, test } from 'bun:test';

import { type Result, summarize } from '../../benchmarks/core.ts';
import {
  projectBenchmark,
  updateReadme,
} from '../../scripts/benchmark-summary.ts';

const scriptsOptIn = 'The dedicated profile enables scripts for a DOM read.';
const maskingWarning = 'Fingerprint: Masking detected';
const privateCardDetail = 'private-card-detail';

function fixture(host = {}, runnerOverrides: Partial<Result['runner']> = {}) {
  const secret = 'private-fixture';
  const privateFields = { snapshot: secret, token: secret, profileId: secret };
  const environment = {
    stelzVersion: '0.6.2',
    gitCommit: 'a'.repeat(40),
    browserBuild: {
      version: '158.0.1',
      build: 'beta.41',
      release: 'v158.0.1-beta.41',
      executableSha256: secret,
    },
    os: 'darwin',
    osRelease: '25.5.0',
    architecture: 'arm64',
    cpuModel: 'Apple M1 Max',
    memoryBytes: 32 * 2 ** 30,
    networkMode: 'direct',
    ...privateFields,
    ...host,
  };
  const startedAt = '2026-11-30T13:00:00.000Z';
  const runner = {
    agent: 'bb-opencode',
    harness: 'bb',
    provider: 'acp-opencode',
    model: 'opencode-go/deepseek-v4.1-flash',
    effort: 'low',
    stack: 'stelz',
    ...runnerOverrides,
  };
  const capabilities = ['edit'];
  const tasks = [
    { id: 'edit-task', requires: ['edit'] },
    { id: 'transfer-task', requires: ['transfer'] },
  ];
  const attempts = tasks.toReversed().flatMap(({ id, requires }) =>
    [1, 2, 3].map((repetition): Result => {
      const supported = requires.every((capability) =>
        capabilities.includes(capability),
      );
      return {
        schemaVersion: 2,
        task_id: id,
        task: secret,
        agent_final_answer: supported ? secret : null,
        action_history: Array.from(
          { length: supported ? repetition * 2 : 0 },
          (_, index) => ({
            step: index + 1,
            phase: 0,
            tool: 'tab_click',
            arguments: { text: secret },
            action_status: 'SUCCESS',
            durationMs: 1,
            observationBytes: 1,
            observationImages: 0,
            screenshot: null,
          }),
        ),
        repetition,
        runner,
        environment: {
          ...environment,
          capabilities,
        },
        outcome: supported && repetition === 1 ? 'auto' : 'incomplete',
        reason: supported
          ? repetition === 1
            ? null
            : secret
          : 'unsupported_capability',
        evaluation: { type: 'fixture-state', checks: { [secret]: false } },
        timing: {
          startedAt: supported ? startedAt : '2026-12-01T00:00:00.000Z',
          elapsedMs: repetition * 1000,
        },
        ...(supported && {
          usage: {
            inputTokens: repetition * 100,
            outputTokens: repetition * 100,
            reasoningTokens: 0,
            cacheReadTokens: repetition * 800,
            cacheWriteTokens: 0,
            totalTokens: repetition * 1000,
            costUsd: null,
          },
        }),
        metrics: {
          observationBytes: 0,
          observationImages: 0,
          humanInterventions: null,
        },
        phases: [
          {
            status: supported
              ? repetition === 2
                ? 'failed'
                : 'completed'
              : 'not_run',
            harnessRef: supported ? secret : null,
            durationMs: supported ? 1000 : null,
          },
        ],
        lifecycle: [],
        rankingExclusions:
          supported && repetition === 3 ? ['out_of_scope_tool'] : [],
        issues: [secret],
        cleanup: {
          browserStopped: true,
          agentCleanedUp: true,
          workspaceRemoved: true,
        },
      };
    }),
  );
  const summary = {
    schemaVersion: 2,
    aborted: false,
    runner,
    plannedAttempts: tasks.length * 3,
    ...summarize(attempts),
    attempts: attempts.map(({ task_id, repetition, outcome, reason }) => ({
      task_id,
      repetition,
      outcome,
      reason,
      result: `${task_id}-${repetition}/result.json`,
    })),
  };
  const readAttempt = (taskId: string, repetition: number) =>
    attempts.find(
      (result) => result.task_id === taskId && result.repetition === repetition,
    );
  const timing = { count: 1, min: 100, median: 100, max: 100 };
  const privateTiming = { ...timing, trace: secret };
  const b = {
    schemaVersion: 2,
    startedAt,
    environment: {
      ...environment,
      osVersion: '26.5.2',
      bun: '1.4.5',
      logicalCores: 10,
    },
    outcome: 'auto',
    parameters: {
      repetitions: 1,
      maxProfiles: 1,
      tiers: [1],
      windowMs: 15000,
      intervalMs: 500,
    },
    repetitions: [{ repetition: 1, outcome: 'auto', ...privateFields }],
    tiers: [
      {
        targetProfiles: 1,
        attemptedProfiles: 1,
        actualProfiles: 1,
        outcome: 'auto',
        cycles: { [secret]: 1 },
      },
    ],
    statistics: {
      startups: ['cold', 'warm'].map((kind) => ({
        kind,
        wallMs: privateTiming,
        phasesMs: { [secret]: privateTiming },
      })),
      acquisitionMs: privateTiming,
      actionsMs: {
        navigate: privateTiming,
        snapshot: privateTiming,
        click: privateTiming,
        type: privateTiming,
        scroll: privateTiming,
        wait: privateTiming,
        screenshot: privateTiming,
      },
      tiers: [
        {
          targetProfiles: 1,
          outcome: 'auto',
          total: {
            cpuCorePercent: privateTiming,
            rssBytes: privateTiming,
            [secret]: 20,
          },
          profiles: { [secret]: privateTiming },
        },
      ],
    },
    issues: [{ reason: secret }],
  };
  const otherChecks = [
    'fingerprint-playground',
    'fingerprint-web-scraping',
    'rebrowser',
    'recaptcha-demo',
    'turnstile-demo',
  ] as const;
  const c = {
    schemaVersion: 2,
    startedAt,
    environment: {
      ...environment,
      gitCommit: 'c'.repeat(40),
      scriptsOptIn,
    },
    results: [
      {
        id: '2captcha-demo',
        status: 'PASS',
        outcome: 'auto',
        score: 0.1,
        name: secret,
        tokenIssued: true,
        reason: secret,
        details: privateFields,
        ...privateFields,
      },
      {
        id: 'pixelscan',
        status: 'PASS',
        outcome: 'auto',
        reason: secret,
        details: {
          clearCards: 'Browser, Location, Proxy, Bot check',
          failedCards: 'Fingerprint',
          pendingCards: 'None',
          privateDetail: privateCardDetail,
        },
        warnings: [maskingWarning],
      },
      ...otherChecks.map((id) => ({
        id,
        status: 'INCONCLUSIVE',
        outcome: 'incomplete',
        reason: secret,
      })),
    ],
  };
  return {
    secret,
    tasks,
    attempts,
    summary,
    readAttempt,
    timing,
    otherChecks,
    b,
    c,
  };
}

test('Part A rejects a missing task with reconciled actual totals', () => {
  const { summary, readAttempt, tasks, attempts } = fixture();
  const { id } = tasks[0];
  const truncated = {
    ...summary,
    ...summarize(attempts.filter(({ task_id }) => task_id !== id)),
    attempts: summary.attempts.filter(({ task_id }) => task_id !== id),
  };
  expect(() =>
    projectBenchmark(truncated, readAttempt, tasks, undefined, undefined),
  ).toThrow(`Invalid benchmark data for Part A coverage (${id} repetitions).`);
});

test('benchmark projection publishes only the allowed fields across all three suites', () => {
  const { secret, tasks, summary, readAttempt, timing, otherChecks, b, c } =
    fixture();
  const data = projectBenchmark(
    summary,
    readAttempt,
    tasks,
    b,
    { ...c, environment: { ...c.environment, browserBuild: null } },
    new Date('2026-12-01T00:00:00Z'),
  );
  const serialized = JSON.stringify(data);
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain(maskingWarning);
  expect(serialized).not.toContain(privateCardDetail);
  expect(serialized).not.toContain(scriptsOptIn);
  expect(serialized).not.toMatch(
    /"(?:token|tokenIssued|reason|profileId|profiles|executableSha256|harnessRef|task|agent_final_answer|action_history|arguments|issues|evaluation)"\s*:/,
  );
  expect(data.schemaVersion).toBe(2);
  expect(data.generatedDateUtc).toBe('2026-12-01');
  expect(data.a.provenance).toEqual({
    runDateUtc: '2026-11-30',
    stelzVersion: '0.6.2',
    gitCommit: 'a'.repeat(40),
    browserBuild: 'v158.0.1-beta.41',
    os: 'darwin',
    osRelease: '25.5.0',
    architecture: 'arm64',
    cpuModel: 'Apple M1 Max',
    memoryBytes: 32 * 2 ** 30,
    networkMode: 'direct',
    runner: {
      agent: 'bb-opencode',
      harness: 'bb',
      provider: 'acp-opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      effort: 'low',
      stack: 'stelz',
    },
  });
  const noSamples = { count: 0, min: null, median: null, max: null };
  const supported = {
    attempted: 3,
    unsupported: 0,
    rankingExclusions: 1,
    outcomes: { auto: 1, 'human-assisted': 0, incomplete: 2 },
    elapsedMs: { count: 2, min: 1000, median: 1500, max: 2000 },
    toolCalls: { count: 2, min: 2, median: 3, max: 4 },
    totalTokens: { count: 1, min: 1000, median: 1000, max: 1000 },
    cacheReadTokens: { count: 1, min: 800, median: 800, max: 800 },
  };
  expect(data.a).toMatchObject({
    ...supported,
    unsupported: 3,
    capabilities: ['edit'],
    outcomes: { auto: 1, 'human-assisted': 0, incomplete: 5 },
  });
  expect(data.a.tasks).toEqual([
    { id: 'edit-task', requires: ['edit'], ...supported },
    {
      id: 'transfer-task',
      requires: ['transfer'],
      attempted: 0,
      unsupported: 3,
      rankingExclusions: 0,
      outcomes: { auto: 0, 'human-assisted': 0, incomplete: 3 },
      elapsedMs: noSamples,
      toolCalls: noSamples,
      totalTokens: noSamples,
      cacheReadTokens: noSamples,
    },
  ]);
  expect(data.b.provenance).toMatchObject({
    browserBuild: 'v158.0.1-beta.41',
    osVersion: '26.5.2',
    logicalCores: 10,
    runner: { harness: 'Stelz SDK', bunVersion: '1.4.5' },
  });
  expect(data.b.repetitions.outcomes).toEqual({ auto: 1, incomplete: 0 });
  expect(data.b.startupMs.cold).toEqual(timing);
  expect(data.b.actionsMs.type).toEqual(timing);
  expect(data.b.load.tiers).toEqual([
    {
      targetProfiles: 1,
      attemptedProfiles: 1,
      actualProfiles: 1,
      outcome: 'auto',
      cpuCorePercent: timing,
      rssBytes: timing,
    },
  ]);
  expect(data.c.provenance.gitCommit).toBe('c'.repeat(40));
  expect(data.c.provenance.browserBuild).toBeNull();
  expect(data.c.provenance.scriptsOptIn).toBe(true);
  expect(data.c.checks).toStrictEqual([
    { id: '2captcha-demo', verdict: 'PASS', outcome: 'auto', score: 0.1 },
    {
      id: 'pixelscan',
      verdict: 'PASS',
      outcome: 'auto',
      clearCards: ['Browser', 'Location', 'Proxy', 'Bot check'],
      failedCards: ['Fingerprint'],
      pendingCards: [],
    },
    ...otherChecks.map(
      (id) => ({ id, verdict: 'INCONCLUSIVE', outcome: 'incomplete' }) as const,
    ),
  ]);
  expect(data.d).toEqual({ status: 'pending' });

  expect(() =>
    projectBenchmark(
      summary,
      readAttempt,
      tasks,
      {
        ...b,
        statistics: {
          ...b.statistics,
          actionsMs: { ...b.statistics.actionsMs, type: noSamples },
        },
      },
      c,
    ),
  ).toThrow('Invalid benchmark data for B timing coverage.');
  expect(() =>
    projectBenchmark(
      summary,
      readAttempt,
      tasks,
      {
        ...b,
        tiers: [{ ...b.tiers[0], actualProfiles: 0 }],
      },
      c,
    ),
  ).toThrow('Invalid benchmark data for B tier profile coverage.');
  expect(() =>
    projectBenchmark(
      summary,
      readAttempt,
      tasks,
      {
        ...b,
        statistics: {
          ...b.statistics,
          tiers: [
            {
              ...b.statistics.tiers[0],
              total: { cpuCorePercent: noSamples, rssBytes: noSamples },
            },
          ],
        },
      },
      c,
    ),
  ).toThrow('Invalid benchmark data for B tier sample coverage.');
});

test('benchmark projection accepts a Linux host and another model', () => {
  const host = {
    os: 'linux',
    osRelease: '6.8.0-45-generic',
    architecture: 'x64',
    cpuModel: 'AMD EPYC 7763 64-Core Processor',
  };
  const runner = {
    harness: 'opencode',
    provider: null,
    model: 'openrouter/anthropic/claude-sonnet-4.5',
    effort: 'high',
  };
  const { summary, readAttempt, tasks, b, c } = fixture(host, runner);
  const data = projectBenchmark(summary, readAttempt, tasks, b, c);
  expect(data.a.provenance).toMatchObject({ ...host, runner });
  expect(data.b.provenance).toMatchObject(host);
  expect(data.c.provenance).toMatchObject(host);
});

test('benchmark projection rejects unsafe string fields and card labels', () => {
  for (const [host, runner, field] of [
    [{}, { model: '/Users/someone/model' }, 'model'],
    [{}, { model: 'opencode-go/model-192.0.2.1' }, 'model'],
    [{ cpuModel: '10.0.0.1' }, {}, 'A cpuModel'],
  ] as const) {
    const { summary, readAttempt, tasks } = fixture(host, runner);
    expect(() =>
      projectBenchmark(summary, readAttempt, tasks, undefined, undefined),
    ).toThrow(`Invalid benchmark data for ${field}.`);
  }
  const { summary, readAttempt, tasks, b, c } = fixture();
  for (const details of [
    { clearCards: 'Browser`' },
    { failedCards: 'Bot check, Bot check' },
    { pendingCards: 'x'.repeat(33) },
  ]) {
    expect(() =>
      projectBenchmark(summary, readAttempt, tasks, b, {
        ...c,
        results: [{ ...c.results[0], details }, ...c.results.slice(1)],
      }),
    ).toThrow(`Invalid benchmark data for C ${Object.keys(details)[0]}.`);
  }
});

test('README omits the Unsupported line when all required capabilities are present', () => {
  const { summary, readAttempt, tasks, b, c } = fixture();
  const data = projectBenchmark(summary, readAttempt, tasks, b, c);
  data.a.capabilities.push('transfer');
  const readme =
    '<!-- benchmark-summary:start -->\n\n<!-- benchmark-summary:end -->';
  expect(updateReadme(readme, data)).not.toContain('- Unsupported');
});

test('README shows card states for each check with a failed or pending card', () => {
  const { summary, readAttempt, tasks, b, c } = fixture();
  const data = projectBenchmark(summary, readAttempt, tasks, b, {
    ...c,
    results: [
      ...c.results,
      {
        id: 'unfinished-check',
        status: 'INCONCLUSIVE',
        outcome: 'incomplete',
        details: {
          clearCards: 'Browser, Location',
          failedCards: 'Fingerprint',
          pendingCards: 'Bot check',
        },
      },
      {
        id: 'pending-check',
        status: 'INCONCLUSIVE',
        outcome: 'incomplete',
        details: {
          clearCards: 'None',
          failedCards: 'None',
          pendingCards: 'Proxy',
        },
      },
      {
        id: 'clear-check',
        status: 'PASS',
        outcome: 'auto',
        details: { clearCards: 'Browser', failedCards: 'None' },
      },
    ],
  });
  const readme =
    '<!-- benchmark-summary:start -->\n\n<!-- benchmark-summary:end -->';
  expect(updateReadme(readme, data)).toContain(
    '- Public diagnostics recorded 3 PASS, 7 INCONCLUSIVE. `pixelscan` (PASS): clear `Browser`, `Location`, `Proxy`, `Bot check`; failed `Fingerprint`. `unfinished-check` (INCONCLUSIVE): clear `Browser`, `Location`; failed `Fingerprint`; pending `Bot check`. `pending-check` (INCONCLUSIVE): pending `Proxy`.\n',
  );
});
