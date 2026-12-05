import type { Result } from '#benchmarks/agent/core.ts';
import type { Task } from '#benchmarks/agent/runners/contracts.ts';
// Evaluate fixture state before writing the report.
import {
  classifyOutcome,
  type RunOutcome,
} from '#benchmarks/shared/run-report.ts';

type Evaluation = {
  outcome: RunOutcome;
  reason: string | null;
  checks: Record<string, boolean>;
};
type Evidence = Pick<Result, 'environment' | 'metrics'> & {
  phases: Pick<Result['phases'][number], 'status'>[];
};

export function evaluate(
  task: Task,
  result: Evidence,
  state: Record<string, boolean>,
): Evaluation {
  switch (task.evaluation.type) {
    case 'fixture-state':
      return fixtureState(task, result, state);
  }
}

function fixtureState(
  task: Task,
  result: Evidence,
  state: Record<string, boolean>,
): Evaluation {
  const checks = Object.fromEntries(
    task.evaluation.checks.map((key) => [key, state[key] === true]),
  );
  const incomplete = (reason: string) => ({
    outcome: classifyOutcome(false),
    reason,
    checks,
  });
  const { capabilities } = result.environment;
  if (capabilities && task.requires.some((c) => !capabilities.includes(c))) {
    return incomplete('unsupported_capability');
  }
  const unfinished = result.phases.find(({ status }) => status !== 'completed');
  if (unfinished) {
    return incomplete(unfinished.status);
  }
  if (!Object.values(checks).every(Boolean)) {
    return incomplete('fixture_incomplete');
  }
  return {
    outcome: classifyOutcome(
      true,
      (result.metrics.humanInterventions ?? 0) > 0,
    ),
    reason: null,
    checks,
  };
}
