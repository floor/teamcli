// The change feed's retained position: one bounded file per entity that gives every change, from
// any team and any source, one place in one sequence.
//
// It is an index, not a bus. Nothing is published to it and nothing decides from it: the only
// writer is the feed's own pump, which derives each line from the signed team logs and the records
// beside them, and the only reader is `team events`. Deleting the folder loses no state: the next
// follower starts a new sequence and a client holding an old cursor gets a `resync`.
//
// The sequence survives that deletion too. A new journal starts at the current time in
// milliseconds, above any seq an earlier one could have reached, so an old cursor can never be
// mistaken for a position in the new sequence and no epoch field is needed in the envelope.
//
// Appends are one write of whole lines under the journal lock. Readers need no lock: they take
// complete lines only, and a compaction replaces the file atomically, which a reader sees as a
// new inode and rereads.
import { closeSync, fstatSync, lstatSync, readFileSync, readSync, constants } from 'node:fs';
import { join } from 'node:path';
import { mkdirSync, openSync, writeSync } from '../host/guarded-fs.ts';
import { writeAtomic } from '../state.ts';
import { storesFolder } from '../store/store.ts';
import { CONTROL_KINDS, FEED_KINDS, type FeedDraft, type FeedEnvelope } from './envelope.ts';

/** How many changes `--since` can resume over, per entity. The file is compacted to this many once
 *  it holds twice as many, so it stays a few megabytes whatever the team does. */
export const JOURNAL_KEPT = 20_000;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** One retained line: the envelope, the dedupe key and the team's registry id. */
export type JournalLine = FeedEnvelope & { key: string; tid: string | null };

export type FeedPaths = { folder: string; journal: string; state: string; lock: string };

export function feedFolder(home: string): string {
  return join(storesFolder(home), 'events');
}

/** The entity's files. A team with no entity reads and writes under `_none`, a name no entity can
 *  take because entity names start with a letter or a digit. */
export function feedPaths(home: string, entity: string | null): FeedPaths {
  const name = entity === null ? '_none' : entity.replace(/[^A-Za-z0-9._-]/g, '_');
  const folder = feedFolder(home);
  return { folder, journal: join(folder, `${name}.jsonl`), state: join(folder, `${name}.state.json`), lock: join(folder, `${name}.lock`) };
}

const KINDS: ReadonlySet<string> = new Set([...FEED_KINDS, ...CONTROL_KINDS]);

function parseLine(text: string): JournalLine | null {
  try {
    const value = JSON.parse(text) as Partial<JournalLine> | null;
    if (value === null || typeof value !== 'object') return null;
    if (!Number.isSafeInteger(value.seq) || typeof value.at !== 'string' || typeof value.key !== 'string') return null;
    if (typeof value.kind !== 'string' || !KINDS.has(value.kind)) return null;
    return value as JournalLine;
  } catch {
    return null;
  }
}

/** The line as a client receives it: the two private fields are not in it. */
export function publicEnvelope(line: JournalLine): FeedEnvelope {
  return {
    seq: line.seq,
    at: line.at,
    entity: line.entity,
    team: line.team,
    seat: line.seat,
    kind: line.kind,
    ref: line.ref,
    ...(line.patch === undefined ? {} : { patch: line.patch }),
  };
}

export class Journal {
  private offset = 0;
  private ino = -1;
  private count = 0;
  newest: number | null = null;
  oldest: number | null = null;
  readonly keys = new Set<string>();
  readonly paths: FeedPaths;
  readonly entity: string | null;
  readonly kept: number;

  constructor(paths: FeedPaths, entity: string | null, kept: number = JOURNAL_KEPT) {
    this.paths = paths;
    this.entity = entity;
    this.kept = kept;
  }

  /** The lines written since the last call, in order. A replaced file is read again whole, and only
   *  what lies past the last line seen is returned. */
  refresh(): JournalLine[] {
    let size: number;
    let ino: number;
    try {
      const stat = lstatSync(this.paths.journal);
      if (!stat.isFile()) return [];
      size = stat.size;
      ino = stat.ino;
    } catch {
      return [];
    }
    if (ino !== this.ino || size < this.offset) {
      this.ino = ino;
      this.offset = 0;
      this.count = 0;
      this.oldest = null;
      this.keys.clear();
    }
    if (size === this.offset) return [];
    let fd: number;
    try {
      fd = openSync(this.paths.journal, constants.O_RDONLY | NOFOLLOW);
    } catch {
      return [];
    }
    let chunk: Buffer;
    try {
      const want = size - this.offset;
      chunk = Buffer.allocUnsafe(want);
      let got = 0;
      while (got < want) {
        const n = readSync(fd, chunk, got, want - got, this.offset + got);
        if (n === 0) break;
        got += n;
      }
      chunk = chunk.subarray(0, got);
    } finally {
      closeSync(fd);
    }
    const end = chunk.lastIndexOf(0x0a);
    if (end < 0) return [];
    this.offset += end + 1;
    const floor = this.newest ?? -1;
    const fresh: JournalLine[] = [];
    for (const text of chunk.subarray(0, end).toString('utf8').split('\n')) {
      const line = parseLine(text);
      if (line === null) continue;
      this.count += 1;
      this.keys.add(line.key);
      if (this.oldest === null) this.oldest = line.seq;
      if (line.seq > (this.newest ?? -1)) this.newest = line.seq;
      if (line.seq > floor) fresh.push(line);
    }
    return fresh;
  }

  /** Gives each draft the next seq and writes them as one append. Call under the lock, after
   *  `refresh`. `high` is the highest seq this entity has ever issued. */
  append(drafts: readonly FeedDraft[], high: number, nowMs: number): JournalLine[] {
    if (drafts.length === 0) return [];
    let next = Math.max(this.newest ?? 0, high, 0) + 1;
    if (next === 1) next = nowMs;
    const lines: JournalLine[] = drafts.map((one) => {
      const { key, tid, ...fields } = one;
      const line: JournalLine = { seq: next, entity: this.entity, ...fields, key, tid };
      next += 1;
      return line;
    });
    const bytes = Buffer.from(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
    mkdirSync(this.paths.folder, { recursive: true, mode: 0o700 });
    const fd = openSync(this.paths.journal, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NOFOLLOW, 0o600);
    try {
      for (let wrote = 0; wrote < bytes.length; ) wrote += writeSync(fd, bytes, wrote, bytes.length - wrote);
      const ino = fstatSync(fd).ino;
      if (ino !== this.ino) {
        this.ino = ino;
        this.offset = 0;
      }
    } finally {
      closeSync(fd);
    }
    this.offset += bytes.length;
    this.count += lines.length;
    for (const line of lines) this.keys.add(line.key);
    this.oldest ??= lines[0]!.seq;
    this.newest = lines[lines.length - 1]!.seq;
    return lines;
  }

  /** Every retained line, in order. */
  retained(): JournalLine[] {
    let text: string;
    try {
      text = readFileSync(this.paths.journal, 'utf8');
    } catch {
      return [];
    }
    const out: JournalLine[] = [];
    for (const raw of text.split('\n')) {
      if (raw === '') continue;
      const line = parseLine(raw);
      if (line !== null) out.push(line);
    }
    return out;
  }

  /** Keeps the newest `kept` lines once the file holds twice as many. Call under the lock. */
  compact(): void {
    if (this.count <= this.kept * 2) return;
    const lines = this.retained().slice(-this.kept);
    writeAtomic(this.paths.journal, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    this.ino = -1;
    this.refresh();
  }
}
