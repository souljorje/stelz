import {
  type Assessment,
  fail,
  pass,
  pending,
  site,
} from '#benchmarks/public-sites/site.ts';

const applicable = [
  'navigatorWebdriver',
  'viewport',
  'pwInitScripts',
  'platformMismatch',
  'mobileEmulation',
  'bypassCsp',
  'popupBlocking',
  'nativeTampering',
  'workerConsistency',
] as const;
const hooks = [
  'sourceUrlLeak',
  'mainWorldExecution',
  'exposeFunctionLeak',
] as const;
const skipped = [
  'dummyFn',
  'runtimeEnableLeak',
  'useragent',
  'documentInterception',
  'ipcFloodingProtection',
  'storagePartitioning',
  'cdpBindingGlobals',
  'headless',
] as const;
export const REBROWSER_FAILURE_LABELS = [...applicable, ...hooks] as const;
const probes = [...REBROWSER_FAILURE_LABELS, ...skipped];
type Probe = (typeof probes)[number] | 'unknown';
type Rating = -1 | 0 | 0.5 | 1 | null;
type Detection = { name: Probe; rating: Rating; untriggered?: boolean };

const clear: Detection[] = [
  ...applicable.map((name): Detection => ({ name, rating: -1 })),
  ...hooks.map((name): Detection => ({ name, rating: 0, untriggered: true })),
  ...skipped.map((name): Detection => ({
    name,
    rating:
      /^(?:runtimeEnableLeak|ipcFloodingProtection|cdpBindingGlobals|headless)$/.test(
        name,
      )
        ? -1
        : 0,
  })),
];
const withRating = (probe: Probe, rating: Rating, untriggered = false) =>
  clear.map((result) =>
    result.name === probe ? { ...result, rating, untriggered } : result,
  );

const native = (rating: Rating) =>
  rating === null
    ? 'native rating unknown'
    : `native ${{ '-1': '🟢', 0: '⚪️', 0.5: '🟡', 1: '🔴' }[rating]} rating=${rating}`;

export default site({
  id: 'rebrowser',
  name: 'Rebrowser',
  checks: 'Browser automation signals',
  url: 'https://bot-detector.rebrowser.net/',
  // These rows appear when the detector publishes its asynchronous results.
  steps: [
    { waitFor: { text: 'bypassCsp' } },
    { waitFor: { text: 'nativeTampering' } },
    { waitFor: { text: 'workerConsistency' } },
  ],
  mode: 'once',
  read: (): Detection[] | null => {
    // Read the rendered result in the isolated world. The page hooks getElementById.
    const results = document.querySelectorAll<HTMLTextAreaElement>(
      'textarea#detections-json',
    );
    const result = results[0];
    const names = [
      'navigatorWebdriver',
      'viewport',
      'pwInitScripts',
      'platformMismatch',
      'mobileEmulation',
      'bypassCsp',
      'popupBlocking',
      'nativeTampering',
      'workerConsistency',
      'sourceUrlLeak',
      'mainWorldExecution',
      'exposeFunctionLeak',
      'dummyFn',
      'runtimeEnableLeak',
      'useragent',
      'documentInterception',
      'ipcFloodingProtection',
      'storagePartitioning',
      'cdpBindingGlobals',
      'headless',
    ];
    if (
      results.length !== 1 ||
      !result?.getClientRects().length ||
      result.closest('[aria-busy="true"]') ||
      result.previousElementSibling?.textContent?.trim() !== 'JSON'
    ) {
      return null;
    }
    const section = [...document.querySelectorAll('h1,h2')].findLast(
      (heading) =>
        heading.compareDocumentPosition(result) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    );
    if (
      section?.tagName !== 'H1' ||
      section.parentElement !== result.parentElement ||
      section.textContent?.replace(/^[\p{S}\p{P}\uFE0F\s]+/u, '').trim() !==
        'rebrowser-bot-detector'
    ) {
      return null;
    }
    try {
      const detections: unknown = JSON.parse(result.value);
      if (!Array.isArray(detections)) {
        return null;
      }
      return detections.map((item): Detection => {
        const name = names.includes(item?.type) ? item.type : 'unknown';
        const rating = [-1, 0, 0.5, 1].includes(item?.rating)
          ? item.rating
          : null;
        const note =
          typeof item?.note === 'string'
            ? item.note.replace(/<[^>]*>/g, '').trim()
            : '';
        const untriggered =
          (name === 'sourceUrlLeak' &&
            /^Call document\.getElementById\(['"]detections-json['"]\) to test sourceUrl leak\./.test(
              note,
            )) ||
          (name === 'mainWorldExecution' &&
            /^Call document\.getElementsByClassName\(['"]div['"]\) to trigger this test\./.test(
              note,
            )) ||
          (name === 'exposeFunctionLeak' &&
            /^No window\.exposedFn\. Use page\.exposeFunction to trigger this test\./.test(
              note,
            ));
        return { name, rating, untriggered };
      });
    } catch {
      return null;
    }
  },
  verdict(reading) {
    if (!reading) {
      return pending(
        'The native Rebrowser result is missing, busy, or invalid.',
      );
    }
    const details: Record<string, string> = {};
    const warnings: string[] = [];
    let clear = 0,
      advisory = 0,
      failed = 0,
      skippedCount = 0,
      unverified = 0;
    for (const name of [...probes, 'unknown'] as const) {
      const results = reading.filter((result) => result.name === name);
      if (name === 'unknown' && !results.length) {
        continue;
      }
      const rating = results[0]?.rating ?? null;
      const state = results.length
        ? results.map(({ rating }) => native(rating)).join(' | ')
        : 'native result missing';
      const excluded = skipped.some((probe) => name === probe);
      const untriggered =
        hooks.some((probe) => name === probe) &&
        (!results.length || results[0]?.untriggered);
      let status: 'SKIPPED' | 'UNVERIFIED' | 'PASS' | 'WARNING' | 'FAIL';
      if (name === 'unknown' || results.length > 1) {
        unverified++;
        status = 'UNVERIFIED';
        if (
          !excluded &&
          name !== 'unknown' &&
          results.some(
            ({ rating, untriggered }) => rating === 1 && !untriggered,
          )
        ) {
          failed++;
        }
      } else if (excluded || untriggered) {
        skippedCount++;
        status = 'SKIPPED';
      } else if (rating === -1) {
        clear++;
        status = 'PASS';
      } else if (rating === 0.5) {
        advisory++;
        status = 'WARNING';
        warnings.push(name + ' reports a native advisory.');
      } else if (rating === 1) {
        failed++;
        status = 'FAIL';
      } else {
        unverified++;
        status = 'UNVERIFIED';
      }
      details[name] = status + '; ' + state;
    }
    const completed = clear + advisory + failed;
    const coverage = `${completed} applicable checks completed (${clear} clear, ${advisory} advisory, ${failed} detection).`;
    details.coverage =
      coverage +
      ` ${skippedCount} probes skipped, ${unverified} probes unverified.`;
    const result = failed
      ? fail(
          'An applicable Rebrowser check reports native detection. ' + coverage,
        )
      : unverified
        ? pending(
            'Applicable Rebrowser results are missing, pending, or unknown. ' +
              coverage,
          )
        : pass(
            'All applicable completed Rebrowser checks report no native detection. ' +
              coverage,
          );
    return { ...result, details, ...(warnings.length && { warnings }) };
  },
  examples: [
    [
      clear,
      'PASS',
      '9 applicable checks completed (9 clear, 0 advisory, 0 detection)',
      {
        details: {
          navigatorWebdriver: 'PASS; native 🟢 rating=-1',
          sourceUrlLeak: 'SKIPPED; native ⚪️ rating=0',
          headless: 'SKIPPED; native 🟢 rating=-1',
        },
      },
    ],
    [
      withRating('popupBlocking', 0.5),
      'PASS',
      '9 applicable checks completed (8 clear, 1 advisory, 0 detection)',
      {
        warnings: ['popupBlocking reports a native advisory.'],
        details: { popupBlocking: 'WARNING; native 🟡 rating=0.5' },
      },
    ],
    [
      [...clear, { name: 'popupBlocking', rating: 1 }],
      'FAIL',
      'reports native detection',
    ],
    ...applicable.flatMap((probe): [Detection[], Assessment['verdict']][] => [
      [withRating(probe, -1), 'PASS'],
      [withRating(probe, 0.5), 'PASS'],
      [withRating(probe, 1), 'FAIL'],
      [clear.filter(({ name }) => name !== probe), 'INCONCLUSIVE'],
    ]),
    ...skipped.flatMap((probe): [Detection[], 'PASS'][] =>
      ([-1, 0, 0.5, 1] as const).map((rating) => [
        withRating(probe, rating),
        'PASS',
      ]),
    ),
    ...hooks.flatMap((probe): [Detection[], Assessment['verdict']][] => [
      ...([-1, 0, 0.5, 1] as const).map((rating): [Detection[], 'PASS'] => [
        withRating(probe, rating, true),
        'PASS',
      ]),
      [withRating(probe, -1), 'PASS'],
      [withRating(probe, 0.5), 'PASS'],
      [withRating(probe, 1), 'FAIL'],
      [withRating(probe, 0), 'INCONCLUSIVE'],
    ]),
    [
      withRating('workerConsistency', 0),
      'INCONCLUSIVE',
      'missing, pending, or unknown',
    ],
    [
      withRating('workerConsistency', null),
      'INCONCLUSIVE',
      'missing, pending, or unknown',
    ],
    [null, 'INCONCLUSIVE', 'result is missing, busy, or invalid'],
    [clear.slice(0, applicable.length), 'PASS'],
    [clear.slice(applicable.length), 'INCONCLUSIVE'],
    [[], 'INCONCLUSIVE'],
    [
      withRating('navigatorWebdriver', 1).filter(
        ({ name }) => name !== 'workerConsistency',
      ),
      'FAIL',
    ],
    [[...clear, clear[0]!], 'INCONCLUSIVE', 'missing, pending, or unknown'],
    [
      [...clear, { name: 'navigatorWebdriver', rating: 1 }],
      'FAIL',
      'reports native detection',
    ],
    [
      [...clear, { name: 'unknown', rating: -1 }],
      'INCONCLUSIVE',
      'missing, pending, or unknown',
    ],
  ],
});
