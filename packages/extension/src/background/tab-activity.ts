import { DEFAULT_CURSOR_IDLE_TIMEOUT_MS } from '@davblu/chrome-shared';
import type { AgentIdentity, ContentMessage, ElementTarget, ExtensionCommandName } from '@davblu/chrome-shared';
import { hasTarget, resolveTabId } from './actions.js';
import * as cdp from './cdp.js';
import { state } from './state.js';

interface TabActivityEntry {
  inFlight: number;
  agent: AgentIdentity;
  actionLabel: string;
  lastActiveAt: number;
}

const tabActivity = new Map<number, TabActivityEntry>();

/** CDP input reaches page listeners slightly after the command that sent it returns. */
const INPUT_SETTLE_MS = 1_000;

const TAB_CREATING_ACTIONS = new Set(['open', 'duplicate', 'new_window']);

export function commandActivityLabel(
  command: ExtensionCommandName,
  params: Record<string, unknown>,
): string | undefined {
  switch (command) {
    case 'list_tabs':
    case 'downloads':
    case 'get_status':
    case 'set_paused':
    case 'set_cursor_settings':
      return undefined;
    case 'download_file':
      return hasTarget(params as ElementTarget) || typeof params.tabId === 'number' ? 'Downloading' : undefined;
    case 'manage_tab': {
      switch (params.action) {
        case 'open':
          return 'Opening tab';
        case 'reload':
          return 'Reloading';
        case 'activate':
          return 'Activating tab';
        case 'duplicate':
          return 'Duplicating tab';
        case 'new_window':
          return 'Opening window';
        case 'close':
        case 'resize_window':
        default:
          return undefined;
      }
    }
    case 'navigate':
      return 'Navigating';
    case 'wait_for':
      return 'Waiting';
    case 'snapshot':
      return 'Inspecting page';
    case 'screenshot':
      return 'Capturing screen';
    case 'get_page_content':
      return 'Reading page';
    case 'list_frames':
      return 'Listing frames';
    case 'print_pdf':
      return 'Printing PDF';
    case 'click':
      return 'Clicking';
    case 'hover':
      return 'Hovering';
    case 'type_text':
      return 'Typing';
    case 'press_key':
      return 'Pressing key';
    case 'scroll':
      return 'Scrolling';
    case 'drag_and_drop':
      return 'Dragging';
    case 'form_control':
      return 'Updating form';
    case 'handle_dialog':
      return 'Handling dialog';
    case 'upload_file':
      return 'Uploading file';
    case 'evaluate_js':
      return 'Running script';
    case 'console_logs':
      return 'Reading console';
    case 'network_requests':
      return 'Reading network';
    case 'cookies':
      return typeof params.tabId === 'number' ? 'Updating cookies' : undefined;
    case 'web_storage':
      return 'Accessing storage';
    case 'emulate':
      return 'Emulating device';
    case 'clipboard':
      return typeof params.tabId === 'number' ? 'Using clipboard' : undefined;
  }
}

export function isReadOnlyCommand(
  command: ExtensionCommandName,
  params: Record<string, unknown>,
): boolean {
  switch (command) {
    case 'snapshot':
    case 'screenshot':
    case 'get_page_content':
    case 'list_frames':
    case 'print_pdf':
    case 'wait_for':
    case 'console_logs':
    case 'network_requests':
      return true;
    case 'handle_dialog':
      return params.action === 'status';
    case 'cookies':
      return params.action === 'get';
    case 'web_storage':
      return params.action === 'get' || params.action === 'get_all';
    default:
      return false;
  }
}

export async function resolveActivityTabId(
  command: ExtensionCommandName,
  params: Record<string, unknown>,
): Promise<number | undefined> {
  if (!commandActivityLabel(command, params)) return undefined;
  if (command === 'manage_tab' && TAB_CREATING_ACTIONS.has(String(params.action))) return undefined;
  if (typeof params.tabId === 'number') return params.tabId;
  return resolveTabId(undefined).catch(() => undefined);
}

function buildStatusMessage(entry: TabActivityEntry): ContentMessage {
  return {
    type: 'CURSOR_STATUS',
    actionLabel: entry.actionLabel,
    agent: entry.agent,
    paused: state.paused,
    settings: state.cursorSettings,
    busy: entry.inFlight > 0,
  };
}

function sendLiveActivity(tabId: number, allowInject: boolean): void {
  const entry = tabActivity.get(tabId);
  if (!entry) return;
  void chrome.tabs.sendMessage(tabId, buildStatusMessage(entry), { frameId: 0 }).catch(async () => {
    if (!allowInject) return;
    if (!(await cdp.ensureContentScript(tabId))) return;
    // Re-read live entry so a fast command finishing during injection never sends a stale busy: true
    // and a cleared/detached tab is never resurrected.
    const current = tabActivity.get(tabId);
    if (!current) return;
    cdp.notifyContent(tabId, buildStatusMessage(current));
  });
}

export function beginTabActivity(tabId: number, agent: AgentIdentity, actionLabel: string): void {
  const existing = tabActivity.get(tabId);
  tabActivity.set(tabId, {
    inFlight: (existing?.inFlight ?? 0) + 1,
    agent,
    actionLabel,
    lastActiveAt: Date.now(),
  });
  sendLiveActivity(tabId, true);
}

export function endTabActivity(tabId: number): void {
  const existing = tabActivity.get(tabId);
  if (!existing) return;
  existing.inFlight = Math.max(0, existing.inFlight - 1);
  existing.lastActiveAt = Date.now();
  sendLiveActivity(tabId, false);
}

export function markTabActivity(tabId: number, agent: AgentIdentity, actionLabel: string): void {
  const existing = tabActivity.get(tabId);
  tabActivity.set(tabId, {
    inFlight: existing?.inFlight ?? 0,
    agent,
    actionLabel,
    lastActiveAt: Date.now(),
  });
  sendLiveActivity(tabId, true);
}

/** True while a command runs in the tab, and shortly after. */
export function isTabBusy(tabId: number): boolean {
  const entry = tabActivity.get(tabId);
  return !!entry && (entry.inFlight > 0 || Date.now() - entry.lastActiveAt < INPUT_SETTLE_MS);
}

export function clearTabActivity(tabId: number): void {
  tabActivity.delete(tabId);
}

export function syncTabOnComplete(tabId: number): void {
  const entry = tabActivity.get(tabId);
  if (entry) {
    const timeout = state.cursorSettings.idleTimeoutMs ?? DEFAULT_CURSOR_IDLE_TIMEOUT_MS;
    const active =
      entry.inFlight > 0 ||
      state.paused ||
      timeout <= 0 ||
      Date.now() - entry.lastActiveAt < timeout;
    if (active) {
      sendLiveActivity(tabId, true);
      return;
    }
    tabActivity.delete(tabId);
  }
  const { visible, showHud, showEdgeGlow, showTabTitle, idleTimeoutMs } = state.cursorSettings;
  if (
    !state.paused &&
    visible &&
    showHud &&
    showEdgeGlow !== false &&
    showTabTitle !== false &&
    idleTimeoutMs === DEFAULT_CURSOR_IDLE_TIMEOUT_MS
  ) {
    return;
  }
  cdp.notifyContent(tabId, {
    type: 'CURSOR_STATUS',
    paused: state.paused,
    settings: state.cursorSettings,
  });
}

export function resetTabActivityForTests(): void {
  tabActivity.clear();
}
