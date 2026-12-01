import { expect, test } from 'bun:test';

import { projectBenchmark } from '../../scripts/benchmark-summary.ts';

function fixture(host = {}, runner = {}) {
  const secret = 'private-fixture';
  const privateFields = { snapshot: secret, token: secret, profileId: secret };
  const environment = {
    stelzVersion: '0.6.2',
    gitCommit: 'a'.repeat(40),
    browserBuild: '158.0.1-beta.41',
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
  const selection = {
    harness: 'bb',
    provider: 'acp-opencode',
    model: 'opencode-go/deepseek-v4.1-flash',
    reasoning: 'low',
    apiKey: secret,
    ...runner,
  };
  const workflows = [
    'session-restart',
    'long-form',
    'dynamic-tabs',
    'upload',
    'download',
    'shortcut',
    'context-menu',
  ] as const;
  const rows = workflows.map((workflow) => ({
    workflow,
    attempted: 3,
    excluded: 1,
    complete: 1,
    incomplete: 2,
  }));
  const attempts = rows.flatMap(({ workflow }) =>
    [1, 2, 3].map((repetition) => ({
      schemaVersion: 1,
      startedAt,
      selection,
      workflow,
      repetition,
      rankingExclusions: repetition === 3 ? ['out_of_scope_tool'] : [],
      outcome: repetition === 1 ? 'auto' : 'incomplete',
      reason: secret,
      environment: {
        ...environment,
        browserBuild: { release: 'v158.0.1-beta.41', executableSha256: secret },
      },
      metrics: {
        elapsedMs: repetition * 1000,
        toolCalls: repetition * 2,
        ...privateFields,
      },
    })),
  );
  const summary = {
    schemaVersion: 1,
    selection,
    plannedAttempts: rows.length * 3,
    attempted: attempts.length,
    excluded: rows.length,
    complete: rows.length,
    incomplete: rows.length * 2,
    workflows: rows,
    attempts: attempts.map(({ workflow, repetition, rankingExclusions }) => ({
      workflow,
      repetition,
      rankingExclusions,
      json: `${workflow}-${repetition}.json`,
      markdown: secret,
    })),
  };
  const readAttempt = (name: string) =>
    attempts.find(
      ({ workflow, repetition }) => `${workflow}-${repetition}.json` === name,
    );
  const timing = { count: 1, min: 100, median: 100, max: 100 };
  const privateTiming = { ...timing, trace: secret };
  const b = {
    schemaVersion: 1,
    startedAt,
    environment: {
      ...environment,
      totalMemoryBytes: environment.memoryBytes,
      osVersion: '26.5.2',
      darwinRelease: '25.5.0',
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
    schemaVersion: 1,
    startedAt,
    environment: {
      ...environment,
      os: `${environment.os} ${environment.osRelease}`,
      gitCommit: 'c'.repeat(40),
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
        status: 'INCONCLUSIVE',
        outcome: 'incomplete',
        reason: secret,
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
    selection,
    summary,
    readAttempt,
    timing,
    otherChecks,
    b,
    c,
  };
}

test('Part A rejects a missing workflow with reconciled actual totals', () => {
  const { summary, readAttempt } = fixture();
  const { workflow, attempted, excluded, complete, incomplete } =
    summary.workflows[0];
  const truncated = {
    ...summary,
    attempts: summary.attempts.filter((entry) => entry.workflow !== workflow),
    attempted: summary.attempted - attempted,
    excluded: summary.excluded - excluded,
    complete: summary.complete - complete,
    incomplete: summary.incomplete - incomplete,
  };
  expect(() =>
    projectBenchmark(truncated, readAttempt, undefined, undefined),
  ).toThrow(
    `Invalid benchmark data for Part A coverage (${workflow} repetitions).`,
  );
});

test('benchmark projection publishes only the allowed fields across all three suites', () => {
  const { secret, selection, summary, readAttempt, timing, otherChecks, b, c } =
    fixture();
  const data = projectBenchmark(
    summary,
    readAttempt,
    b,
    c,
    new Date('2026-12-01T00:00:00Z'),
  );
  const serialized = JSON.stringify(data);
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toMatch(
    /"(?:token|tokenIssued|reason|profileId|profiles|executableSha256)"\s*:/,
  );
  expect(data.schemaVersion).toBe(1);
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
      harness: 'bb',
      provider: 'acp-opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      reasoning: 'low',
    },
  });
  expect(data.a.workflows).toEqual(
    summary.workflows.map(({ workflow }) => ({
      id: workflow,
      attempted: 3,
      rankingExclusions: 1,
      outcomes: { auto: 1, 'human-assisted': 0, incomplete: 2 },
      elapsedMs: { count: 2, min: 1000, median: 1500, max: 2000 },
      toolCalls: { count: 2, min: 2, median: 3, max: 4 },
    })),
  );
  expect(data.b.provenance.runner).toEqual({
    harness: 'Stelz SDK',
    bunVersion: '1.4.5',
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
  expect(data.c.checks).toEqual([
    { id: '2captcha-demo', verdict: 'PASS', outcome: 'auto', score: 0.1 },
    { id: 'pixelscan', verdict: 'INCONCLUSIVE', outcome: 'incomplete' },
    ...otherChecks.map(
      (id) => ({ id, verdict: 'INCONCLUSIVE', outcome: 'incomplete' }) as const,
    ),
  ]);
  expect(data.d).toEqual({ status: 'pending' });

  const privateSelection = {
    ...selection,
    model: 'opencode-go/model-192.0.2.1',
  };
  expect(() =>
    projectBenchmark(
      { ...summary, selection: privateSelection },
      readAttempt,
      b,
      c,
    ),
  ).toThrow('Invalid benchmark data for model.');
  expect(() =>
    projectBenchmark(
      summary,
      (name) => ({ ...readAttempt(name), selection: privateSelection }),
      b,
      c,
    ),
  ).toThrow('Invalid benchmark data for model.');

  const noSamples = { count: 0, min: null, median: null, max: null };
  expect(() =>
    projectBenchmark(
      summary,
      readAttempt,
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
    provider: 'openrouter',
    model: 'openrouter/anthropic/claude-sonnet-4.5',
    reasoning: 'high',
  };
  const { summary, readAttempt, b, c } = fixture(host, runner);
  const data = projectBenchmark(summary, readAttempt, b, c);
  expect(data.a.provenance).toMatchObject({ ...host, runner });
  expect(data.c.provenance).toMatchObject(host);
});

test('benchmark projection rejects a path or an IP address in a string field', () => {
  for (const [host, runner, field] of [
    [{}, { model: '/Users/someone/model' }, 'model'],
    [{ cpuModel: '10.0.0.1' }, {}, 'cpuModel'],
  ] as const) {
    const { summary, readAttempt } = fixture(host, runner);
    expect(() =>
      projectBenchmark(summary, readAttempt, undefined, undefined),
    ).toThrow(`Invalid benchmark data for ${field}.`);
  }
});
