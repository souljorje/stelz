# Behaviour probe

The probe measures seven tasks on one loopback page. Each mode uses a fresh direct Stelz profile with scripts off.

## Run

Use Node 26 on PATH and the project's Bun version. Use the same absolute output directory for all modes.

```sh
lockf -k /tmp/stelz-browser.lock bun run bench:behaviour --mode scripted --out-dir /absolute/path/to/results
lockf -k /tmp/stelz-browser.lock bun run bench:behaviour --mode agent --out-dir /absolute/path/to/results
lockf -k /tmp/stelz-browser.lock bun run bench:behaviour --mode human --out-dir /absolute/path/to/results
```

- **Scripted** uses a fresh page for default, keyboard, balanced, and instant typing. It measures window cadence after the input trials.
- **Agent** uses BB OpenCode with `opencode-go/deepseek-v4.1-flash`, low effort, and a 300-second budget. It omits typing mode.
- **Human** pauses MCP control after navigation. The operator has 15 minutes to complete the tasks in the visible probe window.

With no output directory, the command creates a private directory in `$TMPDIR`. Each run updates its own JSON and regenerates `report.md`. The shared agent harness keeps its records in a separate private temp directory. The probe JSON contains its outcome, runner metadata, and fixture aggregates.

## Record a human trial

1. Run the human command with the same output directory. Wait for the terminal to say the probe window is ready.
2. Open the window titled **Stelz behaviour probe**. Click **Probe button**.
3. Type the displayed short text by hand. Wait for the next step.
4. Type the displayed long text by hand. Wait for the next step.
5. Choose **Birch** in the **Tree** menu. Press Escape when the page asks.
6. Scroll to the green marker at the bottom. Wait for the drag task.
7. Drag the blue handle into the dashed box. Release the pointer there.
8. Wait for **Probe complete**. The runner records the receipt and closes the disposable browser.

## Read the metrics

The first task starts at page readiness. Each subsequent task starts after the prior completion receipt. The scripted driver checks that the next step is visible before it acts. The fixture hash covers the HTML, CSS, and browser bundle.

Each task reports the time from load to its first attributed input (`loadToFirstInput`). Task duration starts at that input. An action gap starts at the prior task's completion and includes observation and decision time.

The click table also shows the time from load to the first page input (`loadToFirstPageInput`). Capture listeners record its timestamp even if the page excludes the event from the task.

- Click approach covers the final series of moves before the target press. A gap over 250 ms breaks the series. The move count excludes the press. Path and duration extend from the first move to the press.
- Average approach speed divides path length by duration in seconds. Straightness divides the direct distance to the press by the path length. If a denominator is zero or unavailable, the measure is null.
- The click check requires a trusted pointer press, release, and click on the button. Offset measures distance from the button center.
- Text checks wait for the exact value to settle for 250 ms. The duration ends at the final matching input or key release. Key holds pair down and up within a task. The human check also requires trusted keyboard input.
- The selection check requires the target option and a change event. Human mode requires a trusted change. The key check requires a trusted Escape press and release.
- Scroll settles after 250 ms without a wheel or scroll event at the marker. Wheel deltas retain their native units. Scroll deltas measure actual signed CSS pixels.
- Drag measures the held path to release. Segment speeds use the observed move intervals. The profile bins those segments by elapsed thirds of the gesture.
- The report shows trusted event counts. Page lifecycle timestamps are relative to navigation and end at the last receipt. A zero count can coexist with unavailable timing.

The long text contains 221 ASCII characters. The typing plan needs at least 10.608 seconds before protocol overhead. Its upper estimate stays well within the keyboard limit.

Window samples target three seconds per condition with a 50 ms interval timer. The same probe page stays open through foreground, covered, and foreground return. A trusted button click opens an opaque popup in the same profile. The probe uses `tab_scroll` to request foreground and `tab_close` to remove the popup.

The JSON gives focus, visibility, and reported bounds at each endpoint. Coverage requires a distinct native popup and stable focus in the popup alone. Its opaque content must cover the full probe viewport at both endpoints. Page values provide indirect evidence of native geometry and stacking. If the evidence is inconclusive, use the rates as observations for that run only.

Camoufox's pinned regression test documents `forceAppWindowActive` for occluded windows on X11. The macOS probe measures its own conditions. [Camoufox X11 test](https://github.com/daijro/camoufox/blob/v158.0.1-beta.41/browser/tests/playwright/patches/occluded-window-active.py)

See [Upstream input settings](upstream.md) for the checked versions and call sites.
