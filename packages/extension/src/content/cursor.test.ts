import { DEFAULT_CURSOR_IDLE_TIMEOUT_MS, TAB_TITLE_ACTIVE_PREFIX, TAB_TITLE_PAUSED_PREFIX } from '@davblu/chrome-shared';
import type { AgentIdentity, CursorSettings } from '@davblu/chrome-shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualCursorController } from './cursor.js';

// ----------------------------------------------------------------------------
// Minimal DOM: just what the controller touches, driven by Vitest's fake timers
// ----------------------------------------------------------------------------

class FakeAnimation {
  onfinish?: () => void;
  readonly finished: Promise<void>;
  cancelled = false;
  private reject!: (reason: Error) => void;

  constructor(readonly fades: boolean, duration: number) {
    this.finished = new Promise((resolve, reject) => {
      this.reject = reject;
      setTimeout(() => {
        if (this.cancelled || !rendering) return;
        resolve();
        this.onfinish?.();
      }, duration);
    });
    this.finished.catch(() => undefined); // Browsers do not report these as unhandled either.
  }

  cancel() {
    this.cancelled = true;
    this.reject(new Error('AbortError'));
  }
}

class FakeElement {
  id = '';
  hidden = false;
  type = '';
  namespaceURI = '';
  parentNode?: FakeElement;
  shadow?: FakeElement;
  children: FakeElement[] = [];
  animations: FakeAnimation[] = [];
  readonly style: Record<string, unknown> = { setProperty: () => undefined };
  private classes = new Set<string>();
  private text = '';
  private listeners = new Map<string, (event: unknown) => void>();

  readonly classList = {
    add: (name: string) => void this.classes.add(name),
    toggle: (name: string, on: boolean) => void (on ? this.classes.add(name) : this.classes.delete(name)),
    contains: (name: string) => this.classes.has(name),
  };

  set className(value: string) { this.classes = new Set(value.split(' ')); }
  get textContent() { return this.text; }
  set textContent(value: string) { this.text = value; }
  get firstElementChild() { return this.children[0]; }

  setAttribute() {}
  removeAttribute() {}
  addEventListener(type: string, listener: (event: unknown) => void) { this.listeners.set(type, listener); }
  attachShadow() { return (this.shadow = new FakeElement()); }
  append(...nodes: FakeElement[]) {
    for (const node of nodes) {
      node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  prepend(node: FakeElement) {
    node.parentNode = this;
    this.children.unshift(node);
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = undefined;
  }
  replaceChildren(...nodes: FakeElement[]) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (child.classes.has(selector.slice(1))) return child;
      const match = child.querySelector(selector);
      if (match) return match;
    }
    return null;
  }
  animate(_keyframes: unknown, options: number | { duration: number; easing?: string; fill?: string }) {
    const timing = typeof options === 'number' ? { duration: options } : options;
    const animation = new FakeAnimation('fill' in timing, timing.duration);
    this.animations.push(animation);
    return animation;
  }
  click() { this.listeners.get('click')?.({ isTrusted: true, stopPropagation: () => undefined }); }

  /** True while an animation holds, or is taking, the opacity down to 0. */
  get fading() { return this.animations.some(animation => animation.fades && !animation.cancelled); }
}

const IDLE = DEFAULT_CURSOR_IDLE_TIMEOUT_MS;
const FADE = 420;
const AGENT: AgentIdentity = { agentId: 'a1', agentName: 'Tester', color: '#A78BFA' };
const SETTINGS: CursorSettings = { visible: true, showHud: true, animationSpeed: 1, idleTimeoutMs: IDLE };

let page: { hidden: boolean; title: string; documentElement: FakeElement };
let reducedMotion: boolean;
let rendering: boolean;
let sendMessage: ReturnType<typeof vi.fn>;
let cursor: VirtualCursorController;

const find = (selector: string) => page.documentElement.children[0]!.shadow!.querySelector(selector);
const layer = () => find('.layer')!;
const edgeGlow = () => find('.edge-glow')!;
const pointer = () => find('.pointer')!;
const hud = () => find('.hud')!;
const hudButton = () => hud().children.at(-1)!;
const click = () => cursor.click(100, 100, 'left', 1, AGENT, undefined, { x: 90, y: 90, width: 20, height: 20 });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function expectShown() {
  expect({ pointer: pointer().hidden, hud: hud().hidden }).toEqual({ pointer: false, hud: false });
  expect({ pointer: pointer().fading, hud: hud().fading }).toEqual({ pointer: false, hud: false });
}

function expectHidden() {
  expect({ pointer: pointer().hidden, hud: hud().hidden }).toEqual({ pointer: true, hud: true });
  // No leftover fill: the next action must appear at full opacity.
  expect({ pointer: pointer().fading, hud: hud().fading }).toEqual({ pointer: false, hud: false });
}

beforeEach(() => {
  vi.useFakeTimers();
  reducedMotion = false;
  rendering = true;
  sendMessage = vi.fn(async () => ({ ok: true }));
  page = Object.assign(
    { hidden: false, title: 'Test Page', documentElement: new FakeElement() },
    {
      createElement: () => new FakeElement(),
      createElementNS: () => new FakeElement(),
      getElementById: () => null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  );
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 720);
  vi.stubGlobal('CSS', { supports: () => true });
  vi.stubGlobal('matchMedia', () => ({ matches: reducedMotion }));
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  vi.stubGlobal('requestAnimationFrame', (step: (now: number) => void) => setTimeout(() => step(performance.now()), 16));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  cursor = new VirtualCursorController();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('idle auto-hide', () => {
  it('fades cursor and HUD out after the idle timeout', async () => {
    click();
    await wait(IDLE - 1);
    expectShown();

    await wait(1);
    expect([pointer().hidden, hud().hidden]).toEqual([false, false]);
    expect([pointer().fading, hud().fading]).toEqual([true, true]);

    await wait(FADE);
    expectHidden();
    expect(find('.focus')).toBeNull();

    click();
    expectShown();
  });

  it.each<[string, () => void]>([
    ['click', () => click()],
    ['type', () => cursor.type(10, 10, 'hello', false, AGENT)],
    ['scroll', () => cursor.scroll(10, 10, 0, 100, AGENT)],
    ['instant move', () => void cursor.move(0, 0, 10, 10, 0, AGENT)],
  ])('hides after %s', async (_name, act) => {
    act();
    await wait(IDLE - 1);
    expectShown();
    await wait(1 + FADE);
    expectHidden();
    expect(find('.hint')).toBeNull();
  });

  it('hides a HUD that was only shown by a status message', async () => {
    cursor.status('Pressing Enter', AGENT);
    expect([pointer().hidden, hud().hidden]).toEqual([true, false]);
    await wait(IDLE + FADE);
    expectHidden();
  });

  it('restarts the countdown on every action', async () => {
    click();
    await wait(IDLE - 1000);
    cursor.type(10, 10, 'hello', false, AGENT);
    await wait(IDLE - 1000);
    cursor.status('Pressing Enter', AGENT);
    await wait(IDLE - 1);
    expectShown();
    await wait(1 + FADE);
    expectHidden();
  });

  it('cancels the fade-out when a new action arrives', async () => {
    click();
    await wait(IDLE + FADE / 2);
    expect(pointer().fading).toBe(true);

    cursor.scroll(10, 10, 0, 100, AGENT);
    expectShown();
    await wait(FADE * 2);
    expectShown();
    await wait(IDLE - FADE * 2 + FADE);
    expectHidden();
  });

  it('survives a new action in the very moment the fade-out finishes', async () => {
    click();
    await wait(IDLE);
    vi.advanceTimersByTime(FADE); // Animations are finished, their promise callbacks still pending.
    click();
    await wait(1);
    expectShown();
  });

  it.each(['hidden page', 'reduced motion'])('hides without animation: %s', async (reason) => {
    click();
    if (reason === 'hidden page') page.hidden = true;
    else reducedMotion = true;
    await wait(IDLE);
    expectHidden();
  });

  it('hides even if the browser renders no frames and the fade-out never finishes', async () => {
    rendering = false;
    click();
    await wait(IDLE + FADE + 80);
    expectHidden();
  });

  it('is independent of temporary hiding for screenshots', async () => {
    click();
    await wait(IDLE / 2);
    cursor.setTempHidden(true);
    cursor.setTempHidden(false);
    await wait(IDLE / 2 - 1);
    expectShown();
    await wait(1 + FADE);
    expectHidden();
  });
});

describe('movement', () => {
  it.each(['move', 'drag'] as const)('%s is never idle while in flight', async (kind) => {
    cursor.status(undefined, undefined, undefined, { ...SETTINGS, idleTimeoutMs: 100 });
    const done = vi.fn();
    const movement = kind === 'move'
      ? cursor.move(0, 0, 300, 300, 500, AGENT)
      : cursor.drag(0, 0, 300, 300, 500, AGENT);
    void movement!.then(done);

    await wait(200);
    cursor.status('Pressing Shift', AGENT); // Activity in between must not start a countdown either.
    await wait(250);
    expect(done).not.toHaveBeenCalled();
    expectShown();

    while (!done.mock.calls.length) await wait(1);
    expectShown();
    await wait(98);
    expectShown();
    await wait(2 + FADE);
    expectHidden();
  });
});

describe('pause', () => {
  it('keeps the HUD while paused and counts down again once resumed', async () => {
    click();
    cursor.status(undefined, undefined, true);
    await wait(IDLE * 5);
    expectShown();

    cursor.status(undefined, undefined, false);
    await wait(IDLE - 1);
    expectShown();
    await wait(1 + FADE);
    expectHidden();
  });

  it('cancels a running fade-out', async () => {
    click();
    await wait(IDLE + 100);
    cursor.status(undefined, undefined, true);
    await wait(IDLE);
    expectShown();
  });

  it('follows the STOP / Resume button', async () => {
    click();
    await wait(IDLE + 100);
    hudButton().click();
    await wait(IDLE * 2);
    expectShown();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: 'USER_TOGGLE_PAUSE', paused: true });

    hudButton().click();
    await wait(IDLE + FADE);
    expectHidden();
  });

  it('counts down again when pausing fails', async () => {
    sendMessage.mockResolvedValue({ ok: false, error: 'nope' });
    click();
    hudButton().click();
    await wait(IDLE - 1);
    expectShown();
    await wait(1 + FADE);
    expectHidden();
  });
});

describe('settings', () => {
  it('never hides with a timeout of 0', async () => {
    cursor.status(undefined, undefined, undefined, { ...SETTINGS, idleTimeoutMs: 0 });
    click();
    await wait(IDLE * 100);
    expectShown();
  });

  it('applies a changed timeout to the running countdown', async () => {
    click();
    await wait(IDLE / 2);
    cursor.status(undefined, undefined, undefined, { ...SETTINGS, idleTimeoutMs: 0 });
    await wait(IDLE * 10);
    expectShown();

    cursor.status(undefined, undefined, undefined, { ...SETTINGS, idleTimeoutMs: 2000 });
    await wait(1999);
    expectShown();
    await wait(1 + FADE);
    expectHidden();
  });

  it('does not extend the countdown when the same state is announced again', async () => {
    click();
    for (let elapsed = 0; elapsed < IDLE; elapsed += 1000) {
      cursor.status(undefined, undefined, false, { ...SETTINGS });
      await wait(1000);
    }
    await wait(FADE);
    expectHidden();
  });

  it('does not bring the overlay back once hidden', async () => {
    click();
    await wait(IDLE + FADE);
    cursor.status(undefined, undefined, false, { ...SETTINGS, idleTimeoutMs: 3000 });
    expectHidden();
  });
});

describe('hide()', () => {
  it('hides immediately', () => {
    click();
    cursor.hide();
    expectHidden();
    expect(find('.focus')).toBeNull();
  });

  it('ends an in-flight drag and leaves nothing behind', async () => {
    const movement = cursor.drag(0, 0, 300, 300, 500, AGENT);
    await wait(100);
    cursor.hide();
    await movement;
    expectHidden();
    expect(find('.hint')).toBeNull();
    expect(find('.trail')).toBeNull();
    await wait(IDLE * 2);
    expectHidden();
  });

  it('keeps the HUD while paused, so the user can resume', async () => {
    click();
    cursor.status(undefined, undefined, true);
    cursor.hide();
    expect([pointer().hidden, hud().hidden]).toEqual([true, false]);
    expect(hudButton().textContent).toBe('Resume');

    cursor.status(undefined, undefined, false);
    expectHidden();
  });
});

describe('active tab indicators', () => {
  it('shows neon edge glow and active title prefix while active and cleans up on idle fade-out', async () => {
    click();
    expect(edgeGlow().hidden).toBe(false);
    expect(page.title).toBe(TAB_TITLE_ACTIVE_PREFIX + 'Test Page');

    await wait(IDLE);
    expect(edgeGlow().fading).toBe(true);
    expect(edgeGlow().hidden).toBe(false);

    await wait(FADE);
    expect(edgeGlow().hidden).toBe(true);
    expect(edgeGlow().fading).toBe(false);
    expect(page.title).toBe('Test Page');
  });

  it('toggles busy class, holds idle countdown while busy, and restarts it once idle', async () => {
    cursor.status('Inspecting page', AGENT, false, undefined, true);
    expect(layer().classList.contains('busy')).toBe(true);
    expect(edgeGlow().hidden).toBe(false);
    expect(page.title).toBe(TAB_TITLE_ACTIVE_PREFIX + 'Test Page');

    await wait(IDLE * 3);
    expect(edgeGlow().hidden).toBe(false);
    expect(hud().hidden).toBe(false);
    expect(page.title).toBe(TAB_TITLE_ACTIVE_PREFIX + 'Test Page');

    cursor.status('Inspecting page', AGENT, false, undefined, false);
    expect(layer().classList.contains('busy')).toBe(false);
    await wait(IDLE - 1);
    expect(edgeGlow().hidden).toBe(false);
    await wait(1 + FADE);
    expect(edgeGlow().hidden).toBe(true);
    expect(page.title).toBe('Test Page');
  });

  it('switches active tab to paused prefix and keeps untouched tabs clean on pause', () => {
    cursor.status(undefined, undefined, true);
    expect(edgeGlow().hidden).toBe(true);
    expect(page.title).toBe('Test Page');
    expect(hud().hidden).toBe(false);

    click();
    expect(edgeGlow().hidden).toBe(false);
    expect(layer().classList.contains('paused')).toBe(true);
    expect(page.title).toBe(TAB_TITLE_PAUSED_PREFIX + 'Test Page');
  });

  it('respects showEdgeGlow and showTabTitle toggles independently', () => {
    click();
    cursor.status(undefined, undefined, undefined, { ...SETTINGS, showEdgeGlow: false, showTabTitle: true });
    expect(edgeGlow().hidden).toBe(true);
    expect(page.title).toBe(TAB_TITLE_ACTIVE_PREFIX + 'Test Page');

    cursor.status(undefined, undefined, undefined, { ...SETTINGS, showEdgeGlow: true, showTabTitle: false });
    expect(edgeGlow().hidden).toBe(false);
    expect(page.title).toBe('Test Page');
  });

  it('keeps edge glow inside layer so temp hiding hides both without overwriting layer.hidden', () => {
    click();
    expect(layer().children[0]).toBe(edgeGlow());
    cursor.setTempHidden(true);
    expect(layer().hidden).toBe(true);
    cursor.status('Still running', AGENT, false, undefined, true);
    expect(layer().hidden).toBe(true);
    cursor.setTempHidden(false);
    expect(layer().hidden).toBe(false);
    expect(edgeGlow().hidden).toBe(false);
  });

  it('resets busy flag on hide()', async () => {
    cursor.status('Reading page', AGENT, false, undefined, true);
    expect(layer().classList.contains('busy')).toBe(true);
    cursor.hide();
    expect(layer().classList.contains('busy')).toBe(false);
    expect(edgeGlow().hidden).toBe(true);
    expect(page.title).toBe('Test Page');
  });
});
