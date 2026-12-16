import path from 'node:path';
import type { BridgeHub, HubClient } from '@davblu/chrome-bridge';
import type { AgentIdentity, BrowserInfo, ExtensionCommandName } from '@davblu/chrome-shared';

export interface DispatchOptions {
  browserId?: string;
  timeoutMs?: number;
  agent?: AgentIdentity;
}

/**
 * The only thing MCP tools know about the browser side. Lets the same tools run inside the
 * unified HTTP server (direct BridgeHub access) and inside a stdio process (HubClient over WS).
 */
export interface BrowserDispatcher {
  listBrowsers(): Promise<BrowserInfo[]>;
  invoke<K extends ExtensionCommandName>(
    command: K,
    params: Record<string, unknown>,
    options?: DispatchOptions,
  ): Promise<unknown>;
}

/** In-process dispatcher. `agent` identifies the MCP session (name + virtual cursor color). */
export function createHubDispatcher(hub: BridgeHub, agent?: AgentIdentity): BrowserDispatcher {
  return {
    async listBrowsers() {
      return hub.getBrowsers();
    },
    async invoke(command, params, options = {}) {
      assertAbsolutePaths(params);
      return hub.invoke({
        browserId: options.browserId,
        command,
        params,
        agent: options.agent ?? agent,
        timeoutMs: options.timeoutMs,
      });
    },
  };
}

/**
 * Remote dispatcher. The hub assigns one agent identity per client connection, so a per-call
 * `options.agent` has no effect here.
 */
export function createClientDispatcher(client: HubClient): BrowserDispatcher {
  return {
    listBrowsers: () => client.listBrowsers(),
    invoke: (command, params, options = {}) =>
      client.invoke(options.browserId, command, params, options.timeoutMs),
  };
}

/**
 * The caller's working directory is unknown to a shared server, so a relative path would silently
 * point somewhere else. (HubClient resolves relative paths itself, in the caller's process.)
 */
function assertAbsolutePaths({ paths, savePath, destPath }: Record<string, unknown>): void {
  for (const value of [savePath, destPath, ...(Array.isArray(paths) ? paths : [])]) {
    if (typeof value === 'string' && value !== '' && !path.isAbsolute(value)) {
      throw new Error(`Local paths must be absolute, got "${value}".`);
    }
  }
}
