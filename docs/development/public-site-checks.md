---
title: "Public fingerprint checks"
description: "Procedure, test home, and results of the public-site fingerprint check, to read when you run `bun run test:public`."
tags: [development, testing, acceptance]
sources: []
created: 2026-11-11T14:53:43Z
modified: 2026-11-16T10:19:11Z
---

# Public fingerprint checks

`bun run test:public` runs [the public check](../../benchmarks/public-sites/run.ts).
The default run includes all seven sites. Use `--site pixelscan` to run only Pixelscan.
Use `--help` to list the site IDs.
For a new site, create `sites/<id>.ts`. Add one line to [`sites/index.ts`](../../benchmarks/public-sites/sites/index.ts).

- Set `PUBLIC_TEST_NETWORK` to `direct` or `proxy`. Each mode requires a separate marked home.
- Other suites: [Acceptance](acceptance.md).
- Sites: [Fingerprint web scraping](https://demo.fingerprint.com/web-scraping), [Fingerprint Playground](https://demo.fingerprint.com/playground), [Pixelscan](https://pixelscan.net/fingerprint-check), [Rebrowser](https://bot-detector.rebrowser.net/).
- A pass does not show that a website cannot detect automation.
- Proxy mode requires a dedicated proxy. Use a different proxy for lifecycle tests.
- It rejects `--profile`, ignores `STELZ_HOME`, and reuses one native profile.

## Direct mode

```sh
PUBLIC_TEST_NETWORK=direct bun run test:public
```

The suite creates the marked home at `~/.local/share/stelz-public-test-direct-v2` and its native `public-check` profile if absent.
Set `PUBLIC_TEST_HOME` to use a different marked home.

## Proxy mode

1. Create a private env file with `PROXY_TEST_USAGE=dedicated-public` and `PROXY_TEST_URL`. Set `PROXY_TEST_EXPECTED_IP` if the route needs a pin.
2. From the repository root, create a persistent test home once. Use a directory outside the repository and `$TMPDIR`, because macOS removes old temp files. The command below uses `~/.local/share/stelz-public-test`. Save the printed absolute path:

   ```sh
   bun --no-env-file -e 'import { createTestHome } from "./tests/helpers/test-home.ts"; console.log(createTestHome("public-profile", process.env.HOME + "/.local/share/stelz-public-test"));'
   ```

3. Use that same path for every public check:

   ```sh
   PUBLIC_TEST_NETWORK=proxy PUBLIC_TEST_HOME=/absolute/path/printed/above PROXY_TEST_ENV=/absolute/path/to/public.env bun run test:public
   ```

## Test home

- The home keeps cookies and device settings. Proxy mode binds the home to the proxy protocol, host, port, and IP pin.
- A credential rotation keeps the profile. A route or IP pin change needs a new `PUBLIC_TEST_HOME`.
- Use one run per home. After a crash, make sure the browser and suite stopped before you remove `.public-check.lock`.
- The runner uses `profile config public-check --allow-scripts` for the read-only Pixelscan and Turnstile DOM checks.
- The setting persists in that profile. To disable it, use `profile config public-check --no-allow-scripts` with `STELZ_HOME` set to the test home.
- No direct-connection fallback. No shell proxy URL fallback.

## Run behavior

- Authentication pauses the profile. Complete it in the same Camoufox window. Type `done` in the terminal to resume. Press Enter to end the run.
- Each site check has one 120-second deadline.
- In recorded runs, all completed checks finished within 9 seconds, and unfinished checks stayed incomplete after 150 seconds.
- On the expected Pixelscan or Turnstile page, the runner repeats a fixed, read-only DOM query.
- A service deadline blocks further actions. See [Browser action or IP check timed out](../troubleshooting/lifetime-and-state.md#browser-action-or-ip-check-timed-out).

## Result

- The suite prints paths to `report.json` and `report.md` in a private directory under `$TMPDIR`. Both reports identify the schema, environment, and network mode.
- In schema 2, `os` gives the platform and `osRelease` gives the release.
- When a runtime manifest exists, `browserBuild` includes `version`, `build`, `release`, and `executableSha256`.
- Unknown environment values use JSON `null`. The report keeps `profileSetup` and `networkMode`.
- Keep the raw snapshots and PNGs private and outside Git. The suite only saves raw evidence before a handoff.
- If the optional handoff screenshot fails, the report records a warning and the suite still requests a pause.
- Site results: `PASS`, `FAIL`, `INCONCLUSIVE`, `UNSUPPORTED`, `ERROR`. Loading pages, missing signals, and unfamiliar results cannot pass.
- At the site deadline, the result is `INCONCLUSIVE`. The reason starts with `Deadline 120 s reached.` and includes the last observation, or `No page observation.`
- Each check records an outcome of `auto`, `human-assisted`, or `incomplete`. Any nonpassing status or run error gives a nonzero exit code.
- The two reCAPTCHA demos report visible numeric scores. Scores have no threshold. The reports record token visibility as a boolean.
- Both reports record that the dedicated profile enables scripts for the read-only Pixelscan and Turnstile DOM checks.
- A complete scan has one card for each of Browser, Location, Proxy, Fingerprint, and Bot check.
- The headline ends in `consistent` or `inconsistent`. Each card shows a nonempty value after it stops loading.
- A failed Fingerprint card gives a `Masking detected` advisory. A failed Browser, Location, Proxy, or Bot check card gives a `FAIL` result.
- A complete scan passes if all cards other than Fingerprint pass.
- A failed or invalid DOM read gives an `INCONCLUSIVE` result.
- An unfinished Pixelscan scan reports the labels of clear, failed, and pending cards. The report omits card values.
- Turnstile passes when the [documented `cf-turnstile-response` field](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/#form-integration) holds a token. The report records only whether the widget issued a token.
