# DavBluChrome

Unified MCP server (`http://127.0.0.1:19222/mcp`), local Bridge Hub (`ws://127.0.0.1:19222/extension`), and Chrome/Brave MV3 extension (`ID: noofacbfffgfhplmcggnaleabddedeaf`) for background-tab browser automation with a live virtual cursor and human STOP control.

## Packages & Entrypoints

- `packages/shared/src/` — shared protocol, types, and constants (`constants.ts`, `types.ts`, `protocol.ts`, `index.ts`).
- `packages/bridge/src/` — WebSocket Bridge Hub (`hub.ts`), atomic silent-download transfer/capture store (`download-store.ts`), stdio client (`client.ts`), auth (`auth.ts`), file copy/download helper (`files.ts`), native messaging host (`native-host.ts`), Windows autostart/registry setup (`windows-setup.ts`).
- `packages/mcp-server/src/` — CLI (`cli.ts`), Streamable HTTP & stdio MCP servers (`server.ts`), dispatcher (`dispatcher.ts`), and 28 MCP tools in `tools/` (`browsers-tabs.ts`, `inspect.ts`, `interact.ts`, `files.ts`, `devtools.ts`, `common.ts`).
- `packages/extension/src/`:
  - `background/` — service worker command dispatcher (`index.ts`), CDP session/frame/content-script messaging (`cdp.ts`), per-tab activity & live status tracking (`tab-activity.ts`, `tab-activity.test.ts`), input/cursor actions & child-frame DOM helper (`actions.ts`), tabs/navigation/eval/cookies/emulation/clipboard (`browser.ts`), snapshot/screenshot/PDF (`snapshot.ts`), uploads/downloads (`files.ts`), 3-layer silent download guard & pure helpers (`download-guard.ts`, `download-utils.ts`), persisted & per-tab state (`state.ts`), WebSocket & native host client (`ws-client.ts`), reload after a rebuild (`self-reload.ts`), automatic emulation reset (`emulation-lifetime.ts`).
  - `content/` — top-frame message router (`index.ts`), Shadow DOM virtual cursor + neon edge glow + HUD + annotations (`cursor.ts`, `cursor.test.ts`), tab-title prefix controller (`tab-title.ts`, `tab-title.test.ts`), DOM snapshot/locator/form/storage helpers (`dom-helpers.ts`), undoing page shifts and capture side effects (`page-guard.ts`), `document_start` resize hook (`early.ts`, `resize-hook.ts`).
  - `dom/` — `page-scroller.ts` (+ test): the only code that scrolls pages; bundled into the content script and serialized into frames.
  - `popup/` — extension popup UI (`popup.html`, `popup.css`, `popup.ts`).
  - `offscreen/` — clipboard & Brave detection (`offscreen.html`, `offscreen.ts`).
- `packages/extension/build.mjs` — esbuild bundler (`chrome120`); aliases `@davblu/chrome-shared` to `../shared/src/index.ts` and outputs `packages/extension/dist/`.

## Commands

- `pnpm build` — builds all 4 packages (`--workspace-concurrency=1`, shared first) and `packages/extension/dist/`.
- `pnpm typecheck` — `tsc --noEmit` across all 4 packages (run `pnpm build` first if `packages/shared` changed).
- `pnpm test` — Vitest suite across `bridge`, `mcp-server`, and `extension` (12 test files).
- `pnpm dev:extension` — watch-builds the extension into `packages/extension/dist/`.

## Key Seams

- **Command flow:** MCP tool -> `dispatcher.ts` -> Bridge Hub -> `ws-client.ts` -> `background/index.ts` `dispatch(command, params, agent)` -> handler -> `cdp.ts` (`ensureAttached`, `sendToContent`, `notifyContent`, `requestContent`).
- **HUD & cursor settings:** persisted in `chrome.storage.local` via `background/state.ts` (`applyCursorSettings` validates/clamps); broadcast via `CURSOR_STATUS` to top-frame content scripts.
- **Screenshots & annotations:** `background/snapshot.ts` sends `SHOW_ANNOTATIONS` / `CLEAR_ANNOTATIONS` and toggles `CURSOR_SET_VISIBILITY_TEMP`.
- **Silent agent downloads:** `download-guard.ts` streams agent downloads directly to `BridgeHub` `/downloads/transfers/*` and `/downloads/capture*` (authenticated by per-connection `uploadToken` + exact `chrome-extension://${EXTENSION_ID}` origin) via sequential HTTP/1.1 chunk POSTs, bypassing Chrome's Save As confirmation while leaving human manual downloads untouched.

## Invariants

- **Background-tab default:** `active` and `focusTab` default to `false`; never steal user focus unless explicitly requested.
- **Overlay isolation:** `VirtualCursorController` mounts inside Shadow DOM (`#davblu-chrome-overlay-root`, `pointer-events: none`); `dom-helpers.ts` skips `#davblu-chrome-overlay-root` during snapshots/queries.
- **Independent temp hiding:** `CURSOR_SET_VISIBILITY_TEMP` toggles `.layer.hidden`; `render()` and idle auto-hide must never overwrite `.layer.hidden` so screenshots stay clean.
- **User-reversible scrolling:** scroll only via `dom/page-scroller.ts`, never native `scrollIntoView()`/`scrollTo()`: those also move `overflow: hidden` app shells (Gmail), which the user cannot scroll back. Typing, keys and `evaluate_js` run inside `cdp.withScrollHeld()`, which undoes such shifts.
- **Human STOP authority:** only the user in the browser (popup or in-page HUD) can resume after STOP; remote `set_paused(false)` is rejected while paused.
- **Silent download isolation:** agent downloads never trigger OS Save As dialogs (even with `PromptForDownload` enabled); every `Fetch.requestPaused` settles via non-reattaching `cdp.sendRaw`; `onDeterminingFilename` requires strict positive attribution so human downloads always pass through synchronously untouched.
- **Guard lifetime:** a tab stays guarded 5 min after the agent last used it (`DOWNLOAD_GUARD_IDLE_MS`); real user input in the tab cuts that to 30 s after the last agent action (`DOWNLOAD_GUARD_SHARED_TAB_MS`).
- **Self-reload:** `build.mjs` bundles a random `__BUILD_ID__` and writes it to `dist/build-id.txt` last; on `welcome` the extension reloads itself if they differ, at most once per build. Without Developer mode the browser disables the extension on reload.
- **Map discipline:** keep this file `<= 120` lines.
