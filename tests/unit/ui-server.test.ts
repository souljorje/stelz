import { afterEach, describe, expect, test } from 'bun:test';
import { connect } from 'node:net';

import type {
  UiAction,
  UiModel,
  UiProfile,
  UiSnapshot,
} from '#src/api/contracts.ts';
import {
  createUiApp,
  createUiServer,
  createUiSessionState,
} from '#src/api/ui-server.ts';
import { isTypingMode } from '#src/browser/typing.ts';

function profile(id = 'profile-02'): UiProfile {
  return {
    id,
    name: id,
    port: 9378,
    storage: 'native',
    typingMode: 'balanced',
    phase: 'stopped',
    restartToUpdate: false,
    instanceId: null,
    typing: {
      revision: 'typing-revision-1',
      mode: null,
      defaultMode: 'balanced',
    },
    allowScripts: false,
    allowFiles: false,
    humanHandoff: false,
    exitIp: null,
    checkedAt: null,
    fixedIpVerified: false,
    controller: null,
    windowControls: { available: false, reason: null },
    supervisorPid: null,
    serverPid: null,
    ownership: null,
    fingerprintSha256: null,
    engineSha256: null,
    error: null,
    controlError: null,
    configurationError: null,
    network: {
      revision: 'revision-1',
      proxyEnv: null,
      expectedIPEnv: null,
      proxyDisplay: null,
      proxyConfigured: false,
      expectedIp: '',
      proxyReadOnly: false,
      expectedIpReadOnly: false,
    },
  };
}

function fixture(
  lifecycle?: (action: UiAction, id: string) => Promise<unknown>,
  onShutdown?: () => void,
) {
  const profiles = [profile('profile-01'), profile()];
  let reads = 0;
  const calls: string[] = [];
  const snapshot: UiSnapshot = {
    home: '/isolated/stelz',
    version: 'test',
    upstreamVersion: 'test',
    initialized: true,
    setup: true,
    catalogRevision: 'a'.repeat(64),
    profiles,
    updatedAt: new Date().toISOString(),
  };
  const model: UiModel = {
    async snapshot() {
      reads++;
      return structuredClone(snapshot);
    },
    async hasProfile(id) {
      return profiles.some((profile) => profile.id === id);
    },
    async summary(id) {
      return structuredClone(profiles.find((profile) => profile.id === id));
    },
    async detail(id) {
      const found = profiles.find((profile) => profile.id === id);
      if (!found) {
        throw Object.assign(Error('Unknown profile.'), { status: 404 });
      }
      return {
        profile: structuredClone(found),
        directory: `${snapshot.home}/profiles/${id}`,
        device: { version: null, properties: [] },
        logs: { server: '', supervisor: '' },
        mcpCommand: 'stelz mcp',
      };
    },
    async diagnostics() {
      return {
        home: snapshot.home,
        initialized: true,
        setup: true,
        node: true,
        browserExecutable: true,
        profiles: [],
      };
    },
    async updateNetwork(id, update) {
      if (update.revision !== 'revision-1') {
        throw Object.assign(
          Error('Configuration changed. Reload before saving.'),
          { status: 409 },
        );
      }
      calls.push(`save:${id}`);
      return profile(id);
    },
    async updateTyping(id, update) {
      if (
        update.revision !== 'typing-revision-1' ||
        (update.mode !== null && !isTypingMode(update.mode))
      ) {
        throw Object.assign(Error('Typing input is invalid.'), { status: 400 });
      }
      calls.push(`typing:${id}`);
      const row = profile(id);
      return {
        ...row,
        typingMode: update.mode ?? row.typing.defaultMode,
        typing: { ...row.typing, mode: update.mode },
      };
    },
    async updateScripts(id, update) {
      if (
        typeof update.allow !== 'boolean' ||
        Object.keys(update).length !== 1
      ) {
        throw Object.assign(Error('Scripts input is invalid.'), {
          status: 400,
        });
      }
      calls.push(`scripts:${id}:${update.allow}`);
      return { ...profile(id), allowScripts: update.allow };
    },
    async updateFiles(id, update) {
      calls.push(`files:${id}:${update.allow}`);
      return { ...profile(id), allowFiles: update.allow === true };
    },
    async updateHandoff(id, update) {
      calls.push(`handoff:${id}:${update.allow}`);
      return { ...profile(id), humanHandoff: update.allow === true };
    },
    async renameProfile(id, update) {
      if (
        update.revision !== snapshot.catalogRevision ||
        typeof update.name !== 'string'
      ) {
        throw Object.assign(
          Error('Profiles changed. Refresh before continuing.'),
          { status: 409 },
        );
      }
      const row = profiles.find((profile) => profile.id === id);
      if (!row) {
        throw Object.assign(Error('Unknown profile.'), { status: 404 });
      }
      calls.push(`rename:${id}`);
      row.name = update.name;
      return structuredClone(row);
    },
    async createProfile(input) {
      if (typeof input.id !== 'string') {
        throw Error('Expected a profile ID.');
      }
      calls.push(`create:${input.id}`);
      const row = profile(input.id);
      profiles.push(row);
      return row;
    },
    async deleteProfile(id) {
      calls.push(`delete:${id}`);
      profiles.splice(
        profiles.findIndex((row) => row.id === id),
        1,
      );
    },
  };
  const sessionState = createUiSessionState();
  const ui = createUiServer({
    port: 0,
    model,
    sessionState,
    assets: {
      '/': { body: '<!doctype html><title>stelz</title>', type: 'text/html' },
      '/app.js': { body: 'export {};', type: 'text/javascript' },
    },
    lifecycle:
      lifecycle ??
      (async (action, id) => {
        calls.push(`${action}:${id}`);
        profiles.find((profile) => profile.id === id)!.phase =
          action === 'start'
            ? 'ready'
            : action === 'stop'
              ? 'stopped'
              : 'paused';
      }),
    onShutdown,
  });
  cleanup.push(ui.stop);
  const token = new URLSearchParams(new URL(ui.launchUrl).hash.slice(1)).get(
    'token',
  )!;
  const request = (path: string, init?: RequestInit) =>
    fetch(`${ui.url}${path}`, init);
  async function authenticate() {
    const response = await request('/api/session', {
      method: 'POST',
      headers: { Origin: ui.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(response.status).toBe(200);
    const setCookie = response.headers.get('set-cookie')!;
    return {
      Cookie: setCookie.split(';')[0]!,
      Origin: ui.url,
      'Content-Type': 'application/json',
    };
  }
  return {
    ...ui,
    model,
    sessionState,
    request,
    authenticate,
    token,
    calls,
    get reads() {
      return reads;
    },
  };
}

const cleanup: (() => unknown)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) {
    stop();
  }
});

test('write routes dispatch one call to the model and return the saved profile', async () => {
  const f = fixture(),
    auth = await f.authenticate(),
    revision = 'a'.repeat(64),
    id = '/api/profiles/profile-02';
  for (const [method, path, payload, status, expected] of [
    [
      'POST',
      '/api/profiles',
      { id: 'work', revision },
      201,
      { id: 'work', phase: 'stopped' },
    ],
    [
      'PUT',
      `${id}/network`,
      { revision: 'revision-1' },
      200,
      { id: 'profile-02' },
    ],
    [
      'PUT',
      `${id}/typing`,
      { revision: 'typing-revision-1', mode: 'keyboard' },
      200,
      { typingMode: 'keyboard' },
    ],
    ['PUT', `${id}/scripts`, { allow: true }, 200, { allowScripts: true }],
    [
      'PUT',
      `${id}/files`,
      { allow: true },
      200,
      { allowFiles: true, allowScripts: false },
    ],
    ['PUT', `${id}/handoff`, { allow: true }, 200, { humanHandoff: true }],
    [
      'PATCH',
      id,
      { revision, name: 'Work profile' },
      200,
      { name: 'Work profile' },
    ],
  ] as const) {
    const response = await f.request(path, {
      method,
      headers: { ...auth, 'Content-Type': 'Application/JSON; charset=UTF-8' },
      body: JSON.stringify(payload),
    });
    expect(response.status, path).toBe(status);
    expect(
      ((await response.json()) as { profile: UiProfile }).profile,
    ).toMatchObject(expected);
  }
  expect(f.calls).toEqual([
    'create:work',
    'save:profile-02',
    'typing:profile-02',
    'scripts:profile-02:true',
    'files:profile-02:true',
    'handoff:profile-02:true',
    'rename:profile-02',
  ]);
});

test('profile deletion requires exactly one bounded revision', async () => {
  const f = fixture(),
    auth = await f.authenticate(),
    revision = 'a'.repeat(64);
  for (const body of [
    '{}',
    '{"revision":"invalid"}',
    JSON.stringify({ revision, force: true }),
  ]) {
    expect(
      (
        await f.request('/api/profiles/profile-02', {
          method: 'DELETE',
          headers: auth,
          body,
        })
      ).status,
    ).toBe(400);
  }
  expect(f.calls).toEqual([]);
  const deleted = await f.request('/api/profiles/profile-02', {
    method: 'DELETE',
    headers: auth,
    body: JSON.stringify({ revision }),
  });
  expect(await deleted.json()).toEqual({ deleted: true });
  expect(f.calls).toEqual(['delete:profile-02']);
});

test('profile rename exposes pending state and excludes other writes and UI shutdown', async () => {
  const f = fixture(),
    auth = await f.authenticate(),
    path = '/api/profiles/profile-02';
  let finish!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const operation = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const rename = f.model.renameProfile;
  f.model.renameProfile = async (id, update) => {
    entered();
    await operation;
    return rename(id, update);
  };
  const body = JSON.stringify({
    revision: 'a'.repeat(64),
    name: 'Current name',
  });
  const first = f.request(path, { method: 'PATCH', headers: auth, body });
  await started;
  try {
    const snapshot = await (
      await f.request('/api/state', { headers: auth })
    ).json();
    const detail = await (await f.request(path, { headers: auth })).json();
    expect(snapshot.profiles[1].pendingAction).toBe('rename');
    expect(detail.profile.pendingAction).toBe('rename');
    expect(f.sessionState.activeMutations).toBe(1);
    for (const [suffix, method, payload] of [
      ['', 'PATCH', { revision: 'a'.repeat(64), name: 'Duplicate' }],
      ['', 'DELETE', { revision: 'a'.repeat(64) }],
      ['/network', 'PUT', { revision: 'revision-1' }],
      ['/typing', 'PUT', { revision: 'typing-revision-1', mode: 'keyboard' }],
      ['/scripts', 'PUT', { allow: true }],
      ['/files', 'PUT', { allow: true }],
      ['/actions', 'POST', { action: 'start' }],
      ['/window', 'POST', { instanceId: 'existing' }],
    ] as const) {
      expect(
        (
          await f.request(path + suffix, {
            method,
            headers: auth,
            body: JSON.stringify(payload),
          })
        ).status,
      ).toBe(409);
    }
    expect(
      (
        await f.request('/api/shutdown', {
          method: 'POST',
          headers: auth,
          body: '{}',
        })
      ).status,
    ).toBe(409);
    expect(f.sessionState.ended).toBe(false);
    expect(f.calls).toEqual([]);
  } finally {
    finish();
  }
  expect((await first).status).toBe(200);
  expect(f.sessionState.activeMutations).toBe(0);
  const snapshot = await (
    await f.request('/api/state', { headers: auth })
  ).json();
  expect(snapshot.profiles[1]).toMatchObject({ name: 'Current name' });
  expect(snapshot.profiles[1].pendingAction).toBeUndefined();
  expect(f.calls).toEqual(['rename:profile-02']);
});

describe('local UI session boundary', () => {
  test('serves offline assets with restrictive headers and requires a session for state', async () => {
    const f = fixture();
    expect(f.server.hostname).toBe('127.0.0.1');
    const page = await f.request('/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain(
      "frame-ancestors 'none'",
    );
    expect(page.headers.get('content-security-policy')).not.toContain(
      'unsafe-inline',
    );
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await page.text()).not.toContain(f.token);
    expect((await f.request('/api/state')).status).toBe(401);
    expect(f.reads).toBe(0);
    expect((await f.request('/src/config.ts')).status).toBe(404);
    expect((await f.request('/%2e%2e/profiles.json')).status).toBe(404);
    expect((await f.request('/app.js', { method: 'POST' })).status).toBe(405);
  });

  test('exchanges the one-use launch token for an HttpOnly strict session', async () => {
    const f = fixture();
    const session = await f.request('/api/session', {
      method: 'POST',
      headers: { Origin: f.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: f.token }),
    });
    const cookie = session.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const auth = { Cookie: cookie.split(';')[0]! };
    expect((await f.request('/api/state', { headers: auth })).status).toBe(200);
    expect(
      (
        await f.request('/api/session', {
          method: 'POST',
          headers: { Origin: f.url, 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: f.token }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await f.request('/api/state', {
          headers: { Cookie: 'stelz_ui_1=wrong' },
        })
      ).status,
    ).toBe(401);
  });

  test('rejects cross-origin and DNS-rebinding requests before model access', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    expect(
      (
        await f.request('/api/state', {
          headers: { ...auth, Host: 'attacker.example' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request('/api/state', {
          headers: { ...auth, Origin: 'http://127.0.0.1:8000' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request('/api/profiles/profile-02/actions', {
          method: 'POST',
          headers: { Cookie: auth.Cookie, 'Content-Type': 'application/json' },
          body: '{"action":"start"}',
        })
      ).status,
    ).toBe(403);
    expect(f.reads).toBe(0);
    expect(f.calls).toEqual([]);
  });

  test('bounds and validates request bodies before dispatch', async () => {
    const f = fixture(),
      auth = await f.authenticate(),
      path = '/api/profiles/profile-02/actions';
    for (const body of [
      '[]',
      'null',
      '{',
      '{"action":"acquire"}',
      '{"action":"start","command":"rm"}',
    ]) {
      expect(
        (await f.request(path, { method: 'POST', headers: auth, body })).status,
      ).toBe(400);
    }
    expect(
      (
        await f.request(path, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'text/plain' },
          body: '{"action":"start"}',
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await f.request(path, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ action: 'start', extra: 'a'.repeat(20_000) }),
        })
      ).status,
    ).toBe(413);
    expect(f.calls).toEqual([]);
  });

  test('bounds streamed bodies even when content-length declares a smaller size', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20_000).fill(32));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await f.app.fetch(
      new Request(`${f.url}/api/profiles/profile-02/actions`, {
        method: 'POST',
        headers: { ...auth, Host: new URL(f.url).host, 'Content-Length': '1' },
        body,
      }),
      { origin: f.url },
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: 'The request is too large.',
    });
    expect(cancelled).toBe(true);
    expect(f.calls).toEqual([]);
  });

  test('encoded paths cannot bypass exact API, profile, or bundled-asset matching', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    for (const path of [
      '/api/profiles/%69dentity-02',
      '/api/profiles/profile%2D02',
      '/api/profiles/Profile-02',
      '/api%2Fstate',
      '/%61pp.js',
      '/app%2Ejs',
    ]) {
      expect((await f.request(path, { headers: auth })).status).toBe(404);
    }
    const invalidSession = await f.request('/api/sess%69on', {
      method: 'POST',
      headers: { Origin: f.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: f.token }),
    });
    expect(invalidSession.status).toBe(401);
    expect(f.reads).toBe(0);
    expect(f.calls).toEqual([]);
  });

  test('HEAD serves assets and rejects known API paths without reading or changing profiles', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    for (const [path, status, allow] of [
      ['/', 200, null],
      ['/app.js', 200, null],
      ['/api/state', 405, 'GET'],
      ['/api/diagnostics', 405, 'GET'],
      ['/api/missing', 404, null],
      ['/api/session', 405, 'POST'],
      ['/api/profiles/profile-02', 405, 'GET, PATCH, DELETE'],
      ['/api/profiles/profile-02/actions', 405, 'POST'],
      ['/api/profiles/profile-02/network', 405, 'PUT'],
      ['/api/profiles/profile-02/windows', 405, 'GET'],
      [
        '/api/profile-transfers/12345678-1234-4123-8123-123456789012/download',
        405,
        'GET',
      ],
    ] as const) {
      const response = await f.request(path, { method: 'HEAD', headers: auth });
      expect(response.status).toBe(status);
      expect(response.headers.get('allow')).toBe(allow);
      expect(await response.text()).toBe('');
    }
    expect(f.reads).toBe(0);
    expect(f.calls).toEqual([]);
  });

  test('unsupported methods on known API paths return 405 with the supported methods', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    for (const [path, method, status, allow] of [
      ['/api/state', 'POST', 405, 'GET'],
      ['/api/diagnostics', 'PUT', 405, 'GET'],
      ['/api/profiles', 'GET', 405, 'POST'],
      ['/api/profiles/unknown', 'GET', 404, null],
      ['/api/profiles/profile%2D02', 'POST', 404, null],
    ] as const) {
      const response = await f.request(path, { method, headers: auth });
      expect(response.status, path).toBe(status);
      expect(response.headers.get('allow')).toBe(allow);
    }
    expect(f.calls).toEqual([]);
  });

  test('middleware keeps security headers and sanitized JSON on routing and application errors', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    f.model.diagnostics = async () => {
      throw Error(
        'Failed http://private-reader:private-password@proxy.example:8000',
      );
    };
    const responses = [
      await f.request('/api/state'),
      await f.request('/', { headers: { Host: 'attacker.example' } }),
      await f.request('/api/missing', { headers: auth }),
      await f.request('/api/profiles/profile-02/actions', { headers: auth }),
      await f.request('/api/diagnostics', { headers: auth }),
    ];
    expect(responses.map((response) => response.status)).toEqual([
      401, 403, 404, 405, 500,
    ]);
    for (const response of responses) {
      expect(response.headers.get('content-type')).toContain(
        'application/json',
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'none'",
      );
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('cross-origin-resource-policy')).toBe(
        'same-origin',
      );
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      const value = await response.text();
      expect(value).not.toContain('private-reader');
      expect(value).not.toContain('private-password');
    }
  });
});

describe('local UI lifecycle', () => {
  test('shutdown accepts only a POST with an empty body', async () => {
    const f = fixture(),
      auth = await f.authenticate(),
      path = '/api/shutdown';
    const get = await f.request(path, { headers: auth });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    expect(
      (
        await f.request(path, {
          method: 'POST',
          headers: auth,
          body: '{"force":true}',
        })
      ).status,
    ).toBe(400);
    expect(f.sessionState.ended).toBe(false);
    expect((await f.request('/api/state', { headers: auth })).status).toBe(200);
    expect(f.calls).toEqual([]);
  });

  test('shutdown acknowledges, expires the cookie, revokes shared sessions, and closes the listener without browser actions', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    const response = await f.request('/api/shutdown', {
      method: 'POST',
      headers: auth,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ stopped: true });
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(f.sessionState.ended).toBe(true);
    expect(f.sessionState.bootstrapToken).toBeNull();
    const app = createUiApp({
      model: f.model,
      sessionState: f.sessionState,
      assets: {},
    });
    const headers = { ...auth, Host: new URL(f.url).host };
    for (const path of ['/api/state', '/api/session']) {
      const request = new Request(
        `${f.url}${path}`,
        path === '/api/session'
          ? {
              method: 'POST',
              headers,
              body: JSON.stringify({ token: f.token }),
            }
          : { headers },
      );
      expect((await app.fetch(request, { origin: f.url })).status).toBe(401);
    }
    const deadline = Date.now() + 2000;
    let closed = false;
    while (Date.now() < deadline) {
      try {
        await f.request('/');
      } catch {
        closed = true;
        break;
      }
      await Bun.sleep(10);
    }
    expect(closed).toBe(true);
    expect(f.calls).toEqual([]);
    expect(f.reads).toBe(0);
  });

  test('shutdown drains responses before closing keep-alive sockets and notifying the CLI', async () => {
    let notifications = 0;
    const f = fixture(undefined, () => {
        notifications++;
      }),
      auth = await f.authenticate();
    const idle = connect({
      host: '127.0.0.1',
      port: Number(new URL(f.url).port),
    });
    cleanup.push(() => idle.destroy());
    let idleClosed = false,
      idleResponse = '';
    idle.once('close', () => {
      idleClosed = true;
    });
    const ready = new Promise<void>((resolve, reject) => {
      idle.on('data', (chunk) => {
        idleResponse += chunk.toString();
        if (idleResponse.endsWith('<!doctype html><title>stelz</title>')) {
          resolve();
        }
      });
      idle.once('error', reject);
    });
    idle.write(
      `GET / HTTP/1.1\r\nHost: ${new URL(f.url).host}\r\nConnection: keep-alive\r\n\r\n`,
    );
    await ready;
    expect(idleResponse).toContain('HTTP/1.1 200');
    expect(idleClosed).toBe(false);

    let finish!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const responseDone = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const snapshot = f.model.snapshot;
    f.model.snapshot = async () => {
      entered();
      await responseDone;
      return snapshot();
    };
    const observation = f.request('/api/state', { headers: auth });
    void observation.catch(() => {});
    await started;
    try {
      const response = await f.request('/api/shutdown', {
        method: 'POST',
        headers: auth,
        body: '{}',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ stopped: true });
      await Bun.sleep(40);
      expect(notifications).toBe(0);
      expect(f.server.pendingRequests).toBe(1);
    } finally {
      finish();
    }
    const response = await observation;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ home: '/isolated/stelz' });

    const deadline = Date.now() + 2000;
    while ((!idleClosed || !notifications) && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(idleClosed).toBe(true);
    expect(notifications).toBe(1);
    expect(f.calls).toEqual([]);
    expect(f.reads).toBe(1);
    const fresh = connect({
      host: '127.0.0.1',
      port: Number(new URL(f.url).port),
    });
    cleanup.push(() => fresh.destroy());
    const refused = await new Promise<boolean>((resolve) => {
      fresh.once('error', (error) =>
        resolve((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'),
      );
      fresh.once('connect', () => resolve(false));
    });
    expect(refused).toBe(true);
  });

  for (const operation of ['start', 'create'] as const) {
    test(`shutdown refuses while a ${operation} operation is active`, async () => {
      let finish!: () => void, entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const operationDone = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const wait = async () => {
        entered();
        await operationDone;
      };
      const f = fixture(wait),
        auth = await f.authenticate();
      if (operation === 'create') {
        f.model.createProfile = async (input) => {
          await wait();
          return profile(String(input.id));
        };
      }
      const first = f.request(
        operation === 'start'
          ? '/api/profiles/profile-02/actions'
          : '/api/profiles',
        {
          method: 'POST',
          headers: auth,
          body: JSON.stringify(
            operation === 'start' ? { action: 'start' } : { id: 'new' },
          ),
        },
      );
      await started;
      try {
        const response = await f.request('/api/shutdown', {
          method: 'POST',
          headers: auth,
          body: '{}',
        });
        expect(response.status).toBe(409);
        expect(f.sessionState.ended).toBe(false);
        expect(f.sessionState.activeMutations).toBe(1);
      } finally {
        finish();
      }
      expect((await first).ok).toBe(true);
      expect(f.sessionState.activeMutations).toBe(0);
      expect(
        (
          await f.request('/api/shutdown', {
            method: 'POST',
            headers: auth,
            body: '{}',
          })
        ).status,
      ).toBe(200);
    });
  }

  test('observations and closing the UI never change controller or browser lifetime', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    for (const path of [
      '/api/state',
      '/api/profiles/profile-02',
      '/api/diagnostics',
    ]) {
      expect((await f.request(path, { headers: auth })).status).toBe(200);
    }
    f.stop();
    expect(f.calls).toEqual([]);
  });

  test('only dispatches explicit supported lifecycle actions for known profiles', async () => {
    const f = fixture(),
      auth = await f.authenticate();
    for (const action of [
      'start',
      'pause',
      'resume',
      'recheck',
      'release',
      'stop',
    ]) {
      const response = await f.request('/api/profiles/profile-02/actions', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ action }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).profile.id).toBe('profile-02');
    }
    expect(f.calls).toEqual(
      ['start', 'pause', 'resume', 'recheck', 'release', 'stop'].map(
        (action) => `${action}:profile-02`,
      ),
    );
    expect(
      (
        await f.request('/api/profiles/unknown/actions', {
          method: 'POST',
          headers: auth,
          body: '{"action":"start"}',
        })
      ).status,
    ).toBe(404);
    expect(f.calls).toHaveLength(6);
    expect(f.reads).toBe(0);
  });

  test('preserves model conflicts, hides URL credentials in action errors, and releases the pending operation', async () => {
    const f = fixture(async () => {
        throw Error(
          'Proxy failed: http://username:password@proxy.example:8000',
        );
      }),
      auth = await f.authenticate();
    const conflict = await f.request('/api/profiles/profile-02/network', {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ revision: 'old' }),
    });
    expect(conflict.status).toBe(409);
    const action = await f.request('/api/profiles/profile-02/actions', {
      method: 'POST',
      headers: auth,
      body: '{"action":"start"}',
    });
    expect(action.status).toBe(409);
    const text = await action.text();
    expect(text).not.toContain('username');
    expect(text).not.toContain('password');
    expect(f.sessionState.activeMutations).toBe(0);
    expect(f.sessionState.pending.size).toBe(0);
    expect(f.calls).toEqual([]);
  });
});

test('UI window routes require a current lifetime and an exclusive operation', async () => {
  const state = createUiSessionState();
  const model = {
    hasProfile: async (id) => id === 'profile-02',
    summary: async (id) =>
      id === 'profile-02'
        ? { ...profile(id), instanceId: 'lifetime-a', phase: 'ready' }
        : undefined,
  } satisfies Pick<UiModel, 'hasProfile' | 'summary'> as UiModel;
  const calls: unknown[] = [];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = createUiApp({
    model,
    assets: {},
    sessionState: state,
    windows: {
      async list(id) {
        calls.push(['list', id]);
        return {
          profileId: id,
          instanceId: 'lifetime-a',
          available: true,
          reason: null,
          updatedAt: null,
          windows: [],
        };
      },
      async show(id, selection) {
        calls.push(['show', id, selection]);
        await wait;
      },
    },
  });
  const origin = 'http://127.0.0.1:9380',
    path = '/api/profiles/profile-02/window';
  const auth = {
    Host: '127.0.0.1:9380',
    Origin: origin,
    'Content-Type': 'application/json',
    Cookie: 'stelz_ui_9380=' + state.session,
  };
  const request = (url: string, method = 'GET', body?: unknown) =>
    app.fetch(
      new Request(origin + url, {
        method,
        headers: auth,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { origin },
    );
  expect((await request(path, 'POST', { instanceId: 'older' })).status).toBe(
    409,
  );
  expect(
    (await request(path, 'POST', { instanceId: 'lifetime-a', windowId: '2' }))
      .status,
  ).toBe(400);
  expect((await request(path, 'GET')).status).toBe(405);
  expect(calls).toEqual([]);
  expect((await request(path + 's')).status).toBe(200);
  const show = request(path, 'POST', { instanceId: 'lifetime-a', windowId: 2 });
  for (let n = 0; n < 20 && calls.length < 2; n++) {
    await Bun.sleep(1);
  }
  expect(
    (await request(path, 'POST', { instanceId: 'lifetime-a' })).status,
  ).toBe(409);
  release();
  expect((await show).status).toBe(200);
  expect(calls).toEqual([
    ['list', 'profile-02'],
    ['show', 'profile-02', { instanceId: 'lifetime-a', windowId: 2 }],
  ]);
});
