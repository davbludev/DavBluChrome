import type { ConsoleEntry, ContentMessage, DialogInfo, FrameInfo, NetworkEntry } from '@davblu/chrome-shared';
import { createPageScroller } from '../dom/page-scroller.js';
import type { Revealed } from '../dom/page-scroller.js';
import { pushConsoleEntry, putNetworkEntry, state } from './state.js';

// ============================================================================
// Small async utilities
// ============================================================================

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// ============================================================================
// Session bookkeeping
// ============================================================================

const PROTOCOL = '1.3';
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const ISOLATED_WORLD = 'davblu';

export const attachedTabs = new Set<number>();
const attaching = new Map<number, Promise<void>>();

interface FrameContext {
  contextId: number;
  sessionId?: string;
}

export interface FileChooserEvent {
  backendNodeId?: number;
  frameId?: string;
  mode?: string;
  sessionId?: string;
}

/** Main-world execution context of every known frame. */
const mainContexts = new Map<number, Map<string, FrameContext>>();
/** Out-of-process iframes: frameId (=== targetId) -> child CDP session. */
const frameSessions = new Map<number, Map<string, string>>();
const childSetups = new Map<number, Set<Promise<void>>>();
const dialogWaiters = new Map<number, Set<(dialog: DialogInfo) => void>>();
const fileChooserWaiters = new Map<number, Set<(event: FileChooserEvent) => void>>();
const interceptedDrags = new Map<number, unknown>();
const lastNetworkActivity = new Map<number, number>();
/** Tabs with a running screencast, and the timer that ends it. */
const renderTimers = new Map<number, ReturnType<typeof setTimeout>>();
const networkMeta = new WeakMap<NetworkEntry, { startedAt: number; sessionId?: string }>();

const sessionForgottenListeners = new Set<(tabId: number, terminal: boolean) => void>();
const fetchPausedListeners = new Set<(tabId: number, sessionId: string | undefined, params: any) => void>();
const runtimeBindingListeners = new Set<(tabId: number, sessionId: string | undefined, params: any) => void>();
const contextCreatedListeners = new Set<(tabId: number, sessionId: string | undefined, params: any) => void>();
const contextDestroyedListeners = new Set<(tabId: number, sessionId: string | undefined, contextId: number) => void>();
const contextsClearedListeners = new Set<(tabId: number, sessionId: string | undefined) => void>();
const childFrameListeners = new Set<(tabId: number, frameId: string, sessionId: string) => void>();
const childFrameDetachedListeners = new Set<(tabId: number, sessionId: string) => void>();
const networkRequestListeners = new Set<(tabId: number, url: string, resourceType?: string) => void>();

export function onSessionForgotten(listener: (tabId: number, terminal: boolean) => void): () => void {
  sessionForgottenListeners.add(listener);
  return () => sessionForgottenListeners.delete(listener);
}

export function onFetchRequestPaused(
  listener: (tabId: number, sessionId: string | undefined, params: any) => void,
): () => void {
  fetchPausedListeners.add(listener);
  return () => fetchPausedListeners.delete(listener);
}

export function onRuntimeBindingCalled(
  listener: (tabId: number, sessionId: string | undefined, params: any) => void,
): () => void {
  runtimeBindingListeners.add(listener);
  return () => runtimeBindingListeners.delete(listener);
}

export function onExecutionContextCreated(
  listener: (tabId: number, sessionId: string | undefined, params: any) => void,
): () => void {
  contextCreatedListeners.add(listener);
  return () => contextCreatedListeners.delete(listener);
}

export function onExecutionContextDestroyed(
  listener: (tabId: number, sessionId: string | undefined, contextId: number) => void,
): () => void {
  contextDestroyedListeners.add(listener);
  return () => contextDestroyedListeners.delete(listener);
}

export function onExecutionContextsCleared(
  listener: (tabId: number, sessionId: string | undefined) => void,
): () => void {
  contextsClearedListeners.add(listener);
  return () => contextsClearedListeners.delete(listener);
}

export function onChildFrameAttached(
  listener: (tabId: number, frameId: string, sessionId: string) => void,
): () => void {
  childFrameListeners.add(listener);
  return () => childFrameListeners.delete(listener);
}

export function onChildFrameDetached(
  listener: (tabId: number, sessionId: string) => void,
): () => void {
  childFrameDetachedListeners.add(listener);
  return () => childFrameDetachedListeners.delete(listener);
}

export function onNetworkRequest(listener: (tabId: number, url: string, resourceType?: string) => void): () => void {
  networkRequestListeners.add(listener);
  return () => networkRequestListeners.delete(listener);
}

export function getFrameSessions(tabId: number): string[] {
  return [...(frameSessions.get(tabId)?.values() ?? [])];
}

export function getMainContexts(
  tabId: number,
): Array<{ frameId: string; contextId: number; sessionId?: string }> {
  return [...(mainContexts.get(tabId)?.entries() ?? [])].map(([frameId, ctx]) => ({
    frameId,
    contextId: ctx.contextId,
    sessionId: ctx.sessionId,
  }));
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) map.set(key, (value = create()));
  return value;
}

/** Drops everything tied to a debugger session. Captured logs and requests are kept. */
function forgetSession(tabId: number, terminal = true): void {
  attachedTabs.delete(tabId);
  mainContexts.delete(tabId);
  frameSessions.delete(tabId);
  childSetups.delete(tabId);
  interceptedDrags.delete(tabId);
  clearTimeout(renderTimers.get(tabId));
  renderTimers.delete(tabId);
  state.dialogs.delete(tabId);
  for (const listener of [...sessionForgottenListeners]) {
    try {
      listener(tabId, terminal);
    } catch (error) {
      console.warn('[davblu] onSessionForgotten listener failed', error);
    }
  }
}

/** Called when a tab is closed for good. */
export function forgetTab(tabId: number): void {
  forgetSession(tabId);
  dialogWaiters.delete(tabId);
  fileChooserWaiters.delete(tabId);
  lastNetworkActivity.delete(tabId);
}

// ============================================================================
// Attach / detach / send
// ============================================================================

/** chrome.debugger reports protocol errors as a JSON string; unwrap it into readable text. */
function toCdpError(error: unknown, method: string): Error {
  let message = errorMessage(error);
  try {
    const parsed = JSON.parse(message) as { message?: string };
    if (parsed?.message) message = parsed.message;
  } catch {
    // Not JSON: already plain text.
  }
  return new Error(`${method}: ${message}`);
}

export async function ensureAttached(tabId: number): Promise<void> {
  if (attachedTabs.has(tabId)) return;
  const pending = attaching.get(tabId);
  if (pending) return pending;
  const attempt = attach(tabId).finally(() => attaching.delete(tabId));
  attaching.set(tabId, attempt);
  return attempt;
}

async function attach(tabId: number): Promise<void> {
  await wakeDiscardedTab(tabId);
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL);
  } catch (error) {
    const message = errorMessage(error);
    // After a service worker restart our previous session may still be alive and usable.
    const reusable =
      /already attached/i.test(message) &&
      (await withTimeout(
        chrome.debugger.sendCommand({ tabId }, 'Page.enable'),
        2_000,
        'probe timed out',
      ).then(
        () => true,
        () => false,
      ));
    if (!reusable) throw new Error(`Cannot control tab ${tabId}: ${message}`);
  }
  attachedTabs.add(tabId);
  await enableDomains(tabId);
}

async function enableDomains(tabId: number, sessionId?: string): Promise<void> {
  const enable = (method: string, params?: Record<string, unknown>) =>
    // A page blocked by a dialog or a busy main thread must not block attaching.
    withTimeout(rawSend(tabId, method, params, sessionId), 4_000, 'timed out').catch(() => undefined);
  const tasks = [
    enable('Page.enable'),
    enable('Runtime.enable'),
    enable('Network.enable', { maxPostDataSize: 65_536 }),
    enable('DOM.enable'),
    // Gives us child sessions for cross-origin (out-of-process) iframes. Chrome 125+.
    enable('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe', exclude: false }],
    }),
  ];
  if (!sessionId) {
    // Lets background tabs process input and render as if focused, without stealing real focus.
    tasks.push(enable('Emulation.setFocusEmulationEnabled', { enabled: true }));
  }
  await Promise.all(tasks);
}

async function wakeDiscardedTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.discarded) return;
  await chrome.tabs.reload(tabId);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await sleep(150);
    const current = await chrome.tabs.get(tabId);
    if (!current.discarded && current.status === 'complete') return;
  }
}

export async function detach(tabId: number): Promise<void> {
  await attaching.get(tabId)?.catch(() => undefined);
  const wasAttached = attachedTabs.has(tabId);
  forgetSession(tabId);
  if (wasAttached) await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

function rawSend(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
): Promise<object | undefined> {
  return chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params ?? {});
}

/** Sends a CDP command directly without auto-attaching or reattaching on error. */
export async function sendRaw<T = any>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
  timeoutMs = DEFAULT_SEND_TIMEOUT_MS,
): Promise<T> {
  try {
    return (await withTimeout(
      rawSend(tabId, method, params, sessionId),
      timeoutMs,
      `timed out after ${timeoutMs}ms`,
    )) as T;
  } catch (error) {
    throw toCdpError(error, method);
  }
}

export interface SendOptions {
  /** Child session of an out-of-process iframe. */
  sessionId?: string;
  timeoutMs?: number;
}

export async function send<T = any>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  options: SendOptions = {},
): Promise<T> {
  await ensureAttached(tabId);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const attempt = () =>
    withTimeout(
      rawSend(tabId, method, params, options.sessionId),
      timeoutMs,
      `timed out after ${timeoutMs}ms`,
    );
  try {
    return (await attempt()) as T;
  } catch (error) {
    // The session vanished before the command was accepted, so retrying cannot run it twice.
    if (/debugger is not attached/i.test(errorMessage(error)) && !options.sessionId) {
      forgetSession(tabId, false);
      await ensureAttached(tabId);
      try {
        return (await attempt()) as T;
      } catch (retryError) {
        throw toCdpError(retryError, method);
      }
    }
    throw toCdpError(error, method);
  }
}

/**
 * Like send(), but returns early when the command opens a JavaScript dialog: the page is blocked
 * then, and the command would only complete after someone answers the dialog.
 */
export async function sendUntilDialog<T = any>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  options?: SendOptions,
): Promise<{ result?: T; dialog?: DialogInfo }> {
  await ensureAttached(tabId);
  const open = state.dialogs.get(tabId);
  if (open) return { dialog: open };
  const command = send<T>(tabId, method, params, options).then((result) => ({ result }));
  return raceDialog(tabId, command);
}

async function raceDialog<T extends object>(
  tabId: number,
  work: Promise<T>,
): Promise<T | { dialog: DialogInfo }> {
  work.catch(() => undefined); // May settle after the dialog won the race.
  const waiters = getOrCreate(dialogWaiters, tabId, () => new Set());
  let waiter!: (dialog: DialogInfo) => void;
  const dialogOpened = new Promise<{ dialog: DialogInfo }>((resolve) => {
    waiter = (dialog) => resolve({ dialog });
    waiters.add(waiter);
  });
  try {
    return await Promise.race([work, dialogOpened]);
  } finally {
    waiters.delete(waiter);
  }
}

const RENDER_IDLE_MS = 5_000;

/**
 * Keeps a hidden tab producing frames for a few seconds, without activating it.
 *
 * Background tabs, and windows covered by others, stop submitting frames to the compositor. Then
 * screenshots hang, wheel events do nothing, and clicks in cross-origin iframes miss because
 * hit-testing uses stale positions. A minimal screencast makes the browser render the tab anyway.
 */
export async function keepRendering(tabId: number): Promise<void> {
  const running = renderTimers.has(tabId);
  clearTimeout(renderTimers.get(tabId));
  renderTimers.set(
    tabId,
    setTimeout(() => {
      renderTimers.delete(tabId);
      if (attachedTabs.has(tabId)) rawSend(tabId, 'Page.stopScreencast').catch(() => undefined);
    }, RENDER_IDLE_MS),
  );
  if (running) return;
  // No maxWidth/maxHeight: scaled down, a wide and short capture area rounds to zero height, and
  // the browser then stops producing frames altogether.
  const options = { format: 'jpeg', quality: 1 };
  await send(tabId, 'Page.startScreencast', options, { timeoutMs: 3_000 }).catch(() => undefined);
}

/**
 * Page.captureScreenshot that also works promptly in hidden tabs. There a capture can wait for
 * seconds, or forever, for a frame nobody triggers; requesting another one gets it going.
 */
export async function captureScreenshot(
  tabId: number,
  params: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<string> {
  await keepRendering(tabId);
  const plain = { format: 'jpeg', quality: 1, fromSurface: true };
  // A capture that resizes the page must not overlap others: they restore each other's viewport.
  // Get frames going first, and nudge only when it is really stuck.
  const resizes = params.captureBeyondViewport === true;
  if (resizes) await captureScreenshot(tabId, plain, 3_000).catch(() => undefined);
  const capture = send<{ data: string }>(tabId, 'Page.captureScreenshot', params, { timeoutMs });
  const nudges = new Set<Promise<unknown>>();
  const nudge = setInterval(() => {
    const pending = rawSend(tabId, 'Page.captureScreenshot', plain).catch(() => undefined);
    nudges.add(pending);
    void pending.finally(() => nudges.delete(pending));
  }, resizes ? 2_000 : 200);
  try {
    return (await capture).data;
  } finally {
    clearInterval(nudge);
    await Promise.race([Promise.all(nudges), sleep(1_000)]);
  }
}

/**
 * Waits until the browser has received a frame with the current layout. Call after scrolling.
 *
 * On pages with out-of-process iframes the browser picks the process that gets an input event by
 * the last frame it has seen, so right after a scroll events can end up in the wrong document.
 * Capturing is the one command that guarantees a new frame; the image itself is discarded.
 */
export async function settleHitTesting(tabId: number): Promise<void> {
  if (!frameSessions.get(tabId)?.size) return;
  const options = { format: 'jpeg', quality: 1, fromSurface: true };
  await captureScreenshot(tabId, options, 3_000).catch(() => undefined);
}

// ============================================================================
// Debugger events
// ============================================================================

/** Registers debugger listeners. Must run synchronously at service worker startup. */
export function initCdpListeners(onTabDetached?: (tabId: number) => void): void {
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId === undefined) return;
    forgetSession(source.tabId);
    onTabDetached?.(source.tabId);
    notifyContent(source.tabId, { type: 'CURSOR_HIDE' });
  });
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.tabId === undefined) return;
    try {
      handleEvent(source.tabId, source.sessionId, method, (params ?? {}) as any);
    } catch (error) {
      console.warn(`[davblu] failed to process ${method}`, error);
    }
  });
}

function handleEvent(tabId: number, sessionId: string | undefined, method: string, p: any): void {
  switch (method) {
    case 'Runtime.consoleAPICalled':
      onConsole(tabId, p);
      break;
    case 'Runtime.exceptionThrown':
      onException(tabId, p);
      break;
    case 'Runtime.bindingCalled':
      for (const listener of [...runtimeBindingListeners]) listener(tabId, sessionId, p);
      break;
    case 'Runtime.executionContextCreated': {
      const aux = p.context?.auxData;
      if (aux?.isDefault && aux.frameId) {
        getOrCreate(mainContexts, tabId, () => new Map()).set(aux.frameId, {
          contextId: p.context.id,
          sessionId,
        });
      }
      for (const listener of [...contextCreatedListeners]) listener(tabId, sessionId, p);
      break;
    }
    case 'Runtime.executionContextDestroyed':
      dropContexts(tabId, (c) => c.sessionId === sessionId && c.contextId === p.executionContextId);
      for (const listener of [...contextDestroyedListeners]) listener(tabId, sessionId, p.executionContextId);
      break;
    case 'Runtime.executionContextsCleared':
      dropContexts(tabId, (c) => c.sessionId === sessionId);
      for (const listener of [...contextsClearedListeners]) listener(tabId, sessionId);
      break;
    case 'Fetch.requestPaused':
      for (const listener of [...fetchPausedListeners]) listener(tabId, sessionId, p);
      break;

    case 'Target.attachedToTarget':
      if (p.targetInfo?.type === 'iframe') onChildFrame(tabId, p.targetInfo.targetId, p.sessionId);
      break;
    case 'Target.detachedFromTarget': {
      const sessions = frameSessions.get(tabId);
      for (const [frameId, id] of sessions ?? []) if (id === p.sessionId) sessions!.delete(frameId);
      dropContexts(tabId, (c) => c.sessionId === p.sessionId);
      if (typeof p.sessionId === 'string') {
        for (const listener of [...childFrameDetachedListeners]) listener(tabId, p.sessionId);
      }
      break;
    }

    case 'Network.requestWillBeSent':
      onRequest(tabId, sessionId, p);
      break;
    case 'Network.responseReceived':
      updateRequest(tabId, p.requestId, (entry) => {
        applyResponse(entry, p.response);
        entry.resourceType = p.type ?? entry.resourceType;
      });
      break;
    case 'Network.loadingFinished':
      updateRequest(tabId, p.requestId, (entry) => {
        entry.encodedDataLength = p.encodedDataLength;
        finishRequest(entry, p.timestamp);
      });
      break;
    case 'Network.loadingFailed':
      updateRequest(tabId, p.requestId, (entry) => {
        entry.failed = true;
        entry.errorText = p.blockedReason ? `${p.errorText} (${p.blockedReason})` : p.errorText;
        finishRequest(entry, p.timestamp);
      });
      break;

    case 'Page.javascriptDialogOpening':
      onDialogOpening(tabId, p);
      break;
    case 'Page.javascriptDialogClosed':
      state.dialogs.delete(tabId);
      break;
    case 'Page.fileChooserOpened': {
      const event: FileChooserEvent = {
        backendNodeId: p.backendNodeId,
        frameId: p.frameId,
        mode: p.mode,
        sessionId,
      };
      for (const notify of [...(fileChooserWaiters.get(tabId) ?? [])]) notify(event);
      break;
    }
    case 'Page.screencastFrame':
      // Unacknowledged frames stop the stream. Nobody looks at them, so a few per second will do.
      setTimeout(() => {
        rawSend(tabId, 'Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined);
      }, 200);
      break;
    case 'Input.dragIntercepted':
      interceptedDrags.set(tabId, p.data);
      break;
  }
}

function dropContexts(tabId: number, matches: (context: FrameContext) => boolean): void {
  const contexts = mainContexts.get(tabId);
  for (const [frameId, context] of contexts ?? []) if (matches(context)) contexts!.delete(frameId);
}

function onChildFrame(tabId: number, frameId: string, sessionId: string): void {
  getOrCreate(frameSessions, tabId, () => new Map()).set(frameId, sessionId);
  const setups = getOrCreate(childSetups, tabId, () => new Set());
  const setup = enableDomains(tabId, sessionId).finally(() => setups.delete(setup));
  setups.add(setup);
  for (const listener of [...childFrameListeners]) {
    try {
      listener(tabId, frameId, sessionId);
    } catch (error) {
      console.warn('[davblu] onChildFrameAttached listener failed', error);
    }
  }
}

function onDialogOpening(tabId: number, p: any): void {
  const dialog: DialogInfo = {
    open: true,
    type: p.type,
    message: p.message,
    defaultPrompt: p.defaultPrompt,
    url: p.url,
    openedAt: Date.now(),
  };
  state.dialogs.set(tabId, dialog);
  const notify = () => {
    for (const waiter of [...(dialogWaiters.get(tabId) ?? [])]) waiter(dialog);
  };
  const auto = state.autoDialogAction.get(tabId) ?? 'none';
  if (auto === 'none') {
    notify();
    return;
  }
  rawSend(tabId, 'Page.handleJavaScriptDialog', {
    accept: auto === 'accept',
    ...(p.defaultPrompt ? { promptText: p.defaultPrompt } : {}),
  }).then(
    () => state.dialogs.delete(tabId),
    () => {
      if (state.dialogs.get(tabId) === dialog) notify();
    },
  );
}

/** Arms a one-shot waiter. Call before triggering the chooser. */
export function waitForFileChooser(tabId: number, timeoutMs: number): Promise<FileChooserEvent> {
  const waiters = getOrCreate(fileChooserWaiters, tabId, () => new Set());
  let waiter!: (event: FileChooserEvent) => void;
  const opened = new Promise<FileChooserEvent>((resolve) => {
    waiter = resolve;
    waiters.add(waiter);
  });
  const result = withTimeout(opened, timeoutMs, `No file chooser opened within ${timeoutMs}ms`).finally(
    () => waiters.delete(waiter),
  );
  result.catch(() => undefined); // The trigger may fail before anyone awaits this.
  return result;
}

/** Returns and clears the drag payload captured while Input.setInterceptDrags is on. */
export function takeInterceptedDrag(tabId: number): unknown {
  const data = interceptedDrags.get(tabId);
  interceptedDrags.delete(tabId);
  return data;
}

// --- Console ----------------------------------------------------------------

const CONSOLE_LEVELS: Record<string, ConsoleEntry['level']> = {
  info: 'info',
  warning: 'warn',
  error: 'error',
  assert: 'error',
  debug: 'debug',
};

function formatRemoteObject(object: any): string {
  if (!object) return '';
  if (object.type === 'string') return object.value ?? '';
  if ('value' in object && object.value !== undefined) {
    return typeof object.value === 'object' ? JSON.stringify(object.value) : String(object.value);
  }
  if (object.unserializableValue) return object.unserializableValue;
  if (object.preview?.properties && object.subtype !== 'error') {
    const isArray = object.subtype === 'array';
    const body = object.preview.properties
      .map((prop: any) => {
        const value = prop.type === 'string' ? JSON.stringify(prop.value) : (prop.value ?? prop.type);
        return isArray ? value : `${prop.name}: ${value}`;
      })
      .concat(object.preview.overflow ? ['...'] : [])
      .join(', ');
    return isArray ? `[${body}]` : `{${body}}`;
  }
  return object.description ?? object.type ?? '';
}

function formatStack(stack: any): string | undefined {
  if (!stack?.callFrames?.length) return undefined;
  return stack.callFrames
    .map(
      (f: any) =>
        `    at ${f.functionName || '<anonymous>'} (${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1})`,
    )
    .join('\n');
}

function onConsole(tabId: number, p: any): void {
  const frame = p.stackTrace?.callFrames?.[0];
  pushConsoleEntry(tabId, {
    timestamp: Math.round(p.timestamp ?? Date.now()),
    level: CONSOLE_LEVELS[p.type] ?? 'log',
    text: (p.args ?? []).map(formatRemoteObject).join(' '),
    url: frame?.url || undefined,
    lineNumber: frame ? frame.lineNumber + 1 : undefined,
    columnNumber: frame ? frame.columnNumber + 1 : undefined,
    stackTrace: p.type === 'error' || p.type === 'trace' ? formatStack(p.stackTrace) : undefined,
  });
}

export function formatException(details: any): string {
  return details?.exception?.description ?? (formatRemoteObject(details?.exception) || details?.text) ?? 'Error';
}

function onException(tabId: number, p: any): void {
  const details = p.exceptionDetails ?? {};
  pushConsoleEntry(tabId, {
    timestamp: Math.round(p.timestamp ?? Date.now()),
    level: 'exception',
    text: formatException(details),
    url: details.url || undefined,
    lineNumber: details.lineNumber !== undefined ? details.lineNumber + 1 : undefined,
    columnNumber: details.columnNumber !== undefined ? details.columnNumber + 1 : undefined,
    stackTrace: formatStack(details.stackTrace) ?? details.exception?.description,
  });
}

// --- Network ----------------------------------------------------------------

function applyResponse(entry: NetworkEntry, response: any): void {
  entry.status = response?.status;
  entry.statusText = response?.statusText;
  entry.mimeType = response?.mimeType;
  entry.responseHeaders = response?.headers;
}

function finishRequest(entry: NetworkEntry, timestamp: number): void {
  entry.finished = true;
  const startedAt = networkMeta.get(entry)?.startedAt;
  if (startedAt !== undefined) entry.durationMs = Math.round((timestamp - startedAt) * 1000);
}

function onRequest(tabId: number, sessionId: string | undefined, p: any): void {
  lastNetworkActivity.set(tabId, Date.now());
  const entries = state.networkRequests.get(tabId);
  const previous = entries?.get(p.requestId);
  if (previous && p.redirectResponse) {
    // A redirect reuses the request id: keep the previous hop under its own key.
    applyResponse(previous, p.redirectResponse);
    finishRequest(previous, p.timestamp);
    entries!.delete(p.requestId);
    let hop = 1;
    while (entries!.has(`${p.requestId}:redirect-${hop}`)) hop++;
    previous.requestId = `${p.requestId}:redirect-${hop}`;
    putNetworkEntry(tabId, previous);
  }
  const entry: NetworkEntry = {
    requestId: p.requestId,
    timestamp: Math.round((p.wallTime ?? Date.now() / 1000) * 1000),
    url: p.request.url + (p.request.urlFragment ?? ''),
    method: p.request.method,
    resourceType: p.type,
    requestHeaders: p.request.headers,
    postData: p.request.postData,
    finished: false,
  };
  networkMeta.set(entry, { startedAt: p.timestamp, sessionId });
  putNetworkEntry(tabId, entry);
  for (const listener of [...networkRequestListeners]) listener(tabId, entry.url, entry.resourceType);
}

function updateRequest(tabId: number, requestId: string, update: (entry: NetworkEntry) => void): void {
  lastNetworkActivity.set(tabId, Date.now());
  const entry = state.networkRequests.get(tabId)?.get(requestId);
  if (entry) update(entry);
}

export function sessionOfRequest(tabId: number, requestId: string): string | undefined {
  const entry = state.networkRequests.get(tabId)?.get(requestId);
  return entry && networkMeta.get(entry)?.sessionId;
}

const STREAMING_TYPES = new Set(['WebSocket', 'EventSource', 'Media', 'Ping']);

/** Idle = nothing in flight for 500ms, or only a couple of long polls and 2s of silence. */
export function isNetworkIdle(tabId: number, since: number): boolean {
  let inflight = 0;
  for (const entry of state.networkRequests.get(tabId)?.values() ?? []) {
    if (!entry.finished && !STREAMING_TYPES.has(entry.resourceType ?? '')) inflight++;
  }
  const quietMs = Date.now() - Math.max(since, lastNetworkActivity.get(tabId) ?? 0);
  return (inflight === 0 && quietMs >= 500) || (inflight <= 2 && quietMs >= 2_000);
}

// ============================================================================
// Frames
// ============================================================================

export async function getFrames(tabId: number): Promise<FrameInfo[]> {
  await ensureAttached(tabId);
  assertNoDialog(tabId);
  await Promise.all(childSetups.get(tabId) ?? []);
  const frames = new Map<string, FrameInfo>();
  const visit = (node: any) => {
    if (!node?.frame) return;
    const { id, parentId, name, url, urlFragment, securityOrigin } = node.frame;
    frames.set(id, {
      frameId: id,
      parentFrameId: parentId ?? frames.get(id)?.parentFrameId,
      name: name || undefined,
      url: url + (urlFragment ?? ''),
      securityOrigin,
    });
    for (const child of node.childFrames ?? []) visit(child);
  };
  visit((await send(tabId, 'Page.getFrameTree')).frameTree);
  for (const sessionId of [...(frameSessions.get(tabId)?.values() ?? [])]) {
    const tree = await send(tabId, 'Page.getFrameTree', {}, { sessionId, timeoutMs: 5_000 }).catch(() => null);
    visit(tree?.frameTree);
  }
  return [...frames.values()];
}

/** Session owning a frame: the nearest ancestor-or-self with its own session, else the tab session. */
function sessionOfFrame(tabId: number, frames: FrameInfo[], frameId: string): { sessionId?: string; rootId: string } {
  const sessions = frameSessions.get(tabId);
  const byId = new Map(frames.map((frame) => [frame.frameId, frame]));
  let current = byId.get(frameId);
  while (current) {
    const sessionId = sessions?.get(current.frameId);
    if (sessionId) return { sessionId, rootId: current.frameId };
    if (!current.parentFrameId) break;
    current = byId.get(current.parentFrameId);
  }
  return { rootId: current?.frameId ?? frameId };
}

const serializeArgument = (arg: unknown): string =>
  typeof arg === 'function' ? `(${arg.toString()})` : (JSON.stringify(arg) ?? 'undefined');

export interface ResolvedFrame {
  frameId: string;
  sessionId?: string;
  isMain: boolean;
  frames: FrameInfo[];
}

export async function resolveFrame(tabId: number, frameId: string): Promise<ResolvedFrame> {
  const frames = await getFrames(tabId);
  const frame = frames.find((candidate) => candidate.frameId === frameId);
  if (!frame) {
    throw new Error(`Frame ${frameId} not found in tab ${tabId}. Use list_frames to get current frame ids.`);
  }
  return {
    frameId,
    sessionId: sessionOfFrame(tabId, frames, frameId).sessionId,
    isMain: !frame.parentFrameId,
    frames,
  };
}

/** Returns the frame only if it is a child frame; undefined means "use the top document". */
export async function resolveChildFrame(tabId: number, frameId?: string): Promise<ResolvedFrame | undefined> {
  if (!frameId) return undefined;
  const frame = await resolveFrame(tabId, frameId);
  return frame.isMain ? undefined : frame;
}

/** Offset of a frame's viewport inside the tab viewport, across process boundaries. */
export async function getFrameOffset(tabId: number, frame: ResolvedFrame): Promise<{ x: number; y: number }> {
  let x = 0;
  let y = 0;
  let current = frame.frames.find((candidate) => candidate.frameId === frame.frameId);
  while (current?.parentFrameId) {
    const parent = sessionOfFrame(tabId, frame.frames, current.parentFrameId);
    const options = { sessionId: parent.sessionId };
    const { backendNodeId } = await send(tabId, 'DOM.getFrameOwner', { frameId: current.frameId }, options);
    const { model } = await send(tabId, 'DOM.getBoxModel', { backendNodeId }, options);
    x += model.content[0];
    y += model.content[1];
    // The box is already relative to the root frame of the parent's session.
    current = frame.frames.find((candidate) => candidate.frameId === parent.rootId);
  }
  return { x, y };
}

/**
 * Continues a reveal that stopped at a frame boundary scripts cannot cross: brings the revealed
 * area on screen in every remaining parent document. Returns whether it is visible in all of them.
 */
export async function revealInParentFrames(
  tabId: number,
  frame: ResolvedFrame,
  revealed: Revealed,
): Promise<boolean> {
  const find = (frameId?: string) => frame.frames.find((candidate) => candidate.frameId === frameId);
  let current = find(frame.frameId);
  let { rect, reachable, framesClimbed } = revealed;
  for (;;) {
    for (; framesClimbed > 0; framesClimbed--) current = find(current?.parentFrameId);
    if (!current?.parentFrameId) return reachable;
    const { sessionId } = sessionOfFrame(tabId, frame.frames, current.parentFrameId);
    const options = { sessionId };
    const { backendNodeId } = await send(tabId, 'DOM.getFrameOwner', { frameId: current.frameId }, options);
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId }, options);
    const { result, exceptionDetails } = await send(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId: object.objectId,
        functionDeclaration: `function (rect) { return (${createPageScroller.toString()})().reveal(this, rect); }`,
        arguments: [{ value: rect }],
        returnByValue: true,
      },
      options,
    );
    if (exceptionDetails) throw new Error(formatException(exceptionDetails));
    const parent = result.value as Revealed;
    rect = parent.rect;
    reachable = parent.reachable && reachable;
    framesClimbed = parent.framesClimbed + 1;
  }
}

export async function getMainWorldContext(tabId: number, frame: ResolvedFrame): Promise<number> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const context = mainContexts.get(tabId)?.get(frame.frameId);
    if (context) return context.contextId;
    if (Date.now() > deadline) throw new Error(`Frame ${frame.frameId} has no script context`);
    await sleep(50);
  }
}

/** Runs a self-contained function (function arguments must be self-contained too) inside the isolated "davblu" world of a child frame. */
export async function callInFrame<T = any>(
  tabId: number,
  frame: ResolvedFrame,
  fn: (...args: any[]) => unknown,
  ...args: unknown[]
): Promise<T> {
  const { executionContextId } = await send(
    tabId,
    'Page.createIsolatedWorld',
    { frameId: frame.frameId, worldName: ISOLATED_WORLD, grantUniveralAccess: false },
    { sessionId: frame.sessionId },
  );
  const expression = `(${fn.toString()})(${args.map(serializeArgument).join(',')})`;
  const { result, dialog } = await sendUntilDialog(
    tabId,
    'Runtime.evaluate',
    { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true },
    { sessionId: frame.sessionId },
  );
  if (dialog) throw dialogError(dialog);
  if (result.exceptionDetails) throw new Error(formatException(result.exceptionDetails));
  const value = result.result?.value;
  if (value && typeof value === 'object' && typeof value.error === 'string') throw new Error(value.error);
  return value as T;
}

/** An open dialog suspends the page: anything that needs its main thread would hang. */
export function assertNoDialog(tabId: number): void {
  const dialog = state.dialogs.get(tabId);
  if (dialog) throw dialogError(dialog);
}

export function dialogError(dialog: DialogInfo): Error {
  return new Error(
    `A JavaScript ${dialog.type ?? ''} dialog is blocking the page: "${dialog.message ?? ''}". Use handle_dialog to accept or dismiss it first.`,
  );
}

// ============================================================================
// Content script messaging
// ============================================================================

const PING_TIMEOUT_MS = 1_500;
const CONTENT_TIMEOUT_MS = 20_000;
const injecting = new Map<number, Promise<boolean>>();

function rawContentMessage(tabId: number, message: ContentMessage, timeoutMs: number): Promise<any> {
  return withTimeout(
    chrome.tabs.sendMessage(tabId, message, { frameId: 0 }),
    timeoutMs,
    `Content script did not answer ${message.type} within ${timeoutMs}ms`,
  );
}

async function ping(tabId: number): Promise<boolean> {
  try {
    return Boolean(await rawContentMessage(tabId, { type: 'PING' }, PING_TIMEOUT_MS));
  } catch {
    return false;
  }
}

function isInjectableUrl(url: string | undefined): boolean {
  return (
    !!url &&
    /^(https?|file):\/\//i.test(url) &&
    !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)
  );
}

export async function ensureContentScript(tabId: number): Promise<boolean> {
  if (state.dialogs.has(tabId)) return false;
  if (await ping(tabId)) return true;
  const pending = injecting.get(tabId);
  if (pending) return pending;
  const attempt = injectContentScript(tabId)
    .catch(() => false)
    .finally(() => injecting.delete(tabId));
  injecting.set(tabId, attempt);
  return attempt;
}

async function injectContentScript(tabId: number): Promise<boolean> {
  let tab = await chrome.tabs.get(tabId);
  // While loading, the manifest content script is about to arrive on its own: avoid a second copy.
  const deadline = Date.now() + 5_000;
  while (tab.status === 'loading' && Date.now() < deadline) {
    await sleep(150);
    if (await ping(tabId)) return true;
    tab = await chrome.tabs.get(tabId);
  }
  if (!isInjectableUrl(tab.url)) return false;
  await withTimeout(
    chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }),
    8_000,
    'Content script injection timed out',
  );
  return ping(tabId);
}

/** Sends a message to the top-frame content script; null when the page cannot host one. */
export async function sendToContent<T = any>(tabId: number, msg: ContentMessage): Promise<T | null> {
  try {
    if (!(await ensureContentScript(tabId))) return null;
    const outcome = await raceDialog(
      tabId,
      rawContentMessage(tabId, msg, CONTENT_TIMEOUT_MS).then((response) => ({ response })),
    );
    return 'response' in outcome ? ((outcome.response ?? null) as T | null) : null;
  } catch (error) {
    console.debug(`[davblu] ${msg.type} failed on tab ${tabId}: ${errorMessage(error)}`);
    return null;
  }
}

/** Delivers to an already running content script only, never injecting. For HUD broadcasts. */
export function notifyContent(tabId: number, msg: ContentMessage): void {
  chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(() => undefined);
}

const SCROLL_HOLD_TIMEOUT_MS = 1_000;

/**
 * Runs work during which the page may shift although the user cannot scroll it: the browser follows
 * the caret and scripts call scrollIntoView(). Afterwards the page returns to where it was.
 */
export async function withScrollHeld<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const id = crypto.randomUUID();
  // Best effort: a page without a content script must not delay the command.
  const tell = (type: 'SCROLL_HOLD' | 'SCROLL_RELEASE') =>
    withTimeout(sendToContent(tabId, { type, id }), SCROLL_HOLD_TIMEOUT_MS, 'timed out').catch(() => undefined);
  await tell('SCROLL_HOLD');
  try {
    return await work();
  } finally {
    // Behind a dialog the page cannot answer; it handles the message once the dialog closes.
    if (state.dialogs.has(tabId)) notifyContent(tabId, { type: 'SCROLL_RELEASE', id });
    else await tell('SCROLL_RELEASE');
  }
}

/** Sends a DOM_* request that must succeed; turns every failure into a readable error. */
export async function requestContent<T = any>(tabId: number, msg: ContentMessage): Promise<T> {
  const response = await sendToContent<any>(tabId, msg);
  if (response === null) {
    assertNoDialog(tabId);
    const tab = await chrome.tabs.get(tabId);
    throw new Error(
      isInjectableUrl(tab.url)
        ? `Page in tab ${tabId} did not answer ${msg.type} (it may be loading or unresponsive)`
        : `Page "${tab.url || 'unknown'}" does not allow extension scripts`,
    );
  }
  if (response.error || response.ok === false || response.found === false) {
    throw new Error(String(response.error ?? `${msg.type} failed`));
  }
  return response as T;
}
