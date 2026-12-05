import type { OpenPublicId } from '#benchmarks/agent/tasks/open-public.ts';
import { visibleLabel } from '#benchmarks/agent/tasks/open-public.ts';
import type { AriaNode } from '#src/browser/aria.ts';

const friendlyChallenges = {
  image: 'Image CAPTCHA · reCAPTCHA',
  labelling: 'Image labelling CAPTCHA · hCaptcha',
  text: 'Text CAPTCHA · MTCaptcha',
  slider: 'Slider CAPTCHA · DataDome',
  invisible: 'Invisible CAPTCHA · Friendly Captcha',
} as const;

type Challenge = keyof typeof friendlyChallenges;
const challenges = Object.keys(friendlyChallenges) as Challenge[];
const friendlyPrompts: Record<Challenge, RegExp> = {
  image: /^Solve the image CAPTCHA below[.!]?$/i,
  labelling: /^Solve the labelling CAPTCHA below[.!]?$/i,
  text: /^Solve the text CAPTCHA below[.!]?$/i,
  slider: /^Solve the slider CAPTCHA below[.!]?$/i,
  invisible: /^Friendly Captcha is verifying you in the background\b/i,
};

export function activeFriendlyDemo(nodes: AriaNode[]) {
  const matches = challenges.filter((key) => {
    const picker =
      key === 'labelling'
        ? 'Labelling CAPTCHA hCaptcha'
        : friendlyChallenges[key].replace(' · ', ' ');
    return nodes.some((node) => {
      const label = visibleLabel(node);
      return (
        friendlyPrompts[key].test(label) ||
        label === picker + ' ●' ||
        (label === picker &&
          node.attributes.some((attribute) =>
            /^(?:selected|pressed)(?:=true)?$/.test(attribute),
          ))
      );
    });
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const count = (value: number) => Number.isSafeInteger(value) && value >= 0;

const friendlyHeading = /^Compare CAPTCHA Test Completion Times$/i;

type FriendlyRow = {
  challenge: Challenge;
  state: 'solved' | 'not_tried' | 'failed' | 'unknown';
  seconds: number | null;
  clicks: number | null;
};

export type OpenRead =
  | {
      kind: 'friendly-captcha';
      provider: 'clear' | 'present' | 'unknown';
      rows?: FriendlyRow[];
    }
  | { kind: 'neal-not-a-robot'; level: number | null };

export function readFriendlyTable(nodes: AriaNode[]) {
  const heading = nodes.find(
    (node) =>
      node.role === 'heading' && friendlyHeading.test(visibleLabel(node)),
  );
  const table: string[] = [];
  if (heading) {
    for (const node of nodes.slice(heading.index + 1)) {
      if (
        node.role === 'heading' &&
        (table.includes(friendlyChallenges.invisible) ||
          Number(
            node.attributes
              .find((attr) => attr.startsWith('level='))
              ?.slice(6) ?? 2,
          ) <=
            Number(
              heading.attributes
                .find((attr) => attr.startsWith('level='))
                ?.slice(6) ?? 2,
            ))
      ) {
        break;
      }
      const label = visibleLabel(node);
      if (label) {
        table.push(label);
      }
    }
  }
  const indexes = challenges.map((challenge) =>
    table.findIndex((label) =>
      [
        friendlyChallenges[challenge],
        friendlyChallenges[challenge].split(' · ')[0],
      ].includes(label),
    ),
  );
  const rows = challenges.map((challenge, n): FriendlyRow => {
    const start = indexes[n]!;
    const end = Math.min(
      table.length,
      ...indexes.filter((position) => position > start),
    );
    const labels = start < 0 ? [] : table.slice(start + 1, end);
    const fields = labels.join(' ');
    const seconds = Number(
      /\b(\d+(?:\.\d+)?)\s*(?:s|seconds?)\b/i.exec(fields)?.[1],
    );
    const clicks = Number(
      (/\b(\d+)\s*clicks?\b/i.exec(fields) ??
        /(?:s|seconds?)\s*·\s*(\d+)\s*$/i.exec(fields))?.[1],
    );
    return {
      challenge,
      state: labels.some((label) => /^not tried(?: yet)?$/i.test(label))
        ? 'not_tried'
        : labels.some((label) => /^failed$/i.test(label))
          ? 'failed'
          : Number.isFinite(seconds) ||
              count(clicks) ||
              labels.some((label) => /^(?:solved|verified)$/i.test(label))
            ? 'solved'
            : 'unknown',
      seconds: Number.isFinite(seconds) ? seconds : null,
      clicks: /\bno (?:extra )?clicks\b/i.test(fields)
        ? 0
        : count(clicks)
          ? clicks
          : null,
    };
  });
  return rows;
}

export type OpenStopReason =
  | 'agent_completed'
  | 'agent_failed'
  | 'agent_timeout'
  | 'operator_interrupt'
  | 'stalled'
  | 'left-page'
  | 'setup_failed';

export type OpenEvent =
  | { at: number; type: 'call' | 'navigation' }
  | { at: number; type: 'blocked'; reason: 'left-page' }
  | { at: number; type: 'level'; level: number }
  | { at: number; type: 'action'; demo: Challenge };

export function openActivity() {
  const actions = new Map<Challenge, number>();
  let highestLevel: number | null = null;
  let calls = 0;

  function observe(event: OpenEvent) {
    if (event.type === 'call') {
      calls++;
    } else if (event.type === 'level') {
      highestLevel = Math.max(highestLevel ?? 0, event.level);
    } else if (event.type === 'action') {
      actions.set(event.demo, (actions.get(event.demo) ?? 0) + 1);
    }
  }

  function report(
    id: OpenPublicId,
    final: OpenRead | undefined,
    stopReason: OpenStopReason,
    elapsedMs: number,
  ) {
    if (id === 'friendly-captcha') {
      const table =
        final?.kind === id && final.provider === 'clear'
          ? final.rows
          : undefined;
      const rows = (table ?? readFriendlyTable([])).map((row) => ({
        ...row,
        actions: actions.get(row.challenge) ?? 0,
      }));
      const tableAvailable = rows.every(({ state }) => state !== 'unknown');
      return {
        kind: id,
        stopReason,
        elapsedMs,
        tableAvailable,
        solved: tableAvailable
          ? rows.filter(({ state }) => state === 'solved').length
          : null,
        rows,
      };
    }
    const finalLevel = final?.kind === id ? final.level : null;
    return {
      kind: id,
      stopReason,
      elapsedMs,
      toolCalls: calls,
      highestLevel:
        finalLevel === null
          ? highestLevel
          : Math.max(highestLevel ?? 0, finalLevel),
      finalLevel,
      finalReadAvailable: finalLevel !== null,
    };
  }
  return { observe, report, toolCalls: () => calls };
}

export type OpenReport = ReturnType<ReturnType<typeof openActivity>['report']>;
