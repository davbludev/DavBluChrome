import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  AGENT_COLORS,
  EXTENSION_ID,
  MAX_DROP_FILE_BYTES,
  PROTOCOL_VERSION,
  type BridgeConfig,
  type HubToExtensionMessage,
} from '@davblu/chrome-shared';
import { getConfigPath, loadOrCreateConfig } from './auth.js';
import { HubClient } from './client.js';
import {
  finalizeDownload,
  readFilesForDrop,
  saveBase64ToFile,
  validateUploadPaths,
} from './files.js';
import { BridgeHub, type BridgeHubOptions } from './hub.js';

type CommandMessage = Extract<HubToExtensionMessage, { type: 'command' }>;
type CommandHandler = (message: CommandMessage) => unknown;

const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const CONFIG: BridgeConfig = { port: 0, token: 'test-token', requireExtensionToken: false };

let tempDir: string;
let cleanups: Array<() => Promise<void> | void>;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'davblu-bridge-'));
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function startHub(options: BridgeHubOptions = {}): Promise<{ hub: BridgeHub; port: number }> {
  const hub = new BridgeHub({ port: 0, config: CONFIG, ...options });
  const { port } = await hub.start();
  cleanups.push(() => hub.stop());
  return { hub, port };
}

function createClient(port: number, token = CONFIG.token): HubClient {
  const client = new HubClient({ port, token, agentName: 'Tester', autoSpawnServer: false });
  cleanups.push(() => client.close());
  return client;
}

/** Resolves with the HTTP status the server used to refuse the upgrade. */
function getUpgradeRejection(port: number, pathname: string, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, { origin });
    socket.on('unexpected-response', (request, response) => {
      resolve(response.statusCode ?? 0);
      request.destroy();
    });
    socket.on('open', () => {
      socket.terminate();
      reject(new Error('Connection was unexpectedly accepted'));
    });
    socket.on('error', () => undefined);
  });
}

/** Connects a fake extension; resolves once welcomed, rejects with the code if closed first. */
function connectExtension(
  port: number,
  options: { browserId?: string; token?: string; onCommand?: CommandHandler } = {},
): Promise<{ socket: WebSocket; welcome: HubToExtensionMessage }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/extension`, { origin: EXTENSION_ORIGIN });
    socket.on('error', reject);
    socket.on('close', (code) => reject(new Error(`closed:${code}`)));
    socket.on('open', () => {
      socket.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: PROTOCOL_VERSION,
          browserId: options.browserId ?? 'browser-1',
          browserName: 'Chrome',
          userAgent: 'test',
          extensionVersion: '0.1.0',
          paused: false,
          token: options.token,
        }),
      );
    });
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as HubToExtensionMessage;
      if (message.type === 'welcome') resolve({ socket, welcome: message });
      if (message.type !== 'command' || !options.onCommand) return;
      let response: object;
      try {
        response = { ok: true, result: options.onCommand(message) };
      } catch (error) {
        response = { ok: false, error: (error as Error).message, code: 'TEST_ERROR' };
      }
      socket.send(JSON.stringify({ type: 'response', id: message.id, ...response }));
    });
  });
}

function requestHealth(port: number, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/health', headers }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      })
      .on('error', reject);
  });
}

describe('config', () => {
  const originalHome = process.env.DAVBLU_CHROME_HOME;

  afterEach(() => {
    if (originalHome === undefined) delete process.env.DAVBLU_CHROME_HOME;
    else process.env.DAVBLU_CHROME_HOME = originalHome;
  });

  it('creates a random token once and reuses it', async () => {
    process.env.DAVBLU_CHROME_HOME = path.join(tempDir, 'home');
    const created = loadOrCreateConfig();
    expect(created.token).toMatch(/^[0-9a-f]{64}$/);
    expect(created.requireExtensionToken).toBe(false);
    expect(loadOrCreateConfig()).toEqual(created);
    expect(await fs.readdir(path.dirname(getConfigPath()))).toEqual(['config.json']);
  });
});

describe('HTTP', () => {
  it('delegates unknown routes and answers 404 when they are not handled', async () => {
    const { port } = await startHub({
      onHttpRequest: async (req, res) => {
        if (req.url !== '/mcp') return false;
        res.end('mcp');
        return true;
      },
    });
    expect(await (await fetch(`http://127.0.0.1:${port}/mcp`)).text()).toBe('mcp');
    expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
  });

  it('refuses web page origins and rebound hosts', async () => {
    const { port } = await startHub();
    expect(await requestHealth(port)).toBe(200);
    expect(await requestHealth(port, { Origin: EXTENSION_ORIGIN })).toBe(200);
    expect(await requestHealth(port, { Origin: 'https://evil.com' })).toBe(403);
    expect(await requestHealth(port, { Host: `evil.com:${port}` })).toBe(403);
  });
});

describe('WebSocket /extension', () => {
  it('rejects non-extension and missing origins with 403', async () => {
    const { port } = await startHub();
    expect(await getUpgradeRejection(port, '/extension', 'https://evil.com')).toBe(403);
    expect(await getUpgradeRejection(port, '/extension')).toBe(403);
  });

  it('rejects unknown paths with 404', async () => {
    const { port } = await startHub();
    expect(await getUpgradeRejection(port, '/other', EXTENSION_ORIGIN)).toBe(404);
  });

  it('completes the handshake and lists the browser until it disconnects', async () => {
    const { hub, port } = await startHub();
    const { socket, welcome } = await connectExtension(port);
    expect(welcome).toEqual({
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: '0.1.0',
      browserId: 'browser-1',
    });
    expect(hub.getBrowsers()).toMatchObject([{ browserId: 'browser-1', browserName: 'Chrome' }]);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    expect(health).toMatchObject({
      status: 'ok',
      version: '0.1.0',
      port,
      activeClients: 0,
      browsers: [{ browserId: 'browser-1' }],
    });

    socket.close();
    await expect.poll(() => hub.getBrowsers()).toEqual([]);
  });

  it('enforces the token when requireExtensionToken is set', async () => {
    const { port } = await startHub({ config: { ...CONFIG, requireExtensionToken: true } });
    await expect(connectExtension(port, { token: 'wrong' })).rejects.toThrow('closed:4001');
    await expect(connectExtension(port, { token: CONFIG.token })).resolves.toBeDefined();
  });

  it('keeps the newer connection when a browser reconnects', async () => {
    const { hub, port } = await startHub();
    const first = await connectExtension(port);
    const firstClosed = new Promise<number>((resolve) => first.socket.on('close', resolve));
    await connectExtension(port, { onCommand: () => 'second' });
    expect(await firstClosed).toBe(4000);
    expect(hub.getBrowsers()).toHaveLength(1);
    expect(await hub.invoke({ command: 'list_tabs', params: {} })).toBe('second');
  });
});

describe('invoke', () => {
  it('explains how to connect a browser when there is none', async () => {
    const { hub } = await startHub();
    await expect(hub.invoke({ command: 'list_tabs', params: {} })).rejects.toThrow(
      /Load the DavBluChrome extension/,
    );
  });

  it('defaults to the most recently active browser', async () => {
    const { hub, port } = await startHub();
    const a = await connectExtension(port, { browserId: 'a', onCommand: () => 'a' });
    await connectExtension(port, { browserId: 'b', onCommand: () => 'b' });
    const connectedAt = Date.now();
    await expect.poll(() => Date.now()).toBeGreaterThan(connectedAt);

    a.socket.send(JSON.stringify({ type: 'state_update', paused: false, tabCount: 7 }));
    await expect.poll(() => hub.getBrowsers().find((b) => b.browserId === 'a')?.tabCount).toBe(7);
    expect(await hub.invoke({ command: 'list_tabs', params: {} })).toBe('a');
    expect(await hub.invoke({ browserId: 'b', command: 'list_tabs', params: {} })).toBe('b');
    expect(() => hub.resolveBrowser('missing')).toThrow(/a \(Chrome\), b \(Chrome\)/);
  });

  it('rejects on timeout and when the browser disconnects', async () => {
    const { hub, port } = await startHub();
    const { socket } = await connectExtension(port);
    await expect(
      hub.invoke({ command: 'list_tabs', params: {}, timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    const pending = hub.invoke({ command: 'list_tabs', params: {} });
    socket.terminate();
    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_DISCONNECTED' });
  });

  it('validates upload paths and attaches file contents for drops', async () => {
    const { hub, port } = await startHub();
    const received: CommandMessage[] = [];
    await connectExtension(port, { onCommand: (message) => void received.push(message) });
    const filePath = path.join(tempDir, 'note.txt');
    await fs.writeFile(filePath, 'hi');

    await expect(
      hub.invoke({ command: 'upload_file', params: { paths: [path.join(tempDir, 'nope')] } }),
    ).rejects.toThrow(/not found/);
    expect(received).toHaveLength(0);

    await hub.invoke({ command: 'upload_file', params: { paths: [filePath] } });
    await hub.invoke({ command: 'upload_file', params: { paths: [filePath], mode: 'drop' } });
    expect(received[0].params).toEqual({ paths: [filePath] });
    expect(received[1].params.dropFiles).toEqual([
      { name: 'note.txt', mimeType: 'text/plain', base64: Buffer.from('hi').toString('base64') },
    ]);
  });

  it('saves downloads and captures locally without forwarding local paths', async () => {
    const { hub, port } = await startHub();
    const browserFile = path.join(tempDir, 'browser.bin');
    await fs.writeFile(browserFile, 'download');
    const received: CommandMessage[] = [];
    await connectExtension(port, {
      onCommand: (message) => {
        received.push(message);
        return message.command === 'download_file'
          ? { id: 1, filename: browserFile, state: 'complete' }
          : { dataBase64: Buffer.from(message.command).toString('base64') };
      },
    });

    const destPath = path.join(tempDir, 'out', 'saved.bin');
    const download = await hub.invoke({
      command: 'download_file',
      params: { url: 'https://example.com/f', destPath, move: true },
    });
    expect(download).toMatchObject({ id: 1, savedPath: destPath });
    expect(await fs.readFile(destPath, 'utf8')).toBe('download');
    expect(received[0].params).toEqual({ url: 'https://example.com/f' });

    for (const command of ['screenshot', 'print_pdf'] as const) {
      const savePath = path.join(tempDir, 'captures', command);
      const result = await hub.invoke({ command, params: { tabId: 1, savePath } });
      expect(result).toMatchObject({ savedPath: savePath });
      expect(await fs.readFile(savePath, 'utf8')).toBe(command);
      expect(received.at(-1)?.params).toEqual({ tabId: 1 });
    }
  });

  it('reports an interrupted download instead of saving it', async () => {
    const { hub, port } = await startHub();
    await connectExtension(port, {
      onCommand: () => ({ filename: 'x', state: 'interrupted', error: 'NETWORK_FAILED' }),
    });
    await expect(
      hub.invoke({ command: 'download_file', params: { destPath: path.join(tempDir, 'x') } }),
    ).rejects.toThrow(/interrupted, NETWORK_FAILED/);
  });
});

describe('WebSocket /client', () => {
  it('rejects an invalid token', async () => {
    const { port } = await startHub();
    await expect(createClient(port, 'wrong').connect()).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('routes invoke to the extension with the agent identity', async () => {
    const { port } = await startHub();
    await connectExtension(port, {
      onCommand: ({ command, params, agent }) => {
        if (command === 'click') throw new Error('no such element');
        return { command, params, agentName: agent.agentName };
      },
    });
    const client = createClient(port);
    await client.connect();
    expect(client.agent).toMatchObject({ agentName: 'Tester', color: AGENT_COLORS[0] });
    expect(await client.listBrowsers()).toMatchObject([{ browserId: 'browser-1' }]);
    expect(await client.invoke('browser-1', 'navigate', { url: 'https://example.com' })).toEqual({
      command: 'navigate',
      params: { url: 'https://example.com' },
      agentName: 'Tester',
    });
    await expect(client.invoke(undefined, 'click')).rejects.toMatchObject({
      message: 'no such element',
      code: 'TEST_ERROR',
    });
  });

  it('reconnects after the server restarts', async () => {
    const { hub, port } = await startHub();
    const client = createClient(port);
    expect(await client.listBrowsers()).toEqual([]);
    await hub.stop();
    await expect(client.listBrowsers()).rejects.toMatchObject({ code: 'SERVER_NOT_RUNNING' });
    await startHub({ port });
    expect(await client.listBrowsers()).toEqual([]);
  });
});

describe('files', () => {
  it('validates upload paths', async () => {
    const filePath = path.join(tempDir, 'a.txt');
    await fs.writeFile(filePath, 'a');
    const relative = path.join(tempDir, 'sub', '..', 'a.txt');
    expect(await validateUploadPaths([relative])).toEqual([filePath]);
    await expect(validateUploadPaths([])).rejects.toThrow(/non-empty/);
    await expect(validateUploadPaths([tempDir])).rejects.toThrow(/not a file/);
    await expect(validateUploadPaths([path.join(tempDir, 'b')])).rejects.toThrow(/not found/);
  });

  it('reads files for drop with inferred MIME types and a size limit', async () => {
    const image = path.join(tempDir, 'photo.PNG');
    const unknown = path.join(tempDir, 'data.xyz');
    const huge = path.join(tempDir, 'huge.zip');
    await fs.writeFile(image, Buffer.from([0, 255]));
    await fs.writeFile(unknown, '');
    await fs.writeFile(huge, '');
    await fs.truncate(huge, MAX_DROP_FILE_BYTES + 1);

    expect(await readFilesForDrop([image, unknown])).toEqual([
      { name: 'photo.PNG', mimeType: 'image/png', base64: 'AP8=' },
      { name: 'data.xyz', mimeType: 'application/octet-stream', base64: '' },
    ]);
    await expect(readFilesForDrop([huge])).rejects.toThrow(/too large/);
  });

  it('copies or moves a finished download', async () => {
    const source = path.join(tempDir, 'source.txt');
    await fs.writeFile(source, 'content');

    const copied = path.join(tempDir, 'new', 'copy.txt');
    expect(await finalizeDownload(source, copied)).toBe(copied);
    expect(await fs.readFile(copied, 'utf8')).toBe('content');
    expect(await fs.readFile(source, 'utf8')).toBe('content');

    const moved = path.join(tempDir, 'new', 'moved.txt');
    expect(await finalizeDownload(source, moved, true)).toBe(moved);
    expect(await fs.readFile(moved, 'utf8')).toBe('content');
    await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the file when source and destination are the same', async () => {
    const source = path.join(tempDir, 'same.txt');
    await fs.writeFile(source, 'content');
    expect(await finalizeDownload(source, source, true)).toBe(source);
    expect(await fs.readFile(source, 'utf8')).toBe('content');
  });

  it('waits for Chrome to rename the partial file', async () => {
    const finalPath = path.join(tempDir, 'late.txt');
    const partial = `${finalPath}.crdownload`;
    await fs.writeFile(finalPath, '');
    await fs.writeFile(partial, 'content');
    const renamed = new Promise<void>((resolve, reject) => {
      setTimeout(() => void fs.rename(partial, finalPath).then(resolve, reject), 300);
    });
    const dest = path.join(tempDir, 'dest.txt');
    await finalizeDownload(finalPath, dest);
    await renamed;
    expect(await fs.readFile(dest, 'utf8')).toBe('content');
  });

  it('fails with a clear error when the download never appears', async () => {
    await expect(
      finalizeDownload(path.join(tempDir, 'ghost'), path.join(tempDir, 'dest')),
    ).rejects.toThrow(/not found/);
  });

  it('decodes base64 into a new directory', async () => {
    const target = path.join(tempDir, 'deep', 'file.bin');
    expect(await saveBase64ToFile('AP8=', target)).toBe(target);
    expect(await fs.readFile(target)).toEqual(Buffer.from([0, 255]));
  });
});
