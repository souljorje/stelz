import { renameSync } from 'node:fs';
import { join } from 'node:path';

import { writeReportPair } from '#benchmarks/shared/run-report.ts';

import { type PublicReport } from './run.ts';

const md = (value: string) =>
  value
    .replace(/[\\`*_[\]<>|]/g, (character) => '\\' + character)
    .replace(/\r?\n/g, ' ');

const entries = (fields: object) =>
  Object.entries(fields).map(
    ([key, value]) => '- ' + key + ': ' + md(String(value ?? 'Unavailable')),
  );

export function persist(report: PublicReport) {
  const { browserBuild, ...environment } = report.environment;
  const lines = [
    `# Camoufox public-site checks\n\nReport schema: ${report.schemaVersion}\n`,
    ...entries(environment),
    ...(browserBuild
      ? ['- browserBuild:', ...entries(browserBuild).map((line) => '  ' + line)]
      : ['- browserBuild: Unavailable']),
    `\n${report.limitation}\n\nStarted: ${report.startedAt}\n\nBrowser stopped: ${report.stopped ? 'yes' : 'no'}\n`,
    '| Site | Status | Outcome | Reason |',
    '| --- | --- | --- | --- |',
    ...report.results.map(
      (site) =>
        `| ${md(site.name)} | ${site.status} | ${site.outcome} | ${md(site.reason)} |`,
    ),
  ];
  if (report.errors.length) {
    lines.push(
      '',
      'Run errors:',
      ...report.errors.map((error) => '- ' + md(error)),
    );
  }
  for (const site of report.results) {
    lines.push('', '## ' + md(site.name));
    const fields = [
      ...Object.entries(site.details),
      ['Score', site.score],
      ['Token issued', site.tokenIssued],
      ...(site.warnings ?? []).map((warning) => ['Warning', warning] as const),
    ] as const;
    for (const [key, value] of fields) {
      if (value !== undefined) {
        lines.push('', '- ' + md(key) + ': ' + md(String(value)));
      }
    }
    if (site.errors.length) {
      lines.push('', ...site.errors.map((error) => '- Error: ' + md(error)));
    }
    if (site.evidenceWithheld) {
      lines.push('', 'Post-handoff evidence withheld.');
    }
    if (site.snapshot) {
      lines.push('', '[Snapshot](./' + site.id + '.snapshot.json)');
    }
    if (site.screenshot) {
      lines.push('', '[PNG](./' + site.id + '.png)');
    }
  }
  const base = join(report.outputDir, 'report');
  const paths = writeReportPair(base + '.tmp', report, lines.join('\n') + '\n');
  renameSync(paths.json, base + '.json');
  renameSync(paths.markdown, base + '.md');
}
