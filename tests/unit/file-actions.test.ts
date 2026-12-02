import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';

import {
  createDownloadCapture,
  fileActionBudget,
  uploadInPage,
  webDownload,
} from '../../src/browser/file-actions.ts';
import { FileError } from '../../src/profiles/file-contract.ts';
import {
  fakeBrowserUpload,
  staged,
  TestElement,
  TestInput,
} from '../helpers/upload-fixture.ts';

function blockEventLoop(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  const budget = fileActionBudget();
  browser.onClick(() => {
    unrelated.visible = true;
    // End the chooser wait after the click returns.
    setImmediate(budget.close);
  });

  try {
    await expect(
      uploadInPage(browser.page, browser.locator, staged, budget, () => {}),
    ).rejects.toMatchObject({
      code: 'invalid_upload_target',
      actionState: 'sent',
    });
  } finally {
    budget.close();
  }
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

test.each([
  ['disabled', 'sent'],
  ['directory', 'not_sent'],
  ['single', 'sent'],
  ['detached', 'not_sent'],
] as const)(
  'the final attachment refuses an input that became %s',
  async (condition, actionState) => {
    const input = new TestInput();
    const browser = fakeBrowserUpload(
      actionState === 'sent' ? new TestElement() : input,
    );
    if (actionState === 'sent') {
      browser.shareDocument(input);
      browser.onClick(() => browser.choose(input));
    }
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
      actionState,
    });
    expect(input.files).toEqual([]);
    expect(input.events).toEqual([]);
  },
);

test.each(['disabled', 'single'] as const)(
  'upload rejects an initially %s input without sending input',
  async (condition) => {
    const input = new TestInput();
    input.disabled = condition === 'disabled';
    input.multiple = condition !== 'single';
    const browser = fakeBrowserUpload(input);
    await expect(browser.upload()).rejects.toMatchObject({
      code: 'invalid_upload_target',
      actionState: 'not_sent',
    });
    expect(browser.batches).toBe(0);
    expect(input.files).toEqual([]);
  },
);

test.each([
  ['trial', 'invalid_upload_target', 'not_sent', 0, 0],
  ['click', 'action_uncertain', 'uncertain', 1, 0],
  ['attach', 'action_uncertain', 'uncertain', 1, 1],
] as const)(
  'upload reports an input error during %s without repeating input',
  async (step, code, actionState, clicks, batches) => {
    const browser = fakeBrowserUpload(new TestElement());
    const input = new TestInput();
    browser.shareDocument(input);
    const fail = () => {
      throw Error('Input failed');
    };
    if (step === 'trial') {
      browser.onTrial(fail);
    }
    browser.onClick(step === 'click' ? fail : () => browser.choose(input));
    if (step === 'attach') {
      browser.beforeAttach(fail);
    }
    await expect(browser.upload()).rejects.toMatchObject({
      code,
      actionState,
      message: expect.stringContaining('fresh tab_snapshot'),
    });
    expect(browser.clicks).toBe(clicks);
    expect(browser.batches).toBe(batches);
    expect(browser.listening).toBe(false);
    expect(input.files).toEqual([]);
  },
);

test('upload checks the grant again after the chooser opens', async () => {
  const browser = fakeBrowserUpload(new TestElement());
  const input = new TestInput();
  browser.shareDocument(input);
  let allowed = true;
  browser.onClick(() => {
    browser.choose(input);
    allowed = false;
  });
  await expect(
    browser.upload(staged, 200, {
      assertAllowed() {
        if (!allowed) {
          throw new FileError('file_access_disabled', 'Revoked');
        }
      },
    }),
  ).rejects.toMatchObject({
    code: 'file_access_disabled',
    actionState: 'sent',
  });
  expect(browser.clicks).toBe(1);
  expect(browser.batches).toBe(0);
  expect(browser.listening).toBe(false);
  expect(input.files).toEqual([]);
});

test('a timed-out upload attachment retains the real input until it settles', async () => {
  const input = new TestInput();
  const browser = fakeBrowserUpload(input);
  const pending = Promise.withResolvers<void>();
  const retained: Promise<unknown>[] = [];
  browser.beforeAttach(() => pending.promise);
  try {
    await expect(
      browser.upload(staged, 100, { retain: (work) => retained.push(work) }),
    ).rejects.toMatchObject({
      code: 'action_uncertain',
      actionState: 'uncertain',
    });
    expect(browser.batches).toBe(1);
    expect(retained).toHaveLength(1);
    expect(input.files).toEqual([]);
    pending.resolve();
    await retained[0];
    expect(input.events).toEqual(['input', 'change']);
  } finally {
    pending.resolve();
  }
});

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
function fakePage(href = 'https://page.test/') {
  let closed = false;
  const events = new EventEmitter();
  return Object.assign(events, {
    url: () => href,
    isClosed: () => closed,
    close() {
      closed = true;
      events.emit('close');
    },
  });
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
    const time = fileActionBudget(ms);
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
    page.emit('download', fakeDownload('before'));
    other.emit('download', fakeDownload('other'));
    start();
    page.emit('download', fakeDownload('explicit'));
    page.emit('download', fakeDownload('next', 'blob:https://page.test/blob'));
    throw Error('download navigation interrupted the click response');
  });
  expect(result).toMatchObject({ ok: true, path: 'explicit' });
  expect(f.saved.sort()).toEqual(['before', 'explicit', 'next', 'other']);
  expect(page.listenerCount('download')).toBe(1);
});

test('grant is live at the event and before publication', async () => {
  const f = captures(),
    page = fakePage();
  f.control.watch(page);
  f.grant(false);
  page.emit('download', fakeDownload('off'));
  f.grant(true);
  await expect(
    f.run(page, async (start) => {
      start();
      f.grant(false);
      page.emit('download', fakeDownload('event without grant'));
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
      page.emit('download', fakeDownload('revoked while writing'));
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
      throw new FileError('file_limit', 'Remove a file.');
    });
    await expect(
      f.run(page, async (start) => {
        start();
        page.emit('download', download);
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
  oldTab.emit('download', passive);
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
    oldTab.emit('download', late);
    newTab.emit('download', next);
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
        page.emit('download', late);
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
    page.emit('download', fakeDownload('next'));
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
        page.emit('download', slow);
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
    page.emit('download', download);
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
