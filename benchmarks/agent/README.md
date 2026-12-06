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
See [Shared run reports](../../docs/development/testing.md#shared-run-reports) for report paths and permissions.

## Public-site diagnostics

```sh
bun run bench:agent --suite public-sites --list
lockf -k /tmp/stelz-browser.lock bun run bench:agent --suite public-sites
```

Each public batch reuses one fresh direct profile, browser, and startup tab. Each attempt has its own agent workspace and MCP connections.
Tasks use the site declarations from the [scripted public suite](../../docs/development/public-site-checks.md).

The prompt gives the agent the profile and tab IDs, controls, and wait conditions. The agent uses visible controls with scripts off and stops if an action fails.
Before each click or scroll, the recorder checks a fresh snapshot on the agent's connection.
The recorder blocks input if the snapshot is incomplete, unavailable, or shows an authentication prompt or a different page.
At EOF or stop, the recorder requests release on the agent's connection and checks the acknowledgement.
For scripted diagnostics, the runner confirms navigation, cleanup, and release before it grants script access.
A private connection reads the same tab within the remaining attempt time plus a short margin. The runner then revokes script access.
After an agent timeout, the phase keeps its `timeout` status. The reader can still return a verdict.
Both `PASS` and `FAIL` count as completed diagnostics. The batch summary records browser stop and workspace cleanup.

Public reports omit agent answers, tool arguments, screenshots, page content, error text, harness references, page identifiers, verification tokens, and control handles.
Agent runs leave their sessions in the local OpenCode session store. See the [publication rules](../../docs/benchmarks/methodology.md#publication).

### Neal’s I’m Not a Robot

```sh
lockf -k /tmp/stelz-browser.lock bun run bench:agent --suite public-sites --task neal-not-a-robot \
  --progress-log "$TMPDIR/neal-progress.log"
```

Use one repetition. `--timeout-seconds` limits setup. The agent has 180 seconds after navigation or a new highest level to reach a higher level.
The runner logs level changes and reports progress every 60 seconds without a change. `--progress-log` saves these rows to a private file.
The recorder withholds replies if the tab leaves the task origin. Press Ctrl-C to interrupt the run.
On main, `tab_click` accepts element targets only. Coordinate clicks are a separate change in progress.
After verified release, the runner reads the final level from the original tab, even after an interruption. An unread level makes the result incomplete.
