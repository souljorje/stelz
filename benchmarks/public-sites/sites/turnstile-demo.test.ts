import { expect, test } from 'bun:test';
import { Script } from 'node:vm';

import turnstileDemo from './turnstile-demo.ts';

test('Turnstile reads the response fields and reports only token issuance', () => {
  const expression = new Script(turnstileDemo.domRead.expression);
  const token = 'synthetic-turnstile-token';
  const read = (values: string[], state: 'missing' | 'pending' | 'issued') => {
    const result: unknown = expression.runInNewContext({
      document: {
        querySelectorAll(selector: string) {
          expect(selector).toBe('input[name="cf-turnstile-response"]');
          return values.map((value) => ({ value }));
        },
      },
    });
    expect(result).toEqual({ state });
    return turnstileDemo.domRead.assess({ ok: true, result });
  };
  expect(read(['', token], 'issued')).toEqual({
    verdict: 'PASS',
    tokenIssued: true,
    reason: 'The Turnstile widget issued a response token.',
    details: {},
  });
  expect(read([''], 'pending')).toMatchObject({
    verdict: 'INCONCLUSIVE',
    tokenIssued: false,
    reason: 'The Turnstile widget has not issued a token.',
  });
  expect(read([], 'missing')).toEqual({
    verdict: 'INCONCLUSIVE',
    reason: 'The page has no Turnstile response field.',
    details: {},
  });
  expect(() =>
    turnstileDemo.domRead.assess({ ok: true, result: { state: token } }),
  ).toThrow('MCP returned an invalid Turnstile DOM result.');
});
