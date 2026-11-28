// A quota wall is reported once, and again only when it changes. The provider-error check keys
// its report on the seat alone and in memory: a pass that reads the seat working for a moment, a
// screen that redraws, a bus gap or a restart drops that key, and the next pass reports the same
// wall again. This ledger holds what was told, durably, next to the seat notices.
//
// - The condition is the report's own sentence: it carries the seat, what the screen needs and
//   the reset it names. The same sentence is no new report; the pass that reads it logs at most one
//   line an hour saying it still holds.
// - A different sentence (a new reset time, another condition) is a new report.
// - The seat seen working for a confirmed stretch (a flicker is not a recovery) ends the wall,
//   with one report saying so. A stopped or parked seat drops its entry without one.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSync, writeFileSync } from '../host/guarded-fs.ts';
import type { Report, SeatObservation } from './check.ts';

/** How often a wall that still holds is written to the log. */
export const STILL_HOLDS_MS = 60 * 60 * 1000;
/** How long a seat must be seen working before its wall counts as cleared. */
export const CLEAR_CONFIRM_MS = 60 * 1000;

const PREFIX = 'rate-limit:';
export const CLEARED_PREFIX = 'rate-limit-cleared:';

export type BlockingEntry = {
  /** The sentence the lead was told. */
  condition: string;
  since: number;
  loggedAt: number;
  /** The first pass since the wall was last read that saw the seat working. */
  workingSince?: number;
};

export type BlockingLedger = { v: 1; sessions: Record<string, Record<string, BlockingEntry>> };

export type BlockingSeat = { name: string; state: 'working' | 'off' | 'other' };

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

/** The seat a quota report names, or null for any other report. */
function seatOf(key: string): string | null {
  if (!key.startsWith(PREFIX)) return null;
  const rest = key.slice(PREFIX.length);
  const seat = rest.endsWith(':owner') ? rest.slice(0, -':owner'.length) : rest;
  return seat === '' ? null : seat;
}

/** What one observation says about a wall's end. */
export function blockingSeatOf(seat: SeatObservation, nativeWorking: ReadonlySet<string>): BlockingSeat {
  if (seat.stopped || seat.parked) return { name: seat.name, state: 'off' };
  if (seat.running && (seat.working || nativeWorking.has(seat.name))) return { name: seat.name, state: 'working' };
  return { name: seat.name, state: 'other' };
}

const clock = (at: number): string => `${new Date(at).toISOString().slice(11, 16)}Z`;

export type BlockingFold = { reports: Report[]; logs: string[]; changed: boolean };

/** One pass over the ledger: the reports to keep, the log lines to write, and whether the ledger
 *  changed. Pure apart from `ledger`, which it updates in place. */
export function foldBlockingReports(
  ledger: BlockingLedger,
  input: { session: string; reports: readonly Report[]; seats: readonly BlockingSeat[]; now: number },
): BlockingFold {
  const before = JSON.stringify(ledger.sessions[input.session] ?? {});
  const held = (ledger.sessions[input.session] ??= {});
  const reports: Report[] = [];
  const logs: string[] = [];
  const walls = new Map<string, string>();
  // The seats whose wall is new this pass: every copy (operator and owner) of it goes out.
  const fresh = new Set<string>();
  for (const report of input.reports) {
    const seat = seatOf(report.key);
    if (seat === null) {
      reports.push(report);
      continue;
    }
    walls.set(seat, report.text);
    if (fresh.has(seat)) {
      reports.push(report);
      continue;
    }
    if (held[seat]?.condition === report.text) continue;
    held[seat] = { condition: report.text, since: input.now, loggedAt: input.now };
    fresh.add(seat);
    reports.push(report);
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
  const states = new Map(input.seats.map((seat) => [seat.name, seat.state]));
  for (const seat of Object.keys(held)) {
    if (walls.has(seat)) continue;
    const state = states.get(seat);
    const entry = held[seat]!;
    if (state === 'off') {
      delete held[seat];
      continue;
    }
    if (state !== 'working') continue;
    entry.workingSince ??= input.now;
    if (input.now - entry.workingSince < CLEAR_CONFIRM_MS) continue;
    delete held[seat];
    reports.push({ key: `${CLEARED_PREFIX}${seat}`, text: `${seat} is working again`, to: 'operator' });
  }
  if (Object.keys(held).length === 0) delete ledger.sessions[input.session];
  return { reports, logs, changed: JSON.stringify(ledger.sessions[input.session] ?? {}) !== before };
}

/** Reads the ledger in `dir`, folds this pass into it, and writes it back when it changed. */
export function applyBlockingNotices(
  dir: string,
  input: { session: string; reports: readonly Report[]; seats: readonly BlockingSeat[]; now: number },
): Omit<BlockingFold, 'changed'> {
  const ledger = readBlockingLedger(dir);
  const fold = foldBlockingReports(ledger, input);
  if (fold.changed) writeBlockingLedger(dir, ledger);
  return { reports: fold.reports, logs: fold.logs };
}
