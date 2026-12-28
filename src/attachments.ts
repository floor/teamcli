// Private per-seat message attachments: validation, filename sanitization, framed streaming I/O,
// and atomic 0700/0600 storage outside any worktree on the destination machine.
//
// Security model:
// - Sender CLI reads local regular files with O_NOFOLLOW (never a daemon file-read oracle).
// - File bytes travel in bounded binary chunks over the daemon Unix socket or SSH stdin (never argv).
// - Count (<= 10) and size (<= 20 MiB/file) are validated on both sender and destination.
// - No file contents are written to events, logs, or Post messages (Post carries only destination paths).
// - Seat-only read access uses each seat's launcher/sandbox read grants; on a shared OS UID this is a
//   sandbox convention rather than a separate OS account boundary.
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync,
  mkdirSync, openSync, readSync, realpathSync, rmSync, writeSync,
} from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import { NAME, RESERVED } from './config.ts';
import { UserError } from './errors.ts';
import type { Paths } from './paths.ts';

/** Maximum number of attachments allowed on one message. */
export const MAX_ATTACHMENTS = 10;
/** Maximum byte size allowed per attached file (20 MiB exact). */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Bounded chunk size for streaming file reads and writes. */
export const ATTACH_CHUNK_BYTES = 64 * 1024;
/** Maximum byte length of the JSON header line preceding raw binary attachment payloads. */
export const MAX_ATTACH_HEADER_BYTES = 512 * 1024;
/** Explicit Bun.serve body cap covering 10 * 20 MiB attachments plus header framing. */
export const MAX_ATTACH_REQUEST_BYTES = MAX_ATTACHMENTS * MAX_ATTACHMENT_BYTES + MAX_ATTACH_HEADER_BYTES + 1024;
/** Strict body cap for non-attachment JSON RPC requests (`POST /` and `POST /stream`), preserving Bun's previous 128 MiB default. */
export const MAX_RPC_BODY_BYTES = 128 * 1024 * 1024;
const MAX_FILENAME_LEN = 120;

/** Reads a bounded JSON request body without allowing attachment-sized payloads on non-attach routes. */
export async function readBoundedJson<T>(request: globalThis.Request, maxBytes = MAX_RPC_BODY_BYTES): Promise<T> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const len = Number(declared);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new UserError(`request body exceeds ${maxBytes}-byte limit`);
    }
  }
  if (request.body === null) throw new UserError('request body is missing');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new UserError(`request body exceeds ${maxBytes}-byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw new UserError('request body is not valid JSON');
  }
}

export interface AttachmentManifestEntry {
  name: string;
  size: number;
}

export interface StoredAttachment {
  name: string;
  originalName: string;
  path: string;
  size: number;
  sha256: string;
}

export interface AttachSendHeader {
  version: 1;
  mode: 'send';
  seat: string;
  text: string;
  legacy?: string | null;
  ownerInbox?: boolean;
  task?: boolean;
  now?: boolean;
  cwd: string;
  pid: number;
  mark?: string;
  client?: string;
  from?: string;
  files: AttachmentManifestEntry[];
}

export interface AttachReceiveHeader {
  version: 1;
  mode: 'receive';
  seat: string;
  cwd: string;
  pid: number;
  from?: string;
  files: AttachmentManifestEntry[];
}

export type AttachHeader = AttachSendHeader | AttachReceiveHeader;

export interface WireManifest {
  version: 1;
  files: AttachmentManifestEntry[];
}

export interface SenderFile {
  fd: number;
  name: string;
  size: number;
}

export interface AttachLimits {
  maxCount?: number;
  maxBytes?: number;
}

/** Private per-seat attachments root outside the worktree and repository root. */
export function seatAttachmentsDir(place: Pick<Paths, 'attachments'>, team: string, seat: string): string {
  if (!NAME.test(team) || !NAME.test(seat) || seat === RESERVED) {
    throw new UserError(`invalid attachment recipient "${seat}@${team}"`);
  }
  return join(place.attachments, team, seat);
}

/** Sanitizes an untrusted attachment filename into a safe single path segment. */
export function sanitizeAttachmentName(raw: string): string {
  if (typeof raw !== 'string') return 'attachment';
  // Drop any Unix or Windows directory prefix so local paths never leak or traverse.
  const leaf = raw.split(/[\\/]/).at(-1) ?? '';
  const cleaned = leaf
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'attachment';
  if (cleaned.length <= MAX_FILENAME_LEN) return cleaned;
  const ext = extname(cleaned);
  if (ext.length > 1 && ext.length <= 16 && ext.length < cleaned.length) {
    const stem = cleaned.slice(0, MAX_FILENAME_LEN - ext.length).replace(/[._-]+$/, '') || 'attachment';
    return `${stem}${ext}`;
  }
  return cleaned.slice(0, MAX_FILENAME_LEN).replace(/[._-]+$/, '') || 'attachment';
}

/** Picks a unique filename within one batch directory (case-insensitive collision safe). */
export function uniqueAttachmentName(sanitized: string, usedLower: Set<string>): string {
  const lower = sanitized.toLowerCase();
  if (!usedLower.has(lower)) {
    usedLower.add(lower);
    return sanitized;
  }
  const ext = extname(sanitized);
  const hasExt = ext.length > 1 && ext.length <= 16 && ext.length < sanitized.length;
  const stem = hasExt ? sanitized.slice(0, -ext.length) : sanitized;
  const suffixExt = hasExt ? ext : '';
  for (let n = 2; n < 10_000; n += 1) {
    const tag = `-${n}`;
    const maxStem = Math.max(1, MAX_FILENAME_LEN - tag.length - suffixExt.length);
    const candidate = `${stem.slice(0, maxStem)}${tag}${suffixExt}`;
    const candidateLower = candidate.toLowerCase();
    if (!usedLower.has(candidateLower)) {
      usedLower.add(candidateLower);
      return candidate;
    }
  }
  throw new UserError('could not allocate a unique attachment filename');
}

export function validateAttachmentManifest(rawFiles: unknown, limits: AttachLimits = {}): AttachmentManifestEntry[] {
  const maxCount = limits.maxCount ?? MAX_ATTACHMENTS;
  const maxBytes = limits.maxBytes ?? MAX_ATTACHMENT_BYTES;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new UserError('at least one attachment is required');
  }
  if (rawFiles.length > maxCount) {
    throw new UserError(`too many attachments (${rawFiles.length}; maximum is ${maxCount} per message)`);
  }
  return rawFiles.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new UserError(`attachment #${index + 1} metadata is invalid`);
    }
    const { name, size } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || name.trim() === '') {
      throw new UserError(`attachment #${index + 1} is missing a filename`);
    }
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
      throw new UserError(`attachment "${sanitizeAttachmentName(name)}" has an invalid byte size`);
    }
    if (size > maxBytes) {
      throw new UserError(`attachment "${sanitizeAttachmentName(name)}" exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${size} bytes)`);
    }
    return { name: sanitizeAttachmentName(name), size };
  });
}

/**
 * Opens and validates local attachment files on the CLI as the sender (never on the daemon).
 * Rejects symlinks, non-regular files, >maxCount files, and >maxBytes files.
 */
export function openSenderAttachments(paths: string[], cwd: string, limits: AttachLimits = {}): SenderFile[] {
  const maxCount = limits.maxCount ?? MAX_ATTACHMENTS;
  const maxBytes = limits.maxBytes ?? MAX_ATTACHMENT_BYTES;
  if (paths.length === 0) throw new UserError('at least one --attach <file> is required');
  if (paths.length > maxCount) {
    throw new UserError(`too many attachments (${paths.length}; maximum is ${maxCount} per message)`);
  }
  const opened: SenderFile[] = [];
  try {
    for (const rawPath of paths) {
      if (typeof rawPath !== 'string' || rawPath === '') throw new UserError('--attach needs a file path');
      const full = resolve(cwd, rawPath);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined) throw new UserError(`attachment not found: ${rawPath}`);
      if (st.isSymbolicLink()) throw new UserError(`refused: attachment "${rawPath}" is a symbolic link; only regular files are allowed`);
      if (!st.isFile()) throw new UserError(`refused: attachment "${rawPath}" is not a regular file`);
      let fd: number;
      try {
        fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ELOOP') throw new UserError(`refused: attachment "${rawPath}" is a symbolic link; only regular files are allowed`);
        throw new UserError(`cannot read attachment "${rawPath}": ${(error as Error).message}`);
      }
      let keep = false;
      try {
        const fst = fstatSync(fd);
        if (!fst.isFile()) throw new UserError(`refused: attachment "${rawPath}" is not a regular file`);
        if (fst.size > maxBytes) {
          throw new UserError(`attachment "${basename(full)}" exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${fst.size} bytes)`);
        }
        // Send only the sanitized basename; never leak local sender directory paths.
        opened.push({ fd, name: sanitizeAttachmentName(basename(full)), size: fst.size });
        keep = true;
      } finally {
        if (!keep) closeSync(fd);
      }
    }
    return opened;
  } catch (error) {
    for (const file of opened) {
      try { closeSync(file.fd); } catch { /* ignore */ }
    }
    throw error;
  }
}

/** Builds a bounded-chunk ReadableStream containing `<JSON header>\n<raw file 0><raw file 1>...`. */
export function buildFramedUploadStream(header: object, files: SenderFile[]): ReadableStream<Uint8Array> {
  const headerBytes = new TextEncoder().encode(`${JSON.stringify(header)}\n`);
  let headerSent = false;
  let fileIndex = 0;
  let remaining = files[0]?.size ?? 0;
  let closed = false;

  const closeAll = (): void => {
    if (closed) return;
    closed = true;
    for (const file of files) {
      try { closeSync(file.fd); } catch { /* ignore */ }
    }
  };

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(headerBytes);
        return;
      }
      while (fileIndex < files.length) {
        const current = files[fileIndex]!;
        if (remaining === 0) {
          try { closeSync(current.fd); } catch { /* ignore */ }
          fileIndex += 1;
          remaining = files[fileIndex]?.size ?? 0;
          continue;
        }
        const toRead = Math.min(ATTACH_CHUNK_BYTES, remaining);
        const buf = Buffer.allocUnsafe(toRead);
        const got = readSync(current.fd, buf, 0, toRead, null);
        if (got <= 0) {
          closeAll();
          controller.error(new UserError(`attachment "${current.name}" shrank while reading`));
          return;
        }
        remaining -= got;
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, got));
        return;
      }
      closeAll();
      controller.close();
    },
    cancel() {
      closeAll();
    },
  });
}

/** Incremental binary reader with leftover pushback for framed header + fixed-size file bodies. */
export class FramedByteReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #leftover: Uint8Array | null = null;
  #eof = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  async readHeaderLine(maxBytes = MAX_ATTACH_HEADER_BYTES): Promise<string> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = await this.nextChunk();
      if (chunk === null) throw new UserError('attachment upload ended before header completed');
      const nl = chunk.indexOf(0x0a);
      if (nl !== -1) {
        const before = chunk.subarray(0, nl);
        total += before.byteLength;
        if (total > maxBytes) throw new UserError('attachment upload header exceeded maximum size');
        chunks.push(before);
        const after = chunk.subarray(nl + 1);
        this.#leftover = after.byteLength > 0 ? after : null;
        return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
      }
      total += chunk.byteLength;
      if (total > maxBytes) throw new UserError('attachment upload header exceeded maximum size');
      chunks.push(chunk);
    }
  }

  async nextChunk(): Promise<Uint8Array | null> {
    if (this.#leftover !== null) {
      const out = this.#leftover;
      this.#leftover = null;
      return out;
    }
    if (this.#eof) return null;
    const { done, value } = await this.#reader.read();
    if (done) {
      this.#eof = true;
      return null;
    }
    return value;
  }

  pushBack(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.#leftover === null) {
      this.#leftover = chunk;
    } else {
      const merged = new Uint8Array(chunk.byteLength + this.#leftover.byteLength);
      merged.set(chunk, 0);
      merged.set(this.#leftover, chunk.byteLength);
      this.#leftover = merged;
    }
  }

  async close(): Promise<void> {
    try { await this.#reader.cancel(); } catch { /* ignore */ }
    try { this.#reader.releaseLock(); } catch { /* ignore */ }
  }
}

function writeAllSync(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.byteLength) {
    offset += writeSync(fd, chunk, offset, chunk.byteLength - offset);
  }
}

/** Ensures a private directory exists with mode 0700 and refuses any symbolic link along the chain. */
function ensurePrivateDir(dir: string): void {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st !== undefined) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UserError(`refused: attachment storage path ${dir} is not a real directory`);
    }
    return;
  }
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * Streams validated files from `reader` into a unique 0700 batch directory inside the recipient
 * seat's private attachments folder with 0600 non-executable regular files (O_CREAT|O_EXCL|O_NOFOLLOW).
 * Cleans up the entire batch directory on any validation, size, I/O, or trailing-byte error.
 */
export async function persistAttachments(options: {
  paths: Pick<Paths, 'home' | 'attachments'>;
  team: string;
  seat: string;
  files: AttachmentManifestEntry[];
  reader: FramedByteReader;
  limits?: AttachLimits;
}): Promise<{ batchId: string; batchDir: string; attachments: StoredAttachment[] }> {
  const manifest = validateAttachmentManifest(options.files, options.limits);
  const maxBytes = options.limits?.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const seatDir = seatAttachmentsDir(options.paths, options.team, options.seat);

  // Verify and create 0700 private directory chain without following symlinks.
  ensurePrivateDir(options.paths.home);
  ensurePrivateDir(options.paths.attachments);
  ensurePrivateDir(join(options.paths.attachments, options.team));
  ensurePrivateDir(seatDir);

  const seatDirReal = realpathSync(seatDir);
  const batchId = `${Bun.randomUUIDv7()}-${randomBytes(4).toString('hex')}`;
  const batchDir = join(seatDirReal, batchId);
  mkdirSync(batchDir, { mode: 0o700 });
  chmodSync(batchDir, 0o700);

  const usedLower = new Set<string>();
  const stored: StoredAttachment[] = [];

  try {
    for (const entry of manifest) {
      if (entry.size > maxBytes) {
        throw new UserError(`attachment "${entry.name}" exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
      }
      const sanitized = sanitizeAttachmentName(entry.name);
      const uniqueName = uniqueAttachmentName(sanitized, usedLower);
      const destPath = resolve(batchDir, uniqueName);
      if (!destPath.startsWith(batchDir + sep)) {
        throw new UserError(`refused: attachment path escaped batch directory`);
      }

      const fd = openSync(destPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      const hasher = createHash('sha256');
      let written = 0;
      try {
        fchmodSync(fd, 0o600);
        while (written < entry.size) {
          const chunk = await options.reader.nextChunk();
          if (chunk === null) {
            throw new UserError(`attachment "${uniqueName}" truncated (expected ${entry.size} bytes, got ${written})`);
          }
          const need = entry.size - written;
          if (chunk.byteLength > need) {
            const take = chunk.subarray(0, need);
            const extra = chunk.subarray(need);
            writeAllSync(fd, take);
            hasher.update(take);
            written += take.byteLength;
            options.reader.pushBack(extra);
          } else {
            writeAllSync(fd, chunk);
            hasher.update(chunk);
            written += chunk.byteLength;
          }
        }
      } finally {
        closeSync(fd);
      }

      stored.push({
        name: uniqueName,
        originalName: entry.name,
        path: destPath,
        size: written,
        sha256: hasher.digest('hex'),
      });
    }

    // Refuse any unexpected trailing bytes after declared file payloads.
    const trailing = await options.reader.nextChunk();
    if (trailing !== null && trailing.byteLength > 0) {
      throw new UserError('attachment upload contained unexpected trailing bytes beyond declared sizes');
    }

    return { batchId, batchDir, attachments: stored };
  } catch (error) {
    rmSync(batchDir, { recursive: true, force: true });
    throw error;
  }
}

/** Appends destination-machine absolute attachment paths to the delivered message text. */
export function formatMessageWithAttachments(text: string, attachments: readonly StoredAttachment[]): string {
  if (attachments.length === 0) return text;
  const lines = attachments.map((item) => `- ${item.name} (${item.size} bytes): ${item.path}`);
  return `${text.trimEnd()}\n\nAttachments:\n${lines.join('\n')}`;
}

/** Validates JSON attachment records returned by a remote upload receiver. */
export function validateRemoteAttachments(
  raw: unknown,
  expectedFiles: readonly AttachmentManifestEntry[],
): StoredAttachment[] {
  if (!Array.isArray(raw) || raw.length !== expectedFiles.length) {
    throw new UserError('remote attachment receiver returned an unexpected attachment count');
  }
  return raw.map((item, i) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new UserError('remote attachment receiver returned a malformed record');
    }
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.name !== 'string' || obj.name === ''
      || typeof obj.originalName !== 'string'
      || typeof obj.path !== 'string' || !obj.path.startsWith('/')
      || typeof obj.size !== 'number' || obj.size !== expectedFiles[i]!.size
      || typeof obj.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(obj.sha256)
    ) {
      throw new UserError('remote attachment receiver returned invalid attachment metadata');
    }
    return {
      name: obj.name,
      originalName: obj.originalName,
      path: obj.path,
      size: obj.size,
      sha256: obj.sha256,
    };
  });
}
