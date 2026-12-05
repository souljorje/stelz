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
- Use the pinned Bun version in `package.json`. See [What you need](../getting-started.md#what-you-need) for other requirements.
- See [Acceptance](acceptance.md) for checks that need a proxy, a person, or a packed archive.

## Choose a check

| Change | Run |
| --- | --- |
| Any change | `bun install --frozen-lockfile --ignore-scripts`, then `bun run check` |
| One test file | `bun test FILE` |
| Behavior that needs a browser | `bun run test:browser` |
| Window controls | `bun run test:browser --windows` |
| UI code | [`bun run test:ui`](acceptance.md#built-ui-acceptance) |
| Release candidate | [Installed-package acceptance](acceptance.md#installed-package-acceptance) |

- `bun run check` checks formatting, lint rules, types, the build, documentation links, and deterministic tests in parallel.
- Run `bun run format` to apply Bun formatting. Run `bun run typecheck` to check the project with Bun.
- `lint`: pinned Oxlint with correctness checks. The policy is in `.oxlintrc.json`.
- `bun run test` runs the deterministic tests in `tests/unit/` and `benchmarks/` without a browser. Each test has a 15-second timeout.
- After a fix to browser behavior, run `bun run test:browser` again.

## Layout

| Folder | Contents | Run trigger |
| --- | --- | --- |
| `tests/unit/` | Deterministic product tests | `bun run check` |
| `tests/browser/` | Camoufox smoke checks and Chrome UI checks | Browser or UI changes |
| `tests/acceptance/` | Package, setup, proxy, and human checks | [Acceptance](acceptance.md) |
| `tests/helpers/` | Shared product test helpers | When a test imports them |
| `benchmarks/agent/` | Agent tasks and runner tests | `bench:agent` on demand. `bun run check` runs the tests. |
| [`benchmarks/behaviour/`](../../benchmarks/behaviour/README.md) | Local input and window measurements | `bench:behaviour` on demand |
| `benchmarks/public-sites/` | Site verdict checks and runner tests | `bench:public` on demand. `bun run check` runs the tests. |
| `benchmarks/runtime-performance/` | Runtime timing and resource measurements | `bench:runtime` on demand |
| `benchmarks/shared/` | Shared benchmark report helpers | When a suite imports them |

- Use one test per behavior. Choose the cheapest level that proves it.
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
| Rendering | `--expect-native-rendering` requires two reads of one canvas to match. |
| Transfer | Export of a stopped profile, import as a stopped copy, and the same storage and fingerprint in the copy |
| SDK | One job from `tests/browser/sdk-job.ts` |
| Typing | Field types, bulk entry of long text, a mode override, and live defaults. Keyboard mode types real key events for more than 10 seconds, the budget of balanced mode. |

- A restart must keep the non-graphics device properties that a page can read, with the inner and outer window size.
- An imported copy opens another window, so only the pixel ratio of its window must match.
- Run `bun run test:browser --expect-native-rendering` on the native rendering acceptance host. The routine suite allows Camoufox's fallback.
- `--windows` adds the window controls. They need visible desktop windows. A foreground restriction gives `incomplete` and a nonzero exit code.
- Typing and window checks are parts of this suite. They do not run alone.
- The project cache is `.cache/` in the main checkout. Git ignores it, and all worktrees share it. It keeps the browser, the location data, and the fingerprint model between runs.
- Setup refreshes old location data ([rule](../configuration/network.md#managed-location-data)). To download all of it again, delete `.cache/`.
- Do not run `test:browser` and `test:ui` at the same time. Each one replaces `dist/` during its build, and both create profiles in the default port range.
- The report gives the seconds from the start of the run for each check.
- The suite prints its report. A pass removes its test home. A failure keeps it and prints the report path.
- Keep reports, snapshots, and proxy credentials outside Git. They can contain private data.
- `STELZ_TEST_HOME`, when set, must identify a directory from `tests/helpers/test-home.ts`.

## Local runtime benchmark

Use native Bun on an Apple Silicon Mac with desktop access. Install the project
dependencies. Prepare the shared project cache with the [browser suite](#browser-suite).
The benchmark stages the runtime with the paired browser, both location
databases, and the prepared fingerprint model from that cache.

Run this command on demand from the repository root under the browser lock.

```sh
lockf -k /tmp/stelz-browser.lock bun run bench:runtime \
  --repetitions 3 --max-profiles 8
```

- Each repetition uses a new direct profile with scripts off and a generated
  device fingerprint. A cold start creates new profile state. A warm start
  uses the same profile after an explicit stop. Both start new processes with
  the host's current file caches. `--repetitions` sets the number of start pairs.
- The SDK start timer uses a monotonic clock. Phase times use process birth
  times, server log timestamps, and the Ready file's modification time.
  The context phase includes preparation and verification. Keep the host clock stable.
- Acquisition includes the SDK connection, profile status, and control acquisition.
  Action timers measure each SDK call through its response. The screenshot uses
  the acquired SDK connection. The wait condition is already true.
- Separate timers measure navigation and the first snapshot. That snapshot checks
  the unique page label and initial state. Extra snapshots check action effects
  outside the timers. Statistics include only actions that pass their checks.
  JSON records failed action times.
- `--max-profiles` sets the last tier. Earlier tiers use 1, 2, 4, and successive
  powers of two. Active profiles stay open between tiers. Profiles run
  concurrently. Each profile repeats seven actions on the loopback fixture.
  JSON records the network mode as `direct`.
- The Ready count includes only live, owned profiles in the measured lifetime.
  Each resource sample covers the full target tier. The 15-second window starts
  before acquisition. Cycles start before the deadline. Each profile must
  complete one cycle within the window. A cycle can finish after the last sample.
- The sampler waits 500 ms between reads and skips missed reads. It keeps
  samples that finish within the window. Darwin libproc measures the supervisor,
  the Node server, and the server's descendants. Short-lived or detached
  processes can escape attribution.
- CPU usage comes from changes in CPU time for matching processes. At 100 core
  percent, the processes use one full core. RSS uses bytes and can count
  shared pages more than once.
- Close other CPU-heavy jobs before a run. Compare runs on the same host with
  the same settings. The report records load averages at the start and end.
- An incomplete run keeps its disposable home and exits with a nonzero status.
  See [Shared run reports](#shared-run-reports).
- On Ctrl-C or SIGTERM, the benchmark lets pending calls finish. It releases
  control and stops its profiles before it writes the reports.

## Continuous integration

- `.github/workflows/ci.yml` runs `bun run check` on Linux for pull requests, manual dispatch, and reusable workflow calls.
- A parallel job builds, then runs `bun run check:archive`. It prepares Camofox, packs with npm, lints the archive, and checks both installation modes.
- No CI job starts a live browser.
- PR checks run on Ubuntu. Release installation checks run on Ubuntu and macOS.
- Release workflow: see [Releasing](releasing.md).
- Baseline, measurements, and limits: [CI audit](ci-audit.md).

## Agent benchmark

See the [agent benchmark README](../../benchmarks/agent/README.md) for the layout, adapter contracts, and result format.

Run `bun run build` first. The default adapters need a desktop session, the paired Camoufox build, and BB with the Stelz project.
Configure an authenticated OpenCode 2 provider in BB. Setup uses the [browser suite cache](#browser-suite).

```sh
bun run bench:agent --list
lockf -k /tmp/stelz-browser.lock bun run bench:agent
lockf -k /tmp/stelz-browser.lock bun run bench:agent \
  --task session-restart --task shortcut --repetitions 2
```

- `--suite` selects a task directory. The default is `local`. Repeat `--task` to select tasks. Tasks run in file-name order.
- `--repetitions` defaults to 1. `--timeout-seconds` gives all phases in one attempt a shared 300-second budget by default.
- The adapter flags default to `--agent bb-opencode --stack stelz --model opencode-go/deepseek-v4.1-flash --effort low`.
- Each local attempt uses a temporary workspace, a loopback fixture, and a new direct profile with scripts off.
- Set `STELZ_BENCH_OPENCODE_DB` if BB uses a different OpenCode database. The adapter opens the database read-only.

The command prints the [report](#shared-run-reports) paths. SIGINT and SIGTERM stop the attempt and save a partial summary.
A cleanup failure stops the batch. The command keeps the workspace and prints its path.
The command exits with status 1 if an attempt is incomplete or has issues, or if the batch stops early.

If a capability is missing, the runner skips the attempt and records `unsupported_capability`. If a phase does not complete, its status gives the reason.
Otherwise, a failed fixture check gives `fixture_incomplete`. If all checks pass, the outcome is `human-assisted` after a recorded intervention and `auto` otherwise.

The action history gives the tool call count. Observation size measures UTF-8 bytes in decoded MCP text blocks. The recorder counts image blocks separately.
BB counts resolved approvals and user answers as human interventions.
OpenCode reports input, output, reasoning, cache read, and cache write tokens separately. Their sum gives total tokens. The USD field uses positive cost estimates where available.
Completion rankings exclude skipped attempts and attempts with ranking exclusions. Mean usage also requires completed phases and a known token total.

## Shared run reports

Each run writes reports in a private directory in `$TMPDIR` and prints their paths.
A report pair uses the same base name for the versioned `.json` file and its `.md` summary.
The files use mode `0600`. Reports include IDs, counts, and safe metadata. Keep credentials, control handles, and raw page or tool content out of reports.
Unknown metadata and unavailable measurements use JSON `null`.

Runtime performance reports use schema version 2. The `os` and `osRelease` fields
replace `darwinRelease`. The `osVersion` field still gives the macOS product version.
The `memoryBytes` field replaces `totalMemoryBytes`. The `browserBuild` object gives
`version`, `build`, `release`, and `executableSha256` from the staged runtime manifest.
The runner reports `browserBuild` as `null` when the manifest is unavailable.

The outcome names are `auto` for independent completion, `human-assisted` for assisted completion, and `incomplete` when the attempt fails to meet completion criteria.

## Diagnostics

Start the profile first. Use the same `STELZ_HOME` as the lifecycle commands.

```sh
bun run browser profile-02 profile_status
bun run browser profile-02 tools
```
