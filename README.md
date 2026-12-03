# <picture><source media="(prefers-color-scheme: dark)" srcset="assets/brand/stelz-logo-full-dark.svg"><source media="(prefers-color-scheme: light)" srcset="assets/brand/stelz-logo-full.svg"><img src="assets/brand/stelz-logo-full.svg" alt="stelz" height="30"></picture> [![npm version](https://img.shields.io/npm/v/stelz)](https://www.npmjs.com/package/stelz) [![CI](https://github.com/souljorje/stelz/actions/workflows/ci.yml/badge.svg)](https://github.com/souljorje/stelz/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Stealth browser for AI agents

Give your agents persistent browser profiles over MCP. Camoufox and camofox-browser provide fingerprinting and stealth.

![Stelz demo: agents use separate browser profiles, then create a profile with a proxy](assets/screenshots/stelz-demo.gif)

## Features

- **Real browser** with human-like behavior: typing, scrolling, etc
- **Persistent**: keep logins and saved device settings between browser runs
- **Concurrent**: multiple profiles, each with its own device identity and optional proxy
- **Сontrolled**: pause your agent for manual work in the same window
- **Token efficient**: agent reads accessibility snapshots, not screenshots

## Quickstart

Bun 1.4.5 and Node.js ≥24 required.

```sh
npm install --global stelz
stelz setup
stelz ui --open
```

Browser Start supports macOS and Linux with X11 or XWayland. On Linux, start Stelz from the logged-in desktop session.

## Agent setup

Send this to an agent, such as Claude Code, Codex, or Hermes:

> Install this skill: https://github.com/souljorje/stelz/blob/main/skills/stelz-browser/SKILL.md

The agent installs Stelz, connects its browser tools, and opens the Stelz UI.

## Docs

- [Getting started](docs/getting-started.md)
- [MCP reference](docs/mcp.md)
- [Agent setup](docs/bootstrap.md)
- [CLI reference](docs/cli.md)
- [Use UI](docs/ui.md)
- [Configure a proxy](docs/proxies.md)
- [Import/export profiles](docs/profile-transfer.md)
- [Troubleshoot](docs/troubleshooting/index.md)
- [Configuration reference](docs/configuration/index.md)

## Contribute

See [Contributing](CONTRIBUTING.md) for development and checks. 

## License

Stelz uses the [MIT license](LICENSE).
