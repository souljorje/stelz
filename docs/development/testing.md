---
title: "Testing"
description: "Commands for routine checks, the browser suite, and CI, to read when you choose the command for a change."
tags: [development, testing]
sources: []
created: 2026-11-06T13:49:16Z
modified: 2026-11-18T08:35:49Z
---

# Testing

- Run commands from the repository root.
- Use the pinned Bun version in `package.json`. Other requirements: [What you need](../getting-started.md#what-you-need).
- Checks that need a proxy, a person, a public site, or a packed archive: see [Acceptance](acceptance.md).

## Choose a check

| Change | Run |
| --- | --- |
| Any change | `bun install --frozen-lockfile --ignore-scripts`, then `bun run check` |
| One test file | `bun test FILE` |
| Behavior that needs a browser | `bun run test:browser` |
| Window controls | `bun run test:browser --windows` |
| UI code | [`bun run test:ui`](acceptance.md#built-ui-acceptance) |
| Release candidate | [Installed-package acceptance](acceptance.md#installed-package-acceptance) |

- `bun run check` checks formatting, lint rules, types, the build, documentation links, and unit tests in parallel.
- Run `bun run format` to apply Bun formatting. Run `bun run typecheck` to check the project with Bun.
- `lint`: pinned Oxlint with correctness checks. The policy is in `.oxlintrc.json`.
- `test`: all files in `tests/unit/`. No browser needed. Each test has 15 seconds: many tests start subprocesses, and a shared CI runner is slower than a laptop.
- After a fix to browser behavior, run `bun run test:browser` again.

## Layout

| Directory | Contents |
| --- | --- |
| `tests/unit/` | All tests that need no browser: functions, in-process services, and CLI subprocesses |
| `tests/browser/` | `smoke.ts`, the one Camoufox suite, with its typing and window parts. `ui.ts`, the built UI in Chrome. |
| `tests/qa/` | Checks that run only on explicit command. See [Acceptance](acceptance.md). |
| `tests/helpers/` | Fixtures, test homes, and MCP clients |

- One behavior has one test. Put it at the cheapest level that proves it: a function, then an in-process service, then a CLI subprocess, then the browser suite.
- Bun runs all of `tests/unit/`.
- Use `test.each` rows for the boundary cases of one rule.

## Browser suite

- `bun run test:browser` builds, then runs `tests/browser/smoke.ts`.
- It needs desktop access and the paired Camoufox build. See [Browser executable](../configuration/environment.md#browser-executable).
- Browser checks use one installed paired browser at its real path. They do not copy it into each test home.
- The suite takes the first paired build of: `CAMOUFOX_EXECUTABLE`, the default Stelz installation, the upstream cache, and the project cache.
- With none, it downloads the paired build (over 1 GB) into the project cache once. It never changes the default installation.
- Setup prepares the current plugin and dependencies in the disposable home. Missing or stale location data can require GitHub access.
- It uses independent MCP SDK clients and direct profiles in one disposable home. No model credentials.
- All checks use one local page, `tests/helpers/fixture.ts`. Action checks reuse one work tab. Typing runs concurrently in a separate profile's startup tab.

One run does these checks in the same browsers:

| Area | Checks |
| --- | --- |
| Lifecycle | MCP creates and starts a profile. Startup opens one blank window. Stop leaves a receipt and no server or browser process. |
| Actions | Click, type, scroll, wait, screenshots, targets, snapshot shapes, diffs, and complete pagination |
| Control | One controller, handle routing, an acquisition race, handoff, disconnect, a crashed client, pause, and resume |
| Persistence | Cookie, localStorage, IndexedDB, saved fingerprint, and device observations across a restart |
| Transfer | Export of a stopped profile, import as a stopped copy, and the same storage and fingerprint in the copy |
| SDK | One job from `tests/browser/sdk-job.ts` |
| Typing | Field types, bulk entry of long text, a mode override, and live defaults. Keyboard mode types real key events for more than 10 seconds, the budget of balanced mode. |

- A restart must keep the device properties that a page can read, with the inner and outer window size.
- An imported copy opens another window, so only the pixel ratio of its window must match.
- `--windows` adds the window controls. They need visible desktop windows. A foreground restriction gives `incomplete` and a nonzero exit code.
- Typing and window checks are parts of this suite. They do not run alone.
- The project cache is `.cache/` in the main checkout. Git ignores it, and all worktrees share it. It keeps the browser, the location data, and the fingerprint model between runs.
- Setup refreshes old location data ([rule](../configuration/network.md#managed-location-data)). To download all of it again, delete `.cache/`.
- Do not run `test:browser` and `test:ui` at the same time. Each one replaces `dist/` during its build, and both create profiles in the default port range.
- The report gives the seconds from the start of the run for each check.
- The suite prints its report. A pass removes its test home. A failure keeps it and prints the report path.
- Keep reports, snapshots, and proxy credentials outside Git. They can contain private data.
- `STELZ_TEST_HOME`, when set, must identify a directory from `tests/helpers/test-home.ts`.

## Continuous integration

- `.github/workflows/ci.yml` runs `bun run check` on Linux for pull requests, manual dispatch, and reusable workflow calls.
- A parallel job builds, then runs `bun run check:archive`. It prepares Camofox, packs with npm, lints the archive, and checks both installation modes.
- No CI job starts a live browser.
- PR checks run on Ubuntu. Release installation checks run on Ubuntu and macOS.
- Release workflow: see [Releasing](releasing.md).
- Baseline, measurements, and limits: [CI audit](ci-audit.md).

## Agent benchmark

Build Stelz with `bun run build`. Use a desktop session with the paired Camoufox build.
BB must have the Stelz project and an authenticated OpenCode 2 provider.

```sh
bun --no-env-file tests/benchmark/run.ts --list
lockf -k /tmp/stelz-browser.lock bun --no-env-file tests/benchmark/run.ts
lockf -k /tmp/stelz-browser.lock bun --no-env-file tests/benchmark/run.ts \
  --workflow session-restart --workflow shortcut --repetitions 2
```

The default run tries each workflow once. Repeat `--workflow` to select multiple workflows.
`--timeout-seconds` sets the agent time limit for an attempt. The default is 300 seconds.
Use `--harness`, `--provider`, `--model`, and `--reasoning` to set the recorded selection.
The defaults are `bb`, `acp-opencode`, `opencode-go/deepseek-v4.1-flash`, and `low`.
The harness supports BB providers that run OpenCode 2. It checks the selection in BB and OpenCode.

The benchmark runs each capability probe even if the catalog lacks its action.
See `taskCatalog` for the seven workflows, prompts, prompt inputs, and success checks. [workflows.ts](../../tests/benchmark/workflows.ts)

Each attempt uses a loopback fixture, a workspace in `$TMPDIR`, and a fresh direct profile with scripts off.
The workspace `opencode.json` registers Stelz in `mcp.servers` with its own service directory.
The harness uses `accept-edits` and preserves global configuration. It uses the [browser suite cache](#browser-suite) for setup.
The restart task uses two turns in one hidden thread. The harness stops and starts the browser after the first checkpoint and release.

The harness saves each [report](#shared-run-reports) before it archives the thread.
The command prints the path to the batch summary, `summary.json`, in the same directory.
SIGINT and SIGTERM stop the active attempt and save a partial batch summary.
A cleanup failure can retain a workspace. The command prints the workspace path in that case.
The command exits with status 1 if an attempt is incomplete or an execution or cleanup check fails.

All fixture checks must pass for an attempt to count as complete. A failed BB turn or an interruption prevents completion. A BB operator response marks a complete attempt as assisted. If no other failure explains an incomplete attempt, a missing catalog action and a snapshot of its fixture control indicate an unsupported capability. [Outcome rules](../../tests/benchmark/evidence.ts)

The harness opens the OpenCode database read-only. It checks the native session ID and its workspace.
Set `STELZ_BENCH_OPENCODE_DB` if BB uses a different database from the default OpenCode data directory.
After an assistant message reports usage, the harness reads the session totals. They include both restart turns.
Input excludes cache reads and writes. Output excludes reasoning. Total adds the five token fields once.
These counts follow the [OpenCode session projector](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/session/projector.ts).
The USD field uses a positive native cost estimate when available. OpenCode Go subscription cost is unavailable.

Elapsed time includes setup and agent work. It ends before cleanup.
`toolCalls` counts native tool dispatches. `stelzMcpCalls` counts the Stelz calls in their recorded metadata.
Retries count repeated identical calls after a recorded tool failure.
Human interventions count the resolved approvals and user answers that BB records.
The batch ranks completion rates and mean comparable usage. Restart usage needs two completed turns.
The batch keeps all attempts in its totals. It excludes attempts with `out_of_scope_tool` or `local_mcp_call_unverified` from all rankings.
The summary shows excluded counts and missing observations for each metric.

## Shared run reports

Each run writes reports in a private directory in `$TMPDIR` and prints their paths.
A report pair uses the same base name for the versioned `.json` file and its `.md` summary.
The files use mode `0600`. Reports include IDs, counts, and safe metadata. Keep credentials, control handles, and raw page or tool content out of reports.
Unknown metadata and unavailable measurements use JSON `null`.

The outcome names are `auto` for independent completion, `human-assisted` for assisted completion, and `incomplete` when the attempt fails to meet completion criteria.

## Diagnostics

Start the profile first. Use the same `STELZ_HOME` as the lifecycle commands.

```sh
bun run browser profile-02 profile_status
bun run browser profile-02 tools
```
