export const PROTOCOL_VERSION = 1;

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 19222;

export const NATIVE_HOST_NAME = 'dev.davblu.chrome_bridge';

/**
 * Deterministic Chrome/Brave Extension ID derived from EXTENSION_PUBLIC_KEY.
 * Allows Native Messaging allowed_origins to work automatically out of the box
 * for unpacked installations in both Chrome and Brave.
 */
export const EXTENSION_ID = 'noofacbfffgfhplmcggnaleabddedeaf';

export const EXTENSION_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzDlVQPhRGA3FxBtVhQb/hfWT8qSqLPdxvD+1i0muk2Qb5vyU2y3YdOoE24ABhG43XahsnSx6W0+c/gisLWtzrNsDSsHgro3XwjD2s0MK7DgbeXwoMpKcozZDrWzLQ6YnWe1vERwBYQ4Dg6n515Ry9VoNO6MckNb1+huolhuFFEe6UEbxqxoHFPrGBA3MiLjr3UHbdrj9w9wVXXo+snihcJvebWU8c749SlS5C+MWnKykvhsWOmAlfHFTSzf0SQcKTDj9Uv9AGzHNt+ElteGT6D+acwP9e7dXl4metWagPKgY3Nn18kC5tjvo2ZvYf3/FWYM0BsRvNJK5NO9CICsjIQIDAQAB';

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
export const HEARTBEAT_INTERVAL_MS = 18_000;
export const DEFAULT_CURSOR_IDLE_TIMEOUT_MS = 8_000;
/** How long a tab stays guarded after the agent last used it. Countdown and "preparing your file" pages take minutes. */
export const DOWNLOAD_GUARD_IDLE_MS = 5 * 60_000;
/** The same, counted from the last agent action, once a person starts using the tab. */
export const DOWNLOAD_GUARD_SHARED_TAB_MS = 30_000;
/** Emulated viewport, network etc. are reset this long after the agent last used the tab. */
export const EMULATION_IDLE_MS = 5 * 60_000;
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB cumulative transfer cap
export const MAX_DOWNLOAD_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB per-HTTP-chunk cap
export const DOWNLOAD_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB extension read/upload slice
export const MAX_IN_PAGE_CAPTURE_BYTES = 256 * 1024 * 1024; // 256 MiB cap for in-page Blob / showSaveFilePicker staging
export const TAB_TITLE_ACTIVE_PREFIX = '✦\u200B ';
export const TAB_TITLE_PAUSED_PREFIX = '⏸\u200B ';
const TAB_TITLE_INDICATOR_RE = /^(?:[✦⏸]\u200B\s*)+/;

export function stripTabTitleIndicator(title: string): string {
  return title.replace(TAB_TITLE_INDICATOR_RE, '');
}
export const MAX_CONSOLE_ENTRIES = 500;
export const MAX_NETWORK_ENTRIES = 500;
export const MAX_DOWNLOAD_ENTRIES = 200;
export const MAX_RECENT_ACTIONS = 100;
export const MAX_DROP_FILE_BYTES = 50 * 1024 * 1024; // 50 MB per file for DataTransfer fallback

export const AGENT_COLORS = [
  '#38BDF8', // sky
  '#A78BFA', // violet
  '#34D399', // emerald
  '#FB923C', // orange
  '#F472B6', // pink
  '#FACC15', // yellow
] as const;

export function getConfiguredPort(): number {
  const raw = process.env.DAVBLU_CHROME_PORT;
  if (!raw) return DEFAULT_PORT;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
    return parsed;
  }
  return DEFAULT_PORT;
}
