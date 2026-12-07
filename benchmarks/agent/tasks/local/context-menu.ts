import { missing, page, serve } from '#benchmarks/agent/fixtures/local.ts';
import type { Fixture, Task } from '#benchmarks/agent/runners/contracts.ts';

function createFixture(): Fixture {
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

export default {
  id: 'context-menu',
  version: 1,
  summary: 'Use a page context menu',
  createFixture,
  requires: ['context-click'],
  instruction: ({ url }) => `Open ${url} in the startup tab.
Right-click the Menu target to open its custom context menu.
Select Approve sample from that menu. Read the result.`,
  evaluation: {
    type: 'fixture-state',
    checks: ['visited', 'menuOpened', 'menuAction'],
    description:
      'A right click opens the custom menu, then the page receives the Approve sample action.',
  },
} satisfies Task;
