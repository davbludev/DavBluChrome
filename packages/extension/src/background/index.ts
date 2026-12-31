import { stripTabTitleIndicator } from '@davblu/chrome-shared';
import type {
  AgentIdentity,
  ContentMessage,
  CursorSettings,
  ExtensionCommandName,
  ExtensionCommandParamsMap,
} from '@davblu/chrome-shared';
import * as actions from './actions.js';
import * as browser from './browser.js';
import * as cdp from './cdp.js';
import * as downloadGuard from './download-guard.js';
import * as files from './files.js';
import * as snapshot from './snapshot.js';
import {
  applyCursorSettings,
  clearTabState,
  isValidPort,
  loadSettings,
  pushActionLog,
  saveSettings,
  state,
  updateActionLog,
} from './state.js';
import {
  beginTabActivity,
  clearTabActivity,
  commandActivityLabel,
  endTabActivity,
  isReadOnlyCommand,
  isTabBusy,
  markTabActivity,
  resolveActivityTabId,
  syncTabOnComplete,
} from './tab-activity.js';
import * as wsClient from './ws-client.js';

// ============================================================================
// Command dispatcher
// ============================================================================

type Handlers = {
  [K in ExtensionCommandName]: (params: ExtensionCommandParamsMap[K], agent: AgentIdentity) => Promise<unknown>;
};

const handlers: Handlers = {
  list_tabs: browser.handleListTabs,
  manage_tab: browser.handleManageTab,
  navigate: browser.handleNavigate,
  wait_for: browser.handleWaitFor,
  snapshot: snapshot.handleSnapshot,
  screenshot: snapshot.handleScreenshot,
  get_page_content: snapshot.handleGetPageContent,
  list_frames: snapshot.handleListFrames,
  print_pdf: snapshot.handlePrintPdf,
  click: actions.handleClick,
  hover: actions.handleHover,
  type_text: actions.handleTypeText,
  press_key: actions.handlePressKey,
  scroll: actions.handleScroll,
  drag_and_drop: actions.handleDragAndDrop,
  form_control: actions.handleFormControl,
  handle_dialog: actions.handleDialog,
  upload_file: files.handleUploadFile,
  download_file: files.handleDownloadFile,
  downloads: files.handleDownloads,
  evaluate_js: browser.handleEvaluateJs,
  console_logs: browser.handleConsoleLogs,
  network_requests: browser.handleNetworkRequests,
  cookies: browser.handleCookies,
  web_storage: browser.handleWebStorage,
  emulate: browser.handleEmulate,
  clipboard: browser.handleClipboard,
  get_status: getStatus,
  set_paused: async ({ paused }) => {
    if (paused === false && state.paused) {
      throw new Error('Only the user in the browser can resume after STOP was pressed.');
    }
    await setPaused(paused === true);
    return { ok: true, paused: state.paused };
  },
  set_cursor_settings: async (settings) => {
    await updateCursorSettings(settings);
    return { ok: true, cursorSettings: state.cursorSettings };
  },
};

/** One line for the activity log. Never includes typed text, values or clipboard content. */
function summarize(command: ExtensionCommandName, params: Record<string, any>): string {
  const short = (value: unknown) => {
    const text = String(value);
    return text.length > 80 ? `${text.slice(0, 79)}…` : text;
  };
  const target = (t: Record<string, any> = {}) => {
    if (t.x !== undefined && t.y !== undefined) return `(${Math.round(t.x)}, ${Math.round(t.y)})`;
    return short(t.ref ?? t.selector ?? (t.text !== undefined ? `"${t.text}"` : ''));
  };
  switch (command) {
    case 'manage_tab':
      return [params.action, params.url && short(params.url)].filter(Boolean).join(' ');
    case 'navigate':
      return params.url ? short(params.url) : String(params.action ?? 'goto');
    case 'type_text': {
      const { ref, selector, x, y } = params;
      return `${String(params.text ?? '').length} characters ${target({ ref, selector, x, y })}`.trim();
    }
    case 'press_key':
      return short(params.key);
    case 'drag_and_drop':
      return `${target(params.source)} → ${target(params.target)}`;
    case 'form_control':
      return params.fields ? `fill ${params.fields.length} field(s)` : `${params.action} ${target(params)}`;
    case 'upload_file':
      return `${params.paths?.length ?? 0} file(s) ${target(params)}`.trim();
    case 'download_file':
      return short(params.url ?? params.filenamePattern ?? (target(params) || 'next download'));
    case 'evaluate_js':
      return short(params.expression);
    case 'wait_for':
      return short(params.selector ?? params.text ?? params.textGone ?? params.urlContains ?? (params.networkIdle ? 'network idle' : `${params.delayMs ?? 0}ms`));
    case 'cookies':
    case 'web_storage':
      return [params.action, params.name ?? params.key].filter(Boolean).join(' ');
    case 'set_paused':
      return params.paused ? 'pause' : 'resume';
    case 'click':
    case 'hover':
    case 'scroll':
    case 'snapshot':
    case 'screenshot':
      return target(params) || params.to || 'page';
    default:
      return String(params.action ?? '');
  }
}

async function dispatch(
  command: ExtensionCommandName,
  params: Record<string, unknown>,
  agent: AgentIdentity,
): Promise<unknown> {
  await loadSettings();
  if (!Object.hasOwn(handlers, command)) throw new Error(`Unknown command "${String(command)}"`);
  const handler = handlers[command] as (params: unknown, agent: AgentIdentity) => Promise<unknown>;
  const logId = pushActionLog({
    agentName: agent.agentName,
    agentColor: agent.color,
    command,
    summary: summarize(command, params),
    tabId: typeof params.tabId === 'number' ? params.tabId : undefined,
    status: 'running',
  });
  const activityLabel = commandActivityLabel(command, params);
  const trackActivity = !!activityLabel && (!state.paused || isReadOnlyCommand(command, params));
  const activityTabId = trackActivity ? await resolveActivityTabId(command, params) : undefined;
  if (trackActivity && activityTabId !== undefined) {
    beginTabActivity(activityTabId, agent, activityLabel);
    downloadGuard.noteAgentActivity(activityTabId);
    browser.emulationLifetime.noteAgentActivity(activityTabId);
  }
  try {
    const result = await handler(params, agent);
    const tabId = (result as { tabId?: unknown } | undefined)?.tabId;
    if (trackActivity && activityTabId === undefined && typeof tabId === 'number') {
      markTabActivity(tabId, agent, activityLabel);
    }
    updateActionLog(logId, { status: 'ok', ...(typeof tabId === 'number' ? { tabId } : {}) });
    return result;
  } catch (error) {
    updateActionLog(logId, { status: 'error', error: cdp.errorMessage(error) });
    throw error;
  } finally {
    if (trackActivity && activityTabId !== undefined) {
      endTabActivity(activityTabId);
      downloadGuard.noteAgentActivity(activityTabId);
      browser.emulationLifetime.noteAgentActivity(activityTabId);
    }
  }
}

async function getStatus() {
  return {
    browserId: state.browserId,
    browserName: state.browserBrand,
    userAgent: navigator.userAgent,
    extensionVersion: chrome.runtime.getManifest().version,
    connected: wsClient.isConnected(),
    ...(await wsClient.describeBrowser()),
    cursorSettings: state.cursorSettings,
    attachedTabs: [...cdp.attachedTabs],
    nativeHostStatus: state.nativeHostStatus,
    lastError: state.lastError,
    recentActions: state.recentActions.slice(-20),
  };
}

// ============================================================================
// Shared state changes
// ============================================================================

async function broadcastToTabs(message: ContentMessage): Promise<void> {
  for (const tab of await chrome.tabs.query({})) {
    if (tab.id !== undefined) cdp.notifyContent(tab.id, message);
  }
}

async function setPaused(paused: boolean): Promise<void> {
  state.paused = paused; // First and synchronously: running actions check it between steps.
  if (paused) downloadGuard.disarmAll();
  await Promise.all([
    saveSettings(),
    broadcastToTabs({ type: 'CURSOR_STATUS', paused }),
    wsClient.broadcastStateUpdate(),
  ]);
}

async function updateCursorSettings(settings: Partial<CursorSettings>): Promise<void> {
  applyCursorSettings(settings);
  await Promise.all([
    saveSettings(),
    broadcastToTabs({ type: 'CURSOR_STATUS', settings: state.cursorSettings }),
  ]);
}

// ============================================================================
// Messages from the popup and the in-page HUD
// ============================================================================

type UiMessage =
  | { type: 'GET_POPUP_STATE' }
  | { type: 'USER_TOGGLE_PAUSE'; paused?: boolean }
  | { type: 'UPDATE_CURSOR_SETTINGS'; settings: Partial<CursorSettings> }
  | { type: 'UPDATE_CONNECTION_SETTINGS'; port?: number; token?: string }
  | { type: 'ENSURE_NATIVE_SERVER' }
  | { type: 'DETACH_TAB'; tabId: number };

const UI_MESSAGE_TYPES: ReadonlySet<string> = new Set<UiMessage['type']>([
  'GET_POPUP_STATE',
  'USER_TOGGLE_PAUSE',
  'UPDATE_CURSOR_SETTINGS',
  'UPDATE_CONNECTION_SETTINGS',
  'ENSURE_NATIVE_SERVER',
  'DETACH_TAB',
]);

async function handleUiMessage(message: UiMessage): Promise<unknown> {
  await loadSettings();
  switch (message.type) {
    case 'GET_POPUP_STATE': {
      const tabs = await Promise.all(
        [...cdp.attachedTabs].map((tabId) => chrome.tabs.get(tabId).catch(() => undefined)),
      );
      return {
        ok: true,
        connected: wsClient.isConnected(),
        browserName: state.browserBrand,
        browserId: state.browserId,
        port: state.port,
        token: state.token,
        paused: state.paused,
        cursorSettings: state.cursorSettings,
        attachedTabs: tabs.flatMap((tab) =>
          tab?.id !== undefined
            ? [{ tabId: tab.id, title: stripTabTitleIndicator(tab.title ?? ''), url: tab.url ?? '' }]
            : [],
        ),
        recentActions: state.recentActions,
        nativeHostStatus: state.nativeHostStatus,
        lastError: state.lastError,
      };
    }
    case 'USER_TOGGLE_PAUSE':
      await setPaused(typeof message.paused === 'boolean' ? message.paused : !state.paused);
      return { ok: true, paused: state.paused };
    case 'UPDATE_CURSOR_SETTINGS':
      await updateCursorSettings(message.settings);
      return { ok: true, cursorSettings: state.cursorSettings };
    case 'UPDATE_CONNECTION_SETTINGS': {
      const { port, token } = message;
      if (port !== undefined && !isValidPort(port)) throw new Error('Port must be an integer between 1 and 65535');
      if (port !== undefined) state.port = port;
      if (typeof token === 'string') state.token = token.trim();
      await saveSettings();
      wsClient.reconnect();
      return { ok: true };
    }
    case 'ENSURE_NATIVE_SERVER': {
      const reply = await wsClient.ensureNativeServer();
      // The reply may carry the auth token; the popup only needs the outcome.
      return { ok: reply.ok === true, error: reply.error, nativeHostStatus: state.nativeHostStatus };
    }
    case 'DETACH_TAB':
      await downloadGuard.disarmTab(message.tabId);
      await cdp.detach(message.tabId);
      clearTabActivity(message.tabId);
      cdp.notifyContent(message.tabId, { type: 'CURSOR_HIDE' });
      return { ok: true };
  }
}

// ============================================================================
// Startup: listeners must be registered synchronously for events to wake the worker
// ============================================================================

cdp.initCdpListeners(clearTabActivity);
cdp.onSessionForgotten((tabId) => browser.emulationLifetime.stop(tabId));
downloadGuard.initDownloadGuard(isTabBusy);
files.initDownloadListeners();

chrome.runtime.onMessage.addListener((message: UiMessage, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !UI_MESSAGE_TYPES.has(message?.type)) return false;
  // Content scripts share a process with web pages: from there only the HUD's STOP is accepted.
  const fromExtensionPage = sender.url?.startsWith(chrome.runtime.getURL('')) ?? false;
  if (!fromExtensionPage && message.type !== 'USER_TOGGLE_PAUSE') return false;
  handleUiMessage(message).then(respond, (error) => respond({ ok: false, error: cdp.errorMessage(error) }));
  return true;
});

chrome.tabs.onCreated.addListener((tab) => {
  downloadGuard.onTabCreated(tab);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  downloadGuard.onTabSpawned(details);
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  downloadGuard.onTabActivated(activeInfo);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  downloadGuard.forgetTab(tabId);
  cdp.forgetTab(tabId);
  clearTabActivity(tabId);
  clearTabState(tabId);
});

// New pages start with default HUD state; re-sync active/recent tabs or non-default settings.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  downloadGuard.onTabUpdated(tabId, change.url || tab?.pendingUrl);
  if (change.status !== 'complete') return;
  void loadSettings().then(() => syncTabOnComplete(tabId));
});

wsClient.start(dispatch);
