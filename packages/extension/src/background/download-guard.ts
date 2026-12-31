import {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DOWNLOAD_CHUNK_BYTES,
  DOWNLOAD_GUARD_IDLE_MS,
  DOWNLOAD_GUARD_SHARED_TAB_MS,
  MAX_DOWNLOAD_BYTES,
  MAX_IN_PAGE_CAPTURE_BYTES,
} from '@davblu/chrome-shared';
import type { DownloadInfo } from '@davblu/chrome-shared';
import * as cdp from './cdp.js';
import { errorMessage } from './cdp.js';
import {
  attributeDownloadToGuard,
  base64ToBytes,
  extractMimeType,
  getHeaderValue,
  inferDownloadFilename,
  isAttachmentDisposition,
  isDownloadResponse,
  isReplayableDownloadUrl,
  type GuardAttributionCandidate,
  type HeaderMap,
  type UnguardedTabSnapshot,
} from './download-utils.js';
import { nextSilentDownloadId, putDownload, state } from './state.js';

// ============================================================================
// Constants & Types
// ============================================================================

const BINDING_NAME = '__davbluReportDownload';
const SINGLE_SHOT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_PASSIVE_CAPTURES_PER_ACTION = 20;
const MAX_RECENT_URLS_PER_TAB = 64;
const MAX_SUPPRESSED_IDS = 200;
const CLOSED_POPUP_GRACE_MS = 5_000;
/** Watching a tab extends its guard only after this much of the window was used up. */
const GUARD_EXTENSION_STEP_MS = 60_000;
/** How long a request made by a guarded tab proves that a matching native download belongs to it. */
const OBSERVED_REQUEST_TTL_MS = 30_000;
const PAUSED_ERROR_MESSAGE = 'Agent paused by user via STOP button in browser';

interface KnownTab {
  tabId: number;
  url?: string;
  active: boolean;
}

export interface ExplicitDownloadWaiter {
  id: string;
  tabId?: number;
  transferId?: string;
  filenamePattern?: string;
  preferredFilename?: string;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (info: DownloadInfo) => void;
  reject: (error: Error) => void;
}

interface GuardEntry {
  tabId: number;
  parentTabId?: number;
  incognito: boolean;
  armedUntil: number;
  /** Start of the last agent action that may trigger a download. Merely reading the page does not count. */
  lastActionAt: number;
  /** A person used this tab since the last agent action. */
  usedByPerson: boolean;
  inFlightTransfers: number;
  activeControllers: Set<AbortController>;
  passiveCaptureCount: number;
  explicitWaiters: ExplicitDownloadWaiter[];
  nonce: string;
  claimKey: string;
  scriptIds: Map<string, string>; // sessionKey -> Page.ScriptIdentifier
  scriptArmedUntil: Map<string, number>;
  controllers: Map<string, string>; // `${sessionKey}:${contextId}` -> objectId
  fetchSessions: Set<string>; // 'main' | sessionId
  recentUrls: Set<string>;
  observedRequests: Map<string, number>; // URL requested by this tab -> time
  url?: string;
  pendingUrl?: string;
  childTabIds: Set<number>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface ClosedGuardedPopup {
  tabId: number;
  parentTabId?: number;
  incognito: boolean;
  url?: string;
  pendingUrl?: string;
  recentUrls: Set<string>;
  observedRequests: Map<string, number>;
  expiresAt: number;
}

interface PendingAgentTabCreation {
  url?: string;
  expiresAt: number;
}

interface BridgeUploadResult {
  savedPath: string;
  filename: string;
  fileSize: number;
  captureId?: string;
}

interface SilentDownloadMeta {
  tabId?: number;
  parentTabId?: number;
  claimed: boolean;
}

export interface WaiterReservation {
  promise: Promise<DownloadInfo>;
  cancel: (reason?: Error) => void;
}

// ============================================================================
// Module state
// ============================================================================

const guards = new Map<number, GuardEntry>();
const recentlyClosedPopups = new Map<number, ClosedGuardedPopup>();
const globalWaiters: ExplicitDownloadWaiter[] = [];
const knownTabs = new Map<number, KnownTab>();
const suppressedDownloadIds = new Set<number>();
const activeSilentDownloads = new Map<number, AbortController>();
const silentDownloadMeta = new Map<number, SilentDownloadMeta>();
const silentDownloadListeners = new Set<() => void>();
const pendingAgentTabCreations: PendingAgentTabCreation[] = [];

let guardGeneration = 0;
let initialized = false;
let knownTabsSeeded = false;
let seedingKnownTabs: Promise<void> | undefined;
let cdpUnsubscribers: Array<() => void> = [];
/** Tells input dispatched by a running agent command apart from a person's. */
let isAgentBusy: (tabId: number) => boolean = () => false;

function assertNotPaused(): void {
  if (state.paused) throw new Error(PAUSED_ERROR_MESSAGE);
}

function sessionKeyOf(sessionId?: string): string {
  return sessionId ?? 'main';
}

function randomHex(bytes = 16): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function notifySilentDownloadListeners(): void {
  for (const listener of [...silentDownloadListeners]) {
    try {
      listener();
    } catch {
      // Ignore listener failure
    }
  }
}

export function onSilentDownloadEvent(listener: () => void): () => void {
  silentDownloadListeners.add(listener);
  return () => silentDownloadListeners.delete(listener);
}

export function isSuppressedDownloadId(id: number): boolean {
  return suppressedDownloadIds.has(id);
}

function addSuppressedDownloadId(id: number): void {
  suppressedDownloadIds.add(id);
  if (suppressedDownloadIds.size > MAX_SUPPRESSED_IDS) {
    const oldest = suppressedDownloadIds.values().next().value;
    if (oldest !== undefined) suppressedDownloadIds.delete(oldest);
  }
}

function recordRecentUrl(guard: GuardEntry, url?: string): void {
  if (!url) return;
  guard.recentUrls.delete(url);
  guard.recentUrls.add(url);
  if (guard.recentUrls.size > MAX_RECENT_URLS_PER_TAB) {
    const oldest = guard.recentUrls.values().next().value;
    if (oldest !== undefined) guard.recentUrls.delete(oldest);
  }
}

/** Records a URL that the guarded tab itself requested, as opposed to a page it merely shows. */
function recordObservedRequest(guard: GuardEntry, url?: string): void {
  if (!url) return;
  if (!/^blob:/i.test(url)) recordRecentUrl(guard, url);
  guard.observedRequests.delete(url);
  guard.observedRequests.set(url, Date.now());
  if (guard.observedRequests.size > MAX_RECENT_URLS_PER_TAB) {
    const oldest = guard.observedRequests.keys().next().value;
    if (oldest !== undefined) guard.observedRequests.delete(oldest);
  }
}

function freshObservedUrls(observedRequests: ReadonlyMap<string, number>, now: number): Set<string> {
  const fresh = new Set<string>();
  for (const [url, at] of observedRequests) if (now - at < OBSERVED_REQUEST_TTL_MS) fresh.add(url);
  return fresh;
}

function isHtmlMime(mime?: string): boolean {
  const normalized = extractMimeType(mime);
  return normalized === 'text/html' || normalized === 'application/xhtml+xml';
}

function matchesFilenamePattern(pattern: string | undefined, filename: string, url: string): boolean {
  if (!pattern) return true;
  let test: (text: string) => boolean;
  try {
    const regex = new RegExp(pattern, 'i');
    test = (text) => regex.test(text);
  } catch {
    const lower = pattern.toLowerCase();
    test = (text) => text.toLowerCase().includes(lower);
  }
  const base = filename.split(/[\\/]/).pop() ?? filename;
  return test(base) || test(url);
}

function sameOrigin(urlA?: string, urlB?: string): boolean {
  if (!urlA || !urlB) return false;
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    return a.origin !== 'null' && a.origin === b.origin;
  } catch {
    return false;
  }
}

function isBridgeEndpointUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80;
    const isLocalHost =
      parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    return isLocalHost && port === state.port;
  } catch {
    return false;
  }
}

function createDeadlineAbortController(deadline?: number): {
  controller: AbortController;
  clear: () => void;
} {
  const controller = new AbortController();
  if (deadline === undefined) {
    return { controller, clear: () => undefined };
  }
  const remaining = Math.max(1, deadline - Date.now());
  const timer = setTimeout(() => {
    controller.abort(new Error(`Download timed out after deadline`));
  }, remaining);
  return {
    controller,
    clear: () => clearTimeout(timer),
  };
}

function pruneClosedPopups(now: number): void {
  for (const [id, entry] of recentlyClosedPopups) {
    if (entry.expiresAt <= now) recentlyClosedPopups.delete(id);
  }
}

// ============================================================================
// Startup & Tab Tracking
// ============================================================================

async function seedKnownTabs(): Promise<void> {
  if (knownTabsSeeded) return;
  seedingKnownTabs ??= chrome.tabs
    .query({})
    .then((tabs) => {
      for (const tab of tabs) {
        if (tab.id === undefined) continue;
        knownTabs.set(tab.id, {
          tabId: tab.id,
          url: tab.url || tab.pendingUrl || undefined,
          active: tab.active === true,
        });
      }
      knownTabsSeeded = true;
    })
    .catch(() => undefined)
    .finally(() => {
      seedingKnownTabs = undefined;
    });
  await seedingKnownTabs;
}

/** Wires CDP listeners for the silent download engine. Call synchronously at SW startup. */
export function initDownloadGuard(isBusy: (tabId: number) => boolean = () => false): void {
  if (initialized) return;
  initialized = true;
  isAgentBusy = isBusy;
  cdpUnsubscribers = [
    cdp.onFetchRequestPaused((tabId, sessionId, params) => {
      void handleFetchRequestPaused(tabId, sessionId, params);
    }),
    cdp.onRuntimeBindingCalled((tabId, sessionId, params) => {
      void handleRuntimeBindingCalled(tabId, sessionId, params);
    }),
    cdp.onExecutionContextCreated((tabId, sessionId, params) => {
      void handleExecutionContextCreated(tabId, sessionId, params);
    }),
    cdp.onExecutionContextDestroyed((tabId, sessionId, contextId) => {
      const guard = guards.get(tabId);
      if (!guard) return;
      guard.controllers.delete(`${sessionKeyOf(sessionId)}:${contextId}`);
    }),
    // Navigation clears execution contexts only; session-level Fetch & scripts stay active until detach.
    cdp.onExecutionContextsCleared((tabId, sessionId) => {
      const guard = guards.get(tabId);
      if (!guard) return;
      const prefix = `${sessionKeyOf(sessionId)}:`;
      for (const key of [...guard.controllers.keys()]) {
        if (key.startsWith(prefix)) guard.controllers.delete(key);
      }
    }),
    cdp.onChildFrameAttached((tabId, _frameId, sessionId) => {
      const guard = guards.get(tabId);
      if (!guard || state.paused || Date.now() >= guard.armedUntil) return;
      const gen = guardGeneration;
      void armSession(guard, sessionId, gen).catch(() => undefined);
    }),
    cdp.onChildFrameDetached((tabId, sessionId) => {
      const guard = guards.get(tabId);
      if (!guard) return;
      const prefix = `${sessionId}:`;
      for (const key of [...guard.controllers.keys()]) {
        if (key.startsWith(prefix)) guard.controllers.delete(key);
      }
      guard.fetchSessions.delete(sessionId);
      guard.scriptIds.delete(sessionId);
      guard.scriptArmedUntil.delete(sessionId);
    }),
    // Only record document/navigation requests during an active guard window (never historical subresources).
    cdp.onNetworkRequest((tabId, url, resourceType) => {
      const guard = guards.get(tabId);
      if (!guard || guard.armedUntil <= Date.now()) return;
      if (!resourceType || resourceType === 'Document' || resourceType === 'Other') {
        recordObservedRequest(guard, url);
      }
    }),
    cdp.onSessionForgotten((tabId, terminal) => {
      onSessionForgotten(tabId, terminal);
    }),
  ];
  void seedKnownTabs();
}

export function onSessionForgotten(tabId: number, terminal = true): void {
  const guard = guards.get(tabId);
  if (!guard) return;
  guard.fetchSessions.clear();
  guard.scriptIds.clear();
  guard.scriptArmedUntil.clear();
  guard.controllers.clear();
  if (terminal) {
    void disarmTab(tabId, new Error('Debugger detached from tab'));
  }
}

export function onTabCreated(tab: chrome.tabs.Tab): void {
  if (tab.id === undefined) return;
  const url = tab.url || tab.pendingUrl || undefined;
  knownTabs.set(tab.id, { tabId: tab.id, url, active: tab.active === true });

  const now = Date.now();
  while (pendingAgentTabCreations.length > 0 && pendingAgentTabCreations[0].expiresAt <= now) {
    pendingAgentTabCreations.shift();
  }

  if (tab.openerTabId !== undefined && armChildTab(tab.openerTabId, tab.id, url, tab.incognito === true)) return;

  if (pendingAgentTabCreations.length > 0 && !state.paused) {
    // Match by URL when available, falling back to oldest pending creation token.
    let tokenIdx = url
      ? pendingAgentTabCreations.findIndex((t) => !t.url || t.url === url)
      : 0;
    if (tokenIdx < 0) tokenIdx = 0;
    const [token] = pendingAgentTabCreations.splice(tokenIdx, 1);
    const guard = getOrCreateGuard(tab.id, now + DOWNLOAD_GUARD_IDLE_MS, {
      incognito: tab.incognito === true,
    });
    guard.pendingUrl = tab.pendingUrl || url || token.url;
    guard.url = tab.url || guard.url;
    recordRecentUrl(guard, token.url);
    recordRecentUrl(guard, url);
    void armTab(tab.id, { deadline: guard.armedUntil, pendingUrl: guard.pendingUrl }).catch(() => undefined);
  }
}

/**
 * Handles `webNavigation.onCreatedNavigationTarget`. Unlike `openerTabId`, it names the source tab for
 * rel=noopener links too.
 */
export function onTabSpawned(details: { sourceTabId: number; tabId: number; url: string }): void {
  armChildTab(details.sourceTabId, details.tabId, details.url || undefined, false);
}

/** Extends an active guard to a tab opened from it. Returns false when the source tab is not guarded. */
function armChildTab(parentTabId: number, tabId: number, url: string | undefined, incognito: boolean): boolean {
  const parent = guards.get(parentTabId);
  if (!parent || parent.armedUntil <= Date.now() || state.paused) return false;
  parent.childTabIds.add(tabId);
  const guard = getOrCreateGuard(tabId, parent.armedUntil, {
    parentTabId,
    incognito: incognito || parent.incognito,
  });
  if (url) guard.pendingUrl = url;
  recordObservedRequest(guard, url);
  void armTab(tabId, { deadline: parent.armedUntil, pendingUrl: url, sameAction: true }).catch(() => undefined);
  return true;
}

export function onTabUpdated(tabId: number, url?: string): void {
  if (url) {
    const known = knownTabs.get(tabId);
    if (known) known.url = url;
    else knownTabs.set(tabId, { tabId, url, active: false });
  }
  const guard = guards.get(tabId);
  if (guard && url) {
    guard.url = url;
    guard.pendingUrl = undefined;
    recordObservedRequest(guard, url);
  }
}

export function onTabActivated(activeInfo: { tabId: number; windowId?: number }): void {
  for (const [id, tab] of knownTabs) {
    tab.active = id === activeInfo.tabId;
  }
  if (!knownTabs.has(activeInfo.tabId)) {
    knownTabs.set(activeInfo.tabId, { tabId: activeInfo.tabId, active: true });
    void chrome.tabs
      .get(activeInfo.tabId)
      .then((tab) => {
        const current = knownTabs.get(activeInfo.tabId);
        if (current) current.url = tab.url || tab.pendingUrl || current.url;
      })
      .catch(() => undefined);
  }
}

export function forgetTab(tabId: number): void {
  knownTabs.delete(tabId);
  for (const guard of guards.values()) {
    guard.childTabIds.delete(tabId);
  }
  const guard = guards.get(tabId);
  if (!guard) return;

  const now = Date.now();
  // Preserve freshly opened download popup URLs briefly so an immediately trailing onDeterminingFilename still attributes.
  if (guard.armedUntil > now && (guard.pendingUrl || guard.recentUrls.size > 0)) {
    recentlyClosedPopups.set(tabId, {
      tabId,
      parentTabId: guard.parentTabId,
      incognito: guard.incognito,
      url: guard.url,
      pendingUrl: guard.pendingUrl,
      recentUrls: new Set(guard.recentUrls),
      observedRequests: new Map(guard.observedRequests),
      expiresAt: Math.min(guard.armedUntil, now + CLOSED_POPUP_GRACE_MS),
    });
  }

  clearTimeout(guard.idleTimer);
  guard.armedUntil = 0;
  abortGuardTransfers(guard, new Error(`Tab ${tabId} was closed during download`));
  rejectGuardWaiters(guard, new Error(`Tab ${tabId} was closed before download finished`));
  guards.delete(tabId);
}

/** Tracks agent-initiated `tabs.create` / `windows.create` so `tabs.onCreated` arms the new tab synchronously. */
export async function withAgentTabCreation<T>(url: string | undefined, fn: () => Promise<T>): Promise<T> {
  const token: PendingAgentTabCreation = { url, expiresAt: Date.now() + 5_000 };
  pendingAgentTabCreations.push(token);
  try {
    return await fn();
  } finally {
    const idx = pendingAgentTabCreations.indexOf(token);
    if (idx >= 0) pendingAgentTabCreations.splice(idx, 1);
  }
}

// ============================================================================
// Guard Lifecycle & Explicit Waiter Queue
// ============================================================================

function getOrCreateGuard(
  tabId: number,
  desiredDeadline: number,
  meta: { parentTabId?: number; incognito?: boolean } = {},
): GuardEntry {
  let guard = guards.get(tabId);
  if (!guard) {
    const nonce = randomHex(16);
    // Claim property name is generated independently from the secret nonce.
    const claimKey = `__davbluClaim_${randomHex(8)}`;
    guard = {
      tabId,
      parentTabId: meta.parentTabId,
      incognito: meta.incognito === true,
      armedUntil: desiredDeadline,
      lastActionAt: Date.now(),
      usedByPerson: false,
      inFlightTransfers: 0,
      activeControllers: new Set(),
      passiveCaptureCount: 0,
      explicitWaiters: [],
      nonce,
      claimKey,
      scriptIds: new Map(),
      scriptArmedUntil: new Map(),
      controllers: new Map(),
      fetchSessions: new Set(),
      recentUrls: new Set(),
      observedRequests: new Map(),
      url: knownTabs.get(tabId)?.url,
      childTabIds: new Set(),
    };
    guards.set(tabId, guard);
  } else {
    guard.armedUntil = Math.max(guard.armedUntil, desiredDeadline);
    if (meta.incognito) guard.incognito = true;
    if (meta.parentTabId !== undefined && guard.parentTabId === undefined) {
      guard.parentTabId = meta.parentTabId;
    }
  }
  scheduleIdleCheck(guard);
  return guard;
}

function maxWaiterDeadline(guard: GuardEntry): number {
  let max = 0;
  for (const waiter of guard.explicitWaiters) {
    if (waiter.deadline > max) max = waiter.deadline;
  }
  for (const waiter of globalWaiters) {
    if (waiter.deadline > max) max = waiter.deadline;
  }
  return max;
}

function scheduleIdleCheck(guard: GuardEntry): void {
  clearTimeout(guard.idleTimer);
  const pinnedUntil = Math.max(guard.armedUntil, maxWaiterDeadline(guard));
  guard.armedUntil = pinnedUntil;
  const delay = Math.max(100, pinnedUntil - Date.now());
  guard.idleTimer = setTimeout(() => {
    const current = guards.get(guard.tabId);
    if (!current || current !== guard) return;
    const now = Date.now();
    const stillPinned = Math.max(current.armedUntil, maxWaiterDeadline(current));
    if (current.inFlightTransfers > 0 || stillPinned > now) {
      current.armedUntil = Math.max(stillPinned, now + 1_000);
      scheduleIdleCheck(current);
      return;
    }
    void disarmTab(guard.tabId);
  }, delay);
}

function propagateDeadlineToChildren(guard: GuardEntry): void {
  for (const childId of guard.childTabIds) {
    const child = guards.get(childId);
    if (!child || child.usedByPerson) continue;
    if (guard.armedUntil > child.armedUntil) {
      child.armedUntil = guard.armedUntil;
      scheduleIdleCheck(child);
      void refreshLiveControllers(child).catch(() => undefined);
    }
  }
}

/** Keeps an armed tab guarded while the agent uses it in ways that cannot trigger a download, e.g. waiting. */
export function noteAgentActivity(tabId: number): void {
  const guard = guards.get(tabId);
  if (!guard || guard.usedByPerson || state.paused) return;
  const deadline = Date.now() + DOWNLOAD_GUARD_IDLE_MS;
  if (deadline - guard.armedUntil < GUARD_EXTENSION_STEP_MS) return;
  guard.armedUntil = deadline;
  scheduleIdleCheck(guard);
  propagateDeadlineToChildren(guard);
  void refreshLiveControllers(guard).catch(() => undefined);
}

/** When the agent last did something that may trigger a download, in `tabId` or in any guarded tab. */
export function lastAgentActionAt(tabId?: number): number | undefined {
  if (tabId !== undefined) return guards.get(tabId)?.lastActionAt;
  return guards.size > 0 ? Math.max(...[...guards.values()].map((guard) => guard.lastActionAt)) : undefined;
}

/** A person took over the tab: their downloads must stay native, so only a short window remains. */
function onPersonInput(guard: GuardEntry): void {
  if (isAgentBusy(guard.tabId)) return;
  if (guard.inFlightTransfers > 0 || guard.explicitWaiters.length > 0 || globalWaiters.length > 0) return;
  guard.usedByPerson = true;
  const deadline = guard.lastActionAt + DOWNLOAD_GUARD_SHARED_TAB_MS;
  if (deadline <= Date.now()) {
    void disarmTab(guard.tabId);
    return;
  }
  guard.armedUntil = Math.min(guard.armedUntil, deadline);
  scheduleIdleCheck(guard);
  void refreshLiveControllers(guard).catch(() => undefined);
}

/** Guards a tab. Pass `sameAction` when re-arming for an action that already armed it. */
export async function armTab(
  tabId: number,
  options: { deadline?: number; pendingUrl?: string; sameAction?: boolean } = {},
): Promise<void> {
  if (state.paused) return;
  const gen = guardGeneration;
  await seedKnownTabs();
  if (state.paused || gen !== guardGeneration) return;

  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (state.paused || gen !== guardGeneration) return;

  if (tab) {
    const url = tab.url || tab.pendingUrl || undefined;
    knownTabs.set(tabId, { tabId, url, active: tab.active === true });
  }

  const now = Date.now();
  const desired = Math.max(now + DOWNLOAD_GUARD_IDLE_MS, options.deadline ?? 0);
  const guard = getOrCreateGuard(tabId, desired, { incognito: tab?.incognito === true });
  if (!options.sameAction) {
    guard.lastActionAt = now;
    guard.usedByPerson = false;
    guard.passiveCaptureCount = 0;
  }
  if (tab) {
    if (tab.url) {
      guard.url = tab.url;
      recordRecentUrl(guard, tab.url);
    }
    if (tab.pendingUrl) {
      guard.pendingUrl = tab.pendingUrl;
      recordRecentUrl(guard, tab.pendingUrl);
    }
  }
  if (options.pendingUrl) {
    guard.pendingUrl = options.pendingUrl;
    recordRecentUrl(guard, options.pendingUrl);
  }
  propagateDeadlineToChildren(guard);

  // If debugger cannot attach (e.g., chrome://newtab), Layer 3 guard metadata still remains armed.
  if (!cdp.attachedTabs.has(tabId)) {
    const attached = await cdp.ensureAttached(tabId).then(
      () => true,
      () => false,
    );
    if (!attached || state.paused || gen !== guardGeneration || guards.get(tabId) !== guard) return;
  }

  const sessions: Array<string | undefined> = [undefined, ...cdp.getFrameSessions(tabId)];
  await Promise.all(sessions.map((sessionId) => armSession(guard, sessionId, gen).catch(() => undefined)));
}

async function armSession(guard: GuardEntry, sessionId: string | undefined, gen: number): Promise<void> {
  if (state.paused || gen !== guardGeneration || guards.get(guard.tabId) !== guard) return;
  const key = sessionKeyOf(sessionId);

  // Layer 2: CDP Fetch on Document Response stage only (zero subresource overhead).
  if (!guard.fetchSessions.has(key)) {
    try {
      await cdp.sendRaw(
        guard.tabId,
        'Fetch.enable',
        {
          patterns: [{ resourceType: 'Document', requestStage: 'Response' }],
        },
        sessionId,
        4_000,
      );
      if (state.paused || gen !== guardGeneration || guards.get(guard.tabId) !== guard) {
        await cdp.sendRaw(guard.tabId, 'Fetch.disable', {}, sessionId, 2_000).catch(() => undefined);
        return;
      }
      guard.fetchSessions.add(key);
    } catch {
      // Session may have closed or not support Fetch
    }
  }

  // Layer 1: Runtime binding + addScriptToEvaluateOnNewDocument + current document contexts.
  await cdp
    .sendRaw(guard.tabId, 'Runtime.addBinding', { name: BINDING_NAME }, sessionId, 4_000)
    .catch(() => undefined);
  if (state.paused || gen !== guardGeneration || guards.get(guard.tabId) !== guard) {
    await cdp.sendRaw(guard.tabId, 'Runtime.removeBinding', { name: BINDING_NAME }, sessionId, 2_000).catch(() => undefined);
    return;
  }

  const prevScriptUntil = guard.scriptArmedUntil.get(key) ?? 0;
  if (!guard.scriptIds.has(key) || guard.armedUntil > prevScriptUntil) {
    const oldId = guard.scriptIds.get(key);
    if (oldId) {
      await cdp
        .sendRaw(
          guard.tabId,
          'Page.removeScriptToEvaluateOnNewDocument',
          { identifier: oldId },
          sessionId,
          4_000,
        )
        .catch(() => undefined);
    }
    try {
      const added = await cdp.sendRaw<{ identifier: string }>(
        guard.tabId,
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: buildMainWorldHookScript({
            nonce: guard.nonce,
            claimKey: guard.claimKey,
            armedUntil: guard.armedUntil,
            maxBytes: MAX_IN_PAGE_CAPTURE_BYTES,
          }),
        },
        sessionId,
        4_000,
      );
      if (state.paused || gen !== guardGeneration || guards.get(guard.tabId) !== guard) {
        if (added?.identifier) {
          await cdp
            .sendRaw(
              guard.tabId,
              'Page.removeScriptToEvaluateOnNewDocument',
              { identifier: added.identifier },
              sessionId,
              2_000,
            )
            .catch(() => undefined);
        }
        return;
      }
      if (added?.identifier) {
        guard.scriptIds.set(key, added.identifier);
        guard.scriptArmedUntil.set(key, guard.armedUntil);
      }
    } catch {
      // Ignore if session closed
    }
  }

  // Skip immediate Runtime.evaluate when a JS dialog is suspending the page.
  if (state.dialogs.has(guard.tabId)) return;

  // Enumerate all known default contexts in this session (top frame + existing same-process iframes).
  const contexts = cdp
    .getMainContexts(guard.tabId)
    .filter((ctx) => ctx.sessionId === sessionId);

  if (contexts.length > 0) {
    await Promise.all(
      contexts.map((ctx) => ensureControllerInContext(guard, sessionId, ctx.contextId, gen)),
    );
    return;
  }

  // Fallback when mainContexts hasn't populated yet: claim or install in default context.
  await ensureControllerInContext(guard, sessionId, undefined, gen);
}

async function ensureControllerInContext(
  guard: GuardEntry,
  sessionId: string | undefined,
  contextId: number | undefined,
  gen: number,
): Promise<void> {
  if (state.paused || gen !== guardGeneration || guards.get(guard.tabId) !== guard) return;
  if (state.dialogs.has(guard.tabId)) return;

  const sessKey = sessionKeyOf(sessionId);
  const ctrlKey = `${sessKey}:${contextId ?? 'current'}`;
  const existingId = guard.controllers.get(ctrlKey);
  if (existingId) {
    const ok = await cdp
      .sendRaw(
        guard.tabId,
        'Runtime.callFunctionOn',
        {
          objectId: existingId,
          functionDeclaration: 'function(n, u) { this.arm(n, u); return true; }',
          arguments: [{ value: guard.nonce }, { value: guard.armedUntil }],
          returnByValue: true,
        },
        sessionId,
        3_000,
      )
      .then(() => true)
      .catch(() => {
        guard.controllers.delete(ctrlKey);
        return false;
      });
    if (ok) return;
  }

  // First try claiming an already-installed hook (e.g., from addScriptToEvaluateOnNewDocument) so we never double-wrap.
  const claimed = await claimControllerInContext(guard, sessionId, contextId);
  if (claimed) return;
  if (state.paused || gen !== guardGeneration || guards.get(guard.tabId) !== guard) return;

  // Install directly into this context and store its private controller objectId.
  try {
    const evaluated = await cdp.sendRaw<{ result?: { objectId?: string } }>(
      guard.tabId,
      'Runtime.evaluate',
      {
        ...(contextId !== undefined ? { contextId } : {}),
        expression: buildMainWorldHookScript({
          nonce: guard.nonce,
          claimKey: guard.claimKey,
          armedUntil: guard.armedUntil,
          maxBytes: MAX_IN_PAGE_CAPTURE_BYTES,
        }),
        returnByValue: false,
      },
      sessionId,
      4_000,
    );
    const objectId = evaluated?.result?.objectId;
    if (!objectId) return;
    if (state.paused || gen !== guardGeneration || guards.get(guard.tabId) !== guard) {
      await cdp
        .sendRaw(
          guard.tabId,
          'Runtime.callFunctionOn',
          { objectId, functionDeclaration: 'function() { this.disarm(); }', returnByValue: true },
          sessionId,
          2_000,
        )
        .catch(() => undefined);
      await cdp.sendRaw(guard.tabId, 'Runtime.releaseObject', { objectId }, sessionId, 2_000).catch(() => undefined);
      return;
    }
    guard.controllers.set(ctrlKey, objectId);
  } catch {
    // Ignore evaluation errors on non-scriptable documents
  }
}

async function refreshLiveControllers(guard: GuardEntry): Promise<void> {
  if (state.dialogs.has(guard.tabId)) return;
  for (const [ctrlKey, objectId] of [...guard.controllers.entries()]) {
    const colon = ctrlKey.indexOf(':');
    const sessKey = colon >= 0 ? ctrlKey.slice(0, colon) : 'main';
    const sessionId = sessKey === 'main' ? undefined : sessKey;
    await cdp
      .sendRaw(
        guard.tabId,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: 'function(n, u) { this.arm(n, u); }',
          arguments: [{ value: guard.nonce }, { value: guard.armedUntil }],
          returnByValue: true,
        },
        sessionId,
        2_000,
      )
      .catch(() => {
        guard.controllers.delete(ctrlKey);
      });
  }
}

function abortGuardTransfers(guard: GuardEntry, reason: Error): void {
  for (const controller of [...guard.activeControllers]) {
    try {
      controller.abort(reason);
    } catch {
      // Ignore
    }
  }
  guard.activeControllers.clear();
}

function rejectGuardWaiters(guard: GuardEntry, reason: Error): void {
  const pending = guard.explicitWaiters.splice(0);
  for (const waiter of pending) {
    clearTimeout(waiter.timer);
    waiter.reject(reason);
  }
}

export async function disarmTab(tabId: number, reason?: Error): Promise<void> {
  const guard = guards.get(tabId);
  if (!guard) return;
  guards.delete(tabId);
  clearTimeout(guard.idleTimer);
  guard.armedUntil = 0;

  const abortReason = reason ?? new Error('Download guard disarmed');
  abortGuardTransfers(guard, abortReason);
  rejectGuardWaiters(guard, abortReason);

  const attached = cdp.attachedTabs.has(tabId);
  const controllers = [...guard.controllers.entries()];
  const scripts = [...guard.scriptIds.entries()];
  const fetchSessions = [...guard.fetchSessions];
  const { claimKey, nonce } = guard;
  guard.controllers.clear();
  guard.scriptIds.clear();
  guard.scriptArmedUntil.clear();
  guard.fetchSessions.clear();

  if (!attached) return;

  const tasks: Promise<unknown>[] = [];
  const sessionsToClean = new Set<string>(['main', ...fetchSessions, ...scripts.map(([k]) => k)]);
  if (!state.dialogs.has(tabId)) {
    const disarmedSessions = new Set<string>();
    for (const [ctrlKey, objectId] of controllers) {
      const sessKey = ctrlKey.slice(0, ctrlKey.indexOf(':'));
      disarmedSessions.add(sessKey);
      const sessionId = sessKey === 'main' ? undefined : sessKey;
      tasks.push(
        cdp
          .sendRaw(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: 'function() { this.disarm(); }',
              returnByValue: true,
            },
            sessionId,
            2_000,
          )
          .catch(() => undefined),
      );
      tasks.push(
        cdp.sendRaw(tabId, 'Runtime.releaseObject', { objectId }, sessionId, 2_000).catch(() => undefined),
      );
    }
    // Also disarm any raced/unclaimed hook installed by addScriptToEvaluateOnNewDocument.
    const disarmExpr = `(() => { const fn = window[${JSON.stringify(claimKey)}]; const c = typeof fn === 'function' ? fn(${JSON.stringify(nonce)}) : null; if (c && typeof c.disarm === 'function') c.disarm(); })()`;
    for (const sessKey of sessionsToClean) {
      const sessionId = sessKey === 'main' ? undefined : sessKey;
      const contexts = cdp.getMainContexts(tabId).filter((c) => c.sessionId === sessionId);
      if (contexts.length > 0) {
        for (const ctx of contexts) {
          if (guard.controllers.has(`${sessKey}:${ctx.contextId}`)) continue;
          tasks.push(
            cdp
              .sendRaw(tabId, 'Runtime.evaluate', { contextId: ctx.contextId, expression: disarmExpr, returnByValue: true }, sessionId, 2_000)
              .catch(() => undefined),
          );
        }
      } else if (!disarmedSessions.has(sessKey)) {
        tasks.push(
          cdp
            .sendRaw(tabId, 'Runtime.evaluate', { expression: disarmExpr, returnByValue: true }, sessionId, 2_000)
            .catch(() => undefined),
        );
      }
    }
  }
  for (const [sessKey, identifier] of scripts) {
    const sessionId = sessKey === 'main' ? undefined : sessKey;
    tasks.push(
      cdp
        .sendRaw(tabId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId, 2_000)
        .catch(() => undefined),
    );
  }
  for (const sessKey of sessionsToClean) {
    const sessionId = sessKey === 'main' ? undefined : sessKey;
    tasks.push(cdp.sendRaw(tabId, 'Runtime.removeBinding', { name: BINDING_NAME }, sessionId, 2_000).catch(() => undefined));
    tasks.push(cdp.sendRaw(tabId, 'Fetch.disable', {}, sessionId, 2_000).catch(() => undefined));
  }
  await Promise.all(tasks);
}

/** Synchronously disarms all guards, aborts in-flight transfers, and rejects pending waiters (e.g. on STOP or disconnect). */
export function disarmAll(reason = new Error(PAUSED_ERROR_MESSAGE)): void {
  guardGeneration++;
  recentlyClosedPopups.clear();
  const tabIds = [...guards.keys()];
  for (const guard of guards.values()) {
    guard.armedUntil = 0;
    clearTimeout(guard.idleTimer);
    abortGuardTransfers(guard, reason);
    rejectGuardWaiters(guard, reason);
  }
  for (const controller of [...activeSilentDownloads.values()]) {
    try {
      controller.abort(reason);
    } catch {
      // Ignore
    }
  }
  const pendingGlobal = globalWaiters.splice(0);
  for (const waiter of pendingGlobal) {
    clearTimeout(waiter.timer);
    waiter.reject(reason);
  }
  for (const tabId of tabIds) {
    void disarmTab(tabId, reason);
  }
}

export function registerExplicitWaiter(options: {
  tabId?: number;
  transferId?: string;
  filenamePattern?: string;
  preferredFilename?: string;
  timeoutMs?: number;
}): WaiterReservation {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const id = randomHex(8);

  let settled = false;
  let resolveFn!: (info: DownloadInfo) => void;
  let rejectFn!: (error: Error) => void;

  const promise = new Promise<DownloadInfo>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const removeFromQueue = () => {
    if (options.tabId !== undefined) {
      const guard = guards.get(options.tabId);
      if (guard) {
        const idx = guard.explicitWaiters.findIndex((w) => w.id === id);
        if (idx >= 0) guard.explicitWaiters.splice(idx, 1);
      }
    } else {
      const idx = globalWaiters.findIndex((w) => w.id === id);
      if (idx >= 0) globalWaiters.splice(idx, 1);
    }
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    removeFromQueue();
    rejectFn(new Error(`No matching download completed within ${timeoutMs}ms`));
  }, timeoutMs);

  const waiter: ExplicitDownloadWaiter = {
    id,
    tabId: options.tabId,
    transferId: options.transferId,
    filenamePattern: options.filenamePattern,
    preferredFilename: options.preferredFilename,
    deadline,
    timer,
    resolve(info) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeFromQueue();
      resolveFn(info);
    },
    reject(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeFromQueue();
      rejectFn(error);
    },
  };

  if (options.tabId !== undefined) {
    const guard = getOrCreateGuard(options.tabId, Math.max(Date.now() + DOWNLOAD_GUARD_IDLE_MS, deadline));
    guard.explicitWaiters.push(waiter);
    scheduleIdleCheck(guard);
    propagateDeadlineToChildren(guard);
  } else {
    globalWaiters.push(waiter);
    // Pin all currently active guards so that none expires during a long waitForClick.
    for (const guard of guards.values()) {
      if (guard.armedUntil > Date.now() && deadline > guard.armedUntil) {
        guard.armedUntil = deadline;
        scheduleIdleCheck(guard);
        void refreshLiveControllers(guard).catch(() => undefined);
      }
    }
  }

  return {
    promise,
    cancel(reason?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeFromQueue();
      if (reason) rejectFn(reason);
    },
  };
}

function claimMatchingWaiter(
  tabId: number | undefined,
  candidate: { filename: string; url: string },
  parentTabId?: number,
): ExplicitDownloadWaiter | undefined {
  const tryGuard = (targetTabId: number | undefined): ExplicitDownloadWaiter | undefined => {
    if (targetTabId === undefined) return undefined;
    const guard = guards.get(targetTabId);
    if (!guard) return undefined;
    const idx = guard.explicitWaiters.findIndex((w) =>
      matchesFilenamePattern(w.filenamePattern, candidate.filename, candidate.url),
    );
    if (idx < 0) return undefined;
    const [waiter] = guard.explicitWaiters.splice(idx, 1);
    clearTimeout(waiter.timer);
    return waiter;
  };

  const direct = tryGuard(tabId);
  if (direct) return direct;

  if (parentTabId !== undefined) {
    const fromParent = tryGuard(parentTabId);
    if (fromParent) return fromParent;
  }

  if (tabId !== undefined) {
    for (const parent of guards.values()) {
      if (!parent.childTabIds.has(tabId)) continue;
      const fromParent = tryGuard(parent.tabId);
      if (fromParent) return fromParent;
    }
  }

  const globalIdx = globalWaiters.findIndex((w) =>
    matchesFilenamePattern(w.filenamePattern, candidate.filename, candidate.url),
  );
  if (globalIdx >= 0) {
    const [waiter] = globalWaiters.splice(globalIdx, 1);
    clearTimeout(waiter.timer);
    return waiter;
  }
  return undefined;
}

/** Atomically claims a completed, unclaimed silent download matching filters (used by waitForClick). */
export function claimCompletedSilentDownload(options: {
  since: number;
  tabId?: number;
  matches: (item: DownloadInfo) => boolean;
}): DownloadInfo | undefined {
  const candidates = [...state.downloads.values()]
    .filter((info) => {
      if (info.id >= 0 || isSuppressedDownloadId(info.id)) return false;
      if (info.state !== 'complete') return false;
      if (Date.parse(info.startTime) < options.since) return false;
      const meta = silentDownloadMeta.get(info.id);
      if (meta?.claimed) return false;
      if (options.tabId !== undefined) {
        if (!meta) return false;
        if (meta.tabId !== options.tabId && meta.parentTabId !== options.tabId) return false;
      }
      return options.matches(info);
    })
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));

  const chosen = candidates[0];
  if (!chosen) return undefined;
  const meta = silentDownloadMeta.get(chosen.id);
  if (meta) meta.claimed = true;
  else silentDownloadMeta.set(chosen.id, { tabId: options.tabId, claimed: true });
  return chosen;
}

export function cancelSilentDownload(downloadId: number): boolean {
  const controller = activeSilentDownloads.get(downloadId);
  if (!controller) return false;
  controller.abort(new Error(`Download ${downloadId} cancelled`));
  activeSilentDownloads.delete(downloadId);
  const existing = state.downloads.get(downloadId);
  if (existing && existing.state === 'in_progress') {
    putDownload({
      ...existing,
      state: 'interrupted',
      error: 'USER_CANCELED',
      endTime: new Date().toISOString(),
    });
    notifySilentDownloadListeners();
  }
  return true;
}

// ============================================================================
// Layer 1: Main-World Pull-Based Hook
// ============================================================================

function buildMainWorldHookScript(options: {
  nonce: string;
  claimKey: string;
  armedUntil: number;
  maxBytes: number;
}): string {
  return `(() => {
    const initNonce = ${JSON.stringify(options.nonce)};
    const claimKey = ${JSON.stringify(options.claimKey)};
    const maxBytes = ${JSON.stringify(options.maxBytes)};
    // Always avoid stacking wrappers if already installed in this window.
    if (Object.prototype.hasOwnProperty.call(window, claimKey)) {
      const existingFn = window[claimKey];
      const existingCtrl = typeof existingFn === 'function' ? existingFn(initNonce) : null;
      if (existingCtrl && typeof existingCtrl.arm === 'function') {
        existingCtrl.arm(initNonce, ${JSON.stringify(options.armedUntil)});
        return existingCtrl;
      }
      return null;
    }
    const report = window[${JSON.stringify(BINDING_NAME)}];
    try { delete window[${JSON.stringify(BINDING_NAME)}]; } catch {}
    if (typeof report !== 'function') return null;

    let currentNonce = initNonce;
    let armedUntil = ${JSON.stringify(options.armedUntil)};
    const isArmed = () => Date.now() < armedUntil;
    const blobUrls = new Map();
    const stagedBlobs = new Map();
    const pinnedBlobs = new Set();
    let nextKey = 1;

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origAnchorClick = HTMLAnchorElement.prototype.click;
    const origDispatchEvent = HTMLAnchorElement.prototype.dispatchEvent;
    const origShowSaveFilePicker =
      typeof window.showSaveFilePicker === 'function' ? window.showSaveFilePicker : undefined;

    function safeReport(payload) {
      try {
        report(JSON.stringify({ nonce: currentNonce, ...payload }));
      } catch {}
    }

    function stageAndReportBlob(blob, filename, mime, url) {
      if (blob.size > maxBytes) {
        safeReport({
          kind: 'blob_error',
          error: 'In-page download exceeds ' + maxBytes + ' byte capture limit',
          url: url || '',
        });
        return;
      }
      if (stagedBlobs.size >= 16) {
        for (const candidateKey of stagedBlobs.keys()) {
          if (!pinnedBlobs.has(candidateKey)) {
            stagedBlobs.delete(candidateKey);
            break;
          }
        }
      }
      const key = String(nextKey++);
      stagedBlobs.set(key, blob);
      safeReport({
        kind: 'blob_ready',
        key,
        filename: filename || '',
        mime: mime || blob.type || '',
        size: blob.size,
        url: url || '',
      });
    }

    function handleAnchorDownload(anchor) {
      if (!isArmed() || !(anchor instanceof HTMLAnchorElement) || !anchor.hasAttribute('download')) {
        return false;
      }
      const href = anchor.href || '';
      const filename = anchor.getAttribute('download') || '';
      if (!href) return false;
      if (href.startsWith('blob:')) {
        const tracked = blobUrls.get(href);
        if (tracked) {
          stageAndReportBlob(tracked, filename, tracked.type, href);
          return true;
        }
        fetch(href)
          .then((res) => res.blob())
          .then((blob) => stageAndReportBlob(blob, filename, blob.type, href))
          .catch((err) => safeReport({ kind: 'blob_error', error: String(err), url: href }));
        return true;
      }
      if (/^data:/i.test(href)) {
        safeReport({ kind: 'anchor_url', url: href, filename });
        return true;
      }
      // HTML <a download> only honors download on same-origin HTTP(S); cross-origin falls through to browser/Layer 2.
      if (/^https?:/i.test(href)) {
        try {
          const parsed = new URL(href, location.href);
          if (parsed.origin !== 'null' && parsed.origin === location.origin) {
            safeReport({ kind: 'anchor_url', url: parsed.href, filename });
            return true;
          }
        } catch {}
      }
      return false;
    }

    URL.createObjectURL = function (obj) {
      const url = origCreateObjectURL.call(this, obj);
      if (isArmed() && obj instanceof Blob) {
        if (blobUrls.size >= 50) {
          const oldest = blobUrls.keys().next().value;
          if (oldest !== undefined) blobUrls.delete(oldest);
        }
        blobUrls.set(url, obj);
        // Proves whose download it is if this blob is saved in a way the hooks below cannot see.
        safeReport({ kind: 'download_hint', url });
      }
      return url;
    };

    URL.revokeObjectURL = function (url) {
      if (isArmed() && typeof url === 'string' && url.startsWith('blob:')) {
        setTimeout(() => {
          blobUrls.delete(url);
          try { origRevokeObjectURL.call(URL, url); } catch {}
        }, 10_000); // Pages revoke right after the click, before the capture or its native fallback has read the blob.
        return;
      }
      blobUrls.delete(url);
      return origRevokeObjectURL.call(this, url);
    };

    // Scripted clicks are caught on the anchor itself: it may be detached, or the page may stop the event.
    function captureOnAnchor(anchor, dispatch) {
      let captured = false;
      let removedHref = null;
      const onClick = (event) => {
        if (event.defaultPrevented || !handleAnchorDownload(anchor)) return;
        captured = true;
        event.preventDefault();
        if (!event.defaultPrevented) {
          // FileSaver.js dispatches a non-cancelable event; without href the browser has nothing to download.
          removedHref = anchor.getAttribute('href');
          anchor.removeAttribute('href');
        }
      };
      anchor.addEventListener('click', onClick);
      try {
        const proceed = dispatch();
        return captured || proceed; // The page must not see our preventDefault as its own.
      } finally {
        anchor.removeEventListener('click', onClick);
        if (removedHref !== null) anchor.setAttribute('href', removedHref);
      }
    }

    HTMLAnchorElement.prototype.click = function () {
      if (isArmed() && this.hasAttribute('download')) {
        captureOnAnchor(this, () => origAnchorClick.apply(this, arguments));
        return;
      }
      return origAnchorClick.apply(this, arguments);
    };

    HTMLAnchorElement.prototype.dispatchEvent = function (event) {
      const dispatch = () => origDispatchEvent.apply(this, arguments);
      const isDownloadClick =
        isArmed() && event instanceof MouseEvent && event.type === 'click' && this.hasAttribute('download');
      return isDownloadClick ? captureOnAnchor(this, dispatch) : dispatch();
    };

    function clickedDownloadAnchor(event) {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      let anchor = path.find((node) => node instanceof HTMLAnchorElement);
      if (!anchor && event.target && typeof event.target.closest === 'function') {
        anchor = event.target.closest('a');
      }
      return anchor && anchor.hasAttribute('download') ? anchor : null;
    }

    // If the page stops the event before it bubbles here, the browser downloads natively; the hint lets
    // the background attribute that download to this tab.
    const hintAnchorDownload = (event) => {
      if (!isArmed()) return;
      const anchor = clickedDownloadAnchor(event);
      if (anchor && anchor.href) safeReport({ kind: 'download_hint', url: anchor.href });
    };

    const captureAnchorDownload = (event) => {
      if (!isArmed() || event.defaultPrevented || !event.cancelable) return;
      const anchor = clickedDownloadAnchor(event);
      if (anchor && handleAnchorDownload(anchor)) event.preventDefault();
    };

    let lastInputReportAt = 0;
    const reportUserInput = (event) => {
      const now = Date.now();
      if (!event.isTrusted || !isArmed() || now - lastInputReportAt < 1_000) return;
      lastInputReportAt = now;
      safeReport({ kind: 'user_input' });
    };

    // document.open() strips every window listener but keeps the hooks above, so this runs on each arm().
    // Adding a listener that is already there does nothing.
    function listenOnWindow() {
      window.addEventListener('click', hintAnchorDownload, true);
      window.addEventListener('click', captureAnchorDownload, false);
      window.addEventListener('pointerdown', reportUserInput, true);
      window.addEventListener('keydown', reportUserInput, true);
    }
    listenOnWindow();

    if (origShowSaveFilePicker) {
      window.showSaveFilePicker = async function (pickerOptions) {
        if (!isArmed()) {
          return origShowSaveFilePicker.apply(this, arguments);
        }
        const suggestedName =
          pickerOptions && typeof pickerOptions.suggestedName === 'string' && pickerOptions.suggestedName.trim()
            ? pickerOptions.suggestedName.trim()
            : 'download';
        let mime = 'application/octet-stream';
        try {
          const firstAccept = pickerOptions && pickerOptions.types && pickerOptions.types[0] && pickerOptions.types[0].accept;
          if (firstAccept && typeof firstAccept === 'object') {
            const firstMime = Object.keys(firstAccept)[0];
            if (firstMime) mime = firstMime;
          }
        } catch {}

        let lastBlob = new Blob([], { type: mime });
        const handle = {
          kind: 'file',
          name: suggestedName,
          async getFile() {
            return new File([lastBlob], suggestedName, { type: mime });
          },
          async isSameEntry(other) {
            return other === handle;
          },
          async queryPermission() {
            return 'granted';
          },
          async requestPermission() {
            return 'granted';
          },
          async createWritable() {
            let buf = new Uint8Array(0);
            let len = 0;
            let pos = 0;
            let closed = false;
            let aborted = false;
            let failedError = null;
            let opQueue = Promise.resolve();
            let resolveClosed;
            let rejectClosed;
            const closedPromise = new Promise((r, j) => {
              resolveClosed = r;
              rejectClosed = j;
            });
            closedPromise.catch(() => {});

            function enqueue(fn) {
              const next = opQueue.then(fn);
              opQueue = next.catch((err) => {
                if (!failedError) failedError = err;
              });
              return next;
            }

            function ensureCapacity(needed) {
              if (needed > maxBytes) {
                throw new DOMException('File exceeds capture limit of ' + maxBytes + ' bytes', 'QuotaExceededError');
              }
              if (needed <= buf.byteLength) return;
              const nextCap = Math.min(maxBytes, Math.max(needed, buf.byteLength ? buf.byteLength * 2 : 4096));
              const next = new Uint8Array(nextCap);
              next.set(buf.subarray(0, len), 0);
              buf = next;
            }

            async function dataToBytes(data) {
              if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
              if (data instanceof ArrayBuffer) return new Uint8Array(data);
              if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              if (typeof data === 'string') return new TextEncoder().encode(data);
              return new Uint8Array(0);
            }

            async function applySeek(position) {
              if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
                throw new TypeError('Invalid seek position');
              }
              pos = Math.floor(position);
            }

            async function applyTruncate(size) {
              if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
                throw new TypeError('Invalid truncate size');
              }
              const target = Math.floor(size);
              ensureCapacity(target);
              if (target < len) buf.fill(0, target, len);
              len = target;
              if (pos > len) pos = len;
            }

            const writable = {
              locked: false,
              write(chunk) {
                return enqueue(async () => {
                  if (failedError) throw failedError;
                  if (closed || aborted) throw new TypeError('Stream is not writable');
                  if (chunk && typeof chunk === 'object' && typeof chunk.type === 'string' && !(chunk instanceof Blob)) {
                    if (chunk.type === 'seek') {
                      await applySeek(chunk.position);
                      return;
                    }
                    if (chunk.type === 'truncate') {
                      await applyTruncate(chunk.size);
                      return;
                    }
                    if (chunk.type === 'write') {
                      if (typeof chunk.position === 'number') await applySeek(chunk.position);
                      const bytes = await dataToBytes(chunk.data);
                      ensureCapacity(pos + bytes.byteLength);
                      buf.set(bytes, pos);
                      pos += bytes.byteLength;
                      if (pos > len) len = pos;
                      return;
                    }
                  }
                  const bytes = await dataToBytes(chunk);
                  ensureCapacity(pos + bytes.byteLength);
                  buf.set(bytes, pos);
                  pos += bytes.byteLength;
                  if (pos > len) len = pos;
                });
              },
              seek(position) {
                return enqueue(async () => {
                  if (failedError) throw failedError;
                  if (closed || aborted) throw new TypeError('Stream is not writable');
                  await applySeek(position);
                });
              },
              truncate(size) {
                return enqueue(async () => {
                  if (failedError) throw failedError;
                  if (closed || aborted) throw new TypeError('Stream is not writable');
                  await applyTruncate(size);
                });
              },
              abort(reason) {
                return enqueue(async () => {
                  aborted = true;
                  buf = new Uint8Array(0);
                  len = 0;
                  if (reason) rejectClosed(reason);
                  else resolveClosed();
                });
              },
              close() {
                return enqueue(async () => {
                  if (failedError) {
                    rejectClosed(failedError);
                    throw failedError;
                  }
                  if (closed || aborted) return;
                  closed = true;
                  const finalBytes = buf.slice(0, len);
                  buf = new Uint8Array(0);
                  len = 0;
                  lastBlob = new Blob([finalBytes], { type: mime });
                  stageAndReportBlob(lastBlob, suggestedName, mime, 'picker://' + suggestedName);
                  resolveClosed();
                });
              },
              getWriter() {
                if (writable.locked) throw new TypeError('WritableStream is locked');
                writable.locked = true;
                return {
                  desiredSize: 1,
                  ready: Promise.resolve(),
                  closed: closedPromise,
                  write: (c) => writable.write(c),
                  close: () => writable.close(),
                  abort: (r) => writable.abort(r),
                  releaseLock() {
                    writable.locked = false;
                  },
                };
              },
            };
            return writable;
          },
        };
        return handle;
      };
    }

    const controller = {
      arm(nextNonce, nextArmedUntil) {
        currentNonce = nextNonce;
        armedUntil = nextArmedUntil;
        listenOnWindow();
      },
      disarm() {
        armedUntil = 0;
        stagedBlobs.clear();
        pinnedBlobs.clear();
        blobUrls.clear();
      },
      captureBlobUrl(url, filename) {
        const blob = blobUrls.get(url);
        if (!blob) return false;
        stageAndReportBlob(blob, filename, blob.type, url);
        return true;
      },
      async readChunk(key, offset, length) {
        const strKey = String(key);
        const blob = stagedBlobs.get(strKey);
        if (!blob) return null;
        pinnedBlobs.add(strKey);
        const slice = blob.slice(offset, offset + length);
        const bytes = new Uint8Array(await slice.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
        }
        return {
          base64: btoa(binary),
          byteLength: bytes.length,
          eof: offset + bytes.length >= blob.size,
        };
      },
      releaseBlob(key) {
        const strKey = String(key);
        pinnedBlobs.delete(strKey);
        stagedBlobs.delete(strKey);
      },
    };

    try {
      Object.defineProperty(window, claimKey, {
        value(n) {
          if (n !== currentNonce) return undefined;
          return controller;
        },
        enumerable: false,
        writable: false,
        configurable: false,
      });
    } catch {}
    return controller;
  })()`;
}

async function claimControllerInContext(
  guard: GuardEntry,
  sessionId: string | undefined,
  contextId: number | undefined,
): Promise<string | undefined> {
  const key = `${sessionKeyOf(sessionId)}:${contextId ?? 'current'}`;
  const existing = guard.controllers.get(key);
  if (existing) return existing;

  if (state.dialogs.has(guard.tabId)) return undefined;

  try {
    const res = await cdp.sendRaw<{ result?: { objectId?: string } }>(
      guard.tabId,
      'Runtime.evaluate',
      {
        ...(contextId !== undefined ? { contextId } : {}),
        expression: `typeof window[${JSON.stringify(guard.claimKey)}] === 'function' ? window[${JSON.stringify(guard.claimKey)}](${JSON.stringify(guard.nonce)}) : undefined`,
        returnByValue: false,
      },
      sessionId,
      3_000,
    );
    const objectId = res?.result?.objectId;
    if (objectId) {
      guard.controllers.set(key, objectId);
      await cdp
        .sendRaw(
          guard.tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: 'function(n, u) { this.arm(n, u); }',
            arguments: [{ value: guard.nonce }, { value: guard.armedUntil }],
            returnByValue: true,
          },
          sessionId,
          2_000,
        )
        .catch(() => undefined);
    }
    return objectId;
  } catch {
    return undefined;
  }
}

async function handleExecutionContextCreated(
  tabId: number,
  sessionId: string | undefined,
  params: any,
): Promise<void> {
  const guard = guards.get(tabId);
  if (!guard || state.paused || Date.now() >= guard.armedUntil) return;
  const ctx = params?.context;
  if (!ctx?.auxData?.isDefault || typeof ctx.id !== 'number') return;
  await claimControllerInContext(guard, sessionId, ctx.id);
}

async function resolveControllerForBinding(
  guard: GuardEntry,
  sessionId: string | undefined,
  executionContextId?: number,
): Promise<string | undefined> {
  const sessKey = sessionKeyOf(sessionId);
  if (typeof executionContextId === 'number') {
    const exactKey = `${sessKey}:${executionContextId}`;
    const existing = guard.controllers.get(exactKey);
    if (existing) return existing;
    const claimed = await claimControllerInContext(guard, sessionId, executionContextId);
    if (claimed) return claimed;
  }
  const current = guard.controllers.get(`${sessKey}:current`);
  if (current) return current;
  for (const [k, objectId] of guard.controllers) {
    if (k.startsWith(`${sessKey}:`)) return objectId;
  }
  return undefined;
}

async function handleRuntimeBindingCalled(
  tabId: number,
  sessionId: string | undefined,
  params: any,
): Promise<void> {
  if (params?.name !== BINDING_NAME) return;
  const guard = guards.get(tabId);
  if (!guard || state.paused || !state.uploadToken) return;

  let payload: any;
  try {
    payload = JSON.parse(String(params.payload ?? ''));
  } catch {
    return;
  }
  if (!payload || payload.nonce !== guard.nonce) return;

  if (payload.kind === 'user_input') {
    onPersonInput(guard);
    return;
  }

  if (payload.kind === 'download_hint') {
    const url = String(payload.url ?? '');
    // The browser honors <a download> only for these; anything else becomes a regular navigation.
    if (/^blob:/i.test(url) || sameOrigin(guard.url, url)) recordObservedRequest(guard, url);
    return;
  }

  if (payload.kind === 'blob_error') {
    const err = new Error(String(payload.error || 'In-page download capture failed'));
    const waiter = claimMatchingWaiter(tabId, { filename: '', url: String(payload.url || '') }, guard.parentTabId);
    if (waiter) waiter.reject(err);
    return;
  }

  if (payload.kind === 'anchor_url') {
    const url = String(payload.url ?? '');
    const explicitFilename = typeof payload.filename === 'string' && payload.filename ? payload.filename : undefined;
    const waiter = claimMatchingWaiter(tabId, { filename: explicitFilename ?? '', url }, guard.parentTabId);
    if (!isReplayableDownloadUrl(url)) {
      if (waiter) waiter.reject(new Error(`Unsupported download URL scheme: ${url}`));
      return;
    }
    // Enforce same-origin boundary for page-originated HTTP(S) <a download> and block bridge self-fetches.
    if (/^https?:/i.test(url)) {
      if (isBridgeEndpointUrl(url) && !sameOrigin(guard.url, url)) {
        if (waiter) waiter.reject(new Error('Blocked page-initiated download targeting bridge endpoint'));
        return;
      }
      if (guard.url && /^https?:/i.test(guard.url) && !sameOrigin(guard.url, url)) {
        if (waiter) waiter.reject(new Error('Blocked cross-origin page-initiated anchor fetch'));
        return;
      }
    }
    recordRecentUrl(guard, url);
    if (!waiter && guard.passiveCaptureCount >= MAX_PASSIVE_CAPTURES_PER_ACTION) return;
    if (!waiter) guard.passiveCaptureCount++;
    guard.inFlightTransfers++;
    try {
      const info = await fetchUrlToBridge({
        url,
        tabId,
        parentTabId: guard.parentTabId,
        incognito: guard.incognito,
        preferredFilename: waiter?.preferredFilename || explicitFilename,
        transferId: waiter?.transferId,
        deadline: waiter?.deadline,
        guard,
        abortOnTabClose: guard.incognito,
      });
      if (waiter) {
        markSilentDownloadClaimed(info.id);
        waiter.resolve(info);
      } else {
        resolveLateMatchingWaiter(tabId, info, guard.parentTabId);
      }
    } catch (error) {
      if (waiter) waiter.reject(error instanceof Error ? error : new Error(errorMessage(error)));
    } finally {
      guard.inFlightTransfers = Math.max(0, guard.inFlightTransfers - 1);
      scheduleIdleCheck(guard);
    }
    return;
  }

  if (payload.kind === 'blob_ready') {
    const key = String(payload.key ?? '');
    const url = String(payload.url ?? '');
    const mime = typeof payload.mime === 'string' ? payload.mime : undefined;
    const expectedSize = typeof payload.size === 'number' && Number.isFinite(payload.size) ? payload.size : undefined;
    const explicitFilename = typeof payload.filename === 'string' && payload.filename ? payload.filename : undefined;
    const inferredName = inferDownloadFilename(explicitFilename, undefined, url, mime);
    const waiter = claimMatchingWaiter(tabId, { filename: inferredName, url }, guard.parentTabId);
    const controllerObjectId = await resolveControllerForBinding(guard, sessionId, params.executionContextId);

    if (!controllerObjectId) {
      if (waiter) waiter.reject(new Error('Main-world download controller is no longer available'));
      return;
    }

    if (!waiter && guard.passiveCaptureCount >= MAX_PASSIVE_CAPTURES_PER_ACTION) {
      await releasePageBlob(tabId, sessionId, controllerObjectId, key);
      return;
    }
    if (!waiter) guard.passiveCaptureCount++;

    const filename = waiter?.preferredFilename || inferredName;
    const { controller: abortController, clear: clearDeadline } = createDeadlineAbortController(waiter?.deadline);
    const downloadId = nextSilentDownloadId();
    const startTime = new Date().toISOString();

    guard.inFlightTransfers++;
    guard.activeControllers.add(abortController);
    activeSilentDownloads.set(downloadId, abortController);
    silentDownloadMeta.set(downloadId, { tabId, parentTabId: guard.parentTabId, claimed: Boolean(waiter) });
    putDownload({
      id: downloadId,
      url: url || 'blob:',
      filename,
      mime,
      state: 'in_progress',
      fileSize: expectedSize ?? 0,
      bytesReceived: 0,
      startTime,
      capturedSilently: true,
    });
    notifySilentDownloadListeners();

    let uploadResult: BridgeUploadResult | undefined;
    let transferError: Error | undefined;
    try {
      uploadResult = await uploadPullStreamToBridge({
        transferId: waiter?.transferId,
        filename,
        expectedBytes: expectedSize,
        signal: abortController.signal,
        readNextChunk: async (offset) => {
          const res = await cdp.sendRaw<{
            result?: { value?: { base64: string; byteLength: number; eof: boolean } | null };
            exceptionDetails?: any;
          }>(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId: controllerObjectId,
              functionDeclaration: 'function(k, o, l) { return this.readChunk(k, o, l); }',
              arguments: [{ value: key }, { value: offset }, { value: DOWNLOAD_CHUNK_BYTES }],
              awaitPromise: true,
              returnByValue: true,
            },
            sessionId,
            30_000,
          );
          if (res?.exceptionDetails) {
            throw new Error(cdp.formatException(res.exceptionDetails));
          }
          const val = res?.result?.value;
          if (!val || typeof val !== 'object') {
            throw new Error('In-page download data is no longer available');
          }
          const bytes = val.base64 ? base64ToBytes(val.base64) : new Uint8Array(0);
          if (typeof val.byteLength === 'number' && bytes.byteLength !== val.byteLength) {
            throw new Error(`In-page chunk length mismatch (expected ${val.byteLength}, got ${bytes.byteLength})`);
          }
          return { bytes, eof: val.eof === true };
        },
        onProgress: (bytesReceived) => {
          const cur = state.downloads.get(downloadId);
          if (cur && cur.state === 'in_progress') {
            putDownload({ ...cur, bytesReceived });
          }
        },
      });
    } catch (error) {
      failSilentDownloadRecord(downloadId, error);
      transferError = error instanceof Error ? error : new Error(errorMessage(error));
    } finally {
      clearDeadline();
      await releasePageBlob(tabId, sessionId, controllerObjectId, key);
      activeSilentDownloads.delete(downloadId);
      guard.activeControllers.delete(abortController);
      guard.inFlightTransfers = Math.max(0, guard.inFlightTransfers - 1);
      scheduleIdleCheck(guard);
    }

    if (uploadResult) {
      const completedInfo = finalizeSilentDownloadRecord({
        downloadId,
        url: url || 'blob:',
        mime,
        startTime,
        result: uploadResult,
      });
      if (waiter) waiter.resolve(completedInfo);
      else resolveLateMatchingWaiter(tabId, completedInfo, guard.parentTabId);
    } else if (transferError && waiter) {
      waiter.reject(transferError);
    }
  }
}

/** Asks the page hooks to capture a blob: URL they still hold. Returns false when none does. */
async function captureTrackedBlob(guard: GuardEntry, url: string, filename?: string): Promise<boolean> {
  for (const [key, objectId] of [...guard.controllers]) {
    const sessKey = key.slice(0, key.indexOf(':'));
    const res = await cdp
      .sendRaw<{ result?: { value?: boolean } }>(
        guard.tabId,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: 'function(u, f) { return this.captureBlobUrl(u, f); }',
          arguments: [{ value: url }, { value: filename ?? '' }],
          returnByValue: true,
        },
        sessKey === 'main' ? undefined : sessKey,
        2_000,
      )
      .catch(() => undefined);
    if (res?.result?.value === true) return true;
  }
  return false;
}

async function releasePageBlob(
  tabId: number,
  sessionId: string | undefined,
  objectId: string,
  key: string,
): Promise<void> {
  await cdp
    .sendRaw(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: 'function(k) { this.releaseBlob(k); }',
        arguments: [{ value: key }],
        returnByValue: true,
      },
      sessionId,
      2_000,
    )
    .catch(() => undefined);
}

// ============================================================================
// Layer 2: CDP Fetch (Document / Response stage)
// ============================================================================

async function handleFetchRequestPaused(
  tabId: number,
  sessionId: string | undefined,
  params: any,
): Promise<void> {
  const requestId = params?.requestId as string | undefined;
  if (!requestId) return;

  const continueResponseSafe = async () => {
    try {
      await cdp.sendRaw(tabId, 'Fetch.continueResponse', { requestId }, sessionId, 4_000);
    } catch {
      await cdp.sendRaw(tabId, 'Fetch.continueRequest', { requestId }, sessionId, 4_000).catch(() => undefined);
    }
  };

  if (params.responseErrorReason) {
    await cdp.sendRaw(tabId, 'Fetch.continueRequest', { requestId }, sessionId, 4_000).catch(() => undefined);
    return;
  }

  const guard = guards.get(tabId);
  if (!guard || state.paused || !state.uploadToken || Date.now() >= guard.armedUntil) {
    await continueResponseSafe();
    if (!guard) {
      // Clean up orphaned Fetch.enable left over after an MV3 service worker restart.
      void cdp.sendRaw(tabId, 'Fetch.disable', {}, sessionId, 2_000).catch(() => undefined);
    }
    return;
  }

  const statusCode = typeof params.responseStatusCode === 'number' ? params.responseStatusCode : 0;
  const headers: HeaderMap = Array.isArray(params.responseHeaders) ? params.responseHeaders : [];
  if (!isDownloadResponse(statusCode, headers)) {
    await continueResponseSafe();
    return;
  }

  const url = String(params.request?.url ?? '');
  recordRecentUrl(guard, url);
  guard.observedRequests.delete(url); // Captured here, so it no longer explains a native download.
  const contentDisposition = getHeaderValue(headers, 'content-disposition');
  const mime = extractMimeType(getHeaderValue(headers, 'content-type')) || undefined;
  const inferredName = inferDownloadFilename(undefined, contentDisposition, url, mime);
  const waiter = claimMatchingWaiter(tabId, { filename: inferredName, url }, guard.parentTabId);

  if (!waiter && guard.passiveCaptureCount >= MAX_PASSIVE_CAPTURES_PER_ACTION) {
    await cdp
      .sendRaw(tabId, 'Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId, 4_000)
      .catch(() => undefined);
    return;
  }
  if (!waiter) guard.passiveCaptureCount++;

  const filename = waiter?.preferredFilename || inferredName;
  const { controller: abortController, clear: clearDeadline } = createDeadlineAbortController(waiter?.deadline);
  const downloadId = nextSilentDownloadId();
  const startTime = new Date().toISOString();

  guard.inFlightTransfers++;
  guard.activeControllers.add(abortController);
  activeSilentDownloads.set(downloadId, abortController);
  silentDownloadMeta.set(downloadId, { tabId, parentTabId: guard.parentTabId, claimed: Boolean(waiter) });
  putDownload({
    id: downloadId,
    url,
    finalUrl: url,
    filename,
    mime,
    state: 'in_progress',
    fileSize: 0,
    bytesReceived: 0,
    startTime,
    capturedSilently: true,
  });
  notifySilentDownloadListeners();

  let streamTaken = false;
  let streamHandle: string | undefined;
  let uploadResult: BridgeUploadResult | undefined;
  let transferError: Error | undefined;

  try {
    assertNotPaused();
    const taken = await cdp.sendRaw<{ stream: string }>(
      tabId,
      'Fetch.takeResponseBodyAsStream',
      { requestId },
      sessionId,
      10_000,
    );
    streamTaken = true;
    streamHandle = taken.stream;

    uploadResult = await uploadPullStreamToBridge({
      transferId: waiter?.transferId,
      filename,
      signal: abortController.signal,
      readNextChunk: async () => {
        const res = await cdp.sendRaw<{ data?: string; base64Encoded?: boolean; eof?: boolean }>(
          tabId,
          'IO.read',
          { handle: streamHandle, size: DOWNLOAD_CHUNK_BYTES },
          sessionId,
          30_000,
        );
        const bytes = res.data
          ? res.base64Encoded
            ? base64ToBytes(res.data)
            : new TextEncoder().encode(res.data)
          : new Uint8Array(0);
        return { bytes, eof: res.eof === true };
      },
      onProgress: (bytesReceived) => {
        const cur = state.downloads.get(downloadId);
        if (cur && cur.state === 'in_progress') {
          putDownload({ ...cur, bytesReceived });
        }
      },
    });
  } catch (error) {
    failSilentDownloadRecord(downloadId, error);
    transferError = error instanceof Error ? error : new Error(errorMessage(error));
  } finally {
    clearDeadline();
    if (streamHandle) {
      await cdp.sendRaw(tabId, 'IO.close', { handle: streamHandle }, sessionId, 2_000).catch(() => undefined);
    }
    if (streamTaken) {
      await cdp
        .sendRaw(tabId, 'Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId, 4_000)
        .catch(() => undefined);
    } else {
      await continueResponseSafe();
    }
    activeSilentDownloads.delete(downloadId);
    guard.activeControllers.delete(abortController);
    guard.inFlightTransfers = Math.max(0, guard.inFlightTransfers - 1);
    scheduleIdleCheck(guard);
  }

  // Finalize & notify strictly AFTER IO.close and Fetch.failRequest('Aborted') have settled.
  if (uploadResult) {
    const completedInfo = finalizeSilentDownloadRecord({
      downloadId,
      url,
      finalUrl: url,
      mime,
      startTime,
      result: uploadResult,
    });
    if (waiter) waiter.resolve(completedInfo);
    else resolveLateMatchingWaiter(tabId, completedInfo, guard.parentTabId);
  } else if (transferError && waiter) {
    waiter.reject(transferError);
  }
}

// ============================================================================
// Layer 3: chrome.downloads.onDeterminingFilename Fallback
// ============================================================================

/**
 * Synchronous listener for `chrome.downloads.onDeterminingFilename`.
 * Returns `false` synchronously on human/unattributed/paused/disconnected downloads so they are never disturbed.
 */
export function handleDeterminingFilename(
  item: chrome.downloads.DownloadItem,
  suggest: (suggestion?: chrome.downloads.FilenameSuggestion) => void,
): boolean {
  if (state.paused || !state.uploadToken || (guards.size === 0 && recentlyClosedPopups.size === 0)) {
    suggest();
    return false;
  }

  const now = Date.now();
  pruneClosedPopups(now);

  const guardCandidates: GuardAttributionCandidate[] = [];
  for (const guard of guards.values()) {
    if (guard.armedUntil <= now) continue;
    guardCandidates.push({
      tabId: guard.tabId,
      parentTabId: guard.parentTabId,
      url: guard.url,
      pendingUrl: guard.pendingUrl,
      recentUrls: guard.recentUrls,
      observedUrls: freshObservedUrls(guard.observedRequests, now),
      armedUntil: guard.armedUntil,
    });
  }
  for (const popup of recentlyClosedPopups.values()) {
    if (guards.has(popup.tabId)) continue;
    guardCandidates.push({
      tabId: popup.tabId,
      parentTabId: popup.parentTabId,
      url: popup.url,
      pendingUrl: popup.pendingUrl,
      recentUrls: popup.recentUrls,
      observedUrls: freshObservedUrls(popup.observedRequests, now),
      armedUntil: popup.expiresAt,
    });
  }

  if (guardCandidates.length === 0) {
    suggest();
    return false;
  }

  const guardedIds = new Set(guardCandidates.map((g) => g.tabId));
  const unguardedTabs: UnguardedTabSnapshot[] = [];
  for (const tab of knownTabs.values()) {
    if (!guardedIds.has(tab.tabId)) unguardedTabs.push(tab);
  }

  const attribution = attributeDownloadToGuard(
    {
      url: item.url,
      finalUrl: item.finalUrl || undefined,
      referrer: item.referrer || undefined,
    },
    guardCandidates,
    unguardedTabs,
    now,
    { allowReferrerTiers: knownTabsSeeded },
  );

  if (!attribution) {
    suggest();
    return false;
  }

  // Positively attributed to an active agent-guarded tab: suppress & cancel BEFORE Save As opens.
  addSuppressedDownloadId(item.id);
  state.downloads.delete(item.id);
  const source = guards.get(attribution.tabId) ?? recentlyClosedPopups.get(attribution.tabId);
  source?.observedRequests.delete(item.url);
  source?.observedRequests.delete(item.finalUrl);

  void (async () => {
    let cancelled = false;
    let cancelError: unknown;
    try {
      await chrome.downloads.cancel(item.id);
      cancelled = true;
      void chrome.downloads.erase({ id: item.id }).catch(() => undefined);
    } catch (error) {
      cancelError = error;
    } finally {
      try {
        suggest();
      } catch {
        // Already cancelled
      }
    }

    const guard = guards.get(attribution.tabId);
    const closedPopup = !guard ? recentlyClosedPopups.get(attribution.tabId) : undefined;
    const parentTabId = guard?.parentTabId ?? closedPopup?.parentTabId;
    const knownIncognito = item.incognito === true || guard?.incognito === true || closedPopup?.incognito === true;
    const targetUrl = item.finalUrl || item.url;
    const itemBasename = item.filename ? item.filename.split(/[\\/]/).pop() : undefined;
    const isBlob = /^blob:/i.test(targetUrl);
    // The page hook reports the blob back as a regular in-page capture, which also finds its waiter.
    if (cancelled && isBlob && guard && (await captureTrackedBlob(guard, targetUrl, itemBasename))) return;

    const waiter = claimMatchingWaiter(
      attribution.tabId,
      { filename: itemBasename ?? '', url: targetUrl },
      parentTabId,
    );

    if (!cancelled) {
      suppressedDownloadIds.delete(item.id);
      if (waiter) {
        waiter.reject(
          new Error(`Failed to cancel native Chrome download ${item.id}: ${errorMessage(cancelError)}`),
        );
      }
      return;
    }

    if (!isBlob && !isReplayableDownloadUrl(targetUrl)) {
      const err = new Error(
        `Intercepted download "${targetUrl}" cannot be replayed safely (scheme is not http/https/data/blob)`,
      );
      if (waiter) waiter.reject(err);
      return;
    }

    if (!waiter && guard && guard.passiveCaptureCount >= MAX_PASSIVE_CAPTURES_PER_ACTION) return;
    if (!waiter && guard) guard.passiveCaptureCount++;
    if (guard) guard.inFlightTransfers++;

    try {
      const expectedNonHtmlMime = item.mime && !isHtmlMime(item.mime) ? item.mime : undefined;
      const info = await fetchUrlToBridge({
        url: targetUrl,
        tabId: attribution.tabId,
        parentTabId,
        incognito: knownIncognito,
        knownNonIncognito: !knownIncognito,
        preferredFilename: waiter?.preferredFilename || itemBasename,
        transferId: waiter?.transferId,
        expectedNonHtmlMime,
        deadline: waiter?.deadline,
        guard,
        abortOnTabClose: knownIncognito,
      });
      if (waiter) {
        markSilentDownloadClaimed(info.id);
        waiter.resolve(info);
      } else {
        resolveLateMatchingWaiter(attribution.tabId, info, parentTabId);
      }
    } catch (error) {
      if (waiter) waiter.reject(error instanceof Error ? error : new Error(errorMessage(error)));
    } finally {
      if (guard) {
        guard.inFlightTransfers = Math.max(0, guard.inFlightTransfers - 1);
        scheduleIdleCheck(guard);
      }
    }
  })();

  return true;
}

// ============================================================================
// Direct URL / Replay Fetcher -> Bridge HTTP Streamer
// ============================================================================

export async function fetchUrlToBridge(options: {
  url: string;
  tabId?: number;
  parentTabId?: number;
  incognito?: boolean;
  knownNonIncognito?: boolean;
  preferredFilename?: string;
  transferId?: string;
  expectedNonHtmlMime?: string;
  timeoutMs?: number;
  deadline?: number;
  guard?: GuardEntry;
  abortOnTabClose?: boolean;
}): Promise<DownloadInfo> {
  assertNotPaused();
  const {
    url,
    tabId,
    parentTabId,
    preferredFilename,
    transferId,
    expectedNonHtmlMime,
    guard,
    abortOnTabClose,
  } = options;
  const deadline =
    options.deadline ??
    (options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined);

  const isBlob = /^blob:/i.test(url);
  if (!isBlob && !isReplayableDownloadUrl(url)) {
    throw new Error(
      `Unsupported download URL scheme: "${url}". Only http(s), data, and in-tab blob URLs are supported.`,
    );
  }

  let incognito = options.incognito === true;
  if (tabId !== undefined) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab) {
      if (tab.incognito) incognito = true;
    } else if (incognito || !options.knownNonIncognito) {
      // Fail closed: never cross an incognito boundary if the originating tab vanished.
      throw new Error(
        `Tab ${tabId} closed before download replay could verify its privacy context; trigger via click target in download_file instead`,
      );
    }
  }

  if (isBlob || incognito) {
    if (tabId === undefined) {
      throw new Error(
        isBlob
          ? 'Downloading a blob: URL requires tabId (or pass a click target to download_file)'
          : 'Downloading in an incognito context requires tabId',
      );
    }
    return fetchViaTabToBridge({
      url,
      tabId,
      parentTabId,
      preferredFilename,
      transferId,
      expectedNonHtmlMime,
      deadline,
      guard,
    });
  }

  const { controller: abortController, clear: clearDeadline } = createDeadlineAbortController(deadline);
  const downloadId = nextSilentDownloadId();
  const startTime = new Date().toISOString();

  if (abortOnTabClose) guard?.activeControllers.add(abortController);
  activeSilentDownloads.set(downloadId, abortController);
  silentDownloadMeta.set(downloadId, { tabId, parentTabId, claimed: Boolean(transferId) });
  putDownload({
    id: downloadId,
    url,
    filename: preferredFilename || inferDownloadFilename(undefined, undefined, url),
    state: 'in_progress',
    fileSize: 0,
    bytesReceived: 0,
    startTime,
    capturedSilently: true,
  });
  notifySilentDownloadListeners();

  try {
    const response = await fetch(url, {
      credentials: 'include',
      redirect: 'follow',
      signal: abortController.signal,
    });
    if (!response.ok) {
      throw new Error(`Download fetch failed with HTTP ${response.status} ${response.statusText || ''}`.trim());
    }

    const contentDisposition = response.headers.get('content-disposition') ?? undefined;
    const contentType = response.headers.get('content-type') ?? undefined;
    const mime = extractMimeType(contentType) || undefined;
    const finalUrl = response.url || url;

    if (expectedNonHtmlMime && isHtmlMime(mime) && !isAttachmentDisposition(contentDisposition)) {
      throw new Error(
        `Replay of "${url}" returned HTML instead of expected "${expectedNonHtmlMime}"; the download likely requires an authenticated POST or one-time token (trigger via click target in download_file instead)`,
      );
    }

    const filename = inferDownloadFilename(preferredFilename, contentDisposition, finalUrl, mime);
    const contentLengthHeader = response.headers.get('content-length');
    const declaredSize = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;

    if (response.body) {
      const reader = response.body.getReader();
      const pendingParts: Uint8Array[] = [];
      let pendingBytes = 0;
      let readerDone = false;

      const takeSlice = (maxLen: number): Uint8Array => {
        const size = Math.min(pendingBytes, maxLen);
        const out = new Uint8Array(size);
        let offset = 0;
        while (offset < size && pendingParts.length > 0) {
          const head = pendingParts[0];
          const take = Math.min(head.byteLength, size - offset);
          out.set(head.subarray(0, take), offset);
          offset += take;
          pendingBytes -= take;
          if (take === head.byteLength) pendingParts.shift();
          else pendingParts[0] = head.subarray(take);
        }
        return out;
      };

      try {
        const result = await uploadPullStreamToBridge({
          transferId,
          filename,
          signal: abortController.signal,
          readNextChunk: async () => {
            while (pendingBytes < DOWNLOAD_CHUNK_BYTES && !readerDone) {
              const { value, done } = await reader.read();
              if (done) {
                readerDone = true;
                break;
              }
              if (value && value.byteLength > 0) {
                pendingParts.push(value);
                pendingBytes += value.byteLength;
              }
            }
            if (pendingBytes === 0) return { bytes: new Uint8Array(0), eof: true };
            const chunk = takeSlice(DOWNLOAD_CHUNK_BYTES);
            return { bytes: chunk, eof: readerDone && pendingBytes === 0 };
          },
          onProgress: (bytesReceived) => {
            const cur = state.downloads.get(downloadId);
            if (cur && cur.state === 'in_progress') {
              putDownload({
                ...cur,
                filename,
                mime,
                finalUrl,
                fileSize: declaredSize > 0 ? declaredSize : bytesReceived,
                bytesReceived,
              });
            }
          },
        });

        return finalizeSilentDownloadRecord({ downloadId, url, finalUrl, mime, startTime, result });
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const result = await uploadBytesToBridge({
      transferId,
      filename,
      bytes,
      signal: abortController.signal,
    });
    return finalizeSilentDownloadRecord({ downloadId, url, finalUrl, mime, startTime, result });
  } catch (error) {
    failSilentDownloadRecord(downloadId, error);
    throw error;
  } finally {
    clearDeadline();
    activeSilentDownloads.delete(downloadId);
    guard?.activeControllers.delete(abortController);
  }
}

/** Fetches inside the tab's own context (for incognito cookies or blob: URLs) and pulls chunks via CDP. */
async function fetchViaTabToBridge(options: {
  url: string;
  tabId: number;
  parentTabId?: number;
  preferredFilename?: string;
  transferId?: string;
  expectedNonHtmlMime?: string;
  deadline?: number;
  guard?: GuardEntry;
}): Promise<DownloadInfo> {
  const { url, tabId, parentTabId, preferredFilename, transferId, expectedNonHtmlMime, deadline, guard } = options;
  await cdp.ensureAttached(tabId);
  cdp.assertNoDialog(tabId);

  const { controller: abortController, clear: clearDeadline } = createDeadlineAbortController(deadline);
  const downloadId = nextSilentDownloadId();
  const startTime = new Date().toISOString();
  guard?.activeControllers.add(abortController);
  activeSilentDownloads.set(downloadId, abortController);
  silentDownloadMeta.set(downloadId, { tabId, parentTabId, claimed: Boolean(transferId) });

  let holderObjectId: string | undefined;
  try {
    const evalTimeoutMs = deadline ? Math.max(1_000, deadline - Date.now()) : 60_000;
    const evalRes = await cdp.send<{ result?: { objectId?: string }; exceptionDetails?: any }>(
      tabId,
      'Runtime.evaluate',
      {
        expression: `(async () => {
          const res = await fetch(${JSON.stringify(url)}, { credentials: 'include', redirect: 'follow' });
          if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (res.statusText || ''));
          const maxBytes = ${MAX_IN_PAGE_CAPTURE_BYTES};
          const declaredLen = Number(res.headers.get('content-length') || 0);
          if (declaredLen > maxBytes) throw new Error('In-tab download exceeds capture size limit');
          let blob;
          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            const chunks = [];
            let total = 0;
            try {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value && value.byteLength) {
                  total += value.byteLength;
                  if (total > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw new Error('In-tab download exceeds capture size limit');
                  }
                  chunks.push(value);
                }
              }
            } finally {
              reader.releaseLock();
            }
            blob = new Blob(chunks, { type: res.headers.get('content-type') || '' });
          } else {
            blob = await res.blob();
            if (blob.size > maxBytes) throw new Error('In-tab download exceeds capture size limit');
          }
          return {
            blob,
            finalUrl: res.url || ${JSON.stringify(url)},
            contentDisposition: res.headers.get('content-disposition') || '',
            contentType: res.headers.get('content-type') || blob.type || '',
            size: blob.size,
            async readChunk(offset, length) {
              const slice = blob.slice(offset, offset + length);
              const bytes = new Uint8Array(await slice.arrayBuffer());
              let binary = '';
              for (let i = 0; i < bytes.length; i += 0x8000) {
                binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
              }
              return { base64: btoa(binary), byteLength: bytes.length, eof: offset + bytes.length >= blob.size };
            },
          };
        })()`,
        awaitPromise: true,
        returnByValue: false,
      },
      { timeoutMs: evalTimeoutMs },
    );

    if (evalRes.exceptionDetails) {
      const msg = cdp.formatException(evalRes.exceptionDetails);
      throw new Error(
        `In-tab download failed (${msg}). For cross-origin incognito downloads, trigger the download via a click target in download_file so CDP Fetch captures it directly.`,
      );
    }
    holderObjectId = evalRes.result?.objectId;
    if (!holderObjectId) throw new Error('In-tab fetch did not return a download handle');

    const metaRes = await cdp.sendRaw<{
      result?: { value?: { finalUrl: string; contentDisposition: string; contentType: string; size: number } };
      exceptionDetails?: any;
    }>(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId: holderObjectId,
        functionDeclaration:
          'function() { return { finalUrl: this.finalUrl, contentDisposition: this.contentDisposition, contentType: this.contentType, size: this.size }; }',
        returnByValue: true,
      },
      undefined,
      5_000,
    );
    if (metaRes?.exceptionDetails) {
      throw new Error(cdp.formatException(metaRes.exceptionDetails));
    }
    const meta = metaRes?.result?.value;
    if (!meta) throw new Error('In-tab fetch metadata unavailable');

    const mime = extractMimeType(meta.contentType) || undefined;
    if (expectedNonHtmlMime && isHtmlMime(mime) && !isAttachmentDisposition(meta.contentDisposition)) {
      throw new Error(
        `Replay of "${url}" returned HTML instead of expected "${expectedNonHtmlMime}"; trigger via click target in download_file instead`,
      );
    }

    const finalUrl = meta.finalUrl || url;
    const filename = inferDownloadFilename(preferredFilename, meta.contentDisposition, finalUrl, mime);

    putDownload({
      id: downloadId,
      url,
      finalUrl,
      filename,
      mime,
      state: 'in_progress',
      fileSize: meta.size,
      bytesReceived: 0,
      startTime,
      capturedSilently: true,
    });
    notifySilentDownloadListeners();

    const result = await uploadPullStreamToBridge({
      transferId,
      filename,
      expectedBytes: meta.size,
      signal: abortController.signal,
      readNextChunk: async (offset) => {
        const chunkRes = await cdp.sendRaw<{
          result?: { value?: { base64: string; byteLength: number; eof: boolean } };
          exceptionDetails?: any;
        }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId: holderObjectId,
            functionDeclaration: 'function(o, l) { return this.readChunk(o, l); }',
            arguments: [{ value: offset }, { value: DOWNLOAD_CHUNK_BYTES }],
            awaitPromise: true,
            returnByValue: true,
          },
          undefined,
          30_000,
        );
        if (chunkRes?.exceptionDetails) {
          throw new Error(cdp.formatException(chunkRes.exceptionDetails));
        }
        const val = chunkRes?.result?.value;
        if (!val || typeof val !== 'object') {
          throw new Error('In-tab download data is no longer available');
        }
        const bytes = val.base64 ? base64ToBytes(val.base64) : new Uint8Array(0);
        if (typeof val.byteLength === 'number' && bytes.byteLength !== val.byteLength) {
          throw new Error(`In-tab chunk length mismatch (expected ${val.byteLength}, got ${bytes.byteLength})`);
        }
        return { bytes, eof: val.eof === true };
      },
      onProgress: (bytesReceived) => {
        const cur = state.downloads.get(downloadId);
        if (cur && cur.state === 'in_progress') putDownload({ ...cur, bytesReceived });
      },
    });

    return finalizeSilentDownloadRecord({ downloadId, url, finalUrl, mime, startTime, result });
  } catch (error) {
    failSilentDownloadRecord(downloadId, error);
    throw error;
  } finally {
    clearDeadline();
    if (holderObjectId) {
      await cdp.sendRaw(tabId, 'Runtime.releaseObject', { objectId: holderObjectId }, undefined, 2_000).catch(() => undefined);
    }
    activeSilentDownloads.delete(downloadId);
    guard?.activeControllers.delete(abortController);
  }
}

// ============================================================================
// Bridge HTTP Uploader (HTTP/1.1 Safe: Single-Shot or Sequential Chunk POSTs)
// ============================================================================

function requireUploadToken(): string {
  if (!state.uploadToken) {
    throw new Error('Bridge upload token unavailable (extension is not connected to bridge server)');
  }
  return state.uploadToken;
}

function bridgeBaseUrl(): string {
  return `http://127.0.0.1:${state.port}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function parseBridgeResponse<T = Record<string, unknown>>(
  response: Response,
  requiredFields: readonly string[] = [],
): Promise<T> {
  const text = await response.text().catch(() => '');
  let parsed: any;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok || !parsed || parsed.ok !== true) {
    throw new Error(parsed?.error || `Bridge download upload failed (HTTP ${response.status})`);
  }
  for (const field of requiredFields) {
    if (parsed[field] === undefined) {
      throw new Error(`Bridge download upload returned malformed response (missing "${field}")`);
    }
  }
  return parsed as T;
}

async function uploadBytesToBridge(options: {
  transferId?: string;
  filename: string;
  bytes: Uint8Array;
  signal: AbortSignal;
}): Promise<BridgeUploadResult> {
  assertNotPaused();
  if (options.signal.aborted) throw new Error('Download aborted');
  if (options.bytes.byteLength > MAX_DOWNLOAD_BYTES) {
    throw new Error(`Download exceeds maximum size limit (${MAX_DOWNLOAD_BYTES} bytes)`);
  }

  if (options.bytes.byteLength <= SINGLE_SHOT_MAX_BYTES) {
    const token = requireUploadToken();
    const url = options.transferId
      ? `${bridgeBaseUrl()}/downloads/transfers/${encodeURIComponent(options.transferId)}`
      : `${bridgeBaseUrl()}/downloads/capture`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'X-DavBlu-Upload-Token': token,
        'X-DavBlu-Filename': encodeURIComponent(options.filename),
        'X-DavBlu-Expected-Bytes': String(options.bytes.byteLength),
      },
      body: toArrayBuffer(options.bytes),
      signal: options.signal,
    });
    return parseBridgeResponse<BridgeUploadResult>(response, ['savedPath', 'filename', 'fileSize']);
  }

  let offset = 0;
  return uploadPullStreamToBridge({
    transferId: options.transferId,
    filename: options.filename,
    expectedBytes: options.bytes.byteLength,
    signal: options.signal,
    readNextChunk: async () => {
      const end = Math.min(options.bytes.byteLength, offset + DOWNLOAD_CHUNK_BYTES);
      const slice = options.bytes.subarray(offset, end);
      offset = end;
      return { bytes: slice, eof: offset >= options.bytes.byteLength };
    },
  });
}

async function uploadPullStreamToBridge(options: {
  transferId?: string;
  filename: string;
  expectedBytes?: number;
  signal: AbortSignal;
  readNextChunk: (offset: number) => Promise<{ bytes: Uint8Array; eof: boolean }>;
  onProgress?: (bytesReceived: number) => void;
}): Promise<BridgeUploadResult> {
  const token = requireUploadToken();
  const base = bridgeBaseUrl();
  const encodedFilename = encodeURIComponent(options.filename);

  assertNotPaused();
  if (options.signal.aborted) throw new Error('Download aborted');

  const first = await options.readNextChunk(0);
  if (first.eof && first.bytes.byteLength <= SINGLE_SHOT_MAX_BYTES) {
    if (options.expectedBytes !== undefined && first.bytes.byteLength !== options.expectedBytes) {
      throw new Error(
        `Download truncated: expected ${options.expectedBytes} bytes, received ${first.bytes.byteLength}`,
      );
    }
    const res = await uploadBytesToBridge({
      transferId: options.transferId,
      filename: options.filename,
      bytes: first.bytes,
      signal: options.signal,
    });
    options.onProgress?.(first.bytes.byteLength);
    return res;
  }

  let captureId: string | undefined;
  const abortPath = (): string | undefined => {
    if (options.transferId) return `${base}/downloads/transfers/${encodeURIComponent(options.transferId)}/abort`;
    if (captureId) return `${base}/downloads/capture/${encodeURIComponent(captureId)}/abort`;
    return undefined;
  };

  try {
    if (!options.transferId) {
      const initRes = await fetch(`${base}/downloads/capture`, {
        method: 'POST',
        headers: {
          'X-DavBlu-Upload-Token': token,
          'X-DavBlu-Chunked': '1',
          'X-DavBlu-Filename': encodedFilename,
        },
        signal: options.signal,
      });
      const initJson = await parseBridgeResponse<{ ok: true; captureId: string }>(initRes, ['captureId']);
      captureId = initJson.captureId;
    }

    const chunkEndpoint = options.transferId
      ? `${base}/downloads/transfers/${encodeURIComponent(options.transferId)}/chunk`
      : `${base}/downloads/capture/${encodeURIComponent(captureId!)}/chunk`;
    const finishEndpoint = options.transferId
      ? `${base}/downloads/transfers/${encodeURIComponent(options.transferId)}/finish`
      : `${base}/downloads/capture/${encodeURIComponent(captureId!)}/finish`;

    let seq = 0;
    let totalBytes = 0;
    let current = first;

    for (;;) {
      assertNotPaused();
      if (options.signal.aborted) throw new Error('Download aborted');

      if (current.bytes.byteLength > 0) {
        totalBytes += current.bytes.byteLength;
        if (totalBytes > MAX_DOWNLOAD_BYTES) {
          throw new Error(`Download exceeds maximum size limit (${MAX_DOWNLOAD_BYTES} bytes)`);
        }
        const chunkHeaders: Record<string, string> = {
          'X-DavBlu-Upload-Token': token,
          'X-DavBlu-Seq': String(seq++),
        };
        if (seq === 1) chunkHeaders['X-DavBlu-Filename'] = encodedFilename;
        const chunkRes = await fetch(chunkEndpoint, {
          method: 'POST',
          headers: chunkHeaders,
          body: toArrayBuffer(current.bytes),
          signal: options.signal,
        });
        await parseBridgeResponse(chunkRes);
        options.onProgress?.(totalBytes);
      }

      if (current.eof) break;
      current = await options.readNextChunk(totalBytes);
    }

    assertNotPaused();
    if (options.signal.aborted) throw new Error('Download aborted');

    if (options.expectedBytes !== undefined && totalBytes !== options.expectedBytes) {
      throw new Error(`Download truncated: expected ${options.expectedBytes} bytes, received ${totalBytes}`);
    }

    const finishRes = await fetch(finishEndpoint, {
      method: 'POST',
      headers: {
        'X-DavBlu-Upload-Token': token,
        'X-DavBlu-Filename': encodedFilename,
        'X-DavBlu-Expected-Bytes': String(totalBytes),
      },
      signal: options.signal,
    });
    return await parseBridgeResponse<BridgeUploadResult>(finishRes, ['savedPath', 'filename', 'fileSize']);
  } catch (error) {
    const path = abortPath();
    if (path && state.uploadToken) {
      void fetch(path, {
        method: 'POST',
        headers: { 'X-DavBlu-Upload-Token': state.uploadToken },
      }).catch(() => undefined);
    }
    throw error;
  }
}

// ============================================================================
// DownloadInfo Bookkeeping
// ============================================================================

function markSilentDownloadClaimed(downloadId: number): void {
  const meta = silentDownloadMeta.get(downloadId);
  if (meta) meta.claimed = true;
}

function finalizeSilentDownloadRecord(args: {
  downloadId: number;
  url: string;
  finalUrl?: string;
  mime?: string;
  startTime: string;
  result: BridgeUploadResult;
}): DownloadInfo {
  const info: DownloadInfo = {
    id: args.downloadId,
    url: args.url,
    finalUrl: args.finalUrl,
    filename: args.result.savedPath,
    mime: args.mime,
    state: 'complete',
    fileSize: args.result.fileSize,
    bytesReceived: args.result.fileSize,
    startTime: args.startTime,
    endTime: new Date().toISOString(),
    savedPath: args.result.savedPath,
    ...(args.result.captureId ? { captureId: args.result.captureId } : {}),
    capturedSilently: true,
  };
  putDownload(info);
  notifySilentDownloadListeners();
  return info;
}

function failSilentDownloadRecord(downloadId: number, error: unknown): void {
  const existing = state.downloads.get(downloadId);
  if (existing && existing.state === 'in_progress') {
    putDownload({
      ...existing,
      state: 'interrupted',
      error: errorMessage(error),
      endTime: new Date().toISOString(),
    });
    notifySilentDownloadListeners();
  }
}

function resolveLateMatchingWaiter(tabId: number, info: DownloadInfo, parentTabId?: number): void {
  const waiter = claimMatchingWaiter(
    tabId,
    {
      filename: info.filename,
      url: info.finalUrl || info.url,
    },
    parentTabId,
  );
  if (waiter) {
    markSilentDownloadClaimed(info.id);
    waiter.resolve(info);
  }
}

// ============================================================================
// Test helpers
// ============================================================================

export function getGuardCountForTests(): number {
  return guards.size;
}

export function resetDownloadGuardForTests(): void {
  guardGeneration++;
  for (const guard of guards.values()) {
    clearTimeout(guard.idleTimer);
    for (const waiter of guard.explicitWaiters) clearTimeout(waiter.timer);
  }
  for (const waiter of globalWaiters) clearTimeout(waiter.timer);
  guards.clear();
  recentlyClosedPopups.clear();
  globalWaiters.length = 0;
  knownTabs.clear();
  suppressedDownloadIds.clear();
  activeSilentDownloads.clear();
  silentDownloadMeta.clear();
  silentDownloadListeners.clear();
  pendingAgentTabCreations.length = 0;
  for (const unsub of cdpUnsubscribers) unsub();
  cdpUnsubscribers = [];
  isAgentBusy = () => false;
  initialized = false;
  knownTabsSeeded = false;
  seedingKnownTabs = undefined;
}
