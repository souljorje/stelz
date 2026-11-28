import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { inspectBundledDependencies } from "./scripts/bundled-dependencies.ts";
import { assertBunRuntime } from "./src/runtime/bun-runtime.ts";

assertBunRuntime();

const root = import.meta.dirname;
const dist = join(root, "dist"),
  ui = join(dist, "ui");

// Development uses source assets and the real API on a separate loopback port.
function devTheme(): Plugin {
  return {
    name: "stelz-dev-theme",
    apply: "serve",
    transformIndexHtml: {
      order: "pre",
      handler: (html) =>
        html.replace(
          '<script vite-ignore src="./theme.js"></script>',
          '<script type="module" src="/src/theme-init.ts"></script>',
        ),
    },
  };
}

export default defineConfig({
  root: join(root, "ui"),
  base: "./",
  publicDir: false,
  plugins: [devTheme()],
  server: {
    host: "127.0.0.1",
    strictPort: true,
    cors: false,
    headers: { "Referrer-Policy": "no-referrer" },
    fs: {
      strict: true,
      allow: [
        join(root, "ui"),
        join(root, "assets", "brand"),
        join(root, "node_modules"),
      ],
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/secrets.env",
        "**/profiles.json",
      ],
    },
    proxy: process.env.STELZ_DEV_API
      ? {
          "^/api(?:/|$)": {
            target: process.env.STELZ_DEV_API,
            changeOrigin: false,
          },
        }
      : undefined,
  },
  build: {
    emptyOutDir: false,
    outDir: ui,
    assetsInlineLimit: 0,
    modulePreload: false,
  },
  environments: {
    client: {
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: { license: { fileName: "licenses.json" } },
    },
    plugin: {
      consumer: "server",
      resolve: { external: true },
      build: {
        ssr: join(root, "src/browser/plugin.ts"),
        target: "node24",
        outDir: dist,
        minify: false,
        rolldownOptions: {
          output: {
            format: "es",
            entryFileNames: "plugin.js",
            codeSplitting: false,
          },
        },
      },
    },
    theme: {
      consumer: "client",
      build: {
        ssr: false,
        lib: {
          entry: join(root, "ui/src/theme-init.ts"),
          formats: ["iife"],
          name: "StelzTheme",
        },
        rolldownOptions: { output: { entryFileNames: "theme.js" } },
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
      if (readFileSync(join(dist, "plugin.js"), "utf8").includes(root))
        throw Error("The plugin bundle contains the project root path.");
    },
  },
});
