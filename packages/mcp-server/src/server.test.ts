import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HubClient, loadOrCreateConfig } from '@davblu/chrome-bridge';
import {
  EXTENSION_ID,
  PROTOCOL_VERSION,
  type AgentIdentity,
  type HubToExtensionMessage,
} from '@davblu/chrome-shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createClientDispatcher, type BrowserDispatcher } from './dispatcher.js';
import { createDavBluMcpServer, startUnifiedServer, type UnifiedServer } from './server.js';

type CommandMessage = Extract<HubToExtensionMessage, { type: 'command' }>;

const TOOL_NAMES = [
  'list_browsers', 'list_tabs', 'manage_tab', 'navigate', 'wait_for',
  'snapshot', 'screenshot', 'get_page_content', 'list_frames', 'print_pdf',
  'click', 'hover', 'type_text', 'press_key', 'scroll', 'drag_and_drop', 'form_control', 'handle_dialog',
  'upload_file', 'download_file', 'downloads',
  'evaluate_js', 'console_logs', 'network_requests', 'cookies', 'web_storage', 'emulate', 'clipboard',
];

const IMAGE_BASE64 = Buffer.from('fake image').toString('base64');
const PDF_BASE64 = Buffer.from('%PDF-fake').toString('base64');

const EXTENSION_RESULTS: Record<string, unknown> = {
  snapshot: {
    tabId: 7,
    url: 'https://example.com/',
    title: 'Example',
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0 },
    totalRefs: 1,
    treeText: '- button "Save" [@e1]',
  },
  screenshot: { tabId: 7, format: 'jpeg', mimeType: 'image/jpeg', dataBase64: IMAGE_BASE64, width: 800, height: 600 },
  print_pdf: { tabId: 7, dataBase64: PDF_BASE64 },
  click: { ok: true },
  upload_file: { uploaded: 1 },
  download_file: { id: -1, url: 'https://example.com/report.pdf', filename: 'report.pdf', state: 'complete' },
  console_logs: [{ id: 1, timestamp: 1, level: 'error', text: 'boom' }],
  clipboard: { text: 'copied' },
};

let tempDir: string;
let cleanups: Array<() => Promise<unknown> | void>;
let commands: CommandMessage[];

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'davblu-mcp-'));
  // Keeps the tests away from the real ~/.davblu-chrome config.
  vi.stubEnv('DAVBLU_CHROME_HOME', path.join(tempDir, 'home'));
  cleanups = [];
  commands = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  vi.unstubAllEnvs();
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function startServer(): Promise<UnifiedServer> {
  const server = await startUnifiedServer({ port: 0 });
  cleanups.push(() => server.stop());
  return server;
}

/** Fake extension that records commands and answers from EXTENSION_RESULTS. */
async function connectExtension(port: number): Promise<void> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
    origin: `chrome-extension://${EXTENSION_ID}`,
  });
  cleanups.push(() => socket.terminate());
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('open', () =>
      socket.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: PROTOCOL_VERSION,
          browserId: 'browser-1',
          browserName: 'Brave',
          userAgent: 'test',
          extensionVersion: '0.1.1',
          paused: false,
        }),
      ),
    );
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as HubToExtensionMessage;
      if (message.type === 'welcome') resolve();
      if (message.type !== 'command') return;
      commands.push(message);
      const result = EXTENSION_RESULTS[message.command];
      const response = result
        ? { ok: true, result }
        : { ok: false, error: `No element matches for ${message.command}` };
      socket.send(JSON.stringify({ type: 'response', id: message.id, ...response }));
    });
  });
}

async function connectHttpClient(
  port: number,
  name = 'test-agent',
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
  await client.connect(transport);
  cleanups.push(() => client.close());
  return { client, transport };
}

async function connectInMemory(dispatcher: BrowserDispatcher): Promise<Client> {
  const server = createDavBluMcpServer(dispatcher);
  const client = new Client({ name: 'memory', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanups.push(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function textOf(result: CallToolResult): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

describe('tool registration', () => {
  it('registers all 28 tools with descriptions and object schemas', async () => {
    const client = await connectInMemory({ listBrowsers: async () => [], invoke: async () => ({}) });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(tools).toHaveLength(28);
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
  });

  it('returns isError for failures and invalid arguments without dispatching', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('browser exploded'));
    const client = await connectInMemory({ listBrowsers: async () => [], invoke });

    const failed = await call(client, 'list_tabs');
    expect(failed).toMatchObject({ isError: true, content: [{ type: 'text', text: 'browser exploded' }] });
    invoke.mockClear();

    const invalid: Array<[string, Record<string, unknown>]> = [
      ['click', {}],
      ['click', { x: 1 }],
      ['navigate', {}],
      ['manage_tab', { action: 'close' }],
      ['manage_tab', { action: 'nope' }],
      ['wait_for', {}],
      ['cookies', { action: 'set', name: 'a' }],
      ['drag_and_drop', { source: { ref: '@e1' }, target: {} }],
      ['form_control', { action: 'fill_form' }],
      ['download_file', { x: 10 }],
      ['download_file', { y: 20 }],
      ['download_file', { url: 'https://example.com/a.zip', ref: '@e1' }],
      ['download_file', { url: 'https://example.com/a.zip', selector: 'a.dl' }],
      ['download_file', { url: 'https://example.com/a.zip', text: 'Download' }],
      ['download_file', { url: 'https://example.com/a.zip', x: 10, y: 20 }],
      ['download_file', { url: 'https://example.com/a.zip', move: true }],
    ];
    for (const [name, args] of invalid) {
      expect((await call(client, name, args)).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('separates browserId, opens tabs in the background and outlasts slow commands', async () => {
    const invoke = vi.fn().mockResolvedValue({});
    const client = await connectInMemory({ listBrowsers: async () => [], invoke });

    await call(client, 'manage_tab', { browserId: 'b', action: 'open', url: 'https://example.com' });
    expect(invoke).toHaveBeenLastCalledWith(
      'manage_tab',
      { action: 'open', url: 'https://example.com', active: false },
      { browserId: 'b', timeoutMs: undefined },
    );

    await call(client, 'type_text', { text: 'x'.repeat(1000), delayMs: 100 });
    expect(invoke.mock.lastCall?.[2].timeoutMs).toBeGreaterThan(100_000);
  });

  it('forwards download_file click targets and applies the 60s default timeout', async () => {
    const invoke = vi.fn().mockResolvedValue({ state: 'complete' });
    const client = await connectInMemory({ listBrowsers: async () => [], invoke });

    await call(client, 'download_file', {
      browserId: 'b',
      tabId: 7,
      ref: '@e4',
      frameId: 'f1',
      focusTab: true,
    });
    expect(invoke).toHaveBeenLastCalledWith(
      'download_file',
      { tabId: 7, ref: '@e4', frameId: 'f1', focusTab: true },
      { browserId: 'b', timeoutMs: 65_000 },
    );

    await call(client, 'download_file', { tabId: 7, selector: 'a.dl', timeoutMs: 120_000 });
    expect(invoke).toHaveBeenLastCalledWith(
      'download_file',
      { tabId: 7, selector: 'a.dl', timeoutMs: 120_000 },
      { browserId: undefined, timeoutMs: 125_000 },
    );

    await call(client, 'download_file', { tabId: 7, x: 12, y: 34 });
    expect(invoke).toHaveBeenLastCalledWith(
      'download_file',
      { tabId: 7, x: 12, y: 34 },
      { browserId: undefined, timeoutMs: 65_000 },
    );
  });
});

describe('unified server', () => {
  it('runs tools end to end over Streamable HTTP', async () => {
    const { port } = await startServer();
    await connectExtension(port);
    const { client } = await connectHttpClient(port);

    expect(JSON.parse(textOf(await call(client, 'list_browsers')))).toMatchObject([
      { browserId: 'browser-1', browserName: 'Brave' },
    ]);

    const snapshot = textOf(await call(client, 'snapshot', { tabId: 7 }));
    expect(snapshot).toContain('- button "Save" [@e1]');
    expect(snapshot).toContain('"url":"https://example.com/"');

    expect(textOf(await call(client, 'click', { tabId: 7, ref: '@e1' }))).toContain('"ok": true');
    expect(commands.at(-1)).toMatchObject({
      command: 'click',
      params: { tabId: 7, ref: '@e1' },
      agent: { agentName: 'test-agent' },
    });

    expect(textOf(await call(client, 'console_logs', { level: 'error' }))).toContain('boom');
    expect(textOf(await call(client, 'clipboard', { action: 'read' }))).toContain('copied');

    const failed = await call(client, 'hover', { text: 'Missing' });
    expect(failed).toMatchObject({ isError: true });
    expect(textOf(failed)).toBe('No element matches for hover');
  });

  it('returns screenshots as an image block plus metadata and saves them', async () => {
    const { port } = await startServer();
    await connectExtension(port);
    const { client } = await connectHttpClient(port);
    const savePath = path.join(tempDir, 'out', 'shot.jpg');

    const { content } = await call(client, 'screenshot', { savePath });
    expect(content[0]).toEqual({ type: 'image', data: IMAGE_BASE64, mimeType: 'image/jpeg' });
    const metadata = JSON.parse((content[1] as { text: string }).text);
    expect(metadata).toEqual({
      tabId: 7,
      format: 'jpeg',
      mimeType: 'image/jpeg',
      width: 800,
      height: 600,
      savedPath: savePath,
    });
    expect(await fs.readFile(savePath, 'utf8')).toBe('fake image');
  });

  it('saves PDFs without returning their data', async () => {
    const { port } = await startServer();
    await connectExtension(port);
    const { client } = await connectHttpClient(port);
    const savePath = path.join(tempDir, 'page.pdf');

    expect(textOf(await call(client, 'print_pdf', { savePath }))).not.toContain(PDF_BASE64);
    expect(await fs.readFile(savePath, 'utf8')).toBe('%PDF-fake');
  });

  it('uploads existing files and rejects missing or relative paths', async () => {
    const { port } = await startServer();
    await connectExtension(port);
    const { client } = await connectHttpClient(port);
    const file = path.join(tempDir, 'hello.txt');
    await fs.writeFile(file, 'hello');

    expect((await call(client, 'upload_file', { paths: [file], ref: '@e1' })).isError).toBeFalsy();
    expect(commands.at(-1)).toMatchObject({ command: 'upload_file', params: { paths: [file], ref: '@e1' } });

    await call(client, 'upload_file', { paths: [file], ref: '@e1', mode: 'drop' });
    expect(commands.at(-1)?.params.dropFiles).toEqual([
      { name: 'hello.txt', mimeType: 'text/plain', base64: Buffer.from('hello').toString('base64') },
    ]);

    const sent = commands.length;
    const missing = await call(client, 'upload_file', { paths: [path.join(tempDir, 'nope')], ref: '@e1' });
    expect(textOf(missing)).toContain('not found');
    const relative = await call(client, 'upload_file', { paths: ['hello.txt'], ref: '@e1' });
    expect(textOf(relative)).toContain('must be absolute');
    expect(commands).toHaveLength(sent);
  });

  it('dispatches download_file with click targets end to end over Streamable HTTP', async () => {
    const { port } = await startServer();
    await connectExtension(port);
    const { client } = await connectHttpClient(port);

    const byRef = await call(client, 'download_file', {
      tabId: 7,
      ref: '@e1',
      frameId: 'frame-2',
      focusTab: false,
    });
    expect(byRef.isError).toBeFalsy();
    expect(commands.at(-1)).toMatchObject({
      command: 'download_file',
      params: { tabId: 7, ref: '@e1', frameId: 'frame-2', focusTab: false },
    });

    const byCoords = await call(client, 'download_file', { tabId: 7, x: 42, y: 84 });
    expect(byCoords.isError).toBeFalsy();
    expect(commands.at(-1)).toMatchObject({
      command: 'download_file',
      params: { tabId: 7, x: 42, y: 84 },
    });
  });

  it('gives concurrent sessions distinct identities and releases them on close', async () => {
    const { port } = await startServer();
    await connectExtension(port);
    const agentOf = async (client: Client): Promise<AgentIdentity> => {
      await call(client, 'click', { ref: '@e1' });
      return commands.at(-1)!.agent;
    };

    const first = await connectHttpClient(port, 'claude');
    const second = await connectHttpClient(port, 'claude');
    const a = await agentOf(first.client);
    const b = await agentOf(second.client);
    expect([a.agentName, b.agentName]).toEqual(['claude', 'claude #2']);
    expect(a.color).not.toBe(b.color);
    expect(a.agentId).not.toBe(b.agentId);

    await first.transport.terminateSession();
    await expect(
      fetch(`http://127.0.0.1:${port}/mcp`, {
        headers: { 'mcp-session-id': first.transport.sessionId ?? 'closed', accept: 'text/event-stream' },
      }).then((response) => response.status),
    ).resolves.toBe(404);

    const third = await agentOf((await connectHttpClient(port, 'claude')).client);
    expect(third).toMatchObject({ agentName: 'claude', color: a.color });
    expect((await agentOf(second.client)).agentId).toBe(b.agentId);
  });

  it('handles protocol errors, CORS and foreign origins', async () => {
    const { port } = await startServer();
    const url = `http://127.0.0.1:${port}/mcp`;
    const post = (body: string, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(url, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      });
    const listTools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    expect((await post('{nope')).status).toBe(400);
    expect((await post(listTools)).status).toBe(400);
    expect((await post(listTools, { 'mcp-session-id': 'unknown' })).status).toBe(404);
    expect((await fetch(url)).status).toBe(400);
    expect((await fetch(url, { method: 'PUT' })).status).toBe(405);
    expect((await post('x'.repeat(17 * 1024 * 1024))).status).toBe(413);

    const preflight = (origin: string): Promise<http.IncomingMessage> =>
      new Promise((resolve, reject) => {
        http
          .request(url, { method: 'OPTIONS', headers: { origin } }, (response) => {
            response.resume();
            resolve(response);
          })
          .on('error', reject)
          .end();
      });
    const local = await preflight('http://localhost:6274');
    expect(local.statusCode).toBe(204);
    expect(local.headers['access-control-allow-origin']).toBe('http://localhost:6274');
    const foreign = await preflight('https://evil.example');
    expect(foreign.statusCode).toBe(403);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('client dispatcher', () => {
  it('runs the same tools through a HubClient, as the stdio server does', async () => {
    const { port } = await startServer();
    await connectExtension(port);
    const hubClient = new HubClient({
      port,
      token: loadOrCreateConfig().token,
      agentName: 'Stdio agent',
      autoSpawnServer: false,
    });
    await hubClient.connect();
    cleanups.push(() => hubClient.close());
    const client = await connectInMemory(createClientDispatcher(hubClient));

    expect(textOf(await call(client, 'list_browsers'))).toContain('browser-1');
    expect((await call(client, 'screenshot')).content[0]).toMatchObject({ type: 'image', data: IMAGE_BASE64 });
    expect(commands.at(-1)?.agent.agentName).toBe('Stdio agent');
    expect(await call(client, 'hover', { ref: '@e9' })).toMatchObject({ isError: true });
  });
});
