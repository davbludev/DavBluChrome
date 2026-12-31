import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserDispatcher } from '../dispatcher.js';
import { defineCommandTool, frameIdField, requireArg, tabShape } from './common.js';

const limitField = z.number().int().min(1).max(500).optional().describe('Maximum entries to return.');

export function registerDevtoolsTools(server: McpServer, dispatcher: BrowserDispatcher): void {
  defineCommandTool(server, dispatcher, {
    name: 'evaluate_js',
    title: 'Evaluate JavaScript',
    description:
      'Run a JavaScript expression in the page and return its JSON-serializable value. Use an IIFE for multiple statements. Prefer snapshot and the interaction tools for normal browsing. Do not call scrollIntoView, scrollTo or focus() here: shifts of a page that the user cannot scroll are undone; use the scroll tool.',
    input: {
      ...tabShape,
      expression: z.string().min(1),
      frameId: frameIdField,
      awaitPromise: z.boolean().optional().describe('Await a returned promise.'),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  });

  defineCommandTool(server, dispatcher, {
    name: 'console_logs',
    title: 'Console logs',
    description:
      'Read captured console messages and uncaught exceptions of a tab. Filter with level and search. If nothing was captured yet, reload the page and read again.',
    input: {
      ...tabShape,
      level: z.enum(['all', 'log', 'info', 'warn', 'error', 'debug', 'exception']).optional(),
      search: z.string().optional().describe('Only entries containing this text.'),
      limit: limitField,
      clear: z.boolean().optional().describe('Clear the buffer after reading.'),
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'network_requests',
    title: 'Network requests',
    description:
      'List captured network requests of a tab with filters, get one response body (action=get_body with requestId from the list), or clear the buffer. If nothing was captured yet, reload the page and list again.',
    input: {
      ...tabShape,
      action: z.enum(['list', 'get_body', 'clear']).optional().describe('Default list.'),
      requestId: z.string().optional().describe('Required for get_body.'),
      urlContains: z.string().optional(),
      method: z.string().optional().describe('HTTP method, e.g. POST.'),
      minStatus: z.number().int().optional(),
      maxStatus: z.number().int().optional(),
      onlyFailed: z.boolean().optional(),
      limit: limitField,
    },
    validate: ({ action, requestId }) => {
      if (action === 'get_body') requireArg(requestId, 'requestId', 'action=get_body');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'cookies',
    title: 'Cookies',
    description:
      'Get, set, delete or clear cookies, including httpOnly ones. Scope with url or domain; without either, the site of the target tab is used.',
    input: {
      ...tabShape,
      action: z.enum(['get', 'set', 'delete', 'clear']),
      url: z.string().optional(),
      domain: z.string().optional(),
      name: z.string().optional().describe('Required for set and delete.'),
      value: z.string().optional().describe('Required for set.'),
      path: z.string().optional(),
      secure: z.boolean().optional(),
      httpOnly: z.boolean().optional(),
      sameSite: z.enum(['no_restriction', 'lax', 'strict', 'unspecified']).optional(),
      expirationDate: z.number().optional().describe('Unix time in seconds. Omit for a session cookie.'),
    },
    annotations: { destructiveHint: true },
    validate: ({ action, name, value }) => {
      if (action === 'set' || action === 'delete') requireArg(name, 'name', `action=${action}`);
      if (action === 'set' && value === undefined) throw new Error('"value" is required for action=set.');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'web_storage',
    title: 'Web storage',
    description: "Read or change localStorage / sessionStorage of the tab's origin.",
    input: {
      ...tabShape,
      storageType: z.enum(['local', 'session']),
      action: z.enum(['get', 'get_all', 'set', 'remove', 'clear']),
      key: z.string().optional().describe('Required for get, set and remove.'),
      value: z.string().optional().describe('Required for set.'),
    },
    annotations: { destructiveHint: true },
    validate: ({ action, key, value }) => {
      if ((action === 'get' || action === 'set' || action === 'remove') && key === undefined) {
        throw new Error(`"key" is required for action=${action}.`);
      }
      if (action === 'set' && value === undefined) throw new Error('"value" is required for action=set.');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'emulate',
    title: 'Emulate device and network',
    description:
      'Emulate viewport, mobile/touch, user agent, color scheme, timezone, geolocation, offline mode or network throttling on one tab. Stays active until action=reset, also for the user, so reset when done. Resets itself after 5 minutes without any tool call on the tab.',
    input: {
      ...tabShape,
      action: z.enum(['apply', 'reset']).optional().describe('Default apply.'),
      width: z.number().int().positive().optional().describe('Viewport width (with height).'),
      height: z.number().int().positive().optional().describe('Viewport height (with width).'),
      deviceScaleFactor: z.number().positive().optional(),
      mobile: z.boolean().optional(),
      touch: z.boolean().optional(),
      userAgent: z.string().optional(),
      colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
      timezone: z.string().optional().describe('IANA name, e.g. "Europe/Berlin".'),
      latitude: z.number().min(-90).max(90).optional(),
      longitude: z.number().min(-180).max(180).optional(),
      accuracy: z.number().nonnegative().optional().describe('Geolocation accuracy in meters.'),
      offline: z.boolean().optional(),
      latencyMs: z.number().nonnegative().optional(),
      downloadKbps: z.number().nonnegative().optional(),
      uploadKbps: z.number().nonnegative().optional(),
    },
    validate: ({ width, height, latitude, longitude }) => {
      if ((width === undefined) !== (height === undefined)) throw new Error('width and height must be provided together.');
      if ((latitude === undefined) !== (longitude === undefined)) {
        throw new Error('latitude and longitude must be provided together.');
      }
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'clipboard',
    title: 'Clipboard',
    description: "Read or write text on the user's system clipboard. Writing replaces what the user had copied.",
    input: {
      ...tabShape,
      action: z.enum(['read', 'write']),
      text: z.string().optional().describe('Required for write.'),
    },
    annotations: { destructiveHint: true },
    validate: ({ action, text }) => {
      if (action === 'write' && text === undefined) throw new Error('"text" is required for action=write.');
    },
  });
}
