const modules = await Promise.all([
  import('./fingerprint-playground.ts'),
  import('./fingerprint-web-scraping.ts'),
  import('./pixelscan.ts'),
  import('./rebrowser.ts'),
  import('./recaptcha-demo.ts'),
  import('./2captcha-demo.ts'),
  import('./turnstile-demo.ts'),
]);

export const SITES = modules.map(({ default: site }) => site);
export type SiteId = (typeof SITES)[number]['id'];
