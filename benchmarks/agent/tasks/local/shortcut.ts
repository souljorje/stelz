import { page, serve } from '#benchmarks/agent/fixtures/local.ts';
import type { Fixture, Task } from '#benchmarks/agent/runners/contracts.ts';

export const shortcut = 'Control+Shift+Y';

function createFixture(): Fixture {
  const parts = shortcut.split('+');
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

export default {
  id: 'shortcut',
  version: 1,
  summary: 'Send an exact key combination',
  createFixture,
  requires: ['key-combination'],
  instruction: ({ url }) => `Open ${url} in the startup tab.
Focus the Shortcut target. Send the keyboard shortcut as one key combination.
Press ${shortcut}. Read the result on the page.`,
  evaluation: {
    type: 'fixture-state',
    checks: ['visited', 'shortcutMatched'],
    description:
      'The focused page control receives the specified key and exact modifiers.',
  },
} satisfies Task;
