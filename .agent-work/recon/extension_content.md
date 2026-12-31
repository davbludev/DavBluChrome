---
based_on: fe9a0de
paths: [packages/extension/src/content, packages/extension/src/dom]
---

# extension_content

## Files
- `index.ts` — guards double-injection (`window.__davbluChromeContentLoaded`), instantiates `VirtualCursorController` only in the top frame (`window === window.top`), routes `ContentMessage` (`PING`, `CURSOR_*` forwarding `msg.busy`, `*_ANNOTATIONS`, `DOM_*`).
- `cursor.ts` — `OVERLAY_ID = 'davblu-chrome-overlay-root'`, `IDLE_FADE_MS = 420`, `VirtualCursorController` (Shadow DOM overlay with `.layer` containing `.edge-glow`, `.effects`, `.pointer`, `.hud`; sibling `.marks` for Set-of-Mark annotations).
- `../dom/page-scroller.ts` — `createPageScroller()` (self-contained, also serialized into frames); `../dom/fake-layout.ts` — fake `Box`/`page()` layout for tests.
- `page-guard.ts` — `PageGuard`: `holdScroll(id)`/`releaseScroll(id)` put back locked app shells (viewport or >= 50% of it) for `SETTLE_MS`; `shieldCapture(active)` hides capture resizes and restores scroll offsets.
- `early.ts` (own `document_start` entry) + `resize-hook.ts` — resize listener registered before page scripts; `setResizeInterceptor()`.
- `tab-title.ts` — `TabTitleController` managing `✦\u200B ` (active) and `⏸\u200B ` (paused) `document.title` prefixes with `<head>` + `<title>` `MutationObserver`, `applying` + `takeRecords()` re-entrancy guard, empty-title trimming, `pagehide`/`pageshow` bfcache safety, and `dispose()`.
- `dom-helpers.ts` — `SKIP = '#' + OVERLAY_ID + ',script,style,noscript,template'`; snapshot/resolve/content/form/drop/storage/wait/password/scroll helpers. `inspectSnapshot` returns `stripTabTitleIndicator(document.title)`.
- `cursor.test.ts` — 32 Vitest tests (26 core + 6 active tab indicator tests) using a minimal fake DOM (`FakeElement`, `FakeAnimation`) and fake timers.
- `tab-title.test.ts` — 7 Vitest tests for `stripTabTitleIndicator` and `TabTitleController`.

## VirtualCursorController Lifecycle
- `host` is fixed fullscreen (`inset: 0; z-index: 2147483647; pointer-events: none`) inside `document.documentElement`.
- CSS variable `--agent` holds the validated agent color (fallback `#38BDF8`); `.layer` sets `--glow: var(--agent)`, overridden to `#fbbf24` on `.layer.paused`.
- `.edge-glow` is the first child of `.layer` (`aria-hidden="true"`), breathing (2.4s) when active idle and pulsing (1.3s) when `.layer.busy:not(.paused)`; animations are disabled under `@media (prefers-reduced-motion: reduce)` and overlay is hidden under `@media print`.
- `render()` gates `.edge-glow` and `tabTitle` mode on `active = Boolean(this.agent || this.placed)` (so untouched tabs stay clean on pause), while `this.hud.hidden` remains gated on `this.agent || this.paused` so Resume stays accessible. `render()` never touches `this.layer.hidden`.
- `status(actionLabel?, agent?, paused?, settings?, busy?)` normalizes `settings` with `DEFAULT_SETTINGS` so omitted optional booleans do not spuriously trigger countdown restarts on repeated announcements.
- Idle countdown (`restartIdle()`): skipped when `timeout <= 0 || this.paused || this.busy || this.finishMove || !(this.placed || this.agent)`.
- `fadeOutIdle()`: fades `[this.edgeGlow, this.pointer, this.hud]` (`opacity: 1 -> 0`, `IDLE_FADE_MS = 420ms`) with a `setTimeout` fallback, then calls `hide()`.
- `hide()`: cancels animations/timers, clears effects and hints, resets `placed`/`agent`/`action`/`busy`; restores clean tab title and hides edge glow while keeping HUD visible if `this.paused`.

## Test Environment Notes
- `cursor.test.ts` mocks `document` without `head` and without `MutationObserver`, and stubs `window = globalThis` without `addEventListener`; `TabTitleController` guards all three.

## Invariants
- Scrolling goes through `createPageScroller()` (`src/dom/page-scroller.ts`): `reveal(el, innerRect?)` -> `{ rect, reachable, framesClimbed }`, `scroll(el | undefined, { to, deltaX, deltaY })`.
- Never touch `this.layer.hidden` inside `render()`, `hide()`, or idle logic.
- Always skip `#davblu-chrome-overlay-root` in `dom-helpers.ts`.
- Only trusted clicks on the HUD button toggle pause.
