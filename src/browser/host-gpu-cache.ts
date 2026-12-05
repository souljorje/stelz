import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { replaceFile } from '#src/profiles/replace-file.ts';

import { browserMetadata } from './browser-metadata.ts';
import type { HostGpu } from './camoufox.ts';

const proxyEnv = new Set([
  'PROXY_STRATEGY',
  'PROXY_PROTOCOL',
  'PROXY_HOST',
  'PROXY_PORT',
  'PROXY_USERNAME',
  'PROXY_PASSWORD',
]);

const VERSION = 1;
type Reading = Awaited<ReturnType<HostGpu>>;

function readCache(file: string, key: string): Reading | undefined {
  try {
    const record = JSON.parse(
      readFileSync(file, {
        encoding: 'utf8',
        flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      }),
    );
    const gpu: unknown = record?.gpu;
    if (
      record?.version === VERSION &&
      record.key === key &&
      (gpu === null ||
        (Array.isArray(gpu) &&
          gpu.length === 2 &&
          typeof gpu[0] === 'string' &&
          typeof gpu[1] === 'string'))
    ) {
      return gpu as Reading;
    }
  } catch {
    // The cache is optional.
  }
}

export function cacheHostGpu(
  probe: HostGpu,
  {
    home,
    build,
    osRelease,
    gpuPrefs,
  }: {
    home: string;
    build: string;
    osRelease: string;
    gpuPrefs: string[];
  },
  log: (message: string) => void,
): HostGpu {
  const file = isAbsolute(home) ? join(home, 'host-gpu.json') : undefined;
  return async (executable, headless, env, prefs) => {
    // Remove managed server inputs from the probe only.
    const probeEnv = Object.fromEntries(
      Object.entries(env).filter(
        ([name]) =>
          !name.startsWith('STELZ_') &&
          !name.startsWith('CAMOFOX_') &&
          !proxyEnv.has(name),
      ),
    );
    let key: string | undefined;
    if (file) {
      // Mirror camoufox@0.5.9 hostGpu: filter launcher variables, stringify
      // and sort env values by name, and keep prefs in upstream GPU_PREFS order.
      const hostEnv = Object.entries(probeEnv)
        .filter(
          ([name]) =>
            !name.startsWith('CAMOU_') && !name.startsWith('FONTCONFIG_FILE'),
        )
        .map(([name, value]) => [name, String(value)] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const hostPrefs = gpuPrefs
        .filter((name) => name in prefs)
        .map((name) => [name, prefs[name]]);
      key = createHash('sha256')
        .update(
          JSON.stringify([
            build,
            browserMetadata(executable)?.buildId,
            osRelease,
            executable,
            headless,
            hostEnv,
            hostPrefs,
          ]),
        )
        .digest('hex');
      const cached = readCache(file, key);
      if (cached !== undefined) {
        log('host GPU cache hit');
        return cached;
      }
    }

    log('host GPU cache miss');
    const gpu = await probe(executable, headless, probeEnv, prefs);
    if (file && key) {
      try {
        replaceFile(
          file,
          JSON.stringify({ version: VERSION, key, gpu }),
          () => {},
        );
      } catch {
        // A write failure does not change a successful probe result.
      }
    }
    return gpu;
  };
}
