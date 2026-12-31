export type HeaderEntry = { name: string; value: string };
export type HeaderMap = ReadonlyArray<HeaderEntry> | Readonly<Record<string, string>>;

export interface DownloadAttributionItem {
  url: string;
  finalUrl?: string;
  referrer?: string;
}

export interface GuardAttributionCandidate {
  tabId: number;
  parentTabId?: number;
  url?: string;
  pendingUrl?: string;
  recentUrls: ReadonlySet<string>;
  /** URLs this tab itself requested moments ago: proof of origin even if the user has the same page open. */
  observedUrls?: ReadonlySet<string>;
  armedUntil: number;
}

export interface UnguardedTabSnapshot {
  tabId: number;
  url?: string;
  active: boolean;
}

export type DownloadAttributionReason = 'exact_url' | 'exact_referrer' | 'origin';

export interface DownloadAttributionResult {
  tabId: number;
  reason: DownloadAttributionReason;
}

const RENDERABLE_EXACT_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'text/xml',
  'application/xml',
  'application/pdf',
  'application/json',
  'text/javascript',
  'application/javascript',
  'text/css',
  'application/wasm',
]);

const RENDERABLE_MIME_PREFIXES = ['image/', 'audio/', 'video/'] as const;

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'application/x-gzip': '.gz',
  'application/x-tar': '.tar',
  'application/x-7z-compressed': '.7z',
  'application/x-rar-compressed': '.rar',
  'application/vnd.rar': '.rar',
  'application/json': '.json',
  'application/xml': '.xml',
  'application/javascript': '.js',
  'application/wasm': '.wasm',
  'application/octet-stream': '.bin',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/csv': '.csv',
  'text/tab-separated-values': '.tsv',
  'text/plain': '.txt',
  'text/html': '.html',
  'text/xml': '.xml',
  'text/markdown': '.md',
  'text/css': '.css',
  'text/javascript': '.js',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

const NON_PATH_PROTOCOLS = new Set(['blob:', 'data:', 'about:', 'javascript:']);
const BASE64_CHUNK_SIZE = 0x8000;

/** Case-insensitive lookup across CDP HeaderEntry[] or plain header records. */
export function getHeaderValue(headers: HeaderMap, name: string): string | undefined {
  const target = name.toLowerCase();
  if (Array.isArray(headers)) {
    let fallback: string | undefined;
    for (const entry of headers) {
      if (entry.name.toLowerCase() === target) {
        if (entry.value) return entry.value;
        fallback ??= entry.value;
      }
    }
    return fallback;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/** Extracts the lowercased MIME essence before `;` from a Content-Type header. */
export function extractMimeType(contentType?: string): string {
  if (!contentType) return '';
  const semi = contentType.indexOf(';');
  return (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
}

function stripPathPrefix(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(/[\\/]/);
  const base = (parts[parts.length - 1] ?? '').trim();
  return base || undefined;
}

function safePercentDecode(encoded: string, charset?: string): string {
  const normalizedCharset = charset?.trim().toLowerCase();
  if (normalizedCharset && normalizedCharset !== 'utf-8' && normalizedCharset !== 'utf8') {
    try {
      const bytes: number[] = [];
      for (let i = 0; i < encoded.length; i++) {
        if (encoded[i] === '%' && i + 2 < encoded.length) {
          const hex = encoded.slice(i + 1, i + 3);
          if (/^[0-9a-f]{2}$/i.test(hex)) {
            bytes.push(Number.parseInt(hex, 16));
            i += 2;
            continue;
          }
        }
        bytes.push(encoded.charCodeAt(i) & 0xff);
      }
      return new TextDecoder(normalizedCharset).decode(new Uint8Array(bytes));
    } catch {
      // Fall through to safe UTF-8 decoding when the charset label is unsupported.
    }
  }
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded.replace(/(?:%[0-9a-f]{2})+/gi, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

/** Parses RFC 5987 `filename*=` (preferred) or quoted/unquoted `filename=` from Content-Disposition. */
export function parseContentDispositionFilename(header?: string): string | undefined {
  if (!header) return undefined;

  const extMatch = /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header);
  if (extMatch) {
    const rawExt = (extMatch[1] ?? extMatch[2] ?? '').trim();
    const partsMatch = /^([^']*)'[^']*'(.*)$/s.exec(rawExt);
    const decoded = partsMatch
      ? safePercentDecode(partsMatch[2], partsMatch[1])
      : safePercentDecode(rawExt);
    const stripped = stripPathPrefix(decoded);
    if (stripped) return stripped;
  }

  const quotedMatch = /(?:^|;)\s*filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quotedMatch) {
    // Only unescape \" and \\ so unescaped Windows path separators survive for basename stripping.
    const unescaped = quotedMatch[1].replace(/\\(["\\])/g, '$1');
    return stripPathPrefix(unescaped);
  }

  const unquotedMatch = /(?:^|;)\s*filename\s*=\s*([^;]*)/i.exec(header);
  if (unquotedMatch) {
    const stripped = stripPathPrefix(unquotedMatch[1]);
    if (stripped) return stripped;
  }

  return undefined;
}

/** Returns true strictly for `attachment` dispositions (ignoring `inline`, empty, or malformed values). */
export function isAttachmentDisposition(header?: string): boolean {
  return Boolean(header && /^\s*attachment\b/i.test(header));
}

/** Infers a download filename from explicit name, Content-Disposition, final URL path, or MIME type. */
export function inferDownloadFilename(
  explicit?: string,
  contentDisposition?: string,
  finalUrl?: string,
  mime?: string,
): string {
  if (explicit) {
    const stripped = stripPathPrefix(explicit);
    if (stripped) return stripped;
  }

  const fromHeader = parseContentDispositionFilename(contentDisposition);
  if (fromHeader) return fromHeader;

  if (finalUrl) {
    try {
      const parsed = new URL(finalUrl);
      if (!NON_PATH_PROTOCOLS.has(parsed.protocol)) {
        const segments = parsed.pathname.split('/');
        for (let i = segments.length - 1; i >= 0; i--) {
          if (!segments[i]) continue;
          const decoded = safePercentDecode(segments[i]);
          const stripped = stripPathPrefix(decoded);
          if (stripped) return stripped;
          break;
        }
      }
    } catch {
      // Ignore malformed finalUrl and fall back to MIME-based naming.
    }
  }

  const normalizedMime = extractMimeType(mime);
  const ext = normalizedMime ? (MIME_EXTENSIONS[normalizedMime] ?? '') : '';
  return `download${ext}`;
}

/** Classifies whether an HTTP response should be intercepted as a file download. */
export function isDownloadResponse(statusCode: number, headers: HeaderMap): boolean {
  if (statusCode < 200 || statusCode >= 300 || statusCode === 204 || statusCode === 205) {
    return false;
  }

  const contentDisposition = getHeaderValue(headers, 'content-disposition');
  if (isAttachmentDisposition(contentDisposition)) {
    return true;
  }

  if (statusCode === 206) {
    return false;
  }

  const mime = extractMimeType(getHeaderValue(headers, 'content-type'));
  if (!mime) {
    return false;
  }

  if (RENDERABLE_EXACT_MIMES.has(mime)) {
    return false;
  }
  for (const prefix of RENDERABLE_MIME_PREFIXES) {
    if (mime.startsWith(prefix)) return false;
  }

  return true;
}

/** Returns true only for schemes that can be re-fetched by the extension (`http:`, `https:`, `data:`). */
export function isReplayableDownloadUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'data:';
  } catch {
    return false;
  }
}

function normalizeUrlWithoutHash(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.hash = '';
      return parsed.href;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function getHttpOrigin(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function getUrlPathname(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw).pathname;
  } catch {
    return undefined;
  }
}

function matchesExactUrl(target: string, guard: GuardAttributionCandidate): boolean {
  if (guard.recentUrls.has(target) || guard.url === target || guard.pendingUrl === target) {
    return true;
  }
  const normalized = normalizeUrlWithoutHash(target);
  if (!normalized) return false;
  if (normalizeUrlWithoutHash(guard.url) === normalized) return true;
  if (normalizeUrlWithoutHash(guard.pendingUrl) === normalized) return true;
  for (const recent of guard.recentUrls) {
    if (normalizeUrlWithoutHash(recent) === normalized) return true;
  }
  return false;
}

/** The origin a download came from: its referrer, or for a blob: URL the page that created it. */
function getSourceOrigin(item: DownloadAttributionItem): string | undefined {
  const fromReferrer = getHttpOrigin(item.referrer);
  if (fromReferrer || !/^blob:/i.test(item.url)) return fromReferrer;
  return getHttpOrigin(item.url.slice('blob:'.length));
}

/**
 * Strictly attributes a Chrome download item to an active guarded tab using 3 tiers:
 * 1. Exact `item.url` or `item.finalUrl` match in a guarded tab's `observedUrls` (wins over a user tab with the
 *    same referrer), `recentUrls`, `url`, or `pendingUrl`.
 * 2. Exact full `item.referrer` match (normalized without hash, non-root pathname) when no unguarded tab holds it.
 * 3. Origin-only `item.referrer` (or blob: creator) match only when no unguarded tab shares that origin.
 * Returns `undefined` when ambiguous so human downloads are never cancelled.
 */
function resolveUniqueFamilyMatch(
  matched: ReadonlyArray<GuardAttributionCandidate>,
  allActive: ReadonlyArray<GuardAttributionCandidate>,
): GuardAttributionCandidate | undefined {
  if (matched.length === 0) return undefined;
  if (matched.length === 1) return matched[0];

  const byId = new Map(allActive.map((g) => [g.tabId, g]));
  const rootOf = (candidate: GuardAttributionCandidate): number => {
    let cur = candidate;
    const seen = new Set<number>([cur.tabId]);
    while (cur.parentTabId !== undefined && !seen.has(cur.parentTabId)) {
      const parent = byId.get(cur.parentTabId);
      if (!parent) return cur.parentTabId;
      seen.add(parent.tabId);
      cur = parent;
    }
    return cur.tabId;
  };

  const roots = new Set(matched.map(rootOf));
  if (roots.size !== 1) return undefined;

  // All matched guards belong to one opener->popup family: prefer the child popup over its parent.
  const matchedIds = new Set(matched.map((g) => g.tabId));
  const child = matched.find((g) => g.parentTabId !== undefined && matchedIds.has(g.parentTabId));
  return child ?? matched[matched.length - 1];
}

export function attributeDownloadToGuard(
  item: DownloadAttributionItem,
  guards: ReadonlyArray<GuardAttributionCandidate>,
  unguardedTabs: ReadonlyArray<UnguardedTabSnapshot>,
  now: number = Date.now(),
  options: { allowReferrerTiers?: boolean } = {},
): DownloadAttributionResult | undefined {
  const activeGuards = guards.filter((g) => g.armedUntil > now);
  if (activeGuards.length === 0) return undefined;

  const guardedTabIds = new Set(activeGuards.map((g) => g.tabId));
  const otherTabs = unguardedTabs.filter((t) => !guardedTabIds.has(t.tabId));
  const allowReferrerTiers = options.allowReferrerTiers !== false;

  // Tier 1: exact download URL or finalUrl match (handles CDN redirects with empty referrer).
  // Require a unique guarded tab (or single opener->popup family) and no unguarded human tab conflict.
  const candidateUrls: string[] = [];
  if (item.url) candidateUrls.push(item.url);
  if (item.finalUrl && item.finalUrl !== item.url) candidateUrls.push(item.finalUrl);
  const refNorm = normalizeUrlWithoutHash(item.referrer);
  for (const candidateUrl of candidateUrls) {
    const candidateNorm = normalizeUrlWithoutHash(candidateUrl);
    if (candidateNorm && otherTabs.some((t) => normalizeUrlWithoutHash(t.url) === candidateNorm)) continue;
    const requesters = activeGuards.filter((guard) =>
      [...(guard.observedUrls ?? [])].some(
        (url) => url === candidateUrl || (candidateNorm && normalizeUrlWithoutHash(url) === candidateNorm),
      ),
    );
    const requester = resolveUniqueFamilyMatch(requesters, activeGuards);
    if (requester) return { tabId: requester.tabId, reason: 'exact_url' };

    const referrerHeldByHuman =
      refNorm && getUrlPathname(refNorm) !== '/' && otherTabs.some((t) => normalizeUrlWithoutHash(t.url) === refNorm);
    if (referrerHeldByHuman) continue;
    const matched = activeGuards.filter((guard) => matchesExactUrl(candidateUrl, guard));
    const chosen = resolveUniqueFamilyMatch(matched, activeGuards);
    if (chosen) {
      return { tabId: chosen.tabId, reason: 'exact_url' };
    }
  }

  if (!allowReferrerTiers) return undefined;

  // Tier 2: exact full referrer match (path !== '/') when no unguarded tab holds that exact URL.
  if (refNorm) {
    const refPath = getUrlPathname(refNorm);
    if (refPath && refPath !== '/') {
      const heldByUnguarded = otherTabs.some((t) => normalizeUrlWithoutHash(t.url) === refNorm);
      if (!heldByUnguarded) {
        const matched = activeGuards.filter(
          (guard) =>
            normalizeUrlWithoutHash(guard.url) === refNorm ||
            normalizeUrlWithoutHash(guard.pendingUrl) === refNorm,
        );
        const chosen = resolveUniqueFamilyMatch(matched, activeGuards);
        if (chosen) {
          return { tabId: chosen.tabId, reason: 'exact_referrer' };
        }
      }
    }
  }

  // Tier 3: origin-only referrer match strictly when no unguarded tab shares that origin.
  const refOrigin = getSourceOrigin(item);
  if (refOrigin) {
    const sharedWithUnguarded = otherTabs.some((t) => getHttpOrigin(t.url) === refOrigin);
    if (!sharedWithUnguarded) {
      const matched = activeGuards.filter(
        (guard) => getHttpOrigin(guard.url) === refOrigin || getHttpOrigin(guard.pendingUrl) === refOrigin,
      );
      const chosen = resolveUniqueFamilyMatch(matched, activeGuards);
      if (chosen) {
        return { tabId: chosen.tabId, reason: 'origin' };
      }
    }
  }

  return undefined;
}

/** Encodes bytes to base64 in 32 KiB chunks to avoid JS call-stack overflow on large buffers. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** Decodes a base64 string into a Uint8Array. */
export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
