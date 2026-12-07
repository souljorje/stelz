import { existsSync } from 'node:fs';

import { CONFIG_FILE, HOME_DIR, STATE } from '#src/profiles/config.ts';
import {
  ensureProfile,
  ProfileCatalogError,
  ProfileConfigurationError,
  updateFiles,
  updateHandoff,
  updateScripts,
} from '#src/profiles/profile-configuration.ts';

import { filesUsage, runFiles } from './files.ts';
import { runProfileTransfer, transferUsage } from './profile-transfer.ts';

const usage =
  'stelz profile create ID [--direct | --proxy-url URL | --proxy-env NAME] [--expected-ip IP | --expected-ip-env NAME] [--json]';
const configUsage =
  'stelz profile config ID --allow-scripts | --no-allow-scripts | --allow-files | --no-allow-files | --human-handoff | --no-human-handoff [--json]';
function invalid(use = usage): never {
  throw new ProfileCatalogError(400, `Use: ${use}`);
}
const grants = {
  '--allow-scripts': ['allowScripts', true, updateScripts],
  '--no-allow-scripts': ['allowScripts', false, updateScripts],
  '--allow-files': ['allowFiles', true, updateFiles],
  '--no-allow-files': ['allowFiles', false, updateFiles],
  '--human-handoff': ['humanHandoff', true, updateHandoff],
  '--no-human-handoff': ['humanHandoff', false, updateHandoff],
} as const;
// Each grant prints its own on/off sentence.
const grantText = {
  allowScripts: { on: 'Scripts are allowed', off: 'Scripts are off' },
  allowFiles: { on: 'Files are allowed', off: 'Files are off' },
  humanHandoff: { on: 'Human handoff is on', off: 'Human handoff is off' },
} as const;

function configOptions(args: string[]) {
  const flags = args.slice(2).filter((flag) => flag !== '--json');
  if (
    args[0] !== 'config' ||
    !args[1] ||
    args[1].startsWith('-') ||
    args.length - 2 - flags.length > 1 ||
    flags.length !== 1 ||
    !Object.hasOwn(grants, flags[0]!)
  ) {
    invalid(configUsage);
  }
  return { id: args[1], grant: grants[flags[0] as keyof typeof grants] };
}
function options(args: string[]) {
  if (args[0] !== 'create' || !args[1] || args[1].startsWith('-')) {
    invalid();
  }
  const input: Parameters<typeof ensureProfile>[0] = { id: args[1] };
  const seen = new Set<string>();
  for (let index = 2; index < args.length; index++) {
    const flag = args[index]!;
    const key = (
      {
        '--json': 'json',
        '--direct': 'direct',
        '--proxy-url': 'proxyUrl',
        '--proxy-env': 'proxyUrl',
        '--expected-ip': 'expectedIp',
        '--expected-ip-env': 'expectedIp',
      } as Record<string, string>
    )[flag];
    if (!key || seen.has(key)) {
      invalid();
    }
    seen.add(key);
    if (key === 'json') {
      continue;
    }
    if (key === 'direct') {
      input.direct = true;
      continue;
    }
    let value = args[++index];
    if (value === undefined || value.startsWith('--')) {
      invalid();
    }
    if (flag.endsWith('-env')) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) {
        invalid();
      }
      const referenced = process.env[value];
      if (!referenced) {
        throw new ProfileCatalogError(
          400,
          'The requested environment variable is missing or empty. Supply it before creating this profile.',
        );
      }
      value = referenced;
    }
    input[key as 'proxyUrl' | 'expectedIp'] = value;
  }
  return input;
}

export async function runProfile(args: string[]) {
  if (args[0] === 'import' || args[0] === 'export') {
    return runProfileTransfer(args);
  }
  if (args[0] === 'files') {
    return runFiles(args.slice(1));
  }
  if (args[0] === 'fingerprint') {
    return (await import('./profile-fingerprint.ts')).runProfileFingerprint(
      args.slice(1),
    );
  }
  const json = args.includes('--json'),
    configure = args[0] === 'config';
  try {
    if (
      (args.length === 1 && args[0] === '--help') ||
      (args.length === 2 &&
        ['create', 'config'].includes(args[0]!) &&
        args[1] === '--help')
    ) {
      const { fingerprintUsage } = await import('./profile-fingerprint.ts');
      console.log(
        args[0] === '--help'
          ? [
              usage,
              configUsage,
              filesUsage,
              transferUsage,
              fingerprintUsage,
            ].join('\n')
          : args[0] === 'config'
            ? configUsage
            : usage,
      );
      return;
    }
    const input = configure ? configOptions(args) : options(args);
    if (!existsSync(CONFIG_FILE) || !existsSync(STATE)) {
      const error = {
        code: 'not_initialized',
        message: 'Run stelz setup first, using the same STELZ_HOME.',
      };
      console.error(
        json ? JSON.stringify({ ok: false, error }) : error.message,
      );
      process.exitCode = 1;
      return;
    }
    if ('grant' in input) {
      const [key, allow, update] = input.grant;
      const { profile: p } = await update(input.id, { allow });
      const allowed = p[key] === true;
      console.log(
        json
          ? JSON.stringify({
              ok: true,
              home: HOME_DIR,
              profile: { id: p.id, [key]: allowed },
            })
          : `${grantText[key][allowed ? 'on' : 'off']} for profile ${p.id}.`,
      );
      return;
    }
    const { profile: p, created } = await ensureProfile(input);
    const result = {
      ok: true,
      created,
      home: HOME_DIR,
      profile: {
        id: p.id,
        port: p.port,
        storage: 'native',
        proxyConfigured: p.proxyEnv !== undefined,
        ...(p.proxyEnv ? { proxyEnv: p.proxyEnv } : {}),
        ...(p.expectedIPEnv ? { expectedIPEnv: p.expectedIPEnv } : {}),
      },
    };
    console.log(
      json
        ? JSON.stringify(result)
        : `${created ? 'Created' : 'Reused'} profile ${p.id}.`,
    );
  } catch (cause) {
    const known =
      cause instanceof ProfileCatalogError ||
      cause instanceof ProfileConfigurationError;
    const error = {
      code: known
        ? cause.status === 400
          ? 'invalid_input'
          : cause.status === 404
            ? 'not_found'
            : 'conflict'
        : 'profile_unavailable',
      message: known
        ? cause.message
        : `Cannot ${configure ? 'change' : 'create or reuse'} the profile. Run stelz doctor and inspect the service files.`,
    };
    console.error(json ? JSON.stringify({ ok: false, error }) : error.message);
    process.exitCode = 1;
  }
}
