import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTestHome } from '../../tests/helpers/test-home.ts';
import { lockPublicProfile, parsePublicNetwork } from './profile.ts';

const proxy = 'http://fixture:secret@proxy.invalid:8080';
const proxyRoute = { networkMode: 'proxy', proxy } as const;
const directRoute = { networkMode: 'direct' } as const;

test('public checks preserve profile configuration and data across runs and reject route changes', () => {
  const home = createTestHome('public-profile-unit');
  try {
    const first = lockPublicProfile(home, proxyRoute);
    const settings = readFileSync(join(home, 'profiles.json'), 'utf8');
    const binding = readFileSync(join(home, '.public-proxy.json'), 'utf8');
    writeFileSync(join(home, 'saved-identity'), 'cookie/device fixture');
    for (const credential of ['fixture', 'secret']) {
      expect(binding).not.toContain(credential);
    }
    expect(() => lockPublicProfile(home, proxyRoute)).toThrow('locked');
    first.release();
    const rotated = lockPublicProfile(home, {
      ...proxyRoute,
      proxy: 'http://rotated:changed@proxy.invalid:8080',
    });
    expect(readFileSync(join(home, 'profiles.json'), 'utf8')).toBe(settings);
    expect(readFileSync(join(home, 'saved-identity'), 'utf8')).toBe(
      'cookie/device fixture',
    );
    expect(readFileSync(join(home, '.public-proxy.json'), 'utf8')).toBe(
      binding,
    );
    rotated.release();
    for (const route of [
      'http://fixture:secret@different.invalid:8080',
      'http://fixture:secret@proxy.invalid:8081',
      'https://fixture:secret@proxy.invalid:8080',
    ]) {
      expect(() =>
        lockPublicProfile(home, { ...proxyRoute, proxy: route }),
      ).toThrow('another proxy');
    }
    expect(() =>
      lockPublicProfile(home, { ...proxyRoute, expected: '192.0.2.1' }),
    ).toThrow('another proxy');
    expect(() => lockPublicProfile(home, directRoute)).toThrow('proxy mode');
    expect(existsSync(join(home, '.public-check.lock'))).toBe(false);
    expect(readFileSync(join(home, 'profiles.json'), 'utf8')).toBe(settings);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('public checks refuse unowned homes, existing test profiles, and edited configuration without replacing them', () => {
  const unowned = mkdtempSync(join(tmpdir(), 'public-unowned-')),
    adopted = createTestHome('public-profile-unit'),
    edited = createTestHome('public-profile-unit');
  try {
    expect(() => lockPublicProfile(undefined, proxyRoute)).toThrow(
      'PUBLIC_TEST_HOME',
    );
    expect(() => lockPublicProfile(unowned, proxyRoute)).toThrow('unowned');
    expect(() => lockPublicProfile(unowned, directRoute)).toThrow('unowned');
    writeFileSync(
      join(adopted, 'profiles.json'),
      '{"profiles":[{"id":"other"}]}',
    );
    expect(() => lockPublicProfile(adopted, proxyRoute)).toThrow(
      'empty test home',
    );
    expect(
      JSON.parse(readFileSync(join(adopted, 'profiles.json'), 'utf8'))
        .profiles[0].id,
    ).toBe('other');
    for (const name of ['.public-proxy.json', '.public-check.lock']) {
      expect(existsSync(join(adopted, name))).toBe(false);
    }
    const settingsFile = join(adopted, 'profiles.json');
    const nativeDirect =
      '{"profiles":[{"id":"public-check","port":31234,"storage":"native"}]}';
    writeFileSync(settingsFile, nativeDirect);
    lockPublicProfile(adopted, directRoute).release();
    expect(() => lockPublicProfile(adopted, proxyRoute)).toThrow('direct mode');
    lockPublicProfile(adopted, directRoute).release();
    expect(readFileSync(settingsFile, 'utf8')).toBe(nativeDirect);
    lockPublicProfile(edited, proxyRoute).release();
    const file = join(edited, 'profiles.json'),
      settings = JSON.parse(readFileSync(file, 'utf8'));
    settings.profiles[0].proxyEnv = 'EVERYDAY_PROXY';
    const modified = JSON.stringify(settings);
    writeFileSync(file, modified);
    expect(() => lockPublicProfile(edited, proxyRoute)).toThrow(
      'configuration changed',
    );
    expect(readFileSync(file, 'utf8')).toBe(modified);
  } finally {
    for (const path of [unowned, adopted, edited]) {
      rmSync(path, { recursive: true, force: true });
    }
  }
});

test.each([undefined, 'automatic'])('rejects network mode %j', (mode) => {
  expect(() => parsePublicNetwork(mode)).toThrow('PUBLIC_TEST_NETWORK');
});
