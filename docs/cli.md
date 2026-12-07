---
title: "CLI reference"
description: "Commands, options, outputs, and exit status of the installed stelz command, to read when you run or script a CLI operation."
tags: [cli, reference]
sources: []
created: 2026-11-06T13:49:16Z
modified: 2026-12-06T13:30:58Z
---

# CLI reference

- `ID`: stable profile ID, such as `work`. A display name does not select a profile.
- `--json` works only on commands that list it.

## Installation and UI

| Command | Output |
| --- | --- |
| `stelz --version`, `stelz version` | Package version. |
| `stelz --help`, `stelz help`, `stelz` | Command syntax and the selected service directory. |
| `stelz setup` | Setup summary. See below. |
| `stelz ui` | Serves the UI. See [Open or close the manager](ui.md#open-or-close-the-manager). |
| `stelz mcp [--tools core\|full\|NAME,NAME]` | Serves MCP over stdio. See [Shared MCP tools](mcp.md). |

- Options: `setup` takes `--yes` and `--json`. `ui` takes `--port PORT` and `--open`. `mcp` takes `--tools VALUE`. Other commands take none.
- `ui --port`: `1024`-`65535`. Default: `9380`.
- `ui --open`: opens the UI URL in the system browser.
- `ui` serves on `127.0.0.1` until shutdown.
- `mcp --tools`: `core` (default), `full`, or a comma-separated list of tool names. The list can also hold `core` and `full`. An unknown name stops the command at startup. See [Tool groups](mcp.md#tool-groups).

Setup:

- Creates missing service files.
- Prepares the browser, fingerprint model, location data, and runtime.
- Prints a summary and the next step.
- Asks once in a terminal before it downloads, or before it replaces a configured browser that is not the paired build. `--yes` skips the question.
- No terminal and no `--yes`: a setup that needs consent fails with `confirmation_required`, a `downloads` list, and an `unsupported` text when it replaces a browser.
- Each `downloads` entry has `name`, `size`, `purpose`, and `source`.
- `setup --json` never prompts.
- `setup --json` stdout: one JSON report with `browser` (with `source`), `locationData` for each dataset, `fingerprintModel`, and `runtime`.
- `runtime` has `id` and `status`: `prepared` or `reused`.
- `setup --json` stderr: progress and a JSON error.
- Setup does not stop running profiles. See [Update Stelz](getting-started.md#update-stelz) and [Setup fails](troubleshooting/setup.md#setup-fails).

## Profile commands

### Create or reuse a profile

```sh
stelz profile create work --json
```

- Assigns an available loopback port and native browser storage. Leaves the browser stopped. New profile: direct connection unless you supply a proxy.
- Existing compatible profile: returns `created: false`, no configuration rewrite. Omitted network options keep its route and expected IP. Conflicting options fail without changing it.

| Option | Meaning |
| --- | --- |
| `--direct` | Requires a direct connection. Conflicts with a proxy input or an existing proxied profile. |
| `--proxy-url URL` | Proxy URL. See [Supported proxy URLs](proxies.md#supported-proxy-urls). |
| `--proxy-env NAME` | Reads the proxy URL once from the named process environment variable. |
| `--expected-ip IP` | Expected exit IP for browser-side checks. See [Supported proxy URLs](proxies.md#supported-proxy-urls). |
| `--expected-ip-env NAME` | Reads the expected IP once from the named process environment variable. |
| `--json` | Compact JSON result on stdout or JSON error on stderr. |

- At most one proxy input and one expected-IP input. No repeated options.
- Environment input names match `[A-Za-z_][A-Za-z0-9_]{0,127}`. A missing or empty variable fails. The command does not read these inputs from `secrets.env`.
- Supplied values go to private secret references. Later clients do not need the input variables.
- Without `--json`: `Created profile work.` or `Reused profile work.`.
- With `--json`: the shape below.
- Configured profiles also report `proxyEnv` and `expectedIPEnv` reference names. No secret values.

```json
{
  "ok": true,
  "created": true,
  "home": "/absolute/service/home",
  "profile": { "id": "work", "port": 9377, "storage": "native", "proxyConfigured": false }
}
```

### Allow scripts

```sh
stelz profile config work --allow-scripts
stelz profile config work --no-allow-scripts --json
```

- Sets `allowScripts` for one profile. The default is off. Only a person can turn it on, here or with **Allow scripts** in the UI. MCP cannot.
- The setting applies to a running browser at its next call. It does not change the browser configuration. `tab_evaluate` and `tab_init_script` need it. See [Scripts](mcp.md#scripts).
- Turning it off does not remove scripts that `tab_init_script` registered. They stay until their tab closes.
- Give exactly one of `--allow-scripts` and `--no-allow-scripts`. A repeated or unknown option fails.
- Without `--json`: `Scripts are allowed for profile work.` or `Scripts are off for profile work.`.
- With `--json`: `{ "ok": true, "home": "...", "profile": { "id": "work", "allowScripts": true } }`.

### Allow files

```sh
stelz profile config work --allow-files
stelz profile config work --no-allow-files
```

- The `allowFiles` grant is off by default. Use these commands or **Allow files** in the UI to change it. The scripts setting is independent.
- The grant covers both uploads and downloads in the profile's own `files/` folder. MCP and SDK file tools identify files only by ID.
- The saved setting applies to the next file call and capture. Turn it off to stop access and new captures. The browser stays open.
- Stelz keeps files in `$STELZ_HOME/profiles/<id>/files/` through revocation, release, stop, and restart. Profile archives omit the files and the grant.

### Human handoff

```sh
stelz profile config work --human-handoff
stelz profile config work --no-human-handoff --json
```

- Set `humanHandoff` for one profile here or with **Human handoff** in the UI. The default is off. See [Human handoff](mcp.md#human-handoff).
- The setting applies without a restart. It does not change the browser configuration.
- Give exactly one of `--human-handoff` and `--no-human-handoff`. A repeated or unknown option fails.
- Without `--json`: `Human handoff is on for profile work.` or `Human handoff is off for profile work.`.
- With `--json`: `{ "ok": true, "home": "...", "profile": { "id": "work", "humanHandoff": true } }`.

### Manage files

```sh
stelz profile files stage ID PATH [--json]
stelz profile files list ID [--json]
stelz profile files remove ID FILE_ID [--json]
```

1. Pass a local source path to `stage`. It copies one regular file with one link. Use the returned `uploadId` with `tab_upload`.
2. List the profile's files to find their IDs, names, and byte counts. Downloads also include a local `path`.
3. Remove a file with its `uploadId` or `downloadId`. Use this command to free quota.

These commands work when the grant is off and when the browser is stopped. A staged copy stays available after the source changes. See [Files in MCP](mcp.md#files).

### Check a saved fingerprint

`stelz profile fingerprint check work --json`: inspects the saved pin and configured engine without a browser.

- `fingerprint_uninitialized`: no pin exists. Other errors: see [Fingerprint recovery](troubleshooting/lifetime-and-state.md#native-data-or-fingerprint-is-unavailable).

## Browser lifecycle and diagnostics

- Output: formatted JSON. Progress: stderr. To choose an action, see [Troubleshooting](troubleshooting/index.md).
- `--json` gives structured errors on stderr and never prompts. Only `start`, `restart`, `status`, `doctor`, and `recheck` accept it.

| Command | Scope | Output |
| --- | --- | --- |
| `stelz start ID` | One or `all` | Service state. Does not acquire control. |
| `stelz status [ID]` | One, or all profiles when omitted or `all` | Observed state and live service details. |
| `stelz doctor [ID]` | One, or all profiles when omitted or `all` | Installation checks and profile diagnostics in one object. |
| `stelz logs ID` | One | `profileId`, `server`, and `supervisor` log strings. |
| `stelz pause ID` | One | Blocks new actions, waits for current work. Keeps browser and controller. |
| `stelz resume ID` | One paused | Runs any required fresh IP check, then permits actions. Keeps the controller. |
| `stelz release ID` | One | Releases the controller after its actions finish. Prints `released` and `profileId`. Keeps browser and phase. |
| `stelz recheck ID` | One | Stopped profile: checks connection and location. Running profile: checks the browser. Preserves a pause. |
| `stelz stop ID` | One or `all` | Observed state. Waits for current actions. Keeps saved data. |
| `stelz restart ID` | One or `all` (running profiles) | Refuses a stopped profile. A failed start leaves the profile stopped. See [Update Stelz](getting-started.md#update-stelz). |
| `stelz recover ID` | One | Archives an eligible process record. Prints state, `recovered: true`, and `archived`. Does not stop processes or start a browser. |

- `logs --lines N`: `1` to `500`. Default: `100`. At most the last 64 KiB of each file.
- `pause`, `resume`, and `release` also accept `all`. Use an explicit ID for authentication and controller handoff.
- `all` runs in sequence. Each success prints a separate JSON object, not an array. A failure goes to stderr and the rest continue. `doctor` prints one object with a `profiles` array.
- `recover` refuses recorded live processes and unknown ownership. Inspect browser descendants first. See [Recovery procedures](troubleshooting/lifetime-and-state.md#inspect-an-unclean-lifetime).

### Status and doctor fields

- `phase` is separate from `controller`. Phases: `starting`, `ready`, `paused`, `verification_failed`, `blocked`, `stopping`, `stopped`. Process inspection can instead report `orphaned`, `ownership_unknown`, or `unclean`.
- Live state includes the [IP verification fields](configuration/network.md#ip-verification-fields).
- `restartToUpdate: true`: the running profile uses an earlier runtime. See [Update Stelz](getting-started.md#update-stelz).
- `ownership`: separate supervisor and server verdicts, each `owned`, `missing`, `different`, or `unverified`.
- `controlError`: the live status request failed. Stored fields can remain after shutdown. Read the phase and ownership first.
- Doctor: `home`, `initialized`, `setup`, `node`, `browserExecutable`. Each `profiles` entry adds `configuration` and `accessKey`. Pending journals add `networkRecovery` or `profileImportRecovery`.

## Profile transfer

| Command | Options | Output |
| --- | --- | --- |
| `stelz profile export ID...` or `--all`, with `--output FILE` | `--json` | Export count and absolute archive path. |
| `stelz profile import FILE` | Repeated `--profile SOURCE_ID`, repeated `--rename SOURCE_ID=NEW_ID`, `--json` | Source-to-destination mappings. |

- Export refuses an existing output file.
- Export JSON: `ok`, `archive`, profile `id`/`name` summaries, `fingerprintDiagnostics`.
- Import JSON: `ok`, `profiles`, `fingerprintDiagnostics`.
- Results omit credentials.
- Import selects the whole archive unless `--profile` selects a subset. Each rename names a selected source profile and an unused destination ID.
- Without `--json`, notices go to stderr and do not alone indicate failure.
- Procedures: see [Transfer profiles](profile-transfer.md).

## Errors and exit status

| Result | Exit status |
| --- | --- |
| Command completes | `0` |
| Invalid input or command failure | `1`. Error on stderr. |
| Any failed target in an `all` operation | `1`. Successful targets still print. |

- `status` and `doctor` can exit `0` while they report unhealthy state. A preflight or browser-verification blocker makes `start` exit `1`.
- A repeated start keeps an existing `verification_failed` lifetime. It blocks browser actions.
- With `--json`, location failures include `location.phase`, `code`, `message`, `nextAction`, and `browserStarted`.
- An MCP tool failure returns `isError: true`. It does not necessarily end the MCP process.
- Lifecycle commands without `--json`: plain stderr text.
- With `--json`, profile commands write errors in this form:

```json
{ "ok": false, "error": { "code": "conflict", "message": "..." } }
```

- Create and config codes: `not_initialized`, `invalid_input`, `not_found` (config only), `conflict`, `profile_unavailable`. Transfer codes: `cancelled`, `invalid_input`, `conflict`, `too_large`, `transfer_failed`.
- An early configuration-loading failure can produce `profile_unavailable` for any profile command.
