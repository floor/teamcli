import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdirSync } from '../host/guarded-fs.ts';
import { payingAccountOf, type SeatLike } from '../information/machine-accounts.ts';
import { withLock, writeAtomic } from '../state.ts';
import type { Reset } from '../watch/screen.ts';
import { resetInstant } from './limit-reset.ts';

type QuotaSeat = SeatLike & { launcher?: string };
export type AccountQuotaHold = { account: string; since: number; reset: Reset | null; until: number | null };

function accountOf(seat: QuotaSeat): string {
  if (seat.account !== undefined) return seat.account;
  // A stopped Claude-family seat may have only its declared vendor/model or launcher id.
  if (seat.cli === 'claude-code'
    && /\b(?:kimi|moonshot)\b/i.test([seat.vendor, seat.model, seat.launcher].join(' '))) return 'moonshot';
  return payingAccountOf(seat);
}

function holdFolder(home: string, account: string): string {
  return join(home, '.config', 'team', 'quota-holds', createHash('sha256').update(account).digest('hex'));
}

function readHold(folder: string, account: string): AccountQuotaHold | undefined {
  try {
    const hold = JSON.parse(readFileSync(join(folder, 'hold.json'), 'utf8')) as AccountQuotaHold;
    if (hold.account !== account || !Number.isFinite(hold.since) || Math.abs(hold.since) > 8.64e15
      || (hold.until !== null && !Number.isFinite(hold.until))
      || (hold.reset !== null && (typeof hold.reset?.value !== 'string'
        || (hold.reset.kind !== 'at' && hold.reset.kind !== 'in')))) return undefined;
    return hold;
  } catch {
    return undefined;
  }
}

/** Machine-wide for this home. The hold is evidence about the account, not a pane or launch. */
export function accountQuotaHold(home: string | undefined, seat: QuotaSeat | undefined, now: number): AccountQuotaHold | undefined {
  if (home === undefined || seat === undefined) return undefined;
  const account = accountOf(seat);
  const hold = readHold(holdFolder(home, account), account);
  return hold !== undefined && (hold.until === null || now < hold.until) ? hold : undefined;
}

/** A quota refusal holds all seats on the same account. Repeated readings cannot move a
 * relative reset deeper into the future, or turn the same expired screen into a new hold. */
export function recordAccountQuotaHold(home: string, seat: QuotaSeat, reset: Reset | null, now: number): void {
  const account = accountOf(seat);
  const folder = holdFolder(home, account);
  const same = (held: AccountQuotaHold | undefined): boolean => held !== undefined
    && (held.until === null || (held.reset?.kind === reset?.kind && held.reset?.value === reset?.value));
  if (same(readHold(folder, account))) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  withLock(folder, () => {
    const before = readHold(folder, account);
    if (same(before)) return;
    const until = reset === null ? null : resetInstant(reset, now, seat.vendor);
    const hold: AccountQuotaHold = { account, since: now, reset: until === null ? null : reset, until };
    // A second seat's earlier clock cannot shorten a hold already in force.
    if (before?.until !== undefined && before.until !== null && until !== null && before.until >= until) return;
    if (until !== null && until <= now) return;
    writeAtomic(join(folder, 'hold.json'), `${JSON.stringify(hold)}\n`);
  }, { waitMs: 200 });
}

export function accountQuotaWords(hold: AccountQuotaHold): string {
  const reset = hold.reset === null ? 'no reset known' : `resets ${hold.reset.kind} ${hold.reset.value}`;
  return `account ${hold.account} out of quota since ${new Date(hold.since).toISOString()} (${reset})`;
}
