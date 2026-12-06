import { expect, test } from 'bun:test';

import playground from '#benchmarks/public-sites/sites/fingerprint-playground.ts';
import flights from '#benchmarks/public-sites/sites/fingerprint-web-scraping.ts';
import { type SiteId, SITES } from '#benchmarks/public-sites/sites/index.ts';
import rebrowser from '#benchmarks/public-sites/sites/rebrowser.ts';
import turnstile from '#benchmarks/public-sites/sites/turnstile-demo.ts';

import { type Assessment, readExpression, type Reading } from './site.ts';

function checkFields(value: unknown) {
  if (Array.isArray(value)) {
    value.forEach(checkFields);
  } else if (value !== null && typeof value === 'object') {
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    for (const [field, child] of Object.entries(value)) {
      expect(field).not.toMatch(
        /^(?:value|ip|location|visitorId|token|userAgent|pageText)$/i,
      );
      checkFields(child);
    }
  } else {
    expect(
      value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        Number.isFinite(value),
    ).toBe(true);
  }
}

test.each(SITES.map((site) => [site.id, site] as const))(
  '%s examples and serialized read',
  (_, site) => {
    expect(
      () => new Function('return ' + readExpression(site.read)),
    ).not.toThrow();
    if (site.checkboxPoint) {
      const point = site.checkboxPoint;
      expect(
        () => new Function('return ' + readExpression(point)),
      ).not.toThrow();
    }
    for (const [input, verdict, reason, fields] of site.examples) {
      checkFields(input);
      const actual = (site.verdict as (reading: Reading) => Assessment)(input);
      expect(actual.verdict).toBe(verdict);
      if (reason) {
        expect(actual.reason).toContain(reason);
      }
      if (fields) {
        expect(actual).toMatchObject(fields);
      }
    }
  },
);

const NodePosition = {
  DOCUMENT_POSITION_PRECEDING: 2,
  DOCUMENT_POSITION_FOLLOWING: 4,
  ELEMENT_NODE: 1,
  TEXT_NODE: 3,
};
const text = (value: string, visible = true) => ({
  innerText: value,
  textContent: value,
  getClientRects: () => (visible ? [{}] : []),
});

function read(id: SiteId, document: object): unknown {
  const site = SITES.find((site) => site.id === id)!;
  const result = new Function(
    'document',
    'Node',
    'return ' + readExpression(site.read),
  )(document, NodePosition);
  checkFields(result);
  return result;
}

const snapshotSiteIds = [
  'fingerprint-playground',
  'fingerprint-web-scraping',
  'pixelscan',
  'rebrowser',
] as const;

test.each(
  snapshotSiteIds.flatMap((id) =>
    (['empty', 'unrelated'] as const).map((page) => [id, page] as const),
  ),
)('%s stays inconclusive on an %s page', (id, page) => {
  const elements =
    page === 'empty'
      ? []
      : [
          { tag: 'h1', ...text('Unrelated page') },
          { tag: 'p', ...text('PASS') },
        ];
  const reading = read(id, {
    querySelector: () => null,
    querySelectorAll: (selector: string) =>
      elements.filter(({ tag }) => selector.split(',').includes(tag)),
  }) as Reading;
  const site = SITES.find((site) => site.id === id)!;
  const verdict = (site.verdict as (reading: Reading) => Assessment)(reading);
  expect(verdict.verdict).toBe('INCONCLUSIVE');
  expect(verdict.reason.length).toBeGreaterThan(0);
  expect(verdict.details ?? {}).toEqual({});
});

test.each([null, 0.9])(
  'reCAPTCHA reads only the visible response (%s)',
  (score) => {
    const example = text('{"score":0.8}');
    const rendered = text(
      JSON.stringify({ score: score ?? 0.7 }),
      score !== null,
    );
    const request = text('?sitekey=' + 'x'.repeat(100));
    const elements: Record<string, typeof example> = {
      pre: example,
      '#recaptcha-steps .step2 pre': request,
      '#recaptcha-steps .step3 .response': rendered,
    };
    expect(
      read('recaptcha-demo', {
        querySelector: (selector: string) => elements[selector] ?? null,
      }),
    ).toEqual({ score, tokenIssued: false });
  },
);

test.each([
  ['—', '—', '—', { score: null, success: null, actionMatch: null }],
  ['0.00', 'false', 'true', { score: 0, success: false, actionMatch: true }],
] as const)(
  'CleanTalk reads only the result fields when the score shows %s',
  (score, success, actionMatch, expected) => {
    // The captured HTML starts with a Not Tested badge and em dash values.
    const fields = new Map([
      ['ct-rst-score', score],
      ['ct-rst-success', success],
      ['ct-rst-action-match', actionMatch],
    ]);
    expect(
      read('cleantalk-recaptcha', {
        getElementById(id: string) {
          expect(fields.has(id)).toBe(true);
          return text(fields.get(id)!);
        },
      }),
    ).toEqual(expected);
  },
);

test.each([
  [[], 'missing'],
  [[''], 'pending'],
  [['', 'synthetic-token'], 'issued'],
] as const)('Turnstile reads the response state %j', (values, expected) => {
  expect(
    read('turnstile-demo', {
      querySelectorAll(selector: string) {
        expect(selector).toBe('input[name="cf-turnstile-response"]');
        return values.map((value) => ({ value }));
      },
    }),
  ).toBe(expected);
});

test('Turnstile rejects a value outside its response states', () => {
  expect(() => turnstile.verdict('synthetic-token' as never)).toThrow(
    'invalid Turnstile DOM result',
  );
});

// NopeCHA reads: a visible challenge frame is work in progress, and a token means PASS.
const nopechaFrame = (src: string, layout: 'visible' | 'zero' | 'hidden') => ({
  visibility: layout === 'hidden' ? 'hidden' : 'visible',
  parentElement: null,
  getAttribute: (name: string) => (name === 'src' ? src : null),
  src,
  getBoundingClientRect: () =>
    layout === 'zero'
      ? { width: 0, height: 0, x: 0, y: 0 }
      : { width: 400, height: 600, x: 8, y: 76 },
});
function nopechaDocument(
  selectors: Record<string, unknown>,
  frameSelector: string,
  frames: readonly object[] = [],
) {
  return {
    defaultView: {
      getComputedStyle: (node: { visibility?: string }) => ({
        visibility: node.visibility ?? 'visible',
      }),
    },
    querySelector: (selector: string) => selectors[selector] ?? null,
    querySelectorAll: (selector: string) =>
      selector === frameSelector ? frames : [],
  };
}
const bframeSelector = 'iframe[src*="/recaptcha/api2/bframe"]';
const bframe = nopechaFrame(
  'https://www.google.com/recaptcha/api2/bframe?hl=en',
  'visible',
);

test.each(
  (
    [
      'nopecha-recaptcha-easy',
      'nopecha-recaptcha-moderate',
      'nopecha-recaptcha-hard',
    ] as const
  ).flatMap((id) =>
    (
      [
        ['missing', null, '', '', []],
        ['pending', {}, '', '', []],
        ['passed', {}, 'synthetic-token', '', []],
        ['passed', {}, '', '{"success":true}', []],
        ['challenge', {}, '', '', [bframe]],
        [
          'pending',
          {},
          '',
          '',
          [
            nopechaFrame(
              'https://www.google.com/recaptcha/api2/bframe',
              'zero',
            ),
          ],
        ],
        [
          'pending',
          {},
          '',
          '',
          [
            nopechaFrame(
              'https://www.google.com/recaptcha/api2/bframe',
              'hidden',
            ),
          ],
        ],
      ] as const
    ).map(([state, widget, response, result, frames]) => [
      id,
      state,
      widget,
      response,
      result,
      frames,
    ]),
  ),
)(
  '%s reads %s from the widget state',
  (id, state, widget, response, result, frames) => {
    expect(
      read(
        id,
        nopechaDocument(
          {
            '.g-recaptcha': widget,
            '#g-recaptcha-response': widget ? { value: response } : null,
            '.response': result ? text(result) : null,
          },
          bframeSelector,
          frames,
        ),
      ),
    ).toBe(state);
  },
);

test.each([
  ['missing', null, '', []],
  ['pending', {}, '', []],
  ['passed', {}, 'synthetic-token', []],
  [
    'challenge',
    {},
    '',
    [
      nopechaFrame(
        'https://newassets.hcaptcha.com/captcha/v1/static/hcaptcha.html#frame=challenge',
        'visible',
      ),
    ],
  ],
  [
    'pending',
    {},
    '',
    [
      nopechaFrame(
        'https://newassets.hcaptcha.com/captcha/v1/static/hcaptcha.html#frame=checkbox',
        'visible',
      ),
    ],
  ],
  [
    'pending',
    {},
    '',
    [
      nopechaFrame(
        'https://newassets.hcaptcha.com/captcha/v1/static/hcaptcha.html#frame=challenge',
        'hidden',
      ),
    ],
  ],
] as const)('NopeCHA hCaptcha reads %s', (state, widget, response, frames) => {
  expect(
    read(
      'nopecha-hcaptcha',
      nopechaDocument(
        {
          '.g-recaptcha': widget,
          'textarea[name="h-captcha-response"]': widget
            ? { value: response }
            : null,
        },
        'iframe[src*="hcaptcha"]',
        frames,
      ),
    ),
  ).toBe(state);
});

test.each([
  ['missing', false, 0, null],
  ['pending', true, 300, ''],
  ['passed', true, 300, 'synthetic-token'],
  ['missing', true, 0, ''],
] as const)(
  'NopeCHA Turnstile reads %s from the managed widget',
  (state, hasBox, width, value) => {
    const box = hasBox
      ? {
          querySelector: () => (value === null ? null : { value }),
          getBoundingClientRect: () => ({ width, height: 65 }),
        }
      : null;
    expect(
      read('nopecha-turnstile', {
        querySelector: (selector: string) =>
          selector === '#example-container0' ? box : null,
      }),
    ).toBe(state);
  },
);

test.each([
  ['nopecha-recaptcha-easy', 'anchor', 31, 121],
  ['nopecha-hcaptcha', 'checkbox', 40, 101],
  ['nopecha-turnstile', 'challenges.cloudflare.com', 26, 110],
] as const)(
  '%s probes the checkbox point from its widget frame',
  (id, match, x, y) => {
    const site = SITES.find((site) => site.id === id)!;
    const expression = readExpression(site.checkboxPoint!);
    const source = 'https://widget.test/' + match + '?a=1';
    const document = {
      querySelector: (selector: string) => {
        const value = /\[src\*="([^"]+)"\]/.exec(selector)?.[1];
        return value && source.includes(value)
          ? nopechaFrame(source, 'visible')
          : null;
      },
    };
    expect(new Function('document', 'return ' + expression)(document)).toEqual({
      x,
      y,
    });
    const empty = { querySelector: () => null };
    expect(new Function('document', 'return ' + expression)(empty)).toBeNull();
  },
);

const hookNotes: Record<string, string> = {
  sourceUrlLeak:
    "Call <code>document.getElementById('detections-json')</code> to test sourceUrl leak.",
  mainWorldExecution:
    "Call <code>document.getElementsByClassName('div')</code> to trigger this test.",
  exposeFunctionLeak:
    'No <code>window.exposedFn</code>. Use <code>page.exposeFunction</code> to trigger this test.',
};
const nativeProbes = () =>
  rebrowser.examples[0]![0]!.map(({ name, rating }) => ({
    type: name,
    rating,
    note: hookNotes[name],
  }));

function readRebrowser(
  value: string | null,
  layout:
    | 'live'
    | 'busy'
    | 'foreign'
    | 'no JSON heading'
    | 'help'
    | 'nested example'
    | 'preceding example'
    | 'duplicate' = 'live',
) {
  const parent = {};
  const title = {
    ...text(
      layout === 'foreign' ? 'Other detector' : '🕵️ rebrowser-bot-detector',
    ),
    tagName: 'H1',
    parentElement: parent,
    compareDocumentPosition: () => NodePosition.DOCUMENT_POSITION_FOLLOWING,
  };
  const result = {
    ...text(''),
    id: 'detections-json',
    value,
    parentElement: layout === 'nested example' ? {} : parent,
    previousElementSibling: layout === 'no JSON heading' ? null : text('JSON'),
    closest: () => layout === 'busy',
  };
  const example = '[{"type":"navigatorWebdriver","rating":1}]';
  const textareas = value === null ? [] : [result];
  if (layout === 'duplicate') {
    textareas.push(result);
  }
  if (layout === 'preceding example') {
    textareas.unshift({ ...result, id: 'example-results', value: example });
  }
  return read('rebrowser', {
    querySelectorAll(selector: string) {
      if (selector === 'h1,h2') {
        return layout === 'help'
          ? [title, { ...title, tagName: 'H2' }]
          : [title];
      }
      if (selector === 'code') {
        return layout === 'preceding example' ? [text(example)] : [];
      }
      return textareas.filter(
        ({ id }) => selector === 'textarea' || selector === 'textarea#' + id,
      );
    },
  }) as ReturnType<typeof rebrowser.read>;
}

test.each([
  [undefined],
  [null],
  [0],
  ['-1'],
  ['pending'],
  [0.25],
  [2],
  [false],
])('Rebrowser reports an unfinished worker probe (%s)', (rating) => {
  const value = JSON.stringify(
    nativeProbes().map((probe) => ({
      ...probe,
      rating: probe.type === 'workerConsistency' ? rating : probe.rating,
    })),
  );
  expect(rebrowser.verdict(readRebrowser(value))).toMatchObject({
    verdict: 'INCONCLUSIVE',
    details: { workerConsistency: expect.stringContaining('UNVERIFIED') },
  });
});

test.each([
  ['no live textarea', null],
  ['not JSON', 'not JSON'],
  ['object', '{"detections":[]}'],
  ['null row', '[null]'],
  ['no probe', '[{}]'],
] as const)('Rebrowser stays inconclusive with %s', (_, value) => {
  expect(rebrowser.verdict(readRebrowser(value)).verdict).toBe('INCONCLUSIVE');
});

test.each([
  ['live', 'PASS'],
  ['preceding example', 'PASS'],
  ['busy', 'INCONCLUSIVE'],
  ['foreign', 'INCONCLUSIVE'],
  ['no JSON heading', 'INCONCLUSIVE'],
  ['help', 'INCONCLUSIVE'],
  ['nested example', 'INCONCLUSIVE'],
  ['duplicate', 'INCONCLUSIVE'],
] as const)(
  'Rebrowser reads only the live JSON area (%s)',
  (layout, verdict) => {
    const result = readRebrowser(
      JSON.stringify(nativeProbes(), null, 2),
      layout,
    );
    expect(rebrowser.verdict(result).verdict).toBe(verdict);
  },
);

test.each([
  ['low', 'advisory'],
  ['medium', 'detected'],
  ['high', 'detected'],
] as const)(
  'Playground classifies %s proxy confidence',
  (confidence, state) => {
    const heading = {
      ...text('  SMART   SIGNALS  '),
      compareDocumentPosition: () => NodePosition.DOCUMENT_POSITION_FOLLOWING,
      closest: () => null,
    };
    const table = {
      getClientRects: () => [{}],
      rows: [
        {
          getClientRects: () => [{}],
          closest: () => null,
          cells: [
            text('Proxy Detection'),
            text(
              `Your IP is used by a residential proxy (confidence: ${confidence}, ML score: 0.9)`,
            ),
          ],
        },
      ],
    };
    expect(
      read('fingerprint-playground', {
        querySelectorAll: (selector: string) =>
          selector === 'table'
            ? [table]
            : selector.startsWith('h2')
              ? [heading]
              : [],
      }),
    ).toEqual({
      tableFound: true,
      loading: false,
      signals: [{ label: 'Proxy Detection', state }],
    });
  },
);

test.each(
  (
    [
      ...playground.examples[0]![0].signals.map(
        ({ label }) => [label, 'Yes', 'FAIL'] as const,
      ),
      ['Bot', 'You are not a bot', 'PASS'],
      ['Bot', '✅ Not detected', 'PASS'],
      ['VPN', 'No ✓', 'PASS'],
      ['Rare Device', 'false', 'PASS'],
      ['Developer Tools', 'Yes 🔧', 'FAIL'],
      ['Developer Tools', 'Maybe 🔧', 'INCONCLUSIVE'],
      ['Bot', 'Detected', 'FAIL'],
      ['Bot', 'You are a bot', 'FAIL'],
      ['Bot', 'Bot detected', 'FAIL'],
      ['Bot', 'true', 'FAIL'],
      ['VPN', 'You are using a VPN', 'FAIL'],
      ['VPN', 'You are using a VPN 🌐 (timezone mismatch)', 'FAIL'],
      ['VPN', 'You are not using a VPN', 'INCONCLUSIVE'],
      [
        'VPN',
        'You are using a VPN 🌐 (timezone mismatch) (example)',
        'INCONCLUSIVE',
      ],
      ['VPN', 'You are using a VPN (unknown reason)', 'INCONCLUSIVE'],
      ['Bot', 'You are using a VPN 🌐 (timezone mismatch)', 'INCONCLUSIVE'],
      ['Proxy Detection', 'Unknown proxy result', 'INCONCLUSIVE'],
      ['Bot', 'Unknown', 'INCONCLUSIVE'],
      ['Bot', 'Loading...', 'INCONCLUSIVE'],
      ['Bot', 'Low risk', 'INCONCLUSIVE'],
      ['Bot', '', 'INCONCLUSIVE'],
      ['Bot', 'Not detected (example)', 'INCONCLUSIVE'],
      ['Bot', 'No', 'PASS', '  |  '],
      ['Bot', 'Not detected', 'PASS', ': '],
    ] as const
  ).map(
    ([label, value, verdict, separator]) =>
      [label, value, verdict, separator ?? ''] as const,
  ),
)(
  'Playground reads %s result "%s" as %s (row-name separator: "%s")',
  (label, value, verdict, separator) => {
    const signals = playground.examples[0]![0].signals;
    const heading = {
      ...text('SMART SIGNALS'),
      closest: () => null,
      compareDocumentPosition: () => NodePosition.DOCUMENT_POSITION_FOLLOWING,
    };
    const table = {
      getClientRects: () => [{}],
      rows: signals.map((signal) => {
        const name = signal.label.replace('-', '‑');
        const result =
          signal.label === label || separator ? value : 'Not detected';
        return {
          ...text('Example aggregate row help: You are a bot.'),
          closest: () => null,
          getAttribute: (attribute: string) =>
            attribute === 'aria-label' && separator
              ? name + separator + result
              : null,
          cells: separator ? [] : [text(name), text(result)],
        };
      }),
    };
    const result = read('fingerprint-playground', {
      querySelectorAll: (selector: string) =>
        selector === 'table'
          ? [table]
          : selector.startsWith('h2')
            ? [heading]
            : [],
    }) as ReturnType<typeof playground.read>;
    expect(playground.verdict(result).verdict).toBe(verdict);
  },
);

test.each([
  ['MOBILE SMART SIGNALS', undefined, 'PASS'],
  ['MOBILE SMART SIGNALS', 'Bot', 'INCONCLUSIVE'],
  ['How to use this demo', undefined, 'PASS'],
  ['How to use this demo', 'Bot', 'INCONCLUSIVE'],
  ['JSON responses', undefined, 'PASS'],
  ['JSON responses', 'Bot', 'INCONCLUSIVE'],
  ['Busy row', undefined, 'INCONCLUSIVE'],
  ['SMART SIGNALS', 'Rare Device', 'INCONCLUSIVE'],
] as const)(
  'Playground verdict with boundary %s and omitted signal %s',
  (boundary, omitted, verdict) => {
    const heading = (title: string, position: number) => ({
      ...text(title),
      closest: () => null,
      compareDocumentPosition: (other: { position: number }) =>
        other.position > position
          ? NodePosition.DOCUMENT_POSITION_FOLLOWING
          : NodePosition.DOCUMENT_POSITION_PRECEDING,
    });
    const complete = playground.examples[0]![0].signals;
    const table = (position: number, omit?: string, detected = false) => ({
      ...text(''),
      position,
      rows: complete
        .filter(({ label }) => label !== omit)
        .map(({ label }) => ({
          ...text(''),
          closest: () => label === 'Bot' && boundary === 'Busy row',
          cells: [
            text(label),
            text(detected && label === 'VPN' ? 'Yes' : 'No'),
          ],
        })),
    });
    const result = read('fingerprint-playground', {
      querySelectorAll: (selector: string) =>
        selector.startsWith('h2')
          ? [heading('SMART SIGNALS', 1), heading(boundary, 3)]
          : selector === 'table'
            ? boundary === 'SMART SIGNALS'
              ? [table(2), table(4, omitted)]
              : [table(2, omitted), table(4, undefined, true)]
            : [],
    }) as ReturnType<typeof playground.read>;
    expect(playground.verdict(result).verdict).toBe(verdict);
  },
);

test.each([
  ['Loading...', null, false, 3, true],
  ['', 'Loading', false, 3, true],
  ['', null, true, 3, true],
  ['Loading...', null, false, 1, false],
  ['', 'Loading', false, 1, false],
  ['', null, true, 1, false],
] as const)(
  'Playground reads status "%s", aria-label=%s, busy=%s at position %s only in the current section',
  (status, label, busy, position, loading) => {
    const complete = playground.examples[0]![0];
    const tables = [complete.signals.slice(0, 1), complete.signals].map(
      (signals, index) => ({
        position: 2 * index + 1,
        getClientRects: () => [{}],
        rows: signals.map(({ label }) => ({
          getClientRects: () => [{}],
          closest: () => null,
          cells: [text(label), text('No')],
        })),
      }),
    );
    const headings = tables.map((_, index) => ({
      ...text('SMART SIGNALS'),
      closest: () => null,
      compareDocumentPosition: ({ position }: { position: number }) =>
        position > 2 * index
          ? NodePosition.DOCUMENT_POSITION_FOLLOWING
          : NodePosition.DOCUMENT_POSITION_PRECEDING,
    }));
    const statusElement = {
      ...text(status),
      position,
      closest: () => null,
      matches: () => busy,
      getAttribute: (name: string) => (name === 'aria-label' ? label : null),
    };
    expect(
      read('fingerprint-playground', {
        querySelectorAll: (selector: string) =>
          selector === 'table'
            ? tables
            : selector.startsWith('h2')
              ? headings
              : [statusElement],
      }),
    ).toEqual({ ...complete, loading });
  },
);

test.each([
  ['Collecting data...', 'collecting'],
  ['Loading...', 'pending'],
] as const)('Pixelscan retains the failed class while %s', (value, state) => {
  const card = {
    querySelector: (selector: string) =>
      text(selector === '.checker-card__label' ? 'Bot check' : value),
    classList: {
      contains: (className: string) => className === 'checker-card--failed',
    },
  };
  expect(
    read('pixelscan', {
      querySelector: () => ({
        querySelector: () => text('Scanning'),
        querySelectorAll: () => [card],
      }),
    }),
  ).toEqual({
    complete: false,
    cards: [{ label: 'Bot check', state, failed: true }],
  });
});

const flightCard =
  'Departure: Route A Arrival: Route B Price per adult: $1 Total: $2';

function readFlight({
  cards = [flightCard],
  tag = 'article',
  message = '',
  shape,
  headings = ['Search for today’s flights'],
  oldCard = false,
  help = [],
}: {
  cards?: string[];
  tag?: string;
  message?: string;
  shape?: 'retry' | 'card' | 'label' | 'code' | 'wrapper';
  headings?: string[];
  oldCard?: boolean;
  help?: string[];
} = {}) {
  const element = (content: string, tag = 'div', position = 10) => ({
    ...text(content),
    position,
    nodeType: NodePosition.ELEMENT_NODE,
    childNodes: [] as { nodeType: number; textContent: string }[],
    closest: (selector: string) => selector.split(',').includes(tag) || null,
    getAttribute: (name: string) =>
      shape === 'label' && tag === 'section' && name === 'aria-label'
        ? message
        : null,
    querySelector: (_selector: string): object | null => null,
    matches: (selector: string) => selector.split(',').includes(tag),
  });
  const candidates = cards.map((card) => element(card, tag, oldCard ? 0 : 10));
  const child =
    shape === 'retry'
      ? element('Retry', 'button')
      : shape === 'card'
        ? candidates[0]
        : shape === 'code'
          ? element(message, 'code')
          : undefined;
  if (shape === 'wrapper') {
    const nested = element(
      'Departure: Route A Arrival: Route B',
      '[role="group"]',
    );
    candidates[0]!.querySelector = (selector) =>
      nested.matches(selector) ? nested : null;
    candidates.push(nested, element('Price per adult: $1 Total: $2'));
  }
  const plain = shape === 'code' || shape === 'label' ? '' : message;
  const status = element(
    [plain, child?.innerText].filter(Boolean).join(' '),
    'section',
  );
  status.childNodes.push({
    nodeType: NodePosition.TEXT_NODE,
    textContent: plain,
  });
  if (child) {
    status.childNodes.push(child);
    status.querySelector = (selector) =>
      child.matches(selector) ? child : null;
  }
  const sectionHeadings = help.length ? [...headings, 'Learn more'] : headings;
  return read('fingerprint-web-scraping', {
    querySelectorAll: (selector: string) =>
      selector.startsWith('h1')
        ? sectionHeadings.map((title, index) => {
            const position = title === 'Learn more' ? 20 : index;
            return {
              ...text(title),
              position,
              compareDocumentPosition: (other: { position: number }) =>
                other.position > position
                  ? NodePosition.DOCUMENT_POSITION_FOLLOWING
                  : NodePosition.DOCUMENT_POSITION_PRECEDING,
            };
          })
        : selector === '*'
          ? [
              status,
              ...(child ? [child] : []),
              ...candidates,
              ...help.map((value) => element(value, 'p', 21)),
            ]
          : candidates.filter((card) => card.matches(selector)),
  });
}

test.each([
  [
    'article',
    'Departure TBS 09:00 Arrival CDG 13:00 Price per adult USD 299.00 Total 598.00 USD',
  ],
  [
    'li',
    'Departure TBS 09:00 Arrival CDG 13:00 Price per adult $299 Total $598',
  ],
  [
    '[role="group"]',
    'Departure London Arrival Paris Price per adult €120.50 Total €241.00',
  ],
  [
    'div',
    'Departure November 3, 2026 United SFO San Francisco 11:05 AM JFK New York 06:20 PM Arrival November 8, 2026 Price per adult $ 289 Total $ 598',
  ],
  ['p', 'Departure London Arrival Paris Price per adult $120 Total $240'],
] as const)('flight read accepts a complete %s card', (tag, card) => {
  expect(
    readFlight({
      tag,
      cards: [card],
      headings: ["Search for today's flights"],
    }),
  ).toBe('flight');
});

test.each([
  ['missing Total', [flightCard.split(' Total')[0]!]],
  ['loading price', [flightCard.replace('$1', 'Loading...')]],
  ['bare amounts', [flightCard.replaceAll('$', '')]],
  ['header labels', ['Departure Arrival Price per adult Total']],
  ['separate fields', ['Departure', 'Arrival', 'Price per adult', 'Total']],
  [
    'routes split across cards',
    [
      'Departure: London Arrival: Paris',
      'Departure: Rome Price per adult: $120 Total: $240',
    ],
  ],
  ['price split across cards', [flightCard.split(' Total')[0]!, 'Total: $240']],
  ['example prefix', ['Example: ' + flightCard]],
] as const)('flight read rejects %s', (_, cards) => {
  expect(readFlight({ cards: [...cards] })).toBe('waiting');
});

test('flight read ignores a code sample with card fields', () => {
  expect(readFlight({ cards: [], message: flightCard, shape: 'code' })).toBe(
    'waiting',
  );
});

test('flight read requires a result heading', () => {
  expect(readFlight({ headings: ['About flights'] })).toBe('absent');
});

test('flight read rejects a wrapper combining two partial cards', () => {
  expect(readFlight({ shape: 'wrapper' })).toBe('waiting');
});

test.each([false, true])(
  'flight read uses the latest section (loading: %s)',
  (loading) => {
    expect(
      readFlight({
        headings: ["Search for today's flights", "Search for today's flights"],
        oldCard: loading,
        message: loading ? 'Loading...' : '',
      }),
    ).toBe(loading ? 'loading' : 'flight');
  },
);

test.each(['Choose route', 'Unknown', '', '—'])(
  'flight read rejects route placeholder "%s"',
  (route) =>
    expect(readFlight({ cards: [flightCard.replace('Route A', route)] })).toBe(
      'waiting',
    ),
);

test.each([
  ['Loading...', 'loading'],
  ['Access denied: automated request', 'denied'],
  ['You are a bot', 'denied'],
  ['Browser tampering detected', 'denied'],
  ['Service unavailable.', 'error'],
  ['Network error', 'error'],
  ['Failed to load flights', 'error'],
  ['Request timed out', 'error'],
  ['Error: failed to search flights', 'error'],
  ['Bot detected means a request was blocked.', 'flight'],
] as const)(
  'flight read recognizes "%s" in an ordinary element beside an old card',
  (message, expected) => expect(readFlight({ message })).toBe(expected),
);

test.each([
  ['Access denied', 'denied'],
  ['Service unavailable', 'error'],
  ['Bot detected means a request was blocked.', 'flight'],
] as const)(
  'flight read evaluates "%s" separately from its Retry button',
  (message, expected) =>
    expect(readFlight({ message, shape: 'retry' })).toBe(expected),
);

test('flight results pass when downstream help mentions denial and errors', () => {
  const result = readFlight({
    help: ['Access denied', 'Network error'],
  }) as ReturnType<typeof flights.read>;
  expect(flights.verdict(result).verdict).toBe('PASS');
});

test.each([
  ['Service unavailable', 'card', 'error'],
  ['Access denied', 'label', 'denied'],
  ['Access denied', 'code', 'flight'],
] as const)(
  'flight read classifies "%s" in the %s fixture as %s',
  (message, shape, expected) =>
    expect(readFlight({ message, shape })).toBe(expected),
);
