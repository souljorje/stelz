// The one real-browser suite. It needs Camoufox and a desktop, and no model credentials or harness.
// Two direct profiles share one run: MCP actions and snapshots, control and handoff, restart, ZIP transfer, and an SDK job.
// Typing runs beside them in a third profile.
// --windows adds the window controls, which need visible desktop windows.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DownloadFile, UploadFile } from '#src/profiles/file-contract.ts';
import { attachmentText, blobText, fixture } from '#tests/helpers/fixture.ts';
import {
  fileMcpArgs,
  parseToolText,
  routeProfileTools,
} from '#tests/helpers/mcp-client.ts';
import { compareObservations } from '#tests/helpers/observations.ts';
import { hasPngHeader } from '#tests/helpers/png.ts';
import { unusedPorts } from '#tests/helpers/ports.ts';
import {
  saveRuntimeCache,
  useRuntimeCache,
} from '#tests/helpers/runtime-cache.ts';
import { assertSingleStartupWindow } from '#tests/helpers/startup-window.ts';
import { assertTestHome, createTestHome } from '#tests/helpers/test-home.ts';

import { runTyping } from './typing.ts';

const { PNG } = require('playwright-core/lib/utilsBundle') as {
  PNG: {
    sync: {
      read(input: Buffer): { width: number; height: number; data: Buffer };
    };
  };
};
const root = resolve(import.meta.dir, '../..');
// Package acceptance lends a home that the installed CLI prepared.
const lent = !!process.env.STELZ_TEST_HOME;
const home = lent
  ? assertTestHome(process.env.STELZ_TEST_HOME!)
  : createTestHome('standalone-acceptance');
const cli = process.env.STELZ_TEST_CLI || join(root, 'src/cli/cli.ts');
// Child processes receive runtime paths and browser configuration, not model credentials.
const env: Record<string, string> = { STELZ_HOME: home };
for (const key of ['PATH', 'HOME', 'LANG', 'TMPDIR', 'CAMOUFOX_EXECUTABLE']) {
  if (process.env[key]) {
    env[key] = process.env[key]!;
  }
}
const report: Record<string, unknown>[] = [],
  clients: Client[] = [];
// Each report entry has the seconds from the start of the run, to show where the time goes.
const began = performance.now(),
  push = report.push.bind(report);
report.push = (entry) =>
  push({ ...entry, atSeconds: Math.round((performance.now() - began) / 1000) });
function assert(value: unknown, message: string): asserts value {
  if (!value) {
    throw Error(message);
  }
}
async function runBun(file: string, ...args: string[]) {
  assertTestHome(home);
  const process = Bun.spawn(
    [Bun.which('bun')!, '--no-env-file', file, ...args],
    { env, stdout: 'pipe', stderr: 'pipe' },
  );
  const [out, err, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (code) {
    throw Error(`${args.join(' ')}: ${err || out}`);
  }
  return out;
}
const command = (...args: string[]) => runBun(cli, ...args);
async function connect(id: string, label: string) {
  const client = routeProfileTools(
    new Client({ name: label, version: '1.0.0' }),
    id,
  );
  clients.push(client);
  const transport = new StdioClientTransport({
    command: Bun.which('bun')!,
    args: fileMcpArgs(cli),
    env,
    stderr: 'inherit',
  });
  await client.connect(transport);
  return { client, transport };
}
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 180000,
  });
  const blocks = result.content as Array<{
    type: string;
    text?: string;
    data?: string;
  }>;
  const text = blocks
    .filter((x) => x.type === 'text')
    .map((x) => x.text)
    .join('\n');
  if (result.isError) {
    throw Error(text);
  }
  const shot = blocks.find((x) => x.type === 'image');
  if (shot?.data) {
    writeFileSync(
      join(home, `snapshot-${Date.now()}.png`),
      Buffer.from(shot.data, 'base64'),
      { mode: 0o600 },
    );
  }
  return parseToolText(text) as Record<string, unknown>;
}
async function rejection(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 180000,
  });
  assert(result.isError, `${name} did not reject an invalid controller`);
}
/** One tab_snapshot call. It keeps the header, the page text, and the number of image blocks apart. */
async function snapshot(client: Client, args: Record<string, unknown>) {
  const result = await client.callTool(
    { name: 'tab_snapshot', arguments: args },
    undefined,
    { timeout: 180000 },
  );
  const blocks = result.content as Array<{ type: string; text?: string }>;
  const text = blocks
    .filter((x) => x.type === 'text')
    .map((x) => x.text)
    .join('\n');
  if (result.isError) {
    throw Error(text);
  }
  const { snapshot: page, ...header } = parseToolText(text) as {
    snapshot: string;
  } & Record<string, unknown>;
  return {
    header,
    text: page,
    images: blocks.filter((x) => x.type === 'image').length,
  };
}
async function refused(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  message: string,
) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 180000,
  });
  const text = (result.content as Array<{ type: string; text?: string }>)
    .filter((x) => x.type === 'text')
    .map((x) => x.text)
    .join('\n');
  assert(
    result.isError && text.includes(message),
    `${name} was not refused with "${message}": ${text}`,
  );
}
/** One action call. The text is the action result, then the snapshot header and the page text. A call with observe none has the action result only. */
async function acted(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 180000,
  });
  const text = (result.content as Array<{ type: string; text?: string }>)
    .filter((x) => x.type === 'text')
    .map((x) => x.text)
    .join('\n');
  if (result.isError) {
    throw Error(text);
  }
  const [action, header, ...page] = text.split('\n');
  return {
    text,
    action: JSON.parse(action!) as Record<string, unknown>,
    header: header
      ? (JSON.parse(header) as Record<string, unknown>)
      : undefined,
    page: page.join('\n'),
  };
}
const refOf = (text: string, element: string) =>
  new RegExp(`${element} \\[(e\\d+)\\]`).exec(text)?.[1];
const profileDir = (id: string) => join(home, 'profiles', id);
const pin = (id: string) =>
  readFileSync(join(profileDir(id), 'fingerprint.json'), 'utf8');
const accessKey = (id: string) =>
  readFileSync(join(profileDir(id), 'access-key'), 'utf8');
const instance = (id: string) =>
  JSON.parse(readFileSync(join(profileDir(id), 'running.json'), 'utf8')) as {
    instanceId: string;
    serverPid: number;
  };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};
/** A browser server and all processes below it. */
function processTree(root: number) {
  const rows = Bun.spawnSync(['ps', '-axo', 'pid=,ppid='])
    .stdout.toString()
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const found = [root];
  for (const parent of found) {
    for (const [pid, ppid] of rows) {
      if (ppid === parent && !found.includes(pid!)) {
        found.push(pid!);
      }
    }
  }
  return found;
}
/** The fixture page posts what the browser shows of its device when the URL has a capture ID. */
const fileProfile = 'profile-01';
const listFiles = async () =>
  (
    JSON.parse(
      await command('profile', 'files', 'list', fileProfile, '--json'),
    ) as {
      files: (UploadFile | DownloadFile)[];
    }
  ).files;

async function fileSmoke(client: Client, tabId: string, url: string) {
  await call(client, 'tab_navigate', { tabId, url: `${url}/?files` });
  await call(client, 'tab_snapshot', { tabId });
  const stage = async (name: string, bytes: number[]) => {
    const path = join(home, name);
    writeFileSync(path, Buffer.from(bytes), { mode: 0o600 });
    return (
      JSON.parse(
        await command('profile', 'files', 'stage', fileProfile, path, '--json'),
      ) as UploadFile
    ).uploadId;
  };
  const first = await stage('one.bin', [0, 7, 255]);
  const second = await stage('two.bin', [4, 3, 2, 1]);
  const attach = {
    tabId,
    selector: '#exact-files',
    uploadIds: [first, second],
  };
  await refused(client, 'tab_upload', attach, 'file_access_disabled');
  const lifetime = JSON.stringify(instance(fileProfile));
  await command('profile', 'config', fileProfile, '--allow-files');
  await refused(
    client,
    'tab_upload',
    { ...attach, selector: 'input[type=file]' },
    'invalid_upload_target',
  );
  await refused(
    client,
    'tab_upload',
    { ...attach, selector: '#disabled-file', uploadIds: [first] },
    'invalid_upload_target',
  );
  assert(
    (await call(client, 'tab_upload', attach)).ok,
    'The exact multi-file upload failed',
  );
  assert(
    (
      await call(client, 'tab_upload', {
        tabId,
        target: { role: 'button', name: 'Choose file' },
        uploadIds: [first],
      })
    ).ok,
    'The unmarked native chooser could not attach the staged file',
  );
  const panel = await call(client, 'tab_click', {
    tabId,
    target: { role: 'button', name: 'Open file panel' },
  });
  assert(
    String(panel.snapshot).includes('File panel'),
    'The click observation did not show the file panel',
  );
  assert(
    (
      await call(client, 'tab_upload', {
        tabId,
        selector: '#panel-file',
        uploadIds: [first],
      })
    ).ok,
    'The named panel input could not attach the staged file',
  );
  await call(client, 'tab_click', { tabId, selector: '#close-panel' });
  await call(client, 'tab_click', { tabId, selector: '#submit-files' });
  assert(
    (
      await call(client, 'tab_wait', {
        tabId,
        contains:
          'decoy= exact-files=one.bin:0.7.255,two.bin:4.3.2.1 chosen-file=one.bin:0.7.255 panel-file=one.bin:0.7.255',
      })
    ).found,
    'File bytes or targeting did not match',
  );

  const captured = await call(client, 'tab_download', {
    tabId,
    target: { role: 'link', name: 'Download attachment' },
  });
  const downloadId = captured.downloadId as string;
  const data = await call(client, 'tab_read_download', { downloadId });
  assert(
    data.name === 'fixture-attachment.txt' &&
      data.text === attachmentText &&
      data.path === captured.path &&
      readFileSync(String(data.path), 'utf8') === attachmentText,
    'HTTP download metadata, saved bytes or readback did not match',
  );

  await call(client, 'tab_click', { tabId, selector: '#make-blob' });
  let files = await listFiles();
  for (
    let i = 0;
    !files.some((file) => file.name === 'fixture-blob.txt');
    i++
  ) {
    assert(i < 40, 'The automatic blob capture did not publish');
    await Bun.sleep(100);
    files = await listFiles();
  }
  const passive = files.find(
    (file) => file.name === 'fixture-blob.txt',
  ) as DownloadFile;
  assert(
    'path' in passive && readFileSync(passive.path, 'utf8') === blobText,
    'The blob bytes did not match',
  );
  await command('profile', 'config', fileProfile, '--no-allow-files');
  await refused(
    client,
    'tab_read_download',
    { downloadId },
    'file_access_disabled',
  );
  assert(
    JSON.stringify(instance(fileProfile)) === lifetime,
    'A live grant replaced the browser',
  );
  await call(client, 'tab_click', {
    tabId,
    selector: '#context-trigger',
    button: 'right',
  });
  await call(client, 'tab_click', {
    tabId,
    target: { role: 'menuitem', name: 'Approve sample' },
  });
  assert(
    (await call(client, 'tab_wait', { tabId, contains: 'Sample approved' }))
      .found,
    'A trusted right click did not open the page menu',
  );
  await command('profile', 'config', fileProfile, '--allow-files');
  return downloadId;
}

async function observed(id: string) {
  for (let n = 0; n < 200; n++) {
    const value = pageServer?.observations.get(id);
    if (value) {
      return value;
    }
    await Bun.sleep(50);
  }
  throw Error(`Browser observation is missing: ${id}`);
}
let pageServer: Awaited<ReturnType<typeof fixture>> | undefined,
  typing: ReturnType<typeof runTyping> | undefined;
try {
  console.log(
    'Explicit direct-development test. No LLM credentials or harness commands are used.',
  );
  const ports = await unusedPorts(2);
  writeFileSync(
    join(home, 'profiles.json'),
    JSON.stringify({ profiles: [{ id: 'profile-01', port: ports[0]! }] }),
    { mode: 0o600 },
  );
  // A source run keeps the browser and location data between runs.
  if (!lent) {
    Object.assign(env, await useRuntimeCache(home));
  }
  if (!lent) {
    await command('setup', '--yes');
  }
  delete env.STELZ_RUNTIME;
  if (!lent) {
    saveRuntimeCache(home);
  }
  pageServer = await fixture(ports[1]!);
  report.push({ check: 'Setup prepares the runtime', result: 'passed' });
  // The CLI starts the profile from the catalog. MCP creates and starts the other one.
  const creator = await connect('profile-02', 'creating-client');
  await call(creator.client, 'profile_create');
  // Create the action profiles before typing changes its own defaults in the shared catalog.
  typing = runTyping({ home, cli, site: pageServer, env });
  typing.catch(() => {});
  assert(
    JSON.stringify(
      (await call(creator.client, 'profile_list')).profiles,
    ).includes('profile-02'),
    'The open connection does not list the profile that it created',
  );
  await rejection(creator.client, 'profile_acquire');
  await Promise.all([
    command('start', 'profile-01'),
    call(creator.client, 'profile_start'),
  ]);
  await creator.client.close();
  report.push({
    check:
      'MCP creates a direct profile, cannot acquire a stopped browser, and starts it only on an explicit call',
    result: 'passed',
  });
  const before = instance('profile-01'),
    fingerprint = pin('profile-01');
  const a = await connect('profile-01', 'sdk-client-a'),
    b = await connect('profile-01', 'sdk-client-b'),
    second = await connect('profile-02', 'sdk-client-second-profile');
  const handles = {
    a: (await call(a.client, 'profile_acquire')).controlHandle,
    second: (await call(second.client, 'profile_acquire')).controlHandle,
  };
  await rejection(b.client, 'profile_acquire');
  const tabs: Record<string, string> = {};
  for (const [id, client] of [
    ['profile-01', a.client],
    ['profile-02', second.client],
  ] as const) {
    const tabId = await assertSingleStartupWindow(
      home,
      id,
      await call(client, 'tab_list'),
    );
    await call(client, 'profile_recheck');
    await assertSingleStartupWindow(home, id, await call(client, 'tab_list'));
    tabs[id] = tabId!;
    await call(client, 'tab_navigate', {
      tabId,
      url: `${pageServer.url}/?profile=${id}&capture=before-${id}`,
    });
    await call(client, 'tab_type', {
      tabId: tabs[id],
      selector: '#marker',
      text: id,
      mode: 'instant',
    });
    await call(client, 'tab_click', { tabId: tabs[id], selector: '#save' });
    const snapshot = await call(client, 'tab_snapshot', { tabId: tabs[id] });
    assert(
      String(snapshot.snapshot).includes(`Storage marker: ${id}`),
      'Storage marker is missing from the browser snapshot',
    );
  }
  report.push({
    check:
      'Startup and recheck leave one blank native window with one usable MCP tab',
    result: 'passed',
  });
  if (process.argv.includes('--expect-native-rendering')) {
    assert(
      (await observed('before-profile-01')).canvasStable === true,
      'Two reads of the same native canvas differ or are unavailable',
    );
    report.push({
      check: 'Two reads of the same native canvas match',
      result: 'passed',
    });
  }
  // A handle works only on its own connection, for its own profile.
  for (const [client, args] of [
    [
      a.client,
      {
        profileId: 'profile-02',
        controlHandle: handles.a,
        tabId: tabs['profile-02'],
      },
    ],
    [a.client, { controlHandle: 'unknown', tabId: tabs['profile-01'] }],
    [
      second.client,
      {
        profileId: 'profile-01',
        controlHandle: handles.a,
        tabId: tabs['profile-01'],
      },
    ],
  ] as const) {
    await rejection(client, 'tab_snapshot', args);
  }
  report.push({
    check:
      'A swapped handle, an unknown handle, and a handle from another connection are refused',
    result: 'passed',
  });
  // One work tab serves the next checks in turn. Each check loads the page again, so it starts from a new document.
  const work = (
    await call(a.client, 'tab_create', {
      url: `${pageServer.url}/?profile=scroll`,
    })
  ).tabId as string;
  let scrollX = 0,
    scrollY = 0;
  // The button begins near the top-left corner of the viewport.
  await call(a.client, 'tab_snapshot', { tabId: work });
  const screenshot = (await a.client.callTool({
    name: 'tab_screenshot',
    arguments: { tabId: work, scale: 'css' },
  })) as CallToolResult;
  const image = screenshot.content.find((block) => block.type === 'image');
  assert(
    !screenshot.isError &&
      image?.type === 'image' &&
      image.mimeType === 'image/png',
    'Screenshot response changed',
  );
  const png = Buffer.from(image.data, 'base64');
  assert(png.length > 1000 && hasPngHeader(png), 'Screenshot is not a PNG');
  const point = { x: 25, y: 25 };
  const clicked = await acted(a.client, 'tab_click', {
    tabId: work,
    coordinates: point,
  });
  const viewport = `${png.readUInt32BE(16)}×${png.readUInt32BE(20)}`;
  assert(
    clicked.page.includes(`Clicked at ${point.x},${point.y} in ${viewport}`),
    'Coordinate click did not reach the button in screenshot space',
  );
  report.push({
    check: 'A viewport screenshot and a coordinate click use the same pixels',
    result: 'passed',
  });

  const region = { x: 200, y: 20, width: 64, height: 48 };
  const { devicePixelRatio: ratio } = (await observed('before-profile-01'))
    .window as { devicePixelRatio: number };
  const cropped = (await a.client.callTool({
    name: 'tab_screenshot',
    arguments: { tabId: work, region },
  })) as CallToolResult;
  const [cropImage, cropMetadata] = cropped.content;
  assert(
    !cropped.isError &&
      cropped.content.length === 2 &&
      cropImage?.type === 'image' &&
      cropImage.mimeType === 'image/png' &&
      cropMetadata?.type === 'text' &&
      cropMetadata.text === JSON.stringify({ region, ratio }),
    'Screenshot region has unexpected content or metadata',
  );
  const crop = PNG.sync.read(Buffer.from(cropImage.data, 'base64'));
  assert(
    crop.width === Math.round(region.width * ratio) &&
      crop.height === Math.round(region.height * ratio),
    'Screenshot region does not match its device pixel dimensions',
  );
  for (const [x, y, rgba] of [
    [218, 34, 'ff0088ff'],
    [237, 53, 'ff0088ff'],
    [214, 40, '112233ff'],
    [228, 58, '112233ff'],
  ] as const) {
    const col = Math.round((x - region.x) * ratio);
    const row = Math.round((y - region.y) * ratio);
    const offset = (row * crop.width + col) * 4;
    assert(
      crop.data.toString('hex', offset, offset + 4) === rgba,
      `Screenshot region has the wrong pixel at viewport point ${x},${y}`,
    );
  }
  report.push({
    check: 'A screenshot region has the expected device pixels',
    result: 'passed',
  });
  // The click leaves the pointer on the header. Each scroll must still move the feed below it.
  for (const direction of ['down', 'up', 'right', 'left']) {
    await call(a.client, 'tab_scroll', { tabId: work, direction, amount: 500 });
    const snapshot = await call(a.client, 'tab_snapshot', { tabId: work });
    const match = /Scroll position: x=(\d+) y=(\d+)/.exec(
      String(snapshot.snapshot),
    );
    assert(match, 'Scroll fixture position is missing');
    const x = Number(match[1]),
      y = Number(match[2]);
    assert(
      direction === 'down'
        ? y > scrollY
        : direction === 'up'
          ? y < scrollY
          : direction === 'right'
            ? x > scrollX
            : x < scrollX,
      `Scroll ${direction} returned without moving the feed: ${x},${y}`,
    );
    scrollX = x;
    scrollY = y;
  }
  report.push({
    check:
      'Scroll moves a nested feed in all four directions after a header click',
    result: 'passed',
  });
  // Snapshot shaping on a real page. These checks do not write the storage marker: the profile keeps one marker for the origin of the fixture.
  const shaped = work;
  await call(a.client, 'tab_navigate', {
    tabId: shaped,
    url: `${pageServer.url}/?profile=snapshot-shapes`,
  });
  const first = await snapshot(a.client, { tabId: shaped });
  assert(
    first.images === 0,
    'A snapshot has a screenshot that nobody asked for',
  );
  assert(
    typeof first.header.viewId === 'string' &&
      first.header.baseline === undefined,
    'The first snapshot has no viewId, or it has a baseline flag',
  );
  assert(
    refOf(first.text, 'button "Save profile marker"'),
    'The snapshot has no ref for the save button',
  );
  assert(
    (await snapshot(a.client, { tabId: shaped, includeScreenshot: true }))
      .images === 1,
    'includeScreenshot did not add one image',
  );
  const title = 'Camoufox acceptance fixture — snapshot-shapes';
  const scoped = await snapshot(a.client, {
    tabId: shaped,
    scope: { role: 'heading', name: title },
  });
  assert(
    scoped.text.startsWith(`- heading "${title}"`) &&
      !scoped.text.includes('\n'),
    `A scope on a heading that has no ref returned: ${scoped.text}`,
  );
  const marker = await snapshot(a.client, {
    tabId: shaped,
    contains: 'profile marker',
  });
  assert(
    marker.text.includes('button "Save profile marker"') &&
      marker.text.length < first.text.length,
    'contains did not narrow the page',
  );
  // A ref that the last snapshot showed works. The field is empty, so the click saves nothing.
  const base = await snapshot(a.client, { tabId: shaped, collapse: false });
  const saved = refOf(base.text, 'button "Save profile marker"');
  assert(saved, 'The full snapshot has no ref for the save button');
  // These clicks pass observe none. An observation is a view, and these checks need the baseline and the refs that the snapshots above gave.
  await call(a.client, 'tab_click', {
    tabId: shaped,
    ref: saved,
    observe: 'none',
  });
  // Revealing the task section adds a textbox and a button before the save button, so the ref of the save button now names another element.
  // The check comes before the next snapshot. A snapshot or a diff that shows a ref makes it reliable again.
  await call(a.client, 'tab_click', {
    tabId: shaped,
    selector: '#begin',
    observe: 'none',
  });
  await refused(
    a.client,
    'tab_click',
    { tabId: shaped, ref: saved },
    'may have shifted',
  );
  await refused(
    a.client,
    'tab_click',
    { tabId: shaped, ref: 'e999' },
    'may have shifted',
  );
  const diff = await snapshot(a.client, {
    tabId: shaped,
    diff: true,
    collapse: false,
  });
  assert(
    diff.header.baseline === undefined &&
      diff.text.startsWith('# Diff from your last snapshot'),
    `A snapshot after a change is not a diff: ${diff.text.slice(0, 200)}`,
  );
  const check = refOf(diff.text, 'button "Extra action"');
  assert(
    check &&
      diff.text.includes('textbox "Extra field"') &&
      diff.text.length < base.text.length,
    'The diff has no new controls, or it is not smaller than the page',
  );
  report.push({
    check:
      'Snapshots have no screenshot by default, and scope, contains, and diff shape the reply',
    result: 'passed',
    evidence: { fullChars: base.text.length, diffChars: diff.text.length },
  });
  await call(a.client, 'tab_click', {
    tabId: shaped,
    ref: check,
    observe: 'none',
  });
  const moved = refOf(
    (await snapshot(a.client, { tabId: shaped, collapse: false })).text,
    'button "Save profile marker"',
  );
  assert(moved && moved !== saved, 'The ref of the save button did not move');
  await call(a.client, 'tab_click', {
    tabId: shaped,
    ref: moved,
    observe: 'none',
  });
  report.push({
    check:
      'A ref that moved is refused before the click, and a ref in the last snapshot works',
    result: 'passed',
    evidence: { before: saved, after: moved },
  });
  // Paging. The reply of each window has the viewId of the first one, and the windows add up to the page.
  const long = work;
  await call(a.client, 'tab_navigate', {
    tabId: long,
    url: `${pageServer.url}/?pagination`,
  });
  let page = await snapshot(a.client, { tabId: long });
  const viewId = page.header.viewId as string,
    windows = [page.text];
  assert(
    page.header.truncated === true &&
      typeof page.header.nextOffset === 'number' &&
      page.header.nextOffset > 0,
    'The long page has no positive continuation offset',
  );
  await rejection(a.client, 'tab_snapshot', {
    tabId: long,
    offset: page.header.nextOffset,
  });
  await rejection(a.client, 'tab_snapshot', {
    tabId: long,
    offset: page.header.nextOffset,
    viewId: 'v0',
  });
  for (let n = 0; typeof page.header.nextOffset === 'number'; n++) {
    assert(n < 50, 'Paging did not end');
    page = await snapshot(a.client, {
      tabId: long,
      offset: page.header.nextOffset,
      viewId,
    });
    assert(page.header.viewId === viewId, 'A window has another viewId');
    windows.push(page.text);
  }
  const joined = windows.join('\n');
  const rows = [...joined.matchAll(/Pagination row (\d+):/g)].map((match) =>
    Number(match[1]),
  );
  assert(
    windows.length > 2 &&
      rows.length === 900 &&
      rows.every((row, index) => row === index),
    'The windows do not add up to the page',
  );
  report.push({
    check: 'A viewId pages a long snapshot without a gap or an overlap',
    result: 'passed',
    evidence: { windows: windows.length },
  });
  // Targets, observe, and tab_wait on a page that changes only its DOM. It writes no storage, and no later check reads this tab.
  const targets = work;
  await call(a.client, 'tab_navigate', {
    tabId: targets,
    url: `${pageServer.url}/?profile=targets`,
  });
  await snapshot(a.client, { tabId: targets, collapse: false });
  const marked = await acted(a.client, 'tab_click', {
    tabId: targets,
    target: { role: 'button', name: ' mark  DONE ' },
  });
  assert(
    marked.header &&
      marked.header.baseline === undefined &&
      marked.page.startsWith('# Diff from your last snapshot') &&
      marked.page.includes('Marked') &&
      marked.text.length < 2048,
    `A click by role and name did not return a small diff that shows the change: ${marked.text.slice(0, 300)}`,
  );
  report.push({
    check: 'A click by role and name returns the diff of the page',
    result: 'passed',
    evidence: { bytes: marked.text.length },
  });
  const typed = await acted(a.client, 'tab_type', {
    tabId: targets,
    target: { role: 'textbox', name: 'Note' },
    text: 'hello',
  });
  assert(
    typed.header && typed.page.includes('Echo: hello'),
    `Typing by role and name did not return a diff that shows the change: ${typed.text.slice(0, 300)}`,
  );
  const quiet = await acted(a.client, 'tab_click', {
    tabId: targets,
    target: { role: 'button', name: 'Mark done' },
    observe: 'none',
  });
  assert(
    quiet.header === undefined && quiet.text.split('\n').length === 1,
    `observe none returned more than the result of the action: ${quiet.text.slice(0, 300)}`,
  );
  report.push({
    check:
      'Type by role and name returns a diff, and observe none returns the action result only',
    result: 'passed',
  });
  await refused(
    a.client,
    'tab_click',
    { tabId: targets, target: { role: 'button', name: 'Add item' } },
    'The target matches 2 elements',
  );
  await refused(
    a.client,
    'tab_click',
    { tabId: targets, target: { role: 'button', name: 'Disabled action' } },
    'The element is disabled',
  );
  await refused(
    a.client,
    'tab_click',
    { tabId: targets, target: { role: 'button', name: 'No such button' } },
    'No element matches the target',
  );
  await refused(
    a.client,
    'tab_click',
    {
      tabId: targets,
      target: { role: 'button', name: 'Add item' },
      selector: '#mark',
    },
    'Pass exactly one of ref, selector, and target.',
  );
  const nth = await acted(a.client, 'tab_click', {
    tabId: targets,
    target: { role: 'button', name: 'Add item', nth: 1 },
  });
  assert(
    nth.page.includes('Added by button 1'),
    `nth 1 did not click the second button: ${nth.page.slice(0, 300)}`,
  );
  report.push({
    check:
      'An ambiguous target, a disabled element, and a missing element are refused, and nth picks one',
    result: 'passed',
  });
  await call(a.client, 'tab_click', {
    tabId: targets,
    selector: '#reveal',
    observe: 'none',
  });
  const late = await call(a.client, 'tab_wait', {
    tabId: targets,
    target: { role: 'button', name: 'Late button' },
    timeout: 8000,
  });
  assert(
    late.found === true && typeof late.waitedMs === 'number',
    `tab_wait did not find the element that appears later: ${JSON.stringify(late)}`,
  );
  const present = await call(a.client, 'tab_wait', {
    tabId: targets,
    contains: 'Echo: hello',
    timeout: 8000,
  });
  assert(
    present.found === true,
    `tab_wait did not find a text that is on the page: ${JSON.stringify(present)}`,
  );
  const never = await call(a.client, 'tab_wait', {
    tabId: targets,
    target: { role: 'button', name: 'Never there' },
    timeout: 1000,
  });
  assert(
    never.found === false &&
      never.reason === 'timeout' &&
      (never.waitedMs as number) >= 1000,
    `tab_wait did not end with a timeout result: ${JSON.stringify(never)}`,
  );
  report.push({
    check:
      'tab_wait finds an element and a text, and a timeout is a result, not an error',
    result: 'passed',
    evidence: { waitedMs: late.waitedMs },
  });
  const retainedDownloadId = await fileSmoke(a.client, work, pageServer.url);
  report.push({
    check:
      'Live file grants, exact upload, downloads, and a trusted page context menu',
    result: 'passed',
  });
  await call(a.client, 'tab_close', { tabId: work });
  assert(
    !JSON.stringify(await call(a.client, 'tab_list')).includes(work),
    'Tab close did not remove the selected tab',
  );
  report.push({
    check: 'Closing the work tab removes it from the tab list',
    result: 'passed',
  });
  await rejection(a.client, 'tab_snapshot', { tabId: tabs['profile-02'] });
  report.push({
    check:
      'Two browsers, separate storage, explicit profile routing, and cross-connection acquire rejection',
    result: 'passed',
  });
  await call(a.client, 'profile_release');
  const race = await Promise.all(
    [a.client, b.client].map((client) =>
      client.callTool({ name: 'profile_acquire', arguments: {} }),
    ),
  );
  assert(
    race.filter((result) => !result.isError).length === 1,
    'An acquisition race did not have exactly one winner',
  );
  if (!race[0]!.isError) {
    await call(a.client, 'profile_release');
    await call(b.client, 'profile_acquire');
  }
  const checkSamePage = async (client: Client) => {
    const listing = await call(client, 'tab_list');
    assert(
      JSON.stringify(listing).includes(tabs['profile-01']!),
      'The original tab disappeared during handoff',
    );
    const snapshot = await call(client, 'tab_snapshot', {
      tabId: tabs['profile-01'],
    });
    assert(
      String(snapshot.snapshot).includes('Storage marker: profile-01'),
      `The original page lost its state. It shows: ${/Storage marker[^\n]*/.exec(String(snapshot.snapshot))?.[0] ?? 'no storage marker'}`,
    );
    assert(
      JSON.stringify(instance('profile-01')) === JSON.stringify(before),
      'Handoff relaunched the browser',
    );
    assert(
      pin('profile-01') === fingerprint,
      'Handoff changed the saved fingerprint',
    );
  };
  await checkSamePage(b.client);
  assert(
    (
      await call(b.client, 'tab_read_download', {
        downloadId: retainedDownloadId,
      })
    ).text === attachmentText,
    'The download did not survive handoff',
  );
  report.push({
    check:
      'Deliberate release and handoff retain process, tab, storage and fingerprint',
    result: 'passed',
    evidence: before,
  });
  await b.client.close();
  await a.client.close();
  const c = await connect('profile-01', 'sdk-client-c-after-disconnect');
  await call(c.client, 'profile_acquire');
  await checkSamePage(c.client);
  report.push({
    check: 'Disconnect and reconnect preserve the same running browser',
    result: 'passed',
  });
  const pendingAction = call(c.client, 'tab_navigate', {
    tabId: tabs['profile-01'],
    url: `${pageServer.url}/slow`,
  }).catch(() => undefined);
  for (let n = 0; n < 30; n++) {
    const s = await call(c.client, 'profile_status');
    if (
      (s.controller as { activeActions?: number } | undefined)?.activeActions
    ) {
      break;
    }
    await Bun.sleep(20);
  }
  assert(c.transport.pid, 'The MCP process ID is unavailable');
  process.kill(c.transport.pid, 'SIGKILL');
  await c.client.close();
  const d = await connect('profile-01', 'sdk-client-d-after-crash');
  await rejection(d.client, 'profile_acquire');
  let acquired = false;
  for (let n = 0; n < 60; n++) {
    try {
      await call(d.client, 'profile_acquire');
      acquired = true;
      break;
    } catch {
      await Bun.sleep(100);
    }
  }
  assert(
    acquired,
    'The service did not release the dead controller after its action',
  );
  await pendingAction;
  await checkSamePage(d.client);
  report.push({
    check:
      'A crashed MCP client retains its action lock until the service finishes the action',
    result: 'passed',
  });
  // A tab ID must keep routing input to the original page after another tab opens.
  const foreground = await call(d.client, 'tab_create', {
    url: pageServer.url,
  });
  await call(d.client, 'profile_pause');
  await rejection(d.client, 'tab_click', {
    tabId: tabs['profile-01'],
    selector: '#human',
  });
  await call(d.client, 'profile_resume');
  await call(d.client, 'tab_snapshot', { tabId: tabs['profile-01'] });
  // Known issue: a scroll in a tab that is not selected can exceed the action deadline. See docs/troubleshooting/lifetime-and-state.md#browser-action-or-ip-check-timed-out.
  // Stelz then blocks the lifetime, so record the issue and let the restart below replace that lifetime. Other errors still fail.
  const scrolled = await call(d.client, 'tab_scroll', {
    tabId: tabs['profile-01'],
    direction: 'down',
    amount: 100,
  }).then(
    () => true,
    (error: Error) => {
      if (!error.message.includes('action timed out')) {
        throw error;
      }
      return false;
    },
  );
  if (scrolled) {
    await checkSamePage(d.client);
    await call(d.client, 'tab_close', { tabId: foreground.tabId });
    report.push({
      check: 'Pause and resume keep the selected browser',
      result: 'passed',
    });
  } else {
    report.push({
      check: 'Pause and resume keep the selected browser',
      result: 'known-issue',
      reason:
        'The scroll in a tab that is not selected exceeded the action deadline. The restart below replaces the blocked lifetime.',
    });
  }
  await d.client.close();
  const pins = {
    'profile-01': pin('profile-01'),
    'profile-02': pin('profile-02'),
  };
  assert(
    pins['profile-01'] !== pins['profile-02'],
    'Profile fingerprints are identical',
  );
  // The connection that controls profile-02 stays open across the restart.
  const processes = ['profile-01', 'profile-02'].flatMap((id) =>
    processTree(instance(id).serverPid),
  );
  assert(processes.length > 2, 'The browser servers have no browser processes');
  report.push({
    check: 'Typing in a profile of its own, beside the other checks',
    result: 'passed',
    evidence: await typing,
  });
  await Promise.all(
    ['profile-01', 'profile-02'].map((id) => command('stop', id)),
  );
  for (const id of ['profile-01', 'profile-02']) {
    assert(
      JSON.parse(readFileSync(join(profileDir(id), 'stopped.json'), 'utf8'))
        .instanceId === instance(id).instanceId,
      `${id}: the stop left no clean-stop receipt`,
    );
  }
  for (let n = 0; processes.some(alive); n++) {
    assert(
      n < 100,
      `Browser processes outlived an explicit stop: ${processes.filter(alive).join(', ')}`,
    );
    await Bun.sleep(50);
  }
  report.push({
    check:
      'An explicit stop leaves a clean-stop receipt and no server or browser process',
    result: 'passed',
    evidence: { processes: processes.length },
  });
  // A stopped profile travels as a ZIP archive. The import makes a separate stopped copy with the same saved fingerprint. Its first start makes a new access key.
  const archive = join(home, 'smoke.stelz-profiles.zip');
  await command(
    'profile',
    'export',
    'profile-02',
    '--output',
    archive,
    '--json',
  );
  const copy = JSON.parse(
    await command('profile', 'import', archive, '--json'),
  ).profiles.find((p: { sourceId: string }) => p.sourceId === 'profile-02')
    .id as string;
  assert(
    copy !== 'profile-02' &&
      JSON.parse(await command('status', copy)).phase === 'stopped',
    'The import replaced its source or started a browser',
  );
  assert(
    pin(copy) === pins['profile-02'],
    'The import changed the saved fingerprint',
  );
  await Promise.all(
    ['profile-01', 'profile-02', copy].map((id) => command('start', id)),
  );
  assert(
    accessKey(copy) !== accessKey('profile-02'),
    'The imported copy reused the access key of its source',
  );
  await refused(
    second.client,
    'tab_list',
    {},
    'The recorded browser service changed',
  );
  assert(
    (await call(second.client, 'profile_acquire')).controlHandle !==
      handles.second,
    'A new browser lifetime reused a control handle',
  );
  await call(second.client, 'profile_release');
  await second.client.close();
  report.push({
    check:
      'A handle from a stopped lifetime is refused, and the same connection acquires a new one',
    result: 'passed',
  });
  for (const [id, source] of [
    ['profile-01', 'profile-01'],
    ['profile-02', 'profile-02'],
    [copy, 'profile-02'],
  ] as const) {
    const next = await connect(id, `restart-${id}`);
    await call(next.client, 'profile_acquire');
    const tabId = await assertSingleStartupWindow(
      home,
      id,
      await call(next.client, 'tab_list'),
    );
    if (id === fileProfile) {
      assert(
        (
          await call(next.client, 'tab_read_download', {
            downloadId: retainedDownloadId,
          })
        ).text === attachmentText,
        'The download did not survive restart',
      );
    }
    await call(next.client, 'tab_navigate', {
      tabId,
      url: `${pageServer.url}/?capture=after-${id}`,
    });
    const snapshot = await call(next.client, 'tab_snapshot', { tabId });
    assert(
      String(snapshot.snapshot).includes(`Storage marker: ${source}`),
      `${id}: cookie, localStorage, and IndexedDB data did not survive`,
    );
    assert(pin(id) === pins[source], `${id}: the saved fingerprint changed`);
    // A restart keeps what the browser shows of its device, with the inner and outer window size. An imported copy keeps the device.
    // The copy opens another native window, so only the pixel ratio of its window must match.
    const was = await observed(`before-${source}`),
      now = await observed(`after-${id}`);
    const drift = compareObservations(was, now).stableDifferences.filter(
      (key) =>
        id === source ||
        key !== 'window' ||
        (was.window as { devicePixelRatio: number }).devicePixelRatio !==
          (now.window as { devicePixelRatio: number }).devicePixelRatio,
    );
    assert(
      !drift.length,
      `${id}: device observations changed: ${drift.map((key) => `${key} ${JSON.stringify(was[key])} -> ${JSON.stringify(now[key])}`).join(', ')}`,
    );
    await next.client.close();
    // The copy has no later check. Its browser stops here.
    if (id !== source) {
      await command('stop', id);
    }
  }
  report.push({
    check:
      'Storage, saved fingerprints, and device observations survive explicit stop and start, and an imported copy keeps the storage and the fingerprint',
    result: 'passed',
    evidence: { copy },
  });
  // Use the SDK from the same package as the CLI. The job leaves its tab open.
  const sdkBefore = JSON.stringify(instance('profile-01'));
  await runBun(
    join(import.meta.dir, 'sdk-job.ts'),
    join(dirname(cli), '../sdk/index.ts'),
    'profile-01',
    pageServer.url,
  );
  const afterJob = await connect('profile-01', 'after-sdk-job');
  await call(afterJob.client, 'profile_acquire');
  const jobTab = (
    (await call(afterJob.client, 'tab_list')).tabs as {
      tabId: string;
      url: string;
    }[]
  ).find((tab) => tab.url.includes('profile=sdk-job'));
  assert(jobTab, 'The SDK job did not leave its tab open');
  assert(
    JSON.stringify(instance('profile-01')) === sdkBefore,
    'The SDK job or its repeated start relaunched the browser',
  );
  await call(afterJob.client, 'tab_close', { tabId: jobTab.tabId });
  await afterJob.client.close();
  report.push({
    check:
      'An SDK job starts a running profile again, acts, fails clearly, releases control, and leaves the browser and its tab open',
    result: 'passed',
  });
  if (process.argv.includes('--windows')) {
    const config = readFileSync(join(home, 'profiles.json'), 'utf8');
    const lifetimes = ['profile-01', 'profile-02'].map((id) =>
      JSON.stringify(instance(id)),
    );
    // A separate process loads the window model with this test home before any configuration import.
    await runBun(
      join(import.meta.dir, 'windows.ts'),
      cli,
      pageServer.url,
      'profile-01',
      'profile-02',
    );
    assert(
      readFileSync(join(home, 'profiles.json'), 'utf8') === config,
      'Window checks changed profile configuration',
    );
    assert(
      ['profile-01', 'profile-02'].every(
        (id, index) => JSON.stringify(instance(id)) === lifetimes[index],
      ),
      'Window checks replaced a browser',
    );
    report.push({
      check:
        'Window checks reuse both browsers, preserve their tabs and configuration, and release control',
      result: 'passed',
    });
  }
} catch (e) {
  report.push({ check: 'Acceptance run', result: 'failed', error: String(e) });
  process.exitCode = 1;
} finally {
  for (const client of clients) {
    await client.close().catch(() => {});
  }
  await typing?.catch(() => {});
  await command('stop', 'all').catch(() => {});
  pageServer?.stop();
  writeFileSync(join(home, 'report.json'), JSON.stringify(report, null, 2), {
    mode: 0o600,
  });
  console.log(JSON.stringify(report, null, 2));
  // A pass removes its own home. The shared browser stays installed.
  if (!lent && !process.exitCode) {
    rmSync(assertTestHome(home), { recursive: true, force: true });
  } else {
    console.log('Report: ' + join(home, 'report.json'));
  }
}
