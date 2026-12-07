import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Task } from '#benchmarks/agent/runners/contracts.ts';
import { localTasks } from '#benchmarks/agent/tasks/local/index.ts';
import { PLAYGROUND_LABELS } from '#benchmarks/public-sites/sites/fingerprint-playground.ts';
import { SITES } from '#benchmarks/public-sites/sites/index.ts';
import { PIXELSCAN_CARDS } from '#benchmarks/public-sites/sites/pixelscan.ts';
import { REBROWSER_FAILURE_LABELS } from '#benchmarks/public-sites/sites/rebrowser.ts';

import {
  check,
  count,
  distribution,
  identifier,
  list,
  match,
  nullable,
  number,
  object,
  oneOf,
  outcomes,
  readJson,
  report,
  verdicts,
} from './benchmark-data.ts';

type BenchmarkTask = Pick<Task, 'id' | 'requires'>;
type ReadAttempt = (taskId: string, repetition: number) => unknown;

const scriptedOutcomes = ['auto', 'incomplete'] as const;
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

function timestamp(value: unknown, field: string) {
  const stamp = match(
    value,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    field,
  );
  const time = new Date(stamp);
  check(Number.isFinite(time.getTime()) && time.toISOString() === stamp, field);
  return stamp;
}

function date(value: unknown) {
  return timestamp(value, 'startedAt').slice(0, 10);
}

function projectEnvironment(raw: unknown, field: string) {
  const host = object(raw, `${field} environment`);
  const browserField = `${field} browserBuild`;
  const release = nullable(
    host.browserBuild,
    (value) => object(value, browserField).release,
  );
  return {
    stelzVersion: match(host.stelzVersion, version, `${field} stelzVersion`),
    gitCommit: nullable(host.gitCommit, (value) =>
      match(value, /^[a-f0-9]{40}$/i, `${field} gitCommit`),
    ),
    browserBuild: nullable(
      release,
      (value) => 'v' + match(value, build, browserField).replace(/^v/, ''),
    ),
    architecture: nullable(host.architecture, (value) =>
      oneOf(value, ['arm64', 'x64'], `${field} architecture`),
    ),
    cpuModel: nullable(host.cpuModel, (value) =>
      plain(value, `${field} cpuModel`),
    ),
    memoryBytes: nullable(host.memoryBytes, (value) => {
      const memory = count(value, `${field} memoryBytes`);
      check(memory > 0, `${field} memoryBytes`);
      return memory;
    }),
    networkMode: oneOf(
      host.networkMode,
      ['direct', 'proxy'],
      `${field} networkMode`,
    ),
    os: nullable(host.os, (value) => osFamily(value, `${field} os`)),
    osRelease: nullable(host.osRelease, (value) =>
      osRelease(value, `${field} osRelease`),
    ),
  };
}

function projectRunner(raw: unknown) {
  const data = object(raw, 'runner');
  const provider =
    data.provider === null ? null : plain(data.provider, 'provider');
  return {
    agent: plain(data.agent === undefined ? provider : data.agent, 'agent'),
    harness: plain(
      data.harness === undefined ? provider : data.harness,
      'harness',
    ),
    provider,
    model: plain(data.model, 'model'),
    effort: plain(data.effort, 'effort'),
    stack: plain(data.stack, 'stack'),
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
    min: sorted.at(0) ?? null,
    max: sorted.at(-1) ?? null,
  };
}

function projectSamples(samples: ReturnType<typeof loadAttempts>) {
  const attempted = samples.filter(({ unsupported }) => !unsupported);
  const eligible = attempted.filter(({ excluded }) => !excluded);
  const usage = eligible.flatMap(({ usage }) =>
    usage?.totalTokens == null ? [] : [usage],
  );
  return {
    attempted: attempted.length,
    unsupported: samples.length - attempted.length,
    rankingExclusions: attempted.length - eligible.length,
    outcomes: tally(
      outcomes,
      samples.map(({ outcome }) => outcome),
    ),
    elapsedMs: aggregate(eligible.map(({ timing }) => timing.elapsedMs)),
    toolCalls: aggregate(eligible.map(({ toolCalls }) => toolCalls)),
    totalTokens: aggregate(usage.map(({ totalTokens }) => totalTokens)),
    cacheReadTokens: aggregate(
      usage.map(({ cacheReadTokens }) => cacheReadTokens),
    ),
  };
}

function loadAttempts(
  summary: Record<string, unknown>,
  read: ReadAttempt,
  catalog: BenchmarkTask[],
  part: 'A' | 'D',
) {
  const taskIds = new Set(
    catalog.map(({ id }) => identifier(id, `${part} task ID`)),
  );
  return list(summary.attempts, `${part} attempts`).map((value) => {
    const entry = object(value, `${part} attempt reference`);
    const taskId = identifier(entry.task_id, `${part} attempt task ID`);
    check(taskIds.has(taskId), `${part} attempt (unknown task ID)`);
    const repetition = count(entry.repetition, `${part} attempt repetition`);
    const resultPath = `${taskId}-${repetition}/result.json`;
    check(repetition > 0, `${part} attempt repetition`);
    check(entry.result === resultPath, `${part} attempt result path`);
    const field = `${part} attempt result (${taskId} #${repetition})`;
    const result = report(read(taskId, repetition), field);
    check(
      result.task_id === taskId && result.repetition === repetition,
      `${part} attempt reference (result mismatch)`,
    );
    const timing = object(result.timing, `${part} timing`);
    const rawUsage =
      part === 'A' && result.usage !== undefined
        ? object(result.usage, 'A usage')
        : null;
    const phases = part === 'A' ? list(result.phases, 'A phases') : [];
    const usage =
      rawUsage &&
      phases.every((phase) => object(phase, 'A phase').status === 'completed')
        ? {
            totalTokens: nullable(rawUsage.totalTokens, (value) =>
              count(value, 'A totalTokens'),
            ),
            cacheReadTokens: nullable(rawUsage.cacheReadTokens, (value) =>
              count(value, 'A cacheReadTokens'),
            ),
          }
        : null;
    if (part === 'D') {
      check(
        object(result.evaluation, 'D evaluation').type === 'public-site',
        'D attempt evaluation',
      );
    }
    return {
      task_id: taskId,
      repetition,
      runner: projectRunner(result.runner),
      environment: result.environment,
      timing: {
        startedAt: timestamp(timing.startedAt, `${part} startedAt`),
        elapsedMs: count(timing.elapsedMs, `${part} elapsedMs`),
      },
      outcome: oneOf(result.outcome, outcomes, `${part} outcome`),
      unsupported: result.reason === 'unsupported_capability',
      excluded:
        part === 'A' &&
        list(result.rankingExclusions, 'A ranking exclusions').length > 0,
      toolCalls:
        part === 'A'
          ? list(result.action_history, 'A action history').length
          : 0,
      usage,
      verdict:
        part === 'D' && result.publicSite !== undefined
          ? oneOf(
              object(result.publicSite, 'D site').verdict,
              verdicts,
              'D verdict',
            )
          : ('ERROR' as const),
    };
  });
}

function projectA(
  source: unknown,
  readAttempt: ReadAttempt,
  catalog: BenchmarkTask[],
) {
  const summary = report(source, 'A summary');
  check(summary.aborted === false, 'A summary (batch aborted)');
  const coverage = 'Part A coverage';
  const planned = count(summary.plannedAttempts, `${coverage} plannedAttempts`);
  const repetitions = planned / catalog.length;
  check(
    repetitions > 0 && Number.isInteger(repetitions),
    `${coverage} plannedAttempts`,
  );
  check(
    new Set(catalog.map(({ id }) => id)).size === catalog.length,
    `${coverage} duplicate task IDs`,
  );
  const attempts = loadAttempts(summary, readAttempt, catalog, 'A');
  const grouped = Map.groupBy(attempts, ({ task_id }) => task_id);
  for (const { id } of catalog) {
    const group = grouped.get(id) ?? [];
    check(
      group.length === repetitions &&
        group.every((row) => row.repetition <= repetitions),
      `${coverage} (${id} repetitions)`,
    );
    check(
      new Set(group.map((row) => row.repetition)).size === repetitions,
      `${coverage} (${id} duplicate repetition)`,
    );
  }
  const runner = attempts[0].runner;
  let capabilities: string[] | null = null;
  for (const result of attempts) {
    check(
      isDeepStrictEqual(result.runner, runner),
      'A attempt runner (result mismatch)',
    );
    const reported = object(result.environment, 'A environment').capabilities;
    if (reported === null) {
      continue;
    }
    const ids = list(reported, 'A capabilities').map((value) =>
      identifier(value, 'A capability'),
    );
    const unique = new Set(ids);
    check(unique.size === ids.length, 'A capabilities (duplicate identifier)');
    check(
      capabilities === null ||
        (capabilities.length === unique.size &&
          capabilities.every((id) => unique.has(id))),
      'A attempt capabilities (result mismatch)',
    );
    capabilities ??= ids;
  }
  const provenance = attempts.map((result) =>
    projectEnvironment(result.environment, 'A'),
  );
  check(
    provenance.every((host) => isDeepStrictEqual(host, provenance[0])),
    'A attempt environment (result mismatch)',
  );
  return {
    provenance: {
      runDateUtc: attempts
        .map(({ timing }) => date(timing.startedAt))
        .sort()[0],
      ...provenance[0],
      runner,
    },
    capabilities: capabilities ?? [],
    ...projectSamples(attempts),
    tasks: catalog.map(({ id, requires }) => ({
      id,
      requires: requires.map((value) => identifier(value, 'A task capability')),
      ...projectSamples(grouped.get(id)!),
    })),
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
      ...projectEnvironment(raw.environment, 'B'),
      osVersion: nullable(host.osVersion, (value) =>
        match(value, /^\d{1,5}\.\d{1,5}(?:\.\d{1,5})?$/, 'B osVersion'),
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

const cardGroups = ['clearCards', 'failedCards', 'pendingCards'] as const;
const siteFailureLabels = new Map<string, readonly string[]>([
  ['fingerprint-playground', PLAYGROUND_LABELS],
  ['pixelscan', PIXELSCAN_CARDS],
  ['rebrowser', REBROWSER_FAILURE_LABELS],
]);

function projectCardLists(id: string, details: unknown) {
  const cards: Partial<Record<(typeof cardGroups)[number], string[]>> = {};
  const allowed = id === 'pixelscan' ? PIXELSCAN_CARDS : [];
  if (details && typeof details === 'object') {
    const fields = details as Record<string, unknown>;
    for (const key of cardGroups) {
      if (!(key in fields)) {
        continue;
      }
      const field = 'C ' + key;
      const labels = fields[key];
      check(typeof labels === 'string', field);
      const list = labels === 'None' ? [] : labels.split(', ');
      for (const label of list) {
        oneOf(label, allowed, field);
      }
      check(new Set(list).size === list.length, field);
      cards[key] = list;
    }
  }
  return cards;
}

function projectFailedLabels(
  id: string,
  details: unknown,
  failedCards: string[] = [],
) {
  const labels = new Set(failedCards);
  if (details && typeof details === 'object') {
    for (const [label, value] of Object.entries(details)) {
      if (
        typeof value === 'string' &&
        (value === 'detected' || /^FAIL\b/.test(value))
      ) {
        labels.add(label);
      }
    }
  }
  const allowed = siteFailureLabels.get(id) ?? [];
  return [...labels].map((label) => oneOf(label, allowed, 'C failed label'));
}

function projectC(source: unknown) {
  const raw = report(source, 'C report');
  const host = object(raw.environment, 'C environment');
  const scriptsOptIn = Object.hasOwn(host, 'scriptsOptIn');
  if (scriptsOptIn) {
    check(
      typeof host.scriptsOptIn === 'string' && host.scriptsOptIn.length > 0,
      'C scriptsOptIn',
    );
  }
  const checks = list(raw.results, 'C results').map((value) => {
    const entry = object(value, 'C check');
    const verdict = oneOf(entry.status, verdicts, 'C verdict');
    const id = identifier(entry.id, 'C check ID');
    const cards = projectCardLists(id, entry.details);
    const { startedAt, finishedAt } = entry;
    return {
      id,
      outcome: oneOf(entry.outcome, outcomes, 'C outcome'),
      verdict,
      ...(startedAt !== undefined &&
        finishedAt !== undefined && {
          durationMs: count(
            Date.parse(timestamp(finishedAt, 'C finishedAt')) -
              Date.parse(timestamp(startedAt, 'C startedAt')),
            'C durationMs',
          ),
        }),
      ...(entry.score === undefined
        ? {}
        : { score: number(entry.score, 'C score') }),
      ...cards,
      ...(verdict === 'FAIL' && {
        failedLabels: projectFailedLabels(id, entry.details, cards.failedCards),
      }),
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
      ...projectEnvironment(raw.environment, 'C'),
      scriptsOptIn,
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

type DSource = { source: unknown; read: ReadAttempt; tasks: BenchmarkTask[] };

export function projectD({ source, read, tasks: catalog }: DSource) {
  const summary = report(source, 'D summary');
  check(summary.aborted === false, 'D summary (batch aborted)');
  const attempts = loadAttempts(summary, read, catalog, 'D');
  check(attempts.length > 0, 'D attempts (empty)');
  const runner = attempts[0].runner;
  check(
    attempts.every((result) => isDeepStrictEqual(result.runner, runner)),
    'D attempt runner (result mismatch)',
  );
  const provenance = attempts.map((result) =>
    projectEnvironment(result.environment, 'D'),
  );
  check(
    provenance.every((host) => isDeepStrictEqual(host, provenance[0])),
    'D attempt environment (result mismatch)',
  );
  const tasks = Array.from(
    Map.groupBy(attempts, ({ task_id }) => task_id),
    ([id, samples]) => {
      const times = samples
        .map(({ timing }) => timing.elapsedMs)
        .sort((left, right) => left - right);
      return {
        id,
        attempted: samples.length,
        verdicts: tally(
          verdicts,
          samples.map(({ verdict }) => verdict),
        ),
        medianElapsedMs: times[(times.length - 1) >> 1],
      };
    },
  );
  return {
    status: 'complete' as const,
    provenance: {
      runDateUtc: attempts
        .map(({ timing }) => date(timing.startedAt))
        .sort()[0],
      stelzVersion: provenance[0].stelzVersion,
      runner: {
        agent: runner.agent,
        model: runner.model,
        effort: runner.effort,
        stack: runner.stack,
      },
    },
    tasks,
  };
}

export function projectBenchmark(
  a: unknown,
  readAttempt: ReadAttempt,
  tasks: BenchmarkTask[],
  b: unknown,
  c: unknown,
  generatedAt = new Date(),
  d?: DSource,
) {
  return {
    schemaVersion: 2,
    generatedDateUtc: generatedAt.toISOString().slice(0, 10),
    a: projectA(a, readAttempt, tasks),
    b: projectB(b),
    c: projectC(c),
    d: d ? projectD(d) : { status: 'pending' as const },
  };
}

const start = '<!-- benchmark-summary:start -->';
const end = '<!-- benchmark-summary:end -->';

const markdownText = (value: string) =>
  value.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>|&]/g, '\\$&');
const markdownUrl = (value: string) =>
  value.replace(/[\s\\<>|]/g, encodeURIComponent).replace(/[()&]/g, '\\$&');

export function updateReadme(
  readme: string,
  { a, b, c, d }: ReturnType<typeof projectBenchmark>,
  tasks: readonly Pick<Task, 'id' | 'summary'>[],
  legacyAgentHeading = false,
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
  }: {
    runDateUtc: string;
    stelzVersion: string;
  }) => `${runDateUtc} (Stelz ${stelzVersion})`;
  const seconds = (ms: number | null | undefined, missing = 'unavailable') =>
    ms == null ? missing : `${(ms / 1000).toFixed(1)} s`;
  const agentRows = a.tasks.map(
    ({ id, requires, attempted, unsupported, outcomes, elapsedMs }) => {
      const task = tasks.find((task) => task.id === id);
      check(task, 'README task ' + id);
      const missing = requires.filter((name) => !a.capabilities.includes(name));
      const skipped = missing.length
        ? `not run: needs ${missing.join(', ')}`
        : 'not run';
      const results = [];
      if (attempted > 0) {
        results.push(`${outcomes.auto}/${attempted} automatic`);
      }
      if (outcomes['human-assisted'] > 0) {
        results.push(`${outcomes['human-assisted']} human-assisted`);
      }
      if (unsupported > 0) {
        results.push(attempted ? `${unsupported} ${skipped}` : skipped);
      }
      return `| \`${id}\` | ${markdownText(task.summary)} | ${results.join(', ')} | ${seconds(elapsedMs.median, '–')} |`;
    },
  );
  const highestTier = b.load.tiers
    .filter(
      ({ actualProfiles, targetProfiles }) => actualProfiles === targetProfiles,
    )
    .sort((left, right) => right.targetProfiles - left.targetProfiles)[0];
  const ready = highestTier?.actualProfiles;
  const memory = highestTier?.rssBytes.median ?? null;
  const siteRows = c.checks.map(
    ({
      id,
      verdict,
      durationMs,
      score,
      failedLabels,
      failedCards,
      pendingCards,
    }) => {
      const site = SITES.find((site) => site.id === id);
      check(site, 'README site ' + id);
      const details = [];
      if (score !== undefined) {
        details.push(`score ${score}`);
      }
      const labels = failedLabels?.filter(
        (label) => !failedCards?.includes(label),
      );
      if (labels?.length) {
        details.push(...labels);
      }
      if (failedCards?.length) {
        // A failed card on a PASS is an advisory.
        const kind = verdict === 'PASS' ? 'advisory' : 'failed';
        details.push(`${kind}: ${failedCards.join(', ')}`);
      }
      if (pendingCards?.length) {
        details.push(`pending: ${pendingCards.join(', ')}`);
      }
      const assessment = details.length
        ? `${verdict} (${details.join(', ')})`
        : verdict;
      const link = `[${markdownText(site.name)}](${markdownUrl(site.url)})`;
      return `| ${link} | ${markdownText(site.checks)} | ${assessment} | ${seconds(durationMs, '–')} |`;
    },
  );
  const { agent, model, effort, stack } = a.provenance.runner;
  const publicAgent =
    d.status === 'complete'
      ? [
          '',
          legacyAgentHeading
            ? '### Public captcha runs'
            : '### Public agent runs',
          '',
          `On ${stamp(d.provenance)}, the ${markdownText(d.provenance.runner.agent)} agent with ${markdownText(d.provenance.runner.model)} (${markdownText(d.provenance.runner.effort)}) drove the ${markdownText(d.provenance.runner.stack)} stack through MCP on ${legacyAgentHeading ? 'public captcha demos' : 'public diagnostic pages'}.`,
          '',
          '| Site | What it checks | Result | Median time |',
          '| --- | --- | --- | --- |',
          ...d.tasks.map(
            ({ id, attempted, verdicts: counts, medianElapsedMs }) => {
              const site = SITES.find((site) => site.id === id);
              check(site, 'README agent site ' + id);
              const passed = counts.PASS;
              const verdictsOf = Object.entries(counts).filter(
                ([, n]) => n > 0,
              );
              const result =
                verdictsOf.length === 1 && attempted === 1
                  ? verdictsOf[0][0]
                  : `${passed}/${attempted} PASS, ` +
                    verdictsOf
                      .filter(([name]) => name !== 'PASS')
                      .map(([name, n]) => `${n} ${name}`)
                      .join(', ');
              return `| [${markdownText(site.name)}](${markdownUrl(site.url)}) | ${markdownText(site.checks)} | ${result} | ${seconds(medianElapsedMs, '–')} |`;
            },
          ),
        ]
      : [];
  const repetitions = (a.attempted + a.unsupported) / a.tasks.length;
  const lines = [
    '## Benchmarks',
    '',
    '### Public sites',
    '',
    `On ${stamp(c.provenance)}, the ${c.provenance.runner.harness} used ${c.provenance.runner.interface} to read verdicts on public bot-detection pages in a dedicated profile.`,
    '',
    '| Site | What it checks | Verdict | Time |',
    '| --- | --- | --- | --- |',
    ...siteRows,
    ...publicAgent,
    '',
    '### Agent tasks',
    '',
    `On ${stamp(a.provenance)}, the ${markdownText(agent)} agent with ${markdownText(model)} (${markdownText(effort)}) drove the ${markdownText(stack)} stack through MCP on ${a.tasks.length} local tasks, with ${repetitions} planned attempts per task.`,
    '',
    '| Task | What it checks | Result | Median time |',
    '| --- | --- | --- | --- |',
    ...agentRows,
    '',
    '### Runtime',
    '',
    `On ${stamp(b.provenance)}, the Bun ${b.provenance.runner.bunVersion} runner used the ${b.provenance.runner.harness} to measure Start time and resource use on one machine.`,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Start median (cold / warm) | ${seconds(b.startupMs.cold.median)} / ${seconds(b.startupMs.warm.median)} |`,
    `| Click median | ${seconds(b.actionsMs.click?.median)} |`,
    `| Type median | ${seconds(b.actionsMs.type?.median)} |`,
    `| Highest tier ready | ${ready === undefined ? 'unavailable' : `${ready} profile${ready === 1 ? '' : 's'}`} |`,
    `| Memory at that tier (median summed RSS) | ${memory === null ? 'unavailable' : `${(memory / 2 ** 30).toFixed(1)} GiB`} |`,
    '',
    'A pass does not guarantee that websites cannot detect automation.',
    '',
    '[Results JSON](docs/benchmarks/results.json) · [Methodology](docs/benchmarks/methodology.md)',
  ];
  return (
    readme.slice(0, first + start.length) +
    '\n\n' +
    lines.join('\n') +
    '\n' +
    readme.slice(last)
  );
}

function readAttemptFile(summaryPath: string, part: 'A' | 'D'): ReadAttempt {
  return (taskId, repetition) => {
    const path = join(
      dirname(summaryPath),
      `${taskId}-${repetition}`,
      'result.json',
    );
    check(
      lstatSync(path, { throwIfNoEntry: false })?.isFile(),
      `${part} attempt file`,
    );
    return readJson(path, `${part} attempt`);
  };
}

function main(args: string[]) {
  if (args.length !== 3 && args.length !== 4) {
    throw Error(
      'Usage: bun benchmarks/shared/summary.ts <A-summary> <B-report> <C-report> [<D-summary>]',
    );
  }
  const [a, b, c, d] = args;
  const root = join(import.meta.dir, '..', '..');
  const tasks = localTasks;
  const results = projectBenchmark(
    readJson(a, 'A summary'),
    readAttemptFile(a, 'A'),
    tasks,
    readJson(b, 'B report'),
    readJson(c, 'C report'),
    new Date(),
    d
      ? {
          source: readJson(d, 'D summary'),
          read: readAttemptFile(d, 'D'),
          tasks: SITES.map(({ id }) => ({ id, requires: [] })),
        }
      : undefined,
  );
  const readmePath = join(root, 'README.md');
  const readme = updateReadme(
    readFileSync(readmePath, 'utf8'),
    results,
    tasks,
    results.d.status === 'complete' &&
      // Keep the published heading until the clean publication rerun.
      results.d.provenance.runner.agent === 'bb-opencode',
  );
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
