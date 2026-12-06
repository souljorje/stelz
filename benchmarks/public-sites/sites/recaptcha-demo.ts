import { pass, pending, site } from '#benchmarks/public-sites/site.ts';

export default site({
  id: 'recaptcha-demo',
  name: 'reCAPTCHA v3 score demo',
  checks: 'reCAPTCHA v3 score',
  url: 'https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php',
  steps: [{ waitFor: { text: 'Received response from our backend:' } }],
  mode: 'once',
  read: (): { score: number | null; tokenIssued: boolean } => {
    const response = document.querySelector<HTMLElement>(
      '#recaptcha-steps .step3 .response',
    );
    const request = document.querySelector<HTMLElement>(
      '#recaptcha-steps .step2 pre',
    );
    const tokenIssued =
      !!request?.getClientRects().length &&
      /[?&]token=[\w-]{100,}(?=['"&\s)]|$)/.test(request.innerText);
    let score: number | null = null;
    if (response?.getClientRects().length) {
      try {
        const result = JSON.parse(response.innerText);
        if (Number.isFinite(result?.score)) {
          score = result.score;
        }
      } catch {
        // The rendered response is not JSON.
      }
    }
    return { score, tokenIssued };
  },
  verdict: ({ score, tokenIssued }) =>
    score !== null && Number.isFinite(score)
      ? { ...pass('The demo published a numeric score.'), score, tokenIssued }
      : { ...pending('The demo published no numeric score.'), tokenIssued },
  examples: [
    [{ score: 0.9, tokenIssued: true }, 'PASS', 'published a numeric score'],
    [
      { score: null, tokenIssued: false },
      'INCONCLUSIVE',
      'published no numeric score',
    ],
  ],
});
