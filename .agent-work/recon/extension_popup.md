---
based_on: fe9a0de
paths: [packages/extension/src/popup]
---

# extension_popup

## Files
- `popup.html` — dark-themed popup layout (`header`, `#pause` button, `#notice`, `.controls` display options, `#tabs` controlled tabs list, `#activity` recent actions list, `#settings` details form).
- `popup.css` — fixed width `360px`, `max-height: 600px`, `overflow-y: auto`; CSS custom properties `--muted`, `--edge`, `--sky`, `--green`, `--red`; switch styling on `input[type=checkbox]`.
- `popup.ts` — polls `GET_POPUP_STATE` every `2000ms`, tracks `revision`/`updating`/`pausing`/`editing`/`saving` flags to avoid stale overwrite races, sends `USER_TOGGLE_PAUSE`, `UPDATE_CURSOR_SETTINGS`, `UPDATE_CONNECTION_SETTINGS`, `ENSURE_NATIVE_SERVER`, `DETACH_TAB`.

## Controls Section (`.controls`)
- `#visible` — switch: "Show Virtual Cursor"
- `#showHud` — switch: "Show Floating HUD"
- `#showEdgeGlow` — switch: "Neon Edge Glow" (defaults to `true` when undefined via `!== false`)
- `#showTabTitle` — switch: "Tab Title Indicator" (defaults to `true` when undefined via `!== false`)
- `#idleTimeout` — number input (0–300 sec): "Auto-hide (sec)" (tooltip mentions cursor, HUD, edge glow & tab title)
- Icons are inline `24x24` stroke SVGs (`stroke: var(--muted)`, switches to `var(--sky)` via `.controls label:has(:checked) svg`).
- All 4 switches share `updateCursor()` which sends `{ type: 'UPDATE_CURSOR_SETTINGS', settings }` and refreshes state.
