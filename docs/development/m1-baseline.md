---
title: "M1 baseline draft"
description: "Measured Stelz workflows, runtime performance, public diagnostics, and documented comparator features."
tags: [development, testing, benchmarks]
sources: []
created: 2026-11-30T18:00:00Z
modified: 2026-11-30T18:00:00Z
---

# M1 baseline draft

This baseline covers one host and direct connections. Part D has no measurements yet.
Artifact IDs below refer to the coordinator's private results. References to `coord/roadmap-status.md` identify coordination notes.

**Auto** means the runner completed the procedure without recorded human input. **Human-assisted** means it completed after recorded human input.
**Incomplete** means the procedure stopped or missed its completion criteria.
For public diagnostics, the execution outcome describes the check procedure. The site verdict describes the signal it observed.

## A. Agent workflows

The runner used bb with ACP OpenCode, `opencode-go/deepseek-v4.1-flash`, and low reasoning effort.
Each attempt used one agent thread and a fresh native test profile in direct mode, with page scripts disabled.
The agent used Stelz MCP on fixed local fixtures. Code checked the resulting state. The harness restarted the browser between the two stages of the restart workflow.
The report records Stelz 0.6.2 at `356cf4cfb95a6922ddbde68981544d27244799ae` and Camoufox `v158.0.1-beta.41`.
The host was an Apple M1 Max with 32 GiB of RAM and Darwin 25.5.0 on arm64. (`m1-a/summary.json`, `m1-a/session-restart-1.json`)

| Workflow | Auto / attempted | Median elapsed, s | Median tool calls | Median input, k tokens | Median output, k tokens | Attempt IDs in `m1-a/` |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Session after browser restart | 3 / 3 | 103.5 | 19 | 28.5 | 2.6 | `session-restart-{1,2,3}.json` |
| Long form | 3 / 3 | 72.1 | 15 | 17.9 | 2.0 | `long-form-{1,2,3}.json` |
| Dynamic content and tabs | 3 / 3 | 86.8 | 14 | 31.4 | 2.0 | `dynamic-tabs-{1,2,3}.json` |
| File upload | 0 / 3 | 74.7 | 10 | 27.5 | 1.6 | `upload-{1,2,3}.json` |
| File download | 0 / 3 | 83.1 | 14 | 24.9 | 1.9 | `download-{1,3}.json` |
| Keyboard shortcut | 3 / 3 | 52.2 | 7 | 18.6 | 1.1 | `shortcut-{1,2,3}.json` |
| Page context menu | 2 / 3 | 112.1 | 22 | 23.0 | 3.2 | `context-menu-{1,2,3}.json` |

The suite ran all 21 attempts, three per workflow. It recorded 14 auto, zero human-assisted, and seven incomplete. It did not stop early. (`m1-a/summary.json`)
Download attempt 2 used an out-of-scope tool. It counts as incomplete in the 21 attempts. The medians and rankings exclude it. (`m1-a/download-2.json`)
Four eligible file attempts reported unsupported capability. One upload missed the fixture check. One context-menu attempt reported unsupported capability. (Attempt IDs above)

Medians include eligible incomplete attempts. Each workflow has only two or three eligible observations. Elapsed time includes setup and agent work up to cleanup.
The runner counts native tool dispatches. It records retries and human input visible to bb. Neither occurred in these attempts. Dollar costs were unavailable.
Input excludes cache reads and writes. Output excludes reasoning.
Across the three restart attempts, input ranged from 27.2k to 39.1k tokens, output from 2.0k to 3.3k, and cache reads from 430.6k to 778.9k.
These fixtures measure the selected tasks and stack on one host. (`m1-a/summary.json`, attempt IDs above)

## B. Runtime performance

The scripted Bun runner used the Stelz SDK on local fixtures. It used no agent or model.
It ran Stelz 0.6.2 at `356cf4cfb95a6922ddbde68981544d27244799ae` with Camoufox `v158.0.1-beta.41`.
The host was an arm64 Apple M1 Max with 10 logical cores, 32 GiB of RAM, and macOS 26.5.2.
It used direct connections, native test profiles, default typing, and page scripts off. (`m1-b/runtime-performance.json`)

All three repetitions completed automatically. Each timed the first SDK start of a new profile and a restart of that profile.
Cold start took a median 3.816 s (3.814–3.967 s). Warm start took 3.826 s (3.789–3.830 s).
The launcher-to-browser phase of cold start took a median 1.911 s. Acquisition took a median 10.9 ms.
The following medians each use three action samples. (`m1-b/runtime-performance.json`, `m1-b/runtime-performance.md`)

| Action | Median, ms |
| --- | ---: |
| Navigate | 187.6 |
| Snapshot | 235.6 |
| Click | 1828.0 |
| Type | 2286.1 |
| Scroll | 901.6 |
| Wait | 225.0 |
| Screenshot | 54.3 |

The runner sampled one 15 s window per load tier at 500 ms intervals. Each tier reached its target and completed automatically.
Active profiles repeated the fixture action sequence concurrently. Each profile completed one or two cycles within the sampling window.
Each median uses 29 samples. CPU is a percentage of one core. Summed resident memory (RSS) can count shared pages more than once.
The table gives process totals. (`m1-b/runtime-performance.json`, `m1-b/runtime-performance.md`)

| Ready / target | Median CPU, core % | Median RSS, GiB |
| ---: | ---: | ---: |
| 1 / 1 | 24.6 | 1.83 |
| 2 / 2 | 42.2 | 3.53 |
| 4 / 4 | 87.6 | 7.09 |
| 8 / 8 | 152.8 | 13.25 |
| 16 / 16 | 349.9 | 21.80 |
| 20 / 20 | 513.2 | 26.08 |

At 20 profiles, peak RSS was 26.70 GiB and peak CPU was 765.1 core %. The test ended at 20 without finding a capacity limit.
The short windows leave sustained-load capacity unknown. (`m1-b/runtime-performance.json`, `m1-b/runtime-performance.md`)
An earlier four-profile trial recorded an uncertain click and a profile closure. The designated run completed that tier. (`coord/roadmap-status.md`, `m1-b/runtime-performance.json`)

## C. Public-site diagnostics

The Bun public-site runner used Stelz MCP with no agent or model. It checked seven public pages once in one persistent native test profile.
It used a direct connection, with a default deadline of 120 s per site. The host was an arm64 Apple M1 Max with 32 GiB of RAM and Darwin 25.5.0.
The run used Stelz 0.6.2 at `351096528dea6bfe12b4df1523f5e767162e9d68` with Camoufox `v158.0.1-beta.41`.
All seven checks ran automatically, with five passes, one failure, and one inconclusive verdict. The runner released control and stopped the browser.
The table uses the report pair from 30 November 2026 at 16:22 UTC. (`m1-c/report.md`, `m1-c/report.json`)

| Check | Recorded verdict | Observation |
| --- | --- | --- |
| Fingerprint Playground | PASS | All 11 desktop signals reported clear. |
| Fingerprint web scraping | PASS | The page rendered a flight card with routes and prices. |
| Pixelscan | FAIL | The native scan summary reported an adverse result, including masking. |
| Rebrowser | PASS | Nine applicable probes completed and reported clear. The check skipped 11 probes and marked zero unverified. |
| reCAPTCHA v3 score demo | PASS | Score 0.9. The demo issued a token. |
| 2Captcha reCAPTCHA v3 demo | PASS | Score 0.7. The demo issued no token. |
| Turnstile non-interactive demo | INCONCLUSIVE | The capture showed no rendered widget, supported score, or token. |

The score-demo verdicts indicate that the demos published numeric scores. The suite used no passing score threshold.
Before the designated run, C2 recorded a 2Captcha score of 0.3 without a token and observed a Turnstile success badge. (`coord/roadmap-status.md`)
The first C implementation produced seven inconclusive verdicts and retained no usable evidence. It is outside this baseline.
Live confirmation of the later advisory policy, proxy-mode results, and a human-assisted run are pending.
The single direct run supports only these point-in-time observations. (`m1-c/report.json`, `coord/roadmap-status.md`)

## Public diagnostic context

**M2-P.** The completed Stelz 158 summary had a red Pixelscan Browser card. Stock Python and JavaScript controls on the same build had clear Browser cards.
Matched controls reported the same Firefox major version, ran direct on the same host, and used fresh test profiles.
The full launcher settings and profile state differed. The tests associate the red card with Stelz-applied settings. The exact trigger and its effect on tasks remain unknown.
The 156 and 158 investigation recorded ten completed scans and three early, unfinished captures.
Completed scans reported masking across the Camoufox builds tested. The current policy records masking as advisory and still treats an adverse Browser card as a failure.
The C report keeps its original verdict. (`m2-pixelscan-diagnosis.md`, `m1-c/report.json`, `coord/roadmap-status.md`)

The unadopted 159 trial recorded two completed stock scans with clear Browser cards and one completed Stelz scan with a red card.
The first Stelz capture showed a pending scan. A later capture showed the completed scan. A browser pause prevented a second completed scan.
The trial runtime rejected an existing 158 test profile. The original runtime reopened it.
These observations are outside the 158 baseline. (`m2-pixelscan-diagnosis.md`)

**M1-S.** Browser Use's published Stealth Bench V1 results provide historical context only. The publisher charts 71 of 80 tasks with its own agent and `bu-2-0`.
The method studies access to public sites. It gives limited evidence on persistent profiles or handoff.
Stelz did not run V1. The coordinator deferred a pilot until the live-task part resumes. (`m1-s-stealth-bench-feasibility.md`, `coord/roadmap-status.md`) [Publisher report][V1-report] · [Benchmark repository][V1-repo]

## Documented features

Sources read on 30 November 2026. **Unknown** means the cited sources do not establish the feature.
CDP means Chrome DevTools Protocol. Live input, profile transfer, and exclusive control transfer are distinct features.

| Feature | Stelz | Browser Use | Microsoft Playwright MCP | Vercel agent-browser | Dolphin Anty | CloakBrowser |
| --- | --- | --- | --- | --- | --- | --- |
| Control | MCP and Bun SDK. CDP unknown. [S1] [S2] | Local MCP exposes page actions. The Python API uses CDP. Pi has TypeScript and Python APIs. Hosted MCP delegates whole tasks to Browser Use's agent. The cloud browser API and SDKs start sessions for direct control via CDP. [B1] [B2] [B3] [B8] | MCP and CDP attachment to Chromium. Underlying Playwright API. [P1] | Local CLI and MCP, with CDP attachment. Remote Agent Browser provides a TypeScript client for Vercel Sandbox. [A1] [A2] [A3] [A9] | Dolphin MCP for profile management. Page control via Chrome DevTools MCP or CDP with Playwright or Puppeteer on paid automation plans. Dedicated SDK unknown. [D1] [D2] | Python, JS and .NET wrappers. Manager API and CDP attachment. CloakBrowser Cloud offers managed CDP access. First-party MCP unknown. [C1] [C2] [C3] |
| Engine | Firefox via Camoufox. [S3] | Local Chrome or Chromium. Cloud uses its own Chromium build. [B1] [B3] | Playwright supports Chromium channels, Firefox, and WebKit in MCP. [P1] | Chrome by default. Other backends include Lightpanda and Firefox, with separate constraints. [A1] [A3] [A10] | Chrome-based Anty engine. [D2] [D3] | Patched Chromium. [C1] |
| Stealth approach | Camoufox fingerprint controls with saved profile identity and network checks. [S3] [S4] | Local can use a person's Chrome. Cloud documents a hardened build and session fingerprints. [B1] [B3] | Dedicated stealth approach unknown. [P1] | Built-in stealth for default Chrome is unknown. The docs list optional hosted stealth providers and Chrome extensions. The experimental local Obscura engine has an optional stealth mode on supported builds. Obscura lacks persistent profiles. [A3] [A4] [A5] [A11] [A12] | Vendor documents engine-level fingerprint changes per profile. [D3] | Vendor documents source-level fingerprint patches and optional human-like input. [C1] |
| Persistent profiles | Native data survives restart. [S4] | Chrome profile data, local Pi profile directories, and cloud profile IDs retain state. [B1] [B3] [B9] | Persistent user data by default. Optional in-memory mode. [P1] | Persistent Chrome directories or saved browser state under named sessions. [A6] | Saved local profiles and optional cloud sync. [D3] [D4] | Persistent contexts and Manager profile storage. [C1] [C2] |
| Several isolated profiles | Separate data and browser per profile. [S3] [S4] | Pi supports separate sessions with separate profile directories. Cloud documents isolated sessions and distinct profile IDs. [B3] [B9] | Separate workspace profiles or user data directories. One browser per persistent directory. Isolated mode is temporary. [P1] | Separate named sessions with distinct Chrome profile directories. [A6] | Multiple profiles with separate state and identities. [D3] [D4] | Manager documents multiple profiles with separate state. Simultaneous use depends on the binary plan. [C2] [C3] |
| Human takeover in the same running session | Pause, use the same window, then resume. Exclusive control and explicit release. [S1] [S5] | Cloud live URL accepts human input. Pi can pause, accept operator actions in its session, and resume. Exclusive handoff for external CDP clients is unknown. [B3] [B9] | Headed use and attachment to an existing browser. Explicit ownership handoff unknown. [P1] | Live stream accepts input alongside the agent. Exclusive ownership handoff unknown. [A7] | An automation profile can remain open after agent work. Explicit agent-to-human ownership handoff unknown. [D5] [D7] | Manager supports native windows or interactive viewing alongside CDP. Exclusive ownership handoff unknown. [C2] |
| Proxy per profile | Saved profile proxy or direct mode. [S6] | Cloud proxy choices per browser launch. Saved per-profile settings unknown. [B1] [B3] | Proxy per server launch. Saved per-profile policy unknown. [P1] [P2] | Proxy per local session launch. Saved per-profile policy unknown. [A6] [A8] | Proxy assigned to each profile. [D3] | Manager assigns a proxy to each profile. Wrappers accept a proxy at launch. [C1] [C2] |
| Local or self-hosted without vendor account | Local macOS operation without a Stelz account. [S7] [S8] | Local open source with a chosen model or external client. Cloud needs vendor access. [B1] [B2] [B3] | Local or self-hosted MCP server. Local setup needs no Microsoft account. [P1] | Local CLI needs no Vercel account. Hosted providers have separate authentication. [A1] [A3] [A9] | Local desktop app requires Dolphin sign-in. Account-free self-hosting unknown. [D2] [D3] [D6] | The wrapper and Manager run locally or on your own server. The current binary needs a vendor-issued key. Legacy keyless builds are version-limited. CloakBrowser Cloud is vendor-hosted. [C1] [C2] [C3] |
| License | MIT. [S8] | MIT library and Pi SDK. Cloud service terms apply to hosted products. [B4] [B5] [B8] | Apache-2.0 for the MCP server. [P1] | Apache-2.0 for the CLI. [A1] | Proprietary end-user license. [D6] | MIT wrappers and Manager source. Separate proprietary binary license. [C1] [C2] [C4] |
| Pricing model | Free open-source core. [S8] | Free local library. Pay-as-you-go cloud browser and agent usage, with custom enterprise terms. [B1] [B4] [B6] | Free open-source server. [P1] | Free open-source CLI. Hosted provider pricing is separate. [A1] [A9] | Free tier and paid subscriptions. Automation requires a paid plan. [D2] [D8] | Free key for one active session. Paid subscriptions add concurrency. The vendor offers custom hosted plans and prepaid browser-hour packages. [C3] |
| Team features | Shared team administration unknown. [S7] | Cloud project members share billing and credits. Local team features unknown. [B1] [B7] | Team profiles or roles unknown. [P1] | Team profiles or roles for the CLI unknown. [A1] [A6] | Plan-dependent seats, roles, and profile or proxy sharing. [D7] [D8] | Manager documents optional shared-token access. Team roles or delegation unknown. [C2] [C3] |

## D. Comparator measurements pending

Part D has not run. It waits for Part A to merge and for browser permission. The current scope is Part A's fixtures.
Use matched tasks, success checks, profile state, routes, and budgets. Hold the harness and model fixed where the browser layer can change independently.
Compare completion, elapsed time, token use and reported cost, tool calls, retries, and human interventions where the interface supports them.
Report browser-layer measurements separately from complete agent-stack workflows. Full-stack results can differ in the agent, model, and controller.
Mark an absent capability **unsupported**. Mark results **non-comparable** when the conditions or metric definitions differ. Live public tasks remain deferred. (`coord/roadmap-status.md`, Stelz roadmap M1)

## M2 reliability priorities

1. **File transfer.** Upload completed zero of three. Download completed zero of three, with one attempt excluded from ranking. Both workflows blocked fixture completion. (`m1-a/summary.json`, `m1-a/upload-{1,2,3}.json`, `m1-a/download-{1,2,3}.json`)
2. **Page context menu.** One of three attempts stopped with unsupported capability. Two completed, so the failure affected one observed attempt. (`m1-a/summary.json`, `m1-a/context-menu-3.json`)
3. **Profile closure after an uncertain action.** An earlier four-profile trial lost a profile. The designated run completed all tiers. (`coord/roadmap-status.md`, `m1-b/runtime-performance.json`)
4. **Profile coherence.** The red Browser card distinguished completed Stelz and stock scans on the matched builds. The observed impact is a diagnostic failure. Task impact is unmeasured. (`m2-pixelscan-diagnosis.md`, `m1-c/report.json`)

## M4 efficiency priorities

1. **Type and click latency.** The slowest measured actions took median 2.286 s and 1.828 s. Repeated actions add latency within a workflow. (`m1-b/runtime-performance.json`)
2. **Browser startup.** Cold and warm medians were 3.816 s and 3.826 s. In three pairs, restart had a similar cost to first start. (`m1-b/runtime-performance.json`)
3. **Cache reads.** Restart ranked highest in total reported tokens. Its three attempts recorded 430.6k–778.9k cache-read tokens each. This measures provider token traffic. Inference cost and cause remain unknown. (`m1-a/summary.json`, `m1-a/session-restart-{1,2,3}.json`)
4. **Memory under load.** Median summed RSS reached 26.08 GiB at 20 active profiles on the 32 GiB host. Longer runs and other workloads remain unmeasured. (`m1-b/runtime-performance.json`)

## Publication

Publish sanitized aggregate measurements and verdicts, methodology, and documented features only.
Keep screenshots, snapshots, traces, prompts, rubrics, IPs, physical locations, visitor IDs, and token values private.
For Stealth Bench V1, attribute Browser Use and link the published report and benchmark. Keep plaintext tasks, rubrics, and traces out of publication and training.
Get permission before distributing benchmark material or modified runner code. (`m1-s-stealth-bench-feasibility.md`) [Publisher report][V1-report] · [Benchmark repository][V1-repo]

- **Dolphin Anty.** The posted Terms of Use is an EULA updated on 29 March 2023. It lists Windows and macOS browser builds and covers the website.
  It restricts copying, redistribution, reverse engineering, and use of vendor content. It contains no explicit benchmark-publication clause. [D6]
- **CloakBrowser.** The Terms of Service, updated on 2 September 2026, cover access to the software, managed services, and subscriptions.
  Binary License v1.3 (July 2026) governs the official compiled Chromium binary, including older and free builds. It specifies a paid tier for the latest major version as designated by CloakHQ.
  The license restricts binary redistribution and modification, third-party browser services, and sharing credentials. It allows qualifying internal research and deliverables under its conditions.
  Neither document contains an explicit benchmark-publication clause. The pricing page advertises free access to a current build. Check the exact build's entitlement against the license. [C3] [C4] [C5]

Both reviews use the official terms read on 30 November 2026. Software and vendor content restrictions have a distinct scope from publication of original results.
Silence gives no permission. Before publishing, Part D must check the exact editions, plans, build terms, and any separate account or contract conditions.
Check benchmark use and publication rights, vendor artifacts, and any site or dataset terms. Get written permission where the applicable terms require it or leave the right unclear.

[S1]: ../mcp.md "Stelz Shared MCP tools"
[S2]: ../sdk.md "Stelz Script SDK"
[S3]: architecture.md "Stelz Architecture"
[S4]: ../configuration/profiles.md "Stelz Profiles"
[S5]: ../ui.md "Stelz Manage profiles"
[S6]: ../proxies.md "Stelz Configure a proxy"
[S7]: ../product.md "Stelz product documentation"
[S8]: ../../README.md "Stelz repository README and license"
[B1]: https://github.com/browser-use/browser-use "Browser Use repository"
[B2]: https://browser-use.com/mcp "Browser Use MCP"
[B3]: https://browser-use.com/cloud-browser "Browser Use Cloud Browser"
[B4]: https://github.com/browser-use/browser-use/blob/main/LICENSE "Browser Use MIT license"
[B5]: https://browser-use.com/legal/terms-of-service "Browser Use Terms of Service"
[B6]: https://browser-use.com/pricing "Browser Use Pricing"
[B7]: https://browser-use.com/changelog/21-11-2025 "Browser Use Teams changelog"
[B8]: https://github.com/browser-use/browser-use-pi "Browser Use Pi repository"
[B9]: https://github.com/browser-use/browser-use-pi/blob/main/docs/sessions.md "Browser Use Pi Sessions"
[P1]: https://github.com/microsoft/playwright-mcp "Microsoft Playwright MCP repository"
[P2]: https://github.com/microsoft/playwright.dev/blob/main/mcp/configuration/options.mdx "Playwright MCP Configuration Options"
[A1]: https://github.com/vercel-labs/agent-browser "Vercel agent-browser repository"
[A2]: https://agent-browser.dev/changelog "agent-browser Changelog"
[A3]: https://agent-browser.dev/configuration "agent-browser Configuration"
[A4]: https://agent-browser.dev/providers/kernel "agent-browser Kernel provider"
[A5]: https://agent-browser.dev/security "agent-browser Security and plugins"
[A6]: https://agent-browser.dev/sessions "agent-browser Sessions"
[A7]: https://agent-browser.dev/streaming "agent-browser Streaming"
[A8]: https://agent-browser.dev/proxy "agent-browser Proxy"
[A9]: https://agent-browser.dev/providers/remote-agent-browser "Vercel Remote Agent Browser"
[A10]: https://agent-browser.dev/engines/firefox "agent-browser Firefox"
[A11]: https://agent-browser.dev/engines/obscura "agent-browser Obscura"
[A12]: https://agent-browser.dev/engines/chrome "agent-browser Chrome"
[D1]: https://docs.dolphin-anty.com/en/api/dolphin-mcp "Dolphin Anty Dolphin MCP"
[D2]: https://docs.dolphin-anty.com/en/api/basic-automation-dolphin-anty "Dolphin Anty Basic Automation"
[D3]: https://docs.dolphin-anty.com/en/getting-started/quick-start-in-dolphin-anty "Dolphin Anty Quick Start"
[D4]: https://docs.dolphin-anty.com/en/working-with-profiles/profile-cloud-sync "Dolphin Anty Profile Cloud Sync"
[D5]: https://docs.dolphin-anty.com/en/api/connecting-chrome-devtools-mcp-to-dolphin-anty "Dolphin Anty Chrome DevTools MCP"
[D6]: https://dolphin-anty.com/terms-of-use/ "Dolphin Anty Terms of Use"
[D7]: https://docs.dolphin-anty.com/en/teamwork/teamwork-in-dolphin-anty "Dolphin Anty Teamwork"
[D8]: https://docs.dolphin-anty.com/en/personal-cabinet/plans-in-dolphin-anty "Dolphin Anty Plans"
[C1]: https://github.com/CloakHQ/CloakBrowser "CloakBrowser repository"
[C2]: https://github.com/CloakHQ/CloakBrowser-Manager "CloakBrowser Manager repository"
[C3]: https://cloakbrowser.dev/#pricing "CloakBrowser Pricing"
[C4]: https://github.com/CloakHQ/CloakBrowser/blob/main/BINARY-LICENSE.md "CloakBrowser Binary License"
[C5]: https://cloakbrowser.dev/legal/ "CloakBrowser Terms of Service"
[V1-report]: https://browser-use.com/posts/stealth-benchmark "Browser Use Stealth Bench V1 report"
[V1-repo]: https://github.com/browser-use/benchmark#stealth-bench-v1 "Browser Use Stealth Bench V1 repository"
