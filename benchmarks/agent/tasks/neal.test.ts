import { expect, test } from 'bun:test';

import { neal, nealClock, nealLevel, nealObservation } from './neal.ts';

test('only a new highest level extends the three-minute stall deadline', () => {
  const clock = nealClock(0, 1000);
  clock.observe({ type: 'navigation', at: 10 });
  clock.observe({ type: 'level', at: 20, level: 1 });
  clock.observe({ type: 'level', at: 1000, level: 2 });
  clock.observe({ type: 'level', at: 160000, level: 1 });
  clock.observe({ type: 'level', at: 175000, level: 2 });
  expect(clock.tick(180999)).toBeUndefined();
  expect(clock.tick(181000)).toBe('stalled');
  clock.observe({ type: 'left-page', at: 181001 });
  expect(clock.result()).toMatchObject({ reason: 'stalled', highestLevel: 2 });
});

test('an earlier exit from the game origin wins over a later deadline', () => {
  const clock = nealClock(0, 1000);
  clock.observe({ type: 'navigation', at: 10 });
  clock.observe({ type: 'left-page', at: 12 });
  expect(clock.tick(240000)).toBe('left-page');
});

test('the level reader requires one unambiguous level on the game origin', () => {
  const page = {
    url: neal.startUrl,
    truncated: false,
    snapshot: '- heading "Level 2: Shapes"',
  };
  expect(nealLevel(nealObservation(page)!)).toBe(2);
  expect(
    nealObservation({ ...page, url: 'https://outside.example/' }),
  ).toBeUndefined();
  expect(
    nealLevel(
      nealObservation({
        ...page,
        snapshot: page.snapshot + '\n- heading "Level 3: Text"',
      })!,
    ),
  ).toBeNull();
});
