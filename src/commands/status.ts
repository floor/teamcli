import { readHistory } from '../send/history.ts';
import { modelDriftNotes } from '../send/model-drift.ts';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { relative, resolve } from 'node:path';
import { syncChildTimeout } from '../child.ts';
import { auditClientOp } from '../client/bundles.ts';
import { KEY_ISOLATION_LINE } from '../client/records.ts';
import { verifyClientUp } from '../client/up-grant.ts';
import { budgetsInForceOf, notInForce, watchInForceOf } from '../approve/approval.ts';
import { dialogsTrustInForce } from '../permissions/dialogs-trust.ts';
import { overridesInForceOf, type OverrideForce } from '../profiles/overrides.ts';
import { readArgs } from '../args.ts';
import { budgetLine, budgetTable, type BudgetRow } from '../budgets/table.ts';
import { recall } from '../budgets/readings.ts';
import { fileOwnerRefusal, isOwner, sessionOwnerRefusal, walkCaller } from '../caller.ts';
import type { DelegateSources } from '../delegate.ts';
import { devModeActive } from '../dev_mode.ts';
import { existsSync } from 'node:fs';
import { ownerSeatHelperPath, systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { readSecurityProfile, securityProfileLine, securityProfilePath } from '../security/profile.ts';
import { developmentModeNote, readDevelopmentMode } from '../development_mode.ts';
import { greenNotes, idleWorkNotes, readPendingGreen } from '../idle_work.ts';
import type { IdleWorkInput, IdleWorkReport, PendingGreenSlice } from '../idle_work.ts';
import { sendHostLine, sendHostStanding, type SendHostStanding } from '../host/standing.ts';
import { daemonHealth } from '../daemon/health.ts';
import type { DaemonHealth } from '../daemon/health.ts';
import { daemonDifferences, daemonNotes, daemonReading } from '../daemon/health_display.ts';
import { hostedWatchNotes, hostedWatchRunning, watchRepairOf } from '../daemon/watch_display.ts';
import { pendingGreenSlices } from '../tasks/green-slices.ts';
import { idleWorkReport } from '../watch/idle-work.ts';
import { MailPass } from '../watch/mail-pass.ts';
import { seatListingDirs, seatMailDirIn } from '../queue/mail-tree.ts';
import { wakeHoldOf } from '../watch/wake-limit.ts';
import { readCiWaits, realProbe, seatCiWait } from '../ci/wait-record.ts';
import { heldSendNotes } from '../send/held-reports.ts';
import { busStatusNotes } from '../bus/notes.ts';
import { currentTeam } from '../file/current.ts';
import { PROJECT_NAME } from '../file/sections/in_project.ts';
import { sshAncestry } from '../remote-main/ancestry.ts';
import { placedEntityMain, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { leftoverDifferences, leftoverNote } from '../file/team-config.ts';
import { isParseError } from '../file/load.ts';
import type { Problem, Seat, TeamFile } from '../file/types.ts';
import { entityGrantAdmits, readEntityCreateGrants } from '../grant.ts';
import { readWithPs } from '../caller.ts';
import { ownLaunchInFront } from '../launch/reboot-rebind.ts';
import { processStartOf } from '../watch/pane.ts';
import { agentList, agentListAsync, foregroundArgv0, PANE_WINDOW, paneProcessesOf, paneProcessInfo, paneProcessInfoAsync, paneRead, paneReadAsync, paneViewport, sessionRunning, sessionRunningAsync, sessionSnapshotAsync, workspaceList, workspaceListAsync, type HerdrAgent, type HerdrReadOptions, type HerdrSessionSnapshot, type HerdrWorkspace, type PaneProcesses } from '../herdr.ts';
import { readScreen } from '../watch/screen.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { wakePauseOf } from '../watch/wake-pause.ts';
import { isMainOrchestrator } from '../send/main-pane-fallback.ts';
import { emptySession, holdText, liveHold, liveProcs, pauseText, pidAlive, readState, type HoldRecord, type PauseRecord, type QueuedSwap, type SessionState } from '../state.ts';
import { keyFingerprint, keyState } from '../store/keys.ts';
import { approvalStanding, type Standing } from '../store/store.ts';
import { declaredUnreadAfter, unreadWindowSeconds, watchInForceWithPace, watchPaceOf } from '../watch/rhythm.ts';
import { unmanagedEndpointNotes } from '../launch/codex-endpoint.ts';
import { sandboxUnappliedNotes } from '../launch/grok-sandbox.ts';
import { unfinishedWebhookNotes, webhookDeliveryNotes } from '../bus/webhook-notes.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import { dropOnlySeatNotes } from './send.ts';
import type { PresenceObservation, SeatStateWord, StateSource } from '../labels/state.ts';
import { presenceChannelHealthy, presenceSeatsOf } from '../labels/presence.ts';
import { checkRulesFile, rulesFilePath } from '../launch/rules-file.ts';
import { rulesOf, rulesOriginOf, type RulesOrigin } from '../launch/rules.ts';
import {
  contextLine,
  hasJsonFlag,
  pluralCount,
  projectContextLine,
  renderDifferences,
  renderNotes,
  renderSummary,
  renderTable,
  summaryCounts,
  toJsonDifference,
  ttyStyle,
  writeJson,
  writeJsonError,
  type DifferenceSummaryCounts,
  type DifferenceWho,
  type OutputSchemaTag,
  type TtyStyle,
} from '../output/index.ts';
import { profileFor } from '../profiles/index.ts';
import { mayReadTeam } from '../read-gate.ts';
import { readTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { findAgent } from '../registry/agents.ts';
import { continuityIdsOf } from '../registry/resume.ts';
import { activeSeatsOf, realListSources, type ActiveSeatsSummary, type ListSources, type RosterSeat } from './list.ts';
import { realSources as realProjectSources, type ProjectSources, type ProjectView } from './projects.ts';
import * as projectRegistry from '../registry/projects.ts';
import { legacyDocumentWord, legacyOf } from '../status/legacy-words.ts';
import { conditionOfPresence, withPresenceSince, type SeatCondition } from '../status/seat-condition.ts';
import { conditionOfRow } from '../status/state-reading.ts';
import { limitContextOf } from '../quota/limit-reset.ts';
import { quotaSeat, accountQuotaHold, quotaRefusalOf } from '../quota/account-hold.ts';
import { APPROVAL_REPAIR, compare, orderAndAnnotateDifferences, rowGone, stateWordOf } from '../status/compare.ts';
import type { Comparison, Difference, Live, WatchDaemonReading } from '../status/compare.ts';
import { seatWakeReadingOf, unconfirmedPushNote, wakeAge, wakeCell, type SeatWake, type SeatWakeReading, channelNotProvenNote } from '../status/wake.ts';
import { queuedSwaps, swapLine } from '../swap/queue.ts';
import { observedEffort } from '../labels/observe.ts';
import { blindDifferences, renderSeatsTable, seatRegistryRows, type SeatRegistryRow } from './seats.ts';
import { readBacklogDepth, readQueueDepths, type QueueDepths } from '../queues.ts';
import { expiryPhrase } from '../client/duration-policy.ts';
import { waitOrStop } from '../wait.ts';
import { readWakeHold, readWakeResult, readWakeTry, wakeMarkAt, wakePath, wakeResultPath } from '../send/wake-marker.ts';
import { isIdleByDesignSeat, skipsAllTypedWakes } from '../send/idle-by-design.ts';

function typedWakeStatusReason(dropDir: string, oldestId: string | undefined, declared?: Seat): string {
  const dirs = seatListingDirs(dropDir);
  if (oldestId !== undefined) {
    for (const one of dirs) {
      const mark = wakeMarkAt(wakePath(one, oldestId));
      if (mark === null) continue;
      if (mark.state === 'sent') {
        return mark.evidence === 'typed-wake' || mark.evidence === 'typed' || mark.evidence === undefined
          ? `a typed wake was delivered at ${mark.at}, not yet read`
          : `a wake (${mark.evidence}) was recorded at ${mark.at}, not yet read`;
      }
      if (mark.state === 'blocked') {
        return `blocked at ${mark.at}${mark.screen ? ` (screen ${mark.screen})` : ''}`;
      }
      if (mark.state === 'reserved') {
        return `a wake attempt is reserved since ${mark.at}`;
      }
    }
  }
  const hold = readWakeHold(dropDir);
  if (hold !== null) {
    return `held: ${hold.reason} since ${hold.since}`;
  }
  if (oldestId !== undefined) {
    for (const one of dirs) {
      const retry = readWakeTry(one, oldestId);
      if (retry !== null) {
        return retry.reason ?? 'last wake retry did not deliver';
      }
    }
    for (const one of dirs) {
      const result = readWakeResult(wakeResultPath(one, oldestId), oldestId);
      if (result !== null) {
        return result.outcome === 'queued'
          ? `held: ${result.reason} since ${result.at}`
          : result.reason;
      }
    }
  }
  if (isIdleByDesignSeat(declared)) {
    return skipsAllTypedWakes(declared)
      ? 'watch and typed wakes are skipped (idle-by-design seat)'
      : `watch wakes are skipped (idle-by-design role: ${declared?.role ?? 'unknown'}); explicit team send wakes on demand`;
  }
  return 'no wake attempt recorded';
}

/** The machine-wide live reading `--project` takes: the sessions `team list --seats` lists, and
 *  the roster it reads for a running one. It is a slice of that command's own `ListSources`, so
 *  the project view reads live seats with the one reader and never a second one. */
export type ProjectLiveSources = Pick<ListSources, 'sessions' | 'roster'>;

// What `status` reads from outside the file and the state, so tests can stand in for it.
export type StatusSources = {
  live(session: string, team: TeamFile, state: SessionState): Live | null;
  branch(path: string): string | null;
  // The approval store's one snapshot, read once for the whole report: the
  // file's case, the watch and budget values in force, and the overrides all
  // derive from it, so no later read can disagree with the first.
  standing(root: string): Standing;
  now(): Date;
  /** The home whose store holds the override file and the key. Absent in a test that does not set one. */
  home?: string;
  /** Optional remote-main runner for `--machine <node> --team <team>` (tests override). */
  remoteRun?: RemoteMainRun;
  /** Set by `remote-main team-status` after verifying SSH ancestry, signed main record, and entity binding. */
  remoteMainRead?: true;
  /** The project registry, for `--project`. The real one when absent; a test stands in for it. */
  projects?: ProjectSources;
  /** The machine-wide live seat reading, for `--project`: the sessions `team list --seats` reads
   *  and each running session's roster, the same reader `team list --seats` uses. Absent, no
   *  session is read live and every one of them reads stopped. */
  list?: ProjectLiveSources;
  /** Waits between `--project --watch` passes; false ends the loop. Absent, the real wait. */
  wait?(seconds: number): Promise<boolean>;
  /** Whether a recorded process id names something still running, for the `team proc` note.
   *  The real reading when absent; a test stands in for it so no fixture depends on a pid. */
  alive?(pid: number): boolean;
  /** The approved pane's read gate's own reads; the real ones when absent. */
  gate?: DelegateSources;
  /** The idle-with-work snapshot, from the watch. Read-only; absent when no producer is wired, and
   *  a test stands in for it. */
  idleWork?(input: IdleWorkInput): IdleWorkReport;
  /** Ready-but-not-installed slices, from the green journal. Read-only; a test stands in for it. */
  pendingGreen?(dir: string): PendingGreenSlice[];
  /** The machine daemon's one health reading, probed once per run at this boundary. Absent in a
   *  test that does not stand one in, so its scenes read no socket. */
  daemonHealth?(home: string): Promise<DaemonHealth>;
  /** Whether this machine's send host runs, and why not. Absent: no line about it. */
  sendHost?(home: string): Promise<SendHostStanding>;
  /** The owner-seat credential store that confirms the security profile's signer; the system helper by default. */
  ownerSeatStore?: OwnerSeatKeyStore;
};

/** Seats with a drop still unread. Status names `blocked: unsent input` only for one of these
 *  whose box has held text past `unsent_after`. No home, or a folder that cannot be read, is
 *  no list: the row keeps its ordinary word. */
function queuedDropsOf(
  dir: string,
  root: string,
  session: string,
  home: string | undefined,
  team: TeamFile,
): ReadonlySet<string> | undefined {
  if (home === undefined) return undefined;
  try {
    const mail = new MailPass({ dir, root, session, home, lead: team.orchestrator });
    const names = new Set<string>();
    for (const seat of team.seats) {
      if (mail.unread(seat.name).length > 0) names.add(seat.name);
    }
    return names;
  } catch {
    return undefined;
  }
}

/**
 * The standing source against a home that is not the owner's real one — the
 * shipped command's own, and what a test or a scratch home stands in for.
 */
export function standingSource(home: string): StatusSources['standing'] {
  return (root) => approvalStanding(root, home);
}

/** The own-launch proof over the machine's process table: pids, births, parents and names only. */
const ownLaunch: NonNullable<Live['ownLaunch']> = (recorded, cli, processes) =>
  ownLaunchInFront({ cli, recorded, processes, startOf: processStartOf, readProcess: readWithPs });

export const realSources: StatusSources = {
  // The watch's own read-only snapshot, the same function its dispatcher uses, so who is idle and
  // what is takeable cannot differ between the two readers.
  idleWork: idleWorkReport,
  // The green journal's own pending reader, the same function the watch uses: a corrupt journal
  // throws, and the presentation names that read as refused rather than as no ready slice.
  pendingGreen: pendingGreenSlices,
  // The daemon's own health probe: it reads the state record and asks the socket once. It never
  // throws and never waits past its timeout, so an unreadable machine is a reading, not a crash.
  daemonHealth,
  sendHost: (home) => sendHostStanding(home),
  live(session, team, state) {
    const running = sessionRunning(session);
    if (running === null) return null;
    if (!running) return { running: false, agents: [], workspaces: [], screens: {} };
    const agents = agentList(session);
    const workspaces = workspaceList(session);
    if (!agents || !workspaces) return null;
    const screens: Record<string, string> = {};
    const processes: Record<string, PaneProcesses | null> = {};
    const foreground: Record<string, string[] | null> = {};
    // Every agent's pane, not only one whose name is a seat: a stray in a seat's workspace has a
    // screen too. A null screen is left out, and that pane is then unread.
    for (const agent of agents) {
      const declared = team.seats.find((s) => s.name === agent.name);
      if (declared?.human !== true) {
        const screen = paneRead(agent.pane, PANE_WINDOW, session);
        if (screen !== null) {
          screens[agent.pane] = screen;
          // A diagnostic only, never a cue to scroll or to admit a wake. Normal readable
          // screens need no extra host call; the daemon takes this from its existing snapshot.
          if (readScreen(declared?.cli ?? agent.agent ?? '', screen).kind === 'unknown') {
            const viewport = paneViewport(agent.pane, session);
            if (viewport !== undefined) agent.viewport = viewport;
          }
        }
      }
      // One process-info answers both maps: the pane's process identity (for the comparison
      // with the one the state recorded) and its foreground argv0 names (for the quota figure).
      const info = paneProcessInfo(agent.pane, session);
      processes[agent.pane] = paneProcessesOf(info);
      foreground[agent.pane] = foregroundArgv0(info);
    }
    // A recorded seat herdr no longer lists an agent for still has its pane standing where it was
    // launched: that pane is read too, so one left holding its shell is told apart from one that is
    // gone. Only a seat with a recorded process is read — one with no record is never compared.
    // The screen is the same read: a pane with no agent still has visible text, and a null leaves
    // the restored row with no note.
    for (const seat of team.seats) {
      if (seat.human === true) continue;
      const held = state.seats[seat.name];
      if (!held?.launched || !held.pane || held.pane in processes) continue;
      const info = paneProcessInfo(held.pane, session);
      processes[held.pane] = paneProcessesOf(info);
      foreground[held.pane] = foregroundArgv0(info);
      const screen = paneRead(held.pane, PANE_WINDOW, session);
      if (screen !== null) screens[held.pane] = screen;
    }
    return { running: true, agents, workspaces, screens, processes, foreground, ownLaunch };
  },
  branch(path) {
    try {
      return execFileSync('git', ['-C', path, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: syncChildTimeout(5_000),
      }).trim();
    } catch {
      return null;
    }
  },
  standing: standingSource(homedir()),
  now: () => new Date(),
  home: homedir(),
  projects: realProjectSources,
  list: realListSources(homedir()),
  wait: waitOrStop,
};

/** What one awaited whole-session read takes: the per-call kill, the loop's stop, the agent
 *  index to start at, and the watch clock's deadline for the read. */
export type AsyncLiveOptions = HerdrReadOptions & {
  /** The agent index the read starts at: a pass after a cut resumes where the last one stopped. */
  cursor?: number;
  /** The watch clock's epoch ms after which no further pane is read. */
  until: number;
  /** The watch clock `until` is measured on. Absent, the wall clock. */
  now?: () => number;
  /** The watch reached the end of one terminal-host read in this batch. */
  onRead?: () => void;
};

/** The terminal-host reads one awaited whole-session read is made of. The production set is
 *  the real commands; a test injects its own and reads the options each call was given. */
export type AsyncSessionReads = {
  snapshot?(session: string, options: HerdrReadOptions): Promise<HerdrSessionSnapshot | null>;
  running(session: string, options: HerdrReadOptions): Promise<boolean | null>;
  agents(session: string, options: HerdrReadOptions): Promise<HerdrAgent[] | null>;
  workspaces(session: string, options: HerdrReadOptions): Promise<HerdrWorkspace[] | null>;
  screen(pane: string, session: string, options: HerdrReadOptions): Promise<string | null>;
  /** The pane's `pane process-info` page, untouched: it answers both the process identity and
   *  the foreground names, so one read per pane feeds both maps. */
  processInfo(pane: string, session: string, options: HerdrReadOptions): Promise<unknown | null>;
};

export const realAsyncSessionReads: AsyncSessionReads = {
  snapshot: sessionSnapshotAsync,
  running: (session, options) => sessionRunningAsync(session, options),
  agents: (session, options) => agentListAsync(session, options),
  workspaces: (session, options) => workspaceListAsync(session, options),
  screen: (pane, session, options) => paneReadAsync(pane, PANE_WINDOW, session, options),
  processInfo: (pane, session, options) => paneProcessInfoAsync(pane, session, options),
};

export type AsyncLiveRead = {
  /** The session reading, or null when the session, its agents or its workspaces could not be
   *  read at all: the caller's own unread, never a cut. */
  live: Live | null;
  /** Where the next pass's pane reads resume: the agent the read stopped before, or the start
   *  when every pane was read. */
  next: number;
  /** True when the read stopped at its deadline or at the loop's stop before every pane. The
   *  panes it did not reach are unread, never absent, and the next pass resumes at `next`. */
  cut: boolean;
};

/**
 * The whole-session read, awaited: the same figures `realSources.live` takes, with one
 * `pane process-info` per pane answering both the process identity and the foreground names,
 * and the panes read in a rotation that resumes at `cursor`. The read stops at `until` (the
 * watch clock) or when the loop's stop aborts it; the panes it did not reach are left out of
 * `screens`, `processes` and `foreground` — unread, which the pass reports as unknown, never as
 * gone. A caller with no state reads no held pane: the watch passes none.
 *
 * `reads` is the terminal-host seam: the daemon and the CLI use the real commands, and a test
 * supplies its own so no scene talks to a live session.
 */
export async function liveAsync(
  session: string,
  team: TeamFile,
  options: AsyncLiveOptions,
  reads: AsyncSessionReads = realAsyncSessionReads,
): Promise<AsyncLiveRead> {
  const clock = options.now ?? Date.now;
  const call = (): HerdrReadOptions => ({
    timeoutMs: options.timeoutMs,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
  });
  const completedRead = (): void => {
    if (options.signal?.aborted !== true) options.onRead?.();
  };
  let snapshot: HerdrSessionSnapshot | null = null;
  if (reads.snapshot !== undefined) {
    snapshot = await reads.snapshot(session, call());
    completedRead();
    if (snapshot === null && (options.signal?.aborted === true || clock() >= options.until)) {
      return { live: null, next: options.cursor ?? 0, cut: true };
    }
  }
  if (snapshot === null) {
    const running = await reads.running(session, call());
    completedRead();
    if (running === null) return { live: null, next: 0, cut: false };
    if (!running) return { live: { running: false, agents: [], workspaces: [], screens: {} }, next: 0, cut: false };
    const agents = await reads.agents(session, call());
    completedRead();
    if (agents === null) return { live: null, next: 0, cut: false };
    const workspaces = await reads.workspaces(session, call());
    completedRead();
    if (workspaces === null) return { live: null, next: 0, cut: false };
    snapshot = { agents, workspaces };
  }
  const { agents, workspaces } = snapshot;
  const humanPanes = new Set(agents.filter((agent) => team.seats.some((seat) => seat.name === agent.name && seat.human === true)).map((agent) => agent.pane));
  const screens: Record<string, string> = {};
  const processes: Record<string, PaneProcesses | null> = {};
  const foreground: Record<string, string[] | null> = {};
  const start = agents.length === 0 ? 0 : Math.abs(options.cursor ?? 0) % agents.length;
  let next = start;
  let cut = false;
  for (let step = 0; step < agents.length; step += 1) {
    if (options.signal?.aborted === true || clock() >= options.until) {
      cut = true;
      break;
    }
    const at = (start + step) % agents.length;
    const agent = agents[at];
    if (agent === undefined) continue;
    next = (at + 1) % agents.length;
    if (Object.hasOwn(processes, agent.pane)) continue;
    if (!humanPanes.has(agent.pane)) {
      const screen = await reads.screen(agent.pane, session, call());
      completedRead();
      if (screen !== null) screens[agent.pane] = screen;
    }
    const info = await reads.processInfo(agent.pane, session, call());
    completedRead();
    processes[agent.pane] = paneProcessesOf(info);
    foreground[agent.pane] = foregroundArgv0(info);
  }
  return {
    live: { running: true, agents, workspaces, screens, processes, foreground, ownLaunch },
    next,
    cut,
  };
}

export const status: Command = (argv, io) => runStatus(argv, io, realSources);
export default status;

/**
 * The JSON shape printed by `team status --json`.
 * Format 1.
 */
export interface StatusJson {
  schema: OutputSchemaTag;
  format: 1;
  project: string;
  session: string;
  rows: Array<{
    name: string;
    id?: string | null;
    role?: string;
    /** `--all` only, like the registry's other fields: the seat's human name from the file, or
     *  null when it writes none. */
    nickname?: string | null;
    cli?: string;
    /** Deprecated, with `seen`: the words of before STATE became a closed set, for one build. */
    state: string;
    seen?: boolean;
    /** The table's STATE. */
    state_text: string;
    /** The seat's state for a machine (src/status/seat-condition.ts). */
    seat_condition: SeatCondition;
    model: string;
    effort?: string | null;
    effort_declared?: string | null;
    effort_running?: string | null;
    effort_mismatch?: true;
    last_active?: string | null;
    pane: string;
    reach?: import('../send/reach.ts').DeliveryReach;
    reach_reason?: string;
    screen_view?: { source: 'recent'; offset_from_bottom: number; viewport_rows: number };
    launch_line?: string | null;
    /** The seat's own reading (src/labels/state.ts), the table's STATE and SOURCE columns.
     *  `state` above keeps its published meaning — the comparison's phrase about the record. */
    seat_state?: SeatStateWord;
    seat_state_source?: StateSource;
    /** The native projection behind the reading, canonical word and provenance kept beside the
     *  legacy words; `live` false is last known, shown as itself. */
    seat_presence?: PresenceObservation & { seat_condition: SeatCondition };
    /** The projection exists but this build cannot read it: unknown, from presence. */
    seat_presence_unreadable?: true;
    /** Whether a message can reach the seat while it is idle, and the facts behind the class
     *  (src/status/wake.ts): the same reading the tables' WAKE column prints. */
    seat_wake?: SeatWake;
    /** Present, true, only where it applies: `unknown` past the blind threshold, which counts
     *  as not working (the table's `(blind)`). */
    blind?: true;
    /** `--all` only, like the registry's other fields: present when the seat's registry record
     *  carries the dev mark — a registration dev mode admitted wrote it. */
    dev_mode?: boolean;
    start_cwd?: string;
    queue_depth?: number | null;
  }>;
  /** Present with the queue reading: unclaimed items in the queue directory's backlog file. */
  queue_backlog?: number | null;
  notes: string[];
  /** The idle-with-work snapshot, when the watch provides one. */
  idle_work?: IdleWorkReport;
  /** Ready-but-not-installed slices, when the green journal was read. */
  green_slices?: PendingGreenSlice[];
  /** Why the green journal could not be read; never rendered as an empty list. */
  green_notice?: string;
  differences: Array<{
    what: string;
    repair: string;
    who: DifferenceWho;
  }>;
  summary: DifferenceSummaryCounts;
  notice: string | null;
  /** Present when the file names an account, or a reading is stored. */
  budgets?: BudgetRow[];
  /** Present while a hold stands and has not lapsed (`team hold`). */
  hold?: HoldRecord;
  /** Present while the team is paused (`team pause`), with its stop points. */
  pause?: PauseRecord;
  /** The live records of `team proc`, present only when the session's seats hold some. */
  procs?: Array<{
    name: string;
    by: string;
    at: string;
    pid?: number;
    note?: string;
  }>;
  /** The swaps the project waits on (`team swap`), one entry per seat, in seat order. */
  swaps?: Array<{
    seat: string;
    swap: QueuedSwap;
  }>;
}

export const USAGE = `Usage: team status [--session <name>] [--file <path>] [--project <name>] [--all] [--json]
       team status --project <name> --watch
       team status --machine <node> --team <team> [--json]
       team status --client <grant-file> --key <client-key> [--team <team>] [--json]

The --client form is for a client with no terminal that the owner signed a bundle grant carrying status for (team grant --client <id> --entity <entity> --public-key <file> --team <team> --bundle observer --request): it reads that one team, as signed, and nothing else. It changes nothing and never prompts.

Exits 0 when the session agrees with the file (or the project is listed), 1 when it differs or is refused, 2 when the invocation, team file, or herdr can't be read.
`;

/** The invocation problems the client form owns, or null: its grant and its key come together, and
 *  it reads the one team its grant names, so nothing that aims elsewhere rides with it. */
function clientInvocationProblem(args: ReturnType<typeof readArgs>): string | null {
  const client = args.values.client !== undefined;
  const machine = args.values.machine !== undefined;
  if (client && machine) return '--client and --machine cannot be used together';
  if (machine) {
    if (args.values.team === undefined || !PROJECT_NAME.test(args.values.team)) {
      return '--machine needs --team <team>: team status --machine <node> --team <team> [--json]';
    }
    if (args.values.key !== undefined || args.values.file !== undefined || args.values.session !== undefined || args.values.project !== undefined || args.flags.has('all') || args.flags.has('watch')) {
      return '--machine reads one remote team: only --team and --json are accepted beside --machine';
    }
    return null;
  }
  if (client && args.values.key === undefined) return '--client needs --key <client-key-file>';
  if (!client && args.values.key !== undefined) return '--key belongs to the --client form: team status --client <grant-file> --key <client-key-file>';
  if (!client && args.values.team !== undefined) return '--team belongs to the --machine or --client form: team status --machine <node> --team <team>';
  if (client && (args.values.file !== undefined || args.values.session !== undefined || args.values.project !== undefined || args.flags.has('all') || args.flags.has('watch'))) {
    return '--client reads the one team its grant names: --file, --session, --project, --all and --watch are the owner\'s and take no --client';
  }
  return null;
}

export async function runStatus(argv: string[], io: Io, sources: StatusSources): Promise<number> {
  const out = cleanedIo(io);
  // The store folder every registry read of this run resolves under: the sources' own when they
  // name one, else the caller's home. Resolved once, so the reach column and the other readings
  // cannot read different stores — an omitted home is the default store, never an empty one.
  const home = sources.home ?? homedir();
  const args = readArgs(argv, ['session', 'file', 'project', 'client', 'key', 'team', 'machine'], ['all', 'json', 'watch']);
  const json = hasJsonFlag(argv);
  const watching = args.flags.has('watch');
  // `--project` reads the project level instead of one team: the project's teams, from the
  // registry, wherever the run stands — no team file and no caller gate, the way `team projects`
  // reads. `--session` and `--file` name one team's readings and do not apply beside it.
  const beside = args.values.project !== undefined && (args.values.session !== undefined || args.values.file !== undefined);
  const clientProblem = args.error === undefined && args.rest.length === 0 ? clientInvocationProblem(args) : null;
  // `--watch` refreshes the project reading alone: it has no single team to redraw and no
  // document to keep stable, so those two shapes are refused before anything outside is read.
  const watchProblem = watching
    ? args.values.project === undefined
      ? '--watch needs --project <name>'
      : json ? "--watch and --json can't be used together" : null
    : null;
  if (args.error || args.rest.length || beside || clientProblem !== null || watchProblem !== null) {
    const why = args.error ?? (args.rest.length
      ? `unexpected "${args.rest[0]}"`
      : clientProblem ?? watchProblem ?? '--project reads the project; --session and --file name one team');
    if (json) {
      writeJsonError(io, 'status.invocation', plainText(why), null);
    } else {
      out.stderr(`team status: ${plainText(why)}\n${USAGE}`);
    }
    // exit: status.invocation
    return 2;
  }
  if (args.values.machine !== undefined) {
    const machine = args.values.machine;
    const teamName = args.values.team!;
    const main = placedEntityMain(home, io);
    if (main === null) {
      const msg = 'only the placed entity main orchestrator can read team status on another machine';
      if (json) writeJsonError(io, 'status.refused', msg, null);
      else out.stderr(`team status: ${msg}\n`);
      return 1;
    }
    const resolved = resolveAlarmSources(home, main.entity, sources.now());
    if (!resolved.ok) {
      if (json) writeJsonError(io, 'status.refused', resolved.why, null);
      else out.stderr(`team status: ${plainText(resolved.why)}\n`);
      return 1;
    }
    const node = resolved.nodes.find((one) => one.node === machine);
    if (node === undefined) {
      const msg = `machine "${machine}" is not listed in alarm-sources for entity ${main.entity}`;
      if (json) writeJsonError(io, 'status.refused', msg, null);
      else out.stderr(`team status: ${msg}\n`);
      return 1;
    }
    return reportRemote(io, 'status', node.node, (sources.remoteRun ?? realRemoteMainRun)(node.target, [
      'team-status', '--entity', main.entity, '--as', `${main.seat}@${main.team}`, '--from-machine', main.machine,
      '--team', teamName, ...(json ? ['--json'] : []),
    ], ''));
  }
  // The client form: a bundle grant the owner signed for ONE team at ONE folder, proven by the
  // client's own key. It is verified whole, before any file is read, and then the run reads that
  // folder alone and writes nothing but its audit line. It is the read gate's second door, never a
  // second gate: every other caller goes through the gates below, unchanged.
  let clientRead = false;
  if (args.values.client !== undefined) {
    if (!json) out.stderr(`${KEY_ISOLATION_LINE}\n`);
    const at = sources.now();
    const verified = verifyClientUp({
      home,
      grantFile: resolve(io.cwd, args.values.client),
      keyFile: resolve(io.cwd, args.values.key!),
      cwd: io.cwd,
      ...(args.values.team !== undefined ? { team: args.values.team } : {}),
      now: at,
      op: 'status',

      io,    });
    if (!verified.ok) {
      const named = verified.identified;
      if (named !== null) auditClientOp(named.up.root, 'status', named.clientId, 'refused', `grant ${named.grantId}: ${verified.why}`, at);
      if (json) writeJsonError(io, 'status.client-refused', plainText(verified.why), null);
      else out.stderr(`team status: ${plainText(verified.why)}\n`);
      // exit: status.client-refused
      return 1;
    }
    auditClientOp(verified.root, 'status', verified.grant.clientId, 'authorized', `grant ${verified.grant.grantId} client ${verified.grant.clientId} team ${verified.grant.up.project} root ${verified.root} request ${verified.requestId}`, at);
    clientRead = true;
    // The folder is the grant's, whatever the caller's: from here every read is of that team.
    io = { ...io, cwd: verified.root };
    if (!json) out.stderr(`client grant ${verified.grant.grantId}: ${verified.grant.clientId} for team ${verified.grant.up.project} at ${verified.root}, ${expiryPhrase(verified.grant.expires)}\n`);
  }
  if (args.values.project !== undefined) {
    return projectReport(args.values.project, out, io, sources, json, watching);
  }
  // `--file` and `--session` are the owner's. The walk decides that before any file or session
  // is read, the same gate `worktree` and `watch` use. A plain folder's own seats need no flag:
  // `currentTeam` finds `.agents/team.yaml` in their folder. The one write on this path is the
  // `last_valid` copy, and only the owner's run keeps it.
  const walked = walkCaller(io);
  // A client or remote-main read is never the local owner, so `last_valid` is never written.
  const owner = !clientRead && !sources.remoteMainRead && isOwner(walked);
  if (args.values.file !== undefined) {
    const refusal = fileOwnerRefusal(io, args.values.file);
    if (refusal !== undefined) {
      if (json) {
        writeJsonError(io, 'status.file-owner', plainText(refusal), 'the owner runs `team status --file <path>` from a terminal outside herdr', 1, 'owner-only');
      } else {
        out.stderr(`team status: ${plainText(refusal)}\n`);
      }
      // exit: status.file-owner
      return 1;
    }
  }
  if (args.values.session !== undefined && !owner) {
    const refusal = plainText(sessionOwnerRefusal(walked));
    if (json) {
      writeJsonError(io, 'status.session-owner', refusal, 'the owner runs `team status --session <name>` from a terminal outside herdr', 1, 'owner-only');
    } else {
      out.stderr(`team status: ${refusal}\n`);
    }
    // exit: status.session-owner
    return 1;
  }

  // A team whose `{root}` this machine can no longer fill is still shown: status reads, never launches.
  const current = currentTeam(io.cwd, owner ? args.values.file : undefined, sources.now(), sources.home, owner, undefined, 'keep');
  if (!owner) {
    const read = current.ok && (clientRead || sources.remoteMainRead === true || mayReadTeam(current, io, sources));
    // A create-grant admits the seat whose own registry record it names to the read, for a team
    // whose root is under the granted paths: the same record `init` and `up` consult. It buys the
    // read alone — `--file` and `--session` above stay the owner's, and this run keeps no
    // `last_valid` copy. Asked only where the read gate has refused, and only when a record
    // exists, so a seat's own reading reads no clock for it.
    const granted = current.ok && !read
      && readEntityCreateGrants(home).length > 0
      && entityGrantAdmits(current.root, io, { home: sources.home, now: sources.now(), cwd: io.cwd });
    if (!current.ok || (!read && !granted)) {
      const ancestors = io.callerSources ? io.callerSources(undefined).ancestors() : null;
      const directRemote = (ancestors !== null && sshAncestry(ancestors).ok)
        || Boolean(io.env.SSH_CONNECTION || io.env.SSH_CLIENT || io.env.SSH_TTY);
      if (directRemote) {
        const msg = 'this team is not yours to read directly over SSH; a verified owner identity bound to this request is missing, and a terminal alone is insufficient; ask the entity main orchestrator to run `team status --machine <node> --team <team>`, or use an authorized one-team observer client grant';
        if (json) writeJsonError(io, 'status.not-yours', msg, 'team status --machine <node> --team <team>', 2);
        else out.stderr(`team status: ${msg}\n`);
      } else {
        out.stderr('team status: this team is not yours to read\n');
      }
      // exit: status.not-yours
      return 2;
    }
  } else if (!current.ok) {
    if (json) {
      const id = current.errors[0]?.message.includes('not inside a git repository')
        ? 'status.not-a-repo'
        : current.errors.some(isParseError)
          ? 'status.file-invalid'
          : 'status.file';
      const msg = current.errors.map((p) => `${p.line ? `team config line ${p.line}: ` : ''}${plainText(p.message)}`).join('; ');
      writeJsonError(io, id, msg, null);
    } else {
      printProblems(out, current.errors);
    }
    // exit: status.not-a-repo
    // exit: status.file
    // exit: status.file-invalid
    return 2;
  }
  const { team, root, dir } = current;
  if (!json && current.notice) out.stdout(`${plainText(current.notice)}\n`);

  const session = args.values.session ?? team.session;
  // The one read of the approval store: everything below derives from it.
  const standing = sources.standing(root);
  const overrides = sources.home ? overridesInForceOf(standing, team.project, root, sources.home) : emptyOverrides();
  for (const problem of overrides.problems) out.stderr(`team status: ${plainText(problem)}\n`);
  // The state is read before the world: the live read compares each pane with the process the
  // state recorded for the seat it holds.
  const whole = readState(dir);
  const state = whole.sessions[session] ?? emptySession();
  const live = sources.live(session, team, state);
  if (!live) {
    if (json) {
      writeJsonError(
        io,
        'status.herdr',
        "herdr doesn't answer; is it installed and running?",
        'start herdr and run `team status` again',
        1,
        undefined,
        current.notice ? plainText(current.notice) : undefined,
      );
    } else {
      out.stderr('team status: herdr doesn\'t answer; is it installed and running?\n');
    }
    // exit: status.herdr
    return 2;
  }
  const now = sources.now();
  // The team's hold first of all, the way it is the first thing a reader should know: a hold
  // past its `until` reads as none (`liveHold`), so neither the note nor the document carries
  // one that has lapsed. Read before the comparison below, whose held seats it marks.
  const hold = liveHold(whole, now);
  const budgets = budgetTable(budgetsInForceOf(standing, team), recall(whole.budgets), now.getTime());
  // The registry's binding per declared seat, read once for the comparison: a restored process
  // is proven by the record where one exists, and by the state's own copy where none does.
  const continuityIds = sources.home === undefined ? undefined : continuityIdsOf({
    home: sources.home,
    root,
    herdrSession: session,
    seats: team.seats,
    states: state.seats,
  });
  // One probe of the machine daemon for the whole run: the line below, the document's `daemon`
  // field, the comparison's watch note and the seats' presence qualification all come from the
  // same snapshot, so they cannot disagree. No second probe, no server, and no exit change — the
  // reading is a fact, not a verdict.
  const health = sources.daemonHealth === undefined
    ? null
    : await sources.daemonHealth(home);
  // Whether the seats' presence projections may be called live: only a fresh route verdict that
  // says serving and healthy for this session. Default closed — a persisted status word or a
  // health answer without a verdict proves nothing.
  const presenceHealthy = health !== null && presenceChannelHealthy(health, root, session, now);
  // The same fresh answer's per-seat verdicts: when the route carries them, a seat is live only
  // by its own serving entry whose sampled binding matches the seat state's recorded one.
  const presenceSeats = health === null ? undefined : presenceSeatsOf(health, root, session, now);
  // What that same snapshot proves about the recorded watch: the process it names is alive, and
  // a live daemon has this checkout in its own record or has not reached it yet. The liveness
  // probe is the caller's own seam, so no scene depends on a real pid.
  const recordedWatch = state.watch;
  const watchDaemon: WatchDaemonReading | undefined = health === null || recordedWatch?.pid === undefined
    ? undefined
    : {
        pid: health.state === 'running' ? health.pid : null,
        hostsRoot: health.roots.some((entry) => entry.root === root),
        firstPassRunning: health.roots.some((entry) => entry.firstPass?.running === true),
        recordedPidAlive: (sources.alive ?? pidAlive)(recordedWatch.pid),
      };
  const developmentDriftRepair = devModeActive(io, {
      ...(sources.home !== undefined ? { home: sources.home } : {}),
      entity: team.entity ?? null,
      team,
      root,
      now,
    });
  const comparison = compare(
    team, session, state, { ...live, limits: (name) => {
      const context = limitContextOf(dir, session, name, now.getTime());
      const seat = quotaSeat(root, session, team.seats.find((one) => one.name === name));
      const hold = accountQuotaHold(home, seat, now.getTime());
      return { ...context, refusal: () => quotaRefusalOf(home, seat, context.refusal?.()), ...(hold === undefined ? {} : { accountHold: hold }) };
    } }, now,
    watchInForceOf(standing, team),
    undefined,
    // The owner's live grant, read fresh: the `team answer` repair line appears only while the
    // team grant carries `dialogs.trust`.
    dialogsTrustInForce(home, root, now),
    sources.home === undefined ? undefined : new Map(team.seats.flatMap((seat) => {
      const agent = findAgent(sources.home!, { team: teamIdOf(root), seat: seat.name });
      return agent ? [[seat.name, { ...agent.signing, cli: agent.cli, launch: agent.launch }] as const] : [];
    })),
    continuityIds,
    // The reach column reads the same readings a send walks: its gate, and its address choice —
    // the run's resolved home, the store the seat's agent record (with its recorded socket) is
    // looked up under, the launch-effective settings and held-frame marks under the state folder,
    // and relative launch paths under the root.
    { dir, root, home },
    watchDaemon,
    queuedDropsOf(dir, root, session, home, team),
    health !== null && hostedWatchRunning(health, root, session, now),
    watchRepairOf(health),
    developmentDriftRepair,
    new Set(Object.keys(whole.seat_pauses ?? {})),
  );
  const queues = readQueueDepths(team, root, sources.home, Object.keys(state.seats).filter((name) => state.seats[name]?.temporary));
  const backlog = queues ? readBacklogDepth(team, root, sources.home) : null;
  const all = args.flags.has('all');
  // The registry rows carry each seat's own reading: `--all` renders them as the expanded
  // table, and every `--json` document carries the reading on each row whether `--all` is
  // there or not. Without either, nothing here is read.
  // The project's history, read once for every row's last proven wake and failure since: the
  // compact cell, the expanded table and the JSON rows all carry it.
  const history = sources.home === undefined ? undefined : (() => {
    const read = readHistory(team.project, root, sources.home);
    return read.ok ? read.entries : undefined;
  })();
  const registryRows = all || json
    ? seatRegistryRows(team, state, live, comparison, now, true, hold !== null, {
        ...(history === undefined ? {} : { history }),
        project: team.project, root, home: sources.home, stateDir: dir, session,
        presenceChannelHealthy: presenceHealthy,
        ...(presenceSeats === undefined ? {} : { presenceSeats }),
        wake: true,
      })
    : undefined;
  const registryByName = registryRows ? new Map(registryRows.map((item) => [item.name, item])) : undefined;
  const effortByName = new Map<string, { effort_declared: string | null; effort_running: string | null; effort_mismatch?: true }>();
  const declaredByName = new Map(team.seats.map((seat) => [seat.name, seat]));
  if (live.running && sources.home !== undefined) {
    comparison.notes.push(...dropOnlySeatNotes({ dir, root, home, session, team, seats: state.seats, now: sources.now, ...(live.processes === undefined ? {} : { processes: live.processes }) }));
  }
  for (const row of comparison.rows) {
    const seat = declaredByName.get(row.name);
    if (seat === undefined) continue;
    const running = row.untrusted === true || !live.running ? undefined : observedEffort(seat.cli, live.screens[row.pane]);
    if (seat.effort === undefined && running === undefined) continue;
    const mismatch = seat.effort !== undefined && running !== undefined && running !== seat.effort;
    effortByName.set(row.name, {
      effort_declared: seat.effort ?? null,
      effort_running: running ?? null,
      ...(mismatch ? { effort_mismatch: true } : {}),
    });
    // Compact status already reports drift through the model or effort difference. Keep the
    // separate declaration and reading in the expanded view and the structured row.
    if (all && !json) {
      const observed = running === undefined ? '' : `, running ${running}${mismatch ? ' (mismatch)' : ''}`;
      comparison.notes.push(`${row.name}: effort declared ${seat.effort ?? 'unset'}${observed}`);
    }
  }
  if (!live.running) comparison.notes.unshift(`the herdr session "${session}" is not running`);
  if (hold) comparison.notes.unshift(holdText(hold));
  // The pause stands above both: it is the one note that says why no seat takes work.
  const pause = whole.pause;
  if (pause) comparison.notes.unshift(pauseText(pause));
  // A seat paused on its own stands beside the team's record and says why it alone stays still;
  // the rest of the team is unaffected, so its line names the seat.
  const seatPauses = whole.seat_pauses ?? {};
  comparison.notes.unshift(...Object.entries(seatPauses)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([seat, record]) => `seat paused: ${seat} (${pauseText(record)})`));
  // The row says it too, inside its STATE: a paused seat takes no typed wake, so its mail waits
  // (src/watch/wake-pause.ts). A team-wide pause leaves the lead and the operator wakeable, as the
  // watch does.
  for (const row of comparison.rows) {
    if (rowGone(row.state)) continue;
    const exempt = row.name === team.orchestrator || row.name === team.operator || isMainOrchestrator(team, row.name);
    if (wakePauseOf(whole, row.name, exempt) === null) continue;
    row.state = `${row.state}, paused`;
    row.paused = true;
  }
  // The swaps this project waits on, in seat order: the same line `team swap` prints, so the
  // reading says what each one waits for before the proc records below.
  const swaps = queuedSwaps(whole);
  for (const [seat, held] of swaps) comparison.notes.push(`swap ${swapLine(seat, held, now)}`);
  // What the seats recorded with `team proc add`: one note per live process, read the same way
  // `team proc list` reads it — a record whose pid is gone is skipped here and left for the next
  // write to clear. The reading is the note and the document, one derivation for both.
  // `--json` is the one text not cleaned: the document carries each string as it was read, so the
  // rows here are raw, and the note below is cleaned where it is printed like every other note.
  const procs = liveProcs(state, sources.alive ?? pidAlive).map(([name, held]) => ({
    name,
    by: held.by,
    at: held.at,
    ...(held.pid !== undefined ? { pid: held.pid } : {}),
    ...(held.note !== undefined ? { note: held.note } : {}),
  }));
  for (const held of procs) {
    comparison.notes.push(`proc ${held.name}: ${held.by} since ${held.at}${held.pid !== undefined ? `, pid ${held.pid}` : ''}`);
  }
  // Dev mode is the local override, read from the caller's place: under it the approval and
  // overrides rows fold into quiet notes — a team running so does not take the owner step they
  // name — and the policy, not the variable, decides once a value governs. A machine record
  // stands above both, and its own line names the mode, the moment and the owner provenance.
  const machineMode = sources.home !== undefined ? readDevelopmentMode(sources.home) : null;
  const machineNote = machineMode === null ? null : developmentModeNote(machineMode);
  if (machineNote !== null) comparison.notes.push(machineNote);
  // The machine's send host, when the daemon runs one and it does not answer: its own last word.
  const hostLine = sources.home === undefined || sources.sendHost === undefined ? null : sendHostLine(await sources.sendHost(sources.home));
  if (hostLine !== null) comparison.notes.push(hostLine);
  // The owner-signed security profile: a relaxed one is said loudly on every status; a record that
  // does not verify is said too (strict then applies). No record, no line: strict is the default.
  if (sources.home !== undefined && existsSync(securityProfilePath(sources.home))) {
    comparison.notes.push(securityProfileLine(readSecurityProfile(sources.home, sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(sources.home)), now)));
  }
  // Idle with work and ready-but-uninstalled slices: one read each, notes only, no exit change.
  // The snapshot always exists once the watch provides one (the default local queue counts as a
  // source); the green read keeps a corrupt journal a named refusal rather than an empty list.
  const idleWork = sources.idleWork?.({
    root,
    team,
    state,
    live,
    now,
    ...(sources.home !== undefined ? { home: sources.home } : {}),
    // The project's records, not one session's: a paused team claims nothing and a seat holding
    // a queued swap is not an idle worker.
    pause: whole.pause ?? null,
    seatPauses: whole.seat_pauses ?? null,
    swaps: Object.keys(whole.swaps ?? {}),
  });
  if (idleWork !== undefined) comparison.notes.push(...idleWorkNotes(idleWork));
  comparison.notes.unshift(...heldSendNotes({ project: team.project, root, home, session, lead: team.orchestrator || team.operator }));
  comparison.notes.push(...busStatusNotes({
    root,
    alive: sources.alive ?? pidAlive,
    recorded: state?.bus,
    autostart: team.bus?.autostart !== false,
  }));
  const leftoverLine = leftoverNote(current.leftover);
  if (leftoverLine !== null) comparison.notes.push(leftoverLine);
  const green = sources.pendingGreen === undefined ? null : readPendingGreen(sources.pendingGreen, dir);
  if (green !== null) comparison.notes.push(...greenNotes(green));
  if (health !== null) {
    comparison.notes.push(...daemonNotes(health));
    // The hosted watches that same reading carries: one plain line per watched route, and a
    // blocked outbound gate said as blocked — never as enforcing.
    comparison.notes.push(...hostedWatchNotes(health, now));
  }
  const record = approvalAndOverrideRows(
    standing.kind === 'legacy' || standing.kind === 'refused' ? notInForce(standing) : null,
    overrides,
    developmentDriftRepair,
  );
  comparison.notes.push(...record.notes);
  // A Codex seat whose last launch fell back to an unmanaged line says so here, with the reason:
  // the fallback is a reading worth acting on, never a silent state.
  comparison.notes.push(...unmanagedEndpointNotes(team.seats, state));
  comparison.notes.push(...sandboxUnappliedNotes(team.seats, state));
  // A seat whose last webhook delivery did not arrive, in the same words `team check` prints.
  comparison.notes.push(...webhookDeliveryNotes(team.seats, state));
  // A send's webhook post left in flight with no bus serving the root to finish it: a reading,
  // never a delivered post.
  comparison.notes.push(...unfinishedWebhookNotes({ root, alive: sources.alive ?? pidAlive }));
  if (sources.home !== undefined) comparison.notes.push(...modelDriftNotes({
    dir, home: sources.home, root, session, team, live,
  }));
  comparison.differences = orderAndAnnotateDifferences([
    ...comparison.differences,
    ...protectedCheckouts(team, root, sources),
    // A team file left beside a registry team that says something else: never silent.
    ...leftoverDifferences(current.leftover),
    // `approve` is gone: a machine that never approved this file is the ordinary case now, not a
    // difference, and the reading exits 0 for it. A legacy record and one the verification refused
    // still say what they are — as rows, or under dev mode as the quiet notes above.
    ...record.differences,
    // The file's own rules files, only once a record exists for a launch to have written them.
    ...rulesFileDifferences(standing, team, root, sources.home, rulesOriginOf(current.source)),
    // A seat whose reading is blind — unknown past the blind threshold — counts as
    // not working, and is a must-fix here exactly as it is in `team check`.
    ...blindDifferences(team, state, live, comparison, now, hold !== null, {
      project: team.project, root, home: sources.home, stateDir: dir, session,
      presenceChannelHealthy: presenceHealthy,
      ...(presenceSeats === undefined ? {} : { presenceSeats }),
    }),
    // A daemon endpoint that failed is a difference, not only a note: it names the checkout,
    // its reason and its age, and status exits non-zero for it.
    ...(health !== null ? daemonDifferences(health, now) : []),
  ]);

  const visibleRows = all
    ? comparison.rows
    : comparison.rows.filter((row) => row.state !== 'stopped');

  // The seats whose box holds a person's draft: the stall note below says so beside the wait.
  const holdsText = new Set(visibleRows.filter((row) => stateWordOf(row.state) === 'draft').map((row) => row.name));

  // The compact table's wakeability reading, one read per row it shows. The expanded table gets
  // the same fact from `seatRegistryRows` (`wake: true` above), so the two can never disagree;
  // this path runs only where that table is not built.
  const compactReadings = all || json
    ? undefined
    : new Map<string, SeatWakeReading>(visibleRows.map((row): [string, SeatWakeReading] => {
      const declared = team.seats.find((one) => one.name === row.name);
      const recorded = state.seats[row.name];
      return [row.name, seatWakeReadingOf({
        dir,
        root,
        session,
        seat: row.name,
        team,
        ...(declared !== undefined ? { declared } : {}),
        ...(recorded !== undefined ? { state: recorded } : {}),
        ...(sources.home !== undefined ? { home: sources.home } : {}),
        lead: team.orchestrator,
        now,
        ...(history === undefined ? {} : { history }),
      })];
    }));
  const compactWake = compactReadings === undefined
    ? undefined
    : new Map<string, SeatWake>([...compactReadings].map(([name, reading]): [string, SeatWake] => [name, reading.wake]));

  // A row whose oldest drop has waited past its seat's unread window — the window the watch's
  // unread pass uses for that seat: the file's declared word, or the class's own default (ADR
  // message-path, D2). The cell's `!` marks a class nothing wakes while idle, and this line
  // says what the class means in the class's own words (`deliveryWords`), so the table and a
  // send's console line cannot promise different things. The line leads with the send's own
  // outcome words — `queued, not woken` — so a lead scanning status finds the stall by the same
  // word the send printed and the history line carries. The window is the watch's, paced exactly
  // as the check paces the same reading. A note only: `status` never fails the gate for it —
  // `check` does.
  if (compactReadings !== undefined) {
    const pace = watchPaceOf({ team, root, home: sources.home, standing, now });
    const declared = declaredUnreadAfter(watchInForceWithPace(standing, team, pace), pace);
    for (const [name, reading] of compactReadings) {
      const row = team.seats.find((one) => one.name === name);
      if (row?.human === true) continue;
      // A pushed message with no receipt past the channel's deadline is said, in its own words.
      const unconfirmed = unconfirmedPushNote(name, reading.wake);
      if (unconfirmed !== null) comparison.notes.push(unconfirmed);
      const notProven = channelNotProvenNote(name, reading.wake);
      if (notProven !== null) comparison.notes.push(notProven);
      if (reading.wake.missing_listener) comparison.notes.push(`${name}: ${reading.words}`);
      // A typed wake can find the composer busy, so its seat's stall is still reported.
      if (reading.wake.wakeable && reading.wake.class !== 'typed-wake') continue;
      const windowSeconds = unreadWindowSeconds(declared, reading.wake.class);
      const age = reading.wake.oldest_unread_seconds;
      if (age === null || age < windowSeconds) continue;
      const typed = reading.wake.class === 'typed-wake';
      const oldestId = reading.wake.unread_messages?.[0]?.id;
      const waits = typed
        ? typedWakeStatusReason(seatMailDirIn(dir, session, name), oldestId, row)
        : reading.words.replace(/^queued; /, '');
      const retry = reading.watchWake && !typed ? " the watch's typed retry has not delivered for it;" : '';
      const count = reading.wake.unread === null ? '' : `${String(reading.wake.unread)} unread; `;
      const holding = holdsText.has(name) ? 'its input box holds a draft; ' : '';
      comparison.notes.push(`${name}: queued, not woken — ${count}${holding}its oldest unread drop has waited ${wakeAge(age)}, past the ${String(windowSeconds)}s unread window;${retry} ${waits}`);
    }
  }

  // A typed wake line the `wake-limit` policy held back in the last hour, with the value in force
  // and the level it came from.
  for (const row of visibleRows) {
    const hold = wakeHoldOf(seatMailDirIn(dir, session, row.name), now.getTime());
    if (hold !== null) comparison.notes.push(`${row.name}: ${hold.words} held a wake line back at ${new Date(hold.at).toISOString()}`);
  }

  // A seat that handed CI to a watcher (`team wait ci`) is waiting on CI, not idle; a wait whose
  // watcher is gone is said as lost, so it never reads as a seat nobody woke.
  if (sources.home !== undefined) {
    const ciWaits = readCiWaits(sources.home);
    for (const row of visibleRows) {
      const ci = seatCiWait(sources.home, root, session, row.name, now.getTime(), realProbe, ciWaits);
      if (ci === null) continue;
      if (ci.state === 'waiting') {
        comparison.notes.push(`${row.name}: waiting on CI for #${String(ci.pr)} (${ci.repo}) since ${ci.since}`);
        if (!json && stateWordOf(row.state) === 'ready') row.state = row.state.replace(/^ready/, 'ready, waiting on CI');
      } else {
        comparison.notes.push(`${row.name}: the CI wait for #${String(ci.pr)} (${ci.repo}) was lost: its watcher stopped before CI ended; run team wait ci ${String(ci.pr)} again`);
      }
    }
  }

  const viewports = new Map((live?.agents ?? []).flatMap(agent => agent.name !== null && agent.viewport !== undefined
    ? [[agent.name, agent.viewport] as const] : []));
  for (const row of visibleRows) {
    const viewport = viewports.get(row.name);
    if (viewport !== undefined && viewport.offsetFromBottom > 0) {
      comparison.notes.push(`${row.name}: viewport scrolled up ${String(viewport.offsetFromBottom)} rows; status reads the live bottom`);
    }
  }
  if (json) {
    writeJson(io, 'team.status', {
      format: 1 as const,
      project: team.project,
      session,
      rows: visibleRows.map((row) => {
        // The expanded columns stay `--all`'s: without it `extra` is undefined and every field
        // the row published stands as it was. The reading below is every row's, `--all` or not.
        const found = registryByName?.get(row.name);
        const extra = all ? found : undefined;
        return {
          name: row.name,
          ...(extra ? { id: extra.id } : row.id ? { id: row.id } : {}),
          ...(extra ? { role: extra.role, nickname: extra.nickname ?? null, cli: extra.cli } : {}),
          // Deprecated, kept for one build: the words of before the closed set (legacy-words.ts).
          state: legacyDocumentWord(row),
          ...(legacyOf(row).seen === undefined ? {} : { seen: legacyOf(row).seen }),
          state_text: row.state,
          seat_condition: withPresenceSince(row.condition ?? conditionOfRow(row), found?.presence),
          model: row.model,
          ...(extra ? { effort: extra.effort, last_active: extra.last_active } : {}),
          ...effortByName.get(row.name),
          pane: row.pane,
          ...(row.reach === undefined ? {} : { reach: row.reach }),
          ...(row.reachReason === undefined ? {} : { reach_reason: row.reachReason }),
          ...(viewports.has(row.name) ? { screen_view: { source: 'recent' as const,
            offset_from_bottom: viewports.get(row.name)!.offsetFromBottom, viewport_rows: viewports.get(row.name)!.rows } } : {}),
          ...(extra ? { launch_line: extra.launch_line } : {}),
          ...(found ? { seat_state: found.state, seat_state_source: found.state_source } : {}),
          ...(found?.presence !== undefined ? { seat_presence: { ...found.presence, seat_condition: conditionOfPresence(found.presence) } } : {}),
          ...(found?.presence_unreadable === true ? { seat_presence_unreadable: true as const } : {}),
          ...(found?.wake !== undefined ? { seat_wake: found.wake } : {}),
          ...(found?.blind ? { blind: true as const } : {}),
          ...(extra?.dev_mode === true ? { dev_mode: true } : {}),
          ...(row.start_cwd ? { start_cwd: row.start_cwd } : {}),
          ...(queues ? { queue_depth: queues[row.name] ?? null } : {}),
        };
      }),
      ...(queues ? { queue_backlog: backlog } : {}),
      notes: comparison.notes,
      ...(idleWork !== undefined ? { idle_work: idleWork } : {}),
      ...(green?.kind === 'slices' ? { green_slices: green.slices } : {}),
      ...(green?.kind === 'refused' ? { green_notice: green.why } : {}),
      ...(health !== null ? { daemon: daemonReading(health) } : {}),
      differences: comparison.differences.map(toJsonDifference),
      summary: summaryCounts(comparison.differences),
      notice: current.notice ?? null,
      ...(budgets.length ? { budgets } : {}),
      ...(hold ? { hold } : {}),
      ...(pause ? { pause } : {}),
      ...(Object.keys(seatPauses).length > 0 ? { seat_pauses: seatPauses } : {}),
      ...(procs.length ? { procs } : {}),
      ...(swaps.length ? { swaps: swaps.map(([seat, swap]) => ({ seat, swap })) } : {}),
    });
  } else {
    const style = ttyStyle(io);
    const rendered = render(team, session, comparison, budgets, all ? registryRows : undefined, style, sources.home, queues, backlog, compactWake);
    if (style.enabled) {
      io.stdout(rendered);
    } else {
      out.stdout(rendered);
    }
  }
  // exit: status.agrees
  // exit: status.difference
  return comparison.differences.length ? 1 : 0;
}

export function emptyOverrides(): OverrideForce {
  return { profiles: [], differences: [], problems: [] };
}

export function overrideDrift(report: OverrideForce): Difference[] {
  return [
    ...report.differences.map((line): Difference => ({
      what: `the overrides differ from the stored copy: ${line}`,
      repair: APPROVAL_REPAIR,
      approval: true,
      owner: true,
    })),
    ...report.problems.map((problem): Difference => ({ what: problem, repair: 'fix the overrides file' })),
  ];
}

// The file's case as one row of its own, for a standing that still says something: a legacy
// record, or one the verification refused. No record on this machine is not one of those — with
// `approve` gone it is the ordinary file, nothing for the owner to repair, and it never fails a
// reading. A record in force is nothing to say either, and nothing is compared against it — the
// live file is what the commands read, so an edit to it is not a difference.
export function approvalCaseRow(reason: string | null): Difference[] {
  if (reason === null) return [];
  return [{ what: reason, repair: APPROVAL_REPAIR, approval: true, owner: true }];
}

// The two state rows as one reading, for `team status` and `team check` alike. Under dev mode —
// the local override, read from the effective policy once a value governs — they fold into quiet
// notes: a team running so does not take the owner step they name, and the reading still says
// what it set aside. The override report's own problems are never folded: a file that will not
// parse is not a comparison dev mode can waive.
export function approvalAndOverrideRows(
  reason: string | null,
  report: OverrideForce,
  quiet: boolean,
): { differences: Difference[]; notes: string[] } {
  if (!quiet) return { differences: [...approvalCaseRow(reason), ...overrideDrift(report)], notes: [] };
  const notes: string[] = [];
  if (reason !== null) notes.push(`${reason}; dev mode does not compare it`);
  if (report.differences.length > 0) {
    notes.push(`${pluralCount(report.differences.length, 'override difference')}; dev mode does not compare them`);
  }
  return { differences: overrideDrift({ ...report, differences: [] }), notes };
}


/** Every message-rules seat's file, against the rules the live file gives it. A file that
 *  differs is a difference for a grant holder — or the owner — to repair with `team reload
 *  <seat>`, whose grant gate admits both; never rewritten here. No `owner: true` is set: the
 *  repair names the command, and the map reads it as the grant scope it is. An option seat has
 *  no file, and a seat whose rules can't travel at all is `up`'s to refuse. */
/** The one seat's rules-file check, or null when the file holds exactly the rules the live file
 *  gives that seat. The reading `rulesFileDifferences` makes per seat, shared with `team reload`
 *  so a repair can never disagree with the check that named it: the same home rule, the same
 *  live project, the same text. Null for a stopped seat (nothing wrote its file), an option seat
 *  (its rules travel on the launch line), a seat with no typeable path, and no home at all (a
 *  test standing in for no store). */
export function rulesFileProblem(
  standing: Standing,
  team: TeamFile,
  seat: Seat,
  root: string,
  home: string | undefined,
  origin: RulesOrigin = 'file',
): string | null {
  // The check runs only once a record exists, so a file that was never approved does not grow a
  // difference for a file no launch has written.
  if (home === undefined || standing.kind !== 'verified') return null;
  // A stopped seat is not checked: `up` writes the file only at a delivery, so the repair
  // below could not fix a stopped seat's file. An unstopped seat's file is rewritten the
  // next time it launches, so no stale file outlives one.
  if (seat.stopped) return null;
  // A seat whose rules ride a launch option or a brief has no file of its own to check.
  if ((profileFor(seat.cli)?.rulesMode ?? 'message') !== 'message') return null;
  const path = rulesFilePath(team.project, root, home, seat.name);
  if (path === null) return null;
  const check = checkRulesFile(path, rulesOf(team, seat, root, undefined, origin, home), origin);
  return check.ok ? null : check.what;
}

export function rulesFileDifferences(
  standing: Standing,
  team: TeamFile,
  root: string,
  home: string | undefined,
  origin: RulesOrigin = 'file',
): Difference[] {
  if (home === undefined || standing.kind !== 'verified') return [];
  const out: Difference[] = [];
  for (const seat of team.seats) {
    const problem = rulesFileProblem(standing, team, seat, root, home, origin);
    if (problem !== null) out.push({ what: `${seat.name}: ${problem}`, repair: `team reload ${seat.name}` });
  }
  return out;
}

/** The protected checkouts left on another branch — the same rows `status` prints, for `check`
 *  too. All it reads of the sources is the branch of a path. */
export function protectedCheckouts(team: TeamFile, root: string, sources: { branch(path: string): string | null }): Difference[] {
  const base = team.workspace.base;
  if (!base) return [];
  const out: Difference[] = [];
  for (const path of team.workspace.protected) {
    const full = resolve(root, path);
    const branch = sources.branch(full);
    if (branch === null || branch === base) continue;
    const shown = relative(root, full) || '.';
    out.push({
      what: `the protected checkout "${shown}" is on ${branch === 'HEAD' ? 'a detached commit' : `"${branch}"`}, not on "${base}"`,
      repair: `the owner switches it back: git -C ${shown} switch ${base}`,
      owner: true,
    });
  }
  return out;
}

/** One seat of a project's live reading: the team it belongs to, its seat name, the state the
 *  live reader gives it and the model it runs. `state` is that reader's word — `working`,
 *  `ready`, `idle`, `done`, `waiting`, `stopped` — or null when the seat could not be read;
 *  `model` is null when no source names one. */
export type ProjectSeatReading = {
  team: string;
  name: string | null;
  state: string | null;
  model: string | null;
};

/** One team's row in the project view: where it stands in the project (`home` or `serves`), its
 *  recorded session and lifecycle, whether that session runs now, the count of its seats on
 *  record, its seats as the live reader gives them, and their count by the four words the live
 *  reader and `team list --seats` share (`active` is null when a running session's roster could
 *  not be read, and for a team no record holds). */
export type ProjectTeamReading = {
  name: string;
  membership: 'home' | 'serves';
  session: string | null;
  lifecycle: string | null;
  seats: number | null;
  running: boolean;
  active: ActiveSeatsSummary | null;
  roster: ProjectSeatReading[];
};

/**
 * How each team the project lists stands in it: `home` when the team record's `project_id` names
 * this project (or the record names none, which is what `projects.<id>.teams[]` means today), and
 * `serves` when the record's home is another project. Item 0's many-to-many membership is what
 * puts served teams in the project's list; this function is the one place the split is read, so
 * the rest of the view changes with the model and nowhere else.
 */
function membershipsOf(project: ProjectView, records: Record<string, TeamRecord>): { home: string[]; serves: string[] } {
  const home: string[] = [];
  const serves: string[] = [];
  for (const id of project.teams) {
    const record = records[id];
    const named = record !== undefined && typeof record.projectId === 'string' ? record.projectId : null;
    if (project.id !== undefined && named !== null && named !== project.id) serves.push(id);
    else home.push(id);
  }
  return { home, serves };
}

/** A stand-in read: a live source that throws reads as no reading, never as a failed command. */
function liveRead<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** How the machine-wide live reading answered. `none` is no live source at all (a caller that
 *  reads the registry only); `unavailable` is a live source herdr did not answer — it threw, or
 *  said it could not be asked; `read` is herdr's own list of sessions. */
type ProjectLiveReading = 'read' | 'unavailable' | 'none';

/** The project's teams as they stand now: the registry records for the team rows, and the live
 *  reader `team list --seats` uses for a running session's seats. A session herdr lists as not
 *  running — or does not list at all, because herdr is down — reads stopped, never an error; the
 *  reading it returned says whether the count can be trusted. */
function projectTeams(
  project: ProjectView,
  records: Record<string, TeamRecord>,
  sources: StatusSources,
): { teams: ProjectTeamReading[]; live: ProjectLiveReading } {
  const list = sources.list;
  const sessions = list === undefined ? undefined : liveRead(() => list.sessions(), null);
  const liveReading: ProjectLiveReading = sessions === undefined ? 'none' : sessions === null ? 'unavailable' : 'read';
  const runningByName = new Map((sessions ?? []).map((session) => [session.name, session.running]));
  const membership = membershipsOf(project, records);
  const standing: Array<{ id: string; membership: 'home' | 'serves' }> = [
    ...membership.home.map((id) => ({ id, membership: 'home' as const })),
    ...membership.serves.map((id) => ({ id, membership: 'serves' as const })),
  ];
  const teams: ProjectTeamReading[] = [];
  for (const { id, membership: place } of standing) {
    const record = records[id];
    const session = record?.session ?? null;
    const running = session !== null && runningByName.get(session) === true;
    const seats = record ? record.roster.length : null;
    const live = running && list !== undefined && session !== null ? liveRead(() => list.roster(session), null) : null;
    let active: ActiveSeatsSummary | null;
    if (record === undefined) active = null;
    else if (!running) active = { ready: 0, working: 0, waiting: 0, stopped: seats ?? 0 };
    else active = activeSeatsOf(live, seats, true);
    const roster: ProjectSeatReading[] = [];
    if (running && live !== null) {
      for (const seat of live) roster.push({ team: id, name: seat.name, state: seat.status, model: seat.model ?? null });
    } else if (!running && record !== undefined) {
      // A down session's seats are all stopped. The registry names them; it records no model.
      for (const entry of record.roster) roster.push({ team: id, name: entry.seat, state: 'stopped', model: null });
    }
    teams.push({ name: id, membership: place, session, lifecycle: record?.lifecycle ?? null, seats, running, active, roster });
  }
  return { teams, live: liveReading };
}

/** The project's active agents: every seat the live reading says is ready, working or waiting.
 *  Null when a registered team's live roster could not be read, and when herdr could not be asked
 *  at all: the total never claims a complete count it does not have. A team no record holds adds
 *  nothing and keeps it a number, and a project with no registered team keeps it a number too. */
function activeTotal(teams: ProjectTeamReading[], live: ProjectLiveReading): number | null {
  // herdr did not answer, so no session's running state is known: every registered team's count
  // is an unknown, not a zero read from the records.
  if (live === 'unavailable' && teams.some((team) => team.session !== null)) return null;
  let total = 0;
  for (const team of teams) {
    if (team.active === null) {
      if (team.lifecycle !== null) return null;
      continue;
    }
    total += team.active.ready + team.active.working + team.active.waiting;
  }
  return total;
}

/** The project reading as the plain table: a line per team (its record, where it stands and
 *  whether its session runs), then one row per seat with the team it belongs to, its state and
 *  its model, then the project's count of active agents. When herdr did not answer, one line
 *  says so above the count, which then reads `?`. */
function renderProject(project: ProjectView, teams: ProjectTeamReading[], total: number | null, live: ProjectLiveReading): string {
  const lines = [projectContextLine(project)];
  for (const team of teams) {
    if (team.session === null) {
      lines.push(`  ${plainLine(team.name)}  not registered  ${team.membership}`);
      continue;
    }
    lines.push(
      `  ${plainLine(team.name)}  session "${plainLine(team.session)}"  ${plainLine(team.lifecycle ?? '?')}  `
      + `${team.seats === null ? '? seats' : pluralCount(team.seats, 'seat')}  ${team.membership}  ${team.running ? 'running' : 'stopped'}`,
    );
  }
  if (teams.some((team) => team.roster.length > 0)) {
    lines.push(...renderTable({
      headers: ['TEAM', 'SEAT', 'STATE', 'MODEL'],
      rows: teams.flatMap((team) => team.roster.map((seat) => [seat.team, seat.name, seat.state, seat.model])),
    }));
  }
  if (live === 'unavailable') lines.push('herdr is not running: the live seat reading is unavailable');
  lines.push(total === null ? '? active agents' : pluralCount(total, 'active agent'));
  return `${lines.join('\n')}\n`;
}

/**
 * `team status --project <name>`: the project's teams, from the registry — the project itself
 * through the projects source, each team's record through the team registry — and each team's
 * seats through the live reading `team list --seats` uses, so the project view never writes a
 * second reader. The reading covers every team the project lists, the way the plain reading
 * covers every seat of a team: a team the registry does not know is said as such, never left out.
 * `--watch` redraws it every two seconds until the wait is stopped.
 */
async function projectReport(name: string, out: Io, io: Io, sources: StatusSources, json: boolean, watching: boolean): Promise<number> {
  // An injected projects source answers for itself; with none, the registry the home holds is the
  // reading — the same file `team projects` reads, bound to the injected home, never another's.
  const project = sources.projects ? sources.projects.byName(name) : projectRegistry.byName(sources.home ?? homedir(), name);
  if (!project) {
    if (json) {
      writeJsonError(io, 'status.project-unknown', `no project named ${JSON.stringify(name)}; nothing to show`, null, 1);
    } else {
      out.stderr(`team status: no project named ${JSON.stringify(name)}; nothing to show\n`);
    }
    // exit: status.project-unknown
    return 1;
  }
  const wait = sources.wait ?? waitOrStop;
  for (;;) {
    const records = readTeams(sources.home ?? homedir());
    const reading = projectTeams(project, records, sources);
    const total = activeTotal(reading.teams, reading.live);
    if (json) {
      writeJson(io, 'team.status.project', { format: 1 as const, project, teams: reading.teams, active_agents: total });
      break;
    }
    const text = renderProject(project, reading.teams, total, reading.live);
    if (!watching) {
      out.stdout(text);
      break;
    }
    if (io.stdoutIsTTY) {
      io.stdout('\x1b[2J\x1b[H');
      io.stdout(`Every 2s: team status --project ${plainLine(name)}  ${sources.now().toISOString()}\n\n${text}`);
    } else {
      io.stdout(text);
    }
    if (!(await wait(2))) break;
  }
  // exit: status.project-listed
  return 0;
}

function render(
  team: TeamFile,
  session: string,
  comparison: Comparison,
  budgets: BudgetRow[],
  registryRows?: SeatRegistryRow[],
  style: TtyStyle = ttyStyle(false),
  home?: string,
  queues?: QueueDepths | null,
  backlog?: number | null,
  /** The compact table's wakeability readings, keyed by seat (src/status/wake.ts). */
  wakeByName?: ReadonlyMap<string, SeatWake>,
): string {
  const lines = [contextLine(team.project, session)];
  if (registryRows) {
    lines.push(...renderSeatsTable(registryRows, '  ', style).trimEnd().split('\n'));
  } else {
    const visibleRows = comparison.rows.filter((row) => row.state !== 'stopped');
    lines.push(
      ...renderTable({
        headers: ['SEAT', 'STATE', 'MODEL', 'PANE', 'REACH', 'WAKE'],
        rows: visibleRows.map((row) => {
          const wake = wakeByName?.get(row.name);
          return [
            row.name,
            row.state,
            row.model,
            row.pane,
            row.reach ?? 'unknown',
            // `!` marks the seat a message cannot wake while it is idle; the notes say why.
            wake === undefined ? '-' : wakeCell(wake),
          ];
        }),
        indent: '  ',
        style,
        styleCell: (padded, _raw, _r, col, s) => (col === 1 ? s.styleState(padded) : padded),
      }),
    );
  }
  if (queues) {
    lines.push('queues:');
    for (const row of comparison.rows) lines.push(`  ${plainLine(row.name)}: ${queues[row.name] ?? 'unknown'}`);
    lines.push(`  backlog: ${backlog === null || backlog === undefined ? 'unknown' : `${backlog} unclaimed`}`);
  }
  if (budgets.length) {
    lines.push('budgets:');
    // The row carries its own reserve: the line and the JSON can't disagree (queue 79).
    for (const row of budgets) lines.push(`  ${plainLine(budgetLine(row))}`);
  }
  lines.push(...renderNotes(comparison.notes, { home }));
  lines.push(...renderDifferences(comparison.differences, style, home));
  lines.push(renderSummary(comparison.differences));
  return `${lines.join('\n')}\n`;
}

function printProblems(io: Io, problems: Problem[]): void {
  for (const problem of problems) {
    io.stderr(`team status: ${problem.line ? `team config line ${problem.line}: ` : ''}${plainText(problem.message)}\n`);
  }
}
