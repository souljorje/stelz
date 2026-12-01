import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// TODO: import taskCatalog from part A (tests/benchmark/workflows.ts) once PR #27 merges.
const workflows = [
  'session-restart',
  'long-form',
  'dynamic-tabs',
  'upload',
  'download',
  'shortcut',
  'context-menu',
] as const;
const exclusions = ['out_of_scope_tool', 'local_mcp_call_unverified'] as const;
const outcomes = ['auto', 'human-assisted', 'incomplete'] as const;
const scriptedOutcomes = ['auto', 'incomplete'] as const;
const verdicts = [
  'PASS',
  'FAIL',
  'INCONCLUSIVE',
  'UNSUPPORTED',
  'ERROR',
] as const;
const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const build = /^v?\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:alpha|beta|rc)\.\d{1,5})?$/;
// Paths, URLs, IPv4/IPv6 addresses, and e-mail addresses must not be published.
const privateText = [
  /[\p{Cc}\\]/u,
  /^(?:[/~]|\.\.?\/)|\s[/~]|^[A-Za-z]:[\\/]/,
  /[a-z][a-z0-9+.-]*:\/\/|www\./i,
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
  /[0-9a-f]{0,4}:[0-9a-f]{0,4}:/i,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/i,
];

function check(condition: unknown, field: string): asserts condition {
  if (!condition) {
    throw Error('Invalid benchmark data for ' + field + '.');
  }
}

function object(value: unknown, field: string) {
  check(value && typeof value === 'object' && !Array.isArray(value), field);
  return value as Record<string, unknown>;
}

function report(value: unknown, field: string) {
  const data = object(value, field);
  check(data.schemaVersion === 1, field + ' schemaVersion');
  return data;
}

function list(value: unknown, field: string): unknown[] {
  check(Array.isArray(value), field);
  return value;
}

function match(value: unknown, pattern: RegExp, field: string) {
  check(typeof value === 'string' && pattern.exec(value)?.[0] === value, field);
  return value;
}

function plain(value: unknown, field: string) {
  check(
    typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 100 &&
      !privateText.some((pattern) => pattern.test(value)),
    field,
  );
  return value;
}

function identifier(value: unknown, field: string) {
  return match(value, /^[a-z0-9][a-z0-9-]{0,63}$/, field);
}

function osFamily(value: unknown, field: string) {
  return match(value, /^[a-z][a-z0-9]{1,15}$/, field);
}

function osRelease(value: unknown, field: string) {
  return match(
    value,
    /^\d{1,5}(?:\.\d{1,5}){0,3}(?:[-+._~][0-9A-Za-z]{1,32}){0,6}$/,
    field,
  );
}

function oneOf<T extends string>(
  value: unknown,
  options: readonly T[],
  field: string,
) {
  const selected = options.find((option) => option === value);
  check(selected !== undefined, field);
  return selected;
}

function number(value: unknown, field: string) {
  check(
    typeof value === 'number' && Number.isFinite(value) && value >= 0,
    field,
  );
  return value;
}

function count(value: unknown, field: string) {
  const n = number(value, field);
  check(Number.isSafeInteger(n), field);
  return n;
}

function date(value: unknown) {
  const stamp = match(
    value,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    'startedAt',
  );
  const time = new Date(stamp);
  check(
    Number.isFinite(time.getTime()) && time.toISOString() === stamp,
    'startedAt',
  );
  return stamp.slice(0, 10);
}

function environment(
  raw: Record<string, unknown>,
  browserBuild: unknown,
  memoryBytes: unknown,
) {
  const memory = count(memoryBytes, 'memoryBytes');
  check(memory > 0, 'memoryBytes');
  return {
    stelzVersion: match(raw.stelzVersion, version, 'stelzVersion'),
    gitCommit: match(raw.gitCommit, /^[a-f0-9]{40}$/, 'gitCommit'),
    browserBuild:
      'v' + match(browserBuild, build, 'browserBuild').replace(/^v/, ''),
    architecture: oneOf(raw.architecture, ['arm64', 'x64'], 'architecture'),
    cpuModel: plain(raw.cpuModel, 'cpuModel'),
    memoryBytes: memory,
    networkMode: oneOf(raw.networkMode, ['direct', 'proxy'], 'networkMode'),
  };
}

function selection(raw: unknown) {
  const data = object(raw, 'selection');
  return {
    harness: plain(data.harness, 'harness'),
    provider: plain(data.provider, 'provider'),
    model: plain(data.model, 'model'),
    reasoning: plain(data.reasoning, 'reasoning'),
  };
}

function tally<T extends string>(options: readonly T[], values: T[]) {
  return Object.fromEntries(
    options.map((key) => [key, values.filter((value) => value === key).length]),
  ) as Record<T, number>;
}

function aggregate(values: (number | null)[]) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  const n = sorted.length;
  const low = sorted[Math.floor((n - 1) / 2)];
  const high = sorted[Math.floor(n / 2)];
  return {
    count: n,
    median: n ? low + (high - low) / 2 : null,
    min: sorted[0] ?? null,
    max: sorted.at(-1) ?? null,
  };
}

function distribution(value: unknown, field: string) {
  const {
    count: samples,
    min: low,
    median: middle,
    max: high,
  } = object(value, field);
  const n = count(samples, field);
  if (n === 0) {
    check(low === null && middle === null && high === null, field);
    return { count: 0, median: null, min: null, max: null };
  }
  const min = number(low, field);
  const median = number(middle, field);
  const max = number(high, field);
  check(min <= median && median <= max, field);
  return { count: n, median, min, max };
}

function projectA(source: unknown, readAttempt: (basename: string) => unknown) {
  const summary = report(source, 'A summary');
  const coverage = 'Part A coverage';
  const planned = count(summary.plannedAttempts, `${coverage} plannedAttempts`);
  const repetitions = planned / workflows.length;
  check(
    repetitions > 0 && Number.isInteger(repetitions),
    `${coverage} plannedAttempts`,
  );
  const declared = list(summary.workflows, `${coverage} workflows`).map((row) =>
    object(row, `${coverage} workflow declaration`),
  );
  check(declared.length === workflows.length, `${coverage} workflows`);
  const runner = selection(summary.selection);
  const seen = new Set<string>();
  const attempts = list(summary.attempts, 'A attempts').map((value) => {
    const entry = object(value, 'A attempt reference');
    const workflow = oneOf(entry.workflow, workflows, 'workflow');
    const repetition = count(entry.repetition, 'repetition');
    const basename = `${workflow}-${repetition}.json`;
    check(
      repetition > 0 && entry.json === basename && !seen.has(basename),
      'A attempt basename',
    );
    seen.add(basename);
    const raw = report(readAttempt(basename), 'A attempt');
    check(
      raw.workflow === workflow && raw.repetition === repetition,
      'A attempt identity',
    );
    const rankingExclusions = list(raw.rankingExclusions, 'rankingExclusions');
    for (const exclusion of rankingExclusions) {
      oneOf(exclusion, exclusions, 'rankingExclusions');
    }
    check(
      JSON.stringify(selection(raw.selection)) === JSON.stringify(runner),
      'A attempt selection',
    );
    const host = object(raw.environment, 'A environment');
    const browser = object(host.browserBuild, 'A browser build');
    const provenance = {
      ...environment(host, browser.release, host.memoryBytes),
      os: osFamily(host.os, 'A OS'),
      osRelease: osRelease(host.osRelease, 'A OS release'),
    };
    const metrics = object(raw.metrics, 'A metrics');
    return {
      workflow,
      repetition,
      provenance,
      runDateUtc: date(raw.startedAt),
      outcome: oneOf(raw.outcome, outcomes, 'A outcome'),
      excluded: rankingExclusions.length > 0,
      elapsedMs: number(metrics.elapsedMs, 'elapsedMs'),
      toolCalls:
        metrics.toolCalls === null
          ? null
          : count(metrics.toolCalls, 'toolCalls'),
    };
  });
  const first = attempts[0];
  check(first, `${coverage} attempts`);
  check(
    attempts.every(
      ({ provenance }) =>
        JSON.stringify(provenance) === JSON.stringify(first.provenance),
    ),
    'A attempt environment',
  );
  const summarize = (samples: typeof attempts) => {
    const eligible = samples.filter(({ excluded }) => !excluded);
    return {
      attempted: samples.length,
      rankingExclusions: samples.length - eligible.length,
      outcomes: tally(
        outcomes,
        samples.map(({ outcome }) => outcome),
      ),
      elapsedMs: aggregate(eligible.map(({ elapsedMs }) => elapsedMs)),
      toolCalls: aggregate(eligible.map(({ toolCalls }) => toolCalls)),
    };
  };
  const reconcile = (
    row: Record<string, unknown>,
    totals: ReturnType<typeof summarize>,
    field: string,
  ) => {
    check(
      row.attempted === totals.attempted &&
        row.excluded === totals.rankingExclusions &&
        row.complete ===
          totals.outcomes.auto + totals.outcomes['human-assisted'] &&
        row.incomplete === totals.outcomes.incomplete,
      field,
    );
  };
  const workflowTotals = workflows.map((id) => {
    const samples = attempts.filter(({ workflow }) => workflow === id);
    check(
      samples.length === repetitions &&
        samples.every(({ repetition }) => repetition <= repetitions),
      `${coverage} (${id} repetitions)`,
    );
    const row = declared.find(({ workflow }) => workflow === id);
    check(row, `${coverage} (${id} declaration)`);
    const totals = summarize(samples);
    reconcile(row, totals, `${coverage} (${id} counts)`);
    return { id, ...totals };
  });
  const totals = summarize(attempts);
  reconcile(summary, totals, 'A summary totals');
  return {
    provenance: {
      runDateUtc: attempts.map(({ runDateUtc }) => runDateUtc).sort()[0],
      ...first.provenance,
      runner,
    },
    ...totals,
    workflows: workflowTotals,
  };
}

function projectB(source: unknown) {
  const raw = report(source, 'B report');
  const runOutcome = oneOf(raw.outcome, scriptedOutcomes, 'B outcome');
  const host = object(raw.environment, 'B environment');
  const statistics = object(raw.statistics, 'B statistics');
  const startups = list(statistics.startups, 'B startups').map((value) =>
    object(value, 'B startup'),
  );
  const startTiming = (kind: 'cold' | 'warm') => {
    const row = startups.find((entry) => entry.kind === kind);
    check(row && startups.length === 2, 'B startups');
    return distribution(row.wallMs, kind + ' start');
  };
  const durations = object(statistics.actionsMs, 'B action timing');
  const repetitions = list(raw.repetitions, 'B repetitions').map(
    (value, index) => {
      const row = object(value, 'B repetition');
      const outcome = oneOf(
        row.outcome,
        scriptedOutcomes,
        'B repetition outcome',
      );
      if (runOutcome === 'auto') {
        check(
          row.repetition === index + 1 && outcome === 'auto',
          'B repetition coverage',
        );
      }
      return outcome;
    },
  );
  const tiers = list(raw.tiers, 'B tiers');
  const tierStats = list(statistics.tiers, 'B tier statistics');
  check(tiers.length === tierStats.length, 'B tier statistics');
  const parameters = object(raw.parameters, 'B parameters');
  const startupMs = { cold: startTiming('cold'), warm: startTiming('warm') };
  const acquisitionMs = distribution(statistics.acquisitionMs, 'acquisitionMs');
  const actions = Object.keys(durations);
  check(actions.length > 0, 'B actions');
  const actionsMs: Record<string, ReturnType<typeof distribution> | undefined> =
    Object.fromEntries(
      actions.map((action) => [
        identifier(action, 'B action'),
        distribution(durations[action], action),
      ]),
    );
  const expectedTiers =
    runOutcome === 'auto'
      ? list(parameters.tiers, 'B declared tiers')
      : undefined;
  if (expectedTiers) {
    check(
      repetitions.length > 0 && repetitions.length === parameters.repetitions,
      'B repetition coverage',
    );
    check(
      tiers.length > 0 && tiers.length === expectedTiers.length,
      'B tier coverage',
    );
    for (const timing of [
      startupMs.cold,
      startupMs.warm,
      acquisitionMs,
      ...Object.values(actionsMs),
    ]) {
      check(timing?.count === repetitions.length, 'B timing coverage');
    }
  }
  return {
    provenance: {
      runDateUtc: date(raw.startedAt),
      ...environment(host, host.browserBuild, host.totalMemoryBytes),
      // The B report schema is macOS-only and has no OS-family field.
      os: 'darwin',
      osRelease: osRelease(host.darwinRelease, 'B Darwin release'),
      macosVersion: match(
        host.osVersion,
        /^\d{1,5}\.\d{1,5}(?:\.\d{1,5})?$/,
        'B macOS version',
      ),
      logicalCores: count(host.logicalCores, 'logicalCores'),
      runner: {
        harness: 'Stelz SDK',
        bunVersion: match(host.bun, version, 'B Bun version'),
      },
    },
    outcome: runOutcome,
    repetitions: {
      attempted: repetitions.length,
      outcomes: tally(scriptedOutcomes, repetitions),
    },
    startupMs,
    acquisitionMs,
    actionsMs,
    load: {
      windowMs: number(parameters.windowMs, 'windowMs'),
      intervalMs: number(parameters.intervalMs, 'intervalMs'),
      tiers: tiers.map((value, index) => {
        const tier = object(value, 'B tier');
        const stats = object(tierStats[index], 'B tier statistics');
        const targetProfiles = count(tier.targetProfiles, 'targetProfiles');
        const outcome = oneOf(tier.outcome, scriptedOutcomes, 'B tier outcome');
        if (expectedTiers) {
          check(
            targetProfiles === expectedTiers[index] && outcome === 'auto',
            'B tier coverage',
          );
        }
        check(
          targetProfiles === stats.targetProfiles && outcome === stats.outcome,
          'B tier identity',
        );
        const total = object(stats.total, 'B tier process totals');
        const attemptedProfiles = count(
          tier.attemptedProfiles,
          'attemptedProfiles',
        );
        const actualProfiles = count(tier.actualProfiles, 'actualProfiles');
        const cpuCorePercent = distribution(
          total.cpuCorePercent,
          'cpuCorePercent',
        );
        const rssBytes = distribution(total.rssBytes, 'rssBytes');
        if (outcome === 'auto') {
          check(
            targetProfiles > 0 &&
              attemptedProfiles === targetProfiles &&
              actualProfiles === targetProfiles,
            'B tier profile coverage',
          );
          check(
            cpuCorePercent.count > 0 && cpuCorePercent.count === rssBytes.count,
            'B tier sample coverage',
          );
        }
        return {
          targetProfiles,
          attemptedProfiles,
          actualProfiles,
          outcome,
          cpuCorePercent,
          rssBytes,
        };
      }),
    },
  };
}

function projectC(source: unknown) {
  const raw = report(source, 'C report');
  const host = object(raw.environment, 'C environment');
  const os = typeof host.os === 'string' ? host.os : '';
  const space = os.indexOf(' ');
  check(space > 0, 'C OS');
  const checks = list(raw.results, 'C results').map((value) => {
    const entry = object(value, 'C check');
    return {
      id: identifier(entry.id, 'C check ID'),
      outcome: oneOf(entry.outcome, outcomes, 'C outcome'),
      verdict: oneOf(entry.status, verdicts, 'C verdict'),
      ...(entry.score === undefined
        ? {}
        : { score: number(entry.score, 'C score') }),
    };
  });
  check(
    checks.length > 0 &&
      new Set(checks.map(({ id }) => id)).size === checks.length,
    'C check IDs',
  );
  return {
    provenance: {
      runDateUtc: date(raw.startedAt),
      ...environment(host, host.browserBuild, host.memoryBytes),
      os: osFamily(os.slice(0, space), 'C OS'),
      osRelease: osRelease(os.slice(space + 1), 'C OS release'),
      runner: { harness: 'Bun public-site runner', interface: 'Stelz MCP' },
    },
    outcomes: tally(
      outcomes,
      checks.map(({ outcome }) => outcome),
    ),
    verdicts: tally(
      verdicts,
      checks.map(({ verdict }) => verdict),
    ),
    checks,
  };
}

export function projectBenchmark(
  a: unknown,
  readAttempt: (basename: string) => unknown,
  b: unknown,
  c: unknown,
  generatedAt = new Date(),
) {
  return {
    schemaVersion: 1,
    generatedDateUtc: generatedAt.toISOString().slice(0, 10),
    a: projectA(a, readAttempt),
    b: projectB(b),
    c: projectC(c),
    d: { status: 'pending' },
  };
}

const start = '<!-- benchmark-summary:start -->';
const end = '<!-- benchmark-summary:end -->';

function updateReadme(
  readme: string,
  { a, b, c, d }: ReturnType<typeof projectBenchmark>,
) {
  const first = readme.indexOf(start + '\n');
  const last = readme.indexOf('\n' + end);
  check(
    first >= 0 &&
      last > first &&
      readme.split(start).length === 2 &&
      readme.split(end).length === 2,
    'README benchmark markers',
  );
  const stamp = ({
    runDateUtc,
    stelzVersion,
  }: typeof a.provenance | typeof b.provenance | typeof c.provenance) =>
    `${runDateUtc}, Stelz ${stelzVersion}`;
  const shared =
    stamp(a.provenance) === stamp(b.provenance) &&
    stamp(a.provenance) === stamp(c.provenance);
  const measured = (suite: typeof a | typeof b | typeof c) =>
    shared ? '' : ` (${stamp(suite.provenance)})`;
  const seconds = (ms: number | null) =>
    ms === null ? 'unavailable' : `${(ms / 1000).toFixed(3)} s`;
  const lines = [
    '## Benchmarks',
    '',
    shared
      ? `Measured on one machine (${stamp(a.provenance)}).`
      : 'Measured on one machine.',
    '',
    `- Agent workflows${measured(a)} completed ${a.outcomes.auto + a.outcomes['human-assisted']}/${a.attempted} attempts.`,
    `- Median start times${measured(b)} were ${seconds(b.startupMs.cold.median)} cold and ${seconds(b.startupMs.warm.median)} warm.` +
      ` Median action times were ${seconds(b.actionsMs.type?.median ?? null)} for typing and ${seconds(b.actionsMs.click?.median ?? null)} for clicking.`,
    `- Public diagnostics${measured(c)} recorded ${verdicts
      .filter((key) => c.verdicts[key] > 0)
      .map((key) => `${c.verdicts[key]} ${key}`)
      .join(', ')}.`,
    `- Comparator results are ${d.status}.`,
    '',
    'A pass does not guarantee that websites cannot detect automation.',
    '',
    '[Results JSON](docs/benchmarks/results.json) · [Methodology](docs/development/m1-baseline.md)',
  ];
  return (
    readme.slice(0, first + start.length) +
    '\n\n' +
    lines.join('\n') +
    '\n' +
    readme.slice(last)
  );
}

function readJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw Error('Cannot read benchmark JSON for ' + label + '.');
  }
}

function main(args: string[]) {
  if (args.length !== 3) {
    throw Error(
      'Usage: bun scripts/benchmark-summary.ts <A-summary> <B-report> <C-report>',
    );
  }
  const [a, b, c] = args;
  const results = projectBenchmark(
    readJson(a, 'A summary'),
    (basename) => {
      const path = join(dirname(a), basename);
      check(
        lstatSync(path, { throwIfNoEntry: false })?.isFile(),
        'A local attempt file',
      );
      return readJson(path, 'A attempt');
    },
    readJson(b, 'B report'),
    readJson(c, 'C report'),
  );
  const root = join(import.meta.dir, '..');
  const readmePath = join(root, 'README.md');
  const readme = updateReadme(readFileSync(readmePath, 'utf8'), results);
  const output = join(root, 'docs/benchmarks');
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, 'results.json'),
    JSON.stringify(results, null, 2) + '\n',
  );
  writeFileSync(readmePath, readme);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof Error && !('code' in error)
        ? error.message
        : 'Benchmark summary file access failed.',
    );
    process.exitCode = 1;
  }
}
