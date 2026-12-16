import { DEFAULT_COMMAND_TIMEOUT_MS } from '@davblu/chrome-shared';
import type { ExtensionCommandName } from '@davblu/chrome-shared';
import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { BrowserDispatcher } from '../dispatcher.js';

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------

export const browserShape = {
  browserId: z
    .string()
    .optional()
    .describe('Target browser from list_browsers. Only needed when several browsers are connected.'),
};

export const tabShape = {
  ...browserShape,
  tabId: z
    .number()
    .int()
    .optional()
    .describe('Target tab from list_tabs. Works on background tabs. Defaults to the active tab.'),
};

export const refField = z.string().optional().describe('Element ref from snapshot, e.g. "@e12". Preferred.');
export const selectorField = z.string().optional().describe('CSS selector.');
export const frameIdField = z.string().optional().describe('Frame from list_frames. Defaults to the main frame.');

/** Ways to point at something on the page. */
export const pointShape = {
  ref: refField,
  selector: selectorField,
  text: z.string().optional().describe('Visible text of the element.'),
  x: z.number().optional().describe('Viewport X in CSS pixels (use together with y).'),
  y: z.number().optional().describe('Viewport Y in CSS pixels (use together with x).'),
};

export const modifiersField = z
  .array(z.enum(['Alt', 'Control', 'Meta', 'Shift']))
  .optional()
  .describe('Modifier keys held during the action.');

export const focusTabField = z
  .boolean()
  .optional()
  .describe('Bring the tab to the foreground first. Default false, so the user is not interrupted.');

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

interface PointArgs {
  ref?: string;
  selector?: string;
  text?: string;
  x?: number;
  y?: number;
}

/** Rejects half-specified coordinates and, when `required`, a missing target. */
export function assertPoint(target: PointArgs, options: { required: boolean; label?: string }): void {
  const label = options.label ?? 'target';
  if ((target.x === undefined) !== (target.y === undefined)) {
    throw new Error(`Invalid ${label}: x and y must be provided together.`);
  }
  if (options.required && !target.ref && !target.selector && !target.text && target.x === undefined) {
    throw new Error(`Missing ${label}: provide ref (from snapshot), selector, text, or x and y.`);
  }
}

export function requireArg(value: unknown, name: string, context: string): void {
  if (value === undefined || value === '') {
    throw new Error(`"${name}" is required for ${context}.`);
  }
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? 'undefined';
}

export function textResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: formatValue(value) }] };
}

export function errorResult(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: 'text', text: message || 'Unknown error' }] };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

type InferShape<Shape extends z.ZodRawShape> = z.infer<z.ZodObject<Shape>>;

export interface ToolSpec<Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: Shape;
  annotations?: ToolAnnotations;
}

/** Registers a tool whose failures always become `isError` results instead of protocol errors. */
export function defineTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  spec: ToolSpec<Shape>,
  handler: (args: InferShape<Shape>) => Promise<CallToolResult>,
): void {
  const callback = async (args: InferShape<Shape>): Promise<CallToolResult> => {
    try {
      return await handler(args);
    } catch (error) {
      return errorResult(error);
    }
  };
  server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.input,
      annotations: spec.annotations,
    },
    callback as unknown as ToolCallback<Shape>,
  );
}

export interface CommandToolSpec<Shape extends z.ZodRawShape> extends ToolSpec<Shape> {
  name: ExtensionCommandName;
  /** Cross-field checks that a flat Zod shape cannot express. Throw to reject the call. */
  validate?: (args: InferShape<Shape>) => void | Promise<void>;
  /**
   * Expected duration, for commands whose arguments other than `timeoutMs` make them slow.
   * The hub already allows for `timeoutMs` by itself.
   */
  expectedMs?: (args: InferShape<Shape>) => number | undefined;
  format?: (result: unknown, args: InferShape<Shape>) => CallToolResult | Promise<CallToolResult>;
}

const DISPATCH_GRACE_MS = 5_000;

function dispatchTimeout(expectedMs: number | undefined): number | undefined {
  if (expectedMs === undefined) return undefined;
  return Math.max(DEFAULT_COMMAND_TIMEOUT_MS, expectedMs + DISPATCH_GRACE_MS);
}

/** Registers a tool that maps 1:1 to an extension command of the same name. */
export function defineCommandTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  dispatcher: BrowserDispatcher,
  spec: CommandToolSpec<Shape>,
): void {
  defineTool(server, spec, async (args) => {
    await spec.validate?.(args);
    const { browserId, ...params } = args as Record<string, unknown> & { browserId?: string };
    const result = await dispatcher.invoke(spec.name, params, {
      browserId,
      timeoutMs: dispatchTimeout(spec.expectedMs?.(args)),
    });
    return spec.format ? spec.format(result, args) : textResult(result);
  });
}
