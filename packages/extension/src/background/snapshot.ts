import { stripTabTitleIndicator } from '@davblu/chrome-shared';
import type {
  AgentIdentity,
  ExtensionCommandParamsMap,
  FrameInfo,
  Rect,
  ScreenshotResult,
  SnapshotNode,
  SnapshotResult,
} from '@davblu/chrome-shared';
import { callFrameDom, resolveTabId, resolveTarget } from './actions.js';
import * as cdp from './cdp.js';

type Params<K extends keyof ExtensionCommandParamsMap> = ExtensionCommandParamsMap[K];

/** Shape returned by the content script for DOM_INSPECT_SNAPSHOT. */
interface ContentSnapshot extends Omit<SnapshotResult, 'tabId'> {
  nodes: SnapshotNode[];
  refRects?: Array<{ ref: string; rect: Rect }>;
}

async function crossOriginFrames(tabId: number): Promise<FrameInfo[]> {
  const frames = await cdp.getFrames(tabId);
  const main = frames.find((frame) => !frame.parentFrameId);
  return frames.filter(
    (frame) =>
      frame.parentFrameId && /^https?:/i.test(frame.url) && frame.securityOrigin !== main?.securityOrigin,
  );
}

export async function handleSnapshot(params: Params<'snapshot'>, _agent: AgentIdentity): Promise<SnapshotResult> {
  const tabId = await resolveTabId(params.tabId);
  const { interactiveOnly, selector, maxDepth } = params;
  const frame = await cdp.resolveChildFrame(tabId, params.frameId);
  const raw = frame
    ? await callFrameDom<ContentSnapshot>(tabId, frame, 'snapshot', {
        interactiveOnly,
        selector,
        maxDepth,
        frameId: frame.frameId,
      })
    : await cdp.requestContent<ContentSnapshot>(tabId, {
        type: 'DOM_INSPECT_SNAPSHOT',
        interactiveOnly,
        selector,
        maxDepth,
      });

  let header = '';
  if (!frame) {
    // Attaching here also starts console, network and dialog capture for the tab.
    const foreign = await crossOriginFrames(tabId).catch(() => []);
    if (foreign.length) {
      const lines = foreign.map(
        (f) => `- iframe${f.name ? ` ${JSON.stringify(f.name)}` : ''} ${f.url.slice(0, 200)} [frameId=${f.frameId}]`,
      );
      header = `Cross-origin iframes (not expanded below; pass frameId to inspect or act inside):\n${lines.join('\n')}\n\n`;
    }
  }
  return {
    tabId,
    url: raw.url,
    title: stripTabTitleIndicator(raw.title ?? ''),
    viewport: raw.viewport,
    totalRefs: raw.totalRefs,
    treeText: header + raw.treeText,
    ...(params.includeNodes ? { nodes: raw.nodes } : {}),
  };
}

const MIME_TYPES = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
/** Larger surfaces exceed GPU texture limits. */
const MAX_CAPTURE_PIXELS = 16_384;

export async function handleScreenshot(
  params: Params<'screenshot'>,
  _agent: AgentIdentity,
): Promise<ScreenshotResult> {
  const tabId = await resolveTabId(params.tabId);
  await cdp.ensureAttached(tabId);
  cdp.assertNoDialog(tabId);
  const format = params.format ?? 'jpeg';
  const hideCursor = params.showCursor !== true;
  let annotatedCount: number | undefined;

  try {
    // Resolve first: it may scroll, which moves everything annotations are placed on.
    const element =
      params.ref || params.selector
        ? await resolveTarget(tabId, { ref: params.ref, selector: params.selector })
        : undefined;
    if (params.annotate) {
      const snapshot = await cdp.requestContent<ContentSnapshot>(tabId, {
        type: 'DOM_INSPECT_SNAPSHOT',
        interactiveOnly: true,
      });
      const items = snapshot.refRects ?? [];
      await cdp.sendToContent(tabId, { type: 'SHOW_ANNOTATIONS', items });
      annotatedCount = items.length;
    }
    if (hideCursor) await cdp.sendToContent(tabId, { type: 'CURSOR_SET_VISIBILITY_TEMP', hidden: true });

    const metrics = await cdp.send(tabId, 'Page.getLayoutMetrics');
    const viewport = metrics.cssVisualViewport;
    const { result: ratio } = await cdp.send(tabId, 'Runtime.evaluate', {
      expression: 'devicePixelRatio',
      returnByValue: true,
    });
    const pixelRatio: number = ratio?.value || 1;

    // Clips are in page coordinates, element rects in viewport coordinates.
    let area: Rect = {
      x: viewport.pageX,
      y: viewport.pageY,
      width: viewport.clientWidth,
      height: viewport.clientHeight,
    };
    if (element?.rect) {
      if (element.rect.width < 1 || element.rect.height < 1) throw new Error('Element has no visible area to capture');
      area = { ...element.rect, x: element.rect.x + viewport.pageX, y: element.rect.y + viewport.pageY };
    } else if (params.fullPage) {
      area = { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height };
    }

    const exceedsViewport =
      area.x < viewport.pageX ||
      area.y < viewport.pageY ||
      area.x + area.width > viewport.pageX + viewport.clientWidth ||
      area.y + area.height > viewport.pageY + viewport.clientHeight;

    let scale = params.maxWidth ? Math.min(1, params.maxWidth / (area.width * pixelRatio)) : 1;
    if (params.fullPage) {
      scale = Math.min(scale, MAX_CAPTURE_PIXELS / (Math.max(area.width, area.height) * pixelRatio));
    }
    const needsClip = !!element || !!params.fullPage || scale < 1;
    // Everything above is in CSS pixels, but clips ignore browser zoom.
    const zoom = await chrome.tabs.getZoom(tabId);
    const clip = {
      x: area.x * zoom,
      y: area.y * zoom,
      width: area.width * zoom,
      height: area.height * zoom,
      scale,
    };
    if (exceedsViewport) await cdp.sendToContent(tabId, { type: 'CAPTURE_SHIELD', active: true });
    const data = await cdp.captureScreenshot(tabId, {
      format,
      ...(format === 'png' ? {} : { quality: Math.min(100, Math.max(1, Math.round(params.quality ?? 80))) }),
      ...(needsClip ? { clip } : {}),
      // Resizes the page while capturing, which some apps answer by rebuilding their layout.
      captureBeyondViewport: exceedsViewport,
      fromSurface: true,
    }).finally(() => {
      if (exceedsViewport) cdp.notifyContent(tabId, { type: 'CAPTURE_SHIELD', active: false });
    });
    const size = await imageSize(data, MIME_TYPES[format]);
    return { tabId, format, mimeType: MIME_TYPES[format], dataBase64: data, ...size, annotatedCount };
  } finally {
    if (params.annotate) await cdp.sendToContent(tabId, { type: 'CLEAR_ANNOTATIONS' });
    if (hideCursor) await cdp.sendToContent(tabId, { type: 'CURSOR_SET_VISIBILITY_TEMP', hidden: false });
  }
}

async function imageSize(base64: string, mimeType: string): Promise<{ width?: number; height?: number }> {
  try {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size;
  } catch {
    return {}; // Informational only.
  }
}

export async function handleGetPageContent(params: Params<'get_page_content'>, _agent: AgentIdentity) {
  const tabId = await resolveTabId(params.tabId);
  const requested = params.mode ?? 'markdown';
  const { ref, selector, maxLength } = params;
  if (requested === 'element' && !ref && !selector) throw new Error('mode "element" requires ref or selector');

  const frame = await cdp.resolveChildFrame(tabId, params.frameId);
  if (frame) {
    // There is no markdown converter inside frames: report plain text as what it is.
    const mode = requested === 'markdown' ? 'text' : requested;
    const content = await callFrameDom(tabId, frame, 'content', { mode, ref, selector, maxLength });
    const url = frame.frames.find((candidate) => candidate.frameId === frame.frameId)?.url;
    return { tabId, frameId: frame.frameId, url, mode, ...content };
  }
  const content = await cdp.requestContent(tabId, {
    type: 'DOM_GET_CONTENT',
    mode: requested,
    ref,
    selector,
    maxLength,
  });
  const { url, title } = await chrome.tabs.get(tabId);
  return { tabId, url, title: title !== undefined ? stripTabTitleIndicator(title) : undefined, mode: requested, ...content };
}

export async function handleListFrames(params: Params<'list_frames'>): Promise<FrameInfo[]> {
  return cdp.getFrames(await resolveTabId(params.tabId));
}

export async function handlePrintPdf(params: Params<'print_pdf'>): Promise<{ tabId: number; dataBase64: string }> {
  const tabId = await resolveTabId(params.tabId);
  await cdp.ensureAttached(tabId);
  cdp.assertNoDialog(tabId);
  const { data } = await cdp.send<{ data: string }>(
    tabId,
    'Page.printToPDF',
    {
      landscape: params.landscape ?? false,
      printBackground: params.printBackground ?? true,
      ...(params.scale !== undefined ? { scale: params.scale } : {}),
      ...(params.pageRanges ? { pageRanges: params.pageRanges } : {}),
    },
    { timeoutMs: 60_000 },
  );
  return { tabId, dataBase64: data };
}
