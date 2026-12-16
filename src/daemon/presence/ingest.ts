// The daemon's presence ingester: one instance per canonical route, created and driven by the
// machine daemon after it owns its lock (the host owns the shared 500 ms timer, the one-in-flight
// guard per route and cleanup). This module never starts a timer, a service or a second daemon.
//
// One step is a bounded asynchronous batch: a spool folder is listed, at most `maxRecords`
// records are considered, and at most `maxRecordBytes` is read from any one record. A step never
// scans the whole log: the durable index (ids already applied, the last seq, the newest line) is
// loaded once per seat, chunked with awaits so other routes keep running, and every later step
// appends using bounded lookup memory. A load that fails for I/O is retried after a short delay, not on every
// beat; a log that is structurally corrupt is faulted once and left alone.
//
// Durability boundary (stated exactly, no more): a record is consumed from the spool only after
// its line was appended and fsynced. The log is the source of truth; `current.json` is rebuilt
// from it whenever the two disagree, including after a crash between append and projection write.
// At startup every id in the log is in the derived disk lookup, so a replayed spool file — old or new —
// never appends a second line. An incomplete trailing line (a crash mid-append) is truncated
// before the next append. This is at-most-once *within one log this daemon owned*; concurrent
// writers are excluded by the daemon's own single-instance ownership, not by this module.
//
// Close quiesces: it refuses new steps, awaits the one in-flight step, and only then writes the
// final `stopped` channel record and resolves. It never releases anything early and has no
// timeout; if an fs write cannot complete, close stays pending, which is the honest state.
import { constants, type Dirent } from 'node:fs';
import { readFile, readdir, stat, type FileHandle } from 'node:fs/promises';
import { mkdir, open, rename, truncate, unlink } from '../../host/guarded-fs-promises.ts';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { STATE_FILE } from '../../state.ts';
import {
  PRESENCE_FORMAT, PRESENCE_SESSION_START_RAW, PRESENCE_STATE_OF, isPresenceBinding, presenceFutureBeyond, presenceNewer,
  readPresenceLogLine, readPresenceReading, readPresenceRecord,
  type PresenceLogLine, type PresenceReading, type PresenceRecord, type PresenceStatus,
} from './contract.ts';
import {
  isPresenceSeatName, presencePaths, presenceSessionDir, presenceStatusPath, type PresencePaths,
} from './spool.ts';

/** The bounded batch defaults the daemon host should pass through unchanged. */
export const PRESENCE_MAX_RECORDS_PER_STEP = 64;
export const PRESENCE_MAX_RECORD_BYTES = 64 * 1024;
export const PRESENCE_LOG_CHUNK_BYTES = 64 * 1024;
/** The ingester's own channel record is refreshed at most this often when nothing changes. */
export const PRESENCE_STATUS_HEARTBEAT_MS = 5_000;
/** A failed index load is retried after this delay, never on every beat. */
export const PRESENCE_LOAD_RETRY_MS = 5_000;

export type PresenceRefusal = { seat: string; id: string; why: string };

/** What one bounded step did. `pending` means a later step has more spool work on this route.
 *  `healthy` is the route verdict the daemon consumes: true only when this step ended fully
 *  caught up, with no error, and every seat it has loaded is settled — its index loaded with no
 *  structural fault, and no unreadable index or binding read still unrecovered. A fatal log fault
 *  and an unrecovered append or binding failure keep it false on later steps even when the error
 *  is reported only once. An absent route or a route with no current projection is false as
 *  well: health is never asserted from no events. */
export type PresenceIngestResult = {
  ingested: PresenceLogLine[];
  rejected: PresenceRefusal[];
  stale: PresenceRefusal[];
  repaired: string[];
  errors: PresenceRefusal[];
  pending: boolean;
  closed: boolean;
  healthy: boolean;
  /** True when every inspected seat's log/index settled with no errors, backlog, or close. */
  settled?: boolean;
};

export type PresenceIngestInput = {
  /** The team file's folder (today `.agents`), never the checkout root. */
  stateDir: string;
  session: string;
  maxRecords?: number;
  maxRecordBytes?: number;
  now?: () => Date;
  /** The durable line writer. Production uses the fsync'd append above; a test replaces it to
   *  stage the failure this module must survive: bytes that landed while fsync failed. */
  append?: (path: string, line: PresenceLogLine) => Promise<void>;
  /** Test-only observer invoked whenever exact duplicate verification falls back to scanning the log. */
  onLogRescan?: (id: string) => void;
  /** Test-only observer invoked when a queued multi-chunk cold load acquires or releases a slot. */
  onColdLoad?: (phase: 'start' | 'end', seat: string) => void;
};

export type PresenceCloseResult = { quiesced: true };

export type PresenceIngester = {
  /** One bounded, asynchronous batch. A call while a step is in flight returns that same step,
   *  so there is never more than one in-flight batch per route. After `close()` it returns a
   *  closed result without doing work. */
  step(): Promise<PresenceIngestResult>;
  /** Refuses new steps, awaits the in-flight one (including any write already started), then
   *  writes the final channel record. Resolves only when no further write can start. */
  close(): Promise<PresenceCloseResult>;
  isClosed(): boolean;
};

const INGEST_CHECKPOINT_VERSION = 1;
const INGEST_FP_BYTES = 64;
// Source: 2026-12-16 Mac-scale measurement across 12 roots / 96 uncheckpointed seats
// (264 MB presence logs, up to 9 MB/seat). Uncapped concurrent cold loads spiked standalone
// RSS by +161.6 MB (pushing the daemon from ~175 MB steady to 331.5 MB against its 250 MB
// budget). Each active 9 MB cold load holds ~10-15 MB transient state (53-bit fingerprint
// Set, 64 KiB chunk buffer, parsed line garbage); capping process-wide cold loads at 2 keeps
// transient cold-start memory well inside the ~75 MB headroom under 250 MB while overlapping
// disk reads across two seats.
export const PRESENCE_COLD_LOAD_MAX_CONCURRENT = 2;

type ColdLoadWaiter = {
  cancelled: boolean;
  resolve: (acquired: boolean) => void;
};

let activeColdLoads = 0;
const coldLoadQueue: ColdLoadWaiter[] = [];

function acquireColdLoadSlot(
  isCancelled: () => boolean,
  registerCancel: (cancel: () => void) => () => void,
): Promise<boolean> {
  if (isCancelled()) return Promise.resolve(false);
  if (activeColdLoads < PRESENCE_COLD_LOAD_MAX_CONCURRENT) {
    activeColdLoads += 1;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let unregister: () => void = () => {};
    const waiter: ColdLoadWaiter = {
      cancelled: false,
      resolve: (acquired: boolean) => {
        unregister();
        resolve(acquired);
      },
    };
    unregister = registerCancel(() => {
      if (waiter.cancelled) return;
      waiter.cancelled = true;
      const idx = coldLoadQueue.indexOf(waiter);
      if (idx !== -1) coldLoadQueue.splice(idx, 1);
      resolve(false);
    });
    coldLoadQueue.push(waiter);
  });
}

function releaseColdLoadSlot(): void {
  activeColdLoads = Math.max(0, activeColdLoads - 1);
  while (activeColdLoads < PRESENCE_COLD_LOAD_MAX_CONCURRENT && coldLoadQueue.length > 0) {
    const next = coldLoadQueue.shift()!;
    if (next.cancelled) continue;
    activeColdLoads += 1;
    next.resolve(true);
    return;
  }
}
// 64 KiB Bloom filter (524,288 bits, k=5 hashes) per active seat: ~6 MB across 96 seats.
// False negatives are impossible; rare steady-state false positives (~0.2% at 36k IDs) verify
// exact equality via a single streaming scan of `events.jsonl` with zero retained ID strings.
const INGEST_BLOOM_BYTES = 64 * 1024;
const INGEST_BLOOM_BITS = INGEST_BLOOM_BYTES * 8;
const INGEST_BLOOM_MASK = INGEST_BLOOM_BITS - 1;
const INGEST_BLOOM_HASHES = 5;
const RECENT_IDS_CAP = 256;

function idHashPair(id: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 16;
  return [h1 >>> 0, h2 >>> 0];
}

/** 53-bit exact-integer fingerprint used transiently during a cold full-log scan so Bloom false
 *  positives never trigger O(N^2) prefix rescans; freed as soon as loadIndex returns. */
function idFp53(id: string): number {
  const [h1, h2] = idHashPair(id);
  return h1 * 0x200000 + (h2 & 0x1fffff);
}

function bloomAdd(buf: Buffer, id: string): void {
  const [a, h2] = idHashPair(id);
  const b = h2 | 1;
  for (let i = 0; i < INGEST_BLOOM_HASHES; i++) {
    const bit = ((a + Math.imul(b, i)) >>> 0) & INGEST_BLOOM_MASK;
    buf[bit >>> 3] = (buf[bit >>> 3] ?? 0) | (1 << (bit & 7));
  }
}

function bloomMightContain(buf: Buffer | null, id: string): boolean {
  if (buf === null) return false;
  const [a, h2] = idHashPair(id);
  const b = h2 | 1;
  for (let i = 0; i < INGEST_BLOOM_HASHES; i++) {
    const bit = ((a + Math.imul(b, i)) >>> 0) & INGEST_BLOOM_MASK;
    if (((buf[bit >>> 3] ?? 0) & (1 << (bit & 7))) === 0) return false;
  }
  return true;
}

async function readRangeBytes(handle: FileHandle, start: number, len: number): Promise<Buffer> {
  if (len <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await handle.read(out, got, len - got, start + got);
    if (bytesRead === 0) return out.subarray(0, got);
    got += bytesRead;
  }
  return out;
}

async function logContainsId(handle: FileHandle, id: string, endOffset: number): Promise<boolean> {
  if (endOffset <= 0) return false;
  const needle = Buffer.from(id, 'utf8');
  const initialCap = Math.min(PRESENCE_LOG_CHUNK_BYTES + 4096, endOffset);
  let readBuf = Buffer.allocUnsafe(initialCap);
  let buffered = 0;
  let position = 0;
  while (position < endOffset) {
    const toRead = Math.min(PRESENCE_LOG_CHUNK_BYTES, endOffset - position);
    if (readBuf.length - buffered < toRead) {
      const grown = Buffer.allocUnsafe(Math.max(readBuf.length * 2, buffered + toRead));
      if (buffered > 0) readBuf.copy(grown, 0, 0, buffered);
      readBuf = grown;
    }
    const { bytesRead } = await handle.read(readBuf, buffered, toRead, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const total = buffered + bytesRead;
    let from = 0;
    for (;;) {
      const nl = readBuf.indexOf(0x0a, from);
      if (nl === -1 || nl >= total) break;
      const hit = readBuf.indexOf(needle, from);
      if (hit !== -1 && hit < nl) {
        const parsed = readPresenceLogLine(readBuf.toString('utf8', from, nl));
        if (!('why' in parsed) && parsed.id === id) return true;
      }
      from = nl + 1;
    }
    buffered = total - from;
    if (buffered > 0 && from > 0) readBuf.copy(readBuf, 0, from, total);
  }
  return false;
}

async function logFileContainsId(logPath: string, id: string): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(logPath, 'r');
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return false;
    throw error;
  }
  try {
    const size = (await handle.stat()).size;
    return await logContainsId(handle, id, size);
  } finally {
    await handle.close();
  }
}

type PersistedCheckpoint = {
  ino: number;
  offset: number;
  seq: number;
  count: number;
  headFp: Buffer;
  tailFp: Buffer;
  newest: Map<string, PresenceLogLine>;
  bloom: Buffer;
};

async function readCheckpointMeta(paths: PresencePaths): Promise<Omit<PersistedCheckpoint, 'bloom'> | null> {
  let text: string;
  try {
    text = await readFile(paths.ingestCheckpoint, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  if (
    row.v !== INGEST_CHECKPOINT_VERSION
    || typeof row.ino !== 'number' || !Number.isFinite(row.ino)
    || typeof row.offset !== 'number' || !Number.isInteger(row.offset) || row.offset <= 0
    || typeof row.seq !== 'number' || !Number.isInteger(row.seq) || row.seq < 1
    || typeof row.count !== 'number' || !Number.isInteger(row.count) || row.count < 1
    || typeof row.headFp !== 'string' || typeof row.tailFp !== 'string'
    || row.newest === null || typeof row.newest !== 'object' || Array.isArray(row.newest)
  ) {
    return null;
  }
  const headFp = Buffer.from(row.headFp, 'hex');
  const tailFp = Buffer.from(row.tailFp, 'hex');
  const expectedFpLen = Math.min(INGEST_FP_BYTES, row.offset);
  if (headFp.length !== expectedFpLen || tailFp.length !== expectedFpLen) return null;
  const newest = new Map<string, PresenceLogLine>();
  for (const [binding, rawLine] of Object.entries(row.newest as Record<string, unknown>)) {
    if (!isPresenceBinding(binding)) return null;
    const checked = readPresenceLogLine(JSON.stringify(rawLine));
    if ('why' in checked || checked.binding !== binding) return null;
    newest.set(binding, checked);
  }
  return { ino: row.ino, offset: row.offset, seq: row.seq, count: row.count, headFp, tailFp, newest };
}

async function loadValidCheckpoint(
  paths: PresencePaths,
  handle: FileHandle,
  logIno: number,
  logSize: number,
): Promise<PersistedCheckpoint | null> {
  const meta = await readCheckpointMeta(paths);
  if (meta === null || meta.ino !== logIno || meta.offset > logSize) return null;
  let bloom: Buffer;
  try {
    bloom = await readFile(paths.ingestBloom);
  } catch {
    return null;
  }
  if (bloom.length !== INGEST_BLOOM_BYTES) return null;
  const actualHead = await readRangeBytes(handle, 0, meta.headFp.length);
  if (!actualHead.equals(meta.headFp)) return null;
  const actualTail = await readRangeBytes(handle, meta.offset - meta.tailFp.length, meta.tailFp.length);
  if (!actualTail.equals(meta.tailFp)) return null;
  return { ...meta, bloom };
}

async function writeFileAtomicBytes(path: string, bytes: Buffer | string): Promise<void> {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.chmod(0o600);
      let at = 0;
      while (at < buf.length) {
        const { bytesWritten } = await handle.write(buf, at, buf.length - at, at);
        if (bytesWritten === 0) throw new Error('short write');
        at += bytesWritten;
      }
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch {
    try { await unlink(temporary); } catch { /* best-effort temp cleanup */ }
  }
}

type SeatIndex = {
  loaded: boolean;
  loading: Promise<void> | null;
  loadNotes: PresenceIngestResult | null;
  faulted: string | null;
  faultReported: boolean;
  retryAt: number;
  seq: number;
  seenCount: number;
  bloom: Buffer | null;
  recentIds: Set<string>;
  /** The newest applied line for `currentBinding`, or null when that binding has none yet. */
  current: PresenceLogLine | null;
  /** Which binding `current` belongs to. A successor launch moves it without a log reload. */
  currentBinding: string | null;
  selected: boolean;
  /** The newest applied line per binding, from the whole log. Filtering by the current binding
   *  keeps a predecessor's later-clocked event from gating a successor's projection. */
  newest: Map<string, PresenceLogLine>;
  projectionDirty: boolean;
};

class PresenceLogFault extends Error {}

/** A hook's session-start bootstrap (`raw: session-start`): the incarnation's first word, which
 *  takes no part in ordering. It is applied only while its binding has no applied line, and any
 *  real event under the binding replaces it whatever the two stamps say. */
function isBootstrap(line: Pick<PresenceRecord, 'source' | 'raw'>): boolean {
  return line.source === 'runtime-hook' && line.raw === PRESENCE_SESSION_START_RAW;
}

/** Whether `line` replaces `known` as its binding's newest applied word. One rule for the live
 *  apply, the per-binding index and the log rebuild. */
function supersedes(line: PresenceRecord, known: PresenceRecord | null | undefined): boolean {
  if (known === undefined || known === null) return true;
  if (isBootstrap(line)) return false;
  if (isBootstrap(known)) return true;
  return presenceNewer(line, known);
}

function emptyResult(closed = false): PresenceIngestResult {
  return { ingested: [], rejected: [], stale: [], repaired: [], errors: [], pending: false, closed, healthy: false };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Appends one line and returns only after the kernel has it on disk. */
async function appendDurable(path: string, line: PresenceLogLine): Promise<void> {
  const handle = await open(path, 'a', 0o600);
  try {
    await handle.chmod(0o600);
    await handle.write(`${JSON.stringify(line)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function readingOf(line: PresenceLogLine): PresenceReading {
  const reading: PresenceReading = {
    v: PRESENCE_FORMAT,
    seq: line.seq,
    id: line.id,
    state: line.state,
    source: line.source,
    event: line.event,
    binding: line.binding,
    since: line.ts,
    observedAt: line.observedAt,
  };
  if (line.raw !== undefined) reading.raw = line.raw;
  if (line.prompt !== undefined) reading.prompt = line.prompt;
  return reading;
}

function sameReading(reading: PresenceReading, line: PresenceLogLine): boolean {
  return reading.seq === line.seq
    && reading.id === line.id
    && reading.state === line.state
    && reading.source === line.source
    && reading.event === line.event
    && reading.binding === line.binding
    && reading.since === line.ts
    && reading.observedAt === line.observedAt
    && reading.raw === line.raw
    && JSON.stringify(reading.prompt) === JSON.stringify(line.prompt);
}

/** Replaces `current.json` atomically, 0600. */
async function writeReading(path: string, line: PresenceLogLine): Promise<void> {
  const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.chmod(0o600);
    await handle.write(`${JSON.stringify(readingOf(line))}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    try { await unlink(temporary); } catch { /* the temp file is not evidence */ }
    throw error;
  }
}

/** The canonical (ts, id) order for one batch, oldest first. Two events at the same instant are
 *  ordered by id so every replay and every projection rebuild agrees. */
function byEventOrder(a: { ts: string; id: string }, b: { ts: string; id: string }): number {
  if (presenceNewer(a, b)) return 1;
  if (presenceNewer(b, a)) return -1;
  return 0;
}

export function createPresenceIngester(input: PresenceIngestInput): PresenceIngester {
  const maxRecords = input.maxRecords ?? PRESENCE_MAX_RECORDS_PER_STEP;
  const maxRecordBytes = input.maxRecordBytes ?? PRESENCE_MAX_RECORD_BYTES;
  if (!Number.isInteger(maxRecords) || maxRecords < 1) throw new Error('presence ingester needs maxRecords >= 1');
  if (!Number.isInteger(maxRecordBytes) || maxRecordBytes < 256) {
    throw new Error('presence ingester needs maxRecordBytes >= 256');
  }
  const now = input.now ?? (() => new Date());
  const append = input.append ?? appendDurable;
  const onLogRescan = input.onLogRescan;
  const onColdLoad = input.onColdLoad;
  const cancelColdLoads = new Set<() => void>();
  const registerColdLoadCancel = (cancel: () => void): (() => void) => {
    cancelColdLoads.add(cancel);
    return () => { cancelColdLoads.delete(cancel); };
  };
  const stateDir = input.stateDir;
  const session = input.session;
  const indexes = new Map<string, SeatIndex>();
  let inFlight: Promise<PresenceIngestResult> | null = null;
  let closing = false;
  let seatCursor = 0;
  let everSawSpool = false;
  let startedAt = '';
  let lastStepAt = '';
  let lastSuccessAt: string | null = null;
  let lastStatus: PresenceStatus | null = null;
  let lastStatusWrite = 0;
  // Recovery markers for the channel verdict. A failed read stays unrecovered until the same
  // read succeeds: a load or append failure until the log loads again, a binding failure until
  // the state read answers. A step that reports nothing therefore cannot erase a failure that
  // has not been retried.
  const indexBlocked = new Set<string>();
  const bindingBlocked = new Set<string>();

  function indexFor(seat: string): SeatIndex {
    const kept = indexes.get(seat);
    if (kept !== undefined) return kept;
    const made: SeatIndex = {
      loaded: false, loading: null, loadNotes: null, faulted: null, faultReported: false, retryAt: 0,
      seq: 0, seenCount: 0, bloom: null, recentIds: new Set(), current: null, currentBinding: null, selected: false,
      newest: new Map(), projectionDirty: false,
    };
    indexes.set(seat, made);
    return made;
  }

  // The state record is re-read only when its identity changes: one stat per seat per batch
  // (and one more before every commit), never a whole-file parse on every beat. `dev`+`ino`
  // catch the atomic replace a launch performs, so a same-size write at the same timestamp
  // cannot hide behind mtime+size alone; any content re-read is keyed by the full identity.
  type BindingCache = {
    dev: number; ino: number; mtimeMs: number; size: number; seats: Map<string, string>;
  };
  let bindingCache: BindingCache | null = null;

  /** The seat's current runtime incarnation, read from the managed state record. A missing state
   *  file or a missing field is "no binding" (fail closed to last-known); a malformed state is an
   *  error that leaves the spool untouched and is retried. */
  async function bindingFor(seat: string): Promise<{ kind: 'ok'; binding: string | null } | { kind: 'error'; why: string }> {
    const path = join(stateDir, STATE_FILE);
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') {
        bindingCache = null;
        bindingBlocked.delete(seat);
        return { kind: 'ok', binding: null };
      }
      bindingBlocked.add(seat);
      return { kind: 'error', why: `the seat state is unreadable: ${messageOf(error)}` };
    }
    if (bindingCache !== null && bindingCache.dev === info.dev && bindingCache.ino === info.ino
      && bindingCache.mtimeMs === info.mtimeMs && bindingCache.size === info.size) {
      bindingBlocked.delete(seat);
      return { kind: 'ok', binding: bindingCache.seats.get(seat) ?? null };
    }
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      bindingBlocked.add(seat);
      return { kind: 'error', why: `the seat state is unreadable: ${messageOf(error)}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      bindingCache = null;
      bindingBlocked.add(seat);
      return { kind: 'error', why: 'the seat state is not JSON' };
    }
    const state = parsed as { format?: unknown; sessions?: unknown } | null;
    if (!state || typeof state !== 'object' || state.format !== 1 || !state.sessions || typeof state.sessions !== 'object') {
      bindingCache = null;
      bindingBlocked.add(seat);
      return { kind: 'error', why: 'the seat state is not a team state of format 1' };
    }
    const sessions = state.sessions as Record<string, unknown>;
    // This reader parses the file itself, so its map is plain: only an own key is a record. A
    // lookup by a name the file does not hold would find the object every object inherits.
    const one = Object.hasOwn(sessions, session) ? (sessions[session] as { seats?: unknown } | undefined) : undefined;
    const seats = one !== null && typeof one === 'object' ? one.seats : undefined;
    const found = new Map<string, string>();
    if (seats !== null && typeof seats === 'object') {
      for (const [name, entry] of Object.entries(seats as Record<string, unknown>)) {
        const value = entry !== null && typeof entry === 'object'
          ? (entry as { presence_binding?: unknown }).presence_binding
          : undefined;
        if (isPresenceBinding(value)) found.set(name, value);
      }
    }
    bindingCache = { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, seats: found };
    bindingBlocked.delete(seat);
    return { kind: 'ok', binding: found.get(seat) ?? null };
  }

  /** Points the projection at one binding without touching id dedupe or the global seq. A
   *  successor incarnation starts from its own newest line, even when a predecessor's event has
   *  a later clock; with no line of its own yet there is no projection to serve. */
  function selectBinding(index: SeatIndex, binding: string | null): void {
    if (index.selected && binding === index.currentBinding) return;
    index.selected = true;
    index.currentBinding = binding;
    index.current = binding === null ? null : index.newest.get(binding) ?? null;
    index.projectionDirty = true;
  }

  async function moveAside(paths: PresencePaths, kind: 'rejected' | 'stale', source: string, name: string): Promise<void> {
    const dir = kind === 'rejected' ? paths.rejected : paths.stale;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await rename(source, join(dir, name));
  }

  async function consume(path: string, seat: string, id: string, result: PresenceIngestResult): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') {
        result.errors.push({ seat, id, why: `the spool record was appended but not consumed: ${messageOf(error)}` });
      }
    }
  }

  async function refuse(
    paths: PresencePaths,
    kind: 'rejected' | 'stale',
    path: string,
    name: string,
    seat: string,
    id: string,
    why: string,
    result: PresenceIngestResult,
  ): Promise<void> {
    if (closing) return;
    try {
      await moveAside(paths, kind, path, name);
      (kind === 'rejected' ? result.rejected : result.stale).push({ seat, id, why });
    } catch (error) {
      result.errors.push({ seat, id, why: `the record could not be moved to ${kind}: ${messageOf(error)}` });
    }
  }

  async function readCandidate(
    paths: PresencePaths,
    name: string,
    seat: string,
    binding: string | null,
    result: PresenceIngestResult,
  ): Promise<PresenceRecord | null> {
    const path = join(paths.spool, name);
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return null;
      result.errors.push({ seat, id: name.replace(/\.json$/, ''), why: `the spool record could not be opened: ${messageOf(error)}` });
      return null;
    }
    try {
      const stat = await handle.stat();
      const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : name;
      if (!stat.isFile()) {
        await refuse(paths, 'rejected', path, name, seat, id, 'the spool record is not a regular file', result);
        return null;
      }
      if (stat.size > maxRecordBytes) {
        await refuse(paths, 'rejected', path, name, seat, id, `the spool record is larger than ${String(maxRecordBytes)} bytes`, result);
        return null;
      }
      const read = readPresenceRecord(await handle.readFile('utf8'));
      if (read.kind === 'bad') {
        await refuse(paths, 'rejected', path, name, seat, id, read.why, result);
        return null;
      }
      const record = read.record;
      if (`${record.id}.json` !== name) {
        await refuse(paths, 'rejected', path, name, seat, id, 'the file name is not the record id', result);
        return null;
      }
      if (record.session !== session || record.seat !== seat) {
        await refuse(paths, 'rejected', path, name, seat, id, 'the record names another session or seat', result);
        return null;
      }
      if (presenceFutureBeyond(record.ts, now())) {
        await refuse(paths, 'rejected', path, name, seat, id, 'the event time is too far in the future', result);
        return null;
      }
      if (binding === null) {
        await refuse(paths, 'stale', path, name, seat, id, 'the seat has no current runtime binding', result);
        return null;
      }
      if (record.binding !== binding) {
        await refuse(paths, 'stale', path, name, seat, id, 'the record is from a predecessor runtime incarnation', result);
        return null;
      }
      return record;
    } finally {
      await handle.close();
    }
  }

  async function reconcileProjection(
    paths: PresencePaths,
    current: PresenceLogLine | null,
    result: PresenceIngestResult,
  ): Promise<void> {
    let text: string | null = null;
    try {
      text = await readFile(paths.current, 'utf8');
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
    }
    if (current === null) {
      if (text !== null && !closing) {
        try {
          await unlink(paths.current);
          result.repaired.push(`${paths.root}: removed a projection with no log line`);
        } catch (error) {
          if (codeOf(error) !== 'ENOENT') throw error;
        }
      }
      return;
    }    if (text !== null) {
      const read = readPresenceReading(text);
      if (read.kind === 'ok' && sameReading(read.reading, current)) return;
    }
    if (closing) return;
    await writeReading(paths.current, current);
    result.repaired.push(`${paths.root}: rebuilt the projection from the log`);
  }

  /** Reconciles the selected projection. A current binding with no line of its own while the
   *  log holds another incarnation's lines is not an orphan: the existing projection stays as
   *  last-known, and the reader sees its binding differ from the state. An empty log still
   *  removes a projection with nothing behind it. */
  function recordSeenInMemory(index: SeatIndex, id: string): void {
    if (index.bloom === null) index.bloom = Buffer.alloc(INGEST_BLOOM_BYTES);
    bloomAdd(index.bloom, id);
    index.seenCount += 1;
    index.recentIds.add(id);
    if (index.recentIds.size > RECENT_IDS_CAP) {
      index.recentIds.delete(index.recentIds.values().next().value!);
    }
  }

  async function hasSeenId(paths: PresencePaths, index: SeatIndex, id: string): Promise<boolean> {
    if (index.recentIds.has(id)) return true;
    if (!bloomMightContain(index.bloom, id)) return false;
    onLogRescan?.(id);
    return await logFileContainsId(paths.log, id);
  }

  async function persistCheckpoint(paths: PresencePaths, index: SeatIndex, committedOffset?: number): Promise<void> {
    if (closing || index.faulted !== null || index.seenCount === 0 || index.bloom === null) return;
    let handle: FileHandle;
    try {
      handle = await open(paths.log, 'r');
    } catch {
      return;
    }
    try {
      const info = await handle.stat();
      const offset = committedOffset ?? info.size;
      if (offset <= 0 || offset > info.size) return;
      const fpLen = Math.min(INGEST_FP_BYTES, offset);
      const headFp = await readRangeBytes(handle, 0, fpLen);
      const tailFp = await readRangeBytes(handle, offset - fpLen, fpLen);
      if (headFp.length !== fpLen || tailFp.length !== fpLen) return;
      const newestObj: Record<string, PresenceLogLine> = {};
      for (const [b, line] of index.newest.entries()) newestObj[b] = line;
      // Write bloom first, then checkpoint metadata: a crash mid-write never leaves a newer
      // checkpoint pointing at an older bloom filter.
      await writeFileAtomicBytes(paths.ingestBloom, index.bloom);
      await writeFileAtomicBytes(paths.ingestCheckpoint, `${JSON.stringify({
        v: INGEST_CHECKPOINT_VERSION,
        ino: info.ino,
        offset,
        seq: index.seq,
        count: index.seenCount,
        headFp: headFp.toString('hex'),
        tailFp: tailFp.toString('hex'),
        newest: newestObj,
      })}\n`);
    } catch {
      // Checkpoint is a derived cache; the canonical log remains the source of truth.
    } finally {
      await handle.close();
    }
  }

  async function reconcileSelected(
    paths: PresencePaths,
    index: SeatIndex,
    result: PresenceIngestResult,
  ): Promise<void> {
    if (index.current === null && index.seenCount > 0) return;
    await reconcileProjection(paths, index.current, result);
  }

  /** Chunked incremental log scan: resumes from a verified persisted checkpoint so restarts and
   *  reloads read only appended bytes; falls back to a full scan when the checkpoint is absent,
   *  mismatched, or rotated. Truncates an incomplete trailing line explicitly and faults on any
   *  structurally corrupt line. */
  async function loadIndex(
    paths: PresencePaths,
    index: SeatIndex,
    binding: string | null,
    result: PresenceIngestResult,
  ): Promise<void> {
    index.newest = new Map();
    index.seq = 0;
    index.seenCount = 0;
    index.bloom = null;
    index.recentIds = new Set();
    index.current = null;
    index.currentBinding = null;
    index.selected = false;
    index.projectionDirty = false;
    let handle;
    try {
      handle = await open(paths.log, 'r+');
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
      selectBinding(index, binding);
      await reconcileSelected(paths, index, result);
      index.projectionDirty = false;
      index.loaded = true;
      return;
    }
    let committedOffset = 0;
    let shouldPersist = false;
    try {
      const st = await handle.stat();
      const size = st.size;
      const checkpoint = await loadValidCheckpoint(paths, handle, st.ino, size);
      let position = 0;
      let seenBytes = 0;
      let expectedSeq = 1;
      // During a cold full scan (no valid checkpoint), a transient 53-bit fingerprint set prevents
      // Bloom false positives from triggering O(N^2) prefix scans; it is released on return.
      let coldScanFp: Set<number> | null = null;
      if (checkpoint !== null) {
        index.seq = checkpoint.seq;
        index.seenCount = checkpoint.count;
        index.bloom = checkpoint.bloom;
        index.newest = checkpoint.newest;
        position = checkpoint.offset;
        seenBytes = checkpoint.offset;
        expectedSeq = checkpoint.seq + 1;
      } else {
        coldScanFp = new Set<number>();
        shouldPersist = true;
      }

      const remaining = size - position;
      // Reusable shift-in-place read buffer: partial tail bytes sit at [0..buffered) and each read
      // fills directly at [buffered..buffered+toRead), eliminating per-chunk Buffer.concat and
      // Buffer.from allocations across multi-MB logs.
      const initialCap = remaining > 0 ? Math.min(PRESENCE_LOG_CHUNK_BYTES + 4096, remaining) : 0;
      let readBuf = initialCap > 0 ? Buffer.allocUnsafe(initialCap) : Buffer.alloc(0);
      let buffered = 0;
      while (position < size) {
        if (closing) return;
        const toRead = Math.min(PRESENCE_LOG_CHUNK_BYTES, size - position);
        if (readBuf.length - buffered < toRead) {
          const grown = Buffer.allocUnsafe(Math.max(readBuf.length * 2, buffered + toRead));
          if (buffered > 0) readBuf.copy(grown, 0, 0, buffered);
          readBuf = grown;
        }
        const { bytesRead } = await handle.read(readBuf, buffered, toRead, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        const total = buffered + bytesRead;
        let from = 0;
        for (;;) {
          const newline = readBuf.indexOf(0x0a, from);
          if (newline === -1 || newline >= total) break;
          const lineStartOffset = seenBytes + from;
          const text = readBuf.toString('utf8', from, newline);
          const line = readPresenceLogLine(text);
          if ('why' in line) throw new PresenceLogFault(`log line ${String(expectedSeq)} is not a presence line: ${line.why}`);
          if (line.seq !== expectedSeq) throw new PresenceLogFault(`log line ${String(expectedSeq)} carries seq ${String(line.seq)}`);
          if (coldScanFp !== null) {
            const fp = idFp53(line.id);
            if (coldScanFp.has(fp)) {
              onLogRescan?.(line.id);
              if (await logContainsId(handle, line.id, lineStartOffset)) {
                throw new PresenceLogFault(`the log repeats event id ${line.id}`);
              }
            }
            coldScanFp.add(fp);
          } else if (bloomMightContain(index.bloom, line.id)) {
            onLogRescan?.(line.id);
            if (await logContainsId(handle, line.id, lineStartOffset)) {
              throw new PresenceLogFault(`the log repeats event id ${line.id}`);
            }
          }
          recordSeenInMemory(index, line.id);
          index.seq = line.seq;
          if (line.applied) {
            const known = index.newest.get(line.binding);
            if (supersedes(line, known)) index.newest.set(line.binding, line);
          }
          expectedSeq++;
          from = newline + 1;
          shouldPersist = true;
        }
        buffered = total - from;
        if (buffered > 0 && from > 0) readBuf.copy(readBuf, 0, from, total);
        seenBytes += from;
        if (buffered > maxRecordBytes) {
          throw new PresenceLogFault('a log line is longer than the record limit');
        }
      }
      if (buffered > 0) {
        if (closing) return;
        await handle.truncate(seenBytes);
        await handle.sync();
        result.repaired.push(`${paths.root}: truncated an incomplete trailing log line`);
        shouldPersist = true;
      }
      committedOffset = seenBytes;
    } finally {
      await handle.close();
    }
    if (shouldPersist && committedOffset > 0) {
      await persistCheckpoint(paths, index, committedOffset);
    }
    selectBinding(index, binding);
    await reconcileSelected(paths, index, result);
    index.projectionDirty = false;
    index.loaded = true;
  }

  async function writeStatus(
    state: PresenceStatus['state'],
    error: string | null,
    result: PresenceIngestResult | null,
    force = false,
  ): Promise<void> {
    const path = presenceStatusPath(stateDir, session);
    if (path === null || (closing && state !== 'stopped')) return;
    const at = now().toISOString();
    const stamp = Date.parse(at);
    lastStepAt = at;
    // A clean serving step is a success; a serving step that carries an error is not, and the
    // stamp keeps the last clean instant rather than advancing on every failed beat.
    if (state === 'serving' && error === null) lastSuccessAt = at;
    if (!force && lastStatus !== null && lastStatus.state === state && lastStatus.error === error
      && stamp - lastStatusWrite < PRESENCE_STATUS_HEARTBEAT_MS) {
      return;
    }
    const status: PresenceStatus = {
      v: PRESENCE_FORMAT,
      session,
      state,
      pid: process.pid,
      startedAt,
      lastStepAt,
      lastSuccessAt,
      heartbeatAt: at,
      error,
      stoppedAt: state === 'stopped' ? at : null,
    };
    try {
      // The status record is not a log line; it is written through the same atomic recipe.
      const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
      const handle = await open(temporary, 'w', 0o600);
      try {
        await handle.chmod(0o600);
        await handle.write(`${JSON.stringify(status)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
      lastStatus = status;
      lastStatusWrite = stamp;
    } catch (failure) {
      if (result !== null) result.errors.push({ seat: '', id: '', why: `the channel record could not be written: ${messageOf(failure)}` });
    }
  }

  async function runOnce(): Promise<PresenceIngestResult> {
    const result = emptyResult();
    const sessionDir = presenceSessionDir(stateDir, session);
    if (sessionDir === null) return result;
    let entries: Dirent[];
    try {
      entries = await readdir(sessionDir, { withFileTypes: true });
    } catch (error) {
      if (codeOf(error) === 'ENOENT') {
        result.settled = !closing;
        return result;
      }
      const why = `the presence session folder could not be read: ${messageOf(error)}`;
      result.errors.push({ seat: '', id: '', why });
      if (everSawSpool) await writeStatus('failed', why, result);
      return result;
    }
    const seats = entries.filter((entry) => entry.isDirectory() && isPresenceSeatName(entry.name))
      .map((entry) => entry.name).sort();
    let ordered = seats;
    if (seats.length > 0) {
      const start = seatCursor % seats.length;
      ordered = [...seats.slice(start), ...seats.slice(0, start)];
      seatCursor = (seatCursor + 1) % seats.length;
    }
    let budget = maxRecords;
    let fault: string | null = null;
    for (const seat of ordered) {
      const paths = presencePaths(stateDir, session, seat);
      if (paths === null) continue;
      let spoolEntries: Dirent[];
      try {
        spoolEntries = await readdir(paths.spool, { withFileTypes: true });
      } catch (error) {
        if (codeOf(error) === 'ENOENT') continue;
        result.errors.push({ seat, id: '', why: `the spool folder could not be read: ${messageOf(error)}` });
        continue;
      }
      everSawSpool = true;
      if (closing) {
        result.closed = true;
        result.pending = true;
        break;
      }
      const names = spoolEntries
        .filter((entry) => !entry.isDirectory() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
        .map((entry) => entry.name).sort();
      // The index loads even with an empty spool: a crash after consuming a record but before
      // writing `current.json` leaves the projection stale, and the next daemon must rebuild it
      // from the log without waiting for a new event. The load selects the projection for the
      // binding this launch owns, so a predecessor's log lines never seed a successor's state.
      const index = indexFor(seat);
      if (index.loadNotes !== null) {
        result.errors.push(...index.loadNotes.errors);
        result.repaired.push(...index.loadNotes.repaired);
        index.loadNotes = null;
      }
      if (index.loading !== null) { result.pending = true; continue; }
      if (!index.loaded) {
        if (index.retryAt > now().getTime()) {
          result.pending = result.pending || names.length > 0;
          continue;
        }
        const beforeLoad = await bindingFor(seat);
        if (beforeLoad.kind === 'error') {
          result.errors.push({ seat, id: '', why: beforeLoad.why });
          continue;
        }
        // Determine whether remaining unread bytes (total size minus any matching checkpoint
        // offset) fit within one scan chunk before starting the load. Small/checkpointed logs keep
        // the single-step fast path without queuing; multi-chunk cold logs acquire a slot from the
        // process-wide cold-load cap so 96 uncheckpointed seats never scan in parallel.
        let small = false;
        try {
          const logStat = await stat(paths.log);
          let remainingBytes = logStat.size;
          if (remainingBytes > PRESENCE_LOG_CHUNK_BYTES) {
            const cp = await readCheckpointMeta(paths);
            if (cp !== null && cp.ino === logStat.ino && cp.offset <= logStat.size) {
              remainingBytes = logStat.size - cp.offset;
            }
          }
          small = remainingBytes <= PRESENCE_LOG_CHUNK_BYTES;
        } catch (error) {
          small = codeOf(error) === 'ENOENT';
        }
        if (closing) {
          result.closed = true;
          result.pending = true;
          break;
        }
        // 2026-12-16 cold-load measurement: an awaited 9 MB replay index held a
        // sibling seat for 5.3 s despite yielding the event loop. Build independently;
        // only this seat remains unadmitted until the complete log has validated.
        const notes = emptyResult();
        indexBlocked.add(seat);
        const runLoad = small
          ? () => loadIndex(paths, index, beforeLoad.binding, notes)
          : async () => {
              const acquired = await acquireColdLoadSlot(() => closing, registerColdLoadCancel);
              if (!acquired) return;
              onColdLoad?.('start', seat);
              try {
                await loadIndex(paths, index, beforeLoad.binding, notes);
              } finally {
                onColdLoad?.('end', seat);
                releaseColdLoadSlot();
              }
            };
        index.loading = runLoad().then(() => {
          if (index.loaded) indexBlocked.delete(seat);
        }, async (error) => {
          if (error instanceof PresenceLogFault) {
            index.loaded = true;
            index.faulted = error.message;
            index.faultReported = true;
            notes.errors.push({ seat, id: '', why: error.message });
          } else {
            index.loaded = false;
            index.seq = 0;
            index.seenCount = 0;
            index.bloom = null;
            index.recentIds = new Set();
            index.current = null;
            index.currentBinding = null;
            index.selected = false;
            index.newest = new Map();
            index.retryAt = now().getTime() + PRESENCE_LOAD_RETRY_MS;
            indexBlocked.add(seat);
            notes.errors.push({ seat, id: '', why: `the presence log could not be loaded: ${messageOf(error)}` });
          }
        }).finally(() => {
          index.loadNotes = notes;
          index.loading = null;
        });
        if (small) {
          await index.loading;
          // The awaited loader's callback fills this field; do not retain the
          // pre-await null narrowing across that asynchronous mutation.
          const completedNotes = index.loadNotes as PresenceIngestResult | null;
          if (completedNotes !== null) {
            result.errors.push(...completedNotes.errors);
            result.repaired.push(...completedNotes.repaired);
            index.loadNotes = null;
          }
          if (!index.loaded) continue;
        } else {
          result.pending = true;
          continue;
        }
      }
      if (index.faulted !== null) {
        fault = fault ?? index.faulted;
        if (!index.faultReported) {
          result.errors.push({ seat, id: '', why: index.faulted });
          index.faultReported = true;
        }
        continue;
      }
      if (names.length > 0) {
        if (budget <= 0) {
          result.pending = true;
          break;
        }
        const take = names.slice(0, budget);
        if (take.length < names.length) result.pending = true;
        // One identity check per batch; the binding is checked again before every commit.
        const binding = await bindingFor(seat);
        if (binding.kind === 'error') {
          result.errors.push({ seat, id: '', why: binding.why });
          continue;
        }
        selectBinding(index, binding.binding);
        const candidates: PresenceRecord[] = [];
        for (const name of take) {
          const candidate = await readCandidate(paths, name, seat, binding.binding, result);
          if (candidate !== null) candidates.push(candidate);
        }
        candidates.sort(byEventOrder);
        let seatIngested = 0;
        let seatAppendFailed = false;
        for (const record of candidates) {
          if (closing) {
            result.closed = true;
            result.pending = true;
            break;
          }
          budget--;
          let alreadySeen: boolean;
          try { alreadySeen = await hasSeenId(paths, index, record.id); }
          catch (error) {
            // An unreadable derived index proves neither membership nor absence. Leave
            // the spool file and rebuild from the canonical log before another append.
            index.loaded = false; index.retryAt = 0; indexBlocked.add(seat);
            result.errors.push({ seat, id: record.id, why: `the presence lookup failed: ${messageOf(error)}` });
            result.pending = true;
            break;
          }
          if (alreadySeen) {
            await consume(join(paths.spool, `${record.id}.json`), seat, record.id, result);
            continue;
          }
          // Revalidate the incarnation immediately before the commit: a launch that landed
          // while this batch was being read may have minted a successor, and no cached read
          // proves which runtime is current. A predecessor record is then set aside, never
          // applied to the successor.
          const beforeCommit = await bindingFor(seat);
          if (beforeCommit.kind === 'error') {
            result.errors.push({ seat, id: record.id, why: beforeCommit.why });
            result.pending = true;
            break;
          }
          if (!index.selected || beforeCommit.binding !== index.currentBinding) {
            selectBinding(index, beforeCommit.binding);
          }
          if (beforeCommit.binding === null || record.binding !== beforeCommit.binding) {
            await refuse(
              paths, 'stale', join(paths.spool, `${record.id}.json`), `${record.id}.json`, seat, record.id,
              beforeCommit.binding === null
                ? 'the seat has no current runtime binding'
                : 'the record is from a predecessor runtime incarnation',
              result,
            );
            // The remaining candidates were read under the previous binding; the next step
            // re-lists the spool under the successor.
            result.pending = true;
            break;
          }
          // A session-start word only bootstraps an incarnation that has no applied line yet: a
          // late or repeated SessionStart (after a turn began, or an in-session /clear or
          // /resume) is logged, never applied, and any real event replaces an applied bootstrap
          // whatever its stamp (a delayed turn hook can carry an older one).
          const applied = supersedes(record, index.current);
          const line: PresenceLogLine = {
            ...record,
            seq: index.seq + 1,
            observedAt: now().toISOString(),
            state: PRESENCE_STATE_OF[record.event],
            applied,
          };
          try {
            await append(paths.log, line);
            recordSeenInMemory(index, record.id);
          } catch (error) {
            // The append outcome is unknown: the bytes may have landed (a write can succeed
            // while fsync or close fails) or a torn line may be trailing. Never append the next
            // line against an unknown tail. The spool file stays, the index is dropped, and the
            // next step rebuilds it from the durable log before appending anything; if the line
            // did land, dedupe by id consumes the replay without a second line.
            result.errors.push({ seat, id: record.id, why: `the log append failed; its outcome is unknown: ${messageOf(error)}` });
            index.loaded = false;
            index.retryAt = 0;
            indexBlocked.add(seat);
            result.pending = true;
            seatAppendFailed = true;
            break;
          }
          index.seq = line.seq;
          seatIngested += 1;
          result.ingested.push(line);
          if (applied) {
            const known = index.newest.get(line.binding);
            if (supersedes(line, known)) index.newest.set(line.binding, line);
            if (line.binding === index.currentBinding) {
              index.current = line;
              index.projectionDirty = true;
            }
          }
          await consume(join(paths.spool, `${record.id}.json`), seat, record.id, result);
        }
        if (seatIngested > 0 && !seatAppendFailed && index.loaded) {
          await persistCheckpoint(paths, index);
        }
      }
      if (index.projectionDirty) {
        try {
          // Writes the current binding's newest applied line. When that binding has no line yet,
          // a predecessor's projection stays as last-known rather than being served as current.
          await reconcileSelected(paths, index, result);
          index.projectionDirty = false;
        } catch (error) {
          result.errors.push({ seat, id: '', why: `the projection could not be written: ${messageOf(error)}` });
        }
      }
      if (budget <= 0) {
        result.pending = true;
        break;
      }
    }
    if (everSawSpool) {
      // A structurally corrupt log is a dead channel for this process, not a serving one with a
      // message; the reader sees `failed` until a restart reloads and the seat recovers.
      if (fault !== null) await writeStatus('failed', fault, result);
      else await writeStatus('serving', result.errors[0]?.why ?? null, result);
    }
    // The channel verdict the host consumes. A route is healthy only when this process has seen the
    // route's spool, holds a native projection for the current binding, and is fully caught up:
    // no backlog, no error, every loaded seat with a readable log and a state read that answered.
    // The markers outlive the step that reported the failure, so a fatal fault, an uncertain
    // append or an unreadable index cannot read healthy on a later quiet beat. A seat with no
    // spool folder has no channel and is not a fault; one that was attempted and failed is.
    const listed = new Set(seats);
    for (const blocked of [indexBlocked, bindingBlocked]) {
      for (const seat of [...blocked]) if (!listed.has(seat)) blocked.delete(seat);
    }
    const settled = seats.every((seat) => {
      const index = indexes.get(seat);
      if (index === undefined) return true;
      return index.loaded && index.faulted === null
        && !indexBlocked.has(seat) && !bindingBlocked.has(seat);
    });
    const continuity = seats.some((seat) => (indexes.get(seat)?.current ?? null) !== null);
    const cleanSettled = settled && result.errors.length === 0 && !result.pending && !result.closed;
    result.settled = cleanSettled;
    result.healthy = everSawSpool && continuity && cleanSettled;
    return result;
  }

  startedAt = now().toISOString();
  lastStepAt = startedAt;

  return {
    step(): Promise<PresenceIngestResult> {
      if (closing) return Promise.resolve(emptyResult(true));
      if (inFlight !== null) return inFlight;
      let run: Promise<PresenceIngestResult>;
      run = runOnce().catch((error): PresenceIngestResult => {
        const failed = emptyResult(closing);
        failed.errors.push({ seat: '', id: '', why: messageOf(error) });
        return failed;
      }).finally(() => {
        if (inFlight === run) inFlight = null;
      });
      inFlight = run;
      return run;
    },
    async close(): Promise<PresenceCloseResult> {
      closing = true;
      for (const cancel of [...cancelColdLoads]) cancel();
      const pending = inFlight;
      if (pending !== null) {
        try { await pending; } catch { /* step() already turns a throw into a result */ }
      }
      for (const cancel of [...cancelColdLoads]) cancel();
      await Promise.all([...indexes.values()].flatMap(index => index.loading === null ? [] : [index.loading]));
      if (everSawSpool) await writeStatus('stopped', null, null, true);
      return { quiesced: true };
    },
    isClosed(): boolean {
      return closing;
    },
  };
}
