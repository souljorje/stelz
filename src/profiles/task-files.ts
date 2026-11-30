import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  type DownloadFile,
  TASK_FILE_COUNT,
  TASK_FILE_ID,
  TaskFileError,
  type UploadFile,
} from './task-file-contract.ts';

const MiB = 1024 * 1024;
export const TASK_FILE_LIMITS = {
  uploads: 20 * MiB,
  downloads: 50 * MiB,
  total: 250 * MiB,
  inline: 64 * 1024,
} as const;
type Kind = 'uploads' | 'downloads';
const kinds: Kind[] = ['uploads', 'downloads'];
const privateModes = { directory: 0o700, file: 0o600 };
const safeName = (name: string) =>
  Array.from(
    name
      .split(/[/\\]/)
      .at(-1)!
      .replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '_')
      .replace(/^[. ]+/, ''),
  )
    .slice(0, 120)
    .join('')
    .replace(/[. ]+$/, '') || 'file';

const missing = () =>
  new TaskFileError('file_not_found', 'Unknown task file ID for this profile.');
const unsafe = () =>
  new TaskFileError(
    'unsafe_file',
    'Task files require private service directories and owned regular files with one link.',
  );
const unknownError = () =>
  new TaskFileError(
    'file_unavailable',
    'Cannot access the profile task-file store.',
  );
const absent = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';
const owned = (uid: number) => uid === process.getuid?.();

function directory(path: string, create = false, strict = true) {
  if (create) {
    try {
      mkdirSync(path, { mode: privateModes.directory });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
  }
  const entry = lstatSync(path);
  if (
    !entry.isDirectory() ||
    !owned(entry.uid) ||
    (strict
      ? (entry.mode & 0o7777) !== privateModes.directory
      : (entry.mode & 0o022) !== 0)
  ) {
    throw unsafe();
  }
}

function regular(entry: Stats, privateFile: boolean) {
  if (
    !entry.isFile() ||
    entry.nlink !== 1 ||
    !owned(entry.uid) ||
    (privateFile && (entry.mode & 0o7777) !== privateModes.file)
  ) {
    throw unsafe();
  }
}

function withFile<T>(
  path: string,
  privateFile: boolean,
  work: (fd: number, bytes: number) => T,
): T {
  const entry = lstatSync(path);
  regular(entry, privateFile);
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd);
    regular(opened, privateFile);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw unsafe();
    }
    const result = work(fd, opened.size);
    const after = fstatSync(fd);
    regular(after, privateFile);
    if (
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    ) {
      throw unsafe();
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

function readExact(fd: number, buffer: Buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const read = readSync(fd, buffer, offset, buffer.length - offset, null);
    if (!read) {
      throw unsafe();
    }
    offset += read;
  }
  return buffer;
}

function writeExclusive(path: string, work: (fd: number) => void) {
  const fd = openSync(path, 'wx', privateModes.file);
  try {
    work(fd);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function copyBytes(source: number, output: number, bytes: number) {
  const chunk = Buffer.alloc(Math.min(bytes, 64 * 1024));
  for (let remaining = bytes; remaining > 0;) {
    const part = readExact(source, chunk.subarray(0, remaining));
    let offset = 0;
    while (offset < part.length) {
      const written = writeSync(output, part, offset, part.length - offset);
      if (!written) {
        throw unknownError();
      }
      offset += written;
    }
    remaining -= part.length;
  }
}

// A SQLite write lock works in both Node and Bun. It does not store any data.
// Keep the inode in place. The OS releases the lock if the writer exits.
async function quotaLock<T>(root: string, work: () => T, signal?: AbortSignal) {
  const path = join(root, '.quota');
  try {
    closeSync(openSync(path, 'wx', privateModes.file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
  regular(lstatSync(path), true);
  const db = new DatabaseSync(path);
  const end = performance.now() + 5000;
  try {
    for (;;) {
      signal?.throwIfAborted();
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if (!/database is locked|SQLITE_BUSY/i.test((error as Error).message)) {
          throw error;
        }
        if (performance.now() >= end) {
          throw new TaskFileError(
            'file_busy',
            'The task-file store is busy. Try again.',
          );
        }
        await sleep(20, undefined, { signal });
      }
    }
    return work();
  } finally {
    db.close();
  }
}

export function createTaskFileStore(home: string, profileId: string) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(profileId)) {
    throw missing();
  }
  const base = resolve(home);
  const profiles = join(base, 'profiles');
  const profile = join(profiles, profileId);
  const root = join(profile, 'task-files');
  const limit = () =>
    new TaskFileError(
      'file_limit',
      `Task-file limit reached. Use "stelz profile task-files remove ${profileId} FILE_ID" to free space, or choose a smaller file.`,
    );

  function checkRoot(create = false) {
    directory(base, false, false);
    directory(profiles, false, false);
    directory(profile, create, false);
    directory(root, create);
  }

  function kindPath(kind: Kind, create = false) {
    const path = join(root, kind);
    directory(path, create);
    return path;
  }

  async function locked<T>(work: () => T, signal?: AbortSignal) {
    try {
      checkRoot(true);
      return await quotaLock(
        root,
        () => {
          checkRoot();
          for (const kind of kinds) {
            const dir = kindPath(kind, true);
            for (const name of readdirSync(dir)) {
              if (
                name.startsWith('.partial-') &&
                TASK_FILE_ID.test(name.slice(9))
              ) {
                // Remove only service temporary names. rm unlinks a symlink without following it.
                rmSync(join(dir, name), { recursive: true, force: true });
              }
            }
          }
          return work();
        },
        signal,
      );
    } catch (error) {
      if (error instanceof TaskFileError || signal?.aborted) {
        throw error;
      }
      throw unknownError();
    }
  }

  function record(kind: Kind, id: string) {
    if (!TASK_FILE_ID.test(id)) {
      throw missing();
    }
    const dir = join(kindPath(kind), id);
    directory(dir);
    return { dir, path: join(dir, 'content') };
  }

  function metadata(
    kind: Kind,
    id: string,
    dir: string,
    path: string,
    bytes: number,
  ): UploadFile | DownloadFile {
    const name = withFile(join(dir, 'name'), true, (fd, length) => {
      if (length > 512) {
        throw unsafe();
      }
      const text = readExact(fd, Buffer.alloc(length)).toString('utf8');
      if (safeName(text) !== text) {
        throw unsafe();
      }
      return text;
    });
    return kind === 'uploads'
      ? { uploadId: id, name, bytes }
      : { downloadId: id, name, bytes, path };
  }

  function* records(sorted = false) {
    for (const kind of kinds) {
      const ids = readdirSync(kindPath(kind)).filter((id) =>
        TASK_FILE_ID.test(id),
      );
      for (const id of sorted ? ids.sort() : ids) {
        yield { kind, id, ...record(kind, id) };
      }
    }
  }

  function list() {
    return locked(() =>
      Array.from(records(true), ({ kind, id, dir, path }) =>
        withFile(path, true, (_fd, bytes) =>
          metadata(kind, id, dir, path, bytes),
        ),
      ),
    );
  }

  function publish(
    kind: Kind,
    input: string,
    name: string,
    beforePublish?: () => void,
    signal?: AbortSignal,
  ) {
    return locked(() => {
      const kindDir = kindPath(kind);
      const id = randomUUID();
      const partial = join(kindDir, `.partial-${id}`);
      let partialCreated = false;
      try {
        const entry = withFile(input, false, (source, bytes) => {
          if (bytes > TASK_FILE_LIMITS[kind]) {
            throw limit();
          }
          let count = 0;
          let total = bytes;
          for (const { path } of records()) {
            total += withFile(path, true, (_fd, size) => size);
            count++;
          }
          if (count >= TASK_FILE_COUNT || total > TASK_FILE_LIMITS.total) {
            throw limit();
          }
          mkdirSync(partial, { mode: privateModes.directory });
          partialCreated = true;
          directory(partial);
          writeExclusive(join(partial, 'content'), (out) =>
            copyBytes(source, out, bytes),
          );
          writeExclusive(join(partial, 'name'), (out) =>
            writeFileSync(out, name),
          );
          return metadata(
            kind,
            id,
            partial,
            join(kindDir, id, 'content'),
            bytes,
          );
        });
        signal?.throwIfAborted();
        beforePublish?.();
        renameSync(partial, join(kindDir, id));
        return entry;
      } finally {
        if (partialCreated) {
          rmSync(partial, { recursive: true, force: true });
        }
      }
    }, signal);
  }

  function read<T>(
    kind: Kind,
    id: string,
    max: number,
    tooLarge: () => TaskFileError,
    consume: (meta: UploadFile | DownloadFile, data: Buffer) => T,
  ) {
    // Hold the quota lock across lookup and read so removal cannot replace the record.
    return locked(() => {
      try {
        const { dir, path } = record(kind, id);
        return withFile(path, true, (fd, bytes) => {
          if (bytes > max) {
            throw tooLarge();
          }
          const meta = metadata(kind, id, dir, path, bytes);
          return consume(meta, readExact(fd, Buffer.alloc(bytes)));
        });
      } catch (error) {
        if (absent(error)) {
          throw missing();
        }
        throw error;
      }
    });
  }

  return {
    async stage(path: string) {
      return (await publish(
        'uploads',
        resolve(path),
        safeName(basename(path)),
      )) as UploadFile;
    },
    async download(
      path: string,
      name: string,
      beforePublish: () => void,
      signal: AbortSignal,
    ) {
      return (await publish(
        'downloads',
        path,
        safeName(name),
        beforePublish,
        signal,
      )) as DownloadFile;
    },
    list,
    remove(id: string) {
      if (!TASK_FILE_ID.test(id)) {
        throw missing();
      }
      return locked(() => {
        for (const kind of kinds) {
          let found: ReturnType<typeof record>;
          try {
            found = record(kind, id);
          } catch (error) {
            if (absent(error)) {
              continue;
            }
            throw error;
          }
          const partial = join(kindPath(kind), `.partial-${id}`);
          renameSync(found.dir, partial);
          rmSync(partial, { recursive: true });
          return;
        }
        throw missing();
      });
    },
    upload(id: string) {
      return read(
        'uploads',
        id,
        TASK_FILE_LIMITS.uploads,
        limit,
        (meta, buffer) => ({
          file: meta as UploadFile,
          payload: {
            name: meta.name,
            mimeType: 'application/octet-stream',
            buffer,
          },
        }),
      );
    },
    readDownload(id: string) {
      return read(
        'downloads',
        id,
        TASK_FILE_LIMITS.inline,
        () =>
          new TaskFileError(
            'inline_limit',
            'The download exceeds the 64 KiB inline limit. Use the local file.',
          ),
        (meta, buffer) => {
          try {
            return {
              ...(meta as DownloadFile),
              text: new TextDecoder('utf-8', {
                fatal: true,
                ignoreBOM: true,
              }).decode(buffer),
            };
          } catch {
            throw new TaskFileError(
              'invalid_utf8',
              'The download is not complete UTF-8. Use the local file.',
            );
          }
        },
      );
    },
  };
}
