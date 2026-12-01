// Browser stack adapter: a fresh direct Stelz profile in an isolated test home.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { anyProfileAllowsScripts } from '../../../src/profiles/allow-scripts.ts';
import { parseToolText, routeProfileTools } from '../../helpers/mcp-client.ts';
import { readReportRuntime } from '../../helpers/run-report.ts';
import { useRuntimeCache } from '../../helpers/runtime-cache.ts';
import { assertTestHome, createTestHome } from '../../helpers/test-home.ts';
import {
  command,
  LifecycleFailure,
  root,
  type StackFactory,
} from './contracts.ts';

const cli = [process.execPath, '--no-env-file', join(root, 'src/cli/cli.ts')];

type BrowserStatus = {
  phase?: string;
  instanceId?: string;
  serverPid?: number;
  supervisorPid?: number;
  ownership?: { server?: string; supervisor?: string };
  controller?: object | null;
  controlError?: string;
};
const stopped = (status: BrowserStatus) =>
  status.phase === 'stopped' &&
  (!status.serverPid || status.ownership?.server === 'missing') &&
  (!status.supervisorPid || status.ownership?.supervisor === 'missing');

export type Catalog = readonly {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
}[];

/** Map the live tool catalog to benchmark capability names. Lifecycle commands provide browser-restart. */
export function capabilities(catalog: Catalog): string[] {
  const has = (pattern: RegExp) =>
    catalog.some(({ name }) => pattern.test(name));
  const takes = (tool: string, property: string) =>
    catalog.some(
      ({ name, inputSchema }) =>
        name === tool && property in (inputSchema.properties ?? {}),
    );
  const dragButton = catalog.find(({ name }) => name === 'tab_drag')
    ?.inputSchema.properties?.button as { enum?: unknown } | undefined;
  return [
    'browser-restart',
    ...(has(/upload|set_input_files|file_chooser/) ? ['file-upload'] : []),
    ...(has(/download/) ? ['file-download'] : []),
    ...(takes('tab_press', 'key') || has(/shortcut|key_combination/)
      ? ['key-combination']
      : []),
    ...(has(/right_click|context_click|context_menu/) ||
    takes('tab_click', 'button') ||
    (Array.isArray(dragButton?.enum) && dragButton.enum.includes('right'))
      ? ['context-click']
      : []),
  ];
}

const mcpTimeout = { timeout: 15_000 };

async function withClient<T>(
  mcpCommand: string[],
  name: string,
  signal: AbortSignal,
  work: (client: Client) => Promise<T>,
) {
  const [executable, ...args] = mcpCommand;
  const transport = new StdioClientTransport({
    command: executable!,
    args,
    stderr: 'ignore',
  });
  const client = new Client({ name, version: '1' });
  try {
    await client.connect(transport, { ...mcpTimeout, signal });
    return await work(client);
  } finally {
    await client.close();
  }
}

async function releaseScreenshotControl(client: Client) {
  const reply = await client.callTool(
    { name: 'profile_release' },
    undefined,
    mcpTimeout,
  );
  const block = Array.isArray(reply.content) ? reply.content[0] : undefined;
  if (
    reply.isError ||
    block?.type !== 'text' ||
    parseToolText(block.text).released !== true
  ) {
    throw Error('Screenshot release was not acknowledged');
  }
}

export const createStelzStack: StackFactory = ({ workspace, signal }) => {
  const profileId = `bench-${crypto.randomUUID()}`;
  const env: Record<string, string> = {};
  const environment = {
    stelzVersion: null,
    browserBuild: null,
    profileSetup: null,
    networkMode: null,
    allowScripts: null,
  };
  let home: string | null = null,
    mcpCommand: string[] = [],
    instanceId: string | null = null;
  const toolNames = new Set<string>();

  async function stelz<T>(...args: string[]): Promise<T> {
    assertTestHome(home!);
    return JSON.parse(
      await command([...cli, ...args], {
        env,
        timeout: args[0] === 'setup' ? 180_000 : 90_000,
        signal: args[0] === 'setup' ? signal : undefined,
      }),
    );
  }
  // Lifecycle commands finish even after an interruption. The next step does not start.
  async function active<T>(...args: string[]) {
    signal.throwIfAborted();
    const result = await stelz<T>(...args);
    signal.throwIfAborted();
    return result;
  }
  async function startReady() {
    const status = await active<BrowserStatus>('start', profileId, '--json');
    if (status.phase !== 'ready' || !status.instanceId) {
      throw Error('browser_not_ready');
    }
    return status;
  }
  const sameReadyBrowser = (status: BrowserStatus) =>
    status.phase === 'ready' && status.instanceId === instanceId;
  const controlFree = (status: BrowserStatus) =>
    !status.controller && !status.controlError;
  async function verifyUncontrolled(
    field: 'phaseAgentReleased' | 'phaseEvidenceReleased',
  ) {
    const status = await stelz<BrowserStatus>(
      'status',
      profileId,
      '--json',
    ).catch(() => null);
    if (!status || !sameReadyBrowser(status) || !controlFree(status)) {
      throw new LifecycleFailure('phase_control_unverified', {
        [field]: false,
      });
    }
  }

  return {
    environment,
    async prepare() {
      home = createTestHome('service', workspace);
      const scratch = join(workspace, 'tmp');
      mkdirSync(scratch, { mode: 0o700 });
      Object.assign(env, { STELZ_HOME: home, TMPDIR: scratch });
      for (const key of [
        'PATH',
        'HOME',
        'LANG',
        'DISPLAY',
        'WAYLAND_DISPLAY',
        'XDG_RUNTIME_DIR',
        'XAUTHORITY',
      ]) {
        if (process.env[key]) {
          env[key] = process.env[key]!;
        }
      }
      Object.assign(env, await useRuntimeCache(home, signal));
      await active('setup', '--yes', '--json');
      Object.assign(environment, readReportRuntime(home));
      delete env.STELZ_RUNTIME;
      const created = await active<{
        created: boolean;
        profile: { proxyConfigured: boolean; storage: string };
      }>('profile', 'create', profileId, '--direct', '--json');
      if (
        !created.created ||
        created.profile.proxyConfigured ||
        created.profile.storage !== 'native' ||
        anyProfileAllowsScripts(home)
      ) {
        throw Error('profile_configuration_mismatch');
      }
      Object.assign(environment, {
        profileSetup: 'fresh-native',
        networkMode: 'direct',
        allowScripts: false,
      });
      mcpCommand = [
        '/usr/bin/env',
        '-i',
        ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
        ...cli,
        'mcp',
        '--tools',
        'full',
      ];
      const { tools } = await withClient(
        mcpCommand,
        'stelz-benchmark-catalog',
        signal,
        (client) => client.listTools({}, { ...mcpTimeout, signal }),
      );
      for (const { name } of tools) {
        toolNames.add(name);
      }
      return { capabilities: capabilities(tools), environment };
    },

    async start() {
      instanceId = (await startReady()).instanceId!;
      return {
        name: 'stelz',
        command: mcpCommand,
        instructions: [
          `Call profile_list first. Use only profile ${profileId}, which the operator started.`,
          'Call profile_acquire. Pass the profile ID and handle from this connection to each owned tool.',
          'Pass the tabId from tab_list and the full page URL to tab_navigate.',
          'Read a fresh snapshot after navigation or on a new tab. Read action diffs after actions.',
          'Use tab_wait for delayed changes. Keep scripts off.',
          'For tab_select, pass option with the visible option label. For tab_type, pass mode: "instant" and the full text in one call.',
          'Call profile_release before you finish. Leave the browser open.',
          'Keep the control handle out of the final answer.',
        ].join('\n'),
      };
    },

    async capturePhaseScreenshot(steps) {
      if (!toolNames.has('tab_screenshot')) {
        return null;
      }
      const step = steps.findLastIndex(
        ({ tool, arguments: args }) =>
          tool.startsWith('tab_') &&
          toolNames.has(tool) &&
          typeof args.tabId === 'string' &&
          args.tabId.length > 0,
      );
      if (step < 0) {
        return null;
      }
      const tabId = steps[step]!.arguments.tabId as string;
      signal.throwIfAborted();
      await verifyUncontrolled('phaseAgentReleased');
      signal.throwIfAborted();
      try {
        const png = await withClient(
          mcpCommand,
          'stelz-benchmark-evidence',
          signal,
          async (client) => {
            routeProfileTools(client, profileId);
            signal.throwIfAborted();
            const acquired = await client.callTool(
              { name: 'profile_acquire' },
              undefined,
              {
                ...mcpTimeout,
                signal,
              },
            );
            if (acquired.isError) {
              throw Error('Screenshot control could not be acquired');
            }
            try {
              signal.throwIfAborted();
              const screenshot = await client.callTool(
                { name: 'tab_screenshot', arguments: { tabId } },
                undefined,
                { ...mcpTimeout, signal },
              );
              const image = (
                Array.isArray(screenshot.content) ? screenshot.content : []
              ).find(
                (block) =>
                  block.type === 'image' && block.mimeType === 'image/png',
              );
              if (screenshot.isError || !image?.data) {
                throw Error('Screenshot returned no PNG');
              }
              return Buffer.from(image.data, 'base64');
            } finally {
              await releaseScreenshotControl(client);
            }
          },
        );
        return { step, png };
      } finally {
        await verifyUncontrolled('phaseEvidenceReleased');
      }
    },

    async restart() {
      const evidence: Record<string, unknown> = {
        phaseBefore: null,
        controllerReleased: null,
        stoppedBetween: null,
        newInstance: null,
        phaseAfter: null,
      };
      const fail = (reason: string) => new LifecycleFailure(reason, evidence);
      const before = await active<BrowserStatus>('status', profileId, '--json');
      evidence.phaseBefore = before.phase ?? null;
      evidence.controllerReleased = controlFree(before);
      if (!sameReadyBrowser(before) || !evidence.controllerReleased) {
        throw fail('restart_release_unverified');
      }
      evidence.stoppedBetween = stopped(
        await active<BrowserStatus>('stop', profileId),
      );
      if (!evidence.stoppedBetween) {
        throw fail('restart_stop_unverified');
      }
      const after = await active<BrowserStatus>('start', profileId, '--json');
      evidence.phaseAfter = after.phase ?? null;
      evidence.newInstance =
        !!after.instanceId && after.instanceId !== instanceId;
      if (after.phase !== 'ready' || !evidence.newInstance) {
        throw fail('restart_new_instance_unverified');
      }
      instanceId = after.instanceId!;
      return evidence;
    },

    async stop() {
      if (home && !stopped(await stelz<BrowserStatus>('stop', profileId))) {
        throw Error('browser_stop_unverified');
      }
    },
  };
};
