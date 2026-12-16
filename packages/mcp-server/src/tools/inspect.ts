import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { BrowserDispatcher } from '../dispatcher.js';
import {
  defineCommandTool,
  formatValue,
  frameIdField,
  isRecord,
  refField,
  selectorField,
  tabShape,
  textResult,
} from './common.js';

export function registerInspectTools(server: McpServer, dispatcher: BrowserDispatcher): void {
  defineCommandTool(server, dispatcher, {
    name: 'snapshot',
    title: 'Page snapshot',
    description:
      'Read the page as a compact accessibility tree. Elements carry refs like "@e12" that click, type_text, upload_file and others accept. Start here instead of screenshot. Take a new snapshot after the page changes, since old refs may no longer resolve.',
    input: {
      ...tabShape,
      interactiveOnly: z.boolean().optional().describe('Only interactive elements; much shorter output.'),
      selector: z.string().optional().describe('Limit the snapshot to this CSS subtree.'),
      maxDepth: z.number().int().positive().optional(),
      frameId: frameIdField,
      includeNodes: z.boolean().optional().describe('Also return structured nodes with rects. Verbose.'),
    },
    annotations: { readOnlyHint: true },
    format: formatSnapshot,
  });

  defineCommandTool(server, dispatcher, {
    name: 'screenshot',
    title: 'Screenshot',
    description:
      'Capture the viewport, the full page, or one element (ref/selector) as an image. Works on background tabs. annotate=true draws the @eN refs onto the image. Use it for visual checks; use snapshot to read or interact.',
    input: {
      ...tabShape,
      fullPage: z.boolean().optional(),
      ref: refField,
      selector: selectorField,
      format: z.enum(['jpeg', 'png', 'webp']).optional(),
      quality: z.number().int().min(1).max(100).optional().describe('For jpeg and webp.'),
      annotate: z.boolean().optional().describe('Overlay ref labels on interactive elements.'),
      showCursor: z.boolean().optional().describe('Include the virtual agent cursor.'),
      savePath: z.string().optional().describe('Also save the image to this absolute local path.'),
    },
    annotations: { readOnlyHint: true },
    format: formatScreenshot,
  });

  defineCommandTool(server, dispatcher, {
    name: 'get_page_content',
    title: 'Page content',
    description:
      'Extract page content as markdown (best for reading articles and docs), plain text, HTML, or one element (mode=element with ref/selector).',
    input: {
      ...tabShape,
      mode: z.enum(['markdown', 'text', 'html', 'element']).optional(),
      ref: refField,
      selector: selectorField,
      frameId: frameIdField,
      maxLength: z.number().int().positive().optional().describe('Truncate after this many characters.'),
    },
    annotations: { readOnlyHint: true },
    validate: ({ mode, ref, selector }) => {
      if (mode === 'element' && !ref && !selector) throw new Error('Provide ref or selector for mode=element.');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'list_frames',
    title: 'List frames',
    description: 'List the frames of a page. Pass a frameId to other tools to work inside an iframe.',
    input: { ...tabShape },
    annotations: { readOnlyHint: true },
  });

  defineCommandTool(server, dispatcher, {
    name: 'print_pdf',
    title: 'Save page as PDF',
    description: 'Print the page to a PDF file on the local disk.',
    input: {
      ...tabShape,
      savePath: z.string().min(1).describe('Absolute local path of the PDF. An existing file is overwritten.'),
      landscape: z.boolean().optional(),
      printBackground: z.boolean().optional().describe('Include background colors and images.'),
      scale: z.number().min(0.1).max(2).optional(),
      pageRanges: z.string().optional().describe('E.g. "1-3, 5".'),
    },
    // The PDF is on disk now; base64 in the reply would only burn context.
    format: (result) => textResult(withoutBinaryData(result)),
  });
}

/** The tree is already formatted for reading, so keep it out of an escaped JSON string. */
function formatSnapshot(result: unknown): CallToolResult {
  if (!isRecord(result) || typeof result.treeText !== 'string') return textResult(result);
  const { treeText, nodes, ...metadata } = result;
  const content: CallToolResult['content'] = [
    { type: 'text', text: `${JSON.stringify(metadata)}\n\n${treeText}` },
  ];
  if (nodes !== undefined) content.push({ type: 'text', text: JSON.stringify(nodes) });
  return { content };
}

function formatScreenshot(result: unknown): CallToolResult {
  if (!isRecord(result) || typeof result.dataBase64 !== 'string' || typeof result.mimeType !== 'string') {
    throw new Error('The browser returned no screenshot data.');
  }
  return {
    content: [
      { type: 'image', data: result.dataBase64, mimeType: result.mimeType },
      { type: 'text', text: formatValue(withoutBinaryData(result)) },
    ],
  };
}

function withoutBinaryData(result: unknown): unknown {
  if (!isRecord(result)) return result;
  const { dataBase64: _data, ...metadata } = result;
  return metadata;
}
