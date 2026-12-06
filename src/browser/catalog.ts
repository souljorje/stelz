import { FILE_COUNT, FILE_ID } from '#src/profiles/file-contract.ts';

import {
  ACTION_LIMIT_MS,
  EVALUATE_DEFAULT_MS,
  EVALUATE_MAX_MS,
  EVALUATE_MIN_MS,
  evaluateLimit,
  observedLimit,
  TYPING_LIMIT_MS,
  WAIT_DEFAULT_MS,
  WAIT_MAX_MS,
  waitLimit,
} from './deadlines.ts';
import {
  DEFAULT_MAX_CHARS,
  MAX_MAX_CHARS,
  MIN_MAX_CHARS,
} from './snapshot-view.ts';
import { isTypingMode, TYPING_MODES } from './typing.ts';

export type Tool = {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
};
/** A request that the upstream contracts build and `fetchSpec` sends. */
export type RequestSpec = {
  method: string;
  path: string;
  auth: string;
  responseKind?: ResultKind;
  body?: unknown;
};
export type Contracts = {
  TOOL_DEFS: Tool[];
  TOOL_NAMES: string[];
  runTool(
    name: string,
    args: Record<string, unknown>,
    context: { userId: string; sessionKey: string },
    url: string,
    config: Record<string, unknown>,
  ): Promise<{ spec: { responseKind?: ResultKind }; payload: unknown }>;
  /** Build the request of one tool call. `runTool` calls it, then `fetchSpec`. */
  buildRequest(
    name: string,
    args: Record<string, unknown>,
    context: { userId: string; sessionKey: string },
  ): RequestSpec;
  /** Send one request to the Camofox server. */
  fetchSpec(
    baseUrl: string,
    spec: RequestSpec,
    config: Record<string, unknown>,
  ): Promise<unknown>;
};
/** The shape of an upstream payload. Only the MCP server turns it into text and images. */
export type ResultKind = 'json' | 'snapshot' | 'image';
/**
 * What a tool returns. After a click, type, select, or press, `observation` is the page as a snapshot reply (a diff, or the full view with `baseline`).
 * When that read failed, it is `{ error }`. The action itself did succeed, and a caller must not repeat it.
 */
export type ToolResult = {
  kind: ResultKind;
  payload: unknown;
  observation?: ToolResult | { error: string };
};

// default: listed. scripts: listed only for a profile that allows scripts. held: reviewed, not listed.
// Every upstream tool that no entry names is held too. Each Camofox release adds tools and properties, so review them before you add an entry.
export type Policy = 'default' | 'scripts' | 'held';
export type Entry = {
  /** The Stelz name. One operation has one name in every surface. */
  name: string;
  /** The upstream tool name that `runTool` receives. */
  upstream?: string;
  localSchema?: Tool['inputSchema'];
  description?: string;
  /** Upstream properties that Stelz does not expose. */
  hiddenProperties?: string[];
  /** Properties that Stelz adds or replaces. */
  extraProperties?: Record<string, unknown>;
  policy: Policy;
  /** `core` tools are in both groups. `full` tools are only in `full`. */
  group: 'core' | 'full';
  /** The time limit of one call in milliseconds, with the read of the page after an action. The caller waits this long, plus the margins. */
  deadline(args: Record<string, unknown>): number;
};
/** Upstream tools that Stelz never lists and never names. They write or read cookies and storage, send files, or set the viewport. */
export const excluded: readonly string[] = [
  'camofox_import_cookies',
  'camofox_import_local_storage',
  'camofox_export_storage_state',
  'camofox_upload',
  'camofox_viewport',
];

const action = () => ACTION_LIMIT_MS;
const typingMode = {
  type: 'string',
  enum: [...TYPING_MODES],
  description:
    'Typing mode for this call. Omit to use the profile default. Balanced uses paced input if its estimated duration is at most 10 seconds. ' +
    `Longer text uses bulk entry. Keyboard uses paced input without bulk fallback, for up to ${TYPING_LIMIT_MS / 60_000} minutes. ` +
    'Text that needs longer fails before the field changes. Paced input can include corrected typos in plain text fields. Instant uses bulk entry.',
};
const waitTimeout = {
  type: 'number',
  minimum: 0,
  maximum: WAIT_MAX_MS,
  description: `Maximum milliseconds to wait. Default ${WAIT_DEFAULT_MS}. Maximum ${WAIT_MAX_MS}.`,
};
// A role/name selector, as a snapshot shows it. `tab_snapshot` calls it a scope. An action and tab_wait call it a target.
const selectorProperties = {
  role: {
    type: 'string',
    description: 'Role from the snapshot.',
  },
  name: {
    type: 'string',
    description: 'Accessible name from the snapshot.',
  },
  nth: {
    type: 'integer',
    minimum: 0,
    description: 'Match index.',
  },
};
const target = {
  type: 'object',
  additionalProperties: false,
  required: ['role', 'name'],
  description: 'Element by role and name.',
  properties: selectorProperties,
};
const observe = {
  type: 'string',
  enum: ['diff', 'none'],
  description: 'Page read after the action. Default diff.',
};
const evaluateTimeout = {
  type: 'integer',
  minimum: EVALUATE_MIN_MS,
  maximum: EVALUATE_MAX_MS,
  description: `Deadline in milliseconds. Default ${EVALUATE_DEFAULT_MS}. Maximum ${EVALUATE_MAX_MS}. On timeout the tab stays open and the script can still run in the page.`,
};
// The arguments that shape a snapshot reply. See docs/mcp.md#tab_snapshot.
const snapshotProperties = {
  scope: {
    type: 'object',
    additionalProperties: false,
    required: ['role'],
    description:
      'Read only the subtree of one element. The element can be a container that has no ref. If more than one element matches, pass nth.',
    properties: {
      role: {
        type: 'string',
        description: 'The role, such as navigation, list, or table.',
      },
      name: {
        type: 'string',
        description: 'The accessible name. Not case-sensitive.',
      },
      nth: {
        type: 'integer',
        minimum: 0,
        description: 'Which match to use, from 0, in page order.',
      },
    },
  },
  contains: {
    type: 'string',
    description:
      'Read only the lines that contain this text, with their parent lines. Not case-sensitive.',
  },
  diff: {
    type: 'boolean',
    description:
      'Read only the lines that changed since the last snapshot that you got for this tab. ' +
      'Without an earlier snapshot, or when the diff is not smaller than the full view, the reply is the full view with baseline true.',
  },
  collapse: {
    type: 'boolean',
    description:
      "Default true. Replace a run of similar items with its first item and one line, '… N more like this'. " +
      'The other items have no refs in the reply. Pass false, or use scope or contains, to read them.',
  },
  maxChars: {
    type: 'integer',
    minimum: MIN_MAX_CHARS,
    maximum: MAX_MAX_CHARS,
    description: `Maximum characters of page text in one reply. Default ${DEFAULT_MAX_CHARS}. Maximum ${MAX_MAX_CHARS}.`,
  },
  offset: {
    type: 'integer',
    minimum: 0,
    description:
      'Character offset in the view. Use nextOffset of the last reply, with its viewId.',
  },
  viewId: {
    type: 'string',
    description: 'The viewId of the last reply. Required with offset.',
  },
  includeScreenshot: {
    type: 'boolean',
    description: 'Add a screenshot of the page. Default false.',
  },
  includeStructure: {
    type: 'boolean',
    description:
      'Add the forms and the tables of the page as compact JSON after the page text. The table ids for tab_table_rows are in it. Default false.',
  },
};
const shapingArguments = [
  'scope',
  'contains',
  'diff',
  'collapse',
  'includeScreenshot',
  'includeStructure',
];
const entry = (
  name: string,
  upstream: string,
  group: Entry['group'],
  more: Partial<Entry> = {},
): Entry => ({
  name,
  upstream,
  policy: 'default',
  group,
  deadline: action,
  ...more,
});

const fileId = { type: 'string', pattern: FILE_ID.source };
const tabIdDescription = 'Tab ID.';
const elementFileProperties = {
  tabId: { type: 'string', description: tabIdDescription },
  target,
  ref: {
    type: 'string',
    description: 'Element ref from the latest observation.',
  },
  selector: { type: 'string', description: 'Selector for one element.' },
  observe,
};
function fileTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): Entry {
  return {
    name,
    description,
    group: 'full',
    policy: 'default',
    deadline: required.includes('tabId')
      ? observedLimit(ACTION_LIMIT_MS)
      : action,
    localSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export const entries: readonly Entry[] = [
  entry('tab_list', 'camofox_list_tabs', 'core'),
  entry('tab_create', 'camofox_create_tab', 'core', {
    description:
      'Open a new tab in the browser of this profile and go to a URL. Returns the tabId for later calls.',
  }),
  entry('tab_close', 'camofox_close_tab', 'core'),
  entry('tab_navigate', 'camofox_navigate', 'core', {
    description:
      'Go to a URL in a tab, or use a search macro such as @google_search or @youtube_search.',
  }),
  entry('tab_back', 'camofox_back', 'core'),
  entry('tab_snapshot', 'camofox_snapshot', 'core', {
    hiddenProperties: ['annotateScreenshot'],
    extraProperties: snapshotProperties,
    description:
      'Read the page of a tab as an accessibility snapshot. The first line is JSON with url, refsCount, truncated, nextOffset, viewId, and baseline. ' +
      'The page text follows, with element refs (e1, e2, and so on) for tab_click, tab_type, tab_select, and other tools. The reply has no screenshot unless includeScreenshot is true. ' +
      'Use scope or contains to read a part of a long page. Set diff to true to read only the lines that changed since your last snapshot. Refs on unchanged lines of a diff may have shifted. ' +
      'A tool refuses a ref that this connection did not see in a reply, or that now names another element. Read tab_snapshot again, then use a ref that the reply shows. ' +
      'A long reply is cut at maxChars. If truncated is true and nextOffset is present, call again with that offset and the same viewId to read more. This call takes no new snapshot.',
  }),
  entry('tab_click', 'camofox_click', 'core', {
    extraProperties: {
      target,
      observe,
      coordinates: {
        type: 'object',
        properties: {
          x: { type: 'number', minimum: 0 },
          y: { type: 'number', minimum: 0 },
        },
        required: ['x', 'y'],
        additionalProperties: false,
        description: 'Viewport CSS pixels from top left.',
      },
      expected_role: {
        type: 'string',
        description: 'Check the target ARIA role.',
      },
      expected_accessible_name: {
        type: 'string',
        description: 'Check the target accessible name.',
      },
      button: {
        type: 'string',
        enum: ['left', 'right'],
        description: 'Default left. Use right for a page context menu.',
      },
    },
    deadline: observedLimit(ACTION_LIMIT_MS),
    description:
      'Click an element or a viewport point in a Camoufox tab. Pass exactly one of target, ref, selector, and coordinates. ' +
      'For coordinates, read a fresh viewport image with tab_screenshot and scale set to css. Use expected_role or expected_accessible_name only for element clicks. ' +
      'A captcha control is usually absent from the snapshot. Click its point from a fresh css screenshot. Solve image grids in one round: one screenshot, the chosen tiles, then the submit button. Then read a fresh observation. ' +
      'A widget hit band can sit below the drawn box. When an accepted click leaves the widget unchanged, click again about 15 pixels lower inside the widget.',
  }),
  entry('tab_type', 'camofox_type', 'core', {
    extraProperties: { mode: typingMode, target, observe },
    deadline: observedLimit(TYPING_LIMIT_MS),
    description: 'Type text into an element in a Camoufox tab.',
  }),
  entry('tab_press', 'camofox_press', 'core', {
    extraProperties: { observe },
    deadline: observedLimit(ACTION_LIMIT_MS),
    description:
      'Press a single keyboard key in a Camoufox tab (e.g., Enter, Escape, Tab, ArrowDown). Use tab_type to enter text.',
  }),
  entry('tab_select', 'camofox_select', 'core', {
    extraProperties: { target, observe },
    deadline: observedLimit(ACTION_LIMIT_MS),
    description:
      'Choose an option in a native <select> dropdown in a Camoufox tab. Pass its value or visible label.',
  }),
  entry('tab_scroll', 'camofox_scroll', 'core'),
  entry('tab_screenshot', 'camofox_screenshot', 'core', {
    description:
      'Take a screenshot of a Camoufox page. For detail, use a region with a long edge up to about 700 CSS px. ' +
      'Viewport x = region.x + original image x ÷ returned ratio, and likewise for y.',
    extraProperties: {
      fullPage: {
        type: 'boolean',
        description: 'Full scrollable page. Default false.',
      },
      scale: {
        type: 'string',
        enum: ['device', 'css'],
        description: 'Default device.',
      },
      region: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
        },
        required: ['x', 'y', 'width', 'height'],
        additionalProperties: false,
        description: 'Viewport CSS px from top left.',
      },
    },
  }),
  entry('tab_wait', 'camofox_wait', 'core', {
    hiddenProperties: ['dismissConsent'],
    deadline: waitLimit,
    extraProperties: {
      timeout: waitTimeout,
      target,
      contains: {
        type: 'string',
        description: 'Wait for text on a page line. Ignore case.',
      },
    },
    description:
      'Wait for a Camoufox page. Pass one of target or contains to wait for an element or text. Stelz reads a fresh snapshot about every 300 ms. ' +
      'With nth, wait for that match in page order. Without nth, any match suffices. Without either condition, wait for the page to settle. Only this mode uses waitForNetwork. The timeout limits both modes. ' +
      'The result is {found, waitedMs}, and a reason (timeout, paused, or releasing) when found is false. That is not an error. ' +
      'reason paused means that a person paused the profile. reason releasing means that control is ending. Stop the work in both cases.',
  }),
  fileTool(
    'tab_upload',
    'Attach staged files to one enabled file input or the exact element that opens its native file chooser. Pass file IDs from this profile. Requires Allow files.',
    {
      ...elementFileProperties,
      uploadIds: {
        type: 'array',
        items: fileId,
        minItems: 1,
        maxItems: FILE_COUNT,
        uniqueItems: true,
      },
    },
    ['tabId', 'uploadIds'],
  ),
  fileTool(
    'tab_download',
    'Left-click one element and wait for the first download event from that tab after input starts. Return the file if Stelz saves it in this profile before the deadline. After a timeout with input sent or uncertain, use a new tab for another explicit download. Requires Allow files.',
    elementFileProperties,
    ['tabId'],
  ),
  fileTool(
    'tab_read_download',
    'Read a saved download from this profile as UTF-8 text. Pass its download ID. Return complete text up to 64 KiB. Requires Allow files.',
    { downloadId: fileId },
    ['downloadId'],
  ),
  entry('tab_forward', 'camofox_forward', 'full'),
  entry('tab_refresh', 'camofox_refresh', 'full'),
  entry('tab_mouse_wheel', 'camofox_mouse_wheel', 'full'),
  entry('tab_drag', 'camofox_drag', 'full'),
  entry('tab_ax', 'camofox_ax', 'full'),
  entry('tab_actionables', 'camofox_actionables', 'full'),
  entry('tab_table_rows', 'camofox_table_rows', 'full', {
    description:
      'Read one page of rows from a table on a page. Get the table ids from tab_snapshot with includeStructure set to true (table.id or positional table-N). Use offset and limit to page through large tables.',
  }),
  entry('tab_links', 'camofox_links', 'full'),
  entry('tab_images', 'camofox_images', 'full'),
  entry('tab_extract', 'camofox_extract', 'full'),
  entry('tab_evaluate', 'camofox_evaluate', 'full', {
    policy: 'scripts',
    extraProperties: { timeoutMs: evaluateTimeout },
    deadline: evaluateLimit,
  }),
  entry('tab_init_script', 'camofox_init_script', 'full', {
    policy: 'scripts',
  }),
  entry('tab_activate', 'camofox_activate', 'full', { policy: 'held' }),
];

const byName = new Map(entries.map((item) => [item.name, item]));
const stelzNames = new Map(entries.map((item) => [item.upstream, item.name]));
/** The upstream time limit for one call of a Stelz tool. */
export function deadline(name: string, args: Record<string, unknown>): number {
  const found = byName.get(name);
  if (!found) {
    throw Error('Unknown browser tool.');
  }
  return found.deadline(args);
}

/** The time limit of the action alone. The read of the page after it has its own limit and its own timer, so the service deadline does not include it. */
export const actionDeadline = (name: string, args: Record<string, unknown>) =>
  deadline(name, { ...args, observe: 'none' });

// Stelz fixes the profile (userId) and the tab group (sessionKey). Upstream adds both to every schema and accepts both as arguments.
const routingProperties = ['userId', 'sessionKey'];
const tabIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An upstream description can name other upstream tools. Show the Stelz names.
const stelzText = (text: string) =>
  text.replace(/camofox_[a-z_]+/g, (name) => stelzNames.get(name) ?? name);

export type BrowserTool = { entry: Entry; tool: Tool };
/** The listed browser tools by Stelz name. The result holds new objects. The upstream definitions stay unchanged. */
export function browserTools(defs: readonly Tool[]): Map<string, BrowserTool> {
  const listed = entries.filter((item) => item.policy !== 'held');
  const canonical = listed.filter((item) => item.upstream);
  if (
    canonical.some(
      (item) => defs.filter((def) => def.name === item.upstream).length !== 1,
    )
  ) {
    throw Error(
      `Camofox must provide each of these tools once: ${canonical.map((item) => item.upstream).join(', ')}.`,
    );
  }
  return new Map(
    listed.map((item) => {
      if (item.localSchema) {
        return [
          item.name,
          {
            entry: item,
            tool: {
              name: item.name,
              description: item.description!,
              inputSchema: structuredClone(item.localSchema),
            },
          },
        ] as const;
      }
      const def = defs.find((def) => def.name === item.upstream)!;
      const properties = {
        ...structuredClone(
          Object.fromEntries(
            Object.entries(def.inputSchema.properties ?? {}).filter(
              ([key]) =>
                !routingProperties.includes(key) &&
                !(item.hiddenProperties ?? []).includes(key),
            ),
          ),
        ),
        ...structuredClone(item.extraProperties ?? {}),
      };
      if ('tabId' in properties) {
        properties.tabId = {
          ...(properties.tabId as object),
          description: tabIdDescription,
        };
      }
      const tool: Tool = {
        ...def,
        name: item.name,
        description: stelzText(item.description ?? def.description),
        inputSchema: {
          ...def.inputSchema,
          properties,
          ...(def.inputSchema.required
            ? { required: [...def.inputSchema.required] }
            : {}),
        },
      };
      return [item.name, { entry: item, tool }] as const;
    }),
  );
}

// A role/name selector: the scope of tab_snapshot, or the target of an action or of tab_wait. A target has a name. A scope can omit it.
function selectorArgument(value: unknown, label: 'scope' | 'target') {
  const plain = !!value && typeof value === 'object' && !Array.isArray(value);
  const { role, name, nth, ...extra } = (plain ? value : {}) as Record<
    string,
    unknown
  >;
  if (
    !plain ||
    typeof role !== 'string' ||
    !role.trim() ||
    Object.keys(extra).length ||
    (name === undefined ? label === 'target' : typeof name !== 'string') ||
    (nth !== undefined && (!Number.isInteger(nth) || (nth as number) < 0))
  ) {
    throw Error(
      label === 'scope'
        ? 'scope must be an object with a role, and optionally a name and an nth from 0.'
        : 'target must be an object with a role, a name, and optionally an nth from 0.',
    );
  }
}

function snapshotArguments(args: Record<string, unknown>) {
  const { scope, contains, offset, viewId } = args;
  for (const key of [
    'diff',
    'collapse',
    'includeScreenshot',
    'includeStructure',
  ]) {
    if (args[key] !== undefined && typeof args[key] !== 'boolean') {
      throw Error(`${key} must be true or false.`);
    }
  }
  if (contains !== undefined && (typeof contains !== 'string' || !contains)) {
    throw Error('contains must be text that is not empty.');
  }
  if (scope !== undefined) {
    selectorArgument(scope, 'scope');
  }
  if (viewId !== undefined && (typeof viewId !== 'string' || !viewId)) {
    throw Error('viewId must be the viewId of a reply.');
  }
  if (
    offset !== undefined &&
    (!Number.isInteger(offset) || (offset as number) < 0)
  ) {
    throw Error('offset must be a whole number of 0 or more.');
  }
  // An offset pages the view that a reply made. It takes no new snapshot, so it cannot also shape one.
  if (offset === undefined || offset === 0) {
    if (viewId !== undefined) {
      throw Error(
        'viewId is for paging. Pass it with the offset of the same reply.',
      );
    }
    return;
  }
  if (viewId === undefined) {
    throw Error(
      'offset needs the viewId of the reply that gave it. Read a new tab_snapshot without offset.',
    );
  }
  const shaped = shapingArguments.filter((key) => args[key] !== undefined);
  if (shaped.length) {
    throw Error(
      `offset pages the view of an earlier reply. Do not pass ${shaped.join(', ')} with it.`,
    );
  }
}

const elementTools = new Set([
  'tab_click',
  'tab_type',
  'tab_select',
  'tab_upload',
  'tab_download',
]);
function coordinateClickArguments(args: Record<string, unknown>) {
  const point = args.coordinates as Record<string, unknown> | null;
  if (
    !point ||
    typeof point !== 'object' ||
    Array.isArray(point) ||
    Object.keys(point).length !== 2 ||
    ![point.x, point.y].every(
      (value) =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0,
    )
  ) {
    throw Error('coordinates must contain non-negative numbers x and y.');
  }
  if (
    ['expected_role', 'expected_accessible_name'].some(
      (key) => args[key] !== undefined,
    ) ||
    args.button === 'right'
  ) {
    throw Error('Element checks and right clicks require an element target.');
  }
}

function actionArguments(tool: Tool, args: Record<string, unknown>) {
  if (
    args.observe !== undefined &&
    args.observe !== 'diff' &&
    args.observe !== 'none'
  ) {
    throw Error('observe must be "diff" or "none".');
  }
  if (args.target !== undefined) {
    selectorArgument(args.target, 'target');
  }
  const coordinateClick =
    tool.name === 'tab_click' && args.coordinates !== undefined;
  if (elementTools.has(tool.name)) {
    const named = ['ref', 'selector', 'target'].filter(
      (key) => args[key] !== undefined,
    ).length;
    if (named !== (coordinateClick ? 0 : 1)) {
      throw Error(
        coordinateClick
          ? 'Pass coordinates as the only click target.'
          : 'Pass exactly one of ref, selector, and target.',
      );
    }
  }
  if (coordinateClick) {
    coordinateClickArguments(args);
  }
  if (
    tool.name === 'tab_click' &&
    args.button !== undefined &&
    args.button !== 'left' &&
    args.button !== 'right'
  ) {
    throw Error('button must be "left" or "right".');
  }
  if (
    tool.name === 'tab_screenshot' &&
    args.scale !== undefined &&
    args.scale !== 'device' &&
    args.scale !== 'css'
  ) {
    throw Error('scale must be "device" or "css".');
  }
  if (tool.name === 'tab_upload' || tool.name === 'tab_download') {
    for (const key of ['ref', 'selector']) {
      if (
        args[key] !== undefined &&
        (typeof args[key] !== 'string' || !args[key].trim())
      ) {
        throw Error(`${key} must be non-empty text.`);
      }
    }
  }
  if (tool.name === 'tab_upload') {
    const ids = args.uploadIds;
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > FILE_COUNT ||
      new Set(ids).size !== ids.length ||
      !Array.from(ids).every((id) => typeof id === 'string' && FILE_ID.test(id))
    ) {
      throw Error(
        'uploadIds must be a non-empty list of unique staged file IDs.',
      );
    }
  }
  if (
    tool.name === 'tab_read_download' &&
    (typeof args.downloadId !== 'string' || !FILE_ID.test(args.downloadId))
  ) {
    throw Error('downloadId must be a saved download ID.');
  }
  if (tool.name !== 'tab_wait') {
    return;
  }
  if (
    args.contains !== undefined &&
    (typeof args.contains !== 'string' || !args.contains)
  ) {
    throw Error('contains must be text that is not empty.');
  }
  if (args.target !== undefined && args.contains !== undefined) {
    throw Error('Pass target or contains, not both.');
  }
}

/** Check the arguments of one call against the exposed schema. The MCP server and the service both use it. */
export function toolArguments(
  tool: Tool,
  value: unknown = {},
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Error('Tool arguments must be an object.');
  }
  const args = value as Record<string, unknown>;
  if (routingProperties.some((name) => Object.hasOwn(args, name))) {
    throw Error(
      'Routing fields are not accepted. Stelz selects the profile and the tab group.',
    );
  }
  if (
    tool.name === 'tab_type' &&
    Object.hasOwn(args, 'mode') &&
    !isTypingMode(args.mode)
  ) {
    throw Error('Typing mode must be balanced, keyboard, or instant.');
  }
  // Standalone Camofox generates UUIDs. Its contracts interpolate tabId into
  // URL paths, so reject route syntax before calling the canonical dispatcher.
  if (tool.inputSchema.required?.includes('tabId') || 'tabId' in args) {
    if (
      typeof args.tabId !== 'string' ||
      args.tabId.length !== 36 ||
      !tabIdPattern.test(args.tabId)
    ) {
      throw Error('tabId must be a UUID returned by Camofox.');
    }
  }
  // Accept only the exposed properties. This also rejects hidden upstream properties and the internal typingMode.
  const properties = tool.inputSchema.properties ?? {};
  if (Object.keys(args).some((key) => !Object.hasOwn(properties, key))) {
    throw Error('Unknown tool argument.');
  }
  // Upstream rejects a fraction in an integer property. A number with a maximum sets a time limit, so reject a value that the deadline cannot cover.
  for (const [key, schema] of Object.entries(properties)) {
    const {
      type,
      minimum = 0,
      maximum,
    } = schema as { type?: string; minimum?: number; maximum?: number };
    if (!Object.hasOwn(args, key)) {
      continue;
    }
    const number = args[key];
    if (type === 'integer' && !Number.isInteger(number)) {
      throw Error(`${key} must be an integer.`);
    }
    if (
      typeof maximum === 'number' &&
      (typeof number !== 'number' ||
        !Number.isFinite(number) ||
        number < minimum ||
        number > maximum)
    ) {
      throw Error(`${key} must be a number from ${minimum} to ${maximum}.`);
    }
  }
  if (tool.name === 'tab_snapshot') {
    snapshotArguments(args);
  } else {
    actionArguments(tool, args);
  }
  return args;
}
