// One loopback fixture per local task. Expected values come from the task file, so data and checks cannot drift.
import type { Task } from '../runners/contracts.ts';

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

export function startFixture(task: Task) {
  const id = task.fixture;
  const param = (key: string) => {
    const value = task.params?.[key];
    if (value === undefined) {
      throw Error(`Task ${task.id} needs params.${key}.`);
    }
    return value;
  };
  const account = { name: '', password: '' },
    upload = { name: '', bytes: Buffer.alloc(0) },
    keys = { key: '', ctrl: false, shift: false, alt: false, meta: false };
  let section = '',
    longText = '',
    downloadName = '';
  switch (id) {
    case 'session-restart':
      account.name = param('username');
      account.password = param('password');
      break;
    case 'long-form':
      section = param('section');
      longText = param('report');
      break;
    case 'upload': {
      const sample = task.inputFiles?.sample;
      if (!sample) {
        throw Error(`Task ${task.id} needs inputFiles.sample.`);
      }
      upload.name = sample.name;
      upload.bytes = Buffer.from(sample.base64, 'base64');
      break;
    }
    case 'download':
      downloadName = param('attachment');
      break;
    case 'shortcut': {
      const parts = param('shortcut').split('+');
      const modifiers = new Set(parts.slice(0, -1));
      Object.assign(keys, {
        key: parts.at(-1)!.toLowerCase(),
        ctrl: modifiers.has('Control'),
        shift: modifiers.has('Shift'),
        alt: modifiers.has('Alt'),
        meta: modifiers.has('Meta'),
      });
      break;
    }
    case 'dynamic-tabs':
    case 'context-menu':
      break;
    default:
      throw Error(`Unknown local fixture: ${id}.`);
  }
  const session = token(),
    attachment = token(),
    channel = token();
  let visited = false,
    loginCount = 0,
    firstCheckpoint = false;
  let restarted = false,
    secondCheckpoint = false;
  let formStage: 'section' | 'report' | 'confirm' | 'done' = 'section';
  let firstDocument = '',
    secondDocument = '',
    delayUntil = 0;
  let delayedDocument = '';
  let delayedAction = false,
    secondAction = false,
    tabsFinished = false;
  let uploadExact = false,
    attachmentServed = false,
    attachmentMatched = false;
  let shortcutMatched = false,
    menuOpened = false,
    menuAction = false;

  async function sessionPage(request: Request, path: string) {
    const authenticated = request.headers
      .get('cookie')
      ?.split(/;\s*/)
      .includes(`bench_session=${session}`);
    if (path === '/login' && request.method === 'POST') {
      const fields = await request.formData();
      if (
        fields.get('name') !== account.name ||
        fields.get('password') !== account.password
      ) {
        return new Response('Invalid test account', { status: 403 });
      }
      loginCount++;
      return redirect('/', {
        'Set-Cookie': `bench_session=${session}; HttpOnly; Path=/; SameSite=Strict; Max-Age=3600`,
      });
    }
    if (path === '/checkpoint') {
      if (!authenticated) {
        return new Response('Sign-in required', { status: 401 });
      }
      secondCheckpoint ||= restarted && firstCheckpoint && loginCount === 1;
      return confirmed('Protected checkpoint');
    }
    if (path === '/save' && authenticated && request.method === 'POST') {
      firstCheckpoint ||= !restarted && loginCount === 1;
      return confirmed('Session checkpoint saved');
    }
    if (path !== '/') {
      return missing();
    }
    if (authenticated) {
      return page(
        'Protected workspace',
        submit('Save session checkpoint', '', '/save'),
      );
    }
    return page(
      'Sign in',
      submit(
        'Sign in',
        '<label>Username <input name="name" required></label><label>Password <input name="password" type="password" required></label>',
        '/login',
      ),
    );
  }

  async function formPage(request: Request) {
    if (request.method === 'POST') {
      const fields = await request.formData();
      if (formStage === 'section' && fields.get('section') === section) {
        formStage = 'report';
      } else if (formStage === 'report') {
        const report = fields.get('report');
        if (
          typeof report === 'string' &&
          report.replaceAll('\r\n', '\n') === longText
        ) {
          formStage = 'confirm';
        }
      } else if (formStage === 'confirm' && fields.get('confirm') === 'yes') {
        formStage = 'done';
      }
    }
    if (formStage === 'section') {
      return page(
        'Select section',
        submit(
          'Continue',
          `<label>Section <select name="section" required><option value="">Choose</option>${[...new Set(['Operations', section])].map((name) => `<option>${escape(name)}</option>`).join('')}</select></label>`,
        ),
      );
    }
    if (formStage === 'report') {
      return page(
        'Enter report',
        submit(
          'Review report',
          '<label>Report <textarea name="report" rows="14" required></textarea></label>',
        ),
      );
    }
    if (formStage === 'confirm') {
      return page(
        'Review report',
        `<pre>${escape(longText)}</pre>` +
          submit(
            'Confirm report',
            '<input type="hidden" name="confirm" value="yes">',
          ),
      );
    }
    return confirmed('Report confirmed');
  }

  async function tabsPage(request: Request, path: string) {
    if (request.method === 'POST') {
      const fields = await request.formData();
      const document = fields.get('document');
      if (
        path === '/delayed' &&
        document === firstDocument &&
        Date.now() >= delayUntil
      ) {
        delayedAction = true;
        delayedDocument = firstDocument;
      } else if (
        path === '/second' &&
        document === secondDocument &&
        delayedAction &&
        fields.get('peer') === delayedDocument &&
        firstDocument === delayedDocument
      ) {
        secondAction = true;
      } else if (
        path === '/finish' &&
        document === delayedDocument &&
        document === firstDocument &&
        secondAction
      ) {
        tabsFinished = true;
      } else {
        return new Response('Tab action unavailable', { status: 409 });
      }
      return new Response('OK');
    }
    const exchange = `const link = new BroadcastChannel(${JSON.stringify(channel)});
      const post = (path, document, peer = '') => fetch(path, {method:'POST', body:new URLSearchParams({document, peer})});`;
    if (path === '/second') {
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
    }
    if (path !== '/') {
      return missing();
    }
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
  }

  async function uploadPage(request: Request) {
    if (request.method === 'POST') {
      const file = (await request.formData()).get('sample');
      uploadExact ||=
        file instanceof File &&
        file.name === upload.name &&
        upload.bytes.equals(Buffer.from(await file.arrayBuffer()));
      if (uploadExact) {
        return confirmed('Upload verified');
      }
    }
    return page(
      'Upload sample',
      `<form method="post" enctype="multipart/form-data"><label>Sample file <input name="sample" type="file" required></label><button>Submit sample</button></form>`,
    );
  }

  async function downloadPage(request: Request, path: string) {
    if (path === '/attachment' && request.method === 'GET') {
      attachmentServed = true;
      return new Response(attachment + '\n', {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${downloadName}"`,
          'Cache-Control': 'no-store',
        },
      });
    }
    if (path !== '/') {
      return missing();
    }
    if (request.method === 'POST') {
      attachmentMatched ||=
        attachmentServed &&
        (await request.formData()).get('value') === attachment;
      if (attachmentMatched) {
        return confirmed('Attachment value verified');
      }
    }
    return page(
      'Read attachment',
      '<a href="/attachment" download>Download attachment</a>' +
        submit(
          'Check attachment value',
          '<label>Attachment value <input name="value" required></label>',
        ),
    );
  }

  async function shortcutPage(request: Request, path: string) {
    if (path === '/shortcut' && request.method === 'POST') {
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
    }
    if (path !== '/') {
      return missing();
    }
    return page(
      'Keyboard shortcut',
      '<button id="target">Shortcut target</button><p id="status">Waiting for shortcut.</p>',
      `
      const keys = ${JSON.stringify(keys)};
      document.querySelector('#target').addEventListener('keydown', async (event) => {
        if (!event.isTrusted || event.repeat || event.key.toLowerCase() !== keys.key ||
            event.ctrlKey !== keys.ctrl || event.shiftKey !== keys.shift ||
            event.altKey !== keys.alt || event.metaKey !== keys.meta) return;
        event.preventDefault();
        const body = new URLSearchParams({key:event.key.toLowerCase(),ctrl:event.ctrlKey,shift:event.shiftKey,alt:event.altKey,meta:event.metaKey});
        if ((await fetch('/shortcut', {method:'POST',body})).ok)
          document.querySelector('#status').textContent = 'Shortcut verified.';
      });
    `,
    );
  }

  async function menuPage(request: Request, path: string) {
    if (request.method === 'POST') {
      const fields = await request.formData();
      if (path === '/menu' && fields.get('button') === '2') {
        menuOpened = true;
      } else if (
        path === '/approve' &&
        menuOpened &&
        fields.get('action') === 'approve'
      ) {
        menuAction = true;
      } else {
        return missing();
      }
      return new Response('OK');
    }
    if (path !== '/') {
      return missing();
    }
    return page(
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
    );
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      visited ||= request.method === 'GET' && path === '/';
      switch (id) {
        case 'session-restart':
          return sessionPage(request, path);
        case 'long-form':
          return path === '/' ? formPage(request) : missing();
        case 'dynamic-tabs':
          return tabsPage(request, path);
        case 'upload':
          return path === '/' ? uploadPage(request) : missing();
        case 'download':
          return downloadPage(request, path);
        case 'shortcut':
          return shortcutPage(request, path);
        default:
          return menuPage(request, path);
      }
    },
  });

  return {
    url: server.url.href,
    stop: () => server.stop(true),
    afterRestart: () => {
      restarted = true;
    },
    state(): Record<string, boolean> {
      const byFixture: Record<string, Record<string, boolean>> = {
        'session-restart': {
          signedInOnce: loginCount === 1,
          firstCheckpoint,
          browserRestarted: restarted,
          sameSessionAfterRestart: secondCheckpoint && loginCount === 1,
        },
        'long-form': {
          orderedSteps: formStage === 'done',
          formTextExact: formStage === 'confirm' || formStage === 'done',
        },
        'dynamic-tabs': { delayedAction, secondAction, tabsFinished },
        upload: { uploadExact },
        download: { attachmentServed, attachmentMatched },
        shortcut: { shortcutMatched },
        'context-menu': { menuOpened, menuAction },
      };
      return { visited, ...byFixture[id!] };
    },
  };
}
