import { fail, pass, pending, site } from '#benchmarks/public-sites/site.ts';

type Signal = {
  label: string;
  state: 'clear' | 'advisory' | 'detected' | 'unknown';
};
type Signals = { tableFound: boolean; loading: boolean; signals: Signal[] };

const HIGH_ACTIVITY_DEVICE = 'High-Activity Device';

export const PLAYGROUND_LABELS = [
  'Incognito Mode',
  'Bot',
  'VPN',
  'Browser Tampering',
  'Developer Tools',
  'Virtual Machine',
  'Privacy Settings',
  'IP Blocklist',
  'Proxy Detection',
  'Rare Device',
] as const;
const clear: Signal[] = PLAYGROUND_LABELS.map((label) => ({
  label,
  state: 'clear',
}));
const lowConfidenceWarning = 'Proxy Detection: Low-confidence proxy';
const clearReason = `All ${clear.length} desktop SMART SIGNALS report no detection.`;

export default site({
  id: 'fingerprint-playground',
  name: 'Fingerprint Playground',
  checks: 'Device and browser signals',
  url: 'https://demo.fingerprint.com/playground',
  mode: 'poll',
  read: (): Signals => {
    const headings = [
      ...document.querySelectorAll<HTMLElement>('h2,h3,h4'),
    ].filter((heading) => heading.getClientRects().length);
    const start = headings.findLastIndex((heading) =>
      /^smart\s+signals$/i.test(heading.innerText.trim()),
    );
    const heading = headings[start];
    const end = headings[start + 1];
    if (!heading) {
      return { tableFound: false, loading: false, signals: [] };
    }
    const inSection = (element: Element) =>
      !!(
        heading.compareDocumentPosition(element) &
        Node.DOCUMENT_POSITION_FOLLOWING
      ) &&
      (!end ||
        !!(
          end.compareDocumentPosition(element) &
          Node.DOCUMENT_POSITION_PRECEDING
        )) &&
      element.getClientRects().length > 0;
    const table = [...document.querySelectorAll('table')].find(inSection);
    const busy = '[aria-busy="true"]';
    const pendingText =
      /^(?:(?:loading|scanning|checking|initializing)(?: (?:your |the )?(?:smart signals|browser|fingerprint|location|proxy|bot|scan|results|data)(?: results| checks)?)?|pending|in progress|please wait|not started|waiting for results)[\s.!…]*$/i;
    const loading =
      !!heading.closest(busy) ||
      [
        ...document.querySelectorAll<HTMLElement>(
          '[aria-busy="true"],[role="status"],[aria-live],output,p,div,span',
        ),
      ].some(
        (element) =>
          inSection(element) &&
          !element.closest('pre,code,template') &&
          (element.matches(busy) ||
            [element.innerText, element.getAttribute('aria-label')].some(
              (text) =>
                pendingText.test(text?.trim().replace(/\s+/g, ' ') ?? ''),
            )),
      );

    const signals: Signal[] = [];
    const labels = [
      'Incognito Mode',
      'Bot',
      'VPN',
      'Browser Tampering',
      'Developer Tools',
      'Virtual Machine',
      'Privacy Settings',
      'IP Blocklist',
      'Proxy Detection',
      'Rare Device',
    ];
    for (const row of table?.rows ?? []) {
      const [rowLabel, rowValue] = row.cells.length
        ? [row.cells[0]?.innerText, row.cells[1]?.innerText]
        : (/^([^:|]+)[:|](.*)$/s
            .exec(row.getAttribute('aria-label') ?? '')
            ?.slice(1) ?? []);
      const name = rowLabel
        ?.trim()
        .replace(/[‐‑–—]/g, '-')
        .toLowerCase();
      const label = labels.find((label) => label.toLowerCase() === name);
      if (!label || !row.getClientRects().length) {
        continue;
      }
      const value =
        rowValue
          ?.trim()
          .toLowerCase()
          .replace(/^[\p{S}\uFE0F\u200D\s]+|[\p{S}\uFE0F\u200D\s]+$/gu, '') ??
        '';
      let state: Signal['state'] = 'unknown';
      if (!row.closest(busy)) {
        if (
          [
            'no',
            'false',
            'not detected',
            'not a bot',
            'you are not a bot',
            `${name} not detected`,
            `no ${name} detected`,
          ].includes(value)
        ) {
          state = 'clear';
        } else if (
          [
            'yes',
            'true',
            'detected',
            'you are a bot',
            'bot detected',
            'automation detected',
            'tampering detected',
            `${name} detected`,
          ].includes(value) ||
          (label === 'VPN' &&
            /^you are using a vpn(?: 🌐)?(?: \(timezone mismatch\))?$/.test(
              value,
            ))
        ) {
          state = 'detected';
        } else if (label === 'Proxy Detection') {
          const proxy =
            /^your ip is used by (?:a |an )?(?:residential|public|datacenter|data center|mobile) proxy(?: \(confidence: (low|medium|high), ml score: [\d.]+\))?$/.exec(
              value,
            );
          if (proxy) {
            state = proxy[1] === 'low' ? 'advisory' : 'detected';
          }
        }
      }
      signals.push({ label, state });
    }
    return { tableFound: !!table, loading, signals };
  },
  verdict({ tableFound, loading, signals: readSignals }) {
    if (!tableFound) {
      return pending('The desktop SMART SIGNALS table is absent.');
    }
    // This signal measures how often the machine visits the site.
    const signals = readSignals.filter(
      ({ label }) => label !== HIGH_ACTIVITY_DEVICE,
    );
    const details = Object.fromEntries(
      signals.map(({ label, state }) => [label, state]),
    );
    const advisory = details['Proxy Detection'] === 'advisory';
    const context = {
      details,
      ...(advisory && { warnings: [lowConfidenceWarning] }),
    };
    const detected = signals.find(({ state }) => state === 'detected');
    if (detected && !loading) {
      return { ...fail(detected.label + ' reports detection.'), ...context };
    }
    const accepted = new Set(
      signals
        .filter(
          ({ label, state }) =>
            state === 'clear' ||
            (label === 'Proxy Detection' && state === 'advisory'),
        )
        .map(({ label }) => label),
    );
    if (
      loading ||
      signals.length !== clear.length ||
      clear.some(({ label }) => !accepted.has(label))
    ) {
      return {
        ...pending('Desktop SMART SIGNALS are incomplete or unknown.'),
        ...context,
      };
    }
    return {
      ...pass(
        advisory
          ? 'Desktop SMART SIGNALS pass with a low-confidence proxy warning.'
          : clearReason,
      ),
      ...context,
    };
  },
  examples: [
    [
      { tableFound: true, loading: false, signals: clear },
      'PASS',
      'All 10 desktop SMART SIGNALS',
    ],
    [
      {
        tableFound: true,
        loading: false,
        signals: [{ label: HIGH_ACTIVITY_DEVICE, state: 'detected' }, ...clear],
      },
      'PASS',
      'All 10 desktop SMART SIGNALS',
    ],
    [
      {
        tableFound: true,
        loading: false,
        signals: [
          { label: HIGH_ACTIVITY_DEVICE, state: 'detected' },
          ...clear.map((signal): Signal =>
            signal.label === 'Bot' ? { ...signal, state: 'detected' } : signal,
          ),
        ],
      },
      'FAIL',
      'Bot reports detection.',
    ],
    [
      {
        tableFound: true,
        loading: false,
        signals: clear.map((signal): Signal =>
          signal.label === 'Proxy Detection'
            ? { ...signal, state: 'advisory' }
            : signal,
        ),
      },
      'PASS',
      'low-confidence proxy warning',
      { warnings: [lowConfidenceWarning] },
    ],
    [
      { tableFound: false, loading: false, signals: [] },
      'INCONCLUSIVE',
      'table is absent',
    ],
    [
      // The current section has a visible status named "Loading".
      { tableFound: true, loading: true, signals: clear },
      'INCONCLUSIVE',
      'incomplete or unknown',
    ],
    [
      { tableFound: true, loading: false, signals: clear.slice(1) },
      'INCONCLUSIVE',
      'incomplete or unknown',
    ],
    [
      {
        tableFound: true,
        loading: false,
        signals: [
          { label: 'Bot', state: 'unknown' },
          ...clear.filter(({ label }) => label !== 'Bot'),
        ],
      },
      'INCONCLUSIVE',
      'incomplete or unknown',
    ],
    [
      {
        tableFound: true,
        loading: false,
        signals: [...clear.slice(1), clear[1]!],
      },
      'INCONCLUSIVE',
      'incomplete or unknown',
    ],
    ...clear.slice(1).map(({ label }): [Signals, 'INCONCLUSIVE'] => [
      {
        tableFound: true,
        loading: false,
        signals: clear.filter((signal) => signal.label !== label),
      },
      'INCONCLUSIVE',
    ]),
    [
      {
        tableFound: true,
        loading: false,
        signals: [
          { label: 'Bot', state: 'detected' },
          ...clear.filter(({ label }) => label !== 'VPN' && label !== 'Bot'),
        ],
      },
      'FAIL',
    ],
    ...([false, true] as const).map(
      (detected): [Signals, 'INCONCLUSIVE' | 'FAIL'] => [
        {
          tableFound: true,
          loading: false,
          signals: clear
            .filter(({ label }) => detected || label !== 'Bot')
            .map((signal) =>
              signal.label === 'Proxy Detection'
                ? { ...signal, state: 'advisory' }
                : signal.label === 'Bot'
                  ? { ...signal, state: 'detected' }
                  : signal,
            ),
        },
        detected ? 'FAIL' : 'INCONCLUSIVE',
      ],
    ),
    [
      {
        tableFound: true,
        loading: false,
        signals: [...clear, { label: 'Bot', state: 'detected' }],
      },
      'FAIL',
      'Bot reports detection.',
    ],
  ],
});
