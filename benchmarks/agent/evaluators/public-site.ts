import { setTimeout as delay } from 'node:timers/promises';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { LifecycleFailure } from '#benchmarks/agent/runners/contracts.ts';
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
import { routeProfileTools } from '#tests/helpers/mcp-client.ts';

export type PublicVerdict = Pick<
  Assessment,
  'verdict' | 'reason' | 'score' | 'tokenIssued'
>;

export const publicReadMarginMs = 5_000;
const intervalMs = 1_000;

export async function evaluatePublicPage({
  client,
  profileId,
  instanceId,
  rules,
  deadline,
  end,
  signal,
  now = () => performance.now(),
  sleep = (ms: number) => delay(ms, undefined, { signal }),
}: {
  client: Client;
  profileId: string;
  instanceId: string;
  rules: Rules;
  deadline: number;
  end: number;
  signal: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<PublicVerdict> {
  routeProfileTools(client, profileId);
  const send = async (
    name: string,
    args: Record<string, unknown>,
    timeout: number,
    signal?: AbortSignal,
  ) =>
    (await client.callTool({ name, arguments: args }, undefined, {
      timeout,
      signal,
    })) as ToolReply;
  const request = (name: string, args: Record<string, unknown> = {}) => {
    signal.throwIfAborted();
    const remaining = Math.ceil(end - now());
    if (remaining <= 0) {
      throw Error('The public read budget expired.');
    }
    return send(name, args, remaining, signal);
  };
  const status = textResult(await request('profile_acquire'));
  const call = async (name: string, args?: Record<string, unknown>) =>
    textResult(await request(name, args));
  async function release() {
    try {
      if (
        textResult(await send('profile_release', {}, 2_000)).released === true
      ) {
        return;
      }
    } catch {
      // The release may have reached the service without an acknowledgement.
    }
    throw new LifecycleFailure('phase_control_unverified', {
      phaseEvidenceReleased: false,
    });
  }

  try {
    if (status.phase !== 'ready' || status.instanceId !== instanceId) {
      return pending('The original browser is unavailable.');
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
    let observedTab: string | undefined;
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
      if (!uuid.test(tabId) || (observedTab && observedTab !== tabId)) {
        return pending('The original target tab is unavailable.');
      }
      observedTab = tabId;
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
      const { verdict, reason, score, tokenIssued } = assessReading(
        rules,
        reading,
      );
      if (verdict !== 'INCONCLUSIVE' || rules.mode === 'once' || finalRead) {
        return {
          verdict,
          reason,
          ...(typeof score === 'number' && Number.isFinite(score) && { score }),
          ...(typeof tokenIssued === 'boolean' && { tokenIssued }),
        };
      }
      await sleep(Math.max(0, Math.min(intervalMs, remaining())));
    }
  } finally {
    await release();
  }
}
