import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cdp from './cdp.js';
import {
  armTab,
  disarmAll,
  disarmTab,
  fetchUrlToBridge,
  forgetTab,
  getGuardCountForTests,
  handleDeterminingFilename,
  initDownloadGuard,
  lastAgentActionAt,
  noteAgentActivity,
  isSuppressedDownloadId,
  onTabActivated,
  onTabCreated,
  onTabSpawned,
  onTabUpdated,
  registerExplicitWaiter,
  resetDownloadGuardForTests,
  withAgentTabCreation,
} from './download-guard.js';
import { state } from './state.js';

type DebuggerEventListener = (
  source: { tabId?: number; sessionId?: string },
  method: string,
  params?: Record<string, unknown>,
) => void;

let debuggerEventListener: DebuggerEventListener | undefined;
let sendCommandMock: ReturnType<typeof vi.fn>;
let downloadsCancelMock: ReturnType<typeof vi.fn>;
let downloadsEraseMock: ReturnType<typeof vi.fn>;
let tabsQueryMock: ReturnType<typeof vi.fn>;
let tabsGetMock: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;
let agentBusy = false;

function makeDownloadItem(overrides: Partial<chrome.downloads.DownloadItem> = {}): chrome.downloads.DownloadItem {
  return {
    id: 101,
    url: 'https://cdn.example.com/files/report.zip',
    finalUrl: 'https://cdn.example.com/files/report.zip',
    referrer: 'https://app.example.com/export',
    filename: 'report.zip',
    incognito: false,
    danger: 'safe',
    mime: 'application/zip',
    startTime: new Date().toISOString(),
    state: 'in_progress',
    paused: false,
    canResume: false,
    bytesReceived: 0,
    totalBytes: 100,
    fileSize: 100,
    exists: true,
    ...overrides,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

beforeEach(() => {
  resetDownloadGuardForTests();
  state.paused = false;
  state.port = 19222;
  state.uploadToken = 'a'.repeat(64);
  state.downloads.clear();
  state.dialogs.clear();
  state.networkRequests.clear();
  cdp.attachedTabs.clear();
  debuggerEventListener = undefined;

  sendCommandMock = vi.fn(async (_target: unknown, method: string) => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
    if (method === 'Runtime.evaluate') return { result: { objectId: 'ctrl-1' } };
    return {};
  });
  downloadsCancelMock = vi.fn(async () => undefined);
  downloadsEraseMock = vi.fn(async () => []);
  tabsQueryMock = vi.fn(async () => [
    { id: 1, url: 'https://app.example.com/export', active: false },
    { id: 2, url: 'https://human.example.org/docs', active: true },
  ]);
  tabsGetMock = vi.fn(async (tabId: number) => ({
    id: tabId,
    url: tabId === 1 ? 'https://app.example.com/export' : 'https://human.example.org/docs',
    active: tabId === 2,
    incognito: false,
  }));

  vi.stubGlobal('chrome', {
    debugger: {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      sendCommand: sendCommandMock,
      onDetach: { addListener: vi.fn() },
      onEvent: {
        addListener: vi.fn((fn: DebuggerEventListener) => {
          debuggerEventListener = fn;
        }),
      },
    },
    downloads: {
      cancel: downloadsCancelMock,
      erase: downloadsEraseMock,
    },
    tabs: {
      query: tabsQueryMock,
      get: tabsGetMock,
      sendMessage: vi.fn(async () => ({ ok: true })),
    },
  });

  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);

  cdp.initCdpListeners();
  agentBusy = false;
  initDownloadGuard(() => agentBusy);
});

afterEach(() => {
  resetDownloadGuardForTests();
  cdp.attachedTabs.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Layer 3: onDeterminingFilename human sanctity & attribution', () => {
  it('calls suggest() synchronously and returns false for human downloads when unguarded or paused', () => {
    const suggest = vi.fn();
    const res = handleDeterminingFilename(makeDownloadItem(), suggest);
    expect(res).toBe(false);
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(downloadsCancelMock).not.toHaveBeenCalled();
  });

  it('does not hijack same-origin downloads when an active unguarded human tab shares the origin', async () => {
    tabsGetMock.mockResolvedValue({ id: 1, url: 'https://app.example.com/', active: false, incognito: false });
    cdp.attachedTabs.add(1);
    await armTab(1);
    onTabUpdated(2, 'https://app.example.com/dashboard');
    onTabActivated({ tabId: 2 });

    const suggest = vi.fn();
    const res = handleDeterminingFilename(
      makeDownloadItem({
        url: 'https://cdn.other.com/manual.pdf',
        finalUrl: 'https://cdn.other.com/manual.pdf',
        referrer: 'https://app.example.com/',
      }),
      suggest,
    );
    expect(res).toBe(false);
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(downloadsCancelMock).not.toHaveBeenCalled();
  });

  it('suppresses, cancels before suggest(), calls suggest() in finally, and replays attributed downloads', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);

    const waiter = registerExplicitWaiter({
      tabId: 1,
      transferId: 'tx-123',
      timeoutMs: 5_000,
    });

    const payloadBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
    fetchMock.mockImplementation(async (input: string) => {
      if (input === 'https://cdn.example.com/files/report.zip') {
        return new Response(payloadBytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="report.zip"',
          },
        });
      }
      if (input.includes('/downloads/transfers/tx-123')) {
        return new Response(
          JSON.stringify({
            ok: true,
            savedPath: 'C:/tmp/report.zip',
            filename: 'report.zip',
            fileSize: payloadBytes.byteLength,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    const order: string[] = [];
    downloadsCancelMock.mockImplementation(async () => {
      order.push('cancel');
    });
    const suggest = vi.fn(() => {
      order.push('suggest');
    });

    const handled = handleDeterminingFilename(makeDownloadItem({ id: 555 }), suggest);
    expect(handled).toBe(true);
    expect(isSuppressedDownloadId(555)).toBe(true);

    const info = await waiter.promise;
    expect(order).toEqual(['cancel', 'suggest']);
    expect(info.savedPath).toBe('C:/tmp/report.zip');
    expect(info.capturedSilently).toBe(true);
    expect(info.id).toBeLessThan(0);
    expect(state.downloads.has(555)).toBe(false);
  });

  it('calls suggest() in finally and skips duplicate replay if chrome.downloads.cancel fails', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    const waiter = registerExplicitWaiter({ tabId: 1, transferId: 'tx-cancel-fail', timeoutMs: 5_000 });
    const order: string[] = [];
    downloadsCancelMock.mockImplementation(async () => {
      order.push('cancel');
      throw new Error('simulated cancel error');
    });
    const suggest = vi.fn(() => {
      order.push('suggest');
    });

    const handled = handleDeterminingFilename(makeDownloadItem({ id: 556 }), suggest);
    expect(handled).toBe(true);

    await expect(waiter.promise).rejects.toThrow(/Failed to cancel native Chrome download 556/i);
    expect(order).toEqual(['cancel', 'suggest']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(isSuppressedDownloadId(556)).toBe(false);
  });

  it('does not intercept downloads when disconnected (empty uploadToken)', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    state.uploadToken = '';

    const suggest = vi.fn();
    const res = handleDeterminingFilename(makeDownloadItem({ id: 557 }), suggest);
    expect(res).toBe(false);
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(downloadsCancelMock).not.toHaveBeenCalled();
  });

  it('fails closed instead of using SW fetch when an incognito tab closed before replay', async () => {
    tabsGetMock.mockRejectedValueOnce(new Error('No tab with id 999'));
    await expect(
      fetchUrlToBridge({
        url: 'https://secret.example.com/private.pdf',
        tabId: 999,
        incognito: true,
      }),
    ).rejects.toThrow(/privacy context/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects HTML login-page replays when original MIME was non-HTML', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);

    const waiter = registerExplicitWaiter({ tabId: 1, transferId: 'tx-login', timeoutMs: 5_000 });
    fetchMock.mockResolvedValueOnce(
      new Response('<html><body>Please sign in</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    );

    const suggest = vi.fn();
    handleDeterminingFilename(makeDownloadItem({ id: 777, mime: 'application/zip' }), suggest);

    await expect(waiter.promise).rejects.toThrow(/returned HTML instead of expected "application\/zip"/i);
    expect(suggest).toHaveBeenCalledTimes(1);
  });
});

describe('Layer 2: CDP Fetch.requestPaused settlement', () => {
  it('settles responseErrorReason via Fetch.continueRequest', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    sendCommandMock.mockClear();

    debuggerEventListener?.({ tabId: 1 }, 'Fetch.requestPaused', {
      requestId: 'req-err',
      responseErrorReason: 'NameNotResolved',
    });
    await flushMicrotasks();

    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 1 },
      'Fetch.continueRequest',
      { requestId: 'req-err' },
    );
  });

  it('settles 3xx redirects and non-download HTML via Fetch.continueResponse', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    sendCommandMock.mockClear();

    debuggerEventListener?.({ tabId: 1 }, 'Fetch.requestPaused', {
      requestId: 'req-302',
      responseStatusCode: 302,
      responseHeaders: [{ name: 'Location', value: '/next' }],
      request: { url: 'https://app.example.com/start' },
    });
    debuggerEventListener?.({ tabId: 1 }, 'Fetch.requestPaused', {
      requestId: 'req-html',
      responseStatusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
      request: { url: 'https://app.example.com/page' },
    });
    await flushMicrotasks();

    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 1 }, 'Fetch.continueResponse', { requestId: 'req-302' });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 1 }, 'Fetch.continueResponse', { requestId: 'req-html' });
  });

  it('settles unguarded/SW-restarted tabs via continueResponse and cleans up Fetch.disable', async () => {
    sendCommandMock.mockClear();

    debuggerEventListener?.({ tabId: 99, sessionId: 'child-1' }, 'Fetch.requestPaused', {
      requestId: 'req-orphan',
      responseStatusCode: 200,
      responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename="a.bin"' }],
      request: { url: 'https://example.com/a.bin' },
    });
    await flushMicrotasks();

    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 99, sessionId: 'child-1' },
      'Fetch.continueResponse',
      { requestId: 'req-orphan' },
    );
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 99, sessionId: 'child-1' }, 'Fetch.disable', {});
  });

  it('streams download responses via takeResponseBodyAsStream + IO.read and aborts cleanly via failRequest', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    const waiter = registerExplicitWaiter({ tabId: 1, transferId: 'tx-fetch', timeoutMs: 5_000 });

    sendCommandMock.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 'stream-1' };
      if (method === 'IO.read') return { data: 'aGVsbG8=', base64Encoded: true, eof: true };
      return {};
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ok: true, savedPath: 'C:/tmp/export.csv', filename: 'export.csv', fileSize: 5 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    debuggerEventListener?.({ tabId: 1 }, 'Fetch.requestPaused', {
      requestId: 'req-dl',
      responseStatusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: 'text/csv' },
        { name: 'Content-Disposition', value: 'attachment; filename="export.csv"' },
      ],
      request: { url: 'https://app.example.com/export.csv' },
    });

    const info = await waiter.promise;
    expect(info.savedPath).toBe('C:/tmp/export.csv');
    expect(info.fileSize).toBe(5);
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 1 }, 'IO.close', { handle: 'stream-1' });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 1 }, 'Fetch.failRequest', {
      requestId: 'req-dl',
      errorReason: 'Aborted',
    });
  });

  it('still closes stream and calls failRequest(Aborted) if bridge upload fails after streamTaken', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    const waiter = registerExplicitWaiter({ tabId: 1, transferId: 'tx-fail', timeoutMs: 5_000 });

    sendCommandMock.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 'stream-fail' };
      if (method === 'IO.read') return { data: 'aGVsbG8=', base64Encoded: true, eof: true };
      return {};
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: 'disk full' }), { status: 500 }),
    );

    debuggerEventListener?.({ tabId: 1 }, 'Fetch.requestPaused', {
      requestId: 'req-dl-fail',
      responseStatusCode: 200,
      responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename="bad.zip"' }],
      request: { url: 'https://app.example.com/bad.zip' },
    });

    await expect(waiter.promise).rejects.toThrow(/disk full/i);
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 1 }, 'IO.close', { handle: 'stream-fail' });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 1 }, 'Fetch.failRequest', {
      requestId: 'req-dl-fail',
      errorReason: 'Aborted',
    });
  });
});

describe('disarmAll, popup propagation & withAgentTabCreation', () => {
  it('synchronously aborts in-flight transfers and rejects pending waiters on disarmAll()', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    const waiter = registerExplicitWaiter({ tabId: 1, timeoutMs: 30_000 });

    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });

    const inflight = fetchUrlToBridge({ url: 'https://example.com/slow.bin' }).catch((e) => e);
    await flushMicrotasks();

    disarmAll();

    await expect(waiter.promise).rejects.toThrow(/STOP/i);
    expect(capturedSignal?.aborted).toBe(true);
    expect(await inflight).toBeInstanceOf(Error);
    expect(getGuardCountForTests()).toBe(0);
  });

  it('propagates guard to child popups via openerTabId and guards agent-created tabs synchronously', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);

    onTabCreated({
      id: 42,
      openerTabId: 1,
      pendingUrl: 'https://app.example.com/popup-download',
      active: false,
    } as chrome.tabs.Tab);
    expect(getGuardCountForTests()).toBe(2);

    await withAgentTabCreation('https://example.com/report.pdf', async () => {
      onTabCreated({
        id: 43,
        pendingUrl: 'https://example.com/report.pdf',
        active: false,
      } as chrome.tabs.Tab);
    });
    expect(getGuardCountForTests()).toBe(3);
  });

  it('attributes Layer 3 popup downloads both while popup is open and after auto-close (forgetTab)', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);

    // Same-origin popup spawned from guarded parent tab 1
    onTabCreated({
      id: 44,
      openerTabId: 1,
      pendingUrl: 'https://app.example.com/files/popup-open.zip',
      active: false,
      incognito: false,
    } as chrome.tabs.Tab);

    const payloadBytes = new Uint8Array([1, 2, 3, 4]);
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('https://app.example.com/files/')) {
        return new Response(payloadBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/zip' },
        });
      }
      return new Response(
        JSON.stringify({ ok: true, savedPath: 'C:/tmp/popup.zip', filename: 'popup.zip', fileSize: 4 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    // Case A: popup still open (and same origin as parent)
    const waiterOpen = registerExplicitWaiter({ tabId: 1, transferId: 'tx-popup-open', timeoutMs: 5_000 });
    const suggestOpen = vi.fn();
    expect(
      handleDeterminingFilename(
        makeDownloadItem({
          id: 901,
          url: 'https://app.example.com/files/popup-open.zip',
          finalUrl: 'https://app.example.com/files/popup-open.zip',
          referrer: 'https://app.example.com/',
        }),
        suggestOpen,
      ),
    ).toBe(true);
    const infoOpen = await waiterOpen.promise;
    expect(infoOpen.savedPath).toBe('C:/tmp/popup.zip');

    // Case B: popup auto-closed via forgetTab(45) right before onDeterminingFilename
    onTabCreated({
      id: 45,
      openerTabId: 1,
      pendingUrl: 'https://app.example.com/files/popup-closed.zip',
      active: false,
      incognito: false,
    } as chrome.tabs.Tab);
    forgetTab(45);
    tabsGetMock.mockRejectedValueOnce(new Error('No tab with id 45'));

    const waiterClosed = registerExplicitWaiter({ tabId: 1, transferId: 'tx-popup-closed', timeoutMs: 5_000 });
    const suggestClosed = vi.fn();
    expect(
      handleDeterminingFilename(
        makeDownloadItem({
          id: 902,
          url: 'https://app.example.com/files/popup-closed.zip',
          finalUrl: 'https://app.example.com/files/popup-closed.zip',
          referrer: 'https://app.example.com/',
        }),
        suggestClosed,
      ),
    ).toBe(true);
    const infoClosed = await waiterClosed.promise;
    expect(infoClosed.savedPath).toBe('C:/tmp/popup.zip');
  });

  it('retains OOPIF session cleanup across executionContextsCleared until disarmTab', async () => {
    cdp.attachedTabs.add(1);
    await armTab(1);
    debuggerEventListener?.({ tabId: 1 }, 'Target.attachedToTarget', {
      targetInfo: { type: 'iframe', targetId: 'frame-oopif' },
      sessionId: 'child-sess-1',
    });
    await flushMicrotasks();

    // Navigation inside OOPIF clears execution contexts, NOT session registration.
    debuggerEventListener?.({ tabId: 1, sessionId: 'child-sess-1' }, 'Runtime.executionContextsCleared', {});
    sendCommandMock.mockClear();

    await disarmTab(1);
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 1, sessionId: 'child-sess-1' },
      'Fetch.disable',
      {},
    );
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 1, sessionId: 'child-sess-1' },
      'Page.removeScriptToEvaluateOnNewDocument',
      { identifier: 'script-1' },
    );
  });

  it('rejects Layer 1 blob_ready pulls when CDP readChunk returns exceptionDetails or null instead of committing 0-byte EOF', async () => {
    cdp.attachedTabs.add(1);
    let capturedNonce = '';
    sendCommandMock.mockImplementation(async (_target: unknown, method: string, params?: any) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        const m = /const initNonce = "([0-9a-f]+)"/.exec(String(params?.source ?? ''));
        if (m) capturedNonce = m[1];
        return { identifier: 'script-1' };
      }
      if (method === 'Runtime.evaluate') {
        if (String(params?.expression ?? '').includes('__davbluClaim_')) return { result: {} };
        return { result: { objectId: 'ctrl-1' } };
      }
      if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration ?? '').includes('readChunk')) {
        return { result: { value: null } };
      }
      return {};
    });

    await armTab(1);
    expect(capturedNonce).toMatch(/^[0-9a-f]{32}$/);
    const waiter = registerExplicitWaiter({ tabId: 1, transferId: 'tx-missing-blob', timeoutMs: 5_000 });

    debuggerEventListener?.({ tabId: 1 }, 'Runtime.bindingCalled', {
      name: '__davbluReportDownload',
      payload: JSON.stringify({
        nonce: capturedNonce,
        kind: 'blob_ready',
        key: '1',
        filename: 'data.bin',
        mime: 'application/octet-stream',
        size: 1024,
        url: 'blob:https://app.example.com/abc',
      }),
    });

    await expect(waiter.promise).rejects.toThrow(/no longer available/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/** Serves the file and the bridge capture endpoint, and records what reached the bridge. */
function mockCaptureBackend(fileUrlPart: string): void {
  fetchMock.mockImplementation(async (input: string) => {
    if (input.includes('/downloads/')) {
      return new Response(
        JSON.stringify({ ok: true, savedPath: 'C:/tmp/captured.zip', filename: 'captured.zip', fileSize: 4 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (input.includes(fileUrlPart)) {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'application/zip' },
      });
    }
    throw new Error(`Unexpected fetch: ${input}`);
  });
}

function completedDownloads(): string[] {
  return [...state.downloads.values()].filter((d) => d.state === 'complete').map((d) => d.url);
}

/** Arms tab 1 and returns the hook source and nonce sent to the page. */
async function armAndReadHook(): Promise<{ source: string; nonce: string }> {
  cdp.attachedTabs.add(1);
  await armTab(1);
  const call = sendCommandMock.mock.calls.find(([, method]) => method === 'Page.addScriptToEvaluateOnNewDocument');
  const source = String((call?.[2] as { source?: string } | undefined)?.source ?? '');
  return { source, nonce: /const initNonce = "([0-9a-f]+)"/.exec(source)?.[1] ?? '' };
}

function reportFromPage(nonce: string, payload: Record<string, unknown>): void {
  debuggerEventListener?.({ tabId: 1 }, 'Runtime.bindingCalled', {
    name: '__davbluReportDownload',
    payload: JSON.stringify({ nonce, ...payload }),
  });
}

describe('downloads that start long after the agent action', () => {
  const start = 1_800_000_000_000;
  let now = start;

  beforeEach(() => {
    now = start;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  const interceptsReferrerDownload = () => handleDeterminingFilename(makeDownloadItem({ id: 700 }), vi.fn());

  it('still intercepts minutes after the click', async () => {
    await armAndReadHook();
    now += 4 * 60_000;
    expect(interceptsReferrerDownload()).toBe(true);
  });

  it('stays armed while the agent keeps watching the tab, and expires once it stops', async () => {
    await armAndReadHook();
    for (let i = 0; i < 5; i++) {
      now += 2 * 60_000;
      noteAgentActivity(1);
    }
    expect(interceptsReferrerDownload()).toBe(true);
    now += 6 * 60_000;
    expect(interceptsReferrerDownload()).toBe(false);
  });

  it('gives the tab back once a person uses it after the agent has been idle', async () => {
    const { nonce } = await armAndReadHook();
    now += 60_000;
    reportFromPage(nonce, { kind: 'user_input' });
    expect(getGuardCountForTests()).toBe(0);
    expect(interceptsReferrerDownload()).toBe(false);
  });

  it('keeps a short window when a person touches the tab right after an agent action', async () => {
    const { nonce } = await armAndReadHook();
    now += 5_000;
    reportFromPage(nonce, { kind: 'user_input' });
    noteAgentActivity(1); // Merely looking at the page does not take the tab back.
    now += 20_000;
    expect(interceptsReferrerDownload()).toBe(true);
    now += 10_000;
    expect(interceptsReferrerDownload()).toBe(false);
  });

  it('does not mistake the input of a running agent command, or a tab with a waiter, for a person', async () => {
    const { nonce } = await armAndReadHook();
    now += 60_000;
    agentBusy = true;
    reportFromPage(nonce, { kind: 'user_input' });
    expect(getGuardCountForTests()).toBe(1);
    agentBusy = false;
    const waiter = registerExplicitWaiter({ tabId: 1, timeoutMs: 60_000 });
    reportFromPage(nonce, { kind: 'user_input' });
    expect(getGuardCountForTests()).toBe(1);
    waiter.cancel();
  });

  it('remembers when the agent last acted, not when it re-armed for the same action', async () => {
    await armAndReadHook();
    now += 5_000;
    await armTab(1, { sameAction: true });
    expect(lastAgentActionAt(1)).toBe(start);
    now += 5_000;
    await armTab(1);
    expect(lastAgentActionAt(1)).toBe(now);
    expect(lastAgentActionAt()).toBe(now);
  });
});

describe('attribution when the user has the same page open', () => {
  beforeEach(() => onTabUpdated(2, 'https://app.example.com/export'));

  it('intercepts a download the guarded tab itself requested, once', async () => {
    await armAndReadHook();
    mockCaptureBackend('/files/report.zip');
    debuggerEventListener?.({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'r1',
      type: 'Document',
      timestamp: 1,
      request: { url: 'https://cdn.example.com/files/report.zip', method: 'GET', headers: {} },
    });
    expect(handleDeterminingFilename(makeDownloadItem({ id: 710 }), vi.fn())).toBe(true);
    await flushMicrotasks();
    expect(completedDownloads()).toEqual(['https://cdn.example.com/files/report.zip']);
    // The same link clicked later by the person in their own tab is theirs.
    expect(handleDeterminingFilename(makeDownloadItem({ id: 711 }), vi.fn())).toBe(false);
  });

  it('intercepts a download tab opened without an opener (rel=noopener)', async () => {
    await armAndReadHook();
    mockCaptureBackend('/files/report.zip');
    const url = 'https://cdn.example.com/files/report.zip';
    onTabCreated({ id: 60, pendingUrl: url, active: true, incognito: false } as chrome.tabs.Tab);
    onTabSpawned({ sourceTabId: 1, tabId: 60, url });
    expect(getGuardCountForTests()).toBe(2);
    expect(handleDeterminingFilename(makeDownloadItem({ id: 712, referrer: '' }), vi.fn())).toBe(true);
  });

  it('ignores tabs spawned from tabs the agent does not control', () => {
    onTabSpawned({ sourceTabId: 2, tabId: 61, url: 'https://cdn.example.com/files/report.zip' });
    expect(getGuardCountForTests()).toBe(0);
  });
});

describe('capture completeness', () => {
  it('captures a batch of files from one click and starts counting anew on the next action', async () => {
    const { nonce } = await armAndReadHook();
    mockCaptureBackend('/batch/');
    const batch = (offset: number) => {
      for (let i = 0; i < 20; i++) {
        reportFromPage(nonce, { kind: 'anchor_url', url: `https://app.example.com/batch/${offset + i}.zip`, filename: '' });
      }
    };
    batch(0);
    await flushMicrotasks();
    expect(completedDownloads()).toHaveLength(20);
    await armTab(1);
    batch(20);
    await flushMicrotasks();
    expect(completedDownloads()).toHaveLength(40);
  });

  it('hands an intercepted native blob: download to the page hook that still holds the blob', async () => {
    const { nonce } = await armAndReadHook();
    const url = 'blob:https://app.example.com/1234';
    reportFromPage(nonce, { kind: 'download_hint', url });
    sendCommandMock.mockImplementation(async (_target: unknown, method: string, params?: any) =>
      method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('captureBlobUrl')
        ? { result: { value: true } }
        : {},
    );
    const item = makeDownloadItem({ id: 720, url, finalUrl: url, referrer: '', filename: 'export.txt' });
    expect(handleDeterminingFilename(item, vi.fn())).toBe(true);
    await flushMicrotasks();
    expect(downloadsCancelMock).toHaveBeenCalledWith(720);
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 1 },
      'Runtime.callFunctionOn',
      expect.objectContaining({ arguments: [{ value: url }, { value: 'export.txt' }] }),
    );
  });
});

describe('Layer 1: main-world hook on anchors that never reach window', () => {
  class FakeMouseEvent extends Event {}

  class FakeAnchor extends EventTarget {
    isConnected = false;
    href: string | null = 'blob:https://app.example.com/abc';
    nativeDownloads = 0;
    hasAttribute(name: string): boolean {
      return name === 'download';
    }
    getAttribute(name: string): string | null {
      return name === 'href' ? this.href : 'export.txt';
    }
    setAttribute(_href: string, value: string): void {
      this.href = value;
    }
    removeAttribute(): void {
      this.href = null;
    }
    click(): void {
      this.dispatchNatively(new FakeMouseEvent('click', { bubbles: true, cancelable: true }));
    }
    dispatchNatively(event: Event): boolean {
      const proceed = EventTarget.prototype.dispatchEvent.call(this, event);
      if (proceed && this.href) this.nativeDownloads++; // Stands in for the browser's default action.
      return proceed;
    }
  }

  async function installHook() {
    const { source } = await armAndReadHook();
    const reports: Array<Record<string, unknown>> = [];
    class Anchor extends FakeAnchor {}
    // The hook wraps whatever the prototype offers; give it the default-action aware variant.
    Object.defineProperty(Anchor.prototype, 'dispatchEvent', {
      value: FakeAnchor.prototype.dispatchNatively,
      configurable: true,
      writable: true,
    });
    const blob = new Blob(['data'], { type: 'text/plain' });
    const fakeUrl = { createObjectURL: () => 'blob:https://app.example.com/abc', revokeObjectURL: () => undefined };
    const fakeWindow = Object.assign(new EventTarget(), {
      __davbluReportDownload: (json: string) => reports.push(JSON.parse(json)),
    });
    new Function('window', 'document', 'URL', 'HTMLAnchorElement', 'MouseEvent', 'location', `return ${source}`)(
      fakeWindow,
      {},
      fakeUrl,
      Anchor,
      FakeMouseEvent,
      { href: 'https://app.example.com/', origin: 'https://app.example.com' },
    );
    (fakeUrl.createObjectURL as (b: Blob) => string)(blob);
    const captures = () => reports.filter((report) => report.kind === 'blob_ready');
    return { anchor: new Anchor(), captures, fakeWindow };
  }

  it('captures dispatchEvent(new MouseEvent("click")) on a detached anchor (FileSaver.js)', async () => {
    const { anchor, captures } = await installHook();
    expect(anchor.dispatchEvent(new FakeMouseEvent('click'))).toBe(true); // Not cancelable, like the library's.
    expect(captures()).toMatchObject([{ filename: 'export.txt', size: 4 }]);
    expect(anchor.nativeDownloads).toBe(0);
    expect(anchor.href).toBe('blob:https://app.example.com/abc');
  });

  it('captures click() on a detached anchor and respects a page that prevented it', async () => {
    const { anchor, captures } = await installHook();
    anchor.click();
    expect(captures()).toHaveLength(1);
    anchor.addEventListener('click', (event) => event.preventDefault());
    anchor.click();
    expect(anchor.dispatchEvent(new FakeMouseEvent('click', { cancelable: true }))).toBe(false);
    expect(captures()).toHaveLength(1);
    expect(anchor.nativeDownloads).toBe(0);
  });
});
