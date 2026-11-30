import { readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';

export type RunOutcome = 'auto' | 'human-assisted' | 'incomplete';

export function classifyOutcome(
  completed: boolean,
  humanAssisted = false,
): RunOutcome {
  return completed ? (humanAssisted ? 'human-assisted' : 'auto') : 'incomplete';
}

export function reportEnvironment(gitCommit: string | null, cpuInfo = cpus()) {
  return {
    gitCommit: gitCommit?.trim() || null,
    os: platform() || null,
    osRelease: release() || null,
    architecture: arch() || null,
    cpuModel: cpuInfo[0]?.model || null,
    memoryBytes: totalmem() || null,
  };
}

type RuntimeManifest = {
  stelz?: string;
  browserVersion?: { version?: string; build?: string; release?: string };
  executableSha256?: string;
};

export function readReportRuntime(home: string) {
  let manifest: RuntimeManifest | null;
  try {
    manifest = JSON.parse(
      readFileSync(join(home, 'runtime/versions.json'), 'utf8'),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    manifest = null;
  }
  return {
    stelzVersion: manifest?.stelz || null,
    browserBuild: manifest
      ? {
          version: manifest.browserVersion?.version || null,
          build: manifest.browserVersion?.build || null,
          release: manifest.browserVersion?.release || null,
          executableSha256: manifest.executableSha256 || null,
        }
      : null,
  };
}

export function writeReportJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

export function writeReportPair(
  base: string,
  report: unknown,
  markdown: string,
) {
  const paths = { json: base + '.json', markdown: base + '.md' };
  writeReportJson(paths.json, report);
  writeFileSync(paths.markdown, markdown, { mode: 0o600 });
  return paths;
}
