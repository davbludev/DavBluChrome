---
based_on: fe9a0de
paths: [packages/extension/src/background]
---

# extension_background

## Files
- `index.ts` — service worker entrypoint, `handlers` map (30 commands), `dispatch()` (calls `downloadGuard.noteAgentActivity` around tab commands), `summarize()`, `broadcastToTabs()`, `setPaused()` (calls `downloadGuard.disarmAll()` synchronously on pause), `updateCursorSettings()`, UI message listener (`DETACH_TAB` disarms download guard before `cdp.detach`), synchronous startup listeners (`cdp.initCdpListeners`, `downloadGuard.initDownloadGuard`, `files.initDownloadListeners`, `tabs.onCreated`/`onActivated`/`onRemoved`/`onUpdated`), `wsClient.start(dispatch)`.
- `tab-activity.ts` & `tab-activity.test.ts` — per-tab ref-counted `TabActivityEntry`; `commandActivityLabel` returns `'Downloading'` for `download_file` only when `hasTarget(params) || typeof params.tabId === 'number'`.
- `cdp.ts` — `attachedTabs`, debugger attach/detach/send/`sendRaw` (non-reattaching)/raceDialog, `getFrameSessions`, `getMainContexts`, screencast `keepRendering()`, `captureScreenshot()`, event hooks (`onSessionForgotten(tabId, terminal)`, `onFetchRequestPaused`, `onRuntimeBindingCalled`, `onExecutionContextCreated`/`Destroyed`/`ContextsCleared`, `onChildFrameAttached`/`Detached`, `onNetworkRequest(tabId, url, resourceType)`), content-script helpers.
- `download-utils.ts` & `download-utils.test.ts` — pure browser-safe helpers (zero Node types; 23 tests): RFC 5987 `parseContentDispositionFilename`, `isAttachmentDisposition`, `inferDownloadFilename`, `isDownloadResponse` (2xx except 204/205, 206 only with `attachment`, `text/csv` & non-renderable MIMEs), `isReplayableDownloadUrl`, `attributeDownloadToGuard` (3-tier strict attribution with opener-popup family collapse via `parentTabId`, human conflict exclusion, optional `allowReferrerTiers`), chunk-safe `bytesToBase64`/`base64ToBytes`.
- `download-guard.ts` & `download-guard.test.ts` — 3-layer silent download engine (30 tests, zero Node types):
  - **Lifetime:** `armTab` marks an agent action (`lastActionAt`, resets the 20-per-action passive capture limit) unless `sameAction`; `noteAgentActivity` extends an armed guard; trusted page input while `isTabBusy` is false (`user_input` report) shortens or drops it. Child tabs come from `openerTabId` or `webNavigation.onCreatedNavigationTarget` (`onTabSpawned`, covers `rel=noopener`).
  - **Attribution proof:** `observedRequests` (30 s TTL, consumed once) = URLs the tab itself requested, plus `download_hint` reports for created blobs and clicked anchors; wins over a user tab with the same referrer. A `blob:` URL without a referrer falls back to its creator origin.
  - **Layer 1 (main-world pull hook):** private CDP `objectId` controller + independent `claimKey` (separate from secret `nonce`) + single-install idempotency + existing same-process iframe coverage via `cdp.getMainContexts`; serialized random-access `showSaveFilePicker` (`write`/`seek`/`truncate`/`abort`/`close`/`getWriter`), `<a download>` caught on the anchor for scripted `click()`/`dispatchEvent` and on `window` for real clicks (same-origin HTTP(S) only; `blob:`/`data:` + 10s deferred `URL.revokeObjectURL`), pinned `stagedBlobs`, sequential 2 MiB `Runtime.callFunctionOn` pulls checking `exceptionDetails`/null/`expectedBytes`.
  - **Layer 2 (CDP `Fetch` Document/Response):** across top frame + existing/new OOPIF sessions; unconditional `Fetch.requestPaused` settlement via `cdp.sendRaw` (`continueRequest` for `responseErrorReason`, `continueResponse` + `Fetch.disable` for unguarded/SW-restarted tabs, `IO.close` + `Fetch.failRequest('Aborted')` before resolving waiters/notifying).
  - **Layer 3 (`onDeterminingFilename`):** synchronous fast path untouched on pause/disconnect/unattributed; `knownTabsSeeded` gate for Tier 2/3; `recentlyClosedPopups` 5s grace window; cancel-before-`suggest()` (`suggest()` in `finally`); skips replay if `cancel` fails; native `blob:` downloads go to the page hook (`captureBlobUrl`), else are fetched in the tab; rejects HTML login-page replays; incognito fail-closed.
  - **HTTP/1.1 Bridge uploader:** single-shot `<= 8 MiB` or sequential 2 MiB chunk POSTs with `X-DavBlu-Upload-Token`, `X-DavBlu-Seq`, `X-DavBlu-Expected-Bytes`, `guardGeneration` race protection, explicit deadline enforcement, `claimCompletedSilentDownload` atomic tab-scoped claiming.
- `actions.ts` — `interact(params, work, { armDownloadGuard })` arms passive guard inside `withTabLock` after `assertNoDialog` for `click`, `press_key`, `form_control`, `type_text({ submit: true })`.
- `browser.ts` — wraps `manage_tab(open|new_window)` with `withAgentTabCreation` + post-create `armTab({ pendingUrl })`; arms pre-action on `reload`, `navigate` (pre+post with `pendingUrl`), and `evaluate_js`, with `assertNotPaused()` after arming.
- `files.ts` — `handleUploadFile`, `handleDownloadFile` (direct URL -> `fetchUrlToBridge`, click target -> `interact` waiter + arm + click then await outside lock, `waitForClick` -> atomic tab-scoped `claimCompletedSilentDownload` + waiter), `handleDownloads` (supports negative silent IDs, strips internal `captureId`), `initDownloadListeners` (synchronous `onDeterminingFilename` + suppressed ID filtering).
- `state.ts` — persisted settings + in-memory `uploadToken`, `nextSilentDownloadId()` (negative IDs `-1, -2, ...`), per-tab maps.
- `ws-client.ts` — stores `state.uploadToken` on `'welcome'`; clears `uploadToken` and calls `downloadGuard.disarmAll()` in both `onClosed()` and `reconnect()`.
- `self-reload.ts` & `self-reload.test.ts` — `reloadIfOutdated()`, called on `'welcome'`: compares the bundled `__BUILD_ID__` with `dist/build-id.txt` (both from `build.mjs`), calls `chrome.runtime.reload()` at most once per build (`reloadedForBuild` in `chrome.storage.local`).
- `emulation-lifetime.ts` — `EmulationLifetime(reset, isBusy)`; resets emulation `EMULATION_IDLE_MS` after the last agent action (instance in `browser.ts`, fed by `dispatch()`).
- `snapshot.ts` — `handleSnapshot`, `handleScreenshot`, `handleGetPageContent`, `handleListFrames`, `handlePrintPdf`.

## Invariants
- Service worker listeners (`initCdpListeners`, `initDownloadGuard`, `initDownloadListeners`, `runtime.onMessage`, `tabs.onCreated`/`onActivated`/`onRemoved`/`onUpdated`, `wsClient.start`) register synchronously at startup.
- `packages/extension/tsconfig.json` includes all `src/**/*.ts` with `"types": ["chrome"]` only — keep all extension tests free of Node globals/imports.
- Never use HTTP/1.1 `fetch` `ReadableStream` request bodies from the MV3 service worker; always stream via sequential `Uint8Array` chunk POSTs.
- Only the user can resume after STOP (`set_paused(false)` throws while `state.paused`).

## Gotchas
- `window` receives `resize` directly → listeners run in registration order, so a late capturing listener cannot hide it from the page → register at `document_start` (`content/early.ts`).
- Overlapping `Page.captureScreenshot` calls while one uses `captureBeyondViewport` → the viewport stays as tall as the page for a moment and scroll positions are lost → `cdp.captureScreenshot` serializes them.
- Bringing an element on screen → `scrollIntoView()`/`scrollTo()` also move `overflow: hidden` ancestors for good → use `resolveTarget` (page-scroller plus `cdp.revealInParentFrames`); `reachable: false` makes pointer actions throw.
- Screenshots with `captureBeyondViewport` → the page gets `resize` events and may rebuild its layout → set it only when the area exceeds the viewport.
- Page hook relies on `window` listeners → `document.open()` strips them while patched prototypes survive → re-add them in `arm()` (`listenOnWindow`).
- Cancelling a scripted click → FileSaver.js dispatches a non-cancelable `MouseEvent`, so `preventDefault()` does nothing and the file downloads twice → remove `href` during the dispatch.
- Testing a reload in a profile started with `--load-extension` → Developer mode is off, so the browser disables the extension on `runtime.reload()` (`unsupportedDeveloperExtension`) → turn Developer mode on first.
