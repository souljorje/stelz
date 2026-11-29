import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServer } from 'vite';

const port = Number(process.env.STELZ_DEV_PORT || 5173);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw Error('Set STELZ_DEV_PORT to a port from 1024 to 65535.');
const origin = `http://127.0.0.1:${port}`;
// The service reads its home on import.
process.env.STELZ_HOME ||= mkdtempSync(join(tmpdir(), 'stelz-dev-'));
const { initialize, HOME_DIR } = await import('../src/profiles/config.ts');
const { createUiApp, createUiSessionState } =
  await import('../src/api/ui-app.ts');
const { transferLimits } =
  await import('../src/profiles/profile-transfer-types.ts');
initialize();

const sessionState = createUiSessionState();
const app = createUiApp({ assets: {}, sessionState });
const backend = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 255,
  maxRequestBodySize: Math.max(16 * 1024 ** 2, transferLimits().archiveBytes),
  fetch: (request) => app.fetch(request, { origin }),
});
const vite = await createServer({
  configFile: join(import.meta.dir, '../vite.config.ts'),
  server: {
    port,
    proxy: {
      '^/api(?:/|$)': {
        target: backend.url.origin,
        changeOrigin: false,
        configure(proxy) {
          proxy.on('proxyRes', (upstream, request, response) => {
            // Flush the shutdown reply through Vite before closing the client socket.
            if (
              sessionState.ended &&
              upstream.statusCode === 200 &&
              new URL(request.url!, origin).pathname === '/api/shutdown'
            )
              response.once('close', () => void close());
          });
        },
      },
    },
  },
});
async function close() {
  await backend.stop(true);
  await vite.close();
}
try {
  await vite.listen();
  console.log('Development home: ' + HOME_DIR);
  console.log(
    'stelz dev: ' + origin + '/#token=' + sessionState.bootstrapToken,
  );
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
} catch (error) {
  await close();
  throw error;
}
