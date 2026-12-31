---
based_on: fe9a0de
paths: [packages/mcp-server/src]
---

# mcp_server

## Files
- `index.ts` — barrel re-exporting `dispatcher`, `server`, `tools/index`.
- `cli.ts` — CLI entrypoint (`mcp` stdio default, `serve`/`hub`, `setup-native-host`, `uninstall-native-host`, `autostart`, `status`, `print-config`).
- `dispatcher.ts` — `BrowserDispatcher`, `createHubDispatcher` (enforces `assertAbsolutePaths` on `paths`, `savePath`, `destPath`), `createClientDispatcher` (delegates path resolution to `HubClient`).
- `server.ts` — `SERVER_NAME = 'davblu-chrome'`, `INSTRUCTIONS` (guides agents to use `download_file` with `url` or button `ref` + `destPath` to avoid OS Save As dialogs), `createDavBluMcpServer`, `startUnifiedServer` (`BridgeHub` + `McpHttpSessions` on `/mcp`), `startStdioMcpServer`.
- `tools/index.ts` — `registerAllTools` registering 28 tools across 5 modules.
- `tools/common.ts` — shared Zod fragments (`browserShape`, `tabShape`, `pointShape`, `refField`, `selectorField`, `frameIdField`, `modifiersField`, `focusTabField`), validators (`assertPoint`, `requireArg`), `defineTool`, `defineCommandTool`.
- `tools/browsers-tabs.ts` — `list_browsers`, `list_tabs`, `manage_tab`, `navigate`, `wait_for`.
- `tools/inspect.ts` — `snapshot`, `screenshot`, `get_page_content`, `list_frames`, `print_pdf` (strips `dataBase64` via `withoutBinaryData`).
- `tools/interact.ts` — `click`, `hover`, `type_text`, `press_key`, `scroll`, `drag_and_drop`, `form_control`, `handle_dialog`.
- `tools/files.ts` — `upload_file`, `download_file`, `downloads`.
- `tools/devtools.ts` — `evaluate_js`, `console_logs`, `network_requests`, `cookies`, `web_storage`, `emulate`, `clipboard`.
- `server.test.ts` — 12 Vitest integration tests (28-tool registration, validation including `download_file` click-target/`url` conflicts/60s `expectedMs`, Streamable HTTP E2E with fake WS extension, stdio `HubClient` dispatcher).

## Key Seams
- `defineCommandTool` runs `validate(args)`, strips `browserId`, dispatches via `dispatcher.invoke(spec.name, params, { browserId, timeoutMs })`, and catches errors into `{ isError: true }` tool results.
- `upload_file` (`tools/files.ts`) combines `...tabShape`, `paths`, `...pointShape`, `mode`, validating via `assertPoint(args, { required: false })`.
- `download_file` (`tools/files.ts`) accepts `...tabShape`, `url?`, `...pointShape`, `frameId`, `focusTab`, `filename?`, `waitForClick?`, `sinceTimestamp?`, `filenamePattern?`, `destPath?`, `move?`, `timeoutMs?`, with `expectedMs: ({ timeoutMs }) => timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS`. Validates `assertPoint(args, { required: false })`, rejects combining `url` with a click target or `waitForClick=true`, and requires `destPath` when `move=true`.

## Invariants
- `createHubDispatcher` rejects relative `paths`/`savePath`/`destPath`; `HubClient` resolves relative paths for stdio clients.
- `McpHttpSessions` enforces 16 MiB JSON limit and loopback-only CORS on `/mcp`.
- All 28 tool names are asserted in `server.test.ts`.
