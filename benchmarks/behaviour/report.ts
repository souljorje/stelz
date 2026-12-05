import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Result } from '#benchmarks/agent/core.ts';
import { check } from '#benchmarks/shared/benchmark-data.ts';
import { writeReportJson } from '#benchmarks/shared/run-report.ts';

import type { ProbeEvidence } from './fixture.ts';
import { taskMetrics } from './metrics.ts';
import type { Distribution } from './recorder.ts';
import { stepLabels, type TaskId, tasks } from './tasks.ts';

export const schemaVersion = 2;
export const modes = ['scripted', 'agent', 'human'] as const;
export const scriptedPasses = [
  'default',
  'keyboard',
  'balanced',
  'instant',
] as const;
const passes = [...scriptedPasses, 'agent', 'human'] as const;
const heading = (pass: Pass) =>
  pass === 'agent' ? 'Agent' : pass === 'human' ? 'Human' : 'Scripted ' + pass;
type Pass = (typeof passes)[number];
type Trial = {
  pass: Pass;
  status: 'complete' | 'incomplete';
  issue: string | null;
  evidence: ProbeEvidence | null;
};
const agentFields = [
  'runner',
  'outcome',
  'reason',
  'timing',
  'rankingExclusions',
  'issues',
  'cleanup',
  'metrics',
  'usage',
] as const;
export function agentMetadata(run: Result) {
  const fields = Object.fromEntries(agentFields.map((key) => [key, run[key]]));
  return {
    ...(fields as Pick<Result, (typeof agentFields)[number]>),
    phases: run.phases.map((phase) => ({
      status: phase.status,
      durationMs: phase.durationMs,
    })),
  };
}
export type ModeResult = {
  schemaVersion: number;
  mode: (typeof modes)[number];
  environment: Record<string, unknown>;
  startedAt: string;
  trials: Trial[];
  issues: string[];
  agent: ReturnType<typeof agentMetadata> | null;
};
const fmt = (value: number) => Number(value.toFixed(2)).toString();
const row = (cells: string[]) => '| ' + cells.join(' | ') + ' |';
const numberCell = (value?: Distribution) =>
  value?.count
    ? `${value.count} / ${fmt(value.min!)} / ${fmt(value.median!)} / ${fmt(value.max!)}`
    : '0 / —';

function table(id: TaskId, columns: (Trial | undefined)[]) {
  const checks = columns.map((trial) =>
    trial?.evidence?.checks[id] ? 'Pass' : trial ? 'Incomplete' : '',
  );
  const rows = taskMetrics(id).map((metric) => {
    const cells = columns.map((trial) => {
      const sample = trial?.evidence?.samples[id];
      if (!sample) {
        return trial ? '—' : '';
      }
      if (!metric.event) {
        return numberCell(sample.measures[metric.key]);
      }
      const { count, trusted } = sample.events[metric.key]!;
      return `${count} (${trusted})`;
    });
    return row([metric.label, ...cells]);
  });
  return [
    `## ${stepLabels[id]}`,
    '',
    row(['Metric', ...passes.map(heading)]),
    row(Array<string>(passes.length + 1).fill('---')),
    row(['Task check', ...checks]),
    ...rows,
    '',
  ];
}
function comparable(a: ModeResult, b: ModeResult) {
  const hash = (run: ModeResult) =>
    (run.environment.browserBuild as { executableSha256?: string } | null)
      ?.executableSha256;
  const executable = hash(a);
  const versions = [
    'fixtureSha256',
    'sourceStelzVersion',
    'playwright',
    'camofoxBrowser',
    'camoufoxLauncher',
    'profileSetup',
    'networkMode',
    'allowScripts',
    'os',
    'architecture',
  ];
  return (
    !!executable &&
    executable === hash(b) &&
    versions.every((key) => a.environment[key] === b.environment[key])
  );
}

function differences(title: string, a?: Trial, b?: Trial, compatible = true) {
  const heading = [`### ${title} (provisional)`, ''];
  if (a?.status !== 'complete' || b?.status !== 'complete') {
    return [...heading, 'This comparison needs two complete trials.', ''];
  }
  if (!compatible) {
    const note = 'This comparison needs matching fixture and runtime versions.';
    return [...heading, note, ''];
  }
  const scored: { score: number; text: string }[] = [];
  for (const id of tasks) {
    const lhs = a.evidence?.samples[id];
    const rhs = b.evidence?.samples[id];
    for (const { key, event, threshold, label, unit } of taskMetrics(id)) {
      const x = event ? lhs?.events[key]?.count : lhs?.measures[key]?.median;
      const y = event ? rhs?.events[key]?.count : rhs?.measures[key]?.median;
      if (!threshold || x == null || y == null || Math.abs(y - x) < threshold) {
        continue;
      }
      const delta = y - x;
      scored.push({
        score: Math.abs(delta) / Math.max(Math.abs(x), Math.abs(y)),
        text: `- ${stepLabels[id]}, ${event ? `total ${key} events` : label}: ${fmt(x)} vs ${fmt(y)} ${unit} (Δ ${delta > 0 ? '+' : ''}${fmt(delta)}).`,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const lines = scored.slice(0, 5).map(({ text }) => text);
  const empty = 'No comparable metrics met the difference thresholds.';
  return [...heading, ...(lines.length ? lines : [empty]), ''];
}
export function publish(directory: string, result: ModeResult) {
  writeReportJson(join(directory, result.mode + '.json'), result);
  const results = modes.flatMap((mode) => {
    const path = join(directory, mode + '.json');
    if (!existsSync(path)) {
      return [];
    }
    const data = JSON.parse(readFileSync(path, 'utf8')) as ModeResult;
    if (data.schemaVersion === 1) {
      return [];
    }
    check(
      data.schemaVersion === schemaVersion && data.mode === mode,
      'artifact',
    );
    return [data];
  });
  const byPass = new Map<Pass, { trial: Trial; run: ModeResult }>();
  for (const run of results) {
    for (const trial of run.trials) {
      if (!byPass.has(trial.pass)) {
        byPass.set(trial.pass, { trial, run });
      }
    }
  }
  const columns = passes.map((pass) => byPass.get(pass)?.trial);
  const human = columns.at(-1);
  const pairs: [Pass, Pass][] = [
    ['default', 'agent'],
    ['default', 'balanced'],
    ['default', 'instant'],
  ];
  if (human) {
    pairs.push(['default', 'human'], ['agent', 'human']);
  }
  const comparisons = pairs.flatMap(([left, right]) => {
    const a = byPass.get(left);
    const b = byPass.get(right);
    const compatible = !a || !b || a.run === b.run || comparable(a.run, b.run);
    return differences(
      `${heading(left)} vs ${heading(right)}`,
      a?.run.issues.length ? undefined : a?.trial,
      b?.run.issues.length ? undefined : b?.trial,
      compatible,
    );
  });
  const lines = [
    '# Stelz behaviour probe',
    '',
    'Each column gives one trial. Distributions show count / min / median / max. A dash marks unavailable data.',
    '',
    ...results.map(({ mode, startedAt, trials, issues }) => {
      const status = trials.map((t) =>
        [t.pass, t.status, t.issue].filter(Boolean).join(' '),
      );
      return `- [${mode}.json](./${mode}.json) · ${[startedAt, status.join(', '), ...issues].join(' · ')}`;
    }),
    '',
    ...tasks.flatMap((id) => table(id, columns)),
    '## Differences within these trials',
    '',
    'Largest relative gaps over the thresholds for these single trials.',
    '',
    ...comparisons,
    human ? '' : 'The human trial is pending.',
  ];
  const report = join(directory, 'report.md');
  writeFileSync(report, lines.join('\n'), { mode: 0o600 });
  return report;
}
