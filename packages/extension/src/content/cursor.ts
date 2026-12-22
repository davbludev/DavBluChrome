import { DEFAULT_CURSOR_IDLE_TIMEOUT_MS } from '@davblu/chrome-shared';
import type { AgentIdentity, CursorSettings, Rect } from '@davblu/chrome-shared';
import { TabTitleController } from './tab-title.js';

export const OVERLAY_ID = 'davblu-chrome-overlay-root';
const SKY = '#38BDF8';
const IDLE_FADE_MS = 420;
const DEFAULT_SETTINGS: CursorSettings = {
  visible: true,
  showHud: true,
  showEdgeGlow: true,
  showTabTitle: true,
  animationSpeed: 1,
  idleTimeoutMs: DEFAULT_CURSOR_IDLE_TIMEOUT_MS,
};
const CSS_TEXT = `
  :host { all: initial; color-scheme: dark; }
  * { box-sizing: border-box; pointer-events: none; }
  [hidden] { display: none !important; }
  .layer, .marks, .effects, .trail { position: absolute; inset: 0; width: 100%; height: 100%; }
  .layer { --glow: var(--agent); }
  .layer.paused { --glow: #fbbf24; }
  .edge-glow {
    position: absolute; inset: 0; pointer-events: none;
    border: 2px solid color-mix(in srgb, var(--glow) 68%, transparent);
    box-shadow:
      inset 0 0 18px 2px color-mix(in srgb, var(--glow) 46%, transparent),
      inset 0 0 54px 8px color-mix(in srgb, var(--glow) 18%, transparent);
    opacity: 0.72;
  }
  .layer:not(.paused) .edge-glow { animation: edge-breathe 2.4s ease-in-out infinite; }
  .layer.busy:not(.paused) .edge-glow { animation: edge-pulse 1.3s ease-in-out infinite; }
  .layer, .marks { font: 600 12px/1.35 system-ui, sans-serif; color: #f8fafc; }
  .pointer, .focus, .ring, .mark, .tag, .hint, .chevron { position: absolute; left: 0; top: 0; }
  .pointer { width: 26px; height: 26px; will-change: transform; }
  .arrow { display: block; transform-origin: 2px 2px; filter: drop-shadow(0 1px 2px #020617) drop-shadow(0 0 5px var(--agent)); }
  .tag, .hint, .hud {
    display: flex; align-items: center; gap: 7px; border: 1px solid #ffffff32;
    background: #0b1325ed; backdrop-filter: blur(14px); box-shadow: 0 4px 18px #02061750;
    border-radius: 999px; white-space: nowrap;
  }
  .tag, .hint { padding: 4px 10px; max-width: min(240px, 70vw); }
  .tag { top: 20px; left: 17px; border-color: var(--agent); }
  .hint { top: -34px; left: 10px; background: #0f172ad9; font: 600 13px/1.4 ui-monospace, monospace; }
  .flip .tag, .flip .hint { right: 16px; left: auto; }
  .low .tag { top: -28px; }
  .low .hint { top: -62px; }
  .high .hint { top: 49px; }
  .clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dot { flex: none; width: 7px; height: 7px; background: var(--agent); color: var(--agent); border-radius: 50%; }
  .layer:not(.paused) .dot { animation: live 1.7s ease-in-out infinite; }
  .paused .dot { background: #fbbf24; }
  .focus { border: 2px solid var(--agent); box-shadow: 0 0 10px var(--agent), inset 0 0 7px var(--agent); border-radius: 7px; }
  .ring { width: 30px; height: 30px; border: 2px solid currentColor; border-radius: 50%; box-shadow: 0 0 7px currentColor; }
  .chevron { color: var(--agent); filter: drop-shadow(0 1px 2px #020617); }
  .trail { overflow: visible; fill: none; stroke: var(--agent); stroke-width: 2.5; stroke-dasharray: 6 5;
    stroke-linecap: round; filter: drop-shadow(0 0 3px var(--agent)); }
  .hud { position: absolute; bottom: 16px; right: 16px; max-width: calc(100vw - 32px);
    padding: 6px 6px 6px 14px; gap: 11px; pointer-events: auto; }
  .detail { min-width: 0; max-width: 210px; }
  .summary { font-size: 11px; font-weight: 450; color: #cbd5e1; }
  button { flex: none; pointer-events: auto; cursor: pointer; border: 0; color: white; padding: 10px 15px;
    border-radius: 99px; font: 750 12px system-ui; background: #dc263e; }
  button:hover { filter: brightness(1.14); }
  button:focus-visible { outline: 2px solid white; outline-offset: 2px; }
  .paused button { background: #34d399; color: #022c22; }
  .mark { font: bold 12px/16px ui-monospace, monospace; padding: 0 3px; color: #fff;
    background: #172554; border: 1px solid white; box-shadow: 0 0 0 1px #172554; border-radius: 3px; }
  @keyframes live { 50% { box-shadow: 0 0 7px 2px currentColor; } }
  @keyframes edge-breathe { 0%, 100% { opacity: 0.42; } 50% { opacity: 0.78; } }
  @keyframes edge-pulse { 0%, 100% { opacity: 0.62; } 50% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .dot, .edge-glow { animation: none !important; } }
  @media print { :host, .layer, .marks { display: none !important; } }
`;

function div(className: string, ...children: Node[]) {
  const el = document.createElement('div');
  el.className = className;
  el.append(...children);
  return el;
}

function vector(size: number, shape: string, fill: string, stroke: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 26 26');
  const path = document.createElementNS(svg.namespaceURI!, 'path');
  path.setAttribute('d', shape);
  path.setAttribute('fill', fill);
  path.setAttribute('stroke', stroke);
  path.setAttribute('stroke-width', '1.7');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function fade(el: Element, ms: number) {
  const effect = el.animate([{ opacity: 1, offset: 0.72 }, { opacity: 0 }], { duration: ms, fill: 'forwards' });
  effect.onfinish = () => el.remove();
}

export class VirtualCursorController {
  private readonly host = document.createElement('div');
  private readonly edgeGlow = div('edge-glow');
  private readonly arrow = vector(26, 'M2 2L23 13L14 15L19 23L15 25L10 17L4 23Z', 'var(--agent)', '#fff');
  private readonly name = div('clip');
  private readonly pointer = div('pointer', this.arrow, div('tag', div('dot'), this.name));
  private readonly effects = div('effects');
  private readonly title = div('clip');
  private readonly summary = div('clip summary');
  private readonly button = document.createElement('button');
  private readonly hud = div('hud', div('dot'), div('detail', this.title, this.summary), this.button);
  private readonly layer = div('layer', this.edgeGlow, this.effects, this.pointer, this.hud);
  private readonly marks = div('marks');
  readonly tabTitle = new TabTitleController();
  private settings: CursorSettings = { ...DEFAULT_SETTINGS };
  private agent?: AgentIdentity;
  private paused = false;
  private busy = false;
  private placed = false;
  private action = '';
  private finishMove?: () => void;
  private pauseRevision = 0;
  private idleTimer?: number;
  private fadeAnims: Animation[] = [];
  /** Identifies the current fade-out: one that was cancelled must never hide anything. */
  private fadeGen = 0;

  constructor() {
    this.host.id = OVERLAY_ID;
    this.host.style.cssText = 'all:initial!important; display:block!important; position:fixed!important; inset:0!important; z-index:2147483647!important; pointer-events:none!important; contain:layout style!important;';
    const style = document.createElement('style');
    style.textContent = CSS_TEXT;
    this.host.attachShadow({ mode: 'open' }).append(style, this.layer, this.marks);
    this.arrow.classList.add('arrow');
    this.edgeGlow.setAttribute('aria-hidden', 'true');
    this.pointer.setAttribute('aria-hidden', 'true');
    this.marks.setAttribute('aria-hidden', 'true');
    this.button.type = 'button';
    this.button.addEventListener('click', event => {
      event.stopPropagation();
      if (event.isTrusted) void this.togglePause();
    });
    this.render();
  }

  private mount() {
    if (!document.documentElement || this.host.parentNode === document.documentElement) return;
    document.getElementById(OVERLAY_ID)?.remove();
    document.documentElement.append(this.host);
  }

  private async togglePause() {
    const revision = ++this.pauseRevision;
    this.paused = !this.paused;
    this.restartIdle();
    this.render();
    try {
      const result = await chrome.runtime.sendMessage({ type: 'USER_TOGGLE_PAUSE', paused: this.paused });
      if (result?.ok === false) throw new Error(result.error);
    } catch {
      if (this.pauseRevision !== revision) return;
      this.paused = !this.paused;
      this.action = 'Could not update agent';
      this.restartIdle();
      this.render();
    }
  }

  private render() {
    this.mount();
    const color = this.agent?.color || SKY;
    const active = Boolean(this.agent || this.placed);
    this.layer.style.setProperty('--agent', CSS.supports('color', color) ? color : SKY);
    this.layer.classList.toggle('paused', this.paused);
    this.layer.classList.toggle('busy', this.busy);
    this.name.textContent = this.title.textContent = this.agent?.agentName || 'Agent';
    this.summary.textContent = this.paused ? 'Paused' : this.action || 'Active';
    this.button.textContent = this.paused ? 'Resume' : 'STOP';
    this.edgeGlow.hidden = this.settings.showEdgeGlow === false || !active;
    this.hud.hidden = !this.settings.showHud || !(this.agent || this.paused);
    this.pointer.hidden = !this.settings.visible || !this.placed;
    this.effects.hidden = !this.settings.visible;
    const titleMode = this.settings.showTabTitle === false || !active ? 'none' : this.paused ? 'paused' : 'active';
    this.tabTitle.setMode(titleMode);
  }

  status(actionLabel?: string, agent?: AgentIdentity, paused?: boolean, settings?: CursorSettings, busy?: boolean) {
    // Pages are told their current state again and again (e.g. after every load). Only real changes
    // may restart the countdown, or it would never run out on a page that keeps loading things.
    const nextSettings = settings ? { ...DEFAULT_SETTINGS, ...settings } : undefined;
    const changed = (paused !== undefined && paused !== this.paused)
      || (busy !== undefined && busy !== this.busy)
      || (!!nextSettings && JSON.stringify(nextSettings) !== JSON.stringify(this.settings));
    if (agent) this.agent = agent;
    if (actionLabel !== undefined) this.action = actionLabel;
    if (paused !== undefined) {
      ++this.pauseRevision;
      this.paused = paused;
    }
    if (busy !== undefined) this.busy = busy;
    if (nextSettings) this.settings = nextSettings;
    if (agent || changed || this.paused) this.restartIdle();
    this.render();
  }

  /** Hides cursor and HUD right away. While paused the HUD stays, so the user can still resume. */
  hide() {
    this.finishMove?.();
    this.stopIdle();
    this.effects.replaceChildren();
    this.pointer.querySelector('.hint')?.remove();
    this.placed = false;
    this.agent = undefined;
    this.action = '';
    this.busy = false;
    this.render();
  }

  /** Stops the countdown and undoes a running fade-out, which restores full opacity at once. */
  private stopIdle() {
    window.clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    ++this.fadeGen;
    for (const animation of this.fadeAnims.splice(0)) animation.cancel();
  }

  /** Call after any activity. Paused, busy, or still moving means not idle: those restart it when they end. */
  private restartIdle() {
    this.stopIdle();
    const timeout = this.settings.idleTimeoutMs ?? DEFAULT_CURSOR_IDLE_TIMEOUT_MS;
    if (timeout <= 0 || this.paused || this.busy || this.finishMove || !(this.placed || this.agent)) return;
    this.idleTimer = window.setTimeout(() => this.fadeOutIdle(), timeout);
  }

  private fadeOutIdle() {
    if (this.paused || this.busy || this.finishMove) return;
    const targets = [this.edgeGlow, this.pointer, this.hud].filter(el => !el.hidden);
    if (document.hidden || !targets.length || typeof this.pointer.animate !== 'function'
      || matchMedia('(prefers-reduced-motion: reduce)').matches) return this.hide();
    const generation = ++this.fadeGen;
    this.fadeAnims = targets.map(el => el.animate([{ opacity: 1 }, { opacity: 0 }],
      { duration: IDLE_FADE_MS, easing: 'ease-out', fill: 'forwards' }));
    const finish = () => { if (generation === this.fadeGen) this.hide(); };
    // Rejects when cancelled by new activity.
    Promise.all(this.fadeAnims.map(animation => animation.finished)).then(finish, () => undefined);
    // Animations stand still while the browser renders no frames, e.g. in covered windows.
    this.idleTimer = window.setTimeout(finish, IDLE_FADE_MS + 80);
  }

  setTempHidden(hidden: boolean) {
    this.mount();
    this.layer.hidden = hidden;
  }

  showAnnotations(items: Array<{ ref: string; rect: Rect }>) {
    this.mount();
    const fragment = document.createDocumentFragment();
    for (const { ref, rect } of items) {
      if (rect.width <= 0 || rect.height <= 0 || rect.x + rect.width <= 0 || rect.y + rect.height <= 0) continue;
      const mark = div('mark');
      mark.textContent = ref;
      mark.style.transform = `translate(${Math.max(1, Math.round(rect.x))}px,${Math.max(1, Math.round(rect.y))}px)`;
      fragment.append(mark);
    }
    this.marks.replaceChildren(fragment);
  }

  clearAnnotations() {
    this.marks.replaceChildren();
  }

  private position(x: number, y: number) {
    this.pointer.style.transform = `translate3d(${x - 2}px,${y - 2}px,0)`;
    this.pointer.classList.toggle('flip', x > innerWidth - 250 && x > innerWidth / 2);
    this.pointer.classList.toggle('low', y > innerHeight - 52);
    this.pointer.classList.toggle('high', y < 38);
  }

  private begin(agent: AgentIdentity, label: string, rect?: Rect) {
    this.finishMove?.();
    this.placed = true;
    this.status(label, agent); // Also restarts the idle countdown.
    this.effects.querySelector('.focus')?.remove();
    this.pointer.querySelector('.hint')?.remove();
    if (!rect || !rect.width || !rect.height) return;
    const box = div('focus');
    Object.assign(box.style, {
      left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px',
    });
    this.effects.append(box);
    fade(box, 1200);
  }

  private travel(fromX: number, fromY: number, toX: number, toY: number, durationMs: number, trail?: Element) {
    const draw = (x: number, y: number) => {
      this.position(x, y);
      trail?.setAttribute('d', `M${fromX},${fromY} L${x},${y}`);
    };
    if (document.hidden || !this.settings.visible || !(durationMs > 0)) {
      draw(toX, toY);
      return;
    }

    const duration = Math.min(durationMs, 600);
    draw(fromX, fromY);
    return new Promise<void>(resolve => {
      const start = performance.now();
      let frame = 0;
      const onVisibility = () => { if (document.hidden) finish(); };
      const finish = () => {
        window.clearTimeout(timeout);
        cancelAnimationFrame(frame);
        document.removeEventListener('visibilitychange', onVisibility);
        this.finishMove = undefined;
        this.restartIdle();
        draw(toX, toY);
        resolve();
      };
      const step = (now: number) => {
        const t = Math.max(0, (now - start) / duration);
        if (t >= 1 || document.hidden) return finish();
        // Cubic Bézier with linear time control points and ease-out progress.
        const p = 1 - (1 - t) ** 3;
        draw(fromX + (toX - fromX) * p, fromY + (toY - fromY) * p);
        frame = requestAnimationFrame(step);
      };
      this.finishMove = finish;
      this.stopIdle(); // Not idle while moving, however long that takes.
      const timeout = window.setTimeout(finish, duration + 80);
      document.addEventListener('visibilitychange', onVisibility);
      frame = requestAnimationFrame(step);
    });
  }

  move(fromX: number, fromY: number, toX: number, toY: number, durationMs: number,
       agent: AgentIdentity, actionLabel?: string, targetRect?: Rect) {
    this.begin(agent, actionLabel || 'Moving', targetRect);
    return this.travel(fromX, fromY, toX, toY, durationMs);
  }

  click(x: number, y: number, button: 'left' | 'right' | 'middle', clickCount: number,
        agent: AgentIdentity, actionLabel?: string, targetRect?: Rect) {
    this.begin(agent, actionLabel || 'Clicking', targetRect);
    this.position(x, y);
    this.arrow.animate({ transform: ['scale(1)', 'scale(0.86)', 'scale(1)'] }, 210);
    for (let i = 0; i < (clickCount >= 2 ? 2 : 1); i++) {
      const ring = div('ring');
      ring.style.left = x - 15 + 'px';
      ring.style.top = y - 15 + 'px';
      ring.style.color = button === 'right' ? '#F59E0B' : button === 'middle' ? '#C084FC' : 'var(--agent)';
      this.effects.append(ring);
      ring.animate([{ transform: 'scale(.2)', opacity: 1 }, { transform: 'scale(2)', opacity: 0 }],
        { duration: 540, delay: i * 145, fill: 'both' }).onfinish = () => ring.remove();
    }
  }

  private badge(text: string, locked = false) {
    const label = div('clip');
    label.textContent = text;
    const badge = div('hint', label);
    if (locked) badge.prepend(vector(15, 'M5 11H21V23H5Z M8 11V8a5 5 0 0 1 10 0v3', 'none', 'currentColor'));
    this.pointer.append(badge);
    return badge;
  }

  type(x: number, y: number, previewText: string, masked: boolean, agent: AgentIdentity, targetRect?: Rect) {
    this.begin(agent, 'Typing', targetRect);
    this.position(x, y);
    fade(this.badge(masked ? '••••••' : previewText.slice(0, 120), masked), 1500);
  }

  scroll(x: number, y: number, deltaX: number, deltaY: number, agent: AgentIdentity) {
    this.begin(agent, 'Scrolling');
    this.position(x, y);
    const arrow = vector(28, 'M5 6L13 13L21 6 M5 13L13 20L21 13', 'none', 'currentColor');
    arrow.classList.add('chevron');
    arrow.style.left = x - 14 + 'px';
    arrow.style.top = y - 14 + 'px';
    arrow.style.rotate = Math.atan2(-deltaX, deltaY) + 'rad';
    this.effects.append(arrow);
    arrow.animate({ transform: ['translateY(12px)', 'translateY(35px)'], opacity: [0, 1, 0] },
      { duration: 420, iterations: 2 }).onfinish = () => arrow.remove();
  }

  drag(fromX: number, fromY: number, toX: number, toY: number, durationMs: number, agent: AgentIdentity, badgeText?: string) {
    this.begin(agent, badgeText || 'Dragging');
    const badge = this.badge(badgeText || 'Dragging');
    const svg = vector(1, '', 'none', 'var(--agent)');
    svg.removeAttribute('viewBox');
    svg.classList.add('trail');
    const path = svg.firstElementChild!;
    path.removeAttribute('stroke-width');
    this.effects.append(svg);
    const done = () => { fade(svg, 350); fade(badge, 450); };
    const movement = this.travel(fromX, fromY, toX, toY, durationMs, path);
    if (movement) return movement.then(done);
    return done();
  }
}
