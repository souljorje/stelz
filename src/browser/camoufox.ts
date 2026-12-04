import { readFileSync, statSync } from 'node:fs';
/**
 * The only Stelz module that imports camoufox internals. `package.json` pins camoufox exactly,
 * and tests/unit/camoufox.test.ts checks every name used here.
 * Coherence is pure. The launcher utilities import native addons, so they load on first use only.
 */
import { createRequire } from 'node:module';
import { release } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { validate } from 'camoufox/dist/coherence.js';

import { cacheHostGpu } from './host-gpu-cache.ts';

const load = createRequire(import.meta.url);
export const coherenceViolations = validate;
export const launcher = () =>
  load('camoufox/dist/utils.js') as typeof import('camoufox/dist/utils.js');
export type HostGpu = ReturnType<typeof launcher>['utilsDeps']['hostGpu'];

let hostGpuCacheInstalled = false;
export function installHostGpuCache(home: string) {
  if (hostGpuCacheInstalled) {
    return;
  }
  // Node's createRequire loads the same ESM utilsDeps that launchOptions uses.
  const { utilsDeps } = launcher();
  const { GPU_PREFS } = load(
    'camoufox/dist/gpudisplay.js',
  ) as typeof import('camoufox/dist/gpudisplay.js');
  utilsDeps.hostGpu = cacheHostGpu(
    utilsDeps.hostGpu,
    {
      home,
      build: pairedBrowser(),
      osRelease: release(),
      gpuPrefs: Object.keys(GPU_PREFS),
    },
    (msg) =>
      console.info(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'info',
          msg,
          pid: process.pid,
        }),
      ),
  );
  hostGpuCacheInstalled = true;
}

export const fingerprintModel = () => {
  const model = createRequire(load.resolve('camoufox/package.json'))(
    'fpgen-js',
  ) as typeof import('fpgen-js');
  // fpgen-js exposes preparation publicly, but not its read-only installation check.
  return {
    ...model,
    isModelInstalled(directory: string) {
      try {
        return (
          readFileSync(join(directory, '.pinned-model'), 'utf8').trim() ===
            model.MODEL_PIN.sha256 &&
          model.MODEL_PIN.files.every((file) =>
            statSync(join(directory, file)).isFile(),
          )
        );
      } catch {
        return false;
      }
    },
  };
};
/** Upstream's installed check excludes values.dat. Check its indexed length without triggering decompression or downloads. */
export function isPreparedModel(directory: string): boolean {
  if (!fingerprintModel().isModelInstalled(directory)) {
    return false;
  }
  try {
    const values: unknown = JSON.parse(
      zstdDecompressSync(
        readFileSync(join(directory, 'values.json.zst')),
      ).toString('utf8'),
    );
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      return false;
    }
    let size = 0;
    for (const [offset, length] of Object.entries(values)) {
      const start = Number.parseInt(offset, 16);
      if (
        !/^[a-f\d]+$/i.test(offset) ||
        !Number.isSafeInteger(start) ||
        typeof length !== 'number' ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        !Number.isSafeInteger(start + length)
      ) {
        return false;
      }
      size = Math.max(size, start + length);
    }
    const data = statSync(join(directory, 'values.dat'));
    return size > 0 && data.isFile() && data.size === size;
  } catch {
    return false;
  }
}
/** The browser release that this launcher pairs with. A copy, so no caller can change the cached pin. */
export function browserPin() {
  const { tag, repo, version, build } = load(
    'camoufox/dist/data-files/browser-pin.json',
  ) as Record<string, string>;
  return { tag: tag!, repo: repo!, version: version!, build: build! };
}
/** The browser build that this launcher release pairs with, as `version-build`. */
export function pairedBrowser() {
  const { version, build } = browserPin();
  return `${version}-${build}`;
}
// Package helpers that work on a caller-chosen directory. Stelz never calls the ones that write the shared cache.
const pkgman = () =>
  load('camoufox/dist/pkgman.js') as typeof import('camoufox/dist/pkgman.js');
/** Upstream's release asset rule for this platform: `{name}-{version}-{build}-{os}.{arch}.zip`. */
export const browserAssetPattern = () =>
  pkgman().RepoConfig.getDefault().buildPattern();
export const browserPackage = () => {
  const { unzip, makeExecutable } = pkgman();
  const { listInstalled } = load(
    'camoufox/dist/multiversion.js',
  ) as typeof import('camoufox/dist/multiversion.js');
  return { unzip, makeExecutable, listInstalled };
};
/** The executable inside a browser directory, by upstream's per-platform layout. Unlike `launchPath`, it does not require the file. */
export function browserExecutable(directory: string) {
  const { OS_NAME, LAUNCH_FILE } = load(
    'camoufox/dist/paths.js',
  ) as typeof import('camoufox/dist/paths.js');
  return OS_NAME === 'mac'
    ? resolve(directory, 'Camoufox.app/Contents/Resources', LAUNCH_FILE.mac)
    : join(directory, LAUNCH_FILE[OS_NAME]);
}
