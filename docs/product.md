---
title: "Stelz as a product"
description: "What Stelz is, who it serves, what it does, and what it deliberately does not do."
tags: [product, overview]
sources: []
created: 2026-11-11T14:27:18Z
modified: 2026-12-06T13:30:58Z
---

# Stelz as a product

Persistent browser profiles that a coding agent controls and a person can work in manually.

## For whom

- People who run a local coding agent, such as Claude Code, Codex, or Hermes, and need it to use websites.
- Tasks that need a lasting identity: logins, cookies, saved device settings, a fixed network route.

## What it does

- **Profile:** one persistent browser identity. Logins, storage, saved device settings, optional proxy.
- **One persistent browser per profile:** a visible window on the desktop.
- **Agent control:** one `stelz mcp` registration. A fixed tool set. One connection controls many profiles.
- **Exclusive control:** one controller per profile. Handoff by release. See [Control handles](mcp.md#control-handles).
- **Human takeover:** the agent pauses. A person works in the same window. The agent resumes. See [Human handoff](mcp.md#human-handoff).
- **Network:** optional proxy or expected exit IP. Location settings follow the exit. Checked before the agent gets control. No direct fallback.
- **People's tools:** a local UI and a CLI to create, start, stop, configure, transfer, and recover profiles.
- **Transfer:** export and import profiles between matching installations.

## Rules

- Standalone: runs without an agent harness or model credentials. Reasoning and conversation history stay in the client.
- No agent framework, reasoning loop, plugin framework, or fleet platform.
- No global limits on browsers, saved profiles, or agents.
- Camoufox and camofox-browser provide fingerprinting and stealth. Stelz adapts them for multiple persistent profiles. Each profile keeps its upstream-generated device identity.
- Explicit Start launches the profile. The upstream launcher may first open and close a temporary GPU probe browser.
- Stop, restart, or closing the window can end the profile browser.
- Agents cannot change configuration or proxies, delete, import, stop, recover, or force a handoff. People do that in the UI or CLI.
- Agent behavior: see the [browser skill](../skills/stelz-browser/SKILL.md).
- People complete authentication in the same window. Stelz does not bypass challenges.
- No website-specific task scripts.
- Downloads happen only in `stelz setup`, never during Start or an MCP call.
- No compatibility with earlier Stelz versions or their data.

## Not

- Not an agent. It does not decide what to do.
- Not a promise that websites cannot detect automation.
- Not a remote or multi-machine service. Browsers run on the local desktop. Browser Start requires macOS.

## Related

- [Architecture](development/architecture.md) — how the components implement these rules.
