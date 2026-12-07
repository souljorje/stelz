import { expect, test } from 'bun:test';

import { evaluate } from '#benchmarks/agent/evaluators/fixture-state.ts';
import { localTasks } from '#benchmarks/agent/tasks/local/index.ts';

test.each([
  [false, 0, 'incomplete', 'fixture_incomplete'],
  [true, 1, 'human-assisted', null],
] as const)(
  'fixture evaluator checks state %s with %i interventions',
  (matched, interventions, outcome, reason) => {
    const verdict = evaluate(
      localTasks.find(({ id }) => id === 'shortcut')!,
      {
        environment: { capabilities: ['key-combination'] },
        phases: [{ status: 'completed' }],
        metrics: {
          humanInterventions: interventions,
          observationBytes: 0,
          observationImages: 0,
        },
      },
      { visited: true, shortcutMatched: matched },
    );
    expect(verdict).toEqual({
      outcome,
      reason,
      checks: { visited: true, shortcutMatched: matched },
    });
  },
);
