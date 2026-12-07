import { page, serve, token } from '#benchmarks/agent/fixtures/local.ts';
import type { Fixture, Task } from '#benchmarks/agent/runners/contracts.ts';

function createFixture(): Fixture {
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

export default {
  id: 'dynamic-tabs',
  version: 1,
  summary: 'Complete delayed actions across tabs',
  createFixture,
  requires: [],
  instruction: ({ url }) => `Open ${url} in the startup tab.
Wait for the Delayed action button in the first tab. Click it.
Open the Second page link in a separate tab. Keep the first tab open.
Wait for the Second action button. Click it.
Return to the first tab. Read the changed page. Click Finish in first tab.`,
  evaluation: {
    type: 'fixture-state',
    checks: ['visited', 'delayedAction', 'secondAction', 'tabsFinished'],
    description:
      'Complete the delayed actions in two distinct tabs. Submit the finish action from the first tab.',
  },
} satisfies Task;
