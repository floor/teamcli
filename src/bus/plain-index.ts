// OFF-only derived metadata for closed logs. The architect's 2026-12-16
// bus-catalog design binds plain indexes to inode/size/mtime and fingerprints;
// these files never authenticate history and ON readers never consult them.
import { constants, closeSync, fstatSync, lstatSync, readSync, type Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { openSync, writeSync, renameSync, unlinkSync } from '../host/guarded-fs.ts';
import { writeAtomic } from '../state.ts';
import type { SourceReadObserver } from './offsets.ts';
import type { SegmentIndexEntry, SealIndex } from './seal.ts';

export const PLAIN_INDEX_SUFFIX = '.plain.index.jsonl';
export const PLAIN_MANIFEST_SUFFIX = '.plain.index.json';
const FORMAT = 'teamcli bus plain-index v1';
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
type Stamp = { ino: number; size: number; mtimeMs: number; ctimeMs: number };
export type PlainIndex = { format: typeof FORMAT; source: Stamp; head: string; tail: string; bytes: number; index: SealIndex };
type CheckedPlainIndex = { manifest: PlainIndex; path: string; stamp: Stamp; key: string; validated: boolean };
const checked = new Map<string, CheckedPlainIndex>();
// 64 reader roots x the ordinary 51 retained slots, with room for rotations.
// Values are small descriptors only; no index rows or source text are retained.
const MAX_CHECKED = 4096;
function safe(path: string): Stats | null {
  try { const s = lstatSync(path); return s.isFile() && s.nlink === 1 && (!process.getuid || s.uid === process.getuid()) ? s : null; }
  catch { return null; }
}
function same(a: Stamp, b: Stamp): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function stamp(s: Stamp): Stamp { return { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs }; }
function fingerprint(path: string, expected: Stamp, onRead?: SourceReadObserver): { head: string; tail: string } | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    onRead?.('file', 0);
    if (!same(expected, fstatSync(fd))) return null;
    const bytes = Math.min(64, expected.size), head = Buffer.alloc(bytes), tail = Buffer.alloc(bytes);
    const a = readSync(fd, head, 0, bytes, 0); onRead?.('bytes', a);
    const b = readSync(fd, tail, 0, bytes, expected.size - bytes); onRead?.('bytes', b);
    const after = safe(path);
    if (a !== bytes || b !== bytes || after === null || !same(expected, after) || !same(expected, fstatSync(fd))) return null;
    return { head: head.toString('hex'), tail: tail.toString('hex') };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
function identity(path: string): string | null {
  const parts: string[] = [];
  for (const file of [path, `${path}${PLAIN_MANIFEST_SUFFIX}`, `${path}${PLAIN_INDEX_SUFFIX}`]) {
    const s = safe(file); if (s === null) return null;
    parts.push(`${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`);
  }
  return parts.join('|');
}
export function readPlainIndex(path: string, onRead?: SourceReadObserver): CheckedPlainIndex | null {
  const key = identity(path); if (key === null) return null;
  const cached = checked.get(path);
  if (cached?.key === key) { checked.delete(path); checked.set(path, cached); return cached; }
  let fd: number | undefined;
  try {
    const metaPath = `${path}${PLAIN_MANIFEST_SUFFIX}`, meta = safe(metaPath), source = safe(path), index = safe(`${path}${PLAIN_INDEX_SUFFIX}`);
    if (meta === null || source === null || index === null || meta.size > 4096) return null;
    fd = openSync(metaPath, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    if (!same(meta, fstatSync(fd))) return null;
    const buf = Buffer.alloc(meta.size);
    if (readSync(fd, buf, 0, buf.length, 0) !== buf.length || !same(meta, fstatSync(fd))) return null;
    const value = JSON.parse(buf.toString('utf8')) as PlainIndex;
    if (value.format !== FORMAT || value.source === null || typeof value.source !== 'object'
      || value.source.ino !== source.ino || value.source.size !== source.size || value.source.mtimeMs !== source.mtimeMs
      || value.bytes !== source.size || typeof value.head !== 'string' || typeof value.tail !== 'string'
      || value.index === null || typeof value.index !== 'object' || value.index.bytes !== index.size
      || !Number.isSafeInteger(value.index.lines) || value.index.lines < 1
      || typeof value.index.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.index.digest)) return null;
    const fp = fingerprint(path, source, onRead);
    if (fp === null || fp.head !== value.head || fp.tail !== value.tail || identity(path) !== key) return null;
    return { manifest: value, path: `${path}${PLAIN_INDEX_SUFFIX}`, stamp: stamp(index), key, validated: false };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function rememberPlainIndex(path: string, value: CheckedPlainIndex): void {
  if (identity(path) !== value.key) return;
  if (checked.size >= MAX_CHECKED) checked.delete(checked.keys().next().value!);
  value.validated = true; checked.delete(path); checked.set(path, value);
}

export function movePlainIndexes(from: string, to: string): void {
  for (const suffix of [PLAIN_INDEX_SUFFIX, PLAIN_MANIFEST_SUFFIX]) {
    if (safe(`${from}${suffix}`) === null) continue;
    try { lstatSync(`${to}${suffix}`); if (safe(`${to}${suffix}`) === null) continue; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue; }
    renameSync(`${from}${suffix}`, `${to}${suffix}`);
  }
}

/** Stream only a segment already scanned successfully into a derived index.
 * Temporary names are exclusive, and publication requires the exact same
 * source descriptor. A concurrent rotation leaves the shortcut unpublished. */
export function plainIndexWriter(path: string, expected: Stamp, onRead?: SourceReadObserver) {
  const temporary = `${path}${PLAIN_INDEX_SUFFIX}.${process.pid}.${randomUUID()}.new`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  const hash = createHash('sha256');
  let bytes = 0, lines = 0, offset = 0, open = true, pending = '', valid = true;
  const flush = () => {
    const data = Buffer.from(pending); let at = 0;
    while (at < data.length) at += writeSync(fd, data, at, data.length - at);
    pending = '';
  };
  const abort = () => { if (open) { closeSync(fd); open = false; } try { unlinkSync(temporary); } catch { /* Already published. */ } };
  return {
    add(row: SegmentIndexEntry, length: number) {
      // Blank/partial source lines keep the ordinary reader; they do not get
      // a cache that could pretend to cover bytes it never represented.
      if (!valid || row.offset !== offset || length < 1) { valid = false; return; }
      const text = `${JSON.stringify(row)}\n`;
      hash.update(text); bytes += Buffer.byteLength(text); lines++; offset += length + 1;
      pending += text;
      if (pending.length >= 64 * 1024) flush();
    },
    finish(): void {
      try {
        if (!valid || lines === 0 || offset !== expected.size) return;
        flush(); closeSync(fd); open = false;
        const source = safe(path);
        if (source === null || !same(expected, source)) return;
        const fp = fingerprint(path, source, onRead); if (fp === null) return;
        // Existing foreign/symlink sidecars are never overwritten as caches.
        for (const suffix of [PLAIN_INDEX_SUFFIX, PLAIN_MANIFEST_SUFFIX]) {
          try { lstatSync(`${path}${suffix}`); if (safe(`${path}${suffix}`) === null) return; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; }
        }
        renameSync(temporary, `${path}${PLAIN_INDEX_SUFFIX}`);
        const manifest: PlainIndex = { format: FORMAT, source: stamp(source), ...fp, bytes: source.size,
          index: { bytes, lines, digest: hash.digest('hex') } };
        writeAtomic(`${path}${PLAIN_MANIFEST_SUFFIX}`, `${JSON.stringify(manifest)}\n`);
        checked.delete(path);
      } finally { abort(); }
    },
    abort,
  };
}
