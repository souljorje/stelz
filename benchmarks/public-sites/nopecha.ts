// Shared NopeCHA one-click checks. Each read runs in the page and stays self-contained.
// A challenge after the click is a measured FAIL. The checks never touch a challenge.
import { type Assessment, fail, pass, pending, site } from './site.ts';

export type NopechaState = 'missing' | 'pending' | 'challenge' | 'passed';

function nopechaVerdict(state: NopechaState): Assessment {
  if (state === 'passed') {
    return {
      ...pass('The provider issued a response token after one click.'),
      tokenIssued: true,
    };
  }
  if (state === 'challenge') {
    return {
      ...fail('A challenge appeared after the click.'),
      tokenIssued: false,
    };
  }
  if (state === 'pending') {
    return {
      ...pending('The provider has not issued a token.'),
      tokenIssued: false,
    };
  }
  if (state === 'missing') {
    return pending('The page has no verification widget.');
  }
  throw Error('MCP returned an invalid NopeCHA DOM result.');
}

const robotClick = [{ click: { role: 'checkbox', name: "I'm not a robot" } }];

export function nopechaRecaptcha(level: 'easy' | 'moderate' | 'hard') {
  return site({
    id: `nopecha-recaptcha-${level}`,
    name: `NopeCHA reCAPTCHA v2 ${level}`,
    checks: 'One-click reCAPTCHA v2 verification',
    url: `https://nopecha.com/demo/recaptcha#${level}`,
    steps: robotClick,
    mode: 'poll',
    read: (): NopechaState => {
      if (!document.querySelector('.g-recaptcha')) {
        return 'missing';
      }
      const response = document.querySelector<HTMLTextAreaElement>(
        '#g-recaptcha-response',
      );
      const result = document.querySelector('.response');
      if (
        (response && response.value.trim() !== '') ||
        (result && (result.textContent ?? '').includes('"success":true'))
      ) {
        return 'passed';
      }
      const view = document.defaultView;
      for (const frame of document.querySelectorAll(
        'iframe[src*="/recaptcha/api2/bframe"]',
      )) {
        const rect = frame.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          continue;
        }
        let hidden = false;
        for (
          let node: Element | null = frame;
          node;
          node = node.parentElement
        ) {
          if (view?.getComputedStyle(node).visibility === 'hidden') {
            hidden = true;
            break;
          }
        }
        if (!hidden) {
          return 'challenge';
        }
      }
      return 'pending';
    },
    verdict: nopechaVerdict,
    examples: [
      ['passed', 'PASS', 'issued a response token'],
      ['challenge', 'FAIL', 'challenge appeared'],
      ['pending', 'INCONCLUSIVE', 'has not issued a token'],
      ['missing', 'INCONCLUSIVE', 'no verification widget'],
    ],
  });
}

export const nopechaHcaptcha = site({
  id: 'nopecha-hcaptcha',
  name: 'NopeCHA hCaptcha',
  checks: 'One-click hCaptcha verification',
  // The pinned sitekey keeps the widget deterministic. The page otherwise picks a random key.
  url: 'https://nopecha.com/demo/hcaptcha?sitekey=58366d97-3e8c-4b57-a679-4a41c8423be3',
  steps: robotClick,
  mode: 'poll',
  read: (): NopechaState => {
    if (!document.querySelector('.g-recaptcha')) {
      return 'missing';
    }
    const response = document.querySelector<HTMLTextAreaElement>(
      'textarea[name="h-captcha-response"]',
    );
    if (response && response.value.trim() !== '') {
      return 'passed';
    }
    const view = document.defaultView;
    for (const frame of document.querySelectorAll('iframe[src*="hcaptcha"]')) {
      // The checkbox frame src contains "checkbox"; only the challenge frame counts.
      if (!(frame.getAttribute('src') ?? '').includes('challenge')) {
        continue;
      }
      const rect = frame.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        continue;
      }
      let hidden = false;
      for (let node: Element | null = frame; node; node = node.parentElement) {
        if (view?.getComputedStyle(node).visibility === 'hidden') {
          hidden = true;
          break;
        }
      }
      if (!hidden) {
        return 'challenge';
      }
    }
    return 'pending';
  },
  verdict: nopechaVerdict,
  examples: [
    ['passed', 'PASS', 'issued a response token'],
    ['challenge', 'FAIL', 'challenge appeared'],
    ['pending', 'INCONCLUSIVE', 'has not issued a token'],
    ['missing', 'INCONCLUSIVE', 'no verification widget'],
  ],
});

export const nopechaTurnstile = site({
  id: 'nopecha-turnstile',
  name: 'NopeCHA Turnstile',
  checks: 'One-click Turnstile verification',
  url: 'https://nopecha.com/demo/turnstile',
  steps: [{ click: { role: 'checkbox', name: 'Verify you are human' } }],
  mode: 'poll',
  // The page also renders #example-container5 with a test key that forces a challenge.
  // Read only the managed-mode widget in #example-container0.
  read: (): 'missing' | 'pending' | 'passed' => {
    const input = document.querySelector<HTMLInputElement>(
      '#example-container0 input[name="cf-turnstile-response"]',
    );
    if (!input) {
      return 'missing';
    }
    return input.value.trim() !== '' ? 'passed' : 'pending';
  },
  verdict: nopechaVerdict,
  examples: [
    ['passed', 'PASS', 'issued a response token'],
    ['pending', 'INCONCLUSIVE', 'has not issued a token'],
    ['missing', 'INCONCLUSIVE', 'no verification widget'],
  ],
});
