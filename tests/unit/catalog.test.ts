import { expect, test } from 'bun:test';

import {
  actionDeadline,
  browserTools,
  type Contracts,
  deadline,
  entries,
  excluded,
  toolArguments,
} from '#src/browser/catalog.ts';
import {
  ACTION_LIMIT_MS,
  EVALUATE_DEFAULT_MS,
  EVALUATE_MAX_MS,
  OBSERVE_LIMIT_MS,
  replyTimeout,
  serviceDeadline,
  TYPING_LIMIT_MS,
  WAIT_DEFAULT_MS,
  WAIT_MAX_MS,
} from '#src/browser/deadlines.ts';
import {
  DEFAULT_MAX_CHARS,
  MAX_MAX_CHARS,
  MIN_MAX_CHARS,
} from '#src/browser/snapshot-view.ts';

const upstream = (await import(
  import.meta.resolve('@askjo/camofox-browser/mcp/lib/tool-contracts.mjs')
)) as Contracts;
const tabId = '79bed5c4-d5b8-4369-9d13-b159451ece91';
const tools = browserTools(upstream.TOOL_DEFS);
const tool = (name: string) => tools.get(name)!.tool;
const core = entries
  .filter((item) => item.group === 'core')
  .map((item) => item.name);

test('every upstream tool has a Stelz entry, or is excluded', () => {
  const classified = [
    ...entries.flatMap((item) => (item.upstream ? [item.upstream] : [])),
    ...excluded,
  ];
  expect(new Set(classified).size).toBe(classified.length);
  expect([...classified].sort()).toEqual([...upstream.TOOL_NAMES].sort());
});

test('names are unique, use the tab_ prefix, and give every tool a deadline', () => {
  const names = entries.map((item) => item.name);
  expect(new Set(names).size).toBe(names.length);
  for (const item of entries) {
    expect(item.name, item.name).toMatch(/^tab_[a-z_]+$/);
    if (item.upstream) {
      expect(item.upstream, item.name).toMatch(/^camofox_[a-z_]+$/);
    } else {
      expect(item.localSchema).toBeDefined();
    }
    const limit = item.deadline({});
    expect(Number.isFinite(limit) && limit > 0, item.name).toBe(true);
  }
});

test('held tools are not built, scripts tools are marked, and core tools need no switch', () => {
  expect(
    entries.filter((item) => item.policy === 'held').map((item) => item.name),
  ).toEqual(['tab_activate']);
  expect(
    entries
      .filter((item) => item.policy === 'scripts')
      .map((item) => item.name),
  ).toEqual(['tab_evaluate', 'tab_init_script']);
  expect([...tools.keys()]).toEqual(
    entries.filter((item) => item.policy !== 'held').map((item) => item.name),
  );
  // core is a subset of full: every core tool is listed, and none needs the scripts switch.
  for (const name of core) {
    expect(entries.find((item) => item.name === name)!.policy, name).toBe(
      'default',
    );
  }
  expect(core).toEqual([
    'tab_list',
    'tab_create',
    'tab_close',
    'tab_navigate',
    'tab_back',
    'tab_snapshot',
    'tab_click',
    'tab_type',
    'tab_press',
    'tab_select',
    'tab_scroll',
    'tab_screenshot',
    'tab_wait',
  ]);
});

test('no exposed schema has a routing field or an excluded property, and the upstream definitions stay unchanged', () => {
  const original = structuredClone(upstream.TOOL_DEFS);
  const built = browserTools(upstream.TOOL_DEFS);
  expect(upstream.TOOL_DEFS).toEqual(original);
  for (const { tool } of built.values()) {
    for (const name of [
      'userId',
      'sessionKey',
      'annotateScreenshot',
      'dismissConsent',
    ]) {
      expect(
        Object.hasOwn(tool.inputSchema.properties ?? {}, name),
        `${tool.name}.${name}`,
      ).toBe(false);
    }
  }
  expect(Object.keys(tool('tab_click').inputSchema.properties!)).toEqual([
    'tabId',
    'ref',
    'selector',
    'coordinates',
    'expected_role',
    'expected_accessible_name',
    'target',
    'observe',
    'button',
  ]);
  expect(Object.keys(tool('tab_screenshot').inputSchema.properties!)).toEqual([
    'tabId',
    'fullPage',
    'scale',
    'region',
  ]);
  const screenshot = tool('tab_screenshot').inputSchema;
  expect(screenshot.required).toEqual(['tabId']);
  expect(screenshot.properties?.region).toMatchObject({
    type: 'object',
    required: ['x', 'y', 'width', 'height'],
    additionalProperties: false,
    properties: {
      x: { type: 'number' },
      y: { type: 'number' },
      width: { type: 'number' },
      height: { type: 'number' },
    },
  });
  expect(Object.keys(tool('tab_wait').inputSchema.properties!)).toEqual([
    'tabId',
    'timeout',
    'waitForNetwork',
    'target',
    'contains',
  ]);
  expect(tool('tab_type').inputSchema.properties).toHaveProperty('mode.enum', [
    'balanced',
    'keyboard',
    'instant',
  ]);
  expect(tool('tab_type').inputSchema.required).toEqual(
    upstream.TOOL_DEFS.find((def) => def.name === 'camofox_type')!.inputSchema
      .required,
  );
  expect(tool('tab_wait').inputSchema.properties).toHaveProperty(
    'timeout.maximum',
    WAIT_MAX_MS,
  );
  expect(tool('tab_evaluate').inputSchema.properties).toHaveProperty(
    'timeoutMs.maximum',
    EVALUATE_MAX_MS,
  );
});

test('the upstream screenshot request carries both the CSS scale and region', () => {
  const region = { x: 3.5, y: 4, width: 20, height: 30 };
  const { path } = upstream.buildRequest(
    'camofox_screenshot',
    { tabId, region, scale: 'css' },
    { userId: 'fixture-user', sessionKey: 'fixture-key' },
  );
  const { searchParams } = new URL(path, 'http://localhost');
  expect(searchParams.get('scale')).toBe('css');
  expect(searchParams.get('region')).toBe(JSON.stringify(region));
});

test('descriptions use Stelz names and do not promote the engine', () => {
  for (const { tool } of tools.values()) {
    expect(tool.description, tool.name).not.toMatch(
      /camofox_|PREFERRED:|instead of Chrome|Preferred over Chrome|consent/i,
    );
    expect(tool.description.trim(), tool.name).not.toBe('');
  }
  expect(tool('tab_ax').description).toContain('tab_snapshot');
  expect(tool('tab_table_rows').description).toContain('tab_snapshot');
  expect(tool('tab_mouse_wheel').description).toContain('tab_scroll');
  expect(tool('tab_press').description).toContain('tab_type');
  expect(tool('tab_init_script').description).toContain('tab_evaluate');
  expect(tool('tab_click').description).toContain('tab_screenshot');
});

test('no description names a field that the snapshot text drops, and tab_snapshot describes the reply', () => {
  for (const { tool } of tools.values()) {
    const text = [
      tool.description,
      ...Object.values(tool.inputSchema.properties ?? {}).map(
        (value) => (value as { description?: string }).description ?? '',
      ),
    ].join('\n');
    // The word "structure" is also plain prose, as in "ARIA structure". Match only the field name.
    expect(text, tool.name).not.toMatch(
      /\b(hasMore|totalChars)\b|`structure`|\bstructure\s*[:=]/,
    );
  }
  const { description } = tool('tab_snapshot');
  for (const field of [
    'url',
    'refsCount',
    'truncated',
    'nextOffset',
    'offset',
  ]) {
    expect(description).toContain(field);
  }
  expect(description).toContain('e1, e2');
  expect(description).not.toContain('hasMore');
});

test('tab_snapshot exposes the shaping arguments and no annotated screenshot, and tab_table_rows names where table ids come from', () => {
  const properties = tool('tab_snapshot').inputSchema.properties!;
  expect(Object.keys(properties)).toEqual([
    'tabId',
    'offset',
    'scope',
    'contains',
    'diff',
    'collapse',
    'maxChars',
    'viewId',
    'includeScreenshot',
    'includeStructure',
  ]);
  expect(properties).toHaveProperty('scope.required', ['role']);
  expect(properties).toHaveProperty('scope.properties.nth.minimum', 0);
  expect(properties).toHaveProperty('maxChars.minimum', MIN_MAX_CHARS);
  expect(properties).toHaveProperty('maxChars.maximum', MAX_MAX_CHARS);
  expect(properties).toHaveProperty('offset.type', 'integer');
  expect(
    (properties.maxChars as { description: string }).description,
  ).toContain(String(DEFAULT_MAX_CHARS));
  expect(tool('tab_snapshot').inputSchema.required).toEqual(['tabId']);
  const { description } = tool('tab_snapshot');
  for (const word of [
    'viewId',
    'baseline',
    'includeScreenshot',
    'scope',
    'contains',
    'diff',
    'may have shifted',
  ]) {
    expect(description).toContain(word);
  }
  expect(tool('tab_table_rows').description).toContain('includeStructure');
  expect(tool('tab_table_rows').description).not.toContain('camofox_');
});

test('snapshot arguments are checked before any call', () => {
  const snapshot = (args: Record<string, unknown>) =>
    toolArguments(tool('tab_snapshot'), { tabId, ...args });
  expect(
    snapshot({
      scope: { role: 'list', name: 'Results', nth: 1 },
      contains: 'lamp',
      diff: true,
      collapse: false,
      maxChars: 5000,
      includeScreenshot: true,
      includeStructure: false,
    }),
  ).toMatchObject({
    scope: { role: 'list', name: 'Results', nth: 1 },
    maxChars: 5000,
  });
  expect(snapshot({ scope: { role: 'main' } })).toMatchObject({
    scope: { role: 'main' },
  });
  for (const scope of [
    null,
    'list',
    [],
    {},
    { role: '' },
    { role: ' ' },
    { role: 1 },
    { role: 'list', name: 1 },
    { role: 'list', nth: -1 },
    { role: 'list', nth: 1.5 },
    { role: 'list', nth: '1' },
    { role: 'list', extra: true },
  ]) {
    expect(() => snapshot({ scope }), JSON.stringify(scope)).toThrow(
      'scope must be an object with a role',
    );
  }
  expect(() => snapshot({ contains: '' })).toThrow('contains must be text');
  expect(() => snapshot({ contains: 5 })).toThrow('contains must be text');
  for (const key of [
    'diff',
    'collapse',
    'includeScreenshot',
    'includeStructure',
  ]) {
    for (const value of ['true', 1, null]) {
      expect(() => snapshot({ [key]: value }), key).toThrow(
        `${key} must be true or false`,
      );
    }
  }
  for (const maxChars of [
    MIN_MAX_CHARS - 1,
    MAX_MAX_CHARS + 1,
    Number.NaN,
    Infinity,
    '5000',
    5000.5,
  ]) {
    expect(() => snapshot({ maxChars }), String(maxChars)).toThrow(
      'maxChars must be',
    );
  }
  expect(snapshot({ maxChars: MAX_MAX_CHARS })).toMatchObject({
    maxChars: MAX_MAX_CHARS,
  });
  expect(() => snapshot({ viewId: '' })).toThrow('viewId must be');
  for (const offset of [-1, 1.5, '10', null, Number.NaN]) {
    expect(() => snapshot({ offset, viewId: 'v1' }), String(offset)).toThrow(
      'offset must be',
    );
  }
});

test('an offset needs the viewId of its reply, and paging cannot shape a new view', () => {
  const snapshot = (args: Record<string, unknown>) =>
    toolArguments(tool('tab_snapshot'), { tabId, ...args });
  expect(snapshot({ offset: 4000, viewId: 'v3' })).toEqual({
    tabId,
    offset: 4000,
    viewId: 'v3',
  });
  expect(
    snapshot({ offset: 4000, viewId: 'v3', maxChars: 2000 }),
  ).toMatchObject({ maxChars: 2000 });
  expect(() => snapshot({ offset: 4000 })).toThrow('offset needs the viewId');
  expect(() => snapshot({ viewId: 'v3' })).toThrow('viewId is for paging');
  expect(() => snapshot({ offset: 0, viewId: 'v3' })).toThrow(
    'viewId is for paging',
  );
  expect(snapshot({ offset: 0 })).toEqual({ tabId, offset: 0 });
  for (const extra of [
    { scope: { role: 'list' } },
    { contains: 'x' },
    { diff: true },
    { collapse: false },
    { includeScreenshot: false },
    { includeStructure: true },
  ]) {
    expect(
      () => snapshot({ offset: 10, viewId: 'v1', ...extra }),
      Object.keys(extra)[0],
    ).toThrow(`Do not pass ${Object.keys(extra)[0]}`);
  }
});

test('a missing upstream tool stops startup', () => {
  for (const item of entries.filter(
    (item) => item.upstream && item.policy !== 'held',
  )) {
    expect(
      () =>
        browserTools(
          upstream.TOOL_DEFS.filter((def) => def.name !== item.upstream),
        ),
      item.name,
    ).toThrow('Camofox must provide');
  }
  expect(() =>
    browserTools([...upstream.TOOL_DEFS, upstream.TOOL_DEFS[0]!]),
  ).toThrow('Camofox must provide');
});

test('the service accepts only exposed properties, and only Stelz sets the internal typing mode', () => {
  expect(
    toolArguments(tool('tab_click'), {
      tabId,
      ref: 'e1',
      expected_role: 'button',
      expected_accessible_name: 'Save',
    }),
  ).toEqual({
    tabId,
    ref: 'e1',
    expected_role: 'button',
    expected_accessible_name: 'Save',
  });
  expect(
    toolArguments(tool('tab_type'), {
      tabId,
      selector: '#x',
      text: 'hello',
      mode: 'keyboard',
      pressEnter: true,
    }),
  ).toEqual({
    tabId,
    selector: '#x',
    text: 'hello',
    mode: 'keyboard',
    pressEnter: true,
  });
  expect(toolArguments(tool('tab_list'), {})).toEqual({});
  for (const [name, args] of [
    ['tab_type', { tabId, text: 'hello', typingMode: 'instant' }],
    ['tab_snapshot', { tabId, unknown: true }],
    ['tab_list', { tabId }],
    ['tab_snapshot', { tabId, annotateScreenshot: true }],
    ['tab_wait', { tabId, dismissConsent: true }],
  ] as const) {
    expect(() => toolArguments(tool(name), args), name).toThrow(
      'Unknown tool argument',
    );
  }
  for (const name of ['userId', 'sessionKey']) {
    expect(() =>
      toolArguments(tool('tab_snapshot'), { tabId, [name]: 'other' }),
    ).toThrow('Routing fields');
  }
  for (const mode of ['auto', 'paced', 'fill', null, false, 1]) {
    expect(() =>
      toolArguments(tool('tab_type'), { tabId, text: 'x', mode }),
    ).toThrow('Typing mode');
  }
  for (const invalid of [
    '../x',
    `${tabId}/evaluate`,
    `${tabId}/evaluate?ignored=`,
    '%2e%2e/local-profile/stop?ignored=',
    '..\\local-profile\\stop',
    `${tabId}%2fevaluate`,
    `${tabId}?userId=another`,
    `${tabId}#ignored`,
    `${tabId}\n`,
    `\t${tabId}`,
    '.',
    '..',
    '',
    undefined,
    null,
    1,
    [tabId],
    { tabId },
  ]) {
    expect(() => toolArguments(tool('tab_click'), { tabId: invalid })).toThrow(
      'tabId',
    );
  }
  for (const args of [null, false, 1, [], 'invalid']) {
    expect(() => toolArguments(tool('tab_click'), args)).toThrow(
      'must be an object',
    );
  }
});

test('an action that reads the page afterward has time for the read, and observe none takes it away', () => {
  for (const [name, base] of [
    ['tab_click', ACTION_LIMIT_MS],
    ['tab_select', ACTION_LIMIT_MS],
    ['tab_press', ACTION_LIMIT_MS],
    ['tab_type', TYPING_LIMIT_MS],
  ] as const) {
    expect(deadline(name, {}), name).toBe(base + OBSERVE_LIMIT_MS);
    expect(deadline(name, { observe: 'diff' }), name).toBe(
      base + OBSERVE_LIMIT_MS,
    );
    expect(deadline(name, { observe: 'none' }), name).toBe(base);
  }
  // A tab_wait with a target or a text polls snapshots. Its last poll can start just before the timeout.
  expect(
    deadline('tab_wait', {
      timeout: 2_000,
      target: { role: 'button', name: 'Save' },
    }),
  ).toBe(2_000 + OBSERVE_LIMIT_MS);
  expect(deadline('tab_wait', { timeout: 1e12, contains: 'Done' })).toBe(
    WAIT_MAX_MS + OBSERVE_LIMIT_MS,
  );
  expect(
    deadline('tab_wait', { target: { role: 'button', name: 'Save' } }),
  ).toBe(WAIT_DEFAULT_MS + OBSERVE_LIMIT_MS);
  for (const name of [
    'tab_navigate',
    'tab_scroll',
    'tab_snapshot',
    'tab_screenshot',
  ]) {
    expect(deadline(name, { observe: 'diff' }), name).toBe(ACTION_LIMIT_MS);
  }
});

test('the service deadline covers the action alone, and the read after it fits inside what the caller waits', () => {
  for (const [name, base] of [
    ['tab_click', ACTION_LIMIT_MS],
    ['tab_select', ACTION_LIMIT_MS],
    ['tab_press', ACTION_LIMIT_MS],
    ['tab_type', TYPING_LIMIT_MS],
  ] as const) {
    for (const observe of [undefined, 'diff', 'none']) {
      const args = observe === undefined ? {} : { observe };
      expect(actionDeadline(name, args), `${name} ${observe}`).toBe(base);
      // The service deadline fires during the action only. The read has its own timer after it, then the reply.
      const worst =
        serviceDeadline(actionDeadline(name, args)) +
        (observe === 'none' ? 0 : OBSERVE_LIMIT_MS);
      expect(
        replyTimeout(deadline(name, args)),
        `${name} ${observe}`,
      ).toBeGreaterThan(worst);
    }
  }
  // A wait with a target polls inside the action, so its last poll stays inside the service deadline.
  expect(
    actionDeadline('tab_wait', {
      timeout: 2_000,
      target: { role: 'button', name: 'Save' },
    }),
  ).toBe(2_000 + OBSERVE_LIMIT_MS);
  expect(actionDeadline('tab_wait', { timeout: 2_000 })).toBe(2_000);
  expect(actionDeadline('tab_evaluate', { timeoutMs: 5_000 })).toBe(5_000);
});

test('click, type, select, and press expose observe, and click, type, select, and wait expose a target', () => {
  for (const name of ['tab_click', 'tab_type', 'tab_press', 'tab_select']) {
    const properties = tool(name).inputSchema.properties!;
    expect(properties, name).toHaveProperty('observe.enum', ['diff', 'none']);
  }
  for (const name of ['tab_click', 'tab_type', 'tab_select', 'tab_wait']) {
    const properties = tool(name).inputSchema.properties!;
    expect(properties, name).toHaveProperty('target.required', [
      'role',
      'name',
    ]);
    expect(properties, name).toHaveProperty('target.properties.nth.minimum', 0);
    expect(properties, name).toHaveProperty(
      'target.additionalProperties',
      false,
    );
  }
  expect(tool('tab_press').inputSchema.properties).not.toHaveProperty('target');
  expect(tool('tab_navigate').inputSchema.properties).not.toHaveProperty(
    'observe',
  );
  for (const name of ['tab_click', 'tab_type', 'tab_select']) {
    expect(tool(name).inputSchema.required, name).not.toContain('target');
  }
  for (const word of [
    'target',
    'contains',
    'found',
    'waitedMs',
    'timeout',
    'paused',
    'releasing',
  ]) {
    expect(tool('tab_wait').description).toContain(word);
  }
  expect(tool('tab_wait').inputSchema.properties).toHaveProperty(
    'contains.type',
    'string',
  );
  expect(tool('tab_wait').inputSchema.required).toEqual(['tabId']);
});

test('a coordinate click requires a finite viewport point and accepts only left input', () => {
  const click = tool('tab_click');
  const coordinates = { x: 0, y: 3.5 };
  for (const invalid of [
    null,
    [],
    { x: 0 },
    { x: '0', y: 3 },
    { x: 0, y: -1 },
    { x: Infinity, y: 3 },
    { x: 0, y: 3, z: 5 },
  ]) {
    expect(() => toolArguments(click, { tabId, coordinates: invalid })).toThrow(
      'coordinates must contain non-negative numbers x and y.',
    );
  }
  for (const named of [
    { target: { role: 'button', name: 'Save' } },
    { ref: 'e1' },
    { selector: '#save' },
  ]) {
    expect(() =>
      toolArguments(click, { tabId, coordinates, ...named }),
    ).toThrow('Pass coordinates as the only click target.');
  }
  for (const field of [
    { expected_role: 'button' },
    { expected_accessible_name: 'Save' },
    { button: 'right' },
  ]) {
    expect(() =>
      toolArguments(click, { tabId, coordinates, ...field }),
    ).toThrow('Element checks and right clicks require an element target.');
  }
});

test('screenshot scale accepts CSS or device pixels', () => {
  expect(() =>
    toolArguments(tool('tab_screenshot'), { tabId, scale: 'page' }),
  ).toThrow('scale must be "device" or "css".');
});

test('a target names one element, and an element is named by exactly one of ref, selector, and target', () => {
  const target = { role: 'button', name: 'Save', nth: 1 };
  for (const name of ['tab_click', 'tab_select']) {
    const extra = name === 'tab_select' ? { option: 'red' } : {};
    expect(toolArguments(tool(name), { tabId, target, ...extra })).toEqual({
      tabId,
      target,
      ...extra,
    });
    expect(
      toolArguments(tool(name), {
        tabId,
        target: { role: 'button', name: '' },
        ...extra,
      }),
    ).toMatchObject({ target: { name: '' } });
    for (const named of [
      {},
      { ref: 'e1', selector: '#x' },
      { ref: 'e1', target },
      { selector: '#x', target },
      { ref: 'e1', selector: '#x', target },
    ]) {
      expect(
        () => toolArguments(tool(name), { tabId, ...named, ...extra }),
        `${name} ${Object.keys(named)}`,
      ).toThrow('Pass exactly one of ref, selector, and target.');
    }
  }
  expect(
    toolArguments(tool('tab_type'), {
      tabId,
      target,
      text: 'hello',
      mode: 'instant',
      observe: 'none',
    }),
  ).toEqual({ tabId, target, text: 'hello', mode: 'instant', observe: 'none' });
  expect(() =>
    toolArguments(tool('tab_type'), { tabId, text: 'hello' }),
  ).toThrow('Pass exactly one of ref, selector, and target.');
  for (const bad of [
    null,
    'button',
    [],
    {},
    { role: 'button' },
    { name: 'Save' },
    { role: '', name: 'Save' },
    { role: ' ', name: 'Save' },
    { role: 1, name: 'Save' },
    { role: 'button', name: 1 },
    { role: 'button', name: null },
    { role: 'button', name: 'Save', nth: -1 },
    { role: 'button', name: 'Save', nth: 1.5 },
    { role: 'button', name: 'Save', nth: '1' },
    { role: 'button', name: 'Save', extra: true },
  ]) {
    expect(
      () => toolArguments(tool('tab_click'), { tabId, target: bad }),
      JSON.stringify(bad),
    ).toThrow(
      'target must be an object with a role, a name, and optionally an nth from 0',
    );
  }
  // A scope can omit its name. A target cannot.
  expect(
    toolArguments(tool('tab_snapshot'), { tabId, scope: { role: 'list' } }),
  ).toMatchObject({ scope: { role: 'list' } });
});

test('observe is diff or none', () => {
  for (const name of ['tab_click', 'tab_press']) {
    const base =
      name === 'tab_press' ? { tabId, key: 'Enter' } : { tabId, ref: 'e1' };
    for (const observe of ['diff', 'none']) {
      expect(toolArguments(tool(name), { ...base, observe })).toEqual({
        ...base,
        observe,
      });
    }
    for (const observe of ['full', '', true, null, 1, 'DIFF']) {
      expect(
        () => toolArguments(tool(name), { ...base, observe }),
        String(observe),
      ).toThrow('observe must be "diff" or "none"');
    }
  }
  expect(() =>
    toolArguments(tool('tab_navigate'), {
      tabId,
      url: 'https://x.test',
      observe: 'none',
    }),
  ).toThrow('Unknown tool argument');
  expect(() =>
    toolArguments(tool('tab_press'), {
      tabId,
      key: 'Enter',
      target: { role: 'button', name: 'Save' },
    }),
  ).toThrow('Unknown tool argument');
});

test('tab_wait takes a target or a text, not both', () => {
  const wait = (args: Record<string, unknown>) =>
    toolArguments(tool('tab_wait'), { tabId, ...args });
  expect(
    wait({ target: { role: 'button', name: 'Done' }, timeout: 3000 }),
  ).toMatchObject({ target: { role: 'button', name: 'Done' }, timeout: 3000 });
  expect(wait({ contains: 'Order placed', timeout: 3000 })).toMatchObject({
    contains: 'Order placed',
  });
  expect(wait({})).toEqual({ tabId });
  expect(wait({ waitForNetwork: false })).toEqual({
    tabId,
    waitForNetwork: false,
  });
  expect(() =>
    wait({ target: { role: 'button', name: 'Done' }, contains: 'Done' }),
  ).toThrow('Pass target or contains, not both.');
  for (const contains of ['', 5, null, ['x']]) {
    expect(() => wait({ contains }), String(contains)).toThrow(
      'contains must be text that is not empty',
    );
  }
  expect(() => wait({ target: { role: 'button' } })).toThrow(
    'target must be an object',
  );
  expect(() => wait({ dismissConsent: true })).toThrow('Unknown tool argument');
  expect(() =>
    wait({
      target: { role: 'button', name: 'Done' },
      timeout: WAIT_MAX_MS + 1,
    }),
  ).toThrow('timeout must be');
});

test('a time limit above its maximum, below its minimum, or not a number is refused', () => {
  const wait = tool('tab_wait'),
    evaluate = tool('tab_evaluate');
  expect(toolArguments(wait, { tabId, timeout: WAIT_MAX_MS })).toEqual({
    tabId,
    timeout: WAIT_MAX_MS,
  });
  expect(toolArguments(wait, { tabId, timeout: 0 })).toEqual({
    tabId,
    timeout: 0,
  });
  expect(
    toolArguments(evaluate, {
      tabId,
      expression: '1',
      timeoutMs: EVALUATE_MAX_MS,
    }),
  ).toMatchObject({ timeoutMs: EVALUATE_MAX_MS });
  for (const timeout of [
    WAIT_MAX_MS + 1,
    -1,
    Number.NaN,
    Infinity,
    '5000',
    null,
    1e12,
  ]) {
    expect(
      () => toolArguments(wait, { tabId, timeout }),
      String(timeout),
    ).toThrow('timeout must be');
  }
  for (const timeoutMs of [EVALUATE_MAX_MS + 1, 999, '30000', Infinity]) {
    expect(
      () => toolArguments(evaluate, { tabId, expression: '1', timeoutMs }),
      String(timeoutMs),
    ).toThrow('timeoutMs must be');
  }
  // Upstream rejects a fraction, so the schema says integer and the check agrees.
  expect(evaluate.inputSchema.properties).toHaveProperty(
    'timeoutMs.type',
    'integer',
  );
  for (const timeoutMs of [1500.5, 2000.1, Number.NaN]) {
    expect(
      () => toolArguments(evaluate, { tabId, expression: '1', timeoutMs }),
      String(timeoutMs),
    ).toThrow('timeoutMs must be an integer');
  }
  expect(
    toolArguments(evaluate, { tabId, expression: '1', timeoutMs: 2000 }),
  ).toMatchObject({ timeoutMs: 2000 });
  // A wait timeout is still a number, and upstream accepts a fraction there.
  expect(toolArguments(tool('tab_wait'), { tabId, timeout: 1500.5 })).toEqual({
    tabId,
    timeout: 1500.5,
  });
});

test('deadlines come from the call arguments, with caps', () => {
  expect(deadline('tab_navigate', { tabId })).toBe(ACTION_LIMIT_MS);
  expect(deadline('tab_wait', {})).toBe(WAIT_DEFAULT_MS);
  expect(deadline('tab_wait', { timeout: 2_000 })).toBe(2_000);
  expect(deadline('tab_wait', { timeout: 1e12 })).toBe(WAIT_MAX_MS);
  expect(deadline('tab_evaluate', {})).toBe(EVALUATE_DEFAULT_MS);
  expect(deadline('tab_evaluate', { timeoutMs: 90_000 })).toBe(90_000);
  expect(deadline('tab_evaluate', { timeoutMs: 1e12 })).toBe(EVALUATE_MAX_MS);
  expect(deadline('tab_evaluate', { timeoutMs: 'x' })).toBe(
    EVALUATE_DEFAULT_MS,
  );
  expect(() => deadline('tab_unknown', {})).toThrow('Unknown browser tool');
});

test('file capabilities accept only opaque IDs and one target, and click accepts only left or right', () => {
  const uploadId = crypto.randomUUID();
  const selector = '#files';
  expect(
    toolArguments(tool('tab_upload'), {
      tabId,
      selector,
      uploadIds: [uploadId],
    }),
  ).toEqual({ tabId, selector, uploadIds: [uploadId] });
  expect(toolArguments(tool('tab_download'), { tabId, ref: 'e1' })).toEqual({
    tabId,
    ref: 'e1',
  });
  expect(
    toolArguments(tool('tab_read_download'), { downloadId: uploadId }),
  ).toEqual({ downloadId: uploadId });
  for (const args of [
    { tabId, uploadIds: [uploadId] },
    { tabId, selector, ref: 'e1', uploadIds: [uploadId] },
    { tabId, selector, uploadIds: [uploadId], path: '/tmp/source' },
    ...[
      [],
      [uploadId, uploadId],
      ['../x'],
      [uploadId + '\n'],
      Array(101).fill(uploadId),
    ].map((uploadIds) => ({ tabId, selector, uploadIds })),
  ]) {
    expect(() => toolArguments(tool('tab_upload'), args)).toThrow();
  }
  for (const [name, args] of [
    ['tab_download', { tabId, selector, url: 'https://example.test' }],
    ['tab_download', { tabId, selector, path: '/tmp/result' }],
    ['tab_read_download', { downloadId: '/tmp/result' }],
    ['tab_read_download', { downloadId: uploadId, path: '/tmp/outside' }],
  ] as const) {
    expect(() => toolArguments(tool(name), args)).toThrow();
  }
  expect(toolArguments(tool('tab_click'), { tabId, selector })).toEqual({
    tabId,
    selector,
  });
  expect(
    toolArguments(tool('tab_click'), { tabId, selector, button: 'right' })
      .button,
  ).toBe('right');
  expect(() =>
    toolArguments(tool('tab_click'), { tabId, selector, button: 'middle' }),
  ).toThrow('button must be');
});
