import { expect, test } from 'bun:test';

import { recaptchaLog } from '../captures/snapshots.ts';
import { assessSnapshot } from '../verdicts.ts';
import recaptchaDemo from './recaptcha-demo.ts';

test('reads the rendered score without treating a site key as a token', () => {
  const noToken = recaptchaLog.replace(/&token=[\w-]+/, '&sitekey=fixture');
  expect(assessSnapshot(recaptchaDemo, noToken)).toMatchObject({
    verdict: 'PASS',
    score: 0.9,
    tokenIssued: false,
  });
});
