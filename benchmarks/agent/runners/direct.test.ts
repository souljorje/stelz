import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AttemptOutput } from '#benchmarks/agent/runners/harnesses/contracts.ts';

import { directRunner, harnesses, stopGroup } from './direct.ts';

const mcp = ['/bin/echo', 'recorder'];
const output = (): AttemptOutput => ({
  usage: null,
  finalAnswer: null,
  loadedExtras: new Set(),
});

test.each(Object.values(harnesses))(
  '$id uses only its dedicated MCP configuration',
  (harness) => {
    const path = mkdtempSync(join(tmpdir(), 'bench-harness-test-'));
    try {
      const ws = { path, tools: ['tab_list'], mcp };
      harness.prepare(ws, mcp);
      const { argv, cwd, env } = harness.command({
        ws,
        prompt: 'Task.',
        model: 'fixture-model',
        effort: 'low',
      });
      expect(argv).toContain('Task.');
      expect(argv.join(' ')).toContain('fixture-model');
      if (harness.id === 'codex') {
        expect(argv).toContain('mcp_servers.stelz.args=["recorder"]');
        expect(argv).toContain('--approve-for-me');
        expect(env?.CODEX_HOME).toEndWith('/stelz-benchmarks/codex-home');
        expect(env?.HOME).toBe(join(path, 'home'));
        expect(cwd).toBe(join(path, 'work'));
      } else if (harness.id === 'opencode') {
        const config = JSON.parse(
          readFileSync(join(path, 'opencode.json'), 'utf8'),
        );
        expect(Object.keys(config.mcp.servers)).toEqual(['stelz']);
        expect(config.mcp.servers.stelz.command).toEqual(mcp);
        expect(
          config.permissions.map(({ action }: { action: string }) => action),
        ).toEqual(['*', 'stelz_*']);
        expect(env?.XDG_CONFIG_HOME).toBe(join(path, 'config'));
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
        expect(argv).toContain(
          pi ? 'mcp__stelz__tab_list' : '--strict-mcp-config',
        );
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
        result: 'Done',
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
      { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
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
      { type: 'text', part: { text: 'Done' } },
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
          content: [{ type: 'text', text: 'Done' }],
          usage: { input: 3, output: 2, cacheRead: 6, cacheWrite: 1 },
        },
      },
    ],
    'tool:shell',
    12,
  ],
] as const)(
  '%s extracts usage, answer, and extras from events',
  (id, events, extra, tokens) => {
    const result = output();
    for (const event of events) {
      harnesses[id].read(event, result);
    }
    expect(result.finalAnswer).toBe('Done');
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
