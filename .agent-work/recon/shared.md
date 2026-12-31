---
based_on: fe9a0de
paths: [packages/shared/src]
---

# shared

## Files
- `packages/shared/src/constants.ts` — protocol version, default host/port (`127.0.0.1:19222`), native host name, fixed extension ID/key, timeouts/limits (`DEFAULT_COMMAND_TIMEOUT_MS = 30_000`, `DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000`, `DOWNLOAD_GUARD_IDLE_MS = 5 * 60_000`, `DOWNLOAD_GUARD_SHARED_TAB_MS = 30_000`, `MAX_DOWNLOAD_BYTES = 1 GiB`, `MAX_DOWNLOAD_CHUNK_BYTES = 16 MiB`, `DOWNLOAD_CHUNK_BYTES = 2 MiB`, `MAX_IN_PAGE_CAPTURE_BYTES = 256 MiB`), `TAB_TITLE_ACTIVE_PREFIX` (`'✦\u200B '`), `TAB_TITLE_PAUSED_PREFIX` (`'⏸\u200B '`), `stripTabTitleIndicator()`, `AGENT_COLORS` (6 colors), `getConfiguredPort()`.
- `packages/shared/src/types.ts` — core domain types shared across bridge, MCP server, and extension (including `DownloadInfo` with optional internal `captureId?: string` and `capturedSilently?: boolean`).
- `packages/shared/src/protocol.ts` — RPC command names/params (`ExtensionCommandName`, `ExtensionCommandParamsMap`), Hub/Extension/Client wire messages (`welcome` includes optional `uploadToken?: string`), and internal `ContentMessage` union.
- `packages/shared/src/index.ts` — barrel re-exporting `constants.js`, `types.js`, `protocol.js`.

## Key Types & Constants
- `AgentIdentity`: `{ agentId, agentName, color }`.
- `CursorSettings`: `{ visible: boolean; showHud: boolean; showEdgeGlow?: boolean; showTabTitle?: boolean; animationSpeed: number; idleTimeoutMs?: number }`.
- `TabInfo`: includes `tabId`, `windowId`, `index`, `title`, `url`, `active`, `pinned`, `audible`, `muted`, `status?`, `incognito`, `groupId`, `debuggerAttached`.
- `ExtensionCommandName`: 30 commands (27 browser/tab/inspect/interact/file/devtools commands + `get_status`, `set_paused`, `set_cursor_settings`).
- `ExtensionCommandParamsMap['download_file']`: `ElementTarget & { tabId?, url?, filename?, waitForClick?, sinceTimestamp?, filenamePattern?, focusTab?, timeoutMs?, transferId? }`.
- `ContentMessage`: `PING`, `CURSOR_MOVE`, `CURSOR_CLICK`, `CURSOR_TYPE`, `CURSOR_SCROLL`, `CURSOR_DRAG`, `CURSOR_STATUS` (includes optional `busy?: boolean`), `CURSOR_HIDE`, `CURSOR_SET_VISIBILITY_TEMP`, `SCROLL_HOLD`/`SCROLL_RELEASE` (`id`), `CAPTURE_SHIELD` (`active`), `SHOW_ANNOTATIONS`, `CLEAR_ANNOTATIONS`, and 9 `DOM_*` messages.
- `DEFAULT_CURSOR_IDLE_TIMEOUT_MS = 8_000`, `DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000`, `DOWNLOAD_GUARD_IDLE_MS = 5 * 60_000`, `DOWNLOAD_GUARD_SHARED_TAB_MS = 30_000`, `EMULATION_IDLE_MS = 5 * 60_000`.
- `TAB_TITLE_ACTIVE_PREFIX = '✦\u200B '`, `TAB_TITLE_PAUSED_PREFIX = '⏸\u200B '`; `stripTabTitleIndicator()` strips `/^(?:[✦⏸]\u200B\s*)+/`.

## Build / Typecheck Note
- `packages/extension/build.mjs` aliases `@davblu/chrome-shared` directly to `../shared/src/index.ts` (bundles from source).
- TypeScript in sibling packages (`extension`, `bridge`, `mcp-server`) resolves `@davblu/chrome-shared` declarations from `packages/shared/dist/*.d.ts`, so run `pnpm build` after modifying `packages/shared/src/`.
