import { stripTabTitleIndicator } from '@davblu/chrome-shared';
import type {
  AgentIdentity,
  ConsoleEntry,
  CookieInfo,
  DialogInfo,
  ExtensionCommandParamsMap,
  NetworkEntry,
  TabInfo,
  WindowInfo,
} from '@davblu/chrome-shared';
import { assertNotPaused, resolveTab, resolveTabId } from './actions.js';
import * as cdp from './cdp.js';
import { errorMessage, sleep } from './cdp.js';
import * as downloadGuard from './download-guard.js';
import { EmulationLifetime } from './emulation-lifetime.js';
import { state } from './state.js';
import { isTabBusy } from './tab-activity.js';

type Params<K extends keyof ExtensionCommandParamsMap> = ExtensionCommandParamsMap[K];

// ============================================================================
// Tabs and windows
// ============================================================================

function toTabInfo(tab: chrome.tabs.Tab): TabInfo {
  return {
    tabId: tab.id ?? -1,
    windowId: tab.windowId,
    index: tab.index,
    title: stripTabTitleIndicator(tab.title ?? ''),
    url: tab.url || tab.pendingUrl || '',
    active: tab.active,
    pinned: tab.pinned,
    audible: tab.audible ?? false,
    muted: tab.mutedInfo?.muted ?? false,
    status: tab.status,
    incognito: tab.incognito,
    groupId: tab.groupId,
    debuggerAttached: tab.id !== undefined && cdp.attachedTabs.has(tab.id),
  };
}

function toWindowInfo(window: chrome.windows.Window): WindowInfo {
  return {
    windowId: window.id ?? -1,
    focused: window.focused,
    state: window.state,
    left: window.left,
    top: window.top,
    width: window.width,
    height: window.height,
    incognito: window.incognito,
    tabCount: window.tabs?.length ?? 0,
  };
}

export async function handleListTabs(params: Params<'list_tabs'>): Promise<{ tabs: TabInfo[]; windows: WindowInfo[] }> {
  const all = await chrome.windows.getAll({ populate: true });
  const windows = params.windowId === undefined ? all : all.filter((window) => window.id === params.windowId);
  if (params.windowId !== undefined && !windows.length) throw new Error(`Window ${params.windowId} does not exist`);
  return {
    tabs: windows.flatMap((window) => window.tabs ?? []).map(toTabInfo),
    windows: windows.map(toWindowInfo),
  };
}

/** chrome.tabs resolves "example.com" relative to the extension itself, so make URLs absolute. */
function normalizeUrl(url: string): string {
  const trimmed = url.trim();
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(trimmed)) return `http://${trimmed}`;
  if (/^[a-z]:[\\/]/i.test(trimmed)) return `file:///${trimmed.replace(/\\/g, '/')}`;
  if (/^[\w.-]+:\d+([/?#]|$)/.test(trimmed)) return `https://${trimmed}`; // host:port, not scheme:path
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed.replace(/^\/+/, '')}`;
}

export async function handleManageTab(params: Params<'manage_tab'>) {
  assertNotPaused();
  switch (params.action) {
    case 'open': {
      const targetUrl = params.url ? normalizeUrl(params.url) : 'about:blank';
      const tab = await downloadGuard.withAgentTabCreation(params.url ? targetUrl : undefined, () =>
        chrome.tabs.create({
          url: targetUrl,
          active: params.active ?? false,
          windowId: params.windowId,
        }),
      );
      if (tab.id !== undefined) {
        await downloadGuard
          .armTab(tab.id, { pendingUrl: params.url ? targetUrl : undefined, sameAction: true })
          .catch(() => undefined);
      }
      return { ok: true, tabId: tab.id, tab: toTabInfo(tab) };
    }
    case 'close': {
      // An implicit "current tab" is too easy to get wrong for a destructive action.
      if (params.tabId === undefined) throw new Error('manage_tab close requires tabId');
      const { id } = await resolveTab(params.tabId);
      await chrome.tabs.remove(id);
      return { ok: true, tabId: id };
    }
    case 'activate': {
      if (params.tabId === undefined) throw new Error('manage_tab activate requires tabId');
      const { id, windowId } = await resolveTab(params.tabId);
      const tab = await chrome.tabs.update(id, { active: true });
      await chrome.windows.update(windowId, { focused: true });
      return { ok: true, tabId: id, tab: tab && toTabInfo(tab) };
    }
    case 'reload': {
      const tabId = await resolveTabId(params.tabId);
      await downloadGuard.armTab(tabId).catch(() => undefined);
      assertNotPaused();
      await chrome.tabs.reload(tabId, { bypassCache: params.bypassCache ?? false });
      return { ok: true, tabId };
    }
    case 'duplicate': {
      const source = await resolveTab(params.tabId);
      const copy = await chrome.tabs.duplicate(source.id);
      // Chrome always activates the copy: hand the window back to the tab the user was on.
      if (!params.active && source.active) await chrome.tabs.update(source.id, { active: true });
      return { ok: true, tabId: copy?.id, tab: copy && toTabInfo(copy) };
    }
    case 'resize_window': {
      const windowId = params.windowId ?? (await resolveTab(params.tabId)).windowId;
      const { width, height, left, top } = params;
      const hasBounds = [width, height, left, top].some((value) => value !== undefined);
      if (params.state && params.state !== 'normal') {
        if (hasBounds) throw new Error(`Window size and position cannot be combined with state "${params.state}"`);
        return { ok: true, window: toWindowInfo(await chrome.windows.update(windowId, { state: params.state })) };
      }
      if (!hasBounds && !params.state) throw new Error('resize_window requires a size, a position or a state');
      // Bounds are ignored while maximized or minimized.
      const current = await chrome.windows.get(windowId);
      if (current.state !== 'normal') await chrome.windows.update(windowId, { state: 'normal' });
      const window = hasBounds
        ? await chrome.windows.update(windowId, { width, height, left, top })
        : await chrome.windows.get(windowId);
      return { ok: true, window: toWindowInfo(window) };
    }
    case 'new_window': {
      const { width, height, left, top } = params;
      const special = params.state && params.state !== 'normal' ? params.state : undefined;
      const targetUrl = params.url ? normalizeUrl(params.url) : 'about:blank';
      const window = await downloadGuard.withAgentTabCreation(params.url ? targetUrl : undefined, () =>
        chrome.windows.create({
          url: targetUrl,
          // Chrome rejects bounds or an explicit focus flag together with a non-normal state.
          ...(special ? { state: special } : { focused: params.active ?? false, width, height, left, top }),
        }),
      );
      const tab = window?.tabs?.[0];
      if (tab?.id !== undefined) {
        await downloadGuard
          .armTab(tab.id, { pendingUrl: params.url ? targetUrl : undefined, sameAction: true })
          .catch(() => undefined);
      }
      return {
        ok: true,
        tabId: tab?.id,
        window: window && toWindowInfo(window),
        tab: tab && toTabInfo(tab),
      };
    }
    default:
      throw new Error(`Unknown manage_tab action "${String(params.action)}"`);
  }
}

// ============================================================================
// Navigation and waiting
// ============================================================================

interface NavigationWatch {
  committed: boolean;
  domReady: boolean;
  loaded: boolean;
  /** Same-document navigation: no new document will ever load. */
  sameDocument: boolean;
  error?: string;
  dispose(): void;
}

function watchNavigation(tabId: number): NavigationWatch {
  const events = chrome.webNavigation;
  const isMain = (details: { tabId: number; frameId: number }) => details.tabId === tabId && details.frameId === 0;
  const onCommitted = (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    if (!isMain(details)) return;
    Object.assign(watch, { committed: true, domReady: false, loaded: false, error: undefined });
  };
  const onDomReady = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
    if (isMain(details) && watch.committed) watch.domReady = true;
  };
  const onCompleted = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
    if (isMain(details) && watch.committed) watch.domReady = watch.loaded = true;
  };
  const onError = (details: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails) => {
    if (isMain(details)) watch.error = details.error;
  };
  const onSameDocument = (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    if (isMain(details)) watch.sameDocument = true;
  };
  const watch: NavigationWatch = {
    committed: false,
    domReady: false,
    loaded: false,
    sameDocument: false,
    dispose() {
      events.onCommitted.removeListener(onCommitted);
      events.onDOMContentLoaded.removeListener(onDomReady);
      events.onCompleted.removeListener(onCompleted);
      events.onErrorOccurred.removeListener(onError);
      events.onHistoryStateUpdated.removeListener(onSameDocument);
      events.onReferenceFragmentUpdated.removeListener(onSameDocument);
    },
  };
  events.onCommitted.addListener(onCommitted);
  events.onDOMContentLoaded.addListener(onDomReady);
  events.onCompleted.addListener(onCompleted);
  events.onErrorOccurred.addListener(onError);
  events.onHistoryStateUpdated.addListener(onSameDocument);
  events.onReferenceFragmentUpdated.addListener(onSameDocument);
  return watch;
}

export async function handleNavigate(params: Params<'navigate'>, _agent: AgentIdentity) {
  assertNotPaused();
  const tabId = await resolveTabId(params.tabId);
  const action = params.action ?? 'goto';
  const waitUntil = params.waitUntil ?? 'load';
  const timeoutMs = params.timeoutMs ?? 30_000;
  if (action === 'goto' && !params.url) throw new Error('navigate goto requires url');

  // Attach first, so requests, console output and dialogs of the new page are captured from the
  // start. Pages like chrome://newtab refuse debuggers; the next command attaches after leaving.
  await cdp.ensureAttached(tabId).catch(() => undefined);
  cdp.assertNoDialog(tabId);
  await downloadGuard
    .armTab(tabId, { pendingUrl: action === 'goto' && params.url ? normalizeUrl(params.url) : undefined })
    .catch(() => undefined);
  assertNotPaused();

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const watch = watchNavigation(tabId);
  let timedOut = false;
  try {
    if (action === 'back') await chrome.tabs.goBack(tabId);
    else if (action === 'forward') await chrome.tabs.goForward(tabId);
    else await chrome.tabs.update(tabId, { url: normalizeUrl(params.url!) });

    while (waitUntil !== 'none') {
      cdp.assertNoDialog(tabId); // beforeunload, or an alert during load
      // ERR_ABORTED also means "became a download" or "superseded by another navigation".
      if (watch.error === 'net::ERR_ABORTED') await sleep(300);
      if (watch.error) {
        const aborted = watch.error === 'net::ERR_ABORTED';
        throw new Error(
          `Navigation failed: ${watch.error}${aborted ? ' (it may have started a download; see downloads)' : ''}`,
        );
      }
      // Pages restored from the back/forward cache may skip some load events.
      const settled = watch.committed && (await chrome.tabs.get(tabId)).status === 'complete';
      const domReady = watch.domReady || settled || watch.sameDocument;
      const loaded = watch.loaded || settled || watch.sameDocument;
      if (waitUntil === 'domcontentloaded' && domReady) break;
      if (waitUntil === 'load' && loaded) break;
      if (waitUntil === 'networkidle' && loaded) {
        await cdp.ensureAttached(tabId);
        if (cdp.isNetworkIdle(tabId, startedAt)) break;
      }
      if (Date.now() >= deadline) {
        if (!watch.committed) throw new Error(`Navigation did not start loading within ${timeoutMs}ms`);
        timedOut = true;
        break;
      }
      await sleep(50);
    }
  } finally {
    watch.dispose();
  }

  if (waitUntil !== 'none') await cdp.ensureAttached(tabId).catch(() => undefined);
  await downloadGuard.armTab(tabId, { sameAction: true }).catch(() => undefined);
  const tab = await chrome.tabs.get(tabId);
  return { ok: true, tabId, url: tab.url || tab.pendingUrl, title: tab.title !== undefined ? stripTabTitleIndicator(tab.title) : undefined, waitUntil, timedOut };
}

export async function handleWaitFor(params: Params<'wait_for'>) {
  const tabId = await resolveTabId(params.tabId);
  const { selector, text, textGone, urlContains, networkIdle } = params;
  const timeoutMs = params.timeoutMs ?? 15_000;
  const needsDom = selector !== undefined || text !== undefined || textGone !== undefined;
  if (!needsDom && urlContains === undefined && !networkIdle && params.delayMs === undefined) {
    throw new Error('wait_for requires a condition: selector, text, textGone, urlContains, networkIdle or delayMs');
  }
  if (networkIdle) await cdp.ensureAttached(tabId);

  const startedAt = Date.now();
  if (params.delayMs) await sleep(params.delayMs);
  for (;;) {
    const pending: string[] = [];
    const tab = await chrome.tabs.get(tabId);
    if (urlContains !== undefined && !tab.url?.includes(urlContains)) pending.push(`url containing "${urlContains}"`);
    if (networkIdle && !cdp.isNetworkIdle(tabId, startedAt)) pending.push('network idle');
    if (needsDom && !pending.length) {
      cdp.assertNoDialog(tabId);
      const check = await cdp.sendToContent<{ matched?: boolean; error?: string }>(tabId, {
        type: 'DOM_CHECK_WAIT',
        selector,
        state: params.state,
        text,
        textGone,
      });
      if (check?.error) throw new Error(check.error); // e.g. an invalid selector: waiting will not fix it
      if (!check?.matched) pending.push(check ? 'page condition' : 'page condition (page is not scriptable yet)');
    }
    const elapsedMs = Date.now() - startedAt;
    if (!pending.length) return { ok: true, tabId, elapsedMs, url: tab.url };
    if (elapsedMs >= timeoutMs) throw new Error(`wait_for timed out after ${timeoutMs}ms: ${pending.join(', ')}`);
    await sleep(150);
  }
}

// ============================================================================
// JavaScript, console, network
// ============================================================================

export async function handleEvaluateJs(params: Params<'evaluate_js'>) {
  assertNotPaused();
  const tabId = await resolveTabId(params.tabId);
  await cdp.ensureAttached(tabId);
  cdp.assertNoDialog(tabId);
  await downloadGuard.armTab(tabId).catch(() => undefined);
  assertNotPaused();
  const frame = await cdp.resolveChildFrame(tabId, params.frameId);
  const contextId = frame ? await cdp.getMainWorldContext(tabId, frame) : undefined;
  const awaitPromise = params.awaitPromise ?? true;
  const evaluate = (source: string, repl = false) =>
    cdp.sendUntilDialog(
      tabId,
      'Runtime.evaluate',
      {
        expression: source,
        awaitPromise,
        returnByValue: true,
        userGesture: true,
        replMode: repl,
        ...(contextId !== undefined ? { contextId } : {}),
      },
      { sessionId: frame?.sessionId, timeoutMs: 120_000 },
    );

  return cdp.withScrollHeld(tabId, () => evaluateWithRetries(params.expression, awaitPromise, evaluate));
}

/** Each retry follows a syntax error raised before any code ran, so nothing is executed twice. */
async function evaluateWithRetries(
  source: string,
  awaitPromise: boolean,
  evaluate: (source: string, repl?: boolean) => Promise<{ result?: any; dialog?: DialogInfo }>,
) {
  let expression = source;
  let replMode = false;
  let { result: response, dialog } = await evaluate(expression);
  for (let retry = 0; retry < 3 && !dialog; retry++) {
    const failure = String(response?.exceptionDetails?.exception?.description ?? '');
    if (/^SyntaxError: Illegal return statement/.test(failure)) {
      // A function body rather than an expression.
      expression = `(async () => {\n${source}\n})()`;
      replMode = false;
    } else if (/^SyntaxError: await is only valid/.test(failure) && awaitPromise && !replMode) {
      // Allows top-level await. Not the default, because it returns promises unresolved.
      replMode = true;
    } else if (/^SyntaxError: Identifier '.*' has already been declared/.test(failure)) {
      // A const or let left over from an earlier call: give this one its own scope.
      expression = `{\n${source}\n}`;
    } else {
      break;
    }
    ({ result: response, dialog } = await evaluate(expression, replMode));
  }
  // The script is suspended inside alert/confirm/prompt; its value cannot be known yet.
  if (dialog) return { value: undefined, exception: undefined, dialog };
  if (response.exceptionDetails) {
    return { value: undefined, exception: cdp.formatException(response.exceptionDetails) };
  }
  const { value, unserializableValue, type, description } = response.result;
  return {
    value: value ?? unserializableValue ?? (type === 'function' || type === 'symbol' ? description : value),
    type,
    exception: undefined,
  };
}

export async function handleConsoleLogs(params: Params<'console_logs'>): Promise<ConsoleEntry[]> {
  const tabId = await resolveTabId(params.tabId);
  // On first attach Chrome replays the messages the page has logged so far.
  await cdp.ensureAttached(tabId);
  const search = params.search?.toLowerCase();
  const entries = (state.consoleLogs.get(tabId) ?? []).filter(
    (entry) =>
      (!params.level || params.level === 'all' || entry.level === params.level) &&
      (!search || entry.text.toLowerCase().includes(search)),
  );
  if (params.clear) state.consoleLogs.delete(tabId);
  return entries.slice(-Math.max(1, params.limit ?? 100));
}

export async function handleNetworkRequests(params: Params<'network_requests'>) {
  const tabId = await resolveTabId(params.tabId);
  await cdp.ensureAttached(tabId);
  switch (params.action ?? 'list') {
    case 'clear':
      state.networkRequests.delete(tabId);
      return { ok: true, tabId };
    case 'get_body': {
      const { requestId } = params;
      if (!requestId) throw new Error('network_requests get_body requires requestId');
      const sessionId = cdp.sessionOfRequest(tabId, requestId);
      const body = await cdp.send<{ body: string; base64Encoded: boolean }>(
        tabId,
        'Network.getResponseBody',
        { requestId },
        { sessionId },
      );
      return { requestId, body: body.body, base64Encoded: body.base64Encoded };
    }
    default: {
      const method = params.method?.toUpperCase();
      const entries: NetworkEntry[] = [...(state.networkRequests.get(tabId)?.values() ?? [])].filter(
        (entry) =>
          (!params.urlContains || entry.url.includes(params.urlContains)) &&
          (!method || entry.method === method) &&
          (params.minStatus === undefined || (entry.status ?? 0) >= params.minStatus) &&
          (params.maxStatus === undefined || (entry.status !== undefined && entry.status <= params.maxStatus)) &&
          (!params.onlyFailed || entry.failed || (entry.status ?? 0) >= 400),
      );
      return entries.slice(-Math.max(1, params.limit ?? 100));
    }
  }
}

// ============================================================================
// Cookies and storage
// ============================================================================

function toCookieInfo(cookie: chrome.cookies.Cookie): CookieInfo {
  const { name, value, domain, path, secure, httpOnly, sameSite, expirationDate, session } = cookie;
  return { name, value, domain, path, secure, httpOnly, sameSite, expirationDate, session };
}

function cookieUrl(cookie: { domain: string; path?: string; secure?: boolean }): string {
  return `http${cookie.secure === false ? '' : 's'}://${cookie.domain.replace(/^\./, '')}${cookie.path ?? '/'}`;
}

/** Incognito tabs keep their cookies in a separate store. */
async function cookieStoreOf(tabId: number | undefined): Promise<string | undefined> {
  if (tabId === undefined) return undefined;
  const stores = await chrome.cookies.getAllCookieStores();
  return stores.find((store) => store.tabIds.includes(tabId))?.id;
}

export async function handleCookies(params: Params<'cookies'>) {
  if (params.action !== 'get') assertNotPaused();
  const storeId = await cookieStoreOf(params.tabId);
  const { domain, name } = params;
  // Default scope is the page at hand, never the whole cookie jar.
  const url = params.url ?? (domain ? undefined : (await resolveTab(params.tabId)).url);
  if (!domain && !/^https?:/i.test(url ?? '')) throw new Error('cookies requires a url or domain, or an http(s) tab');
  const matching = () =>
    chrome.cookies.getAll({
      ...(domain ? { domain } : { url }),
      ...(name !== undefined ? { name } : {}),
      ...(params.path !== undefined && params.action !== 'set' ? { path: params.path } : {}),
      ...(storeId ? { storeId } : {}),
    });
  const remove = async (cookies: chrome.cookies.Cookie[]) => {
    for (const cookie of cookies) {
      await chrome.cookies.remove({ url: cookieUrl(cookie), name: cookie.name, storeId: cookie.storeId });
    }
    return cookies.length;
  };

  switch (params.action) {
    case 'get':
      return (await matching()).map(toCookieInfo);
    case 'set': {
      if (name === undefined) throw new Error('cookies set requires name');
      const cookie = await chrome.cookies.set({
        url: url ?? cookieUrl({ domain: domain!, path: params.path, secure: params.secure }),
        name,
        value: params.value ?? '',
        domain,
        path: params.path,
        secure: params.secure,
        httpOnly: params.httpOnly,
        sameSite: params.sameSite,
        expirationDate: params.expirationDate,
        storeId,
      });
      if (!cookie) throw new Error('The browser rejected the cookie');
      return { ok: true, cookie: toCookieInfo(cookie) };
    }
    case 'delete':
      if (name === undefined) throw new Error('cookies delete requires name; use clear to remove all');
      return { ok: true, removed: await remove(await matching()) };
    case 'clear':
      return { ok: true, removed: await remove(await matching()) };
    default:
      throw new Error(`Unknown cookies action "${String(params.action)}"`);
  }
}

export async function handleWebStorage(params: Params<'web_storage'>) {
  if (params.action !== 'get' && params.action !== 'get_all') assertNotPaused();
  const tabId = await resolveTabId(params.tabId);
  const { storageType, action, key, value } = params;
  const result = await cdp.requestContent(tabId, { type: 'DOM_WEB_STORAGE', storageType, action, key, value });
  return { tabId, storageType, ...result };
}

// ============================================================================
// Emulation
// ============================================================================

/**
 * Browsers refuse some overrides to extensions (Chromium 159 does so for the timezone), so each
 * setting stands alone: one refusal must not leave the others unapplied, or not reset.
 */
function overrideCollector(tabId: number) {
  const applied: string[] = [];
  const failed: Record<string, string> = {};
  const apply = async (setting: string, method: string, args: Record<string, unknown> = {}) => {
    try {
      await cdp.send(tabId, method, args);
      applied.push(setting);
    } catch (error) {
      failed[setting] = errorMessage(error);
    }
  };
  return { applied, failed, apply };
}

async function resetEmulation(tabId: number): Promise<void> {
  const { failed, apply } = overrideCollector(tabId);
  await apply('viewport', 'Emulation.clearDeviceMetricsOverride');
  await apply('touch', 'Emulation.setTouchEmulationEnabled', { enabled: false });
  await apply('userAgent', 'Emulation.setUserAgentOverride', { userAgent: '' });
  await apply('colorScheme', 'Emulation.setEmulatedMedia', { media: '', features: [] });
  await apply('timezone', 'Emulation.setTimezoneOverride', { timezoneId: '' });
  await apply('geolocation', 'Emulation.clearGeolocationOverride');
  await apply('network', 'Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  // An override this browser never accepts cannot be active either.
  if (/trusted clients/i.test(failed.timezone ?? '')) delete failed.timezone;
  const problems = Object.entries(failed).map(([setting, reason]) => `${setting}: ${reason}`);
  if (problems.length) throw new Error(`Some settings could not be reset: ${problems.join('; ')}`);
}

export const emulationLifetime = new EmulationLifetime(resetEmulation, isTabBusy);

export async function handleEmulate(params: Params<'emulate'>) {
  assertNotPaused();
  const tabId = await resolveTabId(params.tabId);
  await cdp.ensureAttached(tabId);

  if (params.action === 'reset') {
    emulationLifetime.stop(tabId);
    await resetEmulation(tabId);
    return { ok: true, tabId, reset: true };
  }

  const { applied, failed, apply } = overrideCollector(tabId);
  const { width, height, deviceScaleFactor, mobile, touch, latitude, longitude } = params;
  if ((latitude === undefined) !== (longitude === undefined)) {
    throw new Error('Geolocation requires both latitude and longitude');
  }
  if ([width, height, deviceScaleFactor, mobile].some((value) => value !== undefined)) {
    // Zero means "keep the real value".
    await apply('viewport', 'Emulation.setDeviceMetricsOverride', {
      width: width ?? 0,
      height: height ?? 0,
      deviceScaleFactor: deviceScaleFactor ?? 0,
      mobile: mobile ?? false,
    });
  }
  if (touch !== undefined) {
    const args = { enabled: touch, ...(touch ? { maxTouchPoints: 5 } : {}) };
    await apply('touch', 'Emulation.setTouchEmulationEnabled', args);
  }
  if (params.userAgent !== undefined) {
    await apply('userAgent', 'Emulation.setUserAgentOverride', { userAgent: params.userAgent });
  }
  if (params.colorScheme) {
    const value = params.colorScheme === 'no-preference' ? '' : params.colorScheme;
    await apply('colorScheme', 'Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    });
  }
  if (params.timezone !== undefined) {
    await apply('timezone', 'Emulation.setTimezoneOverride', { timezoneId: params.timezone });
  }
  if (latitude !== undefined) {
    const accuracy = params.accuracy ?? 50;
    await apply('geolocation', 'Emulation.setGeolocationOverride', { latitude, longitude, accuracy });
  }
  const { offline, latencyMs, downloadKbps, uploadKbps } = params;
  if ([offline, latencyMs, downloadKbps, uploadKbps].some((value) => value !== undefined)) {
    const bytesPerSecond = (kbps: number | undefined) => (kbps === undefined ? -1 : (kbps * 1000) / 8);
    await apply('network', 'Network.emulateNetworkConditions', {
      offline: offline ?? false,
      latency: latencyMs ?? 0,
      downloadThroughput: bytesPerSecond(downloadKbps),
      uploadThroughput: bytesPerSecond(uploadKbps),
    });
  }

  if (applied.length) emulationLifetime.start(tabId);
  const reasons = Object.values(failed);
  if (!applied.length) {
    throw new Error(reasons.length ? reasons.join('; ') : 'emulate requires at least one setting, or action "reset"');
  }
  return { ok: !reasons.length, tabId, applied, ...(reasons.length ? { failed } : {}) };
}

// ============================================================================
// Offscreen document and clipboard
// ============================================================================

type OffscreenRequest = { type: 'CLIPBOARD_READ' | 'DETECT_BRAVE' } | { type: 'CLIPBOARD_WRITE'; text: string };

let creatingOffscreen: Promise<void> | undefined;

async function ensureOffscreen(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['CLIPBOARD'],
      justification: 'Read and write the clipboard on behalf of the connected automation agent',
    })
    .finally(() => {
      creatingOffscreen = undefined;
    });
  await creatingOffscreen;
}

export async function askOffscreen<T = any>(request: OffscreenRequest): Promise<T> {
  await ensureOffscreen();
  const response = await cdp.withTimeout(
    chrome.runtime.sendMessage({ target: 'offscreen', ...request }),
    5_000,
    'Offscreen document did not answer',
  );
  if (!response?.ok) throw new Error(response?.error ?? 'Offscreen document did not answer');
  return response as T;
}

export async function handleClipboard(params: Params<'clipboard'>) {
  assertNotPaused();
  const { action } = params;
  const text = params.text ?? '';
  if (action === 'write' && params.text === undefined) throw new Error('clipboard write requires text');
  try {
    if (action === 'write') {
      await askOffscreen({ type: 'CLIPBOARD_WRITE', text });
      return { ok: true };
    }
    const response = await askOffscreen<{ text: string }>({ type: 'CLIPBOARD_READ' });
    return { ok: true, text: response.text };
  } catch (offscreenError) {
    // The page's own clipboard only works on secure, focused documents, hence second choice.
    try {
      const tabId = await resolveTabId(params.tabId);
      const [injection] = await cdp.withTimeout(
        chrome.scripting.executeScript({
          target: { tabId },
          args: [action, text],
          func: async (operation: string, value: string) => {
            if (operation === 'read') return navigator.clipboard.readText();
            await navigator.clipboard.writeText(value);
            return '';
          },
        }),
        5_000,
        'timed out',
      );
      // A rejection inside the page surfaces as a missing result, not as an exception.
      if (typeof injection?.result !== 'string') throw new Error('the page denied clipboard access');
      return action === 'read' ? { ok: true, text: injection.result } : { ok: true };
    } catch (pageError) {
      throw new Error(
        `Clipboard ${action} failed: ${errorMessage(offscreenError)}; page fallback: ${errorMessage(pageError)}`,
      );
    }
  }
}
