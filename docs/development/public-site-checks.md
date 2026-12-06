---
title: "Public fingerprint checks"
description: "How to run, read, and add public-site checks."
tags: [development, testing, acceptance]
sources: []
created: 2026-11-11T14:53:43Z
modified: 2026-12-06T13:30:58Z
---

# Public fingerprint checks

Run the [public check](../../benchmarks/public-sites/run.ts) from the repository root. The default run includes all sites. Use `--site <id>` to select one site. Use `--help` to list site IDs.

```sh
PUBLIC_TEST_NETWORK=direct lockf -k /tmp/stelz-browser.lock bun run bench:public
```

## Test home

The runner uses one native `public-check` profile. It ignores `STELZ_HOME` and rejects `--profile`. The home retains cookies and device settings. Use a separate marked home for each network mode.

In direct mode the runner creates `~/.local/share/stelz-public-test-direct-v2` if absent. To start with a fresh profile, create a temporary marked home and set `PUBLIC_TEST_HOME`.

```sh
export PUBLIC_TEST_HOME=$(bun --no-env-file -e 'import { createTestHome } from "./tests/helpers/test-home.ts"; console.log(createTestHome("public-profile"));')
```

To retain a test home, run this command once with a persistent parent directory outside the repository and `$TMPDIR`.

```sh
export PUBLIC_TEST_HOME=$(bun --no-env-file -e 'import { createTestHome } from "./tests/helpers/test-home.ts"; console.log(createTestHome("public-profile", process.argv[1]));' \
  "$HOME/.local/share/stelz-public-test-homes")
```

Save the resulting path. Set `PUBLIC_TEST_HOME` to that same path for each run.

For proxy mode, keep the marked home in a persistent directory outside the repository and `$TMPDIR`. Pass that directory as the second argument to `createTestHome`.
Use a dedicated public test proxy. Create a private env file with `PROXY_TEST_USAGE=dedicated-public` and `PROXY_TEST_URL`. Set `PROXY_TEST_EXPECTED_IP` if the route needs an IP pin.

```sh
PUBLIC_TEST_NETWORK=proxy PUBLIC_TEST_HOME=/path/to/test-home PROXY_TEST_ENV=/path/to/public.env \
  lockf -k /tmp/stelz-browser.lock bun run bench:public
```

Proxy mode binds the home to the protocol, host, port, and IP pin. Keep the home when credentials change. Create a new home when the route or pin changes. Proxy mode requires the env file and the specified route.

Use one run per home. After a crash, check that both the browser and runner exited before you remove `.public-check.lock`.

## Reading method

The runner enables scripts for the test profile with `profile config public-check --allow-scripts`. The setting persists in the test profile. To disable scripts, use `profile config public-check --no-allow-scripts` with `STELZ_HOME` set to that test home.

The runner checks accessibility snapshots for authentication before it calls a script. This guard follows the profile's `humanHandoff` setting. The default is off: the check performs its declared steps without a pause. Turn it on with `profile config public-check --human-handoff` and `STELZ_HOME` set to that test home. With the setting on, complete authentication in the same Camoufox window. Type `done` in the terminal to resume. Press Enter to end the run.
A service deadline blocks further actions. See [Browser action or IP check timed out](../troubleshooting/lifetime-and-state.md#browser-action-or-ip-check-timed-out).

Each [registered site](../../benchmarks/public-sites/sites/index.ts) declares its steps, read mode, and verdict rules. The runner executes clicks and uses `tab_wait` for text or role conditions.
Captcha sites declare no clickable control in the accessibility tree. The runner clicks the point probed by `checkboxPoint` from the widget frame, then polls. A visible challenge is work in progress. These sites record `FAIL` at the deadline: the captcha was not passed.
The Pixelscan check scrolls up once to bring the tab to the front before it waits for the Bot check.
The Bot check can stall when other windows cover the profile window.
The read-only `tab_evaluate` call reads the DOM in Camoufox's isolated world. It returns only labels, states, counts, scores, and flags.

Use `once` after a script-free completion signal if a script could change the result. Use `poll` to repeat the same read while the verdict is inconclusive.

The CleanTalk check records any available score and flags for success and action match and omits raw snapshots and screenshots.
See the [site definition](../../benchmarks/public-sites/sites/cleantalk-recaptcha.ts).

## Results

| Verdict | Meaning |
| --- | --- |
| `PASS` | The page meets the site's defined pass criteria. |
| `FAIL` | The page shows a defined adverse result. |
| `INCONCLUSIVE` | The check lacks a recognized, complete signal. |
| `UNSUPPORTED` | The check cannot run in this environment. |
| `ERROR` | An error prevents the check from completing. |

Each site has a 120-second deadline. At the deadline, the runner records `INCONCLUSIVE` and an `incomplete` outcome. Captcha sites record `FAIL` instead: the captcha was not passed.
The reason starts with `Deadline 120 s reached.` and includes the last observation or `No page observation.`
Each check also records an [execution outcome](../benchmarks/methodology.md#outcomes). Any nonpassing verdict or run error gives a nonzero exit code.

Fingerprint Playground excludes High-Activity Device because the signal measures how often the machine visits the site.

The runner prints paths to private JSON and Markdown reports in `$TMPDIR`. The reports record the environment and network mode.
The runner saves raw evidence only before handoff. Keep snapshots and screenshots private and outside Git. If a handoff screenshot fails, the runner records a warning and still requests a pause.
Follow the [publication rules](../benchmarks/methodology.md#publication) for shared results.

## Add a site

Add a file under `benchmarks/public-sites/sites/`. Use an [existing definition](../../benchmarks/public-sites/sites/turnstile-demo.ts) as a template.
Register the definition in [`sites/index.ts`](../../benchmarks/public-sites/sites/index.ts).
Add sanitized examples with the expected verdict and reason for each case. Run `bun test benchmarks/public-sites/sites.test.ts` to check the examples and compile the reads.
