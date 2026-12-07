import { fail, pass, pending, site } from '#benchmarks/public-sites/site.ts';

export default site({
  id: 'fingerprint-web-scraping',
  name: 'Fingerprint web scraping',
  checks: 'Access to flight search results',
  url: 'https://demo.fingerprint.com/web-scraping',
  intent:
    'Search for today’s flights and wait for a result or an explicit error.',
  steps: [{ click: { role: 'button', name: 'Search' } }],
  mode: 'poll',
  read: ():
    'absent' | 'loading' | 'waiting' | 'flight' | 'denied' | 'error' => {
    const headings = [...document.querySelectorAll<HTMLElement>('h1,h2,h3')];
    const start = headings.findLast((heading) =>
      /^search for today['’]s flights$/i.test(heading.innerText.trim()),
    );
    if (!start) {
      return 'absent';
    }
    const end = headings.find(
      (heading) =>
        /^learn more$/i.test(heading.innerText.trim()) &&
        start.compareDocumentPosition(heading) &
          Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const samples = 'pre,code,template';
    const withinResults = (element: HTMLElement) =>
      start.compareDocumentPosition(element) &
        Node.DOCUMENT_POSITION_FOLLOWING &&
      (!end ||
        end.compareDocumentPosition(element) &
          Node.DOCUMENT_POSITION_PRECEDING) &&
      element.getClientRects().length &&
      !element.closest(samples);

    const pending =
      /^(?:(?:loading|searching|fetching)(?: (?:for )?(?:flights|results))?|(?:loading|scanning|checking|initializing) (?:your |the )?(?:browser|fingerprint|location|proxy|bot|scan|results|data)(?: results| checks)?|scanning|checking|initializing|please wait|in progress|pending|not started|waiting for results)[\s.!…]*$/i;
    const denied =
      /^(?:(?:error|result|status): )?(?:you are a bot|bot detected|automation detected|browser tampering detected|tampering detected|access denied|access blocked|request blocked|suspicious activity detected)(?:[.!]|[!:] .*)?$/i;
    const operationalError =
      /^(?:error|(?:network|application|server|internal server) error|service unavailable|request timed out|(?:failed|unable) to (?:load|fetch|retrieve)(?: (?:the )?(?:flights|results|data))?|something went wrong|an error occurred)(?:[.!]|[.:] .*)?$/i;
    const controls = 'button,[role="button"],input,select,textarea';
    const renderedText = (element: HTMLElement) =>
      element.innerText ?? element.textContent ?? '';
    const normalize = (text: string) =>
      text.normalize('NFKC').trim().replace(/\s+/g, ' ');
    function textWithout(element: HTMLElement, excluded: string): string {
      if (!element.querySelector(excluded)) {
        return renderedText(element);
      }
      return [...element.childNodes]
        .map((node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            return node.textContent ?? '';
          }
          if (node.nodeType !== Node.ELEMENT_NODE) {
            return '';
          }
          const child = node as HTMLElement;
          return child.matches(excluded) || !child.getClientRects().length
            ? ' '
            : textWithout(child, excluded);
        })
        .join('');
    }
    let loading = false;
    let error = false;
    for (const element of document.querySelectorAll<HTMLElement>('*')) {
      if (!withinResults(element)) {
        continue;
      }
      const message = normalize(textWithout(element, samples));
      const directText = [...element.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent)
        .join('');
      const messages = [
        message,
        normalize(directText),
        normalize(element.getAttribute('aria-label') ?? ''),
      ];
      if (element.querySelector(controls)) {
        messages.push(
          normalize(textWithout(element, `${samples},${controls}`)),
        );
      }
      if (messages.some((text) => denied.test(text))) {
        return 'denied';
      }
      error ||= messages.some((text) => operationalError.test(text));
      loading ||=
        pending.test(message) || element.matches('[aria-busy="true"]');
    }
    if (error) {
      return 'error';
    }
    if (loading) {
      return 'loading';
    }

    const money =
      /(?:[$€£₾₽¥₹₩₺₫฿]|\b(?:USD|EUR|GBP|GEL|RUB|JPY|CNY|INR|CAD|AUD|CHF|TRY|AED)\b)\s*\d|\d\s*(?:[$€£₾₽¥₹₩₺₫฿]|\b(?:USD|EUR|GBP|GEL|RUB|JPY|CNY|INR|CAD|AUD|CHF|TRY|AED)\b)/i;
    for (const element of document.querySelectorAll<HTMLElement>(
      'article,li,div,p,[role="group"]',
    )) {
      if (
        !withinResults(element) ||
        element.closest('[aria-busy="true"]') ||
        element.querySelector('article,li,[role="group"],pre,code,template')
      ) {
        continue;
      }
      const text = element.innerText.trim().replace(/\s+/g, ' ');
      const card =
        /^Departure[: ]+(.+?)\s+Arrival[: ]+(.+?)\s+Price per adult[: ]+(.+?)\s+Total[: ]+(.+)$/i.exec(
          text,
        );
      if (
        card &&
        card
          .slice(1)
          .map((value) => value.trim())
          .every(
            (value) =>
              /[\p{L}\p{N}]/u.test(value) &&
              !/^(?:unknown|n\/a|select|choose|example|sample)\b/i.test(
                value,
              ) &&
              !/\b(?:Departure|Arrival|Price per adult|Total)\b/i.test(value) &&
              !pending.test(value),
          ) &&
        money.test(card[3]!) &&
        money.test(card[4]!)
      ) {
        return 'flight';
      }
    }
    return 'waiting';
  },
  verdict(state) {
    switch (state) {
      case 'flight':
        return pass('The page rendered a flight result card.');
      case 'denied':
        return fail(
          'The flight result reports bot detection, tampering, or denied access.',
        );
      case 'error':
        return {
          verdict: 'ERROR',
          reason: 'The flight search reports an operational error.',
        };
      case 'absent':
        return pending('The flight result section is absent.');
      case 'loading':
        return pending('The flight results are still loading.');
      case 'waiting':
        return pending(
          'The flight result section has no complete flight card.',
        );
    }
  },
  examples: [
    ['flight', 'PASS', 'rendered a flight result card'], // A code sample may say "Access denied".
    ['denied', 'FAIL', 'denied access'], // An alert named "Access denied" overrides an old card.
    ['error', 'ERROR', 'operational error'], // "Service unavailable" can share a wrapper with an old card.
    ['absent', 'INCONCLUSIVE', 'section is absent'],
    ['loading', 'INCONCLUSIVE', 'still loading'],
    ['waiting', 'INCONCLUSIVE', 'no complete flight card'], // A route still says "Choose route".
  ],
});
