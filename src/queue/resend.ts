// The one re-send scheduler of the at-least-once contract (rfc-event-comms E7b, R3.4).
//
// Every stamped record that is not settled (its recipient's ack, a reply, or a lead's or the
// owner's clearance; `stampedSettled`) is offered again through the seat's current adapter once
// its backoff has passed: 60 s, doubling, capped at 30 minutes, for two automatic reoffers
// (`resendDue`, src/queue/handover.ts). The schedule is read from the delivery history and
// the offer ledger beside it, never from a per-leg ladder, so every leg type is covered the same
// way: a native queue, a typed wake, a socket frame and a channel push each take the next
// numbered copy when they carry the body, and a drop-only seat's copy is its next inbox read.
//
// The scheduler runs in two hosts. The watch's unread pass offers through the seat's resolved
// delivery walk, whatever adapter it names; the seat's own channel server offers by its push,
// because only it can write to its session. Which host owns a seat is one rule both ask
// (`channelOwnsSeat`): the seat's resolved walk takes the channel, and the live listener is a
// channel server of this level, which runs this scheduler. A candidate list is only a hint: the
// due decision and the attempt reservation are one critical section under the seat lock
// (`reserveDue`): the history and the attempts are read again there, the attempt k = 1 + attempts
// is created exclusively and durably, and the lock is let go before the offer is dispatched. So a
// stale decision, in either host, reserves nothing. A dark root has no stamped folder, so neither
// host finds anything to offer there.
import type { KeyObject } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { acquireSeatLock } from '../launch/seat-lock.ts';
import { readStateShared } from '../state.ts';
import { join } from 'node:path';
import { stampedListing } from './mail-tree.ts';
import { ACTOR_LEVEL } from './floor.ts';
import { attemptTimes, backoffMs, copyHistory, copyLegs, firstChannelOffer, firstRetiredRoundAborted, MAX_RESEND_ATTEMPTS, newestOffer, noteAttemptOutcome, reserveAttempt, resendDue } from './handover.ts';
import { floorState } from './floor.ts';
import { inboxLive } from '../mcp/inbox.ts';
import { channelAborted, channelPushed } from '../mcp/channel.ts';
import { listenerKeyOf, offerAcks } from '../comms/offer.ts';
import { channelWithdrawal } from './channel-liveness.ts';
import { isRecordSidecarName, recordStampAt, stampedSettled, type StatusContext } from '../send/record.ts';

/** At most this many records are offered to one seat in one pass; the rest stay due. */
export const RESEND_PER_PASS = 3;

const RECORD_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One seat as the scheduler reads it: its legacy seat folder (the stamped one is found from it),
 *  the context its settlement is read under (`to` and `session` name the seat), the message key,
 *  and the team's `.agents` folder, where the seat lock lives. */
export type ResendSeat = {
  dropDir: string;
  context: StatusContext;
  key: KeyObject;
  agentsDir: string;
  /** The Claude adapter (§2.3), for a claude-code seat on an active root: whether the seat is
   *  unproven now. A record whose newest offer went by the channel is then due at once. */
  unproven?: () => boolean;
  /** Only these records are offered (the Claude adapter: a proven seat's overdue records). */
  only?: ReadonlySet<string>;
  /** Only records this answers true for are candidates; their clock is the ordinary one
   *  (`resendDue`). The channel server on an active root re-offers given-up channel offers, and
   *  its own pushes once they are overdue (`channelOfferOverdue`). */
  admit?: (folder: string, id: string, nowMs: number, arrived: number) => boolean;
};

/** How long a channel offer may stay unsettled before the seat is unproven (§2.3). */
export const CHANNEL_OVERDUE_MS = 90_000;

/** Why a claude-code seat's channel is not proven, or null when it is (the doctor's words). */
export type ChannelUnproven = 'no listener' | 'not started from its launch line' | 'channel withdrawn' | 'unproven since launch' | 'overdue offer';

/** Whether the seat's record says the process in its pane carries no development-channel flag
 *  (`channel_launch: false`): a launch that fell back without it, or a pane the terminal host
 *  resumed after a restart and team re-tied (the restart rebind and the restore adoption write
 *  it), since such a resume runs the CLI without the launch line's flags. Its listener may still
 *  declare the channel, yet nothing it pushes reaches the conversation. Unreadable: false. */
export function channelFlagDropped(root: string, session: string, seat: string): boolean {
  try {
    return readStateShared(join(root, '.agents')).sessions[session]?.seats[seat]?.channel_launch === false;
  } catch {
    return false;
  }
}

/**
 * The Claude adapter's one fact, read live at each decision (§2.1): a live inbox listener of this
 * level for the seat declares the channel, the seat's record does not say its process runs without
 * the channel flag (`channelFlagDropped`), its channel has not been withdrawn for going unanswered
 * on an idle seat (src/queue/channel-liveness.ts), that listener's token-ack log holds at least one
 * ack that carried a valid offer (src/comms/offer.ts), and no channel offer of this seat is overdue —
 * a record still unsettled 90 s after its newest offer started (the attempt's reservation, or the
 * record's arrival for the send's own first offer) with no proving ack from this listener for a
 * copy taken after that start. Every unknown reads as not proven.
 */
export function channelUnproven(input: { dropDir: string; root: string; session: string; seat: string; context: StatusContext; key: KeyObject; nowMs: number }): ChannelUnproven | null {
  const live = inboxLive(input.dropDir, input.root, input.session, input.seat);
  if (!live.live || live.listener.channel !== true || (live.listener.level ?? 0) < ACTOR_LEVEL) return 'no listener';
  if (channelFlagDropped(input.root, input.session, input.seat)) return 'not started from its launch line';
  const listenerKey = listenerKeyOf(live.listener);
  const acks = offerAcks(input.dropDir, listenerKey, { root: input.root, session: input.session, seat: input.seat, key: input.key });
  if (channelWithdrawal(input.dropDir, listenerKey, () => acks, input.nowMs) !== null) return 'channel withdrawn';
  if (acks.length === 0) return 'unproven since launch';
  const overdue = overdueChannelRecords(input);
  if (overdue === 'unreadable') return 'overdue offer';
  // A proving ack from this listener taken after an overdue offer's start: the channel works for
  // new traffic again. The overdue record itself stays owed a pointer (`overdueChannelRecords`).
  for (const start of overdue.values()) if (!acks.some((ack) => ack.atMs >= start)) return 'overdue offer';
  return null;
}

/**
 * The seat's stamped records whose first outstanding channel offer is overdue (§2.3): unsettled
 * 90 s after that offer started (the record's arrival, or the earliest channel attempt). A pointer
 * or a later push never moves the deadline, and a proving ack for another message never excuses
 * it. Exhausting the record's reoffers does not prove that the channel works; the reservation
 * gate applies the cap. Maps id to that start; `unreadable` for a stamped folder that cannot be
 * listed.
 */
export function overdueChannelRecords(input: { dropDir: string; context: StatusContext; key: KeyObject; nowMs: number; givenUp?: boolean; includes?: (id: string) => boolean }): Map<string, number> | 'unreadable' {
  const out = new Map<string, number>();
  const listing = stampedListing(input.dropDir);
  if (listing === 'unreadable') return 'unreadable';
  if (listing === null) return out;
  for (const name of listing.names) {
    if (name.startsWith('.') || isRecordSidecarName(name) || !RECORD_NAME.test(name) || input.includes?.(name) === false) continue;
    let arrived: number;
    try {
      const stat = lstatSync(join(listing.folder, name));
      if (!stat.isFile()) continue;
      arrived = stat.mtimeMs;
    } catch {
      continue;
    }
    if (recordStampAt(listing.folder, name) !== true) continue;
    const start = channelOfferStart(listing.folder, name, arrived);
    // With `givenUp`, a channel leg its sender gave up before any push is owed its pointer at once:
    // no offer is in flight. It never makes the channel itself unproven (`channelUnproven`).
    const abandoned = start !== 'unknown' && channelOfferGivenUp(listing.folder, name);
    // The health scan never counts it: no channel offer was in flight. The pointer set names it.
    if (abandoned && input.givenUp !== true) continue;
    const givenUp = abandoned;
    // An unreadable history authorizes nothing: the record is not listed as overdue.
    if (!givenUp && (start === null || start === 'unknown' || input.nowMs - start < CHANNEL_OVERDUE_MS)) continue;
    if (stampedSettled(listing.folder, name, input.context, input.key)) continue;
    out.set(name, givenUp ? (start ?? arrived) : start as number);
  }
  return out;
}

/** Whether the send's own channel leg gave this record up before the channel ever pushed it: the
 *  sender's abort stands, no server push marker does, and no copy went by the channel. Pointer and
 *  read copies do not change it: the state holds for the record's life. No channel offer was ever
 *  in flight, so it is never a failure of the channel (`channelUnproven` skips it), and a proven
 *  seat owes it a pointer at once, then on the pointer backoff. An unreadable history is not this. */
export function channelOfferGivenUp(folder: string, id: string): boolean {
  if (!channelAborted(folder, id) || channelPushed(folder, id)) return false;
  const legs = copyLegs(folder, id);
  return legs !== 'unknown' && !legs.includes('channel');
}

/** Whether this record's channel offering began as a given-up offer: its sender's abort stands
 *  with no server push (`channelOfferGivenUp`), or such an abort was retired into its delivery
 *  history by an earlier channel re-offer (`c<time>.<id>.channel-abort`, with no retired push
 *  marker of the server's own beside it at that time). The channel server on an active root keeps
 *  re-offering such a record on the channel, numbered and on the ordinary backoff, until it
 *  settles: a given-up offer never holds the channel for good. */
export function channelOfferStartedGivenUp(folder: string, id: string): boolean {
  if (channelOfferGivenUp(folder, id)) return true;
  return firstRetiredRoundAborted(folder, id);
}

/** The start of the record's first channel offer, for its deadline (§2.3). A record whose
 *  channel offering began as a given-up offer had no offer in flight at its arrival: its start is
 *  the channel server's first real re-offer (its first channel attempt), and null until that
 *  attempt exists, so it stays out of the health scan until then and is proven for the full
 *  deadline after it. Every other record keeps `firstChannelOffer`. */
function channelOfferStart(folder: string, id: string, arrived: number): number | null | 'unknown' {
  const start = firstChannelOffer(folder, id, arrived);
  if (start === 'unknown' || !channelOfferStartedGivenUp(folder, id)) return start;
  const attempts = attemptTimes(folder, id);
  if (attempts === 'unknown') return 'unknown';
  const channel = attempts.filter((one) => one.channel).map((one) => one.atMs);
  return channel.length === 0 ? null : Math.min(...channel);
}

/**
 * Whether this record's channel offer has gone unacknowledged past its deadline: the bound after
 * which a push no longer counts as being in flight. The channel server then offers it again on
 * the ordinary capped backoff, because the typed pointer that follows can only land on an empty
 * idle prompt, and a pane that never shows one (a long turn, a draft in the box) must not leave
 * the message with no retry at all. An unreadable history authorizes nothing.
 */
export function channelOfferOverdue(folder: string, id: string, nowMs: number, arrived: number): boolean {
  const start = channelOfferStart(folder, id, arrived);
  return typeof start === 'number' && nowMs - start >= CHANNEL_OVERDUE_MS;
}

/** The seat's stamped records that are unsettled and due now, oldest arrival first. */
export function resendCandidates(seat: ResendSeat, nowMs: number): string[] {
  const listing = stampedListing(seat.dropDir);
  if (listing === null || listing === 'unreadable') return [];
  const due: { id: string; arrived: number }[] = [];
  for (const name of listing.names) {
    if (name.startsWith('.') || isRecordSidecarName(name) || !RECORD_NAME.test(name)) continue;
    let arrived: number;
    try {
      const stat = lstatSync(join(listing.folder, name));
      if (!stat.isFile()) continue;
      arrived = stat.mtimeMs;
    } catch {
      continue;
    }
    if (!dueNow(listing.folder, name, seat, nowMs, arrived)) continue;
    due.push({ id: name, arrived });
  }
  return due.sort((a, b) => a.arrived - b.arrived || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((one) => one.id);
}

/**
 * The one ownership rule (both hosts ask it): the seat's channel server owns its re-sends exactly
 * when the seat's resolved walk takes the channel (`walkTakesChannel`, the send walk's own answer)
 * and the seat's live inbox listener is a channel server at this level, which runs this scheduler.
 * A live listener of an older build, which cannot see the stamped folder, owns nothing: the watch
 * offers for that seat.
 */
export function channelOwnsSeat(input: {
  dropDir: string;
  root: string;
  session: string;
  seat: string;
  walkTakesChannel: boolean;
  /** The Claude adapter (§2.1): for a claude-code seat on an active root, ownership is
   *  `channelUnproven(...) === null`, read live; the walk's answer is not asked. */
  adapter?: { cli: string; webhook?: boolean; home: string; context: StatusContext; key: KeyObject; nowMs: number };
}): boolean {
  if (input.adapter !== undefined && claudeAdapterRoot(input.adapter.cli, input.root, input.adapter.home, input.adapter.webhook === true)) {
    return channelUnproven({ dropDir: input.dropDir, root: input.root, session: input.session, seat: input.seat, context: input.adapter.context, key: input.adapter.key, nowMs: input.adapter.nowMs }) === null;
  }
  if (!input.walkTakesChannel) return false;
  const live = inboxLive(input.dropDir, input.root, input.session, input.seat);
  return live.live && live.listener.channel === true && (live.listener.level ?? 0) >= ACTOR_LEVEL;
}

/** Whether the Claude adapter decides this seat's offers: a claude-code seat with a pane (a seat
 *  that declares a webhook row is a routine, reached by its webhook as before) on a root that is
 *  not dark (an unreadable floor reads as active, as the stamp does). */
export function claudeAdapterRoot(cli: string, root: string, home: string, webhook = false): boolean {
  if (cli !== 'claude-code' || webhook) return false;
  try {
    return floorState(root, home).kind !== 'dark';
  } catch {
    return true;
  }
}

function dueNow(folder: string, id: string, seat: ResendSeat, nowMs: number, arrived: number): boolean {
  if (seat.only !== undefined && !seat.only.has(id)) return false;
  if (seat.admit !== undefined && !seat.admit(folder, id, nowMs, arrived)) return false;
  if (recordStampAt(folder, id) !== true || stampedSettled(folder, id, seat.context, seat.key)) return false;
  // The Claude adapter's seats (the watch binds `unproven`, or the proven seat's `only` set) keep
  // the pointer clock alone (§2.3): an unreadable history declines the attempt before any other
  // history read; the first pointer since the first channel offer is due at once while the seat is
  // unproven, or at that offer's 90 s deadline once it is proven; each later one waits
  // `backoffMs(1 + pointers)` from the newest pointer attempt. A copy never moves this clock.
  if (seat.only !== undefined || seat.unproven !== undefined) {
    const start = channelOfferStart(folder, id, arrived);
    const attempts = attemptTimes(folder, id);
    if (start === 'unknown' || attempts === 'unknown' || attempts.length >= MAX_RESEND_ATTEMPTS) return false;
    // A channel offer its sender gave up before any push has no offer start to count from: every
    // pointer attempt is its own, the first due at once, each later one on the pointer backoff.
    const givenUp = seat.only !== undefined && channelOfferGivenUp(folder, id);
    const pointers = attempts.filter((one) => !one.channel && (givenUp || start === null || one.atMs >= start));
    if (pointers.length === 0) {
      if (seat.only !== undefined) {
        if (givenUp) return true;
        return start !== null && nowMs - start >= CHANNEL_OVERDUE_MS;
      }
      return seat.unproven !== undefined && seat.unproven();
    }
    const newest = Math.max(...pointers.map((one) => one.atMs));
    return nowMs - newest >= backoffMs(1 + pointers.length);
  }
  return resendDue(folder, id, nowMs, arrived);
}

/**
 * The due decision and the reservation, as one critical section under the seat lock: the record,
 * its settlement, its history and its attempts are read again under the lock, and only if it is
 * due now is attempt k = 1 + attempts created, exclusively and durably. The lock is let go before
 * the caller dispatches. Null when the lock is not taken, the record is no longer due (a stale
 * decision), or the reservation cannot be made: nothing is offered.
 */
export function reserveDue(seat: ResendSeat, id: string, nowMs: number, host: string): number | null {
  const listing = stampedListing(seat.dropDir);
  if (listing === null || listing === 'unreadable') return null;
  const lock = acquireSeatLock(seat.agentsDir, seat.context.session, seat.context.to);
  if (!('release' in lock)) return null;
  try {
    let arrived: number;
    try {
      const stat = lstatSync(join(listing.folder, id));
      if (!stat.isFile()) return null;
      arrived = stat.mtimeMs;
    } catch {
      return null;
    }
    if (!dueNow(listing.folder, id, seat, nowMs, arrived)) return null;
    return reserveAttempt(listing.folder, id, host, nowMs);
  } finally {
    lock.release();
  }
}

/** What the seat's adapter did with one offer: the leg that took it, or null when none did, or
 *  `TYPED_REQUESTED`: the walk stopped at its typed leg and asked the watch's typed wake, whose
 *  outcome is not known yet. Its attempt is then noted by the caller once the pointer was typed
 *  (`noteAttemptOutcome`), or withdrawn (`withdrawAttempt`) when it was not. */
export type ResendOffer = (id: string) => Promise<string | null>;

export const TYPED_REQUESTED = 'typed-requested';

/** One offer's outcome: its attempt, the copy number it carried (null when none) and its leg. */
export type ResendResult = { id: string; attempt: number; copy: number | null; via: string | null };

/**
 * One pass for one seat (`host` names it in the attempt record): each candidate (up to `limit`) is
 * decided and reserved under the seat lock (`reserveDue`), and only a reserved attempt is
 * dispatched, outside the lock; its outcome is noted after. One record's failure never stops the
 * pass: it stays due.
 */
export async function resendPass(seat: ResendSeat, nowMs: number, offer: ResendOffer, host: string, limit = RESEND_PER_PASS): Promise<ResendResult[]> {
  const listing = stampedListing(seat.dropDir);
  if (listing === null || listing === 'unreadable') return [];
  const started = Date.now();
  const results: ResendResult[] = [];
  for (const id of resendCandidates(seat, nowMs).slice(0, Math.max(0, limit))) {
    const at = nowMs + (Date.now() - started);
    const attempt = reserveDue(seat, id, at, host);
    if (attempt === null) continue;
    const before = copyHistory(listing.folder, id);
    let via: string | null = null;
    try {
      via = await offer(id);
    } catch {
      via = null;
    }
    const after = copyHistory(listing.folder, id);
    const copy = before !== 'unknown' && after !== 'unknown' && after.copies > before.copies ? after.copies : null;
    if (via !== TYPED_REQUESTED) noteAttemptOutcome(listing.folder, id, attempt, { copy, via });
    results.push({ id, attempt, copy, via });
  }
  return results;
}
