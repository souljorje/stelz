import { eventGroups, lifecycleEvents } from './metrics.ts';
import { createRecorder } from './recorder.ts';
import {
  completeLabel,
  longText,
  readyLabel,
  settledMs,
  shortText,
  stepLabels,
} from './tasks.ts';

const element = (id: string) => document.getElementById(id)!;
const panel = element('instructions');
const status = element('status');
const button = element('button');
const handle = element('handle');
const drop = element('drop');
const marker = element('marker');
const fields = {
  short: element('short-text') as HTMLInputElement,
  long: element('long-text') as HTMLTextAreaElement,
  select: element('choice') as HTMLSelectElement,
};
const text = { short: shortText, long: longText };
const manual = document.body.dataset.mode === 'human';
const recorder = createRecorder();
const now = () => performance.now();
const view = () => ({ focus: document.hasFocus(), visible: !document.hidden });
const initial = view();
let armed = false;
let pointer: number | null = null;
let released = false;
let trustedKey = false;
let pressedEscape = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const task = () => (armed ? recorder.task() : undefined);
async function publish(done: object | null, label?: string) {
  const receipt = { initial, final: view(), lifecycle: recorder.life(), done };
  const response = await fetch('./receipt', {
    method: 'POST',
    body: JSON.stringify(receipt),
  }).catch(() => null);
  if (response?.ok && label) {
    element(recorder.task()!).hidden = false;
    status.textContent = label;
    armed = true;
  } else if (!response?.ok && (label || !recorder.task())) {
    status.textContent = 'Probe receipt failed';
  }
}

function advance(at = now()) {
  const id = task()!;
  armed = false;
  clearTimeout(timer);
  timer = undefined;
  trustedKey = false;
  const sample = recorder.finish(at);
  element(id).hidden = true;
  const next = recorder.task();
  if (!next) {
    status.textContent = completeLabel;
  }
  void publish({ id, sample, completed: true }, next && stepLabels[next]);
}
for (const name of lifecycleEvents) {
  const source = name === 'visibilitychange' ? document : window;
  source.addEventListener(name, (event) =>
    recorder.lifecycle(name, now(), event.isTrusted),
  );
}
const pageInput = () => recorder.pageInput(now());
for (const name of [
  ...eventGroups.pointer,
  ...eventGroups.key,
  ...eventGroups.scroll,
]) {
  window.addEventListener(name, pageInput, { capture: true, passive: true });
}
window.onload = () => void publish(null, readyLabel);
const point = ({ clientX: x, clientY: y }: PointerEvent) => ({
  x,
  y,
  at: now(),
});
window.onpointermove = (event) => {
  if (!task() || (pointer !== null && event.pointerId !== pointer)) {
    return;
  }
  recorder.move(point(event), event.isTrusted);
  if (task() === 'drag' && pointer !== null) {
    const track = handle.parentElement!.getBoundingClientRect();
    const offset = event.clientX - track.left - handle.offsetWidth / 2;
    const x = Math.max(0, Math.min(track.width - handle.offsetWidth, offset));
    handle.style.transform = `translateX(${x}px)`;
  }
};
window.onpointerdown = (event) => {
  const id = task();
  if (
    (id !== 'click' && id !== 'drag') ||
    event.button !== 0 ||
    pointer !== null
  ) {
    return;
  }
  const hit =
    event.isTrusted && event.target === (id === 'click' ? button : handle);
  recorder.down(point(event), event.isTrusted, hit);
  released = false;
  pointer = hit ? event.pointerId : null;
  if (id === 'drag' && pointer !== null) {
    handle.setPointerCapture(pointer);
  }
};
window.onpointerup = (event) => {
  if (!task() || pointer !== event.pointerId || event.button !== 0) {
    return;
  }
  pointer = null;
  const paired = recorder.up(point(event), event.isTrusted);
  if (task() === 'click') {
    released = paired && event.isTrusted && event.target === button;
    return;
  }
  const bounds = drop.getBoundingClientRect();
  const insideX = event.clientX >= bounds.left && event.clientX < bounds.right;
  const insideY = event.clientY >= bounds.top && event.clientY < bounds.bottom;
  handle.style.transform = '';
  if (paired && event.isTrusted && insideX && insideY) {
    advance();
  }
};
window.onpointercancel = (event) => {
  if (pointer !== event.pointerId) {
    return;
  }
  recorder.cancel(now(), event.isTrusted);
  pointer = null;
  handle.style.transform = '';
};
button.onclick = (event) => {
  if (task() !== 'click' || !released || !event.isTrusted) {
    return;
  }
  const rect = button.getBoundingClientRect();
  const dx = event.clientX - rect.x - rect.width / 2;
  const dy = event.clientY - rect.y - rect.height / 2;
  recorder.click(now(), true, Math.hypot(dx, dy));
  advance();
};
for (const name of eventGroups.controlFocus) {
  panel.addEventListener(name, (event) => {
    if (task()) {
      recorder.event(name, now(), event.isTrusted);
    }
  });
}

function settle(callback: () => void) {
  clearTimeout(timer);
  timer = setTimeout(callback, settledMs);
}
function settleText(id: 'short' | 'long', at: number) {
  const matches = () =>
    fields[id].value === text[id] &&
    recorder.keysReleased() &&
    (!manual || trustedKey);
  clearTimeout(timer);
  if (matches()) {
    settle(() => {
      if (matches()) {
        advance(at);
      }
    });
  }
}
function settleSelection() {
  settle(() => {
    if (fields.select.value === 'birch') {
      advance();
    }
  });
}
for (const name of ['keydown', 'keypress', 'keyup'] as const) {
  document.addEventListener(name, (event) => {
    const id = task();
    const field = fields[id as keyof typeof fields];
    if (id !== 'press' && event.target !== field) {
      return;
    }
    const at = now();
    recorder.key(name, at, event.isTrusted, event.code || event.key);
    if (id === 'short' || id === 'long') {
      settleText(id, at);
      trustedKey ||= name === 'keydown' && event.isTrusted;
    }
    if (id === 'press' && event.isTrusted && event.key === 'Escape') {
      pressedEscape ||= name === 'keydown';
      if (name === 'keyup' && pressedEscape) {
        advance();
      }
    }
    if (id === 'select' && name === 'keyup' && timer !== undefined) {
      settleSelection();
    }
  });
}
for (const name of ['beforeinput', 'input', 'change'] as const) {
  panel.addEventListener(name, (event) => {
    const id = task();
    const field = fields[id as keyof typeof fields];
    if (event.target !== field || !field) {
      return;
    }
    const at = now();
    recorder.event(
      name,
      at,
      event.isTrusted,
      name !== 'change' || id === 'select',
    );
    if (name === 'input' && (id === 'short' || id === 'long')) {
      clearTimeout(timer);
      if (event.isTrusted) {
        settleText(id, at);
      }
    }
    if (
      name === 'change' &&
      id === 'select' &&
      fields.select.value === 'birch' &&
      (!manual || event.isTrusted)
    ) {
      settleSelection();
    }
  });
}
let x = scrollX;
let y = scrollY;
let scrolled = false;
function settleScroll() {
  settle(() => {
    const { top, bottom } = marker.getBoundingClientRect();
    if (scrolled && top >= 0 && bottom <= innerHeight) {
      advance();
    } else {
      void publish({
        id: 'scroll',
        completed: false,
        sample: recorder.snapshot(),
      });
    }
  });
}
window.onwheel = (event) => {
  if (task() !== 'scroll') {
    return;
  }
  // Read deltaMode first to get the matching delta units in Firefox.
  const mode = event.deltaMode;
  recorder.scroll(
    'wheel',
    now(),
    event.isTrusted,
    event.deltaX,
    event.deltaY,
    mode,
  );
  settleScroll();
};
document.onscroll = (event) => {
  if (task() === 'scroll') {
    recorder.scroll('scroll', now(), event.isTrusted, scrollX - x, scrollY - y);
    scrolled ||= event.isTrusted && scrollY > y;
    settleScroll();
  }
  x = scrollX;
  y = scrollY;
};
