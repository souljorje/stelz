import { expect, test } from 'bun:test';
import { createContext, runInContext } from 'node:vm';

import type { Locator, Page } from 'playwright-core';

import {
  createDownloadCapture,
  taskActionBudget,
  uploadInPage,
  uploadToTarget,
  webDownload,
} from '../../src/browser/task-file-actions.ts';
import { TaskFileError } from '../../src/profiles/task-file-contract.ts';

function blockEventLoop(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const staged = ['one', 'two'].map((name) => ({
  file: { uploadId: crypto.randomUUID(), name, bytes: 1 },
  payload: {
    name,
    buffer: Buffer.from([1]),
    mimeType: 'application/octet-stream',
  },
}));

function uploadFake({
  kind = 'trigger' as 'trigger' | 'single' | 'multiple' | 'invalid',
  chooser = [] as string[],
  recipient = 'multiple' as 'single' | 'multiple' | 'invalid',
  fail = '',
} = {}) {
  const calls: string[] = [];
  let names: string[];
  const opened = Promise.withResolvers<void>();
  return {
    calls,
    element: 'exact',
    async state(target: string) {
      return target === 'exact' ? kind : recipient;
    },
    async prepare(payloads: Array<{ name: string }>) {
      names = payloads.map((item) => item.name);
    },
    arm() {
      calls.push('arm');
      return {
        begin: () => calls.push('listen'),
        opened: opened.promise,
        recipient: () => (chooser.length === 1 ? chooser[0] : undefined),
        close: () => calls.push('disarm'),
      };
    },
    async activate(beforeInput: () => void) {
      if (fail === 'trial') {
        throw Error('trial');
      }
      beforeInput();
      calls.push('click');
      if (chooser.length) {
        opened.resolve();
      }
      if (fail === 'click') {
        throw Error('click');
      }
    },
    async attach(target: string) {
      if (
        target !== 'exact' &&
        (recipient === 'invalid' ||
          (recipient === 'single' && names.length !== 1))
      ) {
        return false;
      }
      calls.push(`attach:${target}:${names.join(',')}`);
      if (fail === 'attach') {
        throw Error('attachment stalled');
      }
      return true;
    },
  };
}

async function upload(
  target: ReturnType<typeof uploadFake>,
  files = staged,
  timeout = 500,
  assertAllowed = () => {},
) {
  const budget = taskActionBudget(timeout);
  try {
    return await uploadToTarget(target, files, budget, assertAllowed);
  } finally {
    budget.close();
  }
}

test.each([
  ['direct', { kind: 'multiple' }, ['attach:exact:one,two']],
  [
    'chooser',
    { chooser: ['chooser'] },
    ['arm', 'listen', 'click', 'attach:chooser:one,two', 'disarm'],
  ],
] as const)(
  'upload uses only the %s target',
  async (_name, options, expected) => {
    const target = uploadFake(
      'chooser' in options ? { chooser: [...options.chooser] } : options,
    );
    expect(await upload(target)).toEqual({
      ok: true,
      files: staged.map((item) => item.file),
    });
    expect(target.calls).toEqual([...expected]);
  },
);

test.each([
  [{ kind: 'invalid' }, 'not_sent'],
  [{ kind: 'single' }, 'not_sent'],
  [{ fail: 'trial' }, 'not_sent'],
  [{ chooser: ['one', 'two'] }, 'sent'],
  [{ chooser: ['disabled-file'], recipient: 'invalid' }, 'sent'],
  [{ chooser: ['single-file'], recipient: 'single' }, 'sent'],
] as const)(
  'refuses an invalid or ambiguous upload target (%j)',
  async (options, actionState) => {
    const target = uploadFake(
      'chooser' in options
        ? { ...options, chooser: [...options.chooser] }
        : options,
    );
    await expect(upload(target, staged, 30)).rejects.toMatchObject({
      code: 'invalid_upload_target',
      actionState,
    });
    expect(target.calls.some((event) => event.startsWith('attach:'))).toBe(
      false,
    );
    expect(target.calls.includes('disarm')).toBe(
      'kind' in options ? false : true,
    );
  },
);

test('upload sends input at most once and checks the grant again before attachment', async () => {
  const target = uploadFake({ chooser: ['chooser'], fail: 'attach' });
  await expect(upload(target)).rejects.toMatchObject({
    code: 'action_uncertain',
    actionState: 'uncertain',
    message: expect.stringContaining('fresh tab_snapshot'),
  });
  expect(target.calls).toEqual([
    'arm',
    'listen',
    'click',
    'attach:chooser:one,two',
    'disarm',
  ]);
  const revoked = uploadFake({ chooser: ['file'] });
  let allowed = true;
  await expect(
    upload(revoked, staged, 500, () => {
      if (!allowed) {
        throw new TaskFileError('file_access_disabled', 'Revoked');
      }
      allowed = false;
    }),
  ).rejects.toMatchObject({
    code: 'file_access_disabled',
    actionState: 'sent',
  });
  expect(revoked.calls).toEqual(['arm', 'listen', 'click', 'disarm']);
  const failedClick = uploadFake({ fail: 'click' });
  await expect(upload(failedClick)).rejects.toMatchObject({
    code: 'action_uncertain',
    actionState: 'uncertain',
  });
  expect(failedClick.calls).toEqual(['arm', 'listen', 'click', 'disarm']);
});

class TestElement {
  connected = true;
  disabled = false;
  visible = true;
  parentElement = null;
  readonly attributes = new Map<string, string>();
  readonly events: string[] = [];
  ownerDocument = {};
  readonly inputs: TestInput[] = [];
  private readonly tree = {
    querySelectorAll: () => this.inputs,
  };

  get isConnected() {
    return this.connected;
  }
  getRootNode() {
    return this.tree;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  matches(selector: string) {
    return selector === ':disabled' && this.disabled;
  }
  checkVisibility() {
    return this.visible;
  }
  dispatchEvent(event: Event) {
    this.events.push(event.type);
  }
}

class TestInput extends TestElement {
  type = 'file';
  multiple = true;
  files: File[] = [];
}

class TestTransfer {
  files: File[] = [];
  items = { add: (file: File) => this.files.push(file) };
}

class TestHandle {
  constructor(readonly value: unknown) {}
  asElement() {
    return this.value instanceof TestElement ? this : null;
  }
  rawValue() {
    return this.value;
  }
  dispose() {}
}

function fakeBrowserUpload(target: TestElement) {
  // The utility realm evaluates the production browser functions. No public
  // evaluate or setInputFiles methods are available on the fake client handle.
  const realm = createContext({
    Element: TestElement,
    HTMLInputElement: TestInput,
    HTMLLabelElement: class {},
    document: target.ownerDocument,
    ShadowRoot: class {},
    DataTransfer: TestTransfer,
    Event,
    File,
  });
  let receiver: ((event: { element(): unknown }) => void) | undefined;
  let click = () => {};
  let beforeAttach = () => {};
  let trial = () => {};
  let clicks = 0;
  let batches = 0;
  const dispatch = (fn: Function, args: unknown[]) => {
    if (args.length >= 3 && args[1] instanceof TestHandle) {
      beforeAttach();
      batches++;
    }
    const run = runInContext('(' + fn.toString() + ')', realm);
    return run(
      args.map((arg) => (arg instanceof TestHandle ? arg.value : arg)),
    );
  };
  const utility = {
    world: 'utility',
    async evaluate(fn: Function, args: unknown[]) {
      return dispatch(fn, args);
    },
    async evaluateHandle(fn: Function, args: unknown[]) {
      return new TestHandle(dispatch(fn, args));
    },
  };
  const frame = { utilityContext: async () => utility };
  function element(node: TestElement) {
    return {
      _connection: {
        toImpl: () =>
          Object.assign(new TestHandle(node), {
            _frame: frame,
          }),
      },
      async click(options: { trial?: boolean }) {
        if (options.trial) {
          trial();
        } else {
          clicks++;
          click();
        }
      },
      async dispose() {},
    };
  }
  const exact = element(target);
  const locator = {
    count: async () => 1,
    elementHandle: async () => exact,
  };
  const page = {
    on: (_event: string, listener: typeof receiver) => {
      receiver = listener;
    },
    off: () => {
      receiver = undefined;
    },
  };
  return {
    onClick: (run: () => void) => {
      click = run;
    },
    beforeAttach: (run: () => void) => {
      beforeAttach = run;
    },
    onTrial: (run: () => void) => {
      trial = run;
    },
    shareDocument: (node: TestElement) => {
      node.ownerDocument = target.ownerDocument;
      node.getRootNode = () => target.getRootNode();
    },
    choose: (node: TestInput) => receiver?.({ element: () => element(node) }),
    get clicks() {
      return clicks;
    },
    get batches() {
      return batches;
    },
    get listening() {
      return !!receiver;
    },
    async upload(files = staged, ms = 200) {
      const budget = taskActionBudget(ms);
      try {
        return await uploadInPage(
          page as unknown as Page,
          locator as unknown as Locator,
          files,
          budget,
          () => {},
        );
      } finally {
        budget.close();
      }
    },
  };
}

test('the production upload attaches a 60 MiB batch to the exact input once', async () => {
  const input = new TestInput();
  const browser = fakeBrowserUpload(input);
  const size = 20 * 1024 * 1024;
  const files = ['one', 'two', 'three'].map((name, index) => ({
    file: { uploadId: crypto.randomUUID(), name, bytes: size },
    payload: {
      name,
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(size, index + 1),
    },
  }));
  expect(await browser.upload(files, 10000)).toEqual({
    ok: true,
    files: files.map((file) => file.file),
  });
  expect(browser.clicks).toBe(0);
  expect(browser.batches).toBe(1);
  expect(input.events).toEqual(['input', 'change']);
  expect(input.files.map((file) => [file.name, file.size])).toEqual(
    files.map(({ file }) => [file.name, size]),
  );
  const third = input.files[2];
  expect(new Uint8Array(await third.slice(size - 1).arrayBuffer())[0]).toBe(3);
});

test('a sole unrelated input revealed by a click receives no staged bytes', async () => {
  const trigger = new TestElement();
  const unrelated = new TestInput();
  unrelated.visible = false;
  trigger.inputs.push(unrelated);
  const browser = fakeBrowserUpload(trigger);
  browser.shareDocument(unrelated);
  browser.onClick(() => {
    unrelated.visible = true;
  });

  await expect(browser.upload(staged, 30)).rejects.toMatchObject({
    code: 'invalid_upload_target',
    actionState: 'sent',
  });
  expect(unrelated.visible).toBe(true);
  expect(unrelated.files).toEqual([]);
  expect(unrelated.events).toEqual([]);
  expect(browser.batches).toBe(0);
  expect(browser.clicks).toBe(1);
  expect(browser.listening).toBe(false);
});

test.each([
  'unmarked',
  'ambiguous',
  'foreign',
  'before-input',
  'expired',
] as const)('production upload checks chooser events (%s)', async (mode) => {
  const trigger = new TestElement();
  const input = new TestInput();
  const decoy = new TestInput();
  const browser = fakeBrowserUpload(trigger);
  if (mode !== 'foreign') {
    browser.shareDocument(input);
  }
  browser.shareDocument(decoy);
  if (mode === 'before-input') {
    browser.onTrial(() => browser.choose(input));
  }
  browser.onClick(() => {
    if (mode === 'before-input') {
      return;
    }
    if (mode === 'expired') {
      blockEventLoop(65);
    }
    browser.choose(input);
    if (mode === 'ambiguous') {
      browser.choose(decoy);
    }
  });

  if (mode === 'unmarked') {
    expect(await browser.upload()).toMatchObject({ ok: true });
    expect(input.files.map((file) => file.name)).toEqual(['one', 'two']);
    expect(browser.batches).toBe(1);
  } else {
    await expect(browser.upload(staged, 50)).rejects.toMatchObject({
      code: 'invalid_upload_target',
      actionState: 'sent',
    });
    expect(input.files).toEqual([]);
  }
  expect(decoy.files).toEqual([]);
  expect(browser.clicks).toBe(1);
  expect(browser.listening).toBe(false);
});

test.each(['disabled', 'directory', 'single', 'detached'] as const)(
  'the final attachment refuses an input that became %s',
  async (condition) => {
    const input = new TestInput();
    const browser = fakeBrowserUpload(input);
    browser.beforeAttach(() => {
      switch (condition) {
        case 'disabled':
          input.disabled = true;
          break;
        case 'directory':
          input.attributes.set('webkitdirectory', '');
          break;
        case 'single':
          input.multiple = false;
          break;
        case 'detached':
          input.connected = false;
          break;
      }
    });
    await expect(browser.upload()).rejects.toMatchObject({
      code: 'invalid_upload_target',
      actionState: 'not_sent',
    });
    expect(input.files).toEqual([]);
    expect(input.events).toEqual([]);
  },
);

function fakeDownload(
  path: string,
  url = 'https://file.test/signed?private=1',
  work = Promise.resolve(path),
) {
  return {
    cancelled: 0,
    deleted: 0,
    url: () => url,
    suggestedFilename: () => 'sample.txt',
    path: () => work,
    async cancel() {
      this.cancelled++;
    },
    async delete() {
      this.deleted++;
    },
  };
}
type FakeDownload = ReturnType<typeof fakeDownload>;
function fakePage(href = 'https://page.test/') {
  let closed = false;
  const listeners: Array<(download: FakeDownload) => void> = [];
  const closeListeners: Array<() => void> = [];
  return {
    listeners,
    url: () => href,
    isClosed: () => closed,
    on(
      ...[event, fn]:
        ['download', (download: FakeDownload) => void] | ['close', () => void]
    ) {
      if (event === 'close') {
        closeListeners.push(fn);
      } else {
        listeners.push(fn);
      }
    },
    emit(download: FakeDownload) {
      for (const fire of listeners) {
        fire(download);
      }
    },
    close() {
      closed = true;
      for (const fire of closeListeners) {
        fire();
      }
    },
  };
}
function captures() {
  const saved: string[] = [];
  let allowed = true;
  let beforeSave = () => {};
  const control = createDownloadCapture({
    allowed: () => allowed,
    store: {
      async download(path, name, check) {
        beforeSave();
        check();
        saved.push(path);
        return { path, name, bytes: 1, downloadId: crypto.randomUUID() };
      },
    },
  });
  async function run(
    page: ReturnType<typeof fakePage>,
    activate: (start: () => void) => Promise<void>,
    ms = 200,
  ) {
    const time = taskActionBudget(ms);
    try {
      return await control.clickAndCapture(page, activate, time);
    } finally {
      time.close();
    }
  }
  return {
    control,
    run,
    saved,
    grant(on: boolean) {
      allowed = on;
    },
    before(work: () => void) {
      beforeSave = work;
    },
  };
}

test.each([
  ['https://page.test', 'https://download.test/file', true],
  ['https://page.test', 'http://download.test/file', true],
  ['https://page.test', 'blob:http://download.test/id', true],
  ['https://page.test', 'blob:https://download.test/id', true],
  ['https://page.test', 'blob:null/id', false],
  ['https://page.test', 'file:///private', false],
  ['https://page.test', 'data:text/plain,content', false],
  ['about:blank', 'https://download.test/', false],
])(
  'checks both download source and document (%s, %s)',
  (page, source, expected) => {
    expect(webDownload(page, source)).toBe(expected);
  },
);

test('one capture per event, with first same-tab event after input for explicit capture', async () => {
  const f = captures();
  const page = fakePage(),
    other = fakePage();
  f.control.watch(page);
  f.control.watch(page);
  f.control.watch(other);
  const result = await f.run(page, async (start) => {
    page.emit(fakeDownload('before'));
    other.emit(fakeDownload('other'));
    start();
    const explicit = fakeDownload('explicit');
    page.emit(explicit);
    page.emit(explicit);
    page.emit(fakeDownload('next', 'blob:https://page.test/blob'));
    throw Error('download navigation interrupted the click response');
  });
  expect(result).toMatchObject({ ok: true, path: 'explicit' });
  expect(f.saved.sort()).toEqual(['before', 'explicit', 'next', 'other']);
  expect(page.listeners.length).toBe(1);
});

test('grant is live at the event and before publication', async () => {
  const f = captures(),
    page = fakePage();
  f.control.watch(page);
  f.grant(false);
  page.emit(fakeDownload('off'));
  f.grant(true);
  await expect(
    f.run(page, async (start) => {
      start();
      f.grant(false);
      page.emit(fakeDownload('event without grant'));
      f.grant(true);
    }),
  ).rejects.toMatchObject({
    code: 'file_access_disabled',
    actionState: 'sent',
  });
  f.before(() => f.grant(false));
  await expect(
    f.run(page, async (start) => {
      start();
      page.emit(fakeDownload('revoked while writing'));
    }),
  ).rejects.toMatchObject({
    code: 'file_access_disabled',
    actionState: 'sent',
  });
  expect(f.saved).toEqual([]);
});

test('distinguishes denied source, spool failure, quota, and input failure', async () => {
  const f = captures(),
    page = fakePage();
  for (const [download, code] of [
    [fakeDownload('denied', 'file:///private'), 'download_source_denied'],
    [
      {
        ...fakeDownload('failed'),
        async path() {
          throw Error('private URL');
        },
      },
      'download_failed',
    ],
    [fakeDownload('quota'), 'file_limit'],
  ] as const) {
    f.before(() => {
      throw new TaskFileError('file_limit', 'Remove a file.');
    });
    await expect(
      f.run(page, async (start) => {
        start();
        page.emit(download);
      }),
    ).rejects.toMatchObject({ code, actionState: 'sent' });
  }
  for (const input of [false, true]) {
    await expect(
      f.run(page, async (start) => {
        if (input) {
          start();
        }
        throw Error('action failed');
      }),
    ).rejects.toMatchObject(
      input
        ? { code: 'action_uncertain', actionState: 'uncertain' }
        : { code: 'download_failed', actionState: 'not_sent' },
    );
  }
  await expect(
    f.run(page, async () => {
      throw Error('The tab must reject before activating.');
    }),
  ).rejects.toMatchObject({
    code: 'action_uncertain',
    actionState: 'not_sent',
  });
  expect(f.saved).toEqual([]);
});

test('an expired claim preserves passive downloads and refuses further clicks on that tab', async () => {
  const f = captures();
  const oldTab = fakePage();
  const newTab = fakePage();
  await expect(
    f.run(oldTab, async (start) => start(), 25),
  ).rejects.toMatchObject({
    code: 'download_not_started',
    actionState: 'sent',
    message: expect.stringContaining('new tab'),
  });

  const passive = fakeDownload('unrelated passive');
  oldTab.emit(passive);
  let retries = 0;
  const retry = () =>
    f.run(oldTab, async (start) => {
      start();
      retries++;
    });

  await expect(retry()).rejects.toMatchObject({
    code: 'action_uncertain',
    actionState: 'not_sent',
    message: expect.stringContaining('new tab'),
  });
  const late = fakeDownload('old late event');
  const next = fakeDownload('new tab click');
  const result = await f.run(newTab, async (start) => {
    start();
    oldTab.emit(late);
    oldTab.emit(late);
    newTab.emit(next);
  });
  expect(result.path).toBe('new tab click');
  await expect(retry()).rejects.toMatchObject({ actionState: 'not_sent' });
  expect(retries).toBe(0);
  expect(f.saved).toEqual([
    'unrelated passive',
    'old late event',
    'new tab click',
  ]);
  for (const download of [passive, late, next]) {
    expect(download.cancelled).toBe(0);
    expect(download.deleted).toBe(1);
  }
});

test('an event after the absolute deadline cannot claim an explicit reply before the timer runs', async () => {
  const f = captures();
  const page = fakePage();
  const late = fakeDownload('expired');
  await expect(
    f.run(
      page,
      async (start) => {
        start();
        blockEventLoop(65);
        page.emit(late);
      },
      50,
    ),
  ).rejects.toMatchObject({
    code: 'download_not_started',
    actionState: 'sent',
  });
  expect(f.saved).toEqual(['expired']);
  expect(late.cancelled).toBe(0);
  expect(late.deleted).toBe(1);
});

test('a timeout before input leaves the same tab available for explicit downloads', async () => {
  const f = captures();
  const page = fakePage();
  const trial = Promise.withResolvers<void>();
  let clicks = 0;
  const first = f.run(
    page,
    async (start) => {
      await trial.promise;
      start();
      clicks++;
    },
    25,
  );
  await expect(first).rejects.toMatchObject({
    code: 'download_failed',
    actionState: 'not_sent',
  });
  trial.resolve();
  const next = await f.run(page, async (start) => {
    start();
    clicks++;
    page.emit(fakeDownload('next'));
  });
  expect(next.path).toBe('next');
  expect(clicks).toBe(1);
  expect(f.saved).toEqual(['next']);
});

test('a capture that starts before the deadline saves once after the explicit wait expires', async () => {
  const f = captures();
  const page = fakePage();
  const pending = Promise.withResolvers<string>();
  const stored = Promise.withResolvers<void>();
  f.before(stored.resolve);
  const slow = fakeDownload('slow', undefined, pending.promise);
  await expect(
    f.run(
      page,
      async (start) => {
        start();
        page.emit(slow);
        page.emit(slow);
      },
      25,
    ),
  ).rejects.toMatchObject({
    code: 'download_failed',
    actionState: 'sent',
    message: expect.stringContaining('new tab'),
  });
  expect(slow.cancelled).toBe(0);
  expect(slow.deleted).toBe(0);
  expect(f.saved).toEqual([]);
  pending.resolve('slow');
  await stored.promise;
  await Bun.sleep(0);
  expect(f.saved).toEqual(['slow']);
  expect(slow.cancelled).toBe(0);
  expect(slow.deleted).toBe(1);
});

test('closing a tab prevents an active capture from publishing', async () => {
  const f = captures(),
    page = fakePage();
  const pending = Promise.withResolvers<string>();
  const download = fakeDownload('closing', undefined, pending.promise);
  const work = f.run(page, async (start) => {
    start();
    page.emit(download);
  });
  await Bun.sleep(0);
  page.close();
  pending.resolve('closing');
  await expect(work).rejects.toMatchObject({
    code: 'download_failed',
    actionState: 'sent',
  });
  expect(f.saved).toEqual([]);
});

test('a timed-out upload attachment retains the real input until it settles', async () => {
  const target = uploadFake({ kind: 'multiple' });
  const pending = Promise.withResolvers<boolean>();
  const retained: Promise<unknown>[] = [];
  let sent = 0;
  const time = taskActionBudget(15, (work) => retained.push(work));
  try {
    await expect(
      uploadToTarget(
        {
          ...target,
          attach: () => {
            sent++;
            return pending.promise;
          },
        },
        staged,
        time,
        () => {},
      ),
    ).rejects.toMatchObject({
      code: 'action_uncertain',
      actionState: 'uncertain',
    });
    expect(sent).toBe(1);
    expect(retained.length).toBe(1);
    pending.resolve(true);
    await retained[0];
  } finally {
    pending.resolve(true);
    time.close();
  }
});
