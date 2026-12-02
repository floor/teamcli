// Whether a usage wall still holds, once its own reset time is past. A pane keeps drawing the
// refusal until its next turn, so the screen alone holds a seat long after its quota came back.
//
// - `holds`: the reset is ahead, unnamed, or cannot be placed in time.
// - `unproven`: the reset is past. Nothing has proven the quota is back, so the word is never a
//   clean one: sends are allowed, and one typed wake may run.
// - `raised`: that one wake ran and the same wall is still on the screen. It holds again.
//
// Zai prints local time in UTC+8 when it leaves the zone out. Other unknown zones are read late
// (UTC-12 for dated clocks). A clock with no date is counted from when this wall was first read;
// a time nothing places never passes.
//
// The wall itself is the ledger's (src/watch/blocking-notice.ts): this module reads when it was
// first told there, and keeps only the one wake, in a dot-named record beside the seat's mail.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdirSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { seatMailDirIn } from '../queue/mail-tree.ts';
import { readState } from '../state.ts';
import { readBlockingLedger, type BlockingEntry } from '../watch/blocking-notice.ts';
import { boxUnderError, readScreen, type Reset, type Screen } from '../watch/screen.ts';
import { tokenMarkSeen } from './token-fallback.ts';
import { wakeRefusalOf, type WakeRefusal } from './wake-refusal.ts';

export type LimitState = 'none' | 'holds' | 'unproven' | 'raised';

/** What a reader knows about the seat beside its screen. */
export type LimitContext = {
  now: number;
  accountHold?: { since: number; reset: Reset | null };
  /** The vendor that supplies this seat's quota. */
  vendor?: string;
  /** When the wall naming this reset (its printed text) was first read, or null. */
  seenAt?: (reset: string) => number | null;
  /** The one wake typed past a reset, when one ran. */
  woken?: LimitWake | null;
  /** The seat's launch, as one word: a relaunched seat's wake is its own. */
  launch?: string;
  refusal?: () => BlockingEntry['refusal'];
};

/** `wall`: the wall's episode and the launch it was read on (`wallOf`). */
export type LimitWake = { wall: string; at: number };
export type LimitOverride = Reset | { refusal: WakeRefusal };

/** How long after its wake an unchanged wall counts as a new refusal. */
export const LIMIT_WAKE_GRACE_MS = 2 * 60 * 1000;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** The zone furthest behind UTC: a time with no zone is read there, the latest it can be. */
const LATEST_ZONE_MS = 12 * HOUR;
const ZAI_ZONE_MINUTES = 8 * 60;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The reset's printed text, with the preposition its sentence uses. */
export function resetKey(reset: Reset): string {
  return `${reset.kind} ${reset.value}`;
}

/** The one wall a wake is spent on: the reset's printed text, the episode it belongs to, and the
 *  seat's launch. A dated reset is its own episode. A clock with no date, or a span, is printed
 *  the same by the next wall, so it carries the instant this one was first read. */
export function wallOf(reset: Reset, context: LimitContext): string {
  const seen = resetInstant(reset, null, context.vendor) === null ? context.seenAt?.(reset.value) ?? null : null;
  return JSON.stringify([resetKey(reset), seen, context.launch ?? null]);
}

/** Minutes ahead of UTC from an explicit zone or the vendor's known default. */
function zoneMinutes(text: string, vendor: string | undefined): number | null {
  if (text.trim() === '' && vendor === 'zai') return ZAI_ZONE_MINUTES;
  const zone = text.trim().replace(/^\((.*)\)$/, '$1').trim();
  if (/^(?:Z|UTC|GMT)$/i.test(zone)) return 0;
  const offset = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(zone);
  if (offset === null) return null;
  const minutes = Number(offset[2]) * 60 + Number(offset[3] ?? '0');
  if (minutes > 14 * 60) return null;
  return offset[1] === '-' ? -minutes : minutes;
}

function clockOf(hour: string, minute: string | undefined, second: string | undefined, half: string | undefined): { h: number; m: number; s: number } | null {
  let h = Number(hour);
  const m = Number(minute ?? '0');
  const s = Number(second ?? '0');
  if (half !== undefined) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (/^p/i.test(half) ? 12 : 0);
  }
  if (h > 23 || m > 59 || s > 59) return null;
  return { h, m, s };
}

const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*([ap]\.?m\.?)?`;
const ISO = new RegExp(String.raw`^(\d{4})-(\d{2})-(\d{2})[ T]+${CLOCK}\s*(.*)$`, 'i');
const WORDED = new RegExp(String.raw`^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(?:at\s+)?${CLOCK}\s*(.*)$`, 'i');
const BARE = new RegExp(String.raw`^${CLOCK}\s*(.*)$`, 'i');
const SPAN = /^(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?$/i;

function dated(year: number, month: number, day: number, clock: { h: number; m: number; s: number } | null, minutes: number | null): number | null {
  if (clock === null || month < 0 || month > 11 || day < 1 || day > 31) return null;
  const utc = Date.UTC(year, month, day, clock.h, clock.m, clock.s);
  if (new Date(utc).getUTCDate() !== day) return null;
  return minutes === null ? utc + LATEST_ZONE_MS : utc - minutes * 60_000;
}

/** The instant a printed reset names, read late when its zone is unknown. */
export function resetInstant(reset: Reset, seenAt: number | null, vendor?: string): number | null {
  const value = reset.value.trim();
  if (reset.kind === 'in') {
    const span = SPAN.exec(value);
    if (span === null || seenAt === null || value === '') return null;
    const [days, hours, minutes, seconds] = span.slice(1).map((part) => Number(part ?? '0')) as [number, number, number, number];
    return seenAt + days * DAY + hours * HOUR + minutes * 60_000 + seconds * 1000;
  }
  const iso = ISO.exec(value);
  if (iso !== null) {
    const clock = clockOf(iso[4]!, iso[5], iso[6], iso[7]);
    return dated(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), clock, zoneMinutes(iso[8] ?? '', vendor));
  }
  const worded = WORDED.exec(value);
  if (worded !== null) {
    const month = MONTHS.indexOf((worded[1] ?? '').slice(0, 3).toLowerCase());
    const clock = clockOf(worded[4]!, worded[5], worded[6], worded[7]);
    return dated(Number(worded[3]), month, Number(worded[2]), clock, zoneMinutes(worded[8] ?? '', vendor));
  }
  const bare = BARE.exec(value);
  if (bare === null || seenAt === null || (bare[2] === undefined && bare[4] === undefined)) return null;
  const clock = clockOf(bare[1]!, bare[2], bare[3], bare[4]);
  if (clock === null) return null;
  const minutes = zoneMinutes(bare[5] ?? '', vendor);
  // With an unknown zone, the next such clock is at most a day after the wall was first read.
  if (minutes === null) return seenAt + DAY;
  const midnight = Math.floor((seenAt + minutes * 60_000) / DAY) * DAY - minutes * 60_000;
  const today = midnight + clock.h * HOUR + clock.m * 60_000 + clock.s * 1000;
  return today > seenAt ? today : today + DAY;
}

/** Whether the wall a screen shows still holds. A wall drawn over no readable input box (a menu,
 *  a dialog) is never past: nothing could be typed there. With no context it always holds. */
export function limitStateOf(cli: string, text: string | null | undefined, screen: Screen, context: LimitContext | undefined): LimitState {
  if (screen.kind !== 'rate limit') return 'none';
  if (context === undefined || screen.reset === null || typeof text !== 'string') return 'holds';
  const at = resetInstant(screen.reset, context.seenAt?.(screen.reset.value) ?? null, context.vendor);
  if (at === null || context.now < at) return 'holds';
  if (boxUnderError(cli, text) === 'unknown') return 'holds';
  const woken = context.woken ?? null;
  return woken !== null && woken.wall === wallOf(screen.reset, context) && context.now - woken.at >= LIMIT_WAKE_GRACE_MS ? 'raised' : 'unproven';
}

/** Whether a pane's text shows a wall past its own reset, unproven. */
export function pastLimitOf(cli: string, text: string | null | undefined, context: LimitContext): boolean {
  if (typeof text !== 'string' || text === '') return false;
  return limitStateOf(cli, text, readScreen(cli, text), context) === 'unproven';
}

/** A pane's text with the transcript above its input box blanked, when all that stands in the way
 *  of its box is a wall naming exactly this reset; the text itself otherwise. The one wake past a
 *  reset reads its pane through this, so the old refusal does not hold it, and a new one (another
 *  reset, a dialog, a running turn) does. */
export function pastWall(cli: string, text: string, reset: LimitOverride): string {
  const screen = readScreen(cli, text);
  const refusal = 'refusal' in reset ? wakeRefusalOf(screen) : null;
  if ('refusal' in reset) {
    if (refusal?.key !== reset.refusal.key || refusal.reset?.value !== reset.refusal.reset?.value
      || refusal.reset?.kind !== reset.refusal.reset?.kind) return text;
  } else if (screen.kind !== 'rate limit' || screen.reset === null || resetKey(screen.reset) !== resetKey(reset)) return text;
  const box = boxUnderError(cli, text);
  if (box === 'unknown') return text;
  const rows = text.split('\n');
  // From the top down, one row at a time: the first text that reads as the box alone keeps every
  // row of the box.
  for (let at = 0; at < rows.length; at += 1) {
    rows[at] = '';
    const kind = readScreen(cli, rows.join('\n')).kind;
    if (kind === box) return rows.join('\n');
    if (kind !== screen.kind) return text;
  }
  return text;
}

/** The dot-named record of the one wake typed past a reset: never read as a message. */
export function limitWakePath(mailDir: string): string {
  return join(mailDir, '.limit-wake.json');
}

export function readLimitWake(mailDir: string): LimitWake | null {
  try {
    const parsed = JSON.parse(readFileSync(limitWakePath(mailDir), 'utf8')) as { wall?: unknown; at?: unknown };
    return typeof parsed.wall === 'string' && typeof parsed.at === 'number' && Number.isFinite(parsed.at)
      ? { wall: parsed.wall, at: parsed.at }
      : null;
  } catch {
    return null;
  }
}

/** Records the one wake for this wall (`wallOf`), before its first key. False when it already ran, or when
 *  the record cannot be written: no wake is typed then. */
export function claimLimitWake(mailDir: string, wall: string, now: number, renewAfter?: number): boolean {
  const held = readLimitWake(mailDir);
  if (held?.wall === wall && (renewAfter === undefined || now - held.at < renewAfter)) return false;
  const path = limitWakePath(mailDir);
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    mkdirSync(mailDir, { recursive: true });
    writeFileSync(next, `${JSON.stringify({ wall, at: now })}\n`, { mode: 0o600 });
    renameSync(next, path);
    return true;
  } catch {
    return false;
  }
}

/** Gives the wake back when no key of it reached the pane. */
export function releaseLimitWake(mailDir: string): void {
  const path = limitWakePath(mailDir);
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, '{}\n', { mode: 0o600 });
    renameSync(next, path);
  } catch {
    // The wake stays spent: the wall holds rather than a second one being typed.
  }
}

/** The seat's recorded launch as one word, or the empty word for none or an unreadable record. */
export function limitLaunchOf(dir: string, session: string, seat: string): string {
  try {
    const held = readState(dir).sessions[session]?.seats[seat];
    return held === undefined ? '' : JSON.stringify([held.pane ?? null, held.launched ?? null, held.pane_shell ?? null, held.pane_shell_start ?? null]);
  } catch {
    return '';
  }
}

/** One seat's context: when its wall was first read, by the ledger (a profile's wall) or the
 *  out-of-tokens mark (any other), and the one wake already typed past it. */
export function limitContextOf(dir: string, session: string, seat: string, now: number, vendor?: string): LimitContext {
  return {
    now,
    ...(vendor === undefined ? {} : { vendor }),
    seenAt: (reset) => {
      const entry = readBlockingLedger(dir).sessions[session]?.[seat];
      if (entry !== undefined && entry.condition.includes(reset)) return entry.wallSince ?? entry.since;
      const mark = tokenMarkSeen(dir, seat);
      return mark !== null && mark.reset === reset ? mark.since : null;
    },
    woken: readLimitWake(seatMailDirIn(dir, session, seat)),
    launch: limitLaunchOf(dir, session, seat),
    refusal: () => heldWakeRefusal(dir, session, seat),
  };
}

/** A wake hold follows a launch, so a restart or swap lets the new listener try. */
export function heldWakeRefusal(dir: string, session: string, seat: string): BlockingEntry['refusal'] {
  const refusal = readBlockingLedger(dir).sessions[session]?.[seat]?.refusal;
  return refusal !== undefined && Number.isFinite(refusal.since)
    && refusal.launch === limitLaunchOf(dir, session, seat) ? refusal : undefined;
}

/** The watch is the only sender of an automatic probe while channel delivery is held. */
export function refusalProbeOf(
  refusal: NonNullable<BlockingEntry['refusal']>, context: LimitContext, screen?: Screen,
): { override: LimitOverride; wall: string; renewAfter?: number } | null {
  const reading = screen === undefined ? refusal : wakeRefusalOf(screen);
  if (reading?.key !== refusal.key || reading.reset?.value !== refusal.reset?.value || reading.reset?.kind !== refusal.reset?.kind) return null;
  const known = reading.reset === null ? null : resetInstant(reading.reset, refusal.since, context.vendor);
  // An older seat ledger can predate the machine hold. Kimi's billing-cycle message provides
  // no clock authorizing a probe. Neither a day passing nor a new launch establishes a reset.
  if (reading.quota && reading.key === 'monthly usage limit' && known === null) return null;
  const wall = JSON.stringify(['wake refusal', refusal.launch, refusal.since, refusal.key]);
  const spent = context.woken?.wall === wall ? context.woken.at : undefined;
  const due = spent === undefined && refusal.relaunched === true ? refusal.since
    : known !== null ? (spent === undefined ? known : Infinity)
      : (spent ?? refusal.since) + DAY;
  if (context.now < due) return null;
  return { override: { refusal: reading }, wall, ...(known === null ? { renewAfter: DAY } : {}) };
}
