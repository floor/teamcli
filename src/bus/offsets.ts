// Derived offsets, not event payloads. The plain-history reader owns this cache;
// delivery authentication never consults it. Existing signed lines are readable
// without treating their old signatures as a live sender credential.
import { constants, openSync, closeSync, fstatSync, readSync, writeFileSync, renameSync, unlinkSync, lstatSync } from 'node:fs';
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
  files: string[]; stamps: (Stamp | null)[]; entries: EventOffset[];
  byId: Map<string, EventOffset | EventOffset[]>; unverified: number; full: boolean;
  digest: string | null;
  complete: boolean;
  ordered: boolean;
};
const indexes = new Map<string, OffsetIndex>();
const MAX_INDEX_ENTRIES = 262_144;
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
function addId(into: OffsetIndex['byId'], entry: EventOffset): void {
  const held = into.get(entry.record_id);
  if (held === undefined) into.set(entry.record_id, entry);
  else if (Array.isArray(held)) held.push(entry);
  else into.set(entry.record_id, [held, entry]);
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
  indexes.delete(key); indexes.set(key, index);
  let entries = 0;
  for (const [name, value] of [...indexes].reverse()) {
    if (entries + value.entries.length > MAX_INDEX_ENTRIES || indexes.size > MAX_INDEX_STORES) indexes.delete(name);
    else entries += value.entries.length;
  }
}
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
  const entries: EventOffset[] = [];
  const byId: OffsetIndex['byId'] = new Map();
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
            entries.push(entry);
            addId(byId, entry);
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
  if (grows) {
    for (const entry of entries) {
      previous!.entries.push(entry);
      addId(previous!.byId, entry);
    }
  }
  const index = { files, stamps, entries: grows ? previous!.entries : entries,
    byId: grows ? previous!.byId : byId, unverified, full: !grows, digest: hash?.digest('hex') ?? null, complete, ordered };
  if (complete) remember(key, index); else indexes.delete(key);
  // The sidecar is a derived offset index only. It is never sender evidence, and
  // a damaged or foreign sidecar cannot prevent the source log being read.
  if (unverified === 0 && !grows) {
    const sidecar = `${files[last]!}.offsets.json`;
    const temporary = `${sidecar}.${String(process.pid)}.new`;
    try {
      const old = stamp(sidecar);
      if (old !== null && lstatSync(sidecar).nlink !== 1) throw new Error('the offset index has multiple links');
      writeFileSync(temporary, JSON.stringify({ v: 1, stamps, entries }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, sidecar);
    } catch { try { unlinkSync(temporary); } catch { /* Optional, derived cache. */ } }
  }
  return index;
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
