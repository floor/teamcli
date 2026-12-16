import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdirSync } from '../host/guarded-fs.ts';
import { withLock, writeAtomic } from '../state.ts';
import type { Reset } from '../watch/screen.ts';
import type { WakeRefusal } from './wake-refusal.ts';
import { resetInstant } from './limit-reset.ts';

type QuotaSeat = { name: string; account?: string; vendor?: string; cli?: string; root: string; session: string };
export type AccountQuotaHold = {
  account: string;
  shared: boolean;
  since: number;
  reset: Reset | null;
  until: number | null;
  probeAt?: number;
  vendor?: string;
  cli?: string;
};

type State = { v: 2; hold?: AccountQuotaHold; releasedAt?: number; walls: Record<string, string>; working: Record<string, { at: number; launch: string }> };
export const ACCOUNT_PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function quotaSeat<T extends { name: string; account?: string; vendor?: string; cli?: string }>(
  root: string, session: string, seat: T,
): T & QuotaSeat;
export function quotaSeat(root: string, session: string, seat: { name: string; account?: string; vendor?: string; cli?: string } | undefined): QuotaSeat | undefined;
export function quotaSeat(root: string, session: string, seat: { name: string; account?: string; vendor?: string; cli?: string } | undefined): QuotaSeat | undefined {
  return seat === undefined ? undefined : { ...seat, root, session };
}

function digest(value: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function seatKey(seat: QuotaSeat): string {
  return digest([seat.root, seat.session, seat.name]);
}

function legacySeatHoldFolder(home: string, seat: QuotaSeat): string {
  return join(home, '.config', 'team', 'quota-holds', digest(['seat', seat.root, seat.session, seat.name]));
}

function holdFolder(home: string, seat: QuotaSeat): string {
  if (seat.account !== undefined) {
    return join(home, '.config', 'team', 'quota-holds', digest(['account', seat.account]));
  }
  const parts = ['seat', seat.root, seat.session, seat.name];
  if (seat.vendor !== undefined) {
    parts.push(seat.vendor);
    if (seat.cli !== undefined) parts.push(seat.cli);
  }
  return join(home, '.config', 'team', 'quota-holds', digest(parts));
}

function readState(folder: string): State {
  try {
    const state = JSON.parse(readFileSync(join(folder, 'hold.json'), 'utf8')) as State;
    const hold = state.hold;
    if (state.v === 2 && state.walls && state.working
      && (hold === undefined || (typeof hold.account === 'string' && Number.isFinite(hold.since)
        && Math.abs(hold.since) <= 8.64e15 && (hold.until === null || Number.isFinite(hold.until))
        && (hold.vendor === undefined || typeof hold.vendor === 'string')
        && (hold.cli === undefined || typeof hold.cli === 'string')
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

function legacyHoldMatches(
  hold: AccountQuotaHold,
  seat: QuotaSeat,
  current?: Pick<QuotaSeat, 'vendor' | 'cli'>,
): boolean {
  if (hold.vendor !== undefined) {
    if (seat.vendor !== hold.vendor) return false;
    return hold.cli === undefined || seat.cli === undefined || seat.cli === hold.cli;
  }
  const recordedVendor = current !== undefined ? current.vendor : seat.vendor;
  if (recordedVendor !== undefined && seat.vendor !== recordedVendor) return false;
  const recordedCli = current !== undefined ? current.cli : seat.cli;
  if (recordedCli !== undefined && seat.cli !== undefined && seat.cli !== recordedCli) return false;
  return true;
}

function activeLegacyHold(
  home: string,
  seat: QuotaSeat,
  now: number,
  current?: Pick<QuotaSeat, 'vendor' | 'cli'>,
): { folder: string; hold: AccountQuotaHold } | undefined {
  if (seat.account !== undefined || seat.vendor === undefined) return undefined;
  const folder = legacySeatHoldFolder(home, seat);
  const hold = active(readState(folder), now);
  if (hold === undefined || !legacyHoldMatches(hold, seat, current)) return undefined;
  return { folder, hold };
}

/** Only an explicitly named account is shared. An undeclared hold belongs to one seat's vendor and CLI. */
export function accountQuotaHold(
  home: string | undefined,
  seat: QuotaSeat | undefined,
  now: number,
  options?: { current?: Pick<QuotaSeat, 'vendor' | 'cli'> },
): AccountQuotaHold | undefined {
  if (home === undefined || seat === undefined) return undefined;
  const direct = active(readState(holdFolder(home, seat)), now);
  if (direct !== undefined) return direct;
  return activeLegacyHold(home, seat, now, options?.current)?.hold;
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
    state.hold = {
      account: seat.account ?? seat.name,
      shared: seat.account !== undefined,
      since: now,
      reset: until === null ? null : reset,
      until,
      ...(seat.account === undefined && seat.vendor !== undefined ? { vendor: seat.vendor } : {}),
      ...(seat.account === undefined && seat.cli !== undefined ? { cli: seat.cli } : {}),
    };
  });
}

/** Stamp a pre-fix vendorless seat-only hold with the outgoing declaration's vendor and CLI after
 *  a swap commits, so post-swap readers admit the new vendor while a swap back stays held. */
export function stampLegacySeatQuotaHold(home: string | undefined, seat: QuotaSeat | undefined, now: number): void {
  if (home === undefined || seat === undefined || seat.account !== undefined || seat.vendor === undefined) return;
  const folder = legacySeatHoldFolder(home, seat);
  const current = active(readState(folder), now);
  if (current === undefined || current.vendor !== undefined) return;
  update(folder, (state) => {
    const hold = active(state, now);
    if (hold === undefined || hold.vendor !== undefined) return;
    hold.vendor = seat.vendor;
    if (seat.cli !== undefined) hold.cli = seat.cli;
  });
}

export function accountQuotaProbeDue(hold: AccountQuotaHold, now: number): boolean {
  return hold.until === null && now - (hold.probeAt ?? hold.since) >= ACCOUNT_PROBE_INTERVAL_MS;
}

/** The account lock makes the first-key or native-push permission one shared daily slot. */
export function claimAccountQuotaProbe(home: string, seat: QuotaSeat, since: number, now: number): boolean {
  try {
    const primary = holdFolder(home, seat);
    const target = active(readState(primary), now) !== undefined
      ? primary
      : activeLegacyHold(home, seat, now)?.folder ?? primary;
    return update(target, (state) => {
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
  const primary = holdFolder(home, seat);
  let cleared: AccountQuotaHold | undefined;
  if (active(readState(primary), now) !== undefined) {
    cleared = update(primary, (state) => {
      const current = active(state, now);
      if (current !== undefined) release(state, now);
      return current;
    });
  }
  const legacy = activeLegacyHold(home, seat, now);
  if (legacy !== undefined) {
    const clearedLegacy = update(legacy.folder, (state) => {
      const current = active(state, now);
      if (current !== undefined && legacyHoldMatches(current, seat)) {
        release(state, now);
        return current;
      }
      return undefined;
    });
    cleared ??= clearedLegacy;
  }
  return cleared;
}

/** A turn on a held seat must be seen working and then finish at a clean prompt. */
export function observeAccountQuotaTurn(home: string, seat: QuotaSeat, phase: 'working' | 'idle' | 'failed', now: number, launch = ''): boolean {
  const primary = holdFolder(home, seat);
  const folder = readState(primary).hold !== undefined
    ? primary
    : activeLegacyHold(home, seat, now)?.folder ?? primary;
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
  const direct = readState(holdFolder(home, seat)).releasedAt;
  const legacy = seat.account === undefined && seat.vendor !== undefined
    ? readState(legacySeatHoldFolder(home, seat)).releasedAt
    : undefined;
  const cleared = direct !== undefined && legacy !== undefined ? Math.max(direct, legacy) : (direct ?? legacy);
  return cleared !== undefined && refusal.since <= cleared ? undefined : refusal;
}

export function accountQuotaWords(hold: AccountQuotaHold): string {
  const reset = hold.reset === null ? 'no reset known' : `resets ${hold.reset.kind} ${hold.reset.value}`;
  return `${hold.shared ? 'account' : 'seat'} ${hold.account} out of quota since ${new Date(hold.since).toISOString()} (${reset})`;
}
