import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdirSync } from '../host/guarded-fs.ts';
import { withLock, writeAtomic } from '../state.ts';
import type { Reset } from '../watch/screen.ts';
import type { WakeRefusal } from './wake-refusal.ts';
import { resetInstant } from './limit-reset.ts';

type QuotaSeat = { name: string; account?: string; vendor?: string; root: string; session: string };
export type AccountQuotaHold = { account: string; shared: boolean; since: number; reset: Reset | null; until: number | null; probeAt?: number };

type State = { v: 2; hold?: AccountQuotaHold; releasedAt?: number; walls: Record<string, string>; working: Record<string, { at: number; launch: string }> };
export const ACCOUNT_PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function quotaSeat<T extends { name: string; account?: string; vendor?: string }>(
  root: string, session: string, seat: T,
): T & QuotaSeat;
export function quotaSeat(root: string, session: string, seat: { name: string; account?: string; vendor?: string } | undefined): QuotaSeat | undefined;
export function quotaSeat(root: string, session: string, seat: { name: string; account?: string; vendor?: string } | undefined): QuotaSeat | undefined {
  return seat === undefined ? undefined : { ...seat, root, session };
}

function digest(value: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function seatKey(seat: QuotaSeat): string {
  return digest([seat.root, seat.session, seat.name]);
}

function holdFolder(home: string, seat: QuotaSeat): string {
  const key = seat.account === undefined
    ? digest(['seat', seat.root, seat.session, seat.name])
    : digest(['account', seat.account]);
  return join(home, '.config', 'team', 'quota-holds', key);
}

function readState(folder: string): State {
  try {
    const state = JSON.parse(readFileSync(join(folder, 'hold.json'), 'utf8')) as State;
    const hold = state.hold;
    if (state.v === 2 && state.walls && state.working
      && (hold === undefined || (typeof hold.account === 'string' && Number.isFinite(hold.since)
        && Math.abs(hold.since) <= 8.64e15 && (hold.until === null || Number.isFinite(hold.until))
        && (hold.reset === null || (typeof hold.reset?.value === 'string'
          && (hold.reset.kind === 'at' || hold.reset.kind === 'in')))))) return state;
  } catch { /* No readable hold has been recorded. */ }
  return { v: 2, walls: {}, working: {} };
}

function update<T>(folder: string, work: (state: State) => T): T {
  return withLock(folder, () => {
    const state = readState(folder);
    const before = JSON.stringify(state);
    const result = work(state);
    const after = JSON.stringify(state);
    if (before !== after) writeAtomic(join(folder, 'hold.json'), `${after}\n`);
    return result;
  }, { waitMs: 200 });
}

function active(state: State, now: number): AccountQuotaHold | undefined {
  const hold = state.hold;
  return hold !== undefined && (hold.until === null || now < hold.until) ? hold : undefined;
}

/** Only an explicitly named account is shared. An undeclared hold belongs to one seat. */
export function accountQuotaHold(home: string | undefined, seat: QuotaSeat | undefined, now: number): AccountQuotaHold | undefined {
  return home === undefined || seat === undefined ? undefined : active(readState(holdFolder(home, seat)), now);
}

function resetKey(reset: Reset | null): string {
  return JSON.stringify(reset);
}

/** Save a wall episode only once per seat. Unchanged screens on peers cannot reapply a cleared hold. */
export function recordAccountQuotaHold(home: string, seat: QuotaSeat, reset: Reset | null, now: number, launch = ''): void {
  const folder = holdFolder(home, seat);
  const source = seatKey(seat);
  const shown = digest([resetKey(reset), launch]);
  const previous = readState(folder);
  if (previous.walls[source] === shown && previous.working[source] === undefined) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  update(folder, (state) => {
    delete state.working[source];
    if (state.walls[source] === shown) return;
    state.walls[source] = shown;
    const before = state.hold;
    const until = reset === null ? null : resetInstant(reset, now, seat.vendor);
    if (before?.until === null) return;
    if (before !== undefined && resetKey(before.reset) === resetKey(reset)) return;
    if (until !== null && (until <= now || (before?.until !== undefined && before.until >= until))) return;
    state.hold = { account: seat.account ?? seat.name, shared: seat.account !== undefined, since: now, reset: until === null ? null : reset, until };
  });
}

export function accountQuotaProbeDue(hold: AccountQuotaHold, now: number): boolean {
  return hold.until === null && now - (hold.probeAt ?? hold.since) >= ACCOUNT_PROBE_INTERVAL_MS;
}

/** The account lock makes the first-key or native-push permission one shared daily slot. */
export function claimAccountQuotaProbe(home: string, seat: QuotaSeat, since: number, now: number): boolean {
  try {
    return update(holdFolder(home, seat), (state) => {
      const current = active(state, now);
      if (current?.since !== since || !accountQuotaProbeDue(current, now)) return false;
      current.probeAt = now;
      return true;
    });
  } catch {
    return false;
  }
}

function release(state: State, now: number): void {
  delete state.hold;
  state.working = {};
  state.releasedAt = now;
}

export function clearAccountQuotaHold(home: string, seat: QuotaSeat, now: number): AccountQuotaHold | undefined {
  const folder = holdFolder(home, seat);
  if (active(readState(folder), now) === undefined) return undefined;
  return update(folder, (state) => {
    const current = active(state, now);
    if (current !== undefined) release(state, now);
    return current;
  });
}

/** A turn on a held seat must be seen working and then finish at a clean prompt. */
export function observeAccountQuotaTurn(home: string, seat: QuotaSeat, phase: 'working' | 'idle' | 'failed', now: number, launch = ''): boolean {
  const folder = holdFolder(home, seat);
  const source = seatKey(seat);
  const previous = readState(folder);
  const known = previous.working[source];
  if (previous.hold === undefined || (phase === 'working' ? known?.launch === launch : known === undefined)) return false;
  return update(folder, (state) => {
    if (state.hold === undefined) return false;
    if (phase === 'working') {
      if (state.working[source]?.launch !== launch) state.working[source] = { at: now, launch };
      return false;
    }
    const work = state.working[source];
    delete state.working[source];
    if (phase !== 'idle' || work?.launch !== launch || now <= work.at) return false;
    delete state.walls[source];
    release(state, now);
    return true;
  });
}

/** The older per-launch ledger can still contain the wall that was explicitly cleared. */
export function quotaRefusalOf<T extends WakeRefusal & { since: number }>(
  home: string | undefined, seat: QuotaSeat | undefined, refusal: T | undefined,
): T | undefined {
  if (home === undefined || seat === undefined || refusal?.quota !== true) return refusal;
  const cleared = readState(holdFolder(home, seat)).releasedAt;
  return cleared !== undefined && refusal.since <= cleared ? undefined : refusal;
}

export function accountQuotaWords(hold: AccountQuotaHold): string {
  const reset = hold.reset === null ? 'no reset known' : `resets ${hold.reset.kind} ${hold.reset.value}`;
  return `${hold.shared ? 'account' : 'seat'} ${hold.account} out of quota since ${new Date(hold.since).toISOString()} (${reset})`;
}
