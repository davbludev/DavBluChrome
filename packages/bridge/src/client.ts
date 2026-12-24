import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import {
  DEFAULT_HOST,
  type AgentIdentity,
  type BrowserInfo,
  type ClientToHubMessage,
  type ExtensionCommandName,
  type HubToClientMessage,
} from '@davblu/chrome-shared';
import { loadOrCreateConfig } from './auth.js';
import {
  BridgeError,
  CLOSE_INVALID_TOKEN,
  MAX_WS_PAYLOAD_BYTES,
  resolveCommandTimeout,
  type HealthInfo,
} from './hub.js';

const HEALTH_REQUEST_TIMEOUT_MS = 1_000;
const HEALTH_POLL_INTERVAL_MS = 150;
const SERVER_START_TIMEOUT_MS = 8_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const LIST_BROWSERS_TIMEOUT_MS = 10_000;
/** Lets the hub report its own timeout, or finish local file work, before we give up. */
const RESPONSE_GRACE_MS = 15_000;

/** Returns the server's health, or `undefined` if no bridge answers on `port`. */
export async function fetchHealth(port: number): Promise<HealthInfo | undefined> {
  try {
    const response = await fetch(`http://${DEFAULT_HOST}:${port}/health`, {
      signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
    });
    const body = (await response.json()) as Partial<HealthInfo> | null;
    return response.ok && body?.status === 'ok' ? (body as HealthInfo) : undefined;
  } catch {
    return undefined;
  }
}

/** Runs `<serverEntryPath> serve` as a detached background process and waits until it is healthy. */
export async function startDetachedServer(port: number, serverEntryPath: string): Promise<void> {
  const entryPath = path.resolve(serverEntryPath);
  if (!existsSync(entryPath)) throw new BridgeError(`Server script not found: ${entryPath}`);

  let spawnError: Error | undefined;
  const child = spawn(process.execPath, [entryPath, 'serve'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    // The server outlives us, so do not let it pin the caller's working directory.
    cwd: os.homedir(),
    env: { ...process.env, DAVBLU_CHROME_PORT: String(port) },
  });
  child.once('error', (error) => {
    spawnError = error;
  });
  child.unref();

  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (await fetchHealth(port)) return;
    await delay(HEALTH_POLL_INTERVAL_MS);
  }
  throw new BridgeError(
    `The DavBluChrome server did not become healthy on port ${port} within ${SERVER_START_TIMEOUT_MS}ms. ` +
      `Run "node ${entryPath} serve" to see why.`,
    'SERVER_START_TIMEOUT',
  );
}

export interface HubClientOptions {
  /** Defaults to the local config's port. */
  port?: number;
  /** Defaults to the local config's token. */
  token?: string;
  agentName?: string;
  color?: string;
  /** Start the server when it is not running. Defaults to `true`; needs `serverEntryPath`. */
  autoSpawnServer?: boolean;
  serverEntryPath?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Connection from a stdio MCP server to the running `BridgeHub`. */
export class HubClient {
  private readonly options: HubClientOptions;
  private readonly port: number;
  private readonly token: string;
  private readonly pending = new Map<string, PendingRequest>();

  private socket?: WebSocket;
  private connecting?: Promise<void>;
  private identity?: AgentIdentity;
  private closed = false;

  constructor(options: HubClientOptions = {}) {
    this.options = options;
    if (options.port !== undefined && options.token !== undefined) {
      this.port = options.port;
      this.token = options.token;
    } else {
      const config = loadOrCreateConfig();
      this.port = options.port ?? config.port;
      this.token = options.token ?? config.token;
    }
  }

  /** Identity assigned by the hub, available once connected. */
  get agent(): AgentIdentity | undefined {
    return this.identity;
  }

  /** Connects if needed. Concurrent callers share one attempt. */
  async connect(): Promise<void> {
    if (this.closed) throw new BridgeError('HubClient is closed', 'CLIENT_CLOSED');
    if (this.socket?.readyState === WebSocket.OPEN) return;
    this.connecting ??= this.establish().finally(() => {
      this.connecting = undefined;
    });
    await this.connecting;
  }

  async listBrowsers(): Promise<BrowserInfo[]> {
    const browsers = await this.request(
      { type: 'list_browsers', id: randomUUID() },
      LIST_BROWSERS_TIMEOUT_MS,
    );
    return browsers as BrowserInfo[];
  }

  /** Runs a command, reconnecting first if the previous connection was lost. */
  async invoke(
    browserId: string | undefined,
    command: ExtensionCommandName,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    return this.request(
      {
        type: 'invoke',
        id: randomUUID(),
        browserId,
        command,
        params: resolveLocalPaths(params),
        timeoutMs,
      },
      resolveCommandTimeout(params, timeoutMs, command) + RESPONSE_GRACE_MS,
    );
  }

  /** Closes permanently; pending requests are rejected. */
  async close(): Promise<void> {
    this.closed = true;
    this.rejectPending('HubClient was closed');
    this.socket?.close(1000);
    this.socket = undefined;
  }

  private async establish(): Promise<void> {
    if (!(await fetchHealth(this.port))) {
      const { autoSpawnServer = true, serverEntryPath } = this.options;
      if (!autoSpawnServer || !serverEntryPath || !existsSync(serverEntryPath)) {
        throw new BridgeError(
          `The DavBluChrome server is not running on ${DEFAULT_HOST}:${this.port}. ` +
            'Start it with the MCP server\'s "serve" command.',
          'SERVER_NOT_RUNNING',
        );
      }
      await startDetachedServer(this.port, serverEntryPath);
    }
    await this.openSocket();
  }

  private openSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://${DEFAULT_HOST}:${this.port}/client`, {
        maxPayload: MAX_WS_PAYLOAD_BYTES,
      });
      const welcomeTimer = setTimeout(() => {
        reject(new BridgeError('Timed out waiting for the bridge to accept the connection'));
        socket.terminate();
      }, HANDSHAKE_TIMEOUT_MS);

      socket.on('open', () => {
        const { agentName, color } = this.options;
        sendMessage(socket, { type: 'client_hello', token: this.token, agentName, color });
      });

      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as HubToClientMessage;
        if (message.type !== 'client_welcome') {
          this.handleMessage(message);
          return;
        }
        clearTimeout(welcomeTimer);
        if (this.closed) {
          reject(new BridgeError('HubClient is closed', 'CLIENT_CLOSED'));
          socket.terminate();
          return;
        }
        this.identity = message.agent;
        this.socket = socket;
        resolve();
      });

      // Once connected these rejections are no-ops; 'close' always follows 'error'.
      socket.on('error', reject);
      socket.on('close', (code) => {
        clearTimeout(welcomeTimer);
        reject(
          code === CLOSE_INVALID_TOKEN
            ? new BridgeError('The bridge rejected the token', 'INVALID_TOKEN')
            : new BridgeError(`The bridge closed the connection (code ${code})`, 'DISCONNECTED'),
        );
        if (this.socket === socket) {
          this.socket = undefined;
          this.rejectPending('Lost connection to the bridge before the command finished');
        }
      });
    });
  }

  private async request(
    message: Extract<ClientToHubMessage, { id: string }>,
    timeoutMs: number,
  ): Promise<unknown> {
    await this.connect();
    const { socket } = this;
    if (!socket) throw new BridgeError('Lost connection to the bridge', 'DISCONNECTED');

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.id);
        reject(new BridgeError(`The bridge did not answer within ${timeoutMs}ms`, 'TIMEOUT'));
      }, timeoutMs);
      this.pending.set(message.id, { resolve, reject, timer });
      sendMessage(socket, message);
    });
  }

  private handleMessage(message: HubToClientMessage): void {
    if (message.type !== 'browsers_result' && message.type !== 'invoke_result') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.type === 'browsers_result') pending.resolve(message.browsers);
    else if (message.ok) pending.resolve(message.result);
    else pending.reject(new BridgeError(message.error ?? 'Command failed', message.code));
  }

  private rejectPending(reason: string): void {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new BridgeError(reason, 'DISCONNECTED'));
    }
    this.pending.clear();
  }
}

function sendMessage(socket: WebSocket, message: ClientToHubMessage): void {
  socket.send(JSON.stringify(message));
}

/**
 * The hub runs in another process with its own working directory, so relative
 * paths must be resolved here to mean what the caller intended.
 */
function resolveLocalPaths(params: Record<string, unknown>): Record<string, unknown> {
  const resolved = { ...params };
  const toAbsolute = (value: unknown): unknown =>
    typeof value === 'string' && value !== '' ? path.resolve(value) : value;

  for (const key of ['destPath', 'savePath']) {
    if (key in resolved) resolved[key] = toAbsolute(resolved[key]);
  }
  if (Array.isArray(resolved.paths)) resolved.paths = resolved.paths.map(toAbsolute);
  return resolved;
}
