// Browser stack adapter: a fresh direct Stelz profile in an isolated test home.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  evaluatePublicPage,
  publicReadMarginMs,
  releaseControl,
} from '#benchmarks/agent/evaluators/public-site.ts';
import {
  neal,
  nealLevel,
  nealTools,
  onNealOrigin,
} from '#benchmarks/agent/tasks/neal.ts';
import {
  publicAgentTools,
  publicReadTools,
  publicRules,
  publicTransportTools,
} from '#benchmarks/agent/tasks/public-sites.ts';
import {
  humanChallenge,
  observePage,
  textResult,
  uuid,
} from '#benchmarks/public-sites/check-site.ts';
import type { ToolReply } from '#benchmarks/public-sites/run.ts';
import { profileLauncher, ready } from '#benchmarks/shared/profile-launcher.ts';
import { readReportRuntime } from '#benchmarks/shared/run-report.ts';
import { entries } from '#src/browser/catalog.ts';
import { profileTools } from '#src/mcp/dispatch.ts';
import { anyProfileAllowsScripts } from '#src/profiles/allow-scripts.ts';
import {
  FILE_ID,
  FILE_TOOLS,
  type UploadFile,
} from '#src/profiles/file-contract.ts';
import { routeProfileTools } from '#tests/helpers/mcp-client.ts';
import { useRuntimeCache } from '#tests/helpers/runtime-cache.ts';
import { assertTestHome, createTestHome } from '#tests/helpers/test-home.ts';

import {
  command,
  type CommandOptions,
  LifecycleFailure,
  type NumberedStep,
  root,
  type StackFactory,
  type Task,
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

const capabilities = [
  'browser-restart',
  'key-combination',
  'context-click',
  'file-upload',
  'file-download',
];
const tabTools = new Set(
  entries.filter(({ policy }) => policy === 'default').map(({ name }) => name),
);
export function agentToolSelection(requires: readonly string[]) {
  const [upload, download, readDownload] = FILE_TOOLS;
  const tools = ['core'];
  if (requires.includes('file-upload')) {
    tools.push(upload);
  }
  if (requires.includes('file-download')) {
    tools.push(download, readDownload);
  }
  return tools.join(',');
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

export function createStelzStack(
  { workspace, signal }: Parameters<StackFactory>[0],
  {
    run = command,
    prepareRuntime = useRuntimeCache,
    connect = withClient,
  } = {},
): ReturnType<StackFactory> {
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
    instanceId: string | null = null;
  let publicTabId: string | undefined;
  let publicHandoff = false;

  async function stelz<T>(
    args: string[],
    options: CommandOptions = {
      timeout: args[0] === 'setup' ? 180_000 : 90_000,
      signal: args[0] === 'setup' ? signal : undefined,
    },
  ): Promise<T> {
    assertTestHome(home!);
    return JSON.parse(await run([...cli, ...args], { ...options, env }));
  }
  // Lifecycle commands finish even after an interruption. The next step does not start.
  async function active<T>(...args: string[]) {
    signal.throwIfAborted();
    const result = await stelz<T>(args);
    signal.throwIfAborted();
    return result;
  }
  const launcher = profileLauncher(
    {
      async create(id) {
        const { created, profile } = await active<{
          created: boolean;
          profile: { proxyConfigured: boolean; storage: string };
        }>('profile', 'create', id, '--direct', '--json');
        return {
          created,
          valid:
            !profile.proxyConfigured &&
            profile.storage === 'native' &&
            !anyProfileAllowsScripts(home!),
        };
      },
      start: (id) => active<BrowserStatus>('start', id, '--json'),
      stop: async (id) => stopped(await stelz<BrowserStatus>(['stop', id])),
    },
    signal,
  );
  const sameReadyBrowser = (status: BrowserStatus) =>
    ready(status) && status.instanceId === instanceId;
  const controlFree = (status: BrowserStatus) =>
    !status.controller && !status.controlError;
  async function verifyUncontrolled(
    field: 'phaseAgentReleased' | 'phaseEvidenceReleased',
    options?: CommandOptions,
  ) {
    const status = await stelz<BrowserStatus>(
      ['status', profileId, '--json'],
      options,
    ).catch(() => null);
    if (
      !status ||
      !sameReadyBrowser(status) ||
      status.controller !== null ||
      status.controlError
    ) {
      throw new LifecycleFailure('phase_control_unverified', {
        [field]: false,
      });
    }
  }

  const mcpCommand = (tools: string) => [
    '/usr/bin/env',
    '-i',
    ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
    ...cli,
    'mcp',
    '--tools',
    tools,
  ];

  function initialTab() {
    return connect(
      mcpCommand('profile_acquire,tab_list,profile_release'),
      'stelz-benchmark-public-tab',
      signal,
      async (client) => {
        routeProfileTools(client, profileId);
        const call = async (name: string) =>
          textResult(
            (await client.callTool({ name }, undefined, {
              ...mcpTimeout,
              signal,
            })) as ToolReply,
          );
        const status = await call('profile_acquire');
        try {
          if (status.phase !== 'ready' || status.instanceId !== instanceId) {
            throw Error('The original browser is unavailable.');
          }
          const { tabs } = await call('tab_list');
          const matches =
            Array.isArray(tabs) &&
            tabs.filter((tab) => tab?.url === 'about:blank');
          const id = matches && matches.length === 1 && matches[0]?.tabId;
          if (typeof id !== 'string' || !uuid.test(id)) {
            throw Error('The initial tab is unavailable.');
          }
          return { id, humanHandoff: status.humanHandoff === true };
        } finally {
          await releaseControl(client, 2_000);
        }
      },
    );
  }

  // Hash-only navigations do not reload the page. Between public tasks,
  // reset the shared tab to a neutral page so each task starts a real load.
  async function resetPublicTab(tabId: string) {
    await connect(
      mcpCommand('profile_acquire,tab_navigate,profile_release'),
      'stelz-benchmark-public-reset',
      signal,
      async (client) => {
        routeProfileTools(client, profileId);
        const call = async (name: string, args?: Record<string, unknown>) =>
          textResult(
            (await client.callTool({ name, arguments: args }, undefined, {
              ...mcpTimeout,
              signal,
            })) as ToolReply,
          );
        const status = await call('profile_acquire');
        try {
          if (status.phase !== 'ready' || status.instanceId !== instanceId) {
            throw Error('The original browser is unavailable.');
          }
          await call('tab_navigate', { tabId, url: 'https://example.com/' });
        } finally {
          await releaseControl(client, 2_000);
        }
      },
    );
  }

  async function prepare() {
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
    Object.assign(env, await prepareRuntime(home, signal));
    await active('setup', '--yes', '--json');
    Object.assign(environment, readReportRuntime(home));
    delete env.STELZ_RUNTIME;
    await launcher.create(profileId);
    Object.assign(environment, {
      profileSetup: 'fresh-native',
      networkMode: 'direct',
      allowScripts: false,
    });
  }

  async function evaluatePublicSite(task: Task, deadline: number) {
    const end = Math.max(deadline, performance.now()) + publicReadMarginMs;
    const handoff = {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(publicReadMarginMs),
      ]),
    };
    await verifyUncontrolled('phaseAgentReleased', handoff);
    async function setScripts(allowed: boolean, options: CommandOptions) {
      const flag = allowed ? '--allow-scripts' : '--no-allow-scripts';
      const grant = await stelz<{
        ok: boolean;
        profile: { id: string; allowScripts: boolean };
      }>(['profile', 'config', profileId, flag, '--json'], options);
      if (
        !grant.ok ||
        grant.profile?.id !== profileId ||
        grant.profile.allowScripts !== allowed
      ) {
        throw Error('Script configuration is unverified.');
      }
    }
    try {
      await setScripts(true, handoff);
      return await connect(
        mcpCommand(publicReadTools.join(',')),
        'stelz-benchmark-public-read',
        handoff.signal,
        (client) =>
          evaluatePublicPage({
            client,
            profileId,
            instanceId: instanceId!,
            targetTabId: publicTabId!,
            rules: publicRules(task.id),
            deadline,
            end,
            signal,
          }),
      );
    } finally {
      await setScripts(false, { timeout: 5_000 }).catch(() => {
        throw new LifecycleFailure('script_revocation_unverified', {
          phaseScriptsRevoked: false,
        });
      });
      await verifyUncontrolled('phaseEvidenceReleased', { timeout: 2_000 });
    }
  }

  async function readLevel() {
    const signal = AbortSignal.timeout(publicReadMarginMs);
    await verifyUncontrolled('phaseAgentReleased', { signal });
    try {
      return await connect(
        mcpCommand('profile_acquire,tab_snapshot,profile_release'),
        'stelz-benchmark-neal-read',
        signal,
        async (client) => {
          routeProfileTools(client, profileId);
          const request = async (
            name: string,
            args: Record<string, unknown> = {},
          ) => {
            signal.throwIfAborted();
            return (await client.callTool(
              { name, arguments: args },
              undefined,
              {
                signal,
                timeout: publicReadMarginMs,
              },
            )) as ToolReply;
          };
          const status = textResult(await request('profile_acquire'));
          try {
            if (!sameReadyBrowser(status)) {
              return null;
            }
            const page = await observePage(request, publicTabId);
            return onNealOrigin(page.url) && !humanChallenge(page.nodes)
              ? nealLevel(page.nodes)
              : null;
          } finally {
            await releaseControl(client, 2000);
          }
        },
      );
    } finally {
      await verifyUncontrolled('phaseEvidenceReleased', { timeout: 2000 });
    }
  }

  async function capturePhaseScreenshot(steps: readonly NumberedStep[]) {
    const step = steps.findLast(
      ({ tool, arguments: args }) =>
        tool.startsWith('tab_') &&
        tabTools.has(tool) &&
        typeof args.tabId === 'string' &&
        args.tabId.length > 0,
    );
    if (!step) {
      return null;
    }
    const tabId = step.arguments.tabId as string;
    signal.throwIfAborted();
    await verifyUncontrolled('phaseAgentReleased');
    signal.throwIfAborted();
    try {
      const png = await withClient(
        mcpCommand('full'),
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
            await releaseControl(client, mcpTimeout.timeout);
          }
        },
      );
      return { step: step.step, png };
    } finally {
      await verifyUncontrolled('phaseEvidenceReleased');
    }
  }

  return {
    environment,
    capabilities,
    async start(task) {
      if (!home) {
        await prepare();
      }
      const isPublic = task.evaluation.type === 'public-site';
      const upload = task.requires.includes('file-upload');
      const download = task.requires.includes('file-download');
      if (upload || download) {
        const grant = await active<{
          ok: boolean;
          profile: { id: string; allowFiles: boolean };
        }>('profile', 'config', profileId, '--allow-files', '--json');
        if (
          grant.ok !== true ||
          grant.profile?.id !== profileId ||
          grant.profile.allowFiles !== true
        ) {
          throw Error('file_grant_unverified');
        }
      }
      const fileReferences: Record<string, string> = Object.create(null);
      for (const [key, { name, base64 }] of Object.entries(
        task.inputFiles ?? {},
      )) {
        const path = join(mkdtempSync(join(workspace, 'input-')), name);
        const bytes = Buffer.from(base64, 'base64');
        writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
        const staged = await active<UploadFile & { ok: boolean }>(
          'profile',
          'files',
          'stage',
          profileId,
          path,
          '--json',
        );
        if (
          staged.ok !== true ||
          !FILE_ID.test(staged.uploadId) ||
          staged.name !== name ||
          staged.bytes !== bytes.length
        ) {
          throw Error('staged_upload_unverified');
        }
        fileReferences[key] = staged.uploadId;
      }
      const reuse = isPublic && instanceId !== null;
      const status = reuse
        ? await active<BrowserStatus>('status', profileId, '--json')
        : await launcher.start(profileId);
      if (!ready(status) || (reuse && status.instanceId !== instanceId)) {
        throw Error('browser_not_ready');
      }
      instanceId = status.instanceId!;
      if (isPublic) {
        const open = task.id === neal.id;
        if (anyProfileAllowsScripts(home!)) {
          throw Error('Scripts are still on.');
        }
        if (publicTabId === undefined) {
          const initial = await initialTab();
          publicTabId = initial.id;
          publicHandoff = initial.humanHandoff;
        } else {
          await resetPublicTab(publicTabId);
        }
        return {
          name: 'stelz',
          command: mcpCommand(
            (open
              ? [...nealTools, 'profile_release']
              : publicTransportTools
            ).join(','),
          ),
          tools: open ? nealTools : publicAgentTools,
          ...(open
            ? { readLevel, nealTarget: { profileId, tabId: publicTabId } }
            : { evaluatePublicSite }),
          humanHandoff: publicHandoff,
          instructions: [
            `Call profile_acquire with profileId "${profileId}".`,
            'Pass that profileId and the returned controlHandle to each tab tool.',
            `The initial tab and target tab are both "${publicTabId}".`,
            ...(open ? [`Game URL ${neal.startUrl}`] : []),
          ].join('\n'),
        };
      }
      return {
        name: 'stelz',
        command: mcpCommand(agentToolSelection(task.requires)),
        tools: [
          ...profileTools.map(({ name }) => name),
          ...tabTools,
          ...agentToolSelection(task.requires).split(',').slice(1),
        ],
        fileReferences,
        capturePhaseScreenshot,
        instructions: [
          `Call profile_list first. Use only profile ${profileId}, which the operator started.`,
          'Call profile_acquire. Pass the profile ID and handle from this connection to each owned tool.',
          'Pass the tabId from tab_list and the full page URL to tab_navigate.',
          'Read a fresh snapshot after navigation or on a new tab. Read action diffs after actions.',
          'Use tab_wait for delayed changes. Keep scripts off.',
          'For tab_select, pass option with the visible option label. For tab_type, pass mode: "instant" and the full text in one call.',
          ...(upload
            ? [
                'Call tab_upload on the file input. Pass the supplied file reference in the uploadIds array.',
              ]
            : []),
          ...(download
            ? [
                'Call tab_download on the download target. It clicks once. Pass the returned downloadId to tab_read_download.',
              ]
            : []),
          ...(task.requires.includes('context-click')
            ? ['For a page context menu, call tab_click with button "right".']
            : []),
          'Call profile_release before you finish. Leave the browser open.',
          'Keep the control handle out of the final answer.',
        ].join('\n'),
      };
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
      evidence.stoppedBetween = await launcher.stop(profileId);
      if (!evidence.stoppedBetween) {
        throw fail('restart_stop_unverified');
      }
      const after = await launcher.start(profileId).catch(() => {
        throw fail('restart_new_instance_unverified');
      });
      evidence.phaseAfter = after.phase ?? null;
      evidence.newInstance =
        !!after.instanceId && after.instanceId !== instanceId;
      if (!ready(after) || !evidence.newInstance) {
        throw fail('restart_new_instance_unverified');
      }
      instanceId = after.instanceId!;
      return evidence;
    },

    async stop() {
      if (launcher.owned.has(profileId) && !(await launcher.stop(profileId))) {
        throw Error('browser_stop_unverified');
      }
    },
  };
}
