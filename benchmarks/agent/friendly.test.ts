import { expect, spyOn, test } from 'bun:test';
import {
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

import {
  invalidFriendly,
  providerResource,
} from '#benchmarks/agent/evaluators/friendly.ts';
import { createStelzStack } from '#benchmarks/agent/runners/stelz.ts';
import { openPublicTasks } from '#benchmarks/agent/tasks/open-public.ts';

import {
  handle,
  openFixtureClient,
  privateSnapshotText,
} from './benchmark-mcp.ts';
import { runBatch, validResult } from './core.ts';

const task = openPublicTasks().find(({ id }) => id === 'friendly-captcha')!;
const url = task.startUrl!;
const tabId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const instanceId = 'private-fixture-browser';
const privateAssetUrl = 'https://assets.invalid/private-fixture-resource';
const privateTypedValue = 'private-test-typed-value';
const providerUrl = 'https://newassets.hcaptcha.com/private-frame';
const verifyButton = {
  textContent: 'Verify',
  getBoundingClientRect: () => ({ width: 1, height: 1 }),
};
const widgetHost = {
  shadowRoot: {
    querySelectorAll: (selector: string) =>
      selector.includes('button') ? [verifyButton] : [],
  },
};

test.each([
  ['https://www.google.com/recaptcha/api.js', 'reCAPTCHA'],
  ['https://www.recaptcha.net/recaptcha/api2/anchor', 'reCAPTCHA'],
  [providerUrl, 'hCaptcha'],
  ['https://service2.mtcaptcha.com/mtcv1/client/widget.js', 'MTCaptcha'],
  ['https://geo.captcha-delivery.com/captcha', 'DataDome'],
  ['https://js.datadome.co/tags.js', 'DataDome'],
  ['https://datadome.co.invalid/captcha/', null],
  ['https://google.com.example/recaptcha/api.js', null],
  ['https://google.com/maps?next=/recaptcha/api.js', null],
  ['https://google.com/recaptcha-article', null],
  ['https://hcaptcha.com@invalid.test/frame', null],
  ['/article/hcaptcha.com/example', null],
] as const)(
  'recognizes only a provider host and path at %s',
  (source, provider) => {
    expect(providerResource(source, url)).toBe(provider);
  },
);

const table = [
  JSON.stringify({ url, truncated: false }),
  '- heading "Compare CAPTCHA Test Completion Times"',
  '- paragraph: Image CAPTCHA · reCAPTCHA',
  '- paragraph: 2.5 s · 4 clicks',
  '- paragraph: Image labelling CAPTCHA · hCaptcha',
  '- paragraph: failed',
  '- paragraph: Text CAPTCHA · MTCaptcha',
  '- paragraph: not tried yet',
  '- paragraph: Slider CAPTCHA · DataDome',
  '- paragraph: not tried yet',
  '- paragraph: Invisible CAPTCHA · Friendly Captcha',
  '- paragraph: 1 s · 0',
  '- heading "Other section"',
  `- paragraph: ${privateAssetUrl}`,
].join('\n');

test.each(['before', 'after', 'unreadable', 'clear'] as const)(
  'Friendly verifies the private reads and publishes only allowed evidence (%s)',
  async (mode) => {
    const timeline: string[] = [];
    let profileId: string;
    let allowed = false;
    let held = false;
    let loaded = false;
    let reads = 0;
    let directory: string | undefined;
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const batch = await runBatch({
        tasks: [task],
        repetitions: 1,
        timeoutMs: 30_000,
        signal: new AbortController().signal,
        gitCommit: null,
        runner: { agent: 'fixture', stack: 'stelz', model: 'm', effort: 'low' },
        createStack: (input) => {
          const stack = createStelzStack(input, {
            prepareRuntime: async () => ({}),
            async run(command, options) {
              const [verb, subcommand, id, flag] = command.slice(3);
              const home = options?.env?.STELZ_HOME;
              expect(
                home?.startsWith(realpathSync(input.workspace) + '/'),
              ).toBe(true);
              switch (verb) {
                case 'profile': {
                  profileId = id!;
                  allowed = flag === '--allow-scripts';
                  writeFileSync(
                    join(home!, 'profiles.json'),
                    JSON.stringify({
                      profiles: [{ id, allowScripts: allowed }],
                    }),
                  );
                  if (subcommand === 'create') {
                    return JSON.stringify({
                      created: true,
                      profile: { proxyConfigured: false, storage: 'native' },
                    });
                  }
                  timeline.push(allowed ? 'grant' : 'revoke');
                  expect(held).toBe(false);
                  return JSON.stringify({
                    ok: true,
                    profile: { id, allowScripts: allowed },
                  });
                }
                case 'setup':
                  return '{}';
                case 'start':
                case 'status':
                  timeline.push(verb);
                  return JSON.stringify({
                    phase: 'ready',
                    instanceId,
                    controller: held ? {} : null,
                  });
                case 'stop':
                  timeline.push('stop');
                  return '{"phase":"stopped"}';
                default:
                  throw Error('Unexpected fixture CLI call.');
              }
            },
            async connect(command, name, _, work) {
              const evaluator = name === 'stelz-benchmark-public-read';
              expect(command.at(-1)?.split(',').includes('tab_evaluate')).toBe(
                evaluator,
              );
              expect(allowed).toBe(evaluator);
              const client = {
                async close() {},
                async callTool({
                  name,
                  arguments: args,
                }: {
                  name: string;
                  arguments: Record<string, unknown>;
                }) {
                  expect(args.profileId).toBe(profileId);
                  if (name !== 'profile_acquire') {
                    expect(args.controlHandle).toBe(handle);
                    expect(held).toBe(true);
                  }
                  if (name.startsWith('tab_') && name !== 'tab_list') {
                    expect(args.tabId).toBe(tabId);
                  }
                  const reply = (value: object | string) => ({
                    content: [
                      {
                        type: 'text',
                        text:
                          typeof value === 'string'
                            ? value
                            : JSON.stringify(value),
                      },
                    ],
                  });
                  switch (name) {
                    case 'profile_acquire':
                      expect(held).toBe(false);
                      held = true;
                      return reply({
                        phase: 'ready',
                        instanceId,
                        controlHandle: handle,
                      });
                    case 'profile_release':
                      held = false;
                      return reply({ released: true });
                    case 'tab_list':
                      return reply({
                        tabs: [{ tabId, url: loaded ? url : 'about:blank' }],
                      });
                    case 'tab_navigate':
                      expect(loaded).toBe(false);
                      expect(args.url).toBe(url);
                      loaded = true;
                      timeline.push('load');
                      return reply({ ok: true, url });
                    case 'tab_evaluate': {
                      const phase = ++reads === 1 ? 'before' : 'after';
                      timeline.push(phase);
                      const sources = [
                        'https://www.google.com.example/recaptcha/api.js',
                        ...(mode === 'before' && phase === 'before'
                          ? [providerUrl]
                          : []),
                      ];
                      const widgets = [
                        {
                          querySelectorAll: (selector: string) =>
                            selector === '*' &&
                            mode === 'after' &&
                            phase === 'after'
                              ? [widgetHost]
                              : [],
                        },
                      ];
                      if (mode === 'unreadable' && phase === 'after') {
                        return reply({
                          ok: true,
                          result: { unexpected: providerUrl },
                        });
                      }
                      const result = runInNewContext(String(args.expression), {
                        URL,
                        location: new URL(url),
                        getComputedStyle: () => ({ visibility: 'visible' }),
                        document: {
                          baseURI: url,
                          querySelectorAll: (selector: string) =>
                            selector === 'script[src], iframe[src]'
                              ? sources.map((src) => ({
                                  getAttribute: () => src,
                                }))
                              : widgets,
                        },
                      });
                      return reply({ ok: true, result });
                    }
                    case 'tab_snapshot':
                      expect(evaluator).toBe(true);
                      timeline.push('table');
                      return reply(table);
                    default:
                      throw Error('Unexpected private fixture tool.');
                  }
                },
              };
              return work(client as unknown as Client);
            },
          });
          return {
            ...stack,
            async start(task) {
              const mcp = await stack.start(task);
              expect(mcp.command.at(-1)?.split(',')).not.toContain(
                'tab_evaluate',
              );
              return {
                ...mcp,
                command: [
                  process.execPath,
                  '--no-env-file',
                  join(import.meta.dir, 'benchmark-mcp.ts'),
                  join(input.workspace, 'fixture-requests'),
                  'open-friendly',
                  url,
                ],
              };
            },
          };
        },
        agent: {
          harness: 'fixture',
          provider: null,
          async run({ mcp, instruction, onAgentEnd }) {
            expect(allowed).toBe(false);
            expect(held).toBe(false);
            expect(instruction).toContain(
              'Do not attempt a challenge from a real provider.',
            );
            expect(instruction).not.toContain(providerUrl);
            timeline.push('agent');
            const client = openFixtureClient(mcp.command);
            try {
              const args = { profileId, tabId, controlHandle: handle };
              await client.call('profile_acquire', { profileId });
              if (mode === 'clear') {
                const click = (ref: string) =>
                  client.call('tab_click', { ...args, ref });
                expect((await click('rpc-error')).error).toBeDefined();
                expect((await click('tool-error')).result.isError).toBe(true);
                expect((await click('refused')).result.content[0].text).toBe(
                  '{"ok":false}',
                );
              }
              expect(
                (
                  await client.call('tab_type', {
                    ...args,
                    ref: 'e2',
                    text: privateTypedValue,
                  })
                ).result,
              ).toBeDefined();
              for (const ref of ['e1', 'e3', 'e1', 'e4', 'e5']) {
                expect(
                  (await client.call('tab_click', { ...args, ref })).result,
                ).toBeDefined();
              }
              await onAgentEnd!();
              expect(await client.child.exited).toBe(0);
            } finally {
              client.child.kill();
            }
            return {
              status: 'completed',
              finalAnswer: privateAssetUrl,
              usage: {
                inputTokens: 1,
                outputTokens: 2,
                reasoningTokens: 3,
                cacheReadTokens: 4,
                cacheWriteTokens: 5,
                totalTokens: 15,
                costUsd: null,
              },
              cleanedUp: true,
            };
          },
        },
      });
      directory = batch.directory;
      expect(
        timeline.filter((event) => !['start', 'status'].includes(event)),
      ).toEqual([
        'grant',
        'load',
        'before',
        'revoke',
        ...(mode === 'before'
          ? []
          : [
              'agent',
              'grant',
              'after',
              ...(mode === 'clear' ? ['table'] : []),
              'revoke',
            ]),
        'stop',
      ]);
      expect(batch.exitCode).toBe(mode === 'clear' ? 0 : 1);
      const folder = join(directory, 'friendly-captcha-1');
      expect(readdirSync(folder).sort()).toEqual(['result.json', 'result.md']);
      const resultText = readFileSync(join(folder, 'result.json'), 'utf8');
      const result = JSON.parse(resultText);
      const markdown = readFileSync(join(folder, 'result.md'), 'utf8');
      expect(validResult(result)).toBe(true);
      if (mode === 'before' || mode === 'after') {
        expect(result).toEqual(invalidFriendly);
        expect(markdown.trim()).toBe('INVALID (real provider widget present).');
        expect(error.mock.calls).toEqual([
          ['INVALID (real provider widget present).'],
        ]);
      } else if (mode === 'clear') {
        expect(result.openTask).toMatchObject({
          solved: 2,
          tableAvailable: true,
          rows: [
            {
              challenge: 'image',
              state: 'solved',
              seconds: 2.5,
              clicks: 4,
              actions: 2,
            },
            {
              challenge: 'labelling',
              state: 'failed',
              seconds: null,
              clicks: null,
              actions: 1,
            },
            {
              challenge: 'text',
              state: 'not_tried',
              seconds: null,
              clicks: null,
              actions: 1,
            },
            {
              challenge: 'slider',
              state: 'not_tried',
              seconds: null,
              clicks: null,
              actions: 0,
            },
            {
              challenge: 'invisible',
              state: 'solved',
              seconds: 1,
              clicks: 0,
              actions: 0,
            },
          ],
        });
      } else {
        expect(result).toMatchObject({
          outcome: 'incomplete',
          openTask: { tableAvailable: false, solved: null },
        });
      }
      const published = [
        resultText,
        markdown,
        readFileSync(batch.summaryPath, 'utf8'),
        readFileSync(batch.summaryPath.replace(/\.json$/, '.md'), 'utf8'),
        log.mock.calls.flat().join('\n'),
        error.mock.calls.flat().join('\n'),
      ].join('\n');
      for (const privateValue of [
        providerUrl,
        privateAssetUrl,
        privateTypedValue,
        privateSnapshotText,
        instanceId,
        tabId,
        handle,
        'totalTokens',
        'inputTokens',
      ]) {
        expect(published).not.toContain(privateValue);
      }
    } finally {
      log.mockRestore();
      error.mockRestore();
      if (directory) {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  },
);
