/**
 * Native Messaging host launched by Chrome/Brave/Edge.
 *
 * stdout carries length-prefixed protocol frames only. Anything else written there
 * corrupts the stream, so diagnostics go to stderr and `native-host.log`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HOST } from '@davblu/chrome-shared';
import { getConfigDir, loadOrCreateConfig } from './auth.js';
import { fetchHealth, startDetachedServer } from './client.js';

const HEADER_BYTES = 4;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
/** How long to wait for a request before announcing the server unprompted. */
const STARTUP_ANNOUNCE_DELAY_MS = 250;

interface ServerReply {
  ok: true;
  port: number;
  wsUrl: string;
  mcpUrl: string;
  token: string;
  started: boolean;
}

const logPath = path.join(getConfigDir(), 'native-host.log');
const inFlight = new Set<Promise<void>>();
let ensuring: Promise<ServerReply> | undefined;
let receivedMessage = false;

function log(message: string): void {
  const line = `${new Date().toISOString()} [${process.pid}] ${message}\n`;
  process.stderr.write(line);
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, line);
  } catch {
    // Logging must never break the host.
  }
}

function rotateLog(): void {
  try {
    if (fs.statSync(logPath).size > MAX_LOG_BYTES) fs.renameSync(logPath, `${logPath}.old`);
  } catch {
    // No log yet.
  }
}

function send(message: unknown): Promise<void> {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(payload.length);
  return new Promise((resolve, reject) => {
    process.stdout.write(Buffer.concat([header, payload]), (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function getServerScriptPath(): string {
  return (
    process.env.DAVBLU_CHROME_SERVER_SCRIPT ||
    fileURLToPath(new URL('../../mcp-server/dist/cli.js', import.meta.url))
  );
}

async function startServerIfNeeded(): Promise<ServerReply> {
  const { port, token } = loadOrCreateConfig();
  const started = !(await fetchHealth(port));
  if (started) {
    const scriptPath = getServerScriptPath();
    log(`Starting server on port ${port}: ${scriptPath}`);
    await startDetachedServer(port, scriptPath);
  }
  return {
    ok: true,
    port,
    wsUrl: `ws://${DEFAULT_HOST}:${port}/extension`,
    mcpUrl: `http://${DEFAULT_HOST}:${port}/mcp`,
    token,
    started,
  };
}

/** Concurrent callers share one attempt, so this process never spawns two servers at once. */
function ensureServer(): Promise<ServerReply> {
  ensuring ??= startServerIfNeeded().finally(() => {
    ensuring = undefined;
  });
  return ensuring;
}

async function createReply(message: unknown): Promise<unknown> {
  const type = (message as { type?: unknown } | null)?.type;
  switch (type) {
    case 'ensure_server':
      return ensureServer();
    case 'ping':
      return { ok: true, pong: true };
    case 'status': {
      const { port } = loadOrCreateConfig();
      const health = await fetchHealth(port);
      return { ok: true, port, running: health !== undefined, health: health ?? null };
    }
    default:
      throw new Error(`Unknown message type: ${String(type)}`);
  }
}

async function handlePayload(payload: Buffer): Promise<void> {
  let reply: unknown;
  try {
    reply = await createReply(JSON.parse(payload.toString('utf8')));
  } catch (error) {
    reply = toErrorReply('Request failed', error);
  }
  await send(reply);
}

/**
 * Warms up the server as soon as the browser launches us. The result is announced
 * only if no request arrived, because `chrome.runtime.sendNativeMessage` takes the
 * first frame it sees as the answer to whatever it asked.
 */
async function warmUp(): Promise<void> {
  let reply: unknown;
  try {
    [reply] = await Promise.all([ensureServer(), delay(STARTUP_ANNOUNCE_DELAY_MS)]);
  } catch (error) {
    reply = toErrorReply('Startup failed', error);
  }
  if (!receivedMessage) await send(reply);
}

function toErrorReply(context: string, error: unknown): { ok: false; error: string } {
  const text = error instanceof Error ? error.message : String(error);
  log(`${context}: ${text}`);
  return { ok: false, error: text };
}

function readMessages(): void {
  let buffer: Buffer = Buffer.alloc(0);

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= HEADER_BYTES) {
      const length = buffer.readUInt32LE(0);
      if (length > MAX_MESSAGE_BYTES) {
        log(`Invalid frame length ${length}; exiting`);
        process.exit(1);
      }
      const end = HEADER_BYTES + length;
      if (buffer.length < end) return;
      const payload = buffer.subarray(HEADER_BYTES, end);
      buffer = buffer.subarray(end);
      receivedMessage = true;

      const task = handlePayload(payload)
        .catch((error: unknown) => log(`Could not reply: ${String(error)}`))
        .finally(() => inFlight.delete(task));
      inFlight.add(task);
    }
  });

  const exitWhenIdle = (): void => {
    void Promise.all(inFlight).then(() => process.exit(0));
  };
  process.stdin.on('end', exitWhenIdle);
  process.stdin.on('error', exitWhenIdle);
}

// The browser closed its end of the pipe; there is nobody left to talk to.
process.stdout.on('error', () => process.exit(0));
process.on('uncaughtException', (error) => {
  log(`Fatal: ${error.stack ?? error.message}`);
  process.exit(1);
});

rotateLog();
readMessages();
warmUp().catch((error: unknown) => log(`Could not announce server: ${String(error)}`));
