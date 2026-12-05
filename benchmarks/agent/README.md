# Agent benchmark

See the [testing guide](../../docs/development/testing.md#agent-benchmark) for commands and outcome rules.

## Tasks and adapters

Store each task at `tasks/<suite>/<id>.json`. Set either `fixture` or `startUrl`.
Set `instruction`. Add `postRestartInstruction` when the task needs a second phase after a browser restart.
Use the placeholders in the [task schema](schema/task.schema.json).
The local fixture reads expected values from the task. See the [adapter contracts](runners/contracts.ts).

## Recordings

For local tasks, the recorder forwards MCP bytes unchanged. It records one step per completed tool call with a redacted name and arguments.
For local tasks, the adapter can capture a screenshot after agent cleanup. It checks control release before and after capture.
The result links the PNG to the last recorded step for that tab.

## Results

The [result schema](schema/result.schema.json) uses selected [Online-Mind2Web v2 fields](https://github.com/OSU-NLP-Group/Online-Mind2Web/tree/main/data/schema_v2).
See the [testing guide](../../docs/development/testing.md#shared-run-reports) for report paths and permissions.

## Public-site diagnostics

```sh
bun run bench:agent --suite public-sites --list
lockf -k /tmp/stelz-browser.lock bun run bench:agent --suite public-sites
```

Each public batch starts one fresh direct profile and reuses its browser and startup tab.
Each attempt has its own agent workspace and MCP connections.
The default batch uses the site declarations from the [scripted public suite](../../docs/development/public-site-checks.md).

The prompt gives the agent the profile and tab IDs, the page controls, and the declared wait conditions.
The agent uses visible controls with scripts off. It stops if an action fails.
Before each click or scroll, the recorder checks a fresh snapshot on the agent's connection.
The recorder blocks input if the snapshot is incomplete, unavailable, or shows a human authentication prompt.
The recorder also blocks input if the snapshot shows a different page.
At EOF or stop, the recorder requests release on the agent's connection and checks the acknowledgement.
The runner confirms navigation, agent cleanup, recorder cleanup, and control release before it enables scripts.
A private connection reads the same tab in the same browser. The reader uses the remaining attempt time plus a short margin.
If the agent times out, the phase keeps its `timeout` status. The reader can still return a verdict.
The runner revokes script access after each read. The batch summary records the browser stop and suite workspace cleanup.

The [`publicSite` schema property](schema/result.schema.json) describes the verdict and optional evidence.
Both `PASS` and `FAIL` count as completed diagnostics.

### Open public tasks

Select each task explicitly. Use one repetition and a fresh benchmark profile.

```sh
bun run bench:agent --suite public-sites --list
lockf -k /tmp/stelz-browser.lock bun run bench:agent --suite public-sites --task friendly-captcha
lockf -k /tmp/stelz-browser.lock bun run bench:agent --suite public-sites --task neal-not-a-robot \
  --progress-log "$TMPDIR/neal-progress.log"
```

Friendly reports the five comparison rows and the number solved. Each row adds the count of agent actions observed on that demo.
The count excludes actions when the active demo changes or cannot be identified.
The evaluator checks for real providers before agent work and after verified release.
Either positive check gives **INVALID** with the reason `real provider widget present`.
These checks can miss a widget that appears only during agent work. The agent must skip real challenges and try each simulation once.
The recorder checks the task origin around actions and withholds replies when it detects a departure. A brief departure between checks can go undetected.

Neal uses `--timeout-seconds` for setup. The agent phase ends when the agent stops, after 180 seconds without a higher level, or on Ctrl-C.
Neal logs progress on level changes and at 60-second intervals during a stall. Use `--progress-log` to append rows to a private file.
The runner checks control release and reads the final level from the original tab, including after an interrupt.
An unreadable final level leaves the result incomplete. The runner stops the browser after the batch.

Public reports omit agent answers, tool arguments, screenshots, page content, error text, harness references, page identifiers, verification tokens, and control handles.
Agent runs leave their sessions in the local OpenCode session store.
See the [publication rules](../../docs/benchmarks/methodology.md#publication).
