import type { Rect } from '@davblu/chrome-shared';

export interface ScrollChange {
  deltaX?: number;
  deltaY?: number;
  to?: 'top' | 'bottom';
}

export interface ScrollPosition {
  scrollX: number;
  scrollY: number;
}

export interface Revealed {
  /** Relative to the viewport of the outermost document that could be reached. */
  rect: Rect;
  /** False when the center stays clipped: the user could not bring it on screen by scrolling either. */
  reachable: boolean;
  /** Parent documents already handled, so the caller continues after them. */
  framesClimbed: number;
}

/**
 * Scrolls only what the user can scroll back. Native scrollIntoView() and scrollTo() also move
 * `overflow: hidden` boxes; app shells such as Gmail then lose their top part for good.
 *
 * Also serialized with toString() into frames, so it must not reference anything outside its body.
 */
export function createPageScroller() {
  type Axis = 'x' | 'y';
  const axes: Axis[] = ['x', 'y'];

  const parentOf = (element: Element): Element | null =>
    element.assignedSlot ?? element.parentElement ?? (element.getRootNode() as ShadowRoot).host ?? null;

  const viewportOf = (doc: Document): Element => doc.scrollingElement ?? doc.documentElement;

  /** The viewport takes its overflow from <html>, or from <body> when <html> has none. */
  const viewportStyle = (doc: Document): { source: Element; style: CSSStyleDeclaration } => {
    const html = getComputedStyle(doc.documentElement);
    const own = html.overflowX !== 'visible' || html.overflowY !== 'visible' || !doc.body;
    return own
      ? { source: doc.documentElement, style: html }
      : { source: doc.body, style: getComputedStyle(doc.body) };
  };

  const isViewport = (element: Element): boolean => {
    const doc = element.ownerDocument;
    return (
      element === doc.documentElement ||
      element === viewportOf(doc) ||
      (element === doc.body && viewportStyle(doc).source === element)
    );
  };

  const overflowOf = (element: Element, axis: Axis): string => {
    const style = isViewport(element) ? viewportStyle(element.ownerDocument).style : getComputedStyle(element);
    return axis === 'x' ? style.overflowX : style.overflowY;
  };

  const userScrolls = (element: Element, axis: Axis): boolean => {
    const overflows =
      axis === 'x' ? element.scrollWidth > element.clientWidth : element.scrollHeight > element.clientHeight;
    if (!overflows) return false;
    const overflow = overflowOf(element, axis);
    return overflow === 'auto' || overflow === 'scroll' || (overflow === 'visible' && isViewport(element));
  };

  /** Area in which the content of an element shows, and its scale under CSS transforms. */
  const clipOf = (element: Element) => {
    if (isViewport(element)) {
      const view = element.ownerDocument.defaultView!;
      return { x: 0, y: 0, width: view.innerWidth, height: view.innerHeight, scaleX: 1, scaleY: 1 };
    }
    const rect = element.getBoundingClientRect();
    const scaleX = rect.width / ((element as HTMLElement).offsetWidth || rect.width || 1);
    const scaleY = rect.height / ((element as HTMLElement).offsetHeight || rect.height || 1);
    return {
      x: rect.x + element.clientLeft * scaleX,
      y: rect.y + element.clientTop * scaleY,
      width: element.clientWidth * scaleX,
      height: element.clientHeight * scaleY,
      scaleX,
      scaleY,
    };
  };

  /** Ancestors whose scrolling moves the element, or whose overflow clips it, innermost first. */
  const clippingAncestors = (element: Element): Element[] => {
    const found: Element[] = [];
    let { position } = getComputedStyle(element);
    for (let node = parentOf(element); node && !isViewport(node); node = parentOf(node)) {
      const style = getComputedStyle(node);
      const containsFixed =
        [style.transform, style.perspective, style.filter].some((value) => !!value && value !== 'none') ||
        /paint|layout|strict|content/.test(style.contain ?? '') ||
        /transform|perspective|filter/.test(style.willChange ?? '');
      if (position === 'fixed' && !containsFixed) continue;
      if (position === 'absolute' && style.position === 'static' && !containsFixed) continue;
      if (style.overflowX !== 'visible' || style.overflowY !== 'visible') found.push(node);
      position = style.position;
    }
    // Nothing scrolls a fixed element, but the viewport still clips it.
    if (position !== 'fixed') found.push(viewportOf(element.ownerDocument));
    return found;
  };

  const scrollNow = (element: Element, left: number, top: number) =>
    element.scrollBy({ left, top, behavior: 'instant' });

  const centerOf = (rect: Rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });

  /** Distance that centers the rect on one axis; 0 when it already shows well enough. */
  const distance = (rect: Rect, clip: Rect, axis: Axis, force: boolean): number => {
    const size = axis === 'x' ? 'width' : 'height';
    const offset = centerOf(rect)[axis] - (clip[axis] + clip[size] / 2);
    const slack = (clip[size] - rect[size]) / 2;
    // Taller than its container: having the click point on screen is enough.
    const allowed = slack >= 0 ? slack + 1 : clip[size] / 2;
    return force || Math.abs(offset) > allowed ? offset : 0;
  };

  const isRelated = (a: Element, b: Element): boolean => {
    for (let node: Element | null = a; node; node = parentOf(node)) if (node === b) return true;
    for (let node: Element | null = b; node; node = parentOf(node)) if (node === a) return true;
    return false;
  };

  /** Another element, such as a sticky header, would receive the click. */
  const isCovered = (element: Element, rect: Rect): boolean => {
    const { x, y } = centerOf(rect);
    const hit = (element.getRootNode() as Document | ShadowRoot).elementFromPoint(x, y);
    return !!hit && !isRelated(element, hit);
  };

  /** Returns whether the center of the rect is visible in the document of the element. */
  const revealInDocument = (element: Element, rectNow: () => Rect): boolean => {
    const ancestors = clippingAncestors(element);
    const scrollAll = (force: boolean) => {
      for (const ancestor of ancestors) {
        const clip = clipOf(ancestor);
        const rect = rectNow();
        const left = userScrolls(ancestor, 'x') ? distance(rect, clip, 'x', force) / clip.scaleX : 0;
        const top = userScrolls(ancestor, 'y') ? distance(rect, clip, 'y', force) / clip.scaleY : 0;
        if (left || top) scrollNow(ancestor, left, top);
      }
    };
    scrollAll(false);
    if (isCovered(element, rectNow())) {
      const before = ancestors.map((ancestor) => [ancestor.scrollLeft, ancestor.scrollTop] as const);
      scrollAll(true);
      if (isCovered(element, rectNow())) {
        // Covered for another reason, such as a label or a modal: scrolling is no help.
        ancestors.forEach((ancestor, index) => {
          const [left, top] = before[index]!;
          scrollNow(ancestor, left - ancestor.scrollLeft, top - ancestor.scrollTop);
        });
      }
    }
    const center = centerOf(rectNow());
    return [...ancestors, viewportOf(element.ownerDocument)].every((ancestor) => {
      const clip = clipOf(ancestor);
      return axes.every((axis) => {
        if (!isViewport(ancestor) && overflowOf(ancestor, axis) === 'visible') return true;
        const end = clip[axis] + (axis === 'x' ? clip.width : clip.height);
        return center[axis] >= clip[axis] && center[axis] <= end;
      });
    });
  };

  const withinFrame = (frame: Element, inner: Rect): Rect => {
    const { x, y, scaleX, scaleY } = clipOf(frame);
    return {
      x: x + inner.x * scaleX,
      y: y + inner.y * scaleY,
      width: inner.width * scaleX,
      height: inner.height * scaleY,
    };
  };

  /** Brings the element, or an area inside an iframe element, on screen through all reachable documents. */
  const reveal = (target: Element, innerRect?: Rect): Revealed => {
    let element = target;
    let rectNow = (): Rect => {
      if (innerRect) return withinFrame(target, innerRect);
      const { x, y, width, height } = target.getBoundingClientRect();
      return { x, y, width, height };
    };
    // Not rendered: there is nothing to scroll to.
    if (!target.getClientRects().length) return { rect: rectNow(), reachable: false, framesClimbed: 0 };

    let reachable = revealInDocument(element, rectNow);
    let framesClimbed = 0;
    for (;;) {
      const frame = element.ownerDocument.defaultView?.frameElement;
      if (!frame) return { rect: rectNow(), reachable, framesClimbed };
      const inner = rectNow;
      rectNow = () => withinFrame(frame, inner());
      element = frame;
      framesClimbed++;
      reachable = revealInDocument(element, rectNow) && reachable;
    }
  };

  /** On pages that scroll in a panel instead of the viewport, that panel is what "the page" means. */
  const largestScroller = (): Element | null => {
    const view = clipOf(viewportOf(document));
    let best: Element | null = null;
    let bestArea = 0;
    const pending = Array.from(document.body?.children ?? []);
    if (document.body && !isViewport(document.body)) pending.push(document.body);
    while (pending.length) {
      const element = pending.pop()!;
      if (element !== document.body) pending.push(...Array.from(element.children));
      if (element.shadowRoot) pending.push(...Array.from(element.shadowRoot.children));
      if (!userScrolls(element, 'y')) continue;
      const clip = clipOf(element);
      const width = Math.min(clip.x + clip.width, view.width) - Math.max(clip.x, 0);
      const height = Math.min(clip.y + clip.height, view.height) - Math.max(clip.y, 0);
      const area = Math.max(0, width) * Math.max(0, height);
      if (area > bestArea) {
        best = element;
        bestArea = area;
      }
    }
    return best;
  };

  const scrollerFor = (element?: Element): Element | null => {
    const viewport = viewportOf(element?.ownerDocument ?? document);
    for (let node = element ?? null; node && !isViewport(node); node = parentOf(node)) {
      if (userScrolls(node, 'y')) return node;
    }
    if (userScrolls(viewport, 'y')) return viewport;
    return element ? null : largestScroller();
  };

  /** Scrolls to an end, or by a distance; leaves everything in place where the user cannot scroll. */
  const scroll = (element: Element | undefined, change: ScrollChange): ScrollPosition => {
    const viewport = viewportOf(document);
    const target = (change.to ? scrollerFor(element) : element) ?? element ?? viewport;
    if (change.to) {
      const end = change.to === 'top' ? 0 : target.scrollHeight;
      if (userScrolls(target, 'y')) scrollNow(target, 0, end - target.scrollTop);
    } else {
      const left = userScrolls(target, 'x') ? (change.deltaX ?? 0) : 0;
      const top = userScrolls(target, 'y') ? (change.deltaY ?? 0) : 0;
      if (left || top) scrollNow(target, left, top);
    }
    return { scrollX: target.scrollLeft, scrollY: target.scrollTop };
  };

  return { reveal, scroll, userScrolls, isViewport };
}

export type PageScroller = ReturnType<typeof createPageScroller>;
