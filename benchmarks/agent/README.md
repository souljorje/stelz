# Agent benchmark

See the [testing guide](../../docs/development/testing.md#agent-benchmark) for commands and outcomes.

## Tasks and adapters

An [experiment preset](../experiments.ts) sets the task source, driver, stack, provider, model, effort, and repetitions.
Each [local task](tasks/local/index.ts) contains its instructions and loopback fixture. Set `postRestartInstruction` for a second phase after restart. See the [adapter contracts](runners/contracts.ts).

| Provider      | Setup                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `opencode`    | OpenCode 2 and an active OpenCode login. The runner creates a private config directory for each phase.                            |
| `claude-code` | Claude Code and an active subscription login. The runner selects a strict MCP configuration and disables user settings.           |
| `codex`       | Codex on PATH. Create the dedicated home and login link below. The runner uses a fresh home for each phase's user configuration.  |
| `pi`          | Pi and the local MLX model server at `http://127.0.0.1:11234/v1`. The runner creates a private Pi agent directory for each phase. |

The legacy `bb-opencode` provider remains selectable for comparison with older results. It uses the user's BB and OpenCode settings.

For Codex, run these commands once. The link lets Codex use your existing login.

```sh
mkdir -p -m 700 ~/.local/share/stelz-benchmarks
mkdir -p -m 700 ~/.local/share/stelz-benchmarks/codex-home
ln -s ~/.codex/auth.json ~/.local/share/stelz-benchmarks/codex-home/auth.json
```

## Public diagnostics and Neal

Sites with an `intent` also run as agent tasks. See the [scripted site declarations](../../docs/development/public-site-checks.md).
The agent uses visible controls with scripts off. The recorder checks the page and limits tool calls.
Each public batch reuses one fresh direct browser. The runner resets the shared tab between attempts.
After agent cleanup and control release, a private connection reads the verdict.
Both `PASS` and `FAIL` are completed diagnostics.

```sh
bun run bench:agent --suite public-sites --list
lockf -k /tmp/stelz-browser.lock bun run bench:agent --suite public-sites
lockf -k /tmp/stelz-browser.lock bun run bench:agent --suite open-public
```

The [Neal task](tasks/neal.ts) records game levels and stops after 180 seconds without a new highest level.
A private snapshot measures the final level after agent cleanup. The first stop reason stays in the report.

## Recordings

The recorder forwards local MCP traffic and records redacted action metadata.
The result links each local screenshot to its recorded tab action. The [result schema](schema/result.schema.json) uses selected [Online-Mind2Web v2 fields](https://github.com/OSU-NLP-Group/Online-Mind2Web/tree/main/data/schema_v2).
Keep the raw harness stream private. See [run reports](../../docs/development/testing.md#shared-run-reports) and [publication rules](../../docs/benchmarks/methodology.md#publication).
