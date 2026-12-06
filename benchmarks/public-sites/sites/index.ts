const modules = await Promise.all([
  import('./fingerprint-playground.ts'),
  import('./fingerprint-web-scraping.ts'),
  import('./pixelscan.ts'),
  import('./rebrowser.ts'),
  import('./recaptcha-demo.ts'),
  import('./cleantalk-recaptcha.ts'),
  import('./turnstile-demo.ts'),
  import('./nopecha-recaptcha-easy.ts'),
  import('./nopecha-recaptcha-moderate.ts'),
  import('./nopecha-recaptcha-hard.ts'),
  import('./nopecha-hcaptcha.ts'),
  import('./nopecha-turnstile.ts'),
]);

export const SITES = modules.map(({ default: site }) => site);
export type SiteId = (typeof SITES)[number]['id'];
