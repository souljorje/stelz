// Browser stack adapter: a fresh direct Stelz profile in an isolated test home.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

import {
  evaluatePublicPage,
  publicReadMarginMs,
  releaseControl,
} from '#benchmarks/agent/evaluators/public-site.ts';
import { recorderCommand } from '#benchmarks/agent/recorder/mcp-proxy.ts';
import {
  publicReadTools,
  publicRules,
} from '#benchmarks/agent/tasks/public-sites.ts';
import { textResult, uuid } from '#benchmarks/public-sites/check-site.ts';
import type { ToolReply } from '#benchmarks/public-sites/run.ts';
import { readReportRuntime } from '#benchmarks/shared/run-report.ts';
import {
  type BrowserStatus,
  command,
  type CommandOptions,
  connectStelz,
  ready,
  stelzCli,
} from '#benchmarks/shared/stelz-cli.ts';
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
import { createTestHome } from '#tests/helpers/test-home.ts';

import {
  LifecycleFailure,
  type NumberedStep,
  type StackFactory,
  type Task,
} from './contracts.ts';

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
  const client = await connectStelz(mcpCommand, name, signal);
  try {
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

  let cli: ReturnType<typeof stelzCli>;
  const sameReadyBrowser = (status: BrowserStatus) =>
    ready(status) && status.instanceId === instanceId;
  const controlFree = (status: BrowserStatus) =>
    !status.controller && !status.controlError;
  async function verifyUncontrolled(
    field: 'phaseAgentReleased' | 'phaseEvidenceReleased',
    options?: CommandOptions,
  ) {
    const status = await cli
      .json<BrowserStatus>(['status', profileId, '--json'], options)
      .catch(() => null);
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

  async function controlled<T>(
    tools: string,
    name: string,
    work: (
      request: (
        name: string,
        args?: Record<string, unknown>,
      ) => Promise<ToolReply>,
      status: ReturnType<typeof textResult>,
    ) => Promise<T>,
    {
      sessionSignal = signal,
      verify = false,
      timeout = mcpTimeout.timeout,
    } = {},
  ) {
    if (verify) {
      await verifyUncontrolled('phaseAgentReleased', { signal: sessionSignal });
    }
    try {
      sessionSignal.throwIfAborted();
      return await connect(
        cli.mcpCommand(tools),
        name,
        sessionSignal,
        async (client) => {
          routeProfileTools(client, profileId);
          const request = async (
            name: string,
            args?: Record<string, unknown>,
          ) => {
            sessionSignal.throwIfAborted();
            return (await client.callTool(
              { name, arguments: args },
              undefined,
              {
                signal: sessionSignal,
                timeout,
              },
            )) as ToolReply;
          };
          const acquired = await request('profile_acquire');
          try {
            const status = textResult(acquired);
            if (!sameReadyBrowser(status)) {
              throw Error('The original browser is unavailable.');
            }
            return await work(request, status);
          } finally {
            await releaseControl(client, 2_000);
          }
        },
      );
    } finally {
      if (verify) {
        await verifyUncontrolled('phaseEvidenceReleased', { timeout: 2_000 });
      }
    }
  }

  function initialTab() {
    return controlled(
      'profile_acquire,tab_list,profile_release',
      'stelz-benchmark-public-tab',
      async (request) => {
        const { tabs } = textResult(await request('tab_list'));
        const matches =
          Array.isArray(tabs) &&
          tabs.filter((tab) => tab?.url === 'about:blank');
        const id = matches && matches.length === 1 && matches[0]?.tabId;
        if (typeof id !== 'string' || !uuid.test(id)) {
          throw Error('The initial tab is unavailable.');
        }
        return id;
      },
    );
  }

  // Reset the shared tab so a hash-only navigation still loads a fresh page.
  async function resetPublicTab(tabId: string) {
    await controlled(
      'profile_acquire,tab_navigate,profile_release',
      'stelz-benchmark-public-reset',
      async (request) => {
        textResult(
          await request('tab_navigate', { tabId, url: 'https://example.com/' }),
        );
      },
    );
  }

  async function prepare() {
    home = createTestHome('service', workspace);
    const scratch = join(workspace, 'tmp');
    mkdirSync(scratch, { mode: 0o700 });
    Object.assign(env, { TMPDIR: scratch }, await prepareRuntime(home, signal));
    cli = stelzCli(home, { signal, env, run });
    await cli.active('setup', '--yes', '--json');
    Object.assign(environment, readReportRuntime(home));
    delete env.STELZ_RUNTIME;
    await cli.create(profileId);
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
      const grant = await cli.json<{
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
        cli.mcpCommand(publicReadTools.join(',')),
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
    const png = await controlled(
      'profile_acquire,tab_screenshot,profile_release',
      'stelz-benchmark-evidence',
      async (request) => {
        const screenshot = await request('tab_screenshot', {
          tabId: step.arguments.tabId,
        });
        const image = (screenshot.content ?? []).find(
          (block) => block.type === 'image' && block.mimeType === 'image/png',
        );
        if (screenshot.isError || !image?.data) {
          throw Error('Screenshot returned no PNG');
        }
        return Buffer.from(image.data, 'base64');
      },
      { verify: true },
    );
    return { step: step.step, png };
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
        const grant = await cli.active<{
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
        const staged = await cli.active<UploadFile & { ok: boolean }>(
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
        ? await cli.active<BrowserStatus>('status', profileId, '--json')
        : await cli.start(profileId);
      if (!ready(status) || (reuse && status.instanceId !== instanceId)) {
        throw Error('browser_not_ready');
      }
      instanceId = status.instanceId!;
      if (isPublic) {
        if (anyProfileAllowsScripts(home!)) {
          throw Error('Scripts are still on.');
        }
        if (publicTabId === undefined) {
          publicTabId = await initialTab();
        } else {
          await resetPublicTab(publicTabId);
        }
        const { tools, startUrl } = task;
        if (!tools?.length || !startUrl) {
          throw Error('Public site tasks need allowed tools and a start URL.');
        }
        return {
          name: 'stelz',
          command: (recording) =>
            recorderCommand(recording, cli.mcpCommand(tools.join(',')), {
              url: startUrl,
              tools,
            }),
          tools,
          evaluate: evaluatePublicSite,
          instructions: [
            `Call profile_acquire with profileId "${profileId}".`,
            'Pass that profileId and the returned controlHandle to each tab tool.',
            `The initial tab and target tab are both "${publicTabId}".`,
          ].join('\n'),
        };
      }
      return {
        name: 'stelz',
        command: (recording) =>
          recorderCommand(
            recording,
            cli.mcpCommand(agentToolSelection(task.requires)),
          ),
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
      const before = await cli.active<BrowserStatus>(
        'status',
        profileId,
        '--json',
      );
      evidence.phaseBefore = before.phase ?? null;
      evidence.controllerReleased = controlFree(before);
      if (!sameReadyBrowser(before) || !evidence.controllerReleased) {
        throw fail('restart_release_unverified');
      }
      evidence.stoppedBetween = await cli.stop(profileId);
      if (!evidence.stoppedBetween) {
        throw fail('restart_stop_unverified');
      }
      const after = await cli.start(profileId).catch(() => {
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
      if (cli?.owned.has(profileId) && !(await cli.stop(profileId))) {
        throw Error('browser_stop_unverified');
      }
    },
  };
}
