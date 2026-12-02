import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FILE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const FILE_COUNT = 100;
export const FILE_TOOLS = [
  'tab_upload',
  'tab_download',
  'tab_read_download',
] as const;

export type ActionState = 'not_sent' | 'sent' | 'uncertain';

export class FileError extends Error {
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

export function filesAllowed(home: string | undefined, profileId: string) {
  try {
    const catalog = JSON.parse(
      readFileSync(join(home!, 'profiles.json'), 'utf8'),
    ) as {
      profiles: { id: string; allowFiles?: unknown }[];
    };
    return (
      catalog.profiles.find((profile) => profile.id === profileId)
        ?.allowFiles === true
    );
  } catch {
    return false;
  }
}

export function assertFilesAllowed(
  home: string | undefined,
  profileId: string,
) {
  if (!filesAllowed(home, profileId)) {
    throw new FileError(
      'file_access_disabled',
      'Allow files is off for this profile. Enable it in the UI or with stelz profile config ID --allow-files.',
    );
  }
}
