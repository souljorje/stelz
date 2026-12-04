import { type PublicSite, scoreResult } from '../verdicts.ts';

const RECAPTCHA_RESPONSE = 'Received response from our backend:';

export default {
  id: 'recaptcha-demo',
  name: 'reCAPTCHA v3 score demo',
  url: 'https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php',
  resultMarker: RECAPTCHA_RESPONSE,
  normalizeSnapshot(snapshot) {
    return snapshot.replace(/^(\s*- listitem) \[e\d+\]:/gm, '$1:');
  },
  assess({ nodes }) {
    const log = nodes.filter(
      (node) =>
        !node.ignored &&
        node.role === 'listitem' &&
        node.parent?.role === 'list',
    );
    const response = log.find((node) =>
      node.text.startsWith(RECAPTCHA_RESPONSE),
    );
    const tokenIssued = log.some(
      (node) =>
        (!response || node.parent === response.parent) &&
        /^Received token from reCAPTCHA service, sending to our backend with: fetch\('\/recaptcha-v3-verify\.php\?action=examples%2Fv3scores&token=[\w-]{100,}'\)$/.test(
          node.text,
        ),
    );
    return scoreResult(
      response?.text.slice(RECAPTCHA_RESPONSE.length) ?? '',
      tokenIssued,
    );
  },
} as const satisfies PublicSite;
