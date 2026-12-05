import type { Call } from '#benchmarks/public-sites/check-site.ts';

export const invalidFriendly = {
  outcome: 'invalid',
  reason: 'real provider widget present',
} as const;

export function providerResource(raw: string, base: string) {
  const url = URL.parse(raw, base);
  if (!url || !/^https?:$/.test(url.protocol)) {
    return null;
  }
  const host = url.hostname.replace(/\.$/, '');
  const at = (domain: string) => host === domain || host.endsWith('.' + domain);
  if (
    at('recaptcha.net') ||
    ((at('google.com') || at('gstatic.com')) &&
      /^\/recaptcha(?:\/|$)/i.test(url.pathname))
  ) {
    return 'reCAPTCHA';
  }
  if (at('hcaptcha.com')) {
    return 'hCaptcha';
  }
  if (at('datadome.co') || at('datadome.com') || at('captcha-delivery.com')) {
    return 'DataDome';
  }
  if (at('mtcaptcha.com')) {
    return 'MTCaptcha';
  }
  return null;
}

// Runs on the private evaluator connection. The page returns a flag only.
function inspectProviders(origin: string, provider: typeof providerResource) {
  if (location.origin !== origin) {
    return 'unknown';
  }
  for (const element of document.querySelectorAll('script[src], iframe[src]')) {
    const src = element.getAttribute('src');
    if (src && provider(src, document.baseURI)) {
      return 'present';
    }
  }
  const widgetContent = '.frc-text, button, [role="checkbox"], [role="status"]';
  function hasVisibleControl(root: ParentNode): boolean {
    if (
      [...root.querySelectorAll(widgetContent)].some((element) => {
        const box = element.getBoundingClientRect();
        return (
          box.width > 0 &&
          box.height > 0 &&
          getComputedStyle(element).visibility === 'visible' &&
          !!element.textContent?.trim()
        );
      })
    ) {
      return true;
    }
    return [...root.querySelectorAll('*')].some(
      (element) => element.shadowRoot && hasVisibleControl(element.shadowRoot),
    );
  }
  for (const mount of document.querySelectorAll(
    '#frcReal, .frc-captcha, .frc-widget',
  )) {
    if (
      hasVisibleControl(mount) ||
      (mount.shadowRoot && hasVisibleControl(mount.shadowRoot))
    ) {
      return 'present';
    }
  }
  return 'clear';
}

export async function readFriendlyProviders(
  call: Call,
  tabId: string,
  url: string,
) {
  const expression = `(${inspectProviders.toString()})(${JSON.stringify(new URL(url).origin)}, ${providerResource.toString()})`;
  const read = await call('tab_evaluate', {
    tabId,
    expression,
    timeoutMs: 1_000,
  });
  if (
    read.ok === true &&
    (read.result === 'present' || read.result === 'clear')
  ) {
    return read.result;
  }
  return 'unknown';
}
