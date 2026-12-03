import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Read the installed version and build ID. macOS bundles keep application.ini under Resources. */
export function browserMetadata(executable: string) {
  for (const file of [
    join(dirname(executable), 'application.ini'),
    join(dirname(executable), '../Resources/application.ini'),
  ]) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const version = /^Version=(.+)$/m.exec(text)?.[1]?.trim();
    if (version) {
      return { version, buildId: /^BuildID=(.+)$/m.exec(text)?.[1]?.trim() };
    }
  }
}
