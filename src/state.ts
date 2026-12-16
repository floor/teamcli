import { currentRunMemo } from './run-memo.ts';
import { hostedCommit } from './host/request-scope.ts';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, readFileSync, statSync } from 'node:fs';
import { linkSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from './host/guarded-fs.ts';
import { isAbsolute, join, resolve } from 'node:path';
import type { StoredReading, StoredSpend } from './budgets/readings.ts';
import { BRIEF_ID_PATTERN, isBriefEpoch, isBriefId, isBriefIncarnation } from './launch/brief-id.ts';
import { handoverPath } from './handover/paths.ts';
import { folderProblem, heldAt } from './held.ts';
import { validLockName } from './lock/name.ts';
import type { CliWatcher } from './launch/cli-hook.ts';
import type { LaunchedIdentity } from './launch/identity.ts';
import { cleanClassification, type Classification } from './launch/progress.ts';
import { cleanIdleClaims, type IdleClaimEntry } from './watch/claim-record.ts';
import type { DialogKind } from './watch/dialog.ts';
import { isWatchEpoch } from './watch/epoch.ts';
import { isPresenceBinding } from './daemon/presence/contract.ts';
import type { CodexEndpointRecord } from './daemon/presence/endpoint-record.ts';
import type { WebhookOutcome } from './bus/webhook.ts';

// What a team keeps: the live session's seats, worktrees and watch, and the project's last
// readings, which outlive every session (§ 4.4). It lives beside the team file and is written by
// team alone: every write holds the lock and goes through a temporary file.

export const SEAT_ID_PATTERN = /^seat_[0-9a-f]{12}$/;

export { BRIEF_ID_PATTERN };

export function isSeatId(value: unknown): value is string {
  return typeof value === 'string' && SEAT_ID_PATTERN.test(value);
}

export function mintSeatId(): string {
  return `seat_${randomBytes(6).toString('hex')}`;
}

export type RetainedSeat = {
  id: string;
  last_active?: string;
  /** The conversation the seat ran when `team down` stopped it: the state's half of the resume
   *  binding (`recordedSeatSession`), so the next `up` resumes the registry's recorded session
   *  rather than minting a fresh one. */
  agent_session?: string;
};

/**
 * One seat's general-brief claim. `id` and `at` were the whole record before claims existed; a
 * claim written by an older build keeps them and carries none of the fields below, so it is
 * readable but stale — no reader serves it and the check names the seat until a delivery writes
 * a current claim. The claim is written before the drop and finalized (`stage: 'ready'`) once
 * the drop verifies, so a launch that dies between the two leaves a claim the next launch can
 * repair rather than a silent gap. `superseded` keeps the newest 50 earlier ids, bounded so the
 * state file cannot grow with a recovery loop.
 */
export type BriefRecord = {
  id: string;
  at: string;
  /** Delivery lifetime: kept across a reword, minted again for a new seat or a recovery. */
  incarnation?: string;
  /** The runtime epoch a running reader was started with; a receipt counts only while it matches. */
  epoch?: string;
  /** The delivered body's sha256, as the claim records it. */
  sha256?: string;
  /** Delivery attempt: 0 on the first, one more for each recovery from a held name. */
  attempt?: number;
  /** `claimed` while the drop is being written; `ready` once it was read back and verified. */
  stage?: 'claimed' | 'ready';
  /** The seat handle the launch wrote the drop for, when the registry had one. */
  seat_handle?: string;
  /** The pane the delivery's launch was recording, when it named one. */
  pane?: string;
  /** The pane's root process id at delivery, so a replaced pane can be told from the same one. */
  pane_root_pid?: number;
  /** Earlier ids this claim replaced, oldest first, newest 50 kept. */
  superseded?: readonly string[];
  /** The launch gave the seat this brief in its standing instructions, so it is not waiting mail
   *  and no wake is owed for it. A new delivery writes a claim without this mark. */
  carried?: true;
};

export type SeatState = {
  /** Non-authoritative last inbox start attempt, including pre-bind refusal or crash evidence.
   * Never a listener, placement, launch, health or delivery proof. */
  inbox_startup?: import('./mcp/startup.ts').InboxStartup;
  /** One CLI incarnation's durable end evidence and delivery ledger. */
  exit?: import('./launch/exit-record.ts').SeatExit;
  exit_watch?: { episode: string; before_cli?: string; cli_install?: import('./launch/cli-version.ts').CliInstall | null };
  exit_intent?: string;
  /** Write-before-key receipt: an uncertain permission answer is observed, never sent twice. */
  permissionAnswer?: { id: string; pane: string; option: string; at: string; confirmed?: true };
  /** Stable seat handle (`seat_<12 lowercase hex>`), minted when the seat is first recorded. */
  id?: string;
  stage: 'launched' | 'named' | 'ready';
  /** The CLI the seat was launched with: `down` stops it under it when the file renamed it. */
  cli?: string;
  /**
   * How the seat's CLI learns a drop is waiting: the turn-start hook the launch installed, the
   * MCP inbox its profile registers, or nothing. Written by the launch; absent on a seat
   * launched before it was recorded.
   */
  watcher?: CliWatcher;
  /** ISO 8601 timestamp when the seat last reached ready or was seen working. */
  last_active?: string;
  /** When the watch first saw this seat's box holding unsent text, while that reading stands.
   *  Cleared the moment the box is anything else. Status reads it against `unsent_after`. */
  unsent_since?: string;
  pane?: string;
  /** The herdr workspace, so a later command can close it without listing agents. */
  workspace?: string;
  /** Private ownership marker for a replacement pane still reaching readiness. */
  launch_attempt?: { token: string; file: string; prior?: { pane: string; file: string } };
  /** TalkyAI 0.0.2 carrier registration (address, epoch, mode-0600 token file path); absent when gated off. */
  talky?: { address: string; epoch: number; tokenFile: string };
  /**
   * The folder the seat's launch line was run in, when the state records it. A resumed seat's
   * pane keeps that folder, so its launch line is checked there, never against the file's.
   * Always an absolute path (`startFolderOf`): an older record that held the declared relative
   * cwd is read against the team root.
   */
  start_cwd?: string;
  cli_version?: string;
  rules?: 'option' | 'message' | 'prepend' | 'undelivered';
  /** Rules this fresh managed launch carried before its ready/conversation proof finished. */
  launch_rules_sha256?: string;
  worked?: boolean;
  /**
   * The process `team` launched for this seat, normally read at its idle prompt. A fresh
   * managed restore records it while readiness is pending, so a failed readback keeps ownership: the pane's
   * shell pid and the foreground pids that are not the shell. A pane that no longer holds them
   * is not the seat (`src/launch/identity.ts`). Absent on a seat launched before this was
   * recorded, and on one herdr could not tell about: both keep today's behaviour.
   */
  launched?: LaunchedIdentity;
  /**
   * The agent session herdr reported for this seat when its idle prompt appeared, beside the
   * process ids. A later pane whose pids differ and whose live session equals this one is the
   * seat (`replacedSeat`). The same id is written to the agent registry's `reach.agent_session`
   * by the register and launch paths. Absent when the launch's reading had none.
   */
  agent_session?: string;
  /** Launch-only metadata carried with this conversation's proven binding. */
  conversation_launch?: import('./sessions/launch-context.ts').ConversationLaunch;
  /**
   * The pane's own shell pid, and that process's start instant in epoch milliseconds, read when
   * the workspace was created. A pane herdr has not named yet is placed by this identity: a
   * caller whose ancestors include that shell — while the live pane's shell still carries that
   * pid and start — is the seat this record names (`src/caller.ts`). The shell outlives the CLI
   * it runs, so a resumed pane with a new CLI pid keeps the anchor. Absent on records written
   * before this build, and on a create whose process herdr could not tell: placement then falls
   * back to `launched.shell`, at the strength of the named-pane rule.
   */
  pane_shell?: number;
  pane_shell_start?: number;
  /**
   * The presence runtime incarnation of the seat's current launch (`prs_<12 lowercase hex>`),
   * minted when that launch installs a presence writer and compared whole by the daemon's
   * presence ingester. Presence events carry it, so a late event from a predecessor process
   * cannot move a successor seat; a mismatch is set aside, never repaired. Internal state, not
   * a credential or a public identity, and never printed. Absent when the launch installs no
   * presence writer, which the ingester treats as no live presence rather than guessing.
   */
  presence_binding?: string;
  /**
   * The app-server endpoint the seat's managed launch started and owns, recorded in the same
   * locked write that re-checks `presence_binding` (`binding` must equal it). `binding` is the
   * presence incarnation the endpoint serves, so a predecessor server can never serve a
   * successor: its path carries the binding. Consumers may use `url` only while the two bindings
   * agree and the URL is an explicit `unix:///…` endpoint; otherwise the endpoint is unknown,
   * never guessed from `~/.codex`. `pid` names the process the launch started, for its own
   * cleanup. Written only by the managed launch, never by the daemon: internal state, never a
   * public identity.
   */
  codex_endpoint?: CodexEndpointRecord;
  codex_turn_relay?: import('./launch/codex-live-effort.ts').CodexTurnRelay;
  codex_turn_attachment?: import('./launch/codex-live-effort.ts').CodexTurnAttachment;
  codex_live_effort?: import('./launch/codex-live-effort.ts').NativeEffortRequest;
  /**
   * Why this seat's managed Codex endpoint was not started at its last launch, with that launch's
   * instant. Written by the launch beside its answer, and cleared by a launch that records one; a
   * seat whose `codex_endpoint` is usable is managed whatever this says, so a reader consults it
   * only where no endpoint is recorded. `team status` and `team check` name it as a note: a
   * fallback is a reading worth acting on, never a launch gate or a repair of its own. Absent on
   * a seat no managed launch has fallen back for, and on every record an older build wrote.
   */
  codex_endpoint_unmanaged?: { why: string; at: string };
  /**
   * Set when a Grok launch's first frames said its sandbox was not applied. The stop is this
   * record: the workspace is closed, nothing is typed, and the team file stays as approved.
   * `team status` and `team check` read it. Cleared when a later launch reaches ready.
   */
  sandbox_unapplied?: { why: string };
  /**
   * The daemon's activity reconciler's fence: the newest applied presence line of the seat's
   * current runtime binding that the canonical state has reconciled. `seq` must equal the current
   * projection's sequence for a consumer to treat the reading as known; while either side is
   * ahead the answer is `unknown`, never idle and never a stale claim. `applied_at` is the
   * writer's instant, never invented from the event. Absent until the first applied line.
   */
  presence_applied?: {
    seat_id: string;
    binding: string;
    seq: number;
    applied_at: string;
  };
  /**
   * The activity reconciler's own resume point in the seat's transition log, persisted separately
   * from `presence_applied`: it advances over every line read — audit lines that never became the
   * projection and predecessor-incarnation lines included — so a skipped line is never re-read
   * forever. Private to the scanner; no reader treats it as presence evidence.
   */
  presence_scan?: {
    binding: string | null;
    seq: number;
    offset: number;
  };
  /**
   * The seat's last webhook delivery, as the bus recorded it. A later delivery replaces it, a
   * delivered one clears the note it would draw. Written only by the bus, for a seat whose row
   * exists; `team check` and `team status` note a seat whose last delivery did not arrive, and
   * nothing reads it to route or gate. Absent on a seat no bus has delivered for and on every
   * record an older build wrote.
   */
  webhook_delivery?: WebhookDeliveryRecord;
  /**
   * What this launch declared, written when the idle prompt appears and left in place when a
   * later ready write merges onto the record. A skip of a seat that is already ready does not
   * set them: the file may have drifted, and the record has to stay the launch. Absent on a
   * seat launched before they were stored.
   */
  model?: string;
  version?: string;
  /** Absent when the launch set no effort word. A later launch that sets none removes it. */
  effort?: string;
  /** The launch command of that idle record. Stored for the registry; reload does not compare it. */
  launch_line?: string;
  /** Whether the command this seat's latest launch ran carried the team's development channel,
   *  written immediately before that command runs: the one fact the seat's inbox server reads to
   *  advertise the channel (a launch that fell back runs without it). Absent on records written
   *  before the field: the server then follows the declaration's opt-in. */
  channel_launch?: boolean;
  // `own_commits` is the home for a temporary seat whose end is `merged:` and that has no worktree.
  // A seat in a worktree keeps that record on the worktree instead.
  temporary?: { like: string; until: string; task?: string; own_commits?: boolean };
  /**
   * Set when a launch left the pane at a dialog. `waiting-owner` is the stored name
   * even when the orchestrator may answer: it is waiting for an authorised human path.
   * `trust-sent-recovery` and `question-sent-recovery` record a key team answer pressed:
   * the first is completed by `team answer <seat> trust`, the second by
   * `team answer <seat> question`, and neither is ever answered twice.
   */
  waiting?: {
    state: 'waiting-owner' | 'trust-sent-recovery' | 'question-sent-recovery';
    classification: Classification;
    manual?: true;
    sentAt?: string;
    version?: string;
    folder?: string;
    /** The dialog a question answer dismissed: the three kinds `team answer <seat> question`
     *  answers, kept so a recovery run can name it. Set beside `question-sent-recovery` only. */
    dialog?: DialogKind;
    /** The send path took the decision line (it delivered it or recorded it for the seat):
     *  written and read back once the line is out, so a retry that finishes the recovery never
     *  sends it a second time. Set beside `question-sent-recovery` only, and never removed by a
     *  readiness-only failure. */
    delivered?: true;
  };
};

/** A seat's waiting record, as the seat shape above stores it. Named for the plan and the
 *  pause, which carry it between the state and the prompt. */
export type WaitingRecord = NonNullable<SeatState['waiting']>;

/**
 * Whether a state seat's record is one the team file still speaks for: a seat the file
 * declares, or a temporary seat — `team add --temporary` never writes one into the file, so
 * its record is the only place it exists. Any other record names a seat the file no longer
 * has, and the commands that resolve who holds a pane read past it: the file is the truth,
 * and only `team check --repair` drops the record.
 */
export function seatOfFile(name: string, seat: SeatState, declared: ReadonlySet<string>): boolean {
  return seat.temporary !== undefined || declared.has(name);
}

/**
 * The declared template seat name (`like`) of a recorded temporary seat in `dir`/`session`,
 * or `null` when `seatName` is not a recorded temporary seat in that session.
 */
export function temporarySeatLike(dir: string, session: string, seatName: string): string | null {
  try {
    const temp = readStateShared(dir).sessions[session]?.seats[seatName]?.temporary;
    return temp !== undefined && typeof temp.like === 'string' && temp.like !== '' ? temp.like : null;
  } catch {
    return null;
  }
}

export type WorktreeState = {
  path: string;
  branch: string;
  own_commits?: boolean;
  seat?: string;
  setup: 'ok' | 'failed';
  /** A worktree created by an add whose seat declaration has not yet been saved. */
  add_copy?: { key: string; head: string; dev: number; ino: number; next: number };
};

export type SwapRecord = { by: string; at: string };

/** The model fields a swap moves a seat between, as the file declares them. */
export type SwapModel = {
  cli: string;
  vendor: string;
  model: string;
  version: string;
  display: string;
};

/**
 * One queued model swap (Policies rule 11): the seat takes no new task while the
 * record stands, waits for the boundary the watch observes, and past `deadline` runs at the next
 * pause between two turns. `from` and `to` are the file's words at queue time; `to` carries the
 * launch line and the optional model fields a recipe brought. `waitFor` is the one line `status`
 * prints under the seat's row. `forced` is the owner's `team swap now`: the log says the deadline
 * did not decide. A record is the project's, not one session's, like the hold and the pause.
 */
export type QueuedSwap = {
  from: SwapModel;
  to: SwapModel & {
    launch: string;
    launcher?: string;
    modelFrom?: 'launcher';
    effort?: string;
    account?: string;
  };
  reason: 'model-rule' | 'config' | 'owner';
  queuedAt: string;
  deadline: string;
  waitFor: string;
  /** The rule value in force when a rule-driven swap was queued. */
  rule?: string;
  /**
   * The handover file the old conversation is asked to write, when the launch will not resume
   * it: named when the swap is queued, so a run retried after a busy turn offers the same path
   * and a file already written is used without asking again.
   */
  handover?: string;
  forced?: { by: string; at: string };
  /**
   * The launch this record asked for did not complete and the seat went back on its old
   * declaration. The record stays, so the model rule does not queue the same swap again, and no
   * pass runs it until `team swap now` clears this mark: a dialog only the owner can answer would
   * otherwise stop the seat again on every pass.
   */
  halted?: { at: string; why: string };
};

/**
 * One checkpoint ask for a seat (context reset R2): the handover path the old conversation is
 * asked to write before `deadline`, named by `team checkpoint` and read by `restart`. The record
 * is the project's, like the hold and the pause; a new ask for the same seat replaces it, and it
 * is offered only inside the terminal-host session that asked. The record names no file's
 * content — the seat writes the handover, and only a file already at the path is ever used.
 */
export type CheckpointRecord = {
  /** Who asked for the checkpoint: the caller `team checkpoint` judged. */
  by: string;
  /** The handover file the seat is asked to write; the swap queue mints the same shape. */
  path: string;
  /** The terminal-host session the ask belongs to; another session's ask is not offered. */
  session: string;
  /** ISO 8601 instant the ask was made. */
  at: string;
  /** ISO 8601 instant after which the seat's write is late. A restart still uses a file that is
   *  there; a missing one past the deadline is the stale-checkpoint case the lead is told of. */
  deadline: string;
};

/**
 * A hold on the team's work: the reason it was placed, who placed it and when, and the instant
 * it lapses (`until` absent: it stands until released). A hold past its `until` reads as no
 * hold at all (`liveHold`), so an expired record needs no writer to clear it.
 */
export type HoldRecord = { reason: string; by: string; at: string; until?: string };

/**
 * A seat's last webhook delivery, as the bus recorded it after the attempt: what it ended as,
 * how many attempts it made, the fixed-words reason the last attempt ended on, and the record it
 * carried. `at` is the instant the delivery ended — the failure time a reader prints. Evidence
 * only: no command routes, gates or repairs from it.
 */
export type WebhookDeliveryRecord = {
  /** The signed record's id, as the arrival named it. */
  record_id: string;
  /** ISO 8601 instant the delivery ended. */
  at: string;
  outcome: WebhookOutcome;
  attempts: number;
  reason: string;
};

/**
 * One seat's place when the team was paused: the stage its record held, the branch and folder of
 * the worktree it was given, and when it was last active. The pause writes a stop point for every
 * seat the file declares that is not a human's, so the lead restarts from what the tool recorded
 * rather than from memory. Human seats are never recorded: a pause does not touch them.
 */
export type PauseStop = {
  seat: string;
  stage?: SeatState['stage'];
  branch?: string;
  path?: string;
  last_active?: string;
};

/**
 * The team's pause: when it was placed, by whom, the reason when one was given, and the stop
 * points it recorded. A pause stands until `team resume` clears it; unlike a hold it names no
 * end, because the resume is the owner's next act, not a clock. A pause is the project's, not one
 * session's.
 */
export type PauseRecord = {
  by: string;
  at: string;
  reason?: string;
  stops: PauseStop[];
};

/**
 * One process a seat started, recorded by `team proc add`: who recorded it, when, the pid to
 * watch, and what it is. Nothing here launches or signals a process — a record is a seat's
 * note that something of its own is running, and a pid is how the note goes out on its own.
 */
export type ProcRecord = {
  /** The seat's herdr name, or `owner` for the owner at a terminal. */
  by: string;
  /** ISO 8601, printed as stored, one shape everywhere. */
  at: string;
  /** The process id to watch. Absent when the caller recorded no pid: the note then stands
   *  until `done` clears it. */
  pid?: number;
  /** One cleaned line: what the process is. */
  note?: string;
};

export type SessionState = {
  /** The old runtime name, written before a cold migration changes the registry. */
  renamed_from?: string;
  started?: { at: string; by: string };
  seats: Record<string, SeatState>;
  /**
   * Seat handles retained across `remove --keep`, `down`, and `up` repair so a declared seat keeps
   * its `id` and `last_active` when relaunched, while `seats` holds only active runtime records.
   */
  retained_seats?: Record<string, RetainedSeat>;
  /** Private Claude folders published by a launch before it submitted a command. */
  prepared_lobby_folders?: Record<string, string>;
  /** TeamCLI's entries in vendor MCP stores outside the checkout. */
  registered_inboxes?: Record<string, { command: string; args: string[] }>;
  /** Folder fingerprints from fresh Claude launches whose unready workspace was closed. */
  closed_lobby_folders?: Record<string, {
    fingerprint: string; shell: number; processes: number[];
    /** A start can be written before ready. Only the same failed attempt is allowed here. */
    attempt?: string;
  }>;
  /**
   * The start folder of a seat whose record a relaunch dropped while its pane may still run,
   * by seat name, exactly as the record held it (a value that is no path is kept as it is). It is
   * held apart from `retained_seats`, so a record with no id keeps it too. The client key's
   * placement check reads it as a seat's own folder until the relaunch writes the seat's record
   * again, which takes it (`keptStartFolder`) and removes it.
   */
  retained_start_cwd?: Record<string, unknown>;
  /**
   * The general seat brief delivered to each seat: the record's id and when it landed, written by
   * the launch that wrote the drop. `team check` reads it to name a seat the brief never reached;
   * only a launch writes it, and only the delivery's own record is trusted to name its time. No
   * `rules` value and no stage: a seat's brief is not its lifecycle.
   */
  briefs?: Record<string, BriefRecord>;
  /**
   * A lead seat (the orchestrator's or the operator's) stopped for a replacement by `team remove
   * <lead> --keep`: who stopped it and when. The file is not edited — a lead is never `stopped:` —
   * so this record is what tells `doctor`, `status` and the next `add` that the gap is a swap in
   * progress and not a crash. `team add <lead>` (or `up`) clears it once the seat runs again.
   */
  swapping?: Record<string, SwapRecord>;
  /** Explicit one-seat stops. Automatic restoration leaves these seats down; a successful explicit start clears its own marker. */
  stopped_seats?: Record<string, { at: string; by: string }>;
  worktrees: Record<string, WorktreeState>;
  /**
   * The watch: the pane and workspace it runs in, the process once a pass has recorded one, and
   * the last heartbeat. `pid` is absent from the moment `up` — or an owner's own run — starts the
   * watch until that pane's first pass records its process; `pane` is absent only on a record an
   * older detached watch left. `started_at` is the instant the recorded process captured when it
   * reached its loop: a pane-less record is stopped only when the live process's start instant
   * matches it, so a record an older build wrote without one is never signalled. `epoch` is the
   * host's authority fence (`watch_` and 32 lowercase hex); its absence marks a pane watch
   * record, and a value this build cannot read is dropped at the read door.
   */
  watch?: { pid?: number; heartbeat: string; pane?: string; workspace?: string; epoch?: string; started_at?: string };
  /** The event bus `team up` started for this session: its pane and workspace, for `team down`. */
  bus?: { pane: string; workspace?: string; started: string };
  /**
   * The team file this session was launched from. A lead in the lobby resolves it from a pane
   * the state records, and from no other path. Absent on a session started before it was written.
   */
  launched_file?: string;
  /**
   * The team file `up` resolved, and who may read it. Written before the watch's pane runs its
   * command, because a flagless watch started in the project folder would miss this file or read
   * another one. The pane the record names, or the process a pass records on `watch.pid`, may
   * read it. Any other non-owner is refused.
   */
  watchdog?: { file: string; pane?: string };
  nudge?: { pending_since: string | null };
  /**
   * The processes this session's seats recorded with `team proc add`, by name. A record with a
   * `pid` is live while that pid is; one without a pid lives until `done`. Readers never tidy
   * the map — a dead record is skipped where it is read and leaves the file at the next write
   * to it (`add`, `done`), because expiry is a reading, never a timer.
   */
  procs?: Record<string, ProcRecord>;
  /**
   * One seat's spend of the watch's single direct-work attempt in one idle episode, keyed by seat
   * (src/watch/claim-record.ts holds the record's rules). The episode's identity is the seat's
   * persisted `last_active`, so the record survives a watch or host restart and a second host
   * reads the same spend. At most one entry per seat; no history. An entry this build cannot read
   * is kept as `{ unreadable: true }` at the read door — a malformed claim holds the episode, it
   * is never dropped to absence.
   */
  idle_claims?: Record<string, IdleClaimEntry>;
};

export type State = {
  format: 1;
  last_valid?: { read_at: string; file: string };
  /**
   * The project's last readings, whatever session saw them: a screen reading keyed by account,
   * window and seat, a check reading by account and window (§ 4.4).
   */
  budgets?: Record<string, StoredReading>;
  /** The project's last spend check readings, keyed by account. */
  spend?: Record<string, StoredSpend>;
  /**
   * The team's own hold: `team hold`'s one record, cleared by `team hold --release` and read as
   * absent once `until` has passed. A hold is the project's, not one session's.
   */
  hold?: HoldRecord;
  /**
   * The team's pause: `team pause`'s one record, cleared by `team resume`. While it stands, the
   * watch types no work nudge, `team next` claims nothing, and `status` and `seats` show it. Like
   * the hold it is the project's, not one session's.
   */
  pause?: PauseRecord;
  /**
   * One record per seat paused on its own with `team pause <seat>`, cleared by
   * `team resume <seat>`. While a seat's record stands, `team next` called by that seat claims
   * nothing and the watch types no work nudge or wake to it; the rest of the team keeps working.
   * The team-wide `pause` and this map are independent: either can stand without the other, and
   * a team resume clears only the team's record. Like the hold and the pause, the map is the
   * project's, not one session's.
   */
  seat_pauses?: Record<string, PauseRecord>;
  /**
   * Unsigned markers of expired policy declarations whose expiry reading has already been logged
   * to `team.log`, so the expiry reading is logged at most once per expired entry while leaving
   * the signed policy file untouched.
   */
  expired_policies?: string[];
  /**
   * The queued model swaps, by seat (Policies rule 11): the project's record, read and written
   * by `team swap` and carried out by the watch. A seat keeps no new task while its entry stands.
   */
  swaps?: Record<string, QueuedSwap>;
  /**
   * The checkpoint asks, by seat (context reset R2): the project's record, written by
   * `team checkpoint` and read by `restart`. Like the queue it outlives `down` and `up`; a seat's
   * new ask replaces its old one, and the record never claims a file — only the seat writes the
   * handover.
   */
  checkpoints?: Record<string, CheckpointRecord>;
  sessions: Record<string, SessionState>;
};

export const STATE_FILE = 'team.state.json';
export const LOCK_FILE = 'team.lock';
export const LOG_FILE = 'team.log';

export function emptySession(): SessionState {
  return { seats: {}, worktrees: {} };
}

/** The worktree a seat was given: the record a launch wrote under the seat's name, else the one
 *  whose `seat` names it. A task keyed by another word is still the seat's when it says so. */
export function worktreeOf(state: Pick<SessionState, 'worktrees'> | undefined, seat: string): WorktreeState | undefined {
  if (state === undefined) return undefined;
  const named = state.worktrees[seat];
  if (named !== undefined) return named;
  return Object.values(state.worktrees).find((worktree) => worktree.seat === seat);
}

/**
 * The state's sessions map, built without a prototype: `sessions[name]` then finds the team's own
 * record or nothing at all, never an object every object inherits. Session names are keys here,
 * and a name like `__proto__` must be an ordinary own key if it is one at all; with a prototype
 * in place, a lookup of a name the team does not hold would find the inherited object, and a
 * write through it (`sessions[name] ??= emptySession()`) would reach the shared prototype. Every
 * map that enters the program is built here — the missing file's empty state and the map a read
 * returns — so every reader and writer works on a map of this shape.
 */
export function sessionMap(entries: Iterable<[string, SessionState]> = []): Record<string, SessionState> {
  const map = Object.create(null) as Record<string, SessionState>;
  for (const [name, record] of entries) map[name] = record;
  return map;
}

/** Whether a value from the state file is the record `team hold` writes: a reason with text, a
 *  name and an instant that parse, and an `until`, when present, that parses too. Anything else
 *  is dropped at the read door, so a hand-edited file can never print what it made up. */
function isHoldRecord(value: unknown): value is HoldRecord {
  if (value === null || typeof value !== 'object') return false;
  const hold = value as Partial<HoldRecord>;
  if (typeof hold.reason !== 'string' || hold.reason === '') return false;
  if (typeof hold.by !== 'string' || typeof hold.at !== 'string') return false;
  if (Number.isNaN(Date.parse(hold.at))) return false;
  if (hold.until !== undefined && (typeof hold.until !== 'string' || Number.isNaN(Date.parse(hold.until)))) return false;
  return true;
}

/** Whether a value from the state file is the record the bus writes for a webhook delivery: the
 *  closed outcome list, a count of attempts, a fixed-words reason, a record id and a parseable
 *  instant. Any other value is not evidence and is dropped at the read door. */
function isWebhookDeliveryRecord(value: unknown): value is WebhookDeliveryRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const one = value as Partial<WebhookDeliveryRecord>;
  const outcomes: readonly string[] = ['delivered', 'failed', 'refused', 'sent-unknown'];
  return typeof one.record_id === 'string' && one.record_id !== ''
    && typeof one.at === 'string' && !Number.isNaN(Date.parse(one.at))
    && typeof one.outcome === 'string' && outcomes.includes(one.outcome)
    && Number.isInteger(one.attempts) && (one.attempts as number) >= 0
    && typeof one.reason === 'string' && one.reason !== '';
}

/** The hold in force at `now`: the stored record, or null when none stands — none stored, or
 *  one past its `until`. The record itself is left where it is; the next hold write replaces
 *  it. Every reader goes through here, so the expiry is one rule in one place. */
export function liveHold(state: State, now: Date): HoldRecord | null {
  const hold = state.hold;
  if (hold === undefined) return null;
  if (hold.until !== undefined && Date.parse(hold.until) <= now.getTime()) return null;
  return hold;
}

/** The hold as its readers print it — `team hold`'s own line, `status`'s note and `doctor`'s
 *  line: `hold until <instant>: <reason>`, or `hold: <reason>` when it names no end. One
 *  shape for every reader, so the three can never drift apart. */
export function holdText(hold: HoldRecord): string {
  return hold.until === undefined ? `hold: ${hold.reason}` : `hold until ${hold.until}: ${hold.reason}`;
}

/** Whether a value from the state file is the record `team pause` writes: who placed it, an
 *  instant that parses, a reason with text when one is there, and stop points whose every field
 *  is the shape the command writes. Anything else is dropped at the read door, so a hand-edited
 *  file can never print what it made up. */
function isPauseRecord(value: unknown): value is PauseRecord {
  if (value === null || typeof value !== 'object') return false;
  const pause = value as Partial<PauseRecord>;
  if (typeof pause.by !== 'string' || pause.by === '') return false;
  if (typeof pause.at !== 'string' || Number.isNaN(Date.parse(pause.at))) return false;
  if (pause.reason !== undefined && (typeof pause.reason !== 'string' || pause.reason === '')) return false;
  if (!Array.isArray(pause.stops)) return false;
  for (const stop of pause.stops) {
    if (stop === null || typeof stop !== 'object') return false;
    const entry = stop as Partial<PauseStop>;
    if (typeof entry.seat !== 'string' || entry.seat === '') return false;
    if (entry.stage !== undefined && entry.stage !== 'launched' && entry.stage !== 'named' && entry.stage !== 'ready') return false;
    if (entry.branch !== undefined && typeof entry.branch !== 'string') return false;
    if (entry.path !== undefined && typeof entry.path !== 'string') return false;
    if (entry.last_active !== undefined && (typeof entry.last_active !== 'string' || Number.isNaN(Date.parse(entry.last_active)))) return false;
  }
  return true;
}

/** The pause as its readers print it: `status`'s note and `seats`' header line, one shape for
 *  both, so the two can never drift apart. */
export function pauseText(pause: PauseRecord): string {
  return `paused since ${pause.at} by ${pause.by}${pause.reason === undefined ? '' : `: ${pause.reason}`}`;
}

/** One stop point as `team pause` and `team resume` print it under the pause's own line: what the
 *  seat's record held, and the worktree it was given when it had one. */
export function stopText(stop: PauseStop): string {
  const at: string[] = [];
  if (stop.stage !== undefined) at.push(stop.stage);
  if (stop.branch !== undefined) at.push(`branch ${stop.branch}`);
  if (stop.path !== undefined) at.push(stop.path);
  if (stop.last_active !== undefined) at.push(`last active ${stop.last_active}`);
  return `stop ${stop.seat}: ${at.length > 0 ? at.join(', ') : 'no record'}`;
}

const BRIEF_SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * One brief claim as the state may hold it, or null when the entry does not hold an id and a
 * time at all. A field that is not the shape this build writes is dropped, not the whole claim:
 * an entry an older build wrote (`{id, at}` alone) stays readable as a stale claim, never served
 * and never deleted, so an upgrade cannot silently erase which seats received the old brief.
 */
function cleanedBrief(brief: unknown): BriefRecord | null {
  if (!brief || typeof brief !== 'object') return null;
  const raw = brief as Record<string, unknown>;
  if (!isBriefId(raw.id) || typeof raw.at !== 'string' || Number.isNaN(Date.parse(raw.at))) return null;
  const claim: BriefRecord = { id: raw.id, at: raw.at };
  if (isBriefIncarnation(raw.incarnation)) claim.incarnation = raw.incarnation;
  if (isBriefEpoch(raw.epoch)) claim.epoch = raw.epoch;
  if (typeof raw.sha256 === 'string' && BRIEF_SHA256_PATTERN.test(raw.sha256)) claim.sha256 = raw.sha256;
  if (typeof raw.attempt === 'number' && Number.isInteger(raw.attempt) && raw.attempt >= 0) claim.attempt = raw.attempt;
  if (raw.stage === 'claimed' || raw.stage === 'ready') claim.stage = raw.stage;
  if (isSeatId(raw.seat_handle)) claim.seat_handle = raw.seat_handle;
  if (typeof raw.pane === 'string' && raw.pane !== '') claim.pane = raw.pane;
  if (typeof raw.pane_root_pid === 'number' && Number.isInteger(raw.pane_root_pid) && raw.pane_root_pid > 0) {
    claim.pane_root_pid = raw.pane_root_pid;
  }
  if (Array.isArray(raw.superseded)) {
    const ids: string[] = [];
    for (const id of raw.superseded) if (isBriefId(id) && !ids.includes(id)) ids.push(id);
    if (ids.length > 0) claim.superseded = ids.slice(-50);
  }
  if (raw.carried === true) claim.carried = true;
  return claim;
}

/** Whether a value from the state file is a swap's model word: the five fields the file declares
 *  and a recipe carries, each with text. */
function isSwapModel(value: unknown): value is SwapModel {
  if (value === null || typeof value !== 'object') return false;
  const model = value as Partial<SwapModel>;
  return ['cli', 'vendor', 'model', 'version', 'display'].every(
    (key) => typeof (model as Record<string, unknown>)[key] === 'string' && (model as Record<string, string>)[key] !== '',
  );
}

/** Whether a value from the state file is the record `team swap queue` writes. Anything else is
 *  dropped at the read door, so a hand-edited file can never print or run what it made up. */
function isQueuedSwap(value: unknown): value is QueuedSwap {
  if (value === null || typeof value !== 'object') return false;
  const swap = value as Partial<QueuedSwap>;
  if (!isSwapModel(swap.from) || !isSwapModel(swap.to)) return false;
  const to = swap.to as Partial<QueuedSwap['to']>;
  if (typeof to.launch !== 'string' || to.launch === '') return false;
  if (to.launcher !== undefined && (typeof to.launcher !== 'string' || to.launcher === '')) return false;
  if (to.modelFrom !== undefined && to.modelFrom !== 'launcher') return false;
  if (to.effort !== undefined && typeof to.effort !== 'string') return false;
  if (to.account !== undefined && typeof to.account !== 'string') return false;
  if (swap.reason !== 'model-rule' && swap.reason !== 'config' && swap.reason !== 'owner') return false;
  if (typeof swap.queuedAt !== 'string' || Number.isNaN(Date.parse(swap.queuedAt))) return false;
  if (typeof swap.deadline !== 'string' || Number.isNaN(Date.parse(swap.deadline))) return false;
  if (typeof swap.waitFor !== 'string' || swap.waitFor === '') return false;
  if (swap.rule !== undefined && typeof swap.rule !== 'string') return false;
  if (swap.handover !== undefined && (typeof swap.handover !== 'string' || swap.handover === '')) return false;
  if (swap.forced !== undefined) {
    if (!swap.forced || typeof swap.forced.by !== 'string' || swap.forced.by === '') return false;
    if (typeof swap.forced.at !== 'string' || Number.isNaN(Date.parse(swap.forced.at))) return false;
  }
  if (swap.halted !== undefined) {
    if (!swap.halted || typeof swap.halted.why !== 'string' || swap.halted.why === '') return false;
    if (typeof swap.halted.at !== 'string' || Number.isNaN(Date.parse(swap.halted.at))) return false;
  }
  return true;
}

/** Whether a value from the state file is the record `team checkpoint` writes: a caller, the
 *  handover path an ask mints for this seat at its own instant, a terminal-host session, and
 *  instants that parse. Anything else is dropped at the read door, so a hand-edited file can
 *  never offer a path it made up. */
function isCheckpointRecord(value: unknown, dir: string, seat: string): value is CheckpointRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<CheckpointRecord>;
  if (typeof record.by !== 'string' || record.by === '') return false;
  if (typeof record.path !== 'string' || record.path === '') return false;
  if (typeof record.session !== 'string' || record.session === '') return false;
  if (typeof record.at !== 'string' || Number.isNaN(Date.parse(record.at))) return false;
  if (typeof record.deadline !== 'string' || Number.isNaN(Date.parse(record.deadline))) return false;
  // The path is not free text: the ask mints it from the seat and the instant, so a made-up path
  // — another folder, another seat's name — does not pass the door however well-formed it is.
  return record.path === handoverPath(dir, seat, new Date(record.at));
}

// The state in `dir` (the folder of the team file). A missing file is an empty state; a file
// that can't be read as a state is an error, never silently replaced.
/** Calls to `readState` since the last reset. A scene wraps one daemon request with it. */
let readStateCalls = 0;

export function readStateCallCount(): number {
  return readStateCalls;
}

export function resetReadStateCallCount(): void {
  readStateCalls = 0;
}

/** The last state each file held, by the file's identity: see `readStateShared`. `text` is the
 *  file as it was read for `state`, or null when the file moved during that read. */
const sharedStates = new Map<string, { key: string; racy: boolean; text: string | null; state: Readonly<State> }>();

/** How close to its last change a file is still "racy": its times may not move on the next write.
 *  Linux stamps a file with the kernel's coarse clock (one tick, up to 10 ms), so two same-size
 *  writes inside one tick, the second into a freed inode the rename reuses, keep one key. The
 *  margin, ten ticks, follows git's racy-clean rule: such a file is compared by its text. */
const RACY_NS = 100_000_000n;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** The file's bytes and identity from one open: the key is the opened file's own stat, so the
 *  text, the key and the parse below all describe the same file, whatever a rename does to the
 *  path in between. Absent: null. */
function readKeyed(path: string): { key: string; changedNs: bigint; text: string } | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    return {
      key: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      changedNs: stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs,
      text: readFileSync(fd, 'utf8'),
    };
  } finally {
    closeSync(fd);
  }
}

/** The state for a caller that only reads it, such as the presence pass polling every seat: one
 *  frozen object, parsed again only when the file changes. The key is the opened file's device,
 *  inode, size and times; a file changed within the racy margin of its read is also compared by its text,
 *  so a write the times cannot show is still seen. The text compared, the key and the state parsed
 *  come from one open of the file, so a cached state is never another version's. A caller that
 *  edits the state uses `readState` or `updateState`. */
export function readStateShared(dir: string): Readonly<State> {
  const path = join(dir, STATE_FILE);
  const hit = sharedStates.get(path);
  // A settled entry is served on the path's stat alone: its key, text and state were taken from
  // one open file, so an equal key names those very bytes.
  if (hit !== undefined && !hit.racy) {
    try {
      const stat = statSync(path, { bigint: true });
      if (hit.key === `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`) return hit.state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (hit.key === 'absent') return hit.state;
    }
  }
  const read = readKeyed(path);
  const key = read === null ? 'absent' : read.key;
  const racy = read !== null && BigInt(Date.now()) * 1_000_000n - read.changedNs < RACY_NS;
  if (hit?.key === key && (!hit.racy || (read !== null && hit.text === read.text))) {
    if (hit.racy) sharedStates.set(path, { key, racy, text: hit.text, state: hit.state });
    return hit.state;
  }
  if (read === null) {
    // The empty state of the absence this read observed: a second look at the path could find a
    // file created since and keep its state under the absent key.
    const state = deepFreeze<State>({ format: 1, sessions: sessionMap() });
    sharedStates.set(path, { key, racy, text: null, state });
    return state;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text) as unknown;
  } catch {
    // A truncated prefix from a writer that is not the atomic one: the ordinary read, with its
    // retry, and nothing is kept to compare.
    const state = deepFreeze(readState(dir));
    sharedStates.set(path, { key: 'unkeyed', racy: true, text: null, state });
    return state;
  }
  readStateCalls += 1;
  const state = deepFreeze(stateOf(path, dir, parsed));
  sharedStates.set(path, { key, racy, text: read.text, state });
  return state;
}

export function readState(dir: string): State {
  readStateCalls += 1;
  const path = join(dir, STATE_FILE);
  if (!existsSync(path)) return { format: 1, sessions: sessionMap() };
  let parsed: unknown;
  try {
    // A file replaced under this reader (a writer that is not the atomic one) can parse as a
    // truncated prefix on the first read: the retry reads the settled file once more.
    parsed = readParsed(path, (text) => JSON.parse(text) as unknown);
  } catch {
    throw new Error(`${path} is not valid JSON; move it aside and run the command again`);
  }
  return stateOf(path, dir, parsed);
}

/** The state a parsed file holds, cleaned at the read door; a value that is no state throws. */
function stateOf(path: string, dir: string, parsed: unknown): State {
  const state = parsed as Partial<State> | null;
  if (!state || typeof state !== 'object' || state.format !== 1 || typeof state.sessions !== 'object' || !state.sessions) {
    throw new Error(`${path} is not a team state of format 1; move it aside and run the command again`);
  }
  // The map is rebuilt without a prototype before any reader sees it (`sessionMap`): a file's
  // sessions object is plain, so a lookup by a name the team does not hold would find what every
  // object inherits. A record the file does hold under such a name stays an ordinary own key.
  state.sessions = sessionMap(Object.entries(state.sessions));
  // The hold, cleaned at the same door: a record that is not the one `team hold` writes is
  // dropped here, so the reason, the name and the instants later readers print are the ones
  // the command wrote, never a hand-edited file's.
  if (state.hold !== undefined && !isHoldRecord(state.hold)) delete state.hold;
  // The pause, cleaned at the same door and for the same reason: the line every reader prints
  // is the record this command wrote, never a hand-edited file's.
  if (state.pause !== undefined && !isPauseRecord(state.pause)) delete state.pause;
  // The per-seat pauses are cleaned at the same door: a key that is not a name by the lock's
  // rule, a value that is not the record the command writes, or a record whose stop points do
  // not name its own seat is dropped. Only `team pause <seat>` writes a key, so a key that
  // survives this door is a seat name a reader prints.
  if (state.seat_pauses && typeof state.seat_pauses === 'object') {
    for (const [seat, record] of Object.entries(state.seat_pauses)) {
      if (!validLockName(seat) || !isPauseRecord(record)
        || !record.stops.some((stop) => stop.seat === seat)) delete state.seat_pauses[seat];
    }
    if (Object.keys(state.seat_pauses).length === 0) delete state.seat_pauses;
  } else if (state.seat_pauses !== undefined) {
    delete state.seat_pauses;
  }
  if (Array.isArray(state.expired_policies)) {
    state.expired_policies = state.expired_policies.filter((item): item is string => typeof item === 'string');
  } else if (state.expired_policies !== undefined) {
    delete state.expired_policies;
  }
  // The queue enters from the file like the hold and the pause, and is cleaned at the same door:
  // a key that is not a name by the lock's rule is dropped, and so is a record that is not the
  // one `team swap queue` writes. Only that command writes a key, and it refuses anything but
  // `validLockName`, so a key that survives this door is a seat name a reader prints.
  if (state.swaps && typeof state.swaps === 'object') {
    for (const [seat, swap] of Object.entries(state.swaps)) {
      if (!validLockName(seat) || !isQueuedSwap(swap)) delete state.swaps[seat];
    }
  } else if (state.swaps !== undefined) {
    delete state.swaps;
  }
  // The checkpoint asks pass the same door: a key that is not a name by the lock's rule is
  // dropped, and so is a record that is not the one `team checkpoint` writes. Only that command
  // writes a key, so a key that survives is a seat name a reader prints.
  if (state.checkpoints && typeof state.checkpoints === 'object') {
    for (const [seat, record] of Object.entries(state.checkpoints)) {
      if (!validLockName(seat) || !isCheckpointRecord(record, dir, seat)) delete state.checkpoints[seat];
    }
  } else if (state.checkpoints !== undefined) {
    delete state.checkpoints;
  }
  for (const session of Object.values(state.sessions)) {
    session.seats ??= {};
    session.worktrees ??= {};
    // The watch record enters from the file like every other value: a record whose heartbeat is
    // not text is not a watch, and an epoch this build does not write is dropped rather than
    // trusted as a fence. A pane watch record without an epoch stays one.
    if (session.watch !== undefined) {
      if (typeof session.watch !== 'object' || session.watch === null || Array.isArray(session.watch)
        || typeof session.watch.heartbeat !== 'string') {
        delete session.watch;
      } else {
        if (session.watch.epoch !== undefined && !isWatchEpoch(session.watch.epoch)) {
          delete session.watch.epoch;
        }
        // A start instant this build cannot read is no proof: the record stays a watch record,
        // and a pane-less pid it names is left alone rather than signalled on trust.
        if (session.watch.started_at !== undefined && typeof session.watch.started_at !== 'string') {
          delete session.watch.started_at;
        }
      }
    }
    // A stored classification is validated here, at the one door a value from outside the program
    // enters through: one of the closed list, or `unknown` for anything else. Every later reader —
    // the log line a waiting seat writes, the status row and its `difference:` line, the prompt a
    // resumed wait draws — takes the reading from here, so a hand-edited or corrupted record can
    // never print whatever it holds.
    const seenIds = new Set<string>();
    for (const seat of Object.values(session.seats)) {
      if (seat.id !== undefined && (!isSeatId(seat.id) || seenIds.has(seat.id))) delete seat.id;
      else if (seat.id !== undefined) seenIds.add(seat.id);
      if (seat.model !== undefined && typeof seat.model !== 'string') delete seat.model;
      if (seat.version !== undefined && typeof seat.version !== 'string') delete seat.version;
      if (seat.effort !== undefined && typeof seat.effort !== 'string') delete seat.effort;
      if (seat.launch_line !== undefined && typeof seat.launch_line !== 'string') delete seat.launch_line;
      if (seat.channel_launch !== undefined && typeof seat.channel_launch !== 'boolean') delete seat.channel_launch;
      if (seat.last_active !== undefined && typeof seat.last_active !== 'string') delete seat.last_active;
      // The presence fence and cursor enter from the file like every other value. The fence is
      // consumer evidence, so a malformed one is dropped whole — the consumer's answer is then
      // `unknown`, never a guess — and a malformed cursor only makes the scanner start over.
      if (seat.presence_applied !== undefined) {
        const fence = seat.presence_applied;
        if (fence === null || typeof fence !== 'object'
          || !isSeatId(fence.seat_id) || !isPresenceBinding(fence.binding)
          || !Number.isInteger(fence.seq) || fence.seq < 1
          || typeof fence.applied_at !== 'string' || Number.isNaN(Date.parse(fence.applied_at))) {
          delete seat.presence_applied;
        }
      }
      if (seat.presence_scan !== undefined) {
        const scan = seat.presence_scan;
        if (scan === null || typeof scan !== 'object'
          || !(scan.binding === null || isPresenceBinding(scan.binding))
          || !Number.isInteger(scan.seq) || scan.seq < 0
          || !Number.isInteger(scan.offset) || scan.offset < 0) {
          delete seat.presence_scan;
        }
      }
      // A session id is the measured string herdr reported, never an object handed to this build
      // by a hand-edited file: anything else is not an id and is dropped the way a malformed
      // model or launch line is.
      if (seat.agent_session !== undefined && (typeof seat.agent_session !== 'string' || seat.agent_session === '')) {
        delete seat.agent_session;
      }
      if (seat.conversation_launch !== undefined) {
        const context = seat.conversation_launch;
        if (context === null || typeof context !== 'object' || context.id !== seat.agent_session
          || typeof context.provider !== 'string'
          || !['api-key', 'subscription', 'unknown'].includes(context.auth_kind)) delete seat.conversation_launch;
      }
      // A pane shell and its start enter from the file like every other value: each must be a
      // positive integer, and a start with no shell to belong to goes with it. A shell with no
      // start is kept — placement refuses it, which is the fail-closed reading — because the
      // two are written together and only a create that could not read the start leaves it out.
      if (seat.pane_shell !== undefined
        && !(typeof seat.pane_shell === 'number' && Number.isInteger(seat.pane_shell) && seat.pane_shell > 0)) {
        delete seat.pane_shell;
      }
      if (seat.pane_shell_start !== undefined
        && !(typeof seat.pane_shell_start === 'number' && Number.isInteger(seat.pane_shell_start) && seat.pane_shell_start > 0)) {
        delete seat.pane_shell_start;
      }
      if (seat.pane_shell === undefined) delete seat.pane_shell_start;
      // A webhook delivery record enters from the file like every other value: one the bus wrote
      // has the closed outcome, a count, a reason and a parseable instant, and anything else is
      // dropped whole rather than printed as a failure the bus never reported.
      if (seat.webhook_delivery !== undefined && !isWebhookDeliveryRecord(seat.webhook_delivery)) {
        delete seat.webhook_delivery;
      }
      if (seat.waiting && typeof seat.waiting === 'object') {
        seat.waiting.classification = cleanClassification(seat.waiting.classification);
      }
    }
    // A brief claim enters from the file like every other value, and is cleaned here: the id is
    // the record id the drop leg writes, the time must parse, and every field this build does not
    // know the shape of is dropped rather than trusted. A seat name is a key, never a path, so any
    // non-empty one stands; only a launch writes the map. An entry with no id or no parseable time
    // is not a claim at all and is dropped; an old `{id, at}` entry is kept as a stale claim.
    if (session.briefs && typeof session.briefs === 'object') {
      for (const [seat, brief] of Object.entries(session.briefs)) {
        const claim = seat === '' ? null : cleanedBrief(brief);
        if (claim === null) delete session.briefs[seat];
        else session.briefs[seat] = claim;
      }
    } else if (session.briefs !== undefined) {
      delete session.briefs;
    }
    if (session.retained_seats && typeof session.retained_seats === 'object') {
      for (const [name, retained] of Object.entries(session.retained_seats)) {
        if (!retained || typeof retained !== 'object' || !isSeatId(retained.id) || seenIds.has(retained.id)) {
          delete session.retained_seats[name];
          continue;
        }
        seenIds.add(retained.id);
        if (retained.last_active !== undefined && typeof retained.last_active !== 'string') {
          delete retained.last_active;
        }
        if (retained.agent_session !== undefined && (typeof retained.agent_session !== 'string' || retained.agent_session === '')) {
          delete retained.agent_session;
        }
      }
    } else if (session.retained_seats !== undefined) {
      delete session.retained_seats;
    }
    if (session.stopped_seats && typeof session.stopped_seats === 'object') {
      for (const [name, stop] of Object.entries(session.stopped_seats)) {
        if (!stop || typeof stop !== 'object' || typeof stop.by !== 'string' || typeof stop.at !== 'string') delete session.stopped_seats[name];
      }
    } else if (session.stopped_seats !== undefined) delete session.stopped_seats;
    if (session.swapping && typeof session.swapping === 'object') {
      for (const [name, swap] of Object.entries(session.swapping)) {
        if (!swap || typeof swap !== 'object' || typeof swap.by !== 'string' || typeof swap.at !== 'string') {
          delete session.swapping[name];
        }
      }
    } else if (session.swapping !== undefined) {
      delete session.swapping;
    }
    // A proc record enters from the file like every other value, and is cleaned here at the same
    // door: a key that is not a name by the lock's rule is dropped, and so is a record that does
    // not name who recorded it and when; a pid or note of the wrong shape goes with it. Only
    // `add` writes a key, and it refuses anything but `validLockName` — a key that survives this
    // door is a name that was printed by a reader, never a path.
    if (session.procs && typeof session.procs === 'object') {
      for (const [name, proc] of Object.entries(session.procs)) {
        if (
          !validLockName(name) ||
          !proc ||
          typeof proc !== 'object' ||
          typeof proc.by !== 'string' ||
          proc.by === '' ||
          typeof proc.at !== 'string'
        ) {
          delete session.procs[name];
          continue;
        }
        if (proc.pid !== undefined && !(Number.isInteger(proc.pid) && proc.pid > 0)) delete proc.pid;
        if (proc.note !== undefined && typeof proc.note !== 'string') delete proc.note;
      }
    } else if (session.procs !== undefined) {
      delete session.procs;
    }
    // An idle-episode claim enters from the file like every other value, and is cleaned here at
    // the same door. A claim this build cannot read is kept as `{ unreadable: true }` and never
    // dropped to absence: its presence holds the seat's episode, because a claim that may
    // already have spent the attempt must not be read as no claim at all. A map that is not a
    // map at all holds every seat the session records; only a trusted episode end (the seat
    // leaving the actionable reading) or manual recovery releases it. No other writer writes a
    // seat key, so a surviving key is a seat name that was printed by a reader, never a path.
    if (session.idle_claims !== undefined) {
      const cleaned = cleanIdleClaims(session.idle_claims, Object.keys(session.seats));
      if (Object.keys(cleaned).length === 0) delete session.idle_claims;
      else session.idle_claims = cleaned;
    }
    // Read old, write new: readings used to be held under a session. They are the project's
    // (§ 4.4), so every session's records are merged to the top level here — no reader loses one,
    // and the next write persists the new shape.
    const held = session as SessionState & { budgets?: Record<string, StoredReading>; spend?: Record<string, StoredSpend> };
    if (held.budgets) {
      state.budgets = mergeReadings(state.budgets, held.budgets);
      delete held.budgets;
    }
    if (held.spend) {
      state.spend = mergeSpend(state.spend, held.spend);
      delete held.spend;
    }
  }
  return state as State;
}

/**
 * One record per slot when two sessions hold the same account, window and seat: the reading that
 * counts wins — a confirmed one, and among those the newest change (§ 4.3).
 */
function mergeReadings(
  top: Record<string, StoredReading> | undefined,
  held: Record<string, StoredReading>,
): Record<string, StoredReading> {
  const merged = top ?? {};
  for (const [key, reading] of Object.entries(held)) {
    const current = merged[key];
    merged[key] = !current
      || (reading.confirmed && !current.confirmed)
      || (reading.confirmed === current.confirmed && Date.parse(reading.changedAt) > Date.parse(current.changedAt))
      ? reading
      : current;
  }
  return merged;
}

/** The same for spend: one record per account, the reading whose check ran last winning. */
function mergeSpend(
  top: Record<string, StoredSpend> | undefined,
  held: Record<string, StoredSpend>,
): Record<string, StoredSpend> {
  const merged = top ?? {};
  for (const [key, reading] of Object.entries(held)) {
    const current = merged[key];
    merged[key] = !current || Date.parse(reading.at) > Date.parse(current.at) ? reading : current;
  }
  return merged;
}

/**
 * The `team proc` records of one session a reader may show, in name order: a record with a `pid`
 * while that pid is alive, and one without a pid until `done`. A dead record is skipped here and
 * taken out of the file by the next write (`pruneProcs`), never by a reader.
 */
export function liveProcs(session: SessionState, alive: (pid: number) => boolean = pidAlive): Array<[string, ProcRecord]> {
  const procs = session.procs ?? {};
  return Object.entries(procs)
    .filter(([, proc]) => proc.pid === undefined || alive(proc.pid))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

/** Drops one session's records whose pid is dead — what `add` and `done` do before they write,
 *  so a record a reader skipped is gone from the file too. */
export function pruneProcs(session: SessionState, alive: (pid: number) => boolean = pidAlive): void {
  if (!session.procs) return;
  for (const [name, proc] of Object.entries(session.procs)) {
    if (proc.pid !== undefined && !alive(proc.pid)) delete session.procs[name];
  }
}

// Reads the state, lets `change` edit it, and writes it back, all under the lock. `waitMs` is the
// lock's; `0` makes one attempt and throws `LockBusyError` instead of pausing, for a caller on a
// scheduler tick that must defer the same work to a later tick. `writeWhen` decides from the
// result whether the file is written at all: a caller that found the record it must not act on
// can leave the file exactly as it stands, sanitizing read included.
export function updateState<T>(
  dir: string,
  change: (state: State) => T,
  options: { waitMs?: number; writeWhen?: (result: T) => boolean } = {},
): T {
  hostedCommit('updateState');
  return withLock(dir, () => {
    const state = readState(dir);
    const result = change(state);
    if (!options.writeWhen || options.writeWhen(result)) {
      writeAtomic(join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
    }
    return result;
  }, options);
}

/** The watch record exactly as the state file holds it, before the read door cleans it. A record
 *  the parser cannot use must not look absent to a writer that has to judge the holder: this lets
 *  a locked writer tell a malformed record that stands from no record at all.
 *
 *  Only a file that is not there is an absent holder. Any other read or parse failure refuses
 *  upward: an I/O error is never permission for a writer to acquire. */
export function storedWatchRecord(dir: string, session: string): unknown {
  const path = join(dir, STATE_FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const raw = JSON.parse(text) as { sessions?: Record<string, { watch?: unknown }> };
  // This reader parses the file itself, so its map is plain: an own key only, or a lookup by a
  // name the file does not hold would return the inherited object instead of no record at all.
  const sessions = raw?.sessions;
  if (sessions === undefined || sessions === null || typeof sessions !== 'object') return undefined;
  if (!Object.hasOwn(sessions, session)) return undefined;
  return sessions[session]?.watch;
}

const TEMPORARY_ATTEMPTS = 3;

/** The name of the temporary beside `path`: a fresh random suffix each time, so a link planted
 *  at a name guessed from the pid — or left behind by a crashed process whose pid was reused —
 *  is never the file this write opens. */
function temporaryName(path: string, random: () => string): string {
  return `${path}.${random()}.tmp`;
}

/** Creates a temporary beside `path` exclusively, writes `text` whole into it, closes it, and
 *  returns its name. The exclusive create is the point: a symbolic link already sitting at the
 *  name makes the open fail instead of being written through, and the link is left exactly where
 *  it was. A name already taken — by a link, a file, a directory, or another writer — draws
 *  another random name; a store that keeps every drawn name taken fails the write instead. Only
 *  the file this call created is ever removed, by its caller. */
function writeTemporary(path: string, text: string, random: () => string, mode?: number): string {
  for (let attempt = 1; ; attempt += 1) {
    const temporary = temporaryName(path, random);
    try {
      writeFileSync(temporary, text, mode === undefined ? { flag: 'wx' } : { flag: 'wx', mode });
      return temporary;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < TEMPORARY_ATTEMPTS) continue;
      throw error;
    }
  }
}

/**
 * Replaces `path` with `text` atomically: a temporary file beside it at mode 0600, created
 * exclusively and never through a link, then a rename over the name. The rename leaves the name
 * holding nothing or the whole text, never a prefix, and a failed rename removes the temporary —
 * the only file this call created — leaving the live name as it was.
 */
export function writeAtomic(path: string, text: string, options: { random?: () => string } = {}): void {
  hostedCommit('writeAtomic');
  // A policy, state or config file written in this run may change what a team text validates to.
  currentRunMemo()?.teamLoads.clear();
  const random = options.random ?? (() => randomBytes(10).toString('hex'));
  const temporary = writeTemporary(path, text, random, 0o600);
  try {
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // A failed cleanup must not mask what the rename said.
    }
    throw error;
  }
}

/**
 * Creates a file that must not exist yet, the atomic way `writeAtomic` replaces one: the text
 * lands in a same-directory temporary, and the link into place is the create — it fails with
 * `EEXIST` when the path is taken rather than clobbering what is there, so the name either holds
 * nothing or the whole text, never a prefix. The temporary is removed either way.
 */
export function createAtomic(path: string, text: string, mode?: number): void {
  const temporary = writeTemporary(path, text, () => randomBytes(10).toString('hex'), mode);
  try {
    linkSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary is this call's own file; a failed cleanup must not mask what the link said.
    }
  }
}

/**
 * Reads a file and parses it; a parse failure reads and parses once more before any error goes
 * out — a file replaced under the reader has settled by the re-read. The retry's own error is
 * the one reported, so the message describes what the file holds now.
 */
export function readParsed<T>(path: string, parse: (text: string) => T): T {
  try {
    return parse(readFileSync(path, 'utf8'));
  } catch {
    // The first read or parse failed; one more read and parse, reporting that attempt's error,
    // which describes what the file holds now.
    return parse(readFileSync(path, 'utf8'));
  }
}

/** Whether a process with this pid exists. A pid owned by another user counts as alive
 *  (`EPERM`), which is also what the lock's stale-holder rule wants. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Removes a lock whose holder is dead. Two commands may see the same dead holder: the lock is
// moved aside first, which only one of them can do, and put back if it turns out to be a fresh
// one that another command took in between. A restored holder is reported so the caller's
// refusal can name it; a cleared key leaves nobody to name.
function takeOver(path: string, holder: number): { cleared: boolean; restored: number | null } {
  const aside = `${path}.${process.pid}.stale`;
  try {
    renameSync(path, aside);
  } catch {
    return { cleared: false, restored: null };
  }
  const found = Number(readFileSync(aside, 'utf8').trim());
  if (found !== holder && Number.isInteger(found) && found > 0 && pidAlive(found)) {
    try {
      renameSync(aside, path);
    } catch {}
    return { cleared: false, restored: found };
  }
  unlinkSync(aside);
  return { cleared: true, restored: null };
}

/** A lock another live holder keeps: the work did not run and may be retried once it is released.
 *  A scheduler that must not block catches this and defers the work to its next pass. */
export class LockBusyError extends Error {
  readonly path: string;
  readonly holder: number | null;
  constructor(path: string, holder: number | null) {
    super(
      holder === null
        ? `${path} is held and its holder is not readable yet; try again when it is done`
        : `another team command (pid ${holder}) holds ${path}; try again when it is done`,
    );
    this.name = 'LockBusyError';
    this.path = path;
    this.holder = holder;
  }
}

/** What stands at the lock folder now, read with `lstat` and the ladder's own rule
 *  (`folderProblem`, the rule `ensureFoldersBelow` in send/history.ts applies): a link, a FIFO,
 *  anything that is not a folder, or another user's folder refuses. A missing folder is not a
 *  problem — the lock makes it. A caller that must report a refusal reads the folder once. */
function lockFolderAt(dir: string): { held: ReturnType<typeof heldAt>; problem: string | null } {
  const held = heldAt(dir);
  return { held, problem: folderProblem(held, 'lock') };
}

// One writer at a time. The lock file holds its holder's pid; a lock whose holder is dead is
// taken over, and `onStale` is told. `waitMs: 0` tries once and throws `LockBusyError` at the
// first held lock instead of pausing, so a caller on a scheduler tick can defer the same work to
// a later tick without blocking its event loop.
//
// `acquireLock` returns the release. The caller holds the key until it calls that release,
// including across an await. `withLock` is the same acquire around one synchronous `work`.
export function acquireLock(dir: string, options: { waitMs?: number; onStale?: (pid: number) => void } = {}): () => void {
  const path = join(dir, LOCK_FILE);
  const waitMs = options.waitMs ?? 5000;
  const deadline = Date.now() + waitMs;
  // A reclaimer may remove this folder while we still hold its key: the folder is recreated
  // under us, the same way a missing one is made on the first pass. The count bounds the loop
  // against a path that can never be created.
  let recreated = 0;
  // The last holder this call proved alive, so a refusal made on a later pass names the holder
  // it waited on rather than losing it to the pass boundary.
  let liveHolder: number | null = null;
  // Whether the next pass finishes an attempt the last pass cleared — a release it saw, a stale
  // key it took over, a folder it remade, or the first pass itself. Every other pass waits on a
  // lock this call does not hold, so the deadline bounds it.
  let cleared = true;
  for (;;) {
    // The deadline bounds every way the loop can wait, not only a live holder: a key that cannot
    // be read, a takeover that keeps failing, or a holderless key whose mtime is ahead of the
    // clock used to spin past it. A pass that finishes an attempt the last pass cleared is that
    // attempt's own retry, as bounded as it was, and the first pass always runs, so `waitMs: 0`
    // still takes a free lock once.
    if (!cleared && (waitMs === 0 || Date.now() > deadline)) throw new LockBusyError(path, liveHolder);
    cleared = false;
    // Before the first write, the lock folder is held to the same lstat rule as every folder
    // below the state store (`folderProblem`): a link, a FIFO, anything that is not a folder,
    // or another user's folder refuses and is never followed or written through.
    const opening = lockFolderAt(dir);
    if (opening.problem !== null) throw new Error(`${dir}: ${opening.problem}`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A reclaimer can remove this folder in the instant the platform makes it, and the
      // platform then reports EEXIST for a folder that is no longer there (measured: the sweep
      // scene's acquirer failed 4 of 4 runs with "EEXIST: file already exists, mkdir '<lock
      // folder>'" thrown at this call). A folder that is still there is what the open below
      // wants; a folder now gone is made again, within the same bound as the open's retries.
      // ENOENT is the same race one step earlier. What the platform reports for a node that
      // stands and is not ours to use is a refusal, never a retry.
      const after = lockFolderAt(dir);
      if (after.problem !== null) {
        throw new Error(`${dir}: ${after.problem}`);
      } else if (code === 'EEXIST' && after.held.kind === 'folder') {
        // The folder is there after all: fall through to the open, which takes the key or
        // reports who holds it.
      } else if ((code === 'ENOENT' || code === 'EEXIST') && recreated++ < 8) {
        cleared = true;
        continue;
      } else {
        throw error;
      }
    }
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => {
        try {
          unlinkSync(path);
        } catch {
          // A release that loses the race with a reclaimer has nothing left to drop.
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A create can meet a folder removed under it as ENOENT; the platform also reported EINVAL
      // when the folder was recycled between the mkdir and the open (measured on macOS APFS). Both
      // mean "the folder is not there now": recreate it and try again, at most eight times.
      if ((code === 'ENOENT' || code === 'EINVAL') && recreated++ < 8) {
        cleared = true;
        continue;
      }
      if (code !== 'EEXIST') throw error;
      let holder = NaN;
      try {
        holder = Number(readFileSync(path, 'utf8').trim());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          cleared = true;
          continue; // released between the two calls
        }
        // The key is there but cannot be read: nothing proves who holds it, and no takeover can
        // name what it cannot read. A caller that asked for no wait, and one already past its
        // deadline, get the refusal now rather than after a pause; the pause keeps every other
        // wait off the CPU.
        if (waitMs === 0 || Date.now() > deadline) throw new LockBusyError(path, liveHolder);
        pause(50);
        continue;
      }
      if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) {
        liveHolder = holder;
        if (waitMs === 0 || Date.now() > deadline) throw new LockBusyError(path, holder);
        pause(50);
        continue;
      }
      // The key names no live holder now — the pid it names is dead, or it names none — so a
      // refusal made from here on must not blame a holder an earlier pass proved alive.
      liveHolder = null;
      // A dead holder, or a lock file too young to hold its pid yet. A file just created holds
      // no pid until its writer writes one — it reads as 0, not as a number that names a
      // process — so anything that is not a positive integer is young, not stale. Past the
      // one-second window a pid-less lock is stale by this age heuristic alone; that is not
      // proof its writer is dead, and no takeover pretends otherwise.
      let fresh = false;
      try {
        fresh = Date.now() - statSync(path).mtimeMs < 1000;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          cleared = true;
          continue; // released, or the folder was reclaimed, between the read and the stat
        }
        // A stat that fails for any other reason proves neither a release nor a holder: the
        // deadline ends the wait, and the pause keeps it off the CPU.
        if (waitMs === 0 || Date.now() > deadline) throw new LockBusyError(path, liveHolder);
        pause(50);
        continue;
      }
      if (!(Number.isInteger(holder) && holder > 0) && fresh) {
        if (waitMs === 0 || Date.now() > deadline) throw new LockBusyError(path, null);
        pause(20);
        continue;
      }
      const took = takeOver(path, holder);
      // A takeover that put back a different live holder found the key already taken again:
      // its pid is the holder this call now waits on, so a refusal from here names it.
      if (took.restored !== null) liveHolder = took.restored;
      if (took.cleared) {
        // The stale key is gone: the next pass takes the lock this attempt already earned.
        options.onStale?.(holder);
        cleared = true;
      } else {
        // Another command restored a different live holder, or the folder refuses the rename.
        // Either way nothing was cleared, so the deadline bounds the next pass; a caller that
        // asked for no wait gets the refusal now, and the pause keeps a rename that keeps
        // failing off the CPU.
        if (waitMs === 0 || Date.now() > deadline) throw new LockBusyError(path, liveHolder);
        pause(20);
      }
    }
  }
}

/** Runs `work` while this call holds `dir`'s lock, and releases the key when `work` returns. */
export function withLock<T>(dir: string, work: () => T, options: { waitMs?: number; onStale?: (pid: number) => void } = {}): T {
  const release = acquireLock(dir, options);
  try {
    return work();
  } finally {
    release();
  }
}

/** What a reclaim of one lock folder did: removed, kept (a holder is live, the lock is young,
 *  or the folder is not empty), or already absent. */
export type LockReclaim = 'removed' | 'kept' | 'absent';

// Reclaims a lock folder whose work is over: no lock file at all, or one whose holder is gone.
// A live holder keeps it, and so does a lock file too young to hold its pid yet — the same
// one-second rule `withLock` uses. An empty folder is left for `youngMs` first: a live acquirer
// may be between its `mkdir` and its `open`, and one that is reclaimed under it recreates it
// (see `withLock`), but the grace keeps that from being the common case.
export function reclaimLockDir(dir: string, options: { youngMs?: number } = {}): LockReclaim {
  const youngMs = options.youngMs ?? 60_000;
  const path = join(dir, LOCK_FILE);
  let held = true;
  let holder = NaN;
  try {
    holder = Number(readFileSync(path, 'utf8').trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'kept';
    held = false;
  }
  if (!held) {
    try {
      // A zero grace disables the wait outright: the age is computed from a millisecond clock and
      // a sub-millisecond mtime can read as a hair in the future, which no grace should keep.
      if (youngMs > 0 && Date.now() - statSync(dir).mtimeMs < youngMs) return 'kept';
      rmdirSync(dir);
      return 'removed';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'kept';
    }
  }
  if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) return 'kept';
  if (!(Number.isInteger(holder) && holder > 0)) {
    try {
      if (Date.now() - statSync(path).mtimeMs < 1000) return 'kept';
    } catch {
      return 'kept'; // released while we read it; the folder is the next pass's to judge
    }
  }
  if (!takeOver(path, holder)) return 'kept';
  // `takeOver` restores the file when it found a different live holder in between; the folder
  // then stays with that holder's key.
  if (existsSync(path)) return 'kept';
  try {
    rmdirSync(dir);
    return 'removed';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'kept';
  }
}

/**
 * The start folder a seat record keeps: absolute, resolved against the team root exactly as a
 * declared cwd is (`resolve(root, cwd)`), so every reader of the record — a client key's
 * placement check above all — reads a real folder and never a path relative to its own working
 * folder. Undefined stays undefined: a record with no folder keeps none.
 */
export function startFolderOf(root: string, cwd: unknown): string | undefined {
  if (typeof cwd !== 'string' || cwd === '' || cwd.includes('\0')) return undefined;
  return isAbsolute(cwd) ? cwd : resolve(root, cwd);
}

/**
 * The start folder a record write keeps. `fresh` is the folder of a workspace this write created
 * (or one the patch itself names): it always wins, so a replacement workspace never keeps an
 * older folder, and it repairs a malformed one. Without fresh evidence the prior folder stands,
 * made absolute; a prior value that is no path at all is kept as it was, never dropped, so the
 * placement check keeps refusing it (with its repair) rather than fall back to the declaration.
 */
export function keptStartFolder(root: string, fresh: unknown, prior: unknown): string | undefined {
  const now = startFolderOf(root, fresh);
  if (now !== undefined) return now;
  if (prior === undefined) return undefined;
  return startFolderOf(root, prior) ?? (prior as string);
}

/**
 * Takes the folder a relaunch carried for `name` (`retained_start_cwd`), when the record being
 * written holds placement of its own again: the fresh workspace's folder, or a prior one. Removes
 * the session map once it is empty. The record write calls it in the same state update.
 */
export function retireCarriedStartFolder(session: SessionState, name: string): void {
  const carried = session.retained_start_cwd as unknown;
  // A map that is not one is left as it is: the launch refused it before any side effect
  // (`carriedStartFolderProblem`), and the placement check keeps refusing it.
  if (carried === null || typeof carried !== 'object' || Array.isArray(carried)) return;
  delete (carried as Record<string, unknown>)[name];
  if (Object.keys(carried).length === 0) delete session.retained_start_cwd;
}

/**
 * Why a session's carried start folders (`retained_start_cwd`) cannot be read: present, and not a
 * map by seat name. A launch refuses on it before any side effect, with its repair, so a record
 * write never meets it mid-launch; the map is kept as it is, since it is placement evidence the
 * client key's check still refuses on. Null when the map is absent or reads.
 */
export function carriedStartFolderProblem(session: Pick<SessionState, 'retained_start_cwd'> | undefined, sessionName: string, stateDir: string): string | null {
  const carried = session?.retained_start_cwd as unknown;
  if (carried === undefined) return null;
  if (carried !== null && typeof carried === 'object' && !Array.isArray(carried)) return null;
  return `the carried start folders of session "${sessionName}" in ${join(stateDir, STATE_FILE)} are not a map by seat name: nothing was launched; fix or remove the \`retained_start_cwd\` field of that session, then run it again`;
}

/** A seat record's start folder when it is a path: a value an older or hand-edited record holds
 *  that is no string is no folder to read, and a reader that would use it as one reads none. */
export function recordedStartFolder(seat: { start_cwd?: unknown } | undefined): string | undefined {
  const cwd = seat?.start_cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
}
