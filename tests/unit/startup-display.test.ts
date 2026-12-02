import { expect, test } from 'bun:test';

import { parseNetWorkArea } from '../../src/browser/startup-display.ts';

test.each([
  [
    '_NET_WORKAREA(CARDINAL) = 0, 32, 1920, 1048, 0, 32, 1920, 1048\n',
    { left: 0, top: 32, width: 1920, height: 1048 },
  ],
  [
    '_NET_WORKAREA(CARDINAL) = 0, 0, 1366, 768\n',
    { left: 0, top: 0, width: 1366, height: 768 },
  ],
])('the X11 work area is the first desktop: %p', (output, frame) => {
  expect(parseNetWorkArea(output)).toEqual(frame);
});

test.each([
  ['_NET_WORKAREA:  not found.\n'],
  ["xprop:  unable to open display ''\n"],
  ['_NET_WORKAREA(CARDINAL) = 0, 32\n'],
])('a missing X11 work area is refused: %p', (output) => {
  expect(() => parseNetWorkArea(output)).toThrow();
});
