import { statSync } from 'node:fs';
import { join } from 'node:path';

import {
  check,
  count,
  distribution,
  identifier,
  list,
  object,
  oneOf,
  outcomes,
  readJson,
  report,
  verdicts,
} from './benchmark-data.ts';

const root = join(import.meta.dir, '../..');
const resultsPath = 'docs/benchmarks/results.json';
const unavailable = 'unavailable';
const taskMetrics = [
  'elapsedMs',
  'toolCalls',
  'totalTokens',
  'cacheReadTokens',
] as const;
const completionLabels = [...outcomes, 'unsupported'] as const;
type CompletionLabel = (typeof completionLabels)[number];
type Distribution = ReturnType<typeof distribution>;

const optionalCount = (value: unknown, field: string) =>
  value == null ? null : count(value, field);
const optionalDistribution = (value: unknown, field: string) =>
  value == null ? null : distribution(value, field);

function indexRows<K, V>(
  value: unknown,
  field: string,
  project: (row: Record<string, unknown>) => [K, V],
) {
  const data = list(value, field);
  const index = new Map(data.map((row) => project(object(row, field))));
  check(index.size === data.length, field + ' duplicate rows');
  return index;
}

function published(raw: unknown) {
  const data = report(raw, 'published results');
  const a = object(data.a, 'A');
  const b = object(data.b, 'B');
  const c = object(data.c, 'C');
  const startup = object(b.startupMs ?? {}, 'B Start times');
  const actions = object(b.actionsMs ?? {}, 'B action times');
  const load = object(b.load, 'B load');
  return {
    tasks: indexRows(a.tasks, 'A tasks', (task) => {
      const id = identifier(task.id, 'A task ID');
      const result = object(task.outcomes ?? {}, id + ' outcomes');
      const unsupported = optionalCount(task.unsupported, id + ' unsupported');
      const incomplete = optionalCount(result.incomplete, id + ' incomplete');
      const incompleteAttempts =
        incomplete == null
          ? null
          : count(incomplete - (unsupported ?? 0), id + ' incomplete attempts');
      return [
        id,
        {
          attempted: optionalCount(task.attempted, id + ' attempted'),
          completion: {
            auto: optionalCount(result.auto, id + ' auto'),
            'human-assisted': optionalCount(
              result['human-assisted'],
              id + ' human-assisted',
            ),
            incomplete: incompleteAttempts,
            unsupported,
          },
          metrics: taskMetrics.map((key) =>
            optionalDistribution(task[key], id + ' ' + key),
          ),
        },
      ];
    }),
    times: new Map([
      ['Cold Start', optionalDistribution(startup.cold, 'cold Start')],
      ['Warm Start', optionalDistribution(startup.warm, 'warm Start')],
      ['Click', optionalDistribution(actions.click, 'click')],
      ['Type', optionalDistribution(actions.type, 'type')],
    ]),
    tiers: indexRows(load.tiers, 'B load tiers', (tier) => {
      const target = count(tier.targetProfiles, 'B tier targetProfiles');
      const actual = optionalCount(
        tier.actualProfiles,
        'B tier actualProfiles',
      );
      const rss = optionalDistribution(tier.rssBytes, 'B tier RSS');
      check(target > 0, 'B tier targetProfiles');
      return [target, actual === target ? rss : null];
    }),
    sites: indexRows(c.checks, 'C checks', (site) => [
      identifier(site.id, 'C check ID'),
      site.verdict == null ? null : oneOf(site.verdict, verdicts, 'C verdict'),
    ]),
  };
}

type Published = ReturnType<typeof published>;
type Task = NonNullable<ReturnType<Published['tasks']['get']>>;
const joinedKeys = <K>(
  base: ReadonlyMap<K, unknown>,
  head: ReadonlyMap<K, unknown>,
) => new Set([...base.keys(), ...head.keys()]);
const pair = (base?: string | null, head?: string | null) =>
  `${base ?? unavailable} → ${head ?? unavailable}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const gibibytes = (bytes: number) => `${(bytes / 2 ** 30).toFixed(2)} GiB`;

function compareMedian(
  base: Distribution | null | undefined,
  head: Distribution | null | undefined,
  format: (value: number) => string = String,
) {
  const before = base?.median;
  const after = head?.median;
  let marker = '';
  if (after != null && base?.min != null && base.max != null) {
    if (after < base.min) {
      marker = ' ↓';
    } else if (after > base.max) {
      marker = ' ↑';
    }
  }
  return pair(
    before == null ? null : format(before),
    after == null ? null : format(after) + marker,
  );
}

function completion(
  task: Task | undefined,
  labels: readonly CompletionLabel[],
) {
  if (!task || labels.every((label) => task.completion[label] == null)) {
    return unavailable;
  }
  return labels
    .map((label) => {
      const value = task.completion[label];
      if (label !== 'auto') {
        return `${value ?? unavailable} ${label}`;
      }
      return task.attempted == null || value == null
        ? `${value ?? unavailable} automatic`
        : `${value}/${task.attempted} automatic`;
    })
    .join(', ');
}

function load(source: string) {
  try {
    const entry = statSync(source, { throwIfNoEntry: false });
    if (entry) {
      if (!entry.isFile()) {
        throw Error('Expected a benchmark JSON file.');
      }
      return published(readJson(source));
    }
    const git = Bun.spawnSync(
      [
        'git',
        'show',
        '--no-textconv',
        '--end-of-options',
        `${source}:${resultsPath}`,
      ],
      { cwd: root, stderr: 'pipe' },
    );
    if (git.exitCode !== 0) {
      throw Error(`Cannot read ${resultsPath} from the Git ref.`);
    }
    return published(readJson(source, source, () => git.stdout.toString()));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw Error(`Cannot compare ${JSON.stringify(source)}. ${reason}`);
  }
}

export function compareResults(base: unknown, head: unknown) {
  return render(published(base), published(head));
}

function render(base: Published, head: Published) {
  const taskRows = [...joinedKeys(base.tasks, head.tasks)].map((id) => {
    const before = base.tasks.get(id);
    const after = head.tasks.get(id);
    const labels = completionLabels.filter((key) => {
      const previous = before?.completion[key];
      const next = after?.completion[key];
      return (
        key === 'auto' ||
        (previous ?? 0) > 0 ||
        (next ?? 0) > 0 ||
        (before != null &&
          after != null &&
          (previous == null) !== (next == null))
      );
    });
    const cells = [
      `\`${id}\``,
      pair(completion(before, labels), completion(after, labels)),
      ...taskMetrics.map((key, index) =>
        compareMedian(
          before?.metrics[index],
          after?.metrics[index],
          key === 'elapsedMs' ? seconds : String,
        ),
      ),
    ];
    return `| ${cells.join(' | ')} |`;
  });
  const runtime = Array.from(
    base.times,
    ([label, before]) =>
      `| ${label} | ${compareMedian(before, head.times.get(label), seconds)} |`,
  );
  const rss = [...joinedKeys(base.tiers, head.tiers)]
    .sort((a, b) => a - b)
    .map(
      (tier) =>
        `| RSS (${tier} ${tier === 1 ? 'profile' : 'profiles'}) | ${compareMedian(base.tiers.get(tier), head.tiers.get(tier), gibibytes)} |`,
    );
  const sites = [...joinedKeys(base.sites, head.sites)].map(
    (id) => `| \`${id}\` | ${pair(base.sites.get(id), head.sites.get(id))} |`,
  );
  return [
    'Cells show base → head. ↑ and ↓ mark head medians outside the base min–max range.',
    '',
    '| Task | Completion | Median time | Median calls | Median total tokens | Median cache-read tokens |',
    '| --- | --- | --- | --- | --- | --- |',
    ...taskRows,
    '',
    '| Runtime | Median |',
    '| --- | --- |',
    ...runtime,
    ...rss,
    '',
    '| Public site | Verdict |',
    '| --- | --- |',
    ...sites,
  ].join('\n');
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 2) {
      throw Error('Usage: bun run bench:compare [base] [head]');
    }
    const [base = 'origin/main', head = join(root, resultsPath)] = args;
    console.log(render(load(base), load(head)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
