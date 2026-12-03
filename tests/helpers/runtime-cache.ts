// Browser checks reuse one installed browser at its real path. They install one only when none is there.
// The browser, the location data, and the fingerprint model stay between runs in the cache folder of the project.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  browserPlan,
  prepareBrowser,
} from '../../src/browser/browser-setup.ts';
import { browserExecutable } from '../../src/browser/camoufox.ts';
import { linuxDisplayEnvironment } from '../../src/browser/desktop-display.ts';
import { assertTestHome } from './test-home.ts';

const root = resolve(import.meta.dir, '../..');

/** Locate the main Git checkout for this source tree, including from a worktree. */
export function sourceCheckout(): string | null {
  const git = spawnSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: root, encoding: 'utf8', timeout: 5000 },
  );
  const gitDir = git.status === 0 ? git.stdout.trim() : '';
  try {
    return gitDir ? realpathSync(dirname(gitDir)) : null;
  } catch {
    return null;
  }
}

/** Return the cache shared by worktrees of this project. */
export function projectCache() {
  return join(sourceCheckout() ?? root, '.cache');
}

const cache = projectCache();

export function browserTestEnvironment() {
  const env = linuxDisplayEnvironment();
  for (const key of ['PATH', 'HOME', 'LANG', 'TMPDIR', 'CAMOUFOX_EXECUTABLE']) {
    const value = process.env[key];
    if (value) {
      env[key] = value;
    }
  }
  return env;
}

export async function prepareCachedBrowser(
  directory: string,
  signal?: AbortSignal,
  dependencies: Parameters<typeof prepareBrowser>[2] = {},
) {
  if (!signal) {
    return prepareBrowser(directory, undefined, dependencies);
  }
  const request = dependencies.request ?? fetch;
  try {
    return await prepareBrowser(directory, undefined, {
      ...dependencies,
      request: (async (input, init) => {
        signal.throwIfAborted();
        return request(input, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([signal, init.signal])
            : signal,
        });
      }) as typeof fetch,
    });
  } finally {
    signal.throwIfAborted();
  }
}

/**
 * Return the environment for `stelz setup` in a test home: the browser to use, and the cached location data.
 * The browser is the first paired build of: CAMOUFOX_EXECUTABLE, the default Stelz installation, the upstream cache, the project cache.
 * With none, the paired build goes into the project cache once. A check never changes the default installation.
 * A package seed supplies its own prepared runtime and browser.
 */
export async function useRuntimeCache(
  home: string,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  signal?.throwIfAborted();
  assertTestHome(home);
  if (process.env.STELZ_TEST_SEED_HOME) {
    const source = assertTestHome(process.env.STELZ_TEST_SEED_HOME);
    const manifest = JSON.parse(
      readFileSync(join(source, 'runtime/versions.json'), 'utf8'),
    );
    return {
      CAMOUFOX_EXECUTABLE: realpathSync(
        process.env.CAMOUFOX_EXECUTABLE || manifest.camoufoxExecutable,
      ),
    };
  }
  // A plan only reads. The download below writes to the project cache only.
  const plan = [join(homedir(), '.local/share/stelz'), cache]
    .map((directory) => browserPlan(directory, process.env.CAMOUFOX_EXECUTABLE))
    .find((plan) => plan.source !== 'downloaded');
  const executable = !plan
    ? (await prepareCachedBrowser(cache, signal)).executable
    : plan.source === 'upstream-cache'
      ? browserExecutable(plan.cached)
      : plan.executable;
  // Setup reads the cached location data as the current runtime. Without it, setup downloads, as in a new home.
  return {
    CAMOUFOX_EXECUTABLE: realpathSync(executable),
    ...(existsSync(join(cache, 'geoip')) ? { STELZ_RUNTIME: cache } : {}),
  };
}

/** Replace the cached location data and model with those of `home` after setup. A rename makes each one appear complete or not at all. */
export function saveRuntimeCache(home: string) {
  assertTestHome(home);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  for (const name of ['geoip', 'fpgen']) {
    const from = join(home, 'runtime', name),
      to = join(cache, name),
      stage = `${to}.tmp`,
      retired = `${to}.old`;
    for (const path of [stage, retired]) {
      rmSync(path, { recursive: true, force: true });
    }
    // APFS clones share storage and copy instantly. Other filesystems fall back to a plain copy.
    if (spawnSync('/bin/cp', ['-cR', from, stage]).status !== 0) {
      cpSync(from, stage, { recursive: true, verbatimSymlinks: true });
    }
    if (existsSync(to)) {
      renameSync(to, retired);
    }
    renameSync(stage, to);
    rmSync(retired, { recursive: true, force: true });
  }
}
