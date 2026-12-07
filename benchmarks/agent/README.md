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
Tasks use the site declarations from the [scripted public suite](../../docs/development/public-site-checks.md).

The prompt gives the agent the profile and tab IDs, the page controls, and the declared wait conditions.
Captcha tasks declare only the solve goal. The agent applies the Stelz tool contract: screenshot points, one-round grids, and fresh observations. The scope caps actions instead of matching declared steps.
The agent uses visible controls with scripts off. It stops if an action fails.
Before each click or scroll, the recorder checks a fresh snapshot on the agent's connection.
The recorder blocks input if the snapshot is incomplete or unavailable.
It blocks a human authentication prompt only when the profile's `humanHandoff` setting is on. The default is off.
The recorder also blocks input if the snapshot shows a different page.
At EOF or stop, the recorder requests release on the agent's connection and checks the acknowledgement.
The runner confirms navigation, agent cleanup, recorder cleanup, and control release before it enables scripts.
A private connection reads the same tab in the same browser. The reader uses the remaining attempt time plus a short margin.
If the agent times out, the phase keeps its `timeout` status. The reader can still return a verdict.
The runner revokes script access after each read. The batch summary records the browser stop and suite workspace cleanup.

The [`publicSite` schema property](schema/result.schema.json#L116) describes the verdict and optional evidence.
Both `PASS` and `FAIL` count as completed diagnostics.

Public reports omit agent answers, tool arguments, screenshots, page content, error text, harness references, page identifiers, tokens, and control handles.
The harness retention policy applies to its session history. See the [publication rules](../../docs/benchmarks/methodology.md#publication).
