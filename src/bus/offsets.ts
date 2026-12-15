// Derived offsets, not event payloads. The plain-history reader owns this cache;
// delivery authentication never consults it. Existing signed lines are readable
// without treating their old signatures as a live sender credential.
import { constants, openSync, closeSync, fstatSync, readSync, writeFileSync, renameSync, unlinkSync, lstatSync } from 'node:fs';
import type { EventBrief, SignedEventRecord } from './log.ts';

export type EventOffset = EventBrief & { file: number; offset: number; length: number; attempt?: number };
type Stamp = { ino: number; size: number; mtimeMs: number; ctimeMs: number };
export type OffsetIndex = {
  files: string[]; stamps: (Stamp | null)[]; entries: EventOffset[];
  byKey: Map<string, EventOffset>; unverified: number; full: boolean;
};
const indexes = new Map<string, OffsetIndex>();
const MAX_INDEX_ENTRIES = 262_144;
const MAX_INDEX_STORES = 64;
const CHUNK = 64 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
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
  return { file, offset, length, seq: p.seq, kind: p.kind, record_id: p.record_id, session: p.session,
    ...(p.ts === undefined ? {} : { ts: p.ts }), ...(p.seat === undefined ? {} : { seat: p.seat }),
    ...(p.from === undefined ? {} : { from: p.from }), ...(p.to === undefined ? {} : { to: p.to }),
    ...(p.attempt === undefined ? {} : { attempt: p.attempt }) };
}

/** Index only the newly appended bytes. Replacements, rotations and truncations
 * rebuild the derived index. One record at a time is parsed, then discarded. */
export function* eventOffsetsSteps(
  files: string[], parse: (line: string) => SignedEventRecord | null,
): Generator<void, OffsetIndex, void> {
  const key = files.join('\0'), stamps = files.map(stamp), last = files.length - 1;
  const previous = indexes.get(key);
  if (previous && stamps.every((value, at) => same(value, previous.stamps[at]))) return { ...previous, full: false };
  const grows = previous !== undefined && previous.unverified === 0
    && stamps.slice(0, last).every((value, at) => same(value, previous.stamps[at]))
    && previous.stamps[last] != null && stamps[last] != null
    && previous.stamps[last]!.ino === stamps[last]!.ino && stamps[last]!.size >= previous.stamps[last]!.size;
  const entries: EventOffset[] = [];
  const byKey = new Map<string, EventOffset>();
  let unverified = 0;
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
        pending = Buffer.concat([pending, chunk.subarray(0, n)]); offset += n;
        let start = 0;
        for (;;) {
          const end = pending.indexOf(10, start);
          if (end < 0) break;
          const record = parse(pending.toString('utf8', start, end));
          if (record) {
            const entry = brief(record, file, lineOffset, end - start);
            entries.push(entry);
            const word = offsetKey(record.payload);
            if (!byKey.has(word)) byKey.set(word, entry);
          } else if (pending.toString('utf8', start, end).trim() !== '') unverified++;
          lineOffset += end - start + 1; start = end + 1;
        }
        pending = Buffer.from(pending.subarray(start));
        yield;
      }
      if (pending.length) unverified++;
    } finally { closeSync(fd); }
  }
  if (!files.every((path, at) => same(stamps[at], stamp(path)))) throw new Error('the event log changed during its read');
  if (grows) {
    for (const entry of entries) {
      previous!.entries.push(entry);
      const word = offsetKey(entry);
      if (!previous!.byKey.has(word)) previous!.byKey.set(word, entry);
    }
  }
  const index = { files, stamps, entries: grows ? previous!.entries : entries,
    byKey: grows ? previous!.byKey : byKey, unverified, full: !grows };
  if (unverified === 0) remember(key, index); else indexes.delete(key);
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
    if (!same(index.stamps[entry.file], fstatSync(fd))) return null;
    const bytes = Buffer.alloc(entry.length);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, entry.offset + read);
      if (n === 0) return null;
      read += n;
    }
    const record = parse(bytes.toString('utf8'));
    return record && record.payload.seq === entry.seq && offsetKey(record.payload) === offsetKey(entry) ? record : null;
  } finally { closeSync(fd); }
}
