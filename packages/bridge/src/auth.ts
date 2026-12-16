import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfiguredPort, type BridgeConfig } from '@davblu/chrome-shared';

/** Directory holding local bridge state. Overridable via `DAVBLU_CHROME_HOME`. */
export function getConfigDir(): string {
  const override = process.env.DAVBLU_CHROME_HOME;
  return override ? path.resolve(override) : path.join(os.homedir(), '.davblu-chrome');
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), 'config.json');
}

/**
 * Loads the config, creating it with a fresh random token on first use.
 * A valid `DAVBLU_CHROME_PORT` overrides the stored port for this process only.
 */
export function loadOrCreateConfig(): BridgeConfig {
  const stored = readConfigFile() ?? createConfigFile();
  const envPort = getConfiguredPort();
  const envPortIsValid = process.env.DAVBLU_CHROME_PORT?.trim() === String(envPort);
  return envPortIsValid ? { ...stored, port: envPort } : stored;
}

export function saveConfig(config: BridgeConfig): void {
  const tempPath = writeTempConfig(config);
  try {
    fs.renameSync(tempPath, getConfigPath());
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/** Constant-time comparison of an untrusted token against the configured one. */
export function isValidToken(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== 'string' || expected.length === 0) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readConfigFile(): BridgeConfig | undefined {
  const configPath = getConfigPath();
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  let parsed: Partial<BridgeConfig> | null;
  try {
    // Windows editors commonly prepend a BOM, which JSON.parse rejects.
    parsed = JSON.parse(raw.replace(/^﻿/, '')) as Partial<BridgeConfig> | null;
  } catch {
    throw new Error(`${configPath} is not valid JSON. Fix it, or delete it to generate a new one.`);
  }

  const defaults = createDefaultConfig();
  const storedToken = typeof parsed?.token === 'string' ? parsed.token : '';
  const config: BridgeConfig = {
    port: isValidPort(parsed?.port) ? parsed.port : defaults.port,
    token: storedToken || defaults.token,
    requireExtensionToken: parsed?.requireExtensionToken === true,
  };
  // A generated token is useless unless every other process sees the same one.
  if (!storedToken) saveConfig(config);
  return config;
}

function createConfigFile(): BridgeConfig {
  const config = createDefaultConfig();
  const tempPath = writeTempConfig(config);
  try {
    // Unlike rename, link fails if the target exists, so when several processes
    // start at once they all end up using the token of whichever came first.
    fs.linkSync(tempPath, getConfigPath());
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readConfigFile() ?? config;
    // Filesystem without hard-link support.
    saveConfig(config);
    return config;
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function createDefaultConfig(): BridgeConfig {
  return {
    port: getConfiguredPort(),
    token: randomBytes(32).toString('hex'),
    requireExtensionToken: false,
  };
}

function writeTempConfig(config: BridgeConfig): string {
  fs.mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
  const tempPath = `${getConfigPath()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return tempPath;
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}
