import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getRequestListener } from '@hono/node-server';
import { defineConfig, type Plugin } from 'vite';

import { inspectBundledDependencies } from './scripts/bundled-dependencies.ts';

const root = import.meta.dirname;
const dist = join(root, 'dist'),
  ui = join(dist, 'ui');

const stelzUi: Plugin = {
  name: 'stelz-ui',
  apply: 'serve',
  async configureServer(vite) {
    process.env.STELZ_HOME ||= mkdtempSync(join(tmpdir(), 'stelz-dev-'));
    const { initialize } = await import('./src/profiles/config.ts');
    const { createUiApp, createUiSessionState } =
      await import('./src/api/ui-app.ts');
    initialize();
    const sessionState = createUiSessionState();
    const app = createUiApp({ assets: {}, sessionState });
    let origin: string;
    vite.httpServer!.once('listening', () => {
      const { port } = vite.httpServer!.address() as AddressInfo;
      origin = 'http://127.0.0.1:' + port;
      vite.config.logger.info(
        'stelz dev: ' + origin + '/#token=' + sessionState.bootstrapToken,
      );
    });
    const api = getRequestListener(
      (request, { outgoing }) =>
        app.fetch(request, {
          origin,
          onShutdown: () => outgoing.once('finish', () => void vite.close()),
        }),
      { overrideGlobalObjects: false },
    );
    vite.middlewares.use((req, res, next) => {
      if (req.url?.startsWith('/api/')) return api(req, res);
      next();
    });
  },
  transformIndexHtml: {
    order: 'pre',
    handler: (html) =>
      html.replace(
        '<script vite-ignore src="./theme.js"></script>',
        '<script type="module" src="/src/theme-init.ts"></script>',
      ),
  },
};

export default defineConfig({
  root: join(root, 'ui'),
  base: './',
  publicDir: false,
  plugins: [stelzUi],
  server: {
    host: '127.0.0.1',
    strictPort: true,
    cors: false,
    headers: { 'Referrer-Policy': 'no-referrer' },
    fs: {
      allow: ['.', '../assets/brand', '../node_modules'],
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem,key,p12,pfx,cer,der}',
        '.npmrc',
        '.yarnrc.yml',
        '**/.git/**',
        '**/secrets.env',
        '**/profiles.json',
      ],
    },
  },
  build: {
    target: 'esnext',
    emptyOutDir: false,
    outDir: ui,
    assetsInlineLimit: 0,
    modulePreload: false,
  },
  environments: {
    client: {
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      build: { license: { fileName: 'licenses.json' } },
    },
    plugin: {
      resolve: { external: true },
      build: {
        ssr: join(root, 'src/browser/plugin.ts'),
        target: 'node24',
        outDir: dist,
        rolldownOptions: {
          output: {
            entryFileNames: 'plugin.js',
            codeSplitting: false,
          },
        },
      },
    },
    theme: {
      consumer: 'client',
      build: {
        lib: {
          entry: join(root, 'ui/src/theme-init.ts'),
          formats: ['iife'],
          name: 'StelzTheme',
          fileName: () => 'theme.js',
        },
      },
    },
  },
  builder: {
    sharedConfigBuild: true,
    async buildApp(builder) {
      inspectBundledDependencies(root);
      // These builds share dist/, so clear it once before starting them.
      rmSync(dist, { recursive: true, force: true });
      await Promise.all(
        Object.values(builder.environments).map((environment) =>
          builder.build(environment),
        ),
      );
      if (readFileSync(join(dist, 'plugin.js'), 'utf8').includes(root))
        throw Error('The plugin bundle contains the project root path.');
    },
  },
});
