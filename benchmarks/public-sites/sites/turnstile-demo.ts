import { type Assessment, assessment, type PublicSite } from '../verdicts.ts';

const NAME = 'Turnstile';

const TURNSTILE_DOM_READ = `(() => {
  const inputs = Array.from(document.querySelectorAll('input[name="cf-turnstile-response"]'));
  if (!inputs.length) return { state: 'missing' };
  return { state: inputs.some((input) => input.value.length > 0) ? 'issued' : 'pending' };
})()`;

function assessTurnstileToken({
  ok,
  result,
}: Record<string, unknown>): Assessment {
  if (
    ok !== true ||
    !result ||
    typeof result !== 'object' ||
    !('state' in result) ||
    (result.state !== 'missing' &&
      result.state !== 'pending' &&
      result.state !== 'issued')
  ) {
    throw Error('MCP returned an invalid Turnstile DOM result.');
  }
  if (result.state === 'missing') {
    return assessment(
      'INCONCLUSIVE',
      'The page has no Turnstile response field.',
    );
  }
  const issued = result.state === 'issued';
  return {
    ...assessment(
      issued ? 'PASS' : 'INCONCLUSIVE',
      issued
        ? 'The Turnstile widget issued a response token.'
        : 'The Turnstile widget has not issued a token.',
    ),
    tokenIssued: issued,
  };
}

export default {
  id: 'turnstile-demo',
  name: NAME + ' non-interactive demo',
  url: 'https://peet.ws/turnstile-test/non-interactive.html',
  domRead: {
    reportName: NAME,
    expression: TURNSTILE_DOM_READ,
    assess: assessTurnstileToken,
  },
  assess() {
    return assessment('INCONCLUSIVE', 'Waiting for the Turnstile DOM result.');
  },
} as const satisfies PublicSite;
