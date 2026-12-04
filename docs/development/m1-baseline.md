---
title: "M1 benchmark baseline"
description: "Measured Stelz workflows, runtime performance, public diagnostics, and documented comparator features."
tags: [development, testing, benchmarks]
sources: []
created: 2026-11-30T18:00:00Z
modified: 2026-12-04T12:00:00Z
---

# M1 benchmark baseline

The suites ran with direct connections on one Apple M1 Max host with 32 GiB of memory and arm64 macOS.
They used Stelz 0.6.3 and Camoufox build `v158.0.1-beta.41`. The agent and runtime suites ran on 3 December 2026 at `18ac057`. The public checks ran on 4 December 2026 at `90ab089`.
Both commits add only tooling and documentation to main at `1d876ee`. The product code matches that commit. See the [benchmark results](../benchmarks/results.json).

Upstream Camoufox and camofox-browser provide fingerprinting and stealth. Stelz adapts them for multiple persistent profiles and keeps each profile's upstream-generated device identity. [S7]

**Auto** means the runner completed the procedure without recorded human input. **Human-assisted** means the runner completed the procedure after recorded human input.
**Incomplete** means the procedure stopped or missed its completion criteria.
For public diagnostics, the execution outcome describes the check procedure. The site verdict describes the signal it observed.

## Regenerate the results

Set the three variables to the paths of the private inputs. Run this command from the repository root.

```sh
bun --no-env-file scripts/benchmark-summary.ts "$AGENT_SUMMARY" "$RUNTIME_REPORT" "$PUBLIC_REPORT"
```

A uses the schema-2 summary from [`benchmarks/run.ts`](../../benchmarks/run.ts). Keep the `<task>-<n>/result.json` files beside the summary. B and C use schema-2 reports from [`benchmarks/runtime-performance.ts`](../../benchmarks/runtime-performance.ts) and [`benchmarks/public-sites/run.ts`](../../benchmarks/public-sites/run.ts).

The script reads the task files in [`benchmarks/tasks/local/`](https://github.com/souljorje/stelz/tree/main/benchmarks/tasks/local). It checks each result against the [result schema](../../benchmarks/schema/result.schema.json).
It calculates counts with the benchmark summary rules and compares them with the input summary. It updates the results JSON and the README benchmark section. See the [benchmark README](../../benchmarks/README.md).

## A. Agent tasks

The suite ran three attempts for each of seven local tasks on 3 December 2026.
The `bb-opencode` adapter used the Stelz stack with `opencode-go/deepseek-v4.1-flash` at low effort.
Each attempt used a new direct native profile with scripts off and a local loopback fixture.
The runner skips a task when the stack lacks a required capability, and it skipped none in this run.
The stack reported `file-upload` and `file-download`.

The runner completed 20 of 21 attempts automatically.
Upload, download, context-menu, long-form, session-restart, and shortcut each completed 3/3 attempts, and dynamic-tabs completed 2/3.

One dynamic-tabs attempt reached the 300 s budget (`timeout`) and failed its finish check.
All 13 browser calls succeeded. After the third tool call, the agent thread recorded no activity for about 4 minutes 20 seconds.
The agent resumed, but the budget expired before it returned to the first tab. The cause of the agent inactivity was not determined.

The median elapsed time was 54.9 s, and the median was 11 tool calls per attempt.
Across the 20 attempts with completed phases, cache reads accounted for 5,207,424 of 6,031,771 tokens (86.3%).
Dynamic-tabs had the highest median total at 459,994 tokens across two attempts. Session-restart followed at 407,493 tokens.
Cost is unavailable. See the [agent benchmark rules](testing.md#agent-benchmark).

The schema-1 run (30 November, three attempts per workflow) and the 2 December run (one attempt per task) remain in Git history.

## B. Runtime performance

The Bun runner used the Stelz SDK, local fixtures, native test profiles, and default typing. It ran with page scripts disabled.
The runner timed three pairs of SDK starts. Each pair included the first start and a restart of the same profile.
The phase from launcher entry to browser launch took a median 7.946 s cold and 7.532 s warm.
The runner also timed control acquisition and seven actions. Action medians included 1.094 s for scroll, 0.230 s for snapshot, and 0.182 s for navigate.
See [M4 efficiency priorities](#m4-efficiency-priorities) for start, type, and click medians.

The runner sampled one 15 s window per load tier at 500 ms intervals. Each tier (1, 2, 4, 8, 16, and 20 profiles) reached its target and completed automatically.
Active profiles repeated the fixture action sequence concurrently. Each profile completed two cycles within the sampling window.
Each load median uses 29 samples. CPU is a percentage of one core. Summed resident memory (RSS) can count shared pages more than once.
At 20 profiles, median summed RSS was 30.18 GiB (26.08 GiB on 30 November), and median CPU was 322.5% of one core.
The test ended at 20 profiles. Sustained-load capacity remains unknown.

## C. Public-site diagnostics

The Bun runner used Stelz MCP on seven public pages in one persistent native profile. Each check had one 120 s deadline.
Each site file declares its steps and one read-only DOM read. The runner reads once after a script-free completion signal where a script could change the result, and it polls Pixelscan and Turnstile. [Public fingerprint check rules](public-site-checks.md)
The dedicated public-check profile enables scripts for these reads.
The run used a new disposable test home and a fresh direct profile with no earlier cookies. The runner released control and stopped the browser.
The run recorded six auto outcomes and one incomplete outcome, with five PASS verdicts, one FAIL verdict, and one INCONCLUSIVE verdict.

| Check | Outcome | Verdict | Observation |
| --- | --- | --- | --- |
| Fingerprint Playground | Auto | FAIL | The site reported High-Activity Device. The other ten signals were clear. |
| Fingerprint web scraping | Auto | PASS | The page rendered a flight card. |
| Pixelscan | Incomplete | INCONCLUSIVE | The 120 s deadline expired with an unfinished scan. Bot check was still collecting data. Browser, Location, and Proxy were clear. Fingerprint showed the masking advisory. |
| Rebrowser | Auto | PASS | All nine applicable checks were clear. The site reported 11 skipped probes. Each probe matched the 3 December result. |
| reCAPTCHA v3 score demo | Auto | PASS | Score 0.9. |
| 2Captcha reCAPTCHA v3 demo | Auto | PASS | Score 0.9. |
| Turnstile non-interactive demo | Auto | PASS | The widget issued a response token. |

The Playground page showed High-Activity Device and listed the browser as last seen one hour earlier. Earlier test runs used other disposable profiles on the same host and direct IP. The site linked these profiles as one device.
The 3 December runs passed this check. Repeated test visits from one host can cause this result.
Completed Pixelscan scans in earlier runs took 6.2–9.0 s. The Bot check stalled in this run and in both 3 December public runs, so the scan did not finish. The scan was not slow, and the deadline stays at 120 s.
An unfinished scan gives no Browser card verdict. The 3 December runs remain in Git history.
A failed Fingerprint card gives a masking advisory, and any other failed card gives a FAIL verdict. [Public fingerprint check rules](public-site-checks.md#result)

A score demo passes when it publishes a numeric score. The suite uses no score threshold.
The verdicts describe the pages at the time of the check. A pass does not guarantee that websites cannot detect automation.

## Public diagnostic context

**Earlier C run.** At `3510965`, the Pixelscan native summary reported an adverse result, including masking. That run recorded a FAIL.

**M2-P.** The completed Stelz 158 summary had a red Pixelscan Browser card. Stock Python and JavaScript controls on the same build had clear Browser cards.
Matched controls reported the same Firefox major version, ran direct on the same host, and used fresh test profiles.
The full launcher settings and profile state differed. The tests associate the red card with Stelz-applied settings. M2-R found the trigger. The effect on tasks remains unknown.
The 156 and 158 investigation recorded ten completed scans and three early, unfinished captures.
Completed scans reported masking across the tested Camoufox builds. The C runner records Fingerprint card masking as advisory. An adverse Browser card still fails.

The unadopted 159 trial recorded two completed stock scans with clear Browser cards and one completed Stelz scan with a red card.
The first Stelz capture showed a pending scan. A later capture showed the completed scan. A browser pause prevented a second completed scan.
The trial runtime rejected an existing 158 test profile. The original runtime reopened it.
These observations are outside the 158 baseline.

**M2-R.** Stelz v0.6.0 introduced the red Browser card in `5bbe1bc` with Camoufox 158, while both scans of its parent `84ff904` showed a clear card.
Stelz forced `canvas_noise`, which enables Firefox protections that can return random placeholder data for Canvas and WebGL reads.
On the same 158 build, removing those protections or using Camoufox's default rendering mode restored the clear card.
Removing Stelz's device-pixel-ratio and WebGPU recomputation left the card red, and all completed scans still reported masking.
Camoufox now chooses profile graphics. [PR #37](https://github.com/souljorje/stelz/pull/37)

**M1-S.** Browser Use's published Stealth Bench V1 results provide historical context only. The publisher charts 71 of 80 tasks with its own agent and `bu-2-0`.
The method studies access to public sites. It gives limited evidence on persistent profiles or handoff.
Stelz did not run V1. The coordinator deferred a pilot until the live-task part resumes. [Publisher report][V1-report] · [Benchmark repository][V1-repo]

## Documented features

Sources read on 30 November 2026. **Unknown** means the cited sources do not establish the feature.
CDP means Chrome DevTools Protocol. Live input, profile transfer, and exclusive control transfer are distinct features.

| Feature | Stelz | Browser Use | Microsoft Playwright MCP | Vercel agent-browser | Dolphin Anty | CloakBrowser |
| --- | --- | --- | --- | --- | --- | --- |
| Control | MCP and Bun SDK. CDP unknown. [S1] [S2] | Local MCP exposes page actions. The Python API uses CDP. Pi has TypeScript and Python APIs. Hosted MCP delegates whole tasks to Browser Use's agent. The cloud browser API and SDKs start sessions for direct control via CDP. [B1] [B2] [B3] [B8] | MCP and CDP attachment to Chromium. Underlying Playwright API. [P1] | Local CLI and MCP, with CDP attachment. Remote Agent Browser provides a TypeScript client for Vercel Sandbox. [A1] [A2] [A3] [A9] | Dolphin MCP for profile management. Page control via Chrome DevTools MCP or CDP with Playwright or Puppeteer on paid automation plans. Dedicated SDK unknown. [D1] [D2] | Python, JS and .NET wrappers. Manager API and CDP attachment. CloakBrowser Cloud offers managed CDP access. First-party MCP unknown. [C1] [C2] [C3] |
| Engine | Firefox via Camoufox. [S3] | Local Chrome or Chromium. Cloud uses its own Chromium build. [B1] [B3] | Playwright supports Chromium channels, Firefox, and WebKit in MCP. [P1] | Chrome by default. Other backends include Lightpanda and Firefox, with separate constraints. [A1] [A3] [A10] | Chrome-based Anty engine. [D2] [D3] | Patched Chromium. [C1] |
| Stealth approach | Upstream Camoufox and camofox-browser provide fingerprinting and stealth. Stelz adapts them for multiple persistent profiles and keeps each profile's upstream-generated device identity. [S7] [S4] | Local can use a person's Chrome. Cloud documents a hardened build and session fingerprints. [B1] [B3] | Dedicated stealth approach unknown. [P1] | Built-in stealth for default Chrome is unknown. The docs list optional hosted stealth providers and Chrome extensions. The experimental local Obscura engine has an optional stealth mode on supported builds. Obscura lacks persistent profiles. [A3] [A4] [A5] [A11] [A12] | Vendor documents engine-level fingerprint changes per profile. [D3] | Vendor documents source-level fingerprint patches and optional human-like input. [C1] |
| Persistent profiles | Native data survives restart. [S4] | Chrome profile data, local Pi profile directories, and cloud profile IDs retain state. [B1] [B3] [B9] | Persistent user data by default. Optional in-memory mode. [P1] | Persistent Chrome directories or saved browser state under named sessions. [A6] | Saved local profiles and optional cloud sync. [D3] [D4] | Persistent contexts and Manager profile storage. [C1] [C2] |
| Several isolated profiles | Separate data and browser per profile. [S3] [S4] | Pi supports separate sessions with separate profile directories. Cloud documents isolated sessions and distinct profile IDs. [B3] [B9] | Separate workspace profiles or user data directories. One browser per persistent directory. Isolated mode is temporary. [P1] | Separate named sessions with distinct Chrome profile directories. [A6] | Multiple profiles with separate state and identities. [D3] [D4] | Manager documents multiple profiles with separate state. Simultaneous use depends on the binary plan. [C2] [C3] |
| Human takeover in the same running session | Pause, use the same window, then resume. Exclusive control and explicit release. [S1] [S5] | Cloud live URL accepts human input. Pi can pause, accept operator actions in its session, and resume. Exclusive handoff for external CDP clients is unknown. [B3] [B9] | Headed use and attachment to an existing browser. Explicit ownership handoff unknown. [P1] | Live stream accepts input alongside the agent. Exclusive ownership handoff unknown. [A7] | An automation profile can remain open after agent work. Explicit agent-to-human ownership handoff unknown. [D5] [D7] | Manager supports native windows or interactive viewing alongside CDP. Exclusive ownership handoff unknown. [C2] |
| Proxy per profile | Saved profile proxy or direct mode. [S6] | Cloud proxy choices per browser launch. Saved per-profile settings unknown. [B1] [B3] | Proxy per server launch. Saved per-profile policy unknown. [P1] [P2] | Proxy per local session launch. Saved per-profile policy unknown. [A6] [A8] | Proxy assigned to each profile. [D3] | Manager assigns a proxy to each profile. Wrappers accept a proxy at launch. [C1] [C2] |
| Local or self-hosted without vendor account | Local macOS operation without a Stelz account. [S7] [S8] | Local open source with a chosen model or external client. Cloud needs vendor access. [B1] [B2] [B3] | Local or self-hosted MCP server. Local setup needs no Microsoft account. [P1] | Local CLI needs no Vercel account. Hosted providers have separate authentication. [A1] [A3] [A9] | Local desktop app requires Dolphin sign-in. Account-free self-hosting unknown. [D2] [D3] [D6] | The wrapper and Manager run locally or on your own server. The current binary needs a vendor-issued key. Legacy keyless builds are version-limited. CloakBrowser Cloud is vendor-hosted. [C1] [C2] [C3] |
| License | MIT. [S8] | MIT library and Pi SDK. Cloud service terms apply to hosted products. [B4] [B5] [B8] | Apache-2.0 for the MCP server. [P1] | Apache-2.0 for the CLI. [A1] | Proprietary end-user license. [D6] | MIT wrappers and Manager source. Separate proprietary binary license. [C1] [C2] [C4] |
| Pricing model | Free open-source core. [S8] | Free local library. Pay-as-you-go cloud browser and agent usage, with custom enterprise terms. [B1] [B4] [B6] | Free open-source server. [P1] | Free open-source CLI. Hosted provider pricing is separate. [A1] [A9] | Free tier and paid subscriptions. Automation requires a paid plan. [D2] [D8] | Free key for one active session. Paid subscriptions add concurrency. The vendor offers custom hosted plans and prepaid browser-hour packages. [C3] |
| Team features | Shared team administration unknown. [S7] | Cloud project members share billing and credits. Local team features unknown. [B1] [B7] | Team profiles or roles unknown. [P1] | Team profiles or roles for the CLI unknown. [A1] [A6] | Plan-dependent seats, roles, and profile or proxy sharing. [D7] [D8] | Manager documents optional shared-token access. Team roles or delegation unknown. [C2] [C3] |

## D. Comparator measurements pending

Part D ran on Part A's fixtures. Publishable results are pending while the team checks teardown.
Use matched tasks, success checks, profile state, routes, and budgets. Hold the harness and model fixed where the browser layer can change independently.
Compare completion, elapsed time, token use and reported cost, tool calls, retries, and human interventions where the interface supports them.
Report browser-layer measurements separately from complete agent-stack workflows. Full-stack results can differ in the agent, model, and controller.
Mark an absent capability **unsupported**. Mark results **non-comparable** when the conditions or metric definitions differ. Live public tasks remain deferred.

## M2 reliability priorities

1. **Pixelscan scan completion.** The Bot check stalled in the 4 December run and in both 3 December public runs, so Pixelscan stayed INCONCLUSIVE at the deadline. Completed scans in earlier runs took 6.2–9.0 s. The cause of the stall was not determined.
2. **Profile linkage on one host.** Fingerprint Playground linked separate disposable profiles on one host and direct IP as one device and reported High-Activity Device. The effect on separate proxied profiles is not measured.
3. **Agent stall.** Dynamic-tabs completed 2/3 attempts. One attempt timed out after successful browser actions and about 4 minutes of agent inactivity. The cause was not determined.
4. **Profile closure after an uncertain action.** An earlier four-profile trial lost a profile after an uncertain click. The baseline run completed all tiers.
5. **Profile coherence.** M2-R traced the red Browser card to forced canvas noise in Stelz v0.6.0. Camoufox now chooses profile graphics. The 3 and 4 December public runs read a clear Browser card, but the scan did not finish. A finished scan must confirm the Browser card. [PR #37](https://github.com/souljorje/stelz/pull/37)

File transfer (6/6) and the page context menu (3/3) completed every attempt on 3 December and are no longer priorities.

## M4 efficiency priorities

1. **Browser startup.** The medians were 9.787 s cold and 9.793 s warm. The 30 November medians were 3.816 s cold and 3.826 s warm. The launcher phase took most of the time. The run did not measure the cause. The upstream launcher may first open and close a temporary GPU probe browser. The timing is consistent with that behavior. [S7]
2. **Memory under load.** Median summed RSS reached 30.18 GiB at 20 active profiles on the 32 GiB host.
3. **Type and click latency.** The medians were 2.123 s for type and 1.661 s for click.
4. **Cache reads.** Cache reads accounted for 86.3% of tokens across the 20 attempts with completed phases. Dynamic-tabs had the highest median total tokens.

## Publication

Publish sanitized aggregate measurements and verdicts, methodology, and documented features only.
Keep screenshots, snapshots, traces, prompts, rubrics, IPs, physical locations, visitor IDs, and token values private.
For Stealth Bench V1, attribute Browser Use and link the published report and benchmark. Keep plaintext tasks, rubrics, and traces out of publication and training.
Get permission before distributing benchmark material or modified runner code. [Publisher report][V1-report] · [Benchmark repository][V1-repo]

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
