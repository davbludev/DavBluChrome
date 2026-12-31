import type {
  AgentIdentity,
  ContentMessage,
  DialogInfo,
  ElementTarget,
  ExtensionCommandParamsMap,
  Rect,
} from '@davblu/chrome-shared';
import { createPageScroller } from '../dom/page-scroller.js';
import type { PageScroller, Revealed, ScrollChange, ScrollPosition } from '../dom/page-scroller.js';
import * as cdp from './cdp.js';
import { errorMessage, sleep } from './cdp.js';
import * as downloadGuard from './download-guard.js';
import { state } from './state.js';

type Params<K extends keyof ExtensionCommandParamsMap> = ExtensionCommandParamsMap[K];
type Modifier = 'Alt' | 'Control' | 'Meta' | 'Shift';
type MouseButton = 'left' | 'right' | 'middle';
type Point = { x: number; y: number };
type TabWithId = chrome.tabs.Tab & { id: number };

export const PAUSED_MESSAGE = 'Agent paused by user via STOP button in browser';

export function assertNotPaused(): void {
  if (state.paused) throw new Error(PAUSED_MESSAGE);
}

// ============================================================================
// Tab resolution
// ============================================================================

export async function resolveTab(tabId?: number): Promise<TabWithId> {
  if (tabId !== undefined) {
    try {
      return (await chrome.tabs.get(tabId)) as TabWithId;
    } catch {
      throw new Error(`Tab ${tabId} does not exist. Use list_tabs to see open tabs.`);
    }
  }
  const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  const candidates = [
    ...(window?.id !== undefined ? await chrome.tabs.query({ active: true, windowId: window.id }) : []),
    ...(await chrome.tabs.query({ active: true, windowType: 'normal' })),
    ...(await chrome.tabs.query({})),
  ];
  const tab = candidates.find((candidate) => candidate.id !== undefined);
  if (!tab) throw new Error('No open tabs');
  return tab as TabWithId;
}

export async function resolveTabId(tabId?: number): Promise<number> {
  return (await resolveTab(tabId)).id;
}

async function focusTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
}

const tabQueues = new Map<number, Promise<unknown>>();

/** Serializes input on one tab, so parallel agents cannot interleave mouse and key events. */
function withTabLock<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const run = (tabQueues.get(tabId) ?? Promise.resolve()).then(work);
  const tail: Promise<unknown> = run
    .catch(() => undefined)
    .then(() => {
      if (tabQueues.get(tabId) === tail) tabQueues.delete(tabId);
    });
  tabQueues.set(tabId, tail);
  return run;
}

/** Common preamble of every interaction: pause check, tab lookup, locking, attach, dialog check. */
export async function interact<T>(
  params: { tabId?: number; focusTab?: boolean },
  work: (tabId: number) => Promise<T>,
  options?: { armDownloadGuard?: boolean },
): Promise<T> {
  assertNotPaused();
  const tabId = await resolveTabId(params.tabId);
  return withTabLock(tabId, async () => {
    assertNotPaused(); // May have changed while waiting for the lock.
    if (params.focusTab === true) await focusTab(tabId);
    await cdp.ensureAttached(tabId);
    cdp.assertNoDialog(tabId);
    if (options?.armDownloadGuard) {
      await downloadGuard.armTab(tabId).catch(() => undefined);
    }
    await cdp.keepRendering(tabId);
    return work(tabId);
  });
}

// ============================================================================
// Target resolution
// ============================================================================

/** Shape returned by the content script for DOM_RESOLVE_TARGET. */
interface ElementGeometry {
  rect: Rect;
  centerX: number;
  centerY: number;
  tagName?: string;
  inputType?: string;
  isFileInput?: boolean;
  isPassword?: boolean;
  disabled?: boolean;
  label?: string;
  /** CSS selector per DOM root, from the document down through shadow roots and same-origin iframes. */
  selectorPath?: string[];
  /** Set after scrolling into view: false when the center is still clipped or not rendered. */
  reachable?: boolean;
}

export interface ResolvedTarget extends Partial<ElementGeometry> {
  x: number;
  y: number;
  /** Set when the element lives in a child frame addressed by frameId. */
  frame?: cdp.ResolvedFrame;
}

export function hasElementTarget(target: ElementTarget): boolean {
  return !!(target.ref || target.selector || target.text);
}

export function hasTarget(target: ElementTarget): boolean {
  return (target.x !== undefined && target.y !== undefined) || hasElementTarget(target);
}

/** A mouse event at a clipped point would hit whatever else is there. */
function assertReachable(target: ResolvedTarget): void {
  if (target.reachable !== false) return;
  throw new Error(
    'The target is hidden or clipped, and scrolling cannot bring it on screen. Nothing was clicked. ' +
      'Reveal it with the controls of the page (open its menu, tab or panel), then take a new snapshot.',
  );
}

export async function resolveTarget(
  tabId: number,
  target: ElementTarget,
  scrollIntoView = true,
): Promise<ResolvedTarget> {
  if (target.x !== undefined && target.y !== undefined) return { x: target.x, y: target.y };
  if (!hasElementTarget(target)) {
    throw new Error('No target given: provide ref, selector, text, or both x and y');
  }
  const { ref, selector, text } = target;
  const frame = await cdp.resolveChildFrame(tabId, target.frameId);
  if (!frame) {
    const found = await cdp.requestContent<ElementGeometry>(tabId, {
      type: 'DOM_RESOLVE_TARGET',
      ref,
      selector,
      text,
      scrollIntoView,
    });
    if (scrollIntoView) await cdp.settleHitTesting(tabId);
    return { ...found, x: found.centerX, y: found.centerY };
  }

  const locate = (scroll: boolean) =>
    callFrameDom<ElementGeometry & { revealed?: Revealed }>(tabId, frame, 'resolve', { ref, selector, text, scrollIntoView: scroll });
  let found = await locate(scrollIntoView);
  let reachable: boolean | undefined;
  if (scrollIntoView) {
    if (!found.revealed) throw new Error('Frame did not report where the target is');
    reachable = await cdp.revealInParentFrames(tabId, frame, found.revealed);
    // Scrolling an out-of-process iframe into view is asynchronous: measure again once settled.
    await cdp.settleHitTesting(tabId);
    found = await locate(false);
  }
  const offset = await cdp.getFrameOffset(tabId, frame);
  return {
    ...found,
    reachable,
    frame,
    x: found.centerX + offset.x,
    y: found.centerY + offset.y,
    rect: { ...found.rect, x: found.rect.x + offset.x, y: found.rect.y + offset.y },
  };
}

// ============================================================================
// Virtual cursor
// ============================================================================

export function cursorPosition(tabId: number): Point {
  return state.cursorPos.get(tabId) ?? { x: 40, y: 40 };
}

function glideDuration(from: Point, to: Point): number {
  const base = Math.min(420, Math.max(120, Math.hypot(to.x - from.x, to.y - from.y) * 0.45));
  return base / (state.cursorSettings.animationSpeed || 1);
}

/** Cursor visuals are cosmetic: never wait for them, never fail because of them. */
export function showCursor(tabId: number, message: ContentMessage): void {
  void cdp.sendToContent(tabId, message);
}

/** A freshly loaded page starts with default HUD settings. */
function syncCursorState(tabId: number): void {
  cdp.notifyContent(tabId, { type: 'CURSOR_STATUS', paused: state.paused, settings: state.cursorSettings });
}

async function isActiveTab(tabId: number): Promise<boolean> {
  return (await chrome.tabs.get(tabId)).active;
}

export async function moveCursor(
  tabId: number,
  to: Point & { rect?: Rect },
  agent: AgentIdentity,
  actionLabel: string,
): Promise<void> {
  const from = cursorPosition(tabId);
  const durationMs = Math.round(glideDuration(from, to));
  syncCursorState(tabId);
  showCursor(tabId, {
    type: 'CURSOR_MOVE',
    fromX: from.x,
    fromY: from.y,
    toX: to.x,
    toY: to.y,
    durationMs,
    agent,
    actionLabel,
    targetRect: to.rect,
  });

  // Real mouse moves accompany the drawn cursor so :hover styles and hover menus react.
  const animate = state.cursorSettings.visible && (await isActiveTab(tabId));
  const steps = Math.min(6, Math.max(3, Math.round(durationMs / 70)));
  for (let step = 1; step <= steps; step++) {
    if (animate) await sleep(durationMs / steps);
    const progress = step / steps;
    const moved = dispatchMouse(tabId, 'mouseMoved', {
      x: from.x + (to.x - from.x) * progress,
      y: from.y + (to.y - from.y) * progress,
    });
    if (step === steps) await moved;
    else moved.catch(() => undefined);
  }
  state.cursorPos.set(tabId, { x: to.x, y: to.y });
}

// ============================================================================
// Mouse
// ============================================================================

const MODIFIER_BITS: Record<Modifier, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const BUTTON_BITS: Record<MouseButton, number> = { left: 1, right: 2, middle: 4 };

function modifierMask(modifiers: readonly Modifier[] = []): number {
  return modifiers.reduce((mask, modifier) => mask | (MODIFIER_BITS[modifier] ?? 0), 0);
}

async function dispatchMouse(
  tabId: number,
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel',
  params: Point & Record<string, unknown>,
): Promise<DialogInfo | undefined> {
  const outcome = await cdp.sendUntilDialog(
    tabId,
    'Input.dispatchMouseEvent',
    { type, ...params },
    { timeoutMs: 8_000 },
  );
  return outcome.dialog;
}

async function viewportSize(tabId: number): Promise<{ width: number; height: number }> {
  const metrics = await cdp.send(tabId, 'Page.getLayoutMetrics', {}, { timeoutMs: 5_000 });
  const viewport = metrics.cssLayoutViewport;
  return { width: viewport.clientWidth, height: viewport.clientHeight };
}

/**
 * CDP clicks are trusted events, so clicking page content underneath the HUD would press its
 * STOP button. Hides the overlay during the press when the point is in the HUD corner.
 */
async function withoutHud<T>(tabId: number, at: Point, press: () => Promise<T>): Promise<T> {
  const view = state.cursorSettings.showHud ? await viewportSize(tabId).catch(() => undefined) : undefined;
  const covered = !!view && at.x > view.width - 420 && at.y > view.height - 90;
  if (!covered) return press();
  await cdp.sendToContent(tabId, { type: 'CURSOR_SET_VISIBILITY_TEMP', hidden: true });
  try {
    return await press();
  } finally {
    cdp.notifyContent(tabId, { type: 'CURSOR_SET_VISIBILITY_TEMP', hidden: false });
  }
}

/** Glides to the point and clicks. Returns the dialog if the click opened one. */
export async function clickAt(
  tabId: number,
  at: ResolvedTarget,
  agent: AgentIdentity,
  options: { button?: MouseButton; clickCount?: number; modifiers?: Modifier[]; label?: string } = {},
): Promise<DialogInfo | undefined> {
  assertReachable(at);
  const button = options.button ?? 'left';
  const clickCount = Math.min(3, Math.max(1, Math.round(options.clickCount ?? 1)));
  const label = options.label ?? (clickCount > 1 ? `Clicking x${clickCount}` : 'Clicking');

  await moveCursor(tabId, at, agent, label);
  assertNotPaused();
  return withoutHud(tabId, at, async () => {
    showCursor(tabId, {
      type: 'CURSOR_CLICK',
      x: at.x,
      y: at.y,
      button,
      clickCount,
      agent,
      actionLabel: label,
      targetRect: at.rect,
    });
    const event = { x: at.x, y: at.y, button, modifiers: modifierMask(options.modifiers) };
    for (let count = 1; count <= clickCount; count++) {
      const pressed = await dispatchMouse(tabId, 'mousePressed', {
        ...event,
        buttons: BUTTON_BITS[button],
        clickCount: count,
      });
      if (pressed) return pressed;
      try {
        const released = await dispatchMouse(tabId, 'mouseReleased', { ...event, buttons: 0, clickCount: count });
        if (released) return released;
      } catch (error) {
        // The click itself may navigate or close the page before the event is acknowledged.
        if (/detached|navigated|closed|no tab|not attached/i.test(errorMessage(error))) return undefined;
        throw error;
      }
    }
    return undefined;
  });
}

function describeElement(target: ResolvedTarget) {
  if (!target.tagName) return undefined;
  return {
    tagName: target.tagName,
    inputType: target.inputType,
    label: target.label,
    disabled: target.disabled || undefined,
    rect: target.rect,
  };
}

export function handleClick(params: Params<'click'>, agent: AgentIdentity) {
  return interact(
    params,
    async (tabId) => {
      const target = await resolveTarget(tabId, params);
      const dialog = await clickAt(tabId, target, agent, {
        button: params.button,
        clickCount: params.clickCount,
        modifiers: params.modifiers,
      });
      return { ok: true, tabId, x: target.x, y: target.y, element: describeElement(target), dialog };
    },
    { armDownloadGuard: true },
  );
}

export function handleHover(params: Params<'hover'>, agent: AgentIdentity) {
  return interact(params, async (tabId) => {
    const target = await resolveTarget(tabId, params);
    assertReachable(target);
    await moveCursor(tabId, target, agent, 'Hovering');
    return { ok: true, tabId, x: target.x, y: target.y, element: describeElement(target) };
  });
}

// ============================================================================
// Keyboard
// ============================================================================

interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  location?: number;
  /** The character itself requires Shift on a US layout. */
  shift?: boolean;
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  CapsLock: { key: 'CapsLock', code: 'CapsLock', keyCode: 20 },
  ContextMenu: { key: 'ContextMenu', code: 'ContextMenu', keyCode: 93 },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 },
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 },
};
for (let n = 1; n <= 24; n++) NAMED_KEYS[`F${n}`] = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };

const KEY_ALIASES: Record<string, string> = {
  return: 'Enter',
  esc: 'Escape',
  del: 'Delete',
  ins: 'Insert',
  spacebar: 'Space',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
  pgup: 'PageUp',
  pgdn: 'PageDown',
  ctrl: 'Control',
  option: 'Alt',
  cmd: 'Meta',
  command: 'Meta',
  win: 'Meta',
  super: 'Meta',
};
const NAMED_BY_LOWERCASE = new Map(Object.keys(NAMED_KEYS).map((name) => [name.toLowerCase(), name]));

/** US layout punctuation: [unshifted, shifted, code, virtual key code]. */
const PUNCTUATION: ReadonlyArray<readonly [string, string, string, number]> = [
  ['`', '~', 'Backquote', 192],
  ['-', '_', 'Minus', 189],
  ['=', '+', 'Equal', 187],
  ['[', '{', 'BracketLeft', 219],
  [']', '}', 'BracketRight', 221],
  ['\\', '|', 'Backslash', 220],
  [';', ':', 'Semicolon', 186],
  ["'", '"', 'Quote', 222],
  [',', '<', 'Comma', 188],
  ['.', '>', 'Period', 190],
  ['/', '?', 'Slash', 191],
];
const SHIFTED_DIGITS = ')!@#$%^&*(';

function normalizeKeyName(name: string): string {
  const lower = name.toLowerCase();
  return KEY_ALIASES[lower] ?? NAMED_BY_LOWERCASE.get(lower) ?? name;
}

function findKey(name: string, shiftHeld: boolean): KeyDefinition | undefined {
  if (name === ' ') return NAMED_KEYS.Space;
  const named = NAMED_KEYS[normalizeKeyName(name)];
  if (named) return named;
  if ([...name].length !== 1) return undefined;

  if (/^[a-z]$/i.test(name)) {
    const upper = name.toUpperCase();
    const text = shiftHeld ? upper : name;
    return { key: text, text, code: `Key${upper}`, keyCode: upper.charCodeAt(0), shift: text === upper };
  }
  const isDigit = /^\d$/.test(name);
  const digit = isDigit ? Number(name) : SHIFTED_DIGITS.indexOf(name);
  if (digit >= 0) {
    const shift = shiftHeld || !isDigit;
    const text = shift ? SHIFTED_DIGITS.charAt(digit) : String(digit);
    return { key: text, text, code: `Digit${digit}`, keyCode: 48 + digit, shift };
  }
  const row = PUNCTUATION.find(([plain, shifted]) => plain === name || shifted === name);
  if (row) {
    const shift = shiftHeld || name === row[1];
    const text = shift ? row[1] : row[0];
    return { key: text, text, code: row[2], keyCode: row[3], shift };
  }
  return { key: name, text: name, code: '', keyCode: 0 };
}

/** Splits "Control+Shift+r"; a trailing "+" is the plus key itself ("Control++"). */
function parseCombo(combo: string): { modifiers: Modifier[]; key: string } {
  if (!combo) throw new Error('press_key requires a key');
  const parts = combo.length > 1 ? combo.split('+') : [combo];
  if (combo.length > 1 && combo.endsWith('+')) parts.splice(-2, 2, '+');
  const key = parts.pop()!;
  const modifiers = parts.map((part) => {
    const name = normalizeKeyName(part.trim());
    if (!(name in MODIFIER_BITS)) throw new Error(`Unknown modifier "${part}" in key combination "${combo}"`);
    return name as Modifier;
  });
  return { modifiers, key: key.length > 1 ? key.trim() : key };
}

const isMac = () => /Mac/i.test(navigator.userAgent);
const commandKey = (): Modifier => (isMac() ? 'Meta' : 'Control');

async function pressKey(
  tabId: number,
  name: string,
  modifiers: readonly Modifier[] = [],
): Promise<DialogInfo | undefined> {
  const definition = findKey(name, modifiers.includes('Shift'));
  if (!definition) {
    throw new Error(`Unknown key "${name}". Use a single character or a name such as Enter, Tab, ArrowDown or F5.`);
  }
  let mask = modifierMask(modifiers);
  if (definition.key in MODIFIER_BITS) mask |= MODIFIER_BITS[definition.key as Modifier];
  const isShortcut = (mask & (MODIFIER_BITS.Alt | MODIFIER_BITS.Control | MODIFIER_BITS.Meta)) !== 0;
  // An uppercase letter or shifted symbol implies Shift, except inside a shortcut like Control+A.
  if (definition.shift && !isShortcut) mask |= MODIFIER_BITS.Shift;

  const base = {
    key: definition.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.keyCode,
    nativeVirtualKeyCode: definition.keyCode,
    modifiers: mask,
    ...(definition.location ? { location: definition.location } : {}),
  };
  const dispatch = async (params: Record<string, unknown>) => {
    const event = { ...base, ...params };
    return (await cdp.sendUntilDialog(tabId, 'Input.dispatchKeyEvent', event, { timeoutMs: 8_000 })).dialog;
  };

  const selectsAll = definition.code === 'KeyA' && mask === MODIFIER_BITS[commandKey()];
  const onDown = await dispatch({ type: 'rawKeyDown', ...(selectsAll ? { commands: ['selectAll'] } : {}) });
  if (onDown) return onDown;
  if (definition.text && !isShortcut) {
    const onChar = await dispatch({ type: 'char', text: definition.text, unmodifiedText: definition.text });
    if (onChar) return onChar;
  }
  return dispatch({ type: 'keyUp' });
}

async function insertText(tabId: number, text: string): Promise<DialogInfo | undefined> {
  return (await cdp.sendUntilDialog(tabId, 'Input.insertText', { text })).dialog;
}

async function isPasswordFocused(tabId: number, frame?: cdp.ResolvedFrame): Promise<boolean> {
  const answer = frame
    ? await callFrameDom<{ isPassword: boolean }>(tabId, frame, 'isPassword').catch(() => null)
    : await cdp.sendToContent<{ isPassword: boolean }>(tabId, { type: 'DOM_IS_PASSWORD_FOCUSED' });
  return answer?.isPassword === true;
}

function showTyping(tabId: number, text: string, masked: boolean, agent: AgentIdentity, rect?: Rect): void {
  const { x, y } = cursorPosition(tabId);
  showCursor(tabId, {
    type: 'CURSOR_TYPE',
    x,
    y,
    previewText: masked ? '•'.repeat(Math.min(12, text.length)) : text.slice(0, 120),
    masked,
    agent,
    targetRect: rect,
  });
}

/** Types into whatever is focused, without letting the caret drag a locked page along. */
function typeFocused(...args: Parameters<typeof typeText>): ReturnType<typeof typeText> {
  return cdp.withScrollHeld(args[0], () => typeText(...args));
}

async function typeText(
  tabId: number,
  params: { text: string; clear?: boolean; submit?: boolean; delayMs?: number },
  agent: AgentIdentity,
  target?: ResolvedTarget,
): Promise<{ masked: boolean; dialog?: DialogInfo }> {
  const masked = target?.isPassword === true || (await isPasswordFocused(tabId, target?.frame));
  if (!target) syncCursorState(tabId); // Otherwise moveCursor() already did.
  showTyping(tabId, params.text, masked, agent, target?.rect);

  let dialog: DialogInfo | undefined;
  if (params.clear) {
    dialog = (await pressKey(tabId, 'a', [commandKey()])) ?? (await pressKey(tabId, 'Backspace'));
  }
  if (!dialog && params.delayMs && params.delayMs > 0) {
    for (const character of params.text.replace(/\r\n?/g, '\n')) {
      assertNotPaused();
      if (character === '\n') dialog = await pressKey(tabId, 'Enter');
      else if (/^[\x20-\x7e]$/.test(character)) dialog = await pressKey(tabId, character);
      else dialog = await insertText(tabId, character);
      if (dialog) break;
      await sleep(params.delayMs);
    }
  } else if (!dialog && params.text) {
    dialog = await insertText(tabId, params.text);
  }
  if (!dialog && params.submit) {
    assertNotPaused();
    dialog = await pressKey(tabId, 'Enter');
  }
  return { masked, dialog };
}

async function focusByClick(tabId: number, target: ResolvedTarget, agent: AgentIdentity): Promise<void> {
  const dialog = await clickAt(tabId, target, agent, { label: 'Focusing' });
  if (dialog) throw cdp.dialogError(dialog);
  assertNotPaused();
}

export function handleTypeText(params: Params<'type_text'>, agent: AgentIdentity) {
  return interact(
    params,
    async (tabId) => {
      // Here `text` is what to type, never a text locator.
      const { ref, selector, x, y, frameId } = params;
      const locator: ElementTarget = { ref, selector, x, y, frameId };
      let target: ResolvedTarget | undefined;
      if (hasTarget(locator)) {
        target = await resolveTarget(tabId, locator);
        await focusByClick(tabId, target, agent);
      }
      const { masked, dialog } = await typeFocused(tabId, params, agent, target);
      return { ok: true, tabId, typedLength: params.text.length, masked, submitted: !!params.submit, dialog };
    },
    { armDownloadGuard: params.submit === true },
  );
}

/** Browser accelerators never reach the browser UI through CDP: tell the agent instead of pretending. */
function browserShortcutNote(key: string, modifiers: readonly Modifier[]): string | undefined {
  const control = modifiers.includes('Control') || modifiers.includes('Meta');
  const isAccelerator = /^F5$/i.test(key) || (control && /^[rtnwl]$/i.test(key));
  return isAccelerator
    ? 'Delivered to the page only; browser shortcuts are not triggered. Use manage_tab or navigate for browser actions.'
    : undefined;
}

export function handlePressKey(params: Params<'press_key'>, agent: AgentIdentity) {
  return interact(
    params,
    async (tabId) => {
      const combo = parseCombo(params.key);
      const modifiers = [...new Set([...combo.modifiers, ...(params.modifiers ?? [])])];
      const label = [...modifiers, combo.key === ' ' ? 'Space' : combo.key].join('+');
      showCursor(tabId, {
        type: 'CURSOR_STATUS',
        actionLabel: `Pressing ${label}`,
        agent,
        settings: state.cursorSettings,
      });
      const repeat = Math.min(200, Math.max(1, Math.round(params.repeat ?? 1)));
      let dialog: DialogInfo | undefined;
      let pressed = 0;
      const pressAll = async () => {
        while (pressed < repeat && !dialog) {
          assertNotPaused();
          dialog = await pressKey(tabId, combo.key, modifiers);
          pressed++;
        }
      };
      // Pages with full-screen slides move a locked container on these keys on purpose.
      const navigates = /^(Arrow|Page|Home$|End$|Space$)/.test(combo.key === ' ' ? 'Space' : normalizeKeyName(combo.key));
      await (navigates ? pressAll() : cdp.withScrollHeld(tabId, pressAll));
      return { ok: true, tabId, key: label, pressed, note: browserShortcutNote(combo.key, modifiers), dialog };
    },
    { armDownloadGuard: true },
  );
}

// ============================================================================
// Scroll
// ============================================================================

export function handleScroll(params: Params<'scroll'>, agent: AgentIdentity) {
  return interact(params, async (tabId) => {
    const noDelta = params.deltaX === undefined && params.deltaY === undefined;
    const deltaX = params.deltaX ?? 0;
    const deltaY = params.deltaY ?? (noDelta ? 400 : 0);
    const { ref, selector } = params;
    const hasElement = hasElementTarget(params);
    const to = params.to ?? (hasElement && noDelta ? 'into_view' : undefined);

    if (to === 'into_view') {
      // Resolving a target scrolls it into view, and unlike DOM_SCROLL_CONTAINER supports text.
      const target = await resolveTarget(tabId, params);
      assertReachable(target);
      await moveCursor(tabId, target, agent, 'Scrolling into view');
      return { ok: true, tabId, method: 'dom', to, x: target.x, y: target.y };
    }

    let at: Point | undefined;
    if (params.x !== undefined && params.y !== undefined) at = { x: params.x, y: params.y };
    else if (hasElement) at = await resolveTarget(tabId, params, !to);
    else at = state.cursorPos.get(tabId);
    if (!at) {
      const view = await viewportSize(tabId);
      at = { x: view.width / 2, y: view.height / 2 };
    }
    const shownDelta = to === 'top' ? -400 : to === 'bottom' ? 400 : deltaY;
    syncCursorState(tabId);
    showCursor(tabId, { type: 'CURSOR_SCROLL', x: at.x, y: at.y, deltaX, deltaY: shownDelta, agent });

    const frame = await cdp.resolveChildFrame(tabId, params.frameId);
    const scrollContainer = (change: ScrollChange) =>
      frame
        ? callFrameDom<ScrollPosition>(tabId, frame, 'scroll', { ref, selector, text: params.text, ...change })
        : cdp.requestContent<ScrollPosition>(tabId, { type: 'DOM_SCROLL_CONTAINER', ref, selector, ...change });

    if (to) {
      const { scrollX, scrollY } = await scrollContainer({ to });
      return { ok: true, tabId, method: 'dom', to, scrollX, scrollY };
    }
    if (ref || selector || frame) {
      const before = await scrollContainer({ deltaX: 0, deltaY: 0 });
      const after = await scrollContainer({ deltaX, deltaY });
      if (after.scrollX !== before.scrollX || after.scrollY !== before.scrollY) {
        return { ok: true, tabId, method: 'dom', scrollX: after.scrollX, scrollY: after.scrollY };
      }
      // Not a scroll container itself: the wheel below scrolls the nearest ancestor that is.
    }
    await dispatchMouse(tabId, 'mouseWheel', { x: at.x, y: at.y, deltaX, deltaY });
    return { ok: true, tabId, method: 'wheel', x: at.x, y: at.y, deltaX, deltaY };
  });
}

// ============================================================================
// Drag and drop
// ============================================================================

export function handleDragAndDrop(params: Params<'drag_and_drop'>, agent: AgentIdentity) {
  return interact(params, async (tabId) => {
    let source = await resolveTarget(tabId, params.source);
    const target = await resolveTarget(tabId, params.target);
    assertReachable(source);
    assertReachable(target);
    // Bringing the target into view may have moved the source.
    if (hasElementTarget(params.source)) source = await resolveTarget(tabId, params.source, false);

    const steps = Math.min(100, Math.max(5, Math.round(params.steps ?? 15)));
    const durationMs = Math.round(Math.max(200, glideDuration(source, target)));
    const animate = await isActiveTab(tabId);
    await moveCursor(tabId, source, agent, 'Dragging');
    assertNotPaused();

    // Native HTML5 drags would start an OS drag loop; interception lets CDP drive them instead.
    const intercepting = await cdp.send(tabId, 'Input.setInterceptDrags', { enabled: true }).then(
      () => true,
      () => false,
    );
    cdp.takeInterceptedDrag(tabId);
    let dragData: unknown;
    let holding = false;
    let at: Point = { x: source.x, y: source.y };
    const dispatchDrag = (type: 'dragEnter' | 'dragOver' | 'drop' | 'dragCancel') =>
      cdp.sendUntilDialog(
        tabId,
        'Input.dispatchDragEvent',
        { type, ...at, data: dragData },
        { timeoutMs: 8_000 },
      );

    try {
      holding = true;
      await dispatchMouse(tabId, 'mousePressed', { ...at, button: 'left', buttons: 1, clickCount: 1 });
      showCursor(tabId, {
        type: 'CURSOR_DRAG',
        fromX: source.x,
        fromY: source.y,
        toX: target.x,
        toY: target.y,
        durationMs,
        agent,
        badgeText: 'Dragging',
      });
      for (let step = 1; step <= steps; step++) {
        assertNotPaused();
        const progress = step / steps;
        at = {
          x: source.x + (target.x - source.x) * progress,
          y: source.y + (target.y - source.y) * progress,
        };
        if (dragData) {
          await dispatchDrag('dragOver');
        } else {
          await dispatchMouse(tabId, 'mouseMoved', { ...at, button: 'left', buttons: 1 });
          // The interception event arrives shortly after the move that started the drag.
          if (intercepting && step <= 3) await sleep(30);
          dragData = cdp.takeInterceptedDrag(tabId);
          if (dragData) await dispatchDrag('dragEnter');
        }
        if (animate) await sleep(durationMs / steps);
      }
      if (dragData) {
        await dispatchDrag('dragOver');
        await dispatchDrag('drop');
        holding = false;
      }
    } finally {
      if (holding) {
        // An unfinished drag leaves the page ignoring all further mouse input.
        if (dragData) await dispatchDrag('dragCancel').catch(() => undefined);
        const release = { ...at, button: 'left', buttons: 0, clickCount: 1 };
        await dispatchMouse(tabId, 'mouseReleased', release).catch(() => undefined);
      }
      if (intercepting) {
        await cdp.send(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
      }
      state.cursorPos.set(tabId, at);
    }
    return {
      ok: true,
      tabId,
      from: { x: source.x, y: source.y },
      to: { x: target.x, y: target.y },
      html5: !!dragData,
    };
  });
}

// ============================================================================
// Forms
// ============================================================================

type FormAction = 'select_option' | 'check' | 'uncheck' | 'set_value';

interface FormRequest {
  ref?: string;
  selector?: string;
  value?: string;
  label?: string;
  index?: number;
}

function runFormAction(
  tabId: number,
  action: FormAction,
  request: FormRequest,
  target: ResolvedTarget,
): Promise<{ value?: string; checked?: boolean }> {
  return target.frame
    ? callFrameDom(tabId, target.frame, 'form', { action, ...request })
    : cdp.requestContent(tabId, { type: 'DOM_FORM_ACTION', action, ...request });
}

const isNativeCheckable = (target: ResolvedTarget) =>
  target.inputType === 'checkbox' || target.inputType === 'radio';

/** Native checkboxes go through the DOM; ARIA switches and checkboxes only react to real clicks. */
async function setChecked(
  tabId: number,
  checked: boolean,
  request: FormRequest,
  target: ResolvedTarget,
  agent: AgentIdentity,
): Promise<{ checked?: boolean }> {
  if (isNativeCheckable(target)) {
    return runFormAction(tabId, checked ? 'check' : 'uncheck', request, target);
  }
  const current = await readAriaChecked(tabId, target);
  if (current === undefined) throw new Error('Target is not a checkbox, radio or switch');
  if (current === checked) return { checked };
  const dialog = await clickAt(tabId, target, agent, { label: checked ? 'Checking' : 'Unchecking' });
  if (dialog) throw cdp.dialogError(dialog);
  return { checked: await readAriaChecked(tabId, target) };
}

async function readAriaChecked(tabId: number, target: ResolvedTarget): Promise<boolean | undefined> {
  const element = await elementHandle(tabId, target);
  if (!element) return undefined;
  const { result } = await cdp.send(
    tabId,
    'Runtime.callFunctionOn',
    {
      objectId: element.objectId,
      functionDeclaration: `function () { return this.getAttribute('aria-checked') ?? this.getAttribute('aria-pressed'); }`,
      returnByValue: true,
    },
    { sessionId: element.sessionId },
  );
  return typeof result?.value === 'string' ? result.value === 'true' : undefined;
}

async function fillField(
  tabId: number,
  field: { ref?: string; selector?: string; value: string | boolean },
  agent: AgentIdentity,
  frameId?: string,
): Promise<void> {
  const { ref, selector, value } = field;
  const target = await resolveTarget(tabId, { ref, selector, frameId });
  await moveCursor(tabId, target, agent, 'Filling form');
  assertNotPaused();

  if (isNativeCheckable(target) || typeof value === 'boolean') {
    const checked = typeof value === 'boolean' ? value : /^(true|on|yes|1|checked)$/i.test(value.trim());
    await setChecked(tabId, checked, { ref, selector }, target, agent);
    return;
  }
  if (target.tagName === 'select') {
    await runFormAction(tabId, 'select_option', { ref, selector, value }, target).catch(() =>
      runFormAction(tabId, 'select_option', { ref, selector, label: value }, target),
    );
    return;
  }
  if (target.tagName === 'input' || target.tagName === 'textarea') {
    await runFormAction(tabId, 'set_value', { ref, selector, value }, target);
    showTyping(tabId, value, target.isPassword === true, agent, target.rect);
    return;
  }
  // Not a native control (contenteditable, custom editor): type into it like a user would.
  await focusByClick(tabId, target, agent);
  await typeFocused(tabId, { text: value, clear: true }, agent, target);
}

const FORM_LABELS: Record<FormAction, string> = {
  select_option: 'Selecting',
  check: 'Checking',
  uncheck: 'Unchecking',
  set_value: 'Setting value',
};

export function handleFormControl(params: Params<'form_control'>, agent: AgentIdentity) {
  return interact(
    params,
    async (tabId) => {
      const { ref, selector, frameId, value, label, index, action } = params;
      if (action === 'fill_form') {
        if (!params.fields?.length) throw new Error('fill_form requires a non-empty "fields" array');
        const fields: Array<{ ref?: string; selector?: string; ok: boolean; error?: string }> = [];
        for (const field of params.fields) {
          assertNotPaused();
          const id = { ref: field.ref, selector: field.selector };
          try {
            await fillField(tabId, field, agent, frameId);
            fields.push({ ...id, ok: true });
          } catch (error) {
            if (state.paused) throw error;
            fields.push({ ...id, ok: false, error: errorMessage(error) });
          }
        }
        const failed = fields.filter((field) => !field.ok);
        if (failed.length === fields.length) {
          const reasons = failed.map((field) => `${field.ref ?? field.selector}: ${field.error}`).join('; ');
          throw new Error(`No field could be filled: ${reasons}`);
        }
        return { ok: failed.length === 0, tabId, action, filled: fields.length - failed.length, fields };
      }

      const target = await resolveTarget(tabId, { ref, selector, frameId });
      await moveCursor(tabId, target, agent, FORM_LABELS[action]);
      assertNotPaused();
      if (action === 'check' || action === 'uncheck') {
        const { checked } = await setChecked(tabId, action === 'check', { ref, selector }, target, agent);
        return { ok: true, tabId, action, checked };
      }
      const result = await runFormAction(tabId, action, { ref, selector, value, label, index }, target);
      return { ok: true, tabId, action, value: result.value };
    },
    { armDownloadGuard: true },
  );
}

// ============================================================================
// Dialogs
// ============================================================================

export async function handleDialog(params: Params<'handle_dialog'>, _agent: AgentIdentity) {
  // No tab lock here: the interaction holding it may be the one blocked by the dialog.
  if (params.action !== 'status') assertNotPaused();
  const tabId = await resolveTabId(params.tabId);
  await cdp.ensureAttached(tabId);

  if (params.action === 'auto') state.autoDialogAction.set(tabId, params.autoAction ?? 'accept');
  const autoAction = state.autoDialogAction.get(tabId) ?? 'none';
  const dialog = state.dialogs.get(tabId);
  if (params.action === 'status') return { tabId, dialog: dialog ?? { open: false }, autoAction };

  const decision = params.action === 'auto' ? autoAction : params.action;
  // "auto" also answers a dialog that is already open, but does not require one.
  if (decision !== 'none' && (dialog || params.action !== 'auto')) {
    const accept = decision === 'accept';
    const promptText = params.promptText ?? dialog?.defaultPrompt;
    await cdp.send(tabId, 'Page.handleJavaScriptDialog', {
      accept,
      ...(accept && promptText !== undefined ? { promptText } : {}),
    });
    state.dialogs.delete(tabId);
    return { ok: true, tabId, handled: dialog, autoAction };
  }
  return { ok: true, tabId, autoAction };
}

// ============================================================================
// Element handles in the main world, for file inputs and ARIA state
// ============================================================================

export interface ElementHandle {
  objectId: string;
  sessionId?: string;
}

/** Evaluates an expression to a DOM element in the top document or the given child frame. */
export async function evaluateElement(
  tabId: number,
  expression: string,
  frame?: cdp.ResolvedFrame,
): Promise<ElementHandle | undefined> {
  const sessionId = frame?.sessionId;
  const contextId = frame ? await cdp.getMainWorldContext(tabId, frame) : undefined;
  const { result } = await cdp.send(
    tabId,
    'Runtime.evaluate',
    { expression, ...(contextId !== undefined ? { contextId } : {}) },
    { sessionId },
  );
  return result?.subtype === 'node' && result.objectId ? { objectId: result.objectId, sessionId } : undefined;
}

/** Follows the selector path through open shadow roots and same-origin iframes, or hit-tests the point. */
export function elementHandle(tabId: number, target: ResolvedTarget): Promise<ElementHandle | undefined> {
  const expression = target.selectorPath?.length
    ? `(${JSON.stringify(target.selectorPath)}).reduce((scope, selector, index) => {
        const root = index === 0 ? document : scope && (scope.shadowRoot || scope.contentDocument);
        return root ? root.querySelector(selector) : null;
      }, null)`
    : `(() => {
        let element = document.elementFromPoint(${Number(target.x)}, ${Number(target.y)});
        while (element && element.shadowRoot) {
          const inner = element.shadowRoot.elementFromPoint(${Number(target.x)}, ${Number(target.y)});
          if (!inner || inner === element) break;
          element = inner;
        }
        return element;
      })()`;
  return evaluateElement(tabId, expression, target.frame);
}

// ============================================================================
// DOM access inside child frames, which the top-frame content script cannot reach
// ============================================================================

export type FrameDomOperation = 'resolve' | 'snapshot' | 'content' | 'form' | 'isPassword' | 'scroll';

export function callFrameDom<T = any>(
  tabId: number,
  frame: cdp.ResolvedFrame,
  operation: FrameDomOperation,
  args: Record<string, unknown> = {},
): Promise<T> {
  return cdp.callInFrame<T>(tabId, frame, frameDom, createPageScroller, operation, args);
}

/**
 * Serialized with toString() and evaluated in the frame's isolated world, so it must not reference
 * anything outside its own body. Refs live in that world until the frame navigates.
 */
function frameDom(createScroller: () => PageScroller, operation: string, args: any): any {
  const scope = globalThis as any;
  const refs: Map<string, Element> = (scope.__davbluRefs ??= new Map<string, Element>());
  const squash = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);
  const interactiveSelector =
    'a[href],button,input:not([type=hidden]),textarea,select,summary,[onclick],[contenteditable=""],[contenteditable=true],' +
    '[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],' +
    '[role=combobox],[role=textbox],[tabindex]:not([tabindex="-1"])';

  /** Depth-first over children and open shadow roots; stops when the visitor returns true. */
  const walk = (root: ParentNode, visit: (element: Element, depth: number) => boolean, depth = 0): boolean => {
    for (const element of Array.from(root.children)) {
      if (visit(element, depth)) return true;
      if (element.shadowRoot && walk(element.shadowRoot, visit, depth + 1)) return true;
      if (walk(element, visit, depth + 1)) return true;
    }
    return false;
  };
  const isVisible = (element: Element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility === 'visible' && style.opacity !== '0';
  };
  const typeOf = (element: Element) =>
    element.localName === 'input' ? (element as HTMLInputElement).type : undefined;
  const nameOf = (element: Element) =>
    squash(element.getAttribute('aria-label')) ||
    squash(Array.from((element as HTMLInputElement).labels ?? [], (label) => label.textContent).join(' ')) ||
    squash(element.getAttribute('placeholder') ?? element.getAttribute('title') ?? element.getAttribute('alt')) ||
    (element.matches('input[type=submit],input[type=button]') ? (element as HTMLInputElement).value : '') ||
    (element.matches('input,select,textarea') ? '' : squash(element.textContent));
  const roleOf = (element: Element) => {
    const explicit = element.getAttribute('role');
    if (explicit) return explicit;
    const type = typeOf(element);
    if (type === 'checkbox' || type === 'radio') return type;
    if (type === 'file') return 'file_input';
    if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
    if (type || element.localName === 'textarea') return 'textbox';
    if (/^h[1-6]$/.test(element.localName)) return 'heading';
    const roles: Record<string, string> = {
      a: 'link',
      select: 'combobox',
      summary: 'button',
      p: 'paragraph',
      li: 'listitem',
    };
    return roles[element.localName] ?? element.localName;
  };
  const valueOf = (element: Element) => {
    if (!element.matches('input,textarea,select')) return undefined;
    return typeOf(element) === 'password' ? '••••' : (element as HTMLInputElement).value;
  };
  const rectOf = (element: Element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  };

  const query = (selector: string): Element | null => {
    let found = document.querySelector(selector);
    if (!found) walk(document, (element) => !!(found = element.shadowRoot?.querySelector(selector) ?? null));
    return found;
  };
  const byText = (text: string): Element | null => {
    const needle = squash(text).toLowerCase();
    const best: { element: Element | null; score: number } = { element: null, score: Infinity };
    walk(document, (element) => {
      if (element.matches('html,head,head *,body,script,style')) return false;
      const actionable = element.matches(interactiveSelector);
      const content = (actionable ? nameOf(element) : squash(element.textContent)).toLowerCase();
      if (!content.includes(needle) || !isVisible(element)) return false;
      const score = (content === needle ? 0 : 2) + (actionable ? 0 : 1);
      // At equal rank prefer the innermost match.
      if (score < best.score || (score === best.score && best.element?.contains(element))) {
        best.element = element;
        best.score = score;
      }
      return false;
    });
    return best.element;
  };
  const find = (): Element => {
    let element: Element | null | undefined = null;
    if (args.ref) element = refs.get(String(args.ref).startsWith('@') ? args.ref : `@${args.ref}`);
    else if (args.selector) element = query(args.selector);
    else if (args.text) element = byText(args.text);
    if (!element?.isConnected) {
      throw new Error('Target not found in frame. Take a new snapshot with the same frameId if using a ref.');
    }
    return element;
  };
  /** One selector per DOM root, so each works with querySelector inside its own shadow root. */
  const selectorPath = (element: Element): string[] => {
    const path: string[] = [];
    for (let current = element; ; ) {
      const steps: string[] = [];
      for (let node: Element | null = current; node; node = node.parentElement) {
        let index = 1;
        for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) index++;
        steps.unshift(`${CSS.escape(node.localName)}:nth-child(${index})`);
      }
      path.unshift(steps.join(' > '));
      const root = current.getRootNode();
      if (!(root instanceof ShadowRoot)) return path;
      current = root.host;
    }
  };

  const resolve = () => {
    const element = find();
    const revealed = args.scrollIntoView === false ? undefined : createScroller().reveal(element);
    const rect = rectOf(element);
    const type = typeOf(element);
    return {
      revealed,
      rect,
      centerX: rect.x + rect.width / 2,
      centerY: rect.y + rect.height / 2,
      tagName: element.localName,
      inputType: type,
      isFileInput: type === 'file',
      isPassword: type === 'password',
      disabled: element.matches(':disabled'),
      label: clip(nameOf(element), 160),
      selectorPath: selectorPath(element),
    };
  };

  const snapshot = () => {
    const root = args.selector ? query(args.selector) : document.documentElement;
    if (!root) throw new Error('Snapshot selector did not match');
    refs.clear();
    const lines: string[] = [];
    const nodes: any[] = [];
    const visit = (element: Element, depth: number): boolean => {
      if (lines.length >= 1500) {
        lines.push('… [snapshot truncated]');
        return true;
      }
      if (args.maxDepth !== undefined && depth > args.maxDepth) return false;
      if (element.matches('script,style,noscript,template,head,head *')) return false;
      const interactive = element.matches(interactiveSelector);
      const ownText = squash(
        Array.from(element.childNodes, (node) => (node.nodeType === 3 ? node.nodeValue : '')).join(' '),
      );
      if (!interactive && (args.interactiveOnly || !ownText)) return false;
      if (!isVisible(element) && typeOf(element) !== 'file') return false;
      const node: any = {
        role: roleOf(element),
        name: clip(interactive ? nameOf(element) : ownText, 160),
        value: valueOf(element),
        tagName: element.localName,
        inputType: typeOf(element),
        interactive,
        rect: rectOf(element),
        frameId: args.frameId,
      };
      const flags: string[] = [];
      if (interactive) {
        node.ref = `@f${refs.size + 1}`;
        refs.set(node.ref, element);
        if (node.role === 'checkbox' || node.role === 'radio') {
          node.checked = (element as HTMLInputElement).checked ?? element.getAttribute('aria-checked') === 'true';
          flags.push(`checked=${node.checked}`);
        }
        if (element.matches(':disabled')) {
          node.disabled = true;
          flags.push('disabled');
        }
      }
      let line = `${'  '.repeat(Math.min(depth, 14))}- ${node.role}`;
      if (node.name) line += ` ${JSON.stringify(node.name)}`;
      if (node.value) line += ` value=${JSON.stringify(clip(node.value, 160))}`;
      if (node.ref) line += ` [${node.ref}]`;
      if (flags.length) line += ` [${flags.join(', ')}]`;
      lines.push(line);
      nodes.push(node);
      return false;
    };
    if (!visit(root, 0)) {
      if (root.shadowRoot) walk(root.shadowRoot, visit, 1);
      walk(root, visit, 1);
    }
    return {
      url: location.href,
      title: document.title,
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
      totalRefs: refs.size,
      treeText: lines.join('\n'),
      nodes,
    };
  };

  const content = () => {
    const fallback = args.mode === 'html' ? document.documentElement : (document.body ?? document.documentElement);
    const element = args.ref || args.selector ? find() : fallback;
    const limit = args.maxLength ?? 50_000;
    const text = ((element as HTMLElement).innerText ?? element.textContent ?? '').trim();
    if (args.mode === 'element') {
      const masked = typeOf(element) === 'password';
      return {
        tagName: element.localName,
        id: element.id,
        className: element.getAttribute('class') ?? '',
        attributes: Object.fromEntries(
          Array.from(element.attributes, (a) => [a.name, a.name === 'value' && masked ? '••••' : a.value]),
        ),
        text: clip(text, limit),
        value: valueOf(element),
        rect: rectOf(element),
        visible: isVisible(element),
      };
    }
    const raw = args.mode === 'html' ? element.outerHTML : text;
    return { content: clip(raw, limit), truncated: raw.length > limit };
  };

  const form = () => {
    const element = find() as HTMLInputElement;
    if (element.matches(':disabled')) throw new Error('Control is disabled');
    // Native setters, so frameworks that patch the instance property notice the change.
    const set = (prototype: object, property: 'value' | 'checked', value: unknown) =>
      Object.getOwnPropertyDescriptor(prototype, property)!.set!.call(element, value);
    if (args.action === 'select_option') {
      if (element.localName !== 'select') throw new Error('Expected a select element');
      const select = element as unknown as HTMLSelectElement;
      const option = Array.from(select.options).find((item, index) => {
        if (args.value !== undefined) return item.value === args.value;
        if (args.label !== undefined) return squash(item.label) === squash(args.label);
        return index === args.index;
      });
      if (!option || option.disabled) throw new Error('Option missing or disabled');
      select.selectedIndex = option.index;
    } else if (args.action === 'set_value') {
      if (args.value === undefined || !element.matches('input:not([type=file]),textarea,select')) {
        throw new Error('Expected a value and a non-file form control');
      }
      const prototypes: Record<string, object> = {
        textarea: HTMLTextAreaElement.prototype,
        select: HTMLSelectElement.prototype,
      };
      set(prototypes[element.localName] ?? HTMLInputElement.prototype, 'value', args.value);
    } else {
      if (!element.matches('input[type=checkbox],input[type=radio]')) throw new Error('Expected checkbox or radio');
      set(HTMLInputElement.prototype, 'checked', args.action === 'check');
    }
    for (const type of ['input', 'change']) {
      element.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    }
    return { value: valueOf(element), checked: element.checked };
  };

  const isPassword = () => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return { isPassword: !!active && typeOf(active) === 'password' };
  };

  const scroll = () =>
    createScroller().scroll(args.ref || args.selector || args.text ? find() : undefined, args);

  const operations: Record<string, () => unknown> = { resolve, snapshot, content, form, isPassword, scroll };
  try {
    return operations[operation]!();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
