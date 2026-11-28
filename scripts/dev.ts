import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertBunRuntime } from "../src/runtime/bun-runtime.ts";

assertBunRuntime();
const port = Number(process.env.STELZ_DEV_PORT || 5173);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw Error("Set STELZ_DEV_PORT to a port from 1024 to 65535.");
const origin = "http://127.0.0.1:" + port;
const root = resolve(import.meta.dir, "..");
process.env.STELZ_HOME ||= mkdtempSync(join(tmpdir(), "stelz-dev-"));
// Import the service only after the development home has been selected.
const { initialize, HOME_DIR } = await import("../src/profiles/config.ts");
const { createUiApp, createUiSessionState } =
  await import("../src/api/ui-app.ts");
const { transferLimits } =
  await import("../src/profiles/profile-transfer-types.ts");
initialize();

const sessionState = createUiSessionState();
let closing = false;
const app = createUiApp({
  assets: {},
  sessionState,
  onShutdown: () => {
    void close(true);
  },
});
const backend = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 255,
  maxRequestBodySize: Math.max(16 * 1024 ** 2, transferLimits().archiveBytes),
  // Vite preserves Host and Origin. The same API checks apply as in production.
  fetch: (request) => app.fetch(request, { origin }),
});
const child = Bun.spawn(
  [
    process.execPath,
    join(root, "node_modules/vite/bin/vite.js"),
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--strictPort",
  ],
  {
    cwd: root,
    env: { ...process.env, STELZ_DEV_API: "http://127.0.0.1:" + backend.port },
    stdout: "inherit",
    stderr: "inherit",
  },
);

async function close(drain = false) {
  if (closing) return;
  closing = true;
  if (drain) while (backend.pendingRequests) await Bun.sleep(1);
  child.kill();
  await backend.stop(true);
}
process.once("SIGINT", () => {
  void close();
});
process.once("SIGTERM", () => {
  void close();
});

try {
  let ready = false;
  for (let i = 0; i < 200 && !closing && child.exitCode === null; i++) {
    const response = await fetch(origin + "/api/state", {
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    // Only our API rejects an unauthenticated request with this status.
    if (
      response?.status === 401 &&
      (await response.json().catch(() => null))?.error ===
        "Open the launch URL printed by stelz ui."
    ) {
      ready = true;
      break;
    }
    await Bun.sleep(100);
  }
  if (!ready && !closing)
    throw Error("The development server did not become ready.");
  if (ready && !closing) {
    console.log("Development home: " + HOME_DIR);
    console.log(
      "stelz dev: " + origin + "/#token=" + sessionState.bootstrapToken,
    );
  }
  const code = await child.exited;
  if (!closing && code !== 0) process.exitCode = code || 1;
} finally {
  await close();
}
