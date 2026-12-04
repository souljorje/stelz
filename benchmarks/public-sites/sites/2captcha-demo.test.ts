import { expect, test } from 'bun:test';

import { twoCaptchaCheck } from '../captures/snapshots.ts';
import { assessSnapshot } from '../verdicts.ts';
import twoCaptchaDemo from './2captcha-demo.ts';

test('ignores example scores outside the rendered result', () => {
  expect(
    assessSnapshot(
      twoCaptchaDemo,
      twoCaptchaCheck +
        String.raw`
  - paragraph: Captcha is passed successfully!
  - article:
    - code: "{ \"score\": 0.9, \"token\": \"example\" }"`,
    ),
  ).toMatchObject({ verdict: 'INCONCLUSIVE', tokenIssued: false });
});
