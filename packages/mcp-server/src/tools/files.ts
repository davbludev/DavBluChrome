import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserDispatcher } from '../dispatcher.js';
import { assertPoint, browserShape, defineCommandTool, pointShape, requireArg, tabShape } from './common.js';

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
      "Download a file using the browser's session and wait until it finishes. Pass url for a direct download. For a download started by a click, click first, then call with waitForClick=true, plus sinceTimestamp (from just before the click) or filenamePattern to pick the right one. destPath copies the finished file there.",
    input: {
      ...tabShape,
      url: z.string().optional().describe('Direct download URL.'),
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
      move: z.boolean().optional().describe('Move to destPath instead of copying.'),
      timeoutMs: z.number().int().positive().optional().describe('Raise this for large files.'),
    },
    annotations: { openWorldHint: true },
    validate: ({ move, destPath }) => {
      if (move) requireArg(destPath, 'destPath', 'move=true');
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
