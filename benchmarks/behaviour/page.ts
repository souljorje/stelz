import { measureCoveragePage } from './coverage-page.ts';
import { eventGroups, lifecycleEvents } from './metrics.ts';
import { createRecorder } from './recorder.ts';
import {
  completeLabel,
  longText,
  readyLabel,
  settledMs,
  shortText,
  stepLabels,
  tasks,
} from './tasks.ts';

function inputProbe() {
  const element = <T extends HTMLElement = HTMLElement>(id: string) =>
    document.getElementById(id) as T;
  const panel = element('instructions');
  const status = element('status');
  const button = element('button');
  const short = element<HTMLInputElement>('short-text');
  const long = element<HTMLTextAreaElement>('long-text');
  const select = element<HTMLSelectElement>('choice');
  const marker = element('marker');
  const handle = element('handle');
  const target = element('drop');
  const recorder = createRecorder();
  const manual = document.body.dataset.mode === 'human';
  const view = () => ({
    focus: document.hasFocus(),
    visible: !document.hidden,
  });
  const initial = view();
  let armed = false;
  let pointer: number | null = null;
  let clickReleased = false;
  let sawTrustedKey = false;
  let keyPressed = false;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let selectTimer: ReturnType<typeof setTimeout> | undefined;
  let textTimer: ReturnType<typeof setTimeout> | undefined;

  async function publish(done?: {
    id: string;
    completed: boolean;
    sample: ReturnType<typeof recorder.finish>;
  }) {
    const response = await fetch('./receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        initial,
        final: view(),
        lifecycle: recorder.life(),
        done: done ?? null,
      }),
    });
    if (!response.ok) {
      throw Error('Receipt rejected');
    }
  }

  async function advance(at = performance.now()) {
    const id = recorder.task();
    if (!armed || !id) {
      return;
    }
    armed = false;
    const sample = recorder.finish(at);
    element(id).hidden = true;
    sawTrustedKey = false;
    const next = recorder.task();
    if (!next) {
      // The human runner can close the window as soon as it sees this receipt.
      status.textContent = completeLabel;
    }
    try {
      await publish({ id, sample, completed: true });
      if (next) {
        element(next).hidden = false;
        status.textContent = stepLabels[next];
        armed = true;
      }
    } catch {
      status.textContent = 'Probe receipt failed';
    }
  }

  for (const name of lifecycleEvents) {
    const source = name === 'visibilitychange' ? document : window;
    source.addEventListener(name, (event) => {
      recorder.lifecycle(name, performance.now(), event.isTrusted);
    });
  }
  const pageInput = () => recorder.pageInput(performance.now());
  for (const name of [
    ...eventGroups.pointer,
    ...eventGroups.key,
    ...eventGroups.scroll,
  ]) {
    window.addEventListener(name, pageInput, { capture: true, passive: true });
  }
  window.addEventListener(
    'load',
    async () => {
      try {
        await publish();
        status.textContent = readyLabel;
        element(tasks[0]).hidden = false;
        armed = true;
      } catch {
        status.textContent = 'Probe receipt failed';
      }
    },
    { once: true },
  );

  const point = (event: PointerEvent) => ({
    x: event.clientX,
    y: event.clientY,
    at: performance.now(),
  });
  window.addEventListener('pointermove', (event) => {
    if (!armed || (pointer !== null && event.pointerId !== pointer)) {
      return;
    }
    recorder.move(point(event), event.isTrusted);
    if (recorder.task() === 'drag' && pointer !== null) {
      const track = handle.parentElement!.getBoundingClientRect();
      const x = Math.max(
        0,
        Math.min(
          track.width - handle.offsetWidth,
          event.clientX - track.left - handle.offsetWidth / 2,
        ),
      );
      handle.style.transform = `translateX(${x}px)`;
    }
  });
  window.addEventListener('pointerdown', (event) => {
    if (!armed || event.button !== 0 || pointer !== null) {
      return;
    }
    const task = recorder.task();
    if (task !== 'click' && task !== 'drag') {
      return;
    }
    const onTarget =
      task === 'click' ? event.target === button : event.target === handle;
    recorder.down(point(event), event.isTrusted, onTarget && event.isTrusted);
    if (task === 'click') {
      clickReleased = false;
    }
    if (onTarget && event.isTrusted) {
      pointer = event.pointerId;
      if (task === 'drag') {
        handle.setPointerCapture(pointer);
      }
    }
  });
  window.addEventListener('pointerup', (event) => {
    if (!armed || pointer !== event.pointerId || event.button !== 0) {
      return;
    }
    pointer = null;
    const paired = recorder.up(point(event), event.isTrusted);
    if (recorder.task() === 'click') {
      clickReleased = paired && event.isTrusted && event.target === button;
    } else if (recorder.task() === 'drag') {
      const rect = target.getBoundingClientRect();
      if (
        paired &&
        event.isTrusted &&
        event.clientX >= rect.left &&
        event.clientX < rect.right &&
        event.clientY >= rect.top &&
        event.clientY < rect.bottom
      ) {
        void advance();
      } else {
        handle.style.transform = '';
      }
    }
  });
  window.addEventListener('pointercancel', (event) => {
    if (pointer !== event.pointerId) {
      return;
    }
    recorder.cancel(performance.now(), event.isTrusted);
    pointer = null;
    handle.style.transform = '';
  });
  button.addEventListener('click', (event) => {
    if (!armed || !clickReleased || !event.isTrusted) {
      return;
    }
    const rect = button.getBoundingClientRect();
    recorder.click(
      performance.now(),
      true,
      Math.hypot(
        event.clientX - rect.x - rect.width / 2,
        event.clientY - rect.y - rect.height / 2,
      ),
    );
    void advance();
  });

  for (const name of ['focusin', 'focusout'] as const) {
    panel.addEventListener(name, (event) => {
      if (armed) {
        recorder.event(name, performance.now(), event.isTrusted);
      }
    });
  }
  function currentField() {
    const id = recorder.task();
    return id === 'short'
      ? short
      : id === 'long'
        ? long
        : id === 'select'
          ? select
          : null;
  }
  function settleText(target: EventTarget | null, at: number) {
    const matches = () =>
      recorder.keysReleased() &&
      (!manual || sawTrustedKey) &&
      ((target === short && short.value === shortText) ||
        (target === long && long.value === longText));
    clearTimeout(textTimer);
    if (matches()) {
      textTimer = setTimeout(() => {
        if (armed && target === currentField() && matches()) {
          void advance(at);
        }
      }, settledMs);
    }
  }
  function settleSelect() {
    clearTimeout(selectTimer);
    selectTimer = setTimeout(() => {
      if (armed && recorder.task() === 'select' && select.value === 'birch') {
        void advance();
      }
    }, settledMs);
  }
  for (const name of ['keydown', 'keypress', 'keyup'] as const) {
    document.addEventListener(name, (event) => {
      if (!armed) {
        return;
      }
      const id = recorder.task();
      if (id !== 'press' && event.target !== currentField()) {
        return;
      }
      const at = performance.now();
      recorder.key(name, at, event.isTrusted, event.code || event.key);
      if (id === 'short' || id === 'long') {
        settleText(event.target, at);
      }
      if (name === 'keydown' && event.isTrusted) {
        sawTrustedKey = true;
        if (id === 'press' && event.key === 'Escape') {
          keyPressed = true;
        }
      }
      if (name === 'keyup') {
        if (
          id === 'press' &&
          event.key === 'Escape' &&
          keyPressed &&
          event.isTrusted
        ) {
          void advance();
        }
        if (id === 'select' && selectTimer !== undefined) {
          settleSelect();
        }
      }
    });
  }
  for (const name of ['beforeinput', 'input', 'change'] as const) {
    panel.addEventListener(name, (event) => {
      if (!armed || event.target !== currentField()) {
        return;
      }
      const at = performance.now();
      recorder.event(
        name,
        at,
        event.isTrusted,
        name !== 'change' || event.target === select,
      );
      if (name === 'input') {
        clearTimeout(textTimer);
        if (event.isTrusted && event.target !== select) {
          settleText(event.target, at);
        }
      }
      if (
        name === 'change' &&
        event.target === select &&
        select.value === 'birch' &&
        (!manual || event.isTrusted)
      ) {
        settleSelect();
      }
    });
  }

  let x = scrollX;
  let y = scrollY;
  let scrolled = false;
  function settleScroll() {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      const rect = marker.getBoundingClientRect();
      if (scrolled && rect.top >= 0 && rect.bottom <= innerHeight) {
        void advance();
      } else {
        void publish({
          id: 'scroll',
          completed: false,
          sample: recorder.snapshot(),
        }).catch(() => {});
      }
    }, settledMs);
  }
  window.addEventListener(
    'wheel',
    (event) => {
      if (!armed || recorder.task() !== 'scroll') {
        return;
      }
      // Read deltaMode before the deltas. Firefox can use different units if the caller omits it.
      recorder.wheel(
        performance.now(),
        event.isTrusted,
        event.deltaMode,
        event.deltaX,
        event.deltaY,
      );
      settleScroll();
    },
    { passive: true },
  );
  document.addEventListener(
    'scroll',
    (event) => {
      if (armed && recorder.task() === 'scroll') {
        recorder.scroll(
          performance.now(),
          event.isTrusted,
          scrollX - x,
          scrollY - y,
        );
        scrolled ||= event.isTrusted && scrollY > y;
        settleScroll();
      }
      x = scrollX;
      y = scrollY;
    },
    { passive: true },
  );
}

if (document.body.dataset.mode?.startsWith('coverage-')) {
  await measureCoveragePage();
} else {
  inputProbe();
}
