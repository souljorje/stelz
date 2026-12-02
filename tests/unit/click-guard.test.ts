import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import * as guard from '../../src/browser/click-guard.ts';

// The plugin decides whether a failed click attempt may have reached the page. The patched server imports it.
const errors = await import(
  new URL(
    '../../node_modules/@askjo/camofox-browser/lib/browser-errors.js',
    import.meta.url,
  ).href
);
// Playwright's call log, as a timed-out click reports it.
const timeout = (...steps: string[]) =>
  Error(
    [
      'locator.click: Timeout 3000ms exceeded.',
      'Call log:',
      "  - waiting for locator('#save')",
      ...steps,
    ].join('\n'),
  );

test('only a click attempt that sent input counts as possibly delivered', () => {
  expect(
    guard.clickReachedPage(
      timeout(
        '  - attempting click action',
        '    - waiting for element to be visible, enabled and stable',
      ),
    ),
  ).toBe(false);
  expect(
    guard.clickReachedPage(
      timeout(
        '  - attempting click action',
        '    - <div class="overlay"></div> intercepts pointer events',
        '  - retrying click action',
      ),
    ),
  ).toBe(false);
  expect(
    guard.clickReachedPage(
      timeout(
        '  - attempting click action',
        '    - element is visible, enabled and stable',
        '    - performing click action',
      ),
    ),
  ).toBe(true);
  expect(guard.clickReachedPage(undefined)).toBe(false);
});

test('only a DOM click that rejected the element before clicking may fall back to the mouse', () => {
  expect(
    guard.domClickRejected(
      Error('locator.evaluate: Error: Element is not an HTMLElement'),
    ),
  ).toBe(true);
  expect(
    guard.domClickRejected(
      Error(
        'locator.evaluate: Execution context was destroyed, most likely because of a navigation',
      ),
    ),
  ).toBe(false);
  expect(guard.domClickRejected(undefined)).toBe(false);
});

test('an uncertain click is a non-retryable conflict, not a timeout', () => {
  const cause = timeout('    - performing click action'),
    error = guard.uncertainClickError(cause);
  expect(error.message).toContain('Stop and start the profile');
  expect(error.cause).toBe(cause);
  expect(errors.browserErrorStatus(error)).toBe(409);
  expect(errors.isRetryableBrowserError(error)).toBe(false);
  expect(errors.isTimeoutError(error)).toBe(false);
  expect(errors.isElementInteractionError(error)).toBe(false);
});

test('uncertain click detection accepts only the shared diagnostic and its 409 HTTP wrapper', () => {
  const diagnostic = guard.UNCERTAIN_CLICK;
  for (const value of [
    diagnostic,
    `409: ${diagnostic}`,
    `409: ${JSON.stringify({ error: diagnostic, retryable: false })}`,
  ]) {
    expect(guard.isUncertainClickError(Error(value))).toBe(true);
  }
  for (const value of [
    `500: ${JSON.stringify({ error: diagnostic })}`,
    `Other failure: ${diagnostic}`,
    `${diagnostic} extra`,
    `409: ${JSON.stringify({ error: 'Other failure', snapshot: diagnostic })}`,
    '409: invalid JSON',
    '409: null',
    `409: ${JSON.stringify(diagnostic)}`,
  ]) {
    expect(guard.isUncertainClickError(Error(value))).toBe(false);
  }
  expect(guard.isUncertainClickError(undefined)).toBe(false);
});

function flow() {
  const state = {
    remaining: 28000,
    calls: [] as { timeout: number; delay: number; force?: boolean }[],
    dom: 0,
    mouse: 0,
    click: async (_options: {
      timeout: number;
      delay: number;
      force?: boolean;
    }) => {},
    domClick: async () => {},
    mouseClick: async () => {},
  };
  return Object.assign(state, {
    run: (forceFirst = false) =>
      guard.clickWithFallback({
        click: async (options) => {
          state.calls.push(options);
          await state.click(options);
        },
        domClick: async () => {
          state.dom++;
          await state.domClick();
        },
        mouseClick: async () => {
          state.mouse++;
          await state.mouseClick();
        },
        remainingBudget: () => state.remaining,
        forceFirst,
      }),
  });
}

test('normal success sends one click, with five seconds reserved for fallback', async () => {
  const f = flow();
  await f.run();
  expect(f.calls).toEqual([{ timeout: 23000, delay: 1 }]);
  expect([f.dom, f.mouse]).toEqual([0, 0]);
});

test('an obstruction followed by native dispatch never permits fallback', async () => {
  const f = flow();
  f.click = async () => {
    throw timeout('intercepts pointer events', 'performing click action');
  };
  await expect(f.run()).rejects.toMatchObject({ statusCode: 409 });
  expect(f.calls).toHaveLength(1);
  expect([f.dom, f.mouse]).toEqual([0, 0]);
});

for (const reason of [
  'intercepts pointer events',
  'not visible',
  'Timeout 23000ms exceeded',
]) {
  test(`a pre-input failure permits one force click: ${reason}`, async () => {
    const f = flow();
    f.click = async (options) => {
      if (!options.force) {
        f.remaining = 5000;
        throw Error(reason);
      }
    };
    await f.run();
    expect(f.calls).toEqual([
      { timeout: 23000, delay: 1 },
      { timeout: 5000, delay: 1, force: true },
    ]);
    expect([f.dom, f.mouse]).toEqual([0, 0]);
  });
}

for (const forceFirst of [false, true]) {
  test(`an uncertain force click never permits DOM fallback (forceFirst=${forceFirst})`, async () => {
    const f = flow();
    f.click = async (options) => {
      throw options.force
        ? timeout('performing click action')
        : timeout('intercepts pointer events');
    };
    await expect(f.run(forceFirst)).rejects.toMatchObject({ statusCode: 409 });
    expect(f.calls).toHaveLength(forceFirst ? 1 : 2);
    expect([f.dom, f.mouse]).toEqual([0, 0]);
  });
}

test('a force-first click uses sequential native input within the unchanged budget', async () => {
  const f = flow();
  await f.run(true);
  expect(f.calls).toEqual([{ timeout: 28000, delay: 1, force: true }]);
  expect([f.dom, f.mouse]).toEqual([0, 0]);
});

for (const stage of ['normal', 'force-first', 'force', 'dom', 'mouse']) {
  test(`exhausted budget prevents the ${stage} attempt`, async () => {
    const f = flow();
    if (stage === 'normal' || stage === 'force-first') {
      f.remaining = 0;
    }
    f.click = async (options) => {
      if (stage === 'force' || (stage === 'dom' && options.force)) {
        f.remaining = 0;
      }
      throw timeout('intercepts pointer events');
    };
    f.domClick = async () => {
      f.remaining = 0;
      throw Error('Element is not an HTMLElement');
    };
    await expect(f.run(stage === 'force-first')).rejects.toThrow(
      'Click budget exhausted',
    );
    expect(f.calls).toHaveLength(
      stage === 'normal' || stage === 'force-first'
        ? 0
        : stage === 'force'
          ? 1
          : 2,
    );
    expect(f.dom).toBe(stage === 'mouse' ? 1 : 0);
    expect(f.mouse).toBe(0);
  });
}

test('an uncertain DOM click never permits a mouse fallback', async () => {
  const f = flow();
  f.click = async () => {
    throw Error('Element not visible');
  };
  f.domClick = async () => {
    throw Error('Execution context was destroyed');
  };
  await expect(f.run()).rejects.toMatchObject({ statusCode: 409 });
  expect(f.calls).toHaveLength(2);
  expect([f.dom, f.mouse]).toEqual([1, 0]);
});

test('only a DOM rejection before input permits the mouse fallback', async () => {
  const f = flow();
  f.click = async () => {
    throw Error('Element not visible');
  };
  f.domClick = async () => {
    throw Error('Element is not an HTMLElement');
  };
  await f.run();
  expect(f.calls).toHaveLength(2);
  expect([f.dom, f.mouse]).toEqual([1, 1]);
});

test('an unrelated normal click error is not retried', async () => {
  const f = flow(),
    error = Error('Invalid selector');
  f.click = async () => {
    throw error;
  };
  await expect(f.run()).rejects.toBe(error);
  expect(f.calls).toHaveLength(1);
  expect([f.dom, f.mouse]).toEqual([0, 0]);
});

test('a mouse fallback timeout after input is a non-retryable conflict', async () => {
  const f = flow(),
    cause = Error('native mouse up timed out after 100ms');
  f.click = async () => {
    throw Error('Element not visible');
  };
  f.domClick = async () => {
    throw Error('Element is not an HTMLElement');
  };
  f.mouseClick = async () => {
    throw cause;
  };
  const error = await f.run().then(
    () => {
      throw Error('Expected mouse failure');
    },
    (error) => error,
  );
  expect(error.cause).toBe(cause);
  expect(errors.browserErrorStatus(error)).toBe(409);
  expect(errors.isRetryableBrowserError(error)).toBe(false);
  expect(errors.isTimeoutError(error)).toBe(false);
  expect(f.calls).toHaveLength(2);
  expect([f.dom, f.mouse]).toEqual([1, 1]);
});

// Execute the installed patch's actual sequence with synthetic browser methods. Do not start its server.
const server = readFileSync(
  new URL(
    '../../node_modules/@askjo/camofox-browser/server.js',
    import.meta.url,
  ),
  'utf8',
);
const mouseStart = server.indexOf(
  'const dispatchMouseSequence = async (locator) => {',
);
const mouseEnd = server.indexOf('// On Google SERPs', mouseStart);
if (mouseStart < 0 || mouseEnd < 0) {
  throw Error('Missing patched mouse sequence');
}
const mouseSequence = new Function(
  'tabState',
  'withTimeout',
  'remainingBudget',
  'log',
  server.slice(mouseStart, mouseEnd) + 'return dispatchMouseSequence;',
);

function mouseFlow(expireAfter?: string, initialBudget = 1000) {
  let remaining = initialBudget,
    waits = 0;
  const calls: string[] = [],
    timeouts: { label: string; timeout: number }[] = [];
  const record = async (name: string) => {
    calls.push(name);
    if (expireAfter === name) {
      remaining = 0;
    }
  };
  const dispatch = mouseSequence(
    {
      page: {
        mouse: {
          move: () => record('move'),
          down: () => record('down'),
          up: () => record('up'),
        },
        waitForTimeout: () => record(`wait-${++waits}`),
      },
    },
    (operation: Promise<unknown>, timeout: number, label: string) => {
      timeouts.push({ label, timeout });
      return operation;
    },
    () => remaining,
    () => {},
  );
  return {
    calls,
    timeouts,
    run: () =>
      dispatch({
        boundingBox: async ({ timeout }: { timeout: number }) => {
          expect(timeout).toBe(Math.min(3000, initialBudget));
          await record('box');
          return { x: 0, y: 0, width: 10, height: 10 };
        },
      }) as Promise<void>,
  };
}

for (const budget of [50, 5000]) {
  test(`mouse fallback bounds the box and sends each native command once (${budget}ms)`, async () => {
    const f = mouseFlow(undefined, budget);
    await f.run();
    expect(f.calls).toEqual(['box', 'move', 'wait-1', 'down', 'wait-2', 'up']);
    expect(f.timeouts).toEqual(
      [
        'native bounding box',
        'native mouse move',
        'native mouse down',
        'native mouse up',
      ].map((label, index) => ({
        label,
        timeout: index ? budget : Math.min(3000, budget),
      })),
    );
  });
}

for (const [after, expected] of [
  ['box', ['box']],
  ['wait-1', ['box', 'move', 'wait-1']],
  ['wait-2', ['box', 'move', 'wait-1', 'down', 'wait-2']],
] as const) {
  test(`budget exhaustion after ${after} prevents the next native command`, async () => {
    const f = mouseFlow(after);
    await expect(f.run()).rejects.toThrow('Click budget exhausted');
    expect(f.calls).toEqual([...expected]);
    expect(f.timeouts.every((entry) => entry.timeout > 0)).toBe(true);
  });
}

test('an exhausted mouse budget never invokes boundingBox', async () => {
  const f = mouseFlow(undefined, 0);
  await expect(f.run()).rejects.toThrow('no bounding box');
  expect(f.calls).toEqual([]);
  expect(f.timeouts).toEqual([]);
});

test.each(['success', 'trial failure', 'input failure', 'expired budget'])(
  'right click uses one element handle and disposes it after %s',
  async (outcome) => {
    const calls: unknown[] = [];
    const failure = Error('refused');
    const budgets = [100, 80, outcome === 'expired budget' ? 0 : 60];
    const locator: Parameters<typeof guard.clickRightElement>[0] = {
      async count() {
        return 1;
      },
      async elementHandle(options) {
        calls.push(['handle', options]);
        return {
          async click(options) {
            calls.push(['click', options]);
            if (
              outcome === (options?.trial ? 'trial failure' : 'input failure')
            ) {
              throw failure;
            }
          },
          async dispose() {
            calls.push('dispose');
          },
        };
      },
    };
    const work = guard.clickRightElement(locator, () => budgets.shift()!);
    switch (outcome) {
      case 'trial failure':
        await expect(work).rejects.toBe(failure);
        break;
      case 'input failure':
        await expect(work).rejects.toMatchObject({
          message: guard.UNCERTAIN_CLICK,
          statusCode: 409,
          cause: failure,
        });
        break;
      case 'expired budget':
        await expect(work).rejects.toThrow('Click budget exhausted');
        break;
      default:
        await work;
    }
    const input = [
      'click',
      { timeout: 60, button: 'right', delay: 1, noWaitAfter: true },
    ];
    expect(calls).toEqual([
      ['handle', { timeout: 100 }],
      ['click', { timeout: 80, button: 'right', trial: true }],
      ...(outcome === 'success' || outcome === 'input failure' ? [input] : []),
      'dispose',
    ]);
  },
);

test.each([0, 2])(
  'right click rejects %i matches before resolving a handle',
  async (count) => {
    const locator = {
      async count() {
        return count;
      },
      async elementHandle() {
        throw Error('Unexpected element handle');
      },
    };
    await expect(
      guard.clickRightElement(locator, () => 100),
    ).rejects.toMatchObject({
      statusCode: 422,
    });
  },
);
