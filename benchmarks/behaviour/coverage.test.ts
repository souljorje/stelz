import { expect, test } from 'bun:test';

import type { Cadence, WindowState } from './coverage-page.ts';
import { coverageEvidence } from './coverage.ts';
import { sampleMs } from './tasks.ts';

const probe: WindowState = {
  focused: false,
  visible: true,
  x: 0,
  y: 100,
  outerWidth: 800,
  outerHeight: 700,
  innerWidth: 800,
  innerHeight: 600,
  viewportX: 0,
  viewportY: 160,
  probeOpener: false,
  screenWidth: 1600,
  screenHeight: 1000,
  pixelRatio: 2,
};

function sample(bounds: WindowState): Cadence {
  return {
    start: bounds,
    end: bounds,
    elapsedMs: sampleMs,
    startedAtUnixMs: 1,
    rafCount: 0,
    timerCount: 0,
    focusChanges: 0,
    visibilityChanges: 0,
  };
}

test.each([
  { y: 0, height: 150, minimum: 0, status: 'inconclusive' },
  { y: 0, height: 460, minimum: 0.5, status: 'inconclusive' },
  { y: 90, height: 700, minimum: 1, status: 'verified' },
])(
  'requires full viewport overlap (minimum $minimum)',
  ({ y, height, minimum, status }) => {
    const cover = sample({
      ...probe,
      focused: true,
      y,
      outerHeight: height,
      innerHeight: height - 50,
      viewportY: y + 50,
      probeOpener: true,
    });
    const evidence = coverageEvidence('covered', sample(probe), cover);
    expect(evidence.overlap.start!.areaCssPx2).toBeGreaterThan(0);
    expect(evidence.overlap.start!.minViewportFraction).toBe(minimum);
    expect(evidence.status).toBe(status);
  },
);

test('full overlap alone does not verify a covered window', () => {
  const cover = sample({
    ...probe,
    x: -10,
    y: 90,
    outerWidth: 820,
    viewportX: 0,
    viewportY: 140,
    innerHeight: 650,
  });
  const result = coverageEvidence(
    'covered',
    sample({ ...probe, focused: true }),
    cover,
  );
  expect(result.overlap.start?.minViewportFraction).toBe(1);
  expect(result.status).toBe('inconclusive');
  expect(result.reasons).toContain('distinct_native_popup_unverified');
  expect(result.reasons).toContain('probe_focus_unverified');
  expect(result.reasons).toContain('cover_focus_unverified');
});
