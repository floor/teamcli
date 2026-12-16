// Derived offsets, not event payloads. History readers own this cache; delivery
// authentication never consults it. Signed metadata comes from verified source
// records or trusted sealed indexes; selected payloads still verify on read.
import { constants, closeSync, fstatSync, readSync, lstatSync, type Stats } from 'node:fs';
import { openSync, writeSync, unlinkSync, ftruncateSync } from '../host/guarded-fs.ts';
import type { EventBrief, SignedEventRecord } from './log.ts';
import { createHash, type Hash } from 'node:crypto';
import { EventSourceChangedError } from './read-error.ts';

export class EventOffset implements EventBrief {
  readonly brief: EventBrief;
  readonly file: number;
  readonly offset: number;
  readonly length: number;
  readonly attempt: number | undefined;
  constructor(brief: EventBrief, file: number, offset: number, length: number, attempt?: number) {
    this.brief = brief; this.file = file; this.offset = offset; this.length = length; this.attempt = attempt;
  }
  get seq() { return this.brief.seq; }
  get kind() { return this.brief.kind; }
  get record_id() { return this.brief.record_id; }
  get session() { return this.brief.session; }
  get ts() { return this.brief.ts; }
  get seat() { return this.brief.seat; }
  get from() { return this.brief.from; }
  get to() { return this.brief.to; }
}
type Stamp = { ino: number; size: number; mtimeMs: number; ctimeMs: number };
type SegmentDrop = {
  brief: EventBrief;
  slotId: number;
  offset: number;
  length: number;
  attempt: number | undefined;
};
type SegmentSpan = {
  slotId: number;
  stamp: Stamp;
  startRow: number;
  endRow: number;
  unverified: number;
  ordered: boolean;
  firstSeq: number | null;
  lastSeq: number | null;
  digest: string | null;
  /** Only the live segment retains a running digest, never source bytes. */
  prefixHash?: Hash;
  drops: SegmentDrop[];
};
/** A seal-verified sidecar supplies only metadata; payload reads still open and
 * verify the selected original line. The generator is never retained as history. */
/** Actual retained-source IO only; catalog/sidecar reads are separate work.
 * files counts scan/hash opens, lines counts selected-line reads, bytes counts
 * successful source readSync bytes, including prefix authentication. */
export type SourceReadObserver = (kind: 'file' | 'line' | 'bytes', bytes: number) => void;
export type SealedOffsetSource = { digest: string; entries(slot: number): Generator<EventOffset, void, void> };
export type OffsetIndex = {
  files: string[];
  stamps: (Stamp | null)[];
  entries: OffsetEntries | EmptyOffsetEntries | JoinedOffsetEntries;
  drops: EventOffset[];
  unverified: number;
  full: boolean;
  digest: string | null;
  complete: boolean;
  ordered: boolean;
  /** Per-segment spans (internal cache metadata for rotation-preserving reuse). */
  segments?: SegmentSpan[];
  nextSlotId?: number;
  /** Immutable sealed prefix plus a separately checked active snapshot. */
  prefix?: OffsetIndex;
  active?: OffsetIndex;
};
const indexes = new Map<string, OffsetIndex>();
const PAGE_ENTRIES = 128;
const CACHED_PAGES_PER_ROOT = 8;
const LOOKUP_SLOT_BYTES = 16;
const MAX_INDEX_STORES = 64;
const CHUNK = 64 * 1024;
const READ_BUF_BYTES = CHUNK * 2;
const PAGE_BUF_MIN_BYTES = 32 * 1024;
const MAX_SCRATCH_POOLED = 4;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const SCAN_GC_BYTES = 8 * 1024 * 1024;
const BRIEFS_GC_PAGES = 128;

// Bounded LIFO scratch pools for streaming reads/writes: incremental one-line appends otherwise
// allocate 128 KB + 64 KB + pageBuf on every event. Each pool retains at most MAX_SCRATCH_POOLED
// buffers (~1 MB ceiling process-wide) and drops grown buffers instead of pinning them.
const chunkPool: Buffer[] = [];
const readBufPool: Buffer[] = [];
const pageBufPool: Buffer[] = [];

function acquireChunkBuf(): Buffer {
  return chunkPool.pop() ?? Buffer.allocUnsafe(CHUNK);
}
function releaseChunkBuf(buf: Buffer): void {
  if (buf.length === CHUNK && chunkPool.length < MAX_SCRATCH_POOLED) chunkPool.push(buf);
}
function acquireReadBuf(): Buffer {
  return readBufPool.pop() ?? Buffer.allocUnsafe(READ_BUF_BYTES);
}
function releaseReadBuf(buf: Buffer): void {
  if (buf.length === READ_BUF_BYTES && readBufPool.length < MAX_SCRATCH_POOLED) readBufPool.push(buf);
}
function acquirePageBuf(minBytes: number): Buffer {
  for (let i = pageBufPool.length - 1; i >= 0; i--) {
    if (pageBufPool[i]!.length >= minBytes) {
      const [buf] = pageBufPool.splice(i, 1);
      return buf!;
    }
  }
  return Buffer.allocUnsafe(Math.max(minBytes, PAGE_BUF_MIN_BYTES));
}
function releasePageBuf(buf: Buffer): void {
  if (buf.length >= PAGE_BUF_MIN_BYTES && buf.length <= CHUNK && pageBufPool.length < MAX_SCRATCH_POOLED) {
    pageBufPool.push(buf);
  }
}

/** Prompts a non-blocking minor GC on runtimes that expose it during multi-megabyte streaming
 *  scans so short-lived parser objects do not accumulate across hundreds of thousands of rows. */
function maybeCollectTransient(): void {
  const gc = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun?.gc;
  if (typeof gc === 'function') gc(false);
}

export const offsetKey = (entry: { kind: string; record_id: string; session: string; attempt?: number }): string =>
  `${entry.kind}\0${entry.record_id}\0${entry.session}${entry.kind === 'seat.dialog-blocked' ? `\0${String(entry.attempt)}` : ''}`;

function stamp(path: string): Stamp | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error('the event log is not an owned regular file');
    return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
function same(a: Stamp | null | undefined, b: Stamp | null | undefined): boolean {
  return a == null || b == null ? a == null && b == null
    : a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
/** A POSIX rename(2) during log rotation updates ctimeMs while leaving ino, size and mtimeMs
 *  unchanged; matching rotated segments compares those three fields (and verifyPrefix re-hashes
 *  every byte when signed history is enabled). */
function sameSegment(a: Stamp | null | undefined, b: Stamp | null | undefined): boolean {
  return a != null && b != null && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}
function remember(key: string, index: OffsetIndex): void {
  // Each root owns a small page cache. A large root cannot evict every other
  // root and force its unchanged history to be rebuilt on the next pass.
  indexes.delete(key); indexes.set(key, index);
  // One root may own a closed-prefix view and an independent active catalog.
  // Keep the existing 64-root bound, evicting both parts together.
  const roots = new Set([...indexes.values()].map(value => value.files.at(-1)!));
  while (roots.size > MAX_INDEX_STORES) {
    const oldest = roots.values().next().value!;
    for (const [name, value] of indexes) if (value.files.at(-1) === oldest) indexes.delete(name);
    roots.delete(oldest);
  }
}

function idHash(key: string): [number, number] {
  let a = 2166136261, b = 5381;
  for (let at = 0; at < key.length; at++) {
    a = Math.imul(a ^ key.charCodeAt(at), 16777619);
    b = Math.imul(b, 33) ^ key.charCodeAt(at);
  }
  return [a >>> 0, b >>> 0];
}
function anonymousFile(path: string): number {
  const temporary = `${path}.${String(process.pid)}.${String(catalogSerial++)}.new`;
  const fd = openSync(temporary, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try { unlinkSync(temporary); } catch (error) { closeSync(fd); throw error; }
  return fd;
}

type CatalogRow = [EventBrief, number, number, number, number | null];
const UNSAFE_TSV = /[\t\n\r]/;
function encodeCatalogRow(entry: EventOffset): string {
  const b = entry.brief;
  const ts = b.ts, seat = b.seat, from = b.from, to = b.to;
  if (
    ts === '' || seat === '' || from === '' || to === ''
    || UNSAFE_TSV.test(b.kind) || UNSAFE_TSV.test(b.record_id) || UNSAFE_TSV.test(b.session)
    || (ts !== undefined && UNSAFE_TSV.test(ts))
    || (seat !== undefined && UNSAFE_TSV.test(seat))
    || (from !== undefined && UNSAFE_TSV.test(from))
    || (to !== undefined && UNSAFE_TSV.test(to))
  ) {
    return `${JSON.stringify([b, entry.file, entry.offset, entry.length, entry.attempt ?? null])}\n`;
  }
  return `${String(b.seq)}\t${b.kind}\t${b.record_id}\t${b.session}\t${ts ?? ''}\t${seat ?? ''}\t${from ?? ''}\t${to ?? ''}\t${String(entry.file)}\t${String(entry.offset)}\t${String(entry.length)}\t${entry.attempt === undefined ? '' : String(entry.attempt)}\n`;
}

function decodeCatalogPage(
  text: string,
  slotToFile: ReadonlyMap<number, number>,
  intern: (s: string) => string,
): EventOffset[] {
  const rows: EventOffset[] = [];
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0) nl = len;
    if (nl > pos) {
      if (text.charCodeAt(pos) === 91) { // '[' JSON fallback
        const [brief, slotId, offset, length, attempt] = JSON.parse(text.slice(pos, nl)) as CatalogRow;
        const fileIdx = slotToFile.size > 0 ? (slotToFile.get(slotId) ?? -1) : slotId;
        rows.push(new EventOffset(brief, fileIdx, offset, length, attempt ?? undefined));
      } else {
        const t1 = text.indexOf('\t', pos);
        const t2 = text.indexOf('\t', t1 + 1);
        const t3 = text.indexOf('\t', t2 + 1);
        const t4 = text.indexOf('\t', t3 + 1);
        const t5 = text.indexOf('\t', t4 + 1);
        const t6 = text.indexOf('\t', t5 + 1);
        const t7 = text.indexOf('\t', t6 + 1);
        const t8 = text.indexOf('\t', t7 + 1);
        const t9 = text.indexOf('\t', t8 + 1);
        const t10 = text.indexOf('\t', t9 + 1);
        const t11 = text.indexOf('\t', t10 + 1);
        const seq = Number(text.slice(pos, t1));
        const kind = intern(text.slice(t1 + 1, t2));
        const record_id = text.slice(t2 + 1, t3);
        const session = intern(text.slice(t3 + 1, t4));
        const brief: EventBrief = { seq, kind, record_id, session };
        if (t5 > t4 + 1) brief.ts = text.slice(t4 + 1, t5);
        if (t6 > t5 + 1) brief.seat = intern(text.slice(t5 + 1, t6));
        if (t7 > t6 + 1) brief.from = intern(text.slice(t6 + 1, t7));
        if (t8 > t7 + 1) brief.to = intern(text.slice(t7 + 1, t8));
        const slotId = Number(text.slice(t8 + 1, t9));
        const offset = Number(text.slice(t9 + 1, t10));
        const length = Number(text.slice(t10 + 1, t11));
        const attempt = nl > t11 + 1 ? Number(text.slice(t11 + 1, nl)) : undefined;
        const fileIdx = slotToFile.size > 0 ? (slotToFile.get(slotId) ?? -1) : slotId;
        rows.push(new EventOffset(brief, fileIdx, offset, length, attempt));
      }
    }
    pos = nl + 1;
  }
  return rows;
}
/** Disk-backed metadata, with at most eight pages retained per root. The catalog
 * is built from checked source bytes or trusted sealed indexes in this process,
 * never trusted on restart. Payloads are never stored here. */
const offsetFiles = new FinalizationRegistry<number>(fd => { try { closeSync(fd); } catch { /* Already gone. */ } });
class OffsetFile {
  readonly fd: number;
  constructor(fd: number) { this.fd = fd; offsetFiles.register(this, fd); }
}
export class OffsetEntries implements Iterable<EventOffset> {
  readonly file: OffsetFile;
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly length: number;
  readonly pages: number[];
  readonly lookup: OffsetFile;
  readonly capacity: number;
  readonly stamp: Stamp;
  readonly slotToFile: ReadonlyMap<number, number>;
  private readonly cache = new Map<number, EventOffset[]>();
  private readonly internMap = new Map<string, string>();
  private readonly internFn = (s: string): string => {
    const existing = this.internMap.get(s);
    if (existing !== undefined) return existing;
    if (this.internMap.size < 256) this.internMap.set(s, s);
    return s;
  };
  private readonly lookupSlot = Buffer.allocUnsafe(LOOKUP_SLOT_BYTES);
  constructor(
    file: OffsetFile,
    length: number,
    pages: number[],
    lookup: OffsetFile,
    capacity: number,
    held: Stamp,
    rawStart = 0,
    slotToFile?: ReadonlyMap<number, number>,
  ) {
    this.file = file;
    this.rawStart = rawStart;
    this.rawEnd = rawStart + length;
    this.length = length;
    this.pages = pages;
    this.lookup = lookup;
    this.capacity = capacity;
    this.stamp = held;
    this.slotToFile = slotToFile ?? new Map();
  }
  get(at: number): EventOffset | undefined {
    if (at < 0 || at >= this.length) return undefined;
    const rawAt = this.rawStart + at;
    const page = Math.floor(rawAt / PAGE_ENTRIES);
    let rows = this.cache.get(page);
    if (rows === undefined) {
      const fd = this.file.fd;
      {
        const actual = fstatSync(fd);
        if (!actual.isFile() || actual.nlink !== 0 || (process.getuid && actual.uid !== process.getuid())
          || actual.ino !== this.stamp.ino || actual.size < this.stamp.size
          || (actual.size === this.stamp.size && !same(actual, this.stamp))) throw new Error('the offset catalog changed');
        const start = this.pages[page]!;
        const end = this.pages[page + 1] ?? this.stamp.size;
        const size = end - start;
        const pageBuf = acquirePageBuf(size);
        let pageText: string;
        try {
          let count = 0;
          while (count < size) {
            const n = readSync(fd, pageBuf, count, size - count, start + count);
            if (n === 0) throw new Error('the offset catalog ended inside a page');
            count += n;
          }
          if (!same(actual, fstatSync(fd))) throw new Error('the offset catalog changed during its read');
          pageText = pageBuf.toString('utf8', 0, size);
        } finally {
          releasePageBuf(pageBuf);
        }
        rows = decodeCatalogPage(pageText, this.slotToFile, this.internFn);
        this.cache.set(page, rows);
        while (this.cache.size > CACHED_PAGES_PER_ROOT) this.cache.delete(this.cache.keys().next().value!);
      }
    }
    return rows[rawAt % PAGE_ENTRIES];
  }
  at(at: number): EventOffset | undefined { return this.get(at < 0 ? this.length + at : at); }
  *[Symbol.iterator](): Generator<EventOffset> {
    for (let at = 0; at < this.length; at++) yield this.get(at)!;
  }
  /** Stream a logical row range without filling the random-access cache. The
   *  2026-12-16 OFF memory gate isolated derived-index backfill walking known
   *  history through get(): its pages survived the backfill in `indexes`.
   *  Decode only selected rows, retaining at most the current page locally. */
  *uncachedRange(from: number, to: number): Generator<EventOffset, void, void> {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > this.length) {
      throw new Error('the offset catalog range is invalid');
    }
    if (from === to) return;
    const rawFrom = this.rawStart + from, rawTo = this.rawStart + to;
    const fd = this.file.fd;
    let pageBuf = acquirePageBuf(PAGE_BUF_MIN_BYTES), pagesRead = 0;
    try {
      for (let page = Math.floor(rawFrom / PAGE_ENTRIES); page <= Math.floor((rawTo - 1) / PAGE_ENTRIES); page++) {
        const actual = fstatSync(fd);
        if (!actual.isFile() || actual.nlink !== 0 || (process.getuid && actual.uid !== process.getuid())
          || actual.ino !== this.stamp.ino || actual.size < this.stamp.size
          || (actual.size === this.stamp.size && !same(actual, this.stamp))) throw new Error('the offset catalog changed');
        const start = this.pages[page]!;
        const end = this.pages[page + 1] ?? this.stamp.size;
        const size = end - start;
        if (pageBuf.length < size) {
          releasePageBuf(pageBuf);
          pageBuf = acquirePageBuf(size);
        }
        let count = 0;
        while (count < size) {
          const n = readSync(fd, pageBuf, count, size - count, start + count);
          if (n === 0) throw new Error('the offset catalog ended inside a page');
          count += n;
        }
        if (!same(actual, fstatSync(fd))) throw new Error('the offset catalog changed during its read');
        const text = pageBuf.toString('utf8', 0, size);
        const pageBase = page * PAGE_ENTRIES;
        const first = Math.max(0, rawFrom - pageBase), last = Math.min(PAGE_ENTRIES, rawTo - pageBase);
        let begin = 0;
        for (let row = 0; row < first; row++) {
          const nl = text.indexOf('\n', begin);
          if (nl < 0) throw new Error('the offset catalog range ended early');
          begin = nl + 1;
        }
        let finish = begin;
        for (let row = first; row < last; row++) {
          const nl = text.indexOf('\n', finish);
          if (nl < 0) throw new Error('the offset catalog range ended early');
          finish = nl + 1;
        }
        const rows = decodeCatalogPage(text.slice(begin, finish), this.slotToFile, this.internFn);
        if (rows.length !== last - first) throw new Error('the offset catalog range ended early');
        yield* rows;
        if (++pagesRead % BRIEFS_GC_PAGES === 0) maybeCollectTransient();
      }
    } finally {
      releasePageBuf(pageBuf);
    }
  }
  /** Streams `EventBrief` records sequentially without populating the random-access page cache,
   *  allocating `EventOffset` wrappers, or building per-page row arrays. */
  *briefs(): Generator<EventBrief, void, void> {
    if (this.length <= 0) return;
    const fd = this.file.fd;
    const firstPage = Math.floor(this.rawStart / PAGE_ENTRIES);
    const lastPage = Math.floor((this.rawEnd - 1) / PAGE_ENTRIES);
    let pagesRead = 0;
    let pageBuf = acquirePageBuf(PAGE_BUF_MIN_BYTES);
    try {
      for (let page = firstPage; page <= lastPage; page++) {
        const actual = fstatSync(fd);
        if (!actual.isFile() || actual.nlink !== 0 || (process.getuid && actual.uid !== process.getuid())
          || actual.ino !== this.stamp.ino || actual.size < this.stamp.size
          || (actual.size === this.stamp.size && !same(actual, this.stamp))) throw new Error('the offset catalog changed');
        const start = this.pages[page]!;
        const end = this.pages[page + 1] ?? this.stamp.size;
        const size = end - start;
        if (pageBuf.length < size) {
          releasePageBuf(pageBuf);
          pageBuf = acquirePageBuf(size);
        }
        let count = 0;
        while (count < size) {
          const n = readSync(fd, pageBuf, count, size - count, start + count);
          if (n === 0) throw new Error('the offset catalog ended inside a page');
          count += n;
        }
        if (!same(actual, fstatSync(fd))) throw new Error('the offset catalog changed during its read');
        const text = pageBuf.toString('utf8', 0, size);
        const pageBase = page * PAGE_ENTRIES;
        let rowInPage = 0;
        let pos = 0;
        const len = text.length;
        while (pos < len) {
          let nl = text.indexOf('\n', pos);
          if (nl < 0) nl = len;
          if (nl > pos) {
            const rawIdx = pageBase + rowInPage;
            rowInPage++;
            if (rawIdx >= this.rawStart && rawIdx < this.rawEnd) {
              if (text.charCodeAt(pos) === 91) {
                const [brief] = JSON.parse(text.slice(pos, nl)) as CatalogRow;
                yield brief;
              } else {
                const t1 = text.indexOf('\t', pos);
                const t2 = text.indexOf('\t', t1 + 1);
                const t3 = text.indexOf('\t', t2 + 1);
                const t4 = text.indexOf('\t', t3 + 1);
                const t5 = text.indexOf('\t', t4 + 1);
                const t6 = text.indexOf('\t', t5 + 1);
                const t7 = text.indexOf('\t', t6 + 1);
                const t8 = text.indexOf('\t', t7 + 1);
                const brief: EventBrief = {
                  seq: Number(text.slice(pos, t1)),
                  kind: this.internFn(text.slice(t1 + 1, t2)),
                  record_id: text.slice(t2 + 1, t3),
                  session: this.internFn(text.slice(t3 + 1, t4)),
                };
                if (t5 > t4 + 1) brief.ts = text.slice(t4 + 1, t5);
                if (t6 > t5 + 1) brief.seat = this.internFn(text.slice(t5 + 1, t6));
                if (t7 > t6 + 1) brief.from = this.internFn(text.slice(t6 + 1, t7));
                if (t8 > t7 + 1) brief.to = this.internFn(text.slice(t7 + 1, t8));
                yield brief;
              }
            }
          }
          pos = nl + 1;
        }
        if (++pagesRead % BRIEFS_GC_PAGES === 0) maybeCollectTransient();
      }
    } finally {
      releasePageBuf(pageBuf);
    }
  }
  *matching(key: string): Generator<EventOffset> {
    const [a, b] = idHash(key);
    const bytes = this.lookupSlot;
    for (let probe = 0; probe < this.capacity; probe++) {
      const slot = ((a + probe) >>> 0) % this.capacity;
      if (readSync(this.lookup.fd, bytes, 0, bytes.length, slot * bytes.length) !== bytes.length) throw new Error('the offset lookup ended inside a slot');
      const rawRow = bytes.readUInt32LE(8);
      if (rawRow === 0) return;
      const rawIdx = rawRow - 1;
      if (rawIdx < this.rawStart || rawIdx >= this.rawEnd) continue;
      if (bytes.readUInt32LE(0) === a && bytes.readUInt32LE(4) === b) {
        const entry = this.get(rawIdx - this.rawStart);
        if (entry !== undefined && offsetKey(entry) === key) yield entry;
      }
    }
  }
  map<T>(fn: (entry: EventOffset) => T): T[] { return Array.from(this, fn); }
  filter(fn: (entry: EventOffset) => boolean): EventOffset[] {
    const rows: EventOffset[] = [];
    for (const row of this) if (fn(row)) rows.push(row);
    return rows;
  }
}

/** An absent source needs no writable directory or anonymous catalog. Keep the same read
 * collection operations, with no descriptors, so a first append builds a real catalog later. */
class EmptyOffsetEntries implements Iterable<EventOffset> {
  readonly length = 0;
  readonly rawEnd = 0;
  get(_at: number): EventOffset | undefined { return undefined; }
  at(_at: number): EventOffset | undefined { return undefined; }
  *[Symbol.iterator](): Generator<EventOffset> {}
  *briefs(): Generator<EventBrief, void, void> {}
  *matching(_key: string): Generator<EventOffset> {}
  map<T>(_fn: (entry: EventOffset) => T): T[] { return []; }
  filter(_fn: (entry: EventOffset) => boolean): EventOffset[] { return []; }
}

/** Two disk-backed views, never a concatenated metadata array. The sealed
 * prefix shares its existing anonymous file; active rebuilds own a separate
 * bounded catalog. In particular, replacing active rows cannot corrupt a
 * suspended reader's prefix or append stale active keys into its lookup. */
class JoinedOffsetEntries implements Iterable<EventOffset> {
  readonly length: number;
  readonly rawEnd: number;
  readonly prefix: OffsetEntries;
  readonly tail: OffsetEntries | EmptyOffsetEntries;
  readonly closedFiles: number;
  constructor(prefix: OffsetEntries, tail: OffsetEntries | EmptyOffsetEntries, closedFiles: number) {
    this.prefix = prefix; this.tail = tail; this.closedFiles = closedFiles;
    this.length = prefix.length + tail.length; this.rawEnd = this.length;
  }
  private shifted(entry: EventOffset | undefined): EventOffset | undefined {
    return entry === undefined ? undefined : new EventOffset(entry.brief, entry.file + this.closedFiles, entry.offset, entry.length, entry.attempt);
  }
  get(at: number): EventOffset | undefined {
    return at < this.prefix.length ? this.prefix.get(at) : this.shifted(this.tail.get(at - this.prefix.length));
  }
  at(at: number): EventOffset | undefined { return this.get(at < 0 ? this.length + at : at); }
  *[Symbol.iterator](): Generator<EventOffset> { yield* this.prefix; for (const row of this.tail) yield this.shifted(row)!; }
  *briefs(): Generator<EventBrief> { yield* this.prefix.briefs(); yield* this.tail.briefs(); }
  *matching(key: string): Generator<EventOffset> { yield* this.prefix.matching(key); for (const row of this.tail.matching(key)) yield this.shifted(row)!; }
  map<T>(fn: (entry: EventOffset) => T): T[] { return Array.from(this, fn); }
  filter(fn: (entry: EventOffset) => boolean): EventOffset[] { const rows: EventOffset[] = []; for (const row of this) if (fn(row)) rows.push(row); return rows; }
}

function unchangedSealedPrefix(previous: OffsetIndex, files: string[], stamps: (Stamp | null)[], sealed?: ReadonlyMap<string, SealedOffsetSource>): OffsetIndex | null {
  const count = files.length - 1;
  if (!previous.complete || count < 1 || previous.files.length !== files.length || !previous.files.every((path, at) => path === files[at])) return null;
  const old = previous.prefix ?? previous;
  if (!(old.entries instanceof OffsetEntries) || old.segments === undefined || old.segments.length < count) return null;
  for (let at = 0; at < count; at++) {
    if (!same(previous.stamps[at], stamps[at]) || sealed?.get(files[at]!)?.digest !== old.segments[at]!.digest
      || !sealed?.has(files[at]!)) return null;
  }
  if (previous.prefix !== undefined) return previous.prefix;
  const rows = old.segments[count - 1]!.endRow - old.entries.rawStart;
  const entries = new OffsetEntries(old.entries.file, rows, old.entries.pages.slice(), old.entries.lookup,
    old.entries.capacity, old.entries.stamp, old.entries.rawStart, old.entries.slotToFile);
  const segments = old.segments.slice(0, count);
  return { ...old, files: files.slice(0, count), stamps: stamps.slice(0, count), entries, segments,
    drops: old.drops.filter(entry => entry.file < count), unverified: segments.reduce((sum, segment) => sum + segment.unverified, 0),
    ordered: segments.every(segment => segment.ordered) && [...segments].every((segment, at) => at === 0 || segment.firstSeq === null
      || segments[at - 1]!.lastSeq === null || segment.firstSeq > segments[at - 1]!.lastSeq!), full: false };
}

/** A rebuild streams small pages to a new catalog; an append or rotation writes only the
 * new tail. Unchanged source segments never rewrite or re-parse the catalog. No whole-history
 * stringify, payload array or process-wide entry budget is involved. */
class CatalogWriter {
  readonly path: string;
  readonly file: OffsetFile;
  readonly fd: number;
  readonly pages: number[];
  lookup: OffsetFile;
  capacity: number;
  private readonly slot = Buffer.allocUnsafe(LOOKUP_SLOT_BYTES);
  private writeBuf: Buffer | null = null;
  private writePos = 0;
  readonly startSize: number;
  readonly rawStart: number;
  rawLength: number;
  private lookupInserted: number;
  lookupMutated = false;
  private offset: number;
  private closed = false;
  constructor(path: string, previous?: OffsetEntries | EmptyOffsetEntries, sourceBytes = 0, rawStart = 0) {
    if (previous instanceof EmptyOffsetEntries) previous = undefined;
    this.path = path;
    if (previous) {
      this.file = previous.file;
      this.fd = previous.file.fd;
      const held = fstatSync(this.fd);
      if (!held.isFile() || held.nlink !== 0 || !same(held, previous.stamp)) throw new Error('the offset catalog changed');
    } else {
      // Anonymous catalogs cannot be replaced by another process or survive a
      // crash. The durable source log remains the only evidence on restart.
      this.fd = anonymousFile(path);
      this.file = new OffsetFile(this.fd);
    }
    this.rawStart = previous ? rawStart : 0;
    this.rawLength = previous?.rawEnd ?? 0;
    this.lookupInserted = this.rawLength;
    this.pages = previous?.pages.slice() ?? [];
    this.capacity = previous?.capacity ?? 2 ** Math.min(27, Math.max(10, Math.ceil(Math.log2(Math.max(1, sourceBytes / 32)))));
    this.lookup = previous?.lookup ?? new OffsetFile(anonymousFile(`${path}.lookup`));
    if (!previous) ftruncateSync(this.lookup.fd, this.capacity * LOOKUP_SLOT_BYTES);
    this.startSize = previous?.stamp.size ?? 0;
    this.offset = this.startSize;
    this.writeBuf = acquireChunkBuf();
  }
  add(entry: EventOffset): void {
    if (this.rawLength % PAGE_ENTRIES === 0) { this.flush(); this.pages.push(this.offset); }
    const line = encodeCatalogRow(entry);
    const byteLen = Buffer.byteLength(line, 'utf8');
    const writeBuf = this.writeBuf!;
    if (byteLen > writeBuf.length) {
      this.flush();
      const big = Buffer.from(line, 'utf8');
      let at = 0;
      while (at < big.length) at += writeSync(this.fd, big, at, big.length - at, this.offset + at);
      this.offset += big.length;
    } else {
      if (this.writePos + byteLen > writeBuf.length) this.flush();
      writeBuf.write(line, this.writePos, byteLen, 'utf8');
      this.writePos += byteLen;
      this.offset += byteLen;
    }
    this.rawLength++;
    if (this.lookupInserted + 1 > this.capacity / 2) this.growLookup();
    this.addLookup(offsetKey(entry), this.rawLength);
  }
  private addLookup(key: string, rawRow: number): void {
    const [a, b] = idHash(key), bytes = this.slot;
    for (let probe = 0; probe < this.capacity; probe++) {
      const slot = ((a + probe) >>> 0) % this.capacity;
      if (readSync(this.lookup.fd, bytes, 0, bytes.length, slot * bytes.length) !== bytes.length) throw new Error('the offset lookup ended inside a slot');
      if (bytes.readUInt32LE(8) !== 0) continue;
      bytes.writeUInt32LE(a, 0); bytes.writeUInt32LE(b, 4); bytes.writeUInt32LE(rawRow, 8);
      if (writeSync(this.lookup.fd, bytes, 0, bytes.length, slot * bytes.length) !== bytes.length) throw new Error('the offset lookup write was incomplete');
      this.lookupInserted++;
      this.lookupMutated = true;
      return;
    }
    throw new Error('the offset lookup is full');
  }
  private growLookup(): void {
    this.flush();
    // Rehash only live metadata pages, never payloads or a whole retained array. The new
    // table is sparse on disk; its size does not become process heap.
    const liveBefore = this.rawLength - 1 - this.rawStart;
    const entries = new OffsetEntries(this.file, liveBefore, this.pages, this.lookup, this.capacity, fstatSync(this.fd), this.rawStart);
    this.lookup = new OffsetFile(anonymousFile(`${this.path}.lookup`));
    this.capacity *= 2;
    this.lookupInserted = 0;
    ftruncateSync(this.lookup.fd, this.capacity * LOOKUP_SLOT_BYTES);
    let rawRow = this.rawStart;
    for (const entry of entries) this.addLookup(offsetKey(entry), ++rawRow);
  }
  private flush(): void {
    if (this.writePos === 0 || this.writeBuf === null) return;
    const startOffset = this.offset - this.writePos;
    let at = 0;
    while (at < this.writePos) at += writeSync(this.fd, this.writeBuf, at, this.writePos - at, startOffset + at);
    this.writePos = 0;
  }
  private releaseWriteBuf(): void {
    if (this.writeBuf !== null) {
      releaseChunkBuf(this.writeBuf);
      this.writeBuf = null;
    }
  }
  finish(slotToFile: ReadonlyMap<number, number>): OffsetEntries {
    this.flush();
    const held = fstatSync(this.fd);
    this.closed = true;
    this.releaseWriteBuf();
    return new OffsetEntries(this.file, this.rawLength - this.rawStart, this.pages, this.lookup, this.capacity, held, this.rawStart, slotToFile);
  }
  abort(): void {
    if (!this.closed) {
      this.writePos = 0;
      if (this.offset > this.startSize) ftruncateSync(this.fd, this.startSize);
      this.closed = true;
    }
    this.releaseWriteBuf();
  }
}
let catalogSerial = 0;

function brief(record: SignedEventRecord, slotId: number, offset: number, length: number): EventOffset {
  const p = record.payload;
  return new EventOffset({ seq: p.seq, kind: p.kind, record_id: p.record_id, session: p.session,
    ...(p.ts === undefined ? {} : { ts: p.ts }), ...(p.seat === undefined ? {} : { seat: p.seat }),
    ...(p.from === undefined ? {} : { from: p.from }), ...(p.to === undefined ? {} : { to: p.to }) },
    slotId, offset, length, p.attempt);
}

/** Finds a contiguous suffix of `previous.segments` that matches a contiguous prefix of the new
 *  `(files, stamps)` — handling pure live appends, segment rotations (with or without dropping the
 *  oldest segment), and prefix prunes without re-parsing unchanged sealed segments. */
function matchReusablePrefix(
  previous: OffsetIndex,
  stamps: (Stamp | null)[],
): { dropCount: number; matchedCount: number; tailGrows: boolean } | null {
  const prevSegs = previous.segments;
  if (!previous.complete || !prevSegs || prevSegs.length === 0) return null;
  // Require every retained slot in the matched prefix to exist (non-null stamp).
  for (let dropCount = 0; dropCount < prevSegs.length; dropCount++) {
    const matchedCount = prevSegs.length - dropCount;
    if (matchedCount > stamps.length) continue;
    let prefixOk = true;
    for (let k = 0; k < matchedCount - 1; k++) {
      if (!sameSegment(prevSegs[dropCount + k]!.stamp, stamps[k])) { prefixOk = false; break; }
    }
    if (!prefixOk) continue;
    const lastPrev = prevSegs[prevSegs.length - 1]!.stamp;
    const lastNew = stamps[matchedCount - 1];
    if (lastNew == null) continue;
    if (sameSegment(lastPrev, lastNew)) {
      // All `matchedCount` segments match (either unchanged, pruned, or rotated via rename(2)
      // with new live segment(s) appended after `matchedCount - 1`).
      return { dropCount, matchedCount, tailGrows: false };
    }
    if (matchedCount === stamps.length && lastPrev.ino === lastNew.ino && lastNew.size >= lastPrev.size) {
      // The live tail grew in place (possibly after oldest segments were pruned).
      return { dropCount, matchedCount, tailGrows: true };
    }
  }
  return null;
}

/** Index only the newly appended or newly created segments. Replacements, truncations and
 *  periodic compaction (once dead prefix rows exceed live rows) rebuild the derived index.
 *  One record at a time is parsed into a reusable buffer, then discarded. */
export function* eventOffsetsSteps(
  files: string[], parse: (line: string) => SignedEventRecord | null,
  options: { scope?: string; verifyPrefix?: boolean; cache?: boolean; sealed?: ReadonlyMap<string, SealedOffsetSource>; onRead?: SourceReadObserver } = {},
): Generator<void, OffsetIndex, void> {
  return yield* readEventOffsetsSteps(files, parse, options);
}

function* readEventOffsetsSteps(
  files: string[], parse: (line: string) => SignedEventRecord | null,
  options: { scope?: string; verifyPrefix?: boolean; cache?: boolean; sealed?: ReadonlyMap<string, SealedOffsetSource>; onRead?: SourceReadObserver },
  component: 'root' | 'active' = 'root',
): Generator<void, OffsetIndex, void> {
  // Different retained-slot limits often name the same live log padded with
  // absent segments. They must share one index, not duplicate its whole metadata.
  files = files.filter((path, at) => at === files.length - 1 || stamp(path) !== null);
  const livePath = files[files.length - 1]!;
  const keyPrefix = `${livePath}\0${component}\0mode:`;
  const key = `${keyPrefix}${options.scope ?? 'plain'}`;
  const stamps = files.map(stamp);
  if (options.cache !== false) {
    for (const name of indexes.keys()) if (name.startsWith(keyPrefix) && name !== key) indexes.delete(name);
  }
  const previous = options.cache === false ? undefined : indexes.get(key);
  if (previous && previous.files.length === files.length
    && previous.files.every((f, at) => f === files[at])
    && stamps.every((value, at) => same(value, previous.stamps[at]))) {
    return { ...previous, full: false };
  }

  // Missing history is an empty source, not a request to create storage. This follows the
  // source/path checks above and the caller's ownership/symlink guards. Never treat a read
  // failure or an existing malformed source as absence (2026-12-16 empty-feed regression).
  if (stamps.every(value => value === null)) {
    const index: OffsetIndex = { files, stamps, entries: new EmptyOffsetEntries(), drops: [],
      unverified: 0, full: true, digest: null, complete: true, ordered: true, segments: [] };
    if (options.cache !== false) remember(key, index);
    return index;
  }

  // The architect's 2026-12-16 cross-process append measurement replayed all
  // sealed sidecars on every active change. Reuse ONLY unchanged, currently
  // seal-verified closed segments. Unknown active changes still re-parse and
  // verify their entire active prefix; unsealed closed sources take the old
  // full-verification path. No new persisted trust or checkpoint is inferred.
  const prefix = options.verifyPrefix === true && previous !== undefined
    ? unchangedSealedPrefix(previous, files, stamps, options.sealed) : null;
  if (prefix !== null && prefix.entries instanceof OffsetEntries) {
    const active = yield* readEventOffsetsSteps([livePath], parse,
      { scope: options.scope, verifyPrefix: true, cache: options.cache, onRead: options.onRead }, 'active');
    if (active.entries instanceof JoinedOffsetEntries) throw new Error('the active offset catalog is not a single source');
    if (!files.every((path, at) => same(stamps[at], stamp(path)))) throw new EventSourceChangedError();
    const entries = new JoinedOffsetEntries(prefix.entries, active.entries, files.length - 1);
    const tailFirst = active.entries.at(0)?.seq, prefixLast = prefix.entries.at(-1)?.seq;
    const index: OffsetIndex = { files, stamps, entries, prefix, active, full: false,
      unverified: prefix.unverified + active.unverified, complete: prefix.complete && active.complete,
      ordered: prefix.ordered && active.ordered && (tailFirst === undefined || prefixLast === undefined || tailFirst > prefixLast),
      digest: `${prefix.digest ?? ''}:${active.digest ?? ''}`,
      drops: [...prefix.drops, ...active.drops.map(row => new EventOffset(row.brief, row.file + files.length - 1, row.offset, row.length, row.attempt))] };
    if (options.cache !== false && index.complete) remember(key, index);
    return index;
  }

  let match = previous && !(previous.entries instanceof JoinedOffsetEntries) ? matchReusablePrefix(previous, stamps) : null;
  // Compact the anonymous catalog file once dropped prefix rows reach half of all written rows,
  // so disk usage stays bounded to <= 2x live metadata across unbounded rotations.
  if (match && previous?.segments) {
    const newRawStart = previous.segments[match.dropCount]!.startRow;
    const liveRows = previous.entries.rawEnd - newRawStart;
    if (newRawStart > 0 && newRawStart >= liveRows) match = null;
  }

  const verifyPrefix = options.verifyPrefix === true;
  // Recognized own appends advance the checked catalog and stamp under the
  // event lock (advanceOwnedEventAppend). Any other signed source change is
  // foreign to this snapshot: rebuild and verify every source record, never
  // attribute unknown prefix changes to our own append. Stable stamps still
  // return above without a scan; plain history keeps its incremental path.
  if (match && verifyPrefix) match = null;

  const reusing = match !== null && previous !== undefined && previous.segments !== undefined;
  const reusedSegments: SegmentSpan[] = reusing
    ? previous!.segments!.slice(match!.dropCount).map((seg, k) => ({
        ...seg,
        // Keep the post-rename ctimeMs on unchanged rotated segments; growing tails keep their
        // previous stamp until their newly appended bytes are scanned below.
        stamp: (match!.tailGrows && k === match!.matchedCount - 1) ? seg.stamp : (stamps[k] ?? seg.stamp),
        drops: seg.drops.slice(),
      }))
    : [];
  const rawStart = reusing ? reusedSegments[0]!.startRow : 0;
  let nextSlotId = reusing ? (previous!.nextSlotId ?? previous!.segments!.length) : 0;
  const totalBytes = stamps.reduce((bytes, value) => bytes + (value?.size ?? 0), 0);
  const catalog = new CatalogWriter(`${livePath}.offsets.jsonl`, reusing && !(previous!.entries instanceof JoinedOffsetEntries) ? previous!.entries : undefined, totalBytes, rawStart);

  try {
    let unverified = 0;
    let complete = true;
    let ordered = true;
    let previousSeq = 0;
    for (const seg of reusedSegments) {
      unverified += seg.unverified;
      if (!seg.ordered) ordered = false;
      if (seg.firstSeq !== null) {
        if (seg.firstSeq <= previousSeq) ordered = false;
        previousSeq = seg.lastSeq!;
      }
    }

    const startFile = reusing ? (match!.tailGrows ? match!.matchedCount - 1 : match!.matchedCount) : 0;
    // Pooled reusable read buffer: leftover partial line bytes sit at [0..buffered),
    // and each readSync fills directly at [buffered..buffered+CHUNK). Zero Buffer.concat churn.
    let readBuf = acquireReadBuf();
    let scannedSinceGc = 0;
    try {
      for (let file = startFile; file < files.length; file++) {
        const expected = stamps[file];
        if (!expected) continue;
        const extendingTail = reusing && match!.tailGrows && file === match!.matchedCount - 1;
        const seg: SegmentSpan = extendingTail
          ? reusedSegments[reusedSegments.length - 1]!
          : {
              slotId: nextSlotId++,
              stamp: expected,
              startRow: catalog.rawLength,
              endRow: catalog.rawLength,
              unverified: 0,
              ordered: true,
              firstSeq: null,
              lastSeq: null,
              digest: null,
              drops: [],
            };
        if (!extendingTail) reusedSegments.push(seg);

        const sealed = options.sealed?.get(files[file]!);
        if (sealed !== undefined && !extendingTail) {
          let rows = 0;
          for (const entry of sealed.entries(seg.slotId)) {
            if (seg.firstSeq === null) seg.firstSeq = entry.seq;
            if (seg.lastSeq !== null && entry.seq <= seg.lastSeq) seg.ordered = false;
            seg.lastSeq = entry.seq;
            if (entry.seq <= previousSeq) ordered = false;
            previousSeq = entry.seq;
            catalog.add(entry);
            if (entry.kind === 'team.event-log-dropped') seg.drops.push({ brief: entry.brief,
              slotId: seg.slotId, offset: entry.offset, length: entry.length, attempt: entry.attempt });
            if (++rows % 64 === 0) yield;
          }
          seg.endRow = catalog.rawLength;
          seg.digest = sealed.digest;
          continue;
        }
        const segHash: Hash | null = verifyPrefix ? createHash('sha256') : null;
        const fd = openSync(files[file]!, constants.O_RDONLY | NOFOLLOW);
        options.onRead?.('file', 0);
        try {
          const actual = fstatSync(fd);
          if (!actual.isFile()) throw new Error('the event log is not a regular file');
          if (!same(expected, actual)) throw new EventSourceChangedError();
          let offset = extendingTail ? seg.stamp.size : 0;
          let lineOffset = offset;
          let buffered = 0;
          while (offset < expected.size) {
            if (readBuf.length - buffered < CHUNK) {
              const grown = Buffer.allocUnsafe(Math.max(readBuf.length * 2, buffered + CHUNK));
              if (buffered > 0) readBuf.copy(grown, 0, 0, buffered);
              readBuf = grown;
            }
            const toRead = Math.min(CHUNK, expected.size - offset);
            const n = readSync(fd, readBuf, buffered, toRead, offset);
            if (n === 0) {
              if (!same(expected, fstatSync(fd))) throw new EventSourceChangedError();
              throw new Error('the event log ended while reading it');
            }
            options.onRead?.('bytes', n);
            segHash?.update(readBuf.subarray(buffered, buffered + n));
            offset += n;
            const total = buffered + n;
            let start = 0;
            for (;;) {
              const end = readBuf.indexOf(10, start);
              if (end < 0 || end >= total) break;
              const lineStr = readBuf.toString('utf8', start, end);
              const record = parse(lineStr);
              if (record) {
                const entry = brief(record, seg.slotId, lineOffset, end - start);
                if (seg.firstSeq === null) seg.firstSeq = entry.seq;
                if (seg.lastSeq !== null && entry.seq <= seg.lastSeq) seg.ordered = false;
                seg.lastSeq = entry.seq;
                if (entry.seq <= previousSeq) ordered = false;
                previousSeq = entry.seq;
                catalog.add(entry);
                if (entry.kind === 'team.event-log-dropped') {
                  seg.drops.push({ brief: entry.brief, slotId: seg.slotId, offset: entry.offset, length: entry.length, attempt: entry.attempt });
                }
              } else if (lineStr.trim() !== '') {
                seg.unverified++;
                unverified++;
              }
              lineOffset += end - start + 1;
              start = end + 1;
            }
            buffered = total - start;
            if (buffered > 0 && start > 0) readBuf.copy(readBuf, 0, start, total);
            scannedSinceGc += n;
            if (scannedSinceGc >= SCAN_GC_BYTES) {
              scannedSinceGc = 0;
              maybeCollectTransient();
            }
            yield;
          }
          if (buffered > 0) { seg.unverified++; unverified++; complete = false; }
        } finally { closeSync(fd); }
        seg.stamp = expected;
        seg.endRow = catalog.rawLength;
        if (segHash !== null) {
          if (file === files.length - 1) seg.prefixHash = segHash.copy();
          seg.digest = segHash.digest('hex');
        }
      }
    } finally {
      releaseReadBuf(readBuf);
    }

    if (!files.every((path, at) => same(stamps[at], stamp(path)))) throw new EventSourceChangedError();
    const slotToFile = new Map<number, number>();
    let segIdx = 0;
    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      if (stamps[fileIdx] === null) continue;
      const seg = reusedSegments[segIdx++];
      if (seg) slotToFile.set(seg.slotId, fileIdx);
    }
    const drops: EventOffset[] = [];
    for (const seg of reusedSegments) {
      const fileIdx = slotToFile.get(seg.slotId);
      if (fileIdx === undefined) continue;
      for (const d of seg.drops) drops.push(new EventOffset(d.brief, fileIdx, d.offset, d.length, d.attempt));
    }
    const entries = catalog.finish(slotToFile);
    const overallDigest = verifyPrefix ? reusedSegments.map((s) => s.digest ?? '').join(':') : null;
    const index: OffsetIndex = {
      files,
      stamps,
      entries,
      drops,
      unverified,
      full: !reusing && !(options.sealed !== undefined && options.sealed.size > 0
        && files.slice(0, -1).every((file, at) => stamps[at] === null || options.sealed!.has(file))),
      digest: overallDigest,
      complete,
      ordered,
      segments: reusedSegments,
      nextSlotId,
    };
    if (options.cache !== false) {
      if (complete) remember(key, index); else indexes.delete(key);
    }
    return index;
  } catch (error) {
    catalog.abort();
    // Preserve an untouched previous index if this attempt failed before mutating its lookup table
    // (for instance when a concurrent live append moved the tail during a fresh scan).
    if (options.cache !== false && (!reusing || catalog.lookupMutated)) {
      if (reusing) indexes.delete(key);
    }
    throw error;
  }
}

/** An optional exact in-process snapshot for a live segment about to close.
 * Never open/scan a source to invent a cache hit; a foreign descriptor change
 * leaves the caller on its ordinary raw fallback. */
export function cachedLiveEventOffsets(path: string): { stamp: Stamp; entries(): Generator<EventOffset> } | null {
  const expected = stamp(path); if (expected === null) return null;
  let found: OffsetIndex | undefined;
  for (const value of indexes.values()) {
    const index = value.active ?? value;
    if (index.complete && index.files.at(-1) === path && same(index.stamps.at(-1), expected)) found = index;
  }
  if (found === undefined || !(found.entries instanceof OffsetEntries)) return null;
  const segment = found.segments?.at(-1);
  if (segment === undefined || !same(segment.stamp, expected)) return null;
  const index = found;
  return { stamp: expected, *entries() { yield* segmentEventOffsets(index, index.files.length - 1); } };
}

/** Only this checked segment's rows, with no persistent page-cache pollution.
 *  Physical span coordinates remain valid when retention drops older rows. */
export function* segmentEventOffsets(index: OffsetIndex, file: number): Generator<EventOffset, void, void> {
  const entries = index.entries, segment = index.segments?.[file];
  if (!(entries instanceof OffsetEntries) || segment === undefined) throw new Error('the segment catalog cannot be streamed');
  const from = segment.startRow - entries.rawStart, to = segment.endRow - entries.rawStart;
  for (const row of entries.uncachedRange(from, to)) {
    if (row.file !== file) throw new Error('the offset catalog range names another segment');
    yield row;
  }
}

/** Advance only an append this process made while holding the event lock.
 * The descriptor before writing must be the exact verified live snapshot; the
 * descriptor and path after writing must name exactly those appended bytes.
 * A foreign inode/size/mtime/ctime change refuses the advance and invalidates
 * the cache, forcing full signed verification at the next read. No running
 * process identity, payload cache or persisted checkpoint is inferred here. */
export function advanceOwnedEventAppend(index: OffsetIndex, record: SignedEventRecord, bytes: Buffer,
  before: Stats, after: Stats, verifyPrefix: boolean): boolean {
  if (index.active !== undefined) return advanceOwnedEventAppend(index.active, record, bytes, before, after, verifyPrefix);
  if (index.entries instanceof JoinedOffsetEntries) return false;
  const found = [...indexes].find(([, cached]) => cached.entries === index.entries);
  if (found === undefined) return false;
  const [key] = found;
  let writer: CatalogWriter | undefined;
  const invalidate = (): false => { indexes.delete(key); return false; };
  try {
    const file = index.files.length - 1, path = index.files[file]!;
    const expected = index.stamps[file];
    if (!index.complete || !before.isFile() || !after.isFile() || before.nlink !== 1 || after.nlink !== 1
      || (process.getuid && (before.uid !== process.getuid() || after.uid !== process.getuid()))
      || (expected == null ? before.size !== 0 : !same(expected, before))
      || after.ino !== before.ino || after.size !== before.size + bytes.length
      || !same(after, stamp(path))
      || !index.files.slice(0, -1).every((one, at) => same(index.stamps[at], stamp(one)))) return invalidate();
    const segments = (index.segments ?? []).map(segment => ({ ...segment, drops: segment.drops.slice() }));
    const previous = expected == null ? undefined : segments.at(-1);
    if (verifyPrefix && before.size > 0 && previous?.prefixHash === undefined) return invalidate();
    const seg: SegmentSpan = previous ?? { slotId: index.nextSlotId ?? segments.length, stamp: after,
      startRow: index.entries.rawEnd, endRow: index.entries.rawEnd, unverified: 0,
      ordered: true, firstSeq: null, lastSeq: null, digest: null, drops: [] };
    const hash = verifyPrefix ? (seg.prefixHash?.copy() ?? createHash('sha256')).update(bytes) : null;
    const entry = brief(record, seg.slotId, before.size, bytes.length - 1);
    writer = new CatalogWriter(`${path}.offsets.jsonl`, index.entries, after.size, index.entries instanceof OffsetEntries ? index.entries.rawStart : 0);
    writer.add(entry);
    if (seg.firstSeq === null) seg.firstSeq = entry.seq;
    if (seg.lastSeq !== null && entry.seq <= seg.lastSeq) seg.ordered = false;
    seg.lastSeq = entry.seq; seg.stamp = after; seg.endRow = writer.rawLength;
    if (hash !== null) { seg.prefixHash = hash.copy(); seg.digest = hash.digest('hex'); }
    if (entry.kind === 'team.event-log-dropped') seg.drops.push({ brief: entry.brief, slotId: seg.slotId,
      offset: entry.offset, length: entry.length, attempt: entry.attempt });
    if (previous === undefined) segments.push(seg);
    const slotToFile = new Map<number, number>();
    let at = 0;
    for (let source = 0; source < index.files.length; source++) {
      if (source !== file && index.stamps[source] === null) continue;
      const segment = segments[at++]; if (segment) slotToFile.set(segment.slotId, source);
    }
    const entries = writer.finish(slotToFile);
    if (!same(after, stamp(path))) return invalidate();
    const stamps = index.stamps.slice(); stamps[file] = after;
    const latest = index.entries.at(-1)?.seq ?? 0;
    remember(key, { ...index, stamps, entries, full: false, segments,
      nextSlotId: Math.max(index.nextSlotId ?? 0, seg.slotId + 1),
      ordered: index.ordered && entry.seq > latest,
      drops: entry.kind === 'team.event-log-dropped' ? [...index.drops, new EventOffset(entry.brief, file, entry.offset, entry.length, entry.attempt)] : index.drops,
      digest: verifyPrefix ? segments.map(segment => segment.digest ?? '').join(':') : null });
    return true;
  } catch {
    writer?.abort();
    return invalidate();
  }
}

/** Single-pass streaming range scan for a segment about to be dropped: computes oldest/newest
 *  sequence and declared drop floor with one reusable 128 KB buffer and zero catalog files. */
export function scanEventRange(
  path: string,
  parse: (line: string) => SignedEventRecord | null,
): { oldest: number; newest: number; declaredOldest: number | null } | null {
  const expected = stamp(path);
  if (!expected) return null;
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  let readBuf = acquireReadBuf();
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || !same(expected, actual)) return null;
    let oldest = Infinity, newest = 0, declaredOldest: number | null = null, count = 0;
    let offset = 0, buffered = 0;
    while (offset < expected.size) {
      if (readBuf.length - buffered < CHUNK) {
        const grown = Buffer.allocUnsafe(Math.max(readBuf.length * 2, buffered + CHUNK));
        if (buffered > 0) readBuf.copy(grown, 0, 0, buffered);
        readBuf = grown;
      }
      const n = readSync(fd, readBuf, buffered, Math.min(CHUNK, expected.size - offset), offset);
      if (n === 0) return null;
      offset += n;
      const total = buffered + n;
      let start = 0;
      for (;;) {
        const end = readBuf.indexOf(10, start);
        if (end < 0 || end >= total) break;
        const record = parse(readBuf.toString('utf8', start, end));
        if (record) {
          count++;
          if (record.payload.seq < oldest) oldest = record.payload.seq;
          if (record.payload.seq > newest) newest = record.payload.seq;
          if (record.payload.kind === 'team.event-log-dropped' && record.payload.dropped_oldest_seq !== undefined) {
            declaredOldest = declaredOldest === null
              ? record.payload.dropped_oldest_seq
              : Math.min(declaredOldest, record.payload.dropped_oldest_seq);
          }
        }
        start = end + 1;
      }
      buffered = total - start;
      if (buffered > 0 && start > 0) readBuf.copy(readBuf, 0, start, total);
    }
    if (!same(expected, fstatSync(fd))) return null;
    return count === 0 ? null : { oldest, newest, declaredOldest };
  } finally {
    releaseReadBuf(readBuf);
    closeSync(fd);
  }
}

export function eventAt(index: OffsetIndex, entry: EventOffset, parse: (line: string) => SignedEventRecord | null, onRead?: SourceReadObserver): SignedEventRecord | null {
  const path = index.files[entry.file];
  if (!path) return null;
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  try {
    const expected = index.stamps[entry.file], opened = fstatSync(fd);
    // An append after the index read cannot invalidate an earlier complete
    // record. Replacement or truncation can; never follow either by accident.
    if (!expected || !opened.isFile()) return null;
    if (opened.ino !== expected.ino || opened.size < expected.size
      || (opened.size === expected.size && !same(expected, opened))) throw new EventSourceChangedError();
    onRead?.('line', 0);
    const bytes = Buffer.allocUnsafe(entry.length);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, entry.offset + read);
      if (n === 0) {
        if (!same(opened, fstatSync(fd))) throw new EventSourceChangedError();
        return null;
      }
      onRead?.('bytes', n);
      read += n;
    }
    const record = parse(bytes.toString('utf8'));
    if (!same(opened, fstatSync(fd))) throw new EventSourceChangedError();
    return record && record.payload.seq === entry.seq && offsetKey(record.payload) === offsetKey(entry) ? record : null;
  } finally { closeSync(fd); }
}
