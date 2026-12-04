import { describe, expect, test } from 'bun:test';

import { assessSnapshot } from '../verdicts.ts';
import rebrowser from './rebrowser.ts';

const assessRebrowser = (snapshot: string) =>
  assessSnapshot(rebrowser, snapshot);

describe('rebrowser native JSON', () => {
  type Result = { type: string; rating?: unknown; note?: string };
  const automatic = [
    'navigatorWebdriver',
    'viewport',
    'pwInitScripts',
    'platformMismatch',
    'mobileEmulation',
    'bypassCsp',
    'popupBlocking',
    'nativeTampering',
    'workerConsistency',
  ];
  const chromium = [
    'runtimeEnableLeak',
    'useragent',
    'documentInterception',
    'ipcFloodingProtection',
    'storagePartitioning',
    'cdpBindingGlobals',
    'headless',
  ];
  const hookNotes: Record<string, string> = {
    sourceUrlLeak:
      "Call <code>document.getElementById('detections-json')</code> to test sourceUrl leak.",
    mainWorldExecution:
      "Call <code>document.getElementsByClassName('div')</code> to trigger this test.",
    exposeFunctionLeak:
      'No <code>window.exposedFn</code>. Use <code>page.exposeFunction</code> to trigger this test.',
  };
  const hooks = Object.keys(hookNotes);
  // Shape of a native Camoufox run: Chromium-only probes and untriggered hooks are not applicable, one automatic check is advisory.
  const captured: Result[] = [
    {
      type: 'dummyFn',
      rating: 0,
      note: 'Call <code>window.dummyFn()</code> to test main world access.',
    },
    ...hooks.map((type) => ({ type, rating: 0, note: hookNotes[type] })),
    ...chromium.map((type) => ({
      type,
      rating: type === 'ipcFloodingProtection' ? 1 : -1,
      note: 'Chromium only.',
    })),
    ...automatic.map((type) => ({
      type,
      rating: type === 'popupBlocking' ? 0.5 : -1,
      note:
        type === 'popupBlocking'
          ? '\n <div>A page script opened a popup without a click. Chrome runs with <code>--disable-popup-blocking</code>.</div>\n <div>Use <a href="https://example.invalid">rebrowser-patches</a>.</div>\n '
          : 'No detection.',
    })),
  ];
  const title = '- heading "🕵️ rebrowser-bot-detector" [level=1]';
  const area = (value: unknown) =>
    `- heading "JSON" [level=3]\n- textbox [e4]: ${JSON.stringify(JSON.stringify(value))}`;
  const page = (value: unknown = captured) => `${title}\n${area(value)}`;
  const change = (name: string, update: Partial<Result>) =>
    captured.map((result) =>
      result.type === name ? { ...result, ...update } : result,
    );
  const assess = (value: unknown) => assessRebrowser(page(value));
  const indent = (text: string) => text.replace(/^/gm, '  ');

  test('scores the native Camoufox JSON with explicit partial coverage', () => {
    const result = assess(captured);
    expect(result.verdict).toBe('PASS');
    expect(result.reason).toContain(
      '9 applicable checks completed (8 clear, 1 advisory, 0 detection)',
    );
    expect(result.reason).toContain('Partial coverage: 11 probes skipped');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings![0]).toContain(
      'popupBlocking: A page script opened a popup without a click.',
    );
    expect(result.details.popupBlocking).toContain(
      'WARNING; native 🟡 rating=0.5',
    );
    expect(result.details.ipcFloodingProtection).toContain(
      'SKIPPED; native 🔴 rating=1',
    );
    expect(result.details.ipcFloodingProtection).toContain(
      'Firefox rate limits differ',
    );
    expect(result.details.headless).toContain(
      'does not verify Firefox headless behavior',
    );
    expect(result.details.platformMismatch).toContain(
      'Chromium client hints and color checks are not verified',
    );
    for (const name of [...chromium, ...hooks, 'dummyFn']) {
      expect(result.details[name]).toStartWith('SKIPPED;');
    }
    expect(Object.keys(result.details)).toHaveLength(21);
    expect(
      assess(change('popupBlocking', { rating: -1 })).warnings,
    ).toBeUndefined();
  });

  test('applicable checks: native green passes, yellow warns, red fails, and missing results are inconclusive', () => {
    for (const name of automatic) {
      const clear = assess(change(name, { rating: -1, note: 'No detection.' }));
      expect(clear.verdict).toBe('PASS');
      expect(clear.details[name]).toContain('PASS; native 🟢 rating=-1');
      const detected = assess(
        change(name, { rating: 1, note: 'Native detection.' }),
      );
      expect(detected.verdict).toBe('FAIL');
      expect(detected.details[name]).toContain('FAIL; native 🔴 rating=1');
      const advisory = assess(
        change(name, { rating: 0.5, note: 'A native advisory.' }),
      );
      expect(advisory.verdict).toBe('PASS');
      expect(advisory.warnings).toContain(`${name}: A native advisory.`);
      expect(advisory.details[name]).toContain('WARNING; native 🟡 rating=0.5');
      const missing = assess(captured.filter((result) => result.type !== name));
      expect(missing.verdict).toBe('INCONCLUSIVE');
      expect(missing.details[name]).toContain('native result missing');
    }
    expect(
      assess(
        change('navigatorWebdriver', { rating: 1 }).filter(
          (result) => result.type !== 'workerConsistency',
        ),
      ).verdict,
    ).toBe('FAIL');
  });

  test('missing, pending, or unknown ratings are inconclusive', () => {
    for (const rating of [
      undefined,
      null,
      0,
      '-1',
      'pending',
      0.25,
      2,
      false,
    ]) {
      const result = assess(
        change('workerConsistency', {
          rating,
          note: 'The test failed to run.',
        }),
      );
      expect(result.verdict).toBe('INCONCLUSIVE');
      expect(result.details.workerConsistency).toStartWith('UNVERIFIED;');
      expect(result.details.workerConsistency).toContain(
        `rating=${JSON.stringify(rating) ?? 'missing'}`,
      );
    }
  });

  test('skipped Chromium probes and untriggered hooks never become applicable passes or failures', () => {
    for (const name of chromium) {
      for (const rating of [-1, 0, 0.5, 1]) {
        const result = assess(change(name, { rating }));
        expect(result.verdict).toBe('PASS');
        expect(result.details[name]).toStartWith('SKIPPED;');
        expect(result.details[name]).toContain(`rating=${rating}`);
        if (rating === 0.5) {
          expect(
            result.warnings!.some((warning) => warning.startsWith(`${name}:`)),
          ).toBe(true);
        }
      }
    }
    for (const name of hooks) {
      const untriggered = assess(change(name, { rating: -1 }));
      expect(untriggered.verdict).toBe('PASS');
      expect(untriggered.details[name]).toContain(
        'SKIPPED; native 🟢 rating=-1',
      );
      expect(untriggered.details[name]).toContain('was not triggered');
      for (const rating of [-1, 0.5, 1]) {
        const result = assess(
          change(name, { rating, note: 'The hook completed.' }),
        );
        expect(result.verdict).toBe(rating === 1 ? 'FAIL' : 'PASS');
        expect(result.details[name]).toStartWith(
          rating === 1 ? 'FAIL;' : rating === 0.5 ? 'WARNING;' : 'PASS;',
        );
      }
      expect(
        assess(change(name, { rating: 0, note: 'Loading the hook result.' }))
          .verdict,
      ).toBe('INCONCLUSIVE');
    }
  });

  test('the nine automatic checks suffice, absent hooks stay unverified, and no applicable coverage is inconclusive', () => {
    const result = assess(
      captured.filter((result) => automatic.includes(result.type)),
    );
    expect(result.verdict).toBe('PASS');
    for (const name of hooks) {
      expect(result.details[name]).toContain('native result missing');
    }
    for (const detections of [
      [],
      captured.filter((result) => !automatic.includes(result.type)),
    ]) {
      const none = assess(detections);
      expect(none.verdict).toBe('INCONCLUSIVE');
      expect(none.details.coverage).toContain('0 applicable checks completed');
    }
  });

  test('reads only the actual JSON area of the detector page', () => {
    const example = JSON.stringify(change('navigatorWebdriver', { rating: 1 }));
    expect(
      assessRebrowser(
        `${title}\n- textbox "Example results": ${JSON.stringify(example)}\n- code: ${JSON.stringify(example)}\n${area(captured)}`,
      ).verdict,
    ).toBe('PASS');
    const json = JSON.stringify(captured, null, 2);
    expect(
      assessRebrowser(
        `${title}\n- heading "JSON" [level=3]\n- textbox [e4]: |-\n${indent(json)}`,
      ).verdict,
    ).toBe('PASS');
    expect(
      assessRebrowser(
        `${title}\n- heading "JSON" [level=3]\n- textbox [e4]: '${JSON.stringify(captured).replace(/'/g, "''")}'`,
      ).verdict,
    ).toBe('PASS');
    for (const snapshot of [
      JSON.stringify(captured),
      `- text: ${JSON.stringify(JSON.stringify(captured))}`,
      area(captured),
      `- heading "Other detector" [level=1]\n${area(captured)}`,
      `${title}\n- textbox: ${JSON.stringify(JSON.stringify(captured))}`,
      `${title}\n- heading "Example results" [level=2]\n${area(captured)}`,
      `${title}\n- heading "How to properly run the tests?" [level=2]\n${area(captured)}`,
      `${title}\n- region "Sample results":\n${indent(area(captured))}`,
      `${title}\n- code:\n${indent(area(captured))}`,
      `- paragraph: |\n${indent(page())}`,
      `${title}\n- contentinfo:\n${indent(area(captured))}`,
      page().replace('[e4]', '[e4] [busy]'),
      `${page()}\n${area(captured)}`,
      `${title}\n- heading "JSON" [level=3]\n- textbox: "not JSON"`,
      page({ detections: captured }),
      page([null]),
      page([{}]),
    ]) {
      expect(assessRebrowser(snapshot).verdict).toBe('INCONCLUSIVE');
    }
  });

  test('unknown probes and duplicate results cannot silently pass', () => {
    const unknown = assess([
      ...captured,
      { type: 'futureProbe', rating: -1, note: 'No leak.' },
    ]);
    expect(unknown.verdict).toBe('INCONCLUSIVE');
    expect(unknown.details.futureProbe).toContain(
      'Probe applicability is unknown',
    );
    const webdriver = captured.find(
      (result) => result.type === 'navigatorWebdriver',
    )!;
    expect(assess([...captured, webdriver]).verdict).toBe('INCONCLUSIVE');
    expect(
      assess([
        ...captured,
        { ...webdriver, rating: 1, note: 'Automation detected.' },
      ]).verdict,
    ).toBe('FAIL');
  });
});
