import { DEFAULT_DOWNLOAD_TIMEOUT_MS } from '@davblu/chrome-shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserDispatcher } from '../dispatcher.js';
import {
  assertPoint,
  browserShape,
  defineCommandTool,
  focusTabField,
  frameIdField,
  pointShape,
  requireArg,
  tabShape,
} from './common.js';

export function registerFileTools(server: McpServer, dispatcher: BrowserDispatcher): void {
  defineCommandTool(server, dispatcher, {
    name: 'upload_file',
    title: 'Upload files',
    description:
      'Upload local files without opening a native file dialog. Target the file input, the upload button or the drop zone by ref/selector/text. mode=auto (default) picks a method; force input for <input type=file>, chooser for buttons that open a file picker, or drop for drag-and-drop areas.',
    input: {
      ...tabShape,
      paths: z.array(z.string().min(1)).min(1).describe('Absolute local file paths.'),
      ...pointShape,
      mode: z.enum(['auto', 'input', 'chooser', 'drop']).optional(),
    },
    annotations: { openWorldHint: true },
    validate: (args) => assertPoint(args, { required: false }),
  });

  defineCommandTool(server, dispatcher, {
    name: 'download_file',
    title: 'Download file',
    description:
      'Download a file silently using the browser session without OS Save As dialogs and wait until it finishes. Pass url for a direct silent download, OR pass a click target (ref/selector/text/x,y) plus optional destPath to click and wait (including redirect/countdown pages), OR waitForClick=true with tabId to collect a download triggered by your last action in that tab, whether it already finished or is still counting down. Downloads started in a tab you use are captured silently by themselves. Omitting destPath saves silently into the system Downloads folder and returns savedPath.',
    input: {
      ...tabShape,
      url: z.string().optional().describe('Direct download URL.'),
      ...pointShape,
      frameId: frameIdField,
      focusTab: focusTabField,
      filename: z.string().optional().describe("Name to use in the browser's download folder."),
      waitForClick: z.boolean().optional().describe('Wait for a download triggered by the page.'),
      sinceTimestamp: z
        .number()
        .optional()
        .describe('Only consider downloads started after this Unix time in milliseconds.'),
      filenamePattern: z.string().optional().describe('Pattern the filename must match.'),
      destPath: z
        .string()
        .optional()
        .describe('Absolute local file path (including the filename) to save to. Replaces an existing file.'),
      move: z
        .boolean()
        .optional()
        .describe(
          'Move to destPath instead of copying. Proactive silent captures move by default unless move=false; legacy Chrome downloads copy unless move=true.',
        ),
      timeoutMs: z.number().int().positive().optional().describe('Timeout in ms (default 60000). Raise for large files.'),
    },
    annotations: { openWorldHint: true },
    expectedMs: ({ timeoutMs }) => timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
    validate: (args) => {
      assertPoint(args, { required: false });
      const hasTarget =
        Boolean(args.ref || args.selector || args.text) || args.x !== undefined || args.y !== undefined;
      if (args.url && hasTarget) {
        throw new Error('Cannot combine "url" with a click target (ref, selector, text, x, y).');
      }
      if (args.url && args.waitForClick) {
        throw new Error('Cannot combine "url" with waitForClick=true.');
      }
      if (args.move) requireArg(args.destPath, 'destPath', 'move=true');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'downloads',
    title: 'Downloads',
    description: 'List recent browser downloads with state and local path, or cancel a running one.',
    input: {
      ...browserShape,
      action: z.enum(['list', 'cancel']),
      downloadId: z.number().int().optional().describe('Required for cancel.'),
      limit: z.number().int().min(1).max(200).optional(),
    },
    validate: ({ action, downloadId }) => {
      if (action === 'cancel') requireArg(downloadId, 'downloadId', 'action=cancel');
    },
  });
}
