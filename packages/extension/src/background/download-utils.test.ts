import { describe, expect, it } from 'vitest';
import {
  attributeDownloadToGuard,
  base64ToBytes,
  bytesToBase64,
  extractMimeType,
  getHeaderValue,
  inferDownloadFilename,
  isAttachmentDisposition,
  isDownloadResponse,
  isReplayableDownloadUrl,
  parseContentDispositionFilename,
  type GuardAttributionCandidate,
} from './download-utils.js';

function makeGuard(overrides: Partial<GuardAttributionCandidate> & { tabId: number }): GuardAttributionCandidate {
  return {
    recentUrls: new Set(),
    armedUntil: 10_000,
    ...overrides,
  };
}

describe('getHeaderValue / extractMimeType', () => {
  it('looks up headers case-insensitively for both array and record formats', () => {
    expect(
      getHeaderValue(
        [
          { name: 'Content-Type', value: 'text/csv; charset=utf-8' },
          { name: 'Content-Disposition', value: 'attachment; filename="report.csv"' },
        ],
        'content-disposition',
      ),
    ).toBe('attachment; filename="report.csv"');

    expect(getHeaderValue({ 'CONTENT-TYPE': 'application/zip' }, 'content-type')).toBe('application/zip');
    expect(getHeaderValue({ 'X-Other': '1' }, 'content-type')).toBeUndefined();
  });

  it('extracts lowercased MIME essence before parameters', () => {
    expect(extractMimeType('Application/PDF; charset=binary')).toBe('application/pdf');
    expect(extractMimeType('  text/csv  ')).toBe('text/csv');
    expect(extractMimeType('')).toBe('');
    expect(extractMimeType(undefined)).toBe('');
  });
});

describe('parseContentDispositionFilename', () => {
  it('prefers RFC 5987 filename*= UTF-8 over filename=', () => {
    expect(
      parseContentDispositionFilename(
        `attachment; filename="fallback.pdf"; filename*=UTF-8''caf%C3%A9%20report.pdf`,
      ),
    ).toBe('café report.pdf');
  });

  it('handles case-insensitive charset/param names and malformed percent encoding', () => {
    expect(parseContentDispositionFilename(`attachment; FILENAME*=utf-8'en'100%25%20done.txt`)).toBe('100% done.txt');
    expect(parseContentDispositionFilename(`attachment; filename*=UTF-8''100%done%20ok.txt`)).toBe('100%done ok.txt');
  });

  it('parses quoted filenames with escaped quotes and semicolons', () => {
    expect(parseContentDispositionFilename(`attachment; filename="a\\"b;c.txt"`)).toBe('a"b;c.txt');
  });

  it('parses unquoted filenames and trims whitespace', () => {
    expect(parseContentDispositionFilename('attachment; filename=export-2026.csv ; foo=bar')).toBe('export-2026.csv');
  });

  it('strips unix and windows path prefixes', () => {
    expect(parseContentDispositionFilename(`attachment; filename="../secrets/report.pdf"`)).toBe('report.pdf');
    expect(parseContentDispositionFilename(`attachment; filename="C:\\Users\\alice\\data.zip"`)).toBe('data.zip');
    expect(parseContentDispositionFilename(`attachment; filename="C:\\\\Users\\\\alice\\\\data.zip"`)).toBe('data.zip');
    expect(parseContentDispositionFilename(`attachment; filename*=UTF-8''dir%2Fsub%2Ffile.bin`)).toBe('file.bin');
    expect(parseContentDispositionFilename(`attachment; filename="   "`)).toBeUndefined();
    expect(parseContentDispositionFilename(`attachment; filename=""`)).toBeUndefined();
    expect(parseContentDispositionFilename(undefined)).toBeUndefined();
  });
});

describe('isAttachmentDisposition', () => {
  it('matches only attachment dispositions', () => {
    expect(isAttachmentDisposition('attachment')).toBe(true);
    expect(isAttachmentDisposition('  ATTACHMENT; filename="x.pdf"')).toBe(true);
    expect(isAttachmentDisposition('attachment;filename=x.csv')).toBe(true);
    expect(isAttachmentDisposition('inline')).toBe(false);
    expect(isAttachmentDisposition('inline; filename="x.pdf"')).toBe(false);
    expect(isAttachmentDisposition('attachmentish')).toBe(false);
    expect(isAttachmentDisposition('')).toBe(false);
    expect(isAttachmentDisposition(undefined)).toBe(false);
  });
});

describe('inferDownloadFilename', () => {
  it('follows explicit -> Content-Disposition -> URL path -> MIME fallback priority', () => {
    expect(
      inferDownloadFilename('dir/explicit.bin', 'attachment; filename="cd.pdf"', 'https://ex.com/url.zip', 'text/csv'),
    ).toBe('explicit.bin');
    expect(
      inferDownloadFilename(undefined, 'attachment; filename="cd.pdf"', 'https://ex.com/url.zip', 'text/csv'),
    ).toBe('cd.pdf');
    expect(
      inferDownloadFilename(undefined, 'inline', 'https://ex.com/files/my%20data.csv?token=1#frag', 'application/zip'),
    ).toBe('my data.csv');
  });

  it('ignores blob: and data: opaque paths and infers extension from MIME', () => {
    expect(inferDownloadFilename(undefined, undefined, 'blob:https://ex.com/1234-5678', 'application/pdf')).toBe(
      'download.pdf',
    );
    expect(inferDownloadFilename(undefined, undefined, 'data:text/csv;base64,YSxi', 'text/csv; charset=utf-8')).toBe(
      'download.csv',
    );
    expect(inferDownloadFilename(undefined, undefined, 'https://ex.com/', 'application/zip')).toBe('download.zip');
    expect(inferDownloadFilename(undefined, undefined, 'https://ex.com/', 'application/json')).toBe('download.json');
    expect(inferDownloadFilename(undefined, undefined, 'https://ex.com/', 'image/png')).toBe('download.png');
    expect(inferDownloadFilename(undefined, undefined, 'https://ex.com/', 'image/jpeg')).toBe('download.jpg');
    expect(inferDownloadFilename(undefined, undefined, 'https://ex.com/', 'text/plain')).toBe('download.txt');
    expect(inferDownloadFilename(undefined, undefined, 'https://ex.com/', 'application/octet-stream')).toBe(
      'download.bin',
    );
    expect(inferDownloadFilename(undefined, undefined, 'https://ex.com/', undefined)).toBe('download');
  });
});

describe('isDownloadResponse', () => {
  it('rejects non-2xx, 204, 205, and 206 without attachment', () => {
    const csv = { 'content-type': 'text/csv' };
    expect(isDownloadResponse(199, csv)).toBe(false);
    expect(isDownloadResponse(204, { 'content-disposition': 'attachment; filename="a.bin"' })).toBe(false);
    expect(isDownloadResponse(205, { 'content-disposition': 'attachment; filename="a.bin"' })).toBe(false);
    expect(isDownloadResponse(206, csv)).toBe(false);
    expect(isDownloadResponse(302, { 'content-disposition': 'attachment; filename="a.bin"' })).toBe(false);
    expect(isDownloadResponse(404, csv)).toBe(false);
    expect(isDownloadResponse(500, csv)).toBe(false);
  });

  it('allows attachment disposition to override renderable MIME and 206', () => {
    expect(
      isDownloadResponse(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="doc.pdf"',
      }),
    ).toBe(true);
    expect(
      isDownloadResponse(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-disposition': 'attachment; filename="page.html"',
      }),
    ).toBe(true);
    expect(
      isDownloadResponse(206, [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Disposition', value: 'attachment; filename="clip.mp4"' },
      ]),
    ).toBe(true);
  });

  it('treats renderable MIME types without attachment as non-downloads', () => {
    for (const mime of [
      'text/html',
      'application/xhtml+xml',
      'text/plain',
      'text/xml',
      'application/xml',
      'image/png',
      'audio/mpeg',
      'video/mp4',
      'application/pdf',
      'application/json',
      'text/javascript',
      'application/javascript',
      'text/css',
      'application/wasm',
    ]) {
      expect(isDownloadResponse(200, { 'content-type': mime })).toBe(false);
    }
    expect(isDownloadResponse(200, {})).toBe(false);
    expect(isDownloadResponse(200, { 'content-type': 'text/csv', 'content-disposition': 'inline' })).toBe(true);
  });

  it('classifies non-renderable download MIME types as downloads', () => {
    for (const mime of [
      'text/csv',
      'application/octet-stream',
      'application/zip',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/x-tar',
    ]) {
      expect(isDownloadResponse(200, { 'content-type': mime })).toBe(true);
    }
  });
});

describe('isReplayableDownloadUrl', () => {
  it('accepts only http:, https:, and data: URLs', () => {
    expect(isReplayableDownloadUrl('http://example.com/file.zip')).toBe(true);
    expect(isReplayableDownloadUrl('HTTPS://example.com/file.zip')).toBe(true);
    expect(isReplayableDownloadUrl('data:text/plain;base64,SGk=')).toBe(true);

    expect(isReplayableDownloadUrl('blob:https://example.com/uuid')).toBe(false);
    expect(isReplayableDownloadUrl('file:///C:/temp/a.txt')).toBe(false);
    expect(isReplayableDownloadUrl('javascript:alert(1)')).toBe(false);
    expect(isReplayableDownloadUrl('chrome://settings')).toBe(false);
    expect(isReplayableDownloadUrl('about:blank')).toBe(false);
    expect(isReplayableDownloadUrl('not a url')).toBe(false);
    expect(isReplayableDownloadUrl('')).toBe(false);
    expect(isReplayableDownloadUrl(undefined)).toBe(false);
  });
});

describe('attributeDownloadToGuard', () => {
  const now = 5_000;

  it('tier 1: matches exact URL or finalUrl (including CDN downloads with empty referrer)', () => {
    const guard = makeGuard({
      tabId: 7,
      url: 'https://app.example.com/exports',
      recentUrls: new Set(['https://cdn.other.com/archive.zip?sig=abc']),
    });
    expect(
      attributeDownloadToGuard(
        { url: 'https://app.example.com/go', finalUrl: 'https://cdn.other.com/archive.zip?sig=abc', referrer: '' },
        [guard],
        [{ tabId: 1, url: 'https://app.example.com/other', active: true }],
        now,
      ),
    ).toEqual({ tabId: 7, reason: 'exact_url' });
  });

  it('tier 2: matches exact full referrer (non-root path) when no unguarded tab holds it', () => {
    const guard = makeGuard({
      tabId: 8,
      url: 'https://app.example.com/reports/monthly#top',
    });
    expect(
      attributeDownloadToGuard(
        { url: 'https://cdn.example.com/out.csv', referrer: 'https://app.example.com/reports/monthly' },
        [guard],
        [{ tabId: 1, url: 'https://app.example.com/dashboard', active: true }],
        now,
      ),
    ).toEqual({ tabId: 8, reason: 'exact_referrer' });
  });

  it('does not hijack human download when unguarded tab holds the exact same referrer URL', () => {
    const guard = makeGuard({ tabId: 8, url: 'https://app.example.com/reports/monthly' });
    expect(
      attributeDownloadToGuard(
        { url: 'https://cdn.example.com/out.csv', referrer: 'https://app.example.com/reports/monthly' },
        [guard],
        [{ tabId: 1, url: 'https://app.example.com/reports/monthly', active: false }],
        now,
      ),
    ).toBeUndefined();
  });

  it('tier 3: allows origin-only fallback strictly when no unguarded tab shares that origin', () => {
    const guard = makeGuard({ tabId: 9, url: 'https://app.example.com/export' });

    // No unguarded tab on the same origin -> origin attribution allowed.
    expect(
      attributeDownloadToGuard(
        { url: 'https://cdn.example.com/out.zip', referrer: 'https://app.example.com/' },
        [guard],
        [{ tabId: 1, url: 'https://other.example.org/home', active: true }],
        now,
      ),
    ).toEqual({ tabId: 9, reason: 'origin' });

    // Active human tab shares origin -> blocked.
    expect(
      attributeDownloadToGuard(
        { url: 'https://cdn.example.com/out.zip', referrer: 'https://app.example.com/other' },
        [guard],
        [{ tabId: 1, url: 'https://app.example.com/home', active: true }],
        now,
      ),
    ).toBeUndefined();

    // Even inactive unguarded tab sharing origin -> blocked.
    expect(
      attributeDownloadToGuard(
        { url: 'https://cdn.example.com/out.zip', referrer: 'https://app.example.com/' },
        [guard],
        [{ tabId: 2, url: 'https://app.example.com/settings', active: false }],
        now,
      ),
    ).toBeUndefined();
  });

  it('attributes a blob: download without a referrer to the page that created it', () => {
    const item = { url: 'blob:https://bank.example.com/1f0c', referrer: '' };
    const guard = makeGuard({ tabId: 9, url: 'https://bank.example.com/docs' });
    expect(attributeDownloadToGuard(item, [guard], [], now)).toEqual({ tabId: 9, reason: 'origin' });
    const userTab = { tabId: 1, url: 'https://bank.example.com/home', active: true };
    expect(attributeDownloadToGuard(item, [guard], [userTab], now)).toBeUndefined();
  });

  it('trusts a request the guarded tab just made even if the user has the same page open', () => {
    const url = 'https://cdn.example.com/out.csv';
    const referrer = 'https://app.example.com/reports/monthly';
    const guard = makeGuard({ tabId: 8, url: referrer, recentUrls: new Set([url]) });
    const userTab = { tabId: 1, url: referrer, active: true };
    expect(attributeDownloadToGuard({ url, referrer }, [guard], [userTab], now)).toBeUndefined();
    const observed = { ...guard, observedUrls: new Set([url]) };
    expect(attributeDownloadToGuard({ url, referrer }, [observed], [userTab], now)).toEqual({
      tabId: 8,
      reason: 'exact_url',
    });
    // The user's own tab sits on the download URL itself: ambiguous, so hands off.
    expect(
      attributeDownloadToGuard({ url, referrer: '' }, [observed], [{ tabId: 1, url, active: true }], now),
    ).toBeUndefined();
  });

  it('ignores expired guards and malformed URLs safely', () => {
    const expired = makeGuard({ tabId: 5, url: 'https://app.example.com/export', armedUntil: now });
    expect(
      attributeDownloadToGuard(
        { url: 'https://app.example.com/export', referrer: 'not-a-url' },
        [expired],
        [{ tabId: 1, url: 'also-invalid', active: true }],
        now,
      ),
    ).toBeUndefined();

    const active = makeGuard({ tabId: 6, url: 'https://app.example.com/export', armedUntil: now + 1 });
    expect(
      attributeDownloadToGuard(
        { url: ':::bad:::', referrer: ':::bad:::' },
        [active],
        [{ tabId: 1, url: ':::bad:::', active: true }],
        now,
      ),
    ).toBeUndefined();
  });
});

describe('bytesToBase64 / base64ToBytes', () => {
  it('round-trips empty, small, and >64 KiB buffers without stack overflow', () => {
    expect(base64ToBytes(bytesToBase64(new Uint8Array(0)))).toEqual(new Uint8Array(0));

    const small = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    expect(base64ToBytes(bytesToBase64(small))).toEqual(small);

    const large = new Uint8Array(96 * 1024 + 13);
    for (let i = 0; i < large.length; i++) {
      large[i] = (i * 31 + 7) & 0xff;
    }
    expect(base64ToBytes(bytesToBase64(large))).toEqual(large);
  });
});
