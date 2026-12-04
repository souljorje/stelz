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

The tested desktop platform is macOS on Apple Silicon.

## Agent setup

Send this to an agent, such as Claude Code, Codex, or Hermes:

> Install this skill: https://github.com/souljorje/stelz/blob/main/skills/stelz-browser/SKILL.md

The agent installs Stelz, connects its browser tools, and opens the Stelz UI.

<!-- benchmark-summary:start -->

## Benchmarks

Measured on one machine.

- Agent tasks (2026-12-03, Stelz 0.6.3) completed 20/21 supported attempts, 20 automatically.
- Median start times (2026-12-03, Stelz 0.6.3) were 9.787 s cold and 9.793 s warm. Median action times were 2.123 s for typing and 1.661 s for clicking.
- Public diagnostics (2026-12-04, Stelz 0.6.3) recorded 5 PASS, 1 FAIL, 1 INCONCLUSIVE. `pixelscan` (INCONCLUSIVE): clear `Browser`, `Location`, `Proxy`; failed `Fingerprint`; pending `Bot check`.
- Comparator results are pending.

A pass does not guarantee that websites cannot detect automation.

[Results JSON](docs/benchmarks/results.json) · [Methodology](docs/development/m1-baseline.md)

<!-- benchmark-summary:end -->

Start is slower since [#37](https://github.com/souljorje/stelz/pull/37): the median cold launcher phase grew from 1.9 s to 7.9 s. A fix is in progress.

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
