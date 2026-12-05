import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { check, object } from '#benchmarks/shared/benchmark-data.ts';

import type { Lifecycle, TaskSample } from './recorder.ts';
import {
  longText,
  scrollAmount,
  shortText,
  type TaskId,
  tasks,
} from './tasks.ts';
import { lifecycle, taskSample, view } from './validate.ts';
export async function buildPage() {
  const build = await Bun.build({
    entrypoints: [import.meta.dir + '/page.ts'],
    target: 'browser',
  });
  check(build.success, 'fixture build');
  return build.outputs[0]!.text();
}

function html(manual: boolean) {
  return `<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stelz behaviour probe</title>
<style>
  body { margin: 0; font: 17px system-ui; }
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
<body data-mode="${manual ? 'human' : 'automatic'}">
<section id="instructions">
<h1>Stelz behaviour probe</h1>
<p id="status" role="status">Preparing probe</p>
<div id="click" hidden><button id="button">Probe button</button></div>
<div id="short" hidden><label for="short-text">Short text</label>
<code>${shortText}</code><input id="short-text" autocomplete="off" spellcheck="false"></div>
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
<main><p id="marker">Green marker</p></main>
<script type="module" src="./page.js"></script>
</body></html>`;
}
const markup = { manual: html(true), automatic: html(false) };
export const fixtureSha256 = (js: string) =>
  new Bun.CryptoHasher('sha256')
    .update(JSON.stringify([js, markup]))
    .digest('hex');
export type ProbeEvidence = ReturnType<typeof startProbe>['evidence'];

export function startProbe(js: string, manual: boolean) {
  let index = 0;
  const checks = Object.fromEntries(tasks.map((id) => [id, false])) as Record<
    TaskId,
    boolean
  >;
  const evidence = {
    ready: false,
    checks,
    samples: {} as Partial<Record<TaskId, TaskSample>>,
    initial: null as ReturnType<typeof view> | null,
    final: null as ReturnType<typeof view> | null,
    lifecycle: null as Lifecycle | null,
  };
  const base = '/' + crypto.randomUUID() + '/';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: 30_000,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const page = path === base;
      if (req.method === 'GET' && (page || path === base + 'page.js')) {
        const body = page ? (manual ? markup.manual : markup.automatic) : js;
        const type = page ? 'text/html; charset=utf-8' : 'text/javascript';
        return new Response(body, { headers: { 'Content-Type': type } });
      }
      if (req.method !== 'POST' || path !== base + 'receipt') {
        return new Response(null, { status: 404 });
      }
      try {
        check(req.headers.get('origin') === server.url.origin, 'origin');
        const body = object(await req.json(), 'receipt');
        const final = view(body.final);
        const life = lifecycle(body.lifecycle);
        if (body.done === null) {
          check(!evidence.ready && life.load?.count === 1, 'ready');
          evidence.initial = view(body.initial);
          evidence.ready = true;
        } else {
          const { id, completed, sample } = object(body.done, 'task receipt');
          const task = tasks[index];
          check(evidence.ready && task && task === id, 'receipt order');
          check(
            completed === true || (task === 'scroll' && completed === false),
            'task checkpoint',
          );
          evidence.samples[task] = taskSample(sample);
          if (completed) {
            evidence.checks[task] = true;
            index++;
          }
        }
        evidence.final = final;
        evidence.lifecycle = life;
        return new Response(null, { status: 204 });
      } catch {
        return new Response(null, { status: 400 });
      }
    },
  });
  return {
    url: server.url.origin + base,
    stop: () => server.stop(true),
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
    assert(performance.now() < deadline, reason);
    await delay(40, undefined, { signal });
  }
}
