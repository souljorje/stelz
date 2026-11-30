import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  capability,
  countInterventions,
  countRetries,
  fixtureControlSeen,
  isScopedStelzCall,
  outcome,
  summarize,
  usageOf,
} from '../benchmark/evidence.ts';
import { startFixture } from '../benchmark/fixture.ts';
import {
  account,
  downloadName,
  longText,
  section,
  taskCatalog,
  uploadBytes,
  uploadName,
  workflowIds,
} from '../benchmark/workflows.ts';

function visit(site: ReturnType<typeof startFixture>, path = '') {
  return fetch(new URL(path, site.url), { redirect: 'manual' });
}

function post(
  site: ReturnType<typeof startFixture>,
  path: string,
  data: Record<string, string> | FormData,
  headers?: HeadersInit,
) {
  return fetch(new URL(path, site.url), {
    method: 'POST',
    body: data instanceof FormData ? data : new URLSearchParams(data),
    headers,
    redirect: 'manual',
  });
}

test('session fixture requires one login, a saved checkpoint and the same cookie after restart', async () => {
  const site = startFixture('session-restart');
  try {
    await visit(site);
    const login = await post(site, 'login', account);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    expect(login.status).toBe(303);
    await post(site, 'save', {}, { cookie });
    await fetch(site.url + 'checkpoint', { headers: { cookie } });
    expect(site.checks().sameSessionAfterRestart).toBe(false);
    site.afterRestart();
    expect((await visit(site, 'checkpoint')).status).toBe(401);
    expect(site.checks().sameSessionAfterRestart).toBe(false);
    expect(
      (await fetch(site.url + 'checkpoint', { headers: { cookie } })).status,
    ).toBe(200);
    expect(Object.values(site.checks()).every(Boolean)).toBe(true);
    await post(site, 'login', account);
    expect(site.checks().sameSessionAfterRestart).toBe(false);
  } finally {
    site.stop();
  }
});

test('form fixture checks all three steps and the exact multiline report', async () => {
  const site = startFixture('long-form');
  try {
    await visit(site);
    await post(site, '', { report: longText });
    await post(site, '', { section });
    await post(site, '', { confirm: 'yes' });
    await post(site, '', { report: longText + ' ' });
    expect(site.checks()).toEqual({
      visited: true,
      orderedSteps: false,
      formTextExact: false,
    });
    await post(site, '', { report: longText.replaceAll('\n', '\r\n') });
    expect(site.checks()).toEqual({
      visited: true,
      orderedSteps: false,
      formTextExact: true,
    });
    await post(site, '', { confirm: 'yes' });
    expect(site.checks()).toEqual({
      visited: true,
      orderedSteps: true,
      formTextExact: true,
    });
  } finally {
    site.stop();
  }
});

test('tab fixture requires the delayed action and both document identities', async () => {
  const site = startFixture('dynamic-tabs');
  const document = async (path = '') => {
    const html = await (await visit(site, path)).text();
    return /const doc = "([a-f0-9-]+)";/.exec(html)![1]!;
  };
  try {
    const first = await document();
    const second = await document('second');
    expect(first).not.toBe(second);
    expect((await post(site, 'delayed', { document: first })).status).toBe(409);
    expect(
      (await post(site, 'second', { document: second, peer: first })).status,
    ).toBe(409);
    await Bun.sleep(1200);
    await post(site, 'delayed', { document: first });
    expect(
      (await post(site, 'second', { document: second, peer: second })).status,
    ).toBe(409);
    await post(site, 'second', { document: second, peer: first });
    expect((await post(site, 'finish', { document: second })).status).toBe(409);
    await post(site, 'finish', { document: first });
    expect(Object.values(site.checks()).every(Boolean)).toBe(true);
  } finally {
    site.stop();
  }
});

test('upload fixture requires the exact filename and binary bytes', async () => {
  const site = startFixture('upload');
  const send = (bytes: Uint8Array<ArrayBuffer>, fileName: string) => {
    const data = new FormData();
    data.set('sample', new File([bytes], fileName));
    return post(site, '', data);
  };
  try {
    await visit(site);
    await send(new Uint8Array(uploadBytes), 'wrong.bin');
    await send(new Uint8Array([1, 2]), uploadName);
    expect(site.checks().uploadExact).toBe(false);
    await send(new Uint8Array(uploadBytes), uploadName);
    expect(site.checks().uploadExact).toBe(true);
  } finally {
    site.stop();
  }
});

test('download fixture accepts only the fresh attachment value', async () => {
  const first = startFixture('download'),
    second = startFixture('download');
  try {
    const html = await (await visit(first)).text();
    const attachment = await visit(first, 'attachment');
    expect(attachment.headers.get('content-disposition')).toBe(
      `attachment; filename="${downloadName}"`,
    );
    const value = (await attachment.text()).trim();
    const otherValue = (
      await (await visit(second, 'attachment')).text()
    ).trim();
    expect(otherValue).not.toBe(value);
    expect(html).not.toContain(value);
    await post(first, '', { value: otherValue });
    expect(first.checks().attachmentMatched).toBe(false);
    await post(first, '', { value });
    expect(first.checks().attachmentMatched).toBe(true);
  } finally {
    first.stop();
    second.stop();
  }
});

test('shortcut fixture requires the specified key and modifiers', async () => {
  const site = startFixture('shortcut');
  try {
    await visit(site);
    const key = {
      key: 'y',
      ctrl: 'true',
      shift: 'true',
      alt: 'false',
      meta: 'false',
    };
    await post(site, 'shortcut', { ...key, shift: 'false' });
    await post(site, 'shortcut', { ...key, alt: 'true' });
    expect(site.checks().shortcutMatched).toBe(false);
    await post(site, 'shortcut', key);
    expect(site.checks().shortcutMatched).toBe(true);
  } finally {
    site.stop();
  }
});

test('context-menu fixture verifies the selected action after the right click', async () => {
  const site = startFixture('context-menu');
  try {
    await visit(site);
    await post(site, 'menu', { button: '0' });
    await post(site, 'approve', { action: 'approve' });
    expect(site.checks()).toEqual({
      visited: true,
      menuOpened: false,
      menuAction: false,
    });
    await post(site, 'menu', { button: '2' });
    await post(site, 'approve', { action: 'other' });
    expect(site.checks()).toEqual({
      visited: true,
      menuOpened: true,
      menuAction: false,
    });
    await post(site, 'approve', { action: 'approve' });
    expect(site.checks().menuAction).toBe(true);
  } finally {
    site.stop();
  }
});

test('usage needs a native report and counts cache and reasoning once', () => {
  const native = {
    model: null,
    tokens_input: 100,
    tokens_output: 20,
    tokens_reasoning: 7,
    tokens_cache_read: 50,
    tokens_cache_write: 0,
    cost: 0.25,
  };
  expect(usageOf(native, false, 'metered').totalTokens).toBeNull();
  expect(usageOf(native, true, 'opencode-go')).toEqual({
    inputTokens: 100,
    outputTokens: 20,
    reasoningTokens: 7,
    cacheReadTokens: 50,
    cacheWriteTokens: 0,
    totalTokens: 177,
    costUsd: null,
  });
  expect(usageOf(native, true, 'metered').costUsd).toBe(0.25);
});

test('retry counts require a failed call with the same arguments', () => {
  const tool = 'stelz.tab_click';
  expect(countRetries([])).toBeNull();
  expect(
    countRetries([
      { tool, status: 'error', input: { target: 'save' } },
      { tool, status: 'completed' },
    ]),
  ).toBeNull();
  expect(
    countRetries([{ tool: 'stelz.profile_list', status: 'completed' }]),
  ).toBeNull();
  expect(
    countRetries([
      { tool, status: 'failed' },
      { tool, status: 'completed', input: { target: 'save' } },
    ]),
  ).toBeNull();
  expect(
    countRetries([{ tool, status: 'completed', input: { target: 'save' } }]),
  ).toBe(0);
  expect(
    countRetries([
      { tool, status: 'completed', input: { target: 'save' } },
      { tool, status: 'error', input: { target: 'save', tabId: '1' } },
      { tool: 'stelz.profile_list', status: 'completed' },
      { tool, status: 'completed', input: { tabId: '2', target: 'save' } },
      { tool, status: 'completed', input: { tabId: '1', target: 'save' } },
      { tool, status: 'completed', input: { tabId: '1', target: 'save' } },
    ]),
  ).toBe(1);
});

test('capability probe requires a snapshot of the fixture control from the designated profile', () => {
  const url = 'http://127.0.0.1:34000/';
  const profileId = 'bench-test';
  const receipt = {
    tool: 'stelz.tab_snapshot',
    status: 'completed',
    input: { profileId },
  };
  const textResult = (text: unknown) =>
    JSON.stringify([{ type: 'text', text }]);
  const snapshot = (pageUrl: string, line: string) =>
    textResult(JSON.stringify({ url: pageUrl }) + '\n' + line);
  const control = '- button "Menu target" [e1]';
  const seen = (content: string, calls = [receipt]) =>
    fixtureControlSeen('context-menu', url, profileId, calls, content);
  expect(seen(snapshot('about:blank', control))).toBe(false);
  expect(seen(snapshot(url, '- heading "Custom context menu"'))).toBe(false);
  expect(seen(snapshot(url, control), [{ ...receipt, status: 'error' }])).toBe(
    false,
  );
  expect(
    seen(snapshot(url, control), [
      { ...receipt, input: { profileId: 'other-profile' } },
    ]),
  ).toBe(false);
  expect(seen(snapshot(url, control), [receipt, receipt])).toBe(false);
  expect(seen(textResult(42))).toBe(false);
  expect(seen(textResult('bad header\n' + control))).toBe(false);
  expect(seen(textResult(JSON.stringify({ url, snapshot: control })))).toBe(
    false,
  );
  expect(seen(snapshot(url, control))).toBe(true);
});

test('unsupported needs a missing action, a fixture probe and incomplete checks', () => {
  const available = capability('context-menu', [
    { name: 'tab_click', inputSchema: {} },
  ]);
  expect(available).toBe(false);
  const incomplete = { visited: true, menuAction: false };
  expect(
    outcome(null, incomplete, { available, inspected: false }, 0).reason,
  ).toBe('fixture_incomplete');
  expect(
    outcome(null, incomplete, { available, inspected: true }, 0).reason,
  ).toBe('unsupported_capability');
  expect(
    outcome('timeout', incomplete, { available, inspected: true }, 0).reason,
  ).toBe('timeout');
});

test('completed fixture checks determine the outcome even when execution evidence is missing', () => {
  const complete = { visited: true, menuAction: true };
  const probe = { available: false, inspected: true };
  expect(outcome(null, complete, probe, 0).outcome).toBe('auto');
  expect(outcome(null, complete, probe, 1).outcome).toBe('human-assisted');
  expect(outcome(null, complete, probe, null)).toEqual({
    outcome: 'auto',
    reason: null,
  });
  expect(outcome('out_of_scope_tool', complete, probe, 1)).toEqual({
    outcome: 'human-assisted',
    reason: null,
  });
});

test('navigation must use an explicit fixture URL without a search macro', () => {
  const profileId = 'bench-test';
  const origin = 'http://127.0.0.1:34000';
  const macro = { macro: '@google_search', query: 'sample' };
  const inScope = (input: Record<string, unknown>) =>
    isScopedStelzCall(
      { tool: 'stelz.tab_navigate', status: 'completed', input },
      profileId,
      origin,
    );
  expect(inScope({ profileId, url: origin + '/page' })).toBe(true);
  expect(inScope({ profileId, url: 'https://example.com' })).toBe(false);
  expect(inScope({ profileId, ...macro })).toBe(false);
  expect(inScope({ profileId, url: origin + '/page', ...macro })).toBe(false);
});

test('interventions count resolved approval decisions and user answers', () => {
  const approval = {
    status: 'resolved',
    resolution: { decision: 'allow_once' },
  };
  const answer = { status: 'resolved', resolution: { kind: 'user_answer' } };
  const pending = { ...approval, status: 'pending' };
  expect(countInterventions([])).toBe(0);
  expect(countInterventions([pending])).toBeNull();
  expect(countInterventions([approval])).toBe(1);
  expect(countInterventions([pending, approval, answer])).toBe(2);
});

test('batch ranks completion rates and available comparable observations', () => {
  const noUsage = usageOf(null, false, '');
  const summary = summarize([
    {
      workflow: 'upload',
      outcome: 'incomplete',
      comparableUsage: true,
      rankingExclusions: [],
      metrics: { ...noUsage, totalTokens: 200 },
    },
    {
      workflow: 'shortcut',
      outcome: 'incomplete',
      comparableUsage: false,
      rankingExclusions: [],
      metrics: { ...noUsage, totalTokens: 1000 },
    },
    {
      workflow: 'shortcut',
      outcome: 'auto',
      comparableUsage: true,
      rankingExclusions: [],
      metrics: { ...noUsage, totalTokens: 100 },
    },
  ]);
  expect(summary.complete).toBe(1);
  expect(summary.incomplete).toBe(2);
  expect(summary.leastReliable).toEqual(['upload']);
  expect(summary.mostExpensive).toEqual({
    basis: 'tokens',
    mean: 200,
    workflows: ['upload'],
  });
  expect(summary.workflows[1]?.tokens.unavailable).toBe(1);
});

test('rankings omit excluded attempts and retain their outcomes in the totals', () => {
  const usage = usageOf(null, false, '');
  const excluded = [
    {
      workflow: 'shortcut',
      outcome: 'incomplete',
      comparableUsage: true,
      rankingExclusions: ['out_of_scope_tool'],
      metrics: { ...usage, totalTokens: 1000, costUsd: 100 },
    },
    {
      workflow: 'download',
      outcome: 'auto',
      comparableUsage: true,
      rankingExclusions: ['local_mcp_call_unverified'],
      metrics: { ...usage, totalTokens: 2000, costUsd: 200 },
    },
  ] satisfies Parameters<typeof summarize>[0];
  const eligible = [
    {
      workflow: 'shortcut',
      outcome: 'auto',
      comparableUsage: true,
      rankingExclusions: [],
      metrics: { ...usage, totalTokens: 100, costUsd: 1 },
    },
    {
      workflow: 'long-form',
      outcome: 'incomplete',
      comparableUsage: true,
      rankingExclusions: [],
      metrics: { ...usage, totalTokens: 50, costUsd: 2 },
    },
  ] satisfies Parameters<typeof summarize>[0];
  const mixed = summarize([...excluded, ...eligible]);
  expect(mixed).toMatchObject({
    attempted: 4,
    excluded: 2,
    complete: 2,
    incomplete: 2,
    leastReliable: ['long-form'],
    mostExpensive: { basis: 'costUsd', mean: 2, workflows: ['long-form'] },
  });
  expect(mixed.workflows[0]).toMatchObject({
    workflow: 'shortcut',
    attempted: 2,
    excluded: 1,
    completionRate: 1,
    tokens: { observations: 1, unavailable: 0, mean: 100 },
  });
  expect(mixed.workflows[1]).toMatchObject({
    completionRate: null,
    tokens: { observations: 0, unavailable: 0, mean: null },
  });
  expect(summarize(excluded)).toMatchObject({
    attempted: 2,
    excluded: 2,
    leastReliable: [],
    mostExpensive: null,
  });
});

test('task catalog exposes stable IDs, standalone prompts and both restart phases', () => {
  const input = {
    url: 'http://127.0.0.1:35000/',
    workspace: '/tmp/test-work',
    uploadPath: '/tmp/sample.bin',
  };
  expect(workflowIds).toEqual([
    'session-restart',
    'long-form',
    'dynamic-tabs',
    'upload',
    'download',
    'shortcut',
    'context-menu',
  ]);
  for (const task of Object.values(taskCatalog)) {
    expect(task.prompt(input)).toContain(input.url);
    expect(task.successCheck.length).toBeGreaterThan(0);
    expect(task.prompt(input) + task.successCheck).not.toMatch(
      /Stelz|OpenCode|\bBB\b|MCP/,
    );
  }
  expect(taskCatalog.upload.prompt(input)).toContain(input.uploadPath);
  expect(taskCatalog.download.prompt(input)).toContain(input.workspace);
  expect(taskCatalog['session-restart'].prompt(input, 1)).toContain(
    'Save session checkpoint',
  );
  expect(taskCatalog['session-restart'].prompt(input, 2)).toContain(
    input.url + 'checkpoint',
  );
  expect(taskCatalog['session-restart'].prompt(input, 2)).not.toContain(
    account.password,
  );
});

async function runFakeBenchmark(mode: string) {
  const temp = mkdtempSync(join(tmpdir(), 'stelz-test-benchmark-'));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        join(import.meta.dir, '../helpers/benchmark-runner.ts'),
        mode,
      ],
      {
        env: { ...process.env, TMPDIR: temp },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 8000,
        killSignal: 'SIGKILL',
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const path = stdout.trim().split('\n').at(-1);
    if (exit !== 1 || !path?.endsWith('/summary.json')) {
      throw Error(`Fake benchmark exited ${exit}. ${stdout}\n${stderr}`);
    }
    const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
    const summary = read(path);
    const records = summary.attempts.map(
      ({ json, markdown }: { json: string; markdown: string }) => {
        const jsonPath = join(dirname(path), json);
        const markdownPath = join(dirname(path), markdown);
        const raw = readFileSync(jsonPath, 'utf8');
        expect(raw).not.toContain('private-test-handle');
        expect(raw).not.toContain('private-test-executable');
        expect(readFileSync(markdownPath, 'utf8')).not.toContain(
          'private-test-handle',
        );
        for (const report of [path, jsonPath, markdownPath]) {
          expect(statSync(report).mode & 0o777).toBe(0o600);
        }
        return JSON.parse(raw);
      },
    );
    return {
      summary,
      records,
      operations: read(join(temp, 'operations.json')),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

test.each([
  ['failed-first', 'agent_turn', 0, ['out_of_scope_tool']],
  ['failed-second', 'second_turn', 1, []],
])(
  'a BB failure during %s overrides a complete fixture',
  async (mode, stage, completed, rankingExclusions) => {
    const { records, operations } = await runFakeBenchmark(mode);
    expect(records[0]).toMatchObject({
      outcome: 'incomplete',
      reason: 'bb_turn_failed',
      stage,
      rankingExclusions,
      comparableUsage: false,
      environment: {
        gitCommit: 'fake-commit',
        stelzVersion: 'test-stelz-version',
        browserBuild: {
          version: 'test-browser-version',
          build: 'test-build',
          release: 'test-release',
          executableSha256: 'a'.repeat(64),
        },
      },
      metrics: { totalTokens: 20, toolCalls: 1, retries: 1 },
      evidence: { finishedTurns: completed },
      cleanup: {
        threadStopped: true,
        browserStopped: true,
        threadArchived: true,
      },
    });
    expect(Object.values(records[0].checks).every(Boolean)).toBe(true);
    if (mode === 'failed-second') {
      expect(records[0].lifecycle).toMatchObject({
        phaseBeforeRestart: 'ready',
        stoppedBetweenTurns: true,
        newBrowserInstance: true,
        phaseAfterRestart: 'ready',
      });
      expect(operations).toEqual([
        'browser-status:1',
        'browser-stop:1',
        'stop:thr_test1',
        'browser-stop:1',
        'archive:thr_test1',
      ]);
    }
  },
);

test.each(['SIGINT', 'SIGTERM'])(
  '%s stops the owned attempt and records a partial batch',
  async (signal) => {
    const { summary, records, operations } = await runFakeBenchmark(signal);
    const reason = `interrupted_${signal.toLowerCase()}`;
    expect(summary).toMatchObject({
      aborted: true,
      interruption: reason,
      plannedAttempts: 3,
      attempted: 2,
      complete: 1,
      incomplete: 1,
    });
    expect(records[0]).toMatchObject({
      outcome: 'auto',
      rankingExclusions: [],
    });
    expect(records[1]).toMatchObject({
      outcome: 'incomplete',
      reason,
      rankingExclusions: ['local_mcp_call_unverified'],
      evidence: { threadId: 'thr_test2' },
      cleanup: {
        threadStopped: true,
        browserStopped: true,
        threadArchived: true,
        workspaceRemoved: true,
      },
    });
    expect(operations).toEqual([
      'browser-stop:1',
      'archive:thr_test1',
      'stop:thr_test2',
      'browser-stop:2',
      'archive:thr_test2',
    ]);
  },
);

test('SIGTERM interrupts cold-cache preparation and records the partial batch', async () => {
  const { summary, records, operations } = await runFakeBenchmark('cold-cache');
  expect(summary).toMatchObject({
    aborted: true,
    interruption: 'interrupted_sigterm',
    plannedAttempts: 3,
    attempted: 1,
    incomplete: 1,
  });
  expect(records[0]).toMatchObject({
    outcome: 'incomplete',
    reason: 'interrupted_sigterm',
    stage: 'setup',
    environment: { stelzVersion: null, browserBuild: null },
    evidence: { threadId: null },
    cleanup: { browserStopped: null, workspaceRemoved: true },
  });
  expect(operations).toEqual(['cache-started', 'cache-aborted:true']);
});
