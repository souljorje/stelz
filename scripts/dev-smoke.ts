import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "stelz-dev-smoke-"));
const listener = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(),
});
const port = listener.port;
await listener.stop(true);
const origin = "http://127.0.0.1:" + port;
const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/dev.ts"], {
  env: { ...process.env, STELZ_HOME: home, STELZ_DEV_PORT: String(port) },
  stdout: "pipe",
  stderr: "inherit",
});
const reader = child.stdout.getReader();
let buffer = "";
async function within<T>(
  work: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
try {
  const token = await within(
    (async () => {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done)
          throw Error("Development server exited before printing its URL.");
        buffer += decoder.decode(value, { stream: true });
        const match = buffer.match(
          /stelz dev: http:\/\/127\.0\.0\.1:\d+\/#token=([a-f0-9]{64})/,
        );
        if (match) return match[1]!;
      }
    })(),
    30_000,
    "Development server startup timed out.",
  );
  const html = await fetch(origin).then((r) => r.text());
  assert.match(html, /\/src\/theme-init\.ts/);
  assert.match(html, /\/src\/main\.tsx/);
  assert.equal((await fetch(origin + "/src/main.tsx")).status, 200);
  assert.equal((await fetch(origin + "/api/state")).status, 401);
  const request = (
    path: string,
    body: object,
    requestOrigin: string,
    cookie?: string,
  ) =>
    fetch(origin + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: requestOrigin,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await request("/api/session", { token }, "https://example.invalid"))
      .status,
    403,
  );
  assert.equal(
    (
      await fetch(origin + "/api/state", {
        headers: { Host: "example.invalid" },
      })
    ).status,
    403,
  );
  const session = await request("/api/session", { token }, origin);
  assert.equal(session.status, 200);
  const setCookie = session.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookie = setCookie.split(";")[0]!;
  assert.equal((await request("/api/session", { token }, origin)).status, 401);
  const state = await fetch(origin + "/api/state", {
    headers: { Cookie: cookie },
  });
  assert.equal(state.status, 200);
  assert.deepEqual((await state.json()).profiles, []);
  assert.equal(
    (await request("/api/shutdown", {}, "https://example.invalid", cookie))
      .status,
    403,
  );
  assert.equal(
    (await request("/api/shutdown", {}, origin, cookie)).status,
    200,
  );
  assert.equal(
    await within(
      child.exited,
      10_000,
      "Development server shutdown timed out.",
    ),
    0,
  );
  console.log(
    "Development server: source assets, proxy, token, origin and shutdown checks passed.",
  );
} finally {
  child.kill();
  await child.exited;
  await reader.cancel().catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
