import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_DROP_FILE_BYTES, type DropFilePayload } from '@davblu/chrome-shared';

const DOWNLOAD_SETTLE_TIMEOUT_MS = 3_000;
const DOWNLOAD_POLL_INTERVAL_MS = 100;
const PARTIAL_DOWNLOAD_SUFFIX = '.crdownload';

const MIME_TYPES: Record<string, string> = {
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  // Text & data
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.pdf': 'application/pdf',
  // Archives
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  // Video
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  // Office
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.rtf': 'application/rtf',
};

/** Resolves every path to an absolute one and ensures it is an existing file. */
export async function validateUploadPaths(paths: string[]): Promise<string[]> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('upload_file requires a non-empty "paths" array of local file paths.');
  }
  return Promise.all(
    paths.map(async (inputPath) => {
      if (typeof inputPath !== 'string' || inputPath.trim() === '') {
        throw new Error('Upload paths must be non-empty strings.');
      }
      const resolved = path.resolve(inputPath);
      const stats = await statOrUndefined(resolved);
      if (!stats) throw new Error(`Upload file not found: ${resolved}`);
      if (!stats.isFile()) throw new Error(`Upload path is not a file: ${resolved}`);
      return resolved;
    }),
  );
}

/** Reads files into base64 payloads for synthetic DataTransfer drops. */
export async function readFilesForDrop(paths: string[]): Promise<DropFilePayload[]> {
  const resolvedPaths = await validateUploadPaths(paths);
  // Check every size before reading anything into memory.
  for (const filePath of resolvedPaths) {
    const { size } = await fs.stat(filePath);
    if (size > MAX_DROP_FILE_BYTES) {
      throw new Error(
        `File is too large for drop upload: ${filePath} is ${size} bytes (limit ${MAX_DROP_FILE_BYTES}). ` +
          'Use mode "input" or "chooser" instead.',
      );
    }
  }
  return Promise.all(
    resolvedPaths.map(async (filePath) => ({
      name: path.basename(filePath),
      mimeType: MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      base64: await fs.readFile(filePath, 'base64'),
    })),
  );
}

/** Copies (or moves) a finished browser download to `destPath`, replacing any existing file. */
export async function finalizeDownload(
  browserPath: string,
  destPath: string,
  move = false,
): Promise<string> {
  const source = await waitForSettledDownload(path.resolve(browserPath));
  const destination = path.resolve(destPath);
  if (source === destination) return destination;

  await fs.mkdir(path.dirname(destination), { recursive: true });
  if (!move) {
    await fs.copyFile(source, destination);
    return destination;
  }
  try {
    await fs.rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await fs.copyFile(source, destination);
    await fs.unlink(source);
  }
  return destination;
}

export async function saveBase64ToFile(base64: string, savePath: string): Promise<string> {
  const destination = path.resolve(savePath);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, Buffer.from(base64, 'base64'));
  return destination;
}

/**
 * The final name can exist before its content does (an empty placeholder next to a
 * `.crdownload` file), so existence alone does not mean the download is ready:
 * also require a steady size between polls and no partial sibling.
 */
async function waitForSettledDownload(browserPath: string): Promise<string> {
  const finalPath = browserPath.endsWith(PARTIAL_DOWNLOAD_SUFFIX)
    ? browserPath.slice(0, -PARTIAL_DOWNLOAD_SUFFIX.length)
    : browserPath;
  const deadline = Date.now() + DOWNLOAD_SETTLE_TIMEOUT_MS;
  let previousSize: number | undefined;

  for (;;) {
    const stats = await statOrUndefined(finalPath);
    const size = stats?.isFile() ? stats.size : undefined;
    const isStable = size !== undefined && size === previousSize;
    const hasPartial = (await statOrUndefined(finalPath + PARTIAL_DOWNLOAD_SUFFIX)) !== undefined;
    if (isStable && !hasPartial) return finalPath;

    if (Date.now() >= deadline) {
      // A partial that outlives the wait next to real content is an unrelated leftover.
      if (isStable && size > 0) return finalPath;
      throw new Error(
        size === undefined
          ? `Downloaded file not found: ${finalPath}`
          : `Downloaded file is still being written: ${finalPath}`,
      );
    }
    previousSize = size;
    await delay(DOWNLOAD_POLL_INTERVAL_MS);
  }
}

async function statOrUndefined(filePath: string): Promise<Stats | undefined> {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}
