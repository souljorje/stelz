import { existsSync } from 'node:fs';

import { CONFIG_FILE, HOME_DIR, settings } from '../profiles/config.ts';
import { prepareProfileConfiguration } from '../profiles/profile-configuration.ts';
import { TaskFileError } from '../profiles/task-file-contract.ts';
import { createTaskFileStore } from '../profiles/task-files.ts';

export const taskFilesUsage = [
  'stelz profile task-files stage ID PATH [--json]',
  'stelz profile task-files list ID [--json]',
  'stelz profile task-files remove ID FILE_ID [--json]',
].join('\n');

export async function runTaskFiles(args: string[]) {
  const json = args.includes('--json');
  const [command, id, value, ...extra] = args.filter((arg) => arg !== '--json');
  if (args.length === 1 && command === '--help') {
    console.log(taskFilesUsage);
    return;
  }
  try {
    if (
      args.filter((arg) => arg === '--json').length > 1 ||
      !id ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(id) ||
      extra.length ||
      (command === 'list'
        ? value !== undefined
        : !['stage', 'remove'].includes(command ?? '') ||
          !value ||
          value.startsWith('--'))
    ) {
      throw new TaskFileError('invalid_input', `Use: ${taskFilesUsage}`);
    }
    if (!existsSync(CONFIG_FILE)) {
      throw new TaskFileError(
        'not_initialized',
        'Run stelz setup first, using the same STELZ_HOME.',
      );
    }
    const result = await prepareProfileConfiguration(async () => {
      if (!settings().profiles.some((profile) => profile.id === id)) {
        throw new TaskFileError('not_found', 'Unknown profile.');
      }
      const store = createTaskFileStore(HOME_DIR, id);
      if (command === 'stage') {
        return await store.stage(value!);
      }
      if (command === 'list') {
        return { files: await store.list() };
      }
      await store.remove(value!);
      return { removed: value! };
    });
    if (json) {
      console.log(JSON.stringify({ ok: true, ...result }));
    } else if ('files' in result && result.files) {
      for (const file of result.files) {
        console.log(
          `${'uploadId' in file ? file.uploadId : file.downloadId}\t${file.name}\t${file.bytes}${'path' in file ? '\t' + file.path : ''}`,
        );
      }
    } else if ('uploadId' in result) {
      console.log(`${result.uploadId}\t${result.name}\t${result.bytes}`);
    } else {
      console.log(`Removed ${result.removed}.`);
    }
  } catch (error) {
    const safe =
      error instanceof TaskFileError
        ? error
        : new TaskFileError(
            'file_unavailable',
            'Cannot access the profile task-file store.',
          );
    console.error(
      json
        ? JSON.stringify({ ok: false, error: safe.details() })
        : safe.message,
    );
    process.exitCode = 1;
  }
}
