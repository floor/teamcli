// A lead is told when one of its seats stops. The watch already knows each seat's state on every
// pass; this module turns the change into one message through the normal delivery path, so an
// idle lead is woken and nothing is typed over a draft or into a protected pane.
//
// - A seat that goes from working to idle is reported once per idle episode, after a settle time
//   (policy `seat-notice`, ten seconds by default: long enough for a queued next turn to start,
//   short enough that a lead is not left waiting). Seats that go idle in the same window share one
//   message. A seat that already wrote to its lead during that turn is not reported: that message
//   is the notification.
// - A stuck seat is reported at once, with the reason: unsent text, a dialog, a login or limit
//   screen, a repeated API error, or a CLI that has exited. An exited seat is never restarted
//   here, since a person may have stopped it on purpose; the message gives the restart command.
// - A lead is never told about itself. A lead that is stuck, stopped or unreachable is reported to
//   the entity's main orchestrator instead. When that orchestrator runs on another machine, the
//   notice is kept in this machine's alarm outbox for it to pull, as the other climbs are.
//
// The ledger is durable, so a watch restart repeats no notice and misses no episode that began
// while it was down. Dialog notices also keep bounded excerpts and a fingerprint for answer.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { listUnread } from '../mcp/inbox.ts';
import { EVENT_THRESHOLDS } from '../policy/events.ts';
import { seatListingDirs, seatMailDirIn } from '../queue/mail-tree.ts';
import { resetInstant, resetKey } from '../quota/limit-reset.ts';
import { readRecord, verifyRecord } from '../send/record.ts';
import { isSystemNotice } from '../send/system-notice.ts';
import { messageKeyState } from '../store/keys.ts';
import type { Reset } from './screen.ts';
import type { DeadConnectionAction } from './screen-data.ts';
import type { HistoryEntry } from '../send/history.ts';
import type { SeatObservation } from './check.ts';
import { plainLine } from '../launch/plain.ts';
import type { PermissionPrompt, PermissionVerdict } from '../permissions/permission-dialog.ts';
import { DIALOG_RENOTIFY_MS } from './checks/prompt-escalation.ts';

export const SEAT_NOTICE_POLICY = 'seat-notice';
export const SEAT_NOTICE_DEFAULT_SECONDS = 10;

/** A stuck screen must hold this long: a dialog can flash by inside a turn. */
export const STUCK_CONFIRM_MS = 5_000;
/** Give the person typing in a quiet pane three minutes of unchanged input. */
export const DRAFT_CONFIRM_MS = 3 * 60_000;
/** A seat with no CLI must stay so this long: a swap or a restart passes through it. */
export const EXITED_CONFIRM_MS = 10_000;
/** A CLI first seen this soon after it started may still be on its launch turn. */
export const BOOT_WINDOW_MS = 120_000;
/** How many passes try one undelivered notice before it is logged and dropped. */
export const NOTICE_TRIES = 3;
/** Bound after which a seat sitting idle with unread mail is reported as possibly stuck:
 *  sourced from `EVENT_THRESHOLDS.held_threshold_seconds` (600 s, `src/policy/events.ts:161`). */
export const IDLE_UNREAD_STUCK_MS = EVENT_THRESHOLDS.held_threshold_seconds * 1000;

import { isIdleByDesignRole, isStandbyRole } from '../send/idle-by-design.ts';
export { isIdleByDesignRole, isStandbyRole };

/** Whether a project, entity, or session name marks a test team (e.g. `teamtest`, `demo-test`). */
export function isTestTeamName(name: string | null | undefined): boolean {
  if (name === null || name === undefined || name === '') return false;
  return /(?:^|[-_.])test(?:$|[-_.])|^teamtest/i.test(name.trim());
}

/** Verified direct-mail unread count and oldest signed timestamp (ms) for a seat.
 *  Uses `listUnread` (excluding receipt/marker files, read/replied/acked/cleared drops, and
 *  superseded/carried briefs), then excludes daemon/runtime system notices (`isSystemNotice`),
 *  broadcasts, self-drops, and unverified/legacy drops. */
export function directUnreadSummary(input: {
  dir: string;
  root: string;
  home: string;
  session: string;
  seat: string;
  lead?: string;
}): { count: number; oldestMs: number } | null {
  try {
    const dropDir = seatMailDirIn(input.dir, input.session, input.seat);
    const unread = listUnread(
      dropDir,
      { root: input.root, session: input.session, to: input.seat, ...(input.lead === undefined ? {} : { lead: input.lead }) },
      input.home,
      undefined,
      undefined,
      { queue: 'skip' },
    );
    if (unread.length === 0) return null;
    const key = messageKeyState(input.home);
    if (key.kind !== 'key') return null;
    const folders = seatListingDirs(dropDir);
    let count = 0;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const msg of unread) {
      if (msg.legacy === true) continue;
      let verified = null;
      for (const folder of folders) {
        const read = readRecord(join(folder, msg.id), msg.id);
        if (read.ok && read.record !== null && verifyRecord(read.record, key.key)) {
          verified = read.record.payload;
          break;
        }
      }
      if (verified === null) continue;
      if (verified.to !== input.seat) continue;
      if (verified.from === input.seat) continue;
      if (isSystemNotice(verified)) continue;
      if (/\bbroadcast\b/i.test(verified.rule)) continue;
      count += 1;
      const ts = Date.parse(verified.at);
      const fallback = Date.parse(msg.ts);
      const at = Number.isFinite(ts) ? ts : fallback;
      if (Number.isFinite(at) && at < oldestMs) oldestMs = at;
    }
    return count > 0 && Number.isFinite(oldestMs) ? { count, oldestMs } : null;
  } catch {
    return null;
  }
}

export type StuckCause = 'unsent' | 'dialog' | 'login' | 'limit' | 'api-error' | 'exited' | 'machine-restart' | 'idle-unread' | 'dead-connection' | 'unknown-screen';

const CLI_ABSENT: ReadonlySet<StuckCause> = new Set(['exited', 'machine-restart']);

export type SeatReading =
  | { kind: 'off' }
  | { kind: 'other' }
  | { kind: 'wake' }
  | { kind: 'working' }
  | { kind: 'idle'; turn?: { from: number; to: number } }
  | {
    kind: 'stuck'; cause: StuckCause; text: string; turn?: { from: number; to: number };
    draftSince?: number;
    quota?: { reset: Reset | null; vendor: string };
    deadConnectionAction?: DeadConnectionAction;
  };

/** What one observation says about the seat, for this module alone. A stopped or parked seat is
 *  someone's decision and is not watched here. */
export function seatReadingOf(
  seat: SeatObservation,
  nativeWorking: ReadonlySet<string>,
  recordedPaneRunsCli?: (seat: string) => boolean,
): SeatReading {
  if (seat.stopped || seat.parked) return { kind: 'off' };
  // Persisted exit episodes have their own daemon fan-out to both lead and main.
  if (seat.exit !== undefined) return { kind: 'off' };
  const absent: SeatReading = seat.machineRestarted === true
    ? { kind: 'stuck', cause: 'machine-restart', text: 'has not returned since the machine restarted' }
    : { kind: 'stuck', cause: 'exited', text: 'its CLI has exited' };
  if (!seat.running) {
    if (!seat.herdr) return { kind: 'other' };
    // A seat absent from team state is not running (e.g. dropped by `team down`), so any prior
    // exit observation clears rather than persisting across the confirmation window.
    if (seat.recorded === undefined) return { kind: 'off' };
    if (seat.recorded !== 'ready' && seat.recorded !== 'named') return { kind: 'other' };
    // The terminal host can list a seat's CLI on its recorded pane without the seat's name (after a restore):
    // the pass found no agent by name, but a CLI is there, so nothing has exited.
    return recordedPaneRunsCli?.(seat.name) === true ? { kind: 'other' } : absent;
  }
  if (seat.identity === 'gone') return absent;
  const screen = seat.screen;
  switch (screen.kind) {
    case 'permission':
    case 'plan approval':
    case 'confirmation':
    case 'trust':
    case 'question':
    case 'exit question': {
      const asked = seat.dialogText === null ? '' : `: "${seat.dialogText.replace(/\s+/g, ' ').slice(0, 120)}"`;
      return { kind: 'stuck', cause: 'dialog', text: `a ${screen.kind} dialog is up${asked}` };
    }
    case 'login':
      return { kind: 'stuck', cause: 'login', text: 'a login screen is up' };
    case 'resume picker':
      return { kind: 'stuck', cause: 'dialog', text: 'a session-not-found resume picker is up' };
    case 'dead connection':
      return {
        kind: 'stuck',
        cause: 'dead-connection',
        text: screen.line === undefined ? 'dead connection' : `dead connection: ${screen.line}`,
        deadConnectionAction: screen.action ?? 'alert',
      };
    default:
      break;
  }
  // A limit screen is read at the composer, so it is the pane's current state: a herdr or native
  // "working" over it is a turn that failed into the same wall, not work. Read as working, each
  // such blip would end the wall and start a new idle episode, and a new notice.
  if ((seat.working || seat.backgroundWork === true || nativeWorking.has(seat.name)) && screen.kind !== 'rate limit') return { kind: 'working' };
  if (screen.kind === 'rate limit') {
    const reset = screen.reset === null ? '' : ` (resets ${screen.reset.value})`;
    // A rule that names what the screen needs (a full context, a model switch) says that, not
    // a bare usage limit: the lead's repair differs.
    const what = screen.reason === undefined || screen.reason === 'out of tokens' ? 'a usage limit screen is up' : `its screen reads ${screen.reason}`;
    const text = `${what}${reset}`;
    return screen.reason?.startsWith('context full:') === true
      ? { kind: 'stuck', cause: 'limit', text }
      : { kind: 'stuck', cause: 'limit', text, quota: { reset: screen.reset, vendor: seat.vendor } };
  }
  if (screen.kind === 'provider error') {
    const status = screen.status === undefined ? '' : ` (${screen.status})`;
    return { kind: 'stuck', cause: 'api-error', text: `its turns end in a repeated API error${status}` };
  }
  // A choice dialog caught by the safety floor stays on the stuck path, naming "choice dialog"
  // rather than "screen not recognised".
  if (screen.kind === 'unknown' && screen.provenance === 'floor') {
    const tail = seat.screenTail !== undefined && seat.screenTail.length > 0
      ? `; last lines: ${seat.screenTail.join(' | ')}`
      : '';
    return {
      kind: 'stuck',
      cause: 'unknown-screen',
      text: `choice dialog${tail}`,
    };
  }
  // An unrecognised screen keeps holding wakes (fail-closed: a real dialog may be unrecognised)
  // and alerts the lead after one check with the last few sanitised screen lines.
  if (screen.kind === 'unknown' && seat.screenTail !== undefined && seat.screenTail.length > 0) {
    const offset = seat.agent?.viewport?.offsetFromBottom;
    return {
      kind: 'stuck',
      cause: 'unknown-screen',
      text: offset !== undefined && offset > 0
        ? `viewport scrolled up ${String(offset)} rows at the last inventory; live bottom unread; last lines: ${seat.screenTail.join(' | ')}`
        : `screen not recognised; last lines: ${seat.screenTail.join(' | ')}`,
    };
  }
  if (!seat.quiet) return { kind: 'other' };
  if (screen.kind === 'unsent') {
    // The box still holds text and must be left alone. Its exact TeamCLI pointer is neither a
    // person's draft nor evidence that a turn finished.
    if (seat.ownBox === 'wake') return { kind: 'wake' };
    return seat.draftSince === undefined
      ? { kind: 'other' }
      : { kind: 'stuck', cause: 'unsent', text: 'unsent text', draftSince: seat.draftSince };
  }
  return screen.kind === 'idle' ? { kind: 'idle' } : { kind: 'other' };
}

type QuotaNotice = { reset: Reset | null; resetAt: number | null; since: number; told?: true };

export type SeatEntry = {
  dialogNotice?: DialogNotice;
  phase: 'quiet' | 'working' | 'idle' | 'stuck';
  /** The earliest this turn can have begun: the last moment the seat was seen not working. */
  turnFrom?: number;
  quietAt?: number;
  idleSince?: number;
  told?: true;
  stuck?: { cause: StuckCause; text: string; since: number; told?: true; checks?: number };
  tries?: number;
  /** A lasting trouble the lead already heard of, carried through the seat's later turns. */
  kept?: { cause: StuckCause; text: string };
  /** A quota episode survives turn readings and a relaunch. */
  quota?: QuotaNotice;
  /** The start of the CLI process this entry describes. */
  launch?: number;
  /** The next turn may be the launch's own: it counts only if a message reached the seat since. */
  boot?: true;
  /** Durable episode tracker for a seat sitting idle with unread mail past `IDLE_UNREAD_STUCK_MS`. */
  idleUnread?: { since: number; told?: true };
  /** Independent of turns: a drift ends only on a measured match or when the seat stops. */
  permissionMode?: { since: number; told?: true };
};

/** Non-quota limit screens and repeated API errors can persist across reported turns. */
const LASTING: ReadonlySet<StuckCause> = new Set(['limit', 'api-error']);

export type NoticeLedger = {
  v: 1;
  sessions: Record<string, Record<string, SeatEntry>>;
  /** Last UTC calendar day (`YYYY-MM-DD`) an idle-by-design unread digest was sent per session. */
  digestDay?: Record<string, string>;
};

/** One seat's next ledger entry. Undefined forgets the seat. `launch` is the start of the CLI now
 *  in its pane, when the state records one: a new process begins a new life, whose first turn may
 *  be only its launch. */
export function stepSeat(held: SeatEntry | undefined, reading: SeatReading, now: number, launch: number | null = null): SeatEntry | undefined {
  const quota = held?.quota;
  if (reading.kind === 'stuck' && reading.quota !== undefined) {
    const { reset, vendor } = reading.quota;
    const resetAt = reset === null ? null : resetInstant(reset, quota?.since ?? now, vendor);
    const same = quota !== undefined && (reset === null || quota.reset === null
      || resetKey(reset) === resetKey(quota.reset) || (resetAt !== null && resetAt === quota.resetAt));
    const legacy = held?.kept?.cause === 'limit' ? held.kept
      : held?.stuck?.cause === 'limit' && held.stuck.told ? held.stuck : undefined;
    const next: QuotaNotice = same
      ? quota.reset === null && reset !== null ? { ...quota, reset, resetAt } : quota
      : {
        reset, resetAt: reset === null ? null : resetInstant(reset, now, vendor), since: now,
        ...(quota === undefined && legacy?.text === reading.text ? { told: true as const } : {}),
      };
    const text = reset === null && next.reset !== null ? `${reading.text} (resets ${next.reset.value})` : reading.text;
    return {
      phase: 'stuck', quietAt: now, quota: next,
      stuck: { cause: 'limit', text, since: next.since, ...(next.told ? { told: true as const } : {}) },
      ...(same && held?.tries !== undefined ? { tries: held.tries } : {}),
      ...(launch === null ? {} : { launch }),
    };
  }
  let entry = held;
  if (launch !== null && reading.kind !== 'off') {
    if (held === undefined) {
      if (now - launch < BOOT_WINDOW_MS) entry = { phase: 'quiet', quietAt: launch, launch, boot: true };
    } else if (held.launch !== undefined && held.launch !== launch) {
      // Counted from the launch, not from this look: a pass can first read the new launch after
      // the seat's first real turn has already ended, and that turn is still owed its notice.
      entry = { phase: 'quiet', quietAt: launch, launch, boot: true };
    }
  }
  let next = stepPhase(entry, reading, now);
  if (quota !== undefined) {
    const beforeReset = quota.resetAt !== null && now < quota.resetAt;
    const finished = reading.kind === 'idle' && (entry?.phase === 'working'
      || (reading.turn !== undefined && reading.turn.to > (entry?.quietAt ?? quota.since) && reading.turn.to <= now));
    const recovered = reading.kind === 'off' || finished;
    if (beforeReset || !recovered) next = { ...(next ?? { phase: 'quiet' as const }), quota };
    else if (next !== undefined) delete next.quota;
  }
  return next === undefined || launch === null ? next : { ...next, launch };
}

/** The lasting trouble this entry carries, or the one it just told. */
function keptOf(entry: SeatEntry | undefined): { kept?: { cause: StuckCause; text: string } } {
  if (entry?.kept !== undefined && LASTING.has(entry.kept.cause)) return { kept: entry.kept };
  const stuck = entry?.stuck;
  return stuck?.told === true && LASTING.has(stuck.cause) && (stuck.cause !== 'limit' || entry?.quota === undefined)
    ? { kept: { cause: stuck.cause, text: stuck.text } } : {};
}

function stepPhase(entry: SeatEntry | undefined, reading: SeatReading, now: number): SeatEntry | undefined {
  const boot = entry?.boot === true ? { boot: true as const } : {};
  switch (reading.kind) {
    case 'off':
      return undefined;
    case 'other':
      return entry;
    case 'wake': {
      if (entry?.stuck?.cause === 'unsent') {
        // The text that started the draft clock is gone. Keep the last observation time
        // so the next empty frame can still place a native turn that finished in between.
        return { phase: 'quiet', quietAt: entry.quietAt ?? now, ...boot };
      }
      if (entry?.kept?.cause === 'unsent') {
        const { kept: _ended, ...rest } = entry;
        return rest;
      }
      return entry;
    }
    case 'working':
      if (entry?.phase === 'working') return entry;
      // Only a seat that has not finished a turn since its launch can still be on the launch's.
      return { phase: 'working', turnFrom: entry?.quietAt ?? now, ...(entry?.phase === 'quiet' ? boot : {}), ...keptOf(entry) };
    case 'idle': {
      // The CLI's own record of its last turn. One that ended after the last look ran between two
      // passes, too short to be seen running: it is an episode like any other.
      const turn = reading.turn;
      if ((entry?.phase === 'idle' || entry?.phase === 'quiet') && turn !== undefined && entry.quietAt !== undefined && turn.to > entry.quietAt) {
        return { phase: 'idle', turnFrom: turn.from, idleSince: turn.to, quietAt: now, ...boot };
      }
      if (entry?.phase === 'idle') {
        // An empty box ends a kept trouble: the next draft is a new one.
        const { kept: _ended, ...rest } = entry;
        return { ...rest, quietAt: now };
      }
      // A turn seen running, or one that ran into a dialog and came back, ends an episode here.
      if (entry?.turnFrom !== undefined && (entry.phase === 'working' || entry.phase === 'stuck')) {
        const ended = turn !== undefined && turn.to >= entry.turnFrom && turn.to <= now;
        return { phase: 'idle', turnFrom: ended ? turn.from : entry.turnFrom, idleSince: ended ? turn.to : now, quietAt: now, ...boot };
      }
      return { phase: 'quiet', quietAt: now, ...boot };
    }
    case 'stuck': {
      // The same lasting trouble the lead already heard of is not told again. A turn that ended
      // into it is still a finished turn, and its idle notice names the trouble.
      const known = keptOf(entry).kept;
      if (entry !== undefined && LASTING.has(reading.cause) && known?.cause === reading.cause) {
        const kept = { cause: reading.cause, text: reading.text };
        const turn = reading.turn;
        const between = turn !== undefined && entry.quietAt !== undefined && turn.to > entry.quietAt;
        if (entry.phase === 'working' || between) {
          return { phase: 'idle', turnFrom: between ? turn.from : entry.turnFrom ?? now, idleSince: between ? turn.to : now, quietAt: now, kept, ...boot };
        }
        return { ...entry, quietAt: now, ...(entry.phase === 'idle' ? { kept } : {}) };
      }
      const same = entry?.stuck?.cause === reading.cause
        && (reading.cause !== 'unsent' || entry.stuck.since === reading.draftSince)
        ? entry.stuck : undefined;
      // A seat that came back from an exit starts afresh: its restart is not a finished turn.
      const turnFrom = CLI_ABSENT.has(reading.cause) ? undefined : entry?.turnFrom;
      const checks = reading.cause === 'unknown-screen' ? (same === undefined ? 1 : (same.checks ?? 1) + 1) : undefined;
      return {
        phase: 'stuck',
        ...(turnFrom === undefined ? {} : { turnFrom }),
        quietAt: now,
        stuck: same === undefined
          ? { cause: reading.cause, text: reading.text, since: reading.draftSince ?? now, ...(checks === undefined ? {} : { checks }) }
          : { ...same, text: reading.text, ...(checks === undefined ? {} : { checks }) },
        ...(same === undefined || entry?.tries === undefined ? {} : { tries: entry.tries }),
        ...boot,
      };
    }
  }
}

export function seatNoticePath(dir: string): string {
  return join(dir, 'seat-notices.json');
}

function readLedger(dir: string): NoticeLedger {
  try {
    const parsed = JSON.parse(readFileSync(seatNoticePath(dir), 'utf8')) as NoticeLedger;
    if (parsed.v === 1 && typeof parsed.sessions === 'object' && parsed.sessions !== null) return parsed;
  } catch {
    // An absent or damaged ledger starts empty: the seats read as already quiet, so it repeats nothing.
  }
  return { v: 1, sessions: {} };
}

function writeLedger(dir: string, ledger: NoticeLedger): boolean {
  const path = seatNoticePath(dir);
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
    renameSync(next, path);
    return true;
  } catch {
    return false;
  }
}

/** Whether this seat's current trouble, of one of these causes, has already been told here. The
 *  watch's older notice asks it, so one trouble is one message whichever path sees it first. */
export function seatNoticeTold(dir: string, session: string, seat: string, causes: readonly StuckCause[]): boolean {
  const stuck = readLedger(dir).sessions[session]?.[seat]?.stuck;
  return stuck?.told === true && causes.includes(stuck.cause);
}

export type NoticeTarget = { root: string; session: string; seat: string };

export type DialogNotice = {
  pane: string;
  cli: string;
  prompt: PermissionPrompt;
  policy: PermissionVerdict;
  at: number;
  told?: true;
  /** Persistent episode identifier kept across 5-minute re-notifications (OD-20261213-11). */
  episode?: string;
  /** Number of notices emitted for this dialog episode. */
  attempt?: number;
  /** Timestamp (ms) of the last notice emitted for this dialog episode. */
  lastNotifiedAt?: number;
};

export function dialogAnswerId(root: string, session: string, notice: DialogNotice): string {
  return createHash('sha256').update(JSON.stringify([root, session, notice.pane, notice.cli, notice.prompt.fingerprint, notice.at])).digest('hex');
}

/** Only an episode actually delivered to the lead/coordinator is an answerable notice. */
export function readDialogNotice(dir: string, session: string, seat: string): DialogNotice | null {
  const entry = readLedger(dir).sessions[session]?.[seat];
  return entry?.stuck?.told === true && entry.dialogNotice?.told === true ? entry.dialogNotice : null;
}

/** Grace window after a daemon/watch restart before escalating an unreachable local lead to the
 *  entity's main orchestrator (120 s: covers the measured channel/bus reconnect window). */
export const POST_RESTART_LEAD_GRACE_MS = 120_000;

export type SeatNoticeInput = {
  dir: string;
  root: string;
  session: string;
  project: string;
  /** The team's lead, or '' when it names none. */
  lead: string;
  observations: readonly SeatObservation[];
  dialogPolicy?(observation: SeatObservation): PermissionVerdict;
  nativeWorking: ReadonlySet<string>;
  /** The seat's last finished turn by its CLI's own events, where it reports them. */
  nativeTurn?(seat: string): { from: number; to: number } | null;
  now: number;
  /** When this watch/daemon instance started, in ms; holds lead-unreachable escalation during
   *  `POST_RESTART_LEAD_GRACE_MS` so reconnecting leads are not falsely escalated. */
  restartedAt?: number;
  /** The seat's settle time in ms from the policy chain; null when the policy turns it off. */
  delayOf(seat: string): number | null;
  /** The start of the CLI process in the seat's pane, in ms, when the state records one. */
  launchOf?(seat: string): number | null;
  /** The delivery history, read only when a seat is due. */
  history(): readonly HistoryEntry[];
  /** The seat's live task lease, when it holds one. */
  leaseOf?(seat: string): string | null;
  /** The entity's main orchestrator, when the registry names one. */
  main(): NoticeTarget | null;
  /** When `main` names nobody: keeps the notice in this machine's alarm outbox for the entity's
   *  orchestrator on another machine. `none` when no outbox applies (the team names no entity). */
  keepRemote?(seat: string, body: string, id: string): 'queued' | 'none' | 'failed';
  /** Whether the quota ledger holds a wall for this seat that the lead was already told of. While
   *  it does, neither a limit notice nor an idle one is sent for the seat: the wall is one
   *  episode, and the ledger's own "working again" ends it. */
  walled?(seat: string): boolean;
  /** Whether the watch's older blocked or prompt notice already told the lead of this trouble. */
  toldElsewhere?(seat: string, cause: StuckCause): boolean | 'kept';
  /** Whether the seat's recorded pane still runs a CLI that herdr lists without another seat's
   *  name. A seat the pass found by no name is not exited while this holds. */
  recordedPaneRunsCli?(seat: string): boolean;
  /** Unread drop count and oldest unread timestamp (ms) for a seat, for the idle-with-unread bound. */
  unreadOf?(seat: string): { count: number; oldestMs: number } | null;
  /** Entity name for test-team suppression on idle-with-unread alerts. */
  entity?: string | null;
  /** Skip idle-with-unread alerts altogether (e.g. paused team or test team). */
  skipIdleUnread?: boolean;
  /** Declared seat role, used to skip standby seats and group idle-by-design seats into a daily digest. */
  seatRole?(seat: string): string | undefined;
  /** Whether a seat is a human pane (skipped by idle-with-unread alerts). */
  isHuman?(seat: string): boolean;
  /** Plain restart (never --fresh or --abandon) for a seat whose profile declares
   *  `dead_connection.action: restart`. Absent or returning `{ ok: false }` falls back to alerting. */
  restartPlain?(seat: string): Promise<{ ok: boolean; text?: string }>;
  send(target: NoticeTarget, body: string, id: string): Promise<{ ok: boolean; text: string }>;
  log(line: string): void;
};

const clock = (at: number): string => `${new Date(at).toISOString().slice(11, 19)}Z`;

function formatElapsed(ms: number): string {
  const totalMin = Math.max(1, Math.floor(ms / 60_000));
  if (totalMin < 60) return `${String(totalMin)} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${String(h)} h` : `${String(h)} h ${String(m)} min`;
}

function preview(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

/** The seat's last task, if anything says what it was: its live lease, or the last message its
 *  lead sent it. A history line that keeps no body names the message instead. */
function lastTaskOf(input: SeatNoticeInput, seat: string, entries: readonly HistoryEntry[]): string | null {
  const lease = input.leaseOf?.(seat) ?? null;
  if (lease !== null) return `task ${lease}`;
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const one = entries[at]!;
    if (one.to !== seat || one.from !== input.lead) continue;
    return one.body === '' ? `your message ${one.id}` : `"${preview(one.body)}"`;
  }
  return null;
}

function reportedSince(entries: readonly HistoryEntry[], seat: string, lead: string, from: number): boolean {
  return entries.some((one) => one.from === seat && one.to === lead && Date.parse(one.ts) >= from);
}

function noticeId(target: NoticeTarget, keys: readonly string[]): string {
  const hex = createHash('sha256').update(`seat-notice\0${target.root}\0${target.session}\0${target.seat}\0${[...keys].sort().join('\0')}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Due = { seat: string; key: string; line: string; mark(entry: SeatEntry): void };

/**
 * One notice pass: reads each seat, advances the ledger, and sends what is due. Returns when the
 * next one falls due, so the hosted watch can run a pass then instead of at its interval.
 */
export async function runSeatNotices(input: SeatNoticeInput): Promise<number | null> {
  const ledger = readLedger(input.dir);
  const before = JSON.stringify(ledger.sessions[input.session] ?? {});
  const beforeDigestDay = ledger.digestDay?.[input.session];
  const seats: Record<string, SeatEntry> = {};
  const held = ledger.sessions[input.session] ?? {};
  const readings = new Map<string, SeatReading>();
  for (const observation of input.observations) {
    if (observation.seat === undefined) continue;
    const seen = seatReadingOf(observation, input.nativeWorking, input.recordedPaneRunsCli);
    const turn = seen.kind === 'idle' || seen.kind === 'stuck' ? input.nativeTurn?.(observation.name) ?? null : null;
    const reading: SeatReading = (seen.kind === 'idle' || seen.kind === 'stuck') && turn !== null ? { ...seen, turn } : seen;
    readings.set(observation.name, reading);
    const next = stepSeat(held[observation.name], reading, input.now, input.launchOf?.(observation.name) ?? null);
    if (next !== undefined && seen.kind === 'stuck' && observation.dialogPrompt && observation.agent?.pane) {
      const old = held[observation.name]?.dialogNotice;
      const policy = input.dialogPolicy?.(observation) ?? { verdict: 'refuse' as const, reason: 'policy could not be verified' };
      const changed = old === undefined || old.prompt.fingerprint !== observation.dialogPrompt.fingerprint || old.pane !== observation.agent.pane
        || old.policy.verdict !== policy.verdict;
      next.dialogNotice = { pane: observation.agent.pane, cli: observation.cli, prompt: observation.dialogPrompt,
        policy, at: changed ? input.now : old.at,
        ...(!changed && old.told === true ? { told: true as const } : {}),
        ...(!changed && old.episode !== undefined ? { episode: old.episode } : {}),
        ...(!changed && old.attempt !== undefined ? { attempt: old.attempt } : {}),
        ...(!changed && old.lastNotifiedAt !== undefined ? { lastNotifiedAt: old.lastNotifiedAt } : {}) };
      if (changed && next.stuck) { delete next.stuck.told; next.stuck.since = input.now; }
    }
    if (next !== undefined) seats[observation.name] = next;
  }

  // A transient missing observation must not forget a quota episode.
  for (const [name, entry] of Object.entries(held)) {
    const quota = entry.quota;
    if (!readings.has(name) && quota?.resetAt != null && input.now < quota.resetAt) seats[name] = { phase: 'quiet', quota };
  }

  let nextDue: number | null = null;
  const dueAt = (at: number): void => { nextDue = nextDue === null ? at : Math.min(nextDue, at); };
  const delays = new Map<string, number | null>();
  const delayOf = (seat: string): number | null => {
    if (!delays.has(seat)) delays.set(seat, input.delayOf(seat));
    return delays.get(seat) ?? null;
  };

  // Idle: wait for the newest of a group to settle, so seats stopping together share a message,
  // but never hold the oldest past twice its own settle time.
  const idle = Object.entries(seats).filter(([name, one]) => one.phase === 'idle' && one.told !== true && name !== input.lead && delayOf(name) !== null);
  const settled = (name: string, one: SeatEntry): boolean => input.now - (one.idleSince as number) >= (delayOf(name) as number);
  const overdue = idle.some(([name, one]) => input.now - (one.idleSince as number) >= 2 * (delayOf(name) as number));
  const release = idle.every(([name, one]) => settled(name, one)) || overdue;
  for (const [name, one] of idle) if (!settled(name, one)) dueAt((one.idleSince as number) + (delayOf(name) as number));
  const idleDue = release ? idle.filter(([name, one]) => settled(name, one)) : [];

  const stuckDue = Object.entries(seats).filter(([name, one]) => {
    if (one.phase !== 'stuck' || one.stuck === undefined || delayOf(name) === null) return false;
    if (one.stuck.told === true) {
      // OD-20261213-11: while a fresh pane read confirms the seat stays at a dialog, re-notify
      // every 5 minutes until a fresh pane read proves the dialog cleared.
      if (one.stuck.cause === 'dialog' && one.dialogNotice?.told === true) {
        const current = readings.get(name);
        if (current?.kind !== 'stuck' || current.cause !== 'dialog') return false;
        const last = one.dialogNotice.lastNotifiedAt ?? one.dialogNotice.at;
        if (input.now - last >= DIALOG_RENOTIFY_MS) return true;
        dueAt(last + DIALOG_RENOTIFY_MS);
      }
      return false;
    }
    if (one.stuck.cause === 'unsent' || one.stuck.cause === 'limit' || one.stuck.cause === 'unknown-screen' || CLI_ABSENT.has(one.stuck.cause)) {
      const current = readings.get(name);
      if (current?.kind !== 'stuck' || current.cause !== one.stuck.cause) return false;
    }
    if (one.stuck.cause === 'unknown-screen' && (one.stuck.checks ?? 1) >= 2) return true;
    const confirm = one.stuck.cause === 'unsent' ? DRAFT_CONFIRM_MS
      : CLI_ABSENT.has(one.stuck.cause) ? EXITED_CONFIRM_MS : STUCK_CONFIRM_MS;
    if (input.now - one.stuck.since >= confirm) return true;
    dueAt(one.stuck.since + confirm);
    return false;
  });

  const lines: Due[] = [];
  const toMain: Due[] = [];
  const permissionToMain: Due[] = [];
  const keptForLead: Due[] = [];

  // Permission drift remains one episode across busy turns, a watch restart and unread
  // redraws. Only a current measured mismatch is sent; no keys or restart action are involved.
  for (const observation of input.observations) {
    const name = observation.name;
    const entry = seats[name];
    if (entry === undefined || !observation.running || observation.identity === 'gone' || observation.stopped || observation.parked) continue;
    const prior = held[name]?.permissionMode;
    const mode = observation.permissionMode;
    if (mode === undefined || mode.recorded === null || mode.measured === null) {
      if (prior !== undefined) entry.permissionMode = prior;
      continue;
    }
    if (mode.recorded === mode.measured) {
      delete entry.permissionMode;
      continue;
    }
    const episode = prior ?? { since: input.now };
    entry.permissionMode = episode;
    if (episode.told === true || delayOf(name) === null) continue;
    const due: Due = {
      seat: name,
      key: `permission-mode:${name}:${String(episode.since)}`,
      line: `${name}: permission mode ${mode.measured}; recorded launch says ${mode.recorded}; fix: team restart ${name}`,
      mark: (e) => { if (e.permissionMode !== undefined) e.permissionMode.told = true; },
    };
    if (name === input.lead) toMain.push(due);
    else lines.push(due);
  }

  // Generic idle-with-unread-mail bound: a seat sitting idle with unread direct mail past
  // `IDLE_UNREAD_STUCK_MS` (EVENT_THRESHOLDS.held_threshold_seconds) is reported once per episode
  // to its lead (or directly to the entity coordinator when the seat is the lead, and escalated
  // to the entity coordinator when the lead is unreachable).
  // Skips paused/test teams, parked/stopped/human/standby seats, and groups idle-by-design seats
  // (tester, reviewer, assistant) into at most one daily digest per lead.
  const suppressIdleUnread = input.skipIdleUnread === true
    || isTestTeamName(input.project)
    || isTestTeamName(input.entity)
    || isTestTeamName(input.session);
  if (input.unreadOf !== undefined) {
    const digestOverdue: Array<{ name: string; count: number; elapsed: number }> = [];
    for (const [name, entry] of Object.entries(seats)) {
      if (suppressIdleUnread || input.isHuman?.(name) === true || isStandbyRole(input.seatRole?.(name))) {
        delete entry.idleUnread;
        continue;
      }
      const reading = readings.get(name);
      if (reading?.kind === 'idle' && delayOf(name) !== null) {
        const unread = input.unreadOf(name);
        if (unread !== null && unread.count > 0) {
          const prior = held[name]?.idleUnread;
          const since = prior !== undefined
            ? prior.since
            : Math.min(input.now, Math.max(entry.idleSince ?? unread.oldestMs, unread.oldestMs));
          entry.idleUnread = prior !== undefined ? prior : { since };
          const elapsed = input.now - entry.idleUnread.since;
          if (isIdleByDesignRole(input.seatRole?.(name))) {
            if (elapsed >= IDLE_UNREAD_STUCK_MS) {
              digestOverdue.push({ name, count: unread.count, elapsed });
            } else {
              dueAt(entry.idleUnread.since + IDLE_UNREAD_STUCK_MS);
            }
          } else if (entry.idleUnread.told !== true) {
            if (elapsed >= IDLE_UNREAD_STUCK_MS) {
              const countWords = `${String(unread.count)} unread message${unread.count === 1 ? '' : 's'}`;
              const due: Due = {
                seat: name,
                key: `idle-unread:${name}:${String(entry.idleUnread.since)}`,
                line: `${name} has been idle with ${countWords} for ${formatElapsed(elapsed)} and may be stuck. To restart it, in team ${input.project}: team restart ${name}`,
                mark: (e) => { if (e.idleUnread !== undefined) e.idleUnread.told = true; },
              };
              if (name === input.lead) toMain.push(due);
              else lines.push(due);
            } else {
              dueAt(entry.idleUnread.since + IDLE_UNREAD_STUCK_MS);
            }
          }
        } else {
          delete entry.idleUnread;
        }
      } else if (reading?.kind === 'working' || reading?.kind === 'off') {
        delete entry.idleUnread;
      } else if (held[name]?.idleUnread !== undefined) {
        entry.idleUnread = held[name]!.idleUnread;
      }
    }
    if (digestOverdue.length > 0) {
      const todayUtc = new Date(input.now).toISOString().slice(0, 10);
      if (ledger.digestDay?.[input.session] !== todayUtc) {
        const summary = digestOverdue
          .map((item) => `${item.name} (${String(item.count)} unread, ${formatElapsed(item.elapsed)})`)
          .join('; ');
        lines.push({
          seat: digestOverdue[0]!.name,
          key: `idle-unread-digest:${todayUtc}`,
          line: `Daily idle-by-design unread digest (${todayUtc}): ${summary}`,
          mark: () => {
            ledger.digestDay ??= {};
            ledger.digestDay[input.session] = todayUtc;
          },
        });
      }
    }
  }
  if (idleDue.length > 0 || stuckDue.length > 0) {
    const entries = input.history();
    for (const [name, one] of idleDue) {
      // A seat behind a wall the lead already heard of is not news when it idles again.
      if (input.walled?.(name) === true
        || (one.quota !== undefined && (one.quota.resetAt === null || input.now < one.quota.resetAt))) {
        delete one.boot;
        one.told = true;
        continue;
      }
      // A launch's own turn is no finished work, unless a message reached the seat since it started.
      if (one.boot === true) {
        delete one.boot;
        if (one.launch === undefined || !entries.some((entry) => entry.to === name && Date.parse(entry.ts) >= (one.launch as number))) {
          one.told = true;
          continue;
        }
      }
      if (reportedSince(entries, name, input.lead, one.turnFrom ?? (one.idleSince as number))) {
        one.told = true;
        continue;
      }
      const task = lastTaskOf(input, name, entries);
      const since = one.idleSince as number;
      lines.push({
        seat: name,
        key: `idle:${name}:${String(since)}`,
        line: `${name} is idle since ${clock(since)}; it did not report to you this turn${task === null ? '' : `; last task: ${task}`}${one.kept === undefined ? '' : `; ${one.kept.text}`}`,
        mark: (entry) => { entry.told = true; },
      });
    }
    for (const [name, one] of stuckDue) {
      const stuck = one.stuck!;
      if (stuck.cause === 'limit' && input.walled?.(name) === true) {
        stuck.told = true;
        if (one.quota !== undefined) one.quota.told = true;
        continue;
      }
      // The older notice names no restart command or screen lines, so exited and unknown-screen always get this one.
      const elsewhere = stuck.cause === 'exited' || stuck.cause === 'unknown-screen' || one.dialogNotice !== undefined ? false : input.toldElsewhere?.(name, stuck.cause) ?? false;
      if (elsewhere === true) {
        stuck.told = true;
        if (stuck.cause === 'limit' && one.quota !== undefined) one.quota.told = true;
        continue;
      }
      if (stuck.cause === 'dead-connection') {
        const reading = readings.get(name);
        const action = reading?.kind === 'stuck' ? reading.deadConnectionAction : undefined;
        if (action === 'restart' && input.restartPlain !== undefined) {
          const restarted = await input.restartPlain(name);
          if (restarted.ok) {
            stuck.told = true;
            input.log(`${name}: ${stuck.text}; restarted plainly`);
            continue;
          }
          input.log(`${name}: ${stuck.text}; plain restart failed (${restarted.text ?? 'refused'}), alerting instead`);
        }
      }
      const restart = stuck.cause === 'exited'
        ? `It was not restarted, since a person may have stopped it. To restart it, in team ${input.project}: team restart ${name}`
        : stuck.cause === 'dead-connection'
          ? `To restart it, in team ${input.project}: team restart ${name}`
          : '';
      const dialogNotice = one.dialogNotice;
      const nextAttempt = dialogNotice === undefined ? 1 : (dialogNotice.attempt ?? 0) + 1;
      const episode = dialogNotice === undefined ? undefined : (dialogNotice.episode ?? dialogAnswerId(input.root, input.session, dialogNotice).slice(0, 12));
      const episodeTag = dialogNotice === undefined ? '' : ` episode ${episode}, attempt ${String(nextAttempt)};`;
      const detail = dialogNotice === undefined ? '' : plainLine(` Pane ${dialogNotice.pane};${episodeTag} ${dialogNotice.prompt.kind}: ${dialogNotice.prompt.question}; options: ${dialogNotice.prompt.options.map(option => `${option.option}. ${option.label}`).join('; ') || 'unreadable'}; policy: ${dialogNotice.policy.verdict} (${dialogNotice.policy.reason}).${dialogNotice.policy.verdict === 'lead' ? ` entity main answers: answer within 2 minutes with team answer ${name} <option> --notice ${dialogAnswerId(input.root, input.session, dialogNotice)}, or escalate.` : ' Escalate; do not press a choice.'}`).slice(0, 3400);
      const due: Due = {
        seat: name,
        key: dialogNotice !== undefined && nextAttempt > 1
          ? `stuck:${name}:${stuck.cause}:${String(stuck.since)}:attempt:${String(nextAttempt)}`
          : `stuck:${name}:${stuck.cause}:${String(stuck.since)}`,
        line: stuck.cause === 'unsent' ? `${name} has had unsent text for ${Math.floor((input.now - stuck.since) / 60_000)} min.`
          : stuck.cause === 'machine-restart' ? `${name} ${stuck.text}.`
            : `${name} is stuck since ${clock(stuck.since)}: ${plainLine(stuck.text).slice(0, stuck.cause === 'unknown-screen' ? 450 : 256)}.${restart === '' ? '' : ` ${restart}`}${detail}`,
        mark: (entry) => {
          if (entry.stuck !== undefined) entry.stuck.told = true;
          if (entry.dialogNotice !== undefined) {
            entry.dialogNotice.told = true;
            entry.dialogNotice.episode = episode;
            entry.dialogNotice.attempt = nextAttempt;
            entry.dialogNotice.lastNotifiedAt = input.now;
          }
          if (stuck.cause === 'limit' && entry.quota !== undefined) entry.quota.told = true;
        },
      };
      // A lead is never told about itself: its own trouble goes to the main orchestrator.
      if (name === input.lead) toMain.push(due);
      // OD-20261213-11: an admitted in-scope permission prompt routes to the entity main
      // orchestrator so it can answer directly; falls back to the local lead when no distinct
      // entity main orchestrator exists.
      else if (dialogNotice?.policy.verdict === 'lead') permissionToMain.push(due);
      // The older notice is already kept in the lead's inbox, not delivered: the lead is not
      // written to twice, and the main orchestrator still hears that it was not reached.
      else if (elsewhere === 'kept') keptForLead.push(due);
      else lines.push(due);
    }
  }

  const leadReading = readings.get(input.lead);
  // Only skip attempting local delivery when no lead is named or the lead is explicitly
  // stopped/parked (`off`). A missing observation (e.g. read-pass budget exceeded), a stale
  // per-turn report, or a transient pane-identity mismatch must still attempt delivery over
  // the lead's live route before calling it unreachable.
  const leadOff = input.lead === '' || leadReading?.kind === 'off';
  const here: NoticeTarget = { root: input.root, session: input.session, seat: input.lead };
  const settle = (group: readonly Due[], ok: boolean, why: string): void => {
    for (const due of group) {
      const entry = seats[due.seat];
      if (entry === undefined) continue;
      if (ok) {
        due.mark(entry);
        delete entry.tries;
        continue;
      }
      entry.tries = (entry.tries ?? 0) + 1;
      if (entry.tries >= NOTICE_TRIES) {
        due.mark(entry);
        if (entry.dialogNotice !== undefined && (entry.dialogNotice.attempt ?? 0) <= 1) delete entry.dialogNotice.told;
        delete entry.tries;
        input.log(`${due.seat}: the seat notice was not delivered after ${String(NOTICE_TRIES)} tries (${why})`);
      }
    }
  };
  const isDuplicateNoticeId = (text: string): boolean => /already holds that id/i.test(text);
  const isReachabilityFailure = (text: string): boolean => {
    const trimmed = text.trim();
    if (trimmed === '' || trimmed === 'refused') return true;
    // Policy holds (model-drift, unread limits), watch shutdown, and local notice-budget
    // timeouts are not lead reachability failures: retry locally rather than escalating
    // "cannot be reached".
    if (/model-drift|model drift|the watch stopped|notice delivery deadline passed/i.test(trimmed)) return false;
    return /no cli|no live route|not delivered|not running|no pane|cannot be reached|not woken|no route|gone|exited|stopped|kept in inbox/i.test(trimmed);
  };
  type DeliverOutcome = 'delivered' | 'unreachable' | 'other';
  const deliver = async (target: NoticeTarget, group: readonly Due[], heading: string): Promise<DeliverOutcome> => {
    const body = group.length === 1 ? `${heading}${group[0]!.line}` : `${heading}${group.map((due) => `- ${due.line}`).join('\n')}`;
    const id = noticeId(target, group.map((due) => due.key));
    const sent = await input.send(target, body, id);
    if (sent.ok) return 'delivered';
    if (isDuplicateNoticeId(sent.text)) {
      input.log(`${target.seat}: notice ${id} already exists for this episode; counted as delivered`);
      return 'delivered';
    }
    input.log(`${target.seat}: a seat notice was not delivered: ${sent.text.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
    return isReachabilityFailure(sent.text) ? 'unreachable' : 'other';
  };
  const mainTarget = lines.length > 0 || toMain.length > 0 || permissionToMain.length > 0 || keptForLead.length > 0 ? input.main() : null;
  const mainIsLead = mainTarget !== null && mainTarget.root === input.root && mainTarget.seat === input.lead;
  const viaMain = mainTarget !== null && !mainIsLead ? mainTarget : null;
  // No main team on this machine: the up-route is the alarm outbox. Its id is the notice's own,
  // so an episode is one alarm however often it is tried. Null when no outbox applies.
  const keep = (group: readonly Due[], heading: string): boolean | null => {
    if (mainTarget !== null || input.keepRemote === undefined) return null;
    const body = group.length === 1 ? `${heading}${group[0]!.line}` : `${heading}${group.map((due) => `- ${due.line}`).join('\n')}`;
    const seat = group.length === 1 ? group[0]!.seat : input.lead === '' ? group[0]!.seat : input.lead;
    const kept = input.keepRemote(seat, body, `evt-seat-notice-${noticeId(here, group.map((due) => due.key))}`);
    if (kept === 'none') return null;
    if (kept === 'queued') input.log(`${group.map((due) => due.seat).join(', ')}: the seat notice was kept in this machine's alarm outbox for the entity's orchestrator on another machine`);
    else input.log(`${group.map((due) => due.seat).join(', ')}: the seat notice could not be kept in the alarm outbox`);
    return kept === 'queued';
  };
  const reachedHeading = `Team ${input.project}: its lead ${input.lead === '' ? '(none named)' : input.lead} cannot be reached, so this comes to you.\n`;
  const keptHeading = `Team ${input.project}: its lead ${input.lead === '' ? '(none named)' : input.lead} has this waiting in its inbox and has not taken it, so this comes to you.\n`;

  const inRestartGrace = input.restartedAt !== undefined && input.now >= input.restartedAt && input.now - input.restartedAt < POST_RESTART_LEAD_GRACE_MS;

  if (permissionToMain.length > 0) {
    if (viaMain !== null) {
      settle(permissionToMain, (await deliver(viaMain, permissionToMain, `Team ${input.project}: `)) === 'delivered', 'no route took it');
    } else {
      const outbox = keep(permissionToMain, `Team ${input.project}: `);
      if (outbox !== null) settle(permissionToMain, outbox, 'the alarm outbox did not take it');
      else lines.push(...permissionToMain);
    }
  }
  if (lines.length > 0) {
    const heading = lines.length === 1 ? '' : `${String(lines.length)} seats need a look:\n`;
    const localOutcome: DeliverOutcome = leadOff ? 'unreachable' : await deliver(here, lines, heading);
    if (localOutcome === 'delivered') {
      settle(lines, true, '');
    } else if (localOutcome === 'other') {
      // Non-reachability refusal: log and retry on later passes, never escalate as "cannot be reached".
      settle(lines, false, 'delivery refused (non-reachability)');
    } else if (inRestartGrace) {
      // Hold escalation to the main orchestrator while the local lead's channel/bus reconnects
      // after a daemon restart; retry delivery to the local lead on the next watch pass.
      input.log(`${input.lead || 'lead'}: holding escalation to main orchestrator during post-restart grace window`);
      const graceEnd = input.restartedAt! + POST_RESTART_LEAD_GRACE_MS;
      nextDue = nextDue === null ? graceEnd : Math.min(nextDue, graceEnd);
    } else {
      let ok = false;
      let outbox: boolean | null = null;
      if (viaMain !== null) ok = (await deliver(viaMain, lines, reachedHeading)) === 'delivered';
      else {
        outbox = keep(lines, reachedHeading);
        ok = outbox === true;
      }
      settle(lines, ok, outbox === false ? 'the alarm outbox did not take it' : leadOff && viaMain === null ? 'its lead cannot be reached and no main orchestrator is named' : 'no route took it');
    }
  }
  if (keptForLead.length > 0) {
    if (viaMain === null) {
      // Nobody above the lead on this machine: the alarm outbox when the main team runs elsewhere,
      // else its inbox already holds the trouble.
      const outbox = keep(keptForLead, keptHeading);
      settle(keptForLead, outbox ?? true, 'the alarm outbox did not take it');
    } else {
      settle(keptForLead, (await deliver(viaMain, keptForLead, keptHeading)) === 'delivered', 'no route took it');
    }
  }
  if (toMain.length > 0) {
    if (viaMain === null) {
      // The lead's own trouble: the alarm outbox when the main team runs elsewhere; the main
      // orchestrator's own trouble has nobody above it.
      const outbox = keep(toMain, `Team ${input.project}, its lead: `);
      settle(toMain, outbox ?? true, 'the alarm outbox did not take it');
      if (outbox === null) for (const due of toMain) {
        const notice = seats[due.seat]?.dialogNotice;
        if (notice !== undefined) delete notice.told;
      }
    } else {
      settle(toMain, (await deliver(viaMain, toMain, `Team ${input.project}, its lead: `)) === 'delivered', 'no route took it');
    }
  }

  ledger.sessions[input.session] = seats;
  const digestChanged = beforeDigestDay !== ledger.digestDay?.[input.session];
  if ((JSON.stringify(seats) !== before || digestChanged) && !writeLedger(input.dir, ledger)) {
    input.log('the seat-notice ledger could not be written');
  }
  return nextDue;
}
