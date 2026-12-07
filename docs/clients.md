---
title: "Connect your agent"
description: "Register Codex, Claude Code, Pi, or Hermes with Stelz, install the browser skill, check the connection, and hand a profile between agents."
tags: [agent, mcp, skill]
sources:
  - "https://learn.chatgpt.com/docs/extend/mcp?surface=cli"
  - "https://learn.chatgpt.com/docs/build-skills"
  - "https://code.claude.com/docs/en/mcp"
  - "https://code.claude.com/docs/en/skills"
  - "https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md"
  - "https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/compaction.md"
  - "https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/models.md"
  - "https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp"
  - "https://hermes-agent.nousresearch.com/docs/user-guide/features/skills"
created: 2026-11-02T15:09:08Z
modified: 2026-12-07T00:00:00Z
---

# Connect your agent

Register `stelz mcp` once per client. See [Shared MCP tools](mcp.md).

## Before registration

- Use the UI's service directory. See [Service directory and precedence](configuration/environment.md#service-directory-and-precedence).
- Client tool timeout: at least 240 seconds, so a long `tab_type` call can finish. A client timeout does not cancel the service operation. See [Typing](configuration/typing.md).

Shell variables for the steps below:

```sh
export STELZ_HOME="${STELZ_HOME:-$HOME/.local/share/stelz}"
STELZ_CLI="$(command -v stelz)"
STELZ_SKILL="https://raw.githubusercontent.com/souljorje/stelz/main/skills/stelz-browser/SKILL.md"
```

- Tool selection: `stelz mcp` lists the `core` tools. Add `--tools full` or `--tools core,tab_forward` to the command arguments to list more. See [Tool groups](mcp.md#tool-groups).
- Scripts tools: `tab_evaluate` and `tab_init_script` appear only with `full` or by name, and only when a profile allows scripts. See [Scripts](mcp.md#scripts).
- A permission list in your client names each tool, for example `mcp__stelz__tab_click`. After an update from an earlier version, replace the `camofox_*` names with the `tab_*` names.
- The MCP process needs Bun and Node.js on PATH, even when a desktop application starts your agent. The examples pass the current PATH.
- Custom Camoufox executable: see [Browser executable](configuration/environment.md#browser-executable).
- The skill is one file. Install it only when its destination is absent. Preserve an existing file.

## Codex

1. Register. Merge [the TOML example](../examples/codex.toml) into the project's `.codex/config.toml` as the `stelz` entry.
   - Set its command, `STELZ_HOME`, and PATH to the values above.
   - Set `tool_timeout_sec` to the client timeout above.
   - Preserve other entries.
   - Inspect the registration:

   ```sh
   codex mcp get stelz --json
   ```

2. Install the skill at project scope:

   ```sh
   mkdir -p .agents/skills/stelz-browser
   curl -fsSL "$STELZ_SKILL" -o .agents/skills/stelz-browser/SKILL.md
   ```

3. Start a new session if the current one lacks the tools. Codex loads a project's configuration only after you trust the project.
4. [Verify the connection](#verify-the-connection).

## Claude Code

1. Register. Inspect `claude mcp get stelz`. Absent project entry:

   ```sh
   claude mcp add --env "STELZ_HOME=$STELZ_HOME" --env "PATH=$PATH" --transport stdio --scope project stelz -- "$STELZ_CLI" mcp
   ```

   Equivalent server fields: [JSON example](../examples/claude.json).

2. Install the skill:

   ```sh
   mkdir -p .claude/skills/stelz-browser
   curl -fsSL "$STELZ_SKILL" -o .claude/skills/stelz-browser/SKILL.md
   ```

3. Check `/mcp` in the target session. Reconnect or start a new session if needed.
4. [Verify the connection](#verify-the-connection).

## Pi

1. Register Stelz with Pi 1.8.0:

   ```sh
   pi mcp add stelz --exposure direct --env "STELZ_HOME=$STELZ_HOME" --env "PATH=$PATH" -- "$STELZ_CLI" mcp
   pi mcp list
   ```

   Check that the `stelz` entry shows `connected` and `direct`. Direct calls send screenshot image blocks to vision models. Printing a result in codemode serializes the image as text. See [Pi tool exposure](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md#control-tool-exposure).

2. Install the browser skill in `.pi/skills/stelz-browser/SKILL.md` if the file is absent:

   ```sh
   mkdir -p .pi/skills/stelz-browser
   curl -fsSL "$STELZ_SKILL" -o .pi/skills/stelz-browser/SKILL.md
   ```

3. Run `/reload` in an open Pi session. [Check the connection](#verify-the-connection).

### Qwen4 with a 32,768-token window

The following settings let Pi compact early and retain fewer screenshots with local MLX-Serve. The test used `--thinking off`.

- In `~/.pi/agent/settings.json`, set `compaction.modelOverrides["mlx/mlx-community/Qwen4-35B-A3B-oQ4e-mtp"]` to `{"reserveTokens": 20480, "keepRecentTokens": 5000}`. See [Pi compaction](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/compaction.md#per-model-overrides).
- In `~/.pi/agent/models.json`, set the Qwen4 model's `contextWindow` to `32768` and `maxTokens` to `4096` under provider `mlx`. Include `"image"` in `input`. See [Pi model configuration](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/models.md).

## Hermes

1. Register. The operator merges [the YAML example](../examples/hermes.yaml) into the active Hermes profile's configuration, normally `~/.hermes/config.yaml`.
   - Give the entry to the operator.
   - Replace its command, service directory, and PATH with your values.
   - Set `timeout` to the client timeout above.
   - Reuse `stelz` only when its command, arguments, home, and environment match.
2. Install the skill in the active Hermes profile's skill directory, normally:

   ```sh
   mkdir -p "$HOME/.hermes/skills/stelz-browser"
   curl -fsSL "$STELZ_SKILL" -o "$HOME/.hermes/skills/stelz-browser/SKILL.md"
   ```

3. After a configuration change, use `/reload-mcp` or start a new session.
4. [Verify the connection](#verify-the-connection).

## Verify the connection

Use the agent session that owns the new connection. In another terminal, download and serve the local demonstration page:

```sh
STELZ_FIXTURE="${TMPDIR:-/tmp}/stelz-onboarding-fixture.html"
curl -fsSL "https://raw.githubusercontent.com/souljorje/stelz/main/examples/onboarding-fixture.html" -o "$STELZ_FIXTURE"
STELZ_FIXTURE="$STELZ_FIXTURE" bun -e '
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: () => new Response(Bun.file(process.env.STELZ_FIXTURE))
});
console.log(server.url.href);
'
```

Copy the printed loopback URL. Ask your agent:

> Use the shared Stelz tools. List profiles and select `work`. Create it if missing and start it if stopped.
> Check its status and acquire control. Keep the returned handle with profile ID `work`.
> Pass both fields to every control and browser call. Open this local URL: PASTE_URL.
> Read a fresh accessibility snapshot. Click **Verify Stelz** by its role and name.
> Read the diff that the click returns. Check for **Stelz verified** and an increased persistent check count.
> Release control and leave the browser open. Acquire again with a fresh handle.
> Check the same page and result, then release again.

- The agent must use its actual `profile_*` and `tab_*` tools. See the [browser skill](../skills/stelz-browser/SKILL.md#do-a-browser-task).
- Do not substitute a separate SDK script.
- Success: the browser is **Ready**, has no controller, and keeps the demonstration page open.
- Stop the demonstration server with Ctrl-C. The browser stays open.
- Failures: [Troubleshooting](troubleshooting/index.md).

## Multiple profiles and handoff

- `profile_list({})` finds profiles created after registration.
- Create and start `research` with `profile_create({profileId: "research"})` and `profile_start({profileId: "research"})`, the CLI, or the UI.
- One connection can acquire `work` and `research`.

Handoff:

1. The first agent releases `work`. See the [browser skill](../skills/stelz-browser/SKILL.md#do-a-browser-task).
2. The second agent acquires `work` through its own shared connection and receives a new handle.

Keep the browser running.
