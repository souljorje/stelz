import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const TASK_FILE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const TASK_FILE_COUNT = 100;
export const TASK_FILE_TOOLS = [
  'tab_upload',
  'tab_download',
  'tab_read_download',
] as const;

export type ActionState = 'not_sent' | 'sent' | 'uncertain';

export class TaskFileError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly actionState?: ActionState,
    cause?: unknown,
  ) {
    super(message, { cause });
  }

  details() {
    return {
      code: this.code,
      message: this.message,
      ...(this.actionState ? { actionState: this.actionState } : {}),
    };
  }
}

export type UploadFile = { uploadId: string; name: string; bytes: number };
export type DownloadFile = {
  downloadId: string;
  name: string;
  bytes: number;
  path: string;
};

export function taskFilesAllowed(home: string | undefined, profileId: string) {
  try {
    const catalog = JSON.parse(
      readFileSync(join(home!, 'profiles.json'), 'utf8'),
    ) as {
      profiles: { id: string; allowTaskFiles?: unknown }[];
    };
    return (
      catalog.profiles.find((profile) => profile.id === profileId)
        ?.allowTaskFiles === true
    );
  } catch {
    return false;
  }
}

export function assertTaskFilesAllowed(
  home: string | undefined,
  profileId: string,
) {
  if (!taskFilesAllowed(home, profileId)) {
    throw new TaskFileError(
      'file_access_disabled',
      'Allow task files is off for this profile. Turn it on in the UI or with profile config --allow-task-files.',
    );
  }
}
