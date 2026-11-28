import manifest from "../../package.json" with { type: "json" };
import toolchain from "../../toolchain.json" with { type: "json" };

/** Development, CI, and installed entrypoints use the same immutable Bun build. */
export function assertBunRuntime() {
  if (typeof Bun === "undefined" || Bun.revision !== toolchain.bunRevision) {
    throw Error(
      `Stelz requires ${manifest.packageManager} (${toolchain.bunRevision}). Install it with: npm install --global ${manifest.packageManager}`,
    );
  }
}
