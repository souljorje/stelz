// Evaluators read only the task and the attempt result.
import { classifyOutcome, type RunOutcome } from '../../helpers/run-report.ts';
import type { Result } from '../core.ts';
import type { Task } from '../runners/contracts.ts';

export type Evaluation = {
  outcome: RunOutcome;
  reason: string | null;
  checks: Record<string, boolean>;
};
export type Evaluator = (
  task: Task,
  result: Result,
) => Evaluation | Promise<Evaluation>;

export const fixtureState: Evaluator = (task, result) => {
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
};
