import { expect, test } from 'bun:test';

import { createRecorder } from './recorder.ts';
import { taskSample } from './validate.ts';

test('records click approach, typing and held drag timings without raw input', () => {
  const recorder = createRecorder();
  recorder.pageInput(5);
  recorder.lifecycle('load', 10, true);
  recorder.pageInput(50);
  recorder.move({ x: 500, y: 80, at: 50 }, true);
  recorder.pageInput(350);
  recorder.move({ x: 37, y: 16, at: 350 }, true);
  recorder.move({ x: 37, y: 20, at: 355 }, true);
  recorder.down({ x: 40, y: 20, at: 360 }, true, true);
  recorder.up({ x: 40, y: 20, at: 367 }, true);
  recorder.click(368, true, 1);
  const click = recorder.finish(368);
  expect(click.events.pointermove).toEqual({ count: 2, trusted: 2 });
  expect(click.measures.approachMoves?.median).toBe(2);
  expect(click.measures.approachPath?.median).toBe(7);
  expect(click.measures.approachDuration?.median).toBe(10);
  expect(click.measures.approachAverageSpeed?.median).toBe(700);
  expect(click.measures.approachStraightness?.median).toBe(5 / 7);
  expect(click.measures.clickOffset?.median).toBe(1);
  expect(click.measures.buttonHold?.median).toBe(7);
  expect(click.measures.loadToFirstPageInput?.median).toBe(40);
  expect(click.measures.loadToFirstInput?.median).toBe(340);
  expect(click.measures.duration?.median).toBe(18);
  expect(click.measures.actionGap).toBeUndefined();

  recorder.key('keydown', 380, true, 'transient-key-identity');
  recorder.key('keyup', 400, true, 'transient-key-identity');
  const typed = recorder.finish(400);
  expect(typed.measures.actionGap?.median).toBe(12);
  expect(typed.measures.loadToFirstInput?.median).toBe(370);
  expect(typed.measures.loadToFirstPageInput).toBeUndefined();
  expect(typed.measures.keyHold?.median).toBe(20);
  expect(typed.events.input).toEqual({ count: 0, trusted: 0 });
  expect(JSON.stringify(typed)).not.toContain('transient-key-identity');
  const safe = taskSample({ ...typed, value: 'private-field-value' });
  expect(safe).not.toHaveProperty('value');

  for (let index = 0; index < 4; index++) {
    recorder.finish(450);
  }
  recorder.move({ x: 500, y: 80, at: 500 }, true);
  recorder.down({ x: 40, y: 20, at: 510 }, true, true);
  recorder.move({ x: 50, y: 20, at: 520 }, true);
  recorder.move({ x: 70, y: 20, at: 530 }, true);
  recorder.up({ x: 70, y: 20, at: 550 }, true);
  recorder.move({ x: 400, y: 0, at: 551 }, true);
  const dragged = recorder.finish(551);
  expect(dragged.events.pointermove?.count).toBe(2);
  expect(dragged.measures.dragPath?.median).toBe(30);
  expect(dragged.measures.dragDuration?.median).toBe(40);
  expect(dragged.measures.dragAverageSpeed?.median).toBe(750);
  expect(dragged.measures.dragSegmentSpeed).toEqual({
    count: 2,
    min: 1000,
    median: 1500,
    max: 2000,
  });
  expect(JSON.stringify([click, dragged])).not.toMatch(/"x"|"y"|"at"/);
});

test('has no approach speed or straightness when time and distance are zero', () => {
  const recorder = createRecorder();
  const point = { x: 40, y: 20, at: 25 };
  recorder.move(point, true);
  recorder.down(point, true, true);
  const click = recorder.finish(30);
  expect(click.measures.approachMoves?.median).toBe(1);
  expect(click.measures.approachAverageSpeed).toBeUndefined();
  expect(click.measures.approachStraightness).toBeUndefined();
});
