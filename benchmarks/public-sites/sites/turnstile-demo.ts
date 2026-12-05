import { pass, pending, site } from '#benchmarks/public-sites/site.ts';

export default site({
  id: 'turnstile-demo',
  name: 'Turnstile non-interactive demo',
  checks: 'Non-interactive challenge completion',
  url: 'https://peet.ws/turnstile-test/non-interactive.html',
  mode: 'poll',
  read: (): 'missing' | 'pending' | 'issued' => {
    const inputs = [
      ...document.querySelectorAll<HTMLInputElement>(
        'input[name="cf-turnstile-response"]',
      ),
    ];
    return !inputs.length
      ? 'missing'
      : inputs.some((input) => !!input.value.trim())
        ? 'issued'
        : 'pending';
  },
  verdict(state) {
    if (state === 'missing') {
      return pending('The page has no Turnstile response field.');
    }
    if (state !== 'pending' && state !== 'issued') {
      throw Error('MCP returned an invalid Turnstile DOM result.');
    }
    return state === 'issued'
      ? {
          ...pass('The Turnstile widget issued a response token.'),
          tokenIssued: true,
        }
      : {
          ...pending('The Turnstile widget has not issued a token.'),
          tokenIssued: false,
        };
  },
  examples: [
    ['issued', 'PASS', 'issued a response token'],
    ['pending', 'INCONCLUSIVE', 'has not issued a token'],
    ['missing', 'INCONCLUSIVE', 'no Turnstile response field'],
  ],
});
