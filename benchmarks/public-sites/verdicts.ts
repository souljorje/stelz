export type Verdict =
  'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'UNSUPPORTED' | 'ERROR';
export type Assessment = {
  verdict: Verdict;
  reason: string;
  details: Record<string, string>;
  challenge?: string;
  warnings?: string[];
  score?: number;
  tokenIssued?: boolean;
};

type Node = {
  role: string;
  text: string;
  index: number;
  end: number;
  indent: number;
  parent?: Node;
  ignored: boolean;
  busy: boolean;
};
export type Field = {
  label: string;
  value: string;
  index: number;
  busy: boolean;
};

export type PublicSite = {
  id: string;
  name: string;
  url: string;
  assess: (observation: { nodes: Node[]; snapshot: string }) => Assessment;
  normalizeSnapshot?: (snapshot: string) => string;
  domRead?: {
    reportName: string;
    expression: string;
    assess: (result: Record<string, unknown>) => Assessment;
  };
  resultMarker?: string;
  waitTarget?: { role: 'button'; name: string };
  screenshot?: { heading: string; control: string };
  reportDetails?: readonly (readonly [key: string, label: string])[];
  demoClick?: {
    target: { role: 'button'; name: string };
    missingReason: string;
    readAction: (
      action: Record<string, unknown>,
    ) => Record<string, unknown> | undefined;
  };
};

export const VALUE_ROLES = new Set([
  'text',
  'generic',
  'paragraph',
  'heading',
  'status',
  'alert',
  'term',
  'definition',
]);
const CELL_ROLES = new Set(['cell', 'gridcell', 'rowheader', 'columnheader']);

export function clean(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function key(text: string): string {
  return clean(text)
    .toLowerCase()
    .replace(/[.!?:]+$/, '')
    .trim();
}

function quoted(text: string): { value: string; end: number } | undefined {
  const match = /^("(?:\\.|[^"\\])*"|'(?:''|[^'])*')/.exec(text);
  if (!match) {
    return;
  }
  const token = match[0];
  if (token[0] === "'") {
    return { value: token.slice(1, -1).replace(/''/g, "'"), end: token.length };
  }
  try {
    return { value: JSON.parse(token), end: token.length };
  } catch {
    return { value: token.slice(1, -1), end: token.length };
  }
}

function documentation(text: string): boolean {
  return /^(?:learn more|how to use this demo|json responses?|what websites see about you|faq|faqs|frequently asked questions(?: \(faq\))?|(?:sample|example)(?: json| response| responses| result| results| output| code)*)$/.test(
    key(text),
  );
}

// Read ARIA entries, not text that merely resembles a result inside a YAML scalar.
function parse(snapshot: string): Node[] {
  const nodes: Node[] = [];
  const stack: Node[] = [];
  let blockIndent: number | undefined;
  let documentationLevel: number | undefined;
  for (const line of snapshot.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const indent = /^\s*/.exec(line)![0].length;
    if (blockIndent !== undefined) {
      if (indent > blockIndent) {
        continue;
      }
      blockIndent = undefined;
    }
    const entry = /^\s*-\s+(.+)$/.exec(line);
    if (!entry) {
      continue;
    }
    let source = entry[1]!;
    const outer = quoted(source);
    if (outer && /^\s*:/.test(source.slice(outer.end))) {
      source = outer.value + source.slice(outer.end);
    }
    const role = /^([a-z][\w-]*)(?=\s|:|$)/.exec(source)?.[1];
    if (!role) {
      continue;
    }
    const rest = source.slice(role.length).trim();
    const scalar = rest.startsWith(':') ? rest.slice(1).trim() : undefined;
    const text = clean(
      scalar !== undefined
        ? (quoted(scalar)?.value ?? scalar)
        : (quoted(rest)?.value ?? ''),
    );
    const literal = scalar !== undefined && /^[|>][+-]?$/.test(scalar);
    if (literal) {
      blockIndent = indent;
    }
    while (stack.length && stack[stack.length - 1]!.indent >= indent) {
      stack.pop()!.end = nodes.length;
    }
    const parent = stack[stack.length - 1];
    if (role === 'heading') {
      const level = Number(/\[level=(\d+)\]/.exec(rest)?.[1] ?? 1);
      if (documentationLevel !== undefined && level <= documentationLevel) {
        documentationLevel = undefined;
      }
      if (documentation(text)) {
        documentationLevel = Math.min(documentationLevel ?? level, level);
      }
    }
    const node: Node = {
      role,
      text,
      index: nodes.length,
      end: 0,
      indent,
      parent,
      ignored:
        !!parent?.ignored ||
        documentationLevel !== undefined ||
        literal ||
        /^(?:code|pre|tooltip)$/.test(role) ||
        /^[{[]/.test(text) ||
        (/^(?:region|group|generic|paragraph|text)$/.test(role) &&
          documentation(text)),
      busy: !!parent?.busy || /\[busy(?:=true)?\]/.test(rest),
    };
    nodes.push(node);
    stack.push(node);
  }
  for (const node of stack) {
    node.end = nodes.length;
  }
  return nodes;
}

export function section(
  nodes: Node[],
  start: string,
  stop: RegExp,
): Node[] | undefined {
  let first = -1;
  for (const node of nodes) {
    if (
      !node.ignored &&
      key(node.text) === key(start) &&
      (node.role === 'heading' || node.role === 'region')
    ) {
      first = node.index;
    }
  }
  if (first < 0) {
    return;
  }
  let last = nodes.length;
  for (let i = first + 1; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (
      /^(?:heading|region|generic|text|link)$/.test(node.role) &&
      stop.test(key(node.text))
    ) {
      last = i;
      break;
    }
  }
  return nodes.slice(first + 1, last).filter((node) => !node.ignored);
}

function splitField(
  text: string,
  labels: string[],
  spaceSeparator = true,
): { label: string; value: string } | undefined {
  const normalized = clean(text);
  const lower = normalized.toLowerCase();
  for (const label of labels) {
    const name = label.toLowerCase();
    const rest = lower.slice(name.length);
    if (
      lower === name ||
      (lower.startsWith(name) &&
        (spaceSeparator ? /^[\s:|-]/ : /^\s*[:|]/).test(rest))
    ) {
      return {
        label,
        value: normalized
          .slice(name.length)
          .replace(/^[\s:|-]+/, '')
          .trim(),
      };
    }
  }
}

function cellText(cell: Node, nodes: Node[]): string {
  return (
    cell.text ||
    nodes
      .filter(
        (node) =>
          node.index > cell.index &&
          node.index < cell.end &&
          !node.ignored &&
          VALUE_ROLES.has(node.role) &&
          node.text,
      )
      .map((node) => node.text)
      .join(' ')
  );
}

export function fields(
  nodes: Node[],
  labels: string[],
  options: {
    rowsOnly?: boolean;
    spaceSeparator?: boolean;
  } = {},
): Field[] {
  const result: Field[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.role === 'row') {
      const cells = nodes.filter(
        (child) =>
          child.index > node.index &&
          child.index < node.end &&
          CELL_ROLES.has(child.role),
      );
      const label = splitField(
        cells.length ? cellText(cells[0]!, nodes) : node.text,
        labels,
      );
      if (label) {
        result.push({
          ...label,
          value: label.value || (cells[1] ? cellText(cells[1], nodes) : ''),
          index: node.index,
          busy: node.busy || cells.some((cell) => cell.busy),
        });
      }
      while (i + 1 < nodes.length && nodes[i + 1]!.index < node.end) {
        i++;
      }
      continue;
    }
    if (options.rowsOnly || !VALUE_ROLES.has(node.role)) {
      continue;
    }
    const label = splitField(
      node.text,
      labels,
      options.spaceSeparator ?? false,
    );
    if (!label) {
      continue;
    }
    let value = label.value;
    let busy = node.busy;
    if (!value) {
      for (let j = i + 1; j < nodes.length; j++) {
        const next = nodes[j]!;
        if (
          splitField(next.text, labels, options.spaceSeparator ?? false) ||
          next.role === 'row'
        ) {
          break;
        }
        if (VALUE_ROLES.has(next.role) && next.text) {
          value = next.text;
          busy ||= next.busy;
          break;
        }
      }
    }
    result.push({ label: label.label, value, index: node.index, busy });
  }
  return result;
}

export function detailsFor(observed: Field[]): Record<string, string> {
  const details: Record<string, string> = {};
  for (const field of observed) {
    details[field.label] =
      details[field.label] === undefined
        ? field.value
        : `${details[field.label]} | ${field.value}`;
  }
  return details;
}

export function assessment(
  verdict: Verdict,
  reason: string,
  details: Record<string, string> = {},
  warnings: string[] = [],
): Assessment {
  return { verdict, reason, details, ...(warnings.length ? { warnings } : {}) };
}

function humanChallenge(nodes: Node[]): string | undefined {
  const visible = nodes.filter((node) => !node.ignored);
  const verification =
    /^(?:please )?(?:verify (?:that )?you(?: are|'re) (?:a )?human|verify (?:that )?you(?: are|'re) not a (?:robot|bot)|confirm (?:that )?you(?: are|'re) (?:a )?human|human verification|complete (?:the )?(?:captcha|security check)|authentication required|sign in to continue|log in to continue|verify your profile|enter (?:your |the )?(?:verification|authentication|security|one-time) code)$/;
  const action = visible.some(
    (node) =>
      /^(?:button|checkbox)$/.test(node.role) &&
      /^(?:verify|continue|submit|i'm not a robot|i am not a robot|i am human)$/.test(
        key(node.text),
      ),
  );
  for (const node of visible) {
    const name = key(node.text);
    if (
      /^(?:heading|dialog|alert)$/.test(node.role) &&
      verification.test(name)
    ) {
      return `Human action required: ${node.text}`;
    }
    if (
      node.role === 'checkbox' &&
      /^(?:i'm not a robot|i am not a robot|i am human|verify you are human)$/.test(
        name,
      )
    ) {
      return `Human verification required: ${node.text}`;
    }
    if (
      node.role === 'iframe' &&
      /^(?:recaptcha|hcaptcha|(?:widget containing a )?cloudflare security challenge)$/.test(
        name,
      )
    ) {
      return `Human verification required: ${node.text}`;
    }
    if (
      node.role === 'textbox' &&
      /^(?:captcha|captcha code|verification code|authentication code|one-time (?:code|password)|security code)$/.test(
        name,
      )
    ) {
      return `Human authentication required: ${node.text}`;
    }
    if (
      /^(?:text|generic|paragraph|status)$/.test(node.role) &&
      (/^verifying you are human(?:\. this may take a few seconds)?$/.test(
        name,
      ) ||
        (action && verification.test(name)))
    ) {
      return `Human verification required: ${node.text}`;
    }
    if (
      /^(?:heading|form|dialog)$/.test(node.role) &&
      /^(?:sign in|log in|login|two-factor authentication|multi-factor authentication)$/.test(
        name,
      )
    ) {
      const inputs = visible.some(
        (input) =>
          input.role === 'textbox' &&
          /^(?:email(?: address)?|username|password|verification code|one-time (?:code|password))$/.test(
            key(input.text),
          ) &&
          (node.role === 'heading' ||
            (input.index > node.index && input.index < node.end)),
      );
      if (inputs) {
        return `Human authentication required: ${node.text}`;
      }
    }
  }
}

export function pending(text: string): boolean {
  return /^(?:(?:loading|scanning|checking|initializing)(?: (?:your |the )?(?:browser|fingerprint|location|proxy|bot|scan|results|data)(?: results| checks)?)?|pending|in progress|please wait|not started|waiting for results)[\s.!…]*$/.test(
    clean(text).toLowerCase(),
  );
}

export function scoreResult(json: string, tokenIssued: boolean): Assessment {
  try {
    const result = JSON.parse(json);
    if (Number.isFinite(result?.score)) {
      return {
        ...assessment('PASS', 'The demo published a numeric score.'),
        score: result.score,
        tokenIssued,
      };
    }
  } catch {
    // An unfamiliar response supplies no score.
  }
  return {
    ...assessment('INCONCLUSIVE', 'The demo published no numeric score.'),
    tokenIssued,
  };
}

export function assessSnapshot(
  site: PublicSite,
  snapshot: string,
  expectedPage = true,
): Assessment {
  snapshot = site.normalizeSnapshot?.(snapshot) ?? snapshot;
  const nodes = parse(snapshot);
  const challenge = humanChallenge(nodes);
  if (challenge) {
    return { ...assessment('INCONCLUSIVE', challenge), challenge };
  }
  if (!expectedPage) {
    return assessment('INCONCLUSIVE', 'Unexpected final URL.');
  }
  return site.assess({ nodes, snapshot });
}
