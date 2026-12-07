import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

const root = resolve(import.meta.dir, '../..'),
  homes: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'stelz-configuration-'));
  homes.push(home);
  mkdirSync(join(home, 'profiles/test'), { recursive: true });
  writeFileSync(
    join(home, 'profiles.json'),
    JSON.stringify({
      profiles: [
        {
          id: 'test',
          port: 19471,
          storage: 'native',
          proxyEnv: 'DOMAIN_PROXY',
          expectedIPEnv: 'DOMAIN_IP',
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(home, 'secrets.env'),
    "# preserve\nDOMAIN_PROXY=http://old.test:8080 # proxy\nDOMAIN_PROXY=http://old.test:8080\nDOMAIN_IP=198.51.100.1\nOTHER='line one\nline two'\n",
    { mode: 0o600 },
  );
  return home;
}
afterEach(() => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});
async function run(home: string, body: string, prelude = '', expectedCode = 0) {
  const script = `import * as fs from 'node:fs';
import { join } from 'node:path';
${prelude}
const domain = await import(${JSON.stringify(join(root, 'src/profiles/profile-configuration.ts'))});
const { settings } = await import(${JSON.stringify(join(root, 'src/profiles/config.ts'))});
const home = process.env.STELZ_HOME;
const revision = () => { const config = settings(); return domain.networkRevision(config, config.profiles[0], { values: readValues() }); };
const typingRevision = () => domain.typingRevision(settings().profiles[0]);
function readValues() { return parseEnv(fs.readFileSync(join(home, 'secrets.env'), 'utf8')); }
const { parseEnv } = await import('node:util');
try { console.log(JSON.stringify({ ok: true, value: await (async () => { ${body} })() })); }
catch (error) { console.log(JSON.stringify({ ok: false, status: error.status, message: error.message })); }`;
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', script], {
    cwd: root,
    env: {
      ...process.env,
      STELZ_HOME: home,
      CAMOUFOX_EXECUTABLE: join(home, 'no-browser'),
      DOMAIN_PROXY: undefined,
      DOMAIN_IP: undefined,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, err || out).toBe(expectedCode);
  return out.trim() ? JSON.parse(out) : null;
}

test('create and update normalize provider input without changing credential references or launching browsers', async () => {
  const home = fixture();
  const result = await run(
    home,
    `
    const inputs = ['proxy.test:8080:reader:p@ss:#%zz', 'reader:p%40ss%3A%23%25zz@proxy.test:8080',
      'curl -x proxy.test:8080 -U "reader:p@ss:#%zz" https://example.test'];
    const observed = [];
    for (const [index, proxyUrl] of inputs.entries()) {
      const id = 'provider-' + index;
      await domain.createProfile({ id, revision: domain.catalogRevision(settings()), proxyUrl });
      const p = settings().profiles.find(p => p.id === id);
      observed.push(readValues()[p.proxyEnv]);
      await domain.updateNetwork('test', { revision: revision(), proxyUrl });
      if (readValues().DOMAIN_PROXY !== observed.at(-1)) throw Error('Create and update disagree');
    }
    const previous = readValues().DOMAIN_PROXY;
    await domain.updateNetwork('test', { revision: revision(), expectedIp: '203.0.113.9' });
    return { observed, kept: readValues().DOMAIN_PROXY === previous, profile: settings().profiles[0],
      running: fs.existsSync(join(home, 'profiles/test/running.json')) };
  `,
  );
  expect(result.ok).toBe(true);
  expect(result.value.observed).toEqual(
    Array(3).fill('http://reader:p%40ss%3A%23%25zz@proxy.test:8080'),
  );
  expect(result.value).toMatchObject({
    kept: true,
    running: false,
    profile: { id: 'test', proxyEnv: 'DOMAIN_PROXY', storage: 'native' },
  });
});

test('unclear provider inputs reject before writes and errors never contain the pasted secret', async () => {
  const home = fixture();
  const before = [
    readFileSync(join(home, 'profiles.json'), 'utf8'),
    readFileSync(join(home, 'secrets.env'), 'utf8'),
  ];
  const result = await run(
    home,
    `
    const results = [];
    for (const proxyUrl of ['https://provider.test/download?token=private-secret', 'proxy.test:8080\\nother.test:8080',
      'curl -x proxy.test:8080 -U reader:private-secret; false', 'user:8080:reader:private-secret@proxy.test:8080']) {
      for (const action of [() => domain.createProfile({ id: 'rejected', revision: domain.catalogRevision(settings()), proxyUrl }),
        () => domain.updateNetwork('test', { revision: revision(), proxyUrl })]) {
        try { await action(); results.push({ accepted: true }); }
        catch (error) { results.push({ status: error.status, message: error.message }); }
      }
    }
    return results;
  `,
  );
  expect(result.ok).toBe(true);
  expect(result.value).toHaveLength(8);
  expect(
    result.value.every((item: { status: number }) => item.status === 400),
  ).toBe(true);
  expect(JSON.stringify(result)).not.toContain('private-secret');
  expect([
    readFileSync(join(home, 'profiles.json'), 'utf8'),
    readFileSync(join(home, 'secrets.env'), 'utf8'),
  ]).toEqual(before);
});

test('typing defaults save live without changing launch state, secrets, or profile data', async () => {
  const home = fixture();
  const secrets = readFileSync(join(home, 'secrets.env'), 'utf8');
  const record = '{"phase":"ready","controller":"existing-controller"}';
  writeFileSync(join(home, 'profiles/test/running.json'), record);
  writeFileSync(
    join(home, 'profiles/test/profile-data'),
    'existing browser data',
  );
  const result = await run(
    home,
    `
    const { configurationHash } = await import(${JSON.stringify(join(root, 'src/profiles/config.ts'))});
    const before = settings().profiles[0], hash = configurationHash(before);
    const stale = typingRevision();
    for (const mode of ['keyboard', 'instant', 'balanced']) {
      await domain.updateTyping('test', { revision: typingRevision(), mode });
      if (settings().profiles[0].typingMode !== mode) throw Error('Typing preference was not persisted');
      if (configurationHash(settings().profiles[0]) !== hash) throw Error('Typing changed launch state');
    }
    let conflict = false;
    try { await domain.updateTyping('test', { revision: stale, mode: 'keyboard' }); } catch (error) { conflict = error.status === 409; }
    return { before, after: settings().profiles[0], conflict };
  `,
  );
  expect(result.ok).toBe(true);
  expect(result.value.conflict).toBe(true);
  expect(result.value.after).toEqual({
    ...result.value.before,
    typingMode: 'balanced',
  });
  expect(readFileSync(join(home, 'secrets.env'), 'utf8')).toBe(secrets);
  expect(readFileSync(join(home, 'profiles/test/running.json'), 'utf8')).toBe(
    record,
  );
  expect(readFileSync(join(home, 'profiles/test/profile-data'), 'utf8')).toBe(
    'existing browser data',
  );
});

test('typing updates reject invalid modes, extra fields, and malformed revisions', async () => {
  const home = fixture();
  const config = readFileSync(join(home, 'profiles.json'), 'utf8');
  for (const input of [
    { mode: 'auto' },
    { mode: 'balanced', other: true },
    {},
    { mode: 'inherit' },
    { mode: 'keyboard', revision: 'invalid' },
  ]) {
    const result = await run(
      home,
      `await domain.updateTyping('test', { revision: typingRevision(), ...${JSON.stringify(input)} });`,
    );
    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
  }
  expect(readFileSync(join(home, 'profiles.json'), 'utf8')).toBe(config);
});

test('the scripts switch saves live without changing launch state, secrets, network revision, or profile data', async () => {
  const home = fixture();
  const secrets = readFileSync(join(home, 'secrets.env'), 'utf8');
  const record = '{"phase":"ready","controller":"existing-controller"}';
  writeFileSync(join(home, 'profiles/test/running.json'), record);
  writeFileSync(
    join(home, 'profiles/test/profile-data'),
    'existing browser data',
  );
  const result = await run(
    home,
    `
    const { configurationHash } = await import(${JSON.stringify(join(root, 'src/profiles/config.ts'))});
    const before = settings().profiles[0], hash = configurationHash(before), network = revision(), typing = typingRevision();
    const states = [];
    for (const allow of [true, true, false, true, false]) {
      const saved = await domain.updateScripts('test', { allow });
      const now = settings().profiles[0];
      if (configurationHash(now) !== hash) throw Error('The scripts switch changed launch state');
      if (revision() !== network || typingRevision() !== typing) throw Error('The scripts switch changed a revision');
      states.push([saved.profile.allowScripts, now.allowScripts, Object.hasOwn(now, 'allowScripts')]);
    }
    return { before, states, after: settings().profiles[0] };
  `,
  );
  expect(result.ok).toBe(true);
  expect(result.value.states).toEqual([
    [true, true, true],
    [true, true, true],
    [null, null, false],
    [true, true, true],
    [null, null, false],
  ]);
  // Off is the default, so turning it off removes the field and restores the earlier profile.
  expect(result.value.after).toEqual(result.value.before);
  expect(readFileSync(join(home, 'secrets.env'), 'utf8')).toBe(secrets);
  expect(readFileSync(join(home, 'profiles/test/running.json'), 'utf8')).toBe(
    record,
  );
  expect(readFileSync(join(home, 'profiles/test/profile-data'), 'utf8')).toBe(
    'existing browser data',
  );
});

test('the scripts switch rejects invalid values, extra fields, and unknown profiles', async () => {
  const home = fixture();
  const config = readFileSync(join(home, 'profiles.json'), 'utf8');
  for (const input of [
    { allow: 'yes' },
    { allow: 1 },
    { allow: null },
    {},
    { allow: true, other: true },
    { allow: true, revision: 'x' },
  ]) {
    const result = await run(
      home,
      `await domain.updateScripts('test', ${JSON.stringify(input)});`,
    );
    expect(result.ok, JSON.stringify(input)).toBe(false);
    expect(result.status).toBe(400);
  }
  expect(
    await run(home, "await domain.updateScripts('missing', { allow: true });"),
  ).toMatchObject({ ok: false, status: 404 });
  expect(
    await run(
      home,
      "await domain.updateScripts('../escape', { allow: true });",
    ),
  ).toMatchObject({ ok: false, status: 400 });
  expect(readFileSync(join(home, 'profiles.json'), 'utf8')).toBe(config);
  // A hand-edited catalog with a bad value does not load.
  writeFileSync(
    join(home, 'profiles.json'),
    JSON.stringify({
      profiles: [{ id: 'test', port: 19471, allowScripts: 'yes' }],
    }),
  );
  expect(await run(home, 'return settings();')).toMatchObject({
    ok: false,
    message: expect.stringContaining('allowScripts'),
  });
});

test('the human handoff switch saves live without changing launch state or revisions', async () => {
  const home = fixture();
  const result = await run(
    home,
    `
    const { configurationHash } = await import(${JSON.stringify(join(root, 'src/profiles/config.ts'))});
    const before = settings().profiles[0], hash = configurationHash(before), network = revision(), typing = typingRevision();
    const states = [];
    for (const allow of [true, false]) {
      const saved = await domain.updateHandoff('test', { allow });
      const now = settings().profiles[0];
      if (configurationHash(now) !== hash) throw Error('The human handoff switch changed launch state');
      if (revision() !== network || typingRevision() !== typing) throw Error('The human handoff switch changed a revision');
      states.push([saved.profile.humanHandoff, now.humanHandoff, Object.hasOwn(now, 'humanHandoff')]);
    }
    return { before, states, after: settings().profiles[0] };
  `,
  );
  expect(result.ok).toBe(true);
  expect(result.value.states).toEqual([
    [true, true, true],
    [null, null, false],
  ]);
  expect(result.value.after).toEqual(result.value.before);
  // A hand-edited catalog with a bad value does not load.
  writeFileSync(
    join(home, 'profiles.json'),
    JSON.stringify({
      profiles: [{ id: 'test', port: 19471, humanHandoff: 'yes' }],
    }),
  );
  expect(await run(home, 'return settings();')).toMatchObject({
    ok: false,
    message: expect.stringContaining('humanHandoff'),
  });
});

test('concurrent network and typing edits merge while competing typing edits conflict', async () => {
  const home = fixture();
  const result = await run(
    home,
    `
    const networkBefore = revision(), typingBefore = typingRevision();
    await Promise.all([
      domain.updateTyping('test', { revision: typingBefore, mode: 'keyboard' }),
      domain.updateNetwork('test', { revision: networkBefore, proxyUrl: 'http://merged.test:8080' }),
    ]);
    const merged = settings().profiles[0];
    const current = typingRevision();
    const competing = await Promise.allSettled(['instant', 'balanced'].map(mode => domain.updateTyping('test', { revision: current, mode })));
    const networkAfter = revision();
    await domain.updateTyping('test', { revision: typingRevision(), mode: null });
    return { merged, competing: competing.map(result => result.status === 'fulfilled' ? 200 : result.reason.status),
      inherited: settings().profiles[0], networkUnchanged: networkAfter === revision() };
  `,
  );
  expect(result.ok).toBe(true);
  expect(result.value.merged).toMatchObject({
    proxyEnv: 'DOMAIN_PROXY',
    typingMode: 'keyboard',
  });
  expect(result.value.merged).not.toHaveProperty('mode');
  expect(result.value.competing.sort()).toEqual([200, 409]);
  expect(result.value.inherited).not.toHaveProperty('typingMode');
  expect(result.value.networkUnchanged).toBe(true);
  expect(
    parseEnv(readFileSync(join(home, 'secrets.env'), 'utf8')).DOMAIN_PROXY,
  ).toBe('http://merged.test:8080');
});

test('a stale domain revision cannot overwrite a completed edit', async () => {
  const home = fixture();
  const result = await run(
    home,
    `
    const old = revision();
    await domain.updateNetwork('test', { revision: old, proxyUrl: 'http://updated.test:8080' });
    await domain.updateNetwork('test', { revision: old, proxyUrl: 'http://rejected.test:8080' });
  `,
  );
  expect(result).toMatchObject({
    ok: false,
    status: 409,
    message: expect.stringContaining('Refresh'),
  });
  expect(
    JSON.parse(readFileSync(join(home, 'profiles.json'), 'utf8')).profiles[0],
  ).not.toHaveProperty('mode');
  expect(
    parseEnv(readFileSync(join(home, 'secrets.env'), 'utf8')).DOMAIN_PROXY,
  ).toBe('http://updated.test:8080');
});

test('domain recovery rejects a reservation, then completes before revision validation', async () => {
  const home = fixture();
  const initial = await run(home, 'return revision();');
  const prelude = `import { mock } from 'bun:test';
const original = { ...fs };
mock.module('node:fs', () => ({ ...original, renameSync(from, to) {
  if (to === join(process.env.STELZ_HOME, 'secrets.env')) process.exit(79);
  return original.renameSync(from, to);
}}));`;
  await run(
    home,
    `await domain.updateNetwork('test', { revision: revision(), proxyUrl: 'http://recovered.test:8080' });`,
    prelude,
    79,
  );
  const journal = join(home, '.network-transaction.json'),
    record = join(home, 'profiles/test/running.json');
  expect(existsSync(journal)).toBe(true);
  writeFileSync(
    record,
    JSON.stringify({
      version: 2,
      pid: 0,
      instanceId: 'reserved',
      configurationHash: 'test',
      serverState: 'not-started',
    }),
  );
  const before = [
    readFileSync(journal, 'utf8'),
    readFileSync(join(home, 'secrets.env'), 'utf8'),
  ];
  const blocked = await run(
    home,
    `await domain.updateNetwork('test', { revision: revision() });`,
  );
  expect(blocked).toMatchObject({
    ok: false,
    status: 409,
    message: expect.stringContaining('Stop the journal profile cleanly'),
  });
  expect([
    readFileSync(journal, 'utf8'),
    readFileSync(join(home, 'secrets.env'), 'utf8'),
  ]).toEqual(before);
  rmSync(record);
  const recovered = await run(
    home,
    `await domain.updateNetwork('test', { revision: ${JSON.stringify(initial.value)} });`,
  );
  expect(recovered).toMatchObject({
    ok: false,
    status: 409,
    message: expect.stringContaining('Refresh'),
  });
  expect(existsSync(journal)).toBe(false);
  expect(
    parseEnv(readFileSync(join(home, 'secrets.env'), 'utf8')).DOMAIN_PROXY,
  ).toBe('http://recovered.test:8080');
  expect(
    JSON.parse(readFileSync(join(home, 'profiles.json'), 'utf8')).profiles[0],
  ).not.toHaveProperty('mode');
});
