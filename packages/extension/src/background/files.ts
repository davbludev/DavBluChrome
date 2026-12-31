import { DEFAULT_DOWNLOAD_TIMEOUT_MS } from '@davblu/chrome-shared';
import type { AgentIdentity, DownloadInfo, ExtensionCommandParamsMap } from '@davblu/chrome-shared';
import {
  assertNotPaused,
  clickAt,
  cursorPosition,
  elementHandle,
  evaluateElement,
  hasTarget,
  interact,
  moveCursor,
  resolveTarget,
  showCursor,
} from './actions.js';
import type { ElementHandle, ResolvedTarget } from './actions.js';
import * as cdp from './cdp.js';
import { errorMessage } from './cdp.js';
import * as downloadGuard from './download-guard.js';
import { putDownload, state } from './state.js';

type Params<K extends keyof ExtensionCommandParamsMap> = ExtensionCommandParamsMap[K];

// ============================================================================
// Uploads
// ============================================================================

const FILE_CHOOSER_TIMEOUT_MS = 10_000;

export function handleUploadFile(params: Params<'upload_file'>, agent: AgentIdentity) {
  const upload = async (tabId: number) => {
    if (!params.paths?.length) throw new Error('upload_file requires at least one path');
    const mode = params.mode ?? 'auto';
    const result = (modeUsed: 'input' | 'chooser' | 'drop') => ({
      ok: true,
      modeUsed,
      files: params.paths,
      tabId,
    });

    const target = hasTarget(params) ? await resolveTarget(tabId, params) : undefined;
    if (mode === 'drop') {
      if (!target) throw new Error('mode "drop" requires a target: ref, selector, text, or x and y');
      const dropMethod = await dropFiles(tabId, target, params, agent);
      return { ...result('drop'), dropMethod };
    }
    if (mode !== 'chooser') {
      const input = target
        ? await findFileInput(tabId, target, mode === 'input')
        : await onlyFileInput(tabId, params.frameId);
      if (input) {
        if (target) await moveCursor(tabId, target, agent, fileLabel('Attaching', params.paths));
        assertNotPaused();
        await setFiles(tabId, params.paths, input);
        return result('input');
      }
      if (mode === 'input') throw new Error('Target is not, and does not contain, an <input type="file">');
    }
    if (!target) {
      throw new Error(
        'Cannot pick a file input on its own. Give the file input or the upload button as target: ref, selector, text, or x and y',
      );
    }
    await uploadThroughChooser(tabId, target, params.paths, agent);
    return result('chooser');
  };
  // Converter sites start a download by themselves once the upload is processed.
  return interact(params, upload, { armDownloadGuard: true });
}

function fileLabel(verb: string, paths: readonly string[]): string {
  return `${verb} ${paths.length} file(s)`;
}

/** The target itself if it is a file input; with `nearby`, also one inside it or behind its label. */
async function findFileInput(
  tabId: number,
  target: ResolvedTarget,
  nearby: boolean,
): Promise<ElementHandle | undefined> {
  if (target.tagName && !target.isFileInput && !nearby) return undefined;
  const element = await elementHandle(tabId, target);
  if (!element) return undefined;
  const { result } = await cdp.send(
    tabId,
    'Runtime.callFunctionOn',
    {
      objectId: element.objectId,
      functionDeclaration: `function (nearby) {
        const isFile = (el) => !!el && el.localName === 'input' && el.type === 'file';
        if (isFile(this)) return this;
        if (!nearby) return null;
        const label = this.closest('label');
        if (label && isFile(label.control)) return label.control;
        return (this.shadowRoot || this).querySelector('input[type="file"]');
      }`,
      arguments: [{ value: nearby }],
    },
    { sessionId: element.sessionId },
  );
  return result?.subtype === 'node' ? { objectId: result.objectId, sessionId: element.sessionId } : undefined;
}

/** Without a target, use the page's file input only when there is exactly one to choose from. */
async function onlyFileInput(tabId: number, frameId?: string): Promise<ElementHandle | undefined> {
  const frame = await cdp.resolveChildFrame(tabId, frameId);
  return evaluateElement(
    tabId,
    `(() => {
      const found = [];
      const visit = (root) => {
        found.push(...root.querySelectorAll('input[type="file"]'));
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot);
      };
      visit(document);
      return found.length === 1 ? found[0] : null;
    })()`,
    frame,
  );
}

async function setFiles(
  tabId: number,
  files: readonly string[],
  node: { objectId?: string; backendNodeId?: number; sessionId?: string },
): Promise<void> {
  const { sessionId, objectId } = node;
  let { backendNodeId } = node;
  if (backendNodeId === undefined) {
    const description = await cdp.send(tabId, 'DOM.describeNode', { objectId }, { sessionId });
    backendNodeId = description.node.backendNodeId;
  }
  try {
    await cdp.send(tabId, 'DOM.setFileInputFiles', { files, backendNodeId }, { sessionId });
  } catch (error) {
    throw await explainFileAccess(error);
  }
}

/** Chrome refuses local paths from extensions that lack the file access toggle. */
async function explainFileAccess(error: unknown): Promise<Error> {
  const allowed = await chrome.extension.isAllowedFileSchemeAccess();
  return new Error(
    allowed
      ? errorMessage(error)
      : `${errorMessage(error)}. Enable "Allow access to file URLs" for DavBluChrome on the browser's extensions page, then retry.`,
  );
}

async function uploadThroughChooser(
  tabId: number,
  target: ResolvedTarget,
  files: readonly string[],
  agent: AgentIdentity,
): Promise<void> {
  // The chooser event is reported in the session of the frame that owns the input.
  const sessionIds = [undefined, ...(target.frame?.sessionId ? [target.frame.sessionId] : [])];
  const intercept = (enabled: boolean) =>
    Promise.all(
      sessionIds.map((sessionId) =>
        cdp.send(tabId, 'Page.setInterceptFileChooserDialog', { enabled }, { sessionId }),
      ),
    );
  try {
    await intercept(true);
    const chooser = cdp.waitForFileChooser(tabId, FILE_CHOOSER_TIMEOUT_MS);
    const dialog = await clickAt(tabId, target, agent, { label: fileLabel('Uploading', files) });
    if (dialog) throw cdp.dialogError(dialog);
    const event = await chooser;
    if (event.backendNodeId === undefined) {
      throw new Error('The page opened a file picker that is not backed by a file input; use mode "drop" instead');
    }
    if (event.mode === 'selectSingle' && files.length > 1) {
      throw new Error(`This upload accepts a single file, but ${files.length} were given`);
    }
    await setFiles(tabId, files, { backendNodeId: event.backendNodeId, sessionId: event.sessionId });
  } finally {
    await intercept(false).catch(() => undefined);
  }
}

async function dropFiles(
  tabId: number,
  target: ResolvedTarget,
  params: Params<'upload_file'>,
  agent: AgentIdentity,
): Promise<'data_transfer' | 'cdp_drag'> {
  const from = cursorPosition(tabId);
  showCursor(tabId, {
    type: 'CURSOR_DRAG',
    fromX: from.x,
    fromY: from.y,
    toX: target.x,
    toY: target.y,
    durationMs: 300,
    agent,
    badgeText: fileLabel('Dropping', params.paths),
  });
  state.cursorPos.set(tabId, { x: target.x, y: target.y });

  // Synthetic File objects work with JS dropzones and need no file access permission. CDP is the
  // fallback, not a second pass: running both to completion would upload every file twice.
  if (params.dropFiles?.length && !target.frame) {
    const { ref, selector } = params;
    try {
      await cdp.requestContent(tabId, {
        type: 'DOM_DROP_FILES',
        ...(ref || selector ? { ref, selector } : { x: target.x, y: target.y }),
        files: params.dropFiles,
      });
      return 'data_transfer';
    } catch (error) {
      console.debug(`[davblu] DataTransfer drop failed, trying CDP drag: ${errorMessage(error)}`);
    }
  }
  assertNotPaused();
  const data = { items: [], files: params.paths, dragOperationsMask: 1 };
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      const event = { type, x: target.x, y: target.y, data };
      await cdp.sendUntilDialog(tabId, 'Input.dispatchDragEvent', event, { timeoutMs: 10_000 });
    }
  } catch (error) {
    throw await explainFileAccess(error);
  }
  return 'cdp_drag';
}

// ============================================================================
// Downloads
// ============================================================================

const downloadWaiters = new Set<() => void>();

function notifyDownloadWaiters(): void {
  for (const wake of [...downloadWaiters]) wake();
}

/** Resolves on the next download event, or after `ms` as a safety net against missed events. */
function nextDownloadEvent(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      downloadWaiters.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    downloadWaiters.add(wake);
  });
}

/** Registers download listeners. Must run synchronously at service worker startup. */
export function initDownloadListeners(): void {
  chrome.downloads.onDeterminingFilename.addListener(downloadGuard.handleDeterminingFilename);
  downloadGuard.onSilentDownloadEvent(notifyDownloadWaiters);
  chrome.downloads.onCreated.addListener((item) => {
    if (downloadGuard.isSuppressedDownloadId(item.id)) return;
    putDownload(toDownloadInfo(item));
    notifyDownloadWaiters();
  });
  chrome.downloads.onChanged.addListener((delta) => {
    if (downloadGuard.isSuppressedDownloadId(delta.id)) return;
    chrome.downloads
      .search({ id: delta.id })
      .then(([item]) => {
        if (item && !downloadGuard.isSuppressedDownloadId(item.id)) putDownload(toDownloadInfo(item));
      })
      .catch(() => undefined)
      .finally(notifyDownloadWaiters);
  });
}

function toDownloadInfo(item: chrome.downloads.DownloadItem): DownloadInfo {
  return {
    id: item.id,
    url: item.url,
    finalUrl: item.finalUrl || undefined,
    filename: item.filename,
    mime: item.mime || undefined,
    state: item.state,
    error: item.error,
    fileSize: item.fileSize > 0 ? item.fileSize : item.totalBytes,
    bytesReceived: item.bytesReceived,
    startTime: item.startTime,
    endTime: item.endTime,
    savedPath: item.state === 'complete' ? item.filename : undefined,
  };
}

/** Treats the pattern as a regular expression, or as plain text when it is not a valid one. */
function filenameMatcher(
  pattern: string | undefined,
): (item: { filename: string; finalUrl?: string; url: string }) => boolean {
  if (!pattern) return () => true;
  let matches: (text: string) => boolean;
  try {
    const regex = new RegExp(pattern, 'i');
    matches = (text) => regex.test(text);
  } catch {
    matches = (text) => text.toLowerCase().includes(pattern.toLowerCase());
  }
  // While in progress the final name may not be known yet, hence the URL as a second chance.
  return (item) => matches(item.filename.split(/[\\/]/).pop() ?? '') || matches(item.finalUrl || item.url);
}

async function findCompletedMatchingDownload(
  since: number,
  silentSince: number,
  matches: (item: { filename: string; finalUrl?: string; url: string }) => boolean,
  tabId?: number,
): Promise<DownloadInfo | undefined> {
  const silent = downloadGuard.claimCompletedSilentDownload({ since: silentSince, tabId, matches });
  if (silent) return silent;

  // When scoped to a specific tab, do not match unattributed browser-wide native downloads.
  if (tabId !== undefined) return undefined;

  const recent = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 50 });
  const native = recent.find(
    (item) =>
      !downloadGuard.isSuppressedDownloadId(item.id) &&
      item.state === 'complete' &&
      Date.parse(item.startTime) >= since &&
      matches(item),
  );
  if (native) {
    const info = toDownloadInfo(native);
    putDownload(info);
    return info;
  }
  return undefined;
}

export async function handleDownloadFile(
  params: Params<'download_file'>,
  agent: AgentIdentity,
): Promise<DownloadInfo> {
  assertNotPaused();
  const timeoutMs = params.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;

  // 1. Direct URL silent download (bypasses chrome.downloads.download so Save As never prompts).
  if (params.url && !params.waitForClick && !hasTarget(params)) {
    return downloadGuard.fetchUrlToBridge({
      url: params.url,
      tabId: params.tabId,
      preferredFilename: params.filename,
      transferId: params.transferId,
      timeoutMs,
    });
  }

  // 2. Click-target silent download: arm guard & reserve explicit waiter inside withTabLock,
  //    then release lock immediately after clicking and await completion (supports countdown pages).
  if (hasTarget(params)) {
    const { waitPromise } = await interact(params, async (tabId) => {
      const target = await resolveTarget(tabId, params);
      const reservation = downloadGuard.registerExplicitWaiter({
        tabId,
        transferId: params.transferId,
        filenamePattern: params.filenamePattern,
        preferredFilename: params.filename,
        timeoutMs,
      });
      reservation.promise.catch(() => undefined);
      try {
        await downloadGuard.armTab(tabId, { deadline: Date.now() + timeoutMs });
        const dialog = await clickAt(tabId, target, agent, { label: 'Downloading' });
        if (dialog) {
          reservation.cancel();
          throw cdp.dialogError(dialog);
        }
      } catch (error) {
        reservation.cancel();
        throw error;
      }
      return { tabId, waitPromise: reservation.promise };
    });
    return waitPromise;
  }

  // 3. waitForClick / wait-only: check recent completed silent/native downloads first, then wait.
  const since = params.sinceTimestamp ?? Date.now() - 10_000;
  // A capture belongs to the agent, so one made since its last action counts however long ago that was.
  const silentSince = params.sinceTimestamp ?? Math.min(since, downloadGuard.lastAgentActionAt(params.tabId) ?? since);
  const matches = filenameMatcher(params.filenamePattern);
  const existing = await findCompletedMatchingDownload(since, silentSince, matches, params.tabId);
  if (existing) return existing;

  const deadline = Date.now() + timeoutMs;
  if (params.tabId !== undefined) {
    await downloadGuard.armTab(params.tabId, { deadline, sameAction: true }).catch(() => undefined);
  }

  const reservation = downloadGuard.registerExplicitWaiter({
    tabId: params.tabId,
    transferId: params.transferId,
    filenamePattern: params.filenamePattern,
    preferredFilename: params.filename,
    timeoutMs,
  });

  // Race explicit silent capture against any non-suppressed download already completing in Chrome/state.
  let waiterOutcome: { info?: DownloadInfo; error?: Error } | undefined;
  reservation.promise.then(
    (info) => {
      waiterOutcome = { info };
      notifyDownloadWaiters();
    },
    (error) => {
      waiterOutcome = { error: error instanceof Error ? error : new Error(errorMessage(error)) };
      notifyDownloadWaiters();
    },
  );

  try {
    for (;;) {
      assertNotPaused();
      if (waiterOutcome) {
        if (waiterOutcome.info) return waiterOutcome.info;
        throw waiterOutcome.error!;
      }
      const found = await findCompletedMatchingDownload(since, silentSince, matches, params.tabId);
      if (found) {
        reservation.cancel();
        return found;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        reservation.cancel();
        throw new Error(`No matching download completed within ${timeoutMs}ms`);
      }
      await nextDownloadEvent(Math.min(500, remaining));
    }
  } finally {
    reservation.cancel();
  }
}

export async function handleDownloads(params: Params<'downloads'>) {
  if (params.action === 'cancel') {
    if (params.downloadId === undefined) throw new Error('downloads cancel requires downloadId');
    assertNotPaused();
    if (params.downloadId < 0) {
      const ok = downloadGuard.cancelSilentDownload(params.downloadId);
      const record = state.downloads.get(params.downloadId);
      const clean = record ? stripCaptureId(record) : undefined;
      return { ok, download: clean };
    }
    await chrome.downloads.cancel(params.downloadId);
    const [item] = await chrome.downloads.search({ id: params.downloadId });
    return { ok: true, download: item ? toDownloadInfo(item) : undefined };
  }
  const limit = Math.max(1, params.limit ?? 20);
  const live = (await chrome.downloads.search({ limit, orderBy: ['-startTime'] }))
    .filter((item) => !downloadGuard.isSuppressedDownloadId(item.id))
    .map(toDownloadInfo);
  const merged = new Map<number, DownloadInfo>();
  for (const [id, info] of state.downloads.entries()) {
    if (!downloadGuard.isSuppressedDownloadId(id)) merged.set(id, stripCaptureId(info));
  }
  for (const info of live) merged.set(info.id, info);
  return [...merged.values()]
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime))
    .slice(0, limit);
}

function stripCaptureId(info: DownloadInfo): DownloadInfo {
  if (info.captureId === undefined) return info;
  const { captureId: _ignored, ...rest } = info;
  return rest;
}
