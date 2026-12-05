# Working rules

- Be brief. Use TypeScript and Bun for custom code.
- Keep all documentation concise. Reference existing details instead of repeating them.
- Review code for DRY and YAGNI. Fix only concrete findings.
- Use package import aliases for modules in other folders, including in generated code, backtick strings, and inline TypeScript import types. Use `./` for modules in the same folder.
- One behavior has one test, at the cheapest level that proves it. See `docs/development/testing.md`.
- Product checks live in `tests/`. On-demand evals live in `benchmarks/<suite>/` with their own tests.
- For a PR that affects benchmark results, rerun only the affected suite. Include the table from `bun run bench:compare` in the PR.
- After a fix to browser behavior, run `bun run test:browser`. Run the full archive checks once per candidate. See `docs/development/acceptance.md`.
- Read `docs/index.md` for service operations.
- Read `skills/stelz-browser/SKILL.md` for the MCP control protocol.
- Use the installed ASD-STE100 skill for documentation.
- For versioning or publication, read [Release Stelz](docs/development/releasing.md). Add Changesets for package changes and publish only the archive checked in CI.
- Preserve global harness configuration and approval protections.
- For short-lived subagents, use `fork_turns: "none"` where the host supports it. Use `fork_context: false` otherwise.
- Put temporary files, disposable test homes, logs, and reports in the system temp directory (`$TMPDIR`). Never create `.state` or other scratch folders in the repository.
- The one exception is `.cache/`. It holds the downloads of the browser suite, and Git ignores it. See `docs/development/testing.md`.

# Service boundary

stelz is a standalone browser service. It must run without Codex, Claude Code, Hermes, or LLM credentials.
Do not add a reasoning loop, agent framework, generic plugin framework, or fleet platform.
Enforce one persistent browser instance per profile. Do not add global browser or saved-profile count limits.
Use upstream Camoufox and camofox-browser for fingerprinting and stealth.
Adapt upstream for multiple persistent profiles. Preserve each profile's upstream-generated device identity.

Register `stelz mcp` once per client configuration. Each connection can control many profiles.
Tools come from the catalog (`src/browser/catalog.ts`). Use `profile_list` for a fresh catalog.
Held and excluded upstream tools are never listed. A new upstream tool stays held until it is reviewed.
Pass `profileId` to create, start, status, and acquire.
Acquisition returns current status and an opaque `controlHandle` for that connection, profile, and browser lifetime.
A connection that still holds control receives the same handle from `profile_acquire`.
Every owned tool takes `profileId` and `controlHandle`: release, pause, resume, recheck, and each catalog tool.
Never expose handles in status or catalog summaries.
Only a person turns on the scripts switch (`allowScripts`), in the CLI or UI. MCP never changes it.
One operation has one name in the CLI, MCP, the SDK, and the UI.
Enforce one controller and one action queue per profile. Do not add agent identities or agent count limits.
A client must call `profile_release` before handoff. Release and disconnect must preserve browsers and open pages.
Only an explicit lifecycle command stops a profile browser.

Runtime creation makes direct profiles or safely reuses existing profiles unchanged.
Explicit Start launches the profile. The upstream launcher may first open and close a temporary GPU probe browser.
Keep configuration, proxies, deletion, import, stop, recovery, and forced handoff in the CLI or UI.
Preserve profile-import `--profile` selectors. Stelz has no backward compatibility with earlier versions or their data.
Do not migrate browser data or edit global harness configuration. Previously planned browser controls remain deferred.

Keep profile state under `STELZ_HOME`. Never derive a profile from a client PID, conversation ID, or harness directory.
Preserve existing profile IDs, data paths, and configured secret references.
Reuse the upstream Camofox server and canonical browser arguments, with the required profile and control fields.
Require fresh location preflight for each new proxied lifetime. Verify the browser before Ready or acquisition.
Use `stelz setup` to prepare shared location data. Never download prerequisites during Start or MCP calls.
A failed startup closes only its owned attempt and preserves the location failure and native data.

Browser tasks must use fresh observations. A fresh observation is a snapshot or an action diff read after the page last changed. Pause for human authentication in the same window.
Do not bypass authentication challenges or write website-specific task scripts.

Use local fixtures and synthetic proxy inputs for routine tests. Never copy everyday profile proxies into test inputs.
Use a declared test proxy for live proxy checks. Keep it separate from everyday profiles.
See [Public fingerprint checks](docs/development/public-site-checks.md) for the public check procedure.
See [Proxy and location acceptance](docs/development/acceptance.md#proxy-and-location-acceptance) for lifecycle proxy checks.
