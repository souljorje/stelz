// HTML and server helpers for the loopback fixtures.
import type { Fixture } from '#benchmarks/agent/runners/contracts.ts';

export const token = () => crypto.randomUUID();
export const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const page = (title: string, body: string, script = '') =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${body}${script && `<script>${script}</script>`}</html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    },
  );
export const missing = () => new Response('Page unavailable', { status: 404 });
export const submit = (name: string, fields = '', action = '/') =>
  `<form method="post" action="${action}">${fields}<button>${name}</button></form>`;
export const redirect = (
  location: string,
  headers: Record<string, string> = {},
) => new Response(null, { status: 303, headers: { location, ...headers } });
export const confirmed = (title: string) =>
  page(title, '<p>Checkpoint reached.</p>');

type Routes = Record<
  string,
  (request: Request) => Response | Promise<Response>
>;

export function serve(
  routes: Routes,
  state: () => Record<string, boolean>,
): Fixture {
  let visited = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      visited ||= request.method === 'GET' && path === '/';
      return routes[`${request.method} ${path}`]?.(request) ?? missing();
    },
  });
  return {
    url: server.url.href,
    stop: () => server.stop(true),
    state: () => ({ visited, ...state() }),
  };
}
