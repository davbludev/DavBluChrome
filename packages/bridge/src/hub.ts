import { randomBytes, randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  AGENT_COLORS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_HOST,
  EXTENSION_ID,
  HEARTBEAT_INTERVAL_MS,
  PROTOCOL_VERSION,
  type AgentIdentity,
  type BridgeConfig,
  type BrowserInfo,
  type ClientToHubMessage,
  type ExtensionCommandName,
  type ExtensionToHubMessage,
  type HubToClientMessage,
  type HubToExtensionMessage,
} from '@davblu/chrome-shared';
import { isValidToken, loadOrCreateConfig } from './auth.js';
import {
  DownloadStore,
  DownloadStoreError,
  type DownloadStoreOptions,
} from './download-store.js';
import {
  finalizeDownload,
  readFilesForDrop,
  saveBase64ToFile,
  validateUploadPaths,
} from './files.js';

export const SERVER_VERSION = '0.1.1';

/** Leaves room for full-page screenshots and PDFs beyond ws's 100 MiB default. */
export const MAX_WS_PAYLOAD_BYTES = 256 * 1024 * 1024;

export const CLOSE_INVALID_TOKEN = 4001;
const CLOSE_REPLACED = 4000;
const CLOSE_BAD_HANDSHAKE = 4002;

const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_MISSED_PINGS = 3;
const STOP_GRACE_MS = 500;
const MAX_TIMER_MS = 2 ** 31 - 1;
const COMMAND_TIMEOUT_MARGIN_MS = 5_000;

const LOCAL_AGENT: AgentIdentity = {
  agentId: 'local',
  agentName: 'MCP Agent',
  color: AGENT_COLORS[0],
};

/** Error carrying the optional machine-readable code used on the wire. */
export class BridgeError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export interface HealthInfo {
  status: 'ok';
  version: string;
  port: number;
  uptimeMs: number;
  browsers: BrowserInfo[];
  activeClients: number;
}

export interface BridgeHubOptions {
  host?: string;
  /** `0` picks an ephemeral port. Defaults to `config.port`. */
  port?: number;
  config?: BridgeConfig;
  /** Handles requests other than `/health`; resolve `false` to have the hub answer 404. */
  onHttpRequest?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  /** TEST ONLY: accept `/extension` connections from any origin (and any `chrome-extension://` for `/downloads/*`). */
  allowTestOrigin?: boolean;
  /** Optional download store overrides (primarily for testing caps/TTLs). */
  downloadStoreOptions?: DownloadStoreOptions;
}

export interface InvokeOptions<K extends ExtensionCommandName = ExtensionCommandName> {
  browserId?: string;
  command: K;
  params: Record<string, unknown>;
  agent?: AgentIdentity;
  timeoutMs?: number;
}

interface PendingCommand {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ExtensionConn {
  socket: WebSocket;
  info: BrowserInfo;
  uploadToken: string;
  pending: Map<string, PendingCommand>;
  /** Last real activity. Unlike `info.lastSeenAt`, heartbeats do not count. */
  lastActivityAt: number;
  missedPings: number;
}

/**
 * Effective timeout for a command. Commands that wait inside the page carry their
 * own `params.timeoutMs`, so the transport must outlast it.
 */
export function resolveCommandTimeout(
  params: Record<string, unknown>,
  timeoutMs?: number,
  command?: ExtensionCommandName,
): number {
  if (timeoutMs !== undefined) return Math.min(timeoutMs, MAX_TIMER_MS);
  const inner =
    typeof params.timeoutMs === 'number'
      ? params.timeoutMs
      : command === 'download_file'
        ? DEFAULT_DOWNLOAD_TIMEOUT_MS
        : 0;
  return Math.min(
    Math.max(DEFAULT_COMMAND_TIMEOUT_MS, inner + COMMAND_TIMEOUT_MARGIN_MS),
    MAX_TIMER_MS,
  );
}

export class BridgeHub {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly config: BridgeConfig;
  private readonly onHttpRequest?: BridgeHubOptions['onHttpRequest'];
  private readonly allowTestOrigin: boolean;

  private readonly server: http.Server;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
  private readonly extensions = new Map<string, ExtensionConn>();
  private readonly clients = new Map<WebSocket, AgentIdentity>();
  private readonly downloadStore: DownloadStore;

  private heartbeat?: NodeJS.Timeout;
  private startedAt = 0;
  private agentCounter = 0;

  constructor(options: BridgeHubOptions = {}) {
    this.config = options.config ?? loadOrCreateConfig();
    this.host = options.host ?? DEFAULT_HOST;
    this.requestedPort = options.port ?? this.config.port;
    this.onHttpRequest = options.onHttpRequest;
    this.allowTestOrigin = options.allowTestOrigin ?? false;
    this.downloadStore = new DownloadStore(options.downloadStoreOptions);

    this.server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res).catch((error: unknown) => {
        if (res.headersSent) res.destroy();
        else sendJson(res, 500, { error: errorMessage(error) });
      });
    });
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
  }

  async start(): Promise<{ host: string; port: number }> {
    if (!this.server.listening) {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException): void => {
          reject(
            error.code === 'EADDRINUSE'
              ? new BridgeError(
                  `Port ${this.requestedPort} on ${this.host} is already in use. ` +
                    'Another DavBluChrome server may be running; otherwise set DAVBLU_CHROME_PORT.',
                  'EADDRINUSE',
                )
              : error,
          );
        };
        this.server.once('error', onError);
        this.server.listen(this.requestedPort, this.host, () => {
          this.server.off('error', onError);
          resolve();
        });
      });
      this.startedAt = Date.now();
      this.heartbeat = setInterval(() => this.sendHeartbeats(), HEARTBEAT_INTERVAL_MS);
    }
    return { host: this.host, port: this.getPort() };
  }

  async stop(): Promise<void> {
    clearInterval(this.heartbeat);
    if (!this.server.listening) {
      await this.downloadStore.dispose();
      return;
    }

    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const socket of this.wss.clients) socket.close(1001, 'Server shutting down');
    this.server.closeAllConnections();
    const forceClose = setTimeout(() => {
      for (const socket of this.wss.clients) socket.terminate();
    }, STOP_GRACE_MS);
    await closed;
    clearTimeout(forceClose);
    await this.downloadStore.dispose();
  }

  /** The bound port while running, otherwise the requested one. */
  getPort(): number {
    const address = this.server.address() as AddressInfo | null;
    return address?.port ?? this.requestedPort;
  }

  getBrowsers(): BrowserInfo[] {
    return [...this.extensions.values()].map((conn) => ({ ...conn.info }));
  }

  /** Finds a browser by id, or the most recently active one when no id is given. */
  resolveBrowser(browserId?: string): ExtensionConn {
    const connected = [...this.extensions.values()];
    if (connected.length === 0) {
      throw new BridgeError(
        'No browser is connected. Load the DavBluChrome extension in Chrome or Brave ' +
          '(chrome://extensions or brave://extensions > Developer mode > Load unpacked), ' +
          'make sure it is enabled, and keep the browser running.',
        'NO_BROWSER',
      );
    }
    if (!browserId) {
      return connected.reduce((a, b) => (b.lastActivityAt > a.lastActivityAt ? b : a));
    }
    const conn = this.extensions.get(browserId);
    if (!conn) {
      const available = connected
        .map(({ info }) => `${info.browserId} (${info.browserName})`)
        .join(', ');
      throw new BridgeError(
        `Browser "${browserId}" is not connected. Connected browsers: ${available}`,
        'BROWSER_NOT_FOUND',
      );
    }
    return conn;
  }

  /**
   * Runs a command in a browser. File-related commands are also processed on the
   * local filesystem here, so every transport gets identical behavior.
   */
  async invoke<K extends ExtensionCommandName>(options: InvokeOptions<K>): Promise<unknown> {
    const command: ExtensionCommandName = options.command;
    const params = { ...options.params };
    const send = (): Promise<unknown> => this.sendCommand({ ...options, params });

    switch (command) {
      case 'upload_file': {
        const paths = await validateUploadPaths(params.paths as string[]);
        params.paths = paths;
        if (params.mode === 'drop' || params.dropFiles) {
          params.dropFiles = await readFilesForDrop(paths);
        }
        return send();
      }

      case 'download_file': {
        const destPath = takeOptionalPath(params, 'destPath');
        const move = typeof params.move === 'boolean' ? params.move : undefined;
        delete params.move;

        const conn = this.resolveBrowser(options.browserId);
        const preferredFilename =
          typeof params.filename === 'string' && params.filename.trim() !== ''
            ? params.filename
            : undefined;
        const transfer = this.downloadStore.createTransfer({
          browserId: conn.info.browserId,
          destPath,
          preferredFilename,
        });
        params.transferId = transfer.id;

        let result: unknown;
        try {
          result = await this.sendCommandTo(conn, { ...options, params });
        } catch (error) {
          await this.downloadStore.abortTransfer(transfer.id);
          throw error;
        }

        const completed = this.downloadStore.takeCompletedTransfer(transfer.id);
        const download = asRecord(result);
        const { captureId, ...cleanDownload } = download;

        if (completed) {
          return {
            ...cleanDownload,
            filename: completed.savedPath,
            savedPath: completed.savedPath,
          };
        }

        await this.downloadStore.abortTransfer(transfer.id);

        if (!destPath) {
          return captureId !== undefined ? cleanDownload : result;
        }

        if (download.state !== undefined && download.state !== 'complete') {
          const reason = download.error ? `, ${String(download.error)}` : '';
          throw new BridgeError(
            `Download did not complete (${String(download.state)}${reason}), so nothing was saved to ${destPath}`,
          );
        }

        if (typeof captureId === 'string' && captureId) {
          const shouldMove = move !== false;
          const savedPath = await this.downloadStore.consumeProactiveCapture(
            captureId,
            conn.info.browserId,
            destPath,
            shouldMove,
          );
          return {
            ...cleanDownload,
            ...(shouldMove ? { filename: savedPath } : {}),
            savedPath,
          };
        }

        if (typeof download.filename !== 'string' || !download.filename) {
          throw new BridgeError(
            `The browser did not report a downloaded file, so nothing was saved to ${destPath}`,
          );
        }
        const savedPath = await finalizeDownload(download.filename, destPath, move === true);
        return { ...cleanDownload, savedPath };
      }

      case 'screenshot':
      case 'print_pdf': {
        const savePath = takeOptionalPath(params, 'savePath');
        const result = await send();
        if (!savePath) return result;

        const capture = asRecord(result);
        if (typeof capture.dataBase64 !== 'string' || !capture.dataBase64) {
          throw new BridgeError(`${command} returned no data, so nothing was saved to ${savePath}`);
        }
        return { ...capture, savedPath: await saveBase64ToFile(capture.dataBase64, savePath) };
      }

      default:
        return send();
    }
  }

  private sendCommand(options: InvokeOptions): Promise<unknown> {
    const conn = this.resolveBrowser(options.browserId);
    return this.sendCommandTo(conn, options);
  }

  private sendCommandTo(conn: ExtensionConn, options: InvokeOptions): Promise<unknown> {
    const { command, params } = options;
    const timeoutMs = resolveCommandTimeout(params, options.timeoutMs, command);
    const id = randomUUID();
    conn.lastActivityAt = Date.now();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(new BridgeError(`Command "${command}" timed out after ${timeoutMs}ms`, 'TIMEOUT'));
      }, timeoutMs);
      conn.pending.set(id, { resolve, reject, timer });
      sendToExtension(conn.socket, {
        type: 'command',
        id,
        command,
        params,
        agent: options.agent ?? LOCAL_AGENT,
      });
    });
  }

  // --------------------------------------------------------------------------
  // HTTP
  // --------------------------------------------------------------------------

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isTrustedHttpRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    const pathname = getPathname(req);
    if (pathname === '/downloads' || pathname.startsWith('/downloads/')) {
      await this.handleDownloadHttpRequest(req, res, pathname);
      return;
    }
    if (req.method === 'GET' && pathname === '/health') {
      const health: HealthInfo = {
        status: 'ok',
        version: SERVER_VERSION,
        port: this.getPort(),
        uptimeMs: Date.now() - this.startedAt,
        browsers: this.getBrowsers(),
        activeClients: this.clients.size,
      };
      sendJson(res, 200, health);
      return;
    }
    const handled = this.onHttpRequest ? await this.onHttpRequest(req, res) : false;
    if (!handled && !res.headersSent) sendJson(res, 404, { error: 'Not found' });
  }

  /**
   * Strict extension-only HTTP upload endpoints for silent downloads:
   * - POST /downloads/transfers/:id
   * - POST /downloads/transfers/:id/chunk
   * - POST /downloads/transfers/:id/finish
   * - POST /downloads/transfers/:id/abort
   * - POST /downloads/capture (single-shot, or X-DavBlu-Chunked: 1 to init chunked session)
   * - POST /downloads/capture/:captureId/chunk
   * - POST /downloads/capture/:captureId/finish
   * - POST /downloads/capture/:captureId/abort
   */
  private async handleDownloadHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    if (!this.isAllowedDownloadOrigin(req.headers.origin)) {
      sendJsonAndClose(res, req, 403, { ok: false, error: 'Forbidden origin' });
      return;
    }
    const conn = this.authenticateUploadRequest(req);
    if (!conn) {
      sendJsonAndClose(res, req, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    if (req.method !== 'POST') {
      sendJsonAndClose(res, req, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    const segments = pathname.split('/').filter(Boolean);
    const browserId = conn.info.browserId;

    try {
      // /downloads/transfers/:id[/(chunk|finish|abort)]
      if (segments[1] === 'transfers' && segments[2]) {
        const transferId = segments[2];
        if (segments.length === 3) {
          const completed = await this.downloadStore.handleTransferSingleShot(
            transferId,
            browserId,
            req,
            { destroyOnOverflow: false },
          );
          sendJson(res, 200, { ok: true, ...completed });
          return;
        }
        if (segments.length === 4 && segments[3] === 'chunk') {
          const chunkResult = await this.downloadStore.handleTransferChunk(
            transferId,
            browserId,
            req,
            { destroyOnOverflow: false },
          );
          sendJson(res, 200, { ok: true, ...chunkResult });
          return;
        }
        if (segments.length === 4 && segments[3] === 'finish') {
          req.resume();
          const completed = await this.downloadStore.handleTransferFinish(
            transferId,
            browserId,
            req,
          );
          sendJson(res, 200, { ok: true, ...completed });
          return;
        }
        if (segments.length === 4 && segments[3] === 'abort') {
          req.resume();
          await this.downloadStore.handleTransferAbort(transferId, browserId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // /downloads/capture[/:captureId/(chunk|finish|abort)]
      if (segments[1] === 'capture') {
        if (segments.length === 2) {
          const chunkedHeader = req.headers['x-davblu-chunked'];
          const isChunked =
            typeof chunkedHeader === 'string' &&
            (chunkedHeader === '1' || chunkedHeader.toLowerCase() === 'true');
          if (isChunked) {
            req.resume();
            const init = this.downloadStore.initCaptureChunked(browserId, req);
            sendJson(res, 200, { ok: true, ...init });
            return;
          }
          const completed = await this.downloadStore.handleCaptureSingleShot(browserId, req, {
            destroyOnOverflow: false,
          });
          sendJson(res, 200, { ok: true, ...completed });
          return;
        }
        if (segments.length === 4 && segments[2]) {
          const captureId = segments[2];
          if (segments[3] === 'chunk') {
            const chunkResult = await this.downloadStore.handleCaptureChunk(
              captureId,
              browserId,
              req,
              { destroyOnOverflow: false },
            );
            sendJson(res, 200, { ok: true, ...chunkResult });
            return;
          }
          if (segments[3] === 'finish') {
            req.resume();
            const completed = await this.downloadStore.handleCaptureFinish(
              captureId,
              browserId,
              req,
            );
            sendJson(res, 200, { ok: true, ...completed });
            return;
          }
          if (segments[3] === 'abort') {
            req.resume();
            await this.downloadStore.handleCaptureAbort(captureId, browserId);
            sendJson(res, 200, { ok: true });
            return;
          }
        }
      }

      req.resume();
      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (error) {
      if (error instanceof DownloadStoreError) {
        if (error.statusCode === 413) {
          sendJsonAndClose(res, req, 413, {
            ok: false,
            error: error.message,
            code: error.code,
          });
          return;
        }
        if (!req.readableEnded && !req.destroyed) req.resume();
        sendJson(res, error.statusCode, {
          ok: false,
          error: error.message,
          code: error.code,
        });
        return;
      }
      throw error;
    }
  }

  private isAllowedDownloadOrigin(origin: string | undefined): boolean {
    if (typeof origin !== 'string') return false;
    if (origin === `chrome-extension://${EXTENSION_ID}`) return true;
    return (
      this.allowTestOrigin &&
      origin.startsWith('chrome-extension://') &&
      origin.length > 'chrome-extension://'.length
    );
  }

  private authenticateUploadRequest(req: IncomingMessage): ExtensionConn | undefined {
    const rawToken = req.headers['x-davblu-upload-token'];
    if (typeof rawToken !== 'string' || rawToken.length === 0) return undefined;
    if (countRawHeader(req.rawHeaders, 'x-davblu-upload-token') !== 1) return undefined;

    let matched: ExtensionConn | undefined;
    for (const conn of this.extensions.values()) {
      if (isValidToken(rawToken, conn.uploadToken)) {
        matched = conn;
      }
    }
    return matched;
  }

  /**
   * Binding to loopback does not keep web pages out: they can POST cross-origin or
   * use DNS rebinding. Require a local Host, and a local or extension Origin if present.
   */
  private isTrustedHttpRequest(req: IncomingMessage): boolean {
    const { host, origin } = req.headers;
    if (host !== undefined && !this.isLocalUrl(`http://${host}`)) return false;
    return origin === undefined || isExtensionOrigin(origin) || this.isLocalUrl(origin);
  }

  private isLocalUrl(url: string): boolean {
    if (!URL.canParse(url)) return false;
    const { hostname } = new URL(url);
    return ['127.0.0.1', 'localhost', '[::1]', this.host].includes(hostname);
  }

  // --------------------------------------------------------------------------
  // WebSocket
  // --------------------------------------------------------------------------

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const pathname = getPathname(req);
    if (pathname === '/extension') {
      if (!this.allowTestOrigin && !isExtensionOrigin(req.headers.origin)) {
        rejectUpgrade(socket, 403);
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.handleExtensionSocket(ws));
    } else if (pathname === '/client') {
      this.wss.handleUpgrade(req, socket, head, (ws) => this.handleClientSocket(ws));
    } else {
      rejectUpgrade(socket, 404);
    }
  }

  private handleExtensionSocket(socket: WebSocket): void {
    let conn: ExtensionConn | undefined;
    const handshakeTimer = startHandshakeTimer(socket);
    socket.on('error', () => socket.terminate());

    socket.on('message', (data) => {
      const message = parseMessage<ExtensionToHubMessage>(data);
      if (conn) {
        if (message) this.handleExtensionMessage(conn, message);
        return;
      }
      clearTimeout(handshakeTimer);
      if (message?.type !== 'hello' || typeof message.browserId !== 'string' || !message.browserId) {
        socket.close(CLOSE_BAD_HANDSHAKE, 'Expected hello');
        return;
      }
      if (this.config.requireExtensionToken && !isValidToken(message.token, this.config.token)) {
        socket.close(CLOSE_INVALID_TOKEN, 'Invalid token');
        return;
      }
      conn = this.registerExtension(socket, message);
    });

    socket.on('close', () => {
      clearTimeout(handshakeTimer);
      if (!conn) return;
      // A reconnect may already have replaced this entry.
      if (this.extensions.get(conn.info.browserId) === conn) {
        this.extensions.delete(conn.info.browserId);
        void this.downloadStore.abortForBrowser(conn.info.browserId);
      }
      rejectPending(conn);
    });
  }

  private registerExtension(
    socket: WebSocket,
    hello: Extract<ExtensionToHubMessage, { type: 'hello' }>,
  ): ExtensionConn {
    const now = Date.now();
    const conn: ExtensionConn = {
      socket,
      info: {
        browserId: hello.browserId,
        browserName: hello.browserName,
        userAgent: hello.userAgent,
        extensionVersion: hello.extensionVersion,
        connectedAt: now,
        lastSeenAt: now,
        paused: hello.paused,
      },
      uploadToken: randomBytes(32).toString('hex'),
      pending: new Map(),
      lastActivityAt: now,
      missedPings: 0,
    };
    const previous = this.extensions.get(hello.browserId);
    this.extensions.set(hello.browserId, conn);
    if (previous) {
      rejectPending(previous);
      void this.downloadStore.abortForBrowser(hello.browserId);
      previous.socket.close(CLOSE_REPLACED, 'Replaced by a newer connection');
    }
    sendToExtension(socket, {
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: SERVER_VERSION,
      browserId: hello.browserId,
      uploadToken: conn.uploadToken,
    });
    return conn;
  }

  private handleExtensionMessage(conn: ExtensionConn, message: ExtensionToHubMessage): void {
    const { info } = conn;
    const now = Date.now();
    info.lastSeenAt = now;
    conn.missedPings = 0;

    switch (message.type) {
      case 'pong':
      case 'state_update':
        if (message.type === 'state_update') conn.lastActivityAt = now;
        info.paused = message.paused;
        info.tabCount = message.tabCount ?? info.tabCount;
        info.activeTabUrl = message.activeTabUrl ?? info.activeTabUrl;
        info.activeTabTitle = message.activeTabTitle ?? info.activeTabTitle;
        break;
      case 'response': {
        const pending = conn.pending.get(message.id);
        if (!pending) return; // Already timed out.
        conn.lastActivityAt = now;
        conn.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new BridgeError(message.error ?? 'Command failed', message.code));
        break;
      }
      case 'hello':
        break;
    }
  }

  /** Keeps MV3 service workers awake and drops connections that stopped answering. */
  private sendHeartbeats(): void {
    for (const conn of this.extensions.values()) {
      if (conn.missedPings >= MAX_MISSED_PINGS) {
        conn.socket.terminate();
        continue;
      }
      conn.missedPings += 1;
      sendToExtension(conn.socket, { type: 'ping', timestamp: Date.now() });
    }
  }

  private handleClientSocket(socket: WebSocket): void {
    const handshakeTimer = startHandshakeTimer(socket);
    socket.on('error', () => socket.terminate());

    socket.on('message', (data) => {
      const message = parseMessage<ClientToHubMessage>(data);
      const agent = this.clients.get(socket);
      if (agent) {
        void this.handleClientMessage(socket, agent, message);
        return;
      }
      clearTimeout(handshakeTimer);
      if (message?.type !== 'client_hello') {
        socket.close(CLOSE_BAD_HANDSHAKE, 'Expected client_hello');
        return;
      }
      if (!isValidToken(message.token, this.config.token)) {
        socket.close(CLOSE_INVALID_TOKEN, 'Invalid token');
        return;
      }
      const identity = this.createAgentIdentity(message.agentName, message.color);
      this.clients.set(socket, identity);
      sendToClient(socket, {
        type: 'client_welcome',
        agent: identity,
        browsers: this.getBrowsers(),
      });
    });

    socket.on('close', () => {
      clearTimeout(handshakeTimer);
      this.clients.delete(socket);
    });
  }

  private async handleClientMessage(
    socket: WebSocket,
    agent: AgentIdentity,
    message: ClientToHubMessage | undefined,
  ): Promise<void> {
    switch (message?.type) {
      case 'list_browsers':
        sendToClient(socket, {
          type: 'browsers_result',
          id: message.id,
          browsers: this.getBrowsers(),
        });
        break;
      case 'invoke':
        try {
          const result = await this.invoke({
            browserId: message.browserId,
            command: message.command,
            params: message.params,
            timeoutMs: message.timeoutMs,
            agent,
          });
          sendToClient(socket, { type: 'invoke_result', id: message.id, ok: true, result });
        } catch (error) {
          sendToClient(socket, {
            type: 'invoke_result',
            id: message.id,
            ok: false,
            error: errorMessage(error),
            code: (error as { code?: string }).code,
          });
        }
        break;
      default:
        sendToClient(socket, { type: 'error', error: 'Unrecognized message' });
    }
  }

  private createAgentIdentity(agentName?: string, color?: string): AgentIdentity {
    const index = this.agentCounter++;
    return {
      agentId: randomUUID(),
      agentName: agentName || `Agent ${index + 1}`,
      color: color || AGENT_COLORS[index % AGENT_COLORS.length],
    };
  }
}

function isExtensionOrigin(origin: string | undefined): boolean {
  return origin?.startsWith('chrome-extension://') ?? false;
}

function getPathname(req: IncomingMessage): string {
  return (req.url ?? '/').split('?', 1)[0];
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendJsonAndClose(
  res: ServerResponse,
  req: IncomingMessage,
  status: number,
  body: unknown,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    Connection: 'close',
  });
  res.end(JSON.stringify(body), () => {
    if (!req.destroyed) req.destroy();
  });
}

function countRawHeader(rawHeaders: string[], nameLower: string): number {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === nameLower) count += 1;
  }
  return count;
}

function rejectUpgrade(socket: Duplex, status: 403 | 404): void {
  socket.on('error', () => socket.destroy());
  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

function startHandshakeTimer(socket: WebSocket): NodeJS.Timeout {
  return setTimeout(
    () => socket.close(CLOSE_BAD_HANDSHAKE, 'Handshake timed out'),
    HANDSHAKE_TIMEOUT_MS,
  );
}

function parseMessage<T extends { type: string }>(data: RawData): T | undefined {
  try {
    const parsed: unknown = JSON.parse(data.toString());
    return typeof parsed === 'object' && parsed !== null ? (parsed as T) : undefined;
  } catch {
    return undefined;
  }
}

function sendToExtension(socket: WebSocket, message: HubToExtensionMessage): void {
  // Commands lost to a closing socket are rejected by its close handler.
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function sendToClient(socket: WebSocket, message: HubToClientMessage): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function rejectPending(conn: ExtensionConn): void {
  for (const { reject, timer } of conn.pending.values()) {
    clearTimeout(timer);
    reject(
      new BridgeError(
        `${conn.info.browserName} disconnected before the command finished`,
        'BROWSER_DISCONNECTED',
      ),
    );
  }
  conn.pending.clear();
}

/** Removes a hub-only path parameter so it never reaches the extension. */
function takeOptionalPath(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  delete params[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new BridgeError(`"${key}" must be a string path`);
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
