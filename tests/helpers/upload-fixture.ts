import { createContext, runInContext } from 'node:vm';

import type { Locator, Page } from 'playwright-core';

import {
  taskActionBudget,
  uploadInPage,
} from '../../src/browser/task-file-actions.ts';

export const staged = ['one', 'two'].map((name) => ({
  file: { uploadId: crypto.randomUUID(), name, bytes: 1 },
  payload: {
    name,
    buffer: Buffer.from([1]),
    mimeType: 'application/octet-stream',
  },
}));

export class TestElement {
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

export class TestInput extends TestElement {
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
  dispose() {}
}

export function fakeBrowserUpload(target: TestElement) {
  // The utility realm evaluates the production browser functions. No public
  // evaluate or setInputFiles methods are available on the fake client handle.
  const realm = createContext({
    Element: TestElement,
    HTMLInputElement: TestInput,
    document: target.ownerDocument,
    ShadowRoot: class {},
    DataTransfer: TestTransfer,
    Event,
    File,
  });
  let receiver: ((event: { element(): unknown }) => void) | undefined;
  let click = () => {};
  let beforeAttach: () => void | Promise<void> = () => {};
  let trial = () => {};
  let clicks = 0;
  let batches = 0;
  const dispatch = (fn: Function, args: unknown[]) => {
    const run = runInContext('(' + fn.toString() + ')', realm);
    return run(
      args.map((arg) => (arg instanceof TestHandle ? arg.value : arg)),
    );
  };
  const utility = {
    world: 'utility',
    async evaluate(fn: Function, args: unknown[]) {
      if (args.length === 3 && args[1] instanceof TestHandle) {
        batches++;
        const pending = beforeAttach();
        if (pending) {
          await pending;
        }
      }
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
  } as unknown as Locator;
  const page = {
    on: (_event: string, listener: typeof receiver) => {
      receiver = listener;
    },
    off: () => {
      receiver = undefined;
    },
  } as unknown as Page;
  return {
    page,
    locator,
    onClick: (run: () => void) => {
      click = run;
    },
    beforeAttach: (run: () => void | Promise<void>) => {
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
    async upload(
      files = staged,
      ms = 200,
      {
        assertAllowed = () => {},
        retain,
      }: {
        assertAllowed?: () => void;
        retain?: (work: Promise<unknown>) => void;
      } = {},
    ) {
      const budget = taskActionBudget(ms, retain);
      try {
        return await uploadInPage(page, locator, files, budget, assertAllowed);
      } finally {
        budget.close();
      }
    },
  };
}
