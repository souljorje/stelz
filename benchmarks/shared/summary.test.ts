import { expect, test } from 'bun:test';

import { summarize } from '#benchmarks/agent/core.ts';
import type { Result } from '#benchmarks/agent/schema/result.ts';

import { projectBenchmark, updateReadme } from './summary.ts';

const scriptsOptIn = 'The dedicated profile enables scripts for a DOM read.';
const maskingWarning = 'Fingerprint: Masking detected';
const privateCardDetail = 'private-card-detail';

type LegacyRunner = Omit<Result['runner'], 'provider'> & {
  agent: string;
  harness: string;
  provider: string | null;
};
type SavedResult = Omit<Result, 'runner' | 'phases' | 'cleanup' | 'issues'> & {
  runner: LegacyRunner;
  issues: string[];
  cleanup: Record<string, boolean>;
  phases: (Result['phases'][number] & { harnessRef: string | null })[];
};

function fixture(host = {}, runnerOverrides: Partial<LegacyRunner> = {}) {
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
    {
      id: 'edit-task',
      requires: ['edit'],
      summary: 'Edit a field',
      evaluation: {
        type: 'fixture-state' as const,
        checks: [],
      },
    },
    {
      id: 'transfer-task',
      summary: 'Verify the transfer.',
      requires: ['transfer'],
      evaluation: {
        type: 'fixture-state' as const,
        checks: [],
      },
    },
  ];
  const attempts = tasks.toReversed().flatMap(({ id, requires }) =>
    [1, 2, 3].map((repetition): SavedResult => {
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
    'turnstile-demo',
    'nopecha-recaptcha-easy',
    'nopecha-recaptcha-moderate',
    'nopecha-recaptcha-hard',
    'nopecha-hcaptcha',
    'nopecha-turnstile',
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
        id: 'recaptcha-demo',
        status: 'PASS',
        outcome: 'auto',
        score: 0.1,
        startedAt,
        finishedAt: '2026-11-30T13:00:01.234Z',
        name: secret,
        url: secret,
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
  const dAttempts = ['nopecha-recaptcha-easy', 'nopecha-hcaptcha'].map(
    (id, index): SavedResult => ({
      schemaVersion: 2,
      task_id: id,
      task: secret,
      agent_final_answer: secret,
      action_history: [],
      repetition: 1,
      runner,
      environment: { ...environment, capabilities: null },
      outcome: 'auto',
      reason: null,
      evaluation: { type: 'public-site', checks: {} },
      publicSite: {
        verdict: index === 0 ? 'PASS' : 'FAIL',
        reason: secret,
        tokenIssued: index === 0,
      },
      timing: { startedAt, elapsedMs: 45_000 + index },
      usage: {
        inputTokens: 100,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        totalTokens: 1000,
        costUsd: null,
      },
      metrics: {
        observationBytes: 0,
        observationImages: 0,
        humanInterventions: null,
      },
      phases: [{ status: 'completed', harnessRef: null, durationMs: 1000 }],
      lifecycle: [],
      rankingExclusions: [],
      issues: [],
      cleanup: {
        browserStopped: true,
        agentCleanedUp: true,
        workspaceRemoved: true,
      },
    }),
  );
  const dSummary = {
    schemaVersion: 2,
    aborted: false,
    runner,
    plannedAttempts: dAttempts.length,
    ...summarize(dAttempts),
    attempts: dAttempts.map(({ task_id, repetition, outcome, reason }) => ({
      task_id,
      repetition,
      outcome,
      reason,
      result: `${task_id}-${repetition}/result.json`,
    })),
  };
  const dRead = (taskId: string, repetition: number) =>
    dAttempts.find(
      (result) => result.task_id === taskId && result.repetition === repetition,
    );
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
    dSummary,
    dRead,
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

const dCatalog = [
  { id: 'nopecha-recaptcha-easy', requires: [] },
  { id: 'nopecha-hcaptcha', requires: [] },
];

/** The digest covers every projected field and the rendered tables. */
test('fixture reports regenerate the same publication', () => {
  const data = fixture();
  const render = (summary: typeof data.summary) => {
    const projected = projectBenchmark(
      summary,
      data.readAttempt,
      data.tasks,
      data.b,
      data.c,
      new Date('2026-12-05T00:00:00Z'),
      { source: data.dSummary, read: data.dRead, tasks: dCatalog },
    );
    return {
      results: JSON.stringify(projected, null, 2) + '\n',
      readme: updateReadme(readmeFixture, projected, data.tasks, true),
    };
  };
  const { results, readme } = render(data.summary);
  expect(results).not.toContain(data.secret);
  expect(readme).not.toContain(data.secret);
  expect(Bun.hash(results + readme).toString(16)).toBe('c02cebaf205c29dd');
  expect(render({ ...data.summary, attempted: 900, tasks: [] })).toEqual({
    results,
    readme,
  });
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
    { pendingCards: 'Unknown card' },
  ]) {
    expect(() =>
      projectBenchmark(summary, readAttempt, tasks, b, {
        ...c,
        results: [
          c.results[0],
          { ...c.results[1], details },
          ...c.results.slice(2),
        ],
      }),
    ).toThrow(`Invalid benchmark data for C ${Object.keys(details)[0]}.`);
  }
});

const readmeFixture =
  '<!-- benchmark-summary:start -->\n\n<!-- benchmark-summary:end -->';

function renderReadme(data = fixture()) {
  const { summary, readAttempt, tasks, b, c } = data;
  const results = projectBenchmark(summary, readAttempt, tasks, b, c);
  return updateReadme(readmeFixture, results, tasks);
}

test('Part D rejects an aborted batch, unknown task, and result mismatch', () => {
  const base = fixture();
  const project = (d: unknown) =>
    projectBenchmark(
      base.summary,
      base.readAttempt,
      base.tasks,
      base.b,
      base.c,
      undefined,
      d as never,
    );
  expect(() =>
    project({
      source: { ...base.dSummary, aborted: true },
      read: base.dRead,
      tasks: dCatalog,
    }),
  ).toThrow('Invalid benchmark data for D summary (batch aborted).');
  expect(() =>
    project({
      source: base.dSummary,
      read: base.dRead,
      tasks: [{ id: 'unknown-site', requires: [] }],
    }),
  ).toThrow('Invalid benchmark data for D attempt (unknown task ID).');
  expect(() =>
    project({
      source: {
        ...base.dSummary,
        attempts: [
          { ...base.dSummary.attempts[0], result: 'other-path/result.json' },
          base.dSummary.attempts[1],
        ],
      },
      read: base.dRead,
      tasks: dCatalog,
    }),
  ).toThrow('Invalid benchmark data for D attempt result path.');
  expect(() =>
    project({ source: base.dSummary, read: () => undefined, tasks: dCatalog }),
  ).toThrow(
    'Invalid benchmark data for D attempt result (nopecha-recaptcha-easy #1).',
  );
});

test('README uses site definitions and shows only projected verdict details', () => {
  const data = fixture();
  data.c.results[1] = {
    id: 'pixelscan',
    status: 'INCONCLUSIVE',
    outcome: 'incomplete',
    reason: data.secret,
    warnings: [maskingWarning],
    details: {
      clearCards: 'Browser, Location, Proxy',
      failedCards: 'Fingerprint',
      pendingCards: 'Bot check',
      privateDetail: privateCardDetail,
    },
  };
  const playground = data.c.results.find(
    ({ id }) => id === 'fingerprint-playground',
  )!;
  const rebrowser = data.c.results.find(({ id }) => id === 'rebrowser')!;
  const playgroundDetails = {
    Bot: 'detected',
    'Proxy Detection': 'advisory',
  };
  Object.assign(playground, {
    status: 'FAIL',
    outcome: 'auto',
    details: playgroundDetails,
  });
  Object.assign(rebrowser, {
    status: 'FAIL',
    outcome: 'auto',
    details: {
      mainWorldExecution: `FAIL; ${data.secret}`,
      popupBlocking: 'PASS',
    },
  });
  const { summary, readAttempt, tasks, b, c } = data;
  const project = () => projectBenchmark(summary, readAttempt, tasks, b, c);
  expect(
    project().c.checks.flatMap(({ failedLabels }) =>
      failedLabels ? [failedLabels] : [],
    ),
  ).toEqual([['Bot'], ['mainWorldExecution']]);
  expect(JSON.stringify(project())).not.toContain(data.secret);
  const readme = renderReadme(data);
  expect(readme).toContain('| reCAPTCHA v3 score | PASS (score 0.1) |');
  expect(readme).toContain(
    '| Fingerprint consistency | INCONCLUSIVE (failed: Fingerprint, pending: Bot check) |',
  );
  expect(readme).toContain('| Device and browser signals | FAIL (Bot) |');
  expect(readme).toContain(
    '| Browser automation signals | FAIL (mainWorldExecution) |',
  );
  expect(readme).not.toContain(data.secret);
  expect(readme).not.toContain('Comparator results');

  Object.assign(data.c.results[1], {
    status: 'PASS',
    outcome: 'auto',
    details: {
      clearCards: 'Browser, Location, Proxy, Bot check',
      failedCards: 'Fingerprint',
      pendingCards: 'None',
    },
  });
  expect(renderReadme(data)).toContain(
    '| Fingerprint consistency | PASS (advisory: Fingerprint) |',
  );

  Object.assign(data.c.results[1], {
    status: 'FAIL',
    details: { failedCards: 'Fingerprint', Fingerprint: 'detected' },
  });
  expect(project().c.checks[1].failedLabels).toEqual(['Fingerprint']);

  for (const label of [
    'Private Device Alias',
    'mainWorldExecution',
    'https://example.com',
    'Probe!',
    'Probe\n',
    'a'.repeat(65),
  ]) {
    Object.assign(playground, { details: { [label]: 'detected' } });
    expect(project).toThrow('Invalid benchmark data for C failed label.');
  }

  Object.assign(playground, { details: playgroundDetails });
  Object.assign(data.c.results[0], { status: 'FAIL', details: {} });
  expect(project().c.checks[0].failedLabels).toEqual([]);
  Object.assign(data.c.results[0], { details: { Bot: 'detected' } });
  expect(project).toThrow('Invalid benchmark data for C failed label.');

  Object.assign(data.c.results[0], {
    status: 'INCONCLUSIVE',
    outcome: 'incomplete',
    details: { failedCards: 'Fingerprint' },
  });
  expect(() => renderReadme(data)).toThrow(
    'Invalid benchmark data for C failedCards.',
  );
});
