import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import type { ToolResult } from '#src/browser/catalog.ts';
import { LocationError } from '#src/browser/location.ts';
import { settings } from '#src/profiles/config.ts';
import { FileError } from '#src/profiles/file-contract.ts';
import { STELZ_VERSION } from '#src/versions.ts';

import { loadContracts } from './contracts.ts';
import { createControlRegistry } from './control-registry.ts';
import { createDispatch } from './dispatch.ts';
import { withProgress } from './progress.ts';
import { serviceTransport } from './service-binding.ts';

type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

function formatPayload(kind: ToolResult['kind'], payload: unknown): Content[] {
  if (kind === 'image') {
    const { metadata, ...image } = payload as Extract<
      Content,
      { type: 'image' }
    > & {
      metadata?: string;
    };
    return metadata ? [image, { type: 'text', text: metadata }] : [image];
  }
  const value = (payload ?? {}) as {
    url?: unknown;
    snapshot?: unknown;
    refsCount?: unknown;
    truncated?: unknown;
    nextOffset?: unknown;
    viewId?: unknown;
    baseline?: unknown;
    structure?: unknown;
    screenshot?: { data?: string; mimeType?: string };
  };
  if (kind === 'snapshot' && typeof value.snapshot === 'string') {
    // One header line, then the page text as it is. JSON would escape every line break.
    const {
      url,
      refsCount,
      truncated,
      nextOffset,
      viewId,
      baseline,
      structure,
    } = value;
    const header = JSON.stringify({
      url,
      refsCount,
      truncated,
      ...(nextOffset === null || nextOffset === undefined
        ? {}
        : { nextOffset }),
      viewId,
      ...(baseline === true ? { baseline } : {}),
    });
    // The structure of forms and tables follows the page text as compact JSON, after a comment line.
    const tail =
      structure === undefined || structure === null
        ? ''
        : `\n# structure\n${JSON.stringify(structure)}`;
    return [
      { type: 'text', text: `${header}\n${value.snapshot}${tail}` },
      ...(value.screenshot?.data
        ? [
            {
              type: 'image' as const,
              data: value.screenshot.data,
              mimeType: value.screenshot.mimeType || 'image/png',
            },
          ]
        : []),
    ];
  }
  return [{ type: 'text', text: JSON.stringify(payload) }];
}

/**
 * Turn a raw tool result into MCP content. This is the only place that formats results.
 * An action with an observation is one text block: the compact action result, then the page as a snapshot reply, or a note that the read of the page failed.
 */
export function formatResult({
  kind,
  payload,
  observation,
}: ToolResult): Content[] {
  const content = formatPayload(kind, payload),
    [action] = content;
  if (!observation || action?.type !== 'text') {
    return content;
  }
  const [page, ...images] =
    'error' in observation
      ? [{ type: 'text' as const, text: `# ${observation.error}` }]
      : formatPayload(observation.kind, observation.payload);
  return [
    {
      type: 'text',
      text: `${action.text}\n${page?.type === 'text' ? page.text : ''}`,
    },
    ...images,
  ];
}

export async function runMcp(options: { tools?: string } = {}) {
  settings(); // An initialized empty catalog is valid.
  const registry = createControlRegistry(serviceTransport);
  const requests = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined,
    shuttingDown = false;
  const server = new Server(
    { name: 'stelz', version: STELZ_VERSION },
    {
      capabilities: { tools: {} },
      instructions: [
        'Register Stelz once. Get the profileId from profile_list or profile_create. Start profiles explicitly.',
        'Pass profileId and the controlHandle from profile_acquire to each owned tool. One profile has one browser and one controller. You may control multiple profiles in parallel.',
        'Get the tabId from tab_list or tab_create. Act only on a snapshot or action diff that you read after the page last changed. Read a full tab_snapshot on a new tab, after navigation, and after profile_resume.',
        'For element actions, prefer target with the role and accessible name from tab_snapshot. Pass only one of target, ref, or CSS selector. Use a ref only if the last result showed it.',
        'Target matching ignores case and extra spaces. nth counts from zero in page order.',
        'For a visual control, take a fresh CSS-scale viewport screenshot. Pass viewport CSS pixels to tab_click. For a region, apply the screenshot mapping first.',
        'Stelz reads a fresh snapshot to resolve an action target. The call fails if there is no match or the element is disabled. For multiple matches, pass nth.',
        'By default, observe: diff returns the action result and a page diff in tab_snapshot format. Use the diff as your next observation. Use tab_wait for delayed changes. Set observe: none to return only the action result.',
        'If the action succeeds and the page read fails, the result says the action completed. Read tab_snapshot. Never repeat an uncertain browser action automatically. First read a fresh tab_snapshot to see what happened.',
        'Read humanHandoff in profile_status. If it is on, pause for operator sign-in. If it is off, follow the task instructions for routine sign-in. Always pause for human verification. Use the same window for operator work.',
        'Release each handle for handoff. Disconnect preserves browsers and pages.',
      ].join('\n'),
    },
  );
  // The tool list stays fixed for the connection. A bad `--tools` name fails here, before the server connects.
  const dispatch = createDispatch({
    defs: (await loadContracts()).TOOL_DEFS,
    registry,
    tools: options.tools,
    label: () => server.getClientVersion()?.name || 'MCP client',
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: dispatch.tools,
  }));
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
    const work = withProgress(
      extra,
      `Stelz is still running ${request.params.name}.`,
      (async () => {
        const { name, arguments: args = {} } = request.params;
        try {
          if (shuttingDown) {
            throw Error('This MCP connection is closing.');
          }
          extra.signal.throwIfAborted();
          return {
            content: formatResult(
              await dispatch.call(name, args, extra.signal),
            ),
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text:
                  error instanceof LocationError
                    ? JSON.stringify({
                        error: {
                          code: error.location.code,
                          message: error.message,
                        },
                        location: error.location,
                      })
                    : error instanceof FileError
                      ? JSON.stringify({ error: error.details() })
                      : (error as Error).message,
              },
            ],
          };
        }
      })(),
    );
    requests.add(work);
    return work.finally(() => {
      requests.delete(work);
    });
  });
  const detach = () => {
    shuttingDown = true;
    return (closing ||= (async () => {
      try {
        await registry.close();
      } catch (error) {
        console.error((error as Error).message);
      }
      await Promise.allSettled([...requests]);
    })());
  };
  const shutdown = () => {
    void detach()
      .finally(() => server.close())
      .finally(() => process.exit(0));
  };
  server.onclose = () => {
    void detach().finally(() => process.exit(0));
  };
  process.stdin.once('end', shutdown);
  process.stdin.once('error', shutdown);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, shutdown);
  }
  await server.connect(new StdioServerTransport());
}
