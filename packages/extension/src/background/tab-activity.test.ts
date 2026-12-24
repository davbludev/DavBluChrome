import { DEFAULT_CURSOR_IDLE_TIMEOUT_MS } from '@davblu/chrome-shared';
import type { AgentIdentity } from '@davblu/chrome-shared';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as cdp from './cdp.js';
import { state } from './state.js';
import {
  beginTabActivity,
  clearTabActivity,
  commandActivityLabel,
  endTabActivity,
  isReadOnlyCommand,
  markTabActivity,
  resetTabActivityForTests,
  resolveActivityTabId,
  syncTabOnComplete,
} from './tab-activity.js';

const AGENT: AgentIdentity = { agentId: 'a1', agentName: 'Tester', color: '#38BDF8' };

let sendMessage: ReturnType<typeof vi.fn>;
let ensureContentScriptSpy: MockInstance<typeof cdp.ensureContentScript>;
let notifyContentSpy: MockInstance<typeof cdp.notifyContent>;

beforeEach(() => {
  vi.useFakeTimers();
  resetTabActivityForTests();
  state.paused = false;
  state.cursorSettings = {
    visible: true,
    showHud: true,
    showEdgeGlow: true,
    showTabTitle: true,
    animationSpeed: 1,
    idleTimeoutMs: DEFAULT_CURSOR_IDLE_TIMEOUT_MS,
  };
  sendMessage = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('chrome', {
    tabs: {
      sendMessage,
      query: vi.fn(async () => [{ id: 77 }]),
    },
    windows: {
      getLastFocused: vi.fn(async () => ({ id: 1 })),
    },
  });
  ensureContentScriptSpy = vi.spyOn(cdp, 'ensureContentScript').mockResolvedValue(true);
  notifyContentSpy = vi.spyOn(cdp, 'notifyContent').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('commandActivityLabel', () => {
  it('returns undefined for non-tab commands and untargeted cookies/clipboard', () => {
    expect(commandActivityLabel('list_tabs', {})).toBeUndefined();
    expect(commandActivityLabel('downloads', {})).toBeUndefined();
    expect(commandActivityLabel('download_file', {})).toBeUndefined();
    expect(commandActivityLabel('download_file', { waitForClick: true })).toBeUndefined();
    expect(commandActivityLabel('get_status', {})).toBeUndefined();
    expect(commandActivityLabel('set_paused', {})).toBeUndefined();
    expect(commandActivityLabel('set_cursor_settings', {})).toBeUndefined();
    expect(commandActivityLabel('manage_tab', { action: 'close' })).toBeUndefined();
    expect(commandActivityLabel('manage_tab', { action: 'resize_window' })).toBeUndefined();
    expect(commandActivityLabel('cookies', { action: 'get' })).toBeUndefined();
    expect(commandActivityLabel('clipboard', { action: 'read' })).toBeUndefined();
  });

  it('returns labels for all tab-scoped commands', () => {
    expect(commandActivityLabel('manage_tab', { action: 'open' })).toBeTruthy();
    expect(commandActivityLabel('manage_tab', { action: 'reload' })).toBeTruthy();
    expect(commandActivityLabel('manage_tab', { action: 'activate' })).toBeTruthy();
    expect(commandActivityLabel('manage_tab', { action: 'duplicate' })).toBeTruthy();
    expect(commandActivityLabel('manage_tab', { action: 'new_window' })).toBeTruthy();
    expect(commandActivityLabel('navigate', {})).toBeTruthy();
    expect(commandActivityLabel('wait_for', {})).toBeTruthy();
    expect(commandActivityLabel('snapshot', {})).toBeTruthy();
    expect(commandActivityLabel('screenshot', {})).toBeTruthy();
    expect(commandActivityLabel('get_page_content', {})).toBeTruthy();
    expect(commandActivityLabel('list_frames', {})).toBeTruthy();
    expect(commandActivityLabel('print_pdf', {})).toBeTruthy();
    expect(commandActivityLabel('click', {})).toBeTruthy();
    expect(commandActivityLabel('hover', {})).toBeTruthy();
    expect(commandActivityLabel('type_text', {})).toBeTruthy();
    expect(commandActivityLabel('press_key', {})).toBeTruthy();
    expect(commandActivityLabel('scroll', {})).toBeTruthy();
    expect(commandActivityLabel('drag_and_drop', {})).toBeTruthy();
    expect(commandActivityLabel('form_control', {})).toBeTruthy();
    expect(commandActivityLabel('handle_dialog', {})).toBeTruthy();
    expect(commandActivityLabel('upload_file', {})).toBeTruthy();
    expect(commandActivityLabel('download_file', { tabId: 5 })).toBe('Downloading');
    expect(commandActivityLabel('download_file', { ref: 'e4' })).toBe('Downloading');
    expect(commandActivityLabel('download_file', { selector: 'a.download' })).toBe('Downloading');
    expect(commandActivityLabel('download_file', { x: 10, y: 20 })).toBe('Downloading');
    expect(commandActivityLabel('evaluate_js', {})).toBeTruthy();
    expect(commandActivityLabel('console_logs', {})).toBeTruthy();
    expect(commandActivityLabel('network_requests', {})).toBeTruthy();
    expect(commandActivityLabel('cookies', { action: 'get', tabId: 5 })).toBeTruthy();
    expect(commandActivityLabel('web_storage', { action: 'get' })).toBeTruthy();
    expect(commandActivityLabel('emulate', {})).toBeTruthy();
    expect(commandActivityLabel('clipboard', { action: 'write', tabId: 5 })).toBeTruthy();
  });
});

describe('isReadOnlyCommand', () => {
  it('classifies read-only commands accurately', () => {
    expect(isReadOnlyCommand('snapshot', {})).toBe(true);
    expect(isReadOnlyCommand('screenshot', {})).toBe(true);
    expect(isReadOnlyCommand('handle_dialog', { action: 'status' })).toBe(true);
    expect(isReadOnlyCommand('handle_dialog', { action: 'accept' })).toBe(false);
    expect(isReadOnlyCommand('cookies', { action: 'get' })).toBe(true);
    expect(isReadOnlyCommand('cookies', { action: 'set' })).toBe(false);
    expect(isReadOnlyCommand('web_storage', { action: 'get' })).toBe(true);
    expect(isReadOnlyCommand('web_storage', { action: 'get_all' })).toBe(true);
    expect(isReadOnlyCommand('web_storage', { action: 'set' })).toBe(false);
    expect(isReadOnlyCommand('click', {})).toBe(false);
  });
});

describe('resolveActivityTabId', () => {
  it('defers tab-creating manage_tab actions and resolves explicit or active tabId', async () => {
    expect(await resolveActivityTabId('manage_tab', { action: 'open' })).toBeUndefined();
    expect(await resolveActivityTabId('manage_tab', { action: 'duplicate' })).toBeUndefined();
    expect(await resolveActivityTabId('manage_tab', { action: 'new_window' })).toBeUndefined();
    expect(await resolveActivityTabId('click', { tabId: 42 })).toBe(42);
    expect(await resolveActivityTabId('list_tabs', {})).toBeUndefined();
  });
});

describe('in-flight activity & race-free injection', () => {
  it('keeps busy true across nested concurrent commands until the last ends', () => {
    beginTabActivity(10, AGENT, 'Inspecting page');
    beginTabActivity(10, AGENT, 'Reading page');
    expect(sendMessage).toHaveBeenLastCalledWith(
      10,
      expect.objectContaining({ type: 'CURSOR_STATUS', busy: true, actionLabel: 'Reading page' }),
      { frameId: 0 },
    );

    endTabActivity(10);
    expect(sendMessage).toHaveBeenLastCalledWith(
      10,
      expect.objectContaining({ type: 'CURSOR_STATUS', busy: true }),
      { frameId: 0 },
    );

    endTabActivity(10);
    expect(sendMessage).toHaveBeenLastCalledWith(
      10,
      expect.objectContaining({ type: 'CURSOR_STATUS', busy: false }),
      { frameId: 0 },
    );
  });

  it('re-reads live entry after injection so a fast command never sends stale busy: true', async () => {
    let resolveInject!: (ok: boolean) => void;
    ensureContentScriptSpy.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveInject = resolve;
      }),
    );
    sendMessage.mockRejectedValueOnce(new Error('No receiver'));

    beginTabActivity(12, AGENT, 'Snapshot');
    await Promise.resolve();
    endTabActivity(12);

    resolveInject(true);
    await vi.runAllTimersAsync();

    expect(notifyContentSpy).toHaveBeenCalledWith(
      12,
      expect.objectContaining({ type: 'CURSOR_STATUS', busy: false }),
    );
  });

  it('does not resurrect cleared tab activity after injection completes', async () => {
    let resolveInject!: (ok: boolean) => void;
    ensureContentScriptSpy.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveInject = resolve;
      }),
    );
    sendMessage.mockRejectedValueOnce(new Error('No receiver'));

    beginTabActivity(15, AGENT, 'Navigate');
    await Promise.resolve();
    clearTabActivity(15);

    resolveInject(true);
    await vi.runAllTimersAsync();

    expect(notifyContentSpy).not.toHaveBeenCalled();
  });
});

describe('syncTabOnComplete', () => {
  it('re-syncs active/recent tabs, drops expired entries, and syncs non-default settings', () => {
    markTabActivity(20, AGENT, 'Opening tab');
    sendMessage.mockClear();

    // Still within idleTimeoutMs
    vi.advanceTimersByTime(DEFAULT_CURSOR_IDLE_TIMEOUT_MS - 100);
    syncTabOnComplete(20);
    expect(sendMessage).toHaveBeenCalledWith(
      20,
      expect.objectContaining({ type: 'CURSOR_STATUS', agent: AGENT, busy: false }),
      { frameId: 0 },
    );

    // Expired with default settings: entry deleted and nothing sent
    sendMessage.mockClear();
    notifyContentSpy.mockClear();
    vi.advanceTimersByTime(200);
    syncTabOnComplete(20);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(notifyContentSpy).not.toHaveBeenCalled();

    // Non-default showEdgeGlow === false triggers plain settings sync
    state.cursorSettings.showEdgeGlow = false;
    syncTabOnComplete(21);
    expect(notifyContentSpy).toHaveBeenCalledWith(
      21,
      expect.objectContaining({
        type: 'CURSOR_STATUS',
        paused: false,
        settings: expect.objectContaining({ showEdgeGlow: false }),
      }),
    );
  });
});
