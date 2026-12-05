import { setTimeout as delay } from 'node:timers/promises';

import { check, object, oneOf } from '#benchmarks/shared/benchmark-data.ts';

import type { Cadence } from './coverage-page.ts';
import type { Lifecycle, TaskSample } from './recorder.ts';
import {
  type Condition,
  longText,
  scrollAmount,
  shortText,
  type TaskId,
  tasks,
} from './tasks.ts';
import { cadence, lifecycle, taskSample, view } from './validate.ts';

export async function buildPage() {
  const build = await Bun.build({
    entrypoints: [import.meta.dir + '/page.ts'],
    target: 'browser',
  });
  if (!build.success || !build.outputs[0]) {
    throw Error('Fixture build failed');
  }
  return build.outputs[0].text();
}

export const openCoverLabel = 'Open cover window';
export const coverLabel = 'Stelz opaque cover';
type PageMode =
  'scripted' | 'agent' | 'human' | 'coverage-probe' | 'coverage-cover';

function html(mode: PageMode) {
  return `<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stelz behaviour probe</title>
<style>
  body { margin: 0; font: 17px system-ui; }
  html:has(body[data-mode="coverage-cover"]) { background: #283752; color: white; }
  [hidden] { display: none !important; }
  #instructions { position: fixed; top: 0; left: 0; box-sizing: border-box; width: min(100%, 480px); padding: 12px 24px; background: #fff; color: #111; z-index: 1; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  p { margin: 6px 0; }
  code { display: block; overflow-wrap: anywhere; padding: 4px 0; }
  button, input, textarea, select { font: inherit; }
  input, textarea { width: 100%; box-sizing: border-box; }
  main { position: relative; height: calc(100vh + ${scrollAmount}px); }
  #marker { position: absolute; bottom: 16px; left: 24px; padding: 12px; background: #cec; }
  #track { position: fixed; left: 24px; top: 190px; width: 240px; height: 40px; background: #ddd; touch-action: none; user-select: none; }
  #handle, #drop { position: absolute; top: 0; width: 40px; height: 40px; box-sizing: border-box; }
  #handle { left: 0; background: #173276; color: white; z-index: 1; cursor: grab; }
  #drop { right: 0; border: 2px dashed #176134; text-align: center; }
</style>
<body data-mode="${mode}">
${
  mode === 'coverage-cover'
    ? `<h1>${coverLabel}</h1>`
    : mode === 'coverage-probe'
      ? `<h1>Stelz coverage sample</h1><button id="open-cover">${openCoverLabel}</button>`
      : `
<section id="instructions">
<h1>Stelz behaviour probe</h1>
<p id="status" role="status">Preparing probe</p>
<div id="click" hidden><button id="button">Probe button</button></div>
<div id="short" hidden><label for="short-text">Short text</label>
<code>${shortText}</code><input id="short-text" type="text" autocomplete="off" spellcheck="false"></div>
<div id="long" hidden><label for="long-text">Long text</label>
<code>${longText}</code><textarea id="long-text" rows="3" autocomplete="off" spellcheck="false"></textarea></div>
<div id="select" hidden><label for="choice">Tree</label>
<select id="choice"><option value="">Choose</option><option value="birch">Birch</option></select></div>
<div id="press" hidden><p>Press Escape once.</p></div>
<div id="scroll" hidden><p>Scroll down to the green marker at the bottom.</p></div>
<div id="drag" hidden><p>Drag the blue handle into the dashed box. Release it inside the box.</p>
<p>In viewport CSS pixels, use (44, 210) to (244, 210).</p>
<div id="track"><button id="handle" aria-label="Drag handle">↔</button><div id="drop" aria-label="Drop target">End</div></div></div>
</section>
<main><p id="marker">Green marker</p></main>`
}
<script type="module" src="./page.js"></script>
</body></html>`;
}

const markup = {
  scripted: html('scripted'),
  agent: html('agent'),
  human: html('human'),
  'coverage-probe': html('coverage-probe'),
  'coverage-cover': html('coverage-cover'),
};

export function fixtureSha256(js: string) {
  return new Bun.CryptoHasher('sha256')
    .update(JSON.stringify([js, markup]))
    .digest('hex');
}

const bad = () => new Response(null, { status: 400 });
const ok = () => new Response(null, { status: 204 });

function serve(
  js: string,
  pages: Record<string, PageMode>,
  request: (
    req: Request,
    page: string,
    path: string,
  ) => Response | Promise<Response>,
) {
  const base = '/' + crypto.randomUUID();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 180,
    maxRequestBodySize: 30_000,
    async fetch(req) {
      const url = new URL(req.url);
      const [, prefix, page, path, rest] = url.pathname.split('/');
      if (
        '/' + prefix !== base ||
        rest !== undefined ||
        !page ||
        !Object.hasOwn(pages, page)
      ) {
        return new Response(null, { status: 404 });
      }
      if (req.method === 'GET') {
        if (path === '') {
          return new Response(markup[pages[page]!], {
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          });
        }
        if (path === 'page.js') {
          return new Response(js, {
            headers: {
              'Content-Type': 'text/javascript; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          });
        }
      }
      if (
        req.method === 'POST' &&
        req.headers.get('origin') !== server.url.origin
      ) {
        return bad();
      }
      try {
        return await request(req, page, path ?? '');
      } catch {
        return bad();
      }
    },
  });
  return {
    url: (page: string) => server.url.origin + base + '/' + page + '/',
    stop: () => server.stop(true),
  };
}

export type ProbeEvidence = {
  ready: boolean;
  checks: Record<TaskId, boolean>;
  samples: Partial<Record<TaskId, TaskSample>>;
  initial: ReturnType<typeof view> | null;
  final: ReturnType<typeof view> | null;
  lifecycle: Lifecycle | null;
};

export function startProbe(js: string, mode: 'scripted' | 'agent' | 'human') {
  let index = 0;
  const evidence: ProbeEvidence = {
    ready: false,
    checks: Object.fromEntries(tasks.map((id) => [id, false])) as Record<
      TaskId,
      boolean
    >,
    samples: {},
    initial: null,
    final: null,
    lifecycle: null,
  };
  const server = serve(js, { input: mode }, async (req, _page, path) => {
    if (path !== 'receipt' || req.method !== 'POST') {
      return new Response(null, { status: 404 });
    }
    const body = object(await req.json(), 'receipt');
    const initial = view(body.initial);
    const final = view(body.final);
    const life = lifecycle(body.lifecycle);
    if (body.done === null) {
      check(!evidence.ready && life.load?.count === 1, 'ready');
      evidence.ready = true;
      evidence.initial = initial;
    } else {
      check(evidence.ready && index < tasks.length, 'receipt order');
      const done = object(body.done, 'task receipt');
      const task = oneOf(done.id, [tasks[index]!], 'task receipt');
      check(
        done.completed === true ||
          (task === 'scroll' && done.completed === false),
        'task checkpoint',
      );
      const sample = taskSample(done.sample);
      evidence.samples[task] = sample;
      if (done.completed) {
        evidence.checks[task] = true;
        index++;
      }
    }
    evidence.final = final;
    evidence.lifecycle = life;
    return ok();
  });
  return {
    url: server.url('input'),
    stop: server.stop,
    evidence,
    state: () => ({ ready: evidence.ready, ...evidence.checks }),
  };
}

export async function waitFor(
  condition: () => boolean,
  ms: number,
  signal: AbortSignal,
  reason: string,
) {
  const deadline = performance.now() + ms;
  while (!condition()) {
    signal.throwIfAborted();
    if (performance.now() >= deadline) {
      throw Error(reason);
    }
    await delay(40, undefined, { signal });
  }
}

type CoveragePage = {
  next?: (condition: Condition | null) => void;
  pending?: Condition;
  samples: Partial<Record<Condition, Cadence>>;
};

export function startCoverageFixture(js: string) {
  const pages: Record<'probe' | 'cover', CoveragePage> = {
    probe: { samples: {} },
    cover: { samples: {} },
  };
  const server = serve(
    js,
    { probe: 'coverage-probe', cover: 'coverage-cover' },
    async (req, page, path) => {
      const slot = pages[page as keyof typeof pages];
      if (
        path === 'next' &&
        req.method === 'GET' &&
        !slot.next &&
        !slot.pending
      ) {
        const condition = await new Promise<Condition | null>((resolve) => {
          slot.next = resolve;
        });
        return condition
          ? Response.json(condition)
          : new Response(null, { status: 410 });
      }
      if (path === 'cadence' && req.method === 'POST' && slot.pending) {
        const value = object(await req.json(), 'coverage sample');
        const condition = oneOf(
          value.condition,
          [slot.pending],
          'coverage condition',
        );
        slot.samples[condition] = cadence(value.sample);
        delete slot.pending;
        return ok();
      }
      return bad();
    },
  );
  return {
    url: server.url,
    stop() {
      for (const slot of Object.values(pages)) {
        slot.next?.(null);
      }
      return server.stop();
    },
    pages,
    async measure(
      condition: Condition,
      participants: CoveragePage[],
      signal: AbortSignal,
    ) {
      await waitFor(
        () => participants.every((slot) => !!slot.next),
        10_000,
        signal,
        'coverage_page_not_ready',
      );
      for (const slot of participants) {
        slot.pending = condition;
        slot.next!(condition);
        delete slot.next;
      }
      await waitFor(
        () => participants.every((slot) => !!slot.samples[condition]),
        15_000,
        signal,
        'coverage_sample_missing',
      );
    },
  };
}
