import { expect, test } from 'bun:test';

import { heading, playground } from './captures/snapshots.ts';
import fingerprintPlayground from './sites/fingerprint-playground.ts';
import fingerprintWebScraping from './sites/fingerprint-web-scraping.ts';
import pixelscan from './sites/pixelscan.ts';
import rebrowser from './sites/rebrowser.ts';
import { type Assessment, assessSnapshot } from './verdicts.ts';

const sites = [
  fingerprintWebScraping,
  fingerprintPlayground,
  pixelscan,
  rebrowser,
];

test('recognizes verification or authentication UI', () => {
  for (const snapshot of [
    heading('Verify you are human'),
    heading('Authentication required'),
    `- checkbox "I'm not a robot"`,
    `- iframe "reCAPTCHA"`,
    `- generic: Verifying you are human. This may take a few seconds.`,
    `- form "Sign in":\n  - textbox "Email address"\n  - textbox "Password"\n  - button "Sign in"`,
    `${heading('Sign in')}\n- textbox "Email"\n- button "Continue"`,
    `- textbox "Verification code"\n- button "Verify"`,
  ]) {
    for (const site of sites) {
      const result = assessSnapshot(site, snapshot);
      expect(result.verdict).toBe('INCONCLUSIVE');
      expect(result.challenge).toBeString();
    }
  }
  const result = assessSnapshot(
    fingerprintPlayground,
    `${playground()}\n- dialog "Verify you are human"`,
  );
  expect(result.verdict).toBe('INCONCLUSIVE');
  expect(result.challenge).toContain('Verify you are human');
});

test('ignores incidental challenge words and examples', () => {
  for (const snapshot of [
    `- paragraph: CAPTCHA and authentication help prevent bot traffic.`,
    `- link "CAPTCHA"\n- link "Authentication"\n- button "Sign in"`,
    `${heading('How CAPTCHA works')}\n- paragraph: Verify you are human when a challenge appears.`,
    `${heading('JSON responses')}\n- code: '{"heading":"Verify you are human"}'`,
    `${heading('FAQ')}\n${heading('Verify you are human', 3)}\n- paragraph: This is an example challenge.`,
    `- code:\n  - heading "Verify you are human" [level=1]`,
    `- text: |\n    - heading "Verify you are human" [level=1]\n    - checkbox "I'm not a robot"`,
    heading('Sign in'),
  ]) {
    expect(
      assessSnapshot(fingerprintPlayground, snapshot).challenge,
    ).toBeUndefined();
  }
});

test('empty or unrelated snapshots are inconclusive and keep the exported result contract', () => {
  for (const site of sites) {
    for (const snapshot of [
      '',
      `- heading "Unrelated page" [level=1]\n- paragraph: PASS`,
    ]) {
      const result: Assessment = assessSnapshot(site, snapshot);
      expect(result.verdict).toBe('INCONCLUSIVE');
      expect(result.reason.length).toBeGreaterThan(0);
      expect(result.details).toEqual({});
    }
  }
});
