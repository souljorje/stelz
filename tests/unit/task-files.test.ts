import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  createTaskFileStore,
  TASK_FILE_LIMITS,
} from '../../src/profiles/task-files.ts';

const homes: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'stelz-task-files-'));
  homes.push(home);
  mkdirSync(join(home, 'profiles'), { mode: 0o700 });
  const store = createTaskFileStore(home, 'work');
  return {
    home,
    store,
    root: join(home, 'profiles/work/task-files'),
    input: join(home, 'sample.bin'),
  };
}
afterEach(() => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});
const signal = () => new AbortController().signal;
const download = (
  f: ReturnType<typeof fixture>,
  name: string,
  check = () => {},
) => f.store.download(f.input, name, check, signal());

function committed(root: string, kind: 'uploads' | 'downloads', bytes: number) {
  const dir = join(root, kind, crypto.randomUUID());
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'name'), 'sample', { mode: 0o600 });
  const path = join(dir, 'content');
  writeFileSync(path, '', { mode: 0o600 });
  truncateSync(path, bytes);
}

test('task files are private, profile and kind scoped, and survive new store instances', async () => {
  const f = fixture();
  writeFileSync(f.input, 'héllo');
  const file = await f.store.stage(f.input);
  const saved = await download(f, '..\\unsafe\u202enames?.txt');
  expect(saved).toMatchObject({ name: 'unsafe_names_.txt', bytes: 6 });
  expect(readFileSync(saved.path, 'utf8')).toBe('héllo');
  for (const path of [
    f.root,
    join(f.root, 'uploads'),
    join(f.root, 'downloads'),
    dirname(saved.path),
  ]) {
    const stat = lstatSync(path);
    expect(stat.mode & 0o777).toBe(0o700);
    expect(stat.uid).toBe(process.getuid!());
  }
  for (const path of [
    saved.path,
    join(dirname(saved.path), 'name'),
    join(f.root, '.quota'),
  ]) {
    const stat = lstatSync(path);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.uid).toBe(process.getuid!());
    expect(stat.nlink).toBe(1);
  }
  const newStore = createTaskFileStore(f.home, 'work');
  const other = createTaskFileStore(f.home, 'other');
  expect(await newStore.list()).toEqual([file, saved]);
  expect(await newStore.readDownload(saved.downloadId)).toEqual({
    ...saved,
    text: 'héllo',
  });
  expect((await newStore.upload(file.uploadId)).payload.buffer.toString()).toBe(
    'héllo',
  );
  await expect(other.readDownload(saved.downloadId)).rejects.toMatchObject({
    code: 'file_not_found',
  });
  await expect(other.upload(file.uploadId)).rejects.toMatchObject({
    code: 'file_not_found',
  });
  await expect(newStore.upload(saved.downloadId)).rejects.toMatchObject({
    code: 'file_not_found',
  });
  await expect(newStore.readDownload(file.uploadId)).rejects.toMatchObject({
    code: 'file_not_found',
  });
  await expect(newStore.readDownload('../sample')).rejects.toMatchObject({
    code: 'file_not_found',
  });
  await newStore.remove(saved.downloadId);
  expect(existsSync(saved.path)).toBe(false);
  expect(await newStore.list()).toEqual([file]);
});

test('reject unsafe stage sources and unsafe store entries', async () => {
  const f = fixture();
  writeFileSync(f.input, 'text');
  symlinkSync(f.input, join(f.home, 'symlink'));
  linkSync(f.input, join(f.home, 'hardlink'));
  const fifo = join(f.home, 'fifo');
  expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
  for (const path of [
    f.input,
    join(f.home, 'symlink'),
    join(f.home, 'hardlink'),
    fifo,
    f.home,
  ]) {
    await expect(f.store.stage(path)).rejects.toMatchObject({
      code: 'unsafe_file',
    });
  }
  rmSync(join(f.home, 'hardlink'));
  const saved = await download(f, 'safe');
  chmodSync(saved.path, 0o644);
  await expect(f.store.readDownload(saved.downloadId)).rejects.toMatchObject({
    code: 'unsafe_file',
  });
  rmSync(saved.path);
  symlinkSync(f.input, saved.path);
  await expect(f.store.readDownload(saved.downloadId)).rejects.toMatchObject({
    code: 'unsafe_file',
  });
  await f.store.remove(saved.downloadId);
  expect(readFileSync(f.input, 'utf8')).toBe('text');
  rmSync(join(f.root, 'uploads'), { recursive: true });
  symlinkSync(f.home, join(f.root, 'uploads'));
  await expect(f.store.stage(f.input)).rejects.toMatchObject({
    code: 'unsafe_file',
  });
  const other = join(f.home, 'profiles', 'symlink');
  symlinkSync(join(f.home, 'profiles', 'work'), other);
  await expect(
    createTaskFileStore(f.home, 'symlink').list(),
  ).rejects.toMatchObject({ code: 'unsafe_file' });
});

test('exact per-file and inline byte limits and strict UTF-8', async () => {
  const f = fixture();
  writeFileSync(f.input, '');
  for (const [kind, save] of [
    ['uploads', () => f.store.stage(f.input)],
    ['downloads', () => download(f, 'sample')],
  ] as const) {
    truncateSync(f.input, TASK_FILE_LIMITS[kind]);
    expect((await save()).bytes).toBe(TASK_FILE_LIMITS[kind]);
    truncateSync(f.input, TASK_FILE_LIMITS[kind] + 1);
    await expect(save()).rejects.toMatchObject({
      code: 'file_limit',
      message: expect.stringContaining(
        'stelz profile task-files remove work FILE_ID',
      ),
    });
  }
  writeFileSync(f.input, 'x'.repeat(TASK_FILE_LIMITS.inline - 2) + 'é');
  const exact = await download(f, 'exact');
  expect(
    (await f.store.readDownload(exact.downloadId)).text.endsWith('é'),
  ).toBe(true);
  truncateSync(f.input, TASK_FILE_LIMITS.inline + 1);
  const large = await download(f, 'large');
  await expect(f.store.readDownload(large.downloadId)).rejects.toMatchObject({
    code: 'inline_limit',
  });
  writeFileSync(f.input, Buffer.from([0x61, 0xe2, 0x82]));
  const cut = await download(f, 'cut');
  await expect(f.store.readDownload(cut.downloadId)).rejects.toMatchObject({
    code: 'invalid_utf8',
  });
});

test('combined quota permits exactly 250 MiB and quotas count both directions', async () => {
  const f = fixture();
  await f.store.list();
  for (let i = 0; i < 4; i++) {
    committed(f.root, 'downloads', TASK_FILE_LIMITS.downloads);
  }
  committed(
    f.root,
    'downloads',
    TASK_FILE_LIMITS.downloads - TASK_FILE_LIMITS.uploads,
  );
  writeFileSync(f.input, '');
  truncateSync(f.input, TASK_FILE_LIMITS.uploads);
  expect((await f.store.stage(f.input)).bytes).toBe(TASK_FILE_LIMITS.uploads);
  truncateSync(f.input, 1);
  await expect(f.store.stage(f.input)).rejects.toMatchObject({
    code: 'file_limit',
  });
});

test('competing processes share the file-count quota and reclaim interrupted partials', async () => {
  const f = fixture();
  await f.store.list();
  for (let i = 0; i < 99; i++) {
    committed(f.root, i % 2 ? 'uploads' : 'downloads', 0);
  }
  writeFileSync(f.input, 'one');
  const partial = join(f.root, 'downloads', `.partial-${crypto.randomUUID()}`);
  const dbPath = join(f.root, '.quota');
  const node = Bun.spawn(
    [
      'node',
      '-e',
      `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    require('node:fs').mkdirSync(process.argv[2], {mode: 0o700});
    console.log('locked');
    setInterval(() => {}, 1000);
  `,
      dbPath,
      partial,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const stopNode = async () => {
    node.kill('SIGKILL');
    await node.exited;
  };
  try {
    const line = await node.stdout.getReader().read();
    expect(Buffer.from(line.value!).toString()).toBe('locked\n');
    const storeUrl = new URL(
      '../../src/profiles/task-files.ts',
      import.meta.url,
    ).href;
    const workers = [1, 2].map(() =>
      Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          '-e',
          `
        const {createTaskFileStore} = await import(${JSON.stringify(storeUrl)});
        try {
          await createTaskFileStore(process.argv[1], 'work').stage(process.argv[2]);
          console.log('saved');
        } catch (error) {
          console.log(error.code);
        }
      `,
          f.home,
          f.input,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      ),
    );
    await Bun.sleep(100);
    expect(workers.every((worker) => worker.exitCode === null)).toBe(true);
    expect(existsSync(partial)).toBe(true);
    await stopNode();
    const results = await Promise.all(
      workers.map((worker) => new Response(worker.stdout).text()),
    );
    expect(results.map((line) => line.trim()).sort()).toEqual([
      'file_limit',
      'saved',
    ]);
    expect(existsSync(partial)).toBe(false);
    expect((await f.store.list()).length).toBe(100);
  } finally {
    await stopNode();
  }
});

test('a revoked publication cleans its partial without replacing a committed file', async () => {
  const f = fixture();
  closeSync(openSync(f.input, 'wx'));
  const committedFile = await download(f, 'committed');
  await expect(
    download(f, 'denied', () => {
      throw Error('revoked');
    }),
  ).rejects.toMatchObject({ code: 'file_unavailable' });
  expect(await f.store.list()).toEqual([committedFile]);
});
