import { setTimeout as delay } from 'node:timers/promises';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { readFriendlyProviders } from '#benchmarks/agent/evaluators/friendly.ts';
import {
  type OpenRead,
  readFriendlyTable,
} from '#benchmarks/agent/evaluators/open-public.ts';
import {
  LifecycleFailure,
  type PublicReadOptions,
} from '#benchmarks/agent/runners/contracts.ts';
import {
  nealLevel,
  onTaskOrigin,
  type OpenPublicId,
} from '#benchmarks/agent/tasks/open-public.ts';
import {
  assessReading,
  humanChallenge,
  observePage,
  readPage,
  type Rules,
  samePage,
  textResult,
  uuid,
  waitCondition,
} from '#benchmarks/public-sites/check-site.ts';
import type { ToolReply } from '#benchmarks/public-sites/run.ts';
import { type Assessment, pending } from '#benchmarks/public-sites/site.ts';
import { parseToolText, routeProfileTools } from '#tests/helpers/mcp-client.ts';

export type PublicVerdict = Pick<
  Assessment,
  'verdict' | 'reason' | 'score' | 'tokenIssued' | 'success' | 'actionMatch'
>;

export const publicReadMarginMs = 5_000;
const intervalMs = 1_000;

export async function releaseControl(client: Client, timeout: number) {
  const reply = await client.callTool({ name: 'profile_release' }, undefined, {
    timeout,
  });
  const block = Array.isArray(reply.content) ? reply.content[0] : undefined;
  if (
    reply.isError ||
    block?.type !== 'text' ||
    parseToolText(block.text).released !== true
  ) {
    throw Error('Control release was not acknowledged');
  }
}

type ReadOptions = {
  client: Client;
  profileId: string;
  instanceId: string;
  targetTabId: string;
  deadline: number;
  end: number;
  signal: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

type OpenRules = PublicReadOptions & { openId: OpenPublicId; url: string };
export function evaluatePublicPage(
  options: ReadOptions & { rules: Rules },
): Promise<PublicVerdict>;
export function evaluatePublicPage(
  options: ReadOptions & { rules: Rules | OpenRules },
): Promise<PublicVerdict | OpenRead>;
export async function evaluatePublicPage({
  client,
  profileId,
  instanceId,
  targetTabId,
  rules,
  deadline,
  end,
  signal,
  now = () => performance.now(),
  sleep = (ms: number) => delay(ms, undefined, { signal }),
}: ReadOptions & { rules: Rules | OpenRules }): Promise<
  PublicVerdict | OpenRead
> {
  routeProfileTools(client, profileId);
  const request = (name: string, args: Record<string, unknown> = {}) => {
    signal.throwIfAborted();
    const remaining = Math.ceil(end - now());
    if (remaining <= 0) {
      throw Error('The public read budget expired.');
    }
    return client.callTool({ name, arguments: args }, undefined, {
      timeout: remaining,
      signal,
    }) as Promise<ToolReply>;
  };
  const status = textResult(await request('profile_acquire'));
  const call = async (name: string, args?: Record<string, unknown>) =>
    textResult(await request(name, args));
  try {
    if (status.phase !== 'ready' || status.instanceId !== instanceId) {
      return pending('The original browser is unavailable.');
    }
    if ('openId' in rules) {
      const { tabs } = await call('tab_list');
      const { tabId, url } = Array.isArray(tabs)
        ? (tabs.find((tab) => tab?.tabId === targetTabId) ?? {})
        : {};
      const id = rules.openId;
      if (!tabId || !uuid.test(tabId)) {
        return pending('The original target tab is unavailable.');
      }
      if (id === 'friendly-captcha') {
        if (
          rules.beforeAgent &&
          (typeof url !== 'string' || !samePage(rules.url, url))
        ) {
          const loaded = await call('tab_navigate', { tabId, url: rules.url });
          if (
            loaded.ok !== true ||
            typeof loaded.url !== 'string' ||
            !samePage(rules.url, loaded.url)
          ) {
            return pending('The original puzzle page is unavailable.');
          }
        } else if (!onTaskOrigin(id, url)) {
          return pending('The original puzzle page is unavailable.');
        }
        const provider = await readFriendlyProviders(call, tabId, rules.url);
        if (provider === 'present') {
          rules.onProviderPresent?.();
        }
        if (provider !== 'clear' || rules.beforeAgent) {
          return { kind: id, provider };
        }
        const page = await observePage(request, tabId);
        return {
          kind: id,
          provider,
          ...(onTaskOrigin(id, page.url) && {
            rows: readFriendlyTable(page.nodes),
          }),
        };
      }
      if (!onTaskOrigin(id, url)) {
        return pending('The original puzzle page is unavailable.');
      }
      const page = await observePage(request, tabId);
      return {
        kind: id,
        level: onTaskOrigin(id, page.url) ? nealLevel(page.nodes) : null,
      };
    }
    const signals =
      rules.mode === 'once'
        ? (rules.steps ?? []).flatMap((step) =>
            'waitFor' in step && !step.optional
              ? [waitCondition(step.waitFor)]
              : [],
          )
        : [];
    const remaining = () => deadline - now();
    let nextSignal = 0;
    for (;;) {
      const { tabs } = await call('tab_list');
      if (
        !Array.isArray(tabs) ||
        tabs.some(
          (tab) =>
            !tab ||
            typeof tab.tabId !== 'string' ||
            typeof tab.url !== 'string',
        )
      ) {
        return pending('The browser returned an invalid tab list.');
      }
      const matches = tabs.filter(({ url }) => samePage(rules.url, url));
      if (matches.length !== 1) {
        return pending(
          matches.length
            ? 'Multiple tabs match the target URL.'
            : 'No tab matches the target URL.',
        );
      }
      const { tabId } = matches[0]!;
      if (!uuid.test(tabId) || tabId !== targetTabId) {
        return pending('The original target tab is unavailable.');
      }
      const { url, nodes } = await observePage(request, tabId);
      if (humanChallenge(nodes)) {
        return pending('Human authentication is unconfirmed.');
      }
      if (!samePage(rules.url, url)) {
        return pending('Unexpected final URL.');
      }
      const condition = signals[nextSignal];
      if (condition && remaining() > 0) {
        const { found, reason } = await call('tab_wait', {
          tabId,
          ...condition,
          timeout: Math.max(
            0,
            Math.min(intervalMs, Math.floor(remaining() - 250)),
          ),
        });
        if (
          typeof found !== 'boolean' ||
          reason === 'paused' ||
          reason === 'releasing'
        ) {
          return pending('The readiness wait ended without confirmation.');
        }
        if (found) {
          nextSignal++;
        } else {
          await sleep(Math.max(0, Math.min(250, remaining())));
        }
        continue;
      }
      const finalRead = remaining() <= 0;
      const reading = await readPage(call, tabId, rules);
      const { verdict, reason, score, tokenIssued, success, actionMatch } =
        assessReading(rules, reading);
      if (verdict !== 'INCONCLUSIVE' || rules.mode === 'once' || finalRead) {
        return {
          verdict,
          reason,
          ...(typeof score === 'number' && Number.isFinite(score) && { score }),
          ...(typeof tokenIssued === 'boolean' && { tokenIssued }),
          ...(success !== undefined && { success }),
          ...(actionMatch !== undefined && { actionMatch }),
        };
      }
      await sleep(Math.max(0, Math.min(intervalMs, remaining())));
    }
  } finally {
    await releaseControl(client, 2_000).catch(() => {
      throw new LifecycleFailure('phase_control_unverified', {
        phaseEvidenceReleased: false,
      });
    });
  }
}
