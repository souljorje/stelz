import { scoreVerdict, site } from '#benchmarks/public-sites/site.ts';

export default site({
  id: '2captcha-demo',
  name: '2Captcha reCAPTCHA v3 demo',
  checks: 'reCAPTCHA v3 score',
  url: 'https://2captcha.com/demo/recaptcha-v3',
  steps: [
    { click: { role: 'button', name: 'Check' } },
    { waitFor: { text: 'Captcha is passed successfully!' } },
  ],
  mode: 'once',
  read: (): { score: number | null; tokenIssued: boolean } => {
    // Only the code block immediately after the live result is eligible.
    const marker = [...document.querySelectorAll<HTMLElement>('main p')].find(
      (p) =>
        p.innerText.trim() === 'Captcha is passed successfully!' &&
        p.getClientRects().length,
    );
    const next = marker?.nextElementSibling;
    const code = next?.matches('pre') ? next.querySelector('code') : next;
    let score: number | null = null;
    if (code?.matches('code') && code.getClientRects().length) {
      try {
        const result = JSON.parse(code.textContent ?? '');
        if (Number.isFinite(result?.score)) {
          score = result.score;
        }
      } catch {
        // The rendered response is not JSON.
      }
    }
    return { score, tokenIssued: false };
  },
  verdict: scoreVerdict,
  examples: [
    [{ score: 0, tokenIssued: false }, 'PASS', 'published a numeric score'],
    [
      { score: null, tokenIssued: false },
      'INCONCLUSIVE',
      'published no numeric score',
    ],
  ],
});
