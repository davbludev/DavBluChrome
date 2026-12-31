---
based_on: fe9a0de
paths: [packages/bridge/src]
---

# bridge

## Files
- `index.ts` — barrel re-exporting `auth`, `download-store`, `files`, `hub`, `client`, `windows-setup` (`native-host` is standalone).
- `auth.ts` — config/token persistence at `$DAVBLU_CHROME_HOME/config.json` or `~/.davblu-chrome/config.json` (`getConfigDir`, `getConfigPath`, `loadOrCreateConfig`, `saveConfig`, `isValidToken` with `crypto.timingSafeEqual`).
- `download-store.ts` — `DownloadStore`, `DownloadStoreError`, `resolveDefaultDownloadsDir` (`DAVBLU_CHROME_DOWNLOADS_DIR`, else the Downloads folder from the Windows registry, else `~/Downloads`), `sanitizeFilename` (strips path segments/control/illegal chars/trailing dots, prefixes Windows reserved device names even with extensions like `CON.txt`/`NUL.zip`, 200-char cap). Streams HTTP single-shot and sequential chunked (`X-DavBlu-Seq`) uploads directly to `.<8hex>.davblu.tmp` with permanent `writeStream` error handler, per-chunk & cumulative byte caps, abort/alive re-checks across awaits, temp-file size verification before commit, atomic `fs.link`+`unlink` unique placement (`wx` fallback), `unref()` TTL sweep, `abortForBrowser`, `dispose`, and atomic `consuming`/`consumed` single-consumption `consumeProactiveCapture`.
- `download-store.test.ts` — 20 Vitest unit tests covering `DownloadStore` & `sanitizeFilename`.
- `files.ts` — `validateUploadPaths`, `readFilesForDrop` (`MAX_DROP_FILE_BYTES`), `finalizeDownload(browserPath, destPath, move=false)` (legacy Chrome download fallback waiting up to 3s for `.crdownload`), `saveBase64ToFile`.
- `hub.ts` — `BridgeHub` HTTP + WS server (`SERVER_VERSION = '0.1.1'`, `MAX_WS_PAYLOAD_BYTES = 256 MiB`, `CLOSE_INVALID_TOKEN = 4001`, `BridgeError`, `resolveCommandTimeout(params, timeoutMs?, command?)` defaulting `download_file` to `DEFAULT_DOWNLOAD_TIMEOUT_MS + 5_000`). Issues per-connection 32-byte hex `uploadToken` in `'welcome'`.
- `client.ts` — `HubClient` stdio-MCP WS client (`fetchHealth`, `startDetachedServer`, `resolveLocalPaths` for `destPath`/`savePath`/`paths[]`, auto-reconnect, `RESPONSE_GRACE_MS = 15_000`; passes `command` to `resolveCommandTimeout`).
- `native-host.ts` — Chrome/Brave/Edge stdio Native Messaging host (4-byte LE uint32 framing; handles `ensure_server`, `ping`, `status`).
- `windows-setup.ts` — Windows HKCU registry + wrapper script setup (`installNativeHost`, `uninstallNativeHost`, `installAutostart`, `uninstallAutostart`, `getSetupStatus`).
- `hub.test.ts` — 30 Vitest integration tests covering config, HTTP trust, `/extension` & `/client` WS, `/downloads/*` auth/streaming/proactive-capture/legacy fallback, `invoke`, and `files`.

## HTTP, WS & `invoke()` Seams (`hub.ts`)
- `handleHttpRequest`: rejects untrusted requests (`403`), routes `/downloads/transfers/:id[/(chunk|finish|abort)]` and `/downloads/capture[/:captureId/(chunk|finish|abort)]` with strict extension-only auth, serves `GET /health`, delegates remaining routes to `options.onHttpRequest`.
- `/downloads/*` auth: `POST` only; requires `Origin === chrome-extension://${EXTENSION_ID}` (never missing or `http://localhost:*`, even under `allowTestOrigin`), single `X-DavBlu-Upload-Token` header verified via `countRawHeader` + constant-time `isValidToken` against active `ExtensionConn`s, transfer/capture bound to `browserId`; rejections use `sendJsonAndClose` (`Connection: close`).
- `invoke('download_file')`: strips `destPath` and tri-state `move` (`boolean | undefined`), creates transfer slot bound to target `browserId`, injects `params.transferId`. If transfer completed via HTTP upload -> returns updated `filename` & `savedPath`. Else aborts unused slot; when `destPath` is set, uses `consumeProactiveCapture(..., move !== false)` if `captureId` present (updating `filename: savedPath` on move), or falls back to legacy `finalizeDownload(..., move === true)`. Strips internal `captureId`.

## Gotchas
- Checking the size of a just written file on Google Drive (`G:\My Drive`) → 19 of 46 downloads failed with a shorter size than written → poll until it settles (`verifyTempFileSize`, 10 s) before calling it a mismatch.

## Invariants
- Never forward `destPath`, `savePath`, or `move` to the extension; never expose internal `captureId` to MCP callers.
- Reconnect/close for `browserId` calls `downloadStore.abortForBrowser(browserId)`; `BridgeHub.stop()` calls `downloadStore.dispose()` after closing connections.
- `HubClient` resolves relative local paths in caller cwd before sending over WS and passes `command` to `resolveCommandTimeout`.
