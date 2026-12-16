// The live quota sources: a seat's status row or quota screen read through herdr, and a CLI's own
// bounded usage command for visible paid accounts and the default accounts of visible seats.
import { stripSgr } from '../ansi.ts';
import { join } from 'node:path';
import { PANE_WINDOW, paneRead } from '../herdr.ts';
import { figuresOf, type QuotaPattern } from '../profiles/quota.ts';
import { quotaWith } from '../profiles/overrides.ts';
import { heldWakeRefusal } from '../quota/limit-reset.ts';
import { quotaSeat, accountQuotaHold, quotaRefusalOf } from '../quota/account-hold.ts';
import { readScreen, statusRow, type Reset } from '../watch/screen.ts';
import type { CostObservation, QuotaObservation } from './quota.ts';
import { PANE_UNREAD } from './quota.ts';
import { runUsageCommand, usageAccounts, usageParser, usageReaderForAccount, usageReaderForSeat, type UsageExec, type UsageFailure, type UsageReader } from './quota-readers.ts';
import { realKey, type MachineUsage, type UsageView } from './usage.ts';

export type QuotaLive = {
  observations: QuotaObservation[];
  /** The spend a seat's own screen printed this run, one observation per pane that printed one;
   *  a seat whose screen printed no money figure has no entry here, never a zero. */
  costs: CostObservation[];
  /** Collapsed problems, one entry per distinct why with its count. A pane note also names the
   *  seats whose panes could not be read, sorted and distinct, so the line says which panes. */
  notes: Array<{ why: string; count: number; seats?: string[] }>;
};

export type QuotaObserverSources = {
  now: number;
  /** The pane read, injectable for tests: the shipped one shells out to herdr. */
  pane?: (pane: string, lines: number, session: string) => string | null;
  /** The CLI's own usage command, injectable for tests. */
  usage?: UsageExec;
  /** Whether a team's herdr session still runs, injectable for tests. False skips the team's
   *  panes: a dead session leaves a record, not a seat, and nothing behind it can answer.
   *  Omitted means no filtering; null (herdr unreachable) is not evidence either way. */
  session?: (name: string) => boolean | null;
};

/** The seat-shaped input a read needs: the seat's name, paying account and pool. */
type SeatTarget = { seat: string; account: string; pool?: 'gemini' | 'claude-gpt'; cli: string };

function addNote(notes: Map<string, { count: number; seats: Set<string> }>, why: string, seat?: string): void {
  const entry = notes.get(why) ?? { count: 0, seats: new Set<string>() };
  entry.count += 1;
  if (seat !== undefined) entry.seats.add(seat);
  notes.set(why, entry);
}

const failureText: Record<UsageFailure, string> = {
  missing: 'executable was not found on PATH',
  'signed-out': 'requires a signed-in account',
  'no-subscription': 'does not report a paid subscription for its current sign-in',
  timeout: 'usage request timed out',
  'no-data': 'returned no supported quota figures',
  unavailable: 'usage request failed',
  interactive: 'requires interactive /usage',
  manual: 'requires the vendor dashboard',
  'grok-plan-unavailable': 'grok usage --json deferred to interactive /usage',
};

const manualUsage: Partial<Record<UsageReader, string>> = {
  'cursor-agent': 'quota is in Cursor Dashboard → Spending or Grok Dashboard → Usage for an X Subscription',
  vibe: 'requires Mistral billing access with usage permission',
  zai: 'requires the coding launcher’s credential context. ZCode → Usage Stats shows quota and reset times',
};

/**
 * Every live observation this caller may make: the panes of the teams the view shows — the
 * caller's own team under the restricted view, every team under the full one — read once each,
 * and one CLI usage command per visible paid account or visible seat on a default account. A
 * declaration is enough to ask the CLI, even when there is no live session or recorded pane.
 */
export async function observeQuota(machine: MachineUsage, view: UsageView, sources: QuotaObserverSources): Promise<QuotaLive> {
  const now = sources.now;
  const pane = sources.pane ?? ((paneId: string, lines: number, session: string) => paneRead(paneId, lines, session));
  const usage = sources.usage ?? runUsageCommand;
  const mineKey = view.mine === null ? null : realKey(view.mine);
  const teams = machine.teams.filter((team) => view.full || (mineKey !== null && realKey(team.root) === mineKey));
  const observations: QuotaObservation[] = [];
  const costs: CostObservation[] = [];
  const notes = new Map<string, { count: number; seats: Set<string> }>();
  const screens = new Map<string, string | null>();
  const readers = new Set<UsageReader>();
  const declared = new Set(machine.machineAccounts);
  for (const team of teams) {
    for (const account of team.usage.accounts) {
      if (account.kind === 'subscription') declared.add(account.account);
    }
  }
  for (const account of declared) {
    const reader = usageReaderForAccount(account);
    if (reader !== undefined) readers.add(reader);
  }
  for (const team of teams) {
    const session = team.usage.session;
    if (session === null) continue;
    // A team whose session is gone or stopped is a record: its panes cannot answer, and a seat
    // row left behind is exactly the stale name the report must not show.
    if (sources.session !== undefined && sources.session(session) === false) continue;
    for (const seat of team.usage.seatAccounts) {
      const reader = usageReaderForSeat(seat.cli, seat.account);
      if (reader !== undefined) readers.add(reader);
      const target: SeatTarget = { seat: seat.seat, account: seat.account, ...(seat.pool ? { pool: seat.pool } : {}), cli: seat.cli };
      const scope = quotaSeat(team.root, session, { name: seat.seat, vendor: seat.vendor, cli: seat.cli, ...(seat.declaredAccount === undefined ? {} : { account: seat.declaredAccount }) });
      const accountHold = accountQuotaHold(machine.home, scope, now);
      const noteHold = (hold: { reset: Reset | null; since: number }): void => {
        const reset = hold.reset === null ? null : `${hold.reset.kind} ${hold.reset.value}`;
        observations.push({ ...quotaWall(target, hold.since, reset), session });
      };
      if (seat.pane === undefined || seat.pane === null) {
        if (accountHold !== undefined) noteHold(accountHold);
        continue;
      }
      const key = `${session}\0${seat.pane}`;
      let screen = screens.get(key);
      if (screen === undefined) {
        screen = pane(seat.pane, PANE_WINDOW, session);
        screens.set(key, screen);
      }
      // Every seat whose pane did not read is named on the pane note: two seats sharing a pane
      // are two seat panes the report could not read.
      if (screen === null) addNote(notes, PANE_UNREAD, seat.seat);
      // Stamped with the session the pane was read in: a report that attributes a figure back
      // to its seat holds two teams' same-named seats apart.
      const current = statusQuota(seat.cli, screen, target, now, quotaWith(seat.cli, []));
      for (const one of current) observations.push({ ...one, session });
      if (!current.some((one) => one.wall)) {
        const refusal = quotaRefusalOf(machine.home, scope, heldWakeRefusal(join(team.root, '.agents'), session, seat.seat));
        const held = accountHold ?? (refusal?.quota === true ? refusal : undefined);
        if (held !== undefined) noteHold(held);
      }
      const cost = statusCost(seat.cli, screen, target, now);
      if (cost !== null) costs.push({ ...cost, session });
    }
  }
  const replies = await Promise.all([...readers].map(async (cli) => ({ cli, reply: await usage(cli) })));
  const usageReadings: QuotaObservation[] = [];
  for (const { cli, reply } of replies) {
    const readings = 'text' in reply ? usageParser(cli)?.(reply.text, now) ?? [] : [];
    if (readings.length > 0) {
      usageReadings.push(...readings);
      continue;
    }
    const failure = 'failure' in reply ? reply.failure : 'no-data';
    const account = usageAccounts[cli];
    const footerWindow = cli === 'grok' ? 'weekly' : cli === 'vibe' ? 'monthly' : null;
    const hasFooter = footerWindow !== null && observations.some((one) => one.account === account && one.window === footerWindow);
    const subject = hasFooter ? `${footerWindow} reset` : 'usage';
    const reason = failure === 'manual' ? manualUsage[cli] ?? failureText.manual : failureText[failure];
    const source = cli === 'zai' ? 'GLM usage plugin' : cli;
    addNote(notes, `${account} ${subject} via ${source} unavailable (${reason})`);
  }
  return {
    observations: [...usageReadings, ...ageByReset(observations, now)],
    costs,
    notes: [...notes.entries()].map(([why, entry]) => ({ why, count: entry.count, ...(entry.seats.size === 0 ? {} : { seats: [...entry.seats].sort() }) })),
  };
}

/**
 * Ages the bars that print a countdown rather than a clock time. A status row is frozen at its
 * last render, and every bar of one account and window counts down to the same reset instant:
 * the smallest countdown is the freshest reading, and any other bar was read that much earlier.
 * A live run on 2026-10-17 found every visible claude-family row counting to one shared reset,
 * and the freshest matched the owner's own pane.
 */
export function ageByReset(observations: QuotaObservation[], now: number): QuotaObservation[] {
  const keyOf = (one: QuotaObservation): string => `${one.account}\0${one.pool ?? ''}\0${one.window ?? ''}`;
  const freshest = new Map<string, number>();
  for (const one of observations) {
    if (one.resetsAt === null || one.window === null) continue;
    const key = keyOf(one);
    const seen = freshest.get(key);
    if (seen === undefined || one.resetsAt < seen) freshest.set(key, one.resetsAt);
  }
  return observations.map((one) => {
    if (one.resetsAt === null || one.window === null) return one;
    const min = freshest.get(keyOf(one));
    const age = min === undefined ? 0 : Math.max(0, one.resetsAt - min);
    return age === 0 ? one : { ...one, observedAt: now - age };
  });
}

/** A reset duration in the profile's own grammar (`114h4m`, `44m`) as milliseconds. */
export function durationMs(text: string): number | null {
  const match = /^(?:([0-9]+)h)?(?:([0-9]+)m)?$/.exec(text);
  if (match === null || (match[1] === undefined && match[2] === undefined)) return null;
  return Number(match[1] ?? 0) * 3_600_000 + Number(match[2] ?? 0) * 60_000;
}

/** The parenthesised field of a status label: either a reset duration, a signed margin, or both
 *  (`(+13.3%) (125h26m)` arrives as two fields, but `(125h26m, +13.3%)` is accepted too). */
function parenOf(text: string | undefined): { resetsMs: number | null; margin: number | null } {
  let resetsMs: number | null = null;
  let margin: number | null = null;
  if (text === undefined) return { resetsMs, margin };
  for (const token of text.split(/[,\s·]+/).filter((word) => word !== '')) {
    const duration = durationMs(token);
    if (duration !== null) resetsMs = duration;
    else if (/^[±+\-]?[0-9]+(?:\.[0-9]+)?%$/.test(token)) margin = Number(token.replace(/[±%]/g, ''));
  }
  return { resetsMs, margin };
}

const LABELED = /\b([LW]):\s*([0-9]{1,3})%(?:\s*\(([^)]*)\))?(?:\s*\(([^)]*)\))?/g;

/**
 * The subscription labels of a configurable claude-family status row: `L` is the session window,
 * `W` the weekly one, each a USED percentage. The row's own margin (`(+13.3%)`) is carried as
 * printed; a reset duration (`(125h26m)`) becomes a moment. This parser is the quota view's own
 * because the profile grammar carries one parenthesised field per pattern and this row carries
 * two — the shipped `L`/`W` patterns still feed the watch unchanged.
 */
export function labeledFigures(row: string | null, target: SeatTarget, now: number): QuotaObservation[] {
  if (row === null) return [];
  const found: QuotaObservation[] = [];
  for (const match of row.matchAll(LABELED)) {
    const used = Number(match[2]);
    if (used > 100) continue;
    // The real row carries two fields — `W: 12% (+13.3%) (125h26m)` — so both are read.
    const { resetsMs, margin } = parenOf([match[3], match[4]].filter((part) => part !== undefined).join(','));
    found.push({
      // `L:`/`W:` are the CLI's own subscription labels, and that subscription is Anthropic's
      // whatever launcher pays the seat: on 2026-10-17 a seat paid through zai and one paid
      // through deepseek printed the same bars as the owner's own pane. The shipped patterns
      // name the account too, so an undeclared account still lands on the right lab.
      account: 'anthropic',
      ...(target.pool ? { pool: target.pool } : {}),
      window: match[1] === 'L' ? 'session' : 'weekly',
      used,
      left: 100 - used,
      resetsAt: resetsMs === null ? null : now + resetsMs,
      resetText: null,
      observedAt: now,
      source: 'status line',
      seat: target.seat,
      margin,
      wall: false,
    });
  }
  return found;
}

/** The wall phrases the owner named, for a screen the profiles' rate-limit grammar does not
 *  claim: only the last three visible lines are read, where a wall replaces the prompt. A limit
 *  a seat's own screen prints is the wall — `Weekly limit reached …` (a GLM seat, 2026-11-05) is
 *  the same fact as `usage limit reached`, and the earlier list missed it because the sentence
 *  names its window instead of the word `usage`. */
const WALLS: RegExp[] = [
  /\bquota reached\b/i,
  /\bout of usage\b/i,
  /\busage limit reached\b/i,
  // A limit sentence that names its own window (`Weekly limit reached until …`, a GLM seat,
  // 2026-11-05) or spells `reached the … limit` is a wall too; the bare words `limit reached`
  // alone stay out, since a working screen's prose can carry them.
  /\b(?:weekly|monthly|daily|session|five[- ]hour)\s+limit\s+reached\b/i,
  /\blimit\s+reached\s+(?:until|resets?|try again)\b/i,
  /\b(?:have|has|’ve|ve)\s+reached\s+(?:the|your)\s+(?:(?:weekly|monthly|usage|plan)\s+)?limit\b/i,
  /API Error: Request rejected \((?:429|403)\)/,
];

function wallOf(screen: string): { wall: boolean; reset: string | null } {
  const lines = stripSgr(screen).split('\n').filter((line) => line.trim() !== '').slice(-3);
  for (const line of lines) {
    if (!WALLS.some((one) => one.test(line))) continue;
    // The phrase is the wall, whether or not the line also says when it lifts. A limit sentence
    // says when in any of the forms the sources print: `resets at 3pm`, `resets 16:33`,
    // `try again at 3:05 PM`, or `until 2026-11-08 16:33`.
    const reset = /(?:resets?|resetting|try again|until)\s+(?:at\s+)?([^\n·]+?)\s*$/i.exec(line);
    return { wall: true, reset: reset?.[1] ?? null };
  }
  return { wall: false, reset: null };
}

function quotaWall(target: SeatTarget, observedAt: number, resetText: string | null): QuotaObservation {
  return {
    account: target.account,
    ...(target.pool ? { pool: target.pool } : {}),
    window: null,
    used: null,
    left: null,
    resetsAt: null,
    resetText,
    observedAt,
    source: 'quota screen',
    seat: target.seat,
    margin: null,
    wall: true,
  };
}

/**
 * A pane's observations: the status row's figures and margins, and a wall when the screen says
 * the account is out — the classifier's own rate-limit screen first, then the owner's phrases.
 * `patterns` are the account's shipped quota patterns (plus any the caller resolved); a
 * claude-family row's labels are read by `labeledFigures` so its printed margin survives.
 */
export function statusQuota(cli: string, screen: string | null, target: SeatTarget, now: number, patterns: readonly QuotaPattern[]): QuotaObservation[] {
  if (screen === null) return [];
  const row = statusRow(cli, screen);
  const found: QuotaObservation[] = [];
  if (cli === 'vibe' && target.account === 'mistral' && row !== null) {
    const figure = /\busage\s+[\s\u2580-\u259f]*(\d{1,3}(?:\.\d+)?)%\s+·\s+ctx\b/.exec(row);
    const used = Number(figure?.[1]);
    if (used >= 0 && used <= 100) {
      found.push({ account: 'mistral', window: 'monthly', used, left: 100 - used, resetsAt: null, resetText: null,
        observedAt: now, source: 'status line', seat: target.seat, margin: null, wall: false });
    }
  }
  const labeled = cli === 'claude-code' ? labeledFigures(row, target, now) : [];
  for (const one of labeled) found.push(one);
  const seen = new Set(labeled.map((one) => one.window));
  for (const figure of figuresOf(patterns, row)) {
    if (figure.window !== 'session' && figure.window !== 'weekly') continue;
    if (seen.has(figure.window)) continue;
    found.push({
      account: figure.account,
      ...(target.pool ? { pool: target.pool } : {}),
      window: figure.window,
      used: figure.used,
      left: figure.left,
      resetsAt: figure.resets === null ? null : now + (durationMs(figure.resets) ?? 0),
      resetText: null,
      observedAt: now,
      source: 'status line',
      seat: target.seat,
      margin: null,
      wall: false,
    });
  }
  const kind = readScreen(cli, screen);
  const phrase = wallOf(screen);
  if (phrase.wall || kind.kind === 'rate limit') {
    // The classifier's reset carries its own preposition — `at 11:00`, `in 47h31m` — so it is
    // printed as it stands; the owner's wall phrases read a time and keep the `at` the earlier
    // writer used. The text follows "resets ", never a second preposition.
    // A profile wall keeps the reset it parsed. A limit sentence the profile did not claim
    // still prints one (`until 2026-11-08 16:33`); a null classification must not drop it.
    const classified = kind.kind === 'rate limit' && kind.reset !== null
      ? kind.reset.kind === 'at' ? `at ${kind.reset.value}` : `in ${kind.reset.value}`
      : null;
    const printed = phrase.reset === null ? null : `at ${phrase.reset.replace(/^at\s+/i, '')}`;
    const noClock = kind.kind === 'rate limit' && (kind.reason === 'monthly usage limit' || kind.reason === 'repeated HTTP 429');
    found.push(quotaWall(target, now, noClock ? null : classified ?? printed));
  }
  return found;
}

/** The session spend a configurable claude-family status row prints. The real 2.1.299 capture
 *  (test/usage-quota.test.ts:47, the row `status.test.ts` also pins) carries
 *  `S: $5.8 ⣿⣄⣀⣀⣀ 24%`; only the dollar figure is read, and only from the row the profile's
 *  own status patterns recognize. A row that prints no amount is no observation — the report
 *  shows the seat's spend `unknown`, never a zero. Only the claude-family row has a capture in
 *  this tree that prints money (`grep 'S: \$' test/` finds no other CLI's); the others give
 *  none. */
export function statusCost(cli: string, screen: string | null, target: SeatTarget, now: number): CostObservation | null {
  if (cli !== 'claude-code' || screen === null) return null;
  const row = statusRow(cli, screen);
  if (row === null) return null;
  const match = /(?:^|\s)S:\s*\$([0-9]+(?:\.[0-9]+)?)(?=\s|$)/.exec(row);
  if (match === null) return null;
  return {
    seat: target.seat,
    account: target.account,
    amount: Number(match[1]),
    currency: 'USD',
    observedAt: now,
    source: 'status line',
  };
}

let usageExec: UsageExec = runUsageCommand;

/** Swaps the CLI usage call the observer makes; null restores the real one. */
export function setUsageExec(exec: UsageExec | null): void {
  usageExec = exec ?? runUsageCommand;
}

/** The real observer for the shipped command: the shipped pane read and the real usage call. The
 *  session filter is the command's own (`realSources.sessions`, memoized over one run); omitted,
 *  no team is skipped, which is what a caller that holds its machine as a fixture expects. */
export function realQuotaObservations(
  machine: MachineUsage,
  view: UsageView,
  now: number,
  sessions?: (name: string) => boolean | null,
): Promise<QuotaLive> {
  return observeQuota(machine, view, { now, usage: (cli) => usageExec(cli), ...(sessions === undefined ? {} : { session: sessions }) });
}
