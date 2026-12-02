import { test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  commitFingerprint,
  type FingerprintOwner,
  initializedFingerprint,
  readFingerprintJournal,
  stageFingerprint,
  writeInitialized,
} from '../../src/browser/fingerprint-transaction.ts';
import { applyFingerprint } from '../../src/browser/fingerprint.ts';
import { mockLauncherResources } from '../helpers/launcher-resources.ts';

mockLauncherResources();
const engine = 'a'.repeat(64);
const pin = (width = 1440) => ({
  version: 2,
  engineSha256: engine,
  config: {
    'navigator.userAgent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0',
    'navigator.platform': 'MacIntel',
    'screen.width': width,
  },
});
const owner = (attemptId = 'attempt-a'): FingerprintOwner => ({
  profileId: 'profile-a',
  attemptId,
  browserInstanceId: `browser-${attemptId}`,
  configurationHash: 'b'.repeat(64),
  serverPid: process.pid,
});
function fixture() {
  const directory = mkdtempSync(
    join(tmpdir(), 'stelz-fingerprint-transaction-'),
  );
  reservation(directory, owner());
  return {
    directory,
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}
function reservation(directory: string, current: FingerprintOwner) {
  writeFileSync(
    join(directory, 'running.json'),
    JSON.stringify({
      instanceId: current.attemptId,
      configurationHash: current.configurationHash,
      serverPid: current.serverPid,
    }),
  );
}

test('fresh allocation separates identical display samples and retains the first staged pin', () => {
  const root = mkdtempSync(join(tmpdir(), 'stelz-display-'));
  try {
    const binary = join(root, 'engine');
    writeFileSync(binary, 'test browser');
    const profiles = join(root, 'home-a', 'profiles');
    const corrupt = join(profiles, 'corrupt');
    mkdirSync(corrupt, { recursive: true });
    writeFileSync(join(corrupt, 'fingerprint.json'), '{');
    const workArea = { left: 80, top: 60, width: 1000, height: 700 };
    const sample = {
      ...pin().config,
      'screen.height': 900,
      'screen.availWidth': 1440,
      'screen.availHeight': 824,
      'window.outerWidth': 1440,
      'window.outerHeight': 824,
    };
    const prepare = (
      home: string,
      profileId: string,
      config: Record<string, unknown>,
      attempt = 'first',
      area = workArea,
    ) => {
      const directory = join(root, home, 'profiles', profileId);
      mkdirSync(directory, { recursive: true });
      const current = { ...owner(attempt), profileId };
      reservation(directory, current);
      return applyFingerprint(
        { headless: false, env: { CAMOU_CONFIG_1: JSON.stringify(config) } },
        directory,
        binary,
        false,
        current,
        () => area,
      );
    };
    const first = prepare('home-a', 'profile-a', sample);
    assert.deepEqual(first.startupFrame, { ...workArea, width: 984 });
    const second = prepare(
      'home-a',
      'profile-b',
      Object.fromEntries(Object.entries(sample).reverse()),
    );
    assert.ok(first.startupFrame && second.startupFrame);
    assert.notEqual(first.startupFrame.width, second.startupFrame.width);
    assert.notEqual(first.fingerprintSha256, second.fingerprintSha256);
    assert.notDeepEqual(first.pin, second.pin);
    const smallerArea = { left: 0, top: 50, width: 800, height: 600 };
    const fitted = { ...smallerArea, left: 16, width: 784 };
    const retry = prepare('home-a', 'profile-a', {}, 'retry', smallerArea);
    assert.deepEqual(retry.startupFrame, fitted);
    assert.equal(retry.pinSha256, first.pinSha256);
    const firstDir = join(profiles, 'profile-a');
    commitFingerprint(firstDir, retry.owner, retry.pinSha256);
    const saved = readFileSync(join(firstDir, 'fingerprint.json'), 'utf8');
    const replay = prepare('home-a', 'profile-a', {}, 'replay', smallerArea);
    assert.deepEqual(replay.startupFrame, fitted);
    assert.equal(replay.fingerprintSha256, first.fingerprintSha256);
    assert.deepEqual(replay.pin, first.pin);
    commitFingerprint(firstDir, replay.owner, replay.pinSha256);
    assert.equal(
      readFileSync(join(firstDir, 'fingerprint.json'), 'utf8'),
      saved,
    );
    const restored = prepare('home-a', 'profile-a', {}, 'restored');
    assert.deepEqual(restored.startupFrame, first.startupFrame);
    commitFingerprint(firstDir, restored.owner, restored.pinSha256);
    writeFileSync(join(firstDir, 'fingerprint-transaction.json'), '{');
    const third = prepare('home-a', 'profile-c', sample);
    assert.equal(third.startupFrame?.width, first.startupFrame.width - 2);
    assert.equal(readFileSync(join(corrupt, 'fingerprint.json'), 'utf8'), '{');
    assert.deepEqual(prepare('home-b', 'profile-a', sample).pin, first.pin);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a crash before commit reuses the staged candidate without resampling', () => {
  const f = fixture();
  try {
    const first = stageFingerprint(f.directory, owner(), pin(), engine);
    assert.equal(existsSync(join(f.directory, 'fingerprint.json')), false);
    reservation(f.directory, owner('attempt-b'));
    const recovered = stageFingerprint(
      f.directory,
      owner('attempt-b'),
      pin(1920),
      engine,
    );
    assert.equal(recovered.id, first.id);
    assert.equal(recovered.candidate, first.candidate);
    assert.throws(
      () => commitFingerprint(f.directory, owner(), first.sha256),
      /reservation changed/,
    );
    commitFingerprint(f.directory, recovered.owner, recovered.sha256);
    assert.equal(
      readFileSync(join(f.directory, 'fingerprint.json'), 'utf8'),
      first.candidate,
    );
  } finally {
    f.close();
  }
});

test('a stale service cannot stage or commit after its reservation changes', () => {
  const f = fixture();
  try {
    reservation(f.directory, owner('attempt-b'));
    assert.throws(
      () => stageFingerprint(f.directory, owner(), pin(), engine),
      /reservation changed/,
    );
    assert.equal(readFingerprintJournal(f.directory), undefined);
    const staged = stageFingerprint(
      f.directory,
      owner('attempt-b'),
      pin(),
      engine,
    );
    reservation(f.directory, owner('attempt-c'));
    assert.throws(
      () => commitFingerprint(f.directory, staged.owner, staged.sha256),
      /reservation changed/,
    );
    assert.equal(existsSync(join(f.directory, 'fingerprint.json')), false);
    assert.equal(
      readFingerprintJournal(f.directory)!.candidate,
      staged.candidate,
    );
  } finally {
    f.close();
  }
});

test('a crash after the exclusive link reconciles only the journal-owned inode', () => {
  const f = fixture();
  try {
    const first = stageFingerprint(f.directory, owner(), pin(), engine);
    const staged = join(f.directory, first.publication!.name),
      target = join(f.directory, 'fingerprint.json');
    linkSync(staged, target);
    assert.equal(statSync(target).nlink, 2);
    reservation(f.directory, owner('attempt-b'));
    const recovered = stageFingerprint(
      f.directory,
      owner('attempt-b'),
      pin(1920),
      engine,
    );
    assert.equal(statSync(target).nlink, 1);
    assert.equal(existsSync(staged), false);
    assert.equal(recovered.candidate, first.candidate);
    commitFingerprint(f.directory, recovered.owner, recovered.sha256);
    assert.equal(readFileSync(target, 'utf8'), first.candidate);
  } finally {
    f.close();
  }
});

test('a crash after link cleanup and before the marker retains the committed candidate', () => {
  const f = fixture();
  try {
    const first = stageFingerprint(f.directory, owner(), pin(), engine);
    commitFingerprint(f.directory, first.owner, first.sha256);
    reservation(f.directory, first.owner);
    assert.equal(
      initializedFingerprint(f.directory, first.owner, first.sha256),
      false,
    );
    reservation(f.directory, owner('attempt-b'));
    const recovered = stageFingerprint(
      f.directory,
      owner('attempt-b'),
      pin(1920),
      engine,
    );
    reservation(f.directory, recovered.owner);
    assert.equal(recovered.candidate, first.candidate);
    commitFingerprint(f.directory, recovered.owner, recovered.sha256);
    writeInitialized(f.directory, {
      instanceId: recovered.owner.attemptId,
      browserInstanceId: recovered.owner.browserInstanceId,
      configurationHash: recovered.owner.configurationHash,
      fingerprintSha256: recovered.sha256,
    });
    assert.equal(
      initializedFingerprint(f.directory, recovered.owner, recovered.sha256),
      true,
    );
    assert.equal(
      initializedFingerprint(f.directory, first.owner, first.sha256),
      false,
    );
  } finally {
    f.close();
  }
});

test('existing valid pin bytes remain unchanged and invalid pins cause no journal', () => {
  const valid = fixture(),
    invalid = fixture();
  try {
    const bytes = JSON.stringify(pin(), null, 4) + '\n';
    writeFileSync(join(valid.directory, 'fingerprint.json'), bytes);
    const staged = stageFingerprint(
      valid.directory,
      owner(),
      pin(1920),
      engine,
    );
    commitFingerprint(valid.directory, staged.owner, staged.sha256);
    assert.equal(
      readFileSync(join(valid.directory, 'fingerprint.json'), 'utf8'),
      bytes,
    );
    const corrupt = JSON.stringify({ ...pin(), version: 1 });
    writeFileSync(join(invalid.directory, 'fingerprint.json'), corrupt);
    assert.throws(
      () => stageFingerprint(invalid.directory, owner(), pin(), engine),
      /pin\.version/,
    );
    assert.equal(
      readFileSync(join(invalid.directory, 'fingerprint.json'), 'utf8'),
      corrupt,
    );
    assert.equal(readFingerprintJournal(invalid.directory), undefined);
  } finally {
    valid.close();
    invalid.close();
  }
});

test('unrelated links and symlinks are not accepted as owned publication artifacts', () => {
  const hardlinked = fixture(),
    symlinked = fixture();
  try {
    const staged = stageFingerprint(
      hardlinked.directory,
      owner(),
      pin(),
      engine,
    );
    const unrelated = join(hardlinked.directory, 'other'),
      target = join(hardlinked.directory, 'fingerprint.json');
    writeFileSync(target, staged.candidate);
    linkSync(target, unrelated);
    reservation(hardlinked.directory, owner('attempt-b'));
    assert.throws(
      () =>
        stageFingerprint(
          hardlinked.directory,
          owner('attempt-b'),
          pin(),
          engine,
        ),
      /ownership/,
    );
    assert.equal(existsSync(unrelated), true);
    const outside = join(symlinked.directory, 'outside');
    writeFileSync(outside, JSON.stringify(pin()));
    symlinkSync(outside, join(symlinked.directory, 'fingerprint.json'));
    assert.throws(
      () => stageFingerprint(symlinked.directory, owner(), pin(), engine),
      /Unsafe/,
    );
    assert.equal(readFileSync(outside, 'utf8'), JSON.stringify(pin()));
  } finally {
    hardlinked.close();
    symlinked.close();
  }
});
