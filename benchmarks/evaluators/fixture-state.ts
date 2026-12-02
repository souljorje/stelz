// Evaluate the task against the recorded result.
import {
  classifyOutcome,
  type RunOutcome,
} from '../../tests/helpers/run-report.ts';
import type { Result } from '../core.ts';
import type { Task } from '../runners/contracts.ts';

type Evaluation = {
  outcome: RunOutcome;
  reason: string | null;
  checks: Record<string, boolean>;
};
export function evaluate(task: Task, result: Result): Evaluation {
  switch (task.evaluation.type) {
    case 'fixture-state':
      return fixtureState(task, result);
  }
}

function fixtureState(task: Task, result: Result): Evaluation {
  const checks = Object.fromEntries(
    task.evaluation.checks.map((key) => [
      key,
      result.fixtureState?.[key] === true,
    ]),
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
