import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { HttpError } from './http.ts';

export const DEFAULT_LOG_LINES = 200;
export const MAX_LOG_LINES = 500;
export const MAX_LOG_BYTES = 256 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export type OpencodeLogTruncation = 'lines' | 'bytes' | null;

export interface OpencodeLog {
  lines: string[];
  lineCount: number;
  requestedLines: number;
  maxLines: number;
  maxBytes: number;
  truncated: boolean;
  truncatedBy: OpencodeLogTruncation;
  empty: boolean;
}

export function validateWorkspaceId(id: string): string {
  const value = id.trim();
  if (
    !value ||
    value.length > 128 ||
    value === '.' ||
    value === '..' ||
    value === '_cache' ||
    /[\\/]/.test(value) ||
    /\p{Cc}/u.test(value)
  ) {
    throw new HttpError(400, 'Invalid workspace id.');
  }
  return value;
}

export function opencodeLogPath(workspaceRoot: string, id: string): string {
  return join(workspaceRoot, validateWorkspaceId(id), 'opencode', 'log', 'opencode.log');
}

export function parseLogLines(value: string | null): number {
  if (value === null || value === '') return DEFAULT_LOG_LINES;
  if (!/^\d+$/.test(value)) {
    throw new HttpError(400, `lines must be an integer between 1 and ${MAX_LOG_LINES}.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LOG_LINES) {
    throw new HttpError(400, `lines must be an integer between 1 and ${MAX_LOG_LINES}.`);
  }
  return parsed;
}

function missingOrUnsafe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

function isWithin(root: string, target: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target === root || target.startsWith(prefix);
}

async function safeLstat(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (missingOrUnsafe(error)) return null;
    throw error;
  }
}

async function safeRealpath(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (missingOrUnsafe(error)) return null;
    throw error;
  }
}

/**
 * Resolves the log path only when every component below the workspace root is a
 * real directory/file (no symlinks) and the resolved file stays under the
 * workspace's opencode directory.
 */
interface SafeLogFile {
  path: string;
  dev: number;
  ino: number;
}

async function safeOpencodeLogPath(workspaceRoot: string, id: string): Promise<SafeLogFile | null> {
  const workspaceDir = join(workspaceRoot, validateWorkspaceId(id));
  const opencodeDir = join(workspaceDir, 'opencode');
  const logDir = join(opencodeDir, 'log');
  const file = join(logDir, 'opencode.log');
  const components = [
    [workspaceDir, 'directory'],
    [opencodeDir, 'directory'],
    [logDir, 'directory'],
    [file, 'file'],
  ] as const;
  let fileInfo: Stats | null = null;
  for (const [path, kind] of components) {
    const info = await safeLstat(path);
    if (!info || info.isSymbolicLink()) return null;
    if (kind === 'directory' ? !info.isDirectory() : !info.isFile()) return null;
    if (kind === 'file') fileInfo = info;
  }
  if (!fileInfo) return null;
  const opencodeReal = await safeRealpath(opencodeDir);
  const fileReal = await safeRealpath(file);
  if (!opencodeReal || !fileReal || !isWithin(opencodeReal, fileReal)) return null;
  return { path: fileReal, dev: fileInfo.dev, ino: fileInfo.ino };
}

function newlineCount(buffer: Buffer): number {
  let count = 0;
  for (const byte of buffer) {
    if (byte === 0x0a) count += 1;
  }
  return count;
}

/**
 * Reads the tail of the workspace OpenCode log. This is deliberately
 * file-based so it also works while the workspace container is stopped.
 * Missing or unsafe paths return null; invalid ids throw a 400.
 */
export async function readOpencodeLog(
  workspaceRoot: string,
  id: string,
  requestedLines: number = DEFAULT_LOG_LINES,
): Promise<OpencodeLog | null> {
  if (!Number.isInteger(requestedLines) || requestedLines < 1 || requestedLines > MAX_LOG_LINES) {
    throw new HttpError(400, `lines must be an integer between 1 and ${MAX_LOG_LINES}.`);
  }
  const file = await safeOpencodeLogPath(workspaceRoot, id);
  if (!file) return null;

  let handle;
  try {
    // O_NOFOLLOW closes the final-component race; fstat below confirms the fd
    // is the same regular file that was validated before opening.
    handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (missingOrUnsafe(error)) return null;
    throw error;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino) return null;

    const base = {
      requestedLines,
      maxLines: MAX_LOG_LINES,
      maxBytes: MAX_LOG_BYTES,
    };
    if (info.size === 0) {
      return { ...base, lines: [], lineCount: 0, truncated: false, truncatedBy: null, empty: true };
    }

    let position = info.size;
    let buffer = Buffer.alloc(0);
    let truncatedBy: OpencodeLogTruncation = null;
    while (position > 0) {
      const readSize = Math.min(READ_CHUNK_BYTES, position);
      const start = position - readSize;
      const chunk = Buffer.allocUnsafe(readSize);
      let filled = 0;
      while (filled < readSize) {
        const { bytesRead } = await handle.read(chunk, filled, readSize - filled, start + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled === 0) break;
      position = start;
      // Only the bytes actually read are prepended; allocUnsafe trailing bytes
      // must never leak into the response.
      buffer = Buffer.concat([chunk.subarray(0, filled), buffer]);
      if (newlineCount(buffer) > requestedLines) {
        if (truncatedBy === null) truncatedBy = 'lines';
        break;
      }
      if (buffer.length >= MAX_LOG_BYTES + READ_CHUNK_BYTES) {
        truncatedBy = 'bytes';
        break;
      }
    }
    if (position > 0 && truncatedBy === null) truncatedBy = 'lines';

    let text = buffer.toString('utf8');
    if (position > 0) {
      // We started in the middle of a line; drop that partial line.
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : '';
    }
    if (Buffer.byteLength(text) > MAX_LOG_BYTES) {
      truncatedBy = 'bytes';
      const bytes = Buffer.from(text, 'utf8');
      text = bytes.subarray(bytes.length - MAX_LOG_BYTES).toString('utf8');
      const newline = text.indexOf('\n');
      if (newline >= 0) text = text.slice(newline + 1);
    }

    let lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (lines.length > requestedLines) {
      lines = lines.slice(-requestedLines);
      if (truncatedBy === null) truncatedBy = 'lines';
    }
    return {
      ...base,
      lines,
      lineCount: lines.length,
      truncated: truncatedBy !== null,
      truncatedBy,
      empty: lines.length === 0,
    };
  } finally {
    await handle.close();
  }
}
