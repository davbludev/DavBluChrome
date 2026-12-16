import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BrowserDispatcher } from '../dispatcher.js';
import { registerBrowserTabTools } from './browsers-tabs.js';
import { registerDevtoolsTools } from './devtools.js';
import { registerFileTools } from './files.js';
import { registerInspectTools } from './inspect.js';
import { registerInteractTools } from './interact.js';

/** Registers all 28 browser tools. */
export function registerAllTools(server: McpServer, dispatcher: BrowserDispatcher): void {
  registerBrowserTabTools(server, dispatcher);
  registerInspectTools(server, dispatcher);
  registerInteractTools(server, dispatcher);
  registerFileTools(server, dispatcher);
  registerDevtoolsTools(server, dispatcher);
}
