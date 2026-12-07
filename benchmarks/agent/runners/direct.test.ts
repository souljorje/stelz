import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AttemptOutput } from '#benchmarks/agent/runners/harnesses/contracts.ts';
import { benchmarkHome } from '#benchmarks/shared/run-report.ts';

import { directRunner, harnesses, stopGroup } from './direct.ts';

const mcp = ['/bin/echo', 'recorder'];
const output = (): AttemptOutput => ({
  usage: null,
  loadedExtras: new Set(),
});

test.each(Object.values(harnesses))(
  '$id uses only its dedicated MCP configuration',
  (harness) => {
    const path = mkdtempSync(join(tmpdir(), 'bench-harness-test-'));
    try {
      const ws = { path, tools: ['tab_list'], mcp };
      harness.prepare(ws);
      const { argv, env } = harness.command({
        ws,
        prompt: 'Task.',
        model: 'fixture-model',
        effort: 'low',
      });
      if (harness.id === 'codex') {
        const servers = argv.filter((arg) => arg.startsWith('mcp_servers.'));
        expect(new Set(servers.map((arg) => arg.split('.')[1]))).toEqual(
          new Set(['stelz']),
        );
        expect(servers).toContain(
          `mcp_servers.stelz.command=${JSON.stringify(mcp[0])}`,
        );
        expect(servers).toContain(
          `mcp_servers.stelz.args=${JSON.stringify(mcp.slice(1))}`,
        );
        expect(env?.CODEX_HOME).toBe(join(benchmarkHome, 'codex-home'));
        expect(env?.HOME).toBe(join(path, 'home'));
      } else if (harness.id === 'opencode') {
        const config = JSON.parse(
          readFileSync(join(path, 'opencode.json'), 'utf8'),
        );
        expect(Object.keys(config.mcp.servers)).toEqual(['stelz']);
        expect(config.mcp.servers.stelz.command).toEqual(mcp);
        expect(config.permissions).toEqual([
          { action: '*', resource: '*', effect: 'deny' },
          { action: 'stelz_*', resource: '*', effect: 'allow' },
        ]);
        expect(env?.OPENCODE_DISABLE_CLAUDE_CODE).toBe('1');
        expect(env?.OPENCODE_CONFIG_DIR).toBe(join(path, 'config'));
        expect(env?.XDG_CONFIG_HOME).toBe(env?.OPENCODE_CONFIG_DIR);
      } else {
        const pi = harness.id === 'pi';
        const config = JSON.parse(
          readFileSync(join(path, pi ? 'pi/mcp.json' : 'mcp.json'), 'utf8'),
        );
        expect(Object.keys(config.mcpServers)).toEqual(['stelz']);
        expect(config.mcpServers.stelz).toEqual({
          command: mcp[0],
          args: mcp.slice(1),
          env: {},
          ...(pi ? { exposure: 'direct' } : {}),
        });
        if (pi) {
          expect(
            argv.slice(
              argv.indexOf('--agent-dir'),
              argv.indexOf('--agent-dir') + 2,
            ),
          ).toEqual(['--agent-dir', join(path, 'pi')]);
          expect(argv).toContain('--no-context-files');
          expect(argv).toContain('--no-skills');
        } else {
          expect(argv).toContain('--strict-mcp-config');
          expect(
            argv.slice(
              argv.indexOf('--setting-sources'),
              argv.indexOf('--setting-sources') + 2,
            ),
          ).toEqual(['--setting-sources', '']);
        }
      }
    } finally {
      rmSync(path, { recursive: true });
    }
  },
);

test('unsupported effort fails before harness setup', async () => {
  await expect(
    directRunner(
      harnesses.opencode,
      'opencode-go/deepseek-v4.1-flash',
      'medium',
    ),
  ).rejects.toThrow('Unsupported effort');
});

test.each([
  [
    'claude-code',
    [
      {
        type: 'system',
        subtype: 'init',
        mcp_servers: [
          { name: 'stelz', status: 'connected' },
          { name: 'another' },
        ],
        plugins: [{ path: 'builtin' }],
      },
      {
        type: 'result',
        usage: {
          input_tokens: 10,
          output_tokens: 3,
          cache_read_input_tokens: 5,
          cache_creation_input_tokens: 2,
        },
      },
    ],
    'other_mcp_server',
    20,
  ],
  [
    'codex',
    [
      {
        type: 'item.started',
        item: { type: 'mcp_tool_call', server: 'another' },
      },
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 10,
          cached_input_tokens: 3,
          output_tokens: 4,
          reasoning_output_tokens: 2,
        },
      },
    ],
    'other_mcp_server',
    14,
  ],
  [
    'opencode',
    [
      { type: 'tool_use', part: { tool: 'shell' } },
      {
        type: 'step_finish',
        part: {
          tokens: {
            input: 2,
            output: 1,
            reasoning: 0,
            cache: { read: 3, write: 0 },
          },
        },
      },
      {
        type: 'step_finish',
        part: {
          tokens: {
            input: 1,
            output: 2,
            reasoning: 0,
            cache: { read: 2, write: 1 },
          },
        },
      },
    ],
    'tool:shell',
    12,
  ],
  [
    'pi',
    [
      { type: 'tool_execution_start', toolName: 'shell' },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          usage: { input: 3, output: 2, cacheRead: 6, cacheWrite: 1 },
        },
      },
    ],
    'tool:shell',
    12,
  ],
] as const)(
  '%s extracts usage and extras from events',
  (id, events, extra, tokens) => {
    const result = output();
    for (const event of events) {
      harnesses[id].read(event, result);
    }
    expect([...result.loadedExtras]).toEqual([extra]);
    expect(result.usage?.totalTokens).toBe(tokens);
  },
);

test('cleanup stops a detached process group', async () => {
  const child = Bun.spawn(
    [process.execPath, '-e', 'setInterval(()=>{}, 2000)'],
    {
      detached: true,
      stdout: 'ignore',
      stderr: 'ignore',
    },
  );
  expect(await stopGroup(child.pid)).toBe(true);
  expect(await child.exited).toBeGreaterThan(0);
});
