import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DownloadStore,
  DownloadStoreError,
  parseRegistryPath,
  resolveDefaultDownloadsDir,
  sanitizeFilename,
} from './download-store.js';

let tempDir: string;
let downloadsDir: string;
const originalDownloadsDir = process.env.DAVBLU_CHROME_DOWNLOADS_DIR;
const stores: DownloadStore[] = [];

function createStore(options?: ConstructorParameters<typeof DownloadStore>[0]): DownloadStore {
  const store = new DownloadStore({ sweepIntervalMs: 0, ...options });
  stores.push(store);
  return store;
}

function makeMockReq(
  body: Buffer | string | Array<Buffer | string>,
  headers: Record<string, string | string[]> = {},
): IncomingMessage {
  const chunks = Array.isArray(body) ? body : [body];
  const stream = Readable.from(
    chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c)),
  ) as unknown as IncomingMessage;
  stream.headers = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  stream.rawHeaders = [];
  return stream;
}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'davblu-dl-store-'));
  downloadsDir = path.join(tempDir, 'Downloads');
  await fs.mkdir(downloadsDir, { recursive: true });
  process.env.DAVBLU_CHROME_DOWNLOADS_DIR = downloadsDir;
});

afterEach(async () => {
  while (stores.length > 0) {
    await stores.pop()!.dispose();
  }
  if (originalDownloadsDir === undefined) delete process.env.DAVBLU_CHROME_DOWNLOADS_DIR;
  else process.env.DAVBLU_CHROME_DOWNLOADS_DIR = originalDownloadsDir;
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('resolveDefaultDownloadsDir', () => {
  it('uses DAVBLU_CHROME_DOWNLOADS_DIR, then the folder set in the system, then ~/Downloads', () => {
    expect(resolveDefaultDownloadsDir()).toBe(path.resolve(downloadsDir));
    delete process.env.DAVBLU_CHROME_DOWNLOADS_DIR;
    expect(resolveDefaultDownloadsDir(() => 'D:\\Files')).toBe('D:\\Files');
    expect(resolveDefaultDownloadsDir(() => undefined)).toBe(path.join(os.homedir(), 'Downloads'));
  });

  it('reads a relocated folder from reg.exe output', () => {
    const output = (value: string) =>
      `\r\nHKEY_CURRENT_USER\\Software\\User Shell Folders\r\n    {374DE290}    REG_EXPAND_SZ    ${value}\r\n\r\n`;
    expect(parseRegistryPath(output('D:\\My Downloads'))).toBe('D:\\My Downloads');
    process.env.DAVBLU_TEST_ROOT = 'E:\\me';
    expect(parseRegistryPath(output('%DAVBLU_TEST_ROOT%\\Downloads'))).toBe('E:\\me\\Downloads');
    delete process.env.DAVBLU_TEST_ROOT;
    expect(parseRegistryPath('')).toBeUndefined();
  });
});

describe('file systems that report a stale size after writing (Google Drive)', () => {
  /** Reports a short size for temp files until `staleReads` stat calls were made. */
  function makeStatStale(staleReads: number): void {
    const realStat = fs.stat.bind(fs);
    let reads = 0;
    vi.spyOn(fs, 'stat').mockImplementation((async (file: string) => {
      const stats = await realStat(file);
      if (String(file).endsWith('.davblu.tmp') && reads++ < staleReads) stats.size = 3;
      return stats;
    }) as typeof fs.stat);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('waits for the real size instead of discarding the file', async () => {
    makeStatStale(3);
    const store = createStore();
    const saved = await store.handleCaptureSingleShot('b1', makeMockReq('complete file'));
    expect(await fs.readFile(saved.savedPath, 'utf8')).toBe('complete file');
  });

  it('still rejects a file that stays short', async () => {
    makeStatStale(Number.POSITIVE_INFINITY);
    const store = createStore({ sizeSettleTimeoutMs: 120 });
    await expect(store.handleCaptureSingleShot('b1', makeMockReq('complete file'))).rejects.toThrow(/size mismatch/i);
    expect(await fs.readdir(downloadsDir)).toEqual([]);
  });
});

describe('sanitizeFilename', () => {
  it('strips POSIX and Windows path traversal segments', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('C:\\Users\\alice\\Downloads\\report.pdf')).toBe('report.pdf');
    expect(sanitizeFilename('sub/dir\\nested/file.zip')).toBe('file.zip');
  });

  it('strips control characters, Windows-illegal characters, and trailing dots/spaces', () => {
    expect(sanitizeFilename('re\x00po\x1frt\x7f.txt')).toBe('report.txt');
    expect(sanitizeFilename('a<b>c:d"e|f?g*h.txt')).toBe('abcdefgh.txt');
    expect(sanitizeFilename('  report.pdf...  ')).toBe('report.pdf');
    expect(sanitizeFilename('...')).toBe('download');
    expect(sanitizeFilename('..')).toBe('download');
    expect(sanitizeFilename('')).toBe('download');
    expect(sanitizeFilename(undefined, 'custom.bin')).toBe('custom.bin');
  });

  it('prefixes Windows reserved device names with or without extensions', () => {
    expect(sanitizeFilename('CON')).toBe('_CON');
    expect(sanitizeFilename('CON.txt')).toBe('_CON.txt');
    expect(sanitizeFilename('nul.zip')).toBe('_nul.zip');
    expect(sanitizeFilename('PRN.tar.gz')).toBe('_PRN.tar.gz');
    expect(sanitizeFilename('com1.log')).toBe('_com1.log');
    expect(sanitizeFilename('LPT9')).toBe('_LPT9');
    expect(sanitizeFilename('aux .pdf')).toBe('_aux .pdf');
    expect(sanitizeFilename('console.txt')).toBe('console.txt');
  });

  it('caps filename length at 200 characters while preserving extension', () => {
    const longWithExt = `${'a'.repeat(250)}.pdf`;
    const sanitized = sanitizeFilename(longWithExt);
    expect(sanitized.length).toBe(200);
    expect(sanitized.endsWith('.pdf')).toBe(true);

    const longNoExt = 'b'.repeat(250);
    expect(sanitizeFilename(longNoExt).length).toBe(200);
  });
});

describe('DownloadStore transfers', () => {
  it('streams a single-shot transfer to explicit destPath without temp leftovers', async () => {
    const store = createStore();
    const destPath = path.join(tempDir, 'nested', 'output.txt');
    const slot = store.createTransfer({ browserId: 'b1', destPath });

    const completed = await store.handleTransferSingleShot(
      slot.id,
      'b1',
      makeMockReq('hello world', { 'x-davblu-expected-bytes': '11' }),
    );
    expect(completed).toEqual({
      savedPath: destPath,
      filename: 'output.txt',
      fileSize: 11,
    });
    expect(await fs.readFile(destPath, 'utf8')).toBe('hello world');
    expect(await fs.readdir(path.dirname(destPath))).toEqual(['output.txt']);
    expect(store.takeCompletedTransfer(slot.id)).toEqual(completed);
    expect(store.takeCompletedTransfer(slot.id)).toBeUndefined();
  });

  it('atomically uniquifies colliding filenames in default Downloads', async () => {
    const store = createStore();

    const saveOne = async (content: string) => {
      const slot = store.createTransfer({ browserId: 'b1', preferredFilename: 'report.txt' });
      return store.handleTransferSingleShot(slot.id, 'b1', makeMockReq(content));
    };

    const first = await saveOne('one');
    const second = await saveOne('two');
    const third = await saveOne('three');

    expect(first.filename).toBe('report.txt');
    expect(second.filename).toBe('report (1).txt');
    expect(third.filename).toBe('report (2).txt');
    expect(await fs.readFile(first.savedPath, 'utf8')).toBe('one');
    expect(await fs.readFile(second.savedPath, 'utf8')).toBe('two');
    expect(await fs.readFile(third.savedPath, 'utf8')).toBe('three');
    expect((await fs.readdir(downloadsDir)).sort()).toEqual([
      'report (1).txt',
      'report (2).txt',
      'report.txt',
    ]);
  });

  it('streams chunked uploads in strict sequence order and handles 0-byte finish', async () => {
    const store = createStore();
    const destPath = path.join(tempDir, 'chunked.bin');
    const slot = store.createTransfer({ browserId: 'b1', destPath });

    expect(
      await store.handleTransferChunk(
        slot.id,
        'b1',
        makeMockReq('hello ', { 'x-davblu-seq': '0' }),
      ),
    ).toEqual({ bytesReceived: 6 });
    expect(
      await store.handleTransferChunk(
        slot.id,
        'b1',
        makeMockReq('chunked', { 'x-davblu-seq': '1' }),
      ),
    ).toEqual({ bytesReceived: 13 });

    const done = await store.handleTransferFinish(
      slot.id,
      'b1',
      makeMockReq('', { 'x-davblu-expected-bytes': '13' }),
    );
    expect(done).toEqual({ savedPath: destPath, filename: 'chunked.bin', fileSize: 13 });
    expect(await fs.readFile(destPath, 'utf8')).toBe('hello chunked');

    // Empty 0-byte chunked finish
    const emptyDest = path.join(tempDir, 'empty.bin');
    const emptySlot = store.createTransfer({ browserId: 'b1', destPath: emptyDest });
    const emptyDone = await store.handleTransferFinish(
      emptySlot.id,
      'b1',
      makeMockReq('', { 'x-davblu-expected-bytes': '0' }),
    );
    expect(emptyDone.fileSize).toBe(0);
    expect(await fs.readFile(emptyDest)).toEqual(Buffer.alloc(0));
  });

  it('rejects duplicate or out-of-order chunk sequences and leaves no stubs on abort', async () => {
    const store = createStore();

    // Starting at seq 1 instead of 0
    const s1 = store.createTransfer({ browserId: 'b1' });
    await expect(
      store.handleTransferChunk(s1.id, 'b1', makeMockReq('x', { 'x-davblu-seq': '1' })),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CHUNK_OUT_OF_ORDER' });

    // Duplicate seq 0 after seq 0
    const s2 = store.createTransfer({ browserId: 'b1' });
    await store.handleTransferChunk(s2.id, 'b1', makeMockReq('abc', { 'x-davblu-seq': '0' }));
    await expect(
      store.handleTransferChunk(s2.id, 'b1', makeMockReq('def', { 'x-davblu-seq': '0' })),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CHUNK_OUT_OF_ORDER' });
    await store.handleTransferAbort(s2.id, 'b1');

    // No temp files or 0-byte stubs left in Downloads
    expect(await fs.readdir(downloadsDir)).toEqual([]);
  });

  it('rejects expected-bytes mismatch and cleans up temp file without creating final file', async () => {
    const store = createStore();
    const destPath = path.join(tempDir, 'bad-size.bin');
    const slot = store.createTransfer({ browserId: 'b1', destPath });

    await expect(
      store.handleTransferSingleShot(
        slot.id,
        'b1',
        makeMockReq('12345', { 'x-davblu-expected-bytes': '99' }),
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: 'BYTES_MISMATCH' });

    expect(await fs.readdir(tempDir)).toEqual(['Downloads']);
  });

  it('rejects destPath that points to an existing directory', async () => {
    const store = createStore();
    const existingDir = path.join(tempDir, 'already-dir');
    await fs.mkdir(existingDir);

    const slot = store.createTransfer({ browserId: 'b1', destPath: existingDir });
    await expect(
      store.handleTransferSingleShot(slot.id, 'b1', makeMockReq('payload')),
    ).rejects.toMatchObject({ statusCode: 400, code: 'DEST_IS_DIRECTORY' });

    expect(await fs.readdir(existingDir)).toEqual([]);
  });

  it('enforces per-chunk and cumulative byte caps and cleans up temp files on overflow', async () => {
    const store = createStore({ maxChunkBytes: 10, maxDownloadBytes: 15 });

    // Per-chunk overflow via streaming (no Content-Length header)
    const s1 = store.createTransfer({ browserId: 'b1' });
    await expect(
      store.handleTransferSingleShot(s1.id, 'b1', makeMockReq(['123456', '78901'])),
    ).rejects.toMatchObject({ statusCode: 413, code: 'CHUNK_TOO_LARGE' });

    // Cumulative overflow across two valid-sized chunks
    const s2 = store.createTransfer({ browserId: 'b1' });
    await store.handleTransferChunk(s2.id, 'b1', makeMockReq('1234567890', { 'x-davblu-seq': '0' }));
    await expect(
      store.handleTransferChunk(s2.id, 'b1', makeMockReq('123456', { 'x-davblu-seq': '1' })),
    ).rejects.toMatchObject({ statusCode: 413, code: 'DOWNLOAD_TOO_LARGE' });

    expect(await fs.readdir(downloadsDir)).toEqual([]);
  });

  it('enforces max concurrent open uploads', async () => {
    const store = createStore({ maxConcurrentUploads: 2 });
    const s1 = store.createTransfer({ browserId: 'b1' });
    const s2 = store.createTransfer({ browserId: 'b1' });
    const s3 = store.createTransfer({ browserId: 'b1' });

    await store.handleTransferChunk(s1.id, 'b1', makeMockReq('a', { 'x-davblu-seq': '0' }));
    await store.handleTransferChunk(s2.id, 'b1', makeMockReq('b', { 'x-davblu-seq': '0' }));

    await expect(
      store.handleTransferChunk(s3.id, 'b1', makeMockReq('c', { 'x-davblu-seq': '0' })),
    ).rejects.toMatchObject({ statusCode: 429, code: 'TOO_MANY_UPLOADS' });

    await store.abortTransfer(s1.id);
    await expect(
      store.handleTransferChunk(s3.id, 'b1', makeMockReq('c', { 'x-davblu-seq': '0' })),
    ).resolves.toEqual({ bytesReceived: 1 });
  });

  it('aborts open uploads for a disconnected browser without affecting other browsers', async () => {
    const store = createStore();
    const s1 = store.createTransfer({ browserId: 'b1' });
    const s2 = store.createTransfer({ browserId: 'b2' });

    await store.handleTransferChunk(s1.id, 'b1', makeMockReq('part-b1', { 'x-davblu-seq': '0' }));
    await store.handleTransferChunk(s2.id, 'b2', makeMockReq('part-b2', { 'x-davblu-seq': '0' }));
    expect((await fs.readdir(downloadsDir)).filter((f) => f.endsWith('.davblu.tmp'))).toHaveLength(
      2,
    );

    await store.abortForBrowser('b1');
    expect(store.getTransfer(s1.id)).toBeUndefined();
    expect(store.getTransfer(s2.id)).toBeDefined();
    expect((await fs.readdir(downloadsDir)).filter((f) => f.endsWith('.davblu.tmp'))).toHaveLength(
      1,
    );

    const finished = await store.handleTransferFinish(
      s2.id,
      'b2',
      makeMockReq('', { 'x-davblu-filename': 'b2.txt' }),
    );
    expect(await fs.readFile(finished.savedPath, 'utf8')).toBe('part-b2');
  });
});

describe('DownloadStore proactive captures', () => {
  it('supports single-shot and chunked proactive captures and single-consumption move/copy', async () => {
    const store = createStore();

    // Single-shot capture -> default move
    const cap1 = await store.handleCaptureSingleShot(
      'b1',
      makeMockReq('captured-1', { 'x-davblu-filename': 'invoice.pdf' }),
    );
    expect(cap1.filename).toBe('invoice.pdf');
    expect(await fs.readFile(cap1.savedPath, 'utf8')).toBe('captured-1');

    const dest1 = path.join(tempDir, 'moved', 'invoice.pdf');
    expect(await store.consumeProactiveCapture(cap1.captureId, 'b1', dest1, true)).toBe(dest1);
    expect(await fs.readFile(dest1, 'utf8')).toBe('captured-1');
    await expect(fs.stat(cap1.savedPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Second consumption must fail
    await expect(
      store.consumeProactiveCapture(cap1.captureId, 'b1', path.join(tempDir, 'again.pdf'), true),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CAPTURE_ALREADY_CONSUMED' });

    // Chunked capture -> copy (move = false)
    const { captureId } = store.initCaptureChunked(
      'b1',
      makeMockReq('', { 'x-davblu-filename': 'archive.bin' }),
    );
    await store.handleCaptureChunk(captureId, 'b1', makeMockReq('AA', { 'x-davblu-seq': '0' }));
    await store.handleCaptureChunk(captureId, 'b1', makeMockReq('BB', { 'x-davblu-seq': '1' }));
    const cap2 = await store.handleCaptureFinish(
      captureId,
      'b1',
      makeMockReq('', { 'x-davblu-expected-bytes': '4' }),
    );
    expect(cap2.fileSize).toBe(4);

    // Wrong browser rejected
    await expect(
      store.consumeProactiveCapture(cap2.captureId, 'b2', path.join(tempDir, 'copy.bin'), false),
    ).rejects.toMatchObject({ statusCode: 403, code: 'BROWSER_MISMATCH' });

    // Copy succeeds and preserves source
    const dest2 = path.join(tempDir, 'copied', 'archive.bin');
    expect(await store.consumeProactiveCapture(cap2.captureId, 'b1', dest2, false)).toBe(dest2);
    expect(await fs.readFile(dest2, 'utf8')).toBe('AABB');
    expect(await fs.readFile(cap2.savedPath, 'utf8')).toBe('AABB');
  });

  it('rejects consumeProactiveCapture if file was modified, deleted, or destPath is a directory', async () => {
    const store = createStore();
    const cap = await store.handleCaptureSingleShot(
      'b1',
      makeMockReq('original', { 'x-davblu-filename': 'data.txt' }),
    );

    const existingDir = path.join(tempDir, 'dir-dest');
    await fs.mkdir(existingDir);
    await expect(
      store.consumeProactiveCapture(cap.captureId, 'b1', existingDir, true),
    ).rejects.toMatchObject({ statusCode: 400, code: 'DEST_IS_DIRECTORY' });

    // Externally modify the captured file -> rejected
    await fs.writeFile(cap.savedPath, 'tampered-content');
    await expect(
      store.consumeProactiveCapture(cap.captureId, 'b1', path.join(tempDir, 'out.txt'), true),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CAPTURE_MODIFIED' });

    // Deleted file -> rejected
    const cap2 = await store.handleCaptureSingleShot(
      'b1',
      makeMockReq('gone', { 'x-davblu-filename': 'gone.txt' }),
    );
    await fs.unlink(cap2.savedPath);
    await expect(
      store.consumeProactiveCapture(cap2.captureId, 'b1', path.join(tempDir, 'out2.txt'), true),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CAPTURE_MISSING' });
  });

  it('supports aborting an open chunked capture cleanly', async () => {
    const store = createStore();
    const { captureId } = store.initCaptureChunked('b1', makeMockReq(''));
    await store.handleCaptureChunk(captureId, 'b1', makeMockReq('partial', { 'x-davblu-seq': '0' }));
    await store.handleCaptureAbort(captureId, 'b1');

    expect(await fs.readdir(downloadsDir)).toEqual([]);
    await expect(
      store.handleCaptureFinish(captureId, 'b1', makeMockReq('')),
    ).rejects.toBeInstanceOf(DownloadStoreError);
  });
});
