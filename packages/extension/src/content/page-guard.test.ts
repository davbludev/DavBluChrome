import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box, page } from '../dom/fake-layout.js';
import { PageGuard, SETTLE_MS } from './page-guard.js';
import { installResizeHook } from './resize-hook.js';

type Listener = (event: any) => void;
const listeners = new Map<string, Set<Listener>>();
const emit = (type: string, event: object) => {
  for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
};

beforeEach(() => {
  vi.useFakeTimers();
  listeners.clear();
  vi.stubGlobal('getComputedStyle', (box: Box) => box.style);
  vi.stubGlobal('window', {
    innerWidth: 1000,
    innerHeight: 800,
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener: (type: string, listener: Listener) => listeners.get(type)?.delete(listener),
    dispatchEvent: vi.fn(),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('scroll hold', () => {
  it('puts a locked page back after the agent shifted it', () => {
    const { html } = page('hidden', 'visible', 4000);
    const guard = new PageGuard();
    guard.holdScroll('a');
    html.scrollTop = 240;
    guard.releaseScroll('a');
    expect(html.scrollTop).toBe(0);
  });

  it('puts back shifts that arrive late, then lets go', () => {
    const { html, doc } = page('hidden', 'visible', 4000);
    const guard = new PageGuard();
    guard.holdScroll('a');
    guard.releaseScroll('a');
    html.scrollTop = 100;
    emit('scroll', { target: doc });
    expect(html.scrollTop).toBe(0);
    html.scrollTop = 50;
    vi.advanceTimersByTime(SETTLE_MS);
    expect(html.scrollTop).toBe(0);
    html.scrollTop = 70;
    emit('scroll', { target: doc });
    vi.runAllTimers();
    expect(html.scrollTop).toBe(70);
  });

  it('returns to the offset the page itself had, not to zero', () => {
    const { html } = page('hidden', 'visible', 4000);
    html.scrollTop = 300;
    const guard = new PageGuard();
    guard.holdScroll('a');
    html.scrollTop = 500;
    guard.releaseScroll('a');
    expect(html.scrollTop).toBe(300);
  });

  it('keeps scrolling the user can undo, also when the page gets locked meanwhile', () => {
    const { html } = page('visible', 'visible', 4000);
    const guard = new PageGuard();
    guard.holdScroll('a');
    html.scrollTop = 900;
    html.style.overflowY = 'hidden';
    guard.releaseScroll('a');
    expect(html.scrollTop).toBe(900);
  });

  it('restores a large hidden shell but not a small hidden carousel', () => {
    const { body, add } = page('hidden', 'visible', 800);
    const shell = add(body, new Box(0, 0, 1000, 700, { overflow: 'hidden', contentHeight: 1500 }));
    const carousel = add(shell, new Box(0, 0, 300, 200, { overflow: 'hidden', contentHeight: 900 }));
    const guard = new PageGuard();
    guard.holdScroll('a');
    shell.scrollTop = 120;
    carousel.scrollTop = 200;
    guard.releaseScroll('a');
    expect([shell.scrollTop, carousel.scrollTop]).toEqual([0, 200]);
  });

  it('ignores a release without a hold', () => {
    const { html } = page('hidden', 'visible', 4000);
    html.scrollTop = 40;
    new PageGuard().releaseScroll('unknown');
    vi.runAllTimers();
    expect(html.scrollTop).toBe(40);
  });
});

describe('capture shield', () => {
  const pageListener = vi.fn();
  /** Like the browser: in the order of registration, until one stops it. */
  const resize = () => {
    let stopped = false;
    for (const listener of [...(listeners.get('resize') ?? [])]) {
      if (!stopped) listener({ stopImmediatePropagation: () => (stopped = true) });
    }
  };
  beforeEach(() => {
    pageListener.mockClear();
    delete (globalThis as any).__davbluResizeHooked;
    installResizeHook();
    window.addEventListener('resize', pageListener);
  });

  it('hides resize events until the capture has settled', () => {
    page('visible', 'visible', 4000);
    const guard = new PageGuard();
    guard.shieldCapture(true);
    resize();
    guard.shieldCapture(false);
    resize();
    expect(pageListener).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(window.dispatchEvent).not.toHaveBeenCalled();
    resize();
    expect(pageListener).toHaveBeenCalledTimes(1);
  });

  it('restores scrolling lost while the viewport was as tall as the page', () => {
    const { html } = page('visible', 'visible', 4000);
    html.scrollTop = 1000;
    const guard = new PageGuard();
    guard.shieldCapture(true);
    (window as any).innerHeight = 4000;
    html.scrollTop = 0;
    resize();
    expect(html.scrollTop).toBe(0);
    (window as any).innerHeight = 800;
    resize();
    expect(html.scrollTop).toBe(1000);
  });

  it('reports a real resize that happened meanwhile', () => {
    page('visible', 'visible', 4000);
    const guard = new PageGuard();
    guard.shieldCapture(true);
    (window as any).innerWidth = 700;
    guard.shieldCapture(false);
    vi.runAllTimers();
    expect(window.dispatchEvent).toHaveBeenCalledTimes(1);
  });

  it('ends by itself when nobody ends it', () => {
    page('visible', 'visible', 4000);
    new PageGuard().shieldCapture(true);
    vi.runAllTimers();
    resize();
    expect(pageListener).toHaveBeenCalledTimes(1);
  });
});
