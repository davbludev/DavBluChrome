import { HEARTBEAT_INTERVAL_MS, NATIVE_HOST_NAME, PROTOCOL_VERSION, stripTabTitleIndicator } from '@davblu/chrome-shared';
import type {
  AgentIdentity,
  BrowserBrand,
  ExtensionCommandName,
  ExtensionToHubMessage,
  HubToExtensionMessage,
} from '@davblu/chrome-shared';
import { askOffscreen } from './browser.js';
import { errorMessage } from './cdp.js';
import * as downloadGuard from './download-guard.js';
import { reloadIfOutdated } from './self-reload.js';
import { isValidPort, loadSettings, saveSettings, state } from './state.js';

export type CommandDispatcher = (
  command: ExtensionCommandName,
  params: Record<string, unknown>,
  agent: AgentIdentity,
) => Promise<unknown>;

const KEEPALIVE_ALARM = 'davblu-keepalive';
const BACKOFF_MS = [1_000, 2_000, 5_000, 8_000];
const CONNECT_TIMEOUT_MS = 10_000;
/** The hub pings every HEARTBEAT_INTERVAL_MS; a longer silence means the socket is dead. */
const SILENCE_LIMIT_MS = HEARTBEAT_INTERVAL_MS * 3;
/** Minimum pause between automatic attempts to launch the server through the native host. */
const NATIVE_RETRY_MS = 60_000;
const NATIVE_REPLY_TIMEOUT_MS = 15_000;
const UNKNOWN_AGENT: AgentIdentity = { agentId: 'unknown', agentName: 'Agent', color: '#38BDF8' };

let dispatch: CommandDispatcher = async () => {
  throw new Error('Extension is still starting');
};
let socket: WebSocket | undefined;
let welcomed = false;
let attempts = 0;
let lastMessageAt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let connectTimer: ReturnType<typeof setTimeout> | undefined;

export function isConnected(): boolean {
  return welcomed && socket?.readyState === WebSocket.OPEN;
}

/** Starts the connection. Must run synchronously at service worker startup to catch the alarm. */
export function start(dispatcher: CommandDispatcher): void {
  dispatch = dispatcher;
  // Timers die with an idle service worker; the alarm wakes it up again.
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM) void keepAlive();
  });
  void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  void loadSettings().then(async () => {
    state.browserBrand = await detectBrand();
    connect();
  });
}

async function keepAlive(): Promise<void> {
  await loadSettings();
  if (socket?.readyState === WebSocket.OPEN && Date.now() - lastMessageAt > SILENCE_LIMIT_MS) reconnect();
  else connect();
}

// ============================================================================
// Browser detection
// ============================================================================

async function detectBrand(): Promise<BrowserBrand> {
  const { userAgentData } = navigator as Navigator & { userAgentData?: { brands?: Array<{ brand: string }> } };
  const brands = (userAgentData?.brands ?? []).map(({ brand }) => brand);
  const has = (name: string) => brands.some((brand) => brand.includes(name));
  if (has('Brave')) return 'Brave';
  if (has('Edge') || /\bEdg\//.test(navigator.userAgent)) return 'Edge';
  // Brave can present itself as Chrome; only a document context exposes navigator.brave reliably.
  const isBrave = await askOffscreen<{ isBrave: boolean }>({ type: 'DETECT_BRAVE' }).then(
    (response) => response.isBrave,
    () => false,
  );
  if (isBrave) return 'Brave';
  if (has('Google Chrome')) return 'Chrome';
  if (has('Chromium')) return 'Chromium';
  return 'Unknown';
}

// ============================================================================
// WebSocket
// ============================================================================

function send(message: ExtensionToHubMessage, target = socket): void {
  if (target?.readyState === WebSocket.OPEN) target.send(JSON.stringify(message));
}

function connect(): void {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;

  let current: WebSocket;
  try {
    current = new WebSocket(`ws://127.0.0.1:${state.port}/extension`);
  } catch (error) {
    state.lastError = errorMessage(error);
    scheduleReconnect();
    return;
  }
  socket = current;
  // Covers both a port that accepts but never answers, and a hub that never says welcome.
  connectTimer = setTimeout(() => {
    state.lastError = `No welcome from the bridge server on port ${state.port}`;
    current.close();
    onClosed(current);
  }, CONNECT_TIMEOUT_MS);

  current.onopen = () => {
    lastMessageAt = Date.now();
    send(
      {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        browserId: state.browserId,
        browserName: state.browserBrand,
        userAgent: navigator.userAgent,
        extensionVersion: chrome.runtime.getManifest().version,
        paused: state.paused,
        ...(state.token ? { token: state.token } : {}),
      },
      current,
    );
  };
  current.onmessage = (event) => {
    lastMessageAt = Date.now();
    void onMessage(current, event.data);
  };
  current.onclose = (event) => {
    if (socket !== current) return;
    if (event.reason) state.lastError = `Bridge server closed the connection: ${event.reason}`;
    else if (!welcomed) state.lastError = `Cannot reach the bridge server on port ${state.port}`;
    onClosed(current);
  };
}

function onClosed(closed: WebSocket): void {
  if (socket !== closed) return;
  socket = undefined;
  welcomed = false;
  state.uploadToken = '';
  downloadGuard.disarmAll(new Error('Disconnected from bridge server'));
  clearTimeout(connectTimer);
  scheduleReconnect();
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  const delay = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)];
  attempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect();
  }, delay);
  if (!nativePort && Date.now() - lastNativeAttempt > NATIVE_RETRY_MS) void ensureNativeServer();
}

/** Drops the current connection, if any, and connects right away with the current settings. */
export function reconnect(): void {
  const previous = socket;
  socket = undefined;
  welcomed = false;
  state.uploadToken = '';
  downloadGuard.disarmAll(new Error('Reconnecting to bridge server'));
  attempts = 0;
  clearTimeout(connectTimer);
  previous?.close();
  connect();
}

async function onMessage(source: WebSocket, data: unknown): Promise<void> {
  let message: HubToExtensionMessage;
  try {
    message = JSON.parse(String(data)) as HubToExtensionMessage;
  } catch {
    console.warn('[davblu] ignoring malformed message from the bridge server');
    return;
  }
  switch (message.type) {
    case 'welcome':
      clearTimeout(connectTimer);
      welcomed = true;
      state.uploadToken = message.uploadToken ?? '';
      attempts = 0;
      state.lastError = undefined;
      await broadcastStateUpdate();
      // An update restarts the server after the build, so a new connection is when dist/ may have changed.
      await reloadIfOutdated();
      break;
    case 'ping':
      send({ type: 'pong', timestamp: message.timestamp, ...(await describeBrowser()) }, source);
      break;
    case 'command':
      await runCommand(source, message);
      break;
  }
}

async function runCommand(
  source: WebSocket,
  { id, command, params, agent }: Extract<HubToExtensionMessage, { type: 'command' }>,
): Promise<void> {
  try {
    const result = await dispatch(command, params ?? {}, agent ?? UNKNOWN_AGENT);
    send({ type: 'response', id, ok: true, result }, source);
  } catch (error) {
    send({ type: 'response', id, ok: false, error: errorMessage(error) }, source);
  }
}

export async function describeBrowser() {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  return {
    paused: state.paused,
    tabCount: tabs.length,
    activeTabUrl: active?.url,
    activeTabTitle: active?.title !== undefined ? stripTabTitleIndicator(active.title) : undefined,
  };
}

/** Tells the hub about a pause or resume right away instead of with the next pong. */
export async function broadcastStateUpdate(): Promise<void> {
  send({ type: 'state_update', ...(await describeBrowser()) });
}

// ============================================================================
// Native messaging: launches the bridge server on demand
// ============================================================================

interface NativeReply {
  ok?: boolean;
  port?: number;
  token?: string;
  error?: string;
}

let nativePort: chrome.runtime.Port | undefined;
let nativeRequest: Promise<NativeReply> | undefined;
let lastNativeAttempt = 0;

/** Asks the native host to make sure the bridge server runs. Never rejects. */
export function ensureNativeServer(): Promise<NativeReply> {
  nativeRequest ??= requestNativeServer().finally(() => {
    nativeRequest = undefined;
  });
  return nativeRequest;
}

async function requestNativeServer(): Promise<NativeReply> {
  lastNativeAttempt = Date.now();
  state.nativeHostStatus = 'connecting';
  const reply = await new Promise<NativeReply>((resolve) => {
    const timer = setTimeout(
      () => resolve({ ok: false, error: 'Native host did not answer' }),
      NATIVE_REPLY_TIMEOUT_MS,
    );
    const finish = (value: NativeReply) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      const port = (nativePort ??= openNativePort());
      port.onMessage.addListener(finish);
      port.onDisconnect.addListener(() => {
        finish({ ok: false, error: chrome.runtime.lastError?.message ?? 'Native host disconnected' });
      });
      port.postMessage({ type: 'ensure_server' });
    } catch (error) {
      nativePort = undefined;
      finish({ ok: false, error: errorMessage(error) });
    }
  });

  if (!reply.ok) {
    const missing = /not found|forbidden/i.test(reply.error ?? '');
    state.nativeHostStatus = missing ? 'not installed' : `error: ${reply.error ?? 'unknown'}`;
    return { ...reply, ok: false };
  }
  state.nativeHostStatus = 'connected';
  const port = isValidPort(reply.port) ? reply.port : state.port;
  const token = reply.token || state.token;
  const changed = port !== state.port || token !== state.token;
  if (changed) {
    state.port = port;
    state.token = token;
    await saveSettings();
  }
  if (changed || !isConnected()) reconnect();
  return reply;
}

/** Stays open after the request, so the host can tell that the browser is alive. */
function openNativePort(): chrome.runtime.Port {
  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // Reading it marks the error as handled.
    if (nativePort !== port) return;
    nativePort = undefined;
    // A pending request reports the reason itself; otherwise plain WebSocket polling carries on.
    if (!nativeRequest) state.nativeHostStatus = 'disconnected';
  });
  return port;
}
