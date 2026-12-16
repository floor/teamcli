// Derived offsets, not event payloads. The plain-history reader owns this cache;
// delivery authentication never consults it. Existing signed lines are readable
// without treating their old signatures as a live sender credential.
import { constants, openSync, closeSync, fstatSync, readSync, writeSync, unlinkSync, lstatSync, ftruncateSync } from 'node:fs';
import type { EventBrief, SignedEventRecord } from './log.ts';
import { createHash, type Hash } from 'node:crypto';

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
export type OffsetIndex = {
  files: string[]; stamps: (Stamp | null)[]; entries: OffsetEntries; unverified: number; full: boolean;
  digest: string | null;
  complete: boolean;
  ordered: boolean;
};
const indexes = new Map<string, OffsetIndex>();
const PAGE_ENTRIES = 128;
const CACHED_PAGES_PER_ROOT = 8;
const LOOKUP_SLOT_BYTES = 16;
const MAX_INDEX_STORES = 64;
const CHUNK = 64 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const words = new Map<string, string>();
// Cached metadata owns just its text, not a parser slice of a much larger line.
// UTF-16 preserves every code unit, including escaped lone surrogates.
const ownText = (value: string): string => Buffer.from(value, 'utf16le').toString('utf16le');
function word(value: string): string {
  if (value.length > 512) return ownText(value);
  const found = words.get(value);
  if (found !== undefined) return found;
  if (words.size >= 2048) words.delete(words.keys().next().value!);
  const owned = ownText(value);
  words.set(owned, owned); return owned;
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
function remember(key: string, index: OffsetIndex): void {
  // Each root owns a small page cache. A large root cannot evict every other
  // root and force its unchanged history to be rebuilt on the next pass.
  indexes.delete(key); indexes.set(key, index);
  while (indexes.size > MAX_INDEX_STORES) indexes.delete(indexes.keys().next().value!);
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
/** Disk-backed metadata, with at most eight pages retained per root. The catalog
 * is built from checked source bytes in this process, never trusted on restart.
 * Callers receive one record at a time; payloads are never stored here. */
const offsetFiles = new FinalizationRegistry<number>(fd => { try { closeSync(fd); } catch { /* Already gone. */ } });
class OffsetFile {
  readonly fd: number;
  constructor(fd: number) { this.fd = fd; offsetFiles.register(this, fd); }
}
export class OffsetEntries implements Iterable<EventOffset> {
  readonly file: OffsetFile;
  readonly length: number;
  readonly pages: number[];
  readonly lookup: OffsetFile;
  readonly capacity: number;
  readonly stamp: Stamp;
  private readonly cache = new Map<number, EventOffset[]>();
  constructor(file: OffsetFile, length: number, pages: number[], lookup: OffsetFile, capacity: number, held: Stamp) {
    this.file = file; this.length = length; this.pages = pages; this.lookup = lookup; this.capacity = capacity; this.stamp = held;
  }
  get(at: number): EventOffset | undefined {
    if (at < 0 || at >= this.length) return undefined;
    const page = Math.floor(at / PAGE_ENTRIES);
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
        const bytes = Buffer.alloc(end - start);
        let count = 0;
        while (count < bytes.length) {
          const n = readSync(fd, bytes, count, bytes.length - count, start + count);
          if (n === 0) throw new Error('the offset catalog ended inside a page');
          count += n;
        }
        if (!same(actual, fstatSync(fd))) throw new Error('the offset catalog changed during its read');
        rows = bytes.toString('utf8').trimEnd().split('\n').filter(Boolean).map(line => {
          const [brief, file, offset, length, attempt] = JSON.parse(line) as CatalogRow;
          return new EventOffset(brief, file, offset, length, attempt ?? undefined);
        });
        this.cache.set(page, rows);
        while (this.cache.size > CACHED_PAGES_PER_ROOT) this.cache.delete(this.cache.keys().next().value!);
      }
    }
    return rows[at % PAGE_ENTRIES];
  }
  at(at: number): EventOffset | undefined { return this.get(at < 0 ? this.length + at : at); }
  *[Symbol.iterator](): Generator<EventOffset> {
    for (let at = 0; at < this.length; at++) yield this.get(at)!;
  }
  *matching(key: string): Generator<EventOffset> {
    const [a, b] = idHash(key);
    const bytes = Buffer.alloc(LOOKUP_SLOT_BYTES);
    for (let probe = 0; probe < this.capacity; probe++) {
      const slot = ((a + probe) >>> 0) % this.capacity;
      if (readSync(this.lookup.fd, bytes, 0, bytes.length, slot * bytes.length) !== bytes.length) throw new Error('the offset lookup ended inside a slot');
      const row = bytes.readUInt32LE(8);
      if (row === 0) return;
      if (bytes.readUInt32LE(0) === a && bytes.readUInt32LE(4) === b) {
        const entry = this.get(row - 1);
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

/** A rebuild streams small pages to a new catalog; an append writes only the
 * tail. Unchanged source stamps never rewrite the catalog. No whole-history
 * stringify, payload array or process-wide entry budget is involved. */
class CatalogWriter {
  readonly path: string;
  readonly file: OffsetFile;
  readonly fd: number;
  readonly pages: number[];
  lookup: OffsetFile;
  capacity: number;
  private readonly slot = Buffer.alloc(LOOKUP_SLOT_BYTES);
  readonly startSize: number;
  length: number;
  private offset: number;
  private pending = '';
  private closed = false;
  constructor(path: string, previous?: OffsetEntries, sourceBytes = 0) {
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
    this.length = previous?.length ?? 0;
    this.pages = previous?.pages.slice() ?? [];
    this.capacity = previous?.capacity ?? 2 ** Math.min(27, Math.max(10, Math.ceil(Math.log2(Math.max(1, sourceBytes / 32)))));
    this.lookup = previous?.lookup ?? new OffsetFile(anonymousFile(`${path}.lookup`));
    if (!previous) ftruncateSync(this.lookup.fd, this.capacity * LOOKUP_SLOT_BYTES);
    this.startSize = previous?.stamp.size ?? 0;
    this.offset = this.startSize;
  }
  add(entry: EventOffset): void {
    if (this.length % PAGE_ENTRIES === 0) { this.flush(); this.pages.push(this.offset); }
    const line = `${JSON.stringify([entry.brief, entry.file, entry.offset, entry.length, entry.attempt ?? null])}\n`;
    this.pending += line; this.offset += Buffer.byteLength(line); this.length++;
    if (this.length > this.capacity / 2) this.growLookup();
    this.addLookup(offsetKey(entry), this.length);
    if (Buffer.byteLength(this.pending) >= CHUNK) this.flush();
  }
  private addLookup(key: string, row: number): void {
    const [a, b] = idHash(key), bytes = this.slot;
    for (let probe = 0; probe < this.capacity; probe++) {
      const slot = ((a + probe) >>> 0) % this.capacity;
      if (readSync(this.lookup.fd, bytes, 0, bytes.length, slot * bytes.length) !== bytes.length) throw new Error('the offset lookup ended inside a slot');
      if (bytes.readUInt32LE(8) !== 0) continue;
      bytes.writeUInt32LE(a, 0); bytes.writeUInt32LE(b, 4); bytes.writeUInt32LE(row, 8);
      if (writeSync(this.lookup.fd, bytes, 0, bytes.length, slot * bytes.length) !== bytes.length) throw new Error('the offset lookup write was incomplete');
      return;
    }
    throw new Error('the offset lookup is full');
  }
  private growLookup(): void {
    this.flush();
    // Rehash metadata pages, never payloads or a whole retained array. The new
    // table is sparse on disk; its size does not become process heap.
    const entries = new OffsetEntries(this.file, this.length - 1, this.pages, this.lookup, this.capacity, fstatSync(this.fd));
    this.lookup = new OffsetFile(anonymousFile(`${this.path}.lookup`));
    this.capacity *= 2;
    ftruncateSync(this.lookup.fd, this.capacity * LOOKUP_SLOT_BYTES);
    let row = 0;
    for (const entry of entries) this.addLookup(offsetKey(entry), ++row);
  }
  private flush(): void {
    if (this.pending === '') return;
    const bytes = Buffer.from(this.pending);
    let at = 0;
    while (at < bytes.length) at += writeSync(this.fd, bytes, at, bytes.length - at, this.offset - bytes.length + at);
    this.pending = '';
  }
  finish(): OffsetEntries {
    this.flush(); const held = fstatSync(this.fd);
    this.closed = true;
    return new OffsetEntries(this.file, this.length, this.pages, this.lookup, this.capacity, held);
  }
  abort(): void {
    if (!this.closed) { ftruncateSync(this.fd, this.startSize); this.closed = true; }
  }
}
let catalogSerial = 0;

function brief(record: SignedEventRecord, file: number, offset: number, length: number): EventOffset {
  const p = record.payload;
  return new EventOffset({ seq: p.seq, kind: word(p.kind), record_id: ownText(p.record_id), session: word(p.session),
    ...(p.ts === undefined ? {} : { ts: word(p.ts) }), ...(p.seat === undefined ? {} : { seat: word(p.seat) }),
    ...(p.from === undefined ? {} : { from: word(p.from) }), ...(p.to === undefined ? {} : { to: word(p.to) }) },
    file, offset, length, p.attempt);
}

/** Index only the newly appended bytes. Replacements, rotations and truncations
 * rebuild the derived index. One record at a time is parsed, then discarded. */
export function* eventOffsetsSteps(
  files: string[], parse: (line: string) => SignedEventRecord | null,
  options: { scope?: string; verifyPrefix?: boolean } = {},
): Generator<void, OffsetIndex, void> {
  // Different retained-slot limits often name the same live log padded with
  // absent segments. They must share one index, not duplicate its whole metadata.
  files = files.filter((path, at) => at === files.length - 1 || stamp(path) !== null);
  const baseKey = files.join('\0');
  const key = `${baseKey}\0mode:${options.scope ?? 'plain'}`, stamps = files.map(stamp), last = files.length - 1;
  for (const name of indexes.keys()) if (name.startsWith(`${baseKey}\0mode:`) && name !== key) indexes.delete(name);
  const previous = indexes.get(key);
  if (previous && stamps.every((value, at) => same(value, previous.stamps[at]))) return { ...previous, full: false };
  let grows = previous !== undefined && previous.complete
    && stamps.slice(0, last).every((value, at) => same(value, previous.stamps[at]))
    && previous.stamps[last] != null && stamps[last] != null
    && previous.stamps[last]!.ino === stamps[last]!.ino && stamps[last]!.size >= previous.stamps[last]!.size;
  let hash: Hash | null = options.verifyPrefix ? createHash('sha256') : null;
  if (grows && hash !== null) {
    // A changed file may be a rewrite followed by an append. Recheck the
    // previously authenticated bytes before trusting any cached signed metadata.
    const chunk = Buffer.alloc(CHUNK);
    for (let at = 0; at < files.length; at++) {
      const size = previous!.stamps[at]?.size ?? 0;
      if (size === 0) continue;
      const fd = openSync(files[at]!, constants.O_RDONLY | NOFOLLOW);
      try {
        if (!same(stamps[at], fstatSync(fd))) throw new Error('the event log changed while opening its prefix');
        let offset = 0;
        while (offset < size) {
          const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
          if (n === 0) throw new Error('the event log ended inside its verified prefix');
          hash.update(chunk.subarray(0, n)); offset += n;
          yield;
        }
      } finally { closeSync(fd); }
    }
    if (hash.copy().digest('hex') !== previous!.digest) {
      grows = false;
      hash = createHash('sha256');
    }
  }
  const catalog = new CatalogWriter(`${files[last]!}.offsets.jsonl`, grows ? previous!.entries : undefined, stamps.reduce((bytes, value) => bytes + (value?.size ?? 0), 0));
  try {
  let unverified = grows ? previous!.unverified : 0;
  let complete = true;
  let ordered = grows ? previous!.ordered : true;
  let previousSeq = grows ? previous!.entries.at(-1)?.seq ?? 0 : 0;
  const chunk = Buffer.alloc(CHUNK);
  for (let file = grows ? last : 0; file < files.length; file++) {
    const expected = stamps[file];
    if (!expected) continue;
    const fd = openSync(files[file]!, constants.O_RDONLY | NOFOLLOW);
    try {
      const actual = fstatSync(fd);
      if (!actual.isFile() || !same(expected, actual)) throw new Error('the event log changed while opening it');
      let offset = grows ? previous!.stamps[last]!.size : 0;
      let lineOffset = offset, pending = Buffer.alloc(0);
      while (offset < expected.size) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, expected.size - offset), offset);
        if (n === 0) throw new Error('the event log ended while reading it');
        hash?.update(chunk.subarray(0, n));
        pending = Buffer.concat([pending, chunk.subarray(0, n)]); offset += n;
        let start = 0;
        for (;;) {
          const end = pending.indexOf(10, start);
          if (end < 0) break;
          const record = parse(pending.toString('utf8', start, end));
          if (record) {
            const entry = brief(record, file, lineOffset, end - start);
            if (entry.seq <= previousSeq) ordered = false;
            previousSeq = entry.seq;
            catalog.add(entry);
          } else if (pending.toString('utf8', start, end).trim() !== '') unverified++;
          lineOffset += end - start + 1; start = end + 1;
        }
        pending = Buffer.from(pending.subarray(start));
        yield;
      }
      if (pending.length) { unverified++; complete = false; }
    } finally { closeSync(fd); }
  }
  if (!files.every((path, at) => same(stamps[at], stamp(path)))) throw new Error('the event log changed during its read');
  const entries = catalog.finish();
  const index = { files, stamps, entries,
    unverified, full: !grows, digest: hash?.digest('hex') ?? null, complete, ordered };
  if (complete) remember(key, index); else indexes.delete(key);
  return index;
  } catch (error) { indexes.delete(key); catalog.abort(); throw error; }
}

export function eventAt(index: OffsetIndex, entry: EventOffset, parse: (line: string) => SignedEventRecord | null): SignedEventRecord | null {
  const path = index.files[entry.file];
  if (!path) return null;
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  try {
    const expected = index.stamps[entry.file], opened = fstatSync(fd);
    // An append after the index read cannot invalidate an earlier complete
    // record. Replacement or truncation can; never follow either by accident.
    if (!expected || !opened.isFile() || opened.ino !== expected.ino || opened.size < expected.size
      || (opened.size === expected.size && !same(expected, opened))) return null;
    const bytes = Buffer.alloc(entry.length);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, entry.offset + read);
      if (n === 0) return null;
      read += n;
    }
    const record = parse(bytes.toString('utf8'));
    if (!same(opened, fstatSync(fd))) return null;
    return record && record.payload.seq === entry.seq && offsetKey(record.payload) === offsetKey(entry) ? record : null;
  } finally { closeSync(fd); }
}
