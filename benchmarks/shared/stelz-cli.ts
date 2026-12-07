import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { assertTestHome } from '#tests/helpers/test-home.ts';

const root = resolve(import.meta.dir, '../..');

export type BrowserStatus = {
  phase?: string;
  instanceId?: string;
  serverPid?: number;
  supervisorPid?: number;
  ownership?: { server?: string; supervisor?: string };
  controller?: object | null;
  controlError?: string;
};

export function ready<S extends { phase?: unknown; instanceId?: unknown }>(
  status: S,
): status is S & { phase: 'ready'; instanceId: string } {
  return (
    status.phase === 'ready' &&
    typeof status.instanceId === 'string' &&
    !!status.instanceId
  );
}

export type CommandOptions = {
  env?: Record<string, string>;
  timeout?: number;
  signal?: AbortSignal;
};

export async function command(args: string[], config: CommandOptions = {}) {
  const timeout = AbortSignal.timeout(config.timeout ?? 60_000);
  config.signal?.throwIfAborted();
  const p = Bun.spawn(args, {
    cwd: root,
    // Finish in-flight lifecycle commands even if the terminal interrupts the runner.
    detached: true,
    env: config.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    signal: config.signal ? AbortSignal.any([timeout, config.signal]) : timeout,
    killSignal: config.signal ? 'SIGKILL' : 'SIGTERM',
  });
  const [out, exit] = await Promise.all([
    new Response(p.stdout).text(),
    p.exited,
  ]);
  config.signal?.throwIfAborted();
  if (exit) {
    let code: string | null = null;
    try {
      const value: unknown = JSON.parse(out).error?.code;
      if (typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value)) {
        code = value;
      }
    } catch {
      /* This command has no machine-readable error. */
    }
    throw Error(code ? `Command failed: ${code}` : 'Command failed');
  }
  return out;
}

export async function connectStelz(
  [executable, ...args]: string[],
  name: string,
  signal?: AbortSignal,
) {
  const client = new Client({ name, version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: executable!,
        args,
        stderr: 'ignore',
      }),
      { signal, timeout: 15_000 },
    );
    return client;
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

export function stelzCli(
  home: string,
  {
    signal,
    env = {},
    cliPath = join(root, 'src/cli/cli.ts'),
    run = command,
  }: {
    signal?: AbortSignal;
    env?: Record<string, string>;
    cliPath?: string;
    run?: typeof command;
  } = {},
) {
  const argv = [process.execPath, '--no-env-file', cliPath];
  const owned = new Set<string>();
  const serviceHome = assertTestHome(home);
  function environment() {
    const keys = [
      'PATH',
      'HOME',
      'LANG',
      'LC_ALL',
      'LC_CTYPE',
      'TMPDIR',
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR',
      'XAUTHORITY',
    ];
    return {
      ...Object.fromEntries(
        keys.flatMap((key) =>
          process.env[key] ? [[key, process.env[key]!]] : [],
        ),
      ),
      ...env,
      STELZ_HOME: serviceHome,
    };
  }
  const call = (args: string[], options?: CommandOptions) =>
    run([...argv, ...args], {
      timeout: args[0] === 'setup' ? 180_000 : 90_000,
      ...options,
      env: environment(),
    });
  const json = async <T>(
    args: string[],
    options?: CommandOptions,
  ): Promise<T> => JSON.parse(await call(args, options));
  async function active<T>(...args: string[]) {
    signal?.throwIfAborted();
    const result = await json<T>(args, {
      signal: args[0] === 'setup' ? signal : undefined,
    });
    signal?.throwIfAborted();
    return result;
  }
  function assertOwned(id: string) {
    if (!owned.has(id)) {
      throw Error('The benchmark does not own this profile.');
    }
  }
  return {
    call,
    json,
    active,
    mcpCommand: (tools: string) => [
      '/usr/bin/env',
      '-i',
      ...Object.entries(environment()).map(([key, value]) => `${key}=${value}`),
      ...argv,
      'mcp',
      '--tools',
      tools,
    ],
    owned,
    adopt: (id: string) => owned.add(id),
    async create(id: string) {
      signal?.throwIfAborted();
      const { created, profile } = await json<{
        created: boolean;
        profile: {
          storage: string;
          proxyConfigured: boolean;
          expectedIPEnv?: string;
        };
      }>(['profile', 'create', id, '--direct', '--json']);
      if (created) {
        owned.add(id);
      }
      if (
        !created ||
        profile.storage !== 'native' ||
        profile.proxyConfigured ||
        profile.expectedIPEnv
      ) {
        throw Error('The new benchmark profile has unexpected configuration.');
      }
      signal?.throwIfAborted();
    },
    async start(id: string) {
      assertOwned(id);
      const status = await active<BrowserStatus>('start', id, '--json');
      if (!ready(status)) {
        throw Error('The benchmark browser did not become Ready.');
      }
      return status;
    },
    async stop(id: string) {
      assertOwned(id);
      const status = await json<BrowserStatus>(['stop', id]);
      return (
        status.phase === 'stopped' &&
        (!status.serverPid || status.ownership?.server === 'missing') &&
        (!status.supervisorPid || status.ownership?.supervisor === 'missing')
      );
    },
  };
}
