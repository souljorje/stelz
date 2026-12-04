# Agent benchmark

See the [testing guide](../../docs/development/testing.md#agent-benchmark) for commands and outcome rules.

## Tasks and adapters

Store each task at `tasks/<suite>/<id>.json`. Set either `fixture` or `startUrl`.
Set `instruction`. Add `postRestartInstruction` when the task needs a second phase after a browser restart.
Use the placeholders in the [task schema](schema/task.schema.json).
The local fixture reads expected values from the task. See the [adapter contracts](runners/contracts.ts).

## Recordings

The recorder forwards MCP bytes unchanged. It records one step per completed tool call with a redacted name and arguments.
Observation size counts UTF-8 bytes in decoded text blocks. The recorder counts image blocks separately.

After agent cleanup, the browser adapter can capture a phase-end screenshot on a separate connection.
It checks control release before and after capture.
The result links the PNG to the last recorded step for that tab before browser restart or stop.

## Results

The runner writes a summary and one report pair per attempt in a private directory in `$TMPDIR`.
Each attempt directory holds `result.json`, `result.md`, and any PNGs in `trajectory/`.
These files use mode `0600`. See the [result schema](schema/result.schema.json).

The result uses selected [Online-Mind2Web v2 fields](https://github.com/OSU-NLP-Group/Online-Mind2Web/tree/main/data/schema_v2) for the task, final answer, action history, and screenshot links.
