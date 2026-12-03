import { expect, mock, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HostGpu } from '../../src/browser/camoufox.ts';
import { cacheHostGpu } from '../../src/browser/host-gpu-cache.ts';

const renderingPref = 'gfx.webrender.all';
const gpu: Awaited<ReturnType<HostGpu>> = ['Apple', 'Apple M1 Max'];
const build = '159.0-beta.43';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'stelz-host-gpu-'));
  const executable = join(home, 'camoufox');
  const file = join(home, 'host-gpu.json');
  const args: Parameters<HostGpu> = [
    executable,
    false,
    { DISPLAY: ':0' },
    { [renderingPref]: true },
  ];
  function writeBuildId(buildId: string) {
    writeFileSync(
      join(home, 'application.ini'),
      `[App]\nVersion=${build}\nBuildID=${buildId}\n`,
    );
  }
  writeFileSync(executable, 'browser');
  writeBuildId('20261202000000');
  return {
    executable,
    file,
    args,
    writeBuildId,
    wrap(probe: HostGpu) {
      return cacheHostGpu(
        probe,
        { home, build, osRelease: '25.0.0', gpuPrefs: [renderingPref] },
        () => {},
      );
    },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('a replacement executable with the same build reuses the cached reading', async () => {
  using f = fixture();
  await f.wrap(async () => gpu)(...f.args);
  const replacement = `${f.executable}.replacement`;
  writeFileSync(replacement, 'replacement browser');
  renameSync(replacement, f.executable);

  const probe = mock<HostGpu>(async () => null);
  expect(await f.wrap(probe)(...f.args)).toEqual(gpu);
  expect(probe).not.toHaveBeenCalled();
});

test('a changed installed BuildID requires a new probe', async () => {
  using f = fixture();
  await f.wrap(async () => gpu)(...f.args);
  f.writeBuildId('20261203000000');

  const probe = mock<HostGpu>(async () => null);
  await f.wrap(probe)(...f.args);
  expect(probe).toHaveBeenCalledTimes(1);
});

test('a rejected probe leaves no cache file', async () => {
  using f = fixture();
  const probe = async () => {
    throw Error('probe failed');
  };
  await expect(f.wrap(probe)(...f.args)).rejects.toThrow('probe failed');
  expect(existsSync(f.file)).toBe(false);
});

test('concurrent probes leave a complete cache record', async () => {
  using f = fixture();
  await Promise.all([
    f.wrap(async () => gpu)(...f.args),
    f.wrap(async () => null)(...f.args),
  ]);
  expect(JSON.parse(readFileSync(f.file, 'utf8'))).toEqual({
    version: 1,
    key: expect.stringMatching(/^[\da-f]{64}$/),
    gpu: null,
  });
});
