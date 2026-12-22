import {
  TAB_TITLE_ACTIVE_PREFIX,
  TAB_TITLE_PAUSED_PREFIX,
  stripTabTitleIndicator,
} from '@davblu/chrome-shared';

export type TabTitleMode = 'none' | 'active' | 'paused';

function prefixFor(mode: TabTitleMode): string {
  if (mode === 'active') return TAB_TITLE_ACTIVE_PREFIX;
  if (mode === 'paused') return TAB_TITLE_PAUSED_PREFIX;
  return '';
}

function formatTitle(prefix: string, clean: string): string {
  if (!prefix) return clean;
  // Chrome trims trailing ASCII whitespace from document.title, so keep empty titles trimmed too.
  return clean ? prefix + clean : prefix.trimEnd();
}

export class TabTitleController {
  private mode: TabTitleMode = 'none';
  private applying = false;
  private observer?: MutationObserver;
  private observedTitle?: Element;
  private listenersAttached = false;

  private readonly onPageHide = () => {
    if (this.mode === 'none') return;
    this.restore();
  };

  private readonly onPageShow = () => {
    if (this.mode === 'none') return;
    this.apply();
  };

  private attachLifecycle(): void {
    if (this.listenersAttached) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('pageshow', this.onPageShow);
    this.listenersAttached = true;
  }

  private detachLifecycle(): void {
    if (!this.listenersAttached) return;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this.onPageHide);
      window.removeEventListener('pageshow', this.onPageShow);
    }
    this.listenersAttached = false;
  }

  private ensureObserver(): void {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.head) {
      return;
    }
    if (!this.observer) {
      this.observer = new MutationObserver(() => {
        if (this.applying || this.mode === 'none') return;
        this.syncTitleObserver();
        this.apply();
      });
      this.observer.observe(document.head, { childList: true });
    }
    this.syncTitleObserver();
  }

  private syncTitleObserver(): void {
    if (!this.observer || typeof document === 'undefined' || !document.head) return;
    const titleEl =
      typeof document.head.querySelector === 'function'
        ? document.head.querySelector('title')
        : null;
    if (!titleEl || titleEl === this.observedTitle) return;
    this.observedTitle = titleEl;
    this.observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
  }

  private stopObserver(): void {
    this.observer?.disconnect();
    this.observer = undefined;
    this.observedTitle = undefined;
  }

  private writeTitle(next: string): void {
    if (typeof document === 'undefined' || typeof document.title !== 'string') return;
    if (document.title === next) return;
    this.applying = true;
    try {
      document.title = next;
    } finally {
      this.observer?.takeRecords();
      this.applying = false;
    }
  }

  private apply(): void {
    const clean = this.getCleanTitle();
    this.writeTitle(formatTitle(prefixFor(this.mode), clean));
  }

  private restore(): void {
    this.writeTitle(this.getCleanTitle());
  }

  getCleanTitle(): string {
    if (typeof document === 'undefined' || typeof document.title !== 'string') return '';
    return stripTabTitleIndicator(document.title);
  }

  setMode(mode: TabTitleMode): void {
    const prev = this.mode;
    this.mode = mode;
    if (mode === 'none') {
      this.stopObserver();
      this.detachLifecycle();
      if (prev !== 'none') this.restore();
      return;
    }
    this.attachLifecycle();
    this.ensureObserver();
    this.apply();
  }

  dispose(): void {
    const wasActive = this.mode !== 'none';
    this.mode = 'none';
    this.stopObserver();
    this.detachLifecycle();
    if (wasActive) this.restore();
  }
}
