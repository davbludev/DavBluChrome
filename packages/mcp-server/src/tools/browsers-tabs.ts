import { DEFAULT_COMMAND_TIMEOUT_MS } from '@davblu/chrome-shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserDispatcher } from '../dispatcher.js';
import { browserShape, defineCommandTool, defineTool, requireArg, tabShape, textResult } from './common.js';

export function registerBrowserTabTools(server: McpServer, dispatcher: BrowserDispatcher): void {
  defineTool(
    server,
    {
      name: 'list_browsers',
      title: 'List browsers',
      description:
        'List connected Chrome/Brave browsers with their browserId, paused state and active tab. An empty list means the DavBlu extension is not running or not connected.',
      input: {},
      annotations: { readOnlyHint: true },
    },
    async () => textResult(await dispatcher.listBrowsers()),
  );

  defineCommandTool(server, dispatcher, {
    name: 'list_tabs',
    title: 'List tabs',
    description:
      'List open tabs (tabId, windowId, title, url, active). Pass the tabId to other tools to work on a tab without activating it.',
    input: {
      ...browserShape,
      windowId: z.number().int().optional().describe('Only list tabs of this window.'),
    },
    annotations: { readOnlyHint: true },
  });

  defineCommandTool(server, dispatcher, {
    name: 'manage_tab',
    title: 'Manage tabs and windows',
    description:
      'Open, close, activate, reload or duplicate a tab, open a new window, or resize a window. New tabs open in the background unless active=true, so the user keeps their focus; use the returned tabId for follow-up calls.',
    input: {
      ...tabShape,
      action: z.enum(['open', 'close', 'activate', 'reload', 'duplicate', 'resize_window', 'new_window']),
      windowId: z.number().int().optional().describe('Window to open the tab in, or to resize.'),
      url: z.string().optional().describe('URL for open / new_window.'),
      active: z
        .boolean()
        .default(false)
        .describe('Focus the new tab or window. Default false (background).'),
      bypassCache: z.boolean().optional().describe('Hard reload (action=reload).'),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      left: z.number().int().optional(),
      top: z.number().int().optional(),
      state: z.enum(['normal', 'minimized', 'maximized', 'fullscreen']).optional().describe('Window state.'),
    },
    annotations: { destructiveHint: true },
    validate: ({ action, tabId }) => {
      // Closing "whatever is active" would hit a tab the user may be working in.
      if (action === 'close') requireArg(tabId, 'tabId', 'action=close');
      if (action === 'activate') requireArg(tabId, 'tabId', 'action=activate');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'navigate',
    title: 'Navigate',
    description:
      'Go to a URL, or back/forward in history, and wait for the page. Works on background tabs. Refs from earlier snapshots become invalid after navigation.',
    input: {
      ...tabShape,
      action: z.enum(['goto', 'back', 'forward']).optional().describe('Default goto.'),
      url: z.string().optional().describe('Required for goto.'),
      waitUntil: z.enum(['none', 'domcontentloaded', 'load', 'networkidle']).optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
    annotations: { openWorldHint: true },
    validate: ({ action, url }) => {
      if ((action ?? 'goto') === 'goto') requireArg(url, 'url', 'action=goto');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'wait_for',
    title: 'Wait for condition',
    description:
      'Wait for an element state, text to appear or disappear, a URL change, network idle, or a fixed delay. Prefer a condition over delayMs.',
    input: {
      ...tabShape,
      selector: z.string().optional().describe('CSS selector to wait for (see state).'),
      state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional().describe('State for selector.'),
      text: z.string().optional().describe('Wait until this text is on the page.'),
      textGone: z.string().optional().describe('Wait until this text is gone.'),
      urlContains: z.string().optional(),
      networkIdle: z.boolean().optional(),
      delayMs: z.number().int().nonnegative().optional().describe('Fixed delay.'),
      timeoutMs: z.number().int().positive().optional(),
    },
    annotations: { readOnlyHint: true },
    validate: (args) => {
      const hasCondition =
        args.selector || args.text || args.textGone || args.urlContains || args.networkIdle || args.delayMs !== undefined;
      if (!hasCondition) {
        throw new Error('Provide at least one of selector, text, textGone, urlContains, networkIdle or delayMs.');
      }
    },
    expectedMs: ({ timeoutMs, delayMs }) =>
      delayMs === undefined ? undefined : delayMs + (timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
  });
}
