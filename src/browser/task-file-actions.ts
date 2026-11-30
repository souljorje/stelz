import type {
  Download,
  ElementHandle,
  FileChooser,
  Locator,
  Page,
} from 'playwright-core';

import {
  type ActionState,
  type DownloadFile,
  TaskFileError,
} from '../profiles/task-file-contract.ts';
import type { createTaskFileStore } from '../profiles/task-files.ts';
import { clickOnce } from './click-guard.ts';
import { ACTION_LIMIT_MS } from './deadlines.ts';

type Store = ReturnType<typeof createTaskFileStore>;
type Upload = Awaited<ReturnType<Store['upload']>>;
const timedOut = new Error('Task file action reached its time limit.');

export function taskActionBudget(
  limit = ACTION_LIMIT_MS,
  retain?: (work: Promise<unknown>) => void,
) {
  const abort = new AbortController();
  const end = performance.now() + limit;
  const timer = setTimeout(() => abort.abort(timedOut), limit);
  return {
    signal: abort.signal,
    expired: () => performance.now() >= end,
    wait: <T>(work: Promise<T>) => until(work, abort.signal),
    async input<T>(work: Promise<T>) {
      let settled = false;
      const input = work.finally(() => {
        settled = true;
      });
      try {
        return await until(input, abort.signal);
      } finally {
        if (!settled) {
          retain?.(input);
        }
      }
    },
    remaining() {
      const left = Math.ceil(end - performance.now());
      if (left <= 0) {
        abort.abort(timedOut);
      }
      abort.signal.throwIfAborted();
      return left;
    },
    close() {
      clearTimeout(timer);
      abort.abort(timedOut);
    },
  };
}

export type TaskActionBudget = ReturnType<typeof taskActionBudget>;

async function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let fail!: () => void;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        fail = () => reject(signal.reason);
        if (signal.aborted) {
          fail();
        } else {
          signal.addEventListener('abort', fail, { once: true });
        }
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', fail);
  }
}

type InputState = 'single' | 'multiple' | 'trigger' | 'invalid';
type UploadTarget<E> = {
  element: E;
  state(element: E): Promise<InputState>;
  prepare(files: Upload['payload'][]): Promise<void>;
  arm(): {
    begin(): void;
    opened: Promise<void>;
    recipient(): E | undefined;
    close(): void;
  };
  activate(beforeInput: () => void): Promise<void>;
  attach(element: E): Promise<boolean>;
};

const uploadTargetError = (state: ActionState) =>
  new TaskFileError(
    'invalid_upload_target',
    'Use one enabled file input or the exact element that opens its native chooser. The input must accept the number of staged files. Read a fresh tab_snapshot before another action.',
    state,
  );

const uncertain = (cause: unknown, recovery = '') =>
  new TaskFileError(
    'action_uncertain',
    `Input may have reached the page. Read a fresh tab_snapshot before another action.${recovery}`,
    'uncertain',
    cause,
  );

export async function uploadToTarget<E>(
  target: UploadTarget<E>,
  files: Upload[],
  budget: TaskActionBudget,
  assertAllowed: () => void,
) {
  let state: ActionState = 'not_sent';
  let pending: ReturnType<UploadTarget<E>['arm']> | undefined;
  try {
    let recipient = target.element;
    const input = await budget.wait(target.state(recipient));
    if (
      input !== 'trigger' &&
      input !== 'multiple' &&
      (input !== 'single' || files.length !== 1)
    ) {
      throw uploadTargetError(state);
    }
    await budget.wait(target.prepare(files.map((file) => file.payload)));
    if (input === 'trigger') {
      const active = (pending = target.arm());
      await budget.wait(
        target.activate(() => {
          assertAllowed();
          budget.remaining();
          active.begin();
          state = 'uncertain';
        }),
      );
      state = 'sent';
      await budget.wait(active.opened);
      const candidate = active.recipient();
      if (!candidate) {
        throw uploadTargetError(state);
      }
      recipient = candidate;
    }
    assertAllowed();
    budget.remaining();
    const beforeAttachment = state;
    state = 'uncertain';
    if (!(await budget.input(target.attach(recipient)))) {
      state = beforeAttachment;
      throw uploadTargetError(state);
    }
    return { ok: true, files: files.map((file) => file.file) };
  } catch (error) {
    if (error instanceof TaskFileError) {
      throw new TaskFileError(error.code, error.message, state, error.cause);
    }
    if (state === 'uncertain') {
      throw uncertain(error);
    }
    throw uploadTargetError(state);
  } finally {
    pending?.close();
  }
}

async function exactElement(locator: Locator, budget: TaskActionBudget) {
  if ((await budget.wait(locator.count())) !== 1) {
    throw Error('Use a target that resolves to one element.');
  }
  const handle = locator.elementHandle({ timeout: budget.remaining() });
  try {
    return await budget.wait(handle);
  } catch (error) {
    void handle.then(dispose, () => {});
    throw error;
  }
}

type DisposableHandle = Pick<ElementHandle, 'dispose'>;

function dispose(handle: DisposableHandle | undefined) {
  void handle?.dispose().catch(() => {});
}

type UtilityHandle<T> = {
  readonly valueType?: T;
  dispose(): void;
};

type UtilityArgs<A extends unknown[]> = {
  [K in keyof A]: A[K] | UtilityHandle<NonNullable<A[K]>>;
};

type UtilityContext = {
  world: string;
  evaluate<A extends unknown[], R>(
    run: (args: A) => R,
    args: UtilityArgs<A>,
  ): Promise<R>;
  evaluateHandle<A extends unknown[], R>(
    run: (args: A) => R,
    args: UtilityArgs<A>,
  ): Promise<UtilityHandle<NonNullable<R>>>;
};

function localElement(element: ElementHandle) {
  // Playwright 1.62.1's in-process dispatcher exposes the Firefox utility
  // world. Public evaluate runs in the page's world. Fail closed if the
  // pinned runtime cannot provide the isolated context.
  const client = element as ElementHandle & {
    _connection?: {
      toImpl?: (handle: ElementHandle) => UtilityHandle<Element> & {
        _frame: { utilityContext(): Promise<UtilityContext> };
      };
    };
  };
  const server = client._connection?.toImpl?.(element);
  if (!server) {
    throw Error('The upload requires an in-process browser.');
  }
  return server;
}

// These factories run in Firefox's isolated world and capture no Node values.
function createUploadSelection() {
  const transfer = new DataTransfer();
  const parts: BlobPart[] = [];

  function state(node: Element): InputState {
    if (
      !(node instanceof Element) ||
      !node.isConnected ||
      node.ownerDocument !== document ||
      node.matches(':disabled')
    ) {
      return 'invalid';
    }
    for (let current: Element | null = node; current;) {
      if (current.matches('[inert],[aria-disabled="true" i]')) {
        return 'invalid';
      }
      const root = current.getRootNode();
      current =
        current.assignedSlot ??
        current.parentElement ??
        (root instanceof ShadowRoot ? root.host : null);
    }
    if (node instanceof HTMLInputElement) {
      if (node.type === 'file') {
        if (
          node.hasAttribute('webkitdirectory') ||
          node.hasAttribute('directory')
        ) {
          return 'invalid';
        }
        return node.multiple ? 'multiple' : 'single';
      }
      if (!['button', 'submit', 'reset', 'image'].includes(node.type)) {
        return 'invalid';
      }
    }
    return 'trigger';
  }

  return {
    state,
    addPart(part: Uint8Array<ArrayBuffer>) {
      parts.push(part);
    },
    addFile(name: string, type: string) {
      transfer.items.add(new File(parts, name, { type }));
      parts.length = 0;
    },
    attach(node: Element, original: Element) {
      if (!original.isConnected || original.ownerDocument !== document) {
        return false;
      }
      const kind = state(node);
      if (
        kind !== 'multiple' &&
        (kind !== 'single' || transfer.files.length !== 1)
      ) {
        return false;
      }
      // Keep the final check and assignment in one synchronous evaluation.
      (node as HTMLInputElement).files = transfer.files;
      node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
  };
}

type UploadSelection = ReturnType<typeof createUploadSelection>;

export async function uploadInPage(
  page: Page,
  locator: Locator,
  files: Upload[],
  budget: TaskActionBudget,
  assertAllowed: () => void,
) {
  let selectionHandle: UtilityHandle<UploadSelection> | undefined;
  let element: ElementHandle | undefined;
  try {
    const exact = (element = await exactElement(locator, budget));
    const trigger = localElement(exact);
    const utility = await budget.wait(trigger._frame.utilityContext());
    if (utility.world !== 'utility') {
      throw Error('The upload requires an isolated browser context.');
    }
    const prepared = utility.evaluateHandle(createUploadSelection, []);
    try {
      selectionHandle = await budget.wait(prepared);
    } catch (error) {
      void prepared.then(
        (handle) => handle.dispose(),
        () => {},
      );
      throw error;
    }
    const selection = selectionHandle;
    let chooserCount = 0;
    let chooser: ReturnType<typeof localElement> | undefined;
    let chooserElement: ElementHandle | undefined;
    try {
      return await uploadToTarget<ReturnType<typeof localElement>>(
        {
          element: trigger,
          state: (node) =>
            utility.evaluate(
              ([files, input]: [UploadSelection, Element]) =>
                files.state(input),
              [selection, node],
            ),
          async prepare(payloads) {
            // Playwright limits a setInputFiles buffer batch to less than
            // 50 MiB. Build the complete FileList in bounded protocol calls.
            const chunk = 4 * 1024 * 1024;
            for (const { buffer, name, mimeType } of payloads) {
              for (let offset = 0; offset < buffer.length; offset += chunk) {
                budget.remaining();
                const part = new Uint8Array(
                  buffer.subarray(offset, offset + chunk),
                );
                await budget.wait(
                  utility.evaluate(
                    ([files, bytes]: [
                      UploadSelection,
                      Uint8Array<ArrayBuffer>,
                    ]) => files.addPart(bytes),
                    [selection, part],
                  ),
                );
              }
              budget.remaining();
              await budget.wait(
                utility.evaluate(
                  ([files, filename, type]: [
                    UploadSelection,
                    string,
                    string,
                  ]) => files.addFile(filename, type),
                  [selection, name, mimeType],
                ),
              );
            }
          },
          arm() {
            let active = false;
            const opened = Promise.withResolvers<void>();
            const choose = (event: FileChooser) => {
              const input = event.element();
              if (active && !budget.signal.aborted && !budget.expired()) {
                chooserCount++;
                if (chooserCount === 1) {
                  chooserElement = input;
                  try {
                    chooser = localElement(input);
                  } catch {
                    // Unknown browser handles cannot receive files.
                  }
                  opened.resolve();
                  return;
                }
              }
              if (input !== exact && input !== chooserElement) {
                dispose(input);
              }
            };
            page.on('filechooser', choose);
            return {
              begin() {
                active = true;
              },
              opened: opened.promise,
              recipient: () => (chooserCount === 1 ? chooser : undefined),
              close() {
                active = false;
                page.off('filechooser', choose);
              },
            };
          },
          activate: (beforeInput) =>
            clickOnce(
              (options) =>
                options.trial
                  ? exact.click(options)
                  : budget.input(exact.click(options)),
              budget.remaining,
              'left',
              beforeInput,
            ),
          attach: (node) => {
            if (chooserCount > 1 || node._frame !== trigger._frame) {
              return Promise.resolve(false);
            }
            return utility.evaluate(
              ([files, input, original]: [UploadSelection, Element, Element]) =>
                files.attach(input, original),
              [selection, node, trigger],
            );
          },
        },
        files,
        budget,
        assertAllowed,
      );
    } finally {
      if (chooserElement !== exact) {
        dispose(chooserElement);
      }
    }
  } catch (error) {
    if (error instanceof TaskFileError) {
      throw error;
    }
    throw uploadTargetError('not_sent');
  } finally {
    selectionHandle?.dispose();
    dispose(element);
  }
}

type BrowserDownload = Pick<
  Download,
  'url' | 'suggestedFilename' | 'path' | 'cancel' | 'delete'
>;
type DownloadPage = {
  url(): string;
  isClosed(): boolean;
  on(event: 'download', listener: (download: BrowserDownload) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
};
const downloadError = (code: string, message: string, state?: ActionState) =>
  new TaskFileError(code, message, state);
const downloadFailed = () =>
  downloadError('download_failed', 'The browser could not save this download.');
const cancel = (download: BrowserDownload) => {
  void download.cancel().catch(() => {});
};
function webUrl(url: string) {
  return (
    URL.canParse(url) && ['https:', 'http:'].includes(new URL(url).protocol)
  );
}
export function webDownload(pageUrl: string, downloadUrl: string) {
  return (
    webUrl(pageUrl) &&
    (webUrl(downloadUrl) ||
      (downloadUrl.startsWith('blob:') &&
        URL.canParse(downloadUrl) &&
        webUrl(new URL(downloadUrl).origin)))
  );
}

type Claim = {
  started: boolean;
  eligible(): boolean;
  take(capture: Promise<DownloadFile>): void;
};
type WatchedPage = {
  closed: AbortController;
  claim?: Claim;
  explicitBlocked?: boolean;
};

const newTab = 'Use a new tab for another explicit download.';

export function createDownloadCapture({
  store,
  allowed,
}: {
  store: Pick<Store, 'download'>;
  allowed: () => boolean;
}) {
  const pages = new WeakMap<DownloadPage, WatchedPage>();
  const seen = new WeakSet<BrowserDownload>();

  function admission(page: DownloadPage, download: BrowserDownload) {
    if (!allowed()) {
      return downloadError(
        'file_access_disabled',
        'Allow task files is off for this profile.',
      );
    }
    if (!webDownload(page.url(), download.url())) {
      return downloadError(
        'download_source_denied',
        'Use a web page and an HTTP, HTTPS, or web-origin blob download.',
      );
    }
  }

  async function capture(
    download: BrowserDownload,
    signal: AbortSignal,
  ): Promise<DownloadFile> {
    const onAbort = () => cancel(download);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    try {
      signal.throwIfAborted();
      const path = await until(download.path(), signal);
      return await store.download(
        path,
        download.suggestedFilename(),
        () => {
          signal.throwIfAborted();
          if (!allowed()) {
            throw downloadError(
              'file_access_disabled',
              'Allow task files is off for this profile.',
            );
          }
        },
        signal,
      );
    } catch (error) {
      if (error instanceof TaskFileError) {
        throw error;
      }
      throw downloadFailed();
    } finally {
      signal.removeEventListener('abort', onAbort);
      // Playwright owns its spool. Delete it when this capture finishes or is canceled.
      void download.delete().catch(() => {});
    }
  }

  function watch(page: DownloadPage) {
    if (pages.has(page) || page.isClosed()) {
      return;
    }
    const watched: WatchedPage = { closed: new AbortController() };
    pages.set(page, watched);
    page.on('close', () => watched.closed.abort(downloadFailed()));
    page.on('download', (download) => {
      if (seen.has(download) || page.isClosed()) {
        return;
      }
      seen.add(download);
      const claim = watched.claim?.eligible() ? watched.claim : undefined;
      if (claim) {
        watched.claim = undefined;
      }
      const failure = admission(page, download);
      if (failure && !claim) {
        return;
      }
      const work = failure
        ? Promise.reject(failure)
        : capture(download, watched.closed.signal);
      void work.catch(() => {});
      claim?.take(work);
    });
  }

  async function clickAndCapture(
    page: DownloadPage,
    activate: (beforeInput: () => void) => Promise<void>,
    budget: TaskActionBudget,
  ) {
    watch(page);
    const watched = pages.get(page);
    if (!watched || page.isClosed()) {
      throw downloadError(
        'download_failed',
        'The tab closed before input.',
        'not_sent',
      );
    }
    if (watched.explicitBlocked) {
      throw downloadError('action_uncertain', newTab, 'not_sent');
    }
    let state: ActionState = 'not_sent';
    let event: Promise<DownloadFile> | undefined;
    const received = Promise.withResolvers<void>();
    const signal = AbortSignal.any([budget.signal, watched.closed.signal]);
    const claim: Claim = {
      started: false,
      eligible: () => claim.started && !signal.aborted && !budget.expired(),
      take(work) {
        event = work;
        received.resolve();
      },
    };
    watched.claim = claim;
    try {
      try {
        await until(
          activate(() => {
            signal.throwIfAborted();
            if (!allowed()) {
              throw downloadError(
                'file_access_disabled',
                'Allow task files is off for this profile.',
              );
            }
            budget.remaining();
            claim.started = true;
            state = 'uncertain';
          }),
          signal,
        );
      } catch (error) {
        // A same-tab event is evidence of input even when navigation aborts the click.
        if (!event || signal.aborted) {
          if (claim.started) {
            const needsNewTab = !event || budget.signal.aborted;
            throw uncertain(error, needsNewTab ? ` ${newTab}` : '');
          }
          throw error;
        }
      }
      state = 'sent';
      await until(received.promise, signal);
      const file = await until(event!, signal);
      budget.remaining();
      signal.throwIfAborted();
      return { ok: true, ...file };
    } catch (error) {
      const expired = budget.expired() || budget.signal.aborted;
      // Firefox supplies no click ID. A future event can belong to this action.
      if (claim.started && (expired || !event)) {
        watched.explicitBlocked = true;
      }
      if (error instanceof TaskFileError) {
        throw new TaskFileError(error.code, error.message, state, error.cause);
      }
      if (!event && expired && state === 'sent') {
        throw downloadError(
          'download_not_started',
          `No download started on this tab. Read a fresh tab_snapshot. ${newTab}`,
          state,
        );
      }
      throw downloadError(
        'download_failed',
        `The browser could not complete this download. Read a fresh tab_snapshot.${watched.explicitBlocked ? ` ${newTab}` : ''}`,
        state,
      );
    } finally {
      if (watched.claim === claim) {
        watched.claim = undefined;
      }
    }
  }

  return { watch, clickAndCapture };
}

export async function downloadInPage(
  captures: ReturnType<typeof createDownloadCapture>,
  page: Page,
  locator: Locator,
  budget: TaskActionBudget,
) {
  let element: ElementHandle | undefined;
  try {
    element = await exactElement(locator, budget);
    return await captures.clickAndCapture(
      page,
      (beforeInput) =>
        clickOnce(
          (options) =>
            options.trial
              ? element!.click(options)
              : budget.input(element!.click(options)),
          budget.remaining,
          'left',
          beforeInput,
        ),
      budget,
    );
  } catch (error) {
    if (error instanceof TaskFileError) {
      throw error;
    }
    throw downloadError(
      'download_failed',
      'Use a target that resolves to one enabled element.',
      'not_sent',
    );
  } finally {
    dispose(element);
  }
}
