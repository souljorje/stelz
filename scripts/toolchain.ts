import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertBunRuntime } from "../src/runtime/bun-runtime.ts";

assertBunRuntime();
const node = Bun.spawnSync(["node", "--version"], {
  stdout: "pipe",
  stderr: "pipe",
});
const nodeVersion = node.stdout.toString().trim();
if (node.exitCode || !/^v24\./.test(nodeVersion)) {
  throw Error(
    "Development and CI require Node.js 24 for the Camofox native boundary.",
  );
}
const runtime = {
  bun: Bun.version,
  bunRevision: Bun.revision,
  node: nodeVersion,
  platform: process.platform,
  arch: process.arch,
};
const directory = join(import.meta.dir, "../.turbo");
const file = join(directory, "runtime.json");
const content = JSON.stringify(runtime, null, 2) + "\n";
mkdirSync(directory, { recursive: true });
let previous: string | undefined;
try {
  previous = readFileSync(file, "utf8");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
if (previous !== content) writeFileSync(file, content);
console.log(JSON.stringify(runtime));
