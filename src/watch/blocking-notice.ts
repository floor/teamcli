// A quota wall is reported once, and again only when it changes. The provider-error check keys
// its report on the seat alone and in memory: a pass that reads the seat working for a moment, a
// screen that redraws, a bus gap or a restart drops that key, and the next pass reports the same
// wall again. This ledger holds what was told, durably, next to the seat notices.
//
// - The condition is the report's own sentence: it carries the seat, what the screen needs and
//   the reset it names. The same sentence is no new report; the pass that reads it logs at most one
//   line an hour saying it still holds.
// - A different sentence (a new reset time, another condition) is a new report.
// - The wall ends only on positive evidence with the wall gone from the screen: a turn seen
//   running and finished at a clean prompt, or the screen's own turn (or the CLI's native word)
//   running for a confirmed stretch. Herdr's status alone is never it. One report says so. A
//   stopped or parked seat drops its entry without one.
// - A wall past its own reset that refuses its one wake (src/quota/limit-reset.ts) is told again,
//   once for that wake. Its `since` stands: the reset is counted from it.
// - While the ledger holds a wall, the seat notices send no limit or idle notice for that seat.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { wakeRefusalOf, type WakeRefusal } from '../quota/wake-refusal.ts';
import type { Report, SeatObservation } from './check.ts';

/** How often a wall that still holds is written to the log. */
export const STILL_HOLDS_MS = 60 * 60 * 1000;
/** How long a seat must be seen working before its wall counts as cleared. */
export const CLEAR_CONFIRM_MS = 60 * 1000;

/** What a wall that outlived its own reset adds to its sentence. */
const RAISED_WORDS = ' (refused again after that reset: a wake ran and the limit still stands)';

const PREFIX = 'rate-limit:';
const REFUSAL_PREFIX = 'provider-error:';
export const CLEARED_PREFIX = 'rate-limit-cleared:';

export type BlockingEntry = {
  /** The sentence the lead was told. */
  condition: string;
  /** Episode key (seat + vendor + cli) so one wall is one alarm across audiences and redraws. */
  episodeKey?: string;
  since: number;
  loggedAt: number;
  /** The first pass since the wall was last read that saw the seat working. */
  workingSince?: number;
  /** The wake past this wall's reset that was refused again, as already reported. */
  raisedAt?: number;
  /** When a clean prompt with the wall gone was last seen: no proof the wall ended, and the next
   *  wall is another episode. */
  goneAt?: number;
  /** When the wall now held was first read, where it followed such a prompt. */
  wallSince?: number;
  /** Shared hold for the channel server and the watch, bound to the seat's launch. */
  refusal?: WakeRefusal & { launch: string; since: number; relaunched?: true };
};

type TokenNotice = { condition: string; episodeKey?: string; resetAt: number | null; workingSince?: number };

export type BlockingLedger = {
  v: 1;
  sessions: Record<string, Record<string, BlockingEntry>>;
  /** Lead-only notices have their own entries: a different provider error cannot replace them. */
  tokenNotices?: Record<string, Record<string, TokenNotice>>;
};

export type BlockingSeat = {
  name: string;
  state: 'wall' | 'working' | 'idle' | 'off' | 'other';
  vendor?: string;
  cli?: string;
  refusal?: WakeRefusal;
};

/** Whether the ledger holds a wall for this seat: one the lead was told of, not yet ended. */
export function walledSeat(dir: string, session: string, seat: string): boolean {
  return readBlockingLedger(dir).sessions[session]?.[seat] !== undefined;
}

export function blockingNoticePath(dir: string): string {
  return join(dir, 'blocking-notices.json');
}

export function readBlockingLedger(dir: string): BlockingLedger {
  try {
    const parsed = JSON.parse(readFileSync(blockingNoticePath(dir), 'utf8')) as BlockingLedger;
    if (parsed.v === 1 && typeof parsed.sessions === 'object' && parsed.sessions !== null) return parsed;
  } catch {
    // An absent or damaged ledger starts empty: the next wall is reported once.
  }
  return { v: 1, sessions: {} };
}

function writeBlockingLedger(dir: string, ledger: BlockingLedger): boolean {
  const path = blockingNoticePath(dir);
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
    renameSync(next, path);
    return true;
  } catch {
    return false;
  }
}

/** The seat a quota report names, or null for any other report. Strips `:owner` and `:entity`
 *  audience suffixes so all copies of one wall fold into a single seat episode. */
function seatOf(key: string): string | null {
  const prefix = key.startsWith(PREFIX) ? PREFIX : key.startsWith(REFUSAL_PREFIX) ? REFUSAL_PREFIX : null;
  if (prefix === null) return null;
  const rest = key.slice(prefix.length);
  const seat = rest.endsWith(':owner')
    ? rest.slice(0, -':owner'.length)
    : rest.endsWith(':entity')
      ? rest.slice(0, -':entity'.length)
      : rest;
  return seat === '' ? null : seat;
}

function episodeKeyOf(seat: string, vendor?: string, cli?: string): string {
  return `${seat}\0${vendor ?? ''}\0${cli ?? ''}`;
}

/** Strips the dynamic `; holding: ...` clause when comparing two passes of the same wall so
 *  changing unread counts during one wall never emit duplicate alarms. */
function baseConditionOf(text: string): string {
  const at = text.indexOf('; holding: ');
  return at < 0 ? text : text.slice(0, at);
}

/** What one observation says about a wall's end. The wall's own screen outranks every working
 *  word: a herdr "working" over it (a wake that failed into the same limit, a spinner) is the
 *  wall, and the check, which stays quiet while herdr says working, has not dropped it. Work is
 *  only ever the screen's own turn or the CLI's native word, never herdr's status alone. */
export function blockingSeatOf(seat: SeatObservation, nativeWorking: ReadonlySet<string>): BlockingSeat {
  const identity = {
    ...(seat.vendor !== undefined && seat.vendor !== '' ? { vendor: seat.vendor } : {}),
    ...(seat.cli !== undefined && seat.cli !== '' ? { cli: seat.cli } : {}),
  };
  if (seat.stopped || seat.parked) return { name: seat.name, state: 'off', ...identity };
  if (!seat.running) return { name: seat.name, state: 'other', ...identity };
  const refusal = wakeRefusalOf(seat.screen);
  if (refusal !== null) return { name: seat.name, state: 'wall', refusal, ...identity };
  if (seat.screen.kind === 'rate limit') return { name: seat.name, state: 'wall', ...identity };
  if (seat.screen.kind === 'working' || nativeWorking.has(seat.name)) return { name: seat.name, state: 'working', ...identity };
  if (seat.screen.kind === 'idle' && !seat.working) return { name: seat.name, state: 'idle', ...identity };
  return { name: seat.name, state: 'other', ...identity };
}

const clock = (at: number): string => `${new Date(at).toISOString().slice(11, 16)}Z`;

export type BlockingInput = {
  session: string;
  reports: readonly Report[];
  seats: readonly BlockingSeat[];
  now: number;
  /** The seats whose wall was refused again after its reset, each with that wake's instant
   *  (src/quota/limit-reset.ts): the same sentence is told once more, with those words. */
  raised?: ReadonlyMap<string, number>;
  launchOf?: (seat: string) => string;
};

export type BlockingFold = { reports: Report[]; logs: string[]; changed: boolean };

/** One pass over the ledger: the reports to keep, the log lines to write, and whether the ledger
 *  changed. Pure apart from `ledger`, which it updates in place. */
export function foldBlockingReports(
  ledger: BlockingLedger,
  input: BlockingInput,
): BlockingFold {
  const before = JSON.stringify(ledger.sessions[input.session] ?? {});
  const noticesBefore = JSON.stringify(ledger.tokenNotices?.[input.session] ?? {});
  const tokens = ledger.tokenNotices?.[input.session] ?? {};
  const held = (ledger.sessions[input.session] ??= {});
  const reports: Report[] = [];
  const logs: string[] = [];
  const walls = new Map<string, string>();
  // The seats whose wall is new this pass: every copy (lead, owner, entity) of it goes out.
  const fresh = new Set<string>();
  const freshTokens = new Set<string>();
  const observations = new Map(input.seats.map((seat) => [seat.name, seat]));
  for (const report of input.reports) {
    if (report.tokenResetAt !== undefined) {
      const rawSeat = report.key.slice('out-of-tokens:'.length);
      const seat = rawSeat.endsWith(':entity') ? rawSeat.slice(0, -':entity'.length) : rawSeat;
      if (freshTokens.has(seat)) {
        reports.push(report);
        continue;
      }
      const obs = observations.get(seat);
      const epKey = episodeKeyOf(seat, obs?.vendor, obs?.cli);
      const previous = tokens[seat];
      if (previous !== undefined && (previous.episodeKey === undefined || previous.episodeKey === epKey)) {
        // If a later redraw supplies a missing reset, retain the original episode.
        if (previous.resetAt === null) {
          previous.resetAt = report.tokenResetAt;
          previous.condition = report.text;
          continue;
        }
        if (
          report.tokenResetAt === null
          || report.tokenResetAt === previous.resetAt
          || baseConditionOf(report.text) === baseConditionOf(previous.condition)
        ) continue;
      }
      tokens[seat] = { resetAt: report.tokenResetAt, condition: report.text, episodeKey: epKey };
      freshTokens.add(seat);
      reports.push(report);
      continue;
    }
    const seat = seatOf(report.key);
    if (seat === null || (report.key.startsWith(REFUSAL_PREFIX) && observations.get(seat)?.refusal === undefined)) {
      reports.push(report);
      continue;
    }
    walls.set(seat, report.text);
    if (fresh.has(seat)) {
      reports.push(report);
      continue;
    }
    const obs = observations.get(seat);
    const epKey = episodeKeyOf(seat, obs?.vendor, obs?.cli);
    const existing = held[seat];
    if (
      existing !== undefined
      && (existing.episodeKey === undefined || existing.episodeKey === epKey)
      && baseConditionOf(existing.condition) === baseConditionOf(report.text)
    ) continue;
    const refusal = existing?.refusal;
    held[seat] = {
      condition: report.text,
      episodeKey: epKey,
      since: input.now,
      loggedAt: input.now,
      ...(refusal === undefined ? {} : { refusal }),
    };
    fresh.add(seat);
    reports.push(report);
  }
  for (const [seat, entry] of Object.entries(held)) {
    const observation = observations.get(seat);
    const state = observation?.state;
    const refusal = observation?.refusal;
    if (refusal !== undefined && input.launchOf !== undefined) {
      const launch = input.launchOf(seat);
      const before = entry.refusal;
      if (before === undefined || before.launch !== launch || before.key !== refusal.key
        || before.reset?.kind !== refusal.reset?.kind || before.reset?.value !== refusal.reset?.value) {
        entry.refusal = { ...refusal, launch, since: input.now,
          ...(before !== undefined && before.launch !== launch ? { relaunched: true } : {}) };
      }
    } else if (state === 'wall' && observation?.refusal === undefined) {
      delete entry.refusal;
    }
    if (state === 'idle') entry.goneAt ??= input.now;
    if (entry.goneAt !== undefined && (state === 'wall' || walls.has(seat))) {
      entry.wallSince = input.now;
      delete entry.goneAt;
    }
  }
  // The check says the same wall once, so a refusal after its reset is told from the ledger.
  for (const [seat, woken] of input.raised ?? []) {
    const entry = held[seat];
    if (entry === undefined || fresh.has(seat) || entry.raisedAt === woken || entry.wallSince === input.now) continue;
    entry.raisedAt = woken;
    entry.loggedAt = input.now;
    const text = `${entry.condition}${RAISED_WORDS}`;
    reports.push({ key: `${PREFIX}${seat}`, text, to: 'operator' }, { key: `${PREFIX}${seat}:owner`, text, to: 'owner' });
  }
  for (const [seat, text] of walls) {
    if (fresh.has(seat)) continue;
    const entry = held[seat]!;
    delete entry.workingSince;
    if (input.now - entry.loggedAt >= STILL_HOLDS_MS) {
      logs.push(`${text} (still holds since ${clock(entry.since)}; already reported)`);
      entry.loggedAt = input.now;
    }
  }
  for (const seat of Object.keys(held)) {
    if (walls.has(seat)) continue;
    const state = observations.get(seat)?.state;
    const entry = held[seat]!;
    if (state === 'off') {
      delete held[seat];
      continue;
    }
    // The wall still on the screen: whatever else this pass read, the wall holds.
    if (state === 'wall') {
      delete entry.workingSince;
      continue;
    }
    // The end is positive evidence with the wall gone from the screen: a turn seen running and
    // finished at a clean prompt, or a turn running for the confirmed stretch.
    const finished = state === 'idle' && entry.workingSince !== undefined;
    if (state === 'working') entry.workingSince ??= input.now;
    const confirmed = state === 'working' && input.now - (entry.workingSince as number) >= CLEAR_CONFIRM_MS;
    if (!finished && !confirmed) continue;
    delete held[seat];
    reports.push({ key: `${CLEARED_PREFIX}${seat}`, text: `${seat} is working again`, to: 'operator' });
  }
  if (Object.keys(held).length === 0) delete ledger.sessions[input.session];
  for (const [seat, notice] of Object.entries(tokens)) {
    const state = observations.get(seat)?.state;
    if (state === 'wall') delete notice.workingSince;
    if (notice.resetAt !== null && input.now < notice.resetAt) continue;
    if (state === 'working') notice.workingSince ??= input.now;
    const finished = state === 'idle' && notice.workingSince !== undefined;
    const confirmed = state === 'working' && input.now - (notice.workingSince as number) >= CLEAR_CONFIRM_MS;
    if (state === 'off' || finished || confirmed) delete tokens[seat];
  }
  if (Object.keys(tokens).length > 0) (ledger.tokenNotices ??= {})[input.session] = tokens;
  else if (ledger.tokenNotices !== undefined) delete ledger.tokenNotices[input.session];
  return {
    reports,
    logs,
    changed: JSON.stringify(ledger.sessions[input.session] ?? {}) !== before || JSON.stringify(tokens) !== noticesBefore,
  };
}

/** Reads the ledger in `dir`, folds this pass into it, and writes it back when it changed. */
export function applyBlockingNotices(
  dir: string,
  input: BlockingInput,
): Omit<BlockingFold, 'changed'> {
  const ledger = readBlockingLedger(dir);
  const fold = foldBlockingReports(ledger, input);
  if (fold.changed) writeBlockingLedger(dir, ledger);
  return { reports: fold.reports, logs: fold.logs };
}
