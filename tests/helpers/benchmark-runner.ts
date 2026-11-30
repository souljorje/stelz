// Run the benchmark's CLI flow without a BB agent or a browser.
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { runBenchmark } from '../benchmark/run.ts';
import { account } from '../benchmark/workflows.ts';

const mode = process.argv[2];
const restart = mode === 'failed-second';
const workflow = restart ? 'session-restart' : 'shortcut';
const encode = JSON.stringify;
const operations: string[] = [];
const dbPath = join(tmpdir(), 'opencode.db');
process.env.STELZ_BENCH_OPENCODE_DB = dbPath;
process.env.STELZ_BENCH_PROJECT = 'test-project';
const db = new Database(dbPath);
db.exec(`
  CREATE TABLE session_v2 (id, directory, model, tokens_input, tokens_output,
    tokens_reasoning, tokens_cache_read, tokens_cache_write, cost);
  CREATE TABLE session_message (session_id, type, data);
  CREATE TABLE session_part (session_id, type, time_created, message_id, ordinal, data);
`);

let attempt = 0;
let lookups = 0;
let instance = 0;
let ready = false;
let workspace: string;
let profileId: string;
let title: string;
let url: URL;
let cookie: string;
const threadId = () => `thr_test${attempt}`;
const sessionId = () => `ses_test${attempt}`;
const provider = 'acp-opencode';
const execution = {
  model: 'opencode-go/deepseek-v4.1-flash',
  reasoningLevel: 'low',
  permissionMode: 'accept-edits',
};
const model = {
  providerID: 'opencode-go',
  id: 'deepseek-v4.1-flash',
  variant: 'low',
};
const requested = { type: 'client/turn/requested', data: { execution } };
const terminal = (failed: boolean) => ({
  type: failed ? 'turn/failed' : 'turn/completed',
  data: {
    providerThreadId: sessionId(),
    status: failed ? 'failed' : 'completed',
  },
});
let events: ReturnType<typeof terminal | (() => typeof requested)>[] = [];

async function interruptCachePreparation(signal?: AbortSignal) {
  operations.push('cache-started');
  const interrupt = setImmediate(() => process.kill(process.pid, 'SIGTERM'));
  try {
    await sleep(60_000, undefined, { signal });
  } finally {
    clearImmediate(interrupt);
    operations.push(`cache-aborted:${signal?.aborted === true}`);
  }
}

async function completeFixture() {
  await fetch(url);
  const post = (path: string, fields: Record<string, string>) =>
    fetch(new URL(path, url), {
      method: 'POST',
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
  if (restart) {
    const login = await post('login', account);
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    await fetch(new URL('save', url), { method: 'POST', headers: { cookie } });
  } else {
    await post('shortcut', {
      key: 'y',
      ctrl: 'true',
      shift: 'true',
      alt: 'false',
      meta: 'false',
    });
  }
}

function addNativeEvidence() {
  db.run('INSERT INTO session_v2 VALUES (?, ?, ?, 10, 5, 2, 1, 2, 0)', [
    sessionId(),
    workspace,
    encode(model),
  ]);
  db.run('INSERT INTO session_message VALUES (?, ?, ?)', [
    sessionId(),
    'assistant',
    encode({ model, tokens: { input: 10, output: 5 } }),
  ]);
  const input = { profileId, controlHandle: 'private-test-handle' };
  db.run('INSERT INTO session_part VALUES (?, ?, 1, 1, 1, ?)', [
    sessionId(),
    'tool',
    encode({
      name: 'execute',
      state: {
        status: 'completed',
        content: profileId,
        metadata: {
          toolCalls: [
            { tool: 'stelz.profile_list', status: 'completed' },
            { tool: 'stelz.tab_press', status: 'error', input },
            { tool: 'stelz.tab_press', status: 'completed', input },
            { tool: 'stelz.profile_release', status: 'completed', input },
            ...(mode === 'failed-first'
              ? [{ tool: 'shell', status: 'error' }]
              : []),
          ],
        },
      },
    }),
  ]);
}

try {
  process.exitCode = await runBenchmark(
    [
      '--workflow',
      workflow,
      '--repetitions',
      mode?.startsWith('SIG') || mode === 'cold-cache' ? '3' : '1',
      '--timeout-seconds',
      '60',
    ],
    {
      async useRuntimeCache(_home, signal) {
        if (mode === 'cold-cache') {
          await interruptCachePreparation(signal);
        }
        return {};
      },
      inspectCatalog: async () => [
        {
          name: 'tab_press',
          inputSchema: { type: 'object', properties: { key: {} } },
        },
      ],
      async command(args, config) {
        if (args[0] === 'git') {
          return 'fake-commit';
        }
        const value = (flag: string) => args[args.indexOf(flag) + 1]!;
        if (args[0] === 'bb') {
          const [, area, action, id] = args;
          if (area === 'status') {
            return encode({
              project: { id: 'test-project' },
              thread: { environment: { hostId: 'test-host' } },
            });
          }
          if (action === 'spawn') {
            attempt++;
            workspace = value('--environment');
            title = value('--title');
            if (!config?.input?.includes('Use only Stelz MCP')) {
              throw Error('Missing adapter instructions.');
            }
            events = [requested];
            if (attempt === 2 && mode === 'SIGTERM') {
              process.kill(process.pid, 'SIGTERM');
              await sleep(25);
              throw Error('Lost spawn response.');
            }
            if (attempt === 1 || mode !== 'SIGINT') {
              url = new URL(
                /http:\/\/127\.0\.0\.1:\d+\//.exec(config.input)![0],
              );
              await completeFixture();
              addNativeEvidence();
              events.push(terminal(mode === 'failed-first'));
            }
            return encode({ id: threadId() });
          }
          const thread = { providerId: provider, visibility: 'hidden', title };
          if (action === 'list') {
            lookups++;
            return encode([
              { ...thread, id: 'thr_decoy' },
              ...(lookups > 1 ? [{ ...thread, id: threadId() }] : []),
            ]);
          }
          if (action === 'show') {
            return encode({
              thread,
              environment: {
                path: id === 'thr_decoy' ? tmpdir() : workspace,
                hostId: 'test-host',
              },
            });
          }
          if (action === 'tell') {
            if (!config?.input?.includes(String(new URL('checkpoint', url)))) {
              throw Error('Missing second phase.');
            }
            await fetch(new URL('checkpoint', url), { headers: { cookie } });
            events.push(requested, terminal(true));
          }
          if (action === 'log') {
            if (attempt === 2 && mode === 'SIGINT' && config?.signal) {
              process.kill(process.pid, 'SIGINT');
              await sleep(60_000, undefined, { signal: config.signal });
            }
            return encode(
              events
                .map((event, index) => ({ ...event, seq: index + 1 }))
                .filter(({ seq }) => seq > Number(value('--after-seq'))),
            );
          }
          if (action === 'interactions') {
            return encode([]);
          }
          if (action === 'stop' || action === 'archive') {
            operations.push(`${action}:${id}`);
            if (id !== threadId()) {
              throw Error('Wrong thread.');
            }
            if (action === 'archive') {
              const results = readdirSync(tmpdir()).find((entry) =>
                entry.startsWith('stelz-bench-results-'),
              )!;
              for (const ext of ['json', 'md']) {
                if (
                  !existsSync(
                    join(tmpdir(), results, `${workflow}-${attempt}.${ext}`),
                  )
                ) {
                  throw Error('Archive preceded the attempt record.');
                }
              }
              return encode({ threadId: id, archivedAt: 1 });
            }
          }
          return encode({});
        }
        const [, , , action, subcommand, profile] = args;
        if (action === 'setup') {
          const runtime = join(config!.env!.STELZ_HOME!, 'runtime');
          mkdirSync(runtime);
          writeFileSync(
            join(runtime, 'versions.json'),
            encode({
              stelz: 'test-stelz-version',
              browserVersion: {
                version: 'test-browser-version',
                build: 'test-build',
                release: 'test-release',
              },
              executableSha256: 'a'.repeat(64),
              camoufoxExecutable: '/private-test-executable',
            }),
          );
          return encode({});
        }
        if (action === 'profile' && subcommand === 'create') {
          profileId = profile!;
          writeFileSync(
            join(config!.env!.STELZ_HOME!, 'profiles.json'),
            encode({ profiles: [{ id: profileId, allowScripts: false }] }),
          );
          return encode({
            created: true,
            profile: { proxyConfigured: false, storage: 'native' },
          });
        }
        if (action === 'start') {
          instance++;
          ready = true;
        }
        if (action === 'status' && ready) {
          operations.push(`browser-status:${attempt}`);
        }
        if (action === 'start' || (action === 'status' && ready)) {
          return encode({
            profileId,
            phase: 'ready',
            instanceId: String(instance),
          });
        }
        if (action === 'stop') {
          operations.push(`browser-stop:${attempt}`);
          ready = false;
          return encode({
            profileId,
            phase: 'stopped',
            instanceId: String(instance),
            supervisorPid: 100,
            serverPid: 101,
            ownership: { server: 'missing', supervisor: 'missing' },
          });
        }
        throw Error(`Unexpected Stelz command: ${action}`);
      },
    },
  );
} finally {
  db.close();
  writeFileSync(join(tmpdir(), 'operations.json'), encode(operations));
}
