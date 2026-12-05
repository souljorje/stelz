# Behaviour probe

The probe measures seven input tasks on a loopback page. Each mode uses a disposable direct Stelz profile with scripts off.
The probe does not measure covered windows because it could not establish occlusion without app control.

Use Node 26 on PATH and the project's Bun version. Use the same private output directory for all modes.

```sh
lockf -k /tmp/stelz-browser.lock bun run bench:behaviour --mode scripted --out-dir /absolute/path/to/results
lockf -k /tmp/stelz-browser.lock bun run bench:behaviour --mode agent --out-dir /absolute/path/to/results
lockf -k /tmp/stelz-browser.lock bun run bench:behaviour --mode human --out-dir /absolute/path/to/results
```

- Scripted uses a fresh page for each pass. It uses default, keyboard, balanced, and instant typing.
- Agent uses BB OpenCode with `opencode-go/deepseek-v4.1-flash`, low effort, and 300 seconds. It omits the typing mode.
- Human pauses MCP control. Follow the steps in the probe window and type both texts by hand. Wait for **Probe complete**. The runner waits up to 15 minutes.

Each run writes its mode JSON and updates `report.md`. The default output directory is private and under `$TMPDIR`.
Each task starts at readiness or the prior task's completion. The click table includes the first page input, even if the recorder excludes it from the click approach. Task duration starts at the first attributed input. Action gaps include observation and decision time.
Click approach uses the last series of moves before the press. A gap over 250 ms breaks the series. Path and duration include the press. Straightness divides direct distance by path length.
Text and scroll checks wait for input to settle for 250 ms. Text timing ends at the final matching input or key release. Key holds pair down and up within a task.
Wheel deltas use native units. Scroll deltas use signed CSS pixels. Drag measures the held path through release and groups segment speeds by elapsed thirds.

The JSON gives counts, trust, and lifecycle timing from navigation. The fixture hash covers the markup, styles, and page bundle. See [Upstream input settings](upstream.md).
