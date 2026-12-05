import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { dedicatedProxyInputs } from '#tests/helpers/dedicated-proxy.ts';

const proxy = 'http://fixture:secret@proxy.invalid:8080';

test('live input requires an explicit file and the correct dedicated purpose', () => {
  const home = mkdtempSync(join(tmpdir(), 'dedicated-proxy-')),
    file = join(home, 'input.env');
  const write = (usage: string, extra = '') =>
    writeFileSync(
      file,
      `PROXY_TEST_USAGE=${usage}\nPROXY_TEST_URL=${proxy}\n${extra}`,
    );
  try {
    expect(() => dedicatedProxyInputs(undefined, 'acceptance')).toThrow(
      'PROXY_TEST_ENV',
    );
    expect(() => dedicatedProxyInputs('relative.env', 'acceptance')).toThrow(
      'absolute',
    );
    expect(() => dedicatedProxyInputs(file, 'acceptance')).toThrow(
      'Cannot read',
    );
    writeFileSync(file, `PROXY_TEST_URL=${proxy}\n`);
    expect(() => dedicatedProxyInputs(file, 'acceptance')).toThrow(
      'dedicated-acceptance',
    );
    write('dedicated-acceptance');
    expect(dedicatedProxyInputs(file, 'acceptance').PROXY_TEST_URL).toBe(proxy);
    expect(() => dedicatedProxyInputs(file, 'public')).toThrow(
      'dedicated-public',
    );
    write('dedicated-public');
    expect(dedicatedProxyInputs(file, 'public').PROXY_TEST_URL).toBe(proxy);
    expect(() => dedicatedProxyInputs(file, 'acceptance')).toThrow(
      'dedicated-acceptance',
    );
    write('dedicated-public', 'PROXY_TEST_SECOND_URL=http://second.invalid\n');
    expect(() => dedicatedProxyInputs(file, 'public')).toThrow('one dedicated');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('live entrypoints fail before network or browser work when only an ambient proxy is supplied', async () => {
  for (const script of [
    'tests/acceptance/proxy.ts',
    'benchmarks/public-sites/run.ts',
    'tests/acceptance/package.ts',
  ]) {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        script,
        ...(script.endsWith('package.ts')
          ? ['--archive', 'unused.tgz', '--proxy']
          : []),
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          PUBLIC_TEST_NETWORK: 'proxy',
          PROXY_TEST_URL: proxy,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).not.toBe(0);
    expect(out + err).toContain('PROXY_TEST_ENV');
    expect(out + err).not.toContain(proxy);
  }
});
