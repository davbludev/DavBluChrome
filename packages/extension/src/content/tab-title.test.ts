import {
  TAB_TITLE_ACTIVE_PREFIX,
  TAB_TITLE_PAUSED_PREFIX,
  stripTabTitleIndicator,
} from '@davblu/chrome-shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TabTitleController } from './tab-title.js';

interface FakeObserverInstance {
  callback: () => void;
  observed: Array<{ target: unknown; options: unknown }>;
  disconnected: boolean;
  takeRecords: ReturnType<typeof vi.fn>;
  trigger: () => void;
}

function setupFakeEnv(initialTitle = 'Example') {
  const listeners = new Map<string, Set<() => void>>();
  let titleEl: Record<string, unknown> | null = { tagName: 'TITLE' };
  const observers: FakeObserverInstance[] = [];

  class FakeMutationObserver {
    observed: Array<{ target: unknown; options: unknown }> = [];
    disconnected = false;
    takeRecords = vi.fn(() => []);
    constructor(readonly callback: () => void) {
      observers.push(this);
    }
    observe(target: unknown, options: unknown) {
      this.observed.push({ target, options });
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.callback();
    }
  }

  const head = {
    querySelector: (selector: string) => (selector === 'title' ? titleEl : null),
  };
  const doc = {
    title: initialTitle,
    head,
  };
  const win = {
    addEventListener: (event: string, fn: () => void) => {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn);
    },
    emit: (event: string) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn();
    },
  };

  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('MutationObserver', FakeMutationObserver);

  return {
    doc,
    win,
    observers,
    setTitleElement: (el: Record<string, unknown> | null) => {
      titleEl = el;
    },
    listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('stripTabTitleIndicator', () => {
  it('strips active, paused, stacked, and whitespace-trimmed empty prefixes', () => {
    expect(stripTabTitleIndicator(`${TAB_TITLE_ACTIVE_PREFIX}Docs`)).toBe('Docs');
    expect(stripTabTitleIndicator(`${TAB_TITLE_PAUSED_PREFIX}Docs`)).toBe('Docs');
    expect(stripTabTitleIndicator(`${TAB_TITLE_ACTIVE_PREFIX}${TAB_TITLE_PAUSED_PREFIX}Docs`)).toBe('Docs');
    expect(stripTabTitleIndicator(TAB_TITLE_ACTIVE_PREFIX.trimEnd())).toBe('');
    expect(stripTabTitleIndicator(TAB_TITLE_PAUSED_PREFIX.trimEnd())).toBe('');
  });

  it('preserves titles that start with the same glyph without the zero-width sentinel', () => {
    expect(stripTabTitleIndicator('✦ Starred')).toBe('✦ Starred');
    expect(stripTabTitleIndicator('⏸ Paused')).toBe('⏸ Paused');
    expect(stripTabTitleIndicator('Plain Title')).toBe('Plain Title');
  });
});

describe('TabTitleController', () => {
  it('applies active/paused prefixes idempotently and restores clean title on none', () => {
    const env = setupFakeEnv('Home');
    const controller = new TabTitleController();

    controller.setMode('active');
    expect(env.doc.title).toBe(`${TAB_TITLE_ACTIVE_PREFIX}Home`);
    controller.setMode('active');
    expect(env.doc.title).toBe(`${TAB_TITLE_ACTIVE_PREFIX}Home`);

    controller.setMode('paused');
    expect(env.doc.title).toBe(`${TAB_TITLE_PAUSED_PREFIX}Home`);
    expect(controller.getCleanTitle()).toBe('Home');

    controller.setMode('none');
    expect(env.doc.title).toBe('Home');
    expect(env.observers[0]?.disconnected).toBe(true);
    expect(env.listenerCount('pagehide')).toBe(0);
  });

  it('handles empty titles without trailing ASCII whitespace', () => {
    const env = setupFakeEnv('');
    const controller = new TabTitleController();

    controller.setMode('active');
    expect(env.doc.title).toBe(TAB_TITLE_ACTIVE_PREFIX.trimEnd());
    controller.setMode('none');
    expect(env.doc.title).toBe('');
  });

  it('re-prefixes SPA title mutations and restores the latest real title', () => {
    const env = setupFakeEnv('Inbox');
    const controller = new TabTitleController();

    controller.setMode('active');
    expect(env.doc.title).toBe(`${TAB_TITLE_ACTIVE_PREFIX}Inbox`);
    expect(env.observers[0]?.takeRecords).toHaveBeenCalled();

    // Simulate SPA updating document.title directly.
    env.doc.title = 'Inbox (3)';
    env.observers[0]!.trigger();
    expect(env.doc.title).toBe(`${TAB_TITLE_ACTIVE_PREFIX}Inbox (3)`);

    // Simulate <head> replacing the <title> element.
    const nextTitleEl = { tagName: 'TITLE' };
    env.setTitleElement(nextTitleEl);
    env.doc.title = 'Settings';
    env.observers[0]!.trigger();
    expect(env.doc.title).toBe(`${TAB_TITLE_ACTIVE_PREFIX}Settings`);
    expect(env.observers[0]!.observed.some((entry) => entry.target === nextTitleEl)).toBe(true);

    controller.setMode('none');
    expect(env.doc.title).toBe('Settings');
  });

  it('restores clean title on pagehide and re-applies on pageshow', () => {
    const env = setupFakeEnv('Dashboard');
    const controller = new TabTitleController();

    controller.setMode('paused');
    expect(env.doc.title).toBe(`${TAB_TITLE_PAUSED_PREFIX}Dashboard`);

    env.win.emit('pagehide');
    expect(env.doc.title).toBe('Dashboard');

    env.win.emit('pageshow');
    expect(env.doc.title).toBe(`${TAB_TITLE_PAUSED_PREFIX}Dashboard`);

    controller.dispose();
    expect(env.doc.title).toBe('Dashboard');
  });

  it('works cleanly when MutationObserver and document.head are absent', () => {
    const doc = { title: 'Minimal' };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', {});
    vi.stubGlobal('MutationObserver', undefined);

    const controller = new TabTitleController();
    controller.setMode('active');
    expect(doc.title).toBe(`${TAB_TITLE_ACTIVE_PREFIX}Minimal`);
    controller.setMode('none');
    expect(doc.title).toBe('Minimal');
  });
});
