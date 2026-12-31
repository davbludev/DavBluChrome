import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_CHUNK_BYTES } from '@davblu/chrome-shared';

const DEFAULT_MAX_CONCURRENT_UPLOADS = 16;
const DEFAULT_MAX_PROACTIVE_CAPTURES = 200;
const DEFAULT_TRANSFER_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
/** Virtual drives such as Google Drive may report the size of a just closed file with a delay. */
const DEFAULT_SIZE_SETTLE_TIMEOUT_MS = 10_000;
const SIZE_SETTLE_POLL_MS = 50;
const MAX_FILENAME_LENGTH = 200;
const MAX_UNIQUE_ATTEMPTS = 10_000;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"/\\|?*]/g;
const TRAILING_DOTS_SPACES_RE = /[\s.]+$/;
const LEADING_SPACES_RE = /^\s+/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\s*(\.|$))/i;
const STRICT_NON_NEG_INT_RE = /^\d+$/;
const HARDLINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS', 'EACCES']);

export class DownloadStoreError extends Error {
  readonly statusCode: number;
  readonly code?: string;

  constructor(message: string, statusCode: number, code?: string) {
    super(message);
    this.name = 'DownloadStoreError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface DownloadStoreOptions {
  maxDownloadBytes?: number;
  maxChunkBytes?: number;
  maxConcurrentUploads?: number;
  maxProactiveCaptures?: number;
  /** How long to wait for the file system to report the full size of a written file. */
  sizeSettleTimeoutMs?: number;
  transferTtlMs?: number;
  sweepIntervalMs?: number;
}

export interface CreateTransferOptions {
  browserId: string;
  destPath?: string;
  preferredFilename?: string;
}

export interface TransferSlotHandle {
  id: string;
  browserId: string;
  destPath?: string;
  preferredFilename?: string;
  createdAt: number;
}

export interface CompletedTransfer {
  savedPath: string;
  filename: string;
  fileSize: number;
}

export interface CompletedCapture {
  captureId: string;
  savedPath: string;
  filename: string;
  fileSize: number;
}

export interface StreamUploadOptions {
  /**
   * When true (default), destroys the request stream immediately on byte-cap overflow.
   * HTTP servers can pass false so they can pause, flush a 413 response, and then destroy.
   */
  destroyOnOverflow?: boolean;
}

interface UploadSession {
  tmpPath?: string;
  writeStream?: fsSync.WriteStream;
  writeStreamError?: Error;
  nextSeq: number;
  bytesReceived: number;
  inFlight: boolean;
  abortController: AbortController;
  filenameHint?: string;
  lastActivityAt: number;
  countedOpen: boolean;
}

interface TransferRecord {
  id: string;
  browserId: string;
  destPath?: string;
  preferredFilename?: string;
  createdAt: number;
  lastActivityAt: number;
  state: 'pending' | 'uploading' | 'completed' | 'aborted';
  mode?: 'single' | 'chunked';
  upload?: UploadSession;
  completed?: CompletedTransfer;
}

interface OpenCaptureRecord {
  captureId: string;
  browserId: string;
  createdAt: number;
  upload: UploadSession;
}

interface ProactiveCaptureEntry {
  captureId: string;
  browserId: string;
  savedPath: string;
  filename: string;
  fileSize: number;
  mtimeMs: number;
  consumed: boolean;
  consuming: boolean;
}

/**
 * Resolves the default downloads directory: `DAVBLU_CHROME_DOWNLOADS_DIR`, the Downloads folder configured in
 * Windows (users often move it to another drive), or `~/Downloads`.
 */
export function resolveDefaultDownloadsDir(systemDir: () => string | undefined = windowsDownloadsDir): string {
  const override = process.env.DAVBLU_CHROME_DOWNLOADS_DIR?.trim();
  return override ? path.resolve(override) : (systemDir() ?? path.join(os.homedir(), 'Downloads'));
}

const SHELL_FOLDERS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
const DOWNLOADS_FOLDER_ID = '{374DE290-123F-4565-9164-39C4925E467B}';
let cachedWindowsDownloadsDir: { dir: string | undefined } | undefined;

function windowsDownloadsDir(): string | undefined {
  cachedWindowsDownloadsDir ??= { dir: process.platform === 'win32' ? queryWindowsDownloadsDir() : undefined };
  return cachedWindowsDownloadsDir.dir;
}

function queryWindowsDownloadsDir(): string | undefined {
  try {
    const output = execFileSync('reg.exe', ['query', SHELL_FOLDERS_KEY, '/v', DOWNLOADS_FOLDER_ID], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const dir = parseRegistryPath(output);
    // reg.exe prints in the console code page, so a non-ASCII path may come out garbled.
    return dir && fsSync.existsSync(dir) ? dir : undefined;
  } catch {
    return undefined; // The value is missing while the folder is at its default location.
  }
}

/** Reads the path from `reg query` output and expands `%VARIABLES%` in it. */
export function parseRegistryPath(output: string): string | undefined {
  const value = /\sREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(output)?.[1];
  return value?.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole);
}

/**
 * Sanitizes an untrusted filename for safe placement inside a target directory on Windows/POSIX.
 * Strips path segments, control & Windows-illegal characters, trailing dots/spaces, prefixes
 * Windows reserved device names (even with extensions), and caps length while preserving extension.
 */
export function sanitizeFilename(raw: string | undefined | null, fallback = 'download'): string {
  const safeFallback = sanitizeSingleSegment(fallback) || 'download';
  if (typeof raw !== 'string') return safeFallback;
  return sanitizeSingleSegment(raw) || safeFallback;
}

function sanitizeSingleSegment(raw: string): string {
  const noControl = raw.replace(CONTROL_CHARS_RE, '');
  // win32.basename splits on both '/' and '\\' on all platforms.
  const base = path.win32.basename(noControl);
  let name = base
    .replace(WINDOWS_ILLEGAL_CHARS_RE, '')
    .replace(LEADING_SPACES_RE, '')
    .replace(TRAILING_DOTS_SPACES_RE, '');

  if (!name) return '';

  if (WINDOWS_RESERVED_RE.test(name)) {
    name = `_${name}`;
  }

  if (name.length > MAX_FILENAME_LENGTH) {
    const ext = path.extname(name);
    if (ext.length > 0 && ext.length < MAX_FILENAME_LENGTH) {
      const maxStem = MAX_FILENAME_LENGTH - ext.length;
      const stem = name.slice(0, maxStem).replace(TRAILING_DOTS_SPACES_RE, '');
      name = stem ? `${stem}${ext}` : name.slice(0, MAX_FILENAME_LENGTH);
    } else {
      name = name.slice(0, MAX_FILENAME_LENGTH);
    }
    name = name.replace(TRAILING_DOTS_SPACES_RE, '');
    if (name && WINDOWS_RESERVED_RE.test(name)) {
      name = `_${name}`.slice(0, MAX_FILENAME_LENGTH).replace(TRAILING_DOTS_SPACES_RE, '');
    }
  }

  return name;
}

export class DownloadStore {
  private readonly maxDownloadBytes: number;
  private readonly maxChunkBytes: number;
  private readonly maxConcurrentUploads: number;
  private readonly maxProactiveCaptures: number;
  private readonly sizeSettleTimeoutMs: number;
  private readonly transferTtlMs: number;

  private readonly transfers = new Map<string, TransferRecord>();
  private readonly openCaptures = new Map<string, OpenCaptureRecord>();
  private readonly completedCaptures = new Map<string, ProactiveCaptureEntry>();

  private openUploadCount = 0;
  private sweepTimer?: NodeJS.Timeout;

  constructor(options: DownloadStoreOptions = {}) {
    this.maxDownloadBytes = options.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
    this.maxChunkBytes = options.maxChunkBytes ?? MAX_DOWNLOAD_CHUNK_BYTES;
    this.maxConcurrentUploads = options.maxConcurrentUploads ?? DEFAULT_MAX_CONCURRENT_UPLOADS;
    this.maxProactiveCaptures = options.maxProactiveCaptures ?? DEFAULT_MAX_PROACTIVE_CAPTURES;
    this.transferTtlMs = options.transferTtlMs ?? DEFAULT_TRANSFER_TTL_MS;
    this.sizeSettleTimeoutMs = options.sizeSettleTimeoutMs ?? DEFAULT_SIZE_SETTLE_TIMEOUT_MS;

    const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepExpired();
      }, sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  createTransfer(options: CreateTransferOptions): TransferSlotHandle {
    const now = Date.now();
    const record: TransferRecord = {
      id: randomUUID(),
      browserId: options.browserId,
      destPath: options.destPath,
      preferredFilename: options.preferredFilename,
      createdAt: now,
      lastActivityAt: now,
      state: 'pending',
    };
    this.transfers.set(record.id, record);
    return {
      id: record.id,
      browserId: record.browserId,
      destPath: record.destPath,
      preferredFilename: record.preferredFilename,
      createdAt: record.createdAt,
    };
  }

  getTransfer(transferId: string): TransferSlotHandle | undefined {
    const record = this.transfers.get(transferId);
    if (!record) return undefined;
    return {
      id: record.id,
      browserId: record.browserId,
      destPath: record.destPath,
      preferredFilename: record.preferredFilename,
      createdAt: record.createdAt,
    };
  }

  /** Returns and removes a completed transfer result, or `undefined` if not completed. */
  takeCompletedTransfer(transferId: string): CompletedTransfer | undefined {
    const record = this.transfers.get(transferId);
    if (!record || record.state !== 'completed' || !record.completed) return undefined;
    this.transfers.delete(transferId);
    return record.completed;
  }

  /**
   * Aborts a transfer slot if not already finalized.
   * Never deletes an already-committed destination file.
   */
  async abortTransfer(transferId: string): Promise<void> {
    const record = this.transfers.get(transferId);
    if (!record) return;
    if (record.state === 'completed') {
      this.transfers.delete(transferId);
      return;
    }
    record.state = 'aborted';
    this.transfers.delete(transferId);
    if (record.upload) {
      await this.cleanupUploadSession(record.upload);
    }
  }

  /** Cancels and removes temp files for all open transfers/captures owned by a browser. */
  async abortForBrowser(browserId: string): Promise<void> {
    const cleanups: Array<Promise<void>> = [];

    for (const [id, record] of this.transfers) {
      if (record.browserId !== browserId) continue;
      if (record.state === 'completed') continue;
      record.state = 'aborted';
      this.transfers.delete(id);
      if (record.upload) {
        cleanups.push(this.cleanupUploadSession(record.upload));
      }
    }

    for (const [captureId, capture] of this.openCaptures) {
      if (capture.browserId !== browserId) continue;
      this.openCaptures.delete(captureId);
      cleanups.push(this.cleanupUploadSession(capture.upload));
    }

    await Promise.all(cleanups);
  }

  /** Stops the TTL sweep timer and cleans up all open temporary upload files. */
  async dispose(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }

    const cleanups: Array<Promise<void>> = [];
    for (const [id, record] of this.transfers) {
      if (record.state !== 'completed') {
        record.state = 'aborted';
        if (record.upload) {
          cleanups.push(this.cleanupUploadSession(record.upload));
        }
      }
      this.transfers.delete(id);
    }

    for (const [captureId, capture] of this.openCaptures) {
      this.openCaptures.delete(captureId);
      cleanups.push(this.cleanupUploadSession(capture.upload));
    }

    this.completedCaptures.clear();
    await Promise.all(cleanups);
  }

  // --------------------------------------------------------------------------
  // Transfer HTTP upload handlers
  // --------------------------------------------------------------------------

  async handleTransferSingleShot(
    transferId: string,
    browserId: string,
    req: IncomingMessage,
    options: StreamUploadOptions = {},
  ): Promise<CompletedTransfer> {
    const record = this.requireTransferForBrowser(transferId, browserId);
    if (record.state !== 'pending') {
      throw new DownloadStoreError(
        `Transfer "${transferId}" is not accepting a single-shot upload (state: ${record.state})`,
        409,
        'TRANSFER_INVALID_STATE',
      );
    }

    const expectedBytes = this.parseExpectedBytesHeader(req.headers['x-davblu-expected-bytes']);
    const headerFilename = parseFilenameHeader(req.headers['x-davblu-filename']);
    const session = this.beginUploadSession(headerFilename);
    record.state = 'uploading';
    record.mode = 'single';
    record.upload = session;
    record.lastActivityAt = Date.now();
    session.inFlight = true;

    try {
      const targetDir = await this.prepareTargetDir(record.destPath);
      this.assertTransferSessionAlive(record, session);
      await this.ensureTempStream(session, targetDir);
      this.assertTransferSessionAlive(record, session);

      const written = await this.streamBodyIntoSession(req, session, options);
      session.bytesReceived += written;
      this.assertTransferSessionAlive(record, session);
      await closeWriteStream(session.writeStream);
      session.writeStream = undefined;
      this.assertTransferSessionAlive(record, session);

      this.verifyExpectedBytes(session.bytesReceived, expectedBytes);
      await this.verifyTempFileSize(session.tmpPath, session.bytesReceived);

      const finalName = sanitizeFilename(
        session.filenameHint ?? record.preferredFilename,
        'download',
      );
      const savedPath = await this.commitTempFile(
        session.tmpPath!,
        targetDir,
        record.destPath,
        finalName,
      );
      session.tmpPath = undefined;
      this.releaseOpenUploadCount(session);
      session.inFlight = false;

      const completed: CompletedTransfer = {
        savedPath,
        filename: path.basename(savedPath),
        fileSize: session.bytesReceived,
      };
      record.state = 'completed';
      record.completed = completed;
      record.upload = undefined;
      record.lastActivityAt = Date.now();
      return completed;
    } catch (error) {
      await this.failTransfer(record);
      throw error;
    }
  }

  async handleTransferChunk(
    transferId: string,
    browserId: string,
    req: IncomingMessage,
    options: StreamUploadOptions = {},
  ): Promise<{ bytesReceived: number }> {
    const record = this.requireTransferForBrowser(transferId, browserId);
    const seq = parseSeqHeader(req.headers['x-davblu-seq']);
    const headerFilename = parseFilenameHeader(req.headers['x-davblu-filename']);

    let session: UploadSession;
    if (record.state === 'pending') {
      if (seq !== 0) {
        throw new DownloadStoreError(
          `Expected chunk sequence 0 for transfer "${transferId}", got ${seq}`,
          409,
          'CHUNK_OUT_OF_ORDER',
        );
      }
      session = this.beginUploadSession(headerFilename);
      record.state = 'uploading';
      record.mode = 'chunked';
      record.upload = session;
    } else if (record.state === 'uploading' && record.mode === 'chunked' && record.upload) {
      session = record.upload;
      if (session.inFlight) {
        throw new DownloadStoreError(
          `A chunk upload is already in progress for transfer "${transferId}"`,
          409,
          'CHUNK_CONCURRENT',
        );
      }
      if (seq !== session.nextSeq) {
        throw new DownloadStoreError(
          `Expected chunk sequence ${session.nextSeq} for transfer "${transferId}", got ${seq}`,
          409,
          'CHUNK_OUT_OF_ORDER',
        );
      }
      if (headerFilename) session.filenameHint = headerFilename;
    } else {
      throw new DownloadStoreError(
        `Transfer "${transferId}" is not accepting chunks (state: ${record.state})`,
        409,
        'TRANSFER_INVALID_STATE',
      );
    }

    session.inFlight = true;
    const now = Date.now();
    session.lastActivityAt = now;
    record.lastActivityAt = now;

    try {
      const targetDir = await this.prepareTargetDir(record.destPath);
      this.assertTransferSessionAlive(record, session);
      await this.ensureTempStream(session, targetDir);
      this.assertTransferSessionAlive(record, session);

      const written = await this.streamBodyIntoSession(req, session, options);
      this.assertTransferSessionAlive(record, session);
      session.bytesReceived += written;
      session.nextSeq += 1;
      session.inFlight = false;
      const doneAt = Date.now();
      session.lastActivityAt = doneAt;
      record.lastActivityAt = doneAt;
      return { bytesReceived: session.bytesReceived };
    } catch (error) {
      await this.failTransfer(record);
      throw error;
    }
  }

  async handleTransferFinish(
    transferId: string,
    browserId: string,
    req: IncomingMessage,
  ): Promise<CompletedTransfer> {
    const record = this.requireTransferForBrowser(transferId, browserId);
    const expectedBytes = this.parseExpectedBytesHeader(req.headers['x-davblu-expected-bytes']);
    const headerFilename = parseFilenameHeader(req.headers['x-davblu-filename']);

    let session: UploadSession;
    if (record.state === 'pending') {
      // Allow finishing an empty (0-byte) chunked transfer with zero chunks.
      session = this.beginUploadSession(headerFilename);
      record.state = 'uploading';
      record.mode = 'chunked';
      record.upload = session;
    } else if (record.state === 'uploading' && record.mode === 'chunked' && record.upload) {
      session = record.upload;
      if (session.inFlight) {
        throw new DownloadStoreError(
          `Cannot finish transfer "${transferId}" while a chunk is still uploading`,
          409,
          'CHUNK_IN_FLIGHT',
        );
      }
      if (headerFilename) session.filenameHint = headerFilename;
    } else {
      throw new DownloadStoreError(
        `Transfer "${transferId}" cannot be finished (state: ${record.state})`,
        409,
        'TRANSFER_INVALID_STATE',
      );
    }

    session.inFlight = true;
    try {
      const targetDir = await this.prepareTargetDir(record.destPath);
      this.assertTransferSessionAlive(record, session);
      if (!session.tmpPath) {
        if (session.bytesReceived > 0) {
          throw new DownloadStoreError('Upload temporary file is missing', 409, 'TRANSFER_ABORTED');
        }
        await this.ensureTempStream(session, targetDir);
        this.assertTransferSessionAlive(record, session);
      }
      await closeWriteStream(session.writeStream);
      session.writeStream = undefined;
      this.assertTransferSessionAlive(record, session);

      this.verifyExpectedBytes(session.bytesReceived, expectedBytes);
      await this.verifyTempFileSize(session.tmpPath, session.bytesReceived);

      const finalName = sanitizeFilename(
        session.filenameHint ?? record.preferredFilename,
        'download',
      );
      const savedPath = await this.commitTempFile(
        session.tmpPath!,
        targetDir,
        record.destPath,
        finalName,
      );
      session.tmpPath = undefined;
      this.releaseOpenUploadCount(session);
      session.inFlight = false;

      const completed: CompletedTransfer = {
        savedPath,
        filename: path.basename(savedPath),
        fileSize: session.bytesReceived,
      };
      record.state = 'completed';
      record.completed = completed;
      record.upload = undefined;
      record.lastActivityAt = Date.now();
      return completed;
    } catch (error) {
      await this.failTransfer(record);
      throw error;
    }
  }

  async handleTransferAbort(transferId: string, browserId: string): Promise<void> {
    const record = this.requireTransferForBrowser(transferId, browserId);
    if (record.state === 'completed') {
      throw new DownloadStoreError(
        `Transfer "${transferId}" is already completed and cannot be aborted`,
        409,
        'TRANSFER_ALREADY_COMPLETED',
      );
    }
    await this.abortTransfer(transferId);
  }

  // --------------------------------------------------------------------------
  // Proactive capture HTTP upload handlers
  // --------------------------------------------------------------------------

  async handleCaptureSingleShot(
    browserId: string,
    req: IncomingMessage,
    options: StreamUploadOptions = {},
  ): Promise<CompletedCapture> {
    const expectedBytes = this.parseExpectedBytesHeader(req.headers['x-davblu-expected-bytes']);
    const headerFilename = parseFilenameHeader(req.headers['x-davblu-filename']);
    const session = this.beginUploadSession(headerFilename);
    const captureId = randomUUID();
    const openRecord: OpenCaptureRecord = {
      captureId,
      browserId,
      createdAt: Date.now(),
      upload: session,
    };
    this.openCaptures.set(captureId, openRecord);
    session.inFlight = true;

    try {
      const targetDir = await this.prepareTargetDir(undefined);
      this.assertCaptureSessionAlive(captureId, session);
      await this.ensureTempStream(session, targetDir);
      this.assertCaptureSessionAlive(captureId, session);

      const written = await this.streamBodyIntoSession(req, session, options);
      session.bytesReceived += written;
      this.assertCaptureSessionAlive(captureId, session);
      await closeWriteStream(session.writeStream);
      session.writeStream = undefined;
      this.assertCaptureSessionAlive(captureId, session);

      this.verifyExpectedBytes(session.bytesReceived, expectedBytes);
      await this.verifyTempFileSize(session.tmpPath, session.bytesReceived);

      const finalName = sanitizeFilename(session.filenameHint, 'download');
      const savedPath = await this.commitTempFile(session.tmpPath!, targetDir, undefined, finalName);
      session.tmpPath = undefined;
      this.releaseOpenUploadCount(session);
      this.openCaptures.delete(captureId);

      return await this.recordCompletedCapture(captureId, browserId, savedPath, session.bytesReceived);
    } catch (error) {
      this.openCaptures.delete(captureId);
      await this.cleanupUploadSession(session);
      throw error;
    }
  }

  initCaptureChunked(browserId: string, req: IncomingMessage): { captureId: string } {
    const headerFilename = parseFilenameHeader(req.headers['x-davblu-filename']);
    const session = this.beginUploadSession(headerFilename);
    const captureId = randomUUID();
    this.openCaptures.set(captureId, {
      captureId,
      browserId,
      createdAt: Date.now(),
      upload: session,
    });
    return { captureId };
  }

  async handleCaptureChunk(
    captureId: string,
    browserId: string,
    req: IncomingMessage,
    options: StreamUploadOptions = {},
  ): Promise<{ bytesReceived: number }> {
    const capture = this.requireOpenCaptureForBrowser(captureId, browserId);
    const seq = parseSeqHeader(req.headers['x-davblu-seq']);
    const headerFilename = parseFilenameHeader(req.headers['x-davblu-filename']);
    const { upload: session } = capture;

    if (session.inFlight) {
      throw new DownloadStoreError(
        `A chunk upload is already in progress for capture "${captureId}"`,
        409,
        'CHUNK_CONCURRENT',
      );
    }
    if (seq !== session.nextSeq) {
      throw new DownloadStoreError(
        `Expected chunk sequence ${session.nextSeq} for capture "${captureId}", got ${seq}`,
        409,
        'CHUNK_OUT_OF_ORDER',
      );
    }
    if (headerFilename) session.filenameHint = headerFilename;

    session.inFlight = true;
    session.lastActivityAt = Date.now();

    try {
      const targetDir = await this.prepareTargetDir(undefined);
      this.assertCaptureSessionAlive(captureId, session);
      await this.ensureTempStream(session, targetDir);
      this.assertCaptureSessionAlive(captureId, session);

      const written = await this.streamBodyIntoSession(req, session, options);
      this.assertCaptureSessionAlive(captureId, session);
      session.bytesReceived += written;
      session.nextSeq += 1;
      session.inFlight = false;
      session.lastActivityAt = Date.now();
      return { bytesReceived: session.bytesReceived };
    } catch (error) {
      this.openCaptures.delete(captureId);
      await this.cleanupUploadSession(session);
      throw error;
    }
  }

  async handleCaptureFinish(
    captureId: string,
    browserId: string,
    req: IncomingMessage,
  ): Promise<CompletedCapture> {
    const capture = this.requireOpenCaptureForBrowser(captureId, browserId);
    const expectedBytes = this.parseExpectedBytesHeader(req.headers['x-davblu-expected-bytes']);
    const headerFilename = parseFilenameHeader(req.headers['x-davblu-filename']);
    const { upload: session } = capture;

    if (session.inFlight) {
      throw new DownloadStoreError(
        `Cannot finish capture "${captureId}" while a chunk is still uploading`,
        409,
        'CHUNK_IN_FLIGHT',
      );
    }
    if (headerFilename) session.filenameHint = headerFilename;

    session.inFlight = true;
    try {
      const targetDir = await this.prepareTargetDir(undefined);
      this.assertCaptureSessionAlive(captureId, session);
      if (!session.tmpPath) {
        if (session.bytesReceived > 0) {
          throw new DownloadStoreError('Capture temporary file is missing', 409, 'CAPTURE_ABORTED');
        }
        await this.ensureTempStream(session, targetDir);
        this.assertCaptureSessionAlive(captureId, session);
      }
      await closeWriteStream(session.writeStream);
      session.writeStream = undefined;
      this.assertCaptureSessionAlive(captureId, session);

      this.verifyExpectedBytes(session.bytesReceived, expectedBytes);
      await this.verifyTempFileSize(session.tmpPath, session.bytesReceived);

      const finalName = sanitizeFilename(session.filenameHint, 'download');
      const savedPath = await this.commitTempFile(session.tmpPath!, targetDir, undefined, finalName);
      session.tmpPath = undefined;
      this.releaseOpenUploadCount(session);
      this.openCaptures.delete(captureId);

      return await this.recordCompletedCapture(captureId, browserId, savedPath, session.bytesReceived);
    } catch (error) {
      this.openCaptures.delete(captureId);
      await this.cleanupUploadSession(session);
      throw error;
    }
  }

  async handleCaptureAbort(captureId: string, browserId: string): Promise<void> {
    const capture = this.requireOpenCaptureForBrowser(captureId, browserId);
    this.openCaptures.delete(captureId);
    await this.cleanupUploadSession(capture.upload);
  }

  /**
   * Moves (default) or copies a single-consumption proactive capture into `destPath`.
   * Verifies ownership, unconsumed state, and unchanged file stats before moving/copying.
   */
  async consumeProactiveCapture(
    captureId: string,
    browserId: string,
    destPath: string,
    move = true,
  ): Promise<string> {
    const entry = this.completedCaptures.get(captureId);
    if (!entry) {
      throw new DownloadStoreError(
        `Unknown or expired download capture: ${captureId}`,
        404,
        'CAPTURE_NOT_FOUND',
      );
    }
    if (entry.browserId !== browserId) {
      throw new DownloadStoreError(
        `Download capture "${captureId}" belongs to a different browser session`,
        403,
        'BROWSER_MISMATCH',
      );
    }
    if (entry.consumed || entry.consuming) {
      throw new DownloadStoreError(
        `Download capture "${captureId}" was already consumed`,
        409,
        'CAPTURE_ALREADY_CONSUMED',
      );
    }

    // Atomically lock consumption before any await so concurrent callers cannot race.
    entry.consuming = true;
    try {
      const destination = path.resolve(destPath);
      const destStats = await statOrUndefined(destination);
      if (destStats?.isDirectory()) {
        throw new DownloadStoreError(
          `Destination path is an existing directory: ${destination}`,
          400,
          'DEST_IS_DIRECTORY',
        );
      }

      const sourceStats = await statOrUndefined(entry.savedPath);
      if (!sourceStats || !sourceStats.isFile()) {
        throw new DownloadStoreError(
          `Captured download file no longer exists: ${entry.savedPath}`,
          409,
          'CAPTURE_MISSING',
        );
      }
      if (sourceStats.size !== entry.fileSize || sourceStats.mtimeMs !== entry.mtimeMs) {
        throw new DownloadStoreError(
          `Captured download file was modified externally: ${entry.savedPath}`,
          409,
          'CAPTURE_MODIFIED',
        );
      }

      if (path.resolve(entry.savedPath) === destination) {
        entry.consumed = true;
        return destination;
      }

      await fs.mkdir(path.dirname(destination), { recursive: true });
      if (!move) {
        await fs.copyFile(entry.savedPath, destination);
        entry.consumed = true;
        return destination;
      }

      try {
        await fs.rename(entry.savedPath, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        await fs.copyFile(entry.savedPath, destination);
        await fs.unlink(entry.savedPath);
      }
      entry.consumed = true;
      return destination;
    } finally {
      entry.consuming = false;
    }
  }

  // --------------------------------------------------------------------------
  // Internal helpers
  // --------------------------------------------------------------------------

  private requireTransferForBrowser(transferId: string, browserId: string): TransferRecord {
    const record = this.transfers.get(transferId);
    if (!record) {
      throw new DownloadStoreError(`Unknown transfer: ${transferId}`, 404, 'TRANSFER_NOT_FOUND');
    }
    if (record.browserId !== browserId) {
      throw new DownloadStoreError(
        `Transfer "${transferId}" belongs to a different browser session`,
        403,
        'BROWSER_MISMATCH',
      );
    }
    return record;
  }

  private requireOpenCaptureForBrowser(captureId: string, browserId: string): OpenCaptureRecord {
    const capture = this.openCaptures.get(captureId);
    if (!capture) {
      throw new DownloadStoreError(`Unknown open capture: ${captureId}`, 404, 'CAPTURE_NOT_FOUND');
    }
    if (capture.browserId !== browserId) {
      throw new DownloadStoreError(
        `Capture "${captureId}" belongs to a different browser session`,
        403,
        'BROWSER_MISMATCH',
      );
    }
    return capture;
  }

  private beginUploadSession(filenameHint?: string): UploadSession {
    if (this.openUploadCount >= this.maxConcurrentUploads) {
      throw new DownloadStoreError(
        `Too many concurrent download uploads (limit ${this.maxConcurrentUploads})`,
        429,
        'TOO_MANY_UPLOADS',
      );
    }
    this.openUploadCount += 1;
    return {
      nextSeq: 0,
      bytesReceived: 0,
      inFlight: false,
      abortController: new AbortController(),
      filenameHint,
      lastActivityAt: Date.now(),
      countedOpen: true,
    };
  }

  private releaseOpenUploadCount(session: UploadSession): void {
    if (!session.countedOpen) return;
    session.countedOpen = false;
    this.openUploadCount = Math.max(0, this.openUploadCount - 1);
  }

  private async failTransfer(record: TransferRecord): Promise<void> {
    record.state = 'aborted';
    this.transfers.delete(record.id);
    if (record.upload) {
      const upload = record.upload;
      record.upload = undefined;
      await this.cleanupUploadSession(upload);
    }
  }

  private async cleanupUploadSession(session: UploadSession): Promise<void> {
    this.releaseOpenUploadCount(session);
    session.inFlight = false;
    session.abortController.abort();
    const ws = session.writeStream;
    session.writeStream = undefined;
    if (ws) {
      await destroyWriteStream(ws);
    }
    const tmpPath = session.tmpPath;
    session.tmpPath = undefined;
    if (tmpPath) {
      await safeUnlink(tmpPath);
    }
  }

  private async prepareTargetDir(destPath: string | undefined): Promise<string> {
    if (destPath !== undefined) {
      const resolvedDest = path.resolve(destPath);
      const stats = await statOrUndefined(resolvedDest);
      if (stats?.isDirectory()) {
        throw new DownloadStoreError(
          `Destination path is an existing directory: ${resolvedDest}`,
          400,
          'DEST_IS_DIRECTORY',
        );
      }
      const dir = path.dirname(resolvedDest);
      await fs.mkdir(dir, { recursive: true });
      return dir;
    }
    const dir = resolveDefaultDownloadsDir();
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  private assertTransferSessionAlive(record: TransferRecord, session: UploadSession): void {
    if (session.writeStreamError) throw session.writeStreamError;
    if (
      record.state === 'aborted' ||
      session.abortController.signal.aborted ||
      this.transfers.get(record.id) !== record
    ) {
      throw new DownloadStoreError(`Transfer "${record.id}" was aborted`, 409, 'TRANSFER_ABORTED');
    }
  }

  private assertCaptureSessionAlive(captureId: string, session: UploadSession): void {
    if (session.writeStreamError) throw session.writeStreamError;
    if (session.abortController.signal.aborted || !this.openCaptures.has(captureId)) {
      throw new DownloadStoreError(`Capture "${captureId}" was aborted`, 409, 'CAPTURE_ABORTED');
    }
  }

  private async verifyTempFileSize(tmpPath: string | undefined, expectedBytes: number): Promise<void> {
    if (!tmpPath) {
      throw new DownloadStoreError('Upload temporary file is missing', 409, 'TRANSFER_ABORTED');
    }
    let stats = await statOrUndefined(tmpPath);
    const deadline = Date.now() + this.sizeSettleTimeoutMs;
    while (stats?.isFile() && stats.size !== expectedBytes && Date.now() < deadline) {
      await sleep(SIZE_SETTLE_POLL_MS);
      stats = await statOrUndefined(tmpPath);
    }
    if (!stats || !stats.isFile()) {
      throw new DownloadStoreError('Upload temporary file was removed before commit', 409, 'TRANSFER_ABORTED');
    }
    if (stats.size !== expectedBytes) {
      throw new DownloadStoreError(
        `Temporary file size mismatch: expected ${expectedBytes} bytes on disk, found ${stats.size}`,
        409,
        'BYTES_MISMATCH',
      );
    }
  }

  private async ensureTempStream(session: UploadSession, targetDir: string): Promise<void> {
    if (session.writeStreamError) throw session.writeStreamError;
    if (session.writeStream && session.tmpPath) return;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const tmpPath = path.join(targetDir, `.${randomBytes(4).toString('hex')}.davblu.tmp`);
      try {
        const ws = await openExclusiveWriteStream(tmpPath);
        // Permanent session-lifetime error listener so async disk errors between chunks never crash Node.
        ws.on('error', (err) => {
          session.writeStreamError ??= err;
        });
        session.tmpPath = tmpPath;
        session.writeStream = ws;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 3) continue;
        throw error;
      }
    }
  }

  private parseExpectedBytesHeader(header: string | string[] | undefined): number | undefined {
    if (header === undefined) return undefined;
    if (Array.isArray(header) || !STRICT_NON_NEG_INT_RE.test(header)) {
      throw new DownloadStoreError(
        'Invalid X-DavBlu-Expected-Bytes header: must be a non-negative integer',
        400,
        'INVALID_HEADER',
      );
    }
    const parsed = Number(header);
    if (!Number.isSafeInteger(parsed)) {
      throw new DownloadStoreError(
        'Invalid X-DavBlu-Expected-Bytes header: exceeds safe integer range',
        400,
        'INVALID_HEADER',
      );
    }
    if (parsed > this.maxDownloadBytes) {
      throw new DownloadStoreError(
        `Expected download size ${parsed} exceeds limit ${this.maxDownloadBytes}`,
        413,
        'DOWNLOAD_TOO_LARGE',
      );
    }
    return parsed;
  }

  private verifyExpectedBytes(actual: number, expected: number | undefined): void {
    if (expected !== undefined && actual !== expected) {
      throw new DownloadStoreError(
        `Byte count mismatch: expected ${expected} bytes, received ${actual}`,
        400,
        'BYTES_MISMATCH',
      );
    }
  }

  private async streamBodyIntoSession(
    req: IncomingMessage,
    session: UploadSession,
    options: StreamUploadOptions,
  ): Promise<number> {
    const ws = session.writeStream;
    if (!ws) {
      throw new DownloadStoreError('Upload temp stream is not open', 500, 'INTERNAL_ERROR');
    }

    const remainingTotal = this.maxDownloadBytes - session.bytesReceived;
    const destroyOnOverflow = options.destroyOnOverflow !== false;

    // Fast-fail via Content-Length before reading any body bytes.
    const rawLength = req.headers['content-length'];
    if (typeof rawLength === 'string' && STRICT_NON_NEG_INT_RE.test(rawLength)) {
      const declared = Number(rawLength);
      if (declared > this.maxChunkBytes) {
        req.pause();
        if (destroyOnOverflow) req.destroy();
        throw new DownloadStoreError(
          `Upload chunk size ${declared} exceeds limit ${this.maxChunkBytes}`,
          413,
          'CHUNK_TOO_LARGE',
        );
      }
      if (declared > remainingTotal) {
        req.pause();
        if (destroyOnOverflow) req.destroy();
        throw new DownloadStoreError(
          `Cumulative download size exceeds limit ${this.maxDownloadBytes}`,
          413,
          'DOWNLOAD_TOO_LARGE',
        );
      }
    }

    if (session.writeStreamError) {
      throw session.writeStreamError;
    }
    if (req.destroyed) {
      throw new DownloadStoreError('Upload request was aborted by client', 400, 'CLIENT_ABORTED');
    }
    if (req.readableEnded) {
      return 0;
    }

    return new Promise<number>((resolve, reject) => {
      let chunkBytes = 0;
      let settled = false;
      let pausedForDrain = false;

      const cleanupListeners = (): void => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('aborted', onAborted);
        req.off('close', onClose);
        req.off('error', onReqError);
        ws.off('error', onWsError);
        ws.off('drain', onDrain);
        session.abortController.signal.removeEventListener('abort', onAbortSignal);
      };

      const fail = (err: Error, overflow = false): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        req.pause();
        if (!overflow || destroyOnOverflow) {
          req.destroy();
        }
        reject(err);
      };

      const onDrain = (): void => {
        if (settled || !pausedForDrain) return;
        pausedForDrain = false;
        req.resume();
      };

      const onData = (rawChunk: Buffer | string): void => {
        if (settled) return;
        const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk;
        chunkBytes += chunk.length;

        if (chunkBytes > this.maxChunkBytes) {
          fail(
            new DownloadStoreError(
              `Upload chunk exceeds limit ${this.maxChunkBytes}`,
              413,
              'CHUNK_TOO_LARGE',
            ),
            true,
          );
          return;
        }
        if (chunkBytes > remainingTotal) {
          fail(
            new DownloadStoreError(
              `Cumulative download size exceeds limit ${this.maxDownloadBytes}`,
              413,
              'DOWNLOAD_TOO_LARGE',
            ),
            true,
          );
          return;
        }

        const ok = ws.write(chunk);
        if (!ok) {
          pausedForDrain = true;
          req.pause();
        }
      };

      const onEnd = (): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (session.writeStreamError) {
          reject(session.writeStreamError);
          return;
        }
        if (pausedForDrain) {
          let drainSettled = false;
          const finishDrain = (err?: Error): void => {
            if (drainSettled) return;
            drainSettled = true;
            ws.off('drain', onFinalDrain);
            ws.off('error', onFinalError);
            ws.off('close', onFinalClose);
            session.abortController.signal.removeEventListener('abort', onFinalAbort);
            if (err) reject(err);
            else resolve(chunkBytes);
          };
          const onFinalDrain = (): void => finishDrain(session.writeStreamError);
          const onFinalError = (err: Error): void => finishDrain(err);
          const onFinalClose = (): void =>
            finishDrain(
              session.writeStreamError ??
                new DownloadStoreError('Upload stream closed before draining', 409, 'TRANSFER_ABORTED'),
            );
          const onFinalAbort = (): void =>
            finishDrain(new DownloadStoreError('Download transfer was aborted', 409, 'TRANSFER_ABORTED'));
          ws.once('drain', onFinalDrain);
          ws.once('error', onFinalError);
          ws.once('close', onFinalClose);
          session.abortController.signal.addEventListener('abort', onFinalAbort, { once: true });
        } else {
          resolve(chunkBytes);
        }
      };

      const onAborted = (): void => {
        fail(new DownloadStoreError('Upload request was aborted by client', 400, 'CLIENT_ABORTED'));
      };

      const onClose = (): void => {
        if (!settled && !req.complete) {
          fail(
            new DownloadStoreError(
              'Upload request closed before completion',
              400,
              'CLIENT_ABORTED',
            ),
          );
        }
      };

      const onReqError = (err: Error): void => {
        fail(err);
      };

      const onWsError = (err: Error): void => {
        fail(err);
      };

      const onAbortSignal = (): void => {
        fail(new DownloadStoreError('Download transfer was aborted', 409, 'TRANSFER_ABORTED'));
      };

      if (session.abortController.signal.aborted) {
        onAbortSignal();
        return;
      }

      session.abortController.signal.addEventListener('abort', onAbortSignal, { once: true });
      ws.on('error', onWsError);
      ws.on('drain', onDrain);
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('aborted', onAborted);
      req.on('close', onClose);
      req.on('error', onReqError);
    });
  }

  private async commitTempFile(
    tmpPath: string,
    targetDir: string,
    destPath: string | undefined,
    sanitizedFilename: string,
  ): Promise<string> {
    if (destPath !== undefined) {
      const destination = path.resolve(destPath);
      const stats = await statOrUndefined(destination);
      if (stats?.isDirectory()) {
        throw new DownloadStoreError(
          `Destination path is an existing directory: ${destination}`,
          400,
          'DEST_IS_DIRECTORY',
        );
      }
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.rename(tmpPath, destination);
      return destination;
    }

    return placeUniqueAtomically(tmpPath, targetDir, sanitizedFilename);
  }

  private async recordCompletedCapture(
    captureId: string,
    browserId: string,
    savedPath: string,
    fileSize: number,
  ): Promise<CompletedCapture> {
    const stats = await fs.stat(savedPath);
    const filename = path.basename(savedPath);

    while (this.completedCaptures.size >= this.maxProactiveCaptures) {
      const oldestKey = this.completedCaptures.keys().next().value;
      if (oldestKey === undefined) break;
      this.completedCaptures.delete(oldestKey);
    }

    this.completedCaptures.set(captureId, {
      captureId,
      browserId,
      savedPath,
      filename,
      fileSize: stats.size,
      mtimeMs: stats.mtimeMs,
      consumed: false,
      consuming: false,
    });

    return { captureId, savedPath, filename, fileSize };
  }

  private async sweepExpired(): Promise<void> {
    const cutoff = Date.now() - this.transferTtlMs;
    const cleanups: Array<Promise<void>> = [];

    for (const [id, record] of this.transfers) {
      if (record.upload?.inFlight) continue;
      if (record.lastActivityAt > cutoff) continue;
      if (record.state === 'completed') {
        this.transfers.delete(id);
        continue;
      }
      record.state = 'aborted';
      this.transfers.delete(id);
      if (record.upload) {
        cleanups.push(this.cleanupUploadSession(record.upload));
      }
    }

    for (const [captureId, capture] of this.openCaptures) {
      if (capture.upload.inFlight) continue;
      if (capture.upload.lastActivityAt > cutoff) continue;
      this.openCaptures.delete(captureId);
      cleanups.push(this.cleanupUploadSession(capture.upload));
    }

    await Promise.all(cleanups);
  }
}

async function placeUniqueAtomically(
  tmpPath: string,
  targetDir: string,
  sanitizedFilename: string,
): Promise<string> {
  const ext = path.extname(sanitizedFilename);
  const stem = ext ? sanitizedFilename.slice(0, -ext.length) : sanitizedFilename;
  let useWxFallback = false;

  for (let attempt = 0; attempt <= MAX_UNIQUE_ATTEMPTS; attempt += 1) {
    const candidateName =
      attempt === 0
        ? sanitizedFilename
        : attempt < MAX_UNIQUE_ATTEMPTS
          ? `${stem} (${attempt})${ext}`
          : `${stem} (${randomBytes(4).toString('hex')})${ext}`;
    const candidatePath = path.join(targetDir, candidateName);

    if (!useWxFallback) {
      try {
        await fs.link(tmpPath, candidatePath);
        await safeUnlink(tmpPath);
        return candidatePath;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') continue;
        if (code && HARDLINK_FALLBACK_CODES.has(code)) {
          useWxFallback = true;
        } else {
          throw error;
        }
      }
    }

    // Fallback when hardlinks are unsupported on the target filesystem.
    try {
      const fh = await fs.open(candidatePath, 'wx');
      await fh.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      await fs.rename(tmpPath, candidatePath);
      return candidatePath;
    } catch (error) {
      await safeUnlink(candidatePath);
      throw error;
    }
  }

  throw new DownloadStoreError(
    `Could not allocate a unique filename in ${targetDir}`,
    500,
    'UNIQUE_NAME_EXHAUSTED',
  );
}

function parseSeqHeader(header: string | string[] | undefined): number {
  if (typeof header !== 'string' || !STRICT_NON_NEG_INT_RE.test(header)) {
    throw new DownloadStoreError(
      'Missing or invalid X-DavBlu-Seq header: must be a non-negative integer',
      400,
      'INVALID_SEQ',
    );
  }
  const parsed = Number(header);
  if (!Number.isSafeInteger(parsed)) {
    throw new DownloadStoreError('X-DavBlu-Seq exceeds safe integer range', 400, 'INVALID_SEQ');
  }
  return parsed;
}

function parseFilenameHeader(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (Array.isArray(header)) {
    throw new DownloadStoreError('Duplicate X-DavBlu-Filename header', 400, 'INVALID_HEADER');
  }
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function openExclusiveWriteStream(filePath: string): Promise<fsSync.WriteStream> {
  return new Promise((resolve, reject) => {
    const ws = fsSync.createWriteStream(filePath, { flags: 'wx' });
    const onOpen = (): void => {
      ws.off('error', onError);
      resolve(ws);
    };
    const onError = (err: Error): void => {
      ws.off('open', onOpen);
      reject(err);
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
  });
}

function closeWriteStream(ws: fsSync.WriteStream | undefined): Promise<void> {
  if (!ws || ws.closed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onClose = (): void => {
      ws.off('error', onError);
      resolve();
    };
    const onError = (err: Error): void => {
      ws.off('close', onClose);
      reject(err);
    };
    ws.once('close', onClose);
    ws.once('error', onError);
    ws.end();
  });
}

function destroyWriteStream(ws: fsSync.WriteStream): Promise<void> {
  if (ws.closed) return Promise.resolve();
  return new Promise((resolve) => {
    ws.on('error', () => undefined);
    ws.once('close', () => resolve());
    ws.destroy();
  });
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      // Best-effort cleanup; ignore transient unlink errors during teardown.
    }
  }
}

async function statOrUndefined(filePath: string): Promise<Stats | undefined> {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}
