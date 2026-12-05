import { scoreVerdict, site } from '#benchmarks/public-sites/site.ts';

export default site({
  id: 'cleantalk-recaptcha',
  name: 'CleanTalk reCAPTCHA v3 score test',
  checks: 'reCAPTCHA v3 score',
  url: 'https://cleantalk.org/recaptcha-v3-score-test',
  steps: [
    { scroll: { direction: 'up', amount: 1 } },
    {
      waitFor: { text: 'Your reCAPTCHA score is ready' },
      optional: true,
      timeoutMs: 10_000,
    },
    { click: { role: 'button', name: 'Run v3 Score Test' } },
  ],
  privateEvidence: true,
  agentGoal:
    'Run only the v3 test. Set observe: "none" for the click. End page actions after the click. The private evaluator reads the result.',
  mode: 'poll',
  read: () => {
    const field = (id: string) =>
      document.getElementById(id)?.textContent?.trim();
    const flag = (id: string) => {
      const value = field(id);
      return value === 'true' ? true : value === 'false' ? false : null;
    };
    const scoreText = field('ct-rst-score');
    const score = scoreText ? Number(scoreText) : NaN;
    return {
      score: Number.isFinite(score) ? score : null,
      success: flag('ct-rst-success'),
      actionMatch: flag('ct-rst-action-match'),
    };
  },
  verdict: ({ score, success, actionMatch }) => ({
    ...scoreVerdict({ score }),
    details: {
      ...(success !== null && { Success: String(success) }),
      ...(actionMatch !== null && { 'Action match': String(actionMatch) }),
    },
  }),
  examples: [
    // Captured after the foreground wait.
    [
      { score: 1, success: true, actionMatch: true },
      'PASS',
      'published a numeric score',
      { score: 1, details: { Success: 'true', 'Action match': 'true' } },
    ],
    // Synthetic boundary case for a numeric score of zero.
    [
      { score: 0, success: true, actionMatch: false },
      'PASS',
      'published a numeric score',
      { score: 0, details: { Success: 'true', 'Action match': 'false' } },
    ],
    // The stability run captured this reading in all three trials. It produced no scores.
    [
      { score: null, success: null, actionMatch: null },
      'INCONCLUSIVE',
      'published no numeric score',
      { details: {} },
    ],
  ],
});
