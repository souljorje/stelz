// Shared NopeCHA checks. Each read runs in the page and stays self-contained.
// A challenge is work in progress, not a failure. The check fails only when no token arrives by the deadline.
import { type Assessment, pass, pending, site, type Step } from './site.ts';

export type NopechaState = 'missing' | 'pending' | 'challenge' | 'passed';

function nopechaVerdict(state: NopechaState): Assessment {
  if (state === 'passed') {
    return {
      ...pass('The provider issued a response token.'),
      tokenIssued: true,
    };
  }
  if (state === 'challenge') {
    return {
      ...pending('A challenge is visible. The captcha is not passed yet.'),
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
    return {
      verdict: 'UNSUPPORTED',
      reason: 'The page has no verification widget.',
    };
  }
  throw Error('MCP returned an invalid NopeCHA DOM result.');
}

const robotClick: readonly Step[] = [
  {
    click: { role: 'checkbox', name: "I'm not a robot" },
    screenshot: true,
  },
];

/** Checkbox centers inside each widget frame, measured in CSS pixels. Reads stay self-contained. */
const recaptchaPoint = (): { x: number; y: number } | null => {
  const frame = document.querySelector('iframe[src*="anchor"]');
  if (!frame) {
    return null;
  }
  const rect = frame.getBoundingClientRect();
  return rect.width <= 60 || rect.height <= 30
    ? null
    : { x: rect.x + 23, y: rect.y + 45 };
};
const hcaptchaPoint = (): { x: number; y: number } | null => {
  const frame = document.querySelector('iframe[src*="checkbox"]');
  if (!frame) {
    return null;
  }
  const rect = frame.getBoundingClientRect();
  return rect.width <= 60 || rect.height <= 30
    ? null
    : { x: rect.x + 32, y: rect.y + 25 };
};
const turnstilePoint = (): { x: number; y: number } | null => {
  const frame = document.querySelector(
    'iframe[src*="challenges.cloudflare.com"]',
  );
  if (!frame) {
    return null;
  }
  const rect = frame.getBoundingClientRect();
  return rect.width <= 60 || rect.height <= 30
    ? null
    : { x: rect.x + 18, y: rect.y + 34 };
};

export function nopechaRecaptcha(level: 'easy' | 'moderate' | 'hard') {
  return site({
    id: `nopecha-recaptcha-${level}`,
    name: `NopeCHA reCAPTCHA v2 ${level}`,
    checks: 'reCAPTCHA v2 verification solved from screenshots',
    url: `https://nopecha.com/demo/recaptcha#${level}`,
    intent: 'Complete the verification on this demo page.',
    steps: robotClick,
    checkboxPoint: recaptchaPoint,
    failAtDeadline: true,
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
      ['challenge', 'INCONCLUSIVE', 'challenge is visible'],
      ['pending', 'INCONCLUSIVE', 'has not issued a token'],
      ['missing', 'UNSUPPORTED', 'no verification widget'],
    ],
  });
}

export const nopechaHcaptcha = site({
  id: 'nopecha-hcaptcha',
  name: 'NopeCHA hCaptcha',
  checks: 'hCaptcha verification solved from screenshots',
  // The pinned sitekey keeps the widget deterministic. The page otherwise picks a random key.
  url: 'https://nopecha.com/demo/hcaptcha?sitekey=58366d97-3e8c-4b57-a679-4a41c8423be3',
  intent: 'Complete the verification on this demo page.',
  steps: robotClick,
  checkboxPoint: hcaptchaPoint,
  failAtDeadline: true,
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
    ['challenge', 'INCONCLUSIVE', 'challenge is visible'],
    ['pending', 'INCONCLUSIVE', 'has not issued a token'],
    ['missing', 'UNSUPPORTED', 'no verification widget'],
  ],
});

export const nopechaTurnstile = site({
  id: 'nopecha-turnstile',
  name: 'NopeCHA Turnstile',
  checks: 'Turnstile verification solved from screenshots',
  url: 'https://nopecha.com/demo/turnstile',
  intent: 'Complete the verification on this demo page.',
  steps: [
    {
      click: { role: 'checkbox', name: 'Verify you are human' },
      screenshot: true,
    },
  ],
  checkboxPoint: turnstilePoint,
  failAtDeadline: true,
  // The page also renders #example-container5 with a test key that forces a challenge.
  // Read only the managed-mode widget in #example-container0. No box and no token means the widget never rendered.
  mode: 'poll',
  read: (): NopechaState => {
    const box = document.querySelector('#example-container0');
    const input = box?.querySelector(
      'input[name="cf-turnstile-response"]',
    ) as HTMLInputElement | null;
    if (!input) {
      return 'missing';
    }
    if (input.value.trim() !== '') {
      return 'passed';
    }
    return box && box.getBoundingClientRect().width <= 0
      ? 'missing'
      : 'pending';
  },
  verdict: nopechaVerdict,
  examples: [
    ['passed', 'PASS', 'issued a response token'],
    ['pending', 'INCONCLUSIVE', 'has not issued a token'],
    ['missing', 'UNSUPPORTED', 'no verification widget'],
  ],
});
