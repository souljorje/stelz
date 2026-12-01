# Agent benchmark

The benchmark uses task files, reusable adapters, and evaluators that read the task and result.
See [Agent benchmark](../../docs/development/testing.md#agent-benchmark) for commands, prerequisites, and outcome rules.

## Layout

| Path                          | Contents                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `tasks/<suite>/<id>.json`     | One task per file, with the task ID as its file name                             |
| `schema/`                     | JSON Schemas for the task and result                                             |
| `fixtures/local.ts`           | One loopback fixture per local task. It reads its expected values from the task. |
| `evaluators/fixture-state.ts` | The `Evaluator` type and the fixture-state evaluator                             |
| `recorder/mcp-proxy.ts`       | A transparent MCP stdio proxy that writes the trajectory                         |
| `runners/`                    | Shared contracts, the BB and OpenCode agent adapter, and the Stelz stack adapter |
| `core.ts`                     | Task execution, evaluation, and reports                                          |
| `run.ts`                      | The CLI and the adapter map                                                      |

## Adapter contracts

See `runners/contracts.ts`.

- `AgentAdapter.run()` gets one phase instruction and an `McpConfig`. It returns the status and final answer, with optional usage, interventions, ranking exclusions, and issues. It closes its session and reports `cleanedUp`.
- `BrowserStack.prepare()` reports capabilities and environment details before a browser starts. Set `BrowserStack.environment` if the stack has fields to report when preparation fails. Use `null` for unknown values. `start()` supplies the server name, command, and instructions. `restart()` returns lifecycle evidence. `stop()` throws if it cannot verify the stop.
- `BrowserStack.capturePhaseScreenshot()` is optional. The core calls it after a completed phase with recorded calls and verified agent cleanup. The stack selects the last tab from the recorded tab actions and returns a PNG and the final step index for that tab. Return `null` when capture is unavailable or no tab is present.

The core wraps `McpConfig.command` with the recorder. The recorder forwards client and server bytes unchanged. It writes one `TrajectoryStep` per completed tool call with a redacted tool name and arguments.

The stack uses a separate connection to capture the page after the phase ends and before browser restart or stop. It verifies control release before and after capture. The report links the PNG to the selected step. The PNG shows the page at phase end and stays outside the agent session.

A signal during output, capture, or cleanup marks the phase interrupted. The rankings exclude interrupted attempts.

## Add a task, an agent, or a stack

- Add a task at `tasks/<suite>/<id>.json`. Set `fixture` or `startUrl` and list the required capabilities in `requires`. Use `{{url}}`, `{{workspace}}`, `{{files.<key>}}`, and `{{params.<key>}}` in instructions. For a new evaluation type, update the task schema and register an evaluator in `core.ts`.
- Implement `AgentAdapter` in `runners/` and add it to `adapters.agents` in `run.ts`.
- Implement `StackFactory` in `runners/` and add it to `adapters.stacks` in `run.ts`.

## Result

Each attempt writes `result.json`, `result.md`, and available screenshots in `<task_id>-<n>/`. The batch writes `summary.json` and `summary.md`.
The result adapts the [Online-Mind2Web v2 submission format](https://github.com/OSU-NLP-Group/Online-Mind2Web/tree/main/data/schema_v2). Unknown values use `null`.

| Field                                    | Online-Mind2Web      | Contents                                                                                                                   |
| ---------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`, `repetition`            | `schema_version`, —  | Local schema version `2` and attempt number                                                                                |
| `task_id`                                | `task_id`            | Task ID                                                                                                                    |
| `task`                                   | `task`               | Rendered phase instructions, separated by a blank line, without adapter text                                               |
| `agent_final_answer`                     | `agent_final_answer` | Final answer of the last phase                                                                                             |
| `action_history`                         | `action_history`     | Recorded tool calls: `step`, `phase`, `tool`, `arguments`, `action_status`, `durationMs`, `observationBytes`, `screenshot` |
| `step`, `action_status`, `screenshot`    | Same names           | Global step index, tool status, and image file name in `trajectory/`                                                       |
| `outcome`, `reason`, `evaluation`        | judge output         | Evaluator result                                                                                                           |
| `runner`, `environment`                  | —                    | Agent, harness, provider, model, effort, stack, and versions                                                               |
| `timing`, `usage`, `metrics`             | —                    | Time, tokens, cost, tool calls, response bytes, interventions                                                              |
| `phases`, `lifecycle`, `fixtureState`    | —                    | Phase status, lifecycle evidence, fixture state                                                                            |
| `rankingExclusions`, `issues`, `cleanup` | —                    | Evidence and cleanup problems                                                                                              |
