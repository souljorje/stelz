---
title: "Benchmark methodology"
description: "How Stelz measures agent tasks, runtime performance, and public-site verdicts."
tags: [development, testing, benchmarks]
created: 2026-11-30T18:00:00Z
modified: 2026-12-04T14:12:42Z
---

# Benchmark methodology

## Experiments

An [experiment preset](../../benchmarks/experiments.ts) sets the tasks, stack, provider, model, effort, and repetitions.
Compare one setting at a time on the same host.

## Suites

- **Agent tasks.** An agent uses Stelz MCP to complete [local tasks](../../benchmarks/agent/README.md#tasks-and-adapters) on loopback fixtures. The runner measures completion, elapsed time, tool calls, and token use. It skips a task if the stack lacks a required capability. See [agent benchmark commands and metrics](../development/testing.md#agent-benchmark).
- **Runtime.** The runner measures cold Start on a new profile and warm Start after Stop on the same profile. Start time now includes launching the `stelz start` CLI, so it is not comparable with results from before this change. It also measures acquisition, action times, Ready counts, CPU, and summed resident memory (RSS) across load tiers. See [runtime commands and sampling rules](../development/testing.md#local-runtime-benchmark).
- **Public sites.** The script driver reads public-site verdicts and scores. Sites with an intent also run through the agent driver. See the [registered sites](../../benchmarks/public-sites/sites/index.ts) and [public check commands and verdicts](../development/public-site-checks.md).
- For a PR that affects benchmark results, rerun only the affected suite. Include the table from `bun run bench:compare` in the PR.
- `bun run bench:compare [base-ref] [head-ref]` compares committed results. The default refs are `origin/main` and `HEAD`.

## Outcomes

- `auto` means the runner completed the procedure without recorded human input.
- `human-assisted` means the runner completed the procedure after recorded human input.
- `incomplete` means the runner stopped early or missed the completion criteria.

For public sites, the outcome describes execution. The [site verdict](../development/public-site-checks.md#results) describes what the runner observed.

## Environment

Use fresh native profiles in direct mode for comparisons. The public evaluator enables scripts only for a private DOM read.
See the [public test home and proxy rules](../development/public-site-checks.md#test-home) and [private report paths](../development/testing.md#shared-run-reports).

## Publication

Publish only aggregate measurements and approved metadata and labels. Exclude IPs, locations, visitor IDs, tokens, and raw evidence.

## Regenerate

Set the variables to the private schema-2 report paths. Keep the attempt files at `<task>-<n>/result.json` beside the agent summary.
Run this command from the repository root.

```sh
bun --no-env-file benchmarks/shared/summary.ts "$AGENT_SUMMARY" "$RUNTIME_REPORT" "$PUBLIC_REPORT"
```

Pass a fourth path to include a public agent summary. The generator updates the README and [results JSON](results.json).
The published agent measurements used OpenCode with personal configuration. A clean publication run should use the isolated direct runner.
