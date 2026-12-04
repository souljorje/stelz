import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  assertTestHome,
  createNamedTestHome,
} from '../../tests/helpers/test-home.ts';

export const PUBLIC_PROFILE = 'public-check';
export const DIRECT_HOME = join(
  homedir(),
  '.local/share/stelz-public-test-direct-v2',
);
export type NetworkMode = 'direct' | 'proxy';
export type PublicRoute =
  | { networkMode: 'direct' }
  | { networkMode: 'proxy'; proxy: string; expected?: string };

export function parsePublicNetwork(value: string | undefined): NetworkMode {
  if (value !== 'direct' && value !== 'proxy') {
    throw Error('Set PUBLIC_TEST_NETWORK to direct or proxy.');
  }
  return value;
}

/** A test-owned home is bound to one route; never replace its saved identity. */
export function lockPublicProfile(
  directory: string | undefined,
  route: PublicRoute,
) {
  if (directory === undefined && route.networkMode === 'direct') {
    directory = existsSync(DIRECT_HOME)
      ? DIRECT_HOME
      : createNamedTestHome(DIRECT_HOME);
  }
  if (!directory) {
    throw Error(
      'Set PUBLIC_TEST_HOME to a persistent home created with createTestHome().',
    );
  }
  const home = assertTestHome(directory),
    lock = join(home, '.public-check.lock');
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch {
    throw Error(
      'Public test home is locked. Check for an active run before removing .public-check.lock.',
    );
  }
  const release = () => rmSync(lock, { force: true });
  try {
    const bindingFile = join(home, '.public-proxy.json'),
      directFile = join(home, '.public-direct'),
      settings = join(home, 'profiles.json'),
      state = join(home, 'profiles');
    if (route.networkMode === 'direct') {
      if (existsSync(bindingFile)) {
        throw Error('Public test home belongs to proxy mode.');
      }
      const profiles = existsSync(settings)
        ? JSON.parse(readFileSync(settings, 'utf8')).profiles
        : [];
      const saved = profiles?.[0];
      if (
        !Array.isArray(profiles) ||
        profiles.length > 1 ||
        (profiles.length &&
          (saved?.id !== PUBLIC_PROFILE ||
            saved.storage !== 'native' ||
            saved.proxyEnv !== undefined ||
            saved.expectedIPEnv !== undefined)) ||
        (!profiles.length && existsSync(state) && readdirSync(state).length)
      ) {
        throw Error('Direct mode requires one native direct public profile.');
      }
      if (!existsSync(directFile)) {
        writeFileSync(directFile, '', { mode: 0o600, flag: 'wx' });
      }
      return { home, release, needsProfile: !saved };
    }
    if (home === DIRECT_HOME || existsSync(directFile)) {
      throw Error('Public test home belongs to direct mode.');
    }
    // Bind the route only. Credentials can rotate without loss of the saved identity.
    const { proxy, expected } = route;
    const { protocol, hostname, port } = new URL(proxy);
    const binding = createHash('sha256')
      .update(JSON.stringify([protocol, hostname, port, expected ?? null]))
      .digest('hex');
    const existing = existsSync(bindingFile);
    if (existing) {
      if (readFileSync(bindingFile, 'utf8') !== binding) {
        throw Error(
          'Public test home belongs to another proxy route or IP pin.',
        );
      }
      const profiles = JSON.parse(readFileSync(settings, 'utf8')).profiles;
      if (
        !Array.isArray(profiles) ||
        profiles.length !== 1 ||
        profiles[0].id !== PUBLIC_PROFILE ||
        profiles[0].storage !== 'native' ||
        profiles[0].proxyEnv !== 'PUBLIC_TEST_PROXY_URL' ||
        profiles[0].expectedIPEnv !==
          (expected ? 'PUBLIC_TEST_EXPECTED_IP' : undefined)
      ) {
        throw Error(
          'Public test profile configuration changed. Refusing to replace it.',
        );
      }
    } else {
      if (existsSync(settings) || existsSync(state)) {
        throw Error('First public check requires an empty test home.');
      }
      const reservation = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response(),
      });
      const port = reservation.port;
      reservation.stop(true);
      writeFileSync(
        settings,
        JSON.stringify({
          profiles: [
            {
              id: PUBLIC_PROFILE,
              port,
              storage: 'native',
              proxyEnv: 'PUBLIC_TEST_PROXY_URL',
              ...(expected ? { expectedIPEnv: 'PUBLIC_TEST_EXPECTED_IP' } : {}),
            },
          ],
        }),
        { mode: 0o600, flag: 'wx' },
      );
      writeFileSync(bindingFile, binding, { mode: 0o600, flag: 'wx' });
    }
    return { home, release, needsProfile: false };
  } catch (error) {
    release();
    throw error;
  }
}
