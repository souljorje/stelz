import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const server = readFileSync(
  new URL(import.meta.resolve('@askjo/camofox-browser')),
  'utf8',
);
const start = server.indexOf("app.get('/tabs/:tabId/screenshot',");
const end = server.indexOf('\n});', start) + '\n});'.length;
const registerRoute = new Function(
  'app',
  'sessions',
  'normalizeUserId',
  'findTab',
  'pluginEvents',
  'log',
  'handleRouteError',
  server.slice(start, end),
);

type Query = Record<string, unknown>;
const region = { x: 639.5, y: 450, width: 0.5, height: 30 };

async function screenshot(query: Query) {
  const captures: unknown[] = [];
  const headers: Record<string, string> = {};
  const bytes = Buffer.from('png');
  const result = {
    code: 200,
    payload: undefined as unknown,
    captures,
    headers,
  };
  const page = {
    evaluate: async () => ({ width: 640, height: 480, ratio: 2 }),
    screenshot: async (options: unknown) => {
      captures.push(options);
      return bytes;
    },
  };
  const response = {
    set: (name: string, value: string) => (headers[name] = value),
    status: (code: number) => {
      result.code = code;
      return response;
    },
    json: (payload: unknown) => (result.payload = payload),
    send: (payload: Buffer) => (result.payload = payload),
  };
  let pending: Promise<void> | undefined;
  registerRoute(
    {
      get: (
        _path: string,
        handler: (req: unknown, res: unknown) => Promise<void>,
      ) => {
        pending = handler(
          { query, params: { tabId: 'fixture-tab' } },
          response,
        );
      },
    },
    new Map([['fixture-user', {}]]),
    () => 'fixture-user',
    () => ({ tabState: { page } }),
    { emit() {} },
    () => {},
    (error: unknown) => {
      throw error;
    },
  );
  expect(pending).toBeDefined();
  await pending;
  return result;
}

test('the screenshot route passes a fractional clip at the exact viewport edges with either scale', async () => {
  for (const [requested, scale, ratio] of [
    [{}, 'device', 2],
    [{ scale: 'css' }, 'css', 1],
  ] as const) {
    const result = await screenshot({
      ...requested,
      region: JSON.stringify(region),
    });
    expect(result).toEqual({
      code: 200,
      payload: Buffer.from('png'),
      captures: [{ type: 'png', fullPage: false, scale, clip: region }],
      headers: {
        'Content-Type': 'image/png',
        'X-Stelz-Screenshot-Region': JSON.stringify({ region, ratio }),
      },
    });
  }
});

test('the screenshot route keeps fullPage without a region', async () => {
  const result = await screenshot({ fullPage: 'true' });
  expect(result.captures).toEqual([
    { type: 'png', fullPage: true, scale: 'device' },
  ]);
  expect(result.headers).toEqual({ 'Content-Type': 'image/png' });
});

test('the screenshot route rejects invalid regions before capture and reports the viewport', async () => {
  const invalid = [
    null,
    [],
    1,
    { x: 0, y: 0, width: 1 },
    { ...region, extra: 0 },
    { ...region, x: '1' },
    { ...region, x: -1 },
    { ...region, y: -1 },
    { ...region, width: 0 },
    { ...region, height: -1 },
    { ...region, width: 1 },
    { ...region, height: 31 },
  ];
  for (const encoded of [
    ...invalid.map((value) => JSON.stringify(value)),
    '{',
    '{"x":0,"y":0,"width":1e999,"height":1}',
    ['{}', '{}'],
  ]) {
    const result = await screenshot({ region: encoded });
    expect(result.code).toBe(400);
    expect(result.payload).toMatchObject({
      error: expect.stringContaining('640 × 480 CSS pixels'),
    });
    expect(result.captures).toEqual([]);
  }
});

test('the screenshot route refuses fullPage with a region before capture', async () => {
  const result = await screenshot({
    fullPage: 'true',
    region: JSON.stringify(region),
  });
  expect(result.code).toBe(400);
  expect(result.payload).toEqual({
    error: 'Use region with fullPage false. Viewport is 640 × 480 CSS pixels.',
  });
  expect(result.captures).toEqual([]);
});
