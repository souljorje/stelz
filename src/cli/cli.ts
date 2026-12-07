#!/usr/bin/env -S bun --no-env-file
import type { UiAction } from '#src/api/contracts.ts';
import { LocationError } from '#src/browser/location.ts';
import type { PlannedDownload } from '#src/browser/setup.ts';
import { STELZ_VERSION } from '#src/versions.ts';

const [command = 'help', ...rawArgs] = process.argv.slice(2);
const rootJsonMode =
  ['setup', 'start', 'restart', 'recheck', 'status', 'doctor'].includes(
    command,
  ) && rawArgs.includes('--json');
const jsonMode =
  rootJsonMode || (command === 'profile' && rawArgs.includes('--json'));
const args = rootJsonMode ? rawArgs.filter((arg) => arg !== '--json') : rawArgs;
function diagnostic(error: unknown) {
  const message = (error as Error).message;
  const { downloads, unsupported } = error as {
    downloads?: string[];
    unsupported?: string;
  };
  const code =
    error instanceof LocationError
      ? error.location.code
      : downloads
        ? 'confirmation_required'
        : command === 'setup'
          ? 'setup_failed'
          : 'service_unavailable';
  return jsonMode
    ? JSON.stringify({
        ok: false,
        error: {
          code,
          message,
          ...(downloads ? { downloads } : {}),
          ...(unsupported ? { unsupported } : {}),
        },
        ...(error instanceof LocationError ? { location: error.location } : {}),
      })
    : message;
}
/** Ask once in a terminal before setup downloads anything or replaces an unsupported browser. */
async function confirmDownloads(
  downloads: PlannedDownload[],
  unsupported?: string,
) {
  const { createInterface } = await import('node:readline/promises');
  const { downloadList } = await import('#src/browser/setup.ts');
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const question =
    (unsupported ? `${unsupported}\n` : '') +
    (downloads.length
      ? `Setup will download:\n${downloadList(downloads)}\n`
      : '') +
    `${unsupported ? 'Install the required version now' : 'Download now'}? [y/N] `;
  try {
    return /^y(es)?$/i.test((await prompt.question(question)).trim());
  } finally {
    prompt.close();
  }
}
try {
  // Configuration paths can fail during module initialization. Keep CLI errors structured too.
  const { HOME_DIR, settings } = await import('#src/profiles/config.ts');
  const { recover, doctor, logs, running } =
    await import('#src/runtime/runtime.ts');
  const { runLifecycle } = await import('#src/runtime/operations.ts');
  const { setup, setupSummary } = await import('#src/browser/setup.ts');
  const { runMcp } = await import('#src/mcp/mcp.ts');
  if (command === '--version' || command === 'version') {
    console.log(STELZ_VERSION);
  } else if (command === 'help' || command === '--help') {
    console.log(
      `stelz ${STELZ_VERSION}\n\nstelz setup [--yes] [--json]\nstelz profile create ID [--direct | --proxy-url URL | --proxy-env NAME] [--expected-ip IP | --expected-ip-env NAME] [--json]\nstelz profile config ID --allow-scripts|--no-allow-scripts|--allow-files|--no-allow-files|--human-handoff|--no-human-handoff [--json]\nstelz profile files stage ID PATH [--json]\nstelz profile files list ID [--json]\nstelz profile files remove ID FILE_ID [--json]\nstelz profile fingerprint check PROFILE [--json]\nstelz profile export ID...|--all --output FILE [--json]\nstelz profile import FILE [--profile SOURCE_ID]... [--rename SOURCE_ID=NEW_ID]... [--json]\nstelz ui [--port 1024-65535] [--open]\nstelz start ID|all [--json]\nstelz status [ID|all] [--json]\nstelz doctor [ID|all] [--json]\nstelz logs ID [--lines 1-500]\nstelz recover ID\nstelz stop ID|all\nstelz restart ID|all [--json]\nstelz pause ID\nstelz resume ID\nstelz recheck ID [--json]\nstelz release ID\nstelz mcp [--tools core|full|NAME,NAME]\n\nSTELZ_HOME selects the service data directory. Default: ${HOME_DIR}`,
    );
  } else if (command === 'profile') {
    await (await import('./profile.ts')).runProfile(args);
  } else if (command === 'setup') {
    if (args.some((arg) => arg !== '--yes')) {
      throw Error('Use: stelz setup [--yes] [--json]');
    }
    // A person reads progress on stdout. With --json, stdout carries only the report.
    const interactive =
      !jsonMode && process.stdin.isTTY && process.stdout.isTTY;
    const report = await setup({
      yes: args.includes('--yes'),
      confirm: interactive ? confirmDownloads : undefined,
      progress: jsonMode ? console.error : console.log,
    });
    console.log(
      jsonMode
        ? JSON.stringify({ ok: true, ...report }, null, 2)
        : setupSummary(report),
    );
  } else if (command === 'ui') {
    (await import('#src/api/ui-server.ts')).runUi(args);
  } else if (command === 'doctor') {
    if (args.length > 1) {
      throw Error('Use: stelz doctor [ID|all]');
    }
    console.log(JSON.stringify(await doctor(args[0]), null, 2));
  } else if (command === 'logs') {
    if (!args[0]) {
      throw Error('Select a profile: stelz logs ID [--lines 1-500]');
    }
    if (
      args.length > 1 &&
      (args.length !== 3 || args[1] !== '--lines' || !/^\d+$/.test(args[2]!))
    ) {
      throw Error('Use: stelz logs ID [--lines 1-500]');
    }
    console.log(
      JSON.stringify(
        logs(args[0], args[2] === undefined ? 100 : Number(args[2])),
        null,
        2,
      ),
    );
  } else if (command === 'recover') {
    if (args.length !== 1 || args[0] === 'all') {
      throw Error('Select one profile: stelz recover ID');
    }
    console.log(JSON.stringify(await recover(args[0]!), null, 2));
  } else if (command === 'mcp') {
    if (args.length && (args.length !== 2 || args[0] !== '--tools')) {
      throw Error(
        'Use: stelz mcp [--tools core|full|NAME,NAME]. Select profiles through tool arguments.',
      );
    }
    await runMcp({ tools: args[1] });
  } else if (
    [
      'start',
      'status',
      'stop',
      'restart',
      'pause',
      'resume',
      'release',
      'recheck',
    ].includes(command)
  ) {
    const target = args[0] || (command === 'status' ? 'all' : '');
    if (!target) {
      throw Error(`Select a profile: stelz ${command} ID`);
    }
    if (command === 'recheck' && target === 'all') {
      throw Error('Select one profile: stelz recheck ID');
    }
    // Restart all affects only running profiles. Start remains explicit.
    const ids =
      target === 'all'
        ? settings()
            .profiles.map((p) => p.id)
            .filter((id) => command !== 'restart' || running(id))
        : [target];
    for (const id of ids) {
      try {
        const result = await runLifecycle(
          command as UiAction | 'status' | 'restart',
          id,
        );
        console.log(JSON.stringify(result, null, 2));
      } catch (e) {
        console.error(diagnostic(e));
        process.exitCode = 1;
      }
    }
  } else {
    throw Error(`Unknown command: ${command}`);
  }
} catch (e) {
  console.error(
    command === 'profile' && args.includes('--json')
      ? JSON.stringify({
          ok: false,
          error: {
            code: 'profile_unavailable',
            message:
              'Cannot open the service configuration. Run stelz doctor and inspect the service files.',
          },
        })
      : diagnostic(e),
  );
  process.exitCode = 1;
}
