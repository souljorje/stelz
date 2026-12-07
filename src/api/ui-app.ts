import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

import { type Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { methodNotAllowed } from 'hono/method-not-allowed';
import { matchedRoutes } from 'hono/route';

import { LocationError } from '#src/browser/location.ts';
import { ROOT } from '#src/profiles/config.ts';
import { runLifecycle } from '#src/runtime/operations.ts';

import { UI_ACTIONS, type UiAction, type UiModel } from './contracts.ts';
import { mediaType } from './media-type.ts';
import {
  createProfileTransferManager,
  type ProfileTransferManager,
} from './profile-transfers.ts';
import { createUiModel, redactUiText } from './ui-model.ts';
import { createWindowModel, type WindowModel } from './window-model.ts';

type Asset = { body: string | Uint8Array<ArrayBuffer>; type: string };
export type UiSessionState = {
  bootstrapToken: string | null;
  session: string;
  pending: Map<
    string,
    | UiAction
    | 'save'
    | 'typing'
    | 'scripts'
    | 'files'
    | 'handoff'
    | 'rename'
    | 'delete'
    | 'show'
    | 'export'
  >;
  activeMutations: number;
  ended: boolean;
};
export type UiAppOptions = {
  assetsDir?: string;
  assets?: Record<string, Asset>;
  sessionState?: UiSessionState;
  model?: UiModel;
  windows?: WindowModel;
  lifecycle?: (
    action: UiAction,
    id: string,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  transfers?: ProfileTransferManager;
};

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export class UiHttpError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

function equalSecret(a: string, b: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function loadAssets(root: string): Record<string, Asset> {
  if (!existsSync(join(root, 'index.html'))) {
    throw Error('UI assets are missing. Run bun run build before stelz ui.');
  }
  const assets: Record<string, Asset> = {};
  function visit(folder: string, prefix = '') {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        throw Error('UI assets must not contain symbolic links.');
      }
      const name = `${prefix}/${entry.name}`,
        path = join(folder, entry.name);
      if (entry.isDirectory()) {
        visit(path, name);
      } else if (entry.isFile() && contentTypes[extname(entry.name)]) {
        assets[name] = {
          body: readFileSync(path),
          type: contentTypes[extname(entry.name)]!,
        };
      }
    }
  }
  visit(root);
  assets['/'] = assets['/index.html']!;
  return assets;
}

async function readJson(request: Request, limit = 16_384): Promise<JsonObject> {
  if (mediaType(request) !== 'application/json') {
    throw new UiHttpError('Send application/json.', 415);
  }
  if (Number(request.headers.get('content-length')) > limit) {
    throw new UiHttpError('The request is too large.', 413);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = request.body?.getReader();
  if (!reader) {
    throw new UiHttpError('A JSON object is required.');
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new UiHttpError('The request is too large.', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new UiHttpError('The request must contain valid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UiHttpError('A JSON object is required.');
  }
  return value as JsonObject;
}

export function createUiSessionState(): UiSessionState {
  return {
    bootstrapToken: randomBytes(32).toString('hex'),
    session: randomBytes(32).toString('hex'),
    pending: new Map(),
    activeMutations: 0,
    ended: false,
  };
}

type UiEnvironment = { Bindings: { origin: string; onShutdown?: () => void } };
type JsonObject = Record<string, unknown>;

function jsonBody<T>(parse: (body: JsonObject) => T, limit?: number) {
  return createMiddleware<UiEnvironment & { Variables: { body: T } }>(
    async (c, next) => {
      c.set('body', parse(await readJson(c.req.raw, limit)));
      await next();
    },
  );
}

const jsonObject = jsonBody((body) => body);
const bulkJsonObject = jsonBody((body) => body, 16 * 1024 ** 2);
const windowIndex = (value: unknown): value is number | undefined =>
  value === undefined ||
  (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500;
const errorStatuses = new Set<number>([400, 401, 403, 404, 409, 413, 415]);
const profilePath = '/api/profiles/:id{[a-z][a-z0-9-]{0,63}}';
const notFound = (c: Context<UiEnvironment>) =>
  c.json({ error: 'Not found.' }, 404);
const methodNotAllowedResponse = (c: Context<UiEnvironment>, allow: string) =>
  c.json({ error: 'Method not allowed.' }, 405, { Allow: allow });
const cookieName = (origin: string) => 'stelz_ui_' + new URL(origin).port;

function errorResponse(c: Context<UiEnvironment>, error: unknown) {
  if (error instanceof LocationError) {
    return c.json({ error: error.message, location: error.location }, 409);
  }
  const value = error as { status?: unknown; message?: unknown } | null;
  const status =
    typeof value?.status === 'number' && errorStatuses.has(value.status)
      ? (value.status as ErrorStatus)
      : 500;
  return c.json(
    {
      error: redactUiText(
        typeof value?.message === 'string'
          ? value.message
          : 'The request failed.',
      ),
    },
    status,
  );
}

export function createUiApp(options: UiAppOptions = {}) {
  const model = options.model ?? createUiModel();
  const windows = options.windows ?? createWindowModel();
  const lifecycle = options.lifecycle ?? runLifecycle;
  const assets =
    options.assets ?? loadAssets(options.assetsDir ?? join(ROOT, 'dist', 'ui'));
  const state = options.sessionState ?? createUiSessionState(),
    pending = state.pending;
  const transfers =
    options.transfers ??
    createProfileTransferManager({
      busy: (delta) => {
        state.activeMutations += delta;
      },
      reserve: (ids) => {
        if (ids.some((id) => pending.has(id))) {
          throw new UiHttpError(
            "Wait for the selected profiles' current operations before exporting.",
            409,
          );
        }
        for (const id of ids) {
          pending.set(id, 'export');
        }
      },
      release: (ids) => {
        for (const id of ids) {
          if (pending.get(id) === 'export') {
            pending.delete(id);
          }
        }
      },
      redact: redactUiText,
    });
  // Keep the exact URL paths used by the asset map and profile ID validation.
  const app = new Hono<UiEnvironment>({
    getPath: (request) => new URL(request.url).pathname,
  });

  async function exclusive<T>(
    id: string,
    action:
      | UiAction
      | 'save'
      | 'typing'
      | 'scripts'
      | 'files'
      | 'handoff'
      | 'rename'
      | 'delete'
      | 'show',
    run: () => Promise<T>,
  ) {
    if (pending.has(id)) {
      throw new UiHttpError(
        'An operation is already active for this profile. Wait for its result.',
        409,
      );
    }
    pending.set(id, action);
    try {
      return await run();
    } finally {
      pending.delete(id);
    }
  }

  app.onError((error, c) => errorResponse(c, error));
  app.use('*', async (c, next) => {
    try {
      if (c.req.header('host') !== new URL(c.env.origin).host) {
        throw new UiHttpError('The request host is not allowed.', 403);
      }
      await next();
    } catch (error) {
      c.res = errorResponse(c, error);
    }
    for (const [name, value] of Object.entries(headers)) {
      c.res.headers.set(name, value);
    }
  });
  app.use('/api/*', async (c, next) => {
    if (!c.req.path.startsWith('/api/')) {
      return next();
    }
    const suppliedOrigin = c.req.header('origin');
    if (suppliedOrigin && suppliedOrigin !== c.env.origin) {
      throw new UiHttpError('The request origin is not allowed.', 403);
    }
    if (
      !['GET', 'HEAD'].includes(c.req.method) &&
      suppliedOrigin !== c.env.origin
    ) {
      throw new UiHttpError('A same-origin request is required.', 403);
    }
    if (state.ended) {
      throw new UiHttpError(
        'The UI session has ended. Run stelz ui to start again.',
        401,
      );
    }
    if (c.req.path !== '/api/session') {
      const cookie = getCookie(c, cookieName(c.env.origin));
      if (
        !cookie ||
        cookie.length > 128 ||
        !equalSecret(cookie, state.session)
      ) {
        throw new UiHttpError('Open the launch URL printed by stelz ui.', 401);
      }
    }
    // Hono matches HEAD as GET. Reject it before model reads or ZIP downloads.
    if (c.req.method === 'HEAD') {
      const get = matchedRoutes(c).find((route) => route.method === 'GET');
      if (get) {
        const methods = app.routes
          .filter((route) => route.path === get.path && route.method !== 'ALL')
          .map((route) => route.method);
        return methodNotAllowedResponse(c, [...new Set(methods)].join(', '));
      }
    }
    const mutation =
      !['GET', 'HEAD'].includes(c.req.method) &&
      !['/api/session', '/api/shutdown'].includes(c.req.path);
    if (mutation) {
      state.activeMutations++;
    }
    try {
      await next();
    } finally {
      if (mutation) {
        state.activeMutations--;
      }
    }
  });
  app.use(
    '/api/*',
    methodNotAllowed({
      app,
      onMethodNotAllowed: (c, methods) =>
        methodNotAllowedResponse(
          c,
          methods.filter((method) => method !== 'HEAD').join(', '),
        ),
    }),
  );
  app.notFound(notFound);

  app.post('/api/session', jsonObject, (c) => {
    const body = c.var.body;
    if (
      Object.keys(body).some((key) => key !== 'token') ||
      typeof body.token !== 'string' ||
      body.token.length > 128 ||
      !state.bootstrapToken ||
      !equalSecret(body.token, state.bootstrapToken)
    ) {
      throw new UiHttpError('Open the launch URL printed by stelz ui.', 401);
    }
    state.bootstrapToken = null;
    setCookie(c, cookieName(c.env.origin), state.session, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
    });
    return c.json({ authenticated: true });
  });

  app.post('/api/shutdown', jsonObject, (c) => {
    if (Object.keys(c.var.body).length) {
      throw new UiHttpError('UI shutdown takes no arguments.');
    }
    if (state.activeMutations || pending.size) {
      throw new UiHttpError(
        'Wait for the current UI operation before turning off the UI.',
        409,
      );
    }
    state.ended = true;
    state.bootstrapToken = null;
    deleteCookie(c, cookieName(c.env.origin), {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
    });
    c.env.onShutdown?.();
    return c.json({ stopped: true });
  });

  const transferPath = '/api/profile-transfers/:transfer{[a-f0-9-]{36}}';
  // Bulk metadata has a separate bound. Ordinary JSON requests retain their 16 KiB limit.
  app.post('/api/profile-transfers', bulkJsonObject, async (c) =>
    c.json({ transfer: await transfers.create(c.var.body) }, 202),
  );
  app.get('/api/profile-transfers', (c) =>
    c.json({ transfers: transfers.list() }),
  );
  app.get(transferPath, (c) =>
    c.json({ transfer: transfers.status(c.req.param('transfer')) }),
  );
  app.delete(transferPath, async (c) =>
    c.json({ transfer: await transfers.cancel(c.req.param('transfer')) }),
  );
  app.put(`${transferPath}/archive`, async (c) =>
    c.json(
      { transfer: await transfers.upload(c.req.param('transfer'), c.req.raw) },
      202,
    ),
  );
  app.post(`${transferPath}/import`, bulkJsonObject, async (c) =>
    c.json(
      {
        transfer: await transfers.commit(c.req.param('transfer'), c.var.body),
      },
      202,
    ),
  );
  app.get(`${transferPath}/download`, (c) =>
    transfers.download(c.req.param('transfer')),
  );

  app.get('/api/state', async (c) => {
    const snapshot = await model.snapshot();
    return c.json({
      ...snapshot,
      profiles: snapshot.profiles.map((profile) => ({
        ...profile,
        ...(pending.has(profile.id)
          ? { pendingAction: pending.get(profile.id) }
          : {}),
      })),
    });
  });
  app.get('/api/diagnostics', async (c) => c.json(await model.diagnostics()));
  app.post('/api/profiles', jsonObject, async (c) =>
    c.json({ profile: await model.createProfile(c.var.body) }, 201),
  );

  app.get(profilePath, async (c) => {
    const id = c.req.param('id'),
      detail = await model.detail(id);
    return c.json({
      ...detail,
      profile: {
        ...detail.profile,
        ...(pending.has(id) ? { pendingAction: pending.get(id) } : {}),
      },
    });
  });
  app.patch(profilePath, jsonObject, async (c) => {
    const id = c.req.param('id');
    return c.json({
      profile: await exclusive(id, 'rename', () =>
        model.renameProfile(id, c.var.body),
      ),
    });
  });
  const profileRevision = jsonBody((body) => {
    if (
      Object.keys(body).length !== 1 ||
      typeof body.revision !== 'string' ||
      !/^[a-f\d]{64}$/.test(body.revision)
    ) {
      throw new UiHttpError('Supply the current profile revision.');
    }
    return body.revision;
  });
  app.delete(profilePath, profileRevision, async (c) => {
    const id = c.req.param('id');
    await exclusive(id, 'delete', () => model.deleteProfile(id, c.var.body));
    return c.json({ deleted: true });
  });

  const lifecycleAction = jsonBody((body) => {
    const action = UI_ACTIONS.find((action) => action === body.action);
    if (!action || Object.keys(body).length !== 1) {
      throw new UiHttpError('Select a supported lifecycle action.');
    }
    return action;
  });
  app.post(`${profilePath}/actions`, lifecycleAction, async (c) => {
    const id = c.req.param('id'),
      action = c.var.body;
    const profile = await exclusive(id, action, async () => {
      if (!(await model.hasProfile(id))) {
        throw new UiHttpError('Unknown profile.', 404);
      }
      try {
        await lifecycle(action, id, c.req.raw.signal);
      } catch (error) {
        if (error instanceof LocationError) {
          throw error;
        }
        throw new UiHttpError(redactUiText((error as Error).message), 409);
      }
      return model.summary(id);
    });
    return c.json({ profile });
  });
  app.put(`${profilePath}/network`, jsonObject, async (c) => {
    const id = c.req.param('id');
    return c.json({
      profile: await exclusive(id, 'save', () =>
        model.updateNetwork(id, c.var.body),
      ),
    });
  });
  app.put(`${profilePath}/typing`, jsonObject, async (c) => {
    const id = c.req.param('id');
    return c.json({
      profile: await exclusive(id, 'typing', () =>
        model.updateTyping(id, c.var.body),
      ),
    });
  });
  app.put(`${profilePath}/scripts`, jsonObject, async (c) => {
    const id = c.req.param('id');
    return c.json({
      profile: await exclusive(id, 'scripts', () =>
        model.updateScripts(id, c.var.body),
      ),
    });
  });
  app.put(`${profilePath}/files`, jsonObject, async (c) => {
    const id = c.req.param('id');
    return c.json({
      profile: await exclusive(id, 'files', () =>
        model.updateFiles(id, c.var.body),
      ),
    });
  });
  app.put(`${profilePath}/handoff`, jsonObject, async (c) => {
    const id = c.req.param('id');
    return c.json({
      profile: await exclusive(id, 'handoff', () =>
        model.updateHandoff(id, c.var.body),
      ),
    });
  });
  app.get(`${profilePath}/windows`, async (c) => {
    const id = c.req.param('id');
    if (!(await model.hasProfile(id))) {
      throw new UiHttpError('Unknown profile.', 404);
    }
    return c.json(await windows.list(id));
  });
  const windowSelection = jsonBody((body) => {
    const { instanceId, windowId, tabId } = body;
    if (
      Object.keys(body).some(
        (key) => !['instanceId', 'windowId', 'tabId'].includes(key),
      ) ||
      typeof instanceId !== 'string' ||
      !windowIndex(windowId) ||
      !windowIndex(tabId)
    ) {
      throw new UiHttpError('Select a current browser window.');
    }
    return {
      instanceId,
      ...(windowId === undefined ? {} : { windowId }),
      ...(tabId === undefined ? {} : { tabId }),
    };
  });
  app.post(`${profilePath}/window`, windowSelection, async (c) => {
    const id = c.req.param('id'),
      selection = c.var.body;
    await exclusive(id, 'show', async () => {
      const profile = await model.summary(id);
      if (!profile) {
        throw new UiHttpError('Unknown profile.', 404);
      }
      if (selection.instanceId !== profile.instanceId) {
        throw new UiHttpError(
          'The browser restarted. Refresh the profile before selecting its window.',
          409,
        );
      }
      try {
        await windows.show(id, selection);
      } catch (error) {
        throw new UiHttpError(redactUiText((error as Error).message), 409);
      }
    });
    return c.json({ shown: true });
  });

  app.all('*', (c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.notFound();
    }
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      return methodNotAllowedResponse(c, 'GET, HEAD');
    }
    const asset = Object.hasOwn(assets, c.req.path)
      ? assets[c.req.path]
      : undefined;
    if (!asset) {
      return c.notFound();
    }
    return c.newResponse(c.req.method === 'HEAD' ? null : asset.body, 200, {
      'Content-Type': asset.type,
    });
  });
  return app;
}
