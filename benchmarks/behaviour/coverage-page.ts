import { type Condition, sampleMs, timerMs } from './tasks.ts';

function windowState() {
  const firefox = window as Window & {
    mozInnerScreenX?: number;
    mozInnerScreenY?: number;
  };
  return {
    focused: document.hasFocus(),
    visible: document.visibilityState === 'visible',
    x: screenX,
    y: screenY,
    outerWidth,
    outerHeight,
    innerWidth,
    innerHeight,
    viewportX: firefox.mozInnerScreenX ?? null,
    viewportY: firefox.mozInnerScreenY ?? null,
    probeOpener:
      window.opener?.location.href === new URL('../probe/', location.href).href,
    screenWidth: screen.width,
    screenHeight: screen.height,
    pixelRatio: devicePixelRatio,
  };
}

async function measure() {
  let rafCount = 0;
  let timerCount = 0;
  let focusChanges = 0;
  let visibilityChanges = 0;
  const focus = () => {
    focusChanges++;
  };
  const visibility = () => {
    visibilityChanges++;
  };
  window.addEventListener('focus', focus);
  window.addEventListener('blur', focus);
  document.addEventListener('visibilitychange', visibility);
  const start = windowState();
  const startedAtUnixMs = Date.now();
  const begin = performance.now();
  const timer = setInterval(() => {
    timerCount++;
  }, timerMs);
  let frame: number;
  const draw = () => {
    rafCount++;
    frame = requestAnimationFrame(draw);
  };
  frame = requestAnimationFrame(draw);
  await new Promise((resolve) => setTimeout(resolve, sampleMs));
  const elapsedMs = performance.now() - begin;
  clearInterval(timer);
  cancelAnimationFrame(frame);
  const end = windowState();
  window.removeEventListener('focus', focus);
  window.removeEventListener('blur', focus);
  document.removeEventListener('visibilitychange', visibility);
  return {
    start,
    end,
    rafCount,
    timerCount,
    elapsedMs,
    startedAtUnixMs,
    focusChanges,
    visibilityChanges,
  };
}

export type WindowState = ReturnType<typeof windowState>;
export type Cadence = Awaited<ReturnType<typeof measure>>;

export async function measureCoveragePage() {
  document.getElementById('open-cover')?.addEventListener('click', (event) => {
    if (!event.isTrusted) {
      return;
    }
    const margin = 96;
    const features = [
      'popup',
      `left=${Math.floor(screenX - margin)}`,
      `top=${Math.floor(screenY - margin)}`,
      `width=${Math.ceil(outerWidth + 2 * margin)}`,
      `height=${Math.ceil(outerHeight + 2 * margin)}`,
    ];
    window.open('../cover/', 'stelz-probe-cover', features.join(','));
  });
  while (true) {
    const command = await fetch('./next');
    if (!command.ok) {
      return;
    }
    const condition = (await command.json()) as Condition;
    const response = await fetch('./cadence', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ condition, sample: await measure() }),
    });
    if (!response.ok) {
      return;
    }
  }
}
