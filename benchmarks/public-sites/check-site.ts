import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { SITES } from '#benchmarks/public-sites/sites/index.ts';
import {
  classifyOutcome,
  writeReportJson,
} from '#benchmarks/shared/run-report.ts';
import { type AriaNode, parseAria } from '#src/browser/aria.ts';
import { NO_REF_NOTE } from '#src/browser/snapshot-view.ts';
import { parseToolText } from '#tests/helpers/mcp-client.ts';
import { hasPngHeader } from '#tests/helpers/png.ts';

import { persist } from './report.ts';
import {
  type PublicConnection,
  type PublicReport,
  type RunOptions,
  type SiteResult,
  type ToolReply,
} from './run.ts';
import {
  type Assessment,
  pending,
  readExpression,
  type Reading,
  type Step,
} from './site.ts';

export const SITE_DEADLINE_MS = 120_000;

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toolText = (reply: ToolReply) =>
  reply.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');

export function textResult(reply: ToolReply): Record<string, unknown> {
  const text = toolText(reply);
  if (reply.isError) {
    throw Error(text || 'MCP tool failed without an error message.');
  }
  const value: unknown = parseToolText(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Error('MCP tool returned an invalid JSON object.');
  }
  return value as Record<string, unknown>;
}

function screenshotBytes(reply: ToolReply): Buffer {
  if (reply.isError) {
    throw Error(toolText(reply) || 'Screenshot failed.');
  }
  const image = reply.content.find(
    (block) => block.type === 'image' && block.mimeType === 'image/png',
  );
  if (!image?.data) {
    throw Error('MCP response contains no PNG screenshot.');
  }
  const bytes = Buffer.from(image.data, 'base64');
  if (
    bytes.length < 33 ||
    !hasPngHeader(bytes) ||
    bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    !bytes.readUInt32BE(16) ||
    !bytes.readUInt32BE(20)
  ) {
    throw Error('MCP screenshot contains invalid PNG bytes.');
  }
  return bytes;
}

export function samePage(requested: string, actual: string): boolean {
  try {
    const a = new URL(requested),
      b = new URL(actual);
    return (
      a.origin === b.origin &&
      a.pathname.replace(/\/$/, '') === b.pathname.replace(/\/$/, '') &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

export function writePrivate(file: string, value: string | Buffer) {
  writeFileSync(file + '.tmp', value, { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
async function confirmHuman(
  site: SiteResult,
  prompt: string,
  signal?: AbortSignal,
): Promise<boolean> {
  console.log(
    'WAITING_FOR_HUMAN: ' +
      site.name +
      '. ' +
      prompt +
      ' Complete this action in the same Camoufox window.',
  );
  if (!process.stdin.isTTY || !process.stdout.isTTY || signal?.aborted) {
    return false;
  }
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (
      (
        await input.question(
          'Type done to resume, or press Enter to end the run: ',
          { signal },
        )
      )
        .trim()
        .toLowerCase() === 'done'
    );
  } catch {
    return false;
  } finally {
    input.close();
  }
}

function scalarLabel(text: string) {
  // Playwright uses YAML double quotes for values and single quotes for keys.
  const scalar =
    /^-\s+(?:'(?:''|[^'])*'|[\w-]+(?:\s+"(?:[^"\\]|\\.)*")?(?:\s+\[[^\]]*\])*)\s*:\s*(.*)$/.exec(
      text.trim(),
    )?.[1] ?? '';
  if (/^'(?:''|[^'])*'$/.test(scalar)) {
    return scalar.slice(1, -1).replace(/''/g, "'");
  }
  if (scalar.startsWith('"')) {
    // YAML also escapes control bytes as \xNN. JSON uses \u00NN.
    try {
      return JSON.parse(
        scalar.replace(/\\\\|\\x([\da-f]{2})/gi, (escape, hex) =>
          hex ? '\\u00' + hex : escape,
        ),
      ) as string;
    } catch {
      return scalar;
    }
  }
  return scalar;
}

function challengeNodes(nodes: AriaNode[]) {
  const documentation =
    /^(?:learn more|how to use this demo|json responses?|what websites see about you|faqs?|frequently asked questions(?: \(faq\))?|(?:sample|example)(?: json| response| responses| result| results| output| code)*)$/i;
  const visible: (AriaNode & { label: string })[] = [];
  let documentationLevel = Infinity;
  for (let index = 0; index < nodes.length;) {
    const node = nodes[index++]!;
    const { role, name, text, attributes } = node;
    const labels = [name, scalarLabel(text)].filter(Boolean).map((label) =>
      label
        .normalize('NFKC')
        .replace(/[‘’]/g, "'")
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[.!?:]+$/, '')
        .trimEnd(),
    );
    const documented = documentation.test(labels[0] ?? '');
    if (
      attributes.includes('hidden') ||
      attributes.includes('hidden=true') ||
      /^(?:code|pre|tooltip)$/.test(role) ||
      /:\s+[|>][+-]?\s*$/.test(text) ||
      (documented && /^(?:region|group|generic|paragraph|text)$/.test(role))
    ) {
      index = node.end;
      continue;
    }
    if (role === 'heading') {
      const level = Number(
        attributes.find((attr) => attr.startsWith('level='))?.slice(6) ?? 1,
      );
      if (level <= documentationLevel) {
        documentationLevel = documented ? level : Infinity;
      }
    }
    if (documentationLevel === Infinity) {
      for (const label of labels) {
        visible.push({ ...node, label });
      }
    }
  }
  return visible;
}

// Use the accessibility snapshot so the profile can pause before any page script runs.
export function humanChallenge(nodes: AriaNode[]): boolean {
  const verify =
    /^(?:please )?(?:(?:verify|confirm) (?:that )?you(?: are|'re) (?:a )?human|verify (?:that )?you(?: are|'re) not a (?:robot|bot)|human verification|complete (?:the )?(?:captcha|security check)|authentication required|sign in to continue|log in to continue|verify your profile|enter (?:your |the )?(?:verification|authentication|security|one-time) code)$/i;
  const actionLabel =
    /^(?:verify|continue|submit|i(?:'m| am) not a robot|i am human)$/i;
  const checkboxLabel =
    /^(?:i(?:'m| am) not a robot|i am human|verify you(?: are|'re) human)$/i;
  const frameLabel =
    /^(?:recaptcha|hcaptcha|(?:widget containing a )?cloudflare security challenge)$/i;
  const codeLabel =
    /^(?:captcha(?: code)?|verification code|authentication code|one-time (?:code|password)|security code)$/i;
  const progress =
    /^verifying you(?: are|'re) human(?:\. this may take a few seconds)?$/i;
  const login =
    /^(?:sign in|log in|login|two-factor authentication|multi-factor authentication)$/i;
  const visible = challengeNodes(nodes);
  const action = visible.some(
    ({ role, label }) =>
      /^(?:button|checkbox)$/.test(role) && actionLabel.test(label),
  );
  const credentials = visible.filter(
    ({ role, label }) =>
      role === 'textbox' &&
      /^(?:email(?: address)?|username|password)$/i.test(label),
  );
  return visible.some(({ role, index, end, label }) => {
    if (role === 'checkbox') {
      return checkboxLabel.test(label);
    }
    if (role === 'iframe') {
      return frameLabel.test(label);
    }
    if (role === 'textbox') {
      return codeLabel.test(label);
    }
    if (/^(?:heading|dialog|alert|button)$/.test(role) && verify.test(label)) {
      return true;
    }
    if (/^(?:text|generic|paragraph|status)$/.test(role)) {
      return progress.test(label) || (action && verify.test(label));
    }
    return (
      /^(?:heading|form|dialog)$/.test(role) &&
      login.test(label) &&
      credentials.some(
        (input) =>
          role === 'heading' || (input.index > index && input.index < end),
      )
    );
  });
}

export type Rules = (typeof SITES)[number];
export type Call = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type Request = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<ToolReply>;

export const waitCondition = (
  target: Extract<Step, { waitFor: unknown }>['waitFor'],
) => ('text' in target ? { contains: target.text } : { target });

export async function readPage(call: Call, tabId: string, rules: Rules) {
  const output = await call('tab_evaluate', {
    tabId,
    expression: readExpression(rules.read),
    timeoutMs: 1_000,
  });
  if (output.ok !== true || !Object.hasOwn(output, 'result')) {
    throw Error('Invalid DOM read response.');
  }
  return output.result as Reading;
}

export function assessReading(rules: Rules, reading: Reading) {
  // The read and verdict share a type in the site definition. MCP transports the reading as JSON.
  return (rules.verdict as (reading: Reading) => Assessment)(reading);
}

/** Return the screenshot click point, or null when the widget has not rendered. */
async function readPoint(
  call: Call,
  tabId: string,
  rules: Rules,
): Promise<{ x: number; y: number } | null> {
  if (!rules.checkboxPoint) {
    return null;
  }
  const output = await call('tab_evaluate', {
    tabId,
    expression: readExpression(rules.checkboxPoint),
    timeoutMs: 1_000,
  });
  const value = Object.hasOwn(output, 'result') ? output.result : null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const { x, y } = value as Record<string, unknown>;
  return typeof x === 'number' &&
    typeof y === 'number' &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    y >= 0
    ? { x: Math.round(x), y: Math.round(y) }
    : null;
}

export async function observePage(
  request: Request,
  tabId: string | undefined,
  capture?: (reply: ToolReply) => void,
) {
  const pages: {
    url: string;
    snapshot: string;
    offset: number;
    hasMore: boolean;
    nextOffset: unknown;
  }[] = [];
  let text = '';
  let end = 0;
  let offset = 0;
  let viewId: string | undefined;
  for (;;) {
    const reply = await request('tab_snapshot', {
      tabId,
      maxChars: 80_000,
      ...(offset
        ? { offset, viewId }
        : { collapse: false, includeScreenshot: !!capture }),
    });
    const {
      snapshot,
      url,
      nextOffset,
      viewId: currentView,
    } = textResult(reply);
    if (
      typeof snapshot !== 'string' ||
      typeof url !== 'string' ||
      (offset > 0 && (url !== pages[0]?.url || currentView !== viewId))
    ) {
      throw Error('MCP returned an invalid or changed snapshot.');
    }
    if (!offset) {
      capture?.(reply);
    }
    const hasMore = nextOffset !== null && nextOffset !== undefined;
    pages.push({ url, snapshot, offset, hasMore, nextOffset });
    const note = NO_REF_NOTE + '\n';
    const slice = snapshot.startsWith(note)
      ? snapshot.slice(note.length)
      : snapshot;
    text += (offset > end ? '\n' : '') + slice;
    end = offset + slice.length;
    if (!hasMore) {
      break;
    }
    if (
      typeof currentView !== 'string' ||
      typeof nextOffset !== 'number' ||
      !Number.isInteger(nextOffset) ||
      nextOffset <= offset ||
      nextOffset < end ||
      nextOffset > end + 1 ||
      pages.length >= 100
    ) {
      throw Error('MCP snapshot pagination did not advance.');
    }
    offset = nextOffset;
    viewId = currentView;
  }
  return { url: pages[0]!.url, nodes: parseAria(text), pages };
}

function makeEvidence(
  site: SiteResult,
  privateEvidence: boolean,
  outputDir: string,
  stamp: () => string,
  message: (error: unknown) => string,
) {
  let imageError: string | undefined;
  const withheld = () => privateEvidence || site.evidenceWithheld;
  function capture(reply: ToolReply) {
    const path = join(outputDir, site.id + '.png');
    try {
      writePrivate(path, screenshotBytes(reply));
      site.screenshot = path;
      imageError = undefined;
    } catch (error) {
      imageError = message(error);
    }
  }

  async function observe(request: Request) {
    const { url, nodes, pages } = await observePage(
      request,
      site.tabId,
      withheld()
        ? undefined
        : (reply) => {
            site.screenshot = undefined;
            capture(reply);
          },
    );
    if (!withheld()) {
      site.snapshot = join(outputDir, site.id + '.snapshot.json');
      writeReportJson(site.snapshot + '.tmp', { capturedAt: stamp(), pages });
      renameSync(site.snapshot + '.tmp', site.snapshot);
    }
    return { url, nodes };
  }

  async function fallbackScreenshot(request: Request) {
    if (!withheld() && !site.screenshot && site.tabId) {
      try {
        capture(await request('tab_screenshot', { tabId: site.tabId }));
      } catch (error) {
        imageError = message(error);
      }
    }
  }

  return {
    withheld,
    observe,
    fallbackScreenshot,
    imageProblem: () => imageError ?? 'No screenshot was captured.',
  };
}

type CheckSiteOptions = {
  site: SiteResult;
  rules: Rules;
  report: PublicReport;
  client: PublicConnection;
  options: RunOptions;
  checkReady: (call: Call) => Promise<unknown>;
  message: (error: unknown) => string;
};

export async function checkSite({
  site,
  rules,
  report,
  client,
  options,
  checkReady,
  message,
}: CheckSiteOptions): Promise<boolean> {
  const {
    signal,
    now = Date.now,
    timeoutMs = SITE_DEADLINE_MS,
    pollMs = 2_000,
    humanHandoff = false,
  } = options;
  const deadline = now() + timeoutMs;
  const remaining = () => deadline - now();
  const request: Request = (name, args = {}) => {
    signal?.throwIfAborted();
    const budget = remaining();
    if (budget <= 0) {
      throw Error('The site deadline expired before ' + name + '.');
    }
    return client.call(name, args, budget);
  };
  const call: Call = async (name, args) =>
    textResult(await request(name, args));
  const waitFor = async (
    condition: Record<string, unknown>,
    durationMs = pollMs,
  ) => {
    const { found, reason } = await call('tab_wait', {
      tabId: site.tabId,
      ...condition,
      timeout: Math.max(0, Math.min(durationMs, remaining() - 250)),
    });
    if (reason === 'paused' || reason === 'releasing') {
      throw Error('The page wait ended while the profile was ' + reason + '.');
    }
    if (typeof found !== 'boolean') {
      throw Error('MCP returned an invalid wait result.');
    }
    return found;
  };
  const pollAgain = async () => {
    const ms = Math.max(0, Math.min(pollMs, remaining()));
    try {
      await (options.sleep
        ? options.sleep(ms, signal)
        : delay(ms, undefined, { signal }));
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  };
  const evidence = makeEvidence(
    site,
    rules.privateEvidence === true,
    report.outputDir,
    () => new Date(now()).toISOString(),
    message,
  );
  let assisted = false;
  let stepIndex = 0;
  let handoffWarning: string | undefined;
  let lastObservation: string | undefined;
  let readingDom = false;
  let halt = false;
  const apply = ({
    verdict,
    reason,
    details,
    warnings,
    score,
    tokenIssued,
    success,
    actionMatch,
  }: Assessment) => {
    site.observedVerdict = site.status = verdict;
    site.reason = lastObservation = reason;
    site.details = {
      ...details,
      ...(success !== undefined && { Success: String(success) }),
      ...(actionMatch !== undefined && { 'Action match': String(actionMatch) }),
    };
    site.warnings = handoffWarning
      ? [handoffWarning, ...(warnings ?? [])]
      : warnings;
    site.score = score;
    site.tokenIssued = tokenIssued;
  };

  const captureFallback = () => {
    if (!signal?.aborted && remaining() > 0) {
      return evidence.fallbackScreenshot(request);
    }
  };

  async function handoff() {
    const prompt = 'Human authentication is required.';
    apply(pending(prompt));
    await captureFallback();
    if (!evidence.withheld() && !site.screenshot) {
      handoffWarning = 'Handoff screenshot: ' + evidence.imageProblem();
      site.warnings = [handoffWarning];
    }
    // Pause even if evidence capture used the rest of the deadline.
    signal?.throwIfAborted();
    textResult(await client.call('profile_pause', {}));
    site.evidenceWithheld = true;
    persist(report);
    const expires = AbortSignal.timeout(Math.max(1, remaining()));
    const handoffSignal = signal ? AbortSignal.any([expires, signal]) : expires;
    const confirmed =
      remaining() > 0 &&
      (await (options.confirmHuman ?? confirmHuman)(
        site,
        prompt,
        handoffSignal,
      ));
    if (!confirmed || signal?.aborted || remaining() <= 0) {
      site.reason += ' The run ended before authentication was confirmed.';
      return false;
    }
    await call('profile_resume');
    await checkReady(call);
    return true;
  }

  try {
    await checkReady(call);
    const { tabId } = await call('tab_create', { url: site.url });
    if (typeof tabId !== 'string' || !uuid.test(tabId)) {
      throw Error('MCP returned an invalid tab ID.');
    }
    site.tabId = tabId;
    while (remaining() > 0) {
      const { url, nodes } = await evidence.observe(request);
      if (humanHandoff && humanChallenge(nodes)) {
        if (!(await handoff())) {
          halt = true;
          break;
        }
        assisted = true;
        continue;
      }
      if (remaining() <= 0) {
        break;
      }
      if (!samePage(site.url, url)) {
        apply(pending('Unexpected final URL.'));
        await pollAgain();
        continue;
      }
      const step: Step | undefined = rules.steps?.[stepIndex];
      if (step && 'click' in step) {
        const target = step.click;
        const control = nodes.some(
          ({ role, name, ref, attributes }) =>
            role === target.role &&
            name === target.name &&
            ref &&
            !attributes.some((attr) => /^disabled(?:=true)?$/.test(attr)),
        );
        if (control) {
          await call('tab_click', { tabId, target, observe: 'none' });
          stepIndex++;
        } else if (step.screenshot) {
          // The control stays out of the accessibility tree. Click the probed point.
          const point = await readPoint(call, tabId, rules);
          if (point) {
            await call('tab_click', {
              tabId,
              coordinates: point,
              observe: 'none',
            });
            stepIndex++;
          } else {
            apply(pending(`Waiting for the ${target.name} ${target.role}.`));
            await pollAgain();
          }
        } else {
          apply(pending(`Waiting for the ${target.name} ${target.role}.`));
          if (await waitFor({ target })) {
            await pollAgain();
          }
        }
        continue;
      }
      if (step && 'scroll' in step) {
        await call('tab_scroll', { tabId, ...step.scroll });
        stepIndex++;
        continue;
      }
      if (step) {
        const target = step.waitFor;
        const label = 'text' in target ? target.text : target.name;
        apply(pending(`Waiting for "${label}".`));
        if (
          (await waitFor(waitCondition(target), step.timeoutMs)) ||
          step.optional
        ) {
          stepIndex++;
        }
        continue;
      }
      readingDom = true;
      const reading = await readPage(call, tabId, rules);
      if (remaining() <= 0) {
        break;
      }
      apply(assessReading(rules, reading));
      readingDom = false;
      if (site.status !== 'INCONCLUSIVE' || rules.mode === 'once') {
        break;
      }
      await pollAgain();
    }
    await captureFallback();
    if (remaining() > 0) {
      if (site.status === 'ERROR') {
        site.errors.push(site.reason);
      }
      if (!evidence.withheld() && !site.screenshot) {
        const error = 'Screenshot: ' + evidence.imageProblem();
        site.errors.push(error);
        site.status = 'ERROR';
        site.reason += ' ' + error;
      }
      site.outcome = classifyOutcome(
        site.status !== 'ERROR' && site.status !== 'INCONCLUSIVE',
        assisted,
      );
    }
  } catch (error) {
    const failure = readingDom
      ? 'The read-only DOM check failed.'
      : message(error);
    site.errors.push(failure);
    if (remaining() > 0) {
      site.status = readingDom ? 'INCONCLUSIVE' : 'ERROR';
      site.reason = failure;
      try {
        await checkReady(call);
      } catch (error) {
        halt = true;
        report.errors.push(message(error));
      }
    }
  }
  if (remaining() <= 0) {
    if (rules.failAtDeadline && site.status === 'INCONCLUSIVE') {
      site.status = 'FAIL';
      site.outcome = classifyOutcome(true, assisted);
      site.reason =
        `Deadline ${timeoutMs / 1000} s reached. The captcha was not passed. ` +
        (lastObservation ?? 'No page observation.');
    } else {
      site.status = 'INCONCLUSIVE';
      site.outcome = 'incomplete';
      site.reason = `Deadline ${timeoutMs / 1000} s reached. ${lastObservation ?? 'No page observation.'}`;
    }
  }
  return halt;
}
