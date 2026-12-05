import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import type {
  StackFactory,
  Task,
} from '#benchmarks/agent/runners/contracts.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import type { TypingMode } from '#src/browser/typing.ts';
import { parseToolText, routeProfileTools } from '#tests/helpers/mcp-client.ts';

import { startProbe, waitFor } from './fixture.ts';
import {
  completeLabel,
  drag,
  longText,
  readyLabel,
  scrollAmount,
  shortText,
  stepLabels,
  tasks,
} from './tasks.ts';

export const agentTask: Task = {
  id: 'behaviour-probe',
  fixture: 'behaviour',
  requires: [],
  instruction: [
    'Navigate the startup tab to {{url}}. Read a fresh tab_snapshot and find "Probe ready".',
    'Do the seven steps in order. Read each action diff and wait for the next step when necessary.',
    '1. Click the button named "Probe button".',
    `2. Use tab_type on the textbox "Short text". The exact text is ${JSON.stringify(shortText)}.`,
    `3. Use tab_type on the textbox "Long text". The exact text is ${JSON.stringify(longText)}.`,
    'Omit the mode for both tab_type calls. Use one call per field.',
    '4. Use tab_select on the combobox "Tree". Choose "Birch".',
    '5. Use tab_press to press Escape.',
    `6. Use tab_scroll down with amount ${scrollAmount}. Use tab_wait for "${stepLabels.drag}" with timeout 1200.`,
    'If the wait times out, read a fresh snapshot and scroll again. Stop after four scroll calls.',
    '7. Read a fresh tab_snapshot after scrolling. Find "Drag handle".',
    `Use tab_drag with start ${JSON.stringify(drag.start)} and end ${JSON.stringify(drag.end)}. Omit steps and durationMs.`,
    `Wait for "${completeLabel}". Call profile_release. Report the page result.`,
  ].join('\n'),
  evaluation: {
    type: 'fixture-state',
    checks: ['ready', ...tasks],
    description:
      'The page submits a readiness receipt and one verified completion receipt for each step.',
  },
};

export const createProbeStack: StackFactory = (input) => {
  const stack = createStelzStack(input);
  return {
    ...stack,
    async start(task) {
      const config = await stack.start(task);
      return {
        ...config,
        command: [...config.command.slice(0, -1), 'core,tab_drag'],
        instructions: config.instructions.replace(
          'For tab_type, pass mode: "instant" and the full text in one call.',
          'For tab_type, omit mode and pass the full text in one call.',
        ),
      };
    },
  };
};

export function createSession(signal: AbortSignal) {
  const workspace = mkdtempSync(join(tmpdir(), 'behaviour-session-'));
  const stack = createProbeStack({ workspace, signal });
  const client = routeProfileTools(
    new Client({ name: 'stelz-behaviour', version: '1' }),
  );
  let attemptedStart = false;
  let profileId: string | undefined;
  let tabId: string | undefined;

  async function call(
    name: string,
    args: Record<string, unknown> = {},
    options = { signal, timeout: 240_000 },
  ) {
    const reply = await client
      .callTool(
        {
          name,
          arguments: args,
        },
        undefined,
        options,
      )
      .catch(() => null);
    const block = Array.isArray(reply?.content) ? reply.content[0] : undefined;
    if (reply?.isError || block?.type !== 'text') {
      throw Error(`mcp_${name}_failed`);
    }
    return parseToolText(block.text);
  }
  const action = (
    name: string,
    args: Record<string, unknown> = {},
    targetTab = tabId,
  ) => call(name, { ...args, profileId, tabId: targetTab });

  return {
    environment: stack.environment,
    async start() {
      await stack.prepare();
      attemptedStart = true;
      const {
        command: [command, ...args],
      } = await stack.start(agentTask);
      await client.connect(
        new StdioClientTransport({ command: command!, args, stderr: 'ignore' }),
        { signal, timeout: 15_000 },
      );
      const { profiles } = await call('profile_list');
      if (
        profiles?.length !== 1 ||
        profiles[0]?.phase !== 'ready' ||
        typeof profiles[0]?.profileId !== 'string'
      ) {
        throw Error('isolated_profile_unverified');
      }
      profileId = profiles[0].profileId as string;
      await call('profile_acquire', { profileId });
      const { tabs } = await call('tab_list', { profileId });
      if (tabs?.length !== 1 || typeof tabs[0]?.tabId !== 'string') {
        throw Error('startup_tab_unverified');
      }
      tabId = tabs[0].tabId as string;
    },
    action,
    tabs: async (): Promise<{ tabId: string; url: string }[]> =>
      (await call('tab_list', { profileId })).tabs,
    pause: () => call('profile_pause', { profileId }),
    async close() {
      if (profileId) {
        await client
          .callTool(
            { name: 'profile_release', arguments: { profileId } },
            undefined,
            { timeout: 5000 },
          )
          .catch(() => {});
      }
      await client.close().catch(() => {});
      if (attemptedStart) {
        await stack.stop();
      }
      rmSync(workspace, { force: true, recursive: true });
    },
  };
}

export type Session = ReturnType<typeof createSession>;

export async function navigate(session: Session, url: string) {
  await session.action('tab_navigate', { url });
  return session.action('tab_snapshot');
}

export async function runInput(
  session: Session,
  fixture: ReturnType<typeof startProbe>,
  mode: 'default' | TypingMode | 'human',
  signal: AbortSignal,
) {
  async function observeReady(label: string) {
    const waiting = await session.action('tab_wait', { contains: label });
    if (!waiting.found) {
      throw Error('readiness_not_observed');
    }
  }

  const snapshot = await navigate(session, fixture.url);
  await waitFor(() => fixture.evidence.ready, 5000, signal, 'probe_not_ready');
  if (!String(snapshot.snapshot).includes(readyLabel)) {
    await observeReady(readyLabel);
  }

  if (mode === 'human') {
    await session.pause();
    console.log(
      'Use the probe window. Follow each step on the page. Type both texts by hand. Wait for “Probe complete”.',
    );
    await waitFor(
      () => fixture.evidence.checks.drag,
      15 * 60_000,
      signal,
      'human_completion_timeout',
    );
    return;
  }

  const typeMode = mode === 'default' ? {} : { mode };
  async function step(
    id: (typeof tasks)[number],
    name: string,
    args: Record<string, unknown>,
  ) {
    if (id !== 'click') {
      await observeReady(stepLabels[id]);
    }
    await session.action(name, args);
    await waitFor(
      () => fixture.evidence.checks[id],
      7000,
      signal,
      `task_${id}_incomplete`,
    );
  }
  await step('click', 'tab_click', {
    target: { role: 'button', name: 'Probe button' },
  });
  await step('short', 'tab_type', {
    target: { role: 'textbox', name: 'Short text' },
    text: shortText,
    ...typeMode,
  });
  await step('long', 'tab_type', {
    target: { role: 'textbox', name: 'Long text' },
    text: longText,
    ...typeMode,
  });
  await step('select', 'tab_select', {
    target: { role: 'combobox', name: 'Tree' },
    option: 'Birch',
  });
  await step('press', 'tab_press', { key: 'Escape' });
  await observeReady(stepLabels.scroll);
  let dragPage;
  for (
    let attempt = 0;
    attempt < 4 && !fixture.evidence.checks.scroll;
    attempt++
  ) {
    await session.action('tab_scroll', {
      direction: 'down',
      amount: scrollAmount,
    });
    await session.action('tab_wait', {
      contains: stepLabels.drag,
      timeout: 1200,
    });
    dragPage = await session.action('tab_snapshot');
  }
  if (!fixture.evidence.checks.scroll) {
    throw Error('task_scroll_incomplete');
  }
  if (!String(dragPage?.snapshot).includes('Drag handle')) {
    throw Error('drag_target_not_observed');
  }
  await step('drag', 'tab_drag', drag);
  const result = await session.action('tab_wait', { contains: completeLabel });
  if (!result.found) {
    throw Error('completion_not_observed');
  }
}
