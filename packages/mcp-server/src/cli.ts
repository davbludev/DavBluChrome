#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  fetchHealth,
  getSetupStatus,
  installAutostart,
  installNativeHost,
  loadOrCreateConfig,
  uninstallAutostart,
  uninstallNativeHost,
} from '@davblu/chrome-bridge';
import { DEFAULT_HOST } from '@davblu/chrome-shared';
import { MCP_PATH, SERVER_NAME, startStdioMcpServer, startUnifiedServer } from './server.js';

const CLI_PATH = fileURLToPath(import.meta.url);

const USAGE = `Usage: davblu-chrome [command] [options]

Commands:
  mcp (default)                  Run an MCP server over stdio
  serve | hub                    Run the unified server (MCP over HTTP + browser bridge)
  setup-native-host              Let the browser extension start the server by itself
  uninstall-native-host          Undo setup-native-host
  autostart install | uninstall  Start the server at Windows logon
  status                         Show server, browser and setup status
  print-config                   Print MCP client configuration snippets

Options:
  --port <port>        Server port (mcp, serve)
  --agent-name <name>  Name shown next to the virtual cursor (mcp)
  -h, --help           Show this help`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      'agent-name': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const port = values.port === undefined ? undefined : parsePort(values.port);

  switch (positionals.join(' ')) {
    case '':
    case 'mcp':
      // stdout belongs to the MCP protocol here; log to stderr only.
      await startStdioMcpServer({ port, agentName: values['agent-name'] });
      console.error(`[${SERVER_NAME}] MCP server ready on stdio`);
      return;
    case 'serve':
    case 'hub':
      return serve(port);
    case 'setup-native-host':
      return setupNativeHost();
    case 'uninstall-native-host':
      uninstallNativeHost();
      console.log('Native messaging host removed.');
      return;
    case 'autostart install':
      console.log(`Autostart installed: ${installAutostart(CLI_PATH)}`);
      return;
    case 'autostart uninstall':
      uninstallAutostart();
      console.log('Autostart removed.');
      return;
    case 'status':
      return printStatus();
    case 'print-config':
      return printConfig();
    default:
      throw new Error(`Unknown command: ${positionals.join(' ')}\n\n${USAGE}`);
  }
}

async function serve(requestedPort?: number): Promise<void> {
  const server = await startUnifiedServer({ port: requestedPort });
  const address = `${server.host}:${server.port}`;
  console.log(`DavBluChrome server is running
  MCP HTTP URL:     http://${address}${MCP_PATH}
  Extension WS URL: ws://${address}/extension
  Health URL:       http://${address}/health`);

  const shutdown = (): void => {
    server.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function setupNativeHost(): void {
  const { manifestPath, registryKeys } = installNativeHost({
    // Sits next to the bridge's entry point, in the monorepo as well as in node_modules.
    nativeHostScriptPath: fileURLToPath(
      new URL('./native-host.js', import.meta.resolve('@davblu/chrome-bridge')),
    ),
    serverScriptPath: CLI_PATH,
  });
  console.log(`Native messaging host installed.
  Manifest: ${manifestPath}
  Registry: ${registryKeys.join('\n            ')}
Restart the browser or reload the extension to apply.`);
}

async function printStatus(): Promise<void> {
  const status = await getSetupStatus();
  const health = await fetchHealth(status.port);
  const yesNo = (value: boolean): string => (value ? 'yes' : 'no');

  const lines = [
    health
      ? `Server:       running on port ${status.port} (version ${health.version}, up ${Math.round(health.uptimeMs / 1000)}s)`
      : `Server:       not running (port ${status.port})`,
  ];
  if (health) {
    lines.push(`Browsers:     ${health.browsers.length || 'none connected'}`);
    for (const browser of health.browsers) {
      const paused = browser.paused ? ', paused' : '';
      lines.push(
        `  - ${browser.browserName} ${browser.browserId} (extension ${browser.extensionVersion}${paused})`,
      );
    }
  }
  if (status.supported) {
    const { chrome, brave, edge } = status.nativeHost;
    lines.push(
      `Native host:  Chrome ${yesNo(chrome)}, Brave ${yesNo(brave)}, Edge ${yesNo(edge)}`,
      `  Manifest:   ${status.manifestPath}${status.manifestExists ? '' : ' (missing)'}`,
      `Autostart:    ${yesNo(status.autostart)}`,
    );
  } else {
    lines.push('Native host and autostart setup are only available on Windows.');
  }
  console.log(lines.join('\n'));
}

function printConfig(): void {
  const { port } = loadOrCreateConfig();
  const snippet = (entry: object): string =>
    JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2);

  console.log(`Streamable HTTP (the server must be running, see "serve" and "autostart install"):

${snippet({ type: 'http', url: `http://${DEFAULT_HOST}:${port}${MCP_PATH}` })}

stdio (starts the server automatically):

${snippet({ command: 'node', args: [CLI_PATH] })}`);
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${value}`);
  return port;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
