import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { releaseControl } from '#benchmarks/agent/evaluators/public-site.ts';
import type {
  StackFactory,
  Task,
} from '#benchmarks/agent/runners/contracts.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import { parseToolText, routeProfileTools } from '#tests/helpers/mcp-client.ts';

import { type startProbe, waitFor } from './fixture.ts';
import {
  completeLabel,
  drag,
  longText,
  readyLabel,
  scrollAmount,
  shortText,
  stepLabels,
  type TaskId,
  tasks,
} from './tasks.ts';

export const agentTask: Task = {
  id: 'behaviour-probe',
  fixture: 'behaviour',
  requires: [],
  instruction: `Navigate the startup tab to {{url}}. Read a fresh tab_snapshot and find "Probe ready".
Do the seven steps in order. Read each action diff and wait for the next step when necessary.
1. Click the button named "Probe button".
2. Use tab_type on the textbox "Short text". The exact text is ${JSON.stringify(shortText)}.
3. Use tab_type on the textbox "Long text". The exact text is ${JSON.stringify(longText)}.
Omit the mode for both tab_type calls. Use one call per field.
4. Use tab_select on the combobox "Tree". Choose "Birch".
5. Use tab_press to press Escape.
6. Use tab_scroll down with amount ${scrollAmount}. Use tab_wait for "${stepLabels.drag}" with timeout 1200.
If the wait times out, read a fresh snapshot and scroll again. Stop after four scroll calls.
7. Read a fresh tab_snapshot after scrolling. Find "Drag handle".
Use tab_drag with start ${JSON.stringify(drag.start)} and end ${JSON.stringify(drag.end)}. Omit steps and durationMs.
Wait for "${completeLabel}". Call profile_release. Report the page result.
`,
  evaluation: {
    type: 'fixture-state',
    checks: ['ready', ...tasks],
    description: 'Ordered page receipts for readiness and each task.',
  },
};

// Extend the default tool selection for drag and keep both typing calls in default mode.
export const createProbeStack: StackFactory = (input) => {
  const stack = createStelzStack(input);
  const start = stack.start.bind(stack);
  stack.start = async (task) => {
    const config = await start(task);
    config.command[config.command.length - 1] += ',tab_drag';
    config.instructions = config.instructions.replace(
      'pass mode: "instant" and the full text',
      'omit mode and pass the full text',
    );
    return config;
  };
  return stack;
};

export function createSession(signal: AbortSignal) {
  const workspace = mkdtempSync(join(tmpdir(), 'behaviour-session-'));
  const stack = createProbeStack({ workspace, signal });
  const client = new Client({ name: 'stelz-behaviour', version: '1' });
  let tabId: string | undefined;

  async function call(name: string, args: Record<string, unknown> = {}) {
    const arguments_ = name.startsWith('tab_') ? { ...args, tabId } : args;
    const reply = await client
      .callTool({ name, arguments: arguments_ }, undefined, {
        signal,
        timeout: 240_000,
      })
      .catch(() => null);
    const block = reply?.content as
      { type: string; text?: string }[] | undefined;
    assert(!reply?.isError && block?.[0]?.text, `mcp_${name}_failed`);
    return parseToolText(block[0].text);
  }
  return {
    environment: stack.environment,
    async start() {
      await stack.prepare();
      const config = await stack.start(agentTask);
      const [command, ...args] = config.command;
      await client.connect(
        new StdioClientTransport({ command: command!, args, stderr: 'ignore' }),
        { signal, timeout: 15_000 },
      );
      const { profiles } = await call('profile_list');
      const ready = profiles?.length === 1 && profiles[0]?.phase === 'ready';
      assert(ready, 'isolated_profile_unverified');
      routeProfileTools(client, profiles[0].profileId);
      await call('profile_acquire');
      const { tabs } = await call('tab_list');
      assert(tabs?.length === 1 && tabs[0]?.tabId, 'startup_tab_unverified');
      tabId = tabs[0].tabId;
    },
    action: call,
    async close() {
      await releaseControl(client, 5000).catch(() => {});
      await client.close().catch(() => {});
      await stack.stop();
      rmSync(workspace, { force: true, recursive: true });
    },
  };
}

export async function runInput(
  session: ReturnType<typeof createSession>,
  fixture: ReturnType<typeof startProbe>,
  mode: 'default' | 'keyboard' | 'balanced' | 'instant' | 'human',
  signal: AbortSignal,
) {
  const done = () => fixture.evidence.checks.drag;
  const wait = (contains: string, timeout = 7000) =>
    session.action('tab_wait', { contains, timeout });
  async function observeReady(label: string, snapshot?: string) {
    const found = snapshot?.includes(label) || (await wait(label)).found;
    assert(found, 'readiness_not_observed');
  }
  await session.action('tab_navigate', { url: fixture.url });
  const { snapshot: startup } = await session.action('tab_snapshot');
  await observeReady(readyLabel, startup);
  if (mode === 'human') {
    await session.action('profile_pause');
    console.log(
      'Use the probe window. Follow each step on the page. Type both texts by hand. Wait for “Probe complete”.',
    );
    return waitFor(done, 900_000, signal, 'human_completion_timeout');
  }
  const typeMode = mode === 'default' ? undefined : mode;
  async function step(id: TaskId, name: string, args: Record<string, unknown>) {
    await observeReady(stepLabels[id]);
    await session.action(name, args);
  }
  await session.action('tab_click', {
    target: { role: 'button', name: 'Probe button' },
  });
  for (const [id, name, text] of [
    ['short', 'Short text', shortText],
    ['long', 'Long text', longText],
  ] as const) {
    await step(id, 'tab_type', {
      target: { role: 'textbox', name },
      text,
      ...(typeMode && { mode: typeMode }),
    });
  }
  await step('select', 'tab_select', {
    target: { role: 'combobox', name: 'Tree' },
    option: 'Birch',
  });
  await step('press', 'tab_press', { key: 'Escape' });
  await observeReady(stepLabels.scroll);
  for (let attempt = 0; attempt < 4; attempt++) {
    await session.action('tab_scroll', {
      direction: 'down',
      amount: scrollAmount,
    });
    if ((await wait(stepLabels.drag, 1200)).found) {
      break;
    }
    await session.action('tab_snapshot');
  }
  assert(fixture.evidence.checks.scroll, 'task_scroll_incomplete');
  const { snapshot } = await session.action('tab_snapshot');
  assert(snapshot?.includes('Drag handle'), 'drag_target_not_observed');
  await session.action('tab_drag', drag);
  await observeReady(completeLabel);
  await waitFor(done, 7000, signal, 'task_drag_incomplete');
}
