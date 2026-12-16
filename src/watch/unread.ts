import { verifiedWakeRead } from '../send/wake-read.ts';
import { noteWakeDelivery, owedSendWakeIds, wakeDeliveryMessage } from '../send/wake-delivery-notice.ts';
import { bindCodexSeatThread, codexEmptyEndpointCurrent, type CodexEmptyEndpoint } from '../launch/codex-thread-binding.ts';
import { readLoadedCodexThreads } from '../daemon/presence/codex-source.ts';
import { inspectRecordedCodexEndpoint } from '../daemon/presence/endpoint-record.ts';
import { CODEX_PREPROBE_TIMEOUT_MS } from '../send/push-adapters/codex-relay.ts';
import { clearUnrecognisedScreen, noteUnrecognisedScreen } from '../send/unrecognised-screen.ts';
import { isIdleByDesignSeat, skipsAllTypedWakes } from '../send/idle-by-design.ts';
import { recordStampAt } from '../send/record.ts';
// Waking an idle seat whose message is still unread, and telling the sender and the lead.
//
// A delivery is a deposit until the seat's signed read receipt follows: a trigger can leave the
// box with no sign the seat acted on it, and a drop can sit in a folder no watcher reads. The
// send's own window proves only what it saw while it waited; the watch is the reader that keeps
// looking. Its unread pass counts from `watch.unread_after` (N): a message still without a
// receipt N after it landed gets one wake — the seat's own drop read typed into its pane — and a
// message still unread at twice that window is reported to its sender's own mailbox and to the
// team's lead. The sender's record is per message; the lead gets one signed drop per pass,
// listing every message due in it (`team drops --read` serves it), never a keystroke into
// another seat's pane. The drop's id is fixed by the sorted set of messages it lists, so a repeat
// pass — even one whose markers were lost — finds the standing record instead of writing a
// second. The sender's own mailbox is the one its signed agent id resolves to through this
// home's agent and team registries — a teammate in another checkout is written in that team's
// root and session — and a sender those registries cannot pin to one team, seat and session is
// reported to the lead alone, with the missing metadata said. A signed client-origin record
// (`from_client`) is the one sender with no internal mailbox at all: it is reported to the
// receiving team's lead alone, and no resolution is attempted or said for it, because its
// external principal is complete as written rather than missing.
//
// The wake is the typed leg's own delivery, with the rules that leg already has: a human seat's
// pane is never typed into, a dialog or a box holding unsent text is not typed blind, the seat
// lock is taken, and a pane back at its shell is left alone. A message a held send's retry owns
// (a `.pending` marker) is not woken here: that pass types it, and a second trigger from this
// one would be one too many. Nothing here claims more than it saw: a typed wake is `sent
// (unconfirmed)` until a receipt verifies, and only a verified receipt is `delivered (read)`.
//
// A seat whose profile declares a typed wake (`typed_wake`) gets that same wake through the one
// module that types, `src/send/typed-wake.ts`, instead of the drop-file trigger: `watch_wake`
// turns the retry on or off per profile and per seat (on exactly where the typed wake is
// declared), and `watch_wake_tries` bounds it (three by default, at most ten). An attempt that is
// refused or cannot be confirmed gives its `.wake` reservation back — it never spends the
// message's one wake — and is counted in `<id>.wake-try` with its next due time: five seconds,
// doubling, capped at one minute. At the bound the retry stops and the report is what speaks. A
// profile whose terminal-host status is unreliable is not gated on that status for this leg,
// because the typed wake reads the composer itself twice and types only into an empty idle
// prompt. A box that already holds exactly the wake's line is submitted with Enter and not
// typed again, except a profile that submits by agent prompt: that leftover is not prompted
// and nothing is typed. Any other unsent text is left. `watch_wake: off` keeps the drop-file leg for
// that seat.
//
// The markers are reservations made before their effect, never reminders written after it:
// `<id>.wake` is linked into place exclusively before a line is typed, and `<id>.reported` before
// a mailbox record is written. A reservation already there belongs to an earlier attempt whose
// effect is unknown — a crash after Enter leaves no other trace — and is spent: it is never typed
// over and never reported over. A delivery the seam itself says took nothing (`held`,
// `not-submitted`) gives its reservation back so a later pass may still wake; one it could not
// reach (`unreachable`) gives nothing back, because an uncertain attempt is not repeated.
import { readTeamConfig } from '../file/team-config.ts';
import { typedWakeMaxFor } from '../send/readable-wake.ts';
import { ACTOR_LEVEL, floorState, socketSuppressed } from '../queue/floor.ts';

/** Whether the root's floor reads active now: positive, never unknown or fenced. */
function floorActive(root: string, home: string): boolean {
  try {
    return floorState(root, home).kind === 'active';
  } catch {
    return false;
  }
}
import { appendDeliverySync } from '../queue/append.ts';
import { queueLog } from '../queue/log.ts';
import { createHash, randomBytes, type KeyObject } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, readdirSync, realpathSync, readFileSync } from 'node:fs';
import { mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { dirname, join } from 'node:path';
import { appendEvent } from '../bus/log.ts';
import type { PermittedEventLegs } from '../commands/send.ts';
import { legacyReceiptMatches, receiptFile } from '../commands/messages.ts';
import { nudgeBus } from '../bus/server.ts';
import { LIVE_ROUTE_NOTICE_PREFIX, OWNER_ALARM_PREFIX, OWNER_MAILBOX, OWNER_RECORD_FROM, writeRuntimeMailboxRecord } from '../bus/owner.ts';
import { readEntityOrchestrator } from '../bus/seats.ts';
import { postArrivalWebhook } from '../bus/webhook.ts';
import { strayWebhookOf } from '../send/webhook.ts';
import type { Seat, SeatWebhook } from '../file/types.ts';
import { boxHoldsText } from '../launch/deliver.ts';
import { acquireSeatLock } from '../launch/seat-lock.ts';
import { claimBindingIn, currentClaimIn, inboxLive, listUnread, receiptHeld } from '../mcp/inbox.ts';
import { channelLaunchEnabled, channelPushPath } from '../mcp/channel.ts';
import { herdrUnreliable, profileFor } from '../profiles/profile.ts';
import { AGENT_ID_PATTERN, getAgent } from '../registry/agents.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';
import { isBareShellPane } from '../send/daemon.ts';
import { IMPORTED_ALARM_RULE, RUNTIME_FROM, RUNTIME_RULE as LEAD_REPORT_RULE, writeRuntimeNotice } from '../send/endpoint-notice.ts';
import { isSystemNotice } from '../send/system-notice.ts';
import { captureDraft, deliverTrigger, draftNote, TRIGGER_TAKEN_NOTE, type DeliverHost } from '../send/deliver.ts';
import { appendHistory, readHistory, type HistoryEntry } from '../send/history.ts';
import { lastResortStep } from '../send/steps.ts';
import { dropMessage, readTriggerLine, socketWakeHint } from '../send/native.ts';
import { logLine } from '../log.ts';
import { clearLeftoverWake, deliverLeadTypedWake, isOwnWakeLine, pointerLine, type TypedWakeHost } from '../send/typed-wake.ts';
import { isMainOrchestrator, LAST_RESORT_NOTE, lastResortRefusal, MAIN_PANE_CAP_REFUSAL, MAIN_PANE_CAP_WORDS, noteCapHeld, pushTriedAtOf, SEAT_BLOCKED_RULE, SEAT_STATUS_RULE, spendLastResort, STUCK_CHILD_RULE } from '../send/main-pane-fallback.ts';
import { EVENT_THRESHOLDS } from '../policy/events.ts';
import { DEFAULT_WATCH_WAKE_TRIES } from '../profiles/profile.ts';
import {
  clearWakeHold,
  markWake as mark,
  readWakeHold,
  readWakeResult,
  recordWakeHold,
  releaseWake as release,
  reserveWake as reserve,
  wakeMarkAt,
  wakePath,
  wakeResultPath,
  type WakeMark,
} from '../send/wake-marker.ts';
import { markPending, pendingDropPath } from '../send/pending.ts';
import { isRead, isReadOrCleared, readRecord, recordFile, signRecord, verifiedRecordAt, verifyRecord, type RecordPayload, type StatusContext } from '../send/record.ts';
import { markTaken } from '../send/taken.ts';
import { legClassOf, type WalkLeg } from '../send/walk-cascade.ts';
import { wakeTrigger, wakeWordsFor, type WakeWords } from '../send/wake.ts';
import { DELIVERY_LEGS } from '../settings/inherit.ts';
import { messageKeyState } from '../store/keys.ts';
import { MailPass, STUCK_MARKER } from './mail-pass.ts';
import { notePassScreen, passPaneProcesses, passPaneScreen, passPaneScreenAsync, passPaneStatus, type RetryScene } from './retry.ts';
import { deliverStreamAlarm } from './state-stream.ts';
import { attemptGate, incarnationOf, prepareAttemptAs, sentWakeLines, tokenText, type GateOutcome } from '../queue/wake-attempt.ts';
import { deactivate, floorPass } from '../queue/floor.ts';
import { clearStranded, noteReachedPointer, noteStrandedPointer, strandedSeats } from '../queue/stranded.ts';
import { channelFlagDropped, channelOfferGivenUp, channelOwnsSeat, channelUnproven, claudeAdapterRoot, overdueChannelRecords, resendPass, TYPED_REQUESTED } from '../queue/resend.ts';
import { noteChannelLossTold, observeChannel } from '../queue/channel-liveness.ts';
import { listenerKeyOf } from '../comms/offer.ts';
import { liveChannelCopy, noteAttemptOutcome, withdrawAttempt } from '../queue/handover.ts';
import { liveFloorActors } from '../queue/floor-actors.ts';
import { queuePlaceOf } from '../queue/append.ts';
import { readStateShared } from '../state.ts';
import { channelReconnectHint, noteMissingChannel } from '../send/channel-health.ts';
import { ownBoxText } from './own-box.ts';
import { ownPointerInBox } from '../send/own-pointer.ts';
import { claimLimitWake, heldWakeRefusal, limitContextOf, limitStateOf, pastWall, refusalProbeOf, releaseLimitWake, wallOf } from '../quota/limit-reset.ts';
import { accountQuotaHold, accountQuotaProbeDue, claimAccountQuotaProbe, quotaRefusalOf, quotaSeat, type AccountQuotaHold } from '../quota/account-hold.ts';
import { wakeRefusalOf } from '../quota/wake-refusal.ts';
import { endHold, firstHold, firstHoldOfPause, heldScreenKey, wakePauseOf, wakePauseWords, wakeScreenWords } from './wake-pause.ts';
import { grokWakePaneProof, grokWakePaneProofAsync, seatProcessVerdict, typedPaneProof, typedPaneProofAsync, type AsyncTypedPaneSources, type TypedPaneSources } from '../launch/identity.ts';
import { READ_LIMITS_DEFAULT_MS } from './read-limits.ts';
import { hasBackgroundWork, readScreen, screenData } from './screen.ts';
import { formatSeatBlocked, readSeatBlock } from './seat-block.ts';
import { seatDropDir, seatListingDirs, seatMailDirIn } from '../queue/mail-tree.ts';
import { backoffMs } from '../queue/handover.ts';
import { claimLineClear, settleLineClear, wakeHoldOf, wakeLimitOf, wakeLimitWords, wakeLinesPath, type WakeLimit } from './wake-limit.ts';
import { liveRecordPath, seatFolderOf } from '../send/drop-folder.ts';

/** The marker beside a message whose one wake line was typed (`src/send/wake-marker.ts` holds
 *  the reservations and the record; this module keeps the name its callers import). */
export { wakePath };

/** The marker beside a message whose sender and lead were told. */
export function reportedPath(dropDir: string, id: string): string {
  return join(dropDir, `${id}.reported`);
}

/** The ledger beside a message whose watch retry has attempted typed wakes. */
export function wakeTryPath(dropDir: string, id: string): string {
  return join(dropDir, `${id}.wake-try`);
}

/** The two windows one pass reads: the wake is due at N, the report at twice that. `seatWindow`
 *  is the per-seat reading of N when the caller resolved it (the team's declared word, else the
 *  seat class's default); absent, `unreadAfter` stands for every seat. */
export type UnreadWindow = {
  unreadAfter: number;
  seatWindow?: (seat: Seat) => number;
};

/** The window in force for one seat: the caller's per-seat reading, or the one window. */
function windowForSeat(window: UnreadWindow, seat: Seat): number {
  return window.seatWindow?.(seat) ?? window.unreadAfter;
}

/** The wake is typing, so `--no-nudge` leaves it out; the report is a mailbox record and runs
 *  either way. */
export type UnreadOptions = UnreadWindow & {
  noNudge?: boolean;
  /** No key at all goes into any pane this pass (`--no-nudge`, a team hold): the housekeeping
   *  that takes TeamCLI's own leftovers out is held too. `noNudge` alone (an unverified pace)
   *  holds the wakes, not the housekeeping. */
  keysHeld?: boolean;
  /** Seats this pass already rang with their message-display line: the ring and the unread wake
   *  now type the same line, so a seat rung this pass is not woken a second time. */
  rung?: ReadonlySet<string>;
  /** Whether the held-drop retry runs beside this pass (`retryHeldDrops`). A `.pending` marker
   *  is that retry's to act on, so this pass leaves it alone while the retry runs. A watch whose
   *  retry does not run — the daemon-hosted watch never runs it — leaves no one else to wake a
   *  message the marker holds, so here the marker does not stand in the way. Absent: true. */
  heldDropRetry?: boolean;
};

/** What the wake reservation says, when it can be read; null otherwise. */
function wakeMarkOf(dropDir: string, id: string): WakeMark | null {
  return wakeMarkAt(wakePath(dropDir, id));
}

/** What the watch's typed wake retry has done for one message: how many attempts, whether any
 *  put a key into the pane, and the earliest instant the next one is due. */
export type WakeTry = { tries: number; typed: boolean; next_at: string; route?: 'channel' | 'socket'; reason?: string };

/** The first retry waits this long after a failed attempt; each later one doubles. */
const WAKE_TRY_BASE_MS = 5_000;

/** The backoff never grows past this, so a seat that stays busy is still retried within the
 *  report window rather than drifting away from it. */
const WAKE_TRY_MAX_MS = 60_000;

/** The wait before the attempt after `tries` failed ones: 5s, 10s, 20s, 40s, then 60s. */
export function wakeBackoffMs(tries: number): number {
  return Math.min(WAKE_TRY_BASE_MS * 2 ** Math.max(0, tries - 1), WAKE_TRY_MAX_MS);
}

export { wakeLinesPath };

/** The record as written: the instants of the typed lines, the instant the cap last held a line
 *  back (`held`), when it did since the last typed line, and the mail the last line covered. */
function wakeLinesOf(dropDir: string): { at: number[]; held: number | null; covered: string[] | null } {
  try {
    const parsed = JSON.parse(readFileSync(wakeLinesPath(dropDir), 'utf8')) as { at?: unknown; held?: unknown; covered?: unknown };
    const at = Array.isArray(parsed.at) ? parsed.at.filter((one): one is number => typeof one === 'number' && Number.isFinite(one)) : [];
    const covered = Array.isArray(parsed.covered) ? parsed.covered.filter((one): one is string => typeof one === 'string') : null;
    return { at, held: typeof parsed.held === 'number' && Number.isFinite(parsed.held) ? parsed.held : null, covered };
  } catch {
    return { at: [], held: null, covered: null };
  }
}

function typedLinesOf(dropDir: string): number[] {
  return wakeLinesOf(dropDir).at;
}

/** How many lines the retry typed into this seat's pane in the hour before `nowMs`. */
function typedLinesWithinHour(dropDir: string, nowMs: number): number {
  return typedLinesOf(dropDir).filter((at) => at > nowMs - 60 * 60_000 && at <= nowMs).length;
}

/** Whether a message is new since the last typed line, which names all mail unread when typed.
 *  A record from before the line kept that list is read by time: mail later than its last line. */
function newSinceLastLine(dropDir: string): (message: { id: string; ts: string }) => boolean {
  const { at, covered } = wakeLinesOf(dropDir);
  if (covered !== null) {
    const seen = new Set(covered);
    return (message) => !seen.has(message.id);
  }
  const last = at.length === 0 ? null : Math.max(...at);
  return (message) => last === null || Date.parse(message.ts) > last;
}

/** Records one typed line and the mail it covered, or (`held`) a line the cap held back; only the
 *  last hour is kept, and a typed line ends the hold. Best effort: an unwritable record only
 *  loosens the cap, or leaves the hold unsaid, and never blocks a wake. */
function noteTypedLine(dropDir: string, nowMs: number, held = false, covered: readonly string[] = [], limit?: WakeLimit): void {
  const before = wakeLinesOf(dropDir);
  const kept = before.at.filter((at) => at > nowMs - 60 * 60_000 && at <= nowMs);
  const record = held
    ? { at: kept, held: nowMs, ...(limit === undefined ? {} : { limit: limit.value, from: limit.from }), ...(before.covered === null ? {} : { covered: before.covered }) }
    : { at: [...kept, nowMs], covered };
  try {
    writeFileSync(wakeLinesPath(dropDir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    // The cap reads what it can.
  }
}

/** The words the reports add when the hourly cap held this seat's wake line back within the last
 *  hour and no line was typed since; empty otherwise. The cap is a storm guard, never a silence. */
function capHeldWords(dropDir: string, nowMs: number): string {
  const hold = wakeHoldOf(dropDir, nowMs);
  return hold === null ? '' : `; ${hold.words} held a wake line back at ${new Date(hold.at).toISOString()}`;
}

/** The first slow retry, once the profile's fast bound is spent; each later one doubles. */
const WAKE_SLOW_BASE_MS = 5 * 60_000;

/** The slow retries never wait longer than this. */
const WAKE_SLOW_MAX_MS = 30 * 60_000;

/** A message older than this is not retried any more: the report and the seat's own turn-start
 *  read are what is left. */
export const WAKE_SLOW_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** The wait before the next attempt once `tries` attempts have failed under a fast bound of
 *  `fastTries`: the fast backoff inside the bound, then 5, 10, 20 and 30 minutes. Once an attempt
 *  put a key into the pane (`keyLanded`), which can cost the seat a turn, the wait is at least the
 *  re-send backoff (1, 2, 4, 8 minutes, capped at 30), whatever the wake limit says. */
export function wakeRetryDelayMs(tries: number, fastTries: number, keyLanded = false): number {
  const ladder = tries < fastTries
    ? wakeBackoffMs(tries)
    : Math.min(WAKE_SLOW_BASE_MS * 2 ** Math.max(0, tries - fastTries), WAKE_SLOW_MAX_MS);
  return keyLanded ? Math.max(ladder, backoffMs(tries)) : ladder;
}

/** The typed wake ledger, when it can be read; null when the message has had no typed wake
 *  attempt. The file is written whole and 0600, like every record beside a message. */
function wakeTryOf(dropDir: string, id: string): WakeTry | null {
  try {
    const parsed = JSON.parse(readFileSync(wakeTryPath(dropDir, id), 'utf8')) as { tries?: unknown; typed?: unknown; next_at?: unknown; reason?: unknown };
    if (typeof parsed.tries !== 'number' || !Number.isInteger(parsed.tries) || parsed.tries < 0) return null;
    return {
      tries: parsed.tries,
      typed: parsed.typed === true,
      next_at: typeof parsed.next_at === 'string' ? parsed.next_at : '',
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
    };
  } catch {
    return null;
  }
}

/** Writes the ledger whole, as a record update rather than a reservation: the attempt it
 *  records has already happened, and a failed write leaves the earlier count standing. */
function recordWakeTry(dropDir: string, id: string, record: WakeTry): void {
  try {
    dropMessage(dropDir, `${id}.wake-try`, `${JSON.stringify({ id, ...record })}\n`);
  } catch {
    // Best effort: the message keeps its remaining tries rather than silently giving up.
  }
}

/** Whether a record is under the at-least-once contract (E7b). Such a record is never on this
 *  file's ladders: the one re-send scheduler offers it (src/queue/resend.ts). An unreadable stamp
 *  is not proven stamped and keeps the ladders it had. */
function stampedRecord(dropDir: string, id: string, mail?: MailPass): boolean {
  return (mail === undefined ? recordStampAt(dropDir, id) : mail.stampAt(dropDir, id)) === true;
}

/** The most messages one pass re-offers to one seat on its event legs. */
const EVENT_REOFFER_PER_PASS = 5;

/** Whether a message is due on the event ladder: past its unread window, younger than the slow
 *  ladder's last day, not held by the held-drop retry, and past the next attempt its ledger set. */
function eventLadderDue(dropDir: string, message: { id: string; ts: string }, nowMs: number, unreadAfter: number, pendingOwned = true): boolean {
  const age = nowMs - Date.parse(message.ts);
  if (!(age >= unreadAfter * 1000) || !(age < WAKE_SLOW_MAX_AGE_MS)) return false;
  if (pendingOwned && existsSync(pendingDropPath(dropDir, message.id))) return false;
  const ledger = wakeTryOf(dropDir, message.id);
  if (ledger === null) return true;
  const next = Date.parse(ledger.next_at);
  return !(Number.isFinite(next) && nowMs < next);
}

/**
 * The event ladder for a Claude seat's unread message: the watch offers it again on the seat's
 * own event legs, in the cascade's order, and counts each attempt in the message's wake ledger
 * so the next one waits 5, 10, 20, then 30 minutes, for up to seven days.
 *
 * 1. The channel push, when the seat's inbox server is live with its channel declared and has
 *    not pushed this message yet: the channel marker goes down, and the server (with the held-drop
 *    retry's one socket redelivery behind it) carries it. A message the server already pushed is
 *    not pushed a second time through its single-writer marker.
 * 2. The socket: the stored signed record, dialed under the same gate a send's socket leg reads
 *    (`redeliverChannelOnSocket`).
 *
 * Neither leg types into the pane. A taken offer writes an `awaiting receipt` history line; the
 * seat's own signed receipt is still the one proof of a read. Returns whether any message was
 * offered, so the caller types nothing more for the seat this pass.
 */
async function noteSceneWake(scene: RetryScene, seat: string, message: { id: string; ts?: string }, delivered: boolean, reason: string): Promise<void> {
  if (scene.home === undefined) return;
  await noteWakeDelivery({ home: scene.home, root: scene.root, session: scene.session, seat, id: message.id, at: scene.now,
    delivered, reason, since: message.ts, attempt: `${scene.now.toISOString()}:${message.id}` },
    { log: line => scene.say(line, false), ...scene.wakeNotice });
}

async function reofferOnEventLegs(
  scene: RetryScene,
  seat: Seat,
  dropDir: string,
  candidates: readonly { id: string; ts: string }[],
  nowMs: number,
  unreadAfter: number,
  home: string,
  pendingOwned = true,
): Promise<boolean> {
  // The routes are the ones the seat's own resolved order permits, exclusions included: a seat
  // whose order keeps the socket or the channel out (a drop-only word, a human) is never offered
  // on it here either. A watch that cannot ask offers nothing.
  const legs = scene.eventLegs?.(seat.name) ?? { channel: false, socket: false };
  if (!legs.channel && !legs.socket) return false;
  const key = messageKeyState(home);
  if (key.kind !== 'key') return false;
  const due = [...candidates]
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
    .filter((one) => !stampedRecord(dropDir, one.id) && eventLadderDue(dropDir, one, nowMs, unreadAfter, pendingOwned))
    .slice(0, EVENT_REOFFER_PER_PASS);
  const context: StatusContext = { to: seat.name, root: scene.root, session: scene.session, lead: scene.team.orchestrator };
  let offered = false;
  for (const message of due) {
    // The candidates are the pass's earlier reading, and an offer just made may have had the
    // seat read the rest: the signed read or replied receipt, or a lead's or the owner's signed
    // clearance, is looked for again, under the seat's current claim binding, immediately before
    // each offer (`isReadOrCleared`, the question the unread listing itself asks).
    if (isReadOrCleared(dropDir, message.id, context, key.key, claimBindingIn(scene.root, scene.session, seat.name, message.id))) continue;
    const payload = payloadOf(dropDir, message.id, home);
    if (payload === null) continue;
    const at = scene.now.toISOString();
    let route: 'channel' | 'socket' | null = null;
    let reason = '';
    const channelUnpushed = legs.channel && !existsSync(channelPushPath(dropDir, message.id)) && liveChannelCopy(dropDir, message.id) === null;
    const channelAlreadyPushed = legs.channel && !channelUnpushed;
    let socketFailed = false;
    if (channelUnpushed) {
      markPending(dropDir, { ts: at, from: payload.from, to: seat.name, body: payload.body, id: message.id, thread: payload.thread, leg: 'channel' });
      route = 'channel';
    } else if (legs.socket && scene.socketRedeliver !== undefined && !socketSuppressed(scene.root, home)) {
      const socket = await scene.socketRedeliver(dropDir, { id: message.id, from: payload.from, to: seat.name, body: payload.body, ts: at, tries: 0 });
      if (socket.ok) route = 'socket';
      else { reason = socket.reason; socketFailed = true; }
    } else {
      reason = legs.socket ? 'this watch carries no socket redelivery' : 'its channel already pushed it, and its order permits no socket';
    }
    const tries = (wakeTryOf(dropDir, message.id)?.tries ?? 0) + 1;
    const nextAt = new Date(nowMs + wakeRetryDelayMs(tries - 1, 0)).toISOString();
    // No route this time: the attempt is counted, so the ladder still spaces the next look, and
    // the pass goes on to whatever else it walks for the seat. The reason stays in the ledger.
    recordWakeTry(dropDir, message.id, route === null
      ? { tries, typed: false, next_at: nextAt, reason }
      : { tries, typed: false, next_at: nextAt, route });
    if (route === null) {
      if (!channelAlreadyPushed || socketFailed) await noteSceneWake(scene, seat.name, message, false, reason);
      continue;
    }
    if (route === 'socket') await noteSceneWake(scene, seat.name, message, true, 'the socket took the wake');
    offered = true;
    appendHistory(scene.team.project, scene.root, home, {
      ts: at,
      from: payload.from,
      to: seat.name,
      body: payload.body,
      id: message.id,
      thread: payload.thread,
      outcome: 'awaiting receipt',
      note: `watch re-offer ${String(tries)} on the ${route}`,
      via: route,
    });
    scene.say(`${seat.name}: a message from ${payload.from} was unread and was offered again on its ${route} (attempt ${String(tries)}); next at ${nextAt}`, false);
  }
  return offered;
}

/** What the watch's typed wake retry is for one seat, when it is on: the profile's attempt
 *  bound. Off when the CLI's profile declares no typed wake, or the profile or the seat's own
 *  word turns the retry off. */
function watchRetryOf(seat: Seat, allowOwedOnDemand = false): { tries: number } | null {
  if (allowOwedOnDemand ? skipsAllTypedWakes(seat) : isIdleByDesignSeat(seat)) return null;
  const profile = profileFor(seat.cli);
  if (profile === null || profile.typedWake === null) return null;
  return (seat.watchWake ?? profile.watchWake) ? { tries: profile.watchWakeTries } : null;
}

/** Whether a drop's explicit send-time typed wake was attempted and not delivered (or is already
 *  in retry): recorded via `.wake-delivery-notice.json` (`attempt: "send:<id>"` / `sendIds`),
 *  an existing `.wake-try` retry ledger, or a `.wake-result` sidecar beside the drop. */
function isOwedSendWake(dropDir: string, id: string, owedFromNotice: ReadonlySet<string>): boolean {
  if (owedFromNotice.has(id)) return true;
  if (wakeTryOf(dropDir, id) !== null) return true;
  for (const one of seatListingDirs(dropDir)) {
    if (readWakeResult(wakeResultPath(one, id), id) !== null) return true;
  }
  return false;
}

/** The message's signed payload, verified with the checkout's message key. A message that does
 *  not verify has no sender and no body this pass may audit, and a read would refuse it: nothing
 *  is woken or reported from it. */
function payloadOf(dropDir: string, id: string, home: string): RecordPayload | null {
  const key = messageKeyState(home);
  if (key.kind !== 'key') return null;
  const looked = readRecord(recordFile(dropDir, id), id);
  if (!looked.ok || looked.record === null) return null;
  if (!verifyRecord(looked.record, key.key)) return null;
  return looked.record.payload;
}

/** A fresh non-key read uses the pass allowance; a key proof has its own read-only budget. */
async function freshScreen(scene: RetryScene, pane: string): Promise<string | null> {
  if (scene.sources.screenAsync === undefined) return scene.sources.screen(pane, scene.session);
  const options = typeof scene.readOptions === 'function' ? scene.readOptions() : scene.readOptions ?? { timeoutMs: READ_LIMITS_DEFAULT_MS.timeout };
  return options === null ? null : scene.sources.screenAsync(pane, scene.session, options);
}

async function freshProcesses(scene: RetryScene, pane: string) {
  if (scene.sources.processesAsync === undefined) return scene.sources.processes?.(pane, scene.session) ?? null;
  const options = typeof scene.readOptions === 'function' ? scene.readOptions() : scene.readOptions ?? { timeoutMs: READ_LIMITS_DEFAULT_MS.timeout };
  return options === null ? null : scene.sources.processesAsync(pane, scene.session, options);
}

/** The watch's sources as the typed wake sees one pane. */
function leadWakeHost(scene: RetryScene, pane: string): TypedWakeHost {
  return {
    read: () => freshScreen(scene, pane),
    type: (_id, text) => scene.sources.typeText(pane, text, scene.session),
    enter: () => scene.sources.pressEnter(pane, scene.session),
    ...(scene.sources.sendKey
      ? { key: (_id: string, key: string) => scene.sources.sendKey!(pane, key, scene.session) }
      : {}),
    wait: (ms) => scene.sources.sleep(ms),
  };
}

/** The watch's sources as the delivery sees one pane. */
function hostOf(scene: RetryScene, seat: Seat, home: string): DeliverHost {
  const canWake = () => accountQuotaHold(home, quotaSeat(scene.root, scene.session, seat), scene.now.getTime()) === undefined;
  return {
    typeText: (id, text) => canWake() && scene.sources.typeText(id, text, scene.session),
    pressEnter: (id) => canWake() && scene.sources.pressEnter(id, scene.session),
    status: (id) => scene.sources.status(id, scene.session),
    wait: (ms) => scene.sources.sleep(ms),
    readAnsi: (id) => scene.sources.screen(id, scene.session),
    ...(scene.sources.sendKey
      ? { sendKey: (id: string, key: string) => canWake() && scene.sources.sendKey!(id, key, scene.session) }
      : {}),
  };
}

/**
 * Whether this message is the unread pass's to wake now. A message read has left the listing
 * already (`listUnread` omits a verified receipt); what remains is waited on:
 * - younger than the window: not yet;
 * - a `.pending` marker, while the held-drop retry runs beside this pass: that retry owns it,
 *   and a second trigger would be one too many (a watch that runs no such retry passes
 *   `pendingOwned` false, and the marker is then nobody's but this pass's);
 * - `.wake` or `.reported`: the one wake was sent, or the word has already gone out.
 *
 * A seat whose typed wake retry is on (`watch_wake`) also reads its ledger: an attempt inside
 * its backoff is not due yet. Past the profile's bound the fast retries end and the slow ones
 * begin: every five minutes, doubling to half an hour, for as long as the message stays unread
 * and younger than `WAKE_SLOW_MAX_AGE_MS`. The report at twice the window still speaks once; it
 * no longer ends the slow retries, so a seat that was busy through the fast ones and then sits
 * idle is woken (2026-11-14: messages to idle Grok and Antigravity seats sat unread for days).
 */
function dueForWake(
  dropDir: string,
  message: { id: string; ts: string },
  nowMs: number,
  unreadAfter: number,
  retryTries: number | null,
  pendingOwned = true,
  announcementOnly = false,
  owedWake = false,
): boolean {
  const age = nowMs - Date.parse(message.ts);
  if (!(age >= unreadAfter * 1000)) return false;
  if (pendingOwned && existsSync(pendingDropPath(dropDir, message.id))) return false;
  if (!announcementOnly && existsSync(wakePath(dropDir, message.id))) return false;
  // A held drop under a watch that runs no held-drop retry was kept from every wake by its
  // marker, while the report still went out at twice the window: its report is no word that a
  // wake was tried, so it does not stand in the way of the first one. The report marker still
  // keeps the report from going out twice, and a wake younger than the slow ladder's last day
  // is the only one it lets through. Similarly, a drop whose send-time wake failed (`owedWake`)
  // is still owed a wake while no `.wake` has been delivered.
  const neverWoken = !pendingOwned
    && age < WAKE_SLOW_MAX_AGE_MS
    && existsSync(pendingDropPath(dropDir, message.id));
  const reported = existsSync(reportedPath(dropDir, message.id)) && !neverWoken && !announcementOnly && !owedWake;
  if (retryTries === null) return !reported;
  const ledger = wakeTryOf(dropDir, message.id);
  // Before any typed attempt, a report already written is the word that stands.
  if (ledger === null) return !reported;
  if (ledger.tries >= retryTries && !(age < WAKE_SLOW_MAX_AGE_MS)) return false;
  const next = Date.parse(ledger.next_at);
  if (Number.isFinite(next) && nowMs < next) return false;
  return true;
}

/**
 * How long a word that the seat is busy (its presence, or the terminal host's status) may keep
 * the typed pointer from a stamped message nobody acknowledged. Such a word can stand for hours
 * after the turn it described, with the pane at an empty prompt. Past this bound the pane's own
 * screen decides: only a screen that reads as an empty idle prompt takes the pointer, through
 * the same guarded typed wake (two idle reads before any key), so a running turn or a draft in
 * the box still takes none. Five minutes keeps a normal turn free of keys and is the same span
 * after which a lead's parent is told of a missing receipt.
 */
export const UNACKED_BUSY_WORD_MS = 5 * 60_000;

/**
 * Whether a seat a busy word holds has a stamped message past that bound and a pane that reads as
 * an empty idle prompt. Read before any reservation, so a held seat whose screen is busy records
 * no attempt at all.
 */
async function unackedPastBusyWord(scene: RetryScene, seat: Seat, mail: MailPass, home: string, nowMs: number): Promise<boolean> {
  if (!claudeAdapterRoot(seat.cli, scene.root, home, seat.webhook !== undefined)) return false;
  const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
  const past = mail.unread(seat.name).some((one) => nowMs - Date.parse(one.ts) >= UNACKED_BUSY_WORD_MS && stampedRecord(dropDir, one.id, mail));
  if (!past) return false;
  const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
  const pane = agents.length === 1 ? agents[0]?.pane : undefined;
  if (pane === undefined || pane === scene.ownPane) return false;
  const screen = await passPaneScreenAsync(scene, pane);
  return screen !== null && readScreen(seat.cli, screen).kind === 'idle';
}

/**
 * The first history line each message id has: the sender's own walk. Every later line about the
 * message — a retry's typed fall-through, a receipt's promotion — follows it in the store, so
 * the first is the one that says which leg carried the send and which legs it passed. Read once
 * per pass, when a seat that could take the webhook leg is due, and when a wake must tell a
 * socket delivery from any other message.
 */
function sendLinesOf(scene: RetryScene, home: string): Map<string, HistoryEntry> {
  const lines = new Map<string, HistoryEntry>();
  const read = readHistory(scene.team.project, scene.root, home, { metadataOnly: true });
  if (!read.ok) return lines;
  for (const entry of read.entries) {
    if (!lines.has(entry.id)) lines.set(entry.id, entry);
  }
  return lines;
}

/** The history note of a re-send's typed pointer whose line was written and submitted. */
const POINTER_RESENT_NOTE = 'not acknowledged; re-sent on the typed (the pointer)';

/** The time of the newest typed wake history records as delivered, per message id: a typed wake
 *  line, or a re-send's pointer line. Read once per report, and only when a notice is due. */
function deliveredTypedWakesOf(scene: RetryScene, home: string): Map<string, string> {
  const woken = new Map<string, string>();
  const read = readHistory(scene.team.project, scene.root, home, {
    metadataOnly: true,
    lineIncludesAny: ['delivered (typed wake)', POINTER_RESENT_NOTE],
  });
  if (!read.ok) return woken;
  for (const entry of read.entries) {
    const typed = entry.outcome === 'delivered (typed wake)' || (entry.via === 'typed' && entry.note === POINTER_RESENT_NOTE);
    if (!typed) continue;
    const seen = woken.get(entry.id);
    if (seen === undefined || Date.parse(entry.ts) > Date.parse(seen)) woken.set(entry.id, entry.ts);
  }
  return woken;
}

/** The newest delivered typed wake among `ids`, from the map above; undefined when none. */
function newestWakeOf(woken: Map<string, string>, ids: Iterable<string>): string | undefined {
  let newest: string | undefined;
  for (const id of ids) {
    const at = woken.get(id);
    if (at !== undefined && (newest === undefined || Date.parse(at) > Date.parse(newest))) newest = at;
  }
  return newest;
}

/** Every leg name a history line's `via` can carry in this build: the catalogue's legs and the
 *  sender-posted webhook. A word outside it proves no position in the cascade. */
const WALKED_LEGS: readonly string[] = [...DELIVERY_LEGS, 'webhook'];

/**
 * Whether the sender-posted webhook is the next leg below the one the send's own history line
 * names. The cascade places the webhook between the channel-class legs and the typed leg
 * (`src/send/walk-cascade.ts`), so a line whose `via` is a channel-class leg has it below. A
 * line whose `via` is already the webhook, and whose seat still has not read the drop, is
 * posted once more, with the same message id. The wake marker makes that once for the message,
 * and a failed attempt stays inside the typed retry bound. A line whose `failed` already names
 * the webhook spent that leg: it is never posted again. A typed leg, the mailbox, or a word
 * this build does not walk has nothing below worth a post. A message whose line this pass
 * cannot find — a sender in another home, a rotated store, a record an older build wrote —
 * is never posted either: a webhook that may already have fired is worse than the typed line
 * the pass still types.
 */
function webhookNext(seat: Seat, line: HistoryEntry | undefined): boolean {
  if (seat.webhook === undefined || line === undefined) return false;
  // A webhook whose routine runs another CLI is not this seat's: the pass types instead.
  if (strayWebhookOf(seat.webhook, seat.cli) !== null) return false;
  if ((line.failed ?? []).some((one) => one.startsWith('webhook: '))) return false;
  const via = line.via;
  if (via === 'webhook') return true;
  if (via === undefined || !WALKED_LEGS.includes(via)) return false;
  return legClassOf(via as WalkLeg) === 'channel';
}

/** What one webhook wake left behind. `settled` is a wake the pass may not type over this time:
 *  the adapter took the post, an answer was not read, or another pass holds the message's
 *  reservation. `held` is the bus's posting: nothing is marked, and the message is left for a
 *  later pass, which finds the adapter's mark or a free claim. `next` is the leg not taking the
 *  message: the walk moves down this pass, and `failed` names the leg on the line the typed wake
 *  writes. */
type WebhookWake =
  | { outcome: 'settled' }
  | { outcome: 'held' }
  | { outcome: 'next'; failed?: string };

/**
 * Posts the stored record to the seat's adapter: the cascade's own next leg below the channel
 * class, taken by the watch when the send's leg was not followed by a seat-written receipt. The
 * record read here is the signed one the send stored; a record that does not read is not posted,
 * and the walk moves down to the typed line. The `.wake` reservation goes down before the post
 * and carries `webhook` as its evidence, so the report at twice the window says which wake it
 * was; the adapter's own claim and `<id>.posted` mark are taken by `postArrivalWebhook`, so a
 * bus pass that reaches the same record first makes this post nothing.
 */
async function wakeByWebhook(
  scene: RetryScene,
  seat: Seat,
  webhook: SeatWebhook,
  dropDir: string,
  message: { id: string; ts: string },
  payload: RecordPayload,
  at: string,
  /** The send already recorded a webhook delivery. Post once more; the `.posted` mark stays. */
  again: boolean,
  /** When set, a post is not the wake: the wake is the read receipt this returns. */
  receipt?: () => boolean,
): Promise<WebhookWake> {
  const home = scene.home;
  if (home === undefined) return { outcome: 'next' };
  const looked = readRecord(liveRecordPath(dropDir, message.id), message.id);
  if (!looked.ok || looked.record === null) return { outcome: 'next' };
  if (!reserve(wakePath(dropDir, message.id), { id: message.id, at, state: 'reserved', evidence: 'webhook' })) {
    return { outcome: 'settled' };
  }
  const posted = await postArrivalWebhook({
    seat: seat.name,
    webhook,
    cli: seat.cli,
    team: scene.team,
    root: scene.root,
    session: scene.session,
    id: message.id,
    from: payload.from,
    ...(payload.thread === undefined ? {} : { thread: payload.thread }),
    message: looked.record,
    dropDir,
    home,
    now: () => scene.now,
    project: scene.team.project,
    body: payload.body,
    ...(again ? { again: true } : {}),
  });
  if (posted.kind === 'posted') {
    const read = receipt?.() === true;
    if (receipt !== undefined) noteLeadEpisode(scene, seat.name, dropDir, message.id, scene.now.getTime(), true);
    mark(wakePath(dropDir, message.id), { id: message.id, at, state: read ? 'read' : 'sent', evidence: 'webhook', ms: posted.ms });
    appendHistory(scene.team.project, scene.root, home, {
      ts: at,
      from: payload.from,
      to: seat.name,
      body: payload.body,
      id: message.id,
      thread: payload.thread,
      outcome: read ? 'delivered (read)' : receipt !== undefined ? 'awaiting receipt' : 'delivered',
      ms: posted.ms,
      via: 'webhook',
      note: read
        ? 'the watch posted the record after the unread window and the read receipt was there'
        : receipt !== undefined
          ? 'the watch posted the record after the unread window; the wake counts when the read receipt appears'
          : 'the watch posted the record after the unread window',
    });
    scene.say(
      read || receipt === undefined
        ? `${seat.name}: a message from ${payload.from} was unread and its webhook adapter took it after the unread window (${String(posted.ms)} ms)`
        : `${seat.name}: a message from ${payload.from} was posted after the unread window; the wake counts when the read receipt appears`,
      false,
    );
    return { outcome: 'settled' };
  }
  if (posted.kind === 'unknown') {
    // The request may be on the wire or behind it: the reservation stays as the record of an
    // attempt whose outcome was never read, and the record is never posted again.
    mark(wakePath(dropDir, message.id), { id: message.id, at, state: 'reserved', evidence: 'webhook' });
    scene.say(
      `${seat.name}: a message from ${payload.from} was unread and its webhook post's answer was not read (${posted.reason}); it is not posted again`,
      true,
    );
    return { outcome: 'settled' };
  }
  // A definite failure, no route, or a mark another poster left: the reservation this pass took
  // goes back before the walk reads the next leg, so the typed wake below may still take it.
  release(wakePath(dropDir, message.id));
  if (posted.kind === 'none' && posted.why === 'claim-held') return { outcome: 'held' };
  if (posted.kind === 'failed') return { outcome: 'next', failed: `webhook: ${posted.reason}` };
  return { outcome: 'next' };
}

/** Whether the seat is one of the team's leads (orchestrator or operator). */
function isLeadSeat(scene: RetryScene, seat: string): boolean {
  return (scene.team.orchestrator !== '' && seat === scene.team.orchestrator)
    || (scene.team.operator !== '' && seat === scene.team.operator);
}

/** Whether `path` is a plain file (not a link, not any other kind) whose real path lies directly
 *  in `folder` (already a real path). Any read error is a no. */
/** Writes an episode entry by creating a fresh file in the same folder and renaming it over the
 *  name. A rename replaces the directory entry itself and never follows a link that a concurrent
 *  writer may have put at the name, so nothing outside the folder is ever written through. */
function replaceEpisode(path: string, text: string): void {
  const temp = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`;
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temporary is ours; a later pass ignores names that are not `.lead-episode`.
    }
    throw error;
  }
}

/** Reads an episode entry without following a link at the name: opened with O_NOFOLLOW, the
 *  open descriptor must be a plain file. Anything else throws, like an unreadable file. */
function readEpisode(path: string): string {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a plain file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function ownPlainFile(path: string, folder: string): boolean {
  try {
    if (!lstatSync(path).isFile()) return false;
    return dirname(realpathSync(path)) === folder;
  } catch {
    return false;
  }
}

/** Tends the lead-alarm clocks in the seat's drop folder. With `waiting` (the ids this pass read
 *  as still unread), an episode whose message is settled (read, cleared, archived) is removed.
 *  With `nowMs`, every clock still running restarts at `nowMs`; one already there is not written.
 *  Only this seat's own plain files are touched; one that cannot be read or written stays. */
export function rearmLeadEpisodes(dropDir: string, nowMs: number | null, waiting?: ReadonlySet<string>): void {
  let names: string[];
  let folder: string;
  try {
    folder = realpathSync(dropDir);
    names = readdirSync(dropDir).filter((name) => name.endsWith('.lead-episode'));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dropDir, name);
    // A link (to another seat's episode or anywhere else), any other kind of entry, or a file
    // whose real path is not directly inside the seat's own folder is left untouched.
    if (!ownPlainFile(path, folder)) continue;
    try {
      if (waiting !== undefined && !waiting.has(name.slice(0, -'.lead-episode'.length))) {
        unlinkSync(path);
        continue;
      }
      if (nowMs === null) continue;
      const parsed = JSON.parse(readEpisode(path)) as { at?: unknown; climbed?: unknown };
      if (parsed.climbed === true || typeof parsed.at !== 'number' || parsed.at === nowMs) continue;
      replaceEpisode(path, `${JSON.stringify({ at: nowMs, climbed: false })}\n`);
    } catch {
      // Unreadable or unwritable: the marker stays as it is.
    }
  }
}

/** Five minutes after a lead's first wake, with no read receipt, the parent is told once. */
const LEAD_RECEIPT_MS = 5 * 60 * 1000;

/** Starts the lead's receipt clock the first time a wake is due, and climbs once it expires
 *  while the drop is still unread. The mailbox write is the lead climb in status-events.
 *  RFC event-comms E3: the alarm never fires while the lead is working. A pass that sees the lead
 *  `working` re-arms the clock instead (the clock restarts at the end of the turn it saw), so the
 *  climb needs five minutes with no turn observed. A status the pass cannot read is not treated
 *  as working: the legacy clock stands. */
export function noteLeadEpisode(
  scene: RetryScene,
  seat: string,
  dropDir: string,
  id: string,
  nowMs: number,
  waking: boolean,
  working = false,
): void {
  const path = join(dropDir, `${id}.lead-episode`);
  // An episode entry that is a link, or not a plain file of this seat's own folder, is never read
  // or written through (a missing one is created below as a plain file).
  if (existsSync(path) || isLink(path)) {
    let folder: string;
    try {
      folder = realpathSync(dropDir);
    } catch {
      return;
    }
    if (!ownPlainFile(path, folder)) return;
  }
  let at: number | undefined;
  let climbed = false;
  try {
    const parsed = JSON.parse(readEpisode(path)) as { at?: unknown; climbed?: unknown };
    if (typeof parsed.at === 'number') at = parsed.at;
    climbed = parsed.climbed === true;
  } catch {
    at = undefined;
  }
  if (climbed) return;
  if (working) {
    // Mid-turn: no alarm, and the clock restarts so it counts from the end of this turn. An
    // episode with no clock yet stays without one until a wake is due.
    if (at === undefined) return;
    try {
      replaceEpisode(path, `${JSON.stringify({ at: nowMs, climbed: false })}\n`);
    } catch {
      // A clock that cannot be re-armed still never climbs on this pass.
    }
    return;
  }
  if (at === undefined) {
    if (!waking) return;
    at = nowMs;
    try {
      replaceEpisode(path, `${JSON.stringify({ at, climbed: false })}\n`);
    } catch {
      return;
    }
  }
  if (nowMs - at < LEAD_RECEIPT_MS) return;
  const home = scene.home;
  if (home === undefined) return;
  try {
    deliverStreamAlarm({
      home,
      root: scene.root,
      project: scene.team.project,
      seat,
      episode: id.replace(/[^0-9A-Za-z]/g, ''),
      why: `The lead ${seat} had unread mail and no read receipt within 5 minutes of the first wake, so the entity's orchestrator is told now`,
      at: new Date(nowMs).toISOString(),
      ...(scene.deliverClimb === undefined ? {} : { deliver: scene.deliverClimb }),
    });
  } catch {
    return;
  }
  try {
    replaceEpisode(path, `${JSON.stringify({ at, climbed: true })}\n`);
  } catch {
    // The mailbox id is the episode, so a later pass writes the same record.
  }
}

/**
 * The watch's host for the one re-send scheduler (src/queue/resend.ts): every stamped record of
 * the seat that is not settled and is due by its history is offered once more through the seat's
 * current adapter (`scene.resendStamped`, the seat's resolved delivery walk, which types nothing).
 * When the walk reaches its typed leg it stops there and asks for a typed wake: the record joins
 * this pass's typed wake below, the existing guarded one (live pane, seat lock, the wake-attempt
 * fence and its token), as the pointer wake only; the seat reads the numbered body with
 * `team drops`. A seat the ownership rule gives to its channel server (`channelOwnsSeat`) is left
 * to that server. Returns the ids whose typed wake was asked for.
 */
async function resendStampedDrops(
  scene: RetryScene,
  seat: Seat,
  key: KeyObject,
  nowMs: number,
  onlyIds?: (id: string) => boolean,
): Promise<Map<string, number>> {
  const requested = new Map<string, number>();
  const resend = scene.resendStamped;
  if (resend === undefined) return requested;
  const legs = scene.eventLegs?.(seat.name);
  const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
  const context: StatusContext = { to: seat.name, root: scene.root, session: scene.session, lead: scene.team.orchestrator };
  // A zero-key refusal withdraws the offer so it does not spend the reoffer budget. Respect
  // the typed retry's separate backoff before reserving another offer for that message.
  const admit = (_folder: string, id: string, at: number): boolean => {
    if (onlyIds !== undefined && !onlyIds(id)) return false;
    if (scene.mail?.includes(seat.name, id) === false) return false;
    const next = Date.parse(wakeTryOf(dropDir, id)?.next_at ?? '');
    return !Number.isFinite(next) || at >= next;
  };
  // The Claude adapter (§2.1, §2.4): on an active root a claude-code seat's attempt is the channel
  // push while its channel is proven (its channel server offers then), and otherwise the typed
  // pointer, which this pass's guarded typed wake types. No walk is asked.
  if (scene.home !== undefined && claudeAdapterRoot(seat.cli, scene.root, scene.home, seat.webhook !== undefined)) {
    const unproven = (): boolean => channelUnproven({ dropDir, root: scene.root, session: scene.session, seat: seat.name, context, key, nowMs }) !== null;
    // No pointer is reserved for a protected pane (a person's pane, a lead whose declared order
    // does not name `typed`, any seat whose order leaves it out), nor on a floor that does not
    // read active now: the record waits for its hook or a pull, and `team doctor` names it.
    if (legs?.pointer !== true || !floorActive(scene.root, scene.home)) return requested;
    // A proven seat's new traffic is its channel server's; a record whose channel offer went
    // overdue is still owed a pointer until it settles, whatever proves the channel since.
    let only: ReadonlySet<string> | undefined;
    if (!unproven()) {
      const overdue = overdueChannelRecords({
        dropDir, context, key, nowMs, givenUp: true,
        includes: (id) => scene.mail?.includes(seat.name, id) !== false,
      });
      if (overdue === 'unreadable' || overdue.size === 0) return requested;
      only = new Set(overdue.keys());
    }
    const results = await resendPass({ dropDir, context, key, agentsDir: scene.dir, admit, unproven, ...(only === undefined ? {} : { only }) }, nowMs, async (id) => {
      release(wakePath(dropDir, id));
      return TYPED_REQUESTED;
    }, 'watch');
    for (const one of results) if (one.via === TYPED_REQUESTED) requested.set(one.id, one.attempt);
    return requested;
  }
  if (channelOwnsSeat({ dropDir, root: scene.root, session: scene.session, seat: seat.name, walkTakesChannel: legs?.channel === true })) return requested;
  const results = await resendPass({ dropDir, context, key, agentsDir: scene.dir, admit }, nowMs, (id) => resend(seat, dropDir, id, () => {
    // The pointer wake's single-writer marker belongs to the scheduler's attempt for a stamped
    // record: the earlier attempt's marker is let go, so this attempt's wake can reserve it.
    release(wakePath(dropDir, id));
    return true;
  }), 'watch');
  for (const one of results) {
    if (one.via === TYPED_REQUESTED) {
      // Not a re-send yet: this pass's typed wake records it once the pointer is typed.
      requested.set(one.id, one.attempt);
      continue;
    }
    // No leg took it and no copy went out: nothing was offered, so the line does not say it was.
    if (one.via === null && one.copy === null) {
      await noteSceneWake(scene, seat.name, one, false, 'endpoint refused: no delivery route took the wake');
      scene.say(`${seat.name}: message ${one.id} is not acknowledged; nothing was offered this pass (no route took it)`, false);
      continue;
    }
    if (one.via !== null) await noteSceneWake(scene, seat.name, one, true, `the ${one.via} route took the wake`);
    const carried = one.copy === null ? 'no copy was carried' : `delivery ${String(one.copy)}`;
    const leg = one.via === null ? '' : ` on the ${one.via}`;
    scene.say(`${seat.name}: message ${one.id} is not acknowledged; offered again${leg} (${carried})`, false);
  }
  return requested;
}

/**
 * The positive proof the shared typed path asks immediately before every key, under the seat lock
 * (every typed wake the watch types, re-sends included): the seat's recorded pane is this pane;
 * the terminal host's agent list, read fresh, names this seat on it and no other seat; the pane's live
 * processes, read fresh, are the recorded launch (its shell pid and that shell's start time, a
 * recorded CLI pid in front and that CLI's start time). A Claude adapter pointer for a
 * workspace predating shell anchors instead needs its uniquely reported recorded conversation
 * as well as that launched shell and CLI identity. Any mismatch or unreadable value is no proof:
 * nothing is typed and the message stays due. A source set that binds no owner reader (a test
 * host) keeps today's path.
 */
function proofOwner(scene: RetryScene): TypedPaneSources | AsyncTypedPaneSources | undefined {
  // Hosted recovery supplies a read-only proof budget: its redraw waits are not charged.
  // Minimal and ordinary synchronous sources keep their existing metadata path.
  return scene.proofReadOptions !== undefined && scene.sources.keyOwnerAsync !== undefined
    ? scene.sources.keyOwnerAsync(scene.proofReadOptions, scene.proofReadCharge)
    : scene.sources.keyOwner;
}

async function paneStillSeats(scene: RetryScene, seatName: string, pane: string, proofMode: boolean | 'anchored' = false, refused?: (why: string) => void): Promise<boolean> {
  const owner = proofOwner(scene);
  if (owner === undefined) return true;
  try {
    const held = readStateShared(scene.dir).sessions[scene.session]?.seats[seatName];
    const proof = scene.proofReadOptions !== undefined && scene.sources.keyOwnerAsync !== undefined
      ? await typedPaneProofAsync(held, seatName, pane, scene.session, owner as AsyncTypedPaneSources, proofMode)
      : typedPaneProof(held, seatName, pane, scene.session, owner as TypedPaneSources, proofMode);
    if (!proof.ok) refused?.(proof.why);
    return proof.ok;
  } catch {
    refused?.('the recorded pane identity cannot be read');
    return false;
  }
}

/** The terminal host's own agent list, read fresh, names exactly this seat on exactly this pane,
 *  and the seat on no other pane. */
async function paneNamesSeat(scene: RetryScene, seatName: string, pane: string): Promise<boolean> {
  const owner = proofOwner(scene);
  if (owner === undefined) return true;
  try {
    const agents = await owner.agents(scene.session);
    if (agents === null) return false;
    const onPane = agents.filter((agent) => agent.pane === pane);
    return onPane.length === 1 && onPane[0]?.name === seatName && agents.filter((agent) => agent.name === seatName).length === 1;
  } catch {
    return false;
  }
}

/** The seat's recorded pane, listed unnamed (or under this seat's name) and named for no other
 *  seat, still runs the very process the seat's launch recorded: its recorded shell, and its
 *  recorded CLI pids at their recorded births. The proof a pane that lost its host name still
 *  gives; no conversation id is read. */
async function paneRunsRecordedLaunch(scene: RetryScene, seatName: string, pane: string): Promise<boolean> {
  const owner = proofOwner(scene);
  if (owner === undefined) return true;
  try {
    const held = readStateShared(scene.dir).sessions[scene.session]?.seats[seatName];
    if (held?.pane !== pane || held.launched === undefined) return false;
    const agents = await owner.agents(scene.session);
    if (agents === null) return false;
    const onPane = agents.filter((agent) => agent.pane === pane);
    // The live owner reading spells an unnamed pane `''` (src/commands/watch.ts `keyOwner`), the
    // pass's own list `null`: both are no name. Seen 2026-11-28: the `''` read as another name,
    // and tester-codex's clear was refused although its own launch still ran there.
    const nameOnPane = onPane[0]?.name;
    const unnamed = nameOnPane === null || nameOnPane === undefined || nameOnPane === '';
    if (onPane.length !== 1 || (!unnamed && nameOnPane !== seatName)) return false;
    if (agents.some((agent) => agent.name === seatName && agent.pane !== pane)) return false;
    const processes = await owner.processes(pane, scene.session);
    if (processes === null || seatProcessVerdict(held.launched, processes) !== 'same') return false;
    if (held.pane_shell_start !== undefined && (await owner.processStart(processes.shell)) !== held.pane_shell_start) return false;
    const starts = held.launched.cli_start;
    if (starts === undefined || starts.length !== held.launched.cli.length) return false;
    for (const [at, pid] of held.launched.cli.entries()) {
      if (processes.foreground.includes(pid) && (await owner.processStart(pid)) !== starts[at]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Fallback screen reads the housekeeping may add to one pass for panes the pass did not read. */
const HOUSEKEEPING_READS = 2;

/**
 * TeamCLI's own leftovers, taken out of every seat's box at the start of the unread pass: the
 * exit text a typed stop left, or an own wake line. Housekeeping, not a wake: it does not wait for
 * mail being due, a resume, a presence reading, a live typed route or a verified pace. Seen live on
 * 2026-11-28: every md3io GPT seat held weeks-old mail too old to be retried, so the clear behind
 * the wake path was never reached, and a paused team's seats were never reached either. Only an
 * idle or done seat is looked at; a pane the pass did not read gets at most `HOUSEKEEPING_READS`
 * fallback reads, inside the pass's own read budget.
 */
export async function clearOwnLeftovers(scene: RetryScene, home: string): Promise<void> {
  let reads = 0;
  let records: Record<string, { pane?: string }> | null | undefined;
  const recordOf = (name: string): { pane?: string } | undefined => {
    if (records === undefined) {
      try {
        records = readStateShared(scene.dir).sessions[scene.session]?.seats ?? null;
      } catch {
        records = null;
      }
    }
    return records?.[name];
  };
  for (const seat of scene.team.seats) {
    if (scene.yieldTurn !== undefined) await scene.yieldTurn();
    if (scene.stopping?.() === true) return;
    if (seat.human === true || seat.stopped === true || isMainOrchestrator(scene.team, seat.name)
      || accountQuotaHold(home, quotaSeat(scene.root, scene.session, seat), scene.now.getTime()) !== undefined) continue;
    const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
    // A pane the host restored without its name (status: `wrong name`) is still the seat's on its
    // recorded pane: the host lists it unnamed there, and the key fence proves the launch's own
    // process still runs in it (`paneRunsRecordedLaunch`).
    const recordedPane = agents.length === 0 ? recordOf(seat.name)?.pane : undefined;
    const unnamed = recordedPane === undefined ? [] : scene.live.agents.filter((agent) => agent.pane === recordedPane && (agent.name === null || agent.name === undefined));
    const agent = agents.length === 1 ? agents[0] : unnamed.length === 1 ? unnamed[0] : undefined;
    if (agent === undefined || agent.pane === scene.ownPane) continue;
    // The pass's own agent list word: a housekeeping look asks the host nothing more.
    if (agent.status !== 'idle' && agent.status !== 'done') continue;
    let screen: string | null;
    if (agent.pane in scene.live.screens) screen = scene.live.screens[agent.pane] ?? null;
    else if (scene.live.processes === undefined && scene.sources.screenAsync === undefined) {
      // A direct scene with no snapshot: one read, kept for the rest of the pass to see.
      screen = scene.sources.screen(agent.pane, scene.session);
      notePassScreen(scene, agent.pane, screen);
    } else {
      if (reads >= HOUSEKEEPING_READS) continue;
      reads += 1;
      screen = await passPaneScreenAsync(scene, agent.pane);
    }
    if (screen === null) continue;
    const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
    const adapterSeat = claudeAdapterRoot(seat.cli, scene.root, home, seat.webhook !== undefined);
    // An own wake line is left to the wake below when mail may wait: it takes the line out and
    // types nothing over it this pass. The exit text never waits.
    const mailWaits = scene.mail === undefined || scene.mail.partial(seat.name) || scene.mail.unread(seat.name).length > 0;
    await clearLeftoverExit(scene, seat, dropDir, adapterSeat, mailWaits, home, screen, agent.pane);
  }
}

/**
 * The exit text a stop typed and never confirmed — `/exit` under Codex's slash popup, from
 * 2026-11-22 until stops stopped typing (src/launch/stop-signal.ts) — still sitting in a seat's box.
 * Only a box that holds exactly the profile's exit text and nothing else is touched: a person's
 * draft, or any other text, is left. The profile's clear keys are pressed once (the one-clear
 * record beside the seat's mail), under the seat lock and the per-key pane proof, and the outcome
 * is logged once. A person's pane and the main orchestrator's are never keyed.
 */
async function clearLeftoverExit(scene: RetryScene, seat: Seat, dropDir: string, adapterSeat: boolean, mailWaits: boolean, home: string, read?: string | null, onPane?: string): Promise<void> {
  if (seat.human === true || isMainOrchestrator(scene.team, seat.name)) return;
  const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
  const pane = onPane ?? (agents.length === 1 ? agents[0]?.pane : undefined);
  if (pane === undefined || pane === scene.ownPane) return;
  const screen = read === undefined ? passPaneScreen(scene, pane) : read;
  if (screen === null || readScreen(seat.cli, screen).kind !== 'unsent') return;
  // The exit text always; an own wake line only when no mail waits, since the wake below takes
  // its own leftover out before typing again. A rules line is left for its launch to report.
  const recorded = (): string[] => sentWakeLines({ root: scene.root, session: scene.session, seat: seat.name, incarnation: seatIncarnation(scene.dir, scene.session, seat.name, pane) }, home)
    .map((line) => line.replace(/ \[w:[0-9a-f]{4}\]$/, ''));
  const own = ownBoxText(seat.cli, seat.name, screen, recorded);
  if (own === null || own.kind === 'rules' || (own.kind === 'wake' && mailWaits)) return;
  const exit = own.text;
  const lock = acquireSeatLock(scene.dir, scene.session, seat.name);
  if (!('release' in lock)) return;
  try {
    // The one-clear record lives beside the seat's mail; a seat that never had mail has no folder.
    try {
      mkdirSync(dropDir, { recursive: true, mode: 0o700 });
    } catch {
      return;
    }
    // The pane must still be the seat's before each key: the launch proof, or — for a pane the
    // terminal host restored, whose pids the record no longer names — the host's own agent list
    // naming exactly this seat on exactly this pane. The box holds only TeamCLI's text either way.
    let refusedWhy: string | null = null;
    const clearing = {
      beforeEachKey: async () => await paneStillSeats(scene, seat.name, pane, adapterSeat, (why) => { refusedWhy = why; })
        || await paneNamesSeat(scene, seat.name, pane)
        || await paneRunsRecordedLaunch(scene, seat.name, pane),
      claim: (one: string) => claimLineClear(dropDir, one),
      // The CLI's own frame may leave empty rows in the box under the line (Codex 6.1).
      emptyRows: true as const,
      // The exit text goes out with the profile's `exit_clear` key, once per character.
      exitClear: true as const,
    };
    const cleared = scene.sources.clearWakeLine !== undefined
      ? await scene.sources.clearWakeLine(pane, seat.cli, scene.session, [exit], clearing)
      : await clearLeftoverWake(leadWakeHost(scene, pane), pane, seat.cli, [exit], clearing);
    if (cleared === null || cleared.repeat === true) return;
    // A line taken out, or no key reached the pane: the clear is given back for a later leftover.
    if (cleared.removed || !cleared.pressed) settleLineClear(dropDir);
    // A refused key is said once while it lasts, never each pass and never silently.
    if (!cleared.pressed) {
      const why = refusedWhy ?? cleared.note;
      if (firstHold(dropDir, `own-clear-refused:${why}`, '.own-clear-refused.json')) {
        logLine(join(scene.root, '.agents'), 'watch', seat.name, `its box holds TeamCLI's own ${own.kind === 'exit' ? `exit text (${exit})` : 'wake line'}; the clear was refused: ${why}`, scene.now);
      }
      return;
    }
    const what = own.kind === 'exit'
      ? `its box held this CLI's exit text (${exit}), left by an earlier typed stop: ${cleared.note}`
      : `its box held TeamCLI's own wake line, not submitted: ${cleared.note}`;
    // One line, under the seat: the watch's own echo of it would log the same clear twice.
    logLine(join(scene.root, '.agents'), 'watch', seat.name, what, scene.now);
  } finally {
    lock.release();
  }
}

/**
 * The last-resort pointer into the main orchestrator's pane (src/send/main-pane-fallback.ts): the
 * oldest unread message that passes the shared check gets one line, naming how many wait. The
 * check runs on the pass's screen, again under the seat lock on a fresh read, and the typed walk
 * then takes its own two idle reads with `emptyBoxOnly`. The attempt is spent before the first key
 * and goes into the history, so `team trace` shows it whatever the walk did.
 */
async function offerLastResortPointer(
  scene: RetryScene,
  seat: Seat,
  dropDir: string,
  context: StatusContext,
  candidates: readonly { id: string; ts: string }[],
  nowMs: number,
  home: string,
  linesNow: () => Map<string, HistoryEntry>,
): Promise<void> {
  const wake = scene.sources.typedWake;
  if (wake === undefined || candidates.length === 0) return;
  const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
  const found = agents.length === 1 ? agents[0] : undefined;
  const pane = found?.pane === scene.ownPane ? undefined : found?.pane;
  if (pane === undefined) return;
  const status = passPaneStatus(scene, pane, found?.status);
  if (status !== 'idle' && status !== 'done') return;
  const screen = await passPaneScreenAsync(scene, pane);
  if (readSeatBlock({ cli: seat.cli, screenText: screen }).blocked) return;
  const refusalOf = (id: string, read: string | null): string | null => lastResortRefusal({
    cli: seat.cli, dropDir, id, screen: read, pushTriedAt: pushTriedAtOf(linesNow().get(id)), nowMs,
  });
  const oldest = [...candidates].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
    // A seat-status notice reaches the main orchestrator through its channel only: it earns no
    // line, and does not stand in the way of the mail behind it.
    .find((one) => refusalOf(one.id, screen) === null && payloadOf(dropDir, one.id, home)?.rule !== SEAT_STATUS_RULE);
  if (oldest === undefined) {
    // The cap alone held a line back (every other condition held): said once per message in the
    // team log, with where the cap comes from, as the other wake limits say theirs.
    const held = [...candidates].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
      .find((one) => refusalOf(one.id, screen) === MAIN_PANE_CAP_REFUSAL && payloadOf(dropDir, one.id, home)?.rule !== SEAT_STATUS_RULE);
    if (held !== undefined && noteCapHeld(dropDir, held.id, nowMs)) {
      logLine(join(scene.root, '.agents'), 'watch', seat.name, `${MAIN_PANE_CAP_WORDS} held a last-resort pointer back for message ${held.id}`, scene.now);
    }
    return;
  }
  const lock = acquireSeatLock(scene.dir, scene.session, seat.name);
  if (!('release' in lock)) return;
  try {
    if (isBareShellPane(scene.dir, scene.session, seat.name, passPaneProcesses(scene, pane))) return;
    const waiting = scene.mail?.freshUnread(dropDir, context) ?? listUnread(dropDir, context, home);
    if (!waiting.some((one) => one.id === oldest.id)) return;
    const fresh = await freshScreen(scene, pane);
    if (readSeatBlock({ cli: seat.cli, screenText: fresh }).blocked) return;
    if (refusalOf(oldest.id, fresh) !== null) return;
    const payload = payloadOf(dropDir, oldest.id, home);
    if (payload === null) return;
    const line = pointerLine(waiting.length, seat.name, typedWakeMaxFor(seat.cli));
    if (line === null) return;
    let spent = false;
    const started = Date.now();
    const typed = await wake(pane, line, seat.cli, scene.session, {
      receipt: () => verifiedWakeRead({ home, root: scene.root, session: scene.session, seat: seat.name, id: oldest.id }),
      emptyBoxOnly: true,
      beforeEachKey: async () => accountQuotaHold(home, quotaSeat(scene.root, scene.session, seat), nowMs) === undefined
        && await paneStillSeats(scene, seat.name, pane, seat.cli === 'claude-code'),
      beforeFirstKey: () => (spent = spendLastResort(dropDir, oldest.id, scene.now.getTime())),
      reportLine: true,
      reportBlocked: true,
    });
    const lastResortReason = typed.blocked !== undefined ? formatSeatBlocked(typed.blocked) : typed.reason;
    if (!typed.deferred || typed.typed) await noteSceneWake(scene, seat.name, oldest, typed.delivered, lastResortReason);
    if (!spent) return;
    appendHistory(scene.team.project, scene.root, home, {
      ts: scene.now.toISOString(),
      from: payload.from,
      to: seat.name,
      body: payload.body,
      id: oldest.id,
      thread: payload.thread,
      outcome: typed.delivered ? 'delivered (typed wake)' : 'unreachable',
      note: `${LAST_RESORT_NOTE}; ${typed.reason}`,
      via: 'typed',
    });
    // `team trace` reads the event log once a message has a staged step: the pointer is a step
    // there too. Best effort: a step that cannot be filed never undoes the line.
    lastResortStep(
      {
        store: { project: scene.team.project, root: scene.root, home },
        id: oldest.id,
        session: scene.session,
        from: payload.from,
        to: seat.name,
        ...(payload.thread === undefined ? {} : { thread: payload.thread }),
        ts: scene.now.toISOString(),
      },
      { outcome: typed.delivered ? 'delivered (typed wake)' : 'unreachable', ms: Date.now() - started, reason: `${LAST_RESORT_NOTE}; ${typed.reason}` },
    );
    scene.say(`${seat.name}: a message from ${payload.from} stayed unconfirmed on its push; one last-resort pointer ${typed.delivered ? 'was delivered' : `did not land (${typed.reason})`}`, false);
  } finally {
    lock.release();
  }
}

/**
 * One liveness reading of the seat's channel (src/queue/channel-liveness.ts), on an active root:
 * it withdraws a channel whose pushes went unanswered on an idle seat, and restores one that a
 * proving ack answered. Each loss is told once: a seat's to its lead, a lead's to the entity's
 * main orchestrator. The main orchestrator's own loss has nobody above it, so it is logged and
 * `team doctor` names it. A reading never stops the pass.
 */
async function tendChannelLiveness(scene: RetryScene, seat: Seat, key: KeyObject, nowMs: number, home: string): Promise<void> {
  try {
    if (!claudeAdapterRoot(seat.cli, scene.root, home, seat.webhook !== undefined) || !floorActive(scene.root, home)) return;
    const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
    const live = inboxLive(dropDir, scene.root, scene.session, seat.name);
    const held = readStateShared(scene.dir).sessions[scene.session]?.seats[seat.name];
    if (held?.stage === 'ready' && !seat.parked
      && (held.channel_launch === true || channelLaunchEnabled(held.launch_line ?? seat.launch))) {
      const { permittedEventLegs } = await import('../commands/send.ts');
      const walk = permittedEventLegs({ dir: scene.dir, root: scene.root, home, session: scene.session, seat: seat.name,
        team: scene.team, now: () => scene.now, inspectWalk: true });
      if (noteMissingChannel({ home, root: scene.root, session: scene.session, seat: seat.name, lead: scene.team.orchestrator,
        at: scene.now.toISOString(), missing: walk.missingListener === true })) {
        scene.say(`${seat.name}: drop only: no listener; ${channelReconnectHint(seat.name)}.`, false);
      }
    }
    if (!live.live || live.listener.channel !== true || (live.listener.level ?? 0) < ACTOR_LEVEL) return;
    if (channelFlagDropped(scene.root, scene.session, seat.name)) return;
    const listenerKey = listenerKeyOf(live.listener);
    const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
    const agent = agents.length === 1 ? agents[0] : undefined;
    const pane = agent?.pane;
    const word = pane === undefined ? undefined : passPaneStatus(scene, pane, agent?.status);
    const statusIdle = scene.nativeHeld?.has(seat.name) !== true && (word === 'idle' || word === 'done');
    const step = await observeChannel({
      dropDir, listenerKey, nowMs, statusIdle,
      binding: { root: scene.root, session: scene.session, seat: seat.name, key },
      screenIdle: async () => {
        if (pane === undefined) return false;
        const screen = await passPaneScreenAsync(scene, pane);
        return screen !== null && readScreen(seat.cli, screen).kind === 'idle';
      },
    });
    if (step.kind === 'restored') scene.say(`${seat.name}: an acknowledged offer restored its channel`, false);
    if (step.kind !== 'withdrawn' || step.told) return;
    const body = `${seat.name}: its channel is not proven: pushed messages went unacknowledged while it sat idle at an empty prompt. Messages now go by typed pointer; an acknowledged offer restores the channel, and \`team restart ${seat.name}\` gives it a new one.`;
    const lead = scene.team.orchestrator;
    let told = true;
    if (seat.name === lead) {
      deliverStreamAlarm({
        home, root: scene.root, project: scene.team.project, seat: seat.name,
        episode: `channel${createHash('sha256').update(step.id).digest('hex').slice(0, 24)}`,
        why: body, at: scene.now.toISOString(),
        ...(scene.deliverClimb === undefined ? {} : { deliver: scene.deliverClimb }),
      });
    } else if (lead !== '') {
      const hex = createHash('sha256').update(`channel-lost\0${scene.root}\0${scene.session}\0${seat.name}\0${step.id}`).digest('hex');
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      told = writeRuntimeNotice({ home, root: scene.root, session: scene.session, lead, id, body, at: scene.now.toISOString() }).ok;
    }
    scene.say(body, false);
    if (told) noteChannelLossTold(dropDir, listenerKey);
  } catch {
    // The next pass reads it again.
  }
}

/**
 * A root rolled back to dark has lost at-least-once delivery until the owner activates it again,
 * and a hosted watch has no desktop notice, so the log line alone reached nobody. The rollback goes
 * to the team's lead as a notice in its inbox and climbs to the entity's orchestrator (or its alarm
 * outbox), once per activation: both ids are derived from the root and the activation it ended.
 * A write that fails is not retried; the log line stands.
 */
function tellFloorDark(scene: RetryScene, home: string, body: string, activatedAt: string): void {
  try {
    const lead = scene.team.orchestrator;
    const hex = createHash('sha256').update(`floor-dark\0${scene.root}\0${scene.session}\0${activatedAt}`).digest('hex');
    const at = scene.now.toISOString();
    if (lead !== '') {
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      writeRuntimeNotice({ home, root: scene.root, session: scene.session, lead, id, body, at });
    }
    deliverStreamAlarm({
      home, root: scene.root, project: scene.team.project, seat: lead === '' ? 'team' : lead,
      episode: hex.slice(0, 24), why: body, at, idPrefix: 'evt-floor-dark',
      ...(scene.deliverClimb === undefined ? {} : { deliver: scene.deliverClimb }),
    });
  } catch {
    // The log line above stands; the next activation's rollback is told again.
  }
}

/** A held seat takes at most one probe on its permitted pointer route, with the same pane lock
 * and proof as a normal pointer. Its signed mail stays pending until the seat reads it. */
async function probeHeldSeat(
  scene: RetryScene, seat: Seat, hold: { account: AccountQuotaHold } | { refusal: NonNullable<ReturnType<typeof heldWakeRefusal>> },
  mail: MailPass, home: string, now: number,
): Promise<void> {
  const wake = scene.sources.typedWake;
  const pointerPermitted = (): boolean => scene.eventLegs?.(seat.name)?.pointer !== false;
  if (wake === undefined || seat.watchWake === false || isIdleByDesignSeat(seat) || isMainOrchestrator(scene.team, seat.name)
    || !pointerPermitted() || mail.unread(seat.name).length === 0) return;
  const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
  const pane = agents.length === 1 ? agents[0]?.pane : undefined;
  if (pane === undefined || pane === scene.ownPane) return;
  const shown = await passPaneScreenAsync(scene, pane);
  if (shown === null) return;
  const scope = quotaSeat(scene.root, scene.session, seat);
  const screen = readScreen(seat.cli, shown);
  const refusal = wakeRefusalOf(screen);
  const seatProbe = 'refusal' in hold
    ? refusalProbeOf(hold.refusal, limitContextOf(scene.dir, scene.session, seat.name, now, seat.vendor), screen)
    : null;
  if ('refusal' in hold && seatProbe === null) return;
  const past = seatProbe?.override ?? (refusal?.quota === true ? { refusal } : undefined);
  if (readScreen(seat.cli, past === undefined ? shown : pastWall(seat.cli, shown, past)).kind !== 'idle') return;
  const lock = acquireSeatLock(scene.dir, scene.session, seat.name);
  if (!('release' in lock)) return;
  try {
    if (isBareShellPane(scene.dir, scene.session, seat.name, passPaneProcesses(scene, pane))) return;
    const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
    const waiting = mail.freshUnread(dropDir, { to: seat.name, root: scene.root, session: scene.session, lead: scene.team.orchestrator });
    if (waiting.length === 0) return;
    const line = pointerLine(waiting.length, seat.name, typedWakeMaxFor(seat.cli));
    if (line === null) return;
    let spent = false;
    const result = await wake(pane, line, seat.cli, scene.session, {
      receipt: () => waiting.every(message => verifiedWakeRead({ home, root: scene.root, session: scene.session, seat: seat.name, id: message.id })),
      ...(past === undefined ? {} : { past }),
      emptyBoxOnly: true,
      beforeEachKey: async () => accountQuotaHold(home, scope, now)?.since === ('account' in hold ? hold.account.since : undefined)
        && pointerPermitted() && await paneStillSeats(scene, seat.name, pane, seat.cli === 'claude-code'),
      beforeFirstKey: () => {
        if ('account' in hold) return claimAccountQuotaProbe(home, scope, hold.account.since, now);
        const held = quotaRefusalOf(home, scope, heldWakeRefusal(scene.dir, scene.session, seat.name));
        if (seatProbe === null || held?.launch !== hold.refusal.launch || held.since !== hold.refusal.since || held.key !== hold.refusal.key) return false;
        spent = claimLimitWake(dropDir, seatProbe.wall, now, seatProbe.renewAfter);
        return spent;
      },
    });
    if (spent && !result.typed && result.tries === 0) releaseLimitWake(dropDir);
  } finally {
    lock.release();
  }
}

/**
 * Wakes each idle seat whose oldest due message is still unread, then types one line into the
 * panes that still owe one: the trigger is the seat's own drop read, which serves the whole
 * folder, so one line is the retry for all of them. The wake walks the cascade below the leg the
 * send's own history line names (ADR message-path, D2): a message whose channel-class leg
 * was not followed by a seat-written receipt is posted to the seat's webhook adapter when it
 * declares one — the webhook is the class between the channel and the typed leg — and a message
 * whose walk moves on, or whose seat has no adapter, gets the typed line. The webhook post needs
 * no pane; a pane that cannot be read, a seat whose status is not idle/done, a dialog or unsent
 * text, a held lock, a pane back at its shell, a human seat — each leaves the typed line for a
 * later pass or for the report, never typed blind. A wake that was delivered is marked; one that
 * was not spends nothing and is tried again while its messages are inside the window.
 */
export async function wakeUnreadDrops(scene: RetryScene, options: UnreadOptions): Promise<void> {
  if (!scene.live.running) return;
  const home = scene.home;
  if (home === undefined) return;
  // Housekeeping first: a watch that types nothing at all (`--no-nudge`, a team hold) presses no
  // key either; every other pass takes TeamCLI's own leftovers out, wakes or none.
  if (options.keysHeld !== true) await clearOwnLeftovers(scene, home);
  if (options.noNudge === true) return;
  const pendingOwned = options.heldDropRetry !== false;
  const key = messageKeyState(home);
  if (key.kind !== 'key') return;
  // The pass's own mail reading: this reader and the report that follows share the pass's lists,
  // so each drop folder is scanned once and each record read once. Callers that hold a pass (the
  // watch) hand it in; a caller that does not gets the same reading, taken here.
  const mail = scene.mail ?? new MailPass({ dir: scene.dir, root: scene.root, session: scene.session, home, lead: scene.team.orchestrator });
  // The words every wake this pass types shares: read on the first message that reaches a wake,
  // never per message.
  let words: WakeWords | undefined;
  const wordsNow = (): WakeWords => (words ??= wakeWordsFor(home, { root: scene.root, session: scene.session, team: scene.team }, scene.now));
  catchUpBlockedSeatEvents(scene, home);
  // The activation floor (rfc-event-comms §3, E6): the hosted watch runs the root's floor pass, the
  // legacy-actor watch on an active root. It never activates a root; `team queues activate` does.
  // A pass that rolls an active root back to dark (an actor below the floor, or actors that cannot
  // be read) is told as the stranded rollback below is: the log alone reaches nobody.
  const floorBefore = floorState(scene.root, home);
  const floorAfter = floorPass(scene.root, home, scene.now.getTime(), () => liveFloorActors(scene.root, home), null);
  if (floorBefore.kind === 'active' && floorAfter.kind === 'dark') {
    const body = 'the root was rolled back to dark by the floor check: the daemon reported a level below the floor, or its state stayed unreadable for 90 s; dark delivery applies until the owner or this team\'s placed lead (in development mode) runs `team queues activate` again once `team queues status` shows the daemon at the floor';
    scene.say(body, true);
    tellFloorDark(scene, home, body, String(floorBefore.at));
  }
  // The net under the restart rebind (src/queue/stranded.ts): a seat whose typed pointer the pane
  // ownership proof has kept refusing is reached by nothing on an active root, and by dark
  // delivery once the root is rolled back. The rollback is said, never silent.
  const floorNow = floorState(scene.root, home);
  if (floorNow.kind === 'dark') clearStranded(scene.root);
  const stranded = floorNow.kind === 'active' ? strandedSeats(scene.root, scene.now.getTime(), floorNow.at) : [];
  if (floorNow.kind === 'active' && stranded.length > 0) {
    const names = stranded.map(one => `${one.seat} (${one.why}, since ${new Date(one.since).toISOString()})`).join(', ');
    const rolled = deactivate(scene.root, home, { expectAt: floorNow.at });
    if (rolled.kind === 'dark') {
      clearStranded(scene.root);
      const body = `the root was rolled back to dark: its typed pointers kept failing the pane ownership proof for ${names}; dark delivery reaches them again; activate it again once \`team doctor\` shows them proven`;
      scene.say(body, true);
      tellFloorDark(scene, home, body, String(floorNow.at));
    } else if (rolled.kind === 'superseded') {
      clearStranded(scene.root);
    } else {
      scene.say(`the root could not be rolled back to dark (${rolled.kind === 'failed' ? rolled.why : 'the activation lock is busy'}) for ${names}; the rollback is finished on a later pass`, true);
    }
  }
  // The receiving team's `message-display` template is the same for every seat this pass wakes.
  const nowMs = scene.now.getTime();
  // The first history line per message id names the leg that carried it. Read once per pass, on
  // the first seat that needs it: a socket delivery's re-wake reads it both for its hint and for
  // its one-attempt rule.
  let sendLines: Map<string, HistoryEntry> | null = null;
  const linesNow = (): Map<string, HistoryEntry> => (sendLines ??= sendLinesOf(scene, home));
  // E7b: the typed requests of the seat the loop left last, settled when the loop moves on. A
  // request whose pointer line was written is already noted. One whose wake put a key but not its
  // line may have reached the pane: the attempt counts (the wake fence holds the retype). One whose
  // wake sent no key at all was refused before any key: its walk goes on to the seat's later legs
  // in this same pass, and if none takes it the attempt is withdrawn and the record stays due.
  let settleRequested: (() => Promise<void>) | null = null;
  const settleNow = async (): Promise<void> => {
    const settle = settleRequested;
    settleRequested = null;
    await settle?.();
  };
  // The project's pause records, read once for the pass and only when a seat reaches the check.
  // A state that cannot be read holds nothing: the pause is a narrowing, never a new way to fail.
  let pauses: ReturnType<typeof readStateShared> | null | undefined;
  const pauseState = (): ReturnType<typeof readStateShared> | null => {
    if (pauses !== undefined) return pauses;
    try {
      pauses = readStateShared(scene.dir);
    } catch {
      pauses = null;
    }
    return pauses;
  };
  for (const seat of scene.team.seats) {
    await settleNow();
    if (scene.yieldTurn !== undefined) await scene.yieldTurn();
    if (scene.stopping?.() === true) return;
    // A person's drop is read by a person, and nothing is typed into a human's pane.
    if (seat.human === true) continue;
    // A stopped seat keeps its unread messages until its next start; a stale pane sighting does
    // not turn a stopped roster entry into an invitation to wake it.
    if (seat.stopped === true) continue;
    // Seats in `skipsAllTypedWakes` (assistant, standby, parked, watch_wake: off) never receive
    // periodic or typed wakes. On-demand idle-by-design seats (tester, reviewer) get no unsolicited
    // watch wakes, but still retry any drop whose explicit send-time typed wake was attempted and
    // not delivered, under the normal retry ledger and bounds.
    if (skipsAllTypedWakes(seat)) continue;
    const onDemandIdleSeat = isIdleByDesignSeat(seat);
    const seatDropFolder = seatMailDirIn(scene.dir, scene.session, seat.name);
    const waitingForNotice = mail.unread(seat.name);
    const wakeDelivery = async (delivered: boolean, reason: string, id = waitingForNotice[0]?.id ?? 'settled') => {
      await noteWakeDelivery({ home, root: scene.root, session: scene.session, seat: seat.name, id, at: scene.now,
        delivered, reason, since: waitingForNotice[0]?.ts, attempt: `${scene.now.toISOString()}:${id}` },
        { log: line => scene.say(line, false), ...scene.wakeNotice });
    };
    {
      const earlier = wakeDeliveryMessage(scene.root, scene.session, seat.name);
      if (earlier !== null && receiptHeld(seatDropFolder, earlier, { to: seat.name, root: scene.root, session: scene.session, lead: scene.team.orchestrator }, home,
        claimBindingIn(scene.root, scene.session, seat.name, earlier))) await wakeDelivery(true, 'the signed read receipt is present', earlier);
    }
    const owedFromNotice = owedSendWakeIds(scene.root, scene.session, seat.name);
    const owedWake = (id: string): boolean => isOwedSendWake(seatDropFolder, id, owedFromNotice);
    if (onDemandIdleSeat) {
      const earlyFresh = mail.freshUnread(seatDropFolder, { to: seat.name, root: scene.root, session: scene.session, lead: scene.team.orchestrator });
      if (!waitingForNotice.some((one) => owedWake(one.id)) && !earlyFresh.some((one) => owedWake(one.id))) {
        clearWakeHold(seatDropFolder);
        continue;
      }
    }
    const scope = quotaSeat(scene.root, scene.session, seat);
    const account = accountQuotaHold(home, scope, nowMs);
    const refusal = quotaRefusalOf(home, scope, heldWakeRefusal(scene.dir, scene.session, seat.name));
    if (account !== undefined || refusal !== undefined) {
      if (options.rung?.has(seat.name) !== true && scene.nativeWorking?.has(seat.name) !== true
        && wakePauseOf(pauseState(), seat.name, isLeadSeat(scene, seat.name)) === null) {
        if (account !== undefined) {
          if (accountQuotaProbeDue(account, nowMs)) await probeHeldSeat(scene, seat, { account }, mail, home, nowMs);
        } else if (refusal !== undefined) {
          await probeHeldSeat(scene, seat, { refusal }, mail, home, nowMs);
        }
      }
      continue;
    }
    // A ready endpoint can precede its loaded thread, and saved bindings can outlast an
    // emptied endpoint after restart. Retry only its owned endpoint; keep every binder fence.
    let emptyEndpoint: CodexEmptyEndpoint | undefined;
    let bindingFailure: string | null = null;
    const codexHeld = seat.cli === 'codex' && waitingForNotice.length > 0
      ? readStateShared(scene.dir).sessions[scene.session]?.seats[seat.name] : undefined;
    if (codexHeld?.stage === 'ready' && (scene.nativeHeld?.has(seat.name) === true || !codexHeld.agent_session)
      && inspectRecordedCodexEndpoint(codexHeld.codex_endpoint, codexHeld.presence_binding).kind === 'ok'
      && scene.nativeWorking?.has(seat.name) !== true) {
      const held = codexHeld;
      const bound = await bindCodexSeatThread({ home, root: scene.root, dir: scene.dir, session: scene.session, seat, state: held,
        read: endpoint => (scene.sources.codexThreads ?? (url => readLoadedCodexThreads({ endpoint: url, timeoutMs: CODEX_PREPROBE_TIMEOUT_MS })))(endpoint) });
      if (bound.kind === 'unbound') { emptyEndpoint = bound.screenFallback; bindingFailure = bound.why; }
    }
    const emptyEndpointCurrent = (): boolean => emptyEndpoint !== undefined
      && scene.nativeWorking?.has(seat.name) !== true
      && codexEmptyEndpointCurrent({ home, root: scene.root, dir: scene.dir, session: scene.session, seat }, emptyEndpoint);
    await tendChannelLiveness(scene, seat, key.key, nowMs, home);
    let heldByWord = false;
    // A held seat is not woken: its native presence proves a turn, a person wait, a session end,
    // or a projection this pass cannot trust. The message stays unread and the later report
    // still speaks; no reservation is taken and nothing is typed.
    if (scene.nativeHeld?.has(seat.name) === true && !emptyEndpointCurrent()) {
      // RFC event-comms E3: a lead the presence proves mid-turn is not idle. Every running
      // lead-alarm clock is re-armed here, so the alarm counts from the end of the turn, never
      // from the wake before it. Other holds (a person wait, a gone or untrusted projection) keep
      // the legacy clock. Nothing else happens for a held seat: no wake, no reservation, no key,
      // with one bounded exception: a stamped message nobody acknowledged, past
      // `UNACKED_BUSY_WORD_MS`, at a pane that reads as an empty prompt, is owed its pointer.
      if (isLeadSeat(scene, seat.name) && scene.nativeWorking?.has(seat.name) === true) {
        rearmLeadEpisodes(seatMailDirIn(scene.dir, scene.session, seat.name), scene.now.getTime(), mail.waitingIds(seat.name));
      }
      if (!(await unackedPastBusyWord(scene, seat, mail, home, nowMs))) {
        if (scene.nativeWorking?.has(seat.name) !== true && waitingForNotice.length > 0
          && options.rung?.has(seat.name) !== true
          && wakePauseOf(pauseState(), seat.name, isLeadSeat(scene, seat.name) || isMainOrchestrator(scene.team, seat.name)) === null) {
          const candidate = scene.live.agents.find(agent => agent.name === seat.name);
          const screen = candidate ? passPaneScreen(scene, candidate.pane) : null;
          const kind = screen === null ? 'unknown' : readScreen(seat.cli, screen).kind;
          if (kind === 'idle' || kind === 'unknown') await wakeDelivery(false, bindingFailure === null
            ? 'runtime presence unproven; the screen cannot authorise a wake' : `no bound conversation: ${bindingFailure}`);
        }
        continue;
      }
      heldByWord = true;
    }
    if (options.rung?.has(seat.name) === true) continue;
    // A paused seat, or a seat of a paused team (its lead and the main orchestrator aside), is
    // neither woken nor offered its mail again: the mail stays in the inbox and the first pass
    // after `team resume` serves it. The hold is logged once per pause (src/watch/wake-pause.ts).
    const pausedHold = wakePauseOf(pauseState(), seat.name, isLeadSeat(scene, seat.name) || isMainOrchestrator(scene.team, seat.name));
    if (pausedHold !== null) {
      // TeamCLI's own leftover was already taken out above (`clearOwnLeftovers`): that is not work.
      const waitingNow = mail.unread(seat.name).length;
      if (waitingNow > 0 && firstHoldOfPause(seatMailDirIn(scene.dir, scene.session, seat.name), pausedHold)) {
        logLine(join(scene.root, '.agents'), 'watch', seat.name, wakePauseWords(pausedHold, waitingNow), scene.now);
      }
      continue;
    }
    // E7b (R3.4): the one re-send scheduler, for every stamped record of the seat that is not
    // settled, through the seat's current adapter. The ladders below never see a stamped record.
    const requested = scene.resendStamped === undefined
      ? new Map<string, number>()
      : await resendStampedDrops(scene, seat, key.key, nowMs, onDemandIdleSeat ? owedWake : undefined);
    /** Requests whose wake put a key into the pane but not the pointer line. */
    const keysOnly = new Set<string>();
    // The Claude adapter's seat: its pointer is the attempt, and no walk goes on after it.
    const adapterSeat = claudeAdapterRoot(seat.cli, scene.root, home, seat.webhook !== undefined);
    if (requested.size > 0) {
      const seatDir = seatMailDirIn(scene.dir, scene.session, seat.name);
      const resend = scene.resendStamped;
      settleRequested = async () => {
        for (const [id, attempt] of requested) {
          if (keysOnly.has(id)) {
            noteAttemptOutcome(seatDir, id, attempt, { copy: null, via: null });
            continue;
          }
          if (adapterSeat) {
            withdrawAttempt(seatDir, id, attempt);
            continue;
          }
          let via: string | null = null;
          try {
            via = resend === undefined ? null : await resend(seat, seatDir, id, () => false, 'typed');
          } catch {
            via = null;
          }
          if (via === null || via === TYPED_REQUESTED) withdrawAttempt(seatDir, id, attempt);
          else noteAttemptOutcome(seatDir, id, attempt, { copy: null, via });
        }
        requested.clear();
      };
    }
    /** The pointer line was written with its token: it names every message waiting at the seat,
     *  so each request it covers is a re-send now. The pointer carries no copy: the read it names
     *  numbers each copy as it serves the body. A request for a message read since the folder was
     *  listed is not among `ids`: it is settled when the loop moves on. */
    const confirmRequested = (ids: readonly string[], at: string): void => {
      const seatDir = seatMailDirIn(scene.dir, scene.session, seat.name);
      for (const id of ids) {
        const attempt = requested.get(id);
        if (attempt === undefined) continue;
        requested.delete(id);
        noteAttemptOutcome(seatDir, id, attempt, { copy: null, via: 'typed' });
        const payload = payloadOf(seatDir, id, home);
        if (payload !== null) {
          appendHistory(scene.team.project, scene.root, home, {
            ts: at, from: payload.from, to: seat.name, body: payload.body, id, thread: payload.thread,
            outcome: 'awaiting receipt', note: POINTER_RESENT_NOTE, via: 'typed',
          });
        }
        scene.say(`${seat.name}: message ${id} is not acknowledged; offered again on the typed (one pointer line for every waiting message)`, false);
      }
    };
    /** What a typed wake that carried the pointer did: the line written (the re-send of every
     *  request it covers), only other keys (counted, fenced), or no key at all (settled by the walk
     *  going on). */
    const settleTypedRequest = (ids: readonly string[], typed: { typed: boolean; tries: number; lineWritten?: true } | null | undefined, tokened: boolean, at: string): void => {
      if (ids.length === 0 || typed === null || typed === undefined) return;
      // The pointer line written and submitted (an Enter, or the agent prompt), with its token.
      if (typed.lineWritten === true && typed.tries > 0 && tokened) confirmRequested(ids, at);
      else if (typed.typed) for (const id of ids) keysOnly.add(id);
    };
    // The seat's own retry, read from its profile and its file word. Off keeps today's
    // drop-file typed leg, whose writer refuses in every real binding.
    const retry = watchRetryOf(seat, onDemandIdleSeat);
    const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
    const context: StatusContext = { to: seat.name, root: scene.root, session: scene.session, lead: scene.team.orchestrator };
    const unread = mail.unread(seat.name);
    // The folder as it is now, not only as the scan saw it. A message that landed after the
    // scan is in none of the pass's lists, and a pass on a big tree can outlast the window, so
    // it would wait a whole sweep. The look lists the folder's names and opens only the records
    // this pass has not read yet (the pass's reader answers the others), and it runs for every
    // seat: an empty list, or a list the webhook empties, is no reason not to see a late message.
    const fresh = mail.freshUnread(dropDir, context);
    // A lead is woken from unread mail whatever its delivery order is, including drop only.
    const leadSeat = isLeadSeat(scene, seat.name);
    // A lead's clocks for messages settled since are removed, so no pass tends them again.
    const waiting = leadSeat ? mail.waitingIds(seat.name) : undefined;
    if (waiting !== undefined) rearmLeadEpisodes(dropDir, null, new Set([...waiting, ...fresh.map((one) => one.id)]));
    // A box holding exactly a line TeamCLI typed (the exit text of a typed stop, an own wake line)
    // is its own leftover, never a person's draft. A seat with no mail has it cleared here, once
    // and logged once; a seat with mail has it taken out by the wake below, before any new line.
    if (unread.length === 0 && fresh.length === 0) {
      clearWakeHold(dropDir);
      continue;
    }
    // The seat's class is read only for a seat something waits at: the window is the one its
    // delivery class earns, and a seat with nothing unread costs no read.
    const leadWindow = scene.team.watch.leadUnreadAfter;
    const unreadAfter = leadSeat && typeof leadWindow === 'number' ? leadWindow : windowForSeat(options, seat);
    // RFC event-comms E2: the seat's current launch brief, once its claim says the seat is ready,
    // is offered on the first pass that sees it unread: no unread window. It goes through this
    // same guarded wake below (live pane, seat lock, delivery order, human and policy rules) and
    // its pointer trigger, never a body of its own; a lost ready changes nothing, the window
    // applies again to every other message.
    const readyBrief = (() => {
      const claim = currentClaimIn(scene.root, scene.session, seat.name);
      return claim !== null && claim.stage === 'ready' ? claim.id : null;
    })();
    const windowOf = (id: string): number => (id === readyBrief ? 0 : unreadAfter);
    // Older lead recovery mistook a bus announcement for socket delivery. Antigravity has no
    // socket push adapter: only this exact sent/socket marker is not a wake. Keep reservations,
    // reads and every other delivery proof intact. The marker is replaced only under the seat
    // lock below, after the normal screen and unread checks; a report is not a wake either.
    const announcementOnly = (id: string): boolean => {
      if (!leadSeat || seat.cli !== 'antigravity' || retry === null) return false;
      const marker = wakeMarkOf(dropDir, id);
      return marker?.state === 'sent' && marker.evidence === 'socket';
    };
    const scanned = new Set(unread.map((one) => one.id));
    // A seat a busy word holds is reached only by the re-send scheduler's pointer: the legacy
    // ladders below keep their rule and type nothing for it.
    const due = heldByWord ? [] : unread
      .filter((message) => !stampedRecord(dropDir, message.id, mail)
        && (!onDemandIdleSeat || owedWake(message.id))
        && dueForWake(dropDir, message, nowMs, windowOf(message.id), retry === null ? null : retry.tries, pendingOwned, announcementOnly(message.id), owedWake(message.id)));
    // A message the scan did not list is new here, and it is due now if its window has passed.
    // One the cascade would take by webhook waits for the pass that reaches the webhook first:
    // this pass types no line ahead of a leg it has not walked for the message.
    const arrived = heldByWord ? [] : fresh.filter((one) => !scanned.has(one.id)
      && !stampedRecord(dropDir, one.id, mail)
      && (!onDemandIdleSeat || owedWake(one.id))
      && dueForWake(dropDir, one, nowMs, windowOf(one.id), retry === null ? null : retry.tries, pendingOwned, announcementOnly(one.id), owedWake(one.id))
      && !(seat.webhook !== undefined && webhookNext(seat, linesNow().get(one.id))));
    if (leadSeat && !heldByWord) {
      const pending = [...unread];
      for (const one of fresh) {
        if (!pending.some((item) => item.id === one.id)) pending.push(one);
      }
      pending.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
      const oldest = pending[0];
      if (oldest !== undefined) {
        // The lead's own status in this pass's live snapshot: a lead seen working is mid-turn, and
        // its alarm waits. Only the snapshot is read here (no extra pane or status read), so the
        // wake below takes exactly the reads it took before.
        const leadAgents = scene.live.agents.filter((agent) => agent.name === seat.name);
        const leadAgent = leadAgents.length === 1 ? leadAgents[0] : undefined;
        const leadFrame = leadAgent === undefined ? null : passPaneScreen(scene, leadAgent.pane);
        // Status already recognises foreground and background turns independently of the
        // host's word. Use that same positive evidence to re-arm the unread clock too.
        const leadWorking = leadAgent !== undefined && (leadAgent.status === 'working'
          || scene.nativeWorking?.has(seat.name) === true
          || (leadFrame !== null && (readScreen(seat.cli, leadFrame).kind === 'working'
            || hasBackgroundWork(seat.cli, leadFrame, { agentCounts: false }))));
        // The clock starts once the oldest message is past its window, whatever route this pass
        // takes or cannot take: a dead channel's re-offer, a held-drop marker the retry owns, or a
        // pane no pointer may reach all leave the typed wake below unreached, and the lead must
        // not be left with no alarm. A lead seen working re-arms it instead.
        const age = nowMs - Date.parse(oldest.ts);
        const due = Number.isFinite(age) && age >= windowOf(oldest.id) * 1000;
        noteLeadEpisode(scene, seat.name, dropDir, oldest.id, nowMs, due, leadWorking);
      }
    }
    // A Claude seat has no typed wake of its own, so without this a message its channel push or
    // its socket did not get read sat "pull-only" until the seat's next turn: the watch re-offers
    // it on the event legs, channel push then socket, on the typed wake's slow ladder.
    if (!heldByWord && seat.cli === 'claude-code' && retry === null && !(adapterSeat && requested.size > 0)) {
      const candidates = [...unread];
      for (const one of fresh) if (!candidates.some((item) => item.id === one.id)) candidates.push(one);
      const reoffered = await reofferOnEventLegs(scene, seat, dropDir, candidates, nowMs, unreadAfter, home, pendingOwned);
      if (reoffered) continue;
    }
    // The owner's pane takes no ordinary wake on any floor: its one typed route is the last-resort
    // pointer, under the shared check. No path below this line runs for it.
    if (isMainOrchestrator(scene.team, seat.name)) {
      if (!heldByWord) await offerLastResortPointer(scene, seat, dropDir, context, [...unread, ...fresh.filter((one) => !scanned.has(one.id))], nowMs, home, linesNow);
      continue;
    }
    // The re-send scheduler's typed requests (E7b): stamped records its walk stopped at the typed
    // leg for. They take this pass's typed wake whatever the legacy windows say.
    const requestedDue = [...unread, ...fresh.filter((one) => !scanned.has(one.id))]
      .filter((one) => requested.has(one.id) && (!onDemandIdleSeat || owedWake(one.id)));
    if (due.length === 0 && arrived.length === 0 && requestedDue.length === 0) continue;
    // The cascade's next leg below the one the send's walk took, per message: the adapter is
    // tried before any pane is looked for, because a post is no keystroke and needs none. A
    // message whose walk moves on stays due for the typed line below, with the failed leg kept
    // for its history line; a message the bus is posting is left for a later pass, unmarked.
    let typedDue = [...requestedDue, ...due];
    const failedWebhook = new Map<string, string>();
    if (seat.webhook !== undefined) {
      const lines = linesNow();
      typedDue = [...requestedDue];
      for (const message of due) {
        if (!webhookNext(seat, lines.get(message.id))) {
          typedDue.push(message);
          continue;
        }
        const payload = payloadOf(dropDir, message.id, home);
        if (payload === null) {
          typedDue.push(message);
          continue;
        }
        const woke = await wakeByWebhook(
          scene,
          seat,
          seat.webhook,
          dropDir,
          message,
          payload,
          scene.now.toISOString(),
          lines.get(message.id)?.via === 'webhook',
          leadSeat
            ? () => receiptHeld(
              dropDir,
              message.id,
              context,
              home,
              claimBindingIn(scene.root, scene.session, seat.name, message.id),
            )
            : undefined,
        );
        if (woke.outcome === 'next') {
          if (woke.failed !== undefined) failedWebhook.set(message.id, woke.failed);
          typedDue.push(message);
        }
      }
      // The posts above took time, and a message that landed while they ran is in no list this
      // pass took. With the webhook leaving nothing to type, the folder's names are read once
      // more, after the posts, before the seat is left to a later pass; only an unseen id is
      // opened, and one the cascade would take by webhook waits for that leg as before.
      if (typedDue.length === 0) {
        const after = mail.freshUnread(dropDir, context);
        const late = after.filter((one) => !scanned.has(one.id)
          && !stampedRecord(dropDir, one.id, mail)
          && (!onDemandIdleSeat || owedWake(one.id))
          && dueForWake(dropDir, one, nowMs, windowOf(one.id), retry === null ? null : retry.tries, pendingOwned, announcementOnly(one.id), owedWake(one.id))
          && !(seat.webhook !== undefined && webhookNext(seat, linesNow().get(one.id))));
        if (late.length === 0) continue;
      }
    }
    // A typed line that follows a webhook the walk tried names the leg that did not take the
    // send, so the history line reads as the walk it was (ADR message-path, D2).
    const failedLeg = (id: string): { failed?: string[] } => {
      const reason = failedWebhook.get(id);
      return reason === undefined ? {} : { failed: [reason] };
    };
    const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
    const agent = agents.length === 1 ? agents[0] : undefined;
    const owner = proofOwner(scene);
    const linuxGrok = seat.cli === 'grok' && owner?.grok !== undefined;
    const held = linuxGrok ? pauseState()?.sessions[scene.session]?.seats[seat.name] : undefined;
    const grok = held?.launched?.grok;
    if (linuxGrok && (grok === undefined || held?.stage !== 'ready' || retry === null)) continue;
    const found = linuxGrok ? held?.pane : agent?.pane;
    const pane = found === scene.ownPane ? undefined : found;
    if (pane === undefined) continue;
    const status = passPaneStatus(scene, pane, agent?.pane === pane ? agent.status : undefined);
    const ownsWakePane = async (conversationFallback = false, refused?: (why: string) => void): Promise<boolean> => {
      if (emptyEndpoint !== undefined && !emptyEndpointCurrent()) { refused?.('the empty endpoint proof changed before the key'); return false; }
      if (accountQuotaHold(home, quotaSeat(scene.root, scene.session, seat), nowMs) !== undefined) return false;
      if (grok === undefined || owner === undefined) {
        return paneStillSeats(scene, seat.name, pane, seat.cli === 'antigravity' ? 'anchored' : conversationFallback, refused);
      }
      try {
        const current = readStateShared(scene.dir).sessions[scene.session]?.seats[seat.name];
        const loaded = readTeamConfig(scene.root, { home });
        const declared = loaded.ok ? loaded.team.seats.find((one) => one.name === seat.name) : undefined;
        if (declared?.cli !== 'grok' || declared.human === true || declared.stopped === true
          || (loaded.ok && isMainOrchestrator(loaded.team, seat.name))) {
          refused?.('the Grok pane is protected now');
          return false;
        }
        const proof = scene.proofReadOptions !== undefined && scene.sources.keyOwnerAsync !== undefined
          ? await grokWakePaneProofAsync(current, grok, seat.name, pane, scene.session, owner as AsyncTypedPaneSources)
          : grokWakePaneProof(current, grok, seat.name, pane, scene.session, owner as TypedPaneSources);
        if (!proof.ok) refused?.(proof.why);
        return proof.ok;
      } catch {
        refused?.('the recorded Grok pane identity cannot be read');
        return false;
      }
    };
    const shown = await passPaneScreenAsync(scene, pane);
    // A box that cannot be read is not typed into. The delivery below reads it again; this is
    // only the pass's own look, so a dialog is never entered and a busy seat is not nudged.
    if (shown === null) {
      const unread = readSeatBlock({ cli: seat.cli, screenText: null });
      const why = unread.blocked ? formatSeatBlocked(unread) : 'seat blocked (screen unreadable)';
      recordWakeHold(dropDir, { kind: 'screen', reason: why, at: scene.now.toISOString() });
      await wakeDelivery(false, why);
      continue;
    }
    // A wall past its own reset takes one wake, and this pass reads the pane without it. The wake
    // is spent at its first key (`spendLimitWake`); once it ran, the wall holds as it did before.
    const limits = limitContextOf(scene.dir, scene.session, seat.name, nowMs, seat.vendor);
    const shownReading = readScreen(seat.cli, shown);
    const past = shownReading.kind === 'rate limit' && shownReading.reset !== null
      && limitStateOf(seat.cli, shown, shownReading, limits) === 'unproven'
      && limits.woken?.wall !== wallOf(shownReading.reset, limits)
      ? shownReading.reset : undefined;
    const screen = past === undefined ? shown : pastWall(seat.cli, shown, past);
    const spendLimitWake = (): boolean => past === undefined || claimLimitWake(dropDir, wallOf(past, limits), nowMs);
    // The screen is classified before the host's status word is consulted. An unrecognised
    // screen is the one reading the lead is owed once the message is due, and a host word that
    // is not idle or done must never keep it from being said: a seat behind an unrecognised
    // prompt whose host word was `unknown` was never reported, and its messages were lost in
    // silence. A recognised screen still meets the status rule below.
    // The wake shares status/watch's busy reading, including a working row above queued input.
    const reading = readScreen(seat.cli, screen);
    const kind = reading.kind;
    // A wall or a provider error holds the wake (the gate below types into an idle box only); the
    // hold is logged once while it lasts, and an idle or unsent box ends it.
    const heldBy = heldScreenKey(reading);
    if (heldBy !== null) {
      const heldBlock = readSeatBlock({ cli: seat.cli, screenText: screen, screen: reading, limits });
      if (heldBlock.blocked) {
        recordWakeHold(dropDir, { kind: 'screen', reason: formatSeatBlocked(heldBlock), at: scene.now.toISOString() });
      }
      if (firstHold(dropDir, heldBy)) logLine(join(scene.root, '.agents'), 'watch', seat.name, wakeScreenWords(reading, fresh.length), scene.now);
      continue;
    }
    // Past a reset the wake goes to an empty box only, on every typed path: text under the old
    // refusal is nobody's to clear, the lead's legacy path included.
    if (past !== undefined && kind !== 'idle') continue;
    if (kind === 'idle' || kind === 'unsent') endHold(dropDir);
    // A busy word past its bound (`UNACKED_BUSY_WORD_MS`): a screen that reads as an empty idle
    // prompt outranks the word for the pointer a stamped message is owed, and for nothing else.
    // A `blocked` word is never outranked: it can name a dialog the screen reading has not placed.
    const pastBusyWord = adapterSeat && kind === 'idle' && status !== 'blocked'
      && requestedDue.some((one) => nowMs - Date.parse(one.ts) >= UNACKED_BUSY_WORD_MS);
    if (heldByWord && !pastBusyWord) continue;
    const pointerOnly = heldByWord || (pastBusyWord && status !== 'idle' && status !== 'done');
    if (kind === 'unknown') {
      const unknownBlock = readSeatBlock({ cli: seat.cli, screenText: screen, screen: reading, limits });
      if (unknownBlock.blocked) {
        recordWakeHold(dropDir, { kind: 'screen', reason: formatSeatBlocked(unknownBlock), at: scene.now.toISOString() });
      }
      await wakeDelivery(false, 'screen unknown: the profile cannot classify its prompt');
      // The capture request, once per episode, beside the per-message blocked report below: the
      // lead learns the seat needs a capture even when no message is due for that report yet.
      noteUnrecognisedScreen({ dropDir, root: scene.root, session: scene.session, home, seat: seat.name, pane, lead: scene.team.orchestrator !== '' ? scene.team.orchestrator : scene.team.operator, at: scene.now });
      await reportBlockedScreenToLead(scene, seat, pane, dropDir, context, typedDue, unreadAfter, kind, failedLeg, home);
      continue;
    }
    // A screen the profile places again ends the episode.
    clearUnrecognisedScreen(dropDir);
    // A profile the terminal host cannot report faithfully names its own screen as the seat's
    // state, so the typed retry trusts that reading rather than the host's word; the drop-file
    // leg keeps its own status rule. The typed wake reads the box twice itself, and only an empty
    // idle prompt at both reads lets it type. A box that already holds exactly this wake's line
    // is submitted below; any other draft is left, so a draft is still never typed over.
    //
    // A scrolled-back pane is the same trust one step narrower: herdr does not read the CLI's
    // scroll-back footer as an idle prompt, so its word can be `unknown` for a pane sitting at
    // its own prompt behind the scroll. Only the typed retry may act on that reading (it sends
    // the return key and reads the box again); a word of working or blocked still refuses it,
    // and every other screen keeps the plain status rule.
    const scrolledWake = retry !== null && (kind === 'scroll back' || kind === 'feedback survey') && status !== 'working' && status !== 'blocked';
    // herdr can carry the previous working status over the idle composer too. The wake
    // still requires two fresh idle reads and re-proves the recorded launch before each key.
    const grokIdle = linuxGrok && kind === 'idle' && (status === null || status === 'unknown' || status === 'working');
    if ((retry === null || !herdrUnreliable(seat.cli)) && status !== 'idle' && status !== 'done' && !grokIdle && !scrolledWake && !pastBusyWord) {
      recordWakeHold(dropDir, {
        kind: 'status',
        reason: `terminal host status is ${status ?? 'unreadable'} (screen ${kind})`,
        at: scene.now.toISOString(),
      });
      continue;
    }
    // A pane scrolled back over its transcript, or at a post-turn feedback survey the profile
    // skips once, is handled by the typed retry alone: that wake sends the profile's single key
    // and reads the box again. The drop-file leg types into no screen but the visible composer.
    const seatBlock = readSeatBlock({
      cli: seat.cli,
      screenText: screen,
      screen: reading,
      limits,
      allowFeedbackSurveySkip: retry !== null && screenData(seat.cli)?.feedbackSurvey?.skipKey !== undefined,
    });
    if (seatBlock.blocked) {
      recordWakeHold(dropDir, {
        kind: 'screen',
        reason: formatSeatBlocked(seatBlock),
        at: scene.now.toISOString(),
      });
      continue;
    }
    if (kind !== 'idle' && kind !== 'unsent' && !(retry !== null && (kind === 'scroll back' || kind === 'feedback survey'))) {
      recordWakeHold(dropDir, {
        kind: kind === 'working' ? 'working' : 'screen',
        reason: kind === 'working' && reading.background === true
          ? 'screen working with a background task running'
          : `screen ${kind}`,
        at: scene.now.toISOString(),
      });
      continue;
    }
    const lock = acquireSeatLock(scene.dir, scene.session, seat.name);
    if (!('release' in lock)) continue;
    try {
      if (isBareShellPane(scene.dir, scene.session, seat.name, passPaneProcesses(scene, pane))) continue;
      // An earlier wake's own line still in the box blocks every later wake, and a person's next
      // words would join it. Exactly that line comes out; the next pass wakes on the empty box.
      // The main orchestrator never reaches this point: its pane has only the last-resort line.
      const tookOutLeftover = async (lines: readonly string[]): Promise<boolean> => {
        // No key ever goes into a person's pane or the main orchestrator's.
        if (lines.length === 0 || seat.human === true || isMainOrchestrator(scene.team, seat.name)) return false;
        const clearing = {
          beforeEachKey: () => ownsWakePane(adapterSeat),
          claim: (one: string) => claimLineClear(dropDir, one),
          emptyRows: true as const,
          exitClear: true as const,
        };
        const leftover = scene.sources.clearWakeLine !== undefined
          ? await scene.sources.clearWakeLine(pane, seat.cli, scene.session, lines, clearing)
          : await clearLeftoverWake(leadWakeHost(scene, pane), pane, seat.cli, lines, clearing);
        if (leftover === null) return false;
        if (leftover.repeat === true) return true;
        if (leftover.removed || !leftover.pressed) settleLineClear(dropDir);
        scene.say(`${seat.name}: an earlier wake line was still in its box: ${leftover.note}`, false);
        logLine(join(scene.root, '.agents'), 'watch', seat.name, `leftover wake line: ${leftover.note}`, scene.now);
        return true;
      };
      const ownPointer = kind === 'unsent' ? ownPointerInBox(seat.cli, seat.name, screen) : null;
      if (kind === 'unsent' && seat.human !== true
        && await tookOutLeftover([
          ...(ownPointer === null ? [] : [ownPointer]),
          ...sentWakeLines({ root: scene.root, session: scene.session, seat: seat.name, incarnation: seatIncarnation(scene.dir, scene.session, seat.name, pane) }, home),
          // A typed stop's exit text left unsent is TeamCLI's own too (src/watch/own-box.ts).
          ...(profileFor(seat.cli)?.exit == null ? [] : [profileFor(seat.cli)!.exit!]),
        ])) continue;
      // The oldest due message that verifies supplies the audit: the read the trigger names
      // serves the whole folder, and the history line says which message the wake was for. A
      // message that does not verify cannot be read, so it neither earns a wake nor spends one,
      // and a message whose wake is already reserved is a spent attempt of its own: it is not
      // woken again, and it does not stand in the way of the messages behind it.
      // A receipt that landed after the pass listed the folder is the read itself: the folder is
      // read again under the seat's lock, so an already-read message is not reminded. The same
      // look finishes the pass's listing rather than only narrowing it, with the webhook rule
      // above: a message that landed even after the look at the wake step is new under the lock
      // and is woken by this pass instead of waiting for the next one. The pass's reader already
      // holds every record it read, so only the new names are opened.
      const freshNow = mail.freshUnread(dropDir, context);
      const unreadNow = new Set(freshNow.map((one) => one.id));
      const arrivedNow = pointerOnly ? [] : freshNow.filter((one) => !scanned.has(one.id)
        && !stampedRecord(dropDir, one.id, mail)
        && (!onDemandIdleSeat || owedWake(one.id))
        && dueForWake(dropDir, one, nowMs, windowOf(one.id), retry === null ? null : retry.tries, pendingOwned, announcementOnly(one.id), owedWake(one.id))
        && !(seat.webhook !== undefined && webhookNext(seat, linesNow().get(one.id))));
      const wakeable = [
        ...typedDue.filter((one) => (!pointerOnly || requested.has(one.id)) && unreadNow.has(one.id)
          && (!existsSync(wakePath(dropDir, one.id)) || announcementOnly(one.id))),
        ...arrivedNow,
      ];
      // The cap below limits typing again for the same unread mail. Mail the last line did not
      // cover always earns a line, so it is what this wake is for: an older message's own attempt
      // fence then cannot keep the new one waiting. With nothing new, the oldest stands as before.
      const isNew = newSinceLastLine(dropDir);
      const verified = wakeable.map((message) => ({ message, payload: payloadOf(dropDir, message.id, home) }))
        .filter((one) => one.payload !== null);
      const oldestVerified = verified[0];
      const audited = verified.find((one) => isNew(one.message)
        && requested.has(one.message.id) === requested.has(oldestVerified!.message.id)) ?? oldestVerified;
      if (audited === undefined || audited.payload === null) continue;
      const newMail = wakeable.some(isNew);
      // A re-send or a backlog's wake is the pointer only: one line for every message waiting at the
      // seat, with the count and the read that serves them all (`pointerLine`), never a line per
      // message and never a word a sender wrote. Every request the pass holds for a message still
      // waiting is carried by it.
      const pointerIds = requested.has(audited.message.id)
        ? wakeable.filter((one) => requested.has(one.id)).map((one) => one.id)
        : [];
      const batch = pointerIds.length > 0 || wakeable.length > 1;
      // The Claude adapter's pointer (§2.4) is that same line, typed under its own guards below.
      const adapterPointer = adapterSeat && batch;
      // The wake's header names the sender the signed record carries, resolved through this
      // home's registries. A sender that cannot be pinned is not typed nameless: the message
      // stays unread, its reservations are never taken, and the report pass says why.
      const sender = batch ? null : wakeTrigger(audited.payload, home, { root: scene.root, session: scene.session, team: scene.team }, scene.now, wordsNow());
      if (!batch && sender === null) continue;
      // A socket delivery's re-wake names the message the frame carried: answer it or ack it
      // (ADR `message-path`, D3). Any other message keeps the profile's read sentence.
      const wakeHint = linesNow().get(audited.message.id)?.via === 'socket' ? socketWakeHint(audited.message.id) : undefined;
      const line = batch || linuxGrok
        ? pointerLine(freshNow.length, seat.name, typedWakeMaxFor(seat.cli))
        : sender === null
          ? null
          : readTriggerLine(seat.name, scene.session, sender, seat.cli, wakeHint);
      if (line === null) continue;
      // A lead whose profile declares a typed wake takes the same seam as any other seat: the raw
      // writers stay refused. It types only into an empty idle prompt, so it never answers a
      // dialog and never works around text in the box.
      const leadSeam = leadSeat && !adapterPointer && retry !== null && seat.human !== true && scene.sources.typedWake !== undefined;
      // A floor that records no attempt leaves no list of sent lines, so an earlier wake's line is
      // known by its exact form here, before the draft rule below could keep it as a person's.
      if (kind === 'unsent' && seat.human !== true && (leadSeam || !boxHoldsText(seat.cli, line, screen))) {
        const drawn = captureDraft(seat.cli, screen);
        const own = 'text' in drawn && isOwnWakeLine(drawn.text, seat.name, () => freshNow.flatMap((one) => {
          const unread = payloadOf(dropDir, one.id, home);
          const from = unread === null ? null : wakeTrigger(unread, home, { root: scene.root, session: scene.session, team: scene.team }, scene.now, wordsNow());
          if (from === null) return [];
          return [readTriggerLine(seat.name, scene.session, from, seat.cli), readTriggerLine(seat.name, scene.session, from, seat.cli, socketWakeHint(one.id))]
            .filter((text): text is string => text !== null);
        }));
        if (own && await tookOutLeftover([drawn.text])) continue;
      }
      if (leadSeam && kind !== 'idle') continue;
      // The typed retry submits a box that already holds exactly its line, and leaves every
      // other draft. A lead's draft is the exception the delivery below can keep: it copies
      // the text and puts it back, and types nothing when it cannot. The typed-wake seam has
      // no restore, so it is not used while that draft is there.
      const preserveDraft = leadSeat && !adapterPointer && kind === 'unsent' && !boxHoldsText(seat.cli, line, screen);
      if (!preserveDraft && (retry !== null || adapterPointer) && kind === 'unsent' && !boxHoldsText(seat.cli, line, screen)) continue;
      // The reservations go down before the line is typed. A crash after Enter can leave no other
      // trace, so the marker is what makes the wake single-writer: one that is already there is an
      // earlier attempt whose effect is unknown, and no second line is typed for it.
      const at = scene.now.toISOString();
      const reserved: string[] = [];
      const take = (id: string): boolean => {
        if (announcementOnly(id)) {
          // Preserve eligibility if a later attempt gate or cap holds before the seam runs.
          // Zero records that no wake was attempted; it spends neither a key nor a retry.
          if (wakeTryOf(dropDir, id) === null) recordWakeTry(dropDir, id, {
            tries: 0, typed: false, next_at: at, reason: 'the earlier event announcement did not wake the seat',
          });
          if (wakeTryOf(dropDir, id) === null) return false;
          release(wakePath(dropDir, id));
        }
        if (!reserve(wakePath(dropDir, id), { id, at, state: 'reserved' })) return false;
        reserved.push(id);
        return true;
      };
      if (!take(audited.message.id)) continue;
      if (leadSeat) noteLeadEpisode(scene, seat.name, dropDir, audited.message.id, nowMs, true);
      for (const one of wakeable) {
        if (one.id !== audited.message.id) take(one.id);
      }
      const { message, payload } = audited;
      // A receipt for the seat's current brief counts only under that claim: the reading that
      // found this message unread applied the same binding, so a stale receipt of an earlier
      // delivery cannot become the wake's read here.
      const receipt = (): boolean => verifiedWakeRead({ home, root: scene.root, session: scene.session, seat: seat.name, id: message.id });
      // The `wake-limit` policy, for every retry that would type: new mail is never held, and a
      // line held back is recorded with the value in force for the reports and `team status`.
      const heldByLimit = (): boolean => {
        if (newMail) return false;
        const limit = wakeLimitOf(home, scene.root, scene.team, seat.name, scene.now);
        if (limit.value === 'off' || typedLinesWithinHour(dropDir, nowMs) < limit.value) return false;
        for (const id of reserved) release(wakePath(dropDir, id));
        const words = wakeLimitWords(limit);
        if (wakeHoldOf(dropDir, nowMs) === null) logLine(join(scene.root, '.agents'), 'watch', seat.name, `${words} held a wake line back`, scene.now);
        noteTypedLine(dropDir, nowMs, true, [], limit);
        scene.say(`${seat.name}: ${words} is reached; no wake line was typed this pass, ${String(freshNow.length)} unread message${freshNow.length === 1 ? ' waits' : 's wait'}`, false);
        return true;
      };
      // Only a legacy event lead uses the bus-first fallback. A lead on the guarded typed seam
      // takes the ordinary retry below: an announcement acknowledged by the bus, even with no
      // CLI consumer, cannot replace its agent prompt or spend the message's one wake.
      // The Claude adapter's pointer, a lead's included, takes the guarded typed seam below (its
      // gate, attempt record and hourly cap), never the lead's legacy fallback.
      if (leadSeat && !adapterPointer && !leadSeam) {
        let pushed = false;
        // The Claude adapter §1: no lead socket nudge on an E7b-active root.
        if (!adapterPointer && !socketSuppressed(scene.root, home)) try {
          pushed = (await nudgeBus(scene.root, {
            session: scene.session,
            seat: seat.name,
            record_id: message.id,
          }, { deadlineMs: 300, home })).kind === 'nudged';
        } catch {
          pushed = false;
        }
        // The lead's legacy typed fallback is under the same wake-attempt fence (rfc-event-comms
        // §5, E6): the gate first, then `emitted` before its first key of any kind.
        const leadScope = { root: scene.root, session: scene.session, seat: seat.name, incarnation: seatIncarnation(scene.dir, scene.session, seat.name, pane) };
        const leadTarget = { msg_id: message.id, seq: queuePlaceOf(dropDir, message.id)?.seq ?? null };
        const leadGate: GateOutcome = pushed ? { kind: 'open', enforced: false, create: 'none' } : attemptGate(leadScope, leadTarget, home, {
          settled: (id) => id === message.id ? receipt() : false,
          scrollback: () => passPaneScreen(scene, pane),
        });
        const leadHandle = pushed || leadGate.kind === 'blocked' ? null : prepareAttemptAs(leadScope, leadTarget, home, leadGate.create, undefined,
          (token) => (leadGate.kind === 'open' && leadGate.create === 'enforce' ? `${line} ${tokenText(token)}` : line));
        const leadBlocked = leadGate.kind === 'blocked' || (leadHandle === null && leadGate.kind === 'open' && leadGate.create === 'enforce');
        if (leadBlocked) scene.say(`${seat.name}: ${leadGate.kind === 'blocked' ? leadGate.why : 'the wake attempt could not be recorded'}; no wake line was typed`, false);
        const leadLine = leadHandle !== null && leadGate.kind === 'open' && leadGate.create === 'enforce' ? `${line} ${tokenText(leadHandle.attempt.token)}` : line;
        const typed = pushed || leadBlocked
          ? null
          : await deliverLeadTypedWake(leadWakeHost(scene, pane), pane, leadLine, seat.cli, {
              receipt,
              now: () => scene.now.getTime(),
              dropPath: liveRecordPath(dropDir, message.id),
              seatDir: join(scene.dir, 'seats', seat.name),
              log: (kept) => logLine(join(scene.root, '.agents'), 'watch', seat.name, kept, scene.now),
              // The shared typed path's proof before every key; the attempt's `emitted` before
              // the first.
              beforeEachKey: () => ownsWakePane(),
              beforeFirstKey: () => spendLimitWake() && (leadHandle === null || leadHandle.emit()),
              reportLine: true,
              ...(past === undefined ? {} : { past }),
            });
        if (typed !== null) {
          leadHandle?.settle(typed);
          if (!typed.deferred || typed.typed) await wakeDelivery(typed.delivered, typed.reason, message.id);
        }
        settleTypedRequest(pointerIds, typed, leadLine !== line, at);
        // Every lead wake outcome is one line with its reason: a typed wake the module could not
        // confirm is told here, and only a confirmed one is told as delivered below.
        const undelivered = !pushed && typed !== null && !typed.delivered;
        if (undelivered && !typed.typed) scene.say(`${seat.name}: a message from ${payload.from} was unread and the typed wake line was not delivered (${typed.reason})`, false);
        if (!pushed && (typed === null || !typed.typed)) {
          for (const id of reserved) release(wakePath(dropDir, id));
          continue;
        }
        const read = receipt();
        const via = pushed ? 'socket' as const : 'typed' as const;
        if (read) {
          appendHistory(scene.team.project, scene.root, home, {
            ts: at,
            from: payload.from,
            to: seat.name,
            body: payload.body,
            id: message.id,
            thread: payload.thread,
            outcome: 'delivered (read)',
            via,
            ...failedLeg(message.id),
          });
          scene.say(`${seat.name}: a message from ${payload.from} was unread and was read on the wake (receipt)`, false);
        } else {
          appendHistory(scene.team.project, scene.root, home, {
            ts: at,
            from: payload.from,
            to: seat.name,
            body: payload.body,
            id: message.id,
            thread: payload.thread,
            outcome: 'awaiting receipt',
            ...(typed?.reason === undefined ? {} : { note: typed.reason }),
            via,
            ...failedLeg(message.id),
          });
          scene.say(
            undelivered
              ? `${seat.name}: a message from ${payload.from} was unread and its typed wake line was not confirmed (${typed!.reason}); it counts when the read receipt appears`
              : `${seat.name}: a message from ${payload.from} was unread and one wake was delivered; it counts when the read receipt appears`,
            false,
          );
        }
        for (const id of reserved) {
          mark(wakePath(dropDir, id), { id, at, state: read ? 'read' : 'sent', evidence: pushed ? 'socket' : 'typed-wake' });
        }
        continue;
      }
      // The seat's profile declares a typed wake and its retry is on: the watch types the same
      // wake a send types, through the one seam that carries the module (src/send/typed-wake.ts).
      // That wake is delivered only when the profile's working screen showed; a refused or
      // failed attempt gives its reservations back, so it never spends the message's one wake.
      if ((retry !== null || adapterPointer) && !preserveDraft) {
        // One pane takes at most the `wake-limit` policy's typed lines an hour from this retry,
        // whatever number of messages wait; `off` lifts only this count.
        if (scene.sources.typedWake !== undefined && heldByLimit()) continue;
        // The wake-attempt fence (rfc-event-comms §5, E6): an attempt whose keys may have landed
        // and that nothing confirmed is never retyped; it resolves only on a read, its token in
        // the scrollback, or a new seat incarnation. Dark roots write the states in shadow only.
        const attemptScope = { root: scene.root, session: scene.session, seat: seat.name, incarnation: seatIncarnation(scene.dir, scene.session, seat.name, pane) };
        const attemptTarget = { msg_id: message.id, seq: queuePlaceOf(dropDir, message.id)?.seq ?? null };
        const gate: GateOutcome = scene.sources.typedWake === undefined
          ? { kind: 'open', enforced: false, create: 'none' }
          : attemptGate(attemptScope, attemptTarget, home, {
              settled: (id) => id === message.id ? receipt() : false,
              scrollback: () => passPaneScreen(scene, pane),
            });
        if (gate.kind === 'blocked') {
          for (const id of reserved) release(wakePath(dropDir, id));
          scene.say(`${seat.name}: ${gate.why}; no wake line was typed`, false);
          continue;
        }
        const handle = scene.sources.typedWake === undefined ? null : prepareAttemptAs(attemptScope, attemptTarget, home, gate.create, undefined,
          (token) => (gate.create === 'enforce' ? `${line} ${tokenText(token)}` : line));
        if (handle === null && gate.create === 'enforce') {
          for (const id of reserved) release(wakePath(dropDir, id));
          scene.say(`${seat.name}: the wake attempt could not be recorded; no wake line was typed`, false);
          continue;
        }
        // The Claude adapter's pointer is typed only under an enforcing wake attempt on a root
        // that reads active now: an unknown or fenced floor, or no durable attempt, types nothing.
        if (adapterPointer && (handle === null || gate.create !== 'enforce' || !floorActive(scene.root, home))) {
          for (const id of reserved) release(wakePath(dropDir, id));
          continue;
        }
        const typedLine = handle !== null && gate.create === 'enforce' ? `${line} ${tokenText(handle.attempt.token)}` : line;
        // An adapter pointer reads the seat's protection again before every key, from the team
        // file as it stands now (never the pass's copy): a pane protected since the reservation
        // takes no key.
        const legsNow = adapterPointer ? (await import('../commands/send.ts')).permittedEventLegs : null;
        const pointerPermittedNow = (): boolean => {
          if (legsNow === null) return true;
          try {
            const loaded = readTeamConfig(scene.root, { home });
            if (!loaded.ok) return false;
            return legsNow({ dir: scene.dir, root: scene.root, home, session: scene.session, seat: seat.name, team: loaded.team, now: () => new Date() }).pointer === true;
          } catch {
            return false;
          }
        };
        // The shared typed path's proof before every key; the attempt's `emitted` before the
        // first. An adapter pointer also asks the floor and its protection again at every key,
        // under the seat lock this pass holds.
        let refusal: string | undefined;
        let ownership: string | undefined;
        let proofDeferred = false;
        let typed = await scene.sources.typedWake?.(pane, typedLine, seat.cli, scene.session, {
          receipt,
          ...(leadSeam ? { emptyBoxOnly: true as const, ...(seat.cli === 'codex' ? { withdrawOwnTypedLine: true as const } : {}) } : {}),
          beforeEachKey: async () => {
            // The newest proof decides: a refusal the wake asked again and that passed now is not
            // the wake's reason, and does not strand the pointer.
            refusal = undefined;
            ownership = undefined;
            proofDeferred = false;
            if (!(await ownsWakePane(adapterPointer, why => { refusal = why; ownership = why; }))) {
              if (scene.proofReadDeferred?.() === true) {
                proofDeferred = true;
                refusal = 'the fresh pane proof is deferred to the next watch pass';
                ownership = undefined;
              }
              return false;
            }
            if (adapterPointer && !floorActive(scene.root, home)) { refusal = 'the queue floor is no longer active'; return false; }
            if (adapterPointer && !pointerPermittedNow()) { refusal = 'the typed pointer is no longer permitted'; return false; }
            return true;
          },
          beforeFirstKey: () => {
            if (!spendLimitWake()) { refusal = 'the one wake past the limit reset could not be recorded'; return false; }
            if (handle !== null && !handle.emit()) { refusal = 'the wake attempt could not be emitted'; return false; }
            return true;
          },
          reportLine: true,
          reportBlocked: true,
          ...(linuxGrok ? { grokPaneKeys: true } : {}),
          ...(past === undefined ? {} : { past }),
        });
        if (typed !== undefined && typed.blocked !== undefined && refusal === undefined) {
          typed = { ...typed, reason: formatSeatBlocked(typed.blocked) };
        }
        if (typed !== undefined && refusal !== undefined) typed = { ...typed, reason: `${typed.reason}; ${refusal}` };
        if (adapterPointer && typed !== undefined) {
          const activation = floorState(scene.root, home);
          if (ownership !== undefined && activation.kind === 'active') noteStrandedPointer(scene.root, seat.name, nowMs, ownership, activation.at);
          else if (typed.typed) noteReachedPointer(scene.root, seat.name);
        }
        if (typed !== undefined) handle?.settle(typed);
        if (typed?.unrecognised === true) {
          noteUnrecognisedScreen({ dropDir, root: scene.root, session: scene.session, home, seat: seat.name, pane, lead: scene.team.orchestrator !== '' ? scene.team.orchestrator : scene.team.operator, at: scene.now });
        } else if (typed?.delivered === true) {
          clearUnrecognisedScreen(dropDir);
        }
        settleTypedRequest(pointerIds, typed, typedLine !== line, at);
        if (typed?.typed === true) {
          noteTypedLine(dropDir, nowMs, false, freshNow.map((one) => one.id));
          settleLineClear(dropDir);
        }
        if (typed === undefined) {
          // No seam bound: nothing was attempted, so nothing is spent and no attempt is counted.
          for (const id of reserved) release(wakePath(dropDir, id));
          continue;
        }
        if (!typed.delivered) {
          if (typed.deferred === true && !typed.typed) {
            // Still doing its own work: give back the wake reservation without spending a
            // retry. The ordinary next pass re-reads both the pane and the drop's admission.
            for (const id of reserved) release(wakePath(dropDir, id));
            recordWakeHold(dropDir, {
              kind: 'deferred',
              reason: `background task running (${typed.reason})`,
              at,
            });
            scene.say(`${seat.name}: queued while a background task runs; no wake line was typed`, false);
            continue;
          }
          if (typed.blocked !== undefined && !typed.typed) {
            recordWakeHold(dropDir, {
              kind: 'screen',
              reason: formatSeatBlocked(typed.blocked),
              at,
            });
          }
          if (!proofDeferred) await wakeDelivery(false, typed.reason, message.id);
          // A lead's wake outcome is always told, as a delivered one is below: an undelivered
          // pointer whose line may sit in the box was the one outcome the log never named.
          if (leadSeat) scene.say(`${seat.name}: a message from ${payload.from} was unread and the typed wake line was not delivered (${typed.reason})`, false);
          // Nothing the module could confirm. A wake that put no key into the pane spent nothing:
          // its reservations go back and every message keeps its one wake. Once a socket
          // delivery's line was typed, its re-wake has fired (ADR `message-path`, D3): the
          // reservation stays spent, so no later pass types the line again and the report at
          // twice the window is the only voice left. Every other typed message gives its
          // reservation back, and the ledger counts the attempt so the next one waits out its
          // backoff and the bound ends a wake that never lands. A crash instead leaves the
          // reservation linked, which `dueForWake` already reads as spent.
          for (const id of reserved) {
            if (typed.typed && linesNow().get(id)?.via === 'socket') continue;
            release(wakePath(dropDir, id));
            if (proofDeferred && !typed.typed) continue;
            const before = wakeTryOf(dropDir, id);
            const tries = (before?.tries ?? 0) + 1;
            recordWakeTry(dropDir, id, {
              tries,
              typed: before?.typed === true || typed.typed,
              next_at: new Date(nowMs + wakeRetryDelayMs(tries, retry?.tries ?? DEFAULT_WATCH_WAKE_TRIES, before?.typed === true || typed.typed)).toISOString(),
              reason: typed.reason,
            });
          }
          continue;
        }
        clearWakeHold(dropDir);
        await wakeDelivery(true, typed.reason, message.id);
        // The working screen showed after an Enter this wake pressed. The trigger is the seat's
        // own receipt-writing read, so a receipt already at the message is the read itself.
        const read = receipt();
        if (read) {
          appendHistory(scene.team.project, scene.root, home, {
            ts: at,
            from: payload.from,
            to: seat.name,
            body: payload.body,
            id: message.id,
            thread: payload.thread,
            outcome: 'delivered (read)',
            via: 'typed',
            ...failedLeg(message.id),
          });
          scene.say(`${seat.name}: a message from ${payload.from} was unread and was read on the typed wake (receipt)`, false);
        } else {
          appendHistory(scene.team.project, scene.root, home, {
            ts: at,
            from: payload.from,
            to: seat.name,
            body: payload.body,
            id: message.id,
            thread: payload.thread,
            outcome: leadSeat ? 'awaiting receipt' : 'delivered (typed wake)',
            note: typed.reason,
            via: 'typed',
            ...failedLeg(message.id),
          });
          scene.say(
            leadSeat
              ? `${seat.name}: a message from ${payload.from} was unread and one typed wake line was delivered; it counts when the read receipt appears`
              : `${seat.name}: a message from ${payload.from} was unread and one typed wake line was delivered (${typed.reason})`,
            false,
          );
        }
        for (const id of reserved) {
          mark(wakePath(dropDir, id), { id, at, state: read ? 'read' : 'sent', evidence: 'typed-wake' });
        }
        scene.onWakeTaken?.(seat.name);
        continue;
      }
      if (!spendLimitWake()) {
        for (const id of reserved) release(wakePath(dropDir, id));
        continue;
      }
      const result = await deliverTrigger(hostOf(scene, seat, home), pane, line, seat.cli, {
        submitHeld: true,
        dropPath: liveRecordPath(dropDir, message.id),
        receipt,
        ...(past === undefined ? {} : { past }),
      });
      if (past !== undefined && result.typed !== true && result.tries === 0) releaseLimitWake(dropDir);
      // `held` left the box as it was, and `not-submitted` left the trigger in it for the next
      // Enter: neither put a line the seat could act on, so a typed seat's reservations go back
      // and a later pass inside the window may still wake. A delivery that wrote nothing to the
      // pane is the same: its bindings refused before any key, so it spent nothing and the message
      // keeps its one wake. A socket delivery is the exception: its re-wake is one attempt by
      // design (ADR `message-path`, D3), so once the line was typed its reservation stays
      // spent — no later pass types the line again, and the report at twice the window is the only
      // voice left. `unreachable` keeps the reservation only when something was typed — an attempt
      // the seat may have acted on is spent rather than repeated.
      await wakeDelivery(result.outcome === 'delivered', result.outcome, message.id);
      if (result.outcome === 'held' || result.outcome === 'not-submitted' || result.typed !== true) {
        for (const id of reserved) {
          if (result.typed === true && linesNow().get(id)?.via === 'socket') continue;
          release(wakePath(dropDir, id));
        }
        continue;
      }
      if (result.outcome !== 'delivered') continue;
      clearWakeHold(dropDir);
      scene.onWakeTaken?.(seat.name);
      const draft = result.draft === undefined ? undefined : draftNote(result.draft);
      // The wake's trigger is the seat's own receipt-writing read: a receipt that landed inside
      // the window — or just after its last poll — is the read itself, never merely a take.
      const read = result.evidence === 'receipt' || receipt();
      if (read) {
        appendHistory(scene.team.project, scene.root, home, {
          ts: scene.now.toISOString(),
          from: payload.from,
          to: seat.name,
          body: payload.body,
          id: message.id,
          thread: payload.thread,
          outcome: 'delivered (read)',
          ...(draft === undefined ? {} : { note: draft }),
          via: 'typed',
          ...failedLeg(message.id),
        });
        scene.say(`${seat.name}: a message from ${payload.from} was unread and was read on the wake (receipt)`, false);
      } else {
        // A wake that took the line is a trigger sent, never a message read. The taken marker is
        // the same one a send writes, so the watch's later passes look for the sign this
        // window's poll missed.
        if (result.evidence === 'taken') {
          markTaken(dropDir, {
            id: message.id,
            from: payload.from,
            to: seat.name,
            body: payload.body,
            ts: scene.now.toISOString(),
            before: result.prior ?? 'unknown',
          });
        }
        const note = [TRIGGER_TAKEN_NOTE, draft].filter((one): one is string => one !== undefined).join('; ');
        appendHistory(scene.team.project, scene.root, home, {
          ts: scene.now.toISOString(),
          from: payload.from,
          to: seat.name,
          body: payload.body,
          id: message.id,
          thread: payload.thread,
          outcome: 'sent (unconfirmed)',
          note,
          via: 'typed',
          ...failedLeg(message.id),
        });
        scene.say(`${seat.name}: a message from ${payload.from} was unread and one wake line was sent (${note})`, false);
      }
      // One line served every message due at this instant, and every reservation this pass took
      // now records what was seen. Only the ones this pass took are touched: another pass's
      // reservation is its attempt to describe, not this one's. A crash before this line leaves
      // `reserved`, which is exactly what was known at that point.
      for (const id of reserved) {
        mark(wakePath(dropDir, id), {
          id,
          at,
          state: read ? 'read' : 'sent',
          ...(result.evidence === undefined ? {} : { evidence: result.evidence }),
        });
      }
    } finally {
      lock.release();
    }
  }
  await settleNow();
}

/** One mailbox a report goes to: the checkout and session whose `team messages` reads it, and the
 *  seat name its folder holds. A foreign sender's mailbox lives in its own team's root and
 *  session; both teams on this home share the message key the record is signed with. */
type ReportTarget = { root: string; session: string; to: string; label: string };

/** The rule line the lead's signed report drop carries, and the mark that keeps that drop from
 *  being reported on again: a report is the pass's own product, not a message to report about. */

/** The lead drop's id for one report: a UUID shaped from the sorted source message ids it lists,
 *  so a repeat pass — even one whose `.reported` markers were lost — finds the standing record
 *  instead of writing a second report. A one-message report keeps the id earlier builds gave it.
 *  Version 8 and the RFC variant bits make it a valid UUID, not just a name that fits the
 *  reader's pattern. */
function reportDropId(messageIds: readonly string[]): string {
  const digest = createHash('sha256').update('unread-report');
  for (const id of [...new Set(messageIds)].sort()) digest.update(`\u0000${id}`);
  const bytes = [...digest.digest().subarray(0, 16)];
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The lead drop's id for one blocked-screen notice: a UUIDv8 shaped from the session, the
 *  blocked seat, the screen kind, and the sorted message ids it covers, so repeat passes — even
 *  when a marker is lost — find the standing notice rather than emitting a second one. */
function blockedDropId(session: string, seat: string, kind: string, messageIds: readonly string[]): string {
  const digest = createHash('sha256')
    .update('unread-blocked')
    .update(`\u0000${session}\u0000${seat}\u0000${kind}`);
  for (const id of [...new Set(messageIds)].sort()) digest.update(`\u0000${id}`);
  const bytes = [...digest.digest().subarray(0, 16)];
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Whether a blocked-screen notice for `(seat, kind)` was already emitted within the active 2N
 *  window: if so, returns its report id so a later message arriving in the same 2N window shares
 *  that single lead notice instead of emitting a second one. */
function activeBlockedReportId(
  dropDir: string,
  kind: string,
  nowMs: number,
  reportThreshold: number,
): string | null {
  try {
    for (const entry of readdirSync(dropDir)) {
      if (!entry.endsWith('.wake')) continue;
      const id = entry.slice(0, -'.wake'.length);
      const mark = wakeMarkOf(dropDir, id);
      if (mark === null || mark.state !== 'blocked' || mark.screen !== kind) continue;
      if (typeof mark.report !== 'string' || mark.report === '') continue;
      const age = nowMs - Date.parse(mark.at);
      if (age >= 0 && age < reportThreshold) return mark.report;
    }
  } catch {
    // Ignore unreadable folder; caller mints the deterministic id for this pass's messages.
  }
  return null;
}

function writeLeadBlockedDrop(
  target: ReportTarget,
  home: string,
  id: string,
  text: string,
  at: string,
): { ok: true; path: string; id: string; existing?: true } | { ok: false; error: string } {
  const dropDir = seatDropDir(target.root, target.session, target.to);
  const path = join(dropDir, id);
  if (existsSync(path)) return { ok: true, path, id, existing: true };
  let record: ReturnType<typeof signRecord>;
  try {
    record = signRecord({
      kind: 'message', id, to: target.to, to_id: null, root: sceneRoot(target.root), session: target.session,
      at, body: text, from: 'runtime', from_id: null, rule: LEAD_REPORT_RULE, thread: id,
    }, home);
    const signed = record;
    appendDeliverySync({ dropDir, record: signed }, () => {
      dropMessage(dropDir, id, `${JSON.stringify(signed, null, 2)}\n`);
      return { ok: true, value: null };
    }, { home, log: queueLog(dropDir) });
  } catch (error) {
    return { ok: false, error: String(error) };
  }
  return { ok: true, path, id };
}

const BLOCKED_HISTORY_NOTE = /^blocked by a dialog \((.+)\); reported to (.+)$/;

/** Mirrors one `delivered-but-blocked` history line onto the bus as a `seat.blocked` event,
 *  idempotent by message id (`unread-blocked:<message-id>`). Best effort: history is the record,
 *  and a failed append is caught up on the next pass without undoing the history line, the lead
 *  drop, or the `.wake` marker. */
function appendBlockedSeatEvent(scene: RetryScene, home: string, entry: HistoryEntry): void {
  const fallbackLead = scene.team.orchestrator !== '' ? scene.team.orchestrator : scene.team.operator;
  const matched = typeof entry.note === 'string' ? BLOCKED_HISTORY_NOTE.exec(entry.note) : null;
  const prompt = matched?.[1] ?? 'unknown';
  const to = matched?.[2] ?? fallbackLead;
  if (to === '') return;
  const reason = `${entry.to}: blocked by a dialog (${prompt}) — a message from ${entry.from} is delivered-but-blocked (id ${entry.id}); reported to ${to}`;
  appendEvent(
    scene.team.project,
    scene.root,
    home,
    {
      ts: entry.ts,
      kind: 'seat.blocked',
      session: scene.session,
      record_id: `unread-blocked:${entry.id}`,
      seat: entry.to,
      subject: entry.to,
      to,
      prompt,
      outcome: 'delivered-but-blocked',
      reason,
    },
    { deduplicate: true },
  );
}

/** Catches up any `delivered-but-blocked` history line whose `seat.blocked` bus event has not yet
 *  been appended. `appendEvent` deduplicates by `(kind, record_id, session)`, where `record_id` is
 *  keyed by message id (`unread-blocked:<id>`), so each history line is mirrored onto the bus once. */
function catchUpBlockedSeatEvents(scene: RetryScene, home: string): void {
  const historyRead = readHistory(scene.team.project, scene.root, home, {
    metadataOnly: true,
    lineIncludesAny: ['delivered-but-blocked'],
  });
  if (!historyRead.ok) return;
  const seen = new Set<string>();
  for (const entry of historyRead.entries) {
    if (entry.outcome !== 'delivered-but-blocked') continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    appendBlockedSeatEvent(scene, home, entry);
  }
}

/**
 * When a seat with due unread messages is covered by an unrecognised screen, never types into or
 * answers the screen. Instead, tells the team's lead once naming the seat and the screen kind,
 * and marks the message `delivered-but-blocked`.
 *
 * The notice is owed once the message is due, not only inside the `2N` window: a pass that
 * arrives late (a slow sweep, a host word that kept the wake path away, a message that landed
 * under a screen nobody has read yet) still names the stall, so the lead hears what the screen
 * is rather than only the generic `2N` report's queued-not-woken line. The 2N threshold below
 * is what keeps the notice single: a blocked report already standing for this seat and screen
 * kind is the one later messages join, and it does not make a second report of its own.
 */
async function reportBlockedScreenToLead(
  scene: RetryScene,
  seat: Seat,
  pane: string,
  dropDir: string,
  context: StatusContext,
  typedDue: readonly { id: string; ts: string }[],
  unreadAfter: number,
  kind: string,
  failedLeg: (id: string) => { failed?: string[] },
  home: string,
): Promise<void> {
  const leadName = scene.team.orchestrator !== '' ? scene.team.orchestrator : scene.team.operator;
  if (leadName === '') return;
  const lead: ReportTarget = { root: scene.root, session: scene.session, to: leadName, label: leadName };
  const nowMs = scene.now.getTime();
  const reportThreshold = unreadAfter * 1000 * 2;
  const lock = acquireSeatLock(scene.dir, scene.session, seat.name);
  if (!('release' in lock)) return;
  // The pass's own mail reading, so the episode marker this site consults is the one the pass
  // took from the folder listing, and a marker this site claims is the reading every later
  // reader of the pass sees.
  const mail = scene.mail ?? new MailPass({ dir: scene.dir, root: scene.root, session: scene.session, home, lead: scene.team.orchestrator });
  try {
    if (isBareShellPane(scene.dir, scene.session, seat.name, await freshProcesses(scene, pane))) return;
    const unreadListing = listUnread(dropDir, context, home);
    const unreadNow = new Set(unreadListing.map((one) => one.id));
    const eligible: { message: { id: string; ts: string }; payload: RecordPayload; age: number }[] = [];
    for (const message of typedDue) {
      if (!unreadNow.has(message.id)) continue;
      if (existsSync(wakePath(dropDir, message.id))) continue;
      if (existsSync(reportedPath(dropDir, message.id))) continue;
      // No age gate: a message first seen behind the screen after the 2N window has passed is
      // still a stall the lead is owed the reason for, not only the generic report's word.
      const age = nowMs - Date.parse(message.ts);
      const payload = payloadOf(dropDir, message.id, home);
      if (payload === null || isRuntimeReport(payload)) continue;
      eligible.push({ message, payload, age });
    }
    if (eligible.length === 0) return;
    const activeReportId = activeBlockedReportId(dropDir, kind, nowMs, reportThreshold);
    const at = scene.now.toISOString();
    const reserved: { message: { id: string; ts: string }; payload: RecordPayload; age: number }[] = [];
    for (const one of eligible) {
      if (
        reserve(wakePath(dropDir, one.message.id), {
          id: one.message.id,
          at,
          state: 'reserved',
          evidence: 'blocked',
          screen: kind,
        })
      ) {
        reserved.push(one);
      }
    }
    if (reserved.length === 0) return;

    const ids = reserved.map((one) => one.message.id);
    // A stuck episode this pass (or the report before it) already opened for the seat is the one
    // lead notice: the per-message artifacts below still land, but the lead is not told a second
    // time about a stall whose words it has. The episode ends only when the seat reads one of the
    // messages it names, after which the next blocked pass speaks again with a fresh count.
    const open = stuckEpisodeFor(mail, seat.name, dropDir);
    const cover = stuckCoverOf(open, unreadNow);
    const noticeId = cover?.notice ?? activeReportId ?? blockedDropId(scene.session, seat.name, kind, ids);
    const lines = reserved.map((one) => {
      const minutes = Math.max(1, Math.round(one.age / 60_000));
      const where = `the drop is at ${liveRecordPath(dropDir, one.message.id)}`;
      return `${seat.name}: blocked by a dialog (${kind}) — a message from ${one.payload.from} is delivered-but-blocked after ${String(minutes)} min (id ${one.message.id}); no wake line was typed; ${where}`;
    });
    const header = unreadListing.length === 1
      ? `1 message on ${seat.name} is blocked by a dialog (${kind}):`
      : `${String(unreadListing.length)} messages on ${seat.name} are blocked by a dialog (${kind}):`;
    const body = [header, ...lines.map((line) => `- ${line}`)].join('\n');
    const leadOutcome = cover !== null
      ? { ok: true as const, path: '', id: cover.notice, existing: true as const }
      : writeLeadBlockedDrop(lead, home, noticeId, body, at);
    if (!leadOutcome.ok) {
      for (const one of reserved) release(wakePath(dropDir, one.message.id));
      return;
    }
    const alreadyTold = cover !== null || activeReportId !== null || leadOutcome.existing === true;

    const historyRead = readHistory(scene.team.project, scene.root, home, {
      wanted: new Set(ids),
      metadataOnly: true,
      lineIncludesAny: ['delivered-but-blocked'],
    });
    const alreadyRecorded = new Set(
      historyRead.ok
        ? historyRead.entries.filter((entry) => entry.outcome === 'delivered-but-blocked').map((entry) => entry.id)
        : [],
    );

    const recorded: { index: number; one: (typeof reserved)[number]; entry: HistoryEntry }[] = [];
    for (const [index, one] of reserved.entries()) {
      const entry: HistoryEntry = {
        ts: at,
        from: one.payload.from,
        to: seat.name,
        body: one.payload.body,
        id: one.message.id,
        thread: one.payload.thread,
        outcome: 'delivered-but-blocked',
        via: 'lead-report',
        note: `blocked by a dialog (${kind}); reported to ${leadName}`,
        ...failedLeg(one.message.id),
      };
      if (!alreadyRecorded.has(one.message.id)) {
        const wrote = appendHistory(scene.team.project, scene.root, home, entry);
        if (!wrote.ok) {
          release(wakePath(dropDir, one.message.id));
          continue;
        }
      }
      recorded.push({ index, one, entry });
    }

    if (recorded.length === 0) {
      if (leadOutcome.existing !== true) release(leadOutcome.path);
      return;
    }

    // The episode is opened only once the notice and its per-message lines stand: a pass whose
    // history write failed gave its lead drop back, and a seat it never told is not marked told.
    // An older episode whose messages changed is given back first, so the new claim takes.
    if (cover === null) {
      if (open !== null) closeStuckEpisode(mail, dropDir);
      const opened: StuckEpisode = { at, class: 'screen', kind, ids: [...unreadNow], notice: noticeId };
      if (reserve(stuckEpisodePath(dropDir), { v: 1, ...opened })) {
        rememberStuckEpisode(mail, dropDir, opened);
      }
    }

    const recordedIds = recorded.map(({ one }) => one.message.id);
    const reason = recorded.length === 1
      ? `${seat.name}: blocked by a dialog (${kind}) — a message from ${recorded[0]!.one.payload.from} is delivered-but-blocked (id ${recorded[0]!.one.message.id}); reported to ${leadName}`
      : `${seat.name}: blocked by a dialog (${kind}) — ${String(recorded.length)} messages are delivered-but-blocked (ids ${recordedIds.join(', ')}); reported to ${leadName}`;

    for (const { index, one, entry } of recorded) {
      const text = lines[index]!;
      const { targets } = reportTargets(scene, one.payload, home);
      const senders = targets.filter(
        (target) => target.root !== lead.root || target.session !== lead.session || target.to !== lead.to,
      );
      for (const target of senders) {
        writeRuntimeMailboxRecord({
          root: target.root,
          home,
          to: target.to,
          id: `unread-${one.message.id}`,
          text,
          session: target.session,
          at,
          once: true,
        });
      }
      mark(wakePath(dropDir, one.message.id), {
        id: one.message.id,
        at,
        state: 'blocked',
        outcome: 'delivered-but-blocked',
        screen: kind,
        evidence: 'blocked',
        to: leadName,
        report: leadOutcome.id,
      });
      appendBlockedSeatEvent(scene, home, entry);
    }

    if (!alreadyTold) {
      scene.say(reason, true);
    }
  } finally {
    lock.release();
  }
}

/** The marker beside a seat's drop folder while one stuck episode is open: the messages the lead
 *  was told about and the notice that told it. Dot-named, so no inbox scan takes it for mail. */
function stuckEpisodePath(dropDir: string): string {
  return join(dropDir, STUCK_MARKER);
}

type StuckEpisode = {
  at: string;
  class: 'screen' | 'presence';
  kind: string;
  ids: readonly string[];
  notice: string;
};

/** The open episode, or null when there is none (or its marker cannot be read). */
function stuckEpisodeOf(dropDir: string): StuckEpisode | null {
  let parsed: { at?: unknown; class?: unknown; kind?: unknown; ids?: unknown; notice?: unknown };
  try {
    parsed = JSON.parse(readFileSync(stuckEpisodePath(dropDir), 'utf8')) as typeof parsed;
  } catch {
    return null;
  }
  if (typeof parsed.at !== 'string' || typeof parsed.notice !== 'string') return null;
  const cls = parsed.class === 'screen' ? 'screen' : parsed.class === 'presence' ? 'presence' : null;
  if (cls === null) return null;
  if (typeof parsed.kind !== 'string') return null;
  if (!Array.isArray(parsed.ids) || !parsed.ids.every((one): one is string => typeof one === 'string')) return null;
  return { at: parsed.at, class: cls, kind: parsed.kind, ids: parsed.ids, notice: parsed.notice };
}

/** The episode still covers this folder only while every message it named is still unread: one
 *  verified receipt is the seat reading its mail, and the next stall is a new episode. */
function stuckCoverOf(episode: StuckEpisode | null, unread: ReadonlySet<string>): StuckEpisode | null {
  if (episode === null || episode.ids.length === 0) return null;
  return episode.ids.every((id) => unread.has(id)) ? episode : null;
}

/** The stuck-episode reading a pass has taken, keyed by the pass's shared mail reading and the
 *  seat's drop folder. The marker's presence comes from the folder listing the pass already
 *  makes, so a folder without one costs no read, and a marker the listing shows is read at most
 *  once for the whole pass. The sites that reserve the marker or give it back write here, so a
 *  later reader of the same pass sees the episode this pass opened or closed without opening the
 *  file again. A pass is one MailPass; callers that hand none take their own reading per call. */
const stuckByPass = new WeakMap<MailPass, Map<string, StuckEpisode | null>>();

function stuckReadingsOf(mail: MailPass): Map<string, StuckEpisode | null> {
  let readings = stuckByPass.get(mail);
  if (readings === undefined) {
    readings = new Map();
    stuckByPass.set(mail, readings);
  }
  return readings;
}

/** The open episode as this pass read it. A null reading — no marker in the pass's listing, or
 *  a marker that could not be read — is kept for the pass exactly as an episode is. */
function stuckEpisodeFor(mail: MailPass, seat: string, dropDir: string): StuckEpisode | null {
  const readings = stuckReadingsOf(mail);
  const held = readings.get(dropDir);
  if (held !== undefined) return held;
  const episode = mail.hasStuckMarker(seat) ? stuckEpisodeOf(dropDir) : null;
  readings.set(dropDir, episode);
  return episode;
}

/** Records an episode this pass just claimed, or a close it just made, on the pass's reading. */
function rememberStuckEpisode(mail: MailPass, dropDir: string, episode: StuckEpisode | null): void {
  stuckReadingsOf(mail).set(dropDir, episode);
}

/** Gives an open episode back, after a read or a recognised state ended it, and records the
 *  close: a later reader of this pass must not keep speaking for a marker now gone. */
function closeStuckEpisode(mail: MailPass, dropDir: string): void {
  release(stuckEpisodePath(dropDir));
  rememberStuckEpisode(mail, dropDir, null);
}

/** What the stuck report reads, once per pass: the seats whose proven presence says a turn is
 *  running (with the instant the word began), the age past which that word is no longer a live
 *  turn, and the native readings the proof refused, with the words the notice uses. */
export type StuckStalePresence = { word: string; state: string; since: string; noStep?: true };

/** How long a running turn explains a window with no presence step. Past it the alarm is raised
 *  whatever the screen shows: a turn that long with no step is a channel to look at. */
export const NO_STEP_TURN_MS = 2 * 60 * 60 * 1000;

export type StuckReading = {
  workingSince: ReadonlyMap<string, string>;
  stuckAfterSeconds: number;
  /** The seats whose native presence this pass could not prove, when the watch measured one. */
  stalePresence?: ReadonlyMap<string, StuckStalePresence>;
};

/** Whether this pass proves the seat's CLI mid-turn: its screen draws a running turn, or, where
 *  the pass read no screen (a hosted pass skips the one of a seat herdr calls working), herdr's
 *  word and the projection the seat last showed both say so. Either word alone is no proof. */
function cliProvenWorking(scene: RetryScene, seat: RetryScene['team']['seats'][number], stale: StuckStalePresence): boolean {
  const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
  const agent = agents.length === 1 ? agents[0] : undefined;
  if (agent === undefined || agent.pane === scene.ownPane) return false;
  const screen = passPaneScreen(scene, agent.pane);
  if (screen !== null) return readScreen(seat.cli, screen).kind === 'working';
  return agent.status === 'working' && stale.state === 'working';
}

/**
 * The stuck-episode report. A seat whose oldest unread drop has waited past twice its window is
 * named to the lead once per episode, unless a proven working presence younger than the
 * configured bound (`watch.stuck_after`, 15 minutes by default) says a turn is running, or the
 * pass proves the CLI itself mid-turn while its presence is the part it cannot prove. Nothing
 * else excuses it: not a recognised screen, not an unproven or unhealthy presence, not a stale
 * projection, and not a pending retry. It runs for every non-human, non-stopped seat regardless
 * of the native hold, because those are exactly the states that keep the wake path from ever
 * looking: the pending retry owns the message and the held seat is skipped before its folder is
 * read.
 *
 * The notice names what the watch sees: a screen this build does not recognise, a proven working
 * word past the bound, an unhealthy presence channel with the state it last showed, or a
 * recognised screen no wake reached — always with the count and the oldest message's age.
 *
 * It is a report and nothing else: it types no line, takes no seat lock, and leaves every
 * pending marker, receipt and `.wake` reservation as it found them. The notice is one per
 * episode: a `.stuck` marker names the messages the lead was told about, further passes inside
 * the episode say nothing, and the episode ends when the seat reads one of those messages.
 */
export function reportStuckSeats(scene: RetryScene, window: UnreadWindow, reading: StuckReading, missingRoutes?: MissingRouteReports): void {
  if (!scene.live.running) return;
  const home = scene.home;
  if (home === undefined) return;
  const key = messageKeyState(home);
  if (key.kind !== 'key') return;
  const mail = scene.mail ?? new MailPass({ dir: scene.dir, root: scene.root, session: scene.session, home, lead: scene.team.orchestrator });
  const leadName = scene.team.orchestrator !== '' ? scene.team.orchestrator : scene.team.operator;
  const lead: ReportTarget | null = leadName === ''
    ? null
    : { root: scene.root, session: scene.session, to: leadName, label: leadName };
  const nowMs = scene.now.getTime();
  const at = scene.now.toISOString();
  let deliveredWakes: Map<string, string> | undefined;
  for (const seat of scene.team.seats) {
    // A person reads their own mail; a stopped seat keeps it until its next start, and the
    // generic report already names the queue its absence leaves. The lead is the report's
    // recipient, never its subject: a notice about the lead would be written into the queue
    // the report exists to speak for. The lead's own unread mail is the wake, and a receipt
    // that never arrives climbs to the parent orchestrator.
    if (seat.human === true || seat.stopped === true || seat.name === leadName) continue;
    const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
    const unread = mail.unread(seat.name);
    if (unread.length === 0) {
      clearWakeHold(dropDir);
      if (!mail.partial(seat.name)) closeStuckEpisode(mail, dropDir);
      continue;
    }
    const unreadIds = new Set(unread.map((one) => one.id));
    const episode = stuckEpisodeFor(mail, seat.name, dropDir);
    const covered = stuckCoverOf(episode, unreadIds) !== null;
    // A read is the one thing that ends an episode: the named set no longer all stands, so the
    // marker is given back even when this pass finds nothing new to say.
    if (!covered && episode !== null) {
      if (mail.partial(seat.name)) continue;
      closeStuckEpisode(mail, dropDir);
    }
    if (covered) continue;
    // Twice this seat's own window (`2 * windowForSeat`), and `watch.stuck_after` for a seat
    // whose wakes are held across working/ready flips: anchor escalation to the oldest unread
    // drop and the uninterrupted `.wake-held.json` episode rather than `workingSince` alone.
    const threshold = windowForSeat(window, seat) * 1000 * 2;
    const oldest = unread.reduce((one, other) => (Date.parse(one.ts) <= Date.parse(other.ts) ? one : other));
    const oldestAge = nowMs - Date.parse(oldest.ts);
    if (!(oldestAge >= threshold)) continue;
    const wakeHold = readWakeHold(dropDir);
    const since = reading.workingSince.get(seat.name);
    let reason: { class: 'screen' | 'presence'; kind: string; word: string; ageMin?: number } | null = null;
    if (since !== undefined) {
      const ageMs = nowMs - Date.parse(since);
      const stuckAfterMs = reading.stuckAfterSeconds * 1000;
      const holdSinceMs = wakeHold !== null ? Date.parse(wakeHold.since) : NaN;
      const holdAgeMs = Number.isFinite(holdSinceMs) ? nowMs - holdSinceMs : 0;
      if (ageMs >= stuckAfterMs) {
        reason = {
          class: 'presence',
          kind: 'working',
          word: `presence says working since ${since}`,
          ageMin: Math.max(1, Math.round(ageMs / 60_000)),
        };
      } else if (wakeHold !== null && (holdAgeMs >= stuckAfterMs || oldestAge >= stuckAfterMs)) {
        reason = {
          class: 'screen',
          kind: 'held',
          word: `wake held (${wakeHold.reason}) since ${wakeHold.since}, past watch.stuck_after (${String(reading.stuckAfterSeconds)}s) and 2x unread window (${String(Math.round(threshold / 1000))}s)`,
          ageMin: Math.max(1, Math.round(Math.max(holdAgeMs, oldestAge) / 60_000)),
        };
      } else {
        continue;
      }
    } else {
      const stale = reading.stalePresence?.get(seat.name);
      if (stale !== undefined) {
        // A window with no presence step says nothing about a CLI that is proven mid-turn: a long
        // turn is no alarm about its channel, for as long as `NO_STEP_TURN_MS` from the word it
        // last showed. A failure that was measured is reported while the turn runs. The unread
        // report still owes the lead the mail.
        const shownFor = nowMs - Date.parse(stale.since);
        if (stale.noStep === true && shownFor >= 0 && shownFor < NO_STEP_TURN_MS && cliProvenWorking(scene, seat, stale)) continue;
        reason = {
          class: 'presence',
          kind: 'unproven',
          word: `${stale.word}, last seen ${stale.state} since ${stale.since}`,
        };
      } else {
        const agents = scene.live.agents.filter((agent) => agent.name === seat.name);
        const found = agents.length === 1 ? agents[0]?.pane : undefined;
        const pane = found === scene.ownPane ? undefined : found;
        if (pane === undefined) {
          reason = { class: 'screen', kind: 'no-pane', word: 'no live pane was read, no wake reached it' };
        } else {
          // The report reads the pass's own snapshot: a hosted pass never reaches the terminal
          // host synchronously, and a pane the snapshot omits is reported as unreadable here
          // rather than read outside the pass's one shared reading.
          const screen = passPaneScreen(scene, pane);
          if (screen === null) {
            // A hosted pass holds a screen only when it read one: its status read skips the
            // screen of a seat herdr reports idle or working (`shouldReadScreenForStatus`), and
            // the wake leg's own read (`passPaneScreenAsync`) caches the screen it takes. No
            // screen here therefore means no wake read the pane this pass, not that a read
            // failed; the old wording blamed the pane (2026-11-17, a Grok seat mid-turn).
            reason = {
              class: 'screen',
              kind: 'no-screen',
              word: 'no wake read the pane this pass, no wake reached it',
            };
          } else {
            const classified = readScreen(seat.cli, screen);
            const kind = classified.kind;
            reason = kind === 'unknown'
              ? { class: 'screen', kind: 'unknown', word: classified.provenance === 'floor' ? 'choice dialog' : 'screen not recognised' }
              : { class: 'screen', kind, word: `screen ${kind}, no wake reached it` };
          }
        }
      }
    }
    if (lead === null) continue;
    const count = unread.length;
    const minutes = Math.max(1, Math.round(oldestAge / 60_000));
    const waits = `${String(count)} message${count === 1 ? '' : 's'} wait, oldest ${String(minutes)} min`;
    const where = `the drop is at ${liveRecordPath(dropDir, oldest.id)}`;
    // This report types nothing, but a wake the send or a retry already delivered is named: a
    // notice saying only "no wake line was typed" read as "the seat was never woken" when the
    // send's own typed wake had landed minutes before (2026-11-17, an agy seat whose turn ran
    // 3 min after the wake). Every waiting message is asked, not only the oldest: one pointer
    // line covers them all, and the history names whichever message it was written for. A line
    // the hourly cap held back is said too.
    deliveredWakes ??= deliveredTypedWakesOf(scene, home);
    const woken = newestWakeOf(deliveredWakes, unreadIds);
    const sidecarDirs = seatListingDirs(dropDir);
    const retry = sidecarDirs.map((one) => wakeTryOf(one, oldest.id)).find((one) => one !== null) ?? null;
    const wakeResult = sidecarDirs.map((one) => readWakeResult(wakeResultPath(one, oldest.id), oldest.id)).find((one) => one !== null) ?? null;
    const refusal = retry !== null && retry.tries > 0
      ? (retry.reason ? `; last wake retry: ${retry.reason}` : (!retry.typed ? '; the last recorded wake retry sent no keys' : ''))
      : wakeResult !== null
        ? `; last wake outcome (${wakeResult.outcome}): ${wakeResult.reason}`
        : wakeHold !== null && !reason.word.includes(wakeHold.reason)
          ? `; wake held (${wakeHold.reason}) since ${wakeHold.since}`
          : '';
    const typedWord = (woken === undefined
      ? 'no wake line was typed for any of them'
      : `a typed wake was delivered at ${woken} and the seat has not read it since; this report typed nothing`) + refusal + capHeldWords(dropDir, nowMs);
    // The screen words end in "no wake reached it": true of this pass, false of the message once
    // a delivered wake is known, so the clause goes and only what the pass saw stays.
    const word = woken === undefined ? reason.word : reason.word.replace(/, no wake reached it$/, '');
    const stuck = reason.ageMin === undefined
      ? `${seat.name}: ${word}; ${waits} - ${typedWord}; ${where}`
      : `${seat.name}: ${word}; ${waits} - the word has stood for ${String(reason.ageMin)} min; ${typedWord}; ${where}`;
    const route = missingRoutes === undefined || missingRoutes.episodes.get(seat.name)?.leadStored === true
      ? undefined
      : scene.eventLegs?.(seat.name)?.noLiveRoute;
    const pending = route === undefined || seat.parked
      ? undefined
      : pendingRouteMail(scene, mail, seat.name, dropDir, unread, key.key);
    // A late first look owes both explanations. Put the route in the lead's stuck notice and
    // use that publication for the lead's side of the outage alarm.
    const body = route === undefined || pending === undefined
      ? stuck
      : `${stuck}\n${missingRouteText(scene, seat.name, route, pending.id)}`;
    // An episode whose named messages no longer all stand (one was read) is over: its marker was
    // given back above, and this pass claims the new one. The claim comes before the notice it
    // covers, so a crash between the two leaves a marker with nothing said rather than a notice
    // said twice.
    const noticeId = blockedDropId(scene.session, seat.name, `${reason.class}@${at}`, [oldest.id]);
    const opened: StuckEpisode = {
      at,
      class: reason.class,
      kind: reason.kind,
      ids: [...unreadIds],
      notice: noticeId,
    };
    if (!reserve(stuckEpisodePath(dropDir), { v: 1, ...opened })) continue;
    rememberStuckEpisode(mail, dropDir, opened);
    const outcome = writeLeadBlockedDrop(lead, home, noticeId, body, at);
    if (!outcome.ok) {
      closeStuckEpisode(mail, dropDir);
      continue;
    }
    if (missingRoutes !== undefined && route !== undefined && pending !== undefined) {
      reportMissingRoute(scene, missingRoutes, seat.name, route, pending.id, home, null);
    }
    scene.say(body, true);
  }
}

/** A report addressed to this team's lead is a signed send-drop under an ordinary message id:
 *  `team drops --read` serves a lowercase UUID and writes its receipt. The `unread-<uuid>` name
 *  a build before 0.5.3 gave this drop is served by the same reader too, so residual reports from
 *  that build are handed over and receipted instead of being listed forever; a legacy mailbox
 *  record lives in a different store and never reaches this folder. One drop lists every message
 *  due in the pass, and its id is fixed by that set. */
function writeLeadReportDrop(
  target: ReportTarget,
  home: string,
  messageIds: readonly string[],
  text: string,
  at: string,
): { ok: true; path: string; id: string; existing?: true } | { ok: false; error: string } {
  const dropDir = seatDropDir(target.root, target.session, target.to);
  const id = reportDropId(messageIds);
  const path = join(dropDir, id);
  if (existsSync(path)) return { ok: true, path, id, existing: true };
  let record: ReturnType<typeof signRecord>;
  try {
    record = signRecord({
      kind: 'message', id, to: target.to, to_id: null, root: sceneRoot(target.root), session: target.session,
      at, body: text, from: 'runtime', from_id: null, rule: LEAD_REPORT_RULE, thread: id,
    }, home);
    const signed = record;
    appendDeliverySync({ dropDir, record: signed }, () => {
      dropMessage(dropDir, id, `${JSON.stringify(signed, null, 2)}\n`);
      return { ok: true, value: null };
    }, { home, log: queueLog(dropDir) });
  } catch (error) {
    return { ok: false, error: String(error) };
  }
  return { ok: true, path, id };
}

function sceneRoot(root: string): string {
  // Registry roots and the watch's root are normally canonical; the signed record always binds
  // the same canonical checkout the inbox reader verifies.
  return realpathSync(root);
}

type ReportResolution = {
  targets: ReportTarget[];
  /** Why the sender's own mailbox could not be named; null when it was. The lead is still
   *  written, and this reason is said in the record and in the report line — never guessed
   *  around, and never replaced by a same-named local seat. */
  unresolved: string | null;
};

/**
 * The mailboxes one report goes to: the sender's own when the signed record's `from_id` resolves
 * through this home's registries to exactly one seat of one known team, and the team's lead. A
 * signed client-origin record carries no agent id by construction — its `from_client` names an
 * external principal — so its only mailbox is the receiving team's lead; no sender resolution is
 * attempted and no unresolved reason is recorded for it. A sender is never routed by name: the
 * signed `from` alone could name a same-named seat here or in another team, so a record without
 * an agent id, or whose agent record, team record or roster entry does not pin the same team,
 * seat and session, is reported to the lead only, with the missing metadata in the words. The
 * identity is exact: the team record's own root must derive the team id the agent names, and the
 * roster must hold exactly one entry for that agent, exactly one entry at that seat, and that
 * entry must be the pair — a root whose identity is another team, an agent listed at two seats,
 * or a seat held by two agents, routes nothing.
 */
function reportTargets(scene: RetryScene, payload: RecordPayload, home: string): ReportResolution {
  const targets: ReportTarget[] = [];
  const seen = new Set<string>();
  const add = (target: ReportTarget): void => {
    const key = `${target.root}\u0000${target.session}\u0000${target.to}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(target);
  };
  const own = (to: string): ReportTarget => ({ root: scene.root, session: scene.session, to, label: to });
  let unresolved: string | null = null;

  if (payload.from_client !== undefined) {
    // A signed client-origin record names an external principal, not a seat: the record's own
    // validator admits it only as `from: client:<id>` with no agent id, so there is no internal
    // mailbox to resolve and nothing missing to explain. Its report's route is the receiving
    // team's lead alone, which `add` below completes; no sender resolution is attempted, so the
    // report carries no `could not be resolved` reason for a record that is complete as written.
  } else if (payload.from === OWNER_MAILBOX && payload.from_id === null) {
    add(own(OWNER_MAILBOX));
  } else if (payload.from_id === null) {
    unresolved = `the signed record names no agent id for ${JSON.stringify(payload.from)}`;
  } else if (!AGENT_ID_PATTERN.test(payload.from_id)) {
    unresolved = `the signed record's from_id ${JSON.stringify(payload.from_id)} is not an agent id`;
  } else {
    const agent = getAgent(home, payload.from_id);
    if (agent === null || agent.lifecycle === 'retired') {
      unresolved = `agent ${payload.from_id} is not a live record in this home's registry`;
    } else if (agent.reach.seat !== payload.from) {
      unresolved = `agent ${payload.from_id} names seat ${JSON.stringify(agent.reach.seat)}, not ${JSON.stringify(payload.from)}`;
    } else if (agent.reach.team === teamIdOf(scene.root)) {
      // The sender is a seat of this very checkout: the record must name this session, and the
      // team file in force must declare the seat.
      if (agent.reach.session !== scene.session) {
        unresolved = `agent ${payload.from_id} is registered in session ${JSON.stringify(agent.reach.session)}, not ${JSON.stringify(scene.session)}`;
      } else if (!scene.team.seats.some((seat) => seat.name === payload.from)) {
        unresolved = `agent ${payload.from_id} is not a seat of this checkout's team`;
      } else {
        add(own(payload.from));
      }
    } else {
      try {
        const team = getTeam(home, agent.reach.team);
        if (team === null) {
          unresolved = `agent ${payload.from_id} names team ${JSON.stringify(agent.reach.team)}, which this home's registry does not hold`;
        } else if (team.root === '') {
          unresolved = `team ${JSON.stringify(agent.reach.team)} has no canonical root in this home's registry`;
        } else if (teamIdOf(team.root) !== agent.reach.team) {
          // The record is stored under one id and its root derives another: one of the two is
          // not the team the agent names, and an identity that does not agree with itself routes
          // nothing.
          unresolved = `team ${JSON.stringify(agent.reach.team)} records root ${JSON.stringify(team.root)}, whose own identity is ${JSON.stringify(teamIdOf(team.root))}`;
        } else if (!Object.hasOwn(team.lobbies, agent.reach.session)) {
          unresolved = `agent ${payload.from_id} names session ${JSON.stringify(agent.reach.session)}, which team ${JSON.stringify(agent.reach.team)} does not record`;
        } else {
          // An exact identity is one agent and one seat: the roster must hold one entry for this
          // agent and one entry at this seat, and the pair must be that same entry. A pair match
          // alone is not enough — an agent listed at two seats, or a seat held by two agents,
          // leaves the sender's identity ambiguous, and an ambiguous identity routes nothing.
          const pair = team.roster.filter((entry) => entry.agent === payload.from_id && entry.seat === payload.from);
          const seats = team.roster.filter((entry) => entry.agent === payload.from_id);
          const agents = team.roster.filter((entry) => entry.seat === payload.from);
          if (pair.length === 0) {
            unresolved = `team ${JSON.stringify(agent.reach.team)} does not list agent ${payload.from_id} at seat ${JSON.stringify(payload.from)}`;
          } else if (pair.length > 1) {
            unresolved = `team ${JSON.stringify(agent.reach.team)} lists ${String(pair.length)} roster entries for agent ${payload.from_id} at seat ${JSON.stringify(payload.from)}`;
          } else if (seats.length > 1) {
            unresolved = `team ${JSON.stringify(agent.reach.team)} lists ${String(seats.length)} seats for agent ${payload.from_id}; one agent must hold one seat`;
          } else if (agents.length > 1) {
            unresolved = `team ${JSON.stringify(agent.reach.team)} lists ${String(agents.length)} agents at seat ${JSON.stringify(payload.from)}; one seat must hold one agent`;
          } else {
            add({ root: team.root, session: agent.reach.session, to: payload.from, label: `${payload.from} of ${team.project}` });
          }
        }
      } catch (error) {
        // An unreadable registry is not a route: the lead is told, with the reason.
        unresolved = `the team registry could not be read: ${String(error)}`;
      }
    }
  }

  const lead = scene.team.orchestrator !== '' ? scene.team.orchestrator : scene.team.operator;
  if (lead !== '') add(own(lead));
  return { targets, unresolved };
}

/** One message due in this pass: what the sender's record says, and the sentence the lead's
 *  aggregate repeats for it when the lead is owed this pass's word. */
type DueReport = {
  seat: string;
  dropDir: string;
  id: string;
  payload: RecordPayload;
  senders: ReportTarget[];
  unresolved: string | null;
  minutes: number;
  text: string;
  /** Whether the lead is told about this message in this pass: no stuck episode speaks for the
   *  seat, and no proven working turn younger than the bound may yet read it. */
  toLead: boolean;
  /** Every mailbox the message is reported to, in words: its senders, and the lead when told. */
  to: string[];
};

/**
 * Reports every message still unread at twice its seat's window, once, to two audiences with two
 * rules. The sender receives its own Runtime mailbox record, one per message, whatever the seat's
 * state. The team's lead receives one signed send-drop per pass listing the messages the lead is
 * owed: a message is left out while a stuck episode already speaks for its seat, and while a
 * proven working presence younger than `watch.stuck_after` (the `reading`, read as the stuck
 * report reads it) says a live turn may yet read it. A young turn therefore gives the lead
 * nothing and the stuck notice is the lead's only word for a stuck seat. No pane is touched,
 * which is why a watch without nudges runs this too. The sender's mailbox is the one its signed
 * `from_id` resolves to through this home's registries; a sender they cannot pin is reported to
 * the lead only, and the reason is said there and in the line. The words keep the three wake
 * states apart: a sent marker says its wake line was sent — or, when the wake was a webhook post,
 * that the seat's adapter took it — a still-reserved one says a wake was attempted and its
 * outcome is unconfirmed (a refused attempt's reservation is given back, so a standing
 * reservation is never a delivery that wrote nothing; a webhook post whose answer was never read
 * is named as such), and no marker says none was typed. The reservations are linked before the
 * lead's write; a write the lead's mailbox refuses releases every reservation the pass took, and
 * a later pass aggregates the same messages again — the sender records are write-once, so the
 * retry publishes each name once. A lead drop's id is fixed by the set of messages it lists, so a
 * lost marker finds the standing record rather than writing a second one.
 */
/** The marker beside a message whose sender was told no route is left to wake its seat. */
export function noRouteReportedPath(dropDir: string, id: string): string {
  return join(dropDir, `${id}.no-route-reported`);
}

/** Tells a message's senders, once, that its seat is a protected pane whose channel offer was
 *  given up before any push: nothing wakes it until the channel's re-offer. The lead is not a
 *  target here (it may be the very seat), and its own report keeps the generic 2N rule. */
function notifyNoRoute(scene: RetryScene, seat: string, dropDir: string, id: string, home: string, lead: ReportTarget | null, at: string, context: StatusContext, key: KeyObject): void {
  if (existsSync(noRouteReportedPath(dropDir, id))) return;
  // The pass listed the folder earlier: a read or an ack that landed since settles it, and the
  // same fresh check the regular report makes, under the same claim binding, comes first.
  if (isRead(dropDir, id, context, key, claimBindingIn(scene.root, scene.session, seat, id))) return;
  const payload = payloadOf(dropDir, id, home);
  if (payload === null || isRuntimeReport(payload)) return;
  const { targets } = reportTargets(scene, payload, home);
  const senders = targets.filter((target) => lead === null || target.root !== lead.root || target.session !== lead.session || target.to !== lead.to);
  if (senders.length === 0) return;
  if (!reserve(noRouteReportedPath(dropDir, id), { id, at, state: 'reserved' })) return;
  const text = `${seat}: a message from ${payload.from} has no route to wake its seat yet (id ${id}): the send's channel offer was given up before any push, and ${seat} is a protected pane that takes no ordinary typed pointer; the channel re-offers it as a numbered copy; the drop is at ${liveRecordPath(dropDir, id)}`;
  let landed = 0;
  for (const target of senders) {
    const outcome = writeRuntimeMailboxRecord({ root: target.root, home, to: target.to, id: `no-route-${id}`, text, session: target.session, at, once: true });
    if (outcome.ok) landed += 1;
  }
  if (landed === 0) {
    release(noRouteReportedPath(dropDir, id));
    return;
  }
  mark(noRouteReportedPath(dropDir, id), { id, at, state: 'reported', to: senders.map((target) => target.label) });
  scene.say(`${seat}: no route is left to wake it for ${id}; its sender was told`, true);
}

export type MissingRouteReports = {
  episodes: Map<string, { at: string; text: string; ownerStored: boolean; leadStored: boolean }>;
  notifyOwner(text: string): void;
};

type PersistedMissingRouteEpisode = {
  reason: string;
  at: string;
  text: string;
  ownerStored: boolean;
  leadStored: boolean;
};

type PersistedMissingRoutes = {
  v: 1;
  episodes: Record<string, PersistedMissingRouteEpisode>;
};

export function missingRouteEpisodesPath(dir: string): string {
  return join(dir, 'missing-route-episodes.json');
}

function readPersistedMissingRoutes(dir: string): PersistedMissingRoutes {
  try {
    const raw = JSON.parse(readFileSync(missingRouteEpisodesPath(dir), 'utf8')) as Partial<PersistedMissingRoutes>;
    const episodes: Record<string, PersistedMissingRouteEpisode> = {};
    if (raw.episodes && typeof raw.episodes === 'object') {
      for (const [k, v] of Object.entries(raw.episodes)) {
        if (
          v && typeof v === 'object'
          && typeof v.reason === 'string'
          && typeof v.at === 'string'
          && typeof v.text === 'string'
          && typeof v.ownerStored === 'boolean'
          && typeof v.leadStored === 'boolean'
        ) {
          episodes[k] = v;
        }
      }
    }
    return { v: 1, episodes };
  } catch {
    return { v: 1, episodes: {} };
  }
}

function writePersistedMissingRoutes(dir: string, data: PersistedMissingRoutes): void {
  const path = missingRouteEpisodesPath(dir);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.missing-route-episodes.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // Best-effort persistence: never break the watch pass on a transient write error.
  }
}

function clearPersistedMissingRoute(dir: string, session: string, seat: string): void {
  const key = `${session}\0${seat}`;
  const persisted = readPersistedMissingRoutes(dir);
  if (!(key in persisted.episodes)) return;
  delete persisted.episodes[key];
  writePersistedMissingRoutes(dir, persisted);
}

function pendingRouteMail<T extends { id: string }>(
  scene: RetryScene, mail: MailPass, seat: string, dropDir: string, unread: readonly T[], key: KeyObject,
): T | undefined {
  const context = { to: seat, root: scene.root, session: scene.session, lead: scene.team.orchestrator };
  return unread.find(({ id }) => {
    const payload = mail.recordAt(recordFile(dropDir, id), id);
    return payload !== null && !isRuntimeReport(payload) && !isSystemNotice(payload)
      && !isReadOrCleared(dropDir, id, context, key, claimBindingIn(scene.root, scene.session, seat, id));
  });
}

function missingRouteText(scene: RetryScene, seat: string, reason: string, id: string): string {
  const teamName = scene.session !== '' ? scene.session : scene.team.project;
  return `${teamName}: ${seat} has no live message route (${reason}). Unread mail is held in its inbox (id ${id}).`;
}

/** Report once per outage with pending mail. Persisted on disk so restarts and child passes do
 *  not repeat the notice, and never dropped into the dead seat's own inbox (a lead's own dead
 *  route climbs to the entity main instead). */
function reportMissingRoute(
  scene: RetryScene, reports: MissingRouteReports, seat: string, reason: string, pendingId: string,
  home: string, lead: ReportTarget | null,
): void {
  const key = `${scene.session}\0${seat}`;
  const persisted = readPersistedMissingRoutes(scene.dir);
  const stored = persisted.episodes[key];
  let episode = stored !== undefined && stored.reason === reason
    ? { at: stored.at, text: stored.text, ownerStored: stored.ownerStored, leadStored: stored.leadStored }
    : reports.episodes.get(seat);
  if (episode === undefined) {
    const text = missingRouteText(scene, seat, reason, pendingId);
    episode = { at: scene.now.toISOString(), text, ownerStored: false, leadStored: false };
    reports.episodes.set(seat, episode);
    reports.notifyOwner(text);
  } else {
    reports.episodes.set(seat, episode);
  }
  const hex = createHash('sha256').update(`live-route-loss\0${scene.root}\0${scene.session}\0${seat}\0${episode.at}`).digest('hex');
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const { text, at } = episode;
  if (!episode.ownerStored) {
    episode.ownerStored = writeRuntimeMailboxRecord({
      home, root: scene.root, session: scene.session, to: OWNER_MAILBOX, id: LIVE_ROUTE_NOTICE_PREFIX + id, text, at, once: true,
    }).ok;
  }
  if (!episode.leadStored) {
    const isSelf = lead !== null && lead.root === scene.root && lead.session === scene.session && lead.to === seat;
    if (lead === null) {
      episode.leadStored = true;
    } else if (!isSelf) {
      episode.leadStored = writeRuntimeNotice({
        home, root: lead.root, session: lead.session, lead: lead.to, id, body: text, at,
      }).ok;
    } else {
      // Never drop a notice about a seat's own dead route into that seat's own inbox:
      // climb to the entity main (locally via runtime notice, or remotely via alarm outbox).
      const entityMain = readEntityOrchestrator(home, teamIdOf(scene.root));
      if (entityMain !== null && (entityMain.root !== scene.root || entityMain.session !== scene.session || entityMain.seat !== seat)) {
        episode.leadStored = writeRuntimeNotice({
          home, root: entityMain.root, session: entityMain.session, lead: entityMain.seat, id, body: text, at,
        }).ok;
      } else if (entityMain === null) {
        const teamName = scene.session !== '' ? scene.session : scene.team.project;
        const climbed = deliverStreamAlarm({
          home,
          root: scene.root,
          project: scene.team.project,
          teamName,
          session: scene.session,
          seat,
          episode: id,
          why: `${seat} has no live message route (${reason}). Unread mail is held in its inbox (id ${pendingId}).`,
          at,
          idPrefix: 'evt-live-route',
        });
        episode.leadStored = climbed.outcome === 'told' || climbed.outcome === 'queued' || climbed.outcome === 'nobody';
      } else {
        // This seat is itself the entity main; the owner mailbox above is the only non-self target.
        episode.leadStored = true;
      }
    }
  }
  persisted.episodes[key] = { reason, ...episode };
  writePersistedMissingRoutes(scene.dir, persisted);
}

function isRuntimeReport(payload: RecordPayload): boolean {
  return payload.rule === LEAD_REPORT_RULE || payload.rule === IMPORTED_ALARM_RULE;
}

const DAEMON_ALARM_RULES = new Set([SEAT_STATUS_RULE, SEAT_BLOCKED_RULE, STUCK_CHILD_RULE]);
const OWNER_ALARM_WAIT_SECONDS = EVENT_THRESHOLDS.prompt_escalation_seconds;
const LEGACY_ALARM_ID = /^evt-(?:prompt-(?:lead|climb|remind)|cant-work)-/;
const OWNER_ALARM_BODY_LIMIT = 1000; // Keep a bounded excerpt within the owner page's signed record read limit.

function escalateUnreadAlarm(
  scene: RetryScene, mail: MailPass, dropDir: string, id: string, context: StatusContext,
  home: string, key: KeyObject,
): void {
  const path = recordFile(dropDir, id);
  const payload = mail.recordAt(path, id);
  if (payload === null || payload.to !== context.to || payload.session !== scene.session || payload.root !== scene.root) return;
  const isAlarm = (payload.from === 'daemon' && DAEMON_ALARM_RULES.has(payload.rule))
    || (payload.from === RUNTIME_FROM && payload.rule === IMPORTED_ALARM_RULE);
  if (!isAlarm || !(scene.now.getTime() - Date.parse(payload.at) >= OWNER_ALARM_WAIT_SECONDS * 1000)) return;
  if (isReadOrCleared(dropDir, id, context, key, claimBindingIn(scene.root, scene.session, context.to, id))) return;
  // MailPass retains only metadata + the single-line wake summary; re-read the rare overdue alarm
  // record on demand so the owner mailbox receives the exact multi-line body (up to 1,000 chars).
  const full = verifiedRecordAt(path, id, key);
  if (full === null || full.to !== context.to || full.session !== scene.session || full.root !== scene.root) return;
  writeOwnerAlarm(scene, home, context.to, id, full.body);
}

function writeOwnerAlarm(scene: RetryScene, home: string, seat: string, id: string, text: string): void {
  const digest = createHash('sha256').update(`unreached-alarm\0${scene.root}\0${scene.session}\0${seat}\0${id}`).digest('hex');
  const body = text.length <= OWNER_ALARM_BODY_LIMIT ? text : `${text.slice(0, OWNER_ALARM_BODY_LIMIT)}…`;
  writeRuntimeMailboxRecord({
    home, root: scene.root, session: scene.session, to: OWNER_MAILBOX, id: OWNER_ALARM_PREFIX + digest.slice(0, 32),
    at: scene.now.toISOString(), once: true,
    text: `${scene.session !== '' ? scene.session : scene.team.project}: alarm to ${seat} is still unread after ${OWNER_ALARM_WAIT_SECONDS / 60} minutes and has no live route (id ${id}).\n\n${body}`,
  });
}

export function reportUnreadDrops(scene: RetryScene, window: UnreadWindow, reading?: StuckReading, missingRoutes?: MissingRouteReports): void {
  // The host may keep a watch installed for a stopped session. Its inbox
  // stays intact, but a stop is no route-loss episode and owes no new mail.
  if (!scene.live.running) {
    missingRoutes?.episodes.clear();
    return;
  }
  const home = scene.home;
  if (home === undefined) return;
  const key = messageKeyState(home);
  if (key.kind !== 'key') return;
  // The pass's own mail reading, as the wake pass takes it: a caller that ran the wake with a
  // pass hands it in, and each folder is listed once for the whole pass.
  const mail = scene.mail ?? new MailPass({ dir: scene.dir, root: scene.root, session: scene.session, home, lead: scene.team.orchestrator });
  const nowMs = scene.now.getTime();
  const at = scene.now.toISOString();
  const leadName = scene.team.orchestrator !== '' ? scene.team.orchestrator : scene.team.operator;
  const lead: ReportTarget | null = leadName === ''
    ? null
    : { root: scene.root, session: scene.session, to: leadName, label: leadName };
  const due: DueReport[] = [];
  const routeReadings = new Map<string, PermittedEventLegs | undefined>();
  const noLiveRoute = (legs: PermittedEventLegs | undefined): boolean =>
    legs?.why === undefined && legs?.noLiveRoute !== undefined;
  // The one live turn that keeps the lead quiet: a proven working presence younger than
  // `watch.stuck_after` may read the message before any report is owed. Read as the stuck report
  // reads it, from the same per-pass map.
  const youngWorking = (seat: string): boolean => {
    if (reading === undefined) return false;
    const since = reading.workingSince.get(seat);
    if (since === undefined) return false;
    return nowMs - Date.parse(since) < reading.stuckAfterSeconds * 1000;
  };
  let blockedHistoryIds: Set<string> | null = null;
  let deliveredWakes: Map<string, string> | undefined;
  const hasBlockedHistory = (id: string): boolean => {
    if (blockedHistoryIds === null) {
      const historyRead = readHistory(scene.team.project, scene.root, home, {
        metadataOnly: true,
        lineIncludesAny: ['delivered-but-blocked'],
      });
      blockedHistoryIds = new Set(
        historyRead.ok
          ? historyRead.entries.filter((entry) => entry.outcome === 'delivered-but-blocked').map((entry) => entry.id)
          : [],
      );
    }
    return blockedHistoryIds.has(id);
  };
  for (const seat of scene.team.seats) {
    // A person writes no receipt; a drop to a human seat is read by the person, not by a watcher.
    // The retry pass's own give-up already names a drop no watcher read.
    if (seat.human === true) continue;
    const dropDir = seatMailDirIn(scene.dir, scene.session, seat.name);
    const context: StatusContext = { to: seat.name, root: scene.root, session: scene.session, lead: scene.team.orchestrator };
    // The seat's class is read only for a seat something waits at, as the wake pass reads it.
    const unread = mail.unread(seat.name);
    if (unread.length === 0) {
      if (!mail.partial(seat.name)) {
        missingRoutes?.episodes.delete(seat.name);
        clearPersistedMissingRoute(scene.dir, scene.session, seat.name);
      }
      continue;
    }
    // Two audiences, two rules. The senders are told as always, whatever the seat's state: the
    // drop is theirs and this 2N word is the one it is owed. The lead hears the generic line only
    // while no stuck episode already speaks for the seat and no proven working turn may yet read
    // the message; the stuck notice is then the lead's only word for a stuck seat, and a young
    // live turn gives the lead nothing.
    const leadSpeaks = stuckEpisodeFor(mail, seat.name, dropDir) === null && !youngWorking(seat.name);
    // Twice this seat's own window: the wake at N and the report at 2N read one value.
    const threshold = windowForSeat(window, seat) * 1000 * 2;
    const legs = scene.eventLegs?.(seat.name);
    routeReadings.set(seat.name, legs);
    if (missingRoutes !== undefined && legs !== undefined && legs.why === undefined && !seat.stopped && !seat.parked) {
      if (legs.noLiveRoute === undefined) {
        missingRoutes.episodes.delete(seat.name);
        clearPersistedMissingRoute(scene.dir, scene.session, seat.name);
      } else {
        const episode = missingRoutes.episodes.get(seat.name);
        if (episode?.ownerStored !== true || episode.leadStored !== true) {
          const pending = pendingRouteMail(scene, mail, seat.name, dropDir, unread, key.key);
          if (pending !== undefined) reportMissingRoute(scene, missingRoutes, seat.name, legs.noLiveRoute, pending.id, home, lead);
        }
      }
    }
    // A protected pane whose first channel offer was given up can still get a later re-offer.
    // The sender gets its own notice now, independently of the missing-route report above.
    // Only an explicit verdict counts: a lookup that could not read the settings or the delivery
    // chain answers without `pointer`, and that is not a protected pane.
    const protectedPane = legs?.pointer === false
      && claudeAdapterRoot(seat.cli, scene.root, home, seat.webhook !== undefined);
    if (protectedPane) {
      for (const message of unread) {
        if (!channelOfferGivenUp(seatFolderOf(dropDir, message.id), message.id)) continue;
        notifyNoRoute(scene, seat.name, dropDir, message.id, home, lead, at, context, key.key);
      }
    }
    for (const message of unread) {
      const age = nowMs - Date.parse(message.ts);
      if (age >= OWNER_ALARM_WAIT_SECONDS * 1000 && !seat.stopped && !seat.parked && noLiveRoute(legs)) {
        escalateUnreadAlarm(scene, mail, dropDir, message.id, context, home, key.key);
      }
      if (!(age >= threshold)) continue;
      if (existsSync(reportedPath(dropDir, message.id))) continue;
      // The pass listed this folder before the seat could read it: a receipt that landed since
      // is the read itself, and reporting the message as queued, not woken would tell its
      // sender of a loss it never suffered. The read is checked again for the few messages past
      // the window, never for the whole folder, with the same claim binding the listing applied
      // so a stale brief receipt cannot count here either.
      if (isRead(dropDir, message.id, context, key.key, claimBindingIn(scene.root, scene.session, seat.name, message.id))) continue;
      const woke = wakeMarkOf(dropDir, message.id);
      // A message whose blocked screen was already reported to the lead within 2N counts as
      // delivered-but-blocked, not lost: it never seeds a 2N queued-not-woken report.
      if (woke?.state === 'blocked' && hasBlockedHistory(message.id)) continue;
      const payload = payloadOf(dropDir, message.id, home);
      if (payload === null) continue;
      // A report or daemon notice is not a message to report about: served as an ordinary drop, it
      // waits for the lead's next read like any other message, and never seeds a report of itself.
      if (isRuntimeReport(payload) || isSystemNotice(payload)) continue;
      const { targets, unresolved } = reportTargets(scene, payload, home);
      if (targets.length === 0) continue;
      const senders = lead === null
        ? targets
        : targets.filter((target) => target.root !== lead.root || target.session !== lead.session || target.to !== lead.to);
      // The reservation is linked before the first write: one pass publishes, and one that finds
      // the name taken — a concurrent pass, or a crash between the write and its marker — spends
      // nothing. The lead drop's id is fixed by the set of messages it lists, so a lost marker
      // finds the standing record rather than writing a second report.
      if (!reserve(reportedPath(dropDir, message.id), { id: message.id, at, state: 'reserved' })) continue;
      const minutes = Math.max(1, Math.round(age / 60_000));
      const tried = woke === null ? wakeTryOf(dropDir, message.id) : null;
      // A re-send's pointer gives its marker back before the next attempt: the history still
      // names the line it typed, so "no wake line was typed" is said only when none was.
      const pointed = woke === null ? (deliveredWakes ??= deliveredTypedWakesOf(scene, home)).get(message.id) : undefined;
      const wakeWords = (woke === null
        ? tried !== null && tried.typed
          ? `a typed wake was tried ${String(tried.tries)} time${tried.tries === 1 ? '' : 's'} and none was confirmed`
          : pointed !== undefined
            ? `a typed wake was delivered at ${pointed} and the seat has not read it since`
            : 'no wake line was typed'
        : woke.state === 'reserved'
          ? woke.evidence === 'webhook'
            ? `a webhook wake was posted at ${woke.at} and its answer was not read`
            : `a wake was attempted at ${woke.at} and its outcome is unconfirmed`
          : woke.evidence === 'webhook'
            ? `its webhook adapter took the wake at ${woke.at}`
            : `its wake line was sent at ${woke.at}`) + capHeldWords(dropDir, nowMs);
      const where = `the drop is at ${liveRecordPath(dropDir, message.id)}`;
      // The record's state word matches the send-side one written when a walk stored a message
      // without waking the seat: `queued, not woken`. A sender reading either line finds the
      // same words, and the wake words behind them say what this daemon's re-wake did.
      const text = unresolved === null
        ? `${seat.name}: a message from ${payload.from} is queued, not woken - unread for ${minutes} min (id ${message.id}); ${wakeWords}; ${where}`
        : `${seat.name}: a message from ${payload.from} is queued, not woken - unread for ${minutes} min (id ${message.id}); ${wakeWords}; ${where}; the sender's own mailbox could not be resolved (${unresolved}), so this report goes to the team's lead only`;
      due.push({
        seat: seat.name,
        dropDir,
        id: message.id,
        payload,
        senders,
        unresolved,
        minutes,
        text,
        toLead: leadSpeaks,
        to: [...senders.map((target) => target.label), ...(lead === null || !leadSpeaks ? [] : [lead.label])],
      });
    }
  }
  // Some runtime climbs fall back directly to a signed legacy mailbox record. Reuse the
  // pass's verified listing, then check its receipt again before raising it to the owner.
  if (scene.eventLegs !== undefined) {
    for (const alarm of mail.unacked()) {
      if (alarm.from !== OWNER_RECORD_FROM || !LEGACY_ALARM_ID.test(alarm.id)
        || !(nowMs - Date.parse(alarm.at) >= OWNER_ALARM_WAIT_SECONDS * 1000)) continue;
      const seat = scene.team.seats.find((candidate) => candidate.name === alarm.to);
      if (seat === undefined || seat.human || seat.stopped || seat.parked) continue;
      if (!routeReadings.has(seat.name)) routeReadings.set(seat.name, scene.eventLegs(seat.name));
      if (!noLiveRoute(routeReadings.get(seat.name))) continue;
      if (legacyReceiptMatches(receiptFile(scene.root, seat.name, alarm.id), seat.name, alarm.id, scene.root, scene.session, key.key)) continue;
      writeOwnerAlarm(scene, home, seat.name, alarm.id, alarm.body);
    }
  }
  if (due.length === 0) return;
  // The lead's one signed drop for the pass carries only the messages the lead is owed this
  // pass: an episode's notice already speaks for its seat, and a young proven turn is not a
  // stall yet. A repeat pass with the same set finds the same id on disk and writes nothing.
  const leadDue = due.filter((one) => one.toLead);
  let leadId: string | null = null;
  let leadNew = false;
  if (lead !== null && leadDue.length > 0) {
    const header = leadDue.length === 1
      ? '1 message has been unread past the report window:'
      : `${String(leadDue.length)} messages have been unread past the report window:`;
    const body = [header, ...leadDue.map((one) => `- ${one.text}`)].join('\n');
    const outcome = writeLeadReportDrop(lead, home, leadDue.map((one) => one.id), body, at);
    if (!outcome.ok) {
      // The lead's mailbox took nothing: every reservation this pass made goes back, and a later
      // pass may aggregate the same messages again. The sender records are written after this
      // point, so nothing was sent.
      for (const one of due) release(reportedPath(one.dropDir, one.id));
      scene.say(
        leadDue.length === 1
          ? `the unread report for ${leadDue[0]?.id ?? ''} was not written (${lead.label}: ${outcome.error}); nothing was sent`
          : `the unread report for ${String(leadDue.length)} messages was not written (${lead.label}: ${outcome.error}); nothing was sent`,
        true,
      );
      return;
    }
    leadId = outcome.id;
    leadNew = outcome.existing !== true;
  }
  for (const one of due) {
    let published = 0;
    let existed = 0;
    let failure: string | null = null;
    for (const target of one.senders) {
      const outcome = writeRuntimeMailboxRecord({
        root: target.root,
        home,
        to: target.to,
        id: `unread-${one.id}`,
        text: one.text,
        session: target.session,
        at,
        once: true,
      });
      if (!outcome.ok) {
        failure = `${target.label}: ${outcome.error}`;
        continue;
      }
      if (outcome.existing === true) existed += 1;
      else published += 1;
    }
    if (lead !== null && one.toLead) {
      if (leadNew) published += 1;
      else existed += 1;
    }
    const marker = leadId === null ? { id: one.id, at } : { id: one.id, at, report: leadId };
    if (failure !== null && published === 0 && existed === 0) {
      // Nothing was published: the reservation goes back, and a later pass may speak.
      release(reportedPath(one.dropDir, one.id));
      scene.say(`${one.seat}: the unread report for ${one.id} was not written (${failure}); nothing was sent`, true);
      continue;
    }
    if (failure !== null) {
      // Part of it landed. The reservation stays spent — a repeat could duplicate the part
      // that did — and the line says what did not land.
      mark(reportedPath(one.dropDir, one.id), { ...marker, state: 'partial', to: one.to });
      scene.say(
        `${one.seat}: the unread report for ${one.id} reached ${String(published + existed)} of ${String(one.senders.length + (lead === null || !one.toLead ? 0 : 1))} mailboxes (${failure})`,
        true,
      );
      continue;
    }
    mark(reportedPath(one.dropDir, one.id), { ...marker, state: 'reported', to: one.to });
    // A record already at a mailbox is the first publication still standing; only a pass that
    // wrote something new says the line again.
    if (published > 0) {
      const reached = one.to.join(' and ');
      scene.say(
        one.unresolved === null
          ? `${one.seat}: a message from ${one.payload.from} was still unread after ${one.minutes} min; reported to ${reached}`
          : `${one.seat}: a message from ${one.payload.from} was still unread after ${one.minutes} min; reported to ${reached} only: the sender's own mailbox could not be resolved (${one.unresolved})`,
        true,
      );
    }
  }
}

/** The seat's incarnation for its wake attempts: the launch identity `team` recorded (or the agent
 *  session herdr reported) and the pane. 'unknown' when neither is recorded. */
function seatIncarnation(dir: string, session: string, seat: string, pane: string): string {
  try {
    const held = readStateShared(dir).sessions[session]?.seats[seat];
    const stamp = held?.launched !== undefined ? JSON.stringify(held.launched) : (held?.agent_session ?? null);
    return incarnationOf(stamp, pane);
  } catch {
    return incarnationOf(null, null);
  }
}
