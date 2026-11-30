import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { profileAppearance } from '../../src/api/contracts.ts';
import { launcher } from '../../src/browser/camoufox.ts';
import {
  addProfileExtension,
  createProfileWindows,
} from '../../src/browser/profile-windows.ts';
import { profileBrowserPid } from '../../src/browser/window-activation.ts';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});
const noopActions = (
  record: (name: string, value: unknown) => unknown = () => {},
) =>
  Object.fromEntries(
    [
      'setTitle',
      'setBadgeText',
      'setBadgeBackgroundColor',
      'setBadgeTextColor',
    ].map((name) => [
      name,
      async (value: unknown) => {
        record(name, value);
      },
    ]),
  );
function fixture(timeoutMs = 100) {
  const directory = mkdtempSync(join(tmpdir(), 'stelz-windows-'));
  folders.push(directory);
  let now = 10_000,
    phase = 'ready';
  const bridge = createProfileWindows({
    id: 'profile-02',
    instanceId: 'lifetime-a',
    directory,
    port: 9378,
    accessKey: 'private-test-key',
    phase: () => phase,
    now: () => now,
    timeoutMs,
  });
  const inventory = {
    instanceId: 'lifetime-a',
    windows: [
      {
        id: 2,
        title: '[profile-02] Two',
        focused: false,
        state: 'minimized',
        tabs: [
          { id: 20, title: 'Two', url: 'https://two.test/', active: true },
        ],
      },
      {
        id: 1,
        title: '[profile-02] One',
        focused: true,
        state: 'normal',
        tabs: [
          { id: 10, title: 'One', url: 'https://one.test/', active: true },
        ],
      },
    ],
  };
  return {
    ...bridge,
    directory,
    inventory,
    advance(ms: number) {
      now += ms;
    },
    phase(value: string) {
      phase = value;
    },
  };
}

test('profile presentation is stable, readable, and distinct for the default pair', () => {
  expect(profileAppearance('profile-02')).toEqual(
    profileAppearance('profile-02'),
  );
  expect(profileAppearance('profile-02').titlePrefix).toBe('[profile-02] ');
  expect(profileAppearance('profile-02').badge).toBe('02');
  expect(profileAppearance('profile-01').color).not.toBe(
    profileAppearance('profile-02').color,
  );
  expect(profileAppearance('personal-work').badge).toBe('PW');
});

test("application activation selects only the exact browser child of this profile's service", () => {
  const rows =
    ' 201 100 /Applications/Camoufox.app/browser\n 202 101 /Applications/Camoufox.app/browser\n 203 100 /another/browser\n';
  expect(
    profileBrowserPid(rows, 100, '/Applications/Camoufox.app/browser'),
  ).toBe(201);
  expect(() =>
    profileBrowserPid(rows, 102, '/Applications/Camoufox.app/browser'),
  ).toThrow('verified');
  expect(() =>
    profileBrowserPid(
      rows + '204 100 /Applications/Camoufox.app/browser\n',
      100,
      '/Applications/Camoufox.app/browser',
    ),
  ).toThrow('verified');
});

test('runtime add-on preserves current launch configuration and never changes saved preferences', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stelz-window-config-'));
  folders.push(directory);
  mkdirSync(join(directory, 'fontconfig/linux'), { recursive: true });
  writeFileSync(
    join(directory, 'fontconfig/linux/fonts.conf'),
    '<fontconfig><dir prefix="cwd">fonts</dir></fontconfig>',
  );
  const config = {
    addons: ['/existing/addon'],
    'canvas:seed': 42,
    text: 'x'.repeat(40_000),
  };
  const serialized = JSON.stringify(config);
  const options = {
    executablePath: join(directory, 'browser'),
    env: {
      CAMOU_CONFIG_1: serialized.slice(0, 32767),
      CAMOU_CONFIG_2: serialized.slice(32767),
      KEEP: 'yes',
    },
    firefoxUserPrefs: { 'media.peerconnection.enabled': false },
  };
  // Exercise Linux serialization on every host without reading or writing the user's browser cache.
  const deps = launcher().utilsDeps,
    original = { osName: deps.osName, installDir: deps.installDir };
  try {
    deps.osName = () => 'lin';
    deps.installDir = () => join(directory, 'cache');
    addProfileExtension(options, '/profile/addon');
    addProfileExtension(options, '/profile/addon');
  } finally {
    Object.assign(deps, original);
  }
  const chunks = Object.entries(options.env)
    .filter(([key]) => key.startsWith('CAMOU_CONFIG_'))
    .sort(([a], [b]) => a.localeCompare(b));
  expect(JSON.parse(chunks.map(([, value]) => value).join(''))).toEqual({
    ...config,
    addons: ['/existing/addon', '/profile/addon'],
  });
  expect(chunks.every(([, value]) => value.length <= 32767)).toBe(true);
  expect(options.firefoxUserPrefs).toEqual({
    'media.peerconnection.enabled': false,
  });
  expect(options.env.KEEP).toBe('yes');
  expect(() =>
    addProfileExtension({ env: { CAMOU_CONFIG_2: '{}' } }, '/addon'),
  ).toThrow('Missing');
});

test('generated extension keeps its service key private and refuses a symlink destination', () => {
  const f = fixture();
  expect(statSync(f.extensionPath).mode & 0o777).toBe(0o700);
  expect(statSync(join(f.extensionPath, 'background.js')).mode & 0o777).toBe(
    0o600,
  );
  const manifest = JSON.parse(
    readFileSync(join(f.extensionPath, 'manifest.json'), 'utf8'),
  );
  expect(manifest.permissions).toEqual(['tabs', 'theme', 'http://127.0.0.1/*']);
  expect(manifest.web_accessible_resources).toBeUndefined();
  expect(
    readFileSync(join(f.extensionPath, 'profile.html'), 'utf8'),
  ).not.toContain('private-test-key');
  rmSync(f.extensionPath, { recursive: true });
  symlinkSync(tmpdir(), f.extensionPath);
  expect(() =>
    createProfileWindows({
      id: 'profile-02',
      instanceId: 'other',
      directory: f.directory,
      port: 9378,
      accessKey: 'key',
      phase: () => 'ready',
    }),
  ).toThrow('unsafe');
});

test('network verification grants only its fixed providers to the private background add-on', () => {
  const f = fixture();
  const bridge = createProfileWindows({
    id: 'profile-02',
    instanceId: 'lifetime-a',
    directory: f.directory,
    port: 9378,
    accessKey: 'private-network-key',
    phase: () => 'starting',
    verifyNetwork: true,
  });
  const manifest = JSON.parse(
    readFileSync(join(bridge.extensionPath, 'manifest.json'), 'utf8'),
  );
  expect(manifest.permissions).toEqual([
    'tabs',
    'theme',
    'http://127.0.0.1/*',
    'https://api.ipify.org/*',
    'https://www.cloudflare.com/*',
  ]);
  expect(manifest.web_accessible_resources).toBeUndefined();
  expect(
    readFileSync(join(bridge.extensionPath, 'background.js'), 'utf8'),
  ).toContain('/local-profile/network-bridge');
  expect(
    readFileSync(join(bridge.extensionPath, 'profile.html'), 'utf8'),
  ).not.toContain('private-network-key');
  const auth = bridge.prepare({
    server: 'http://proxy.test:3128',
    username: 'private-proxy-user',
    password: 'already decoded@password',
  });
  expect(auth).toEqual({
    host: 'proxy.test',
    port: 3128,
    username: 'private-proxy-user',
    password: 'already decoded@password',
  });
  const authenticated = JSON.parse(
    readFileSync(join(bridge.extensionPath, 'manifest.json'), 'utf8'),
  );
  expect(authenticated.permissions.slice(-2)).toEqual([
    'webRequest',
    'webRequestBlocking',
  ]);
  for (const file of [
    'manifest.json',
    'profile.html',
    'profile.svg',
    'background.js',
  ]) {
    expect(
      readFileSync(join(bridge.extensionPath, file), 'utf8'),
    ).not.toContain('private-proxy-user');
    expect(
      readFileSync(join(bridge.extensionPath, file), 'utf8'),
    ).not.toContain('already decoded@password');
  }
  const script = readFileSync(
    join(bridge.extensionPath, 'background.js'),
    'utf8',
  );
  expect(script).toContain('"proxyAuthentication":true');
  expect(script).not.toContain('"host":"proxy.test"');
  expect(
    statSync(join(bridge.extensionPath, 'background.js')).mode & 0o777,
  ).toBe(0o600);
});

test('window selection is delivered once, requires acknowledgement, and rejects stale or foreign pages', async () => {
  const f = fixture();
  f.exchange(f.inventory);
  const selection = f.show({
    instanceId: 'lifetime-a',
    windowId: 2,
    tabId: 20,
  });
  const command = f.exchange(f.inventory).command!;
  expect(command).toMatchObject({ windowId: 2, tabId: 20 });
  expect(f.exchange(f.inventory)).toEqual({});
  await expect(f.show({ instanceId: 'lifetime-a' })).rejects.toThrow(
    'already pending',
  );
  f.exchange({
    ...f.inventory,
    acknowledgement: { id: command.id, error: null },
  });
  await selection;
  const focused = f.show({ instanceId: 'lifetime-a' });
  const next = f.exchange(f.inventory).command!;
  expect(next.windowId).toBe(1);
  f.exchange({ ...f.inventory, acknowledgement: { id: next.id, error: null } });
  await focused;
  await expect(f.show({ instanceId: 'older', windowId: 2 })).rejects.toThrow(
    'Refresh',
  );
  await expect(
    f.show({ instanceId: 'lifetime-a', windowId: 2, tabId: 10 }),
  ).rejects.toThrow('no longer available');
  expect(() =>
    f.exchange({ ...f.inventory, instanceId: 'other-profile' }),
  ).toThrow('Invalid');
});

test('stale inventory, browser loss, focus failure, and missing acknowledgements fail without replay', async () => {
  const f = fixture(15);
  f.exchange(f.inventory);
  f.advance(5_000);
  expect(f.snapshot().available).toBe(false);
  expect(f.snapshot().windows).toEqual([]);
  await expect(f.show({ instanceId: 'lifetime-a' })).rejects.toThrow(
    'unavailable',
  );
  f.exchange(f.inventory);
  f.phase('blocked');
  await expect(f.show({ instanceId: 'lifetime-a' })).rejects.toThrow(
    'unavailable',
  );
  f.phase('paused');
  const failed = f.show({ instanceId: 'lifetime-a' });
  const command = f.exchange(f.inventory).command!;
  f.exchange({
    ...f.inventory,
    acknowledgement: { id: command.id, error: 'closed' },
  });
  await expect(failed).rejects.toThrow('closed');
  const timedOut = f.show({ instanceId: 'lifetime-a' });
  f.exchange(f.inventory);
  await expect(timedOut).rejects.toThrow('did not confirm');
  expect(f.exchange(f.inventory)).toEqual({});
  expect(() =>
    f.exchange({
      ...f.inventory,
      windows: [...f.inventory.windows, f.inventory.windows[0]],
    }),
  ).toThrow('Duplicate');
});

test('startup geometry binds one fresh blank tab to its privileged window', async () => {
  const f = fixture();
  f.phase('starting');
  const token = 'stelz-startup:11111111-1111-1111-1111-111111111111';
  const window = {
    ...f.inventory.windows[1]!,
    width: 1200,
    height: 800,
    tabs: [
      {
        ...f.inventory.windows[1]!.tabs[0]!,
        title: token,
        url: 'about:blank',
        width: 1200,
        height: 740,
        zoom: 1,
      },
    ],
  };
  f.exchange(f.inventory);
  const waiting = f.observeStartup(token);
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 10_000,
    windows: [window],
  });
  expect(await waiting).toEqual({
    instanceId: 'lifetime-a',
    windowId: 1,
    tabId: 10,
    state: 'normal',
    outerWidth: 1200,
    outerHeight: 800,
    viewportWidth: 1200,
    viewportHeight: 740,
    zoom: 1,
    sampledAt: 10_000,
    receivedAt: 10_000,
  });
  expect(f.snapshot().windows).toEqual([]);
  f.phase('ready');
  expect(f.snapshot().windows[0]).not.toHaveProperty('width');
});

test('startup geometry waits for complete fresh evidence without extending its deadline', async () => {
  const f = fixture();
  f.phase('starting');
  const token = 'stelz-startup:11111111-1111-1111-1111-111111111111';
  const tab = {
    id: 10,
    title: token,
    url: 'about:blank',
    active: true,
    width: 1200,
    height: 740,
    zoom: 1,
  };
  const window = {
    id: 1,
    title: 'window',
    focused: true,
    state: 'normal',
    width: 1200,
    height: 800,
    tabs: [tab],
  };
  const ambiguous = f.observeStartup(token);
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 10_000,
    windows: [window, { ...window, id: 2, tabs: [{ ...tab, id: 11 }] }],
  });
  await expect(ambiguous).rejects.toThrow('ambiguous');
  const incomplete = f.observeStartup(token);
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 10_000,
    windows: [{ ...window, tabs: [{ ...tab, zoom: null }] }],
  });
  f.exchange({ instanceId: 'lifetime-a', sampledAt: 7_000, windows: [window] });
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 10_000,
    windows: [window],
  });
  expect(await incomplete).toMatchObject({ zoom: 1, sampledAt: 10_000 });
  // A caller that brackets a page read accepts only a sample taken after that read.
  const later = f.observeStartup(token, 8000, 10_000);
  f.exchange({ instanceId: 'lifetime-a', sampledAt: 9_999, windows: [window] });
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 10_000,
    windows: [window],
  });
  expect(await later).toMatchObject({ sampledAt: 10_000 });
  const stale = f.observeStartup(token);
  f.advance(8001);
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 10_000,
    windows: [window],
  });
  await expect(stale).rejects.toThrow('incomplete or stale');
  const missing = f.observeStartup(token, 10);
  for (let attempt = 0; attempt < 3; attempt++) {
    f.exchange({
      instanceId: 'lifetime-a',
      sampledAt: 18_001,
      windows: [{ ...window, tabs: [{ ...tab, zoom: null }] }],
    });
  }
  await expect(missing).rejects.toThrow('unavailable');
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 18_001,
    windows: [window],
  });
  const absent = f.observeStartup(token, 10);
  f.exchange(f.inventory);
  await expect(absent).rejects.toThrow('unavailable');
  for (const invalid of [
    { ...tab, url: 'https://example.test/' },
    { ...tab, active: false },
  ]) {
    const changed = f.observeStartup(token);
    f.exchange({
      instanceId: 'lifetime-a',
      sampledAt: 18_001,
      windows: [{ ...window, tabs: [{ ...invalid, zoom: null }] }],
    });
    await expect(changed).rejects.toThrow('incomplete or stale');
  }
  const changedPhase = f.observeStartup(token);
  f.phase('ready');
  f.exchange({
    instanceId: 'lifetime-a',
    sampledAt: 18_001,
    windows: [window],
  });
  await expect(changedPhase).rejects.toThrow('incomplete or stale');
});

test('the extension reports startup window, tab, and zoom measurements', async () => {
  const f = fixture();
  f.phase('starting');
  const token = 'stelz-startup:11111111-1111-1111-1111-111111111111',
    zoomed: number[] = [];
  const native = [
    {
      id: 1,
      title: 'Window',
      focused: true,
      state: 'normal',
      width: 1200,
      height: 800,
      tabs: [
        {
          id: 10,
          title: token,
          url: 'about:blank',
          active: true,
          width: 1200,
          height: 740,
        },
      ],
    },
  ];
  const event = { addListener() {} };
  const browser = {
    windows: {
      getAll: async () => native,
      get: async () => native[0],
      getLastFocused: async () => native[0],
      update: async () => {},
      onCreated: event,
      onFocusChanged: event,
    },
    tabs: {
      update: async () => {},
      getZoom: async (id: number) => {
        zoomed.push(id);
        return 1;
      },
    },
    theme: { update: async () => {} },
    browserAction: noopActions(),
  };
  const waiting = f.observeStartup(token);
  runInNewContext(
    readFileSync(join(f.extensionPath, 'background.js'), 'utf8'),
    {
      browser,
      AbortSignal,
      TextEncoder,
      Date: { now: () => 10_000 },
      setTimeout: () => {},
      fetch: async (_url: string, options: RequestInit) => {
        f.exchange(JSON.parse(String(options.body)));
        return { ok: true, json: async () => ({}) };
      },
    },
  );
  expect(await waiting).toMatchObject({
    windowId: 1,
    tabId: 10,
    outerWidth: 1200,
    outerHeight: 800,
    viewportWidth: 1200,
    viewportHeight: 740,
    zoom: 1,
  });
  expect(zoomed).toEqual([10, 10]);
});

test('startup waits when the extension observes a window resize before its zoom confirmation', async () => {
  const f = fixture();
  f.phase('starting');
  const token = 'stelz-startup:11111111-1111-1111-1111-111111111111';
  const window = {
    id: 1,
    title: 'Window',
    focused: true,
    state: 'normal',
    width: 1200,
    height: 800,
    tabs: [
      {
        id: 10,
        title: token,
        url: 'about:blank',
        active: true,
        width: 1200,
        height: 740,
      },
    ],
  };
  let reads = 0,
    tick: (() => Promise<void>) | undefined,
    settled = false;
  const event = { addListener() {} };
  const browser = {
    windows: {
      getAll: async () => {
        const value = structuredClone(window);
        if (reads++ > 0) {
          value.width = 1180;
          value.tabs[0]!.width = 1180;
        }
        return [value];
      },
      get: async () => window,
      getLastFocused: async () => window,
      update: async () => {},
      onCreated: event,
      onFocusChanged: event,
    },
    tabs: { update: async () => {}, getZoom: async () => 1 },
    theme: { update: async () => {} },
    browserAction: noopActions(),
  };
  const waiting = f.observeStartup(token);
  void waiting.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  runInNewContext(
    readFileSync(join(f.extensionPath, 'background.js'), 'utf8'),
    {
      browser,
      AbortSignal,
      TextEncoder,
      Date: { now: () => 10_000 },
      setTimeout: (callback: () => Promise<void>) => {
        tick = callback;
      },
      fetch: async (_url: string, options: RequestInit) => {
        f.exchange(JSON.parse(String(options.body)));
        return { ok: true, json: async () => ({}) };
      },
    },
  );
  for (let n = 0; n < 30 && !tick; n++) {
    await Bun.sleep(1);
  }
  expect(tick).toBeDefined();
  expect(settled).toBe(false);
  await tick!();
  expect(await waiting).toMatchObject({
    outerWidth: 1180,
    viewportWidth: 1180,
    zoom: 1,
  });
});

test('the generated background script labels every window and restores a selected minimized page', async () => {
  const f = fixture();
  const updates: unknown[] = [],
    settings: unknown[] = [],
    posts: Record<string, any>[] = [],
    events = new Map<string, (...args: any[]) => unknown>();
  const native = structuredClone(f.inventory.windows);
  let acceptFocus = true;
  let tick: (() => Promise<void>) | undefined;
  const browser = {
    windows: {
      getAll: async () => structuredClone(native),
      get: async (id: number) =>
        structuredClone(native.find((window) => window.id === id)),
      getLastFocused: async () => native[1],
      update: async (
        id: number,
        value: { focused?: boolean; state?: string },
      ) => {
        updates.push([id, value]);
        if (value.focused && acceptFocus) {
          for (const window of native) {
            window.focused = window.id === id;
          }
        }
        if (value.state) {
          native.find((window) => window.id === id)!.state = value.state;
        }
      },
      onCreated: {
        addListener: (fn: (...args: any[]) => unknown) =>
          events.set('created', fn),
      },
      onFocusChanged: {
        addListener: (fn: (...args: any[]) => unknown) =>
          events.set('focus', fn),
      },
    },
    tabs: {
      update: async (id: number, value: unknown) => {
        updates.push(['tab', id, value]);
      },
    },
    theme: {
      update: async (value: unknown) => {
        settings.push(value);
      },
    },
    browserAction: noopActions((name, value) => settings.push([name, value])),
  };
  let command: unknown = { id: 'focus-once', windowId: 2, tabId: 20 };
  runInNewContext(
    readFileSync(join(f.extensionPath, 'background.js'), 'utf8'),
    {
      browser,
      AbortSignal,
      TextEncoder,
      setTimeout: (fn: () => Promise<void>, delay: number) => {
        if (delay === 50) {
          return setTimeout(fn, 0);
        }
        tick = fn;
      },
      fetch: async (url: string, options: RequestInit) => {
        expect(url).toBe('http://127.0.0.1:9378/local-profile/window-bridge');
        expect(options.redirect).toBe('error');
        expect((options.headers as Record<string, string>).Authorization).toBe(
          'Bearer private-test-key',
        );
        posts.push(JSON.parse(String(options.body)));
        const current = command;
        command = undefined;
        return { ok: true, json: async () => ({ command: current }) };
      },
    },
  );
  for (let n = 0; n < 30 && !tick; n++) {
    await Bun.sleep(1);
  }
  expect(tick).toBeDefined();
  expect(updates).toContainEqual([2, { titlePreface: '[profile-02] ' }]);
  expect(updates).toContainEqual([1, { titlePreface: '[profile-02] ' }]);
  expect(updates.slice(-3)).toEqual([
    ['tab', 20, { active: true }],
    [2, { state: 'normal' }],
    [2, { focused: true }],
  ]);
  expect(settings).toContainEqual(['setBadgeText', { text: '02' }]);
  expect(settings).toContainEqual({
    colors: {
      frame: profileAppearance('profile-02').color,
      frame_inactive: profileAppearance('profile-02').color,
      tab_background_text: '#ffffff',
    },
  });
  expect(posts[0]!.windows[0].id).toBe(1);
  await tick!();
  expect(posts[1]!.acknowledgement).toEqual({ id: 'focus-once', error: null });
  native.push({
    id: 3,
    title: 'New window',
    focused: false,
    state: 'normal',
    tabs: [],
  });
  events.get('created')!(native[2]);
  await tick!();
  expect(updates).toContainEqual([3, { titlePreface: '[profile-02] ' }]);
  acceptFocus = false;
  for (const window of native) {
    window.focused = false;
  }
  command = { id: 'os-denied', windowId: 1 };
  await tick!();
  await tick!();
  expect(posts.at(-1)!.acknowledgement.error).toContain('foreground');
  const longSecret = 'sensitive-password'.repeat(40),
    longUrl = `https://private-user:${longSecret}@example.test/`;
  native[0]!.title = 'Title ' + longSecret;
  native[0]!.tabs[0]!.title = 'Page ' + longSecret;
  native[0]!.tabs[0]!.url = longUrl;
  await tick!();
  const sent = posts
    .at(-1)!
    .windows.find((window: { id: number }) => window.id === native[0]!.id);
  expect(sent.title).toBe('Title ' + longSecret);
  expect(sent.tabs[0].title).toBe('Page ' + longSecret);
  expect(sent.tabs[0].url).toBe(longUrl);
  f.exchange(posts.at(-1));
  expect(
    f.snapshot().windows.find((window) => window.id === native[0]!.id)!.tabs[0]!
      .url,
  ).toBe(longUrl);
  native.splice(
    0,
    native.length,
    ...Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      focused: false,
      state: 'normal',
      title: '長いタイトル'.repeat(100),
      tabs: [
        {
          id: index + 1,
          title: '長いタイトル'.repeat(100),
          url: 'https://example.com/' + '長いパス'.repeat(200),
          active: true,
        },
      ],
    })),
  );
  await tick!();
  expect(
    new TextEncoder().encode(JSON.stringify(posts.at(-1))).length,
  ).toBeLessThanOrEqual(90_000);
  expect(posts.at(-1)!.error).toContain('shortened');
});
