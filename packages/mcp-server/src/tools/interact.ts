import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserDispatcher } from '../dispatcher.js';
import {
  assertPoint,
  defineCommandTool,
  focusTabField,
  frameIdField,
  modifiersField,
  pointShape,
  refField,
  requireArg,
  selectorField,
  tabShape,
} from './common.js';

export function registerInteractTools(server: McpServer, dispatcher: BrowserDispatcher): void {
  defineCommandTool(server, dispatcher, {
    name: 'click',
    title: 'Click',
    description:
      'Click an element with a real mouse event. Target by ref from snapshot (preferred, e.g. "@e12"), selector, visible text, or x/y. Works on background tabs. For file inputs use upload_file instead; a click would open a native dialog.',
    input: {
      ...tabShape,
      ...pointShape,
      frameId: frameIdField,
      button: z.enum(['left', 'right', 'middle']).optional().describe('Default left.'),
      clickCount: z.number().int().min(1).max(3).optional().describe('2 = double click.'),
      modifiers: modifiersField,
      focusTab: focusTabField,
    },
    validate: (args) => assertPoint(args, { required: true }),
  });

  defineCommandTool(server, dispatcher, {
    name: 'hover',
    title: 'Hover',
    description: 'Move the mouse over an element to reveal menus or tooltips. Take a snapshot afterwards to see what appeared.',
    input: { ...tabShape, ...pointShape, frameId: frameIdField },
    validate: (args) => assertPoint(args, { required: true }),
  });

  defineCommandTool(server, dispatcher, {
    name: 'type_text',
    title: 'Type text',
    description:
      'Type into an element, or into the focused element when no target is given. clear=true replaces the existing value; submit=true presses Enter afterwards.',
    input: {
      ...tabShape,
      text: z.string().describe('Text to type.'),
      ref: refField,
      selector: selectorField,
      x: pointShape.x,
      y: pointShape.y,
      frameId: frameIdField,
      clear: z.boolean().optional(),
      submit: z.boolean().optional(),
      delayMs: z.number().int().min(0).max(1000).optional().describe('Delay between characters.'),
      focusTab: focusTabField,
    },
    validate: ({ ref, selector, x, y }) => assertPoint({ ref, selector, x, y }, { required: false }),
    expectedMs: ({ text, delayMs }) => (delayMs ? 10_000 + text.length * delayMs : undefined),
  });

  defineCommandTool(server, dispatcher, {
    name: 'press_key',
    title: 'Press key',
    description:
      'Press a key or shortcut on the focused element, e.g. key="Enter", "Escape", "Tab", "ArrowDown", or key="a" with modifiers=["Control"].',
    input: {
      ...tabShape,
      key: z.string().min(1),
      modifiers: modifiersField,
      repeat: z.number().int().min(1).max(100).optional(),
      focusTab: focusTabField,
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'scroll',
    title: 'Scroll',
    description:
      'Scroll the page, or a scrollable element given by ref/selector. Use deltaX/deltaY in pixels (positive = right/down), or to=top|bottom|into_view. Only scrolls what the user could scroll. Click, type and form tools bring their target into view themselves.',
    input: {
      ...tabShape,
      ref: refField,
      selector: selectorField,
      deltaX: z.number().optional(),
      deltaY: z.number().optional(),
      to: z.enum(['top', 'bottom', 'into_view']).optional().describe('into_view requires ref or selector.'),
    },
    validate: ({ to, deltaX, deltaY, ref, selector }) => {
      if (to === undefined && deltaX === undefined && deltaY === undefined) {
        throw new Error('Provide deltaX, deltaY or to.');
      }
      if (to === 'into_view') requireArg(ref ?? selector, 'ref or selector', 'to=into_view');
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'drag_and_drop',
    title: 'Drag and drop',
    description: 'Drag from source to target with real mouse events. For dropping local files use upload_file with mode=drop.',
    input: {
      ...tabShape,
      source: z.object(pointShape),
      target: z.object(pointShape),
      steps: z.number().int().min(1).max(200).optional().describe('Intermediate mouse moves.'),
    },
    validate: ({ source, target }) => {
      assertPoint(source, { required: true, label: 'source' });
      assertPoint(target, { required: true, label: 'target' });
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'form_control',
    title: 'Form control',
    description:
      'Set form controls directly: select_option (by value, label or index), check, uncheck, set_value (also date/range/color inputs), or fill_form to fill several fields in one call.',
    input: {
      ...tabShape,
      action: z.enum(['select_option', 'check', 'uncheck', 'set_value', 'fill_form']),
      ref: refField,
      selector: selectorField,
      frameId: frameIdField,
      value: z.string().optional().describe('For set_value or select_option.'),
      label: z.string().optional().describe('Option label for select_option.'),
      index: z.number().int().nonnegative().optional().describe('Option index for select_option.'),
      fields: z
        .array(
          z.object({
            ref: refField,
            selector: selectorField,
            value: z.union([z.string(), z.boolean()]).describe('Boolean for checkboxes and radios.'),
          }),
        )
        .optional()
        .describe('For fill_form.'),
    },
    validate: ({ action, ref, selector, value, label, index, fields }) => {
      if (action === 'fill_form') {
        if (!fields?.length) throw new Error('"fields" is required for action=fill_form.');
        fields.forEach((field, i) => requireArg(field.ref ?? field.selector, 'ref or selector', `fields[${i}]`));
        return;
      }
      requireArg(ref ?? selector, 'ref or selector', `action=${action}`);
      // An empty string is a legitimate value here: it clears the field.
      if (action === 'set_value' && value === undefined) throw new Error('"value" is required for action=set_value.');
      if (action === 'select_option' && value === undefined && label === undefined && index === undefined) {
        throw new Error('Provide value, label or index for action=select_option.');
      }
    },
  });

  defineCommandTool(server, dispatcher, {
    name: 'handle_dialog',
    title: 'Handle JavaScript dialog',
    description:
      'Inspect (status), accept or dismiss an open alert/confirm/prompt/beforeunload dialog. An open dialog blocks the page, so check this when other tools time out. action=auto sets how future dialogs are handled (autoAction).',
    input: {
      ...tabShape,
      action: z.enum(['status', 'accept', 'dismiss', 'auto']),
      promptText: z.string().optional().describe('Text to enter when accepting a prompt.'),
      autoAction: z.enum(['accept', 'dismiss', 'none']).optional().describe('Required for action=auto.'),
    },
    validate: ({ action, autoAction }) => {
      if (action === 'auto') requireArg(autoAction, 'autoAction', 'action=auto');
    },
  });
}
