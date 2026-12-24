import {
  DEFAULT_CURSOR_IDLE_TIMEOUT_MS,
  DEFAULT_PORT,
  MAX_CONSOLE_ENTRIES,
  MAX_DOWNLOAD_ENTRIES,
  MAX_NETWORK_ENTRIES,
  MAX_RECENT_ACTIONS,
} from '@davblu/chrome-shared';
import type {
  ActionLogEntry,
  BrowserBrand,
  ConsoleEntry,
  CursorSettings,
  DialogInfo,
  DownloadInfo,
  NetworkEntry,
} from '@davblu/chrome-shared';

export type AutoDialogAction = 'accept' | 'dismiss' | 'none';

const MAX_CURSOR_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_CURSOR_SETTINGS: CursorSettings = {
  visible: true,
  showHud: true,
  showEdgeGlow: true,
  showTabTitle: true,
  animationSpeed: 1,
  idleTimeoutMs: DEFAULT_CURSOR_IDLE_TIMEOUT_MS,
};

export const state = {
  // Persisted in chrome.storage.local
  browserId: '',
  port: DEFAULT_PORT as number,
  token: '',
  paused: false,
  cursorSettings: { ...DEFAULT_CURSOR_SETTINGS } as CursorSettings,

  // In-memory, per tab
  cursorPos: new Map<number, { x: number; y: number }>(),
  consoleLogs: new Map<number, ConsoleEntry[]>(),
  networkRequests: new Map<number, Map<string, NetworkEntry>>(),
  dialogs: new Map<number, DialogInfo>(),
  autoDialogAction: new Map<number, AutoDialogAction>(),

  // In-memory, global
  uploadToken: '',
  downloads: new Map<number, DownloadInfo>(),
  recentActions: [] as ActionLogEntry[],
  browserBrand: 'Unknown' as BrowserBrand,
  nativeHostStatus: 'unknown',
  lastError: undefined as string | undefined,
};

let loading: Promise<void> | undefined;

/** Loads persisted settings once per service worker lifetime; later calls share the same promise. */
export function loadSettings(): Promise<void> {
  loading ??= (async () => {
    const stored = await chrome.storage.local.get([
      'browserId',
      'port',
      'token',
      'paused',
      'cursorSettings',
    ]);
    if (isValidPort(stored.port)) state.port = stored.port;
    if (typeof stored.token === 'string') state.token = stored.token;
    if (typeof stored.paused === 'boolean') state.paused = stored.paused;
    applyCursorSettings(stored.cursorSettings as Partial<CursorSettings> | undefined);
    if (typeof stored.browserId === 'string' && stored.browserId) {
      state.browserId = stored.browserId;
    } else {
      state.browserId = crypto.randomUUID();
      await chrome.storage.local.set({ browserId: state.browserId });
    }
  })();
  return loading;
}

export async function saveSettings(): Promise<void> {
  await chrome.storage.local.set({
    browserId: state.browserId,
    port: state.port,
    token: state.token,
    paused: state.paused,
    cursorSettings: state.cursorSettings,
  });
}

export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Merges only well-formed fields into the current cursor settings. */
export function applyCursorSettings(patch: Partial<CursorSettings> | undefined): void {
  if (!patch || typeof patch !== 'object') return;
  const next = { ...state.cursorSettings };
  if (typeof patch.visible === 'boolean') next.visible = patch.visible;
  if (typeof patch.showHud === 'boolean') next.showHud = patch.showHud;
  if (typeof patch.showEdgeGlow === 'boolean') next.showEdgeGlow = patch.showEdgeGlow;
  if (typeof patch.showTabTitle === 'boolean') next.showTabTitle = patch.showTabTitle;
  if (typeof patch.animationSpeed === 'number' && Number.isFinite(patch.animationSpeed)) {
    next.animationSpeed = Math.min(10, Math.max(0.1, patch.animationSpeed));
  }
  if (typeof patch.idleTimeoutMs === 'number' && Number.isFinite(patch.idleTimeoutMs)) {
    next.idleTimeoutMs = Math.round(Math.min(MAX_CURSOR_IDLE_TIMEOUT_MS, Math.max(0, patch.idleTimeoutMs)));
  }
  state.cursorSettings = next;
}

export function pushActionLog(entry: Omit<ActionLogEntry, 'id' | 'timestamp'>): string {
  const id = crypto.randomUUID();
  state.recentActions.push({ id, timestamp: Date.now(), ...entry });
  if (state.recentActions.length > MAX_RECENT_ACTIONS) {
    state.recentActions.splice(0, state.recentActions.length - MAX_RECENT_ACTIONS);
  }
  return id;
}

export function updateActionLog(id: string, patch: Partial<Omit<ActionLogEntry, 'id'>>): void {
  const entry = state.recentActions.find((candidate) => candidate.id === id);
  if (entry) Object.assign(entry, patch);
}

let nextConsoleId = 1;
let silentDownloadId = 0;

/** Negative integer namespace so silent downloads can never collide with Chrome's positive IDs. */
export function nextSilentDownloadId(): number {
  return --silentDownloadId;
}

export function pushConsoleEntry(tabId: number, entry: Omit<ConsoleEntry, 'id'>): void {
  let entries = state.consoleLogs.get(tabId);
  if (!entries) state.consoleLogs.set(tabId, (entries = []));
  entries.push({ id: nextConsoleId++, ...entry });
  if (entries.length > MAX_CONSOLE_ENTRIES) entries.splice(0, entries.length - MAX_CONSOLE_ENTRIES);
}

export function putNetworkEntry(tabId: number, entry: NetworkEntry): void {
  let entries = state.networkRequests.get(tabId);
  if (!entries) state.networkRequests.set(tabId, (entries = new Map()));
  entries.set(entry.requestId, entry);
  trimMap(entries, MAX_NETWORK_ENTRIES);
}

export function putDownload(info: DownloadInfo): void {
  state.downloads.set(info.id, info);
  trimMap(state.downloads, MAX_DOWNLOAD_ENTRIES);
}

/** Maps iterate in insertion order, so the first keys are the oldest entries. */
function trimMap<K>(map: Map<K, unknown>, max: number): void {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
}

export function clearTabState(tabId: number): void {
  state.cursorPos.delete(tabId);
  state.consoleLogs.delete(tabId);
  state.networkRequests.delete(tabId);
  state.dialogs.delete(tabId);
  state.autoDialogAction.delete(tabId);
}
