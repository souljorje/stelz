import { execFileSync } from 'node:child_process';

import type { Fingerprint } from './fingerprint.ts';

export type StartupFrame = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type DisplayPin = { config: Fingerprint; startupFrame?: StartupFrame };
/** Platforms with a startup geometry contract. Linux needs an X11 display, also XWayland. */
export const STARTUP_GEOMETRY_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(
  ['darwin', 'linux'],
);

const dimension = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function readStartupFrame(value: unknown): StartupFrame | undefined {
  if (value === undefined) {
    return;
  }
  const frame = value as StartupFrame | null;
  if (
    !frame ||
    !Number.isSafeInteger(frame.left) ||
    frame.left < 0 ||
    !Number.isSafeInteger(frame.top) ||
    frame.top < 0 ||
    !dimension(frame.width) ||
    !dimension(frame.height)
  ) {
    throw Error('The pinned startup window is invalid.');
  }
  const { left, top, width, height } = frame;
  return { left, top, width, height };
}

/** Read the first desktop's work area from `xprop -root _NET_WORKAREA` output. */
export function parseNetWorkArea(output: string): StartupFrame {
  const values = (/=\s*([\d,\s]+)$/m.exec(output)?.[1] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map(Number);
  if (values.length < 4) {
    throw Error('The X11 work area is unavailable. Check DISPLAY and xprop.');
  }
  const [left, top, width, height] = values;
  return readStartupFrame({ left, top, width, height })!;
}
export function readNativeWorkArea(): StartupFrame {
  if (process.platform === 'linux') {
    // X11 and XWayland publish the work area on the root window. A Wayland client cannot read it.
    return parseNetWorkArea(
      execFileSync('xprop', ['-root', '_NET_WORKAREA'], {
        encoding: 'utf8',
        timeout: 2000,
      }),
    );
  }
  const output = execFileSync(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      `ObjC.import('AppKit');
     const screens = $.NSScreen.screens;
     if (!screens.count) throw Error('No primary display.');
     const screen = screens.objectAtIndex(0), area = screen.visibleFrame;
     const screenHeight = screen.frame.size.height;
     const left = Math.ceil(area.origin.x);
     const top = Math.ceil(screenHeight - area.origin.y - area.size.height);
     JSON.stringify({ left, top,
       width: Math.floor(area.origin.x + area.size.width) - left,
       height: Math.floor(screenHeight - area.origin.y) - top
     });`,
    ],
    { encoding: 'utf8', timeout: 2000 },
  );
  return readStartupFrame(JSON.parse(output))!;
}

function displayTuple({ config, startupFrame }: DisplayPin) {
  return JSON.stringify([
    config['screen.width'],
    config['screen.height'],
    config['screen.availWidth'],
    config['screen.availHeight'],
    startupFrame?.width ?? config['window.outerWidth'],
    startupFrame?.height ?? config['window.outerHeight'],
  ]);
}

// Firefox reports a 25 px top inset on macOS and 0 on Linux X11. Leave room on one axis for a normal window.
const availTop = process.platform === 'linux' ? 0 : 25;
const zoomMargin = 16;

function startupBounds(config: Fingerprint, native: StartupFrame) {
  const availWidth = config['screen.availWidth'],
    availHeight = config['screen.availHeight'];
  if (!dimension(availWidth) || !dimension(availHeight)) {
    throw Error('The macOS sample has no usable work area.');
  }
  return {
    left: native.left,
    top: Math.max(availTop, native.top),
    right: Math.min(availWidth, native.left + native.width),
    bottom: Math.min(availTop + availHeight, native.top + native.height),
  };
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const nearMaximized = (width: number, height: number, native: StartupFrame) =>
  native.width - width < zoomMargin && native.height - height < zoomMargin;

/** Fit the saved frame for this launch. The saved display and frame remain intact. */
export function fitStartupFrame(
  config: Fingerprint,
  frame: StartupFrame,
  native: StartupFrame,
): StartupFrame {
  const { left, top, right, bottom } = startupBounds(config, native);
  let width = Math.min(frame.width, right - left),
    height = Math.min(frame.height, bottom - top);
  if (nearMaximized(width, height, native)) {
    if (width >= height) {
      width = native.width - zoomMargin;
    } else {
      height = native.height - zoomMargin;
    }
  }
  if (!dimension(width) || !dimension(height)) {
    throw Error('No window fits both macOS work areas.');
  }
  return {
    left: clamp(frame.left, left, right - width),
    top: clamp(frame.top, top, bottom - height),
    width,
    height,
  };
}

/** Retain the sampled screen. Fit a real window inside its reported work area. */
export function selectStartupDisplay(
  config: Fingerprint,
  sample: Fingerprint,
  reserved: readonly DisplayPin[],
  native: StartupFrame,
) {
  const { left, top, right, bottom } = startupBounds(config, native);
  const { 'window.screenX': _x, 'window.screenY': _y, ...device } = config;
  device['screen.availLeft'] = 0;
  device['screen.availTop'] = availTop;
  const occupied = new Set(reserved.map(displayTuple));
  const limit = (key: string, fallback: number, min: number, max: number) => {
    const value = sample[key];
    return clamp(
      typeof value === 'number' ? Math.trunc(value) : fallback,
      min,
      max,
    );
  };
  const maxWidth = limit('window.outerWidth', 1200, 640, right - left),
    maxHeight = limit('window.outerHeight', 800, 480, bottom - top);
  for (let height = maxHeight; height >= 480; height--) {
    for (let width = maxWidth; width >= 640; width--) {
      if (nearMaximized(width, height, native)) {
        continue;
      }
      const startupFrame = {
        left: limit('window.screenX', left, left, right - width),
        top: limit('window.screenY', top, top, bottom - height),
        width,
        height,
      };
      const pin = { config: device, startupFrame };
      if (!occupied.has(displayTuple(pin))) {
        return pin;
      }
    }
  }
  throw Error('No unallocated window fits both macOS work areas.');
}
