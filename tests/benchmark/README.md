# Agent benchmark

See the [testing guide](../../docs/development/testing.md#agent-benchmark) for commands and outcome rules.

## Tasks and adapters

Store each task at `tasks/<suite>/<id>.json`. Set `fixture` or `startUrl`.
Use `{{url}}`, `{{workspace}}`, `{{files.<key>}}`, and `{{params.<key>}}` in instructions.
The local fixture reads its expected values from the task.
The runner selects a fixture factory for the suite in `run.ts`.

See the [contracts](runners/contracts.ts) for fixtures and adapters.
Stack preparation returns capabilities. The runner copies stack metadata from `environment` after preparation.

## Recordings

The recorder forwards MCP bytes unchanged. It records one step per completed tool call with a redacted name and arguments.

After a completed phase with recorded calls and verified agent cleanup, the stack can capture a screenshot.
The stack uses a separate connection before browser restart or stop. It verifies control release before and after capture.
The PNG shows the tab at phase end and stays outside the agent session.
The report links it to the last recorded step for that tab.
Interrupted attempts stay out of the rankings.

## Results

The runner writes reports to a private directory in `$TMPDIR`. It writes `summary.json` and `summary.md` there.
Each `<task_id>-<n>/` contains `result.json`, `result.md`, and available PNGs in `trajectory/`.
The files use mode `0600`. Unknown values use `null`. See the [result schema](schema/result.schema.json).

The result maps these fields to the [Online-Mind2Web v2 submission format](https://github.com/OSU-NLP-Group/Online-Mind2Web/tree/main/data/schema_v2).

| Local fields                                              | Online-Mind2Web fields |
| --------------------------------------------------------- | ---------------------- |
| `schemaVersion`                                           | `schema_version`       |
| `task_id`, `task`, `agent_final_answer`, `action_history` | Same names             |
| `action_history[].step`, `action_status`, `screenshot`    | Same names             |
| `outcome`, `reason`, `evaluation`                         | Judge output           |

The `task` field joins only the rendered phase instructions with a blank line. The final answer comes from the last phase.
Each step has a global index. Each screenshot name refers to a PNG in `trajectory/`.
