# DavBluChrome

MCP server, local Bridge Hub, and Chrome/Brave Manifest V3 extension that gives AI agents full user-equivalent browser control — **with zero remote-debugging confirmation dialogs**, **background-tab execution** (never steals your focus), a **live second virtual cursor** with an instant **STOP** button, **screenshots** (including annotated Set-of-Mark and background tabs), and **full file upload & download support**.

## Architecture

```
MCP Clients (Antigravity / Claude Code / Codex / Cursor)
   │  Streamable HTTP  http://127.0.0.1:19222/mcp
   │  or stdio adapter (auto-starts the local server)
   ▼
DavBluChrome Unified Server (127.0.0.1:19222)
   │  WebSocket  ws://127.0.0.1:19222/extension (strict chrome-extension:// origin check)
   │  Native Messaging host (auto-starts server when Chrome/Brave launches)
   ▼
DavBluChrome MV3 Extension (Chrome & Brave simultaneously)
   ├── Background Service Worker (chrome.debugger CDP, downloads, cookies, console, network)
   ├── Content Script (Shadow DOM virtual cursor, click ripples, floating STOP HUD, DOM inspector)
   ├── Offscreen Document (clipboard read/write, Brave detection)
   └── Extension Popup (status, STOP/Resume, cursor settings, attached tabs, live action log)
```

## Quick Start

### 1. Build

```powershell
pnpm install
pnpm build
```

### 2. Install Extension in Chrome and/or Brave (one-time)

1. Open `chrome://extensions` (or `brave://extensions`).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select:
   ```
   D:\Projects\DavBluChrome\packages\extension\dist
   ```
4. *(Recommended for local file path uploads)* Click **Details** on the DavBluChrome card and enable **Allow access to file URLs**.

After a later `pnpm build`, restart the server: the extension notices the new build when it reconnects and reloads itself. This needs Developer mode to stay on. A version installed before this feature needs one manual **Reload** first.

The extension uses a fixed public key in `manifest.json`, so its Extension ID is always `noofacbfffgfhplmcggnaleabddedeaf` across both Chrome and Brave.

### 3. Auto-start the Server

**Start automatically when Chrome or Brave opens (Native Messaging — recommended):**

```powershell
node packages/mcp-server/dist/cli.js setup-native-host
```

*(Registers `HKCU` Native Messaging host for Chrome, Brave, and Edge — no admin rights needed.)*

**And/or start silently with Windows login (keeps `http://127.0.0.1:19222/mcp` ready even before opening a browser):**

```powershell
node packages/mcp-server/dist/cli.js autostart install
```

**Manual foreground start / status check:**

```powershell
node packages/mcp-server/dist/cli.js serve
node packages/mcp-server/dist/cli.js status
```

To remove registrations later:

```powershell
node packages/mcp-server/dist/cli.js uninstall-native-host
node packages/mcp-server/dist/cli.js autostart uninstall
```

### 4. Connect Your MCP Agents

Run `node packages/mcp-server/dist/cli.js print-config` to print exact snippets for your machine.

**Streamable HTTP (supports multiple concurrent agents, each with its own cursor color):**

```json
{
  "mcpServers": {
    "davblu-chrome": {
      "type": "http",
      "url": "http://127.0.0.1:19222/mcp"
    }
  }
}
```

**stdio (auto-starts the local server if not running):**

```json
{
  "mcpServers": {
    "davblu-chrome": {
      "command": "node",
      "args": ["D:\\Projects\\DavBluChrome\\packages\\mcp-server\\dist\\cli.js"]
    }
  }
}
```

Change the default port (`19222`) anytime via `DAVBLU_CHROME_PORT` and in the extension popup settings.

## Available MCP Tools (28)

| Category | Tools |
| --- | --- |
| **Browsers & Tabs (5)** | `list_browsers`, `list_tabs`, `manage_tab` *(opens in background by default)*, `navigate`, `wait_for` |
| **Vision & Inspection (5)** | `snapshot` *(`@eN` refs, Shadow DOM + iframes)*, `screenshot` *(viewport, full page, element, Set-of-Mark annotations, works on background tabs)*, `get_page_content`, `list_frames`, `print_pdf` |
| **User Interactions (8)** | `click`, `hover`, `type_text`, `press_key`, `scroll`, `drag_and_drop`, `form_control` *(including batch `fill_form`)*, `handle_dialog` |
| **Files (3)** | `upload_file` *(direct `<input type="file">`, intercepted file chooser without OS dialog, drag-and-drop dropzones)*, `download_file` *(direct URL or click-triggered + copy/move to custom `destPath`)*, `downloads` |
| **DevTools & Browser Data (7)** | `evaluate_js`, `console_logs`, `network_requests` *(including response body)*, `cookies`, `web_storage`, `emulate`, `clipboard` |

## Human Control

* Every controlled page displays a **second virtual cursor** (`pointer-events: none`) showing live cursor movement, element highlights, click ripples, drag trails, and masked password typing indicators.
* A compact floating **HUD** (and the extension popup) provides a **STOP** button that immediately blocks all mutating agent commands until **you** click **Resume** in the browser (remote agents cannot override STOP).

## Development

```powershell
pnpm build       # Build all packages + extension dist/
pnpm typecheck   # Strict TypeScript check across all 4 packages
pnpm test        # Run Vitest unit & integration suite (34 tests)
```
