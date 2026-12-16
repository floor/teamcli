// The daemon's presence activity reconciler: the one writer that turns the ingester's sequenced
// transitions into the canonical activity clock an idle claim compares.
//
// Two clocks stay separate. The projection (`current.json`) is what a runtime last reported; the
// transition feed is every applied line, in order. The canonical clock is the persisted
// `state.seats[seat].last_active` that `captureIdleClaim` compares for equality. Only this module
// moves that clock from presence, and only forward: an applied `turn-start` or `turn-end` line of
// the seat's current runtime binding stamps the event's own instant when it is newer than the
// stored value. Nothing stamps on repeated observation, on a replay, on a `human-wait` or
// `session-end` line, or on a predecessor incarnation's line. A new fence field alone would leave
// an old claim's exact `last_active` untouched and therefore permanently spendable, so the clock
// itself moves.
//
// The applied fence (`presence_applied`) names the newest applied current-binding line this
// writer reconciled: `seat_id`, `binding`, `seq` and the writer's `applied_at`. A consumer requires
// it to equal the current projection exactly; a fence that is ahead or behind holds. A
// `waiting-for-a-person` or `gone` line moves the fence without moving the clock: the state is
// known, the seat simply did no work.
//
// The scan cursor (`presence_scan`) is the reader's resume point, persisted separately from the
// fence. It advances over every line read, applied or not, current binding or not, so a line that
// never became the projection cannot hold the reader on it forever.
//
// Every apply is one `updateState` with `waitMs: 0`: a busy state file writes nothing this beat and
// the same batch is read again on the next. The batch per call is the reader's own bound (records
// and bytes), so a long log is caught up over several beats, never in one pass.
import { randomBytes } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { open, rename, unlink } from '../../host/guarded-fs-promises.ts';
import { LockBusyError, isSeatId, readStateShared, updateState, type SeatState } from '../../state.ts';
import { isPresenceBinding, type PresenceLogLine } from './contract.ts';
import { readPresenceTransitions } from './read.ts';
import { isPresenceSeatName, presencePaths, presenceSessionDir } from './spool.ts';

/** The events that prove the seat did work. The other two move the fence, never the clock. */
export const PRESENCE_ACTIVITY_EVENTS = ['turn-start', 'turn-end'] as const;

/** How many seats or transition lines one intra-step activity chunk reconciles before yielding
 *  to the slice driver's budget check. */
export const PRESENCE_ACTIVITY_CHUNK_ENTRIES = 64;

/** The wall-clock stretch (ms) one intra-step activity chunk may spend before yielding to the
 *  slice driver's budget check. */
export const PRESENCE_ACTIVITY_CHUNK_MS = 50;

export type PresenceActivitySlices = {
  sliceMs: number;
  stopping(): boolean;
  yield(): Promise<boolean>;
};

export type PresenceActivityRunOptions = {
  slices?: PresenceActivitySlices;
  sliceClock?: () => number;
};

export type PresenceActivityInput = {
  /** The team file's folder (today `.agents`), never the checkout root. */
  stateDir: string;
  session: string;
  /** Test seam: read exactly these seats instead of the presence session folder's seat folders. */
  seats?: readonly string[];
  maxRecords?: number;
  maxBytes?: number;
};

export type PresenceActivitySeat = {
  seat: string;
  /** Transitions the reader returned this call. */
  read: number;
  /** Of those, applied lines of the current binding this writer reconciled. */
  reconciled: number;
  /** The event instant `last_active` moved to, when it moved. */
  stamped: string | null;
  /** The applied fence's seq after the call, or null when the seat has none. */
  fence: number | null;
  /** The scan cursor's seq after the call. */
  cursor: number;
  /** The state lock was held: nothing was applied and nothing was written. */
  busy: boolean;
  /** The seat's transition log could not be read; its cursor and canonical state stand. */
  bad: string | null;
};

export type PresenceActivityResult = {
  seats: PresenceActivitySeat[];
  /** The state file could not be read or written; no presence apply happened. */
  failed: string | null;
};

export type PresenceActivityStep = (
  at: Date,
  options?: PresenceActivityRunOptions,
) => Promise<PresenceActivityResult>;

type ScanCursor = { binding: string | null; seq: number; offset: number };

const ACTIVITY_CURSOR_VERSION = 1;

async function readPersistedActivityCursor(
  stateDir: string,
  session: string,
  seat: string,
): Promise<{ seq: number; offset: number }> {
  const fresh = { seq: 0, offset: 0 };
  const paths = presencePaths(stateDir, session, seat);
  if (paths === null) return fresh;
  let text: string;
  try {
    text = await readFile(paths.activityCursor, 'utf8');
  } catch {
    return fresh;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fresh;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fresh;
  const row = parsed as Record<string, unknown>;
  if (
    row.v !== ACTIVITY_CURSOR_VERSION
    || typeof row.ino !== 'number' || !Number.isFinite(row.ino)
    || typeof row.seq !== 'number' || !Number.isInteger(row.seq) || row.seq < 0
    || typeof row.offset !== 'number' || !Number.isInteger(row.offset) || row.offset < 0
  ) {
    return fresh;
  }
  try {
    const logStat = await stat(paths.log);
    if (logStat.ino !== row.ino || row.offset > logStat.size) return fresh;
    return { seq: row.seq, offset: row.offset };
  } catch {
    return fresh;
  }
}

async function writePersistedActivityCursor(
  stateDir: string,
  session: string,
  seat: string,
  seq: number,
  offset: number,
): Promise<void> {
  const paths = presencePaths(stateDir, session, seat);
  if (paths === null) return;
  let logStat;
  try {
    logStat = await stat(paths.log);
  } catch {
    return;
  }
  const temporary = `${paths.activityCursor}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.chmod(0o600);
      await handle.write(`${JSON.stringify({ v: ACTIVITY_CURSOR_VERSION, ino: logStat.ino, seq, offset })}\n`);
    } finally {
      await handle.close();
    }
    await rename(temporary, paths.activityCursor);
  } catch {
    try { await unlink(temporary); } catch { /* best effort cleanup */ }
  }
}

type PendingSeat = {
  seat: string;
  base: ScanCursor;
  transitions: PresenceLogLine[];
  nextSeq: number;
  nextOffset: number;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function cursorOf(seat: SeatState | undefined): ScanCursor {
  const scan = seat?.presence_scan;
  if (scan === undefined || scan === null || typeof scan !== 'object') {
    return { binding: null, seq: 0, offset: 0 };
  }
  return {
    binding: isPresenceBinding(scan.binding) ? scan.binding : null,
    seq: Number.isInteger(scan.seq) && scan.seq >= 0 ? scan.seq : 0,
    offset: Number.isInteger(scan.offset) && scan.offset >= 0 ? scan.offset : 0,
  };
}

/** Whether `next` is forward of `stored` in the log. Equal pairs are the same position. */
function forwardOf(next: { seq: number; offset: number }, stored: ScanCursor): boolean {
  return next.seq > stored.seq || (next.seq === stored.seq && next.offset > stored.offset);
}

/** The seat folders that actually hold presence state. A missing session folder is no seats, not
 *  an error: presence starts with the first valid spool. */
async function seatsUnder(stateDir: string, session: string): Promise<string[] | { bad: string }> {
  const folder = presenceSessionDir(stateDir, session);
  if (folder === null) return [];
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return [];
    return { bad: `the presence session folder could not be read: ${messageOf(error)}` };
  }
  return entries
    .filter((entry) => entry.isDirectory() && isPresenceSeatName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function unchanged(seat: string, base: ScanCursor, overrides: Partial<PresenceActivitySeat> = {}): PresenceActivitySeat {
  return {
    seat,
    read: 0,
    reconciled: 0,
    stamped: null,
    fence: null,
    cursor: base.seq,
    busy: false,
    bad: null,
    ...overrides,
  };
}

/**
 * Builds one route's activity reconciler. It reads the canonical state and the transition log,
 * both asynchronous and bounded, then applies every seat's batch in one locked write. The
 * write itself is the existing synchronous state read-modify-write under the zero-wait lock:
 * the same limit every other state writer has. A call with nothing new
 * writes nothing.
 */
export function createPresenceActivity(input: PresenceActivityInput): PresenceActivityStep {
  const stateDir = input.stateDir;
  const session = input.session;
  const persistedCursors = new Map<string, { seq: number; offset: number }>();

  return async function step(
    at: Date,
    options?: PresenceActivityRunOptions,
  ): Promise<PresenceActivityResult> {
    const slices = options?.slices;
    let state;
    try {
      state = readStateShared(stateDir);
    } catch (error) {
      return { seats: [], failed: messageOf(error) };
    }
    let seats: string[];
    if (input.seats !== undefined) {
      seats = [...input.seats];
    } else {
      const found = await seatsUnder(stateDir, session);
      if (!Array.isArray(found)) return { seats: [], failed: found.bad };
      seats = found;
    }

    const reported: PresenceActivitySeat[] = [];
    const pending: PendingSeat[] = [];
    const clock = options?.sliceClock ?? (() => performance.now());
    const budgetMs =
      slices === undefined
        ? Number.POSITIVE_INFINITY
        : options?.sliceClock !== undefined
          ? slices.sliceMs
          : Math.min(slices.sliceMs, PRESENCE_ACTIVITY_CHUNK_MS);

    const flushChunk = async (batch: PendingSeat[]): Promise<{ failed: string | null }> => {
      if (batch.length === 0) return { failed: null };
      const toPersist: Array<{ seat: string; seq: number; offset: number }> = [];
      try {
        const applied = updateState(stateDir, (locked) => {
          const results: PresenceActivitySeat[] = [];
          let changed = false;
          for (const one of batch) {
            const seatState = locked.sessions[session]?.seats?.[one.seat];
            if (seatState === undefined) {
              // Only an existing seat record is reconciled: presence never creates a seat.
              results.push(unchanged(one.seat, one.base));
              continue;
            }
            const stored = cursorOf(seatState);
            if (stored.seq > one.base.seq || (stored.seq === one.base.seq && stored.offset > one.base.offset)) {
              // A later write already consumed this batch; the next beat reads past it.
              results.push(unchanged(one.seat, stored));
              continue;
            }
            let stamped: string | null = null;
            let fence: number | null = null;
            let reconciled = 0;
            for (const line of one.transitions) {
              if (!line.applied) continue;
              const binding = seatState.presence_binding;
              if (!isPresenceBinding(binding) || line.binding !== binding) continue;
              reconciled += 1;
              if (line.event === 'turn-start' || line.event === 'turn-end') {
                const eventAt = Date.parse(line.ts);
                const current = seatState.last_active === undefined ? Number.NaN : Date.parse(seatState.last_active);
                if (!Number.isFinite(current) || eventAt > current) {
                  seatState.last_active = line.ts;
                  stamped = line.ts;
                }
              }
              if (isSeatId(seatState.id)) {
                seatState.presence_applied = {
                  seat_id: seatState.id,
                  binding: line.binding,
                  seq: line.seq,
                  applied_at: at.toISOString(),
                };
                fence = line.seq;
              }
            }
            let cursor = stored.seq;
            let cursorChanged = false;
            if (forwardOf({ seq: one.nextSeq, offset: one.nextOffset }, stored)) {
              seatState.presence_scan = {
                binding: isPresenceBinding(seatState.presence_binding) ? seatState.presence_binding : null,
                seq: one.nextSeq,
                offset: one.nextOffset,
              };
              cursor = one.nextSeq;
              cursorChanged = true;
            }
            if (stamped !== null || reconciled > 0 || cursorChanged) changed = true;
            if (cursorChanged) {
              const prev = persistedCursors.get(one.seat);
              if (
                prev === undefined
                || one.nextSeq > prev.seq
                || (one.nextSeq === prev.seq && one.nextOffset > prev.offset)
              ) {
                toPersist.push({ seat: one.seat, seq: one.nextSeq, offset: one.nextOffset });
              }
            }
            results.push({
              seat: one.seat,
              read: one.transitions.length,
              reconciled,
              stamped,
              fence: fence ?? seatState.presence_applied?.seq ?? null,
              cursor,
              busy: false,
              bad: null,
            });
          }
          return { results, changed };
        }, { waitMs: 0, writeWhen: (result) => result.changed });
        for (const item of toPersist) {
          persistedCursors.set(item.seat, { seq: item.seq, offset: item.offset });
          await writePersistedActivityCursor(stateDir, session, item.seat, item.seq, item.offset);
        }
        reported.push(...applied.results);
        return { failed: null };
      } catch (error) {
        if (error instanceof LockBusyError) {
          for (const one of batch) {
            reported.push(unchanged(one.seat, one.base, { read: one.transitions.length, busy: true }));
          }
          return { failed: null };
        }
        return { failed: messageOf(error) };
      }
    };

    let entriesInChunk = 0;
    let sliceStart = clock();
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!;
      const seatState = state.sessions[session]?.seats?.[seat];
      if (seatState === undefined) {
        // Only an existing seat record is reconciled; never scan a removed seat's presence log
        // from byte 0 on every beat.
        reported.push(unchanged(seat, { binding: null, seq: 0, offset: 0 }));
        continue;
      }
      const stateCursor = cursorOf(seatState);
      let persisted = persistedCursors.get(seat);
      if (persisted === undefined) {
        persisted = await readPersistedActivityCursor(stateDir, session, seat);
        persistedCursors.set(seat, persisted);
      }
      const base: ScanCursor = forwardOf(persisted, stateCursor)
        ? { binding: stateCursor.binding, seq: persisted.seq, offset: persisted.offset }
        : stateCursor;
      const read = await readPresenceTransitions({
        stateDir,
        session,
        seat,
        afterSeq: base.seq,
        afterOffset: base.offset,
        ...(input.maxRecords === undefined ? {} : { maxRecords: input.maxRecords }),
        ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
      });
      entriesInChunk += read.kind === 'bad' ? 1 : Math.max(1, read.transitions.length);
      if (read.kind === 'bad') {
        reported.push(unchanged(seat, base, { bad: read.why }));
      } else {
        pending.push({
          seat,
          base,
          transitions: read.transitions,
          nextSeq: read.nextSeq,
          nextOffset: read.nextOffset,
        });
      }
      if (
        index < seats.length - 1 &&
        slices !== undefined &&
        (entriesInChunk >= PRESENCE_ACTIVITY_CHUNK_ENTRIES || clock() - sliceStart >= budgetMs)
      ) {
        const flushed = await flushChunk(pending);
        pending.length = 0;
        if (flushed.failed !== null) return { seats: reported, failed: flushed.failed };
        if (slices.stopping()) return { seats: reported, failed: null };
        const more = await slices.yield();
        if (!more || slices.stopping()) return { seats: reported, failed: null };
        entriesInChunk = 0;
        sliceStart = clock();
      }
    }
    if (pending.length > 0) {
      const flushed = await flushChunk(pending);
      if (flushed.failed !== null) return { seats: reported, failed: flushed.failed };
    }
    return { seats: reported, failed: null };
  };
}
