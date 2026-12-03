---
title: "Start your first browser"
description: "Prerequisites, installation, setup, first profile, and update steps for a person who uses Stelz for the first time."
tags: [install, setup, profile]
sources: []
created: 2026-11-06T13:49:16Z
modified: 2026-11-11T14:55:54Z
---

# Start your first browser

Install Stelz, run setup, and open a `work` browser.

## What you need

- A local macOS desktop or a local Linux desktop with X11 or XWayland. The macOS checks use Apple Silicon with a native ARM64 terminal.
- On Linux, start Stelz as the logged-in desktop user. The session must supply a usable `DISPLAY` and any `XAUTHORITY` it requires.
- On Linux, install the Firefox runtime libraries for your distribution, including GTK 3 and X11. See [Mozilla's Linux installation guide](https://support.mozilla.org/en-US/kb/install-firefox-linux).
- [Node.js](https://nodejs.org/en/download) 24 or later, including npm.
- [Bun](https://bun.sh/docs/installation) 1.4.5.

Use your runtime manager for Node.js and the official Bun instructions.

On Ubuntu, AppArmor can restrict unprivileged user namespaces. See [Linux display or browser startup fails](troubleshooting/lifetime-and-state.md#linux-display-or-browser-startup-fails).

## 1. Install Stelz

```sh
npm install --global stelz
stelz --version
```

- Keep npm lifecycle scripts enabled. Native dependencies need them.
- Release archive: replace `stelz` with the absolute `.tgz` path.
- Unwritable global npm directory: use a user-owned npm prefix and add its `bin` directory to PATH.
- `stelz` needs Bun and Node.js on PATH.

## 2. Run setup

```sh
stelz setup
```

- Creates missing service files. Preserves existing profiles and credentials.
- Default directory and `STELZ_HOME`: [Service directory and precedence](configuration/environment.md#service-directory-and-precedence).
- Contents, downloads, and `--yes`: [Installation and UI](cli.md#installation-and-ui).
- Setup asks before a download. Type `y` to continue.
- The browser download is over 1 GB and unpacks to over 2 GB.
- Existing Camoufox build: see [Browser executable](configuration/environment.md#browser-executable).

## 3. Open the manager

```sh
stelz ui --open
```

Keep the command running. See [Open or close the manager](ui.md#open-or-close-the-manager).

## 4. Create and start work

Follow [Create and start a profile](ui.md#create-and-start-a-profile). Name it `work`. Leave **Proxy** blank.
If `work` exists, reuse it.

## 5. Connect your agent

See [Connect your agent](clients.md). For failures, see [Troubleshooting](troubleshooting/index.md).

## Update Stelz

```sh
npm install --global stelz@latest
stelz setup --yes
stelz restart all   # When you are ready.
```

- Setup does not stop running profiles. A running profile keeps its runtime.
- A profile that needs a restart shows **Restart to update**.
- A running profile or `stelz mcp` that fails after an update: restart it.
- Restart stops the browser, closes its pages, ends agent control, and starts the browser again. Clients acquire the profile again.
- One profile: `stelz restart ID`. See [Browser lifecycle and diagnostics](cli.md#browser-lifecycle-and-diagnostics).
