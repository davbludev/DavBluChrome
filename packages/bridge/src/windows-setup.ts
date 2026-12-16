import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXTENSION_ID, NATIVE_HOST_NAME } from '@davblu/chrome-shared';
import { getConfigDir, loadOrCreateConfig } from './auth.js';
import { fetchHealth } from './client.js';

const NATIVE_HOST_KEYS = {
  chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  brave: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
} as const;

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE_NAME = 'DavBluChromeServer';

export interface NativeHostInstallOptions {
  nativeHostScriptPath: string;
  serverScriptPath: string;
}

export interface NativeHostInstallResult {
  cmdPath: string;
  manifestPath: string;
  registryKeys: string[];
}

export interface SetupStatus {
  /** `false` on non-Windows platforms, where every registry check reports `false`. */
  supported: boolean;
  nativeHost: { chrome: boolean; brave: boolean; edge: boolean };
  manifestPath: string;
  manifestExists: boolean;
  autostart: boolean;
  port: number;
  serverReachable: boolean;
}

/** Registers the Native Messaging host for Chrome, Brave and Edge (current user only). */
export function installNativeHost(options: NativeHostInstallOptions): NativeHostInstallResult {
  assertWindows();
  const nativeHostScript = resolveScript(options.nativeHostScriptPath);
  const serverScript = resolveScript(options.serverScriptPath);
  const { cmdPath, manifestPath } = getNativeHostPaths();

  fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
  fs.writeFileSync(cmdPath, buildNativeHostCmd(nativeHostScript, serverScript));
  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'DavBluChrome local MCP & browser bridge host',
    path: cmdPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const registryKeys = Object.values(NATIVE_HOST_KEYS);
  for (const key of registryKeys) {
    runReg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f']);
  }
  return { cmdPath, manifestPath, registryKeys };
}

export function uninstallNativeHost(): void {
  assertWindows();
  for (const key of Object.values(NATIVE_HOST_KEYS)) {
    if (registryEntryExists([key])) runReg(['delete', key, '/f']);
  }
  const { cmdPath, manifestPath } = getNativeHostPaths();
  fs.rmSync(cmdPath, { force: true });
  fs.rmSync(manifestPath, { force: true });
}

/** Starts the server hidden at every logon. Returns the launcher script's path. */
export function installAutostart(serverScriptPath: string): string {
  assertWindows();
  const serverScript = resolveScript(serverScriptPath);
  const vbsPath = getAutostartVbsPath();
  fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
  // Without a UTF-16 BOM, Windows Script Host assumes the ANSI code page.
  fs.writeFileSync(vbsPath, `﻿${buildAutostartVbs(serverScript)}`, 'utf16le');

  const command = `wscript.exe "${vbsPath}"`;
  runReg(['add', RUN_KEY, '/v', RUN_VALUE_NAME, '/t', 'REG_SZ', '/d', command, '/f']);
  return vbsPath;
}

export function uninstallAutostart(): void {
  assertWindows();
  if (registryEntryExists([RUN_KEY, '/v', RUN_VALUE_NAME])) {
    runReg(['delete', RUN_KEY, '/v', RUN_VALUE_NAME, '/f']);
  }
  fs.rmSync(getAutostartVbsPath(), { force: true });
}

export async function getSetupStatus(): Promise<SetupStatus> {
  const supported = process.platform === 'win32';
  const exists = (...queryArgs: string[]): boolean => supported && registryEntryExists(queryArgs);
  const { manifestPath } = getNativeHostPaths();
  const { port } = loadOrCreateConfig();
  return {
    supported,
    nativeHost: {
      chrome: exists(NATIVE_HOST_KEYS.chrome),
      brave: exists(NATIVE_HOST_KEYS.brave),
      edge: exists(NATIVE_HOST_KEYS.edge),
    },
    manifestPath,
    manifestExists: fs.existsSync(manifestPath),
    autostart: exists(RUN_KEY, '/v', RUN_VALUE_NAME),
    port,
    serverReachable: (await fetchHealth(port)) !== undefined,
  };
}

function getNativeHostPaths(): { cmdPath: string; manifestPath: string } {
  const dir = path.join(getConfigDir(), 'native-host');
  return {
    cmdPath: path.join(dir, 'davblu-chrome-native-host.cmd'),
    manifestPath: path.join(dir, `${NATIVE_HOST_NAME}.json`),
  };
}

function getAutostartVbsPath(): string {
  return path.join(getConfigDir(), 'autostart-server.vbs');
}

function buildNativeHostCmd(nativeHostScript: string, serverScript: string): string {
  // Batch files expand %...% even inside quotes.
  const escape = (value: string): string => value.replaceAll('%', '%%');
  const body = [
    `set "DAVBLU_CHROME_SERVER_SCRIPT=${escape(serverScript)}"`,
    `"${escape(process.execPath)}" "${escape(nativeHostScript)}"`,
  ];
  // cmd.exe decodes batch files with the console code page, which is rarely UTF-8.
  const needsUtf8 = /[^\x00-\x7F]/.test(body.join(''));
  const lines = ['@echo off', ...(needsUtf8 ? ['chcp 65001 >nul'] : []), ...body];
  return `${lines.join('\r\n')}\r\n`;
}

function buildAutostartVbs(serverScript: string): string {
  const command = `"${process.execPath}" "${serverScript}" serve`;
  // 0 = hidden window, False = do not wait for exit.
  return `CreateObject("WScript.Shell").Run "${command.replaceAll('"', '""')}", 0, False\r\n`;
}

function resolveScript(scriptPath: string): string {
  const resolved = path.resolve(scriptPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Script not found: ${resolved}. Build the project first.`);
  }
  return resolved;
}

function runReg(args: string[]): void {
  execFileSync('reg.exe', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
}

function registryEntryExists(queryArgs: string[]): boolean {
  try {
    runReg(['query', ...queryArgs]);
    return true;
  } catch {
    return false;
  }
}

function assertWindows(): void {
  if (process.platform !== 'win32') {
    throw new Error(`This setup step only works on Windows (current platform: ${process.platform}).`);
  }
}
