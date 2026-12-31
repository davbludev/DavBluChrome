import { createPageScroller } from '../dom/page-scroller.js';
import { setResizeInterceptor } from './resize-hook.js';

/** The browser scrolls a caret into view, and scripts animate, slightly after the command returned. */
export const SETTLE_MS = 1_000;
const SHIELD_SETTLE_MS = 500;
/** Longest capture plus slack: resize events must come back even if the extension went away. */
const SHIELD_LIMIT_MS = 30_000;
/** Share of the viewport from which a box counts as the shell of the app, not as a widget in it. */
const SHELL_AREA = 0.5;

interface Offset {
  /** Undefined where the user could scroll, so any new position is fine. */
  x: number | undefined;
  y: number | undefined;
}
type Baseline = Map<Element, Offset>;

const scroller = createPageScroller();

function* scrollBoxes(): Generator<Element> {
  const pending: Element[] = [document.documentElement];
  while (pending.length) {
    const element = pending.pop()!;
    if (
      scroller.isViewport(element) ||
      element.scrollWidth > element.clientWidth ||
      element.scrollHeight > element.clientHeight
    ) {
      yield element;
    }
    pending.push(...Array.from(element.children), ...Array.from(element.shadowRoot?.children ?? []));
    const inner = (element as HTMLIFrameElement).contentDocument?.documentElement;
    if (inner) pending.push(inner);
  }
}

function isShell(element: Element): boolean {
  if (scroller.isViewport(element)) return true;
  if ((element as HTMLElement).isContentEditable) return false; // Has to follow its caret.
  const { width, height } = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView;
  return !!view && width * height >= view.innerWidth * view.innerHeight * SHELL_AREA;
}

/** Undoes what agent commands do to the page behind the back of the user. */
export class PageGuard {
  private readonly baselines = new Map<string, Baseline>();
  private endShield: (() => void) | undefined;
  private shieldTimer: ReturnType<typeof setTimeout> | undefined;

  /** Remembers the offsets that the user could not restore by scrolling. */
  holdScroll(id: string): void {
    const baseline: Baseline = new Map();
    for (const element of scrollBoxes()) {
      const x = scroller.userScrolls(element, 'x') ? undefined : element.scrollLeft;
      const y = scroller.userScrolls(element, 'y') ? undefined : element.scrollTop;
      if (x !== 0 || y !== 0) baseline.set(element, { x, y });
    }
    this.baselines.set(id, baseline);
  }

  /** Puts shifted app shells back, now and until late scrolling has settled. */
  releaseScroll(id: string): void {
    const baseline = this.baselines.get(id);
    if (!baseline) return;
    this.baselines.delete(id);
    const restoreAll = () => {
      for (const element of scrollBoxes()) restore(element, baseline);
    };
    const onScroll = ({ target }: Event) => {
      const element = target && 'documentElement' in target ? (target as Document).scrollingElement : target;
      if (element) restore(element as Element, baseline);
    };
    restoreAll();
    window.addEventListener('scroll', onScroll, true);
    setTimeout(() => {
      window.removeEventListener('scroll', onScroll, true);
      restoreAll();
    }, SETTLE_MS);
  }

  /**
   * A capture beyond the viewport resizes the page for a moment and reverts it. Hides that from the
   * page, and restores the scrolling that is lost while the viewport is as tall as the content.
   */
  shieldCapture(active: boolean): void {
    if (active && !this.endShield) {
      const { innerWidth, innerHeight } = window;
      const hasOriginalSize = () => window.innerWidth === innerWidth && window.innerHeight === innerHeight;
      const offsets = Array.from(scrollBoxes(), (element) => ({
        element,
        left: element.scrollLeft,
        top: element.scrollTop,
      }));
      setResizeInterceptor((event) => {
        event.stopImmediatePropagation();
        if (!hasOriginalSize()) return;
        for (const { element, left, top } of offsets) {
          if (element.scrollLeft === left && element.scrollTop === top) continue;
          element.scrollBy({ left: left - element.scrollLeft, top: top - element.scrollTop, behavior: 'instant' });
        }
      });
      this.endShield = () => {
        setResizeInterceptor(undefined);
        this.endShield = undefined;
        // The user resized the window meanwhile.
        if (!hasOriginalSize()) window.dispatchEvent(new Event('resize'));
      };
    }
    clearTimeout(this.shieldTimer);
    this.shieldTimer = setTimeout(() => this.endShield?.(), active ? SHIELD_LIMIT_MS : SHIELD_SETTLE_MS);
  }
}

function restore(element: Element, baseline: Baseline): void {
  const { x, y } = baseline.get(element) ?? { x: 0, y: 0 };
  const left = x === undefined || scroller.userScrolls(element, 'x') ? 0 : x - element.scrollLeft;
  const top = y === undefined || scroller.userScrolls(element, 'y') ? 0 : y - element.scrollTop;
  if ((left || top) && isShell(element)) element.scrollBy({ left, top, behavior: 'instant' });
}
