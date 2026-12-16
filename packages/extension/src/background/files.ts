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
import { putDownload, state } from './state.js';

type Params<K extends keyof ExtensionCommandParamsMap> = ExtensionCommandParamsMap[K];

// ============================================================================
// Uploads
// ============================================================================

const FILE_CHOOSER_TIMEOUT_MS = 10_000;

export function handleUploadFile(params: Params<'upload_file'>, agent: AgentIdentity) {
  return interact(params, async (tabId) => {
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
  });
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
  chrome.downloads.onCreated.addListener((item) => {
    putDownload(toDownloadInfo(item));
    notifyDownloadWaiters();
  });
  chrome.downloads.onChanged.addListener((delta) => {
    chrome.downloads
      .search({ id: delta.id })
      .then(([item]) => {
        if (item) putDownload(toDownloadInfo(item));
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
function filenameMatcher(pattern: string | undefined): (item: chrome.downloads.DownloadItem) => boolean {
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

export async function handleDownloadFile(
  params: Params<'download_file'>,
  _agent: AgentIdentity,
): Promise<DownloadInfo> {
  assertNotPaused();
  const timeoutMs = params.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;

  let find: () => Promise<chrome.downloads.DownloadItem | undefined>;
  if (params.url && !params.waitForClick) {
    const id = await chrome.downloads.download({
      url: params.url,
      ...(params.filename ? { filename: params.filename } : {}),
      conflictAction: 'uniquify',
      saveAs: false,
    });
    find = async () => (await chrome.downloads.search({ id }))[0];
  } else {
    const since = params.sinceTimestamp ?? Date.now() - 10_000;
    const matches = filenameMatcher(params.filenamePattern);
    find = async () => {
      const recent = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 50 });
      return recent.find((item) => Date.parse(item.startTime) >= since && matches(item));
    };
  }

  for (;;) {
    const item = await find();
    if (item && item.state !== 'in_progress') {
      const info = toDownloadInfo(item);
      putDownload(info);
      return info;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (!item) throw new Error(`No matching download started within ${timeoutMs}ms`);
      const flagged = !['safe', 'accepted'].includes(item.danger)
        ? `; the browser flagged it as "${item.danger}" and may be waiting for the user`
        : !item.filename
          ? '; the browser may be waiting on a "Save As" dialog (turn off "Ask where to save each file before downloading" in browser settings, or pass url directly)'
          : '';
      throw new Error(
        `Download ${item.id} is still in progress after ${timeoutMs}ms (${item.bytesReceived} bytes received)${flagged}`,
      );
    }
    await nextDownloadEvent(Math.min(500, remaining));
  }
}

export async function handleDownloads(params: Params<'downloads'>) {
  if (params.action === 'cancel') {
    if (params.downloadId === undefined) throw new Error('downloads cancel requires downloadId');
    assertNotPaused();
    await chrome.downloads.cancel(params.downloadId);
    const [item] = await chrome.downloads.search({ id: params.downloadId });
    return { ok: true, download: item ? toDownloadInfo(item) : undefined };
  }
  const limit = Math.max(1, params.limit ?? 20);
  const live = (await chrome.downloads.search({ limit, orderBy: ['-startTime'] })).map(toDownloadInfo);
  const merged = new Map([...state.downloads, ...live.map((info) => [info.id, info] as const)]);
  return [...merged.values()]
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime))
    .slice(0, limit);
}
