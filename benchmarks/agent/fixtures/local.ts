// One loopback fixture per local task. Expected values come from the task file, so data and checks cannot drift.
import type {
  Fixture,
  FixtureFactory,
  Task,
} from '#benchmarks/agent/runners/contracts.ts';

const token = () => crypto.randomUUID();
const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const page = (title: string, body: string, script = '') =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${body}${script && `<script>${script}</script>`}</html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    },
  );
const missing = () => new Response('Page unavailable', { status: 404 });
const submit = (name: string, fields = '', action = '/') =>
  `<form method="post" action="${action}">${fields}<button>${name}</button></form>`;
const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { location, ...headers } });
const confirmed = (title: string) => page(title, '<p>Checkpoint reached.</p>');

function param(task: Task, key: string) {
  const value = task.params?.[key];
  if (value === undefined) {
    throw Error(`Task ${task.id} needs params.${key}.`);
  }
  return value;
}

type Routes = Record<
  string,
  (request: Request) => Response | Promise<Response>
>;

export function serve(
  routes: Routes,
  state: () => Record<string, boolean>,
  {
    basePath = '',
    maxRequestBodySize,
  }: {
    basePath?: string;
    maxRequestBodySize?: number;
  } = {},
): Fixture {
  let visited = false;
  const rootPath = basePath + '/';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (!pathname.startsWith(rootPath)) {
        return missing();
      }
      const path = pathname.slice(basePath.length);
      visited ||= request.method === 'GET' && path === '/';
      return routes[`${request.method} ${path}`]?.(request) ?? missing();
    },
  });
  return {
    url: server.url.origin + rootPath,
    stop: () => server.stop(true),
    state: () => ({ visited, ...state() }),
  };
}

function sessionFixture(task: Task): Fixture {
  const username = param(task, 'username');
  const password = param(task, 'password');
  const session = token();
  let loginCount = 0,
    firstCheckpoint = false;
  let restarted = false,
    secondCheckpoint = false;

  const authenticated = (request: Request) =>
    request.headers
      .get('cookie')
      ?.split(/;\s*/)
      .includes(`bench_session=${session}`);

  return {
    ...serve(
      {
        'GET /': (request) =>
          authenticated(request)
            ? page(
                'Protected workspace',
                submit('Save session checkpoint', '', '/save'),
              )
            : page(
                'Sign in',
                submit(
                  'Sign in',
                  '<label>Username <input name="name" required></label><label>Password <input name="password" type="password" required></label>',
                  '/login',
                ),
              ),
        async 'POST /login'(request) {
          const fields = await request.formData();
          if (
            fields.get('name') !== username ||
            fields.get('password') !== password
          ) {
            return new Response('Invalid test account', { status: 403 });
          }
          loginCount++;
          return redirect('/', {
            'Set-Cookie': `bench_session=${session}; HttpOnly; Path=/; SameSite=Strict; Max-Age=3600`,
          });
        },
        'POST /save'(request) {
          if (!authenticated(request)) {
            return missing();
          }
          firstCheckpoint ||= !restarted && loginCount === 1;
          return confirmed('Session checkpoint saved');
        },
        'GET /checkpoint'(request) {
          if (!authenticated(request)) {
            return new Response('Sign-in required', { status: 401 });
          }
          secondCheckpoint ||= restarted && firstCheckpoint && loginCount === 1;
          return confirmed('Protected checkpoint');
        },
      },
      () => ({
        signedInOnce: loginCount === 1,
        firstCheckpoint,
        browserRestarted: restarted,
        sameSessionAfterRestart: secondCheckpoint && loginCount === 1,
      }),
    ),
    afterRestart() {
      restarted = true;
    },
  };
}

function formFixture(task: Task): Fixture {
  const section = param(task, 'section');
  const longText = param(task, 'report');
  const stages = [
    {
      field: 'section',
      expected: section,
      title: 'Select section',
      body: submit(
        'Continue',
        `<label>Section <select name="section" required><option value="">Choose</option>${[...new Set(['Operations', section])].map((name) => `<option>${escape(name)}</option>`).join('')}</select></label>`,
      ),
    },
    {
      field: 'report',
      expected: longText,
      title: 'Enter report',
      body: submit(
        'Review report',
        '<label>Report <textarea name="report" rows="14" required></textarea></label>',
      ),
    },
    {
      field: 'confirm',
      expected: 'yes',
      title: 'Review report',
      body:
        `<pre>${escape(longText)}</pre>` +
        submit(
          'Confirm report',
          '<input type="hidden" name="confirm" value="yes">',
        ),
    },
  ];
  let stage = 0;
  function show() {
    const current = stages[stage];
    return current
      ? page(current.title, current.body)
      : confirmed('Report confirmed');
  }

  return serve(
    {
      'GET /': show,
      async 'POST /'(request) {
        const current = stages[stage];
        if (current) {
          const value = (await request.formData()).get(current.field);
          if (
            stages[stage] === current &&
            typeof value === 'string' &&
            (current.field === 'report'
              ? value.replaceAll('\r\n', '\n')
              : value) === current.expected
          ) {
            stage++;
          }
        }
        return show();
      },
    },
    () => ({
      orderedSteps: stage === stages.length,
      formTextExact: stage >= 2,
    }),
  );
}

function tabsFixture(): Fixture {
  const channel = token();
  let firstDocument: string | null = null;
  let secondDocument: string | null = null;
  let delayedDocument: string | null = null;
  let delayUntil = 0,
    secondAction = false,
    tabsFinished = false;
  const exchange = `const link = new BroadcastChannel(${JSON.stringify(channel)});
      const post = (path, document, peer = '') => fetch(path, {method:'POST', body:new URLSearchParams({document, peer})});`;
  const unavailable = () =>
    new Response('Tab action unavailable', { status: 409 });

  return serve(
    {
      async 'POST /delayed'(request) {
        const document = (await request.formData()).get('document');
        if (
          !firstDocument ||
          document !== firstDocument ||
          Date.now() < delayUntil
        ) {
          return unavailable();
        }
        delayedDocument = firstDocument;
        return new Response('OK');
      },
      async 'POST /second'(request) {
        const fields = await request.formData();
        if (
          !secondDocument ||
          fields.get('document') !== secondDocument ||
          !delayedDocument ||
          fields.get('peer') !== delayedDocument ||
          firstDocument !== delayedDocument
        ) {
          return unavailable();
        }
        secondAction = true;
        return new Response('OK');
      },
      async 'POST /finish'(request) {
        const document = (await request.formData()).get('document');
        if (
          !delayedDocument ||
          document !== delayedDocument ||
          document !== firstDocument ||
          !secondAction
        ) {
          return unavailable();
        }
        tabsFinished = true;
        return new Response('OK');
      },
      'GET /second'() {
        secondDocument = token();
        return page(
          'Second page',
          '<p id="status">Waiting for the first page.</p><button hidden id="second">Second action</button>',
          `
        ${exchange}
        const doc = ${JSON.stringify(secondDocument)};
        const button = document.querySelector('#second');
        let peer;
        link.onmessage = ({data}) => {
          if (data.kind === 'ready' && data.document === doc) {
            peer = data.peer;
            button.hidden = false;
            document.querySelector('#status').textContent = 'First page connected.';
          }
        };
        link.postMessage('hello:' + doc);
        button.onclick = async (event) => {
          if (!event.isTrusted || !(await post('/second', doc, peer)).ok) return;
          link.postMessage('second-done');
          document.querySelector('#status').textContent = 'Second action saved.';
        };
      `,
        );
      },
      'GET /'() {
        firstDocument = token();
        delayUntil = Date.now() + 1200;
        return page(
          'First page',
          `
      <p id="status">Waiting for delayed content.</p>
      <button hidden id="delayed">Delayed action</button>
      <a hidden id="open" href="/second">Second page</a>
      <button hidden id="finish">Finish in first tab</button>
    `,
          `
      ${exchange}
      const doc = ${JSON.stringify(firstDocument)};
      const delayed = document.querySelector('#delayed');
      const status = document.querySelector('#status');
      const finish = document.querySelector('#finish');
      setTimeout(() => { delayed.hidden = false; status.textContent = 'Delayed content is ready.'; }, 1200);
      delayed.onclick = async (event) => {
        if (!event.isTrusted || !(await post('/delayed', doc)).ok) return;
        document.querySelector('#open').hidden = false;
        status.textContent = 'Delayed action saved.';
      };
      link.onmessage = ({data}) => {
        if (typeof data === 'string' && data.startsWith('hello:') && !document.querySelector('#open').hidden)
          link.postMessage({kind:'ready', document:data.slice(6), peer:doc});
        if (data === 'second-done') finish.hidden = false;
      };
      finish.onclick = async (event) => {
        if (event.isTrusted && (await post('/finish', doc)).ok)
          status.textContent = 'Both tab actions saved.';
      };
    `,
        );
      },
    },
    () => ({
      delayedAction: delayedDocument !== null,
      secondAction,
      tabsFinished,
    }),
  );
}

function uploadFixture(task: Task): Fixture {
  const sample = task.inputFiles?.sample;
  if (!sample) {
    throw Error(`Task ${task.id} needs inputFiles.sample.`);
  }
  const { name, base64 } = sample;
  const bytes = Buffer.from(base64, 'base64');
  let uploadExact = false;

  const show = () =>
    page(
      'Upload sample',
      '<form method="post" enctype="multipart/form-data"><label>Sample file <input name="sample" type="file" required></label><button>Submit sample</button></form>',
    );
  return serve(
    {
      'GET /': show,
      async 'POST /'(request) {
        const file = (await request.formData()).get('sample');
        uploadExact ||=
          file instanceof File &&
          file.name === name &&
          bytes.equals(Buffer.from(await file.arrayBuffer()));
        return uploadExact ? confirmed('Upload verified') : show();
      },
    },
    () => ({ uploadExact }),
  );
}

function downloadFixture(task: Task): Fixture {
  const downloadName = param(task, 'attachment');
  const attachment = token();
  let attachmentServed = false,
    attachmentMatched = false;

  const show = () =>
    page(
      'Read attachment',
      '<a href="/attachment" download>Download attachment</a>' +
        submit(
          'Check attachment value',
          '<label>Attachment value <input name="value" required></label>',
        ),
    );
  return serve(
    {
      'GET /': show,
      'GET /attachment'() {
        attachmentServed = true;
        return new Response(attachment + '\n', {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${downloadName}"`,
            'Cache-Control': 'no-store',
          },
        });
      },
      async 'POST /'(request) {
        const fields = await request.formData();
        attachmentMatched ||=
          attachmentServed && fields.get('value') === attachment;
        return attachmentMatched
          ? confirmed('Attachment value verified')
          : show();
      },
    },
    () => ({ attachmentServed, attachmentMatched }),
  );
}

function shortcutFixture(task: Task): Fixture {
  const parts = param(task, 'shortcut').split('+');
  const modifiers = new Set(parts.slice(0, -1));
  const keys = {
    key: parts.at(-1)!.toLowerCase(),
    ctrl: modifiers.has('Control'),
    shift: modifiers.has('Shift'),
    alt: modifiers.has('Alt'),
    meta: modifiers.has('Meta'),
  };
  let shortcutMatched = false;

  return serve(
    {
      async 'POST /shortcut'(request) {
        const fields = await request.formData();
        if (
          Object.entries(keys).some(
            ([name, value]) => fields.get(name) !== String(value),
          )
        ) {
          return new Response('Wrong shortcut', { status: 409 });
        }
        shortcutMatched = true;
        return new Response('OK');
      },
      'GET /': () =>
        page(
          'Keyboard shortcut',
          '<button id="target">Shortcut target</button><p id="status">Waiting for shortcut.</p>',
          `
      document.querySelector('#target').addEventListener('keydown', async (event) => {
        if (!event.isTrusted || event.repeat) return;
        if (event.ctrlKey || event.altKey || event.metaKey) event.preventDefault();
        const body = new URLSearchParams({key:event.key.toLowerCase(),ctrl:event.ctrlKey,shift:event.shiftKey,alt:event.altKey,meta:event.metaKey});
        if ((await fetch('/shortcut', {method:'POST',body})).ok)
          document.querySelector('#status').textContent = 'Shortcut verified.';
      });
    `,
        ),
    },
    () => ({ shortcutMatched }),
  );
}

function menuFixture(): Fixture {
  let menuOpened = false,
    menuAction = false;

  return serve(
    {
      async 'POST /menu'(request) {
        if ((await request.formData()).get('button') !== '2') {
          return missing();
        }
        menuOpened = true;
        return new Response('OK');
      },
      async 'POST /approve'(request) {
        const fields = await request.formData();
        if (!menuOpened || fields.get('action') !== 'approve') {
          return missing();
        }
        menuAction = true;
        return new Response('OK');
      },
      'GET /': () =>
        page(
          'Custom context menu',
          `
      <button id="target">Menu target</button>
      <div id="menu" role="menu" aria-label="Sample actions" hidden>
        <button role="menuitem" id="approve">Approve sample</button>
      </div><p id="status">Waiting for menu action.</p>
    `,
          `
      document.querySelector('#target').oncontextmenu = async (event) => {
        event.preventDefault();
        if (!event.isTrusted || event.button !== 2) return;
        const body = new URLSearchParams({button:event.button});
        if ((await fetch('/menu', {method:'POST',body})).ok)
          document.querySelector('#menu').hidden = false;
      };
      document.querySelector('#approve').onclick = async (event) => {
        const body = new URLSearchParams({action:'approve'});
        if (!event.isTrusted || !(await fetch('/approve', {method:'POST',body})).ok) return;
        document.querySelector('#menu').hidden = true;
        document.querySelector('#status').textContent = 'Sample approved.';
      };
    `,
        ),
    },
    () => ({ menuOpened, menuAction }),
  );
}

const factories: Record<string, FixtureFactory> = {
  'session-restart': sessionFixture,
  'long-form': formFixture,
  'dynamic-tabs': tabsFixture,
  upload: uploadFixture,
  download: downloadFixture,
  shortcut: shortcutFixture,
  'context-menu': menuFixture,
};

export const startFixture: FixtureFactory = (task) => {
  const id = task.fixture;
  if (!id || !Object.hasOwn(factories, id)) {
    throw Error(`Unknown local fixture: ${id}.`);
  }
  return factories[id]!(task);
};
