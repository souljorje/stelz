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

Bun 1.4.5 and Node.js ≥26 required.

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

### Public sites

On 2026-12-05 (Stelz 0.7.0), the Bun public-site runner used Stelz MCP to read verdicts on public bot-detection pages in a dedicated profile.

| Site | What it checks | Verdict | Time |
| --- | --- | --- | --- |
| [Fingerprint Playground](https://demo.fingerprint.com/playground) | Device and browser signals | PASS | 6.2 s |
| [Fingerprint web scraping](https://demo.fingerprint.com/web-scraping) | Access to flight search results | PASS | 5.5 s |
| [Rebrowser](https://bot-detector.rebrowser.net/) | Browser automation signals | PASS | 2.6 s |
| [reCAPTCHA v3 score demo](https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php) | reCAPTCHA v3 score | PASS (score 0.9) | 3.6 s |
| [CleanTalk reCAPTCHA v3 score test](https://cleantalk.org/recaptcha-v3-score-test) | reCAPTCHA v3 score | PASS (score 0.9) | 18.4 s |
| [Turnstile non-interactive demo](https://peet.ws/turnstile-test/non-interactive.html) | Non-interactive challenge completion | PASS | 4.2 s |

### Public captcha runs

On 2026-12-06 (Stelz 0.7.0), the bb-opencode agent with opencode-go/deepseek-v4.1-flash (low) drove the stelz stack through MCP on public captcha demos.

| Site | What it checks | Result | Median time |
| --- | --- | --- | --- |
| [NopeCHA reCAPTCHA v2 easy](https://nopecha.com/demo/recaptcha#easy) | reCAPTCHA v2 verification solved from screenshots | PASS | 46.1 s |
| [NopeCHA reCAPTCHA v2 moderate](https://nopecha.com/demo/recaptcha#moderate) | reCAPTCHA v2 verification solved from screenshots | PASS | 23.0 s |
| [NopeCHA reCAPTCHA v2 hard](https://nopecha.com/demo/recaptcha#hard) | reCAPTCHA v2 verification solved from screenshots | PASS | 34.2 s |
| [NopeCHA hCaptcha](https://nopecha.com/demo/hcaptcha?sitekey=58366d97-3e8c-4b57-a679-4a41c8423be3) | hCaptcha verification solved from screenshots | PASS | 57.8 s |
| [NopeCHA Turnstile](https://nopecha.com/demo/turnstile) | Turnstile verification solved from screenshots | UNSUPPORTED | 17.9 s |

### Agent tasks

On 2026-12-05 (Stelz 0.7.0), the bb-opencode agent with opencode-go/deepseek-v4.1-flash (low) drove the stelz stack through MCP on 7 local tasks, with 3 planned attempts per task.

| Task | What it checks | Result | Median time |
| --- | --- | --- | --- |
| `context-menu` | Use a page context menu | 3/3 automatic | 46.8 s |
| `download` | Read a downloaded file | 3/3 automatic | 45.9 s |
| `dynamic-tabs` | Complete delayed actions across tabs | 3/3 automatic | 58.9 s |
| `long-form` | Enter and confirm multiline text | 3/3 automatic | 66.3 s |
| `session-restart` | Keep a signed-in session after restart | 3/3 automatic | 76.7 s |
| `shortcut` | Send an exact key combination | 3/3 automatic | 42.7 s |
| `upload` | Attach a file | 3/3 automatic | 37.8 s |

### Runtime

On 2026-12-04 (Stelz 0.6.3), the Bun 1.4.5 runner used the Stelz SDK to measure Start time and resource use on one machine.

| Metric | Value |
| --- | --- |
| Start median (cold / warm) | 4.2 s / 3.5 s |
| Click median | 1.4 s |
| Type median | 2.1 s |
| Highest tier ready | 20 profiles |
| Memory at that tier (median summed RSS) | 27.4 GiB |

A pass does not guarantee that websites cannot detect automation.

[Results JSON](docs/benchmarks/results.json) · [Methodology](docs/benchmarks/methodology.md)

<!-- benchmark-summary:end -->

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
