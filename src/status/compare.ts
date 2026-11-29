import { WATCH_MISSING_REPAIR } from '../daemon/watch_display.ts';
import { homedir } from 'node:os';
import { declaredModel } from '../file/model.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { defaultLabel } from '../file/validate.ts';
import type { HerdrAgent, HerdrWorkspace, PaneProcesses } from '../herdr.ts';
import { herdrCommand } from '../herdr.ts';
import { channelLaunchEnabled } from '../mcp/channel.ts';
import { paneHoldsShell, replacedSeat, seatProcessVerdict } from '../launch/identity.ts';
import { featureDialog } from '../launch/reboot.ts';
import { restoreProof, restoreWorktreeOf, type RestoreProof, type RestoreWorktree } from '../launch/restore-proof.ts';
import { isLeadSeat, relaunchRepair, unidentifiedRepair } from '../file/sections/lead.ts';
import { observedEffort } from '../labels/observe.ts';
import { usesLauncher } from '../launch/line.ts';
import type { Agent } from '../registry/agents.ts';
import { defaultSocketsDirs, socketAddressOf, type SocketAddress } from '../send/address.ts';
import {
  declaredInboundOf, heldSocketPath, inboundIsLive, readHeldSocket, socketHeldReason, socketIneligibleReason,
  type InboundDeclaration,
} from '../send/inbound.ts';
import { seatAgent } from '../send/resolve.ts';
import { strayWebhookOf } from '../send/webhook.ts';
import { findTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { herdrUnreliable, profileFor } from '../profiles/index.ts';
import { reportedAgentIsCli } from '../launch/agent.ts';
import type { SeatState, SessionState } from '../state.ts';
import { pluralCount, type DifferenceWho } from '../output/text.ts';
import { continuitySessionOf } from '../registry/resume.ts';
import { watchLabel } from '../watch/pane.ts';
import { wakeAge } from './wake.ts';
import { ownBoxText, ownBoxWords } from '../watch/own-box.ts';
import { readScreen, screenWord, type Screen } from '../watch/screen.ts';
import { modelDiffers, recordSignedModel, runningModel, seatModel, wrapperSeat } from './statusline.ts';

// What herdr shows of a session. `screens` holds a pane's visible text, where it could be read;
// `processes` each seat pane's process identity, where it was read, and null where herdr can't
// tell. A pane the map doesn't hold is not compared: exactly as a seat with no record.
// `foreground` is the same pane reading's argv0 names, where they could be read: one
// `pane process-info` answers both maps, so a pass asks once for a pane.
export type Live = {
  running: boolean;
  agents: HerdrAgent[];
  workspaces: HerdrWorkspace[];
  screens: Record<string, string>;
  processes?: Record<string, PaneProcesses | null>;
  foreground?: Record<string, string[] | null>;
};

export type Row = {
  name: string;
  id?: string;
  state: string;
  model: string;
  pane: string;
  /** Set where the pane holds a process this pass cannot tie to the seat (another CLI than
   *  the seat's, or no herdr agent at all): its screen and its herdr word are not the seat's. */
  untrusted?: true;
  /** The recorded wait's own name (`waiting-owner`, `trust-sent-recovery`,
   *  `question-sent-recovery`), on a row that shows one. */
  stored?: string;
  start_cwd?: string;
  /** How a send would reach this seat: over the session's socket in its pane, else typed. Set
   *  only when the caller named the route's files (`ReachRoute`); a caller with no readings to
   *  make leaves it off rather than guessing one. */
  reach?: 'socket' | 'typed';
};

/** What reading a row's reach needs beyond the comparison: the receiving team's state folder and
 *  root, for the seat's launch-effective `crossSessionInbound` declaration and the mark a held
 *  frame leaves, and the store folder a send resolves the seat's agent record under — whose CLI
 *  and recorded address the walk reads first. `home` is the run's own resolved home, the same one
 *  its other registry reads use; the reader also resolves the default itself when a caller leaves
 *  it out, so an omission reads the default store and never an empty one. */
export type ReachRoute = { dir: string; root: string; home: string };

/** What a caller's daemon reading proves about this session's watch record, so the note never
 *  presents a process the record names as the current watch once that process is gone. Absent
 *  when the caller read no daemon: the note is then the record's own words. */
export type WatchDaemonReading = {
  /** The live daemon's process, or null when no daemon is running (or the reading cannot tell). */
  pid: number | null;
  /** Whether that daemon records hosting this session's root — a row for it in its own record. */
  hostsRoot: boolean;
  /** Whether any checkout's bus first reconcile pass is still running, so a root the daemon has
   *  not recorded yet is still on its way through the serial start. */
  firstPassRunning: boolean;
  /** Whether the process the watch record names still exists. */
  recordedPidAlive: boolean;
};

/** The repair of the one precondition `status` knows: the file's approval is not in force. The
 *  approval differences carry it, and a repair that waits on it is marked with it. */
export const APPROVAL_REPAIR = 'the live file is what the commands read';

/**
 * One disagreement, with the two facts about its repair that the renderer needs and must not
 * re-derive from the repair's wording, both set where the difference is created:
 *
 * - `needs`: the repair names a command that refuses while no approval is in force.
 *   Confirmed from the commands themselves: `team up` (`up.ts`), `team add` (`add.ts`),
 *   `team restart` (`restart.ts`) and `team worktree` (`worktree.ts`) each refuse on the
 *   standing before they do anything. Such a repair waits for `APPROVAL_REPAIR`, and is printed
 *   with `(after: …)` while the approval difference is there. A difference is never marked for
 *   a command that does not refuse.
 * - `owner`: the repair is one of the owner's commands (the summary line counts these).
 *
 * `approval` marks the approval difference itself: it is the precondition, printed first.
 */
export type Difference = {
  what: string;
  repair: string;
  needs?: 'approve';
  owner?: true;
  approval?: true;
  /** The seat this row's prompt belongs to. `team check` names that seat itself — one line with
   *  the prompt's kind, the command the screen shows and its age — and drops this row for it, so
   *  a held seat is named once. `status` prints the row as it stands, and nothing serializes the
   *  mark. */
  promptSeat?: string;
  /** Who runs the repair, where the repair's command alone would read it wrongly: `team swap
   *  queue` is in the grant scopes (`GRANT_SCOPES`), so `whoFromCommand` would call it a grant
   *  holder's, and the command admits the team's lead. Set where the difference is created and
   *  never re-derived from the wording. */
  who?: DifferenceWho;
};

export type Comparison = { rows: Row[]; differences: Difference[]; notes: string[] };

/** A wait whose cause passes with the screen: nothing is owed to the dialog once the pane reads a
 *  free prompt. Every other classification keeps its waiting row. */
function passingWait(classification: string | undefined): boolean {
  return classification === 'provider error' || classification === 'rate limit';
}

/** The one row a seat shows while it waits, ahead of the ordinary launch-stopped and unnamed rows. */
function waitingView(
  name: string,
  recorded: SeatState | undefined,
  trust: boolean,
  lead = false,
): { state: string; stored: string; difference: Difference } | null {
  const waiting = recorded?.waiting;
  if (!waiting) return null;
  if (waiting.state === 'trust-sent-recovery') {
    return {
      state: 'blocked: trust sent; recovery required',
      stored: 'trust-sent-recovery',
      difference: {
        what: `${name}: trust sent; recovery required`,
        repair: 'team up',
        needs: 'approve',
      },
    };
  }
  // A question key was pressed: the dialog is dismissed, and the decision line may still be
  // owed. The answer command completes it without a relaunch, so its own word is the repair.
  if (waiting.state === 'question-sent-recovery') {
    return {
      state: 'blocked: question sent; recovery required',
      stored: 'question-sent-recovery',
      difference: {
        what: `${name}: question sent; recovery required`,
        repair: `team answer ${name} question`,
        needs: 'approve',
      },
    };
  }
  const phrase = `waiting for owner (${waiting.classification})`;
  const isTrust = waiting.classification === 'trust';
  const answer = trust && isTrust;
  const asks = 'the lead asks its parent orchestrator (team send)';
  const repair = lead
    ? asks
    : answer
      ? `team answer ${name} trust, or the owner answers the dialog in the pane, then team up`
      : isTrust
        ? 'the owner answers the dialog in the pane, then team up'
        : 'the owner runs team up';
  return {
    state: `blocked: ${phrase}`,
    stored: 'waiting-owner',
    difference: {
      what: `${name}: ${phrase}`,
      repair,
      needs: 'approve',
    },
  };
}

/**
 * The approval differences first, then the repairs that wait on one marked `(after: …)`. The
 * order otherwise stays as the differences were created. Nothing here decides what blocks a
 * launch: that is `blocksLaunch` (`src/commands/doctor.ts`), and it is `team doctor`'s to report
 * — a missing watch does not block one, and no repair is marked for it.
 */
export function orderAndAnnotateDifferences(differences: Difference[]): Difference[] {
  const approval = differences.filter((diff) => diff.approval);
  if (approval.length === 0) return differences;
  const rest = differences
    .filter((diff) => !diff.approval)
    .map((diff) => (diff.needs === 'approve' ? { ...diff, repair: `${diff.repair} (after: ${APPROVAL_REPAIR})` } : diff));
  return [...approval, ...rest];
}

/**
 * The closed set a row's STATE is spelled from, one word each with one source:
 *
 * - `working`, `ready`: the CLI is busy, or idle at its prompt — herdr's word, or the screen's
 *   for a profile herdr cannot report. herdr's `done` is `ready`: a finished turn nobody looked
 *   at is as free as an idle one, and delivery, wakes and swaps already read it so.
 * - `blocked: <reason>`: a usage wall, a model error, an API error that ends every turn, a full
 *   context, a dialog, or a recorded wait for the owner.
 * - `draft <age>`: the box holds a person's text. TeamCLI's own text is never a draft: the watch
 *   clears it, and the row reads `ready`.
 * - `exited`: the pane is back at its shell.
 * - `not running`: no pane holds the seat.
 * - `elsewhere (<host>)`: the registry places the team on another machine.
 * - `unknown`: no source answered; the one state that says "look at the pane".
 *
 * A row may add `, parked`, `, temporary` or `, paused` after the word. A seat the file stops
 * reads `stopped` and is shown only under `--all`.
 */
export const STATE_WORDS = ['working', 'ready', 'blocked', 'draft', 'exited', 'not running', 'elsewhere', 'unknown'] as const;
export type StateWord = (typeof STATE_WORDS)[number];

/** The closed-set word a row's state starts with, `stopped` for a seat the file stops, or null
 *  for a phrase outside the set. */
export function stateWordOf(state: string): StateWord | 'stopped' | null {
  if (state === 'stopped' || state.startsWith('stopped,')) return 'stopped';
  for (const word of STATE_WORDS) {
    if (state === word || state.startsWith(`${word}:`) || state.startsWith(`${word} `) || state.startsWith(`${word},`)) return word;
  }
  return null;
}

/** A seat no pane holds now: the file stops it, nothing runs it, or its CLI exited. */
export function rowGone(state: string): boolean {
  const word = stateWordOf(state);
  return word === 'stopped' || word === 'not running' || word === 'exited';
}

/** The screens that wait on a person or a key: the reason a blocked row names. */
const DIALOG_KINDS: ReadonlySet<Screen['kind']> = new Set<Screen['kind']>([
  'permission', 'plan approval', 'confirmation', 'login', 'trust', 'question', 'exit question', 'vendor notice', 'feedback survey',
]);

/**
 * Why a seat is blocked, from its screen, or null when the screen shows no block. `base` is the
 * word herdr (or, for a profile herdr cannot report, the screen) gives the seat. A wall that
 * names its own reason — out of tokens, a full context — stands whatever that word is; a plain
 * quota wall, a model fault and a repeated API error stand once the prompt is back (`quiet`) or
 * the word is already `blocked`; a dialog stands unless a turn is running.
 */
function blockedReason(screen: Screen, base: string): string | null {
  const quiet = base === 'idle' || base === 'done';
  const settled = quiet || base === 'blocked';
  if (screen.kind === 'rate limit') {
    const reset = screen.reset === null ? '' : `, resets ${screen.reset.kind} ${screen.reset.value}`;
    if (screen.reason !== undefined) return `${screen.reason}${reset}`;
    if (!settled) return null;
    return screen.reset === null ? 'quota, no reset time named' : `quota${reset}`;
  }
  if (screen.kind === 'provider error' && settled) {
    if (screen.reason === 'repeated-api-error') return `API Error ${screen.status ?? '?'} on repeated turns`;
    if (screen.reason === 'model') return 'model error';
    return base === 'blocked' ? 'provider error' : null;
  }
  if (DIALOG_KINDS.has(screen.kind) && base !== 'working') return `dialog (${screen.kind})`;
  if (base === 'blocked') return 'dialog';
  return null;
}

/** One live seat's STATE, read from herdr's word and its screen. `draft` is the age in seconds
 *  of a person's text in the box (null when no watch pass has recorded when it appeared), absent
 *  when the box holds none; `ownBox` names TeamCLI's own leftover, which reads `ready`. `odd` is
 *  a herdr word outside its own set, said in a note. */
type LiveState = {
  state: string;
  screen: Screen;
  draft?: number | null;
  ownBox: ReturnType<typeof ownBoxText>;
  odd?: string;
};

function liveStateOf(input: {
  cli: string;
  name: string;
  status: string;
  screenText: string | undefined;
  unsentSince: string | undefined;
  now: Date;
}): LiveState {
  const screen = readScreen(input.cli, input.screenText);
  const base = herdrUnreliable(input.cli) ? screenWord(screen) : input.status;
  const reason = blockedReason(screen, base);
  if (reason !== null) return { state: `blocked: ${reason}`, screen, ownBox: null };
  if (base === 'working') return { state: 'working', screen, ownBox: null };
  if (base === 'idle' || base === 'done') {
    if (screen.kind !== 'unsent') return { state: 'ready', screen, ownBox: null };
    // A box holding exactly a line TeamCLI typed is its own leftover (src/watch/own-box.ts): the
    // watch clears it, and it is never a person's draft.
    const ownBox = ownBoxText(input.cli, input.name, input.screenText);
    if (ownBox !== null) return { state: 'ready', screen, ownBox };
    const since = input.unsentSince === undefined ? NaN : Date.parse(input.unsentSince);
    const age = Number.isNaN(since) ? null : Math.max(0, Math.floor((input.now.getTime() - since) / 1000));
    return { state: `draft ${age === null ? '?' : wakeAge(age)}`, screen, draft: age, ownBox: null };
  }
  return {
    state: 'unknown',
    screen,
    ownBox: null,
    ...(base !== '' && base !== 'unknown' ? { odd: base } : {}),
  };
}

/** How a pass found a seat's pane. */
export type SeatBinding = {
  agent: HerdrAgent;
  /** `conversation`: herdr's `agent_session` is the one the registry (or the state's own copy)
   *  binds the seat to; `name`: herdr names the pane for the seat; `folder`: the pane runs the
   *  seat's CLI in the seat's own start folder, which no other seat shares; `workspace`: the
   *  pane stands in the workspace the state recorded for the seat. */
  by: 'conversation' | 'name' | 'folder' | 'workspace';
};

/**
 * Each seat's pane for this pass, bound by conversation first, then by herdr's name, then by
 * the seat's own start folder as the tie-break, then by its recorded workspace. A pane is bound
 * once. A pane herdr names for another seat of this team is never taken by a conversation, a
 * folder or a workspace: the name is that seat's.
 */
export function bindSeats(
  team: TeamFile,
  state: SessionState,
  live: Live,
  continuityIds?: ReadonlyMap<string, string | null>,
): Map<string, SeatBinding> {
  const bound = new Map<string, SeatBinding>();
  const taken = new Set<string>();
  const teamNames = new Set([...team.seats.map((seat) => seat.name), ...Object.keys(state.seats)]);
  const unnamed = (agent: HerdrAgent) => agent.name === null || agent.name === '';
  const foreign = (agent: HerdrAgent) => unnamed(agent) || !teamNames.has(agent.name as string);
  // A seat whose launch is recorded is tied by a folder or a workspace only on its own recorded
  // pane, and only where the restore proof `team up` adopts with holds there
  // (src/launch/restore-proof.ts): the two commands never disagree about a restored pane. A
  // seat with no recorded launch takes an unnamed pane, or one under a name the file does not
  // know, as the stray its rename puts right.
  const tieable = (seat: Seat, agent: HerdrAgent) => {
    const recorded = state.seats[seat.name];
    if (recorded?.launched === undefined) return foreign(agent);
    if (!unnamed(agent) || recorded.pane !== agent.pane) return false;
    const proof = restoreProofAt(seat, recorded, live, agent.pane, continuitySessionOf(continuityIds, seat.name, recorded.agent_session));
    return proof !== null && proof.kind !== 'none';
  };
  const bind = (seat: string, agent: HerdrAgent, by: SeatBinding['by']) => {
    bound.set(seat, { agent, by });
    taken.add(agent.pane);
  };
  for (const seat of team.seats) {
    const recorded = state.seats[seat.name];
    const conversation = continuitySessionOf(continuityIds, seat.name, recorded?.agent_session);
    if (conversation === undefined || conversation === '') continue;
    const found = live.agents.filter((agent) => !taken.has(agent.pane) && agent.session === conversation
      && (agent.name === seat.name || tieable(seat, agent)));
    if (found.length === 1) bind(seat.name, found[0] as HerdrAgent, 'conversation');
  }
  for (const seat of team.seats) {
    if (bound.has(seat.name)) continue;
    // herdr's own name is its word for the pane: it is taken whatever else this pass bound.
    const named = live.agents.find((agent) => agent.name === seat.name);
    if (named !== undefined) bind(seat.name, named, 'name');
  }
  // The start folder is a tie-break only where it is the seat's alone: a lobby or the team root
  // that several seats start in names none of them.
  const folders = new Map<string, number>();
  for (const seat of team.seats) {
    const folder = state.seats[seat.name]?.start_cwd;
    if (folder !== undefined) folders.set(folder, (folders.get(folder) ?? 0) + 1);
  }
  for (const seat of team.seats) {
    if (bound.has(seat.name)) continue;
    const folder = state.seats[seat.name]?.start_cwd;
    if (folder === undefined || folders.get(folder) !== 1) continue;
    const names = profileFor(seat.cli)?.processNames ?? [];
    const found = live.agents.filter((agent) => !taken.has(agent.pane) && tieable(seat, agent) && agent.cwd === folder
      && reportedAgentIsCli(agent.agent, seat.cli, names));
    if (found.length === 1) bind(seat.name, found[0] as HerdrAgent, 'folder');
  }
  // A workspace id is the weakest tie: a pane there that carries another conversation than the
  // seat's is not the seat's.
  for (const seat of team.seats) {
    if (bound.has(seat.name)) continue;
    const recorded = state.seats[seat.name];
    const workspace = recorded?.workspace;
    if (workspace === undefined) continue;
    const conversation = continuitySessionOf(continuityIds, seat.name, recorded?.agent_session);
    const found = live.agents.find((agent) => !taken.has(agent.pane) && tieable(seat, agent) && agent.workspace === workspace
      && (conversation === undefined || conversation === '' || agent.session === undefined || agent.session === conversation));
    if (found !== undefined) bind(seat.name, found, 'workspace');
  }
  return bound;
}

/**
 * Whether the process in a seat's pane is still the seat's, before a screen read is believed: the
 * gate `compare()` applies to a declared seat, in one place for the temporary branch and the
 * check's own reading. A pane back at its shell, or one running a process the record does not
 * name with no stored session showing continuity, is not the seat; a record with no identity
 * whose pane holds a bare shell is not either. Herdr unable to tell (`processes` null) keeps the
 * reading: there is no verdict to act on.
 */
export function paneShowsSeat(
  recorded: SeatState | undefined,
  agent: HerdrAgent,
  live: Live,
  recordedSession: string | undefined = recorded?.agent_session,
): boolean {
  const processes = live.processes?.[agent.pane] ?? null;
  const verdict = seatProcessVerdict(recorded?.launched, processes);
  const continuity = replacedSeat(verdict, {
    asked: true,
    namedOnPane: recorded?.pane === agent.pane,
    recordedSession,
    liveSession: agent.session,
  });
  if (continuity !== 'restored' && (verdict === 'gone' || verdict === 'replaced')) return false;
  if (recorded !== undefined && !recorded.launched && paneHoldsShell(processes)) return false;
  return true;
}

/**
 * The team's registry record, read the way a plain-seat send reads it (`resolveTarget` in
 * src/send/resolve.ts): by the id its root keys, then by its own name, then by its session; a
 * class two records answer stops the walk rather than falling through to another spelling.
 * Null when the store holds none — the send then takes the file's own seat, with no recorded
 * address.
 */
export function registryTeamOf(home: string, root: string, team: TeamFile): TeamRecord | null {
  for (const key of [teamIdOf(root), team.project, team.session]) {
    const found = findTeams(home, key);
    if (found.length > 0) return found.length === 1 ? (found[0] as TeamRecord) : null;
  }
  return null;
}

/**
 * The agent record a plain-name send resolves for a seat of this team, over one read of the
 * team's registry record: the record's own keys, then the seat's line in it. Null when either
 * read finds nothing — the send then takes the file's own seat, with no recorded address.
 */
export function seatRecordsOf(home: string, root: string, team: TeamFile): (seat: string) => Agent | null {
  const record = registryTeamOf(home, root, team);
  if (record === null) return () => null;
  const keys = [teamIdOf(record.root), record.project, record.session];
  return (seat) => seatAgent(home, keys, seat);
}

/** One seat's socket leg as the send's own readings see it: the row's word, and the evidence
 *  behind it, kept so a caller can say why a send would skip the socket rather than only that it
 *  would. */
export type SocketLeg = {
  /** The word a status row carries: `socket` only while a send would dial. */
  reach: 'socket' | 'typed';
  /** The gate's reason a send would not dial (`socketIneligibleReason`'s words), or null. */
  gate: string | null;
  /** The address choice a send would make (`socketAddressOf`), or null when it finds none. */
  address: SocketAddress | null;
  /** The launch-effective declaration both readers read. */
  declaration: InboundDeclaration;
  /** The held-frame reason a send would skip on, or null. */
  held: string | null;
  /** Whether the socket the address names is old enough for the declaration (`inboundIsLive`). */
  live: boolean;
};

/**
 * One seat's socket leg, read by the send's own gate and address choice — the one reading
 * `team status`'s reach column and `team check`'s skipped-socket finding both make. The identity
 * is the one a plain-name send resolves: the seat's agent record when the team has a registry
 * record, else the file's own line; a temporary seat has no line, so its record is its whole
 * identity and its declaration is read with no launch, exactly as the send reads it. The store
 * and the snapshot are the caller's, so both readers must pass the same ones.
 */
export function socketLegOf(input: {
  seat: string;
  /** The file's line, when it declares the seat. */
  declared: Pick<Seat, 'cli' | 'launch' | 'inbound'> | undefined;
  /** The agent record a plain-name send resolves, or null. */
  agent: Agent | null;
  /** The pane's process identity as the live read found it, or null where it could not read it. */
  processes: PaneProcesses | null;
  /** The receiving team's state folder, for the generated settings file and the held-frame mark. */
  dir: string;
  /** The receiving team's root, for a relative script in the launch line. */
  root: string;
  session: string;
  sockets: string | readonly string[];
}): SocketLeg {
  const declaration = declaredInboundOf({
    dir: input.dir,
    root: input.root,
    session: input.session,
    seat: input.seat,
    ...(input.declared?.launch !== undefined ? { launch: input.declared.launch } : {}),
  });
  const held = socketHeldReason(readHeldSocket(heldSocketPath(input.dir, input.session, input.seat)), declaration);
  // The recorded address is the one the send reads the pane for in this session; a record that
  // names another session leaves the walk with the pane's own discovery.
  const recorded = input.agent !== null && input.agent.reach.session === input.session ? input.agent.reach.address : null;
  const address = socketAddressOf(recorded, input.processes, input.sockets);
  const gate = socketIneligibleReason(input.agent?.cli ?? input.declared?.cli ?? '', input.declared?.inbound, declaration, held);
  const live = address !== null && address.kind === 'path' && inboundIsLive(declaration, address.path);
  return { reach: gate === null && live ? 'socket' : 'typed', gate, address, declaration, held, live };
}

// Compares the file and the state with the live session. Pure over what is handed in, but for
// one probe: a seat reads `socket` only while the session's socket file is really there, so the
// filesystem decides that word. `watch` is the watch values in force — the live file's under a
// verified standing, the defaults under none — so the verdict reads one object. `trust` is
// whether the owner's live grant turns trust answering on for this team: the caller passes
// `dialogsTrustInForce`, so the repair line offers `team answer` only while the setting is on.
// `daemon` is the caller's daemon reading, when it made one: the watch note uses it so a record
// left behind by a daemon that has since stopped is never printed as the current watch.
export function compare(
  team: TeamFile,
  session: string,
  state: SessionState,
  live: Live,
  now: Date = new Date(),
  watch: TeamFile['watch'] = team.watch,
  sockets: string | readonly string[] = defaultSocketsDirs(),
  trust = false,
  signing?: ReadonlyMap<string, { model: string; version: string; cli?: string; launch?: string }>,
  continuityIds?: ReadonlyMap<string, string | null>,
  route?: ReachRoute,
  daemon?: WatchDaemonReading,
  queuedDrops?: ReadonlySet<string>,
  /** The daemon health reading says this session's hosted watch is running: the same phase the
   *  status note `watch: running in the daemon` reports. A session with no pane-watch record is
   *  not missing a watch while that is true. */
  hostedWatchRunning = false,
  /** The repair a missing or stale watch names, from the caller's daemon reading
   *  (`watchRepairOf`); absent, the generic one. */
  watchRepair: string = WATCH_MISSING_REPAIR,
): Comparison {
  const rows: Row[] = [];
  const differences: Difference[] = [];
  const notes: string[] = [];
  const claimed = new Set<string>();
  const labels = new Map(live.workspaces.map((workspace) => [workspace.id, workspace.label]));
  // Each seat's pane for this pass, by conversation, name, own folder or recorded workspace.
  const bindings = bindSeats(team, state, live, continuityIds);
  for (const binding of bindings.values()) claimed.add(binding.agent.pane);
  const anyRunning = bindings.size > 0;

  for (const declared of team.seats) {
    const binding = bindings.get(declared.name);
    const agent = binding?.agent;
    const recorded = state.seats[declared.name];
    const priorSeat: Seat = recorded?.model && recorded?.version && recorded?.launch_line && recorded.launch_line !== declared.launch
      ? {
          ...declared,
          model: recorded.model,
          version: recorded.version,
          display: defaultLabel(recorded.model, recorded.version),
          ...(recorded.effort ? { effort: recorded.effort } : {}),
          launch: recorded.launch_line,
        }
      : declared;
    const registered = signing?.get(declared.name);
    const seat: Seat = registered
      ? { ...priorSeat, model: registered.model, version: registered.version, display: defaultLabel(registered.model, registered.version) }
      : priorSeat;
    const seatId = recorded?.id ?? state.retained_seats?.[seat.name]?.id;
    const idField = seatId ? { id: seatId } : {};
    if (agent && binding) {
      const processes = live.processes?.[agent.pane] ?? null;
      const verdict = seatProcessVerdict(recorded?.launched, processes);
      // A pane back at its shell holds no CLI: the seat exited, whatever bound it here.
      if (verdict === 'gone') {
        const found = notLaunched(seat, agent.pane, live.screens[agent.pane]);
        rows.push({ ...found.row, ...idField });
        differences.push(found.difference);
        if (found.note) notes.push(found.note);
        continue;
      }
      // The registry's binding speaks for the seat where a record exists; the state's own copy
      // is the fallback only for a seat no record covers.
      const recordedSession = continuitySessionOf(continuityIds, declared.name, recorded?.agent_session);
      const continuity = replacedSeat(verdict, {
        asked: true,
        namedOnPane: recorded?.pane === agent.pane,
        recordedSession,
        liveSession: agent.session,
      });
      // A process TeamCLI did not launch is still the seat while its conversation is the seat's,
      // or while the pane bound to it runs the seat's own CLI: herdr resuming a pane after a
      // restart puts a new process there and keeps the seat. How the process started is launch
      // history, for `team status --seat`. Only a pane whose CLI is another one is not read.
      const cliOnPane = agent.agent === null || agent.agent === ''
        || reportedAgentIsCli(agent.agent, seat.cli, profileFor(seat.cli)?.processNames ?? []);
      if (verdict === 'replaced' && continuity !== 'restored' && binding.by !== 'conversation' && !cliOnPane) {
        const found = cannotTie(seat, agent.pane, live.screens[agent.pane], team, recorded?.pane === agent.pane,
          restoreProofAt(seat, recorded, live, agent.pane, recordedSession, route === undefined ? undefined : restoreWorktreeOf(team, route.root, state, seat.name)));
        rows.push({ ...found.row, ...idField });
        if (found.difference) differences.push(found.difference);
        if (found.note) notes.push(found.note);
        continue;
      }
      // A process team did not launch: its channel flag is unproven.
      if (verdict === 'replaced') {
        const unproven = channelPushUnprovenNote(seat, team);
        if (unproven !== undefined) notes.push(unproven);
      }
      // The pane is the seat's by its conversation, folder or workspace, and herdr has lost the
      // seat's name for it. A recorded launch on its own pane that the restore proof holds is
      // re-tied by `team up` (name and records both); any other is put right by the rename.
      if (agent.name !== seat.name) {
        const proof = recorded?.launched === undefined ? null
          : restoreProofAt(seat, recorded, live, agent.pane, recordedSession, route === undefined ? undefined : restoreWorktreeOf(team, route.root, state, seat.name));
        differences.push(proof !== null && proof.kind !== 'none'
          ? {
              what: `${seat.name} was restored by the terminal host; its pane holds the seat's ${proof.kind === 'session' ? 'conversation' : 'declared CLI'} — team up re-ties it`,
              repair: 'team up',
              needs: 'approve',
            }
          : {
              what: `${seat.name}: the agent in ${agent.pane} is ${agent.name ? `named "${agent.name}"` : 'unnamed'}`,
              repair: herdrCommand(session, 'agent', 'rename', agent.pane, seat.name),
            });
      }
      // A ready seat with no identity is not relaunched by `up` when its model differs. A seat
      // still at launch is: `up` finishes it, so that repair stays `team up`. A bare shell is
      // not finished at any stage: there is no CLI to resume.
      const noIdentity = recorded !== undefined && !recorded.launched;
      const unidentified = noIdentity && recorded.stage === 'ready';
      const shell = noIdentity && paneHoldsShell(live.processes?.[agent.pane] ?? null);
      // A shell has no model to compare. Reading it would add an "unread" note beside the
      // repair that already says the pane runs no CLI.
      const model = shell ? seat.display : modelOf(seat, agent, live, differences, notes, team, unidentified, registered);
      if (seat.cli === 'codex' && agent.status !== 'working' && featureDialog(live.screens[agent.pane] ?? null)) {
        rows.push({ name: seat.name, ...idField, state: 'blocked: dialog (Codex settings)', model, pane: agent.pane,
          ...(recorded?.start_cwd ? { start_cwd: recorded.start_cwd } : {}) });
        differences.push({ what: `${seat.name}: Codex settings dialog`,
          repair: isLeadSeat(team, seat.name) ? relaunchRepair(team, seat.name, 'plain') : `team restart ${seat.name}` });
        continue;
      }
      const waitedOn = waitingView(
        seat.name,
        recorded,
        trust,
        (team.orchestrator !== '' && seat.name === team.orchestrator)
          || (team.operator !== '' && seat.name === team.operator),
      );
      // A wait recorded at a provider error or a usage wall owes no answer: the screen that
      // caused it is gone once the pane draws a free prompt again. Seen 2026-11-16: an operator
      // read "waiting for owner (provider error)" for as long as the record stood, while its
      // pane sat at a ready prompt. The live reading wins there, and a note names the stale
      // record; a dialog that owes an answer (trust, permission, a question) keeps its row.
      const held = waitedOn !== null && !shell && passingWait(recorded?.waiting?.classification)
        && readScreen(seat.cli, live.screens[agent.pane]).kind === 'idle'
        ? null
        : waitedOn;
      if (waitedOn !== null && held === null) {
        notes.push(`${seat.name}: the recorded wait (${recorded?.waiting?.classification}) is over: its pane reads a ready prompt`);
      }
      if (held) {
        rows.push({
          name: seat.name,
          ...idField,
          state: held.state,
          stored: held.stored,
          model,
          pane: agent.pane,
          ...(recorded?.start_cwd ? { start_cwd: recorded.start_cwd } : {}),
        });
        differences.push(held.difference);
        if (seat.stopped) {
          differences.push({
            what: `${seat.name} is marked stopped in the file and is running`,
            repair: `team remove ${seat.name} --keep, or take "stopped: true" off the seat`,
          });
        }
        continue;
      }
      // No recorded process: a shell in this pane is not a seat `up` will relaunch, and it is
      // not shown idle. The repair is the one that works, never `team up`. A waiting record
      // was reported above; `up` resumes that into the pause, which has its own refusal.
      if (shell) {
        const found = unidentifiedShell(seat, agent.pane, team);
        rows.push({ ...found.row, ...idField, ...(recorded?.start_cwd ? { start_cwd: recorded.start_cwd } : {}) });
        differences.push(found.difference);
        continue;
      }
      const screenText = live.screens[agent.pane];
      const reading = liveStateOf({
        cli: seat.cli, name: seat.name, status: agent.status, screenText, unsentSince: recorded?.unsent_since, now,
      });
      const screen = reading.screen;
      const isUnsent = reading.draft !== undefined;
      // A person's draft is a difference only once it has sat past `unsent_after` while a drop
      // waits for the seat: a draft alone is the person's own business.
      const blockedUnsent = isUnsent
        && queuedDrops?.has(seat.name) === true
        && reading.draft !== null && reading.draft !== undefined
        && reading.draft >= watch.unsentAfter;
      if (reading.ownBox !== null) notes.push(`${seat.name}: its box holds ${ownBoxWords(reading.ownBox.kind)}; the watch clears it`);
      rows.push({
        name: seat.name,
        ...idField,
        state: `${reading.state}${seat.parked ? ', parked' : ''}`,
        model,
        pane: agent.pane,
        ...(recorded?.start_cwd ? { start_cwd: recorded.start_cwd } : {}),
      });
      if (reading.odd !== undefined) notes.push(`${seat.name}: herdr reports the status "${reading.odd}"`);
      if (seat.stopped) {
        differences.push({
          what: `${seat.name} is marked stopped in the file and is running`,
          repair: `team remove ${seat.name} --keep, or take "stopped: true" off the seat`,
        });
      }
      // A model mismatch on a record with no identity is repaired by abandon, not by resuming
      // the launch: `up` will not relaunch a pane it cannot prove is the seat's.
      const unidentifiedMismatch = unidentified && modelDiffers(seatModel(seat, screenText), seat);
      if (isUnsent && recorded?.stage === 'named' && !unidentifiedMismatch) {
        differences.push({
          what: `${seat.name}: its launch stopped at "named", and its input box holds a draft`,
          repair: 'the owner looks at it in the pane, then team up (it resumes the launch)',
          needs: 'approve',
        });
      } else {
        if (recorded && recorded.stage !== 'ready' && !unidentifiedMismatch) {
          // `team up` is the map's `owner-or-leads` row, so a lead runs this repair as well as the
          // owner; the difference is not counted among the owner's. A relaunch that closed its
          // seat and never reached ready leaves exactly this record, and the lead who watches the
          // team is the one who repairs it.
          differences.push({
            what: `${seat.name}: its launch stopped at "${recorded.stage}"`,
            repair: 'team up (it resumes the launch)',
            needs: 'approve',
          });
        }
        if (blockedUnsent) {
          differences.push({
            what: `${seat.name}: a draft has sat in its input box for ${reading.state.slice('draft '.length)} while a message waits for it`,
            repair: 'the owner looks at it in the pane; team types nothing there',
            owner: true,
          });
        }
      }
      if (screen.kind === 'permission' || screen.kind === 'trust') {
        // A permission prompt is the pane's lead's to answer, in the pane; a trust prompt stays
        // the owner's alone (its live `dialogs.trust` grant).
        differences.push(screen.kind === 'permission'
          ? {
              what: `${seat.name} waits at a permission prompt: its lead's to answer, or its owner's`,
              repair: 'its lead answers it in the pane',
              promptSeat: seat.name,
            }
          : {
              what: `${seat.name} waits at a trust prompt: the owner's to answer`,
              repair: 'the owner answers it in the pane',
              owner: true,
              promptSeat: seat.name,
            });
      }
      if (recorded?.rules === 'undelivered') {
        differences.push({
          what: `${seat.name}: its rules were not delivered`,
          repair: `team remove ${seat.name} --keep, then team add ${seat.name}`,
          needs: 'approve',
        });
      }
      continue;
    }
    if (seat.stopped) {
      rows.push({
        name: seat.name,
        ...idField,
        state: 'stopped',
        model: seat.display,
        pane: '-',
        ...(recorded?.start_cwd ? { start_cwd: recorded.start_cwd } : {}),
      });
      continue;
    }
    // The pane the state recorded for this seat, with no agent herdr lists under its name: the
    // pane is the seat only while the recorded process is still in it. One left holding its shell,
    // or one whose foreground CLI is not the recorded one, is not this seat — and it is not a
    // stray to rename: the launch ended, and only `up` puts a fresh one there.
    // A recorded pane another seat is bound to this pass is that seat's, never this one's.
    const held = recorded?.pane !== undefined && !claimed.has(recorded.pane) ? recorded.pane : undefined;
    const paneProc = held ? live.processes?.[held] ?? null : null;
    const verdict = seatProcessVerdict(recorded?.launched, paneProc);
    if (held && verdict === 'gone') {
      claimed.add(held);
      const { row, difference, note } = notLaunched(seat, held, live.screens[held]);
      rows.push({ ...row, ...idField });
      differences.push(difference);
      if (note) notes.push(note);
      continue;
    }
    if (held && verdict === 'replaced') {
      claimed.add(held);
      // Herdr lists no agent of this name: the pane is the seat only when the shared proof holds,
      // and the proof is what `team up` will read before it re-ties anything.
      const found = cannotTie(seat, held, live.screens[held], team, false,
        restoreProofAt(seat, recorded, live, held, continuitySessionOf(continuityIds, declared.name, recorded?.agent_session), route === undefined ? undefined : restoreWorktreeOf(team, route.root, state, seat.name)));
      rows.push({ ...found.row, ...idField });
      if (found.difference) differences.push(found.difference);
      if (found.note) notes.push(found.note);
      continue;
    }
    if (held && recorded && !recorded.launched && paneHoldsShell(paneProc)) {
      claimed.add(held);
      const found = unidentifiedShell(seat, held, team);
      rows.push({ ...found.row, ...idField, ...(recorded.start_cwd ? { start_cwd: recorded.start_cwd } : {}) });
      differences.push(found.difference);
      continue;
    }
    // A waiting record is read only of a pane that may still hold the seat: one that lost the
    // launched process reads `exited` or `unknown` above — never `waiting for owner`, and never
    // under the declared model for a replaced one.
    const waiting = held ? waitingView(seat.name, recorded, trust) : null;
    if (waiting && held) {
      rows.push({
        name: seat.name,
        ...idField,
        state: waiting.state,
        stored: waiting.stored,
        model: seat.display,
        pane: held,
        ...(recorded?.start_cwd ? { start_cwd: recorded.start_cwd } : {}),
      });
      differences.push(waiting.difference);
      continue;
    }
    rows.push({
      name: seat.name,
      ...idField,
      state: 'not running',
      model: seat.display,
      pane: '-',
      ...(recorded?.start_cwd ? { start_cwd: recorded?.start_cwd } : {}),
    });
    // A record that says the seat was launched, with the session itself up and no pane of it in
    // the host's list, is the restored session that came back without this seat: `up` relaunches
    // it, never a per-seat restart that would put a new pane somewhere else. With nothing running
    // no restore can be claimed, and a seat that was never launched keeps the line it always had.
    const didNotComeBack = live.running
      && recorded !== undefined
      && recorded.pane !== undefined
      && recorded.workspace !== undefined
      && recorded.launched !== undefined
      && (recorded.stage === 'ready' || recorded.stage === 'named');
    differences.push({
      what: didNotComeBack
        ? `${seat.name} was running and its CLI did not come back (the terminal host restored the session without it)`
        : `${seat.name} is in the file and is not running`,
      // With the session up, `team restart <seat>` is the per-seat repair the map admits to the
      // owner and the team's leads alike; `team add` is the owner's alone, and a lead that reads
      // this line must be handed a command it can run. With nothing running the session itself is
      // down, a lead cannot prove its pane, and the owner's `team up` is what starts it. A session
      // that came back without this seat is the exception: it is up, `team up` re-ties it, and a
      // lead at a pane of it may run that — the mark follows the command, not the absence of a seat.
      repair: didNotComeBack || !anyRunning ? 'team up' : `team restart ${seat.name}`,
      needs: 'approve',
      ...(didNotComeBack || anyRunning ? {} : { owner: true as const }),
    });
  }

  for (const [name, recorded] of Object.entries(state.seats)) {
    if (!recorded.temporary) continue;
    const idField = recorded.id ? { id: recorded.id } : {};
    const like = recorded.temporary.like;
    const likeSeat = team.seats.find((seat) => seat.name === like);
    const tempModel = recorded.model && recorded.version && (!likeSeat || recorded.model !== likeSeat.model || recorded.version !== likeSeat.version)
      ? `${defaultLabel(recorded.model, recorded.version)} (like ${like})`
      : `like ${like}`;
    const agent = live.agents.find((candidate) => candidate.name === name);
    if (agent) {
      claimed.add(agent.pane);
      const held = waitingView(name, recorded, trust);
      if (held) {
        rows.push({
          name,
          ...idField,
          state: held.state,
          stored: held.stored,
          model: tempModel,
          pane: agent.pane,
          ...(recorded.start_cwd ? { start_cwd: recorded.start_cwd } : {}),
        });
        differences.push(held.difference);
        notes.push(`${name} is temporary, until ${recorded.temporary.until}`);
        continue;
      }
      // The cli comes from the like-seat, as the model string does, and so does the pool a
      // temporary seat spends; a like-seat gone reads nothing.
      const likeCli = likeSeat?.cli ?? '';
      const reading = liveStateOf({
        cli: likeCli, name, status: agent.status, screenText: live.screens[agent.pane], unsentSince: recorded.unsent_since, now,
      });
      const tempScreen = reading.screen;
      rows.push({
        name,
        ...idField,
        state: `${reading.state}, temporary`,
        model: tempModel,
        pane: agent.pane,
        ...(recorded.start_cwd ? { start_cwd: recorded.start_cwd } : {}),
      });
      // A dialog the pane's scrollback still shows is not a prompt while the pane no longer
      // holds the seat's process: the same gate a declared seat's prompt row answers to. The
      // row's word above is unchanged — this decides only whether the screen is read as a
      // prompt the seat waits at.
      if (paneShowsSeat(recorded, agent, live) && (tempScreen.kind === 'permission' || tempScreen.kind === 'trust')) {
        differences.push(tempScreen.kind === 'permission'
          ? {
              what: `${name} waits at a permission prompt: its lead's to answer, or its owner's`,
              repair: 'its lead answers it in the pane',
              promptSeat: name,
            }
          : {
              what: `${name} waits at a trust prompt: the owner's to answer`,
              repair: 'the owner answers it in the pane',
              owner: true,
              promptSeat: name,
            });
      }
      notes.push(`${name} is temporary, until ${recorded.temporary.until}`);
    } else {
      differences.push({ what: `${name}: a temporary seat is recorded and is not running`, repair: `team remove ${name}` });
    }
  }

  for (const agent of live.agents) {
    if (claimed.has(agent.pane) || labels.get(agent.workspace) === watchLabel(team.project)) continue;
    differences.push({
      what: `${agent.name ?? `an unnamed ${agent.agent ?? 'agent'}`} (${agent.pane}) is running and is not in the file`,
      repair: 'add the seat to the file, or close it',
    });
  }

  for (const [task, worktree] of Object.entries(state.worktrees)) {
    if (worktree.setup === 'failed') {
      differences.push({ what: `worktree ${task}: its setup failed`, repair: `team worktree remove ${task}`, needs: 'approve' });
    }
  }

  // The watch the state records, as one line: where it runs, whose process it is once a pass has
  // recorded one, and how old its last heartbeat is. The difference below says when that is too
  // old; this note is what stands either way. A record left by a daemon that has since stopped
  // is not the watch now, and the note says so rather than printing the dead process as it.
  if (state.watch) notes.push(...watchNotes(state.watch, daemon, now));

  // A webhook row whose routine runs another CLI than the seat's own: the send never counts it
  // and the bus never posts to it, so the row is flagged where the lead reads the team.
  for (const seat of team.seats) {
    if (seat.stopped === true || seat.webhook === undefined) continue;
    const stray = strayWebhookOf(seat.webhook, seat.cli);
    if (stray !== null) {
      notes.push(`${seat.name}: its webhook runs as ${stray.target}, not as its ${stray.cli}; messages take the seat's own route, and the webhook row is not used (remove it, or point it at a routine that runs as ${stray.cli})`);
    }
  }

  if (live.running && anyRunning) {
    const beat = state.watch ? Date.parse(state.watch.heartbeat) : NaN;
    // A pane-watch record is one watch. The daemon's hosted watch for this session is the
    // other, and `up` writes no pane record once the daemon carries it. The gap is real only
    // when neither is running. The repair is the daemon's, not a pane `team watch`.
    if (!state.watch && !hostedWatchRunning) {
      differences.push({
        what: 'no watch has run for this session',
        repair: watchRepair,
        who: "the team's lead",
      });
    } else if (state.watch && !(now.getTime() - beat <= 2 * watch.interval * 1000)) {
      const minutes = Number.isFinite(beat) ? Math.round((now.getTime() - beat) / 60_000) : null;
      differences.push({
        what: `the watch's last pass was ${minutes === null ? 'never recorded' : `${pluralCount(minutes, 'minute')} ago`}`,
        repair: watchRepair,
        who: "the team's lead",
      });
    }
  }

  // How a send would reach each seat, read by the send's OWN readings: its gate
  // (`socketIneligibleReason` in src/send/inbound.ts) and its address choice (`socketAddressOf`
  // in src/send/address.ts). `socket` only while a send to the seat would be dialed: the
  // receiving session's launch-effective settings declare `crossSessionInbound: accept`, the team
  // file authorizes that route (its `inbound: accept`, or this build's generated settings file on
  // the line), its box holds no unconfirmed frame, and the address the walk would pick — the
  // registry's recorded one where the store holds it, else the pane's own socket — is live for
  // the declaration (`inboundIsLive`'s age check). `typed` for every other row: another CLI, a
  // launch whose files do not admit the frame, a pane that is gone or the terminal host could not
  // read, an address the walk would find stale, or a temporary seat no send can resolve. The
  // identity is the one a plain-name send resolves: the seat's agent record when the team has a
  // registry record, else the file's own seat. The store is the run's own resolved home (`home`,
  // or the default home when a caller left it out): an omission reads the default store, never an
  // empty one. A temporary seat has no file line, so its record is its whole identity and its
  // declaration is read with no launch — exactly the send's read.
  // Reading only the CLI and a pane socket promised the socket leg on launches the walk never
  // dialed and picked an address it would not; the two readers must agree on the same store and
  // the same snapshot. No extra terminal-host call: the reading is the row's own pane.
  if (route !== undefined) {
    const home = route.home ?? homedir();
    const agentOf = seatRecordsOf(home, route.root, team);
    for (const row of rows) {
      const declared = team.seats.find((seat) => seat.name === row.name);
      const temporary = declared === undefined && state.seats[row.name]?.temporary !== undefined;
      if (declared === undefined && !temporary) continue;
      const agent = agentOf(row.name);
      if (declared === undefined && agent === null) {
        // A temporary seat is not in the file: with no record behind it a send has no identity to
        // address and refuses, so there is no route to promise.
        row.reach = 'typed';
        continue;
      }
      row.reach = socketLegOf({
        seat: row.name,
        declared,
        agent,
        processes: live.processes?.[row.pane] ?? null,
        dir: route.dir,
        root: route.root,
        session,
        sockets,
      }).reach;
    }
  }

  return { rows, differences, notes };
}

/**
 * The watch note, or the facts that replace it. The record's own words stand while they are
 * true. A record a daemon host wrote (it carries the epoch fence) is not the current watch once
 * its process is gone, or while the live daemon does not host this root: the reading says what
 * the machine is doing now — the live daemon has this checkout in its own
 * record, or has not reached it yet — and names a dead process for what it is. Nothing here
 * rewrites a pane watch record, whose process is not a daemon's.
 */
function watchNotes(
  watch: NonNullable<SessionState['watch']>,
  daemon: WatchDaemonReading | undefined,
  now: Date,
): string[] {
  const beat = Date.parse(watch.heartbeat);
  const seconds = Number.isFinite(beat) ? Math.max(0, Math.round((now.getTime() - beat) / 1000)) : null;
  const age = seconds === null
    ? 'never recorded'
    : seconds < 120 ? `${seconds}s ago` : `${Math.round(seconds / 60)} min ago`;
  const where = watch.pane ? `pane ${watch.pane}` : 'pane not recorded';
  const whose = watch.pid !== undefined ? `pid ${watch.pid}` : 'pid not recorded yet';
  const record = `watch: ${where}, ${whose}, last heartbeat ${age}`;
  if (daemon === undefined || watch.pid === undefined || watch.epoch === undefined) return [record];
  // A live daemon that has not reached this root yet is a record that is not the current watch
  // either, even while the process it names still exists (a daemon restarted onto other roots).
  const notHosted = daemon.pid !== null && !daemon.hostsRoot;
  if (daemon.recordedPidAlive && !notHosted) return [record];
  const lines: string[] = [];
  if (notHosted) {
    // The first pass over the roots before this one is what holds it back, said only while one
    // is really running.
    lines.push(
      `root not yet hosted by daemon ${String(daemon.pid)}${daemon.firstPassRunning ? ' (first pass running)' : ''}`,
    );
  }
  if (!daemon.recordedPidAlive) lines.push(`watch record names a stopped daemon (pid ${String(watch.pid)})`);
  return lines;
}

// A pane that no longer holds the process team launched: no CLI at all, or a foreground CLI that
// is not the recorded one. The row and the difference read the same wherever the pane is found —
// a pane herdr still lists an agent in, and one the agent went with its CLI.
/** The restore proof for the seat's own recorded pane: the shared function `team up` adopts with,
 *  read here so the two commands cannot disagree about what "restored" means. Null when there is
 *  no record, or when the pane being read is not the pane the record names — another pane is
 *  another reading, and `up` adopts only the recorded one. */
function restoreProofAt(
  seat: Seat,
  recorded: SeatState | undefined,
  live: Live,
  pane: string,
  recordedSession: string | undefined,
  worktree?: RestoreWorktree,
): RestoreProof | null {
  if (!recorded || recorded.pane !== pane) return null;
  return restoreProof({
    ...(worktree === undefined ? {} : { worktree }),
    seat,
    recorded,
    agents: live.agents,
    process: live.processes?.[pane] ?? null,
    foreground: live.foreground?.[pane] ?? null,
    recordedSession,
    screen: live.screens[pane] ?? null,
  });
}

/** A program is in front and the stored session does not tie it to the launch. The repair is to
 *  look. `up` does not close this pane. */
/** The evidence this note rests on, and only that: the pane's process is not the one team
 *  launched, so it was not started from the seat's launch line, and the development-channel flag
 *  that line carries is not proven on it. Nothing here reads the live process's options or the
 *  client's channel capability, so the note never says the flag is missing or that push is off:
 *  herdr's own resume of a restored Claude pane is known to drop the flag (Claude Code then logs
 *  "not in --channels list"), and a process started by hand with the flag keeps it. The repair
 *  relaunches through the seat's own line, resuming its conversation; a lead's own seat is
 *  relaunched by another lead or the owner, never by itself. */
export function channelPushUnprovenNote(seat: Seat, team: TeamFile): string | undefined {
  if (seat.cli !== 'claude-code' || !channelLaunchEnabled(seat.launch)) return undefined;
  const repair = isLeadSeat(team, seat.name)
    ? `when it is idle, another lead or the owner runs team restart ${seat.name} --resume <its conversation id>`
    : `when it is idle, team restart ${seat.name} --resume <its conversation id>`;
  return `${seat.name}: channel push not confirmed: the process in its pane was not started from its launch line, so its channel flag cannot be checked (a terminal-host resume drops it); if messages reach it only at its next turn, ${repair}`;
}

function cannotTie(
  seat: Seat,
  pane: string,
  screen: string | undefined,
  team: TeamFile,
  namedOnPane: boolean,
  proof: RestoreProof | null = null,
): { row: Row; difference?: Difference; note?: string } {
  const found = cannotTieRow(seat, pane, screen, team, namedOnPane, proof);
  const pushOff = channelPushUnprovenNote(seat, team);
  if (pushOff === undefined) return found;
  return { ...found, note: found.note === undefined ? pushOff : `${found.note}; ${pushOff}` };
}

function cannotTieRow(
  seat: Seat,
  pane: string,
  screen: string | undefined,
  team: TeamFile,
  /** Herdr still names this seat on the pane the state recorded: `--abandon` is the form that
   *  takes that process. The flag without it only leaves the pane as it is. */
  namedOnPane: boolean,
  /** The shared proof, when it could be run on the pane this difference is about. */
  proof: RestoreProof | null = null,
): { row: Row; difference?: Difference; note?: string } {
  const running = runningModel(seat.cli, screen ?? '');
  const launcher = usesLauncher(seat);
  // The command that would actually run: a program in front is taken only by `--abandon`, and
  // only while herdr names the seat on the recorded pane. Where it does not, the repair is to
  // look, never a command that refuses.
  const repair = namedOnPane ? `team restart ${seat.name} --abandon` : 'look at the pane';
  const shown = running
    ? `${seat.name}: its pane runs ${running.model} ${running.version}; that process is not the one team launched`
    : undefined;
  const differs = running !== null && modelDiffers(running, seat);
  // No source this pass trusts reads the seat here: the state says to look at the pane, and the
  // model is the one the screen names, or the declaration marked unread.
  const row: Row = {
    name: seat.name,
    untrusted: true,
    state: 'unknown',
    model: running ? `${running.model} ${running.version}` : `${seat.display}?`,
    pane,
  };
  // The shared proof holds: the pane is the seat's own conversation, or — with no session id on
  // either side — the declared CLI alone in its workspace at an idle prompt. `team up` re-ties
  // the seat where it stands; the row is kept and the difference is the repair. The model, if it
  // differs, is reported once the seat is tied again.
  if (proof !== null && proof.kind !== 'none') {
    return {
      row,
      difference: {
        what: `${seat.name} was restored by the terminal host; its pane holds the seat's ${proof.kind === 'session' ? 'conversation' : 'declared CLI'} — team up re-ties it`,
        repair: 'team up',
        needs: 'approve',
      },
    };
  }
  // A model that is not the file's, or a launch line that names a launcher, is the report.
  // The row stays `-`: the declared model is not shown as the one running. Nothing starts the seat.
  if (differs || launcher) {
    // A lead's own seat is never restarted alone, and the whole-team restart is not the repair:
    // the note says what the process is, with no command that stops the team. An ordinary seat's
    // restart relaunches it in a fresh workspace, so it does not need this pane.
    if (isLeadSeat(team, seat.name)) {
      return {
        row,
        note: launcher && !differs
          ? `${seat.name}: started by a launcher; team cannot tell its process from the one it launched`
          : restoredProcessWhat(seat, running, launcher),
      };
    }
    return {
      row,
      difference: {
        what: restoredProcessWhat(seat, running, launcher),
        repair,
        ...(repair === 'look at the pane' ? {} : { needs: 'approve' as const }),
      },
    };
  }
  // The proof's reason, where it names something a reader can act on (another conversation,
  // another CLI, another pane); the generic tail only restates that the pane cannot be tied.
  return {
    row,
    difference: {
      what: proof !== null && proof.kind === 'none' && proof.specific === true
        ? `${seat.name}: ${proof.why}`
        : `${seat.name}: its pane holds a process this record cannot tie to the launch`,
      repair: 'look at the pane',
    },
    ...(shown ? { note: shown } : {}),
  };
}

/** What a pane team did not launch is doing: a model that is not the file's, a launcher the
 *  process is not, or both. */
function restoredProcessWhat(
  seat: Seat,
  running: { model: string; version: string } | null,
  launcher: boolean,
): string {
  const tail = 'the process in its pane is not the one team launched';
  const differs = running !== null && modelDiffers(running, seat);
  if (differs && running && launcher) {
    return `${seat.name} runs ${running.model} ${running.version}; the file says ${declaredModel(seat)}; its launch line starts a launcher; ${tail}`;
  }
  if (differs && running) {
    return `${seat.name} runs ${running.model} ${running.version}; the file says ${declaredModel(seat)}; ${tail}`;
  }
  return `${seat.name}: its launch line starts a launcher, and ${tail}`;
}

/** A pane back at its shell: the seat's CLI exited there. The model column keeps the declared
 *  one, as a seat with no pane does; nothing runs to read. */
function notLaunched(
  seat: Seat,
  pane: string,
  _screen: string | undefined,
): { row: Row; difference: Difference; note?: string } {
  return {
    row: { name: seat.name, state: 'exited', model: seat.display, pane },
    difference: {
      what: `${seat.name}: its pane runs no CLI (the CLI ended or the session was restored)`,
      // The same repair `up` makes: it closes the pane without typing and launches the seat
      // fresh. Admitted by the map's `up` row for the owner and the team's leads alike, so it is
      // not counted among the owner's.
      repair: 'team up',
      needs: 'approve',
    },
  };
}

/** The screen's model where the pane is not proven to be the seat: a wrapper's declaration is
 *  never shown as what such a pane runs, and the CLI's own default family is never read for the
 *  seat's other maker's model. */
function paneSeatModel(seat: Seat, screen: string | undefined) {
  return wrapperSeat(seat) ? null : seatModel(seat, screen);
}

function modelOf(
  seat: Seat,
  agent: HerdrAgent,
  live: Live,
  differences: Difference[],
  notes: string[],
  team: TeamFile,
  /** The seat's record has no process identity and is ready: the repair is abandon, then up. */
  unidentified: boolean,
  record: { cli?: string; launch?: string } | undefined,
): string {
  const screen = live.screens[agent.pane];
  // A registered seat carries its record's signing as its model and version here, so the
  // comparison is like for like: a wrapper's signed declaration against its banner, a bare
  // Claude Code launch against the Claude family its screen names — with the record's own cli
  // and launch as the provenance, never the file's. An unregistered seat has only the file's
  // declaration, so the display read stands.
  const running = record ? recordSignedModel(seat, record, screen) : seatModel(seat, screen);
  if (!running) {
    // A screen that names no model is never shown as though it had been read: the column keeps
    // the declared one — the registry's, the launch line's, or the file's — with a trailing `?`.
    return `${seat.display}?`;
  }
  // What the pane shows against what the file promises, effort included: the word the screen
  // prints is the observed one, and a screen printing none leaves the file's word standing —
  // the rule the label's own line follows — so only a word actually seen can differ from it.
  // When the file declares no effort, a seen word is not a drift. When only the effort drifts,
  // the line names the effort alone so it never echoes the model in another word order.
  const seen = observedEffort(seat.cli, screen);
  const modelDrifts = modelDiffers(running, seat);
  const effortDrifts = seen !== undefined && seat.effort !== undefined && seen !== seat.effort;
  if (!modelDrifts && !effortDrifts) return seat.display;
  const declared = declaredModel(seat);
  const observed = `${running.model} ${running.version}${seen ? ` ${seen}` : ''}`;
  const file = `${declared}${seat.effort ? ` ${seat.effort}` : ''}`;
  const detail = modelDrifts
    ? `running ${observed}, ${record !== undefined ? 'registry' : 'file'} says ${file}`
    : `effort ${seen}, file says ${seat.effort}`;
  differences.push(unidentified
    ? {
        what: `${seat.name}: ${detail}; its process was never recorded`,
        repair: unidentifiedRepair(team, seat.name),
        needs: 'approve',
        owner: true,
      }
    : {
        what: `${seat.name}: ${detail}`,
        repair: modelMismatchRepair(team, seat.name),
        needs: 'approve',
      });
  // The column is the running model's when that is what drifted; an effort alone does not
  // change it, the model on the pane is still the file's.
  return modelDrifts ? `${running.model} ${running.version} (file: ${seat.display})` : seat.display;
}

/** The model-mismatch repair. A lead cannot be removed, so it gets the same whole-team
 *  wording `up` prints (`relaunchRepair`). An ordinary seat keeps remove --keep, then add.
 *  Correcting the file and approving it is still a repair for either seat. */
function modelMismatchRepair(team: TeamFile, name: string): string {
  const command = isLeadSeat(team, name)
    ? relaunchRepair(team, name, 'plain')
    : `team remove ${name} --keep, then team add ${name}`;
  return `restart the seat on the file's model (${command}), or correct the file`;
}

/** A pane that holds only a shell, on a record that never stored the process team launched.
 *  `up` will not relaunch it. The row matches a gone pane; the repair does not name `team up`. */
function unidentifiedShell(
  seat: Seat,
  pane: string,
  team: TeamFile,
): { row: Row; difference: Difference } {
  return {
    row: { name: seat.name, state: 'exited', model: seat.display, pane },
    difference: {
      what: `${seat.name}: its pane runs no CLI and its process was never recorded`,
      repair: unidentifiedRepair(team, seat.name),
      needs: 'approve',
      owner: true,
    },
  };
}
