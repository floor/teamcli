import { openSync } from '../host/guarded-fs.ts';
// Seat status from herdr as events (workspace-adapters §6):
// One `herdr agent wait` waiter per eligible seat turns herdr's status transitions into
// signed events in `.agents/events.jsonl`, replacing periodic screen polling where herdr's
// status is reliable:
// - `blocked` -> `seat.at-prompt` (reads the screen once via `promptKind` to classify the prompt;
//   routes to the seat's lead at once, and if the blocked seat IS the lead or the lead does not
//   clear it within `prompt_escalation_seconds`, escalates to the entity's orchestrator and the
//   owner at once with a desktop notification)
// - `done` -> `seat.done` (`"<seat> finished its turn"`)
// - `idle` after `done` -> `seat.seen`: a person focused the pane. A record for people only: it
//   routes to nobody and leaves the idle stretch the finished turn started exactly as it was
// - `idle` for N (`idle_lead_seconds`) -> `seat.idle` (once per idle stretch, never repeated;
//   marks one nudge due for eligible worker seats)
// - `working` after `blocked` -> `seat.unblocked` (closes the open at-prompt notice and cancels
//   the escalation timer; honours the 1-pass flicker grace so `blocked -> working -> blocked`
//   within grace does not double-emit `seat.at-prompt`)
// - `unknown` -> no event (logged)
//
// Safety invariants:
// 1. `human: true` seats are NEVER waited on and NEVER typed into.
// 2. Profiles with `herdr_status: unreliable` (`jules`) keep the screen module as their status
//    source and are never handed to `herdr agent wait`.
// 3. Status waiters are strictly read-only and never send text or keys into any pane.
import { closeSync, existsSync, fstatSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { TeamFile } from '../file/types.ts';
import {
  isHerdrAgentStatus,
  PANE_WINDOW,
  paneRead,
  paneReadAsync,
  parseWaitAgentStatusOutput,
  waitAgentStatus,
  HERDR_AGENT_STATUSES,
  type HerdrAgentStatus,
  type HerdrWaitOutcome,
} from '../herdr.ts';
import { leadSeatsOf, recipientsForEvent, type TeamRoutingRoles } from '../bus/kinds.ts';
import { GENERAL_BRIEF_FROM, GENERAL_BRIEF_SHA256 } from '../launch/general-brief.ts';
import { logLine } from '../log.ts';
import { probeUnreadWork } from '../mcp/inbox.ts';
import { git, listedWorktree, unpublishedCommits, worktreeStatus } from '../worktree/git.ts';
import { ALARM_PIN_STANDING, queueAlarm } from '../alarms/outbox.ts';
import {
  blockedReasonOfPrompt,
  createStateStreamEmitter,
  deliverStreamAlarm,
  type BlockedReason,
} from './state-stream.ts';
import { appendEvent, eventLogPath, type EventAppendInput, type SignedEventRecord } from '../bus/log.ts';
import { writeRuntimeMailboxRecord } from '../bus/owner.ts';
import { readEntityOrchestrator } from '../bus/seats.ts';
import type { BusPublishOutcome } from '../bus/server.ts';
import { EVENT_THRESHOLDS } from '../policy/events.ts';
import { herdrUnreliable } from '../profiles/index.ts';
import { heldWakeRefusal } from '../quota/limit-reset.ts';
import { quotaSeat, accountQuotaHold, quotaRefusalOf } from '../quota/account-hold.ts';
import { tokenMark } from '../quota/out-of-tokens.ts';
import { getTeam, readTeams, teamIdOf } from '../registry/teams.ts';
import { isReadOrCleared, readRecord, RECEIPT_STATUSES, sameFolder, verifyRecord, type StatusContext } from '../send/record.ts';
import { readStateShared, type PauseRecord } from '../state.ts';
import { messageKeyState } from '../store/keys.ts';
import { minutes } from './check.ts';
import { DIALOG_RENOTIFY_MS, dialogEpisodeId } from './checks/prompt-escalation.ts';
import { notify as defaultNotify } from './notify.ts';
import { questionText, readScreen, screenData, screenWord, type Screen, type ScreenOptions } from './screen.ts';
import { seatListingDirs, seatMailDirIn } from '../queue/mail-tree.ts';

export {
  HERDR_AGENT_STATUSES,
  isHerdrAgentStatus,
  parseWaitAgentStatusOutput,
  waitAgentStatus,
  type HerdrAgentStatus,
  type HerdrWaitOutcome,
};

export type StatusTarget = { is: HerdrAgentStatus } | { not: HerdrAgentStatus };

export type StatusWaitSeat = {
  name: string;
  pane: string;
  cli: string;
  session?: string;
  human?: boolean;
  stopped?: boolean;
  parked?: boolean;
  leads?: boolean;
};

export type StatusWaitResult =
  | { outcome: 'changed'; status: HerdrAgentStatus; at: number }
  | { outcome: 'timeout'; at: number }
  | { outcome: 'error'; error: string; at: number };

export type PromptKind =
  | 'permission'
  | 'trust'
  | 'guard'
  | 'question'
  | 'plan approval'
  | 'confirmation'
  | 'login'
  | 'vendor notice'
  | 'rate limit'
  | 'unknown';

/** One read of a blocked seat's pane: the prompt's kind and the text the dialog shows, when the
 *  profile places one. `text` is null for every kind whose dialog asks nothing a report can quote —
 *  a permission screen, a trust screen, a notice — and for an unknown screen. */
export type PromptReading = { kind: PromptKind; text: string | null };

/** Backend-neutral status-source contract (workspace-adapters §6).
 *  Strictly read-only: no typing or key-sending method exists on this interface. */
export type StatusSource = {
  /** Blocks until the seat's status matches `target`, or `timeoutMs` elapses. */
  waitStatus(
    seat: StatusWaitSeat,
    target: StatusTarget,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<StatusWaitResult>;
  /** Reads the pane's screen once when a seat enters `blocked` to classify the prompt kind. */
  promptKind?(seat: StatusWaitSeat): PromptKind;
  /** The same read, with the dialog's own question text when the profile places one. One call is
   *  one pane read; a source that offers both must not read twice. */
  promptReading?(seat: StatusWaitSeat): PromptReading;
  promptReadingAsync?(seat: StatusWaitSeat): Promise<PromptReading>;
  /** Reads the pane's screen for `herdr_status: unreliable` profiles (`jules`) or screen-verified statuses. */
  readUnreliableScreen?(seat: StatusWaitSeat): Screen;
  readUnreliableScreenAsync?(seat: StatusWaitSeat): Promise<Screen>;
  /** Reads the pane's visible screen as plain text, the last `lines` lines at most, for a
   *  read-only view of a seat's screen. Null when the pane cannot be read. It types nothing and
   *  sends no key, like every other member of this contract. */
  screenText?(seat: StatusWaitSeat, lines: number): string | null;
  screenTextAsync?(seat: StatusWaitSeat, lines: number): Promise<string | null>;
  /** Desktop notification when a prompt climbs to the owner. */
  notify?(title: string, body: string, sound?: string): void;
};

/** Classifies a pane's visible text into a prompt kind when a seat enters `blocked`. */
export function classifyPromptKind(
  cli: string,
  rawScreen: string | undefined | null,
  options?: ScreenOptions,
  reading?: Screen,
): PromptKind {
  if (rawScreen === undefined || rawScreen === null || rawScreen === '') return 'unknown';
  const screen = reading ?? readScreen(cli, rawScreen, options);
  if (screen.kind === 'permission') return 'permission';
  if (screen.kind === 'trust') return 'trust';
  if (screen.kind === 'question' || screen.kind === 'exit question') return 'question';
  if (screen.kind === 'plan approval') return 'plan approval';
  if (screen.kind === 'confirmation') return 'confirmation';
  if (screen.kind === 'login') return 'login';
  if (screen.kind === 'vendor notice') return 'vendor notice';
  if (screen.kind === 'rate limit') return 'rate limit';
  if (/\bguard\b.*\b(prompt|hook|refused|blocked|allow)\b/i.test(rawScreen)) return 'guard';
  if (/\b(log\s*in|sign\s*in|authenticate|authentication required)\b/i.test(rawScreen)) return 'login';
  return 'unknown';
}

/** Whether a CLI's herdr status requires screen verification (`practice/herdr.md` §"Herdr Agent Status Limitations"):
 *  - `jules`: `herdr_status: unreliable`
 *  - `antigravity` / `gemini`: can report `idle` while actually working
 *  - `cursor`: can report `done` while actually still running */
export function isScreenVerifiedStatusCli(cli: string): boolean {
  if (herdrUnreliable(cli)) return true;
  return cli === 'antigravity' || cli === 'gemini' || cli === 'cursor';
}

/** Reconciles herdr's `agent_status` with a visible screen reading ONLY for CLIs whose herdr status can lie
 *  (`isScreenVerifiedStatusCli(cli)`: `jules`, `antigravity`, `gemini`, `cursor`):
 *  - reliable CLIs (`claude-code`, `codex`, `grok`, etc.) keep `status` unchanged even if a stale working frame is on screen
 *  - any prompt screen (`permission`, `trust`, `question`, `exit question`, `vendor notice`, `rate limit`, `guard`, `login`) -> `'blocked'`
 *  - `antigravity`/`gemini`/`jules` reporting `'idle'` while the screen shows `'working'` -> `'working'`
 *  - `cursor`/`jules` reporting `'done'` while the screen shows `'working'` -> `'working'`
 *  - `cursor` reporting `'blocked'` while the screen proves an idle/unsent composer prompt with no
 *    dialog, question, or options (e.g. a boxed `"Watchers N"` status panel above the prompt) -> `'idle'`
 *  - empty/absent `rawScreen` preserves `status` unchanged. */
export function reconcileStatusWithScreen(
  cli: string,
  status: HerdrAgentStatus,
  rawScreen: string | undefined | null,
  options?: ScreenOptions,
  /** Reuse the caller's classification of this exact text/options. */
  reading?: Screen,
): HerdrAgentStatus {
  if (!isScreenVerifiedStatusCli(cli)) return status;
  if (rawScreen === undefined || rawScreen === null || rawScreen === '') return status;
  const screen = reading ?? readScreen(cli, rawScreen, options);
  if (
    screen.kind === 'permission'
    || screen.kind === 'trust'
    || screen.kind === 'question'
    || screen.kind === 'exit question'
    || screen.kind === 'plan approval'
    || screen.kind === 'confirmation'
    || screen.kind === 'login'
    || screen.kind === 'vendor notice'
    || screen.kind === 'rate limit'
  ) {
    return 'blocked';
  }
  if (classifyPromptKind(cli, rawScreen, options, screen) !== 'unknown') {
    return 'blocked';
  }
  if (cli === 'cursor' && status === 'blocked' && (screen.kind === 'idle' || screen.kind === 'unsent')) {
    return 'idle';
  }
  if (screen.kind === 'working') {
    if (herdrUnreliable(cli) && (status === 'idle' || status === 'done')) {
      return 'working';
    }
    if ((cli === 'antigravity' || cli === 'gemini') && status === 'idle') {
      return 'working';
    }
    if (cli === 'cursor' && status === 'done') {
      return 'working';
    }
  }
  return status;
}

/** Whether a seat is eligible for a `herdr agent wait` waiter:
 *  - `human: true` seats are NEVER waited on and NEVER typed into;
 *  - `stopped: true` seats are not running;
 *  - `herdrUnreliable(cli)` seats (`jules`) keep the screen module as their status source. */
export function isStatusWaiterSeat(seat: {
  cli: string;
  human?: boolean;
  stopped?: boolean;
}): boolean {
  if (seat.human === true) return false;
  if (seat.stopped === true) return false;
  if (herdrUnreliable(seat.cli)) return false;
  return true;
}

/** Whether a periodic watch pass needs to read a seat's screen when status waiters are active:
 *  - never for `human: true` or `stopped: true` seats;
 *  - always for `herdrUnreliable(cli)` (`jules`);
 *  - at startup before the sidebar label is painted (`!hasSidebarLabel`);
 *  - when `status === 'blocked'` (to classify the prompt kind);
 *  - when `antigravity`/`gemini` reports `'idle'` (can read `idle` while working) or `cursor`
 *    reports `'done'` (can read `done` while running). */
export function shouldReadScreenForStatus(
  seat: { cli: string; human?: boolean; stopped?: boolean },
  status: string,
  hasSidebarLabel: boolean,
): boolean {
  if (seat.human === true || seat.stopped === true) return false;
  if (herdrUnreliable(seat.cli)) return true;
  if (!hasSidebarLabel) return true;
  if (status === 'blocked') return true;
  if ((seat.cli === 'antigravity' || seat.cli === 'gemini') && status === 'idle') return true;
  if (seat.cli === 'cursor' && status === 'done') return true;
  return false;
}

export type HerdrStatusSourceOptions = {
  session?: string;
  now?: () => number;
  readPane?: (pane: string, lines: number, session?: string) => string | null;
  readPaneAsync?: (pane: string, lines: number, session?: string) => Promise<string | null>;
  waitFn?: typeof waitAgentStatus;
  notifyFn?: (text: string) => void;
  screenOptions?: ScreenOptions;
};

/** The target states for `{ not: current }`: one `herdr agent wait <pane> --until <s>...` client
 *  per seat waits for all of them at once and returns immediately (`exit 0`) when the pane is
 *  already at one, so a long timeout costs no latency and the fleet keeps 1 client per seat. */
const WAIT_CANDIDATE_ORDER: Record<HerdrAgentStatus, readonly HerdrAgentStatus[]> = {
  working: ['blocked', 'done', 'idle'],
  idle: ['working', 'blocked', 'done'],
  done: ['working', 'blocked', 'idle'],
  blocked: ['working', 'done', 'idle'],
  unknown: ['blocked', 'done', 'idle', 'working'],
};

/** Default `StatusSource` backed by `herdr agent wait` and `herdr pane read`. */
export function herdrStatusSource(options: HerdrStatusSourceOptions = {}): StatusSource {
  const now = options.now ?? (() => Date.now());
  const readPane = options.readPane ?? paneRead;
  const readPaneAsync = options.readPaneAsync
    ?? (options.readPane !== undefined
      ? async (pane: string, lines: number, session?: string) => options.readPane!(pane, lines, session)
      : (pane: string, lines: number, session?: string) => paneReadAsync(pane, lines, session, { timeoutMs: 10_000 }));
  const waitFn = options.waitFn ?? waitAgentStatus;
  const notifyFn = options.notifyFn ?? defaultNotify;

  // One pane read per call: the kind and the dialog's own text come from the same screen. A human
  // seat is never read, and reads as the unknown no report is made from.
  const readReading = (seat: StatusWaitSeat): PromptReading => {
    if (seat.human === true) return { kind: 'unknown', text: null };
    const raw = readPane(seat.pane, PANE_WINDOW, seat.session ?? options.session);
    const kind = classifyPromptKind(seat.cli, raw, options.screenOptions);
    const text = kind === 'unknown' || raw === null ? null : questionText(seat.cli, raw);
    return { kind, text };
  };

  const readReadingAsync = async (seat: StatusWaitSeat): Promise<PromptReading> => {
    if (seat.human === true) return { kind: 'unknown', text: null };
    const raw = await readPaneAsync(seat.pane, PANE_WINDOW, seat.session ?? options.session);
    const kind = classifyPromptKind(seat.cli, raw, options.screenOptions);
    const text = kind === 'unknown' || raw === null ? null : questionText(seat.cli, raw);
    return { kind, text };
  };

  return {
    async waitStatus(seat, target, timeoutMs, signal): Promise<StatusWaitResult> {
      if (seat.human === true) {
        return { outcome: 'error', error: `${seat.name} is a human seat and cannot be waited on`, at: now() };
      }
      if (herdrUnreliable(seat.cli)) {
        return {
          outcome: 'error',
          error: `${seat.name} (${seat.cli}) has unreliable herdr status and uses the screen module`,
          at: now(),
        };
      }
      const session = seat.session ?? options.session;
      if ('is' in target) {
        const res = await waitFn(seat.pane, target.is, timeoutMs, session, signal);
        const at = now();
        if (res.outcome === 'changed') return { outcome: 'changed', status: res.status, at };
        if (res.outcome === 'timeout') return { outcome: 'timeout', at };
        return { outcome: 'error', error: res.message, at };
      }

      // `{ not: current }`: strictly ONE herdr client per seat, waiting for every other state.
      const candidates =
        WAIT_CANDIDATE_ORDER[target.not]
        ?? (['blocked', 'done', 'idle', 'working'] as const).filter((candidate) => candidate !== target.not);
      if (signal?.aborted) return { outcome: 'timeout', at: now() };
      const res = await waitFn(seat.pane, candidates, Math.max(1, Math.round(timeoutMs)), session, signal);
      const at = now();
      if (res.outcome === 'changed') return { outcome: 'changed', status: res.status, at };
      if (res.outcome === 'timeout' || signal?.aborted) return { outcome: 'timeout', at };
      return { outcome: 'error', error: res.message, at };
    },

    promptKind(seat): PromptKind {
      return readReading(seat).kind;
    },

    promptReading(seat): PromptReading {
      return readReading(seat);
    },

    promptReadingAsync(seat): Promise<PromptReading> {
      return readReadingAsync(seat);
    },

    readUnreliableScreen(seat): Screen {
      if (seat.human === true) return { kind: 'unknown' };
      const raw = readPane(seat.pane, PANE_WINDOW, seat.session ?? options.session);
      return readScreen(seat.cli, raw ?? undefined, options.screenOptions);
    },

    async readUnreliableScreenAsync(seat): Promise<Screen> {
      if (seat.human === true) return { kind: 'unknown' };
      const raw = await readPaneAsync(seat.pane, PANE_WINDOW, seat.session ?? options.session);
      return readScreen(seat.cli, raw ?? undefined, options.screenOptions);
    },

    screenText(seat, lines): string | null {
      // A human seat has no screen a tool reads: the same answer as promptKind and
      // readUnreliableScreen, and no pane read at all.
      if (seat.human === true) return null;
      return readPane(seat.pane, lines, seat.session ?? options.session);
    },

    screenTextAsync(seat, lines): Promise<string | null> {
      if (seat.human === true) return Promise.resolve(null);
      return readPaneAsync(seat.pane, lines, seat.session ?? options.session);
    },

    notify(title, body): void {
      notifyFn(title ? `${title}: ${body}` : body);
    },
  };
}

export type EmittedStatusEvent = {
  input: EventAppendInput;
  record?: SignedEventRecord;
  recipients: Set<string>;
  notifiedOwner: boolean;
  escalatedMailboxPaths: string[];
};

export type SeatStatusStep = {
  seat: string;
  status: HerdrAgentStatus;
  events: EmittedStatusEvent[];
  nudgeDue: boolean;
  skipped?: 'human' | 'unreliable' | 'stopped' | 'missing';
};

export type SeatStatusWaitStep = {
  seat: string;
  outcome: 'changed' | 'timeout' | 'error' | 'skipped';
  status?: HerdrAgentStatus;
  rearmed: boolean;
  error?: string;
  skipped?: 'human' | 'unreliable' | 'stopped' | 'missing';
  events: EmittedStatusEvent[];
  nudgeDue: boolean;
};

type PromptSpell = {
  prompt: PromptKind;
  since: number;
  /** Persistent episode id kept across re-notifications until a fresh pane read clears the dialog (OD-20261213-11). */
  episode: string;
  escalated: boolean;
  /** Number of entity-main notifications emitted for this episode (0 before first climb). */
  attempt: number;
  /** Timestamp (ms) of the most recent entity-main notification emitted for this episode. */
  lastNotifiedAt?: number;
  clearedAt?: number;
};

/** Re-notification cadence while a seat stays at a dialog (OD-20261213-11): every 5 minutes
 *  until a fresh pane read proves the dialog cleared. */
export { DIALOG_RENOTIFY_MS };
export const PROMPT_REMINDER_MS = DIALOG_RENOTIFY_MS;

/** One climb the engine would write into the entity lead's mailbox. A caller that delivers it
 *  another way answers true, and the engine then writes no runtime record for it. */
export type StatusClimb = { seat: string; id: string; text: string; at?: string; target: { seat: string; root: string; session: string } };

type IdleStretch = {
  since: number;
  emitted: boolean;
  nudged: boolean;
};

type SeatTrackerState = {
  status?: HerdrAgentStatus;
  backgroundTasks?: number;
  rawStatus?: HerdrAgentStatus;
  promptSpell?: PromptSpell;
  idleStretch?: IdleStretch;
  seq: number;
};

export type SeatStatusEngineInput = {
  team: TeamFile;
  session?: string;
  root?: string;
  home?: string;
  source?: StatusSource;
  now?: () => number;
  /** Flicker grace window in ms for `blocked -> working -> blocked` (defaults to `watch.interval * 1000`). */
  graceMs?: number;
  /** Prompt escalation window in seconds (shorten-only against `EVENT_THRESHOLDS.prompt_escalation_seconds`). */
  promptEscalationSeconds?: number;
  /** Idle threshold in seconds (defaults to seat's `liveness.idle_lead_seconds` or `team.watch.idleFirst`). */
  idleThresholdSeconds?: number;
  /** Optional entity orchestrator seat name when no registry is on disk in unit tests. */
  entityOrchestrator?: string;
  /** Optional bus publisher invoked for each emitted event in addition to durable log append. */
  publish?: (root: string, event: EventAppendInput) => Promise<BusPublishOutcome>;
  /** Optional log callback for `unknown` statuses or waiter errors. */
  onLog?: (seat: string, message: string) => void;
  /** A hosted watch delivers the climb as the daemon's own notice when the entity's lead is this
   *  team's lead: the runtime mailbox record is a store that seat's turn read does not serve.
   *  Answers true when it took the climb. */
  deliverClimb?: (climb: StatusClimb) => boolean;
  /** Overrides `PROMPT_REMINDER_MS` (tests). */
  promptReminderMs?: number;
  /** Optional callback invoked when a worker seat's idle window elapses and a nudge is due. */
  onNudge?: (seatName: string, pane: string) => void;
  /** The watch's current native hold by seat. A held seat must not publish the legacy,
   *  screen-derived `seat.idle` event: the canonical `presence.changed` record is the
   *  authoritative idle source, and this event only speaks where native presence does not
   *  contradict it. Read afresh when an idle event is due, never cached across passes. */
  nativeHeld?: () => ReadonlySet<string>;
  /** A native block already kept for the lead and main does not also raise a screen alarm. */
  blockCovered?: (seat: string) => boolean;
  /** The seats a proven native presence says are mid-turn: the team-idle check counts them at work. */
  nativeWorking?: () => ReadonlySet<string>;
  /** Active quota screens read this pass, before the watch writes token marks. */
  quotaScreens?: () => ReadonlySet<string>;
  /** Blocking prompts read in the current pass, including choices that herdr calls idle. */
  blockingScreens?: () => ReadonlyMap<string, string>;
  /** The watch's current pause reading, shared with dispatch. */
  seatPauses?: () => Readonly<Record<string, PauseRecord>> | null;
  /** Optional assigned-work predicate overriding or supplementing disk checks. */
  hasAssignedWork?: (seatName: string, atMs: number) => boolean;
  /** Optional set/list of seats with assigned work in unit tests without disk state. */
  assignedSeats?: ReadonlySet<string> | readonly string[];
  /** Whether the team's terminal-host session is currently running with at least one live seat pane.
   *  When false, the team reads as "not running", never idle, and stale mail is reported once to
   *  the entity main until the team is up again. Defaults to true when omitted. */
  sessionLive?: () => boolean;
};

export type SeatStatusEngine = {
  /** Synchronously records a status observation for `seatName` and emits any transition events. */
  observeSync(
    seatName: string,
    status: HerdrAgentStatus,
    atMs?: number,
    pane?: string,
    rawScreen?: string,
  ): SeatStatusStep;
  /** Records a status observation for `seatName`, appends to `events.jsonl`, and publishes to bus. */
  observe(
    seatName: string,
    status: HerdrAgentStatus,
    atMs?: number,
    pane?: string,
    rawScreen?: string,
  ): Promise<SeatStatusStep>;
  /** Synchronously advances the clock to `atMs`, firing any due `seat.idle` or `seat.prompt-escalated` events. */
  tickSync(atMs?: number): EmittedStatusEvent[];
  /** Advances the clock to `atMs`, firing and publishing any due `seat.idle` or `seat.prompt-escalated` events. */
  tick(atMs?: number): Promise<EmittedStatusEvent[]>;
  /** Polls a `herdr_status: unreliable` seat (`jules`) via the screen module instead of `herdr wait`. */
  pollUnreliableSeat(seatName: string, rawScreen?: string, atMs?: number, pane?: string): Promise<SeatStatusStep>;
  /** Runs one `waitStatus` cycle for `seatName`. Re-arms on timeout without emitting a transition event;
   *  a timeout fires the seats' own due events, never the team-idle judgement (the pass's `tick` owns it). */
  waitSeatOnce(seatName: string, timeoutMs?: number, pane?: string, signal?: AbortSignal): Promise<SeatStatusWaitStep>;
  /** Starts one background `waitSeatOnce` loop per eligible running seat. */
  startWaiters(
    panesBySeat: Readonly<Record<string, string>>,
    options?: { timeoutMs?: number; maxIterations?: number; errorBackoffMs?: number },
  ): { stop(): void; done: Promise<void> };
  /** Drains worker seat names for which a nudge became due (`seat.idle`) since the last drain. */
  drainNudges(): string[];
  /** Read-only snapshot of a seat's current tracked status. */
  statusOf(seatName: string): HerdrAgentStatus | undefined;
  /** Records a screen-detected blocking report (trust dialog, vendor limit, provider error) on the
   *  unified state stream, respecting team lifecycle suppression and episode deduplication. */
  observeBlockingReport(seatName: string, reason: BlockedReason, excerpt: string, atMs?: number): void;
  /** Judges from `next` from now on: the roster, the leads and the thresholds. Each seat keeps
   *  its tracked state; a seat no longer in the file loses it. */
  refresh(next: TeamFile): void;
};

type OpenWorkOptions = { project?: string; home?: string; lead?: string };

/** The first kind of work `seatName` has open on disk under `root`, in words, or null:
 *  1. Active lease in `.agents/leases/<id>.json` (`lease.seat === seatName && Date.parse(lease.until) > atMs`)
 *  2. Assigned worktree (`worktrees[task].seat === seatName`) or temporary seat task in `.agents/state.json`
 *  3. Unacked message drop in `.agents/send-drops/<session>/<seatName>` (excluding the startup brief — its
 *     current id and the superseded ids its claim replaced — `work-*`, and sidecars: dot files, the
 *     `.pending`/`.delivered`/`.closed.json` markers and the signed `<id>.<status>.json` receipts,
 *     which are metadata beside a delivery and never work of their own; a message this checkout's
 *     own key proves read or replied, and a launch brief record that same key signed for this
 *     seat — including a superseded id the state no longer lists — are deliveries the seat has
 *     taken, never work waiting. An unread, unsigned or unverifiable receipt proves nothing and
 *     the drop stays work)
 *  4. Open `work.claimed` event for `seatName` in `.agents/events.jsonl` not yet closed by `work.done` or `work.released`. */
export function seatOpenWorkOnDisk(
  root: string,
  session: string,
  seatName: string,
  atMs: number,
  options?: OpenWorkOptions,
): string | null {
  return openWorkOnDisk(root, session, seatName, atMs, options);
}

function openWorkOnDisk(
  root: string,
  session: string,
  seatName: string,
  atMs: number,
  options?: OpenWorkOptions,
  alarm?: {
    mail: (mailDir: string, context: StatusContext, excluded: (id: string) => boolean) => boolean;
    base: string | null;
  },
): string | null {
  const agentsDir = existsSync(join(root, '.agents')) ? join(root, '.agents') : root;

  // 1. Live lease in `.agents/leases/*.json`.
  const leasesDir = join(agentsDir, 'leases');
  if (existsSync(leasesDir)) {
    try {
      for (const entry of readdirSync(leasesDir)) {
        if (!entry.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(leasesDir, entry), 'utf8')) as {
            seat?: unknown;
            until?: unknown;
          };
          if (parsed.seat !== seatName) continue;
          const untilMs = typeof parsed.until === 'string' ? Date.parse(parsed.until) : Number.POSITIVE_INFINITY;
          if (!Number.isNaN(untilMs) && untilMs > atMs) return 'a live lease';
        } catch {
          // Ignore malformed lease files.
        }
      }
    } catch {
      // Ignore unreadable directory.
    }
  }

  // 2. Temporary task or assigned worktree. Only the alarm asks whether the checkout has changes.
  let briefId: string | undefined;
  let supersededBriefs: ReadonlySet<string> = new Set();
  try {
    const state = readStateShared(agentsDir);
    const sessionState = state.sessions[session];
    briefId = sessionState?.briefs?.[seatName]?.id;
    supersededBriefs = new Set(sessionState?.briefs?.[seatName]?.superseded ?? []);
    if (sessionState?.seats?.[seatName]?.temporary?.task) return 'a temporary task';
    for (const wt of Object.values(sessionState?.worktrees ?? {})) {
      if (wt.seat !== seatName) continue;
      if (alarm === undefined) return 'an assigned worktree';
      const checkout = resolve(root, wt.path);
      if (checkout === root || listedWorktree(root, checkout) === null) continue;
      const status = worktreeStatus(checkout, { nulTerminated: true });
      // The team uses a root .drafts/ for untracked drafts awaiting review. Staged and
      // tracked changes there still count. NUL separation keeps file names literal.
      if (status.code === 0 && status.stdout.split('\0').some((entry) => entry !== '' && !entry.startsWith('?? .drafts/'))) {
        return 'uncommitted files';
      }
      // A shared workspace may have no configured base. A checkout with no remote-tracking
      // branch can still be compared to the team's primary checkout when it has a commit.
      const base = alarm.base ?? (git(root, ['rev-parse', '--verify', 'HEAD']).stdout.trim() || null);
      const pending = unpublishedCommits(root, checkout, ['HEAD'], base, true);
      if (pending.ok && pending.commits.length > 0) return 'unpushed commits';
    }
  } catch {
    // Ignore unreadable state.
  }

  const context: StatusContext = { to: seatName, root, session, ...(options?.lead === undefined ? {} : { lead: options.lead }) };
  const isExcludedBrief = (id: string) => (briefId !== undefined && id === briefId) || supersededBriefs.has(id);
  if (alarm === undefined) {
    // 3. Unacked message drop in `.agents/send-drops/<session>/<seatName>`: use the same
    // unread definition as `team drops --read` and `teamIdleTick` (`probeUnreadWork`) whenever
    // a home/message key is available, so the watch and the read path never disagree.
    const keyState = messageKeyState(options?.home);
    if (keyState.kind === 'key' && options?.home !== undefined) {
      if (probeUnreadWork(seatMailDirIn(agentsDir, session, seatName), context, options.home, isExcludedBrief).kind === 'unread') {
        return 'unread mail';
      }
    } else {
      for (const dropDir of seatListingDirs(seatMailDirIn(agentsDir, session, seatName))) {
        if (existsSync(dropDir)) {
          try {
            for (const name of readdirSync(dropDir)) {
              if (
                name.startsWith('.')
                || name.startsWith('work-')
                || name.endsWith('.pending')
                || name.endsWith('.delivered')
                || name.endsWith('.closed.json')
                || name.endsWith('.posted')
                || name.endsWith('.posting')
                || RECEIPT_STATUSES.some((status) => name.endsWith(`.${status}.json`))
                || isExcludedBrief(name)
              ) {
                continue;
              }
              return 'unread mail';
            }
          } catch {
            // Ignore unreadable directory.
          }
        }
      }
    }
  } else if (alarm.mail(seatMailDirIn(agentsDir, session, seatName), context, isExcludedBrief)) {
    return 'unread mail';
  }

  // 4. Open `work.claimed` in `events.jsonl` (store or `.agents`) not yet closed by `work.done` or `work.released`.
  const candidateEventPaths = [
    join(agentsDir, 'events.jsonl'),
    ...(options?.project !== undefined && options?.home !== undefined
      ? [eventLogPath(options.project, root, options.home)]
      : []),
  ];
  for (const eventsPath of candidateEventPaths) {
    if (openWorkClaimsForSeat(eventsPath, seatName) > 0) return 'an open work claim';
  }

  return null;
}

const OPEN_WORK_CHUNK_BYTES = 64 * 1024;
const OPEN_WORK_RACY_NS = 100_000_000n;
const OPEN_WORK_RACY_FULL_RESCAN_MAX_BYTES = 4096;
const OPEN_WORK_MAX_CACHED_FILES = 32;
const OPEN_WORK_FP_BYTES = 64;
const WORK_EVENT_MARKER = Buffer.from('work.');

type WorkClaimDelta = { actor: string; delta: 1 | -1 };

type OpenWorkCursor = {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  racy: boolean;
  /** Byte offset of the first byte not yet committed into `committedByActor` (always right after a `\n`, or 0). */
  committedOffset: number;
  /** Up to 64 bytes at offset 0 and immediately preceding `committedOffset`, confirming append vs in-place rewrite. */
  headFingerprint: Buffer;
  tailFingerprint: Buffer;
  /** Per-seat open claim counts accumulated from `[0, committedOffset)`. */
  committedByActor: Map<string, number>;
  /** Pending effect of an unterminated trailing line at `[committedOffset, size)`, if any. */
  trailingDelta: WorkClaimDelta | null;
};

const openWorkCursors = new Map<string, OpenWorkCursor>();
let openWorkScratchBuf: Buffer | null = null;

function parseWorkClaimLine(line: string): WorkClaimDelta | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      payload?: { kind?: unknown; seat?: unknown; from?: unknown; subject?: unknown };
      kind?: unknown;
      seat?: unknown;
      from?: unknown;
      subject?: unknown;
    };
    const payload = parsed.payload ?? parsed;
    const actor = payload.seat ?? payload.from ?? payload.subject;
    if (typeof actor !== 'string' || actor === '') return null;
    if (payload.kind === 'work.claimed') return { actor, delta: 1 };
    if (payload.kind === 'work.done' || payload.kind === 'work.released') return { actor, delta: -1 };
    return null;
  } catch {
    // Ignore malformed lines.
    return null;
  }
}

function applyWorkClaimDelta(counts: Map<string, number>, change: WorkClaimDelta | null): void {
  if (change === null) return;
  const current = counts.get(change.actor) ?? 0;
  const next = change.delta === 1 ? current + 1 : Math.max(0, current - 1);
  if (next === 0) counts.delete(change.actor);
  else counts.set(change.actor, next);
}

function seatOpenWorkCount(cursor: OpenWorkCursor, seatName: string): number {
  const base = cursor.committedByActor.get(seatName) ?? 0;
  if (cursor.trailingDelta === null || cursor.trailingDelta.actor !== seatName) return base;
  return cursor.trailingDelta.delta === 1 ? base + 1 : Math.max(0, base - 1);
}

function readRangeFingerprint(fd: number, startOffset: number, len: number): Buffer {
  if (len <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, out, got, len - got, startOffset + got);
    if (n === 0) return out.subarray(0, got);
    got += n;
  }
  return out;
}

function rangeFingerprintMatches(fd: number, startOffset: number, expected: Buffer, scratch: Buffer): boolean {
  if (expected.length === 0) return true;
  if (startOffset < 0) return false;
  let got = 0;
  while (got < expected.length) {
    const n = readSync(fd, scratch, got, expected.length - got, startOffset + got);
    if (n === 0) return false;
    got += n;
  }
  return scratch.subarray(0, expected.length).equals(expected);
}

function prefixFingerprintsMatch(fd: number, hit: OpenWorkCursor, scratch: Buffer): boolean {
  if (hit.committedOffset === 0) return hit.headFingerprint.length === 0 && hit.tailFingerprint.length === 0;
  return rangeFingerprintMatches(fd, 0, hit.headFingerprint, scratch)
    && rangeFingerprintMatches(fd, hit.committedOffset - hit.tailFingerprint.length, hit.tailFingerprint, scratch);
}

/**
 * Counts open `work.claimed` events for `seatName` in `eventsPath`.
 * Maintains a bounded stat-gated cache with a byte cursor per log file:
 * - Unchanged settled files answer in O(1) from per-seat state without opening the file.
 * - Appends on the same inode (verified by head+tail fingerprints) read only the newly appended
 *   bytes and update the per-seat map incrementally, pre-filtering lines for `work.` before decoding.
 * - Rotations, truncations, or in-place rewrites fall back to a streaming full scan from byte 0.
 */
function openWorkClaimsForSeat(eventsPath: string, seatName: string): number {
  const hit = openWorkCursors.get(eventsPath);
  if (hit !== undefined && !hit.racy) {
    try {
      const st = statSync(eventsPath, { bigint: true });
      if (st.ino === hit.ino && st.size === hit.size && st.mtimeNs === hit.mtimeNs && st.ctimeNs === hit.ctimeNs) {
        return seatOpenWorkCount(hit, seatName);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        openWorkCursors.delete(eventsPath);
        return 0;
      }
      return 0;
    }
  }

  let fd: number;
  try {
    fd = openSync(eventsPath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') openWorkCursors.delete(eventsPath);
    return 0;
  }

  let readBuf = openWorkScratchBuf ?? Buffer.allocUnsafe(OPEN_WORK_CHUNK_BYTES * 2);
  openWorkScratchBuf = null;
  try {
    const st = fstatSync(fd, { bigint: true });
    const changedNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
    const racy = BigInt(Date.now()) * 1_000_000n - changedNs < OPEN_WORK_RACY_NS;
    const totalSize = Number(st.size);

    // Same-stat racy hit on a large log: verify head+tail fingerprints so sibling seats polled
    // within 100 ms of an append do not rescan a multi-megabyte log.
    if (
      hit !== undefined
      && st.ino === hit.ino
      && st.size === hit.size
      && st.mtimeNs === hit.mtimeNs
      && st.ctimeNs === hit.ctimeNs
      && totalSize > OPEN_WORK_RACY_FULL_RESCAN_MAX_BYTES
      && prefixFingerprintsMatch(fd, hit, readBuf)
    ) {
      if (hit.racy && !racy) hit.racy = false;
      return seatOpenWorkCount(hit, seatName);
    }

    const canResume = hit !== undefined
      && st.ino === hit.ino
      && st.size > hit.size
      && hit.committedOffset > 0
      && hit.committedOffset <= totalSize
      && prefixFingerprintsMatch(fd, hit, readBuf);

    const committedByActor = canResume ? hit.committedByActor : new Map<string, number>();
    let committedOffset = canResume ? hit.committedOffset : 0;
    let offset = committedOffset;
    let buffered = 0;

    while (offset < totalSize) {
      if (readBuf.length - buffered < OPEN_WORK_CHUNK_BYTES) {
        const grown = Buffer.allocUnsafe(Math.max(readBuf.length * 2, buffered + OPEN_WORK_CHUNK_BYTES));
        if (buffered > 0) readBuf.copy(grown, 0, 0, buffered);
        readBuf = grown;
      }
      const toRead = Math.min(OPEN_WORK_CHUNK_BYTES, totalSize - offset);
      const n = readSync(fd, readBuf, buffered, toRead, offset);
      if (n === 0) break;
      offset += n;
      const total = buffered + n;
      let start = 0;
      for (;;) {
        const end = readBuf.indexOf(10, start);
        if (end < 0 || end >= total) break;
        const marker = readBuf.indexOf(WORK_EVENT_MARKER, start);
        if (marker !== -1 && marker < end) {
          applyWorkClaimDelta(committedByActor, parseWorkClaimLine(readBuf.toString('utf8', start, end)));
        }
        committedOffset += end - start + 1;
        start = end + 1;
      }
      buffered = total - start;
      if (buffered > 0 && start > 0) readBuf.copy(readBuf, 0, start, total);
    }

    let trailingDelta: WorkClaimDelta | null = null;
    if (buffered > 0) {
      const marker = readBuf.indexOf(WORK_EVENT_MARKER, 0);
      if (marker !== -1 && marker < buffered) {
        trailingDelta = parseWorkClaimLine(readBuf.toString('utf8', 0, buffered));
      }
    }

    const headFingerprint = canResume
      ? hit.headFingerprint
      : readRangeFingerprint(fd, 0, Math.min(OPEN_WORK_FP_BYTES, committedOffset));
    const tailFingerprint = canResume && committedOffset === hit.committedOffset
      ? hit.tailFingerprint
      : readRangeFingerprint(
          fd,
          Math.max(0, committedOffset - OPEN_WORK_FP_BYTES),
          Math.min(OPEN_WORK_FP_BYTES, committedOffset),
        );

    const cursor: OpenWorkCursor = {
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      racy,
      committedOffset,
      headFingerprint,
      tailFingerprint,
      committedByActor,
      trailingDelta,
    };
    if (openWorkCursors.has(eventsPath)) openWorkCursors.delete(eventsPath);
    openWorkCursors.set(eventsPath, cursor);
    while (openWorkCursors.size > OPEN_WORK_MAX_CACHED_FILES) {
      openWorkCursors.delete(openWorkCursors.keys().next().value!);
    }
    return seatOpenWorkCount(cursor, seatName);
  } catch {
    return 0;
  } finally {
    if (readBuf.length === OPEN_WORK_CHUNK_BYTES * 2 && openWorkScratchBuf === null) {
      openWorkScratchBuf = readBuf;
    }
    closeSync(fd);
  }
}

/** Whether the seat has work open on disk (`seatOpenWorkOnDisk`). */
export function seatHasAssignedWorkOnDisk(
  root: string,
  session: string,
  seatName: string,
  atMs: number,
  options?: OpenWorkOptions,
): boolean {
  return seatOpenWorkOnDisk(root, session, seatName, atMs, options) !== null;
}

/**
 * Why a climb from this team reaches nobody, or null when the entity's orchestrator is found here
 * (or is this team's own lead: the entity's main team has nobody above it). The orchestrator is
 * looked up in this machine's registry only, so a team whose entity's main team runs on another
 * machine reaches nobody. The team log's line and `team doctor` share these words.
 */
export function climbTargetGap(home: string, root: string): string | null {
  let entity: string | null = null;
  try { entity = readTeams(home)[teamIdOf(root)]?.entity ?? null; } catch { return 'the registry cannot be read'; }
  if (entity === null) return 'the team names no entity';
  if (readEntityOrchestrator(home, teamIdOf(root)) !== null) return null;
  return `no main team of the entity ${entity} with a lead is registered on this machine`;
}

/** The lead climb the blocked-seat branch writes (`evt-prompt-lead-` through
 *  `writeRuntimeMailboxRecord`): one record to the entity's orchestrator, once per episode.
 *  The unread wake calls it when a lead's drop still has no read receipt five minutes after
 *  the first wake. The same seat is not told about itself. */
export function climbUnreadLead(input: {
  home: string;
  root: string;
  project: string;
  seat: string;
  episode: string;
  why: string;
  at: string;
  /** A hosted watch's sink: the climb goes out as the daemon's notice to the target's real
   *  inbox. True when it took the climb; absent or false keeps the runtime record. */
  deliver?: (climb: StatusClimb) => boolean;
  /** The record id's prefix: the unread alarm's by default. */
  idPrefix?: string;
  session?: string;
  /** Team label prefixed to the alarm line; defaults to `project`. */
  teamName?: string;
}): 'told' | 'queued' | 'nobody' {
  return deliverStreamAlarm(input).outcome;
}

/**
 * A climb whose entity has no main team registered on this machine: kept in this machine's alarm
 * outbox (src/alarms/outbox.ts), signed, once per id, for the machine that hosts the entity's
 * orchestrator to pull. False when the team names no entity or the alarm cannot be kept.
 */
export function queueRemoteAlarm(input: { home: string; root: string; project: string; seat: string; id: string; text: string; at: string; session?: string }): boolean {
  let entity: string | null = null;
  let inProject: string | null = null;
  try {
    const team = readTeams(input.home)[teamIdOf(input.root)];
    entity = team?.entity ?? null;
    inProject = team?.projectId ?? null;
  } catch { return false; }
  if (entity === null) return false;
  return queueAlarm(input.home, {
    id: input.id, entity, project: input.project, seat: input.seat, text: input.text, at: input.at,
    ...(input.session === undefined ? {} : { session: input.session }),
    ...(inProject === null ? {} : { in_project: inProject }),
  }) !== 'failed';
}

/**
 * The seat notice's up-route when the entity's main team is not registered on this machine: kept
 * in the alarm outbox like any other climb. `none` where no outbox applies: the main team runs
 * here (the notice goes to it directly), or the team names no entity.
 */
export function keepSeatNoticeRemote(input: { home: string; root: string; project: string; seat: string; id: string; text: string; at: string }): 'queued' | 'none' | 'failed' {
  const gap = climbTargetGap(input.home, input.root);
  if (gap === null || !gap.startsWith('no main team of the entity')) return 'none';
  return queueRemoteAlarm(input) ? 'queued' : 'failed';
}

export function createSeatStatusEngine(input: SeatStatusEngineInput): SeatStatusEngine {
  // The team file in force: `refresh` swaps it when the watch reads a changed file.
  let team = input.team;
  const session = input.session ?? team.session;
  const now = input.now ?? (() => Date.now());
  const source = input.source ?? herdrStatusSource({ session, now });
  const graceMs = input.graceMs ?? team.watch.interval * 1000;
  // Shorten-only: never exceeds `EVENT_THRESHOLDS.prompt_escalation_seconds` (300s).
  const promptEscalationSeconds = input.promptEscalationSeconds !== undefined
    ? Math.max(0, Math.min(input.promptEscalationSeconds, EVENT_THRESHOLDS.prompt_escalation_seconds))
    : EVENT_THRESHOLDS.prompt_escalation_seconds;
  const escalationWindowMs = promptEscalationSeconds * 1000;
  const renotifyIntervalMs = input.promptReminderMs ?? DIALOG_RENOTIFY_MS;

  const states = new Map<string, SeatTrackerState>();
  const pendingNudges = new Set<string>();
  let leads = leadSeatsOf(team);
  const assignedSeatSet = input.assignedSeats !== undefined
    ? (input.assignedSeats instanceof Set ? input.assignedSeats : new Set(input.assignedSeats))
    : undefined;
  const unreadableMailLogged = new Set<string>();

  function hasAssignedWorkForSeat(seatName: string, atMs: number): boolean {
    if (input.hasAssignedWork?.(seatName, atMs) || assignedSeatSet?.has(seatName)) return true;
    return input.root !== undefined && seatHasAssignedWorkOnDisk(input.root, session, seatName, atMs, {
      project: team.project, home: input.home, lead: team.orchestrator,
    });
  }

  /** What the seat has open, in words, or null: the injected readings first, then the disk. */
  function openWorkOfSeat(seatName: string, atMs: number): string | null {
    if (input.hasAssignedWork !== undefined && input.hasAssignedWork(seatName, atMs)) return 'assigned work';
    if (assignedSeatSet !== undefined && assignedSeatSet.has(seatName)) return 'assigned work';
    const root = input.root;
    if (root === undefined) return null;
    return openWorkOnDisk(root, session, seatName, atMs, {
      project: team.project, home: input.home, lead: team.orchestrator,
    }, {
      base: team.workspace.base,
      mail(mailDir, context, excluded) {
        const mail = probeUnreadWork(mailDir, context, input.home ?? homedir(), excluded);
        for (const folder of mail.unreadable) {
          if (unreadableMailLogged.has(folder)) continue;
          try {
            logLine(join(root, '.agents'), 'watch', team.orchestrator,
              `${seatName}: unread mail is unknown because ${relative(root, folder)} could not be read`, new Date(atMs));
            unreadableMailLogged.add(folder);
          } catch { /* The log is best effort. */ }
        }
        return mail.kind === 'unread';
      },
    });
  }

  /** The whole team's idle episode: when its last seat went idle, and whether it was told. */
  let teamIdleEpisode: { since: number; told: boolean } | null = null;
  /** Once-per-stopped-episode latch for stale mail when the session is not running. */
  let staleMailNotified = false;

  /**
   * The team-idle notice, once per episode: every automated seat that is neither stopped, parked nor paused,
   * the lead included, idle at its prompt (never held by the native gate) for `watch.team_idle`,
   * while an available seat has work open. Quota-blocked seats cannot act on their work.
   * The entity's main orchestrator is told what is open; the
   * entity's own main team has nobody above its lead and sends nothing. A seat that works again,
   * or one the engine has not observed, ends or prevents the episode. Open work found later in the
   * same episode is told then; once told, the episode says nothing more.
   * Judged by the pass's own tick only (`tick`, `tickSync`): it reads that pass's quota and
   * blocking screens and its native presence. A status waiter's tick between passes would judge
   * a later instant against the previous pass's screens, and tell a quota wall the next pass
   * would read as unread work.
   */
  function isTeamDown(): boolean {
    if (input.home === undefined || input.root === undefined) return false;
    try {
      const rec = getTeam(input.home, teamIdOf(input.root));
      return rec?.lifecycle === 'stopped' || rec?.lifecycle === 'archived';
    } catch {
      return false;
    }
  }

  function isTeamPaused(): boolean {
    if (input.root === undefined) return false;
    try {
      return readStateShared(join(input.root, '.agents')).pause !== undefined;
    } catch {
      return false;
    }
  }

  function isSessionLive(): boolean {
    return input.sessionLive === undefined ? true : input.sessionLive();
  }

  const stateStream = input.home === undefined
    ? null
    : createStateStreamEmitter({
        home: input.home,
        ...(input.root === undefined ? {} : { root: input.root }),
        team: team.project,
        session,
      });

  function syncTeamLifecycle(atMs: number): 'up' | 'down' | 'paused' | 'stopped' {
    const state = isTeamDown()
      ? 'down'
      : isTeamPaused()
        ? 'paused'
        : !isSessionLive()
          ? 'stopped'
          : 'up';
    stateStream?.observeLifecycle(state, atMs);
    return state;
  }

  function teamIdleTick(atMs: number): void {
    const lifecycle = syncTeamLifecycle(atMs);
    if (lifecycle === 'down' || lifecycle === 'paused') {
      teamIdleEpisode = null;
      return;
    }
    if (lifecycle === 'stopped') {
      states.clear();
      quietSince.clear();
      teamIdleEpisode = null;
      if (!staleMailNotified && input.home !== undefined && input.root !== undefined && team.orchestrator !== '') {
        const staleSeats: string[] = [];
        for (const seat of team.seats) {
          if (seat.human === true || seat.stopped === true || seat.parked === true) continue;
          const what = openWorkOfSeat(seat.name, atMs);
          if (what !== null) staleSeats.push(`${seat.name} (${what})`);
        }
        if (staleSeats.length > 0) {
          staleMailNotified = true;
          const why = `stale mail for a team that is not running: ${staleSeats.join('; ')}`;
          deliverStreamAlarm({
            home: input.home,
            root: input.root,
            project: team.project,
            teamName: session,
            seat: team.orchestrator,
            episode: new Date(atMs).toISOString().replace(/[^0-9A-Za-z]/g, ''),
            why,
            at: new Date(atMs).toISOString(),
            idPrefix: 'evt-stale-mail',
            session,
            ...(input.deliverClimb === undefined ? {} : { deliver: input.deliverClimb }),
          });
        }
      }
      return;
    }
    staleMailNotified = false;
    stateStream?.pollCompletions(atMs);
    // Only seats this engine has observed are judged: a seat the watch never reads (not running,
    // or stopped since this engine's copy of the file was taken) is not working, and must not keep
    // the whole team from ever reading idle.
    const dir = input.root === undefined ? undefined : join(input.root, '.agents');
    const pauses = input.seatPauses === undefined
      ? (dir === undefined ? undefined : readStateShared(dir).seat_pauses)
      : input.seatPauses();
    const members = team.seats.filter((seat) => seat.human !== true && seat.stopped !== true && seat.parked !== true
      && pauses?.[seat.name] === undefined && states.has(seat.name));
    // A seat is at work when its status says so, or when a proven native presence says a turn is
    // running. A seat the native gate merely will not type into (an unqualified projection) is
    // judged by its status: that gate is about typing, not about work.
    const working = input.nativeWorking?.() ?? new Set<string>();
    const shownQuota = input.quotaScreens?.();
    const shownBlocks = input.blockingScreens?.();
    const blocked = new Map<string, string>();
    let since = 0;
    const quota = new Set<string>();
    for (const seat of members) {
      const state = states.get(seat.name)!;
      if (state.backgroundTasks !== undefined) {
        teamIdleEpisode = null;
        return;
      }
      const quiet = quietSince.get(seat.name);
      const prompt = state.status === 'blocked' ? state.promptSpell : undefined;
      const block = shownBlocks?.get(seat.name)
        ?? (prompt !== undefined && prompt.prompt !== 'unknown' && prompt.prompt !== 'rate limit' ? `${prompt.prompt} prompt` : undefined);
      if (block !== undefined && !working.has(seat.name)) {
        blocked.set(seat.name, block);
        since = Math.max(since, prompt?.since ?? quiet ?? atMs);
        continue;
      }
      const scope = input.root === undefined ? undefined : quotaSeat(input.root, session, seat);
      const refusal = dir === undefined ? undefined : quotaRefusalOf(input.home, scope, heldWakeRefusal(dir, session, seat.name));
      const hold = accountQuotaHold(input.home, scope, atMs) ?? (refusal?.quota === true ? refusal : undefined);
      if (hold !== undefined || shownQuota?.has(seat.name) || (dir !== undefined && tokenMark(dir, seat.name) !== undefined)) {
        quota.add(seat.name);
        // A token mark is refreshed by every watch pass. Its time is not the start
        // of the other seats' quiet stretch.
        if (hold !== undefined) since = Math.max(since, hold.since);
        continue;
      }
      if ((state.status !== 'idle' && state.status !== 'done') || quiet === undefined || working.has(seat.name)) {
        teamIdleEpisode = null;
        return;
      }
      since = Math.max(since, quiet);
    }
    if (members.length === 0) {
      teamIdleEpisode = null;
      return;
    }
    if (teamIdleEpisode === null || teamIdleEpisode.since !== since) teamIdleEpisode = { since, told: false };
    if (teamIdleEpisode.told || atMs - since < team.watch.teamIdle * 1000) return;
    if (input.home === undefined || input.root === undefined || team.orchestrator === '') return;
    const open: string[] = [];
    let blockedWork = false;
    for (const seat of members) {
      if (quota.has(seat.name)) continue;
      const what = openWorkOfSeat(seat.name, atMs);
      if (what === null) continue;
      if (blocked.has(seat.name)) blockedWork = true;
      else open.push(`${seat.name} (${what})`);
    }
    if (open.length === 0 && !blockedWork) return;
    const stateWords = ['idle', ...(blocked.size === 0 ? [] : ['blocked']), ...(quota.size === 0 ? [] : ['out of quota'])];
    const waits = [...blocked].map(([seat, what]) => `${seat} waits at a ${what}`).join(', ');
    const why = `every seat, the lead included, has been ${stateWords.join(' or ')} for ${minutes(atMs - since)} minutes`
      + (waits === '' ? '' : `; ${waits}${open.length === 0 ? '' : '; seats'}`)
      + (open.length === 0 ? '' : ` with open work: ${open.join('; ')}`);
    const outcome = deliverStreamAlarm({
      home: input.home, root: input.root, project: team.project, teamName: session, seat: team.orchestrator,
      episode: new Date(since).toISOString().replace(/[^0-9A-Za-z]/g, ''), why, at: new Date(atMs).toISOString(),
      idPrefix: 'evt-team-idle', session,
      ...(input.deliverClimb === undefined ? {} : { deliver: input.deliverClimb }),
    }).outcome;
    teamIdleEpisode.told = true;
    // One line per episode in the team's own log, whichever way it went: a team whose entity has
    // no main team registered on this machine has nobody to tell, and says so rather than nothing.
    const line = outcome === 'told'
      ? `team idle with open work: the entity's orchestrator was told: ${why}`
      : outcome === 'queued'
        ? `team idle with open work: kept in this machine's alarm outbox for the entity's orchestrator on another machine (${ALARM_PIN_STANDING}): ${why}`
        : `team idle with open work: nobody to tell: ${climbTargetGap(input.home, input.root) ?? "the entity's orchestrator is this team's own lead"}: ${why}`;
    try { logLine(join(input.root, '.agents'), 'watch', team.orchestrator, line, new Date(atMs)); } catch { /* the log is best effort */ }
  }

  function resolveEntityTarget(): { seat: string; root: string; session: string } | null {
    if (input.home !== undefined && input.root !== undefined) {
      const target = readEntityOrchestrator(input.home, teamIdOf(input.root));
      if (target !== null) return target;
    }
    return null;
  }

  function routingRolesFor(): TeamRoutingRoles {
    const entityTarget = resolveEntityTarget();
    const entityOrchestrator = input.entityOrchestrator ?? entityTarget?.seat;
    return {
      orchestrator: team.orchestrator,
      operator: team.operator,
      seats: team.seats,
      ...(entityOrchestrator !== undefined ? { entityOrchestrator } : {}),
    };
  }

  function idleWindowMsFor(seatName: string): number {
    if (input.idleThresholdSeconds !== undefined) {
      return Math.max(0, input.idleThresholdSeconds) * 1000;
    }
    const seat = team.seats.find((item) => item.name === seatName);
    const seconds = seat?.liveness?.idle_lead_seconds ?? team.watch.idleFirst;
    return Math.max(0, seconds) * 1000;
  }

  function seatTargetOf(seatName: string, pane = `${seatName}:p1`): StatusWaitSeat | null {
    const seat = team.seats.find((item) => item.name === seatName);
    if (!seat) return null;
    return {
      name: seat.name,
      pane,
      cli: seat.cli,
      session,
      human: seat.human,
      stopped: seat.stopped,
      parked: seat.parked,
      leads: leads.has(seat.name),
    };
  }

  function recordEvent(
    eventInput: EventAppendInput,
    options: { notifyOwner?: boolean; climbMailboxWhy?: string; climbEpisode?: string; leadOnlyAtPrompt?: boolean } = {},
  ): EmittedStatusEvent {
    let record: SignedEventRecord | undefined;
    if (input.root !== undefined && input.home !== undefined) {
      try {
        const appended = appendEvent(team.project, input.root, input.home, eventInput);
        if (appended.ok) record = appended.record;
        else input.onLog?.(eventInput.seat ?? 'watch', `event append refused: ${appended.reason}`);
      } catch (error) {
        input.onLog?.(eventInput.seat ?? 'watch', `event append failed: ${String(error)}`);
      }
    }

    const roles = routingRolesFor();
    let recipients: Set<string>;
    if (options.leadOnlyAtPrompt) {
      // First rung of the prompt ladder for a non-lead seat: the team's own lead/operator at once;
      // the entity's orchestrator and the owner are reached only if the lead does not clear it
      // within `prompt_escalation_seconds` (or immediately when the blocked seat IS the lead).
      recipients = new Set<string>();
      for (const lead of leads) recipients.add(lead);
      if (team.operator !== '') recipients.add(team.operator);
    } else {
      recipients = recipientsForEvent(
        {
          kind: eventInput.kind,
          ...(eventInput.seat !== undefined ? { seat: eventInput.seat } : {}),
          ...(eventInput.from !== undefined ? { from: eventInput.from } : {}),
          ...(eventInput.to !== undefined ? { to: eventInput.to } : {}),
          ...(eventInput.subject !== undefined ? { subject: eventInput.subject } : {}),
          ...(eventInput.prompt !== undefined ? { prompt: eventInput.prompt } : {}),
        },
        roles,
      );
      if (eventInput.to === 'owner') recipients.add('owner');
    }

    const escalatedMailboxPaths: string[] = [];
    if (
      options.climbMailboxWhy !== undefined
      && input.home !== undefined
      && input.root !== undefined
      && eventInput.seat !== undefined
    ) {
      const atIso = eventInput.ts ?? new Date(now()).toISOString();
      const stamp = atIso.replace(/[^0-9A-Za-z]/g, '');
      const climbed = eventInput.kind === 'seat.prompt-escalated';
      // The reminder is its own record: an overdue tick can raise it in the same instant as the
      // escalation, and the two must not share one mailbox identity.
      const rung = eventInput.record_id.startsWith('status:prompt-reminder:') ? 'remind' : climbed ? 'climb' : 'lead';
      const delivered = deliverStreamAlarm({
        home: input.home,
        root: input.root,
        project: team.project,
        seat: eventInput.seat,
        episode: options.climbEpisode ?? stamp,
        why: options.climbMailboxWhy,
        at: atIso,
        idPrefix: `evt-prompt-${rung}`,
        ...(input.deliverClimb === undefined ? {} : { deliver: input.deliverClimb }),
      });
      if (delivered.mailboxPath !== undefined) escalatedMailboxPaths.push(delivered.mailboxPath);
    }

    let notifiedOwner = false;
    if (options.notifyOwner && source.notify !== undefined) {
      source.notify(team.project, eventInput.reason ?? `${eventInput.seat ?? session}: ${eventInput.kind}`);
      notifiedOwner = true;
    }

    return {
      input: eventInput,
      ...(record !== undefined ? { record } : {}),
      recipients,
      notifiedOwner,
      escalatedMailboxPaths,
    };
  }

  /** Emits the initial climb and/or due 5-minute re-notification (OD-20261213-11) while a seat
   *  stays at a dialog, carrying a persistent episode id and incrementing attempt counter until a
   *  fresh observation clears the dialog. */
  function emitDuePromptEscalations(
    seatName: string,
    state: SeatTrackerState,
    isLead: boolean,
    atMs: number,
    ts: string,
  ): EmittedStatusEvent[] {
    if (input.blockCovered?.(seatName) === true) return [];
    const spell = state.promptSpell;
    if (state.status !== 'blocked' || spell === undefined || spell.clearedAt !== undefined) return [];
    const out: EmittedStatusEvent[] = [];
    const promptLabel = spell.prompt === 'unknown' ? 'blocked' : spell.prompt;
    if (!spell.escalated && !isLead && atMs - spell.since >= escalationWindowMs) {
      spell.escalated = true;
      spell.attempt = 1;
      // Anchor to the due instant so an overdue tick that jumps past both the initial window and
      // one re-notification interval still raises the overdue re-notification under a second id.
      spell.lastNotifiedAt = Math.min(atMs, spell.since + escalationWindowMs);
      const elapsed = Math.max(minutes(escalationWindowMs), minutes(atMs - spell.since));
      const reason = `${seatName} is still at a ${promptLabel} prompt after ${elapsed} minutes (episode ${spell.episode}, attempt ${String(spell.attempt)}): the team's lead has not cleared it, and the entity's lead and the owner are told`;
      out.push(
        recordEvent(
          {
            ts,
            kind: 'seat.prompt-escalated',
            session,
            record_id: `status:prompt-escalated:${seatName}:${spell.episode}:${String(spell.attempt)}`,
            seat: seatName,
            subject: seatName,
            ...(spell.prompt !== 'unknown' ? { prompt: spell.prompt } : {}),
            to: 'owner',
            reason,
          },
          { notifyOwner: true, climbMailboxWhy: reason, climbEpisode: `${spell.episode}-a${String(spell.attempt)}` },
        ),
      );
    }
    const last = spell.lastNotifiedAt ?? spell.since;
    if (spell.escalated && atMs - last >= renotifyIntervalMs) {
      spell.attempt += 1;
      spell.lastNotifiedAt = atMs;
      const elapsed = minutes(atMs - spell.since);
      const who = isLead
        ? "the seat is the team's lead, and the entity's lead and the owner are told"
        : "the team's lead has not cleared it, and the entity's lead and the owner are told";
      const reason = `${seatName} is still at a ${promptLabel} prompt after ${elapsed} minutes (episode ${spell.episode}, attempt ${String(spell.attempt)}): ${who}`;
      out.push(
        recordEvent(
          {
            ts,
            kind: 'seat.prompt-escalated',
            session,
            record_id: `status:prompt-reminder:${seatName}:${spell.episode}:${String(spell.attempt)}`,
            seat: seatName,
            subject: seatName,
            ...(spell.prompt !== 'unknown' ? { prompt: spell.prompt } : {}),
            to: 'owner',
            reason,
          },
          { notifyOwner: true, climbMailboxWhy: reason, climbEpisode: `${spell.episode}-a${String(spell.attempt)}` },
        ),
      );
    }
    return out;
  }

  /** When each seat was first seen quiet (idle or done) since it last worked, kept apart from the
   *  idle stretch: the native gate drops that stretch for a seat it will not type into, which says
   *  nothing about whether the seat works. The team-idle check reads this. */
  const quietSince = new Map<string, number>();

  function applyStatusTransition(...args: Parameters<typeof applyStatusTransitionCore>): SeatStatusStep {
    const step = applyStatusTransitionCore(...args);
    const [seatName, , at] = args;
    const state = states.get(seatName);
    const now = state?.status;
    if (step.skipped !== undefined || now === undefined) return step;
    if (state?.backgroundTasks !== undefined) {
      // Background waiting is not a stalled idle stretch, but keeps all wake/nudge rules idle.
      quietSince.delete(seatName);
    } else if (now === 'idle' || now === 'done') {
      if (!quietSince.has(seatName)) quietSince.set(seatName, at);
    } else if (step.status !== 'unknown') {
      quietSince.delete(seatName);
    }
    return step;
  }

  function applyStatusTransitionCore(
    seatName: string,
    rawStatus: HerdrAgentStatus,
    at: number,
    pane = `${seatName}:p1`,
    allowUnreliable = false,
    rawScreen?: string,
    preRead?: { screen?: Screen; prompt?: PromptReading },
  ): SeatStatusStep {
    const seat = team.seats.find((item) => item.name === seatName);
    if (!seat) {
      return { seat: seatName, status: rawStatus, events: [], nudgeDue: false, skipped: 'missing' };
    }
    if (seat.human === true) {
      return { seat: seatName, status: rawStatus, events: [], nudgeDue: false, skipped: 'human' };
    }
    if (seat.stopped === true) {
      return { seat: seatName, status: rawStatus, events: [], nudgeDue: false, skipped: 'stopped' };
    }
    if (!allowUnreliable && herdrUnreliable(seat.cli)) {
      return { seat: seatName, status: rawStatus, events: [], nudgeDue: false, skipped: 'unreliable' };
    }

    let observedScreen = preRead?.screen ?? (rawScreen === undefined || screenData(seat.cli)?.backgroundTasks === undefined
      ? undefined : readScreen(seat.cli, rawScreen));
    // Reconcile status with screen only for CLIs whose herdr status can report `idle` while working
    // (`antigravity`/`gemini`), `done` while running (`cursor`), or unreliable status (`jules`).
    let status: HerdrAgentStatus = isScreenVerifiedStatusCli(seat.cli)
      ? reconcileStatusWithScreen(seat.cli, rawStatus, rawScreen)
      : rawStatus;
    if (
      rawScreen === undefined
      && isScreenVerifiedStatusCli(seat.cli)
      && status !== 'blocked'
      && shouldReadScreenForStatus(seat, status, true)
      && (preRead?.screen !== undefined || source.readUnreliableScreen !== undefined)
    ) {
      const target = seatTargetOf(seatName, pane)!;
      const screen = preRead?.screen ?? source.readUnreliableScreen!(target);
      observedScreen = screen;
      if (
        screen.kind === 'permission'
        || screen.kind === 'trust'
        || screen.kind === 'question'
        || screen.kind === 'exit question'
        || screen.kind === 'plan approval'
        || screen.kind === 'confirmation'
        || screen.kind === 'login'
        || screen.kind === 'vendor notice'
        || screen.kind === 'rate limit'
      ) {
        status = 'blocked';
      } else if (
        screen.kind === 'working'
        && ((herdrUnreliable(seat.cli) && (status === 'idle' || status === 'done'))
          || ((seat.cli === 'antigravity' || seat.cli === 'gemini') && status === 'idle')
          || (seat.cli === 'cursor' && status === 'done'))
      ) {
        status = 'working';
      }
    }

    let state = states.get(seatName);
    if (!state) {
      state = { seq: 0 };
      states.set(seatName, state);
    }
    state.rawStatus = rawStatus;
    if (observedScreen !== undefined) {
      state.backgroundTasks = observedScreen.kind === 'idle' ? observedScreen.backgroundTasks : undefined;
    } else if (status !== 'idle' && status !== 'done') {
      delete state.backgroundTasks;
    }

    const isLead = leads.has(seatName);
    const events: EmittedStatusEvent[] = [];
    let nudgeDue = false;
    const ts = new Date(at).toISOString();

    if (status === 'unknown') {
      input.onLog?.(seatName, `${seatName}: herdr reports the status "unknown"`);
      return { seat: seatName, status, events, nudgeDue: false };
    }

    if (status === 'blocked') {
      delete state.idleStretch;
      // 1. Already blocked: no second `seat.at-prompt`; emit initial climb or due 5-minute
      //    re-notification (OD-20261213-11) while the dialog remains open.
      if (state.status === 'blocked' && state.promptSpell && state.promptSpell.clearedAt === undefined) {
        events.push(...emitDuePromptEscalations(seatName, state, isLead, at, ts));
        return { seat: seatName, status, events, nudgeDue: false };
      }

      // 2. Flicker (`blocked -> working -> blocked` within the 1-pass grace): resume the open spell
      //    without emitting a second `seat.at-prompt`, while honoring any due escalation/re-notify.
      if (
        state.promptSpell !== undefined
        && state.promptSpell.clearedAt !== undefined
        && at - state.promptSpell.clearedAt <= graceMs
      ) {
        delete state.promptSpell.clearedAt;
        state.status = 'blocked';
        events.push(...emitDuePromptEscalations(seatName, state, isLead, at, ts));
        return { seat: seatName, status, events, nudgeDue: false };
      }

      // 3. Fresh transition into `blocked`: read the screen once via `promptKind`.
      const target = seatTargetOf(seatName, pane)!;
      const fromScreen = rawScreen ? classifyPromptKind(seat.cli, rawScreen) : 'unknown';
      const reading: PromptReading = fromScreen !== 'unknown'
        ? { kind: fromScreen, text: rawScreen === undefined ? null : questionText(seat.cli, rawScreen) }
        : preRead?.prompt !== undefined
          ? preRead.prompt
          : source.promptReading
            ? source.promptReading(target)
            : source.promptKind
              ? { kind: source.promptKind(target), text: null }
              : { kind: 'unknown', text: null };
      const prompt = reading.kind;
      const episode = dialogEpisodeId(seatName, prompt, at);
      state.status = 'blocked';
      state.promptSpell = {
        prompt,
        since: at,
        episode,
        escalated: isLead,
        attempt: isLead ? 1 : 0,
        ...(isLead ? { lastNotifiedAt: at } : {}),
      };
      if (syncTeamLifecycle(at) === 'up') {
        stateStream?.observeSeat(
          seatName,
          { state: 'blocked', reason: blockedReasonOfPrompt(prompt), ...(reading.text ? { excerpt: reading.text } : {}) },
          at,
        );
      }
      state.seq += 1;
      const said = reading.text === null ? '' : ` — "${reading.text}"`;
      const reason = prompt === 'unknown'
        ? `${seatName} is blocked, and its screen is not one the watch recognises`
        : `${seatName} waits at a ${prompt} prompt${said}`;

      if (isLead) {
        // The blocked seat IS the lead: skip the first rung and escalate at once to entity's
        // orchestrator and owner with a desktop notification (attempt 1; re-notifies every 5 min).
        const climbWhy = `${reason} (episode ${episode}, attempt 1) — its lead is the seat at the prompt, so the climb starts above it`;
        events.push(
          recordEvent(
            {
              ts,
              kind: 'seat.at-prompt',
              session,
              record_id: `status:at-prompt:${seatName}:${ts}:${state.seq}`,
              seat: seatName,
              subject: seatName,
              ...(prompt !== 'unknown' ? { prompt } : {}),
              to: 'owner',
              reason,
            },
            { notifyOwner: true, climbMailboxWhy: climbWhy, climbEpisode: `${episode}-a1` },
          ),
        );
      } else {
        // Non-lead seat: notify the seat's lead at once; start the escalation clock.
        events.push(
          recordEvent(
            {
              ts,
              kind: 'seat.at-prompt',
              session,
              record_id: `status:at-prompt:${seatName}:${ts}:${state.seq}`,
              seat: seatName,
              subject: seatName,
              ...(prompt !== 'unknown' ? { prompt } : {}),
              reason,
            },
            { notifyOwner: false, leadOnlyAtPrompt: true },
          ),
        );
        if (escalationWindowMs === 0) {
          events.push(...emitDuePromptEscalations(seatName, state, isLead, at, ts));
        }
      }
      return { seat: seatName, status, events, nudgeDue: false };
    }

    if (status === 'working') {
      delete state.idleStretch;
      if (state.status === 'working') {
        return { seat: seatName, status, events, nudgeDue: false };
      }
      const wasBlocked =
        state.status === 'blocked'
        || (state.promptSpell !== undefined && state.promptSpell.clearedAt === undefined);
      state.status = 'working';
      if (syncTeamLifecycle(at) === 'up') {
        stateStream?.observeSeat(seatName, { state: 'working' }, at);
      }
      if (wasBlocked && state.promptSpell !== undefined) {
        state.promptSpell.clearedAt = at;
        state.seq += 1;
        const prompt = state.promptSpell.prompt;
        events.push(
          recordEvent({
            ts,
            kind: 'seat.unblocked',
            session,
            record_id: `status:unblocked:${seatName}:${ts}:${state.seq}`,
            seat: seatName,
            subject: seatName,
            ...(prompt !== 'unknown' ? { prompt } : {}),
            reason: `${seatName} cleared its prompt and is working`,
          }),
        );
      }
      return { seat: seatName, status, events, nudgeDue: false };
    }

    if (status === 'done') {
      delete state.promptSpell;
      if (syncTeamLifecycle(at) === 'up') {
        // A turn end emits `idle` on the state stream, never `done`. `done` comes only from an
        // explicit task-completion record keyed by taskId.
        stateStream?.observeSeat(seatName, { state: 'idle' }, at);
      }
      if (state.status !== 'done') {
        state.status = 'done';
        state.idleStretch ??= { since: at, emitted: false, nudged: false };
        state.seq += 1;
        events.push(
          recordEvent({
            ts,
            kind: 'seat.done',
            session,
            record_id: `status:done:${seatName}:${ts}:${state.seq}`,
            seat: seatName,
            subject: seatName,
            reason: `${seatName} finished its turn`,
          }),
        );
      }
      return { seat: seatName, status, events, nudgeDue: false };
    }

    // `status === 'idle'`
    delete state.promptSpell;
    if (syncTeamLifecycle(at) === 'up') {
      stateStream?.observeSeat(seatName, { state: 'idle' }, at);
    }
    // herdr turns `done` into `idle` only when a person focuses the pane: the finished turn was
    // seen. People see that (the feed, the console); a lead never does, and the idle stretch the
    // finished turn started carries on, so no new idle episode begins here.
    const seen = state.status === 'done';
    state.status = 'idle';
    if (seen) {
      state.seq += 1;
      events.push(
        recordEvent({
          ts,
          kind: 'seat.seen',
          session,
          record_id: `status:seen:${seatName}:${ts}:${String(state.seq)}`,
          seat: seatName,
          subject: seatName,
          reason: `${seatName}'s finished turn was seen`,
        }),
      );
    }
    // The canonical `presence.changed` record is the authoritative idle source. This legacy,
    // screen-derived event is suppressed for a seat the watch's native gate holds: a turn, a
    // person wait, a session end or an unproven projection must not be published as idle. The
    // stretch is dropped, never carried across the hold, so it cannot fire stale later.
    if (input.nativeHeld?.().has(seatName) === true) {
      delete state.idleStretch;
      return { seat: seatName, status, events, nudgeDue: false };
    }
    const stretch = (state.idleStretch ??= { since: at, emitted: false, nudged: false });
    const idleWindowMs = idleWindowMsFor(seatName);
    if (
      !stretch.emitted
      && !isTeamDown()
      && !isTeamPaused()
      && !isLead
      && !seat.parked
      && !seat.stopped
      && seat.human !== true
      && at - stretch.since >= idleWindowMs
      && hasAssignedWorkForSeat(seatName, at)
    ) {
      stretch.emitted = true;
      if (!stretch.nudged) {
        stretch.nudged = true;
        nudgeDue = true;
        pendingNudges.add(seatName);
        input.onNudge?.(seatName, pane);
      }
      events.push(
        recordEvent({
          ts,
          kind: 'seat.idle',
          session,
          record_id: `status:idle:${seatName}:${new Date(stretch.since).toISOString()}`,
          seat: seatName,
          subject: seatName,
          reason: `${seatName} has been idle for ${minutes(at - stretch.since)} minutes`,
        }),
      );
    }

    return { seat: seatName, status, events, nudgeDue };
  }

  function tickSync(atMs = now()): EmittedStatusEvent[] {
    const emitted = seatTicks(atMs);
    teamIdleTick(atMs);
    return emitted;
  }

  /** The per-seat due events alone: what a status waiter's tick between passes may fire. */
  function seatTicks(atMs: number): EmittedStatusEvent[] {
    if (isTeamDown() || !isSessionLive()) {
      states.clear();
      quietSince.clear();
      teamIdleEpisode = null;
      return [];
    }
    if (isTeamPaused()) {
      for (const state of states.values()) delete state.idleStretch;
      teamIdleEpisode = null;
      return [];
    }
    const emitted: EmittedStatusEvent[] = [];
    const ts = new Date(atMs).toISOString();
    for (const [seatName, state] of states.entries()) {
      const seat = team.seats.find((item) => item.name === seatName);
      if (!seat || seat.human === true || seat.stopped === true) continue;
      const isLead = leads.has(seatName);
      // The legacy idle event never contradicts the native presence store: a held seat's stretch
      // is dropped here as it is in `step`, and the canonical `presence.changed` record stands.
      const nativeHeld = input.nativeHeld?.().has(seatName) === true;
      if (nativeHeld) delete state.idleStretch;

      emitted.push(...emitDuePromptEscalations(seatName, state, isLead, atMs, ts));

      if (
        !nativeHeld
        && (state.status === 'idle' || state.status === 'done')
        && state.idleStretch !== undefined
        && !state.idleStretch.emitted
        && !isLead
        && !seat.parked
        && atMs - state.idleStretch.since >= idleWindowMsFor(seatName)
        && hasAssignedWorkForSeat(seatName, atMs)
      ) {
        state.idleStretch.emitted = true;
        if (!state.idleStretch.nudged) {
          state.idleStretch.nudged = true;
          pendingNudges.add(seatName);
          input.onNudge?.(seatName, `${seatName}:p1`);
        }
        emitted.push(
          recordEvent({
            ts,
            kind: 'seat.idle',
            session,
            record_id: `status:idle:${seatName}:${new Date(state.idleStretch.since).toISOString()}`,
            seat: seatName,
            subject: seatName,
            reason: `${seatName} has been idle for ${minutes(atMs - state.idleStretch.since)} minutes`,
          }),
        );
      }
    }
    return emitted;
  }

  function needsFreshPromptReading(
    seat: { cli: string },
    seatName: string,
    effectiveStatus: HerdrAgentStatus,
    at: number,
    rawScreen?: string,
  ): boolean {
    if (effectiveStatus !== 'blocked') return false;
    const state = states.get(seatName);
    if (state?.status === 'blocked' && state.promptSpell && state.promptSpell.clearedAt === undefined) {
      return false;
    }
    if (
      state?.promptSpell !== undefined
      && state.promptSpell.clearedAt !== undefined
      && at - state.promptSpell.clearedAt <= graceMs
    ) {
      return false;
    }
    const fromScreen = rawScreen ? classifyPromptKind(seat.cli, rawScreen) : 'unknown';
    return fromScreen === 'unknown';
  }

  async function publishEmitted(events: readonly EmittedStatusEvent[]): Promise<void> {
    if (input.publish === undefined || input.root === undefined) return;
    for (const ev of events) {
      await input.publish(input.root, ev.input).catch(() => {});
    }
  }

  return {
    observeSync(seatName, status, atMs = now(), pane, rawScreen) {
      return applyStatusTransition(seatName, status, atMs, pane, false, rawScreen);
    },

    async observe(seatName, status, atMs = now(), pane, rawScreen) {
      const seat = team.seats.find((item) => item.name === seatName);
      const target = seatTargetOf(seatName, pane);
      let screen: Screen | undefined;
      let prompt: PromptReading | undefined;
      if (seat && target && seat.human !== true && seat.stopped !== true && !herdrUnreliable(seat.cli)) {
        let effective: HerdrAgentStatus = isScreenVerifiedStatusCli(seat.cli)
          ? reconcileStatusWithScreen(seat.cli, status, rawScreen)
          : status;
        if (
          rawScreen === undefined
          && isScreenVerifiedStatusCli(seat.cli)
          && effective !== 'blocked'
          && shouldReadScreenForStatus(seat, effective, true)
        ) {
          screen = source.readUnreliableScreenAsync
            ? await source.readUnreliableScreenAsync(target)
            : source.readUnreliableScreen?.(target);
          if (
            screen !== undefined
            && (
              screen.kind === 'permission'
              || screen.kind === 'trust'
              || screen.kind === 'question'
              || screen.kind === 'exit question'
              || screen.kind === 'plan approval'
              || screen.kind === 'confirmation'
              || screen.kind === 'login'
              || screen.kind === 'vendor notice'
              || screen.kind === 'rate limit'
            )
          ) {
            effective = 'blocked';
          }
        }
        if (needsFreshPromptReading(seat, seatName, effective, atMs, rawScreen) && source.promptReadingAsync) {
          prompt = await source.promptReadingAsync(target);
        }
      }
      const step = applyStatusTransition(seatName, status, atMs, pane, false, rawScreen, { screen, prompt });
      await publishEmitted(step.events);
      return step;
    },

    tickSync,

    async tick(atMs = now()) {
      const events = tickSync(atMs);
      await publishEmitted(events);
      return events;
    },

    async pollUnreliableSeat(seatName, rawScreen, atMs = now(), pane) {
      const target = seatTargetOf(seatName, pane);
      if (!target) {
        return { seat: seatName, status: 'unknown', events: [], nudgeDue: false, skipped: 'missing' };
      }
      if (target.human === true) {
        return { seat: seatName, status: 'unknown', events: [], nudgeDue: false, skipped: 'human' };
      }
      if (target.stopped === true) {
        return { seat: seatName, status: 'unknown', events: [], nudgeDue: false, skipped: 'stopped' };
      }
      const screen = rawScreen !== undefined
        ? readScreen(target.cli, rawScreen)
        : source.readUnreliableScreenAsync
          ? await source.readUnreliableScreenAsync(target)
          : source.readUnreliableScreen
            ? source.readUnreliableScreen(target)
            : { kind: 'unknown' as const };
      const word = screenWord(screen);
      const seat = team.seats.find((item) => item.name === seatName);
      const prompt =
        seat && needsFreshPromptReading(seat, seatName, word, atMs, rawScreen) && source.promptReadingAsync
          ? await source.promptReadingAsync(target)
          : undefined;
      const step = applyStatusTransition(seatName, word, atMs, target.pane, true, rawScreen, { screen, prompt });
      await publishEmitted(step.events);
      return step;
    },

    async waitSeatOnce(seatName, timeoutMs = 30_000, pane, signal) {
      const target = seatTargetOf(seatName, pane);
      if (!target) {
        return {
          seat: seatName,
          outcome: 'skipped',
          rearmed: false,
          skipped: 'missing',
          events: [],
          nudgeDue: false,
        };
      }
      if (target.human === true) {
        return {
          seat: seatName,
          outcome: 'skipped',
          rearmed: false,
          skipped: 'human',
          events: [],
          nudgeDue: false,
        };
      }
      if (target.stopped === true) {
        return {
          seat: seatName,
          outcome: 'skipped',
          rearmed: false,
          skipped: 'stopped',
          events: [],
          nudgeDue: false,
        };
      }
      if (herdrUnreliable(target.cli)) {
        return {
          seat: seatName,
          outcome: 'skipped',
          rearmed: false,
          skipped: 'unreliable',
          events: [],
          nudgeDue: false,
        };
      }

      const seatState = states.get(seatName);
      const current = seatState?.status;
      const currentRaw = seatState?.rawStatus ?? current;
      const waitTarget: StatusTarget =
        currentRaw !== undefined && currentRaw !== 'unknown' ? { not: currentRaw } : { not: 'unknown' };

      let waited: StatusWaitResult;
      try {
        waited = await source.waitStatus(target, waitTarget, timeoutMs, signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        input.onLog?.(seatName, `herdr agent wait failed: ${message}`);
        return {
          seat: seatName,
          outcome: 'error',
          rearmed: false,
          error: message,
          events: [],
          nudgeDue: false,
        };
      }

      if (waited.outcome === 'changed') {
        const step = await this.observe(seatName, waited.status, waited.at, target.pane);
        return {
          seat: seatName,
          outcome: 'changed',
          status: step.status,
          rearmed: true,
          events: step.events,
          nudgeDue: step.nudgeDue,
        };
      }

      if (waited.outcome === 'timeout') {
        const tickAt = waited.at > 0 ? waited.at : now();
        // The seats' own due events only: the team-idle judgement waits for the next pass's
        // tick, which reads that pass's screens (`teamIdleTick`).
        const dueEvents = seatTicks(tickAt);
        await publishEmitted(dueEvents);
        const seatEvents = dueEvents.filter((ev) => ev.input.seat === seatName);
        return {
          seat: seatName,
          outcome: 'timeout',
          ...(current !== undefined ? { status: current } : {}),
          rearmed: true,
          events: seatEvents,
          nudgeDue: seatEvents.some((ev) => ev.input.kind === 'seat.idle') && !leads.has(seatName),
        };
      }

      input.onLog?.(seatName, `herdr agent wait error: ${waited.error}`);
      return {
        seat: seatName,
        outcome: 'error',
        rearmed: false,
        error: waited.error,
        events: [],
        nudgeDue: false,
      };
    },

    startWaiters(panesBySeat, options = {}) {
      const controller = new AbortController();
      const timeoutMs = options.timeoutMs ?? 30_000;
      const maxIterations = options.maxIterations ?? Number.POSITIVE_INFINITY;
      const errorBackoffMs = options.errorBackoffMs ?? 1_000;

      const sleepOrAbort = (ms: number): Promise<void> =>
        new Promise<void>((resolve) => {
          if (controller.signal.aborted || ms <= 0) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, ms);
          controller.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });

      const loops: Promise<void>[] = [];
      for (const seat of team.seats) {
        const pane = panesBySeat[seat.name];
        if (!pane || !isStatusWaiterSeat(seat)) continue;
        loops.push(
          (async () => {
            let iterations = 0;
            while (!controller.signal.aborted && iterations < maxIterations) {
              iterations += 1;
              const prevStatus = states.get(seat.name)?.status;
              const beforeMs = now();
              const step = await this.waitSeatOnce(seat.name, timeoutMs, pane, controller.signal);
              if (controller.signal.aborted || step.outcome === 'skipped') break;
              if (step.outcome === 'error') {
                if (errorBackoffMs <= 0) break;
                await sleepOrAbort(errorBackoffMs);
                continue;
              }
              if (
                (step.outcome === 'timeout' || step.status === prevStatus)
                && iterations < maxIterations
                && now() <= beforeMs
              ) {
                // Synchronous stub in tests that returned timeout or unchanged status without advancing
                // the clock: yield on an abortable timer so the background loop does not spin.
                await sleepOrAbort(Math.min(timeoutMs, 50));
              }
            }
          })(),
        );
      }

      return {
        stop() {
          controller.abort();
        },
        done: Promise.all(loops).then(() => {}),
      };
    },

    drainNudges() {
      const nudged = [...pendingNudges];
      pendingNudges.clear();
      return nudged;
    },

    statusOf(seatName) {
      return states.get(seatName)?.status;
    },

    observeBlockingReport(seatName, reason, excerpt, atMs = now()) {
      if (syncTeamLifecycle(atMs) !== 'up') return;
      stateStream?.observeSeat(seatName, { state: 'blocked', reason, ...(excerpt ? { excerpt } : {}) }, atMs);
    },

    refresh(next) {
      team = next;
      leads = leadSeatsOf(team);
      const names = new Set(team.seats.map((seat) => seat.name));
      for (const name of [...states.keys()]) if (!names.has(name)) states.delete(name);
      for (const name of [...pendingNudges]) if (!names.has(name)) pendingNudges.delete(name);
      for (const name of [...quietSince.keys()]) if (!names.has(name)) quietSince.delete(name);
    },
  };
}
