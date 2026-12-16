import { readScreenHost } from './screen-host.ts';
// The one guard of a seat's stop. Each of its three questions is answered from readings taken
// right there, with nothing between the last reading and the effect, and every one fails closed:
// evidence that is missing, empty, garbled or scrolled back is a refusal with its reason.
//
// - SIGTERM: the host lists this pane once, for this seat (or unnamed, where the caller proved the
//   pane), in its workspace, on the recorded conversation where both sides name one; the host's
//   word is idle or done (a profile the host cannot report is read from its screen); and the
//   screen shows the CLI's own empty box, or exactly TeamCLI's own leftover exit text, or exactly
//   the draft a restart saved and pastes back. A provider
//   error, a usage limit and a signed-out notice count as free only over an empty box.
// - SIGKILL: the same, read again; only an empty box will do. A CLI that cannot show one stays.
// - The close of a workspace: it holds the seat's one pane and nothing else, no other seat is named
//   there, and that pane is the seat's own shell alone at a proven empty prompt.
//
// Two exact frames stand in for a box. Codex's "open in another app" screen has no composer: that
// whole frame admits a relaunch's SIGTERM. Codex's daemon dialog is drawn before anything ran: that
// whole frame, over the launch's own recorded process, admits the close. Neither waives a check of
// the pane, the name, the conversation or the host's word.
//
// The process itself is proven in stop-signal.ts, before this guard is asked and again after it.
// `--abandon` is the explicit way past all three: its callers close the workspace on a refusal.
import type { HerdrAgent } from '../herdr.ts';
import { stripSgr } from '../ansi.ts';
import { herdrUnreliable, isNotStartedScreen, profileFor } from '../profiles/profile.ts';
import { ownPointerInBox } from '../send/own-pointer.ts';
import { ownBoxText } from '../watch/own-box.ts';
import { boxUnderDeadConnection, boxUnderError, classifyComposer, readFoldMark, readScreen, stopReading, type ScreenOptions } from '../watch/screen.ts';
import { bareShellEmptyPrompt } from './bare-shell.ts';
import { boxHoldsText } from './deliver.ts';
import { cliExitedInRecordedShell, paneHoldsOnlyShell } from './identity.ts';
import { sameGeneration } from './reboot-rebind.ts';
import { stopSeatProcess, stopTarget, type StopIo, type StopOutcome, type StopRecord } from './stop-signal.ts';
import type { PaneProcesses } from '../herdr.ts';
import type { SeatState } from '../state.ts';
import { grokLaunchFrame, type GrokIdentity } from './linux-grok.ts';

/** The seat a stop is asked for. */
export type GuardSeat = {
  seat: string;
  cli: string;
  pane: string;
  /** The workspace the pane stands in, where the caller knows it. */
  workspace?: string;
  /** The conversation the record names, where it is this caller's to hold the pane to. */
  conversation?: string;
  /** The caller proved the pane by other means: a pane the host has not named is still it. */
  proven?: boolean;
  /** The conversation alone proves the pane: a host that reports none, or reports it twice, refuses. */
  byConversation?: boolean;
  /** The host's name for a pane the caller's record claims for this seat under another title. */
  title?: string;
};

/** Fresh readings of the seat's pane. Each is taken when the guard asks, never before. */
export type GuardReads = {
  agents(): HerdrAgent[] | null;
  screen(): string | null | undefined;
  /** The host's word for the pane; absent: the one its agent list carries. */
  status?(): string | null;
  foregroundCwd?(): string | null;
  home?: string;
  /** A whole frame the caller knows to hold no composer and nothing to lose: it stands for the
   *  empty box of a SIGTERM, never of a SIGKILL, and waives no other check. */
  noComposer?(screen: string): boolean;
  /** Whether the frame's box holds exactly the person's draft the caller saved and gives back: it
   *  stands for the empty box of a SIGTERM, never of a SIGKILL, and waives no other check. */
  savedDraft?(screen: string): boolean;
  /** The panes of the seat's workspace, for a caller that signals only a CLI alone there. */
  panes?(): string[] | null;
  /** Whether an unnamed pane still runs the seat's own launch (`ownLaunchInFront`). */
  owned?(): boolean;
  /** A failed swap can hold a proven Linux Grok even before herdr recognizes the pane. */
  grok?: GrokIdentity;
  /** When true, a seat sitting at a proven non-working CLI dialog (login, trust, resume picker,
   *  vendor notice, feedback survey, exit question, permission, confirmation — with no unsent
   *  user draft) may be signalled with SIGTERM/SIGKILL without typing any choice. Never admits
   *  `working`, `unsent`, or `unknown`. */
  allowBlockingDialog?: true;
  /** When true, a seat sitting at its CLI's own tool-permission prompt (`readScreen(...).kind === 'permission'`)
   *  may be signalled with SIGTERM/SIGKILL even when herdr reports status `blocked`. Never admits `working`
   *  or any other dialog (trust, login, question, unknown). */
  allowPermissionPrompt?: true;
  /** When true (dev-mode restart of a seat stuck on its CLI's session-not-found resume picker),
   *  a seat whose live screen still reads `resume picker` may be signalled with SIGTERM/SIGKILL
   *  without typing keys. Never admits `working` or any other dialog. */
  allowResumePicker?: true;
  /** When true (lite-mode restart of a resting seat whose screen is unrecognised, e.g. a Codex
   *  error above an idle prompt), allow SIGTERM/SIGKILL while herdr reports resting (`idle`/`done`,
   *  never `working`), the screen classifies as `unknown`, and the composer holds no unsent draft. */
  allowLiteUnknownIdle?: true;
  /** When true (explicit `team restart` of a seat showing the profile's exact `dead connection`
   *  screen), allow SIGTERM/SIGKILL while not working and either the composer holds no unsent text
   *  or `savedDraft` matches for SIGTERM. Never admits any other screen with text in the box. */
  allowDeadConnection?: true;
  /** When true (`team swap` of a seat whose screen reads a quota wall, rate limit, provider error,
   *  or profile dead-CLI error screen such as Codex `Reconnect failed`), allow SIGTERM/SIGKILL
   *  without typing keys while not working and no unsent text sits in the composer. Never admits
   *  real question/permission/login/trust dialogs, unknown screens, or held drafts. */
  allowWalledScreen?: true;
};

/** Whether the host's word lets a seat be taken for resting: idle or done, or any word for a
 *  profile herdr cannot report, whose screen alone decides. */
export function restingStatus(status: string | null | undefined, cli: string): boolean {
  return herdrUnreliable(cli) || status === 'idle' || status === 'done';
}

/** Whether an unsent box holds exactly the profile's exit text: TeamCLI's own leftover, by the
 *  watch's own reading (src/watch/own-box.ts, which takes the CLI's empty frame rows for what they
 *  are) or by the exact read-back with the pane's folder. Any other text is a draft. */
export function boxHoldsOwnExit(cli: string, text: string | undefined, opts: ScreenOptions): boolean {
  const exit = profileFor(cli)?.exit ?? null;
  if (exit === null) return false;
  return boxHoldsText(cli, exit, text, opts) || ownBoxText(cli, '', text)?.kind === 'exit';
}

/** Proven non-working CLI dialogs that may be cleared via SIGTERM without typing any choice.
 *  Never includes `working`, `unsent`, `unknown`, or agent-asked `question` / `plan approval`. */
export const BLOCKING_DIALOG_KINDS: ReadonlySet<string> = new Set([
  'login',
  'trust',
  'resume picker',
  'vendor notice',
  'feedback survey',
  'exit question',
  'permission',
  'confirmation',
]);

/** Dialog kinds that belong strictly to the owner (account/sign-in/API-key prompts): TeamCLI
 *  never answers them, stops the seat cleanly via SIGTERM, and reports the owner-reserved stop. */
export const OWNER_RESERVED_DIALOG_KINDS: ReadonlySet<string> = new Set([
  'login',
]);

export function isBlockingDialogKind(kind: string | undefined): boolean {
  return typeof kind === 'string' && BLOCKING_DIALOG_KINDS.has(kind);
}

export function isOwnerReservedDialogKind(kind: string | undefined): boolean {
  return typeof kind === 'string' && OWNER_RESERVED_DIALOG_KINDS.has(kind);
}

/** Screen kinds that represent a quota wall, rate limit, provider error, or dead-CLI error screen
 *  that `team swap` may close without typing a key (so long as no unsent text sits in its composer
 *  and no turn is running). Never includes real question/permission/login/trust dialogs or unknown screens. */
export function isWalledScreenKind(kind: string | undefined): boolean {
  return kind === 'rate limit' || kind === 'provider error' || kind === 'dead connection';
}

/** Whether a raw pane frame is a stoppable walled/dead-CLI error screen for `team swap`:
 *  returns `'walled'` when the screen classifies as `rate limit`, `provider error`, or
 *  `dead connection` and holds no unsent user text in its composer; returns `'unsent'` when typed
 *  or folded text sits in the composer; returns `'no'` for every other screen. */
export function walledScreenStop(
  cli: string,
  text: string | null | undefined,
  opts: ScreenOptions,
): 'walled' | 'unsent' | 'no' {
  if (text === null || text === undefined || text.trim() === '') return 'no';
  const screen = readScreen(cli, text, opts);
  const kind = stopReading(screen).kind;
  if (!isWalledScreenKind(kind)) return 'no';
  if (kind === 'dead connection') {
    const deadBox = boxUnderDeadConnection(cli, text, opts);
    if (deadBox.kind === 'unsent' || deadBox.kind === 'uncapturable') return 'unsent';
    if (classifyComposer(cli, text.split('\n'), opts).kind === 'unsent') return 'unsent';
    return 'walled';
  }
  const errBox = boxUnderError(cli, text, opts);
  if (errBox === 'unsent' || readFoldMark(cli, text)) return 'unsent';
  if (classifyComposer(cli, text.split('\n'), opts).kind === 'unsent') return 'unsent';
  return 'walled';
}

/** What a frame proves: the CLI's empty box, exactly TeamCLI's own exit/pointer text, or neither. */
function frameProof(
  cli: string,
  seatName: string,
  text: string | null | undefined,
  opts: ScreenOptions,
  allowDeadConnection = false,
  allowWalledScreen = false,
): { kind: 'empty' | 'own' } | { kind: 'no'; reads: string } {
  if (text === null || text === undefined || text.trim() === '') return { kind: 'no', reads: 'its screen cannot be read' };
  const screen = readScreen(cli, text, opts);
  const kind = stopReading(screen).kind;
  if (kind === 'working') return { kind: 'no', reads: 'working' };
  // A complete home frame proves no composer and no running turn; signalling never opens
  // one of the sessions its list shows (which may belong to another seat).
  if (kind === 'home') return { kind: 'empty' };
  if (allowWalledScreen && isWalledScreenKind(kind)) {
    const walled = walledScreenStop(cli, text, opts);
    if (walled === 'walled') return { kind: 'empty' };
    if (walled === 'unsent') return { kind: 'no', reads: 'its screen reads unsent' };
  }
  if (allowDeadConnection && kind === 'dead connection') {
    const deadBox = boxUnderDeadConnection(cli, text, opts);
    if (deadBox.kind === 'idle') return { kind: 'empty' };
    if (deadBox.kind === 'unsent' || deadBox.kind === 'uncapturable') return { kind: 'no', reads: 'its screen reads unsent' };
    return { kind: 'no', reads: `its screen reads ${kind}` };
  }
  if (kind === 'provider error' || kind === 'rate limit') {
    if (boxUnderError(cli, text, opts) === 'idle') return { kind: 'empty' };
  } else if (kind === 'idle' && classifyComposer(cli, text.split('\n'), opts).kind === 'idle') return { kind: 'empty' };
  if (kind === 'unsent' && (boxHoldsOwnExit(cli, text, opts) || ownPointerInBox(cli, seatName, text) !== null)) return { kind: 'own' };
  return { kind: 'no', reads: `its screen reads ${kind}` };
}

/** Why `signal` may not be sent to the seat's CLI now, or null. */
export function signalProblem(signal: 'SIGTERM' | 'SIGKILL', seat: GuardSeat, reads: GuardReads): string | null {
  const agents = reads.agents();
  if (agents === null) return "the host's agent list cannot be read";
  const listed = agents.filter((agent) => agent.pane === seat.pane);
  const grok = seat.cli === 'grok' && seat.proven === true && seat.workspace !== undefined && reads.panes !== undefined ? reads.grok : undefined;
  if (listed.length > 1) return 'the host lists its pane more than once';
  const entry = listed[0];
  const liteUnlisted = reads.allowLiteUnknownIdle === true && seat.proven === true;
  if (entry === undefined && grok === undefined && !liteUnlisted) return 'the host does not list its pane any more';
  if (agents.filter((agent) => agent.name === seat.seat).length > 1) return 'the host names this seat on more than one pane';
  if (entry === undefined && agents.some((agent) => agent.name === seat.seat)) return 'the host names this seat on another pane';
  const own = entry === undefined || entry.name === seat.seat || (seat.title !== undefined && entry.name === seat.title) || (seat.proven === true && entry.name === null);
  if (!own) return 'the host does not name this seat on its pane';
  if (seat.workspace !== undefined && entry?.workspace && entry.workspace !== seat.workspace) return 'its pane is in another workspace now';
  if (seat.conversation !== undefined && seat.conversation !== '' && entry?.session && entry.session !== seat.conversation) {
    return 'its pane runs another conversation than its record names';
  }
  if (seat.byConversation === true && (!seat.conversation || entry?.session !== seat.conversation || agents.filter((agent) => agent.session === seat.conversation).length !== 1)) {
    return 'its pane is not shown to run the conversation its record names';
  }
  if (reads.owned !== undefined && !reads.owned()) return 'its launch is not proven in front of its pane';
  const shared = reads.panes === undefined ? null : sharedWorkspace(seat.pane, reads.panes());
  if (shared !== null) return shared.why;
  if (reads.panes !== undefined && seat.workspace !== undefined && agents.some((agent) => agent.workspace === seat.workspace && agent.pane !== seat.pane)) return 'its workspace holds another pane';
  const status = reads.status === undefined ? entry?.status : reads.status();
  const cwd = reads.foregroundCwd === undefined ? entry?.cwd : reads.foregroundCwd();
  const frame = reads.screen();
  const parsedScreen = typeof frame === 'string' ? readScreen(seat.cli, frame, { cwd, home: reads.home }) : undefined;
  const screenKind = parsedScreen?.kind;
  const composer = typeof frame === 'string' ? classifyComposer(seat.cli, frame.split('\n'), { cwd, home: reads.home }).kind : 'unknown';
  const activity = readScreenHost({ cli: seat.cli, status, kind: parsedScreen === undefined ? 'unknown' : stopReading(parsedScreen).kind,
    composer: composer === 'idle' ? 'empty' : composer === 'unsent' ? 'draft' : 'unread' });
  const atBlockingDialog = reads.allowBlockingDialog === true
    && isBlockingDialogKind(screenKind)
    && !(parsedScreen?.kind === 'login' && parsedScreen.composer === 'unsent');
  const atPermissionPrompt = reads.allowPermissionPrompt === true && screenKind === 'permission';
  const atResumePicker = reads.allowResumePicker === true && screenKind === 'resume picker';
  const atDeadConnection = reads.allowDeadConnection === true && screenKind === 'dead connection';
  const atWalledScreen = reads.allowWalledScreen === true
    && walledScreenStop(seat.cli, frame, { cwd, home: reads.home }) === 'walled';
  const atHome = screenKind === 'home';
  const admittedBlocked = atBlockingDialog || atPermissionPrompt || atResumePicker;
  const atLiteUnknownIdle = reads.allowLiteUnknownIdle === true
    && screenKind !== 'working'
    && screenKind !== 'unsent'
    && entry?.status !== 'working'
    && status !== 'working'
    && (restingStatus(status, seat.cli) || status === 'unknown' || status == null)
    && (typeof frame !== 'string' || classifyComposer(seat.cli, frame.split('\n'), { cwd, home: reads.home }).kind !== 'unsent');
  if (entry?.status === 'working' || status === 'working') return 'it is no longer free (working)';
  if (entry?.status === 'blocked' && !admittedBlocked && !atDeadConnection && !atWalledScreen && !atHome) return `it is no longer free (${entry.status})`;
  if (!restingStatus(status, seat.cli) && activity.decision !== 'free' && !(grok !== undefined && (status == null || status === 'unknown')) && !admittedBlocked && !atDeadConnection && !atWalledScreen && !atLiteUnknownIdle && !atHome) {
    return `it is no longer free (${activity.source === 'terminal-host' ? activity.reason : `the terminal host reports ${status ?? 'no status'}`})`;
  }
  if (grok !== undefined && (typeof frame !== 'string' || !grokLaunchFrame(frame, grok))) return 'its screen does not match the recorded Grok launch';
  if (admittedBlocked || atLiteUnknownIdle) return null;
  if (signal === 'SIGTERM' && typeof frame === 'string' && reads.noComposer?.(frame) === true) return null;
  if (signal === 'SIGTERM' && typeof frame === 'string' && reads.savedDraft?.(frame) === true && (stopReading(readScreen(seat.cli, frame, { cwd, home: reads.home })).kind === 'unsent' || atDeadConnection)) return null;
  const proof = frameProof(seat.cli, seat.seat, frame, { cwd, home: reads.home }, reads.allowDeadConnection === true, reads.allowWalledScreen === true);
  if (proof.kind === 'no') return `it is no longer free (${proof.reads})`;
  if (signal === 'SIGKILL' && proof.kind !== 'empty') return 'its screen shows no empty box';
  return null;
}

/** What a stop proves a pane against: the seat's own record; or, where that record names another
 *  pane, what else shows this one is the seat's; or why nothing does. */
export type PaneBinding =
  | { kind: 'record'; record: SeatState | undefined }
  | { kind: 'proven'; record: StopRecord & { pane: string; workspace?: string }; by: 'process' | 'conversation' | 'stop' }
  | { kind: 'no'; why: string };

/** Binds `pane` to the seat at each question. A record that already named another pane when the
 *  run planned (`planned`) is set aside only where something besides the host's title proves this
 *  pane is the seat's: its launch's own process or its exited CLI's recorded shell, its conversation
 *  reported by this pane alone, or the stop this run has just made there (`ended`). A record that
 *  moved since, or another seat's record of this pane, refuses. */
export function bindPane(input: {
  name: string;
  pane: string;
  workspace?: string;
  records: Record<string, SeatState>;
  planned: SeatState | undefined;
  ended?: { shell: number; born: number };
  stop: StopIo | undefined;
  agents: () => HerdrAgent[] | null;
}): PaneBinding {
  const { name, pane, records, planned, stop } = input;
  const now = records[name];
  if (now?.pane === undefined || now.pane === pane) return { kind: 'record', record: now };
  if (planned?.pane !== now.pane || planned.workspace !== now.workspace) return { kind: 'no', why: 'its record names another pane now' };
  const no = `its record names pane ${now.pane}, and nothing proves ${pane} is its`;
  if (Object.entries(records).some(([other, one]) => other !== name && one.pane === pane)) return { kind: 'no', why: `${no}; another seat's record names it` };
  const here = { pane, ...(input.workspace === undefined ? {} : { workspace: input.workspace }) };
  if (input.ended !== undefined) return { kind: 'proven', record: { ...here, pane_shell: input.ended.shell, pane_shell_start: input.ended.born }, by: 'stop' };
  if (stop === undefined) return { kind: 'no', why: no };
  const processes = stop.processes();
  if (sameGeneration(now.launched, now.pane_shell_start, processes, stop.startOf) || cliExitedInRecordedShell(now, processes, stop.startOf)) {
    return { kind: 'proven', record: { ...here, ...(now.launched === undefined ? {} : { launched: now.launched }), ...(now.pane_shell === undefined ? {} : { pane_shell: now.pane_shell }), ...(now.pane_shell_start === undefined ? {} : { pane_shell_start: now.pane_shell_start }) }, by: 'process' };
  }
  const listed = input.agents() ?? [];
  const conversation = now.agent_session;
  if (conversation && listed.find((one) => one.pane === pane)?.session === conversation && listed.filter((one) => one.session === conversation).length === 1) {
    return { kind: 'proven', record: here, by: 'conversation' };
  }
  return { kind: 'no', why: no };
}

/** The live stop of one seat's CLI, shared by `down`, `remove` and `restart`: guarded by
 *  `signalProblem` right before each signal. The shell alone is no CLI to end, and a reading of it
 *  authorises no signal: what the pane holds next is the close's own question. */
export async function endSeatCli(
  stop: StopIo | undefined,
  seat: GuardSeat,
  reads: GuardReads,
  record: StopRecord | undefined,
  seconds: number,
  proven?: PaneProcesses | null,
): Promise<StopOutcome> {
  if (stop === undefined) return { ok: false, why: 'this run cannot read or signal a CLI process' };
  if (paneHoldsOnlyShell(stop.processes())) return { ok: true, how: 'gone' };
  const restored = proven !== undefined && proven !== null;
  const asked = { ...seat, proven: seat.proven === true || restored,
    ...(restored && seat.cli === 'cursor' ? { byConversation: true } : {}) };
  return stopSeatProcess(record, profileFor(seat.cli)?.processNames ?? [], seconds, stop, proven, (signal) => signalProblem(signal, asked, reads));
}

/** Codex's daemon dialog, whole: the last rows of the frame, in order, and nothing under them. The
 *  option marker may stand on any option; every other row is exact. */
const NOT_STARTED_ROWS: Record<string, readonly RegExp[]> = {
  codex: [
    /^Background server has incompatible feature settings$/u,
    /^The running background server was started with different feature settings\.$/u,
    /^(?:› )?1\. Run without daemon this time$/u,
    /^(?:› )?2\. Restart with these settings$/u,
    /^(?:› )?3\. Cancel$/u,
    /^Press enter to confirm or esc to cancel$/u,
  ],
};

/** Whether the frame is the CLI's whole not-started screen and nothing else stands under it. */
export function notStartedFrame(cli: string, text: string | null): boolean {
  const rows = NOT_STARTED_ROWS[cli];
  if (rows === undefined || text === null || !isNotStartedScreen(profileFor(cli), text)) return false;
  const drawn = stripSgr(text).split('\n').map((row) => row.trim()).filter((row) => row !== '');
  const tail = drawn.slice(-rows.length);
  return tail.length === rows.length && rows.every((row, at) => row.test(tail[at]!));
}

/** Whether a close is of a CLI that never ran anything: by the profile's own not-started screen, or
 *  by the caller's reading of a startup dialog its launch stopped at. */
export type NotStarted = boolean | ((screen: string) => boolean);

/** A shell that has just taken its pane back draws its prompt a moment later: a reading that can
 *  settle is taken again this often, this far apart, before it is a refusal. */
const CLOSE_TRIES = 5;
const CLOSE_PAUSE_MS = 500;

/** Why the workspace of a seat whose CLI has left may not be closed, or null. `notStarted`: the
 *  profile's own not-started screen (Codex's daemon dialog), whose CLI never ran anything: that
 *  exact screen, read again here, stands for the empty prompt. */
export async function closeProblem(
  seat: GuardSeat & { workspace: string },
  stop: StopIo | undefined,
  agents: () => HerdrAgent[] | null,
  record: (StopRecord & { pane?: string; workspace?: string }) | undefined,
  notStarted: NotStarted = false,
): Promise<string | null> {
  if (stop === undefined || stop.shellText === undefined || stop.panesOf === undefined) return 'its workspace cannot be read';
  for (let attempt = 1; ; attempt += 1) {
    const found = closeReading(seat, stop, stop.shellText, stop.panesOf, agents, record, notStarted);
    if (found === null || !found.settles || attempt >= CLOSE_TRIES) return found?.why ?? null;
    await stop.sleep(CLOSE_PAUSE_MS);
  }
}

/** Why a workspace is not this one pane's alone, or null. */
export function sharedWorkspace(pane: string, panes: string[] | null): { why: string; settles: boolean } | null {
  if (panes === null) return { why: 'the panes of its workspace cannot be read', settles: true };
  if (!panes.includes(pane)) return { why: 'its workspace does not list its pane any more', settles: false };
  return panes.length === 1 ? null : { why: 'its workspace holds another pane', settles: false };
}

function closeReading(
  seat: GuardSeat & { workspace: string },
  stop: StopIo,
  shellText: () => string | null,
  panesOf: (workspace: string) => string[] | null,
  agents: () => HerdrAgent[] | null,
  record: (StopRecord & { pane?: string; workspace?: string }) | undefined,
  notStarted: NotStarted,
): { why: string; settles: boolean } | null {
  const no = (why: string, settles = false) => ({ why, settles });
  if (record !== undefined && ((record.pane !== undefined && record.pane !== seat.pane) || (record.workspace !== undefined && record.workspace !== seat.workspace))) return no('its record names another pane now');
  const listed = agents();
  if (listed === null) return no("the host's agent list cannot be read", true);
  if (listed.some((agent) => agent.pane === seat.pane && agent.workspace !== '' && agent.workspace !== seat.workspace)) return no('its pane is in another workspace now');
  if (listed.some((agent) => (agent.pane === seat.pane || agent.workspace === seat.workspace) && agent.name !== null && agent.name !== seat.seat && agent.name !== seat.title)) return no('its workspace is named for another seat now');
  const shared = sharedWorkspace(seat.pane, panesOf(seat.workspace));
  if (shared !== null) return shared;
  const processes = stop.processes();
  if (notStarted) {
    // Nothing ran, but a CLI is in front: it must be the very process the launch recorded.
    if (record?.launched === undefined || stopTarget(record, profileFor(seat.cli)?.processNames ?? [], stop).kind !== 'target') return no('its process is not the one its launch recorded');
    const frame = shellText();
    if (!(typeof notStarted === 'function' ? frame !== null && notStarted(frame) : notStartedFrame(seat.cli, frame))) return no('its screen is not its not-started one any more');
    // The dialog was read: what it stands on is proven once more, the process last. Where the host
    // reports no conversation, that proven process stands for it.
    const now = agents();
    if (now === null) return no("the host's agent list cannot be read");
    const on = now.filter((agent) => agent.pane === seat.pane);
    const host = on[0];
    if (on.length !== 1 || host === undefined || now.filter((agent) => agent.name === seat.seat).length > 1) return no('the host does not list its pane once');
    if (host.name !== seat.seat && !(seat.title !== undefined && host.name === seat.title) && !(seat.proven === true && host.name === null)) return no('the host does not name this seat on its pane');
    if (host.workspace !== '' && host.workspace !== seat.workspace) return no('its pane is in another workspace now');
    if (seat.conversation !== undefined && seat.conversation !== '' && host.session !== undefined && host.session !== '' && host.session !== seat.conversation) return no('its pane runs another conversation than its record names');
    if (host.status === 'working' || host.status.trim() === '') return no(`it is no longer free (${host.status === '' ? 'no status' : host.status})`);
    return stopTarget(record, profileFor(seat.cli)?.processNames ?? [], stop).kind === 'target' ? null : no('its process is not the one its launch recorded');
  }
  if (processes === null || !paneHoldsOnlyShell(processes)) return no('its pane is not its idle shell any more', true);
  const recorded = record?.pane_shell ?? record?.launched?.shell;
  if (recorded !== undefined && processes.shell !== recorded) return no('its pane holds another shell than the recorded one');
  const born = stop.startOf(processes.shell);
  if (born === null) return no("its shell's start cannot be read", true);
  if (record?.pane_shell_start !== undefined && born !== record.pane_shell_start) return no('its shell was not born at the recorded instant');
  if (!bareShellEmptyPrompt(shellText(), undefined, stop.shellCwd?.() ?? null)) return no('its shell is not at a proven empty prompt', true);
  // The frame was read after the process: the same shell, of the same birth, must still be alone.
  const after = stop.processes();
  if (after === null || after.shell !== processes.shell || !paneHoldsOnlyShell(after)) return no('its pane is not its idle shell any more', true);
  if (stop.startOf(after.shell) !== born) return no('its shell changed while it was read', true);
  return null;
}
