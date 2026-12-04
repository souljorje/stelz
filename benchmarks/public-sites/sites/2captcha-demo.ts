import { parseToolText } from '../../../tests/helpers/mcp-client.ts';
import { type PublicSite, scoreResult } from '../verdicts.ts';

const TWO_CAPTCHA_SUCCESS = 'Captcha is passed successfully!';

export default {
  id: '2captcha-demo',
  name: '2Captcha reCAPTCHA v3 demo',
  url: 'https://2captcha.com/demo/recaptcha-v3',
  resultMarker: TWO_CAPTCHA_SUCCESS,
  demoClick: {
    target: { role: 'button', name: 'Check' },
    missingReason: 'The demo did not show its Check button.',
    readAction(action) {
      if (typeof action.snapshot !== 'string') {
        throw Error('MCP returned no action observation.');
      }
      // A bare comment has no snapshot header. A diff, even when empty, has one.
      if (!action.snapshot.startsWith('# ')) {
        return parseToolText(action.snapshot);
      }
    },
  },
  assess({ nodes }) {
    const result = nodes.find((node, index) => {
      const previous = nodes[index - 1];
      return (
        node.role === 'code' &&
        node.parent?.role === 'main' &&
        previous?.parent === node.parent &&
        previous.role === 'paragraph' &&
        previous.text === TWO_CAPTCHA_SUCCESS
      );
    });
    return scoreResult(result?.text ?? '', false);
  },
} as const satisfies PublicSite;
