import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Result } from '#benchmarks/agent/core.ts';
import { writeReportJson } from '#benchmarks/shared/run-report.ts';

import type { Coverage } from './coverage.ts';
import type { ProbeEvidence } from './fixture.ts';
import {
  eventGroups,
  type EventName,
  measurements,
  taskGroups,
} from './metrics.ts';
import type { Distribution, TaskSample } from './recorder.ts';
import { stepLabels, type TaskId, tasks } from './tasks.ts';

export const modes = ['scripted', 'agent', 'human'] as const;
export type Mode = (typeof modes)[number];
export const scriptedPasses = [
  'default',
  'keyboard',
  'balanced',
  'instant',
] as const;
export type Pass = (typeof scriptedPasses)[number] | 'agent' | 'human';

export type Trial = {
  pass: Pass;
  status: 'complete' | 'incomplete';
  issue: string | null;
  evidence: ProbeEvidence | null;
};

export type AgentMetadata = Pick<
  Result,
  | 'runner'
  | 'environment'
  | 'outcome'
  | 'reason'
  | 'evaluation'
  | 'timing'
  | 'phases'
  | 'rankingExclusions'
  | 'issues'
  | 'cleanup'
  | 'metrics'
  | 'usage'
>;

export type ModeResult = {
  schemaVersion: 1;
  mode: Mode;
  environment: Record<string, unknown>;
  startedAt: string;
  trials: Trial[];
  issues: string[];
  coverage: Coverage | null;
  agent: AgentMetadata | null;
};

const headings = {
  default: 'Scripted default',
  keyboard: 'Scripted keyboard',
  balanced: 'Scripted balanced',
  instant: 'Scripted instant',
  agent: 'Agent',
  human: 'Human',
} satisfies Record<Pass, string>;
const passes = [...scriptedPasses, 'agent', 'human'] as const;
const fmt = (n: number) => Number(n.toFixed(2)).toString();

function dist(value: Distribution | undefined) {
  if (!value?.count || value.median === null) {
    return '0 / —';
  }
  return `${value.count} / ${fmt(value.min!)} / ${fmt(value.median)} / ${fmt(value.max!)}`;
}

function eventCount(value: TaskSample['events'][string] | undefined) {
  return value ? `${value.count} (${value.trusted})` : '—';
}

function tableForTask(id: TaskId, columns: (Trial | undefined)[]) {
  function row(
    label: string,
    render: (trial: Trial, sample: TaskSample | undefined) => string,
  ) {
    return (
      '| ' +
      [
        label,
        ...columns.map((trial) =>
          trial ? render(trial, trial.evidence?.samples[id]) : '',
        ),
      ].join(' | ') +
      ' |'
    );
  }
  const relevantEvents: readonly EventName[] = [
    ...eventGroups.lifecycle,
    ...eventGroups.controlFocus,
    ...(id === 'click' || id === 'drag'
      ? eventGroups.pointer
      : id === 'scroll'
        ? eventGroups.scroll
        : eventGroups.key),
  ];
  return [
    `## ${stepLabels[id]}`,
    '',
    '| Metric | ' + passes.map((pass) => headings[pass]).join(' | ') + ' |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    row('Task check', (trial) =>
      trial.evidence?.checks[id] ? 'Pass' : 'Incomplete',
    ),
    ...Object.entries({
      ...measurements.common,
      ...measurements[taskGroups[id]],
    }).map(([key, label]) =>
      row(label, (_trial, sample) =>
        sample ? dist(sample.measures[key]) : '—',
      ),
    ),
    ...relevantEvents.map((label) =>
      row(`${label} events (trusted)`, (_trial, sample) =>
        sample ? eventCount(sample.events[label]) : '—',
      ),
    ),
    '',
  ];
}

type Measure = {
  name: string;
  unit: string;
  min: number;
  value: (sample: TaskSample) => number | null;
};
const median = (
  key: string,
  name: string,
  unit: string,
  min: number,
): Measure => ({
  name,
  unit,
  min,
  value: (s) => s.measures[key]?.median ?? null,
});
const count = (key: string, name: string): Measure => ({
  name,
  unit: 'events',
  min: 1,
  value: (s) => s.events[key]?.count ?? null,
});
const typing = [
  count('keydown', 'key downs'),
  median('downGap', 'keydown interval', 'ms', 5),
  median('keyHold', 'key hold', 'ms', 5),
];
const byTask: Record<TaskId, Measure[]> = {
  click: [
    median('approachMoves', 'approach moves', 'moves', 1),
    median('approachPath', 'approach path', 'CSS px', 3),
    median('approachAverageSpeed', 'approach speed', 'CSS px/s', 10),
    median('approachDuration', 'approach duration', 'ms', 5),
    median('approachStraightness', 'approach straightness', 'ratio', 0.05),
    median('buttonHold', 'button hold', 'ms', 5),
    median('clickOffset', 'click offset', 'CSS px', 3),
  ],
  short: typing,
  long: typing,
  select: [count('change', 'change events'), count('keydown', 'key downs')],
  press: [median('keyHold', 'key hold', 'ms', 5)],
  scroll: [
    count('wheel', 'wheel events'),
    count('scroll', 'scroll events'),
    median('scrollGap', 'scroll interval', 'ms', 5),
  ],
  drag: [
    count('pointermove', 'held pointer moves'),
    median('dragDuration', 'drag duration', 'ms', 5),
    median('dragAverageSpeed', 'drag speed', 'CSS px/s', 10),
  ],
};

function differences(
  title: string,
  reference: Trial | undefined,
  compare: Trial | undefined,
  comparable = true,
) {
  const lines = [`### ${title}`, ''];
  if (reference?.status !== 'complete' || compare?.status !== 'complete') {
    return [...lines, 'This comparison needs two complete trials.', ''];
  }
  if (!comparable) {
    return [
      ...lines,
      'This comparison needs matching fixture and runtime versions.',
      '',
    ];
  }
  const scored = tasks
    .flatMap((id) => {
      const lhs = reference.evidence?.samples[id];
      const rhs = compare.evidence?.samples[id];
      if (!lhs || !rhs) {
        return [];
      }
      return [
        median('duration', 'first input to completion', 'ms', 10),
        id === 'click'
          ? median('loadToFirstPageInput', 'load to first page input', 'ms', 10)
          : median('actionGap', 'gap after prior task', 'ms', 10),
        ...byTask[id],
      ].flatMap((m) => {
        const a = m.value(lhs);
        const b = m.value(rhs);
        if (a === null || b === null || Math.abs(b - a) < m.min) {
          return [];
        }
        const score = Math.abs(b - a) / Math.max(Math.abs(a), Math.abs(b));
        return [
          {
            score,
            text: `- ${stepLabels[id]}, ${m.name}: ${fmt(a)} vs ${fmt(b)} ${m.unit} (Δ ${b > a ? '+' : ''}${fmt(b - a)}).`,
          },
        ];
      });
    })
    .sort((a, b) => b.score - a.score);
  return [
    ...lines,
    ...(scored.length
      ? scored.slice(0, 5).map(({ text }) => text)
      : ['No comparable metrics met the difference thresholds.']),
    '',
  ];
}

function coverageReport(coverage: Coverage | null | undefined) {
  const lines = ['## Window comparison', ''];
  if (!coverage) {
    return [...lines, 'No window samples recorded.', ''];
  }
  const covered = coverage.windows.find(
    ({ condition }) => condition === 'covered',
  );
  const nativePopup = covered?.cover?.start.probeOpener === true;
  const fullViewport =
    covered?.overlap.start?.minViewportFraction === 1 &&
    covered.overlap.end?.minViewportFraction === 1;
  const verified =
    coverage.status === 'verified' && nativePopup && fullViewport;
  lines.push(
    `**${verified ? 'verified' : 'inconclusive'}**. Each window targets ${coverage.targetMs} ms and requests an interval timer every ${coverage.timerIntervalMs} ms.`,
    'The overlap column gives the minimum share of the probe viewport behind the cover based on page-reported bounds.',
    'Verification requires distinct windows, full viewport coverage, and stable focus in the popup alone.',
    'The JSON gives both endpoints, actual elapsed time, start skew, and reported bounds in CSS pixels. The page cannot measure native stacking directly.',
    '',
    '| Condition | Page | Elapsed ms | rAF count | rAF/s | Timer count | Timer/s | Focus start/end | Visible start/end | Minimum viewport overlap start/end | Evidence |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const item of coverage.windows) {
    const overlap = [item.overlap.start, item.overlap.end]
      .map((v) => v?.minViewportFraction)
      .map((fraction) => (fraction == null ? '—' : `${fmt(fraction * 100)}%`))
      .join('/');
    const evidence =
      item.reasons.join(', ') ||
      (item.condition === 'covered'
        ? !nativePopup
          ? 'distinct_native_popup_unverified'
          : !fullViewport
            ? 'full_viewport_coverage_unverified'
            : item.status
        : item.status);
    for (const [role, sample] of [
      ['probe', item.probe],
      ['cover', item.cover],
    ] as const) {
      if (role === 'cover' && item.condition !== 'covered' && !sample) {
        continue;
      }
      const fields = sample
        ? [
            fmt(sample.elapsedMs),
            sample.rafCount,
            fmt(sample.rafPerSecond),
            sample.timerCount,
            fmt(sample.timerPerSecond),
            `${sample.start.focused}/${sample.end.focused}`,
            `${sample.start.visible}/${sample.end.visible}`,
          ]
        : Array.from({ length: 7 }, () => '—');
      lines.push(
        `| ${[item.condition, role, ...fields, overlap, evidence].join(' | ')} |`,
      );
    }
  }
  lines.push('');
  if (coverage.issues.length) {
    lines.push(`Coverage issues ${coverage.issues.join(', ')}.`, '');
  }
  if (verified) {
    const [front, back, returned] = coverage.windows.map(({ probe }) => probe!);
    lines.push(
      `The covered probe changed by ${fmt(back!.rafPerSecond - front!.rafPerSecond)} rAF/s and ${fmt(back!.timerPerSecond - front!.timerPerSecond)} timers/s from foreground.`,
      `The final foreground sample recorded ${fmt(returned!.rafPerSecond)} rAF/s and ${fmt(returned!.timerPerSecond)} timers/s.`,
      '',
    );
  } else {
    lines.push(
      'The available samples give rates only. The evidence does not establish a covered-window effect.',
      '',
    );
  }
  return lines;
}

function runtime(result: ModeResult) {
  const env = result.agent?.environment ?? result.environment;
  return env.browserBuild as
    | { version?: string; build?: string; executableSha256?: string }
    | null
    | undefined;
}

function markdown(results: ModeResult[]) {
  const trials = results.flatMap(({ trials }) => trials);
  const get = (pass: Pass) => trials.find((trial) => trial.pass === pass);
  const human = get('human');
  function comparable(a: Mode, b: Mode) {
    const first = results.find(({ mode }) => mode === a);
    const second = results.find(({ mode }) => mode === b);
    return (
      !!first &&
      !!second &&
      !!runtime(first)?.executableSha256 &&
      runtime(first)?.executableSha256 === runtime(second)?.executableSha256 &&
      (
        [
          'fixtureSha256',
          'sourceStelzVersion',
          'playwright',
          'camofoxBrowser',
          'camoufoxLauncher',
          'os',
          'architecture',
        ] as const
      ).every((key) => first.environment[key] === second.environment[key])
    );
  }
  return [
    '# Stelz behaviour probe',
    '',
    'Each column contains at most one local trial. Distributions summarize events within that trial.',
    'Distribution cells show count / min / median / max. A dash marks an unavailable value. Blank columns have no recorded trial.',
    'The JSON gives page lifecycle counts, trust, and timing from navigation. All input paths used direct profiles with scripts off.',
    'See the [probe procedure and upstream settings](https://github.com/souljorje/stelz/tree/main/benchmarks/behaviour).',
    '',
    ...results.flatMap((result) => [
      `- [${result.mode}.json](./${result.mode}.json) · ${result.startedAt} · ${result.trials
        .map(
          ({ pass, status, issue }) =>
            `${pass} ${status}${issue ? ` (${issue})` : ''}`,
        )
        .join(
          ', ',
        )}${result.issues.length ? ` · ${result.issues.join(', ')}` : ''}`,
      `  Stelz ${result.environment.sourceStelzVersion} · Camoufox build ${runtime(result)?.build ?? 'unknown'} · Node ${result.environment.node} · Bun ${result.environment.bun} · ${result.environment.os} ${result.environment.architecture}.`,
      ...(result.agent
        ? [
            `  Agent ${result.agent.runner.agent}, ${result.agent.runner.model} (${result.agent.runner.effort}). Harness outcome ${result.agent.outcome}.`,
          ]
        : []),
    ]),
    '',
    ...tasks.flatMap((id) => tableForTask(id, passes.map(get))),
    '## Differences within these trials',
    '',
    'The largest relative gaps among selected timing, path, and event metrics appear first. The thresholds exclude tiny gaps.',
    'These are single-trial differences. They give no population estimate.',
    '',
    ...differences(
      'Scripted default vs agent (provisional)',
      get('default'),
      get('agent'),
      comparable('scripted', 'agent'),
    ),
    ...differences(
      'Scripted default vs balanced',
      get('default'),
      get('balanced'),
    ),
    ...differences(
      'Scripted default vs instant',
      get('default'),
      get('instant'),
    ),
    ...(human
      ? [
          ...differences(
            'Largest gaps for scripted default vs human',
            get('default'),
            human,
            comparable('scripted', 'human'),
          ),
          ...differences(
            'Largest gaps for agent vs human',
            get('agent'),
            human,
            comparable('agent', 'human'),
          ),
        ]
      : ['The human trial is pending.', '']),
    ...coverageReport(
      results.find(({ mode }) => mode === 'scripted')?.coverage,
    ),
  ].join('\n');
}

export function publish(directory: string, result: ModeResult) {
  writeReportJson(join(directory, result.mode + '.json'), result);
  const results = modes.flatMap((mode) => {
    const path = join(directory, mode + '.json');
    if (!existsSync(path)) {
      return [];
    }
    const data = JSON.parse(readFileSync(path, 'utf8')) as ModeResult;
    if (data.schemaVersion !== 1 || data.mode !== mode) {
      throw Error('Incompatible behaviour artifact');
    }
    return [data];
  });
  const report = join(directory, 'report.md');
  writeFileSync(report, markdown(results), { mode: 0o600 });
  return report;
}
