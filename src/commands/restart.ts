import { placedSeatGrantAdmits } from '../permissions/placed-seat-grant-runtime.ts';
import type { SendHost } from './send.ts';
import { grokLaunchFrame, linuxGrokProcesses, proveGrokProcess } from '../launch/linux-grok.ts';
import { proveCodexFolder } from '../launch/codex-folder.ts';
import { freshFolderTrustChoice } from '../launch/fresh-folder-trust.ts';
import { pretrustModeOf } from '../policy/first-minute.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import { leadsAuthorityOf } from '../leads-authority.ts';
import { entityLifecyclePolicyOf } from '../policy/lifecycle.ts';
import { liveLaunchProcesses, liveSeatLaunchLine } from '../launch/shell-launch.ts';
import { evictHerdrAgentList, evictHerdrPaneProcessInfo, type PaneProcesses } from '../herdr.ts';
import { claudeTokenSeats } from '../settings/claude-auth-policy.ts';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmodSync, mkdirSync, unlinkSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { auditClientRefusal, authorizeClientRun, clientFormProblem, verifyClientForm, type ClientRun } from '../client/client-form.ts';
import { KEY_ISOLATION_LINE } from '../client/records.ts';
import { budgetsInForceOf, ceilingsOf, notInForce } from '../approve/approval.ts';
import { unverifiedRecordSentence } from '../approve/unverified-record.ts';
import { readArgs } from '../args.ts';
import { seatBudget } from '../budgets/gate.ts';
import { loadReadings, loadSpendReadings } from '../budgets/readings.ts';
import {
  anotherPaneRefusal,
  callerOf,
  callerVerdict,
  describeCaller,
  detachedRefusal,
  fileOwnerRefusal,
  isOwner,
  judgeCallerIn,
  judgeCallerOf,
  noPaneRefusal,
  sessionOwnerRefusal,
  standingOf,
  walkCaller,
  type Caller,
  type SeatStanding,
} from '../caller.ts';
import { devModeCallerGate, devModeExpiryNote, devModeMark, logDevMode, logDevModeState, resolveDevMode, type DevModeRun } from '../dev_mode.ts';
import { isLite } from '../lite.ts';
import { isTalkyCarrierEnabled } from '../send/talky-route.ts';
import { gateVerdict } from '../permissions/who.ts';
import { forgetLaunchedPane, launchedTeamFile, noteLaunchedPane } from '../file/launched-file.ts';
import { launchTeamFile, placedProblems } from '../file/load.ts';
import { teamTextTarget } from '../file/team-text.ts';
import { readTeamConfig, type ReadTeamConfigOptions } from '../file/team-config.ts';
import { channelApprovalCommand } from '../mcp/channel-approval.ts';
import { channelLaunchEnabled } from '../mcp/channel.ts';
import { channelLaunchFallback, channelLobbyFolder, channelStartFolderProblem, claudeChannelSeat, planChannelPair } from '../mcp/launch-config.ts';
import { derivedTrust } from '../file/migrate.ts';
import { insideTrust, isMigratedTrust } from '../file/paths.ts';
import type { LobbyRefusal, LobbySeen } from '../lobby/gate.ts';
import { recheckLaunchLobby, verifyLaunchLobby, verifySeatLobbyFolder } from '../lobby/launch-gate.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { isMainOrchestrator } from '../send/main-pane-fallback.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { placedEntityMain, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';
import { readLaunchedTeam, readTeamText, readTeamTextTarget, teamPlace, writeTeamText } from '../file/team-text.ts';
import { clearStopped, hasSeat, markStopped } from '../file/lines.ts';
import { setSeatStopped } from '../file/stopped-mark.ts';
import type { RecordWriteAudit } from '../file/record-write-audit.ts';
import { validateTeamFile } from '../file/validate.ts';
import { relaunchRepair } from '../file/sections/lead.ts';
import { displayAgent, workspaceLabel } from '../file/sections/seats.ts';
import type { LoadResult, Problem, Seat, TeamFile } from '../file/types.ts';
import {
  agentList,
  agentRename,
  agentRenameResult,
  clearAgentName,
  reportAgentPresent,
  reportRestoreHandoff,
  agentStatus,
  paneForeground,
  paneForegroundCwd,
  paneRead,
  paneRun,
  paneShellBack,
  pressEnter,
  reportDisplayAgent,
  sessionRunning,
  sessionState,
  SIDEBAR_TTL_CAP_MS,
  startServer,
  typeText,
  workspaceClose,
  workspaceCreate,
  paneCwd,
  workspaceList,
  workspacePanes,
  type HerdrAgent,
} from '../herdr.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { maybeAutoOrder, realAutoOrderSources } from '../launch/auto-order.ts';
import { observedEffort } from '../labels/observe.ts';
import { deliverRules, fileRefusalOf, type Refusal } from '../launch/deliver.ts';
import { executePlan, launchKind, type Host } from '../launch/execute.ts';
import { codexEndpointPreflight, launchCodexEndpoint, stopSeatCodexEndpoint } from '../launch/codex-endpoint.ts';
import { bindCodexSeatThread } from '../launch/codex-thread-binding.ts';
import { readLoadedCodexThreads, type CodexLoadedThreadsRead } from '../daemon/presence/codex-source.ts';
import { inspectRecordedCodexEndpoint } from '../daemon/presence/endpoint-record.ts';
import { GENERAL_BRIEF_SHA256, currentBriefEpochs, deliverBriefForAttribution, walkBriefDeliveries } from '../launch/general-brief.ts';
import { leadBriefsDirForLaunch, leadBriefsHookFields } from '../file/briefs.ts';
import { installCliHooks, plannedCliHooks, resetCliHookState, setsSettings, withoutOwnCliHookSettings } from '../launch/cli-hook.ts';
import { bindPane, boxHoldsOwnExit, closeProblem, isBlockingDialogKind, isOwnerReservedDialogKind, isWalledScreenKind, restingStatus, walledScreenStop, type PaneBinding } from '../launch/stop-guard.ts';
import { cliExitedInRecordedShell, launchedIdentity, paneHoldsOnlyShell, replacedSeat, seatProcessVerdict } from '../launch/identity.ts';
import { bareShellEmptyPrompt, screenShowsAgentMarker } from '../launch/bare-shell.ts';
import { grokSandboxProfileName, grokSandboxUnapplied } from '../launch/grok-sandbox.ts';
import { reportedAgentIsCli } from '../launch/agent.ts';
import { priorPresence, provisionalBindings } from '../launch/provisional.ts';
import { launchRefusal, readEntityModelRule } from '../launch/model-guard.ts';
import { currentCodexRecipe } from '../launch/features.ts';
import { featureDialogClose } from '../launch/reboot.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import { proveSeatRebind } from './up-rebind.ts';
import { ownProcessEntry } from '../launch/reboot-rebind.ts';
import { processStartOf } from '../watch/pane.ts';
import { callerLabel, readWithPs } from '../caller.ts';
import { formatPlan, registryLaunches, upPlan, type DownSeat, type Step, type UpSeat } from '../launch/plan.ts';
import { seatDesktopControl } from '../launch/desktop-control.ts';
import { launcherCoverRefusal } from '../launch/launcher-cover.ts';
import { loadTeamLaunchers } from '../launch/resolve-flag.ts';
import { isShippedLauncher, launcherFieldsOf } from '../launchers/shipped.ts';
import { progressWriter, type Progress } from '../launch/progress.ts';
import { withFirstTurn } from '../launch/first-turn.ts';
import { readLaunchAuth, relaunchLoginProblem, type LaunchAuthCommand } from '../launch/relaunch-login.ts';
import { rulesFileHash, rulesFileHolds, rulesFilePath, seatDeliveryOf, typeablePath, writeRulesFile } from '../launch/rules-file.ts';
import { inheritedRulesProblem, rulesOf, rulesOriginOf, type RulesOrigin, withRulesProblem } from '../launch/rules.ts';
import { acquireRunLockWithin, runLockText } from '../launch/run-lock.ts';
import { acquireSeatLock } from '../launch/seat-lock.ts';
import { logLine } from '../log.ts';
import { registerInbox } from '../mcp/register.ts';
import { hasJsonFlag, planStepsOf, refuse, writeJson, type PlanStep } from '../output/index.ts';
import { captureDraft, pasteDraftBack, type DeliverHost } from '../send/deliver.ts';
import { ownPointerInBox } from '../send/own-pointer.ts';
import { clearLeftoverWake } from '../send/typed-wake.ts';
import { sidebarPolicy } from '../settings/sidebar-policy.ts';
import { dropMessage } from '../send/native.ts';
import { nativePushBindingFor } from '../send/push.ts';
import { cliWordList, conversationOnDisk, namedResumeTarget, resumeCarry, shellQuote, withoutResume } from '../profiles/profile.ts';
import { profileFor } from '../profiles/index.ts';
import { emptySession, mintSeatId, readState, carriedStartFolderProblem, keptStartFolder, recordedStartFolder, retireCarriedStartFolder, updateState, worktreeOf, type SeatState, type SessionState } from '../state.ts';
import { findAgent as findRegisteredAgent, recordProvenAgentAddress, updateAgent } from '../registry/agents.ts';
import { pinnedSeatSession, recordedSeatContinuity, recordedSeatRecord, recordedSeatSession } from '../registry/resume.ts';
import { latestCheckpoint } from '../checkpoint/checkpoint.ts';
import { ensureSeatLine, registerEnd, registerLaunch } from '../registry/sync.ts';
import { beginSession } from '../sessions/registry.ts';
import { seatSocketDirs, liveSocketOf } from '../send/address.ts';
import { livePlacement } from '../send/placement.ts';
import { launchPermissionMode, runningPermissionMode } from '../status/permission-mode.ts';
import { bannerModel, bannerNames, modelDiffers, seatModel, wrapperSeat } from '../status/statusline.ts';
import { quotaSeat, accountQuotaHold, accountQuotaWords } from '../quota/account-hold.ts';
import { approvalStanding, findStore, readApproval, type Ceilings, type Standing } from '../store/store.ts';
import { seatSessionName, senderNameModeFor } from '../send/names.ts';
import { folderOfAnotherTeam, placedCallerTeam, teamBinding, teamHoldsSeat } from '../registry/binding.ts';
import { restoreProof } from '../launch/restore-proof.ts';
import { findTeams, getTeam, readTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { parseSpec } from '../send/resolve.ts';
import { launchLimit, readMachine, readingsText, type Machine, type SwapSample } from '../watch/machine.ts';
import { watchLabel } from '../watch/pane.ts';
import { endedOnError, readSeatCause } from '../status/state-reading.ts';
import { boxUnderDeadConnection, classifyComposer, readScreen } from '../watch/screen.ts';
import { placedStartFolders, seatCwdRefusal, seatStart } from '../worktree/place.ts';
import { blocksLaunch, doctorFindings, realSources as doctorSources, type DoctorSources } from './doctor.ts';
import { freshAgents as agentsNow, paneStillRunning, realSources as downSources, readStateOfPane } from './down.ts';
import { stopRunning, type RemoveSources } from './remove.ts';
import { realSources as realUpSources, runUp, type Launch } from './up.ts';
import { coldSessionHold, oldTeamSession } from '../launch/team-session-name.ts';
import { armManagedRestore } from '../launch/managed-restore.ts';
import { codexThreadFreeFor, shippedCodexThreadWait } from '../launch/codex-thread-release.ts';
import { declaredSeatFolders, teamSeatOrphans, teamPlaces } from '../launch/orphan-records.ts';
import { writeSelfRestartRequest } from '../launch/self-restart.ts';

export const USAGE = `Usage: team restart <seat> [--abandon] [--fresh] [--resume <cli-session-id>] [--resolve-launch] [--dry-run] [--session <name>] [--file <path>] [--json]
       team restart <seat>@<team> --machine <node> [--dry-run] [--json]
       team restart <seat> --client <grant-file> --key <client-key> [--team <team>] [--dry-run] [--json]
       team restart <own-seat> --self

--machine <node>: restart the addressed seat on another machine listed in the entity's alarm-sources.

--self is the seat's restart of itself, run from its own recorded pane: it queues the restart and returns at once, and the daemon restarts the seat with its recorded conversation once its turn has ended and its input line is empty. It takes no other option.

A <seat> written as <seat>@<team> names another team's seat by its registry id, project or session: only that team's owner or leads, or the entity's main orchestrator, may restart it that way, and it takes no --file, --session or --client.

The --client form is for a client with no terminal that the owner signed a manager bundle grant carrying restart for: it restarts a seat of that one team, as signed, and nothing else. It never prompts, never abandons a pane (--abandon, --fresh, --resume, --file and --session are the owner's and take no --client), and is never the owner.

A seat that names a launcher uses its resolved argv as the base line and still places the profile's launch words on it. --resolve-launch is accepted for compatibility and changes nothing. A resolution that cannot be placed refuses that seat and starts it nowhere.

Exits 0 when the seat is restarted or the dry-run plan is printed, 1 when restart is refused or fails, 2 when the invocation or team file can't be read.
`;

export type RestartSources = RemoveSources & {
  home: string;
  /** Socket discovery folders; tests provide synthetic folders. */
  sockets?: string | readonly string[];
  sessionState(session: string): 'absent' | 'running' | 'stopped' | null;
  /** The session's workspaces; `label` is the title herdr holds, when the reading carries it. */
  workspaces(session: string): { id: string; label?: string }[] | null;
  upLaunch: Launch;
  doctor: DoctorSources;
  authCommand?: LaunchAuthCommand;
  machine?: (root: string) => Machine;
  /** Injected for tests: the ssh runner for `team restart <seat>@<team> --machine <node>`. */
  remoteRun?: RemoteMainRun;
  standing?: (root: string) => Standing;
  seatBudget?: typeof seatBudget;
  /** Reads the threads a managed Codex endpoint holds, for the seat state and record a fresh
   *  pane could not fill. Absent: this run reads no endpoint and the seat stays pull-only. */
  codexThreads?: (endpoint: string) => Promise<CodexLoadedThreadsRead>;
  /** The automatic order pass after a ready restart. Absent: the real one. */
  autoOrder?: typeof maybeAutoOrder;
  /** Injected send host for general seat brief delivery walks in tests. */
  briefSendHost?: SendHost;
};

function aim(session: string): string | undefined {
  return session === 'default' ? undefined : session;
}

const realUpLaunch: Launch = {
  codexThreadWait: shippedCodexThreadWait,
  conversationExists: (cli, cwd, id, command) => conversationOnDisk(cli, cwd, id, process.env, command),
  sessionState,
  startServer,
  sessionUp: sessionRunning,
  createWorkspace: (session, cwd, label) => workspaceCreate(cwd, label, aim(session)),
  paneRun: (session, pane, command, once) => paneRun(pane, command, aim(session), once),
  seatLaunch: liveSeatLaunchLine,
  ...(linuxGrokProcesses === undefined ? {} : { grokProcesses: linuxGrokProcesses }),
  registerInbox: (cli, seat, cwd, session, teamFile) =>
    registerInbox({ cli, seat, cwd, session, ...(teamFile === undefined ? {} : { file: teamFile }) }),
  codexEndpoint: {
    managed: (endpoint) => launchCodexEndpoint(endpoint),
    preflight: (endpoint) => codexEndpointPreflight(endpoint),
    stop: (endpoint) => stopSeatCodexEndpoint(endpoint),
  },
  reportDisplayAgent: (session, pane, text, ttlMs = SIDEBAR_TTL_CAP_MS) =>
    reportDisplayAgent(pane, text, aim(session), ttlMs),
  renameAgent: (session, pane, name) => agentRename(pane, name, aim(session)),
  renameAgentResult: (session, pane, name) => agentRenameResult(pane, name, aim(session)),
  clearAgentName: (session, pane, name) => clearAgentName(pane, name, aim(session)),
  processStartOf,
  reportRestoreHandoff: (session, pane, agent, source, id, receipt) => reportRestoreHandoff(pane, agent, source, id, receipt, aim(session)),
  reportAgent: (session, pane, agent) => reportAgentPresent(pane, agent, aim(session)),
  closeWorkspace: (session, workspace) => workspaceClose(workspace, aim(session)),
  agentPanes(session) {
    const agents = agentList(aim(session));
    return agents === null ? null : agents.map((agent) => agent.pane);
  },
  agents: (session, fresh) => {
    if (fresh) evictHerdrAgentList(aim(session));
    return agentList(aim(session));
  },
  workspacePanes: (session, workspace) => workspacePanes(workspace, aim(session)),
  paneCwd: (session, pane) => paneCwd(pane, aim(session)),
  paneText: (session, pane) => paneRead(pane, 200, aim(session)),
  typeText: (session, pane, text) => typeText(pane, text, aim(session)),
  pressEnter: (session, pane) => pressEnter(pane, aim(session)),
  agentStatus: (session, pane) => agentStatus(pane, aim(session)),
  foreground: (session, pane) => paneForeground(pane, aim(session)),
  shellBack: (session, pane) => paneShellBack(pane, aim(session)),
  processInfo: liveLaunchProcesses,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  now: () => new Date(),
};

export const realSources: RestartSources = {
  ...downSources,
  home: homedir(),
  sessionState,
  workspaces(session) {
    const listed = workspaceList(aim(session));
    return listed === null ? null : listed.map((workspace) => ({ id: workspace.id, label: workspace.label }));
  },
  foreground: (session, pane) => paneForeground(pane, aim(session)),
  foregroundCwd: (session, pane) => paneForegroundCwd(pane, aim(session)),
  renameAgent: (session, pane, name) => agentRename(pane, name, aim(session)),
  upLaunch: realUpLaunch,
  doctor: doctorSources,
  authCommand: readLaunchAuth,
  machine: readMachine,
  codexThreads: (endpoint) => readLoadedCodexThreads({ endpoint }),
};

const LEFT: Record<Exclude<DownSeat['state'], 'free'>, string> = {
  working: 'is working; left as it is',
  blocked: 'is blocked at a prompt, which team never answers; left as it is',
  unknown: 'shows a screen the profile does not recognise; left as it is',
  unsent: 'holds unsent text in its input box; left as it is',
  exited: 'its CLI had exited; closed without typing',
};

/** Whether the caller, placed in `session`, stands on the pane that session's team state records
 *  for its seat: the proof that a registry candidate read without a session is this run's team
 *  and not a stranger's. The placement must be asked for the session — the sessionless walk
 *  places nobody under the terminal host — so the caller reads as a seat only when a name and a
 *  pane were found there together. */
function recordsCallerAt(dir: string, session: string, caller: Caller): boolean {
  if (caller.kind !== 'seat' || caller.session !== session) return false;
  const at = standingOf(dir, session, caller);
  return at.recordedPane !== undefined && at.recordedPane === caller.pane;
}

/** What the registry's records say about `name`: a team that declares it, a record that names the
 *  session but whose own team cannot be read, or nothing proven. */
type RegistryDeclaration =
  | { kind: 'declared'; loaded: LoadResult & { ok: true }; session: string }
  | { kind: 'unreadable'; loaded: LoadResult & { ok: false } };

/** The team the registry records for this run's session, when its roster holds `name`.
 *
 *  `registeredRootOf` is not used: it falls back to every holder when the session matches none,
 *  and a team chosen by a shared seat name alone is not a declaration. A named session must be
 *  the record's own (`session`) or one of its recorded lobbies; with no session to name, the
 *  caller is placed in each candidate's own session (`callerOf`, the same session-aware walk
 *  every command uses) and only a candidate whose state records the caller's own pane survives
 *  the narrowing. Only after that narrowing must exactly one candidate remain: two teams on
 *  different sessions may share a seat name, and the placement is what tells them apart.
 *
 *  A named session is counted before anything is read. Two records that both name it are
 *  unproven — an unreadable one cannot be dropped to leave the other as the answer — and the
 *  single record that names it is read for real: a file that does not load keeps its
 *  configuration refusal instead of being skipped back to the pointer's team. */
function registryDeclaredTeam(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  home: string,
  name: string,
  session: string | undefined,
  readOptions: ReadTeamConfigOptions,
): RegistryDeclaration | undefined {
  let records: Record<string, TeamRecord>;
  try {
    records = readTeams(home);
  } catch {
    return undefined;
  }
  const holders = Object.values(records).filter((record) => teamHoldsSeat(record, name));
  // A named session is the narrowing itself: the record must carry that session, and two records
  // carrying it stay unproven without reading either — the seat is refused as today rather than
  // one file being picked over the other.
  if (session !== undefined) {
    const narrowed = holders.filter((record) => record.session === session || record.lobbies[session] !== undefined);
    if (narrowed.length !== 1) return undefined;
    const record = narrowed[0]!;
    const loaded = readTeamConfig(record.root, readOptions);
    if (!loaded.ok) return { kind: 'unreadable', loaded };
    if (!loaded.team.seats.some((seat) => seat.name === name)) return undefined;
    return { kind: 'declared', loaded, session };
  }
  // No session to name: the placement narrows first, and only then must exactly one candidate
  // remain. A team the caller does not stand in is dropped, not counted, so a record left behind
  // by another session's fleet never blocks this one; an unreadable candidate can prove nothing
  // and is dropped the same way.
  const proven: { loaded: LoadResult & { ok: true }; session: string }[] = [];
  for (const record of holders) {
    const loaded = readTeamConfig(record.root, readOptions);
    if (!loaded.ok || !loaded.team.seats.some((seat) => seat.name === name)) continue;
    const placed = callerOf(io, record.session);
    if (recordsCallerAt(dirname(loaded.path), record.session, placed)) {
      proven.push({ loaded, session: record.session });
    }
  }
  if (proven.length !== 1) return undefined;
  return { kind: 'declared', loaded: proven[0]!.loaded, session: proven[0]!.session };
}

/** Whether a restart that resumes must put the conversation on the launcher's resolved line
 *  itself: a self-restart always, and any restart of a launcher TeamCLI ships, whose line names no
 *  conversation of its own. */
export function resumeMustRideLine(launcher: string | undefined, selfRestart: boolean): boolean {
  return selfRestart || isShippedLauncher(launcher);
}

export const restart: Command = (argv, io) => runRestart(argv, io, realSources);
export default restart;

/** A daemon restart bound to the exact launch and an empty idle prompt. */
export type SelfRequest = {
  seat: string; pane: string; launched: string; conversation: string;
  /** Automatic channel repair after a terminal-host restore. */
  restoreChannel?: true;
  /** The daemon verified this seat's signed --self request for its own launch. */
  ownRestore?: true;
  /** Verifies and claims the signed answer for an owner-pane restore at the stop boundary. */
  ownerRestore?: () => boolean;
  /** Persists the request's `stopping` mark; called once, right before the first pane effect.
   *  False when the mark could not be written: nothing is stopped then. */
  stopping?: () => boolean;
};

type RestartInternal = {
  selfRequest?: SelfRequest;
  idleOnly?: boolean;
  idleSession?: { root: string; session: string };
  onEffortReadBack?: (note: string) => void;
};

export async function runRestart(argv: string[], io: Io, sources: RestartSources = realSources, internal: RestartInternal = {}): Promise<number> {
  let out = cleanedIo(io);
  // A bad option stops the parser before `--json` is read when it comes first, and the
  // structured refusal is still the one the caller asked for.
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, ['session', 'file', 'client', 'key', 'team', 'resume', 'machine'], ['abandon', 'fresh', 'dry-run', 'json', 'resolve-launch', 'self']);
  const self = args.flags.has('self');
  if (self && args.error === undefined && (Object.keys(args.values).length > 0 || args.flags.size > 1 || (args.rest[0] ?? '').includes('@'))) {
    return usage(out, json, '--self takes no other option: run `team restart <own-seat> --self` from the seat\'s own pane');
  }
  const resumeProblem = args.error === undefined && args.values.resume !== undefined
    ? args.values.resume.trim() === ''
      ? '--resume requires a session id'
      : (args.flags.has('abandon') || args.flags.has('fresh'))
        ? '--resume cannot be combined with --abandon or --fresh'
        : null
    : null;
  const clientProblem = args.error === undefined && args.rest.length === 1 && resumeProblem === null
    ? clientFormProblem(args.values, 'team restart <seat> --client <grant-file> --key <client-key-file>')
      ?? (args.values.client !== undefined && (args.values.file !== undefined || args.values.session !== undefined || args.values.resume !== undefined || args.flags.has('abandon') || args.flags.has('fresh'))
        ? "--client restarts a seat of the one team its grant names: --file, --session, --abandon, --fresh and --resume are not for --client"
        : null)
    : null;
  if (args.error || args.rest.length !== 1 || resumeProblem !== null || clientProblem !== null) {
    const reason = args.error ?? resumeProblem ?? (args.rest.length > 1 ? `unexpected "${plainLine(args.rest[1] ?? '')}"` : args.rest.length === 0 ? 'a seat name is required' : clientProblem ?? 'the invocation cannot be read');
    return usage(out, json, reason);
  }
  // A `<seat>@<team>` address names another team's seat the way `team send` spells it: the team
  // is the registry record the scope names, never the caller's placed team or the folder. The
  // address is a target, not an authority: it is admitted only for the target team's own owner or
  // `leads`, or the entity's main orchestrator proven against that team, and dev mode never folds
  // its refusal. `--file`, `--session` and `--client` name their own team and are not for it.
  const spec = args.rest[0] ?? '';
  const address = spec.includes('@') ? parseSpec(spec) : null;
  if (address !== null && ('error' in address || address.kind !== 'at' || address.target === '' || address.target === 'lead')) {
    return usage(out, json, `${plainLine(spec)}: address another team's seat as <seat>@<team id or project>`);
  }
  if (address !== null && (args.values.file !== undefined || args.values.session !== undefined || args.values.client !== undefined)) {
    return usage(out, json, 'a <seat>@<team> address names its team: --file, --session and --client are not for it');
  }
  const name = address !== null && address.kind === 'at' ? address.target : spec;
  const pinnedResume = args.values.resume;
  const abandon = args.flags.has('abandon');
  // `--fresh` decides the conversation only: it is not `--abandon`, and never changes what the
  // stop may do to a pane.
  const fresh = args.flags.has('fresh');
  const dry = args.flags.has('dry-run');
  if (args.values.machine !== undefined) {
    const machineNode = args.values.machine;
    if (args.values.file !== undefined || args.values.session !== undefined || args.values.client !== undefined
      || args.values.key !== undefined || pinnedResume !== undefined || abandon || fresh || args.flags.has('resolve-launch') || self) {
      return usage(out, json, abandon
        ? '--abandon is owner-only and cannot be used with --machine'
        : '--machine accepts only <seat>@<team> (or <seat> --team <team>), --dry-run and --json');
    }
    const remoteTeam = address !== null && address.kind === 'at' ? address.scope : args.values.team;
    if (address !== null && args.values.team !== undefined) {
      return usage(out, json, 'use either <seat>@<team> or <seat> --team <team>, not both');
    }
    if (remoteTeam === undefined || remoteTeam.trim() === '') {
      return usage(out, json, '--machine requires <seat>@<team> or --team <team>');
    }
    const home = sources.home ?? homedir();
    const main = placedEntityMain(home, io);
    if (main === null) {
      refuse(out, json, 'restart', {
        id: 'restart.refused',
        message: 'only the placed entity main orchestrator can restart a seat on another machine',
        repair: null,
      });
      // exit: restart.refused
      return 1;
    }
    const resolved = resolveAlarmSources(home, main.entity, sources.now());
    if (!resolved.ok) {
      refuse(out, json, 'restart', { id: 'restart.refused', message: resolved.why, repair: null });
      // exit: restart.refused
      return 1;
    }
    const found = resolved.nodes.find((one) => one.node === machineNode);
    if (found === undefined) {
      refuse(out, json, 'restart', {
        id: 'restart.refused',
        message: `machine "${plainLine(machineNode)}" is not listed in alarm-sources for entity ${main.entity}`,
        repair: null,
      });
      // exit: restart.refused
      return 1;
    }
    const remoteArgs = [
      'seat-restart',
      '--entity', main.entity,
      '--as', `${main.seat}@${main.team}`,
      '--from-machine', main.machine,
      '--team', remoteTeam,
      '--seat', name,
      ...(dry ? ['--dry-run'] : []),
      ...(json ? ['--json'] : []),
    ];
    const ran = (sources.remoteRun ?? realRemoteMainRun)(found.target, remoteArgs, '');
    return reportRemote(out, 'restart', found.node, ran);
  }
  // Collapsed notes: what plain output writes to stdout while it works (the pre-close readings,
  // the stop's own lines) ride on the document instead.
  const notes: string[] = [];

  // The client form: a manager grant the owner signed for ONE team at ONE folder, proven by the client's
  // own key and verified whole before anything is read. The verified run is the second door past the
  // placement and who-may-run-it gates below, never the owner's: it cannot abandon a pane, and it is
  // logged as `client:<id>`.
  let clientRun: ClientRun | null = null;
  if (args.values.client !== undefined) {
    if (!json) io.stderr(`${KEY_ISOLATION_LINE}\n`);
    const at = sources.now();
    const clientHome = sources.home ?? homedir();
    const verified = verifyClientForm({ home: clientHome, now: at, io }, { op: 'restart', values: args.values, cwd: io.cwd });
    if (!verified.ok) {
      if (!dry) auditClientRefusal('restart', verified.named, verified.why, at);
      return clientRefused(out, json, verified.why);
    }
    clientRun = verified.run;
    io = { ...io, cwd: verified.run.root };
    out = cleanedIo(io);
    if (!json) io.stderr(`client grant ${clientRun.grant.grantId}: ${clientRun.grant.clientId} for team ${clientRun.grant.up.project} at ${clientRun.root}, until ${clientRun.grant.expires}\n`);
  }
  const clientText = clientRun === null ? null : `client:${clientRun.grant.clientId}`;

  const walked = walkCaller(io);
  const detached = detachedRefusal(walked, { who: 'the owner or a `leads` seat', where: 'a terminal outside herdr or its own pane' });
  if (detached !== undefined && clientRun === null) return detachedExit(out, json, detached);

  const flagRefusal = fileOwnerRefusal(io, args.values.file)
    ?? (args.values.session !== undefined && !isOwner(walked) ? sessionOwnerRefusal(walked) : undefined);
  if (flagRefusal !== undefined) return callerRefused(out, json, flagRefusal, undefined, 'owner-only');

  const home = sources.home ?? homedir();
  let addressed: TeamRecord | null = null;
  if (internal.idleOnly && internal.idleSession !== undefined) {
    const { root, session } = internal.idleSession;
    try { addressed = getTeam(home, teamIdOf(root)); } catch {
      return configuration(out, json, 'the saved team’s session could not be read for its idle restart');
    }
    if (addressed === null || addressed.root !== root || addressed.session !== session) {
      return configuration(out, json, 'the saved team’s session changed before its idle restart');
    }
  }
  if (address !== null && address.kind === 'at') {
    const found = findTeams(home, address.scope);
    if (found.length === 0) return configuration(out, json, `${plainLine(spec)}: no team registry record matches "${plainLine(address.scope)}" (by id, name or session)`);
    if (found.length > 1) {
      return configuration(out, json, `${plainLine(spec)}: "${plainLine(address.scope)}" names ${String(found.length)} teams (${found.map((one) => one.id ?? teamIdOf(one.root)).join(', ')}); say which by its id`);
    }
    addressed = found[0]!;
    if (addressed.session === undefined || addressed.session === '') {
      return configuration(out, json, `${plainLine(spec)}: team "${plainLine(address.scope)}" records no session; nothing was restarted`);
    }
  }
  // A folder that is another team's registered place is that team's: the caller's own team is
  // not carried into it (`addressedTeam`). Otherwise the pane is asked before the folder: one
  // team whose state records this caller on its pane is the team, and the launched pointer is
  // not read. None leaves the folder binding. A `--file` still names its file. On the folder
  // path only a place that holds the cwd is the team: a caller binding from that path still
  // falls through to the pointer.
  const callerTeam = addressed === null && args.values.file === undefined ? placedCallerTeam(home, io) : null;
  const folderWins = callerTeam !== null && folderOfAnotherTeam(home, io.cwd, name, callerTeam);
  const paneTeam = addressed !== null ? addressed : folderWins ? null : callerTeam;
  const binding = paneTeam !== null
    ? { kind: 'bound' as const, team: paneTeam, by: 'caller' as const }
    : args.values.file === undefined
      ? teamBinding(home, io.cwd, name, io)
      : { kind: 'unbound' as const };
  if (binding.kind === 'unreadable' || binding.kind === 'ambiguous') return configuration(out, json, binding.message);
  const placed = paneTeam !== null
    ? { kind: 'bound' as const, team: paneTeam, by: 'caller' as const }
    : binding.kind === 'bound' && binding.by === 'place' ? binding : undefined;
  const launched = args.values.file !== undefined || placed !== undefined ? undefined : launchedTeamFile(io, sources.home);
  const readOptions = {
    home: sources.home,
    // The session this run addresses: the placement check reads that session's recorded lobby.
    ...(args.values.session !== undefined ? { session: args.values.session } : {}),
    // An address runs in the session its registry record names, never one the folder implies.
    ...(addressed !== null ? { session: addressed.session } : {}),
  };
  // A launched pointer names where this session was launched from, not a copy to read: a team
  // the registry holds is read there, so a sign-off an edit wrote is never missed over the file
  // `up` launched from. A `--file` names its file, and is read as that file. A pane that
  // records this caller, or a cwd inside a registered root, does not consult the pointer:
  // the seat is read only in that team.
  const namedFile = sources.boundConfig !== undefined
    ? sources.boundConfig
    : args.values.file !== undefined
      ? readTeamConfig(io.cwd, { ...readOptions, file: args.values.file })
      : placed !== undefined
        ? readTeamConfig(placed.team.root, readOptions)
        : launched !== undefined
          ? readLaunchedTeam(launched, readOptions)
          : readTeamConfig(io.cwd, readOptions);
  // The pointer names a place, not a frozen definition: a file retired when the team moved on
  // (or an older copy left behind) must not undeclare a seat the team's current record holds. A
  // declaration is proven by any of three authorities, in order — the team this run named, the
  // team this folder holds, the team the registry records for this session — and only when none
  // declares the seat is it refused. A `--file` names one file and never falls back, and a team
  // that fails to load keeps the configuration refusal it was: neither reaches a lower authority.
  const declares = (read: LoadResult): read is LoadResult & { ok: true } =>
    read.ok && read.team.seats.some((seat) => seat.name === name);
  let loaded = namedFile;
  let declaredBy: { where: 'folder' | 'registry'; session?: string } | undefined;
  if (placed === undefined && args.values.file === undefined && launched !== undefined && namedFile.ok && !declares(namedFile)) {
    const folder = readTeamConfig(io.cwd, readOptions);
    if (declares(folder)) {
      loaded = folder;
      declaredBy = { where: 'folder' };
    } else {
      const walkedSession = walked.kind === 'seat' || walked.kind === 'pane' ? walked.session : undefined;
      const registered = registryDeclaredTeam(io, home, name, args.values.session ?? walkedSession, readOptions);
      if (registered?.kind === 'declared') {
        loaded = registered.loaded;
        declaredBy = { where: 'registry', session: registered.session };
      } else if (registered?.kind === 'unreadable') {
        loaded = registered.loaded;
      }
    }
  }
  if (!loaded.ok) {
    return configuration(out, json, loaded.errors.map((problem) => `${where(problem)}${plainText(problem.message)}`).join('\n'));
  }
  const { team, root, path } = loaded;
  const dir = dirname(path);
  // The fallback is spoken once, where the answer is read: the reader knows which team answered
  // and can find the pointer's file if it wants that one back.
  if (declaredBy !== undefined) {
    const notice = declaredBy.where === 'folder'
      ? `note: ${name} is not in the team this session was launched from; reading the team this folder holds (${path})`
      : `note: ${name} is not in the team this session was launched from; reading the team registered for session ${declaredBy.session ?? ''} (${root})`;
    if (json) notes.push(notice);
    else if (dry) out.stdout(`! ${notice}\n`);
    else out.stderr(`${notice}\n`);
  }

  // The team's text is the registry's record whenever the registry holds this team, whatever
  // file the caller named: a record that cannot be read is the refusal the plain read already
  // gives, in the same words and at the same exit, before anything is stopped or planned. Never
  // a fallback to the stale file, and never an exception out of the policy reader below.
  const teamText = readTeamTextTarget(path, { home: sources.home });
  if (!teamText.ok) return configuration(out, json, teamText.why);

  // The gate is the map's (`gateVerdict`), read in the verdict shape the branches below already
  // speak: owner or `leads` for this team, decided from records.
  const verdictOf = (who: Caller, at: SeatStanding): ReturnType<typeof gateVerdict> =>
    gateVerdict(who, team, root, home, 'restart', at, sources.now);
  // An address is judged in the addressed record's own session only: the search across the
  // root's other sessions is for a bare name, and an address never falls back to one of them.
  const fixedSession = addressed !== null ? addressed.session : args.values.session;
  const judged = fixedSession !== undefined
    ? { ...judgeCallerOf(io, fixedSession === 'default' ? undefined : fixedSession), session: fixedSession }
    : judgeCallerIn(io, dir, team, verdictOf);
  const { caller, shown, session } = judged;
  if (self) return queueSelfRestart(out, json, { home, dir, team, name, session, caller, shown, now: sources.now() });
  // The who-may-run-it verdict and the entity's main orchestrator are read before dev mode:
  // an address is admitted on proof alone, ahead of any dev-mode read, log or fold, so a refused
  // address leaves nothing in the target team's log. The entity's main orchestrator stands as,
  // and reaches as, each team lead: proven by its own head team's record, live file and recorded
  // pane, never by its seat name. A run that proves it passes the gate the way a lead of this
  // team would, and the guard below decides the rest.
  const mayChange = verdictOf(caller, standingOf(dir, session, caller));
  const mainOrchestrator = entityMainOrchestrator(io, { home, root, entity: team.entity });
  const reprovePlacedRestart = (): boolean =>
    session === team.session && args.values.file === undefined && args.values.session === undefined
    && !abandon && !fresh && pinnedResume === undefined && !isMainOrchestrator(team, name)
    && placedSeatGrantAdmits({ home, io, entity: team.entity, root, cwd: io.cwd, op: 'restart', now: sources.now() });
  const placedRestart = mayChange.kind !== 'ok' && mainOrchestrator === null && clientRun === null && reprovePlacedRestart();
  if (addressed !== null && !placedRestart && mainOrchestrator === null && mayChange.kind !== 'ok') {
    const why = `${plainLine(spec)}: only that team's owner or \`leads\`, or the entity's main orchestrator, restarts a seat by address; this call is ${plainLine(describeCaller(shown))}`;
    return callerRefused(out, json, why, undefined, 'owner-or-leads', unblockingRestartRun(argv));
  }
  // Dev mode, from the file this run restarts against: a `dev-mode` value anywhere in the
  // caller's chain governs, and `TEAMCLI_DEV_MODE` is then ignored; before any such value the
  // variable set to exactly `1` keeps its behaviour. The caller line below is folded, and so is
  // a stored approval that does not verify: dev mode says that once and continues, and never
  // signs.
  const dev = resolveDevMode('restart', io, { home: sources.home, team, root, now: sources.now() });
  if (!dry) logDevModeState(dir, 'restart', describeCaller(caller), dev, sources.now());
  let devFolded = false;
  if (session === 'default') {
    return callerRefused(out, json, 'session can\'t be "default", herdr\'s own session');
  }

  const standing = sources.standing?.(root) ?? approvalStanding(root, sources.home);
  if (standing.kind !== 'verified' && standing.kind !== 'none') {
    // Outside dev mode the refusal is the standing's own line, exactly as before. In dev mode
    // the fold is the one `check` and `up` already apply: say it and continue. The sentence is
    // the stored copy's lines. Standing cannot be renewed in this build. Nothing here writes an approval.
    if (!dev.on) return callerRefused(out, json, notInForce(standing));
    const store = findStore(root, home);
    const file = store === null ? '' : (readApproval(store)?.file ?? '');
    const sentence = unverifiedRecordSentence(`${team.project}'s approval record`, file);
    if (json) notes.push(sentence);
    else if (dry) out.stdout(`! ${sentence}\n`);
    else out.stderr(`team restart: ${plainText(sentence)}\n`);
  }
  // The live file is the record: the roster, the ceilings and the grant all read from it, and a
  // file that changed since the last approval is not a refusal.
  const ceilings = ceilingsOf(team);

  // The who-may-run-it gate: the caller, its placement, and the owner rule. Set to exactly
  // `1`, dev mode says this gate once, as a warning, and the restart continues — exactly as
  // `up` does. A stored approval that does not verify was already said above. Every other
  // refusal stays a refusal: the target placement, the CLI, the records, and trust. The
  // warning is logged where this call runs; a dry run says it beside the dry answer and
  // decides nothing.
  if (addressed !== null && dry) {
    const line = `addressed: ${name} of team ${team.project} in session ${session} (${addressed.id ?? teamIdOf(addressed.root)}) at ${root}`;
    if (json) notes.push(line);
    else out.stdout(`! ${plainText(line)}\n`);
  }
  const mayRun = clientRun !== null || mainOrchestrator !== null || placedRestart ? null : mayChange.kind === 'no-pane' ? noPaneRefusal(mayChange.name)
    : mayChange.kind === 'another-pane' ? anotherPaneRefusal(mayChange.name, mayChange.recordedPane)
      : mayChange.kind === 'refused' ? `only the owner or \`leads\` restarts a seat; this call is ${plainLine(describeCaller(shown))}${devModeExpiryNote(dev)}`
        : null;
  if (mayRun !== null) {
    const folded = devModeCallerGate(dev, mayRun);
    if (folded !== null) {
      devFolded = true;
      // The document's note is the sentence itself; the terminal's lines carry the dry run's
      // `! ` and the command's name.
      if (json) notes.push(folded);
      else if (dry) out.stdout(`! ${folded}\n`);
      else out.stderr(`team restart: ${plainText(folded)}\n`);
      if (!dry) logDevMode(dir, 'restart', describeCaller(caller), folded, sources.now());
    } else {
      // The dry answer names the refusal and the one command that unblocks it, on stdout where
      // a dry run's answers go; both paths exit through the refusal's one exit site below.
      return callerRefused(
        out,
        json,
        mayRun,
        dry ? `! restart would refuse: ${plainText(mayRun)}\n! to unblock: ${plainText(unblockingRestartRun(argv))}\n` : undefined,
        'owner-or-leads',
        unblockingRestartRun(argv),
      );
    }
  }

  // A seat cannot restart the pane it stands on. The pane arm is physical and stands for every
  // caller. The name arm is identity, not spelling: two teams may name an orchestrator the
  // same, so a run that proved it is the entity's main orchestrator elsewhere is judged by its
  // pane alone, never by the name it shares with this team's seat.
  const recordedSession = readState(dir).sessions[session] ?? emptySession();
  const recordedSeat = recordedSession.seats[name];
  const standingOn = (who: Caller | null): string | null =>
    who !== null && who.kind === 'seat' && recordedSeat?.pane !== undefined && who.pane === recordedSeat.pane
      // A pane id is one session's own: the same id in another session is another pane. A caller
      // placed in no session is held as possibly this one's.
      && (who.session === undefined || who.session === session) ? who.name : null;
  const onRecordedPane = standingOn(caller) ?? standingOn(mainOrchestrator);
  const byName = caller.kind === 'seat' && mainOrchestrator === null && caller.name === name ? caller.name : null;
  const selfName = onRecordedPane ?? byName;
  if (selfName !== null) {
    return selfRefused(out, json, selfName);
  }

  const declared = team.seats.find((seat) => seat.name === name);
  if (recordedSeat?.temporary && !declared) {
    return temporaryRefused(out, json, name, recordedSeat.temporary.like);
  }
  if (!declared) {
    return unknownRefused(out, json, name);
  }
  if (abandon && caller.kind !== 'owner' && (name === team.orchestrator || declared.human)) {
    return leadRefused(out, json, describeCaller(caller));
  }
  if (abandon && caller.kind !== 'owner' && leadsAuthorityOf(home, root, sources.now(), team) !== 'own-team') {
    return callerRefused(out, json, 'only the owner abandons a seat when leads.authority is owner-asks');
  }
  // A stopped seat is its own team's sign-off to lift: the owner, a seat this team's map admits
  // as `leads` on its recorded pane, or the entity's main orchestrator standing as its lead,
  // restarts it, and the run clears the mark in the same write that records the launch. The
  // caller gate above is not that proof on its own — dev mode folds its refusal into a warning,
  // and a client run reads past it — so the verdict itself must be `ok`, not merely unfolded.
  if (internal.idleOnly && declared.stopped) return notReadyRefused(out, json, `${name}: signed off; left for a later start`);
  if (declared.stopped && mayChange.kind !== 'ok' && mainOrchestrator === null) {
    return signedOffRefused(out, json, name);
  }

  const liveState = sources.sessionState(session);
  const running = sources.sessionRunning(session);
  if (liveState === null || running === null) return herdrRefused(out, json);
  if (liveState !== 'running' || !running) {
    // At a cold boundary a normal restart starts just its named seat through up. The same
    // admission, pair of session locks and registry move cover both entry points.
    if (!internal.idleOnly && internal.selfRequest === undefined && mayChange.kind === 'ok'
      && !abandon && !fresh && pinnedResume === undefined && !declared.human && !declared.stopped
      && clientRun === null && args.values.file === undefined && args.values.session === undefined
      && session === team.session && oldTeamSession(team) && sources.sessionState(team.project) === 'absent'
      && getTeam(home, teamIdOf(root))?.session === session && coldSessionHold(home, root, team) === null) {
      let result = '';
      let detail = '';
      const exit = await runUp([name, '--json', ...(dry ? ['--dry-run'] : [])], {
        ...io, cwd: root, stdout: (text) => { result += text; }, stderr: (text) => { detail += text; },
      }, {
        ...(sources === realSources ? realUpSources : {}), home, sessionRunning: sources.sessionRunning,
        sessionState: sources.sessionState, agents: sources.agents, now: sources.now, launch: sources.upLaunch,
        doctor: sources.doctor, ...(sources.standing === undefined ? {} : { standing: sources.standing }),
      });
      let reply: { plan?: PlanStep[]; error?: { message?: string } } = {};
      try { reply = JSON.parse(result); } catch { /* a nested diagnostic may have no JSON document */ }
      if (exit !== 0) return notReadyRefused(out, json, reply.error?.message ?? (detail.trim() || 'the cold start failed'));
      if (dry) return dryRunExit(out, json, `session ${session} -> ${team.project}; would start ${name}\n`, {
        project: team.project, seat: name, session: team.project, plan: reply.plan ?? [], notes,
      });
      const pane = readState(dir).sessions[team.project]?.seats[name]?.pane;
      if (pane === undefined) return notReadyRefused(out, json, `${name}: no pane was recorded in session ${team.project}`);
      return readyExit(out, json, dir, callerLabel(caller), name, recordedSeat?.pane ?? '(stopped)', pane,
        sources.now(), team.project, team.project, notes);
    }
    return noSessionRefused(out, json, session);
  }

  const agents = sources.agents(session);
  const workspaces = sources.workspaces(session);
  if (agents === null || workspaces === null) return herdrRefused(out, json);

  // A pane the file marks as a human's is never typed into or launched over: this command is a
  // stop followed by a launch, so it steps over the seat entirely and says why.
  if (declared.human) {
    return notReadyRefused(out, json, `${name} is a human's pane: nothing is typed into it or launched over it; left as it is`);
  }
  if (internal.selfRequest?.restoreChannel && !restorableChannelTarget(team, declared, recordedSession.seats, internal.selfRequest)) {
    return notReadyRefused(out, json, `${name}: no longer eligible for automatic channel restore; left as it is`);
  }

  // The seat's own recorded conversation, when the two team-owned records agree on it: the
  // restart resumes that conversation instead of starting a fresh one. A record that belongs to
  // another seat, team, agent or CLI, or one the seat state does not match, is never resumed —
  // the run says why and launches fresh, exactly as a restart did before. The id is the CLI's
  // own, read from the launch's herdr reading; nothing here reads a CLI home or session file.
  const ownSession = recordedSeatSession({
    home,
    root,
    herdrSession: session,
    seat: declared,
    state: recordedSeat,
  });
  let resume: string | undefined;
  // Plain words for the pre-close context line when no conversation is carried: the line before
  // the close repeats the reason this run already gave, so it never reads as a resume that
  // quietly became a fresh start. Set where each decision is made, never inferred from the line.
  let resumeNote: string | undefined;
  // The agent record's launch line after `--fresh` strips a pinned resume. The run that follows
  // starts from this line, not from the line that still named the conversation.
  let clearedLaunch: string | undefined;
  // The write that clears it from the agent record: made once the stop is accepted, so a refused
  // restart changes no record.
  let clearPin: (() => void) | undefined;
  // The pane's continuity is proven by the session the registry binds to the seat, whatever
  // resume form the new launch line can carry: a CLI with none has no resume id, and its
  // state copy may predate the id a restore kept. The live agent's session must still be the
  // recorded one; `inspectSeat` makes that comparison. A state naming another id, or a record
  // that is not this seat's, binds nothing.
  const boundSession = recordedSeatContinuity({
    home,
    root,
    herdrSession: session,
    seat: declared,
    state: recordedSeat,
  });
  const continuity = boundSession.kind === 'bound' && boundSession.recorded.launch
    ? boundSession.recorded.sessionId
    : undefined;
  const noResume = (why: string): void => {
    const said = `${name}: not resuming its recorded session (${why})`;
    if (json) notes.push(said);
    else if (dry) out.stdout(`! ${said}\n`);
    else out.stderr(`team restart: ${plainText(said)}\n`);
    if (!dry) logLine(dir, 'restart', describeCaller(caller), said, sources.now());
    resumeNote = `not resuming its recorded conversation (${why})`;
  };
  // The id to resume is the one the records bind, not one the state copy must also agree with:
  // the registry record is the proof, and a state copy naming no id is a copy that predates the
  // id, not a disagreement. A state naming another id is refused above by both readers.
  const resumeCandidate = ownSession.kind === 'bound' && ownSession.recorded.launch
    ? { id: ownSession.recorded.sessionId, launch: ownSession.recorded.launch }
    : boundSession.kind === 'bound' && boundSession.recorded.launch
      ? { id: boundSession.recorded.sessionId, launch: boundSession.recorded.launch }
      : undefined;
  if (pinnedResume !== undefined && !(ownSession.kind === 'refused' && ownSession.fresh === true)) {
    const pinnedRead = pinnedSeatSession({
      home,
      root,
      herdrSession: session,
      project: team.project,
      seat: declared,
      state: recordedSeat,
      sessionId: pinnedResume,
    });
    if (pinnedRead.kind !== 'bound') {
      return notReadyRefused(
        out,
        json,
        `${name}: cannot resume session ${plainLine(pinnedResume)} (${pinnedRead.why}); left as it is`,
      );
    }
    const pinnedLaunch = internal.selfRequest?.restoreChannel ? declared.launch : pinnedRead.recorded.launch ?? declared.launch;
    // A self-restart on a launcher runs the launcher's resolved line, never the recorded recipe
    // (a first launch can record the legacy `launch:` text): the plan carries the conversation
    // onto the resolved line, and the check before the stop verifies it. The ownership proof
    // above stands for every seat.
    const carried = selfLineFromResolver(internal.selfRequest, declared) ? null : resumeCarry(declared.cli, pinnedLaunch, pinnedResume);
    if (carried !== null && carried.kind !== 'line') {
      return notReadyRefused(
        out,
        json,
        `${name}: cannot resume session ${plainLine(pinnedResume)} (${carried.why}); left as it is`,
      );
    }
    resume = pinnedResume;
  } else if (ownSession.kind === 'refused') {
    noResume(ownSession.why);
    if (ownSession.fresh === true) {
      const named = namedResumeTarget(declared.cli, declared.launch);
      const stripped = named === null ? declared.launch : withoutResume(declared.cli, declared.launch);
      if (stripped === null) return notReadyRefused(out, json, `${name}: cannot start fresh: its resume selection cannot be removed safely`);
      clearedLaunch = stripped;
    }
  } else if (resumeCandidate !== undefined) {
    const recordedPane = recordedSeat?.pane;
    const listed = recordedPane === undefined
      ? undefined
      : agents.find((agent) => agent.name === name && agent.pane === recordedPane);
    const paneForScreen = listed?.pane ?? recordedPane;
    const atResumePicker = paneForScreen !== undefined && (() => {
      const raw = sources.screenText(session, paneForScreen, declared.cli);
      const liveCwd = listed?.cwd ?? (sources.foregroundCwd ? sources.foregroundCwd(session, paneForScreen) : null) ?? recordedSeat?.start_cwd ?? undefined;
      return readScreen(declared.cli, raw, { cwd: liveCwd ?? undefined, home: sources.home }).kind === 'resume picker';
    })();
    const liteRestart = isLite({ home, root, env: out.env, team });
    const freshFromResumePicker = atResumePicker && (dev.on || liteRestart) && !abandon && !fresh;
    const carried = resumeCarry(declared.cli, resumeCandidate.launch, resumeCandidate.id);
    // The recorded launcher's own selection, read before anything is stopped. `--fresh` (and a
    // dev-mode or lite fresh restart off a session-not-found resume picker, or a lite restart
    // whose pinned resume does not match the recorded conversation) clears a resume this version
    // can strip from the agent record's launch line, and clears the pinned conversation with it,
    // in one write. `--abandon` does not rewrite that line. A resume this version cannot strip is
    // still refused: nothing pretends the line it would run is fresh.
    const pinned = namedResumeTarget(declared.cli, resumeCandidate.launch) !== null;
    if (pinned && (fresh || freshFromResumePicker || (liteRestart && !abandon && carried.kind !== 'line'))) {
      const stripped = withoutResume(declared.cli, resumeCandidate.launch);
      const agentId = ownSession.kind === 'bound'
        ? ownSession.recorded.agentId
        : boundSession.kind === 'bound'
          ? boundSession.recorded.agentId
          : '';
      if (stripped !== null) {
        if (agentId !== '') {
          clearPin = () => {
            updateAgent(home, agentId, { launch: stripped, reach: { agent_session: null } });
            logLine(dir, 'restart', describeCaller(caller), `${name}: cleared the pinned conversation from its agent record`, sources.now());
          };
        }
        clearedLaunch = stripped;
      }
    }
    if (pinned && (abandon || fresh || freshFromResumePicker) && clearedLaunch === undefined) {
      return notReadyRefused(
        out,
        json,
        abandon
          ? `${name}: the agent record's recorded launch pins a conversation, so --abandon cannot start a fresh one; left as it is (try team restart ${name} --abandon --fresh; if the resume selection cannot be stripped, correct the agent record's recorded launch)`
          : `${name}: the agent record's recorded launch pins a conversation, so --fresh cannot start a new one; left as it is (try team restart ${name} --abandon --fresh; if the resume selection cannot be stripped, correct the agent record's recorded launch)`,
      );
    }
    if (listed?.session !== undefined && listed.session !== '' && listed.session !== resumeCandidate.id) {
      // The live pane is another conversation: resuming the recorded one would put two live
      // copies of the seat's history beside each other. The restart proceeds fresh.
      noResume('its live agent session is not the recorded one');
    } else {
      if (atResumePicker && !abandon && !fresh) {
        // The CLI itself rejected the recorded session id ("No session found" resume picker),
        // so that conversation is not resumable: in dev mode or lite start fresh without
        // --abandon; otherwise refuse cleanly rather than silently dropping the conversation.
        if (dev.on || liteRestart) {
          resumeNote = 'fresh: conversation not resumable';
        } else {
          return notReadyRefused(
            out,
            json,
            `${name}: its recorded conversation cannot be resumed (CLI reports no session found); left as it is (team restart ${name} --fresh or --abandon for a fresh start)`,
          );
        }
      } else if (carried.kind === 'line') {
        // The line selects the recorded id, or names none and takes it appended — never under
        // the caller's `--abandon` or `--fresh`, which both start a new conversation.
        const checkCwd = listed?.cwd ?? recordedSeat?.start_cwd ?? (declared.cwd ? resolve(root, declared.cwd) : root);
        const missingOnDisk = liteRestart && !abandon && !fresh
          && sources.upLaunch.conversationExists?.(declared.cli, checkCwd, resumeCandidate.id, resumeCandidate.launch) === false;
        if (missingOnDisk) {
          if (pinned) {
            const stripped = withoutResume(declared.cli, resumeCandidate.launch);
            const agentId = ownSession.kind === 'bound'
              ? ownSession.recorded.agentId
              : boundSession.kind === 'bound'
                ? boundSession.recorded.agentId
                : '';
            if (stripped !== null) {
              if (agentId !== '') {
                clearPin = () => {
                  updateAgent(home, agentId, { launch: stripped, reach: { agent_session: null } });
                  logLine(dir, 'restart', describeCaller(caller), `${name}: cleared the pinned conversation from its agent record`, sources.now());
                };
              }
              clearedLaunch = stripped;
            }
          }
          resumeNote = 'fresh: conversation not resumable';
        } else if (!abandon && !fresh) resume = resumeCandidate.id;
        else resumeNote = abandon ? 'abandoned by the caller' : 'started fresh by the caller';
      } else if (pinned && !(fresh && clearedLaunch !== undefined)) {
        if (liteRestart && !abandon && clearedLaunch !== undefined) {
          resumeNote = 'fresh: conversation not resumable';
        } else {
          // The recorded launcher names another conversation, or resumes without naming one:
          // stopping the seat and running that line would resume something nothing proved. Nothing
          // is stopped, and the fresh start is not the caller's `--abandon` either: that line would
          // run the same selection. `--fresh` is past this once the pin was stripped above: that
          // write cleared the selection, and the launch runs the stripped line.
          return notReadyRefused(
            out,
            json,
            `${name}: its recorded launcher does not select the recorded conversation; left as it is (its launch line names a conversation of its own: clear that selection from its launch line for a fresh start)`,
          );
        }
      } else if (abandon || fresh) {
        // The caller's fresh start: the id the records bind is not put on the line. A `--fresh`
        // whose pin was stripped starts from that line. Otherwise the line names no conversation
        // of its own, so running it as it is starts one.
        if (fresh && clearedLaunch !== undefined) resumeNote = 'started fresh by the caller';
        else if (carried.kind === 'refuse') noResume(carried.why);
      } else {
        // In dev mode, a non-resumable seat whose CLI already exited and whose pane is proven
        // idle at an empty shell prompt (last 1-2 lines, no agent markers) restarts fresh
        // without --abandon. Any live agent screen or dev-mode-off run still refuses.
        const freshAtShell = (() => {
          if (!dev.on || recordedPane === undefined) return false;
          const profile = profileFor(declared.cli);
          const procInfo = sources.processes?.(session, recordedPane) ?? sources.upLaunch.processInfo?.(session, recordedPane) ?? null;
          const cliExited = (listed === undefined && (procInfo === null || paneHoldsOnlyShell(procInfo)))
            || (sources.shellBack?.(session, recordedPane) === true
              && !paneStillRunning(sources.foreground(session, recordedPane), profile?.processNames ?? []));
          if (!cliExited) return false;
          const paneText = sources.upLaunch.paneText?.(session, recordedPane) ?? sources.screenText(session, recordedPane, declared.cli);
          const paneCwd = sources.foregroundCwd?.(session, recordedPane) ?? recordedSeat?.start_cwd ?? null;
          if (screenShowsAgentMarker(paneText, undefined, paneCwd)) return false;
          return bareShellEmptyPrompt(paneText, undefined, paneCwd);
        })();
        if (freshAtShell || (liteRestart && !abandon)) {
          resumeNote = 'fresh: conversation not resumable';
        } else {
          // No measured resume form on this CLI: stopping the seat would destroy a conversation
          // nothing could put back. The fresh start is the caller's explicit choice.
          return notReadyRefused(
            out,
            json,
            `${name}: its recorded conversation cannot be resumed (${carried.why}); left as it is (team restart ${name} --abandon for a fresh start)`,
          );
        }
      }
    }
  } else {
    // Neither record binds a conversation for this seat: the launch starts a fresh one.
    resumeNote = 'no recorded conversation';
  }
  if ((addressed !== null || resumeNote === 'fresh: conversation not resumable') && dry) {
    const line = resume !== undefined ? `${name}: would resume conversation ${resume}` : `${name}: would start a fresh conversation (${resumeNote ?? 'no recorded conversation'})`;
    if (json) notes.push(line);
    else out.stdout(`! ${plainText(line)}\n`);
  }

  // The client's grant, read once more under its lock immediately before the first effect, and its audit
  // line written while the lock is held. A dry run decides nothing and writes nothing.
  if (clientRun !== null && !dry) {
    const stood = authorizeClientRun(home, clientRun, 'restart', sources.now(), `seat ${name}`);
    if (stood !== null) {
      auditClientRefusal('restart', clientRun.grant, stood, sources.now());
      return clientRefused(out, json, stood);
    }
  }

  if (internal.idleOnly && (resume === undefined || recordedSeat?.pane === undefined || recordedSeat.launched === undefined || recordedSeat.agent_session !== resume)) {
    return notReadyRefused(out, json, `${name}: has no running, recorded conversation that can be kept; left for a later start`);
  }
  const selfRequest = internal.selfRequest ?? (internal.idleOnly ? {
    seat: name, pane: recordedSeat!.pane!, launched: JSON.stringify(recordedSeat!.launched), conversation: resume!,
  } : undefined);
  if (selfRequest !== undefined && selfRequest.seat !== name) {
    return notReadyRefused(out, json, `${name}: a self-restart request for ${plainLine(selfRequest.seat)} restarts no other seat; left as it is`);
  }
  const callerText = clientText ?? (selfRequest?.restoreChannel && !selfRequest.ownRestore
    ? 'daemon for terminal-host channel restore'
    : selfRequest === undefined ? describeCaller(caller) : `daemon for ${name}'s own request`);
  const performed = await performRestart({
    out,
    json,
    notes,
    ...(selfRequest === undefined ? {} : { selfRequest }),
    dir,
    root,
    home,
    path,
    launchFile: launchTeamFile(loaded),
    team,
    session,
    name,
    declared,
    recorded: recordedSeat,
    agents,
    abandon,
    owner: clientRun === null && caller.kind === 'owner',
    callerText,
    standing,
    ceilings,
    dev,
    devFolded,
    rulesOrigin: rulesOriginOf(loaded.source),
    command: 'restart',
    endReason: 'restart',
    dry,
    allowGrokAdoption: !placedRestart && !fresh && !abandon && pinnedResume === undefined && selfRequest === undefined && !declared.stopped,
    ...(placedRestart ? { reprovePlacedRestart } : {}),
    allowCodexFolderTrust: declared.cli === 'codex' && !abandon && selfRequest === undefined && clientRun === null
      && mayChange.kind === 'ok' && caller.kind === 'seat' && isLeadSeat(team, caller.name)
      && recordsCallerAt(dir, session, caller)
      && pretrustModeOf({ home, entity: team.entity, teamRoot: root, team, now: sources.now() }) !== 'off',
    ...(resume === undefined ? {} : { resume }),
    ...(pinnedResume === undefined && !internal.idleOnly ? {} : { pinnedResume: true }),
    ...(resumeNote === undefined ? {} : { resumeNote }),
    ...(continuity === undefined ? {} : { continuity }),
    // The sign-off this run lifts is cleared in the same write that carries the launch: after
    // the old pane is closed and before the launch reads the file's own words. A launch that
    // does not reach ready puts it back: the failed run leaves the mark exactly as it was.
    ...(declared.stopped
      ? {
        declare: () => rewriteSeatEntry(path, name, home, false, {
          caller: mainOrchestrator ?? caller, rule: io.general !== undefined ? `general-grant:${io.general.grantId}`
            : mainOrchestrator !== null ? 'entity-main-orchestrator' : 'owner-or-leads',
          ...(io.general !== undefined ? { client: io.general.clientId } : {}),
        }, sources.now),
        restore: () => rewriteSeatEntry(path, name, home, true, {
          caller: mainOrchestrator ?? caller, rule: io.general !== undefined ? `general-grant:${io.general.grantId}`
            : mainOrchestrator !== null ? 'entity-main-orchestrator' : 'owner-or-leads',
          ...(io.general !== undefined ? { client: io.general.clientId } : {}),
        }, sources.now),
      }
      : {}),
    ...(clearedLaunch !== undefined
      ? { registryLaunch: clearedLaunch }
      : boundSession.kind === 'bound' && boundSession.recorded.launch
        ? { registryLaunch: internal.idleOnly || selfRequest?.restoreChannel ? declared.launch : boundSession.recorded.launch }
        : {}),
    ...(clearPin === undefined ? {} : { stopped: clearPin }),
    ...(args.flags.has('resolve-launch') ? { resolveLaunch: true } : {}),
    now: sources.now,
    sources,
  });
  switch (performed.kind) {
    case 'dry':
      return dryRunExit(out, json, performed.text, {
        project: team.project,
        session,
        seat: name,
        plan: performed.plan,
        notes,
      });
    case 'replaced':
      return replacedRefused(out, json, name, performed.takeable);
    case 'abandon-working':
      return abandonWorkingRefused(out, json, name);
    case 'busy':
      return busyRefused(out, json, performed.message);
    case 'deferred':
      refuse(out, json, 'restart', { id: 'restart.deferred', message: performed.message, repair: null });
      // exit: restart.deferred
      return 1;
    case 'continuity':
      refuse(out, json, 'restart', { id: 'restart.continuity', message: performed.message, repair: null });
      // exit: restart.continuity
      return 1;
    case 'not-ready':
      return notReadyRefused(out, json, performed.message);
    case 'herdr':
      return herdrRefused(out, json);
    case 'run-lock':
      return runLockRefused(out, json, performed.held, session, dir, performed.startedAt);
    case 'ready': {
      // The restarted seat sits at the sidebar's end: the automatic order pass runs
      // detached when the tail is idle, or the answer carries its one hint line. Off
      // under the sidebar policy's manage word, and silent inside an order pass. The
      // restart is already earned; this never bends its answer.
      const orderNote = performed.adopted ? null : (sources.autoOrder ?? maybeAutoOrder)(
        {
          root, dir, team, session,
          ...(args.values.file !== undefined ? { file: args.values.file } : {}),
          manage: sidebarPolicy({ home, root, team, now: sources.now() }).manage,
        },
        { ...realAutoOrderSources, workspaces: sources.workspaces, agents: sources.agents },
      );
      if (orderNote !== null) {
        if (!json) out.stdout(`team restart: ${plainText(orderNote)}\n`);
        notes.push(`team restart: ${orderNote}`);
      }
      if (performed.effortNote !== undefined) internal.onEffortReadBack?.(performed.effortNote);
      if (performed.permissionModeNote !== undefined) {
        const detail = `${name}: ${performed.permissionModeNote}`;
        logLine(dir, 'restart', clientText ?? describeCaller(caller), detail, sources.now());
        const line = `team restart: ${detail}`;
        if (!json) out.stdout(`${plainLine(line)}\n`);
        notes.push(line);
      }
      return readyExit(
        out,
        json,
        dir,
        selfRequest?.restoreChannel ? callerText : clientText ?? describeCaller(caller),
        name,
        performed.oldPane,
        performed.pane,
        sources.now(),
        team.project,
        session,
        notes,
        performed.pullOnly,
        performed.handoverAsked,
        performed.handover,
        performed.effortNote,
        performed.adopted,
      );
    }
    default: {
      // Every result the launch sequence returns is handled above. This arm is the contract the
      // exit gate reads: a run that ends in a shape this version does not know can only be a bug.
      const unknown: never = performed;
      throw new Error(`restart: unhandled result ${JSON.stringify(unknown)}`);
    }
  }
}

/** Which command runs the shared launch sequence: the word its log lines carry, and the reason
 *  the old session's record ends with. */
export type PerformCommand = 'restart' | 'swap';

/** What the shared launch sequence is handed: the seat as the file now declares it, the world it
 *  was inspected in, and the caller's own words. `restart` and the swap's run both call it, so
 *  there is one stop-and-launch sequence in the tool. */
export type PerformInput = {
  out: Io;
  json: boolean;
  /** The plain output's working lines, collapsed onto the document under `--json`. */
  notes: string[];
  dir: string;
  root: string;
  home: string;
  path: string;
  /** The team file the launch names, when the caller already knows it: the file a file-team load
   *  read, absent for a registry team, whose record is the definition and whose file beside it
   *  need not exist. A caller that does not say (the swap's run, a direct caller) leaves the
   *  question to the writer's seam in the sequence below, which names the file only where the
   *  file is the team. `path` stays the root's file path for every read. */
  launchFile?: string;
  team: TeamFile;
  session: string;
  name: string;
  declared: Seat;
  /** The seat as the file will declare it once the stop is done: a swap's recipe. Absent, the
   *  declaration is `declared` and the run is a restart. The inspection reads `declared` (the
   *  pane still runs the old CLI); the preflight and the launch read this one. */
  next?: Seat;
  recorded: SeatState | undefined;
  agents: readonly HerdrAgent[];
  abandon: boolean;
  /** The swap observed the screen at the CLI's rate limit or provider error: that pane cannot
   *  finish its task and cannot answer, so it is closed without typing. Every other blocked
   *  screen — permission, trust, question, exit question, vendor notice — keeps its refusal. */
  broken?: boolean;
  owner: boolean;
  callerText: string;
  standing: Standing;
  ceilings: Ceilings;
  dev: DevModeRun;
  devFolded: boolean;
  /** Registry wording when the team was read from the registry; file wording for a real team.yaml. */
  rulesOrigin?: RulesOrigin;
  command: PerformCommand;
  endReason: 'restart' | 'swap';
  /** The dry run: preflight, then the plan, and nothing stopped or launched. */
  dry: boolean;
  /** A swap dry-run whose worktree is not yet created on disk: skip existence checks on the
   *  planned worktree folder while still running live seat inspection and launch preflight. */
  pendingWorktree?: boolean;
  /** Re-check a placed grant under the session lock before stopping or launching anything. */
  reprovePlacedRestart?: () => boolean;
  /** An ordinary restart can finish naming a launch that already reached its prompt. */
  allowGrokAdoption?: boolean;
  /** The ordinary gate proved the initiating lead at its own pane. */
  allowCodexFolderTrust?: boolean;
  /** The recorded CLI session id the new launch resumes, where a swap keeps the conversation.
   *  Absent when the CLI changed or cannot resume: the run asks for a handover instead. */
  resume?: string;
  /** True when `resume` was explicitly pinned via `--resume <cli-session-id>`. */
  pinnedResume?: boolean;
  /** The daemon's idle-only request: under the run lock, the seat must still
   *  be on the request's pane with the request's launch, at an empty, recognised idle prompt —
   *  no unsent text, no dialog, no unread screen — or nothing is stopped. Stricter than the
   *  ordinary locked recheck, which copies a draft and closes a settings dialog. */
  selfRequest?: SelfRequest;
  /** Plain words for the pre-close context line when `resume` is absent: no recorded
   *  conversation, not resuming one with its reason, or a carried one dropped before the launch.
   *  The line then states why the relaunch starts a fresh conversation. */
  resumeNote?: string;
  /** The registry-bound session id this restart proves a restored pane against. Absent when no
   *  binding exists, or the CLI has no measured resume form and the state copy names no id: the
   *  pane is then never tied to the launch, and a replaced process is left as it is. */
  continuity?: string;
  /** Registry recipe bound to the resume id. */
  registryLaunch?: string;
  /** The handover path the new conversation reads first. Only a file already written there is
   *  used: nothing is typed into the old conversation to ask for one. */
  handover?: { path: string };
  /** Called once the stop is accepted (or there was nothing to stop), before any launch: what the
   *  caller's own choice writes to the records. A refused run never calls it. */
  stopped?: () => void;
  /** Writes the team file's new declaration, after the old pane is closed and before the hooks
   *  and the launch — the launch reads the file's own words. A failure is a truthful abort: the
   *  sequence ends before the hooks, the brief and the launch, and the caller reports it as a
   *  refusal. A swap keeping its queue record on that abort is the caller's rule (the ruling of
   *  2026-10-19). */
  declare?: () => { ok: true } | { ok: false; why: string };
  /** Puts back what `declare` changed when the launch this run declared does not reach ready: a
   *  revival's sign-off, or a swap's old declaration (`src/swap/launch.ts`). The team file is
   *  rewritten in one validated write, and a failed launch leaves the seat's entry as it was. */
  restore?: () => { ok: true } | { ok: false; why: string };
  now(): Date;
  sources: RestartSources;
  /** The launch argv comes from the seat's declarative launcher. Absent keeps today's line. */
  resolveLaunch?: boolean;
};

/** What the launch's own screen says the new conversation is, read back after ready. */
export type ReadBack =
  | { kind: 'match'; model: string }
  | { kind: 'mismatch'; expected: string; shown: string }
  | { kind: 'unread' };

export type PerformResult =
  | { kind: 'dry'; text: string; plan: PlanStep[] }
  | { kind: 'replaced'; takeable: boolean }
  | { kind: 'abandon-working' }
  | { kind: 'busy'; message: string }
  /** A self-restart found its seat not idle at an empty prompt before anything was stopped. */
  | { kind: 'deferred'; message: string }
  /** A self-restart's conversation could not be resumed: the seat was stopped, nothing fresh started. */
  | { kind: 'continuity'; message: string }
  /** `folder`: where a launch that went out and did not reach ready was started. */
  | { kind: 'not-ready'; message: string; folder?: string; modelMismatch?: true }
  | { kind: 'herdr' }
  | { kind: 'run-lock'; held: number; startedAt: number | null }
  | {
      kind: 'ready';
      oldPane: string;
      pane: string;
      readBack: ReadBack;
      adopted?: true;
      effortNote?: string;
      permissionModeNote?: string;
      /** The handover file the launch was actually given. Absent when no file was there to read,
       *  so a caller never reports a handover the launch did not get. */
      handover?: string;
      /** The checkpoint that was on record when no file was there: the ask's own path, so the
       *  caller can tell the lead the restart ran from the previous checkpoint and it may be
       *  stale. Absent when no ask stood, and when one stood and the file was there (`handover`). */
      handoverAsked?: string;
      /** Why the registry holds no record binding this seat, when it does not: the seat runs,
       *  but native delivery cannot resolve it and only pull reaches it. */
      pullOnly?: string;
    };

export async function performRestart(input: PerformInput): Promise<PerformResult> {
  const {
    out,
    json,
    notes,
    dir,
    root,
    home,
    path,
    team,
    session,
    name,
    declared,
    agents,
    abandon,
    owner,
    callerText,
    standing,
    ceilings,
    dev,
    devFolded,
    dry,
    now,
    sources,
  } = input;
  const recordedSeat = input.recorded;
  const recordedSession = readState(dir).sessions[session] ?? emptySession();
  const codexTrustRetry = input.allowCodexFolderTrust
    ? (cwd: string, frame: string): boolean => freshFolderTrustChoice(frame, cwd, home, 'codex') === 'trust'
      && proveCodexFolder({ dir, root, home, team, session, name, cwd })?.intact() === true
    : undefined;
  // The declaration the launch reads: a swap's recipe, when one is handed in; a restart's own
  // file entry otherwise. The inspection above it reads the old declaration — the pane still
  // runs the old CLI.
  const next = input.next ?? declared;
  const clockNow = () => (typeof sources.now === 'function' ? sources.now() : now());
  const quotaHoldOf = () => accountQuotaHold(home, quotaSeat(root, session, next), clockNow().getTime(), { current: declared });
  const quotaHold = quotaHoldOf();
  if (quotaHold !== undefined) return { kind: 'not-ready', message: accountQuotaWords(quotaHold) };
  if (input.allowGrokAdoption && next.cli === 'grok') {
    const adoption = await adoptGrokLaunch(input);
    if (adoption !== undefined) return adoption;
  }
  // The team file this launch names to the CLI it starts. A caller that read the team itself
  // says; a caller that hands only the root's path (the swap's run, a direct caller) asks the
  // writer's own seam, the same question a launched pointer's reader asks: a registry team's file
  // beside the root need not exist and is never named, and every other file is the team the
  // launch reads. Naming no file is not the same as naming a missing one: the launched seat
  // resolves a registry team from the registry.
  const launchFile = input.launchFile ?? (teamTextTarget(path, { home }).kind === 'file' ? path : undefined);
  const noteIo: Io = json
    ? { ...out, stdout: (text: string) => { notes.push(...text.split('\n').filter((line) => line !== '')); } }
    : out;

  // Inspect the target seat's current pane before any preflight or stop.
  let continuitySession = input.command === 'restart' ? (input.continuity ?? input.resume) : undefined;
  // Every direct restart caller (including swap and watchdog recovery) makes
  // the same launch-compatibility check; the old pane's continuity stays intact.
  const compatible = recordedSeatSession({ home, root, herdrSession: session, seat: next, state: recordedSession.seats[name] });
  if (compatible.kind === 'refused' && compatible.fresh === true) {
    const stripped = namedResumeTarget(next.cli, next.launch) === null ? next.launch : withoutResume(next.cli, next.launch);
    if (stripped === null) return { kind: 'not-ready', message: `${name}: cannot safely remove its incompatible resume selection` };
    input.resume = undefined;
    input.registryLaunch = stripped;
    input.resumeNote = `not resuming its recorded conversation (${compatible.why})`;
  }
  const vibeRules = declared.cli === 'vibe' ? rulesFilePath(team.project, root, home, name) ?? undefined : undefined;
  const liteMode = isLite({ home, root, env: out.env, team });
  const inspect = (held: SeatState | undefined, listed: readonly HerdrAgent[],
    records: Readonly<Record<string, SeatState>>) =>
    inspectSeat(root, session, name, declared, held, listed, abandon, owner, sources, input.broken === true,
      input.command === 'restart', continuitySession, records, codexTrustRetry, vibeRules, input.dev.on, liteMode);
  const inspected = inspect(recordedSeat, agents, readState(dir).sessions[session]?.seats ?? {});
  if (inspected.kind === 'replaced') return { kind: 'replaced', takeable: inspected.takeable };
  if (inspected.kind === 'abandon-working') return { kind: 'abandon-working' };
  // A seat whose conversation changed in place (a `/clear`) has a way back that loses nothing: the
  // proven rebind, named only when its proof holds now, or its recorded conversation resumed in
  // its own CLI.
  const busyText = (seen: Extract<InspectedSeat, { kind: 'busy' }>): string => seen.otherConversation === undefined ? seen.message
    : `${seen.message} (${conversationWay({ root, dir, session, seat: declared, sources: { home, launch: sources.upLaunch, ...(sources.sockets === undefined ? {} : { sockets: sources.sockets }) } }, seen.otherConversation)})`;
  if (inspected.kind === 'ok' && input.selfRequest !== undefined) {
    const strict = selfStrictProblem(name, input.selfRequest, inspected);
    if (strict !== null) return strict;
  }
  if (inspected.kind === 'busy') return input.selfRequest !== undefined ? deferredOf(busyText(inspected), input.selfRequest) : { kind: 'busy', message: busyText(inspected) };

  // Preflight the relaunch before stopping the seat so a preflight refusal leaves the seat running.
  const profile = profileFor(next.cli);
  if (!profile) {
    return { kind: 'not-ready', message: `no launch profile for \`${plainLine(next.cli)}\` in this version` };
  }
  // Missing or project-relative trust is not a refusal: trust only the lobby and project root
  // at runtime (never widening and never editing the file), matching `up` and `add`.
  const derived = derivedTrust({ ...team, session }, root, home);
  const runTeam = derived === null ? team : { ...team, trust: derived.trust };
  if (derived !== null) noteIo.stdout(`team ${input.command}: ${plainText(derived.warning)}\n`);
  for (const problem of placedProblems(runTeam, root, home, undefined, session)) {
    return { kind: 'not-ready', message: problem.message };
  }
  const pendingWorktree = dry && input.pendingWorktree === true;
  const cwdProblem = !pendingWorktree && derived !== null && !insideTrust(next.cwd, runTeam.trust, root, home)
    ? seatCwdRefusal(next, recordedSession.worktrees, root, { home, env: out.env })
    : null;
  if (cwdProblem !== null) {
    return { kind: 'not-ready', message: cwdProblem };
  }
  const migrated = isMigratedTrust(runTeam.trust);
  const teamLobby = lobbyOf(home, root, { ...runTeam, session });
  let verifiedLobby: string | undefined;
  let lobbySeen: LobbySeen | undefined;
  const restartSeatFolders = [...new Set([...runTeam.seats.map((s) => s.name), next.name])];
  if (migrated) {
    const gate = verifyLaunchLobby(home, { create: false, lobby: teamLobby, projectRoot: root, lite: liteMode, env: out.env, seatFolders: restartSeatFolders });
    if (!gate.ok) return { kind: 'not-ready', message: gate.text };
    if ('path' in gate) {
      verifiedLobby = gate.path;
      lobbySeen = { path: gate.path, dev: gate.dev, ino: gate.ino, files: gate.files };
    }
  }
  let start: ReturnType<typeof seatStart> = pendingWorktree
    ? { cwd: next.cwd }
    : seatStart({ ...runTeam, session }, next, root, home, verifiedLobby, worktreeOf(recordedSession, next.name)?.path, recordedSession);
  if ('problem' in start) {
    return { kind: 'not-ready', message: start.problem };
  }
  const doctorTeam = { ...team, seats: [next] };
  if (sources.doctor !== undefined) {
    const doctorSources = out.env === undefined ? sources.doctor : { ...sources.doctor, env: out.env };
    for (const finding of doctorFindings(doctorTeam, root, dir, session, doctorSources, [], standing, team, [], [], input.rulesOrigin ?? 'file')) {
      if (blocksLaunch(finding)) {
        if (finding.text.includes('team approve') || finding.text.includes('never approved')) continue;
        // Dev mode already said this standing and is continuing. The preflight must not refuse
        // the same record a second time. Nothing here signs.
        if (dev.on && standing.kind !== 'verified' && standing.kind !== 'none' && finding.text === notInForce(standing)) continue;
        if (finding.text.includes(' is read at start by ')) continue;
        return { kind: 'not-ready', message: finding.text };
      }
    }
  }
  const samples: SwapSample[] = [];
  const machineNow = sources.machine?.(root);
  const machineProblem = machineNow ? launchLimit(machineNow, team.machine, samples, clockNow().getTime()) : null;
  if (machineProblem) return { kind: 'not-ready', message: machineProblem };

  const remainingAgents = agents.filter((agent) => agent.name !== name);
  const runningSeats = runningOf(remainingAgents, team, recordedSession);
  const room = ceilingProblem(ceilings, runningSeats, next);
  if (room) return { kind: 'not-ready', message: room };

  const budgets = budgetsInForceOf(standing, team);
  const budgetDecision = (sources.seatBudget ?? seatBudget)(
    budgets,
    loadReadings(dir),
    next,
    clockNow().getTime(),
    loadSpendReadings(dir),
  );
  if (budgetDecision.kind === 'refuse') {
    return { kind: 'not-ready', message: budgetDecision.why };
  }

  const liveRules = standing.kind !== 'verified' || owner;
  const planSeat = buildUpSeat(standing, team, next, start, root, home, liveRules, input.rulesOrigin ?? 'file');
  if (pendingWorktree) planSeat.worktreeToCreate = true;
  if (input.command === 'restart' && next.cli === 'codex') planSeat.explicitResumeCwd = true;
  // Rules that name a folder this machine cannot fill refuse the restart here, before the seat
  // is stopped or its record touched: the running seat keeps running on the rules it has.
  if (planSeat.rulesProblem !== undefined) {
    return { kind: 'not-ready', message: `${next.name}: ${planSeat.rulesProblem}` };
  }
  // Carried start folders that do not read refuse before the seat is stopped or touched.
  const carriedProblem = carriedStartFolderProblem(recordedSession, session, dir);
  if (carriedProblem !== null) return { kind: 'not-ready', message: carriedProblem };
  // A named launcher resolves on its own (8cf63fb22), except in a preset swap: the swap resolved
  // its team preset itself and wrote the line, so restarting it resolves nothing again (and asks no
  // launcher-file cover the swap's own resolution did not ask). A shipped launcher always resolves.
  const resolveLaunch = planSeat.launcher !== undefined
    && (input.command !== 'swap' || isShippedLauncher(planSeat.launcher));
  // The planned seat then runs the line the swap wrote, as a seat with no launcher does.
  if (!resolveLaunch) delete planSeat.launcher;
  // The plan falls back on the team's entry for a seat with no vendor of its own, and on a swap
  // that entry is still the seat's old one.
  if (input.next !== undefined) planSeat.vendor = next.vendor;
  const tree = worktreeOf(recordedSession, next.name);
  if (tree !== undefined) planSeat.worktree = tree.path;
  // The workspaces `team` made for this seat that no record names any more: the plan closes them
  // before its launch, each re-proved immediately before the close. The pane this restart stops,
  // and every pane a record names, is never one of them.
  const orphans = sources.upLaunch === undefined ? [] : teamSeatOrphans({
    places: teamPlaces({ ...team, session }, root, home),
    declared: team.seats,
    root,
    home,
    session,
    state: recordedSession,
    seats: [{ name: next.name, folders: [planSeat.cwd, planSeat.worktree, ...declaredSeatFolders({ ...team, session }, next, root, home, recordedSession)] }],
    alsoNamed: { panes: [inspected.agent?.pane], workspaces: [inspected.agent?.workspace] },
    keep: new Set(out.env.HERDR_PANE_ID === undefined || out.env.HERDR_PANE_ID === '' ? [] : [out.env.HERDR_PANE_ID]),
    reads: {
      workspaces: sources.workspaces?.(session)?.map((one) => ({ id: one.id, label: one.label ?? '' })) ?? null,
      agents,
      workspacePanes: (workspace) => sources.upLaunch.workspacePanes?.(session, workspace) ?? null, paneCwd: (pane) => sources.upLaunch.paneCwd?.(session, pane) ?? null, processes: (pane) => sources.upLaunch.processInfo?.(session, pane) ?? null, foreground: (pane) => sources.upLaunch.foreground(session, pane),
    },
  });
  if (orphans.length > 0) planSeat.orphans = orphans.map(({ seat: _seat, ...orphan }) => orphan);
  if (resolveLaunch && input.resume !== undefined) planSeat.resolveSession = input.resume;
  // A shipped launcher's resolved line names no conversation of its own: without this, a restart
  // that logs "resuming" starts the seat blank. A launcher file's line keeps its own resume block.
  if (resolveLaunch && input.resume !== undefined && resumeMustRideLine(planSeat.launcher, input.selfRequest !== undefined)) planSeat.resumeRequired = true;
  // A self-restart resumes its conversation or does not run: one with no conversation to carry
  // is refused before anything is touched.
  if (input.selfRequest !== undefined && input.resume !== input.selfRequest.conversation) {
    return { kind: 'continuity', message: `${name}: its conversation ${input.selfRequest.conversation} is not the one this restart would resume; nothing was stopped` };
  }
  // A shipped launcher is package code and needs no cover; a launcher file in the team's folder does.
  if (resolveLaunch && !isShippedLauncher(planSeat.launcher)) {
    const covered = launcherCoverRefusal(
      root,
      standing.kind === 'verified' ? standing.record.approval.fingerprints.sections : undefined,
      { home, root, env: out.env, team },
    );
    if (covered !== null) return { kind: 'not-ready', message: covered };
  }
  const launcherDiscovery = resolveLaunch ? loadTeamLaunchers(root) : undefined;
  if (input.registryLaunch) planSeat.launch = withoutOwnCliHookSettings(next.cli, input.registryLaunch, dir, session, next.name);
  if (next.cli === 'codex') {
    const recipe = currentCodexRecipe(planSeat.launch);
    if (recipe === null) return { kind: 'not-ready', message: `${name}: its obsolete Codex feature override cannot be safely removed from its launch line; update that recipe before restarting` };
    planSeat.launch = recipe;
  }
  const declaredLaunch = planSeat.launch;
  // The recorded conversation, resumed on the new declaration. The profile decides whether the
  // CLI can carry the id at all; the attempt is the log's fact, never a claim that it resumed
  // losslessly. It is applied before the dry answer so the plan prints the line the launch would
  // run; the log line itself is written once the seat is down and the launch is going out.
  let resumed: string | undefined;
  // The caller's plain words for why no conversation is carried; the drop below replaces them
  // with its own reason, so the context line always names the decision that stood last.
  let resumeNote = input.resumeNote;
  if (input.resume !== undefined && selfLineFromResolver(input.selfRequest, next)) {
    // The launcher's resolved line runs, not this recipe: the plan carries the conversation onto
    // it (`resumeRequired`), and the check before the stop verifies the final target.
    resumed = input.resume;
  } else if (input.resume !== undefined) {
    const carried = resumeCarry(next.cli, planSeat.launch, input.resume);
    if (carried.kind === 'line') {
      planSeat.launch = carried.line;
      resumed = input.resume;
    } else if (namedResumeTarget(next.cli, planSeat.launch) !== null) {
      const stripped = liteMode ? withoutResume(next.cli, planSeat.launch) : null;
      if (stripped !== null) {
        planSeat.launch = stripped;
        resumeNote = 'fresh: conversation not resumable';
      } else {
        // The line this launch would run names a conversation of its own: stopping the seat would
        // destroy one nothing proved while resuming another. The stop is not made, and `--abandon`
        // is no way out either: it would run the same line.
        return {
          kind: 'not-ready',
          message: `${name}: its launch line does not select the recorded conversation; left as it is (its launch line names a conversation of its own: clear that selection from its launch line for a fresh start)`,
        };
      }
    } else {
      // The line this launch would run cannot take the id: the CLI has no measured resume form,
      // or the line sets a session of its own. The launch runs fresh, and the context line says
      // so with the same reason, rather than reading as a resume that quietly became a start.
      resumeNote = `not resuming its recorded conversation (${carried.why})`;
    }
  }
  // The entity model rule's word on the model the line about to run names, read before the seat
  // is stopped. Two lines can run: the declaration's own (a fresh start, and the line a resume
  // falls back to when its binding changed), and the recorded conversation's carried line when
  // the launch resumes. Both are judged, so no path out of this run names an unchecked model.
  // A dry run answers the same way, since it would run the same line.
  const launchRule = readEntityModelRule(home, team);
  const refusalOf = (launch: string) =>
    launchRefusal({ name: declared.name, role: declared.role, cli: next.cli, launch }, launchRule);
  const policyProblem = refusalOf(next.launch) ?? (resumed === undefined ? null : refusalOf(planSeat.launch));
  if (policyProblem !== null) return { kind: 'not-ready', message: `${name}: ${policyProblem}` };
  // The plan writes its launch words onto the seat it is handed: the preview reads a copy, so the
  // seat this run prints and launches is the one it planned before.
  const preview = upPlan({
    root,
    session,
    sessionRunning: true,
    ...(input.dev.on || liteMode ? { freshUnresumable: true } : {}),
    seats: [dry ? planSeat : { ...planSeat }],
    startFolders: placedStartFolders(team.seats, recordedSession),
    watchAlive: true,
    teamFile: launchFile,
    cliHooks: plannedCliHooks(dir, session, [planSeat]),
    briefEpochs: currentBriefEpochs(dir, session),
    watchLabel: watchLabel(team.project),
    // The home and the team let the plan read the seat's codex-daemon policy, as `team up` does.
    home,
    team,
    env: out.env,
    // The state folder the launch below plans with, so the preview decides a managed Codex
    // endpoint exactly as the launch does (launcher resolution included) and its preconditions
    // can be read before the stop.
    ...(sources.upLaunch?.codexEndpoint === undefined ? {} : { stateDir: dir }),
    // The same secret store the launch below reads, so the preview refuses exactly what it would.
    ...(sources.upLaunch?.secretStore === undefined ? {} : { secretStore: sources.upLaunch.secretStore }),
    ...(resolveLaunch ? { resolveLaunch: true as const, launcherDiscovery } : {}),
  });
  // One read-only eligibility inspection for the preview and the locked live recheck.
  const restartEndpointProblem = (): string | null => {
    const preflight = sources.upLaunch?.codexEndpoint?.preflight;
    if (preflight === undefined) return null;
    for (const step of preview) {
      const op = step.do;
      if (op !== undefined && op.do === 'launch' && op.seat === name && op.codexEndpoint !== undefined) {
        return preflight({ dir: op.codexEndpoint.dir, session, seat: name });
      }
    }
    return null;
  };
  const inspectRestartLaunch = (seen: Extract<InspectedSeat, { kind: 'ok' }>, record: SeatState | undefined): PerformResult | undefined => {
    if (planSeat.lobby === true && verifiedLobby !== undefined) {
      const folderError = verifySeatLobbyFolder(verifiedLobby, planSeat.cwd, next.name, { allowMissing: true });
      if (folderError !== null) return { kind: 'not-ready', message: `${next.name}: ${folderError}` };
    }
    const held = preview.find((step) => step.do?.do === 'refuse' && step.do.seat === name);
    if (held?.do?.do === 'refuse') {
      return input.selfRequest !== undefined
        ? { kind: 'continuity', message: `${name}: ${held.do.why}; its self-restart does not run, nothing was stopped` }
        : { kind: 'not-ready', message: `${name}: ${held.do.why}; left as it is` };
    }
    // Check existing channel files while the old CLI still runs. This is read-only: the
    // actual pair publication binds the new claim later and checks again immediately at spawn.
    const channelLaunch = preview.find((step) => step.do?.do === 'launch' && step.do.seat === name)?.do;
    if (channelLaunch?.do === 'launch' && channelLaunch.channel !== undefined && channelLaunch.cwd !== undefined) {
      try {
        // An admitted revival clears its sign-off through declare before publication.
        // Preflight that active declaration without writing it; actual channel preparation
        // still reloads the registered record and refuses a sign-off that was not cleared.
        const channelSeat = next.stopped && input.declare !== undefined ? { ...next, stopped: false } : next;
        const folderProblem = channelStartFolderProblem(channelSeat, root, teamLobby, channelLaunch.cwd, isLeadSeat(team, name));
        if (folderProblem !== null) throw new Error(folderProblem);
        // A caller-supplied settings source is checked without reading arbitrary files. Generated
        // hook settings are installed later; only a line already setting its own source enters here.
        const customMcp = cliWordList('claude-code', planSeat.launch)?.some((word) => word === '--mcp-config' || word.startsWith('--mcp-config=') || word === '--strict-mcp-config') === true;
        if (setsSettings('claude-code', planSeat.launch) || customMcp) channelApprovalCommand(channelLaunch.command, root, session, name, join(channelLaunch.cwd, '.mcp.json')).check();
        let present = true;
        try { lstatSync(channelLaunch.cwd); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') present = false; else throw error; }
        if (present) planChannelPair({ ...channelLaunch.channel, seat: name, session, cwd: channelLaunch.cwd,
          ...(recordedSession.renamed_from === undefined ? {} : { previousSession: recordedSession.renamed_from }) }, planSeat.lobby === true);
      } catch (error) {
        return { kind: 'not-ready', message: `${name}: its channel could not be prepared: ${error instanceof Error ? error.message : String(error)}; nothing was stopped or launched` };
      }
    }
    if (input.command === 'restart' && seen.agent !== undefined) {
      const login = relaunchLoginProblem({ seat: next, team, root, home }, sources.authCommand);
      if (login !== null) return { kind: 'not-ready', message: `${name}: ${login}; nothing stopped` };
    }
    if (seen.deadShell !== undefined) {
      const oldStart = recordedStartFolder(record);
      if (oldStart === undefined || !sameFolderOnDisk(root, oldStart, planSeat.cwd)) {
        return { kind: 'busy', message: `${name}: its empty launch shell is in another start folder; nothing launched` };
      }
    }
    if (seen.agent !== undefined) {
      const endpointProblem = restartEndpointProblem();
      if (endpointProblem) return { kind: 'not-ready', message: `${name}: ${endpointProblem}; left running, nothing typed` };
      if (!abandon && seen.restoredPane?.closeOnly !== true) {
        const binding = bindPane({ name, pane: seen.agent.pane, workspace: seen.agent.workspace,
          stop: sources.launch?.stopIo?.(session, seen.agent.pane, name),
          records: readState(dir).sessions[session]?.seats ?? {}, planned: record,
          agents: () => agentsNow(sources, session) });
        if (binding.kind === 'no') return { kind: 'busy', message: `${name}: ${binding.why}; left as it is (team restart ${name} --abandon closes it)` };
      }
    }
    return undefined;
  };
  const launchProblem = inspectRestartLaunch(inspected, recordedSeat);
  if (launchProblem !== undefined) return launchProblem;
  // The final line, launcher resolution included, must target the requested conversation.
  if (!dry && input.selfRequest !== undefined) {
    const problem = selfResumeProblem(name, next.cli, preview, input.selfRequest.conversation);
    if (problem !== null) return problem;
    if (input.selfRequest.restoreChannel) {
      const launch = preview.find((step) => step.do?.do === 'launch' && step.do.seat === name)?.do;
      if (launch?.do !== 'launch' || !channelLaunchEnabled(launch.command)) {
        return { kind: 'not-ready', message: `${name}: its launch would still lack the channel flag; left as it is` };
      }
    }
  }
  if (dry) {
    const pointerStep = inspected.ownPointer === undefined ? ''
      : `${plainLine(name)}: will clear its exact own unsubmitted wake pointer, then verify the box empty\n`;
    const stopStep = inspected.agent
      ? `stop ${plainLine(name)} in ${plainLine(inspected.agent.pane)} (${inspected.where})\n`
      : `${plainLine(name)}: not currently running\n`;
    const permissionStep = inspected.permissionPrompt === true
      ? `${plainLine(name)}: will cancel a pending permission prompt (stopping CLI with SIGTERM, no keys sent)\n`
      : inspected.resumePicker === true
        ? `${plainLine(name)}: will cancel session-not-found resume picker (stopping CLI with SIGTERM, no keys sent)\n`
        : inspected.deadConnection === true
          ? `${plainLine(name)}: will stop seat on dead-connection screen (stopping CLI with SIGTERM, no keys sent)\n`
          : inspected.liteUnknownIdle === true
            ? `${plainLine(name)}: lite mode will stop resting seat with unrecognised screen (stopping CLI with SIGTERM, no keys sent)\n`
            : '';
    // An unsent box the run would move: the dry answer names where its text waits and when it
    // goes back, so the plan never reads as a close that drops it.
    const draftStep = inspected.draftScreen === undefined
      ? ''
      : `${plainLine(name)}: input box: holds unsent text; it is copied to ${restartDraftPath(dir, session, name)} before the close and pasted back once the new pane is ready\n`;
    // The stop comes before the launch the plan prints; a seat that is not running is a skip.
    const stopPlan: PlanStep[] = inspected.agent
      ? [{ step: 'stop', seat: name, detail: `stop ${name} in ${inspected.agent.pane} (${inspected.where})${inspected.permissionPrompt === true ? ' — will cancel a pending permission prompt with SIGTERM, no keys sent' : inspected.resumePicker === true ? ' — will cancel session-not-found resume picker with SIGTERM, no keys sent' : inspected.deadConnection === true ? ' — will stop seat on dead-connection screen with SIGTERM, no keys sent' : inspected.liteUnknownIdle === true ? ' — lite mode will stop resting seat with unrecognised screen via SIGTERM, no keys sent' : ''}`, prefix: '+' }]
      : inspected.clearGoneRecord !== undefined
        ? [{ step: 'clear', seat: name, detail: `clear stale record for ${name} (pane ${inspected.clearGoneRecord} no longer listed by host); will launch fresh`, prefix: '+' }]
        : [{ step: 'stop', seat: name, detail: 'not currently running', prefix: 'skip' }];
    return {
      kind: 'dry',
      text: `${pointerStep}${stopStep}${permissionStep}${draftStep}${plainText(formatPlan(preview))}`,
      plan: [
        ...(inspected.ownPointer === undefined ? [] : [{ step: 'clear', seat: name, detail: 'clear its exact own unsubmitted wake pointer and verify empty', prefix: '+' } as PlanStep]),
        ...stopPlan, ...planStepsOf(preview),
      ],
    };
  }

  // Clearing an own pointer or stopping the seat is this run's first effect, so take the lock —
  // standing aside while another run (the watch's restore, a launch) holds it, and refusing with
  // the holder named and nothing stopped once the wait is spent.
  const runLock = await acquireRunLockWithin(dir, session, { sleep: (ms) => sources.upLaunch.sleep(ms) });
  if ('held' in runLock) {
    return { kind: 'run-lock', held: runLock.held, startedAt: runLock.startedAt };
  }
  // A revival's sign-off comes off before the launch reads the file, and the `finally` below
  // puts it back unless the launch reached ready: a run that fails, returns early or throws
  // leaves the mark exactly as it was.
  let signOffLifted = false;
  let launchReachedReady = false;
  try {
    if (input.reprovePlacedRestart !== undefined && !input.reprovePlacedRestart()) {
      return { kind: 'not-ready', message: 'the placed-seat grant no longer admits this restart; left as it is' };
    }
    const freshAgents = sources.agents(session);
    if (freshAgents === null) return { kind: 'herdr' };
    const freshSession = readState(dir).sessions[session] ?? emptySession();
    const freshRecorded = freshSession.seats[name];
    // The binding is re-read under the run lock: a record that changed between the caller's read
    // and this one no longer names the conversation this run would start with, so the launch goes
    // out fresh and says why. A restart never resumes an id the current records do not bind.
    if (input.command === 'restart' && resumed !== undefined) {
      // The same reader the resume was chosen with: the registry binding (or the pinned session
      // check when `--resume` was passed), refused by a state that names another id. A state copy
      // that merely names none no longer cancels the resume.
      const freshOwn = input.pinnedResume
        ? pinnedSeatSession({
            home,
            root,
            herdrSession: session,
            project: team.project,
            seat: declared,
            state: freshRecorded,
            sessionId: resumed,
          })
        : recordedSeatContinuity({
            home,
            root,
            herdrSession: session,
            seat: declared,
            state: freshRecorded,
          });
      if (freshOwn.kind !== 'bound' || freshOwn.recorded.sessionId !== resumed) {
        const why = freshOwn.kind === 'bound'
          ? 'the seat record changed before the launch'
          : freshOwn.why;
        if (input.pinnedResume) {
          return {
            kind: 'not-ready',
            message: `${name}: cannot resume session ${plainLine(resumed)} (${why}); left as it is`,
          };
        }
        planSeat.launch = declaredLaunch;
        resumed = undefined;
        continuitySession = undefined;
        resumeNote = `its recorded conversation was dropped before the launch (${why})`;
        const said = `${name}: not resuming its recorded session (${why})`;
        if (json) notes.push(said);
        else out.stderr(`team restart: ${plainText(said)}\n`);
        logLine(dir, 'restart', callerText, said, sources.now());
      }
    }
    let rechecked = inspect(freshRecorded, freshAgents, readState(dir).sessions[session]?.seats ?? {});
    if (rechecked.kind === 'replaced') return { kind: 'replaced', takeable: rechecked.takeable };
    if (rechecked.kind === 'abandon-working') return { kind: 'abandon-working' };
    if (rechecked.kind === 'busy') return input.selfRequest !== undefined ? deferredOf(busyText(rechecked), input.selfRequest) : { kind: 'busy', message: busyText(rechecked) };
    if (input.selfRequest !== undefined) {
      if (input.selfRequest.restoreChannel && !restorableChannelTarget(team, declared, freshSession.seats, input.selfRequest)) {
        return { kind: 'not-ready', message: `${name}: no longer eligible for automatic channel restore; left as it is` };
      }
      if (freshRecorded?.pane !== input.selfRequest.pane || JSON.stringify(freshRecorded.launched ?? null) !== input.selfRequest.launched
        || freshRecorded.agent_session !== input.selfRequest.conversation) {
        return { kind: 'not-ready', message: `${name}: its launch or conversation changed since its self-restart request; left as it is` };
      }
      const strict = selfStrictProblem(name, input.selfRequest, rechecked);
      if (strict !== null) return strict;
    }

    const eligibility = inspectRestartLaunch(rechecked, freshRecorded);
    if (eligibility !== undefined) return eligibility;

    if (start.lobby === true && migrated && !input.dry) {
      const gate = verifyLaunchLobby(home, { create: true, lobby: teamLobby, projectRoot: root, lite: liteMode, env: out.env, seatFolders: restartSeatFolders });
      if (!gate.ok) return { kind: 'not-ready', message: gate.text };
      if ('path' in gate) {
        verifiedLobby = gate.path;
        lobbySeen = { path: gate.path, dev: gate.dev, ino: gate.ino, files: gate.files };
        start = { cwd: channelLobbyFolder(gate.path, next), lobby: true };
        const folderError = verifySeatLobbyFolder(gate.path, start.cwd, next.name, { allowMissing: true });
        if (folderError !== null) {
          return { kind: 'not-ready', message: `${next.name}: ${folderError}` };
        }
      }
    }
    if (input.command === 'restart' && !abandon && rechecked.ownPointer !== undefined && rechecked.agent !== undefined) {
      const pointer = rechecked.ownPointer;
      const pane = rechecked.agent.pane;
      const launch = sources.launch;
      if (launch === undefined) return { kind: 'busy', message: `${name}: its own pointer could not be cleared; left as it is` };
      const lock = acquireSeatLock(dir, session, name);
      if (!('release' in lock)) return { kind: 'busy', message: `${name}: another seat operation holds its lock; its own pointer was left as it is` };
      try {
        const cleared = await clearLeftoverWake({
          read: () => sources.screenText(session, pane, declared.cli) ?? null,
          type: () => false,
          enter: () => false,
          key: (_pane, key) => launch.sendKey?.(session, pane, key) ?? false,
          wait: async (ms) => { await (sources.sleep ?? sources.upLaunch.sleep)(ms); },
        }, pane, declared.cli, [pointer], {
          beforeEachKey: () => {
            const agents = sources.agents(session);
            if (agents === null) return false;
            const records = readState(dir).sessions[session]?.seats ?? {};
            const seen = inspect(records[name], agents, records);
            return seen.kind === 'ok' && seen.agent?.pane === pane
              && (seen.ownPointer === pointer || seen.where === 'free');
          },
        });
        if (cleared?.removed !== true) {
          return { kind: 'busy', message: `${name}: its own pointer was not cleared (${cleared?.note ?? 'the box changed'}); left as it is` };
        }
        const agents = sources.agents(session);
        if (agents === null) return { kind: 'herdr' };
        const records = readState(dir).sessions[session]?.seats ?? {};
        rechecked = inspect(records[name], agents, records);
        if (rechecked.kind !== 'ok' || rechecked.where !== 'free') {
          return { kind: 'busy', message: `${name}: its pane changed after clearing its own pointer; left as it is` };
        }
        const said = `${name}: cleared its own unsubmitted wake pointer`;
        if (json) notes.push(said);
        else out.stdout(`${plainLine(said)}\n`);
        logLine(dir, 'restart', callerText, said, sources.now());
      } finally {
        lock.release();
      }
    }

    // The unsent text, copied under the run lock before the pane is closed, so neither a failed
    // launch nor this process ending loses it. The copy stays until the text is read back in
    // the new box; where that fails, its path is named in what the run prints.
    let draftText: string | undefined;
    let draftCopy: string | undefined;
    if (input.command === 'restart' && rechecked.draftScreen !== undefined && rechecked.agent) {
      const capture = captureDraft(declared.cli, rechecked.draftScreen);
      if (!('text' in capture)) {
        return { kind: 'busy', message: `${name} holds unsent text in its input box ${capture.why}; left as it is` };
      }
      const kept = keepRestartDraft(dir, session, name, capture.text);
      if ('why' in kept) {
        return { kind: 'busy', message: `${name} holds unsent text and ${kept.why}; left as it is` };
      }
      draftText = capture.text;
      draftCopy = kept.path;
    }

    const who = callerText;
    // The launch's machine decision, taken under the run lock at the last point a refusal can
    // still leave the seat as it is. The preflight above refuses early, outside the lock; this
    // reading decides the stop, and it shares the run's samples so swap growth across the
    // preflight (or a handover wait) is measured rather than hidden. Nothing below the stop
    // reads the machine again: a seat already closed and then refused for a reading taken after
    // it is a stranded seat, with no pane to go back to.
    const machineRefusal = (): string | null => {
      const machine = sources.machine?.(root);
      if (!machine) return null;
      const problem = launchLimit(machine, team.machine, samples, sources.now().getTime());
      if (problem !== null) {
        logLine(dir, input.command, callerText, `refused: ${problem} — readings: ${readingsText(machine)}`, sources.now());
      }
      return problem;
    };
    // The managed endpoint the relaunch will start, as the preview plan decided it (the same
    // launcher resolution and policy the launch below plans with), and what would stop it.

    const oldPane = rechecked.agent?.pane ?? freshRecorded?.pane ?? 'none';
    const deadShell = rechecked.deadShell;
    if (deadShell !== undefined) {
      const start = recordedStartFolder(freshRecorded);
      if (start === undefined || !sameFolderOnDisk(root, start, planSeat.cwd)) {
        return { kind: 'busy', message: `${name}: its empty launch shell is in another start folder; nothing launched` };
      }
      planSeat.startCwd = start;
      planSeat.repair = { pane: deadShell.pane, workspace: deadShell.workspace, launched: { shell: deadShell.shell, cli: [] }, cli: next.cli, reuse: true };
    }
    let handoverPath: string | undefined;
    let handoverAsked: string | undefined;
    let stopObs: Extract<InspectedSeat, { kind: 'ok' }> = rechecked;
    // Every signal and every close below asks the one stop guard (src/launch/stop-guard.ts) on
    // readings of its own; only the explicit `--abandon` goes past it. The conversation is the one
    // the records bind, or the one this run decided on where they bind none.
    const boundConversation = () => [input.command === 'restart' ? continuitySession : undefined, freshRecorded?.agent_session, stopObs.agent?.session]
      .find((one) => one !== undefined && one !== '');
    // What the pane's shell and process are proven against: the seat's record, or the reading a
    // restored pane was proven by.
    let binding: PaneBinding | undefined;
    let boundShell: { shell: number; born: number } | undefined;
    const closeRecord = () => {
      // A record of another pane yields to the proof this run stopped the pane on: its very shell.
      if (binding?.kind === 'proven') return boundShell === undefined ? binding.record : { pane: binding.record.pane, ...(binding.record.workspace === undefined ? {} : { workspace: binding.record.workspace }), pane_shell: boundShell.shell, pane_shell_start: boundShell.born };
      if (stopObs.proven === undefined || stopObs.agent === undefined) return freshRecorded;
      const startOf = sources.launch?.stopIo?.(session, stopObs.agent.pane, name).startOf;
      const launched = launchedIdentity(stopObs.proven, startOf);
      const born = startOf?.(stopObs.proven.shell) ?? null;
      return { pane: stopObs.agent.pane, workspace: stopObs.agent.workspace, pane_shell: stopObs.proven.shell, ...(born === null ? {} : { pane_shell_start: born }), ...(launched === null ? {} : { launched }) };
    };
    const closeRefused = async (at: { pane: string; workspace: string }): Promise<string | null> => (abandon ? null : closeProblem(
      { seat: name, cli: declared.cli, pane: at.pane, workspace: at.workspace },
      sources.launch?.stopIo?.(session, at.pane, name),
      () => agentsNow(sources, session),
      closeRecord(),
    ));
    const leftOpen = (workspace: string, why: string): { kind: 'busy'; message: string } => {
      // The stop dropped the seat's record; the workspace is still its, so the record stays.
      if (freshRecorded !== undefined) {
        updateState(dir, (file) => { (file.sessions[session] ??= emptySession()).seats[name] ??= freshRecorded; });
      }
      return { kind: 'busy', message: `${name}: its CLI exited, and its workspace ${workspace} is left open (${why}); nothing launched (team restart ${name} --abandon starts it again, and closes that workspace while its pane is still listed as the seat)${keptAt(draftCopy)}` };
    };

    if (rechecked.agent) {
      // Print the three pre-close facts before stopping or closing the seat's workspace. Under
      // `--json` they are collapsed notes on the document instead. A screen the profile cannot
      // read is not claimed empty: its input box was not read. The context line quotes the line
      // this run launches (`planSeat`'s, with the resume it carried), never the bare declaration.
      const box = rechecked.folderDialog !== undefined
        ? 'not read (Codex folder trust dialog; closed without input)'
        : rechecked.settingsDialog === true
        ? 'not read (Codex settings dialog; closed without input)'
        : rechecked.where === 'unknown'
        ? 'not read (the screen is not recognised)'
        : draftCopy !== undefined
          ? `holds unsent text, copied to ${draftCopy} and pasted back once the new pane is ready`
          : rechecked.where === 'unsent' ? 'holds unsent text' : 'empty';
      noteIo.stdout(`${plainLine(name)}: input box: ${box}\n`);
      noteIo.stdout(`${plainLine(name)}: turn: ${rechecked.where === 'working' ? 'mid-turn (working)' : `not working (${rechecked.where})`}\n`);
      // A carried conversation is said as one: the old transcript phrase described a fresh start,
      // and the field read it as one even when the resume was on the line. With nothing carried,
      // the line states the reason the run already gave, so the terminal never shows a silent
      // fresh start.
      // A launch line that names a conversation of its own resumes that one whatever the record
      // says: the line says so, never "without passing the old transcript".
      const ownTarget = resumed === undefined ? namedResumeTarget(next.cli, planSeat.launch) : null;
      const context = resumed !== undefined
        ? `relaunch runs "${plainLine(planSeat.launch)}" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) and resumes the recorded conversation ${plainLine(resumed)}`
        : ownTarget !== null
          ? `relaunch runs "${plainLine(planSeat.launch)}" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) and resumes ${ownTarget === '' ? 'the conversation its launch line selects' : `conversation ${plainLine(ownTarget)}, named in its launch line`}${resumeNote === undefined ? '' : ` (the recorded one is not carried: ${plainLine(resumeNote.replace(/^not resuming its recorded conversation \((.*)\)$/, '$1'))})`}`
          : `relaunch runs "${plainLine(planSeat.launch)}" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) without passing the old transcript${resumeNote === undefined ? '' : `; ${plainLine(resumeNote)}`}`;
      noteIo.stdout(`${plainLine(name)}: context: ${context}\n`);

      // The checkpoint the boundary asked for (context reset R2): a caller that named no handover
      // of its own — a hand restart, the watchdog's `team restart <seat>` — has the seat's
      // standing ask in this terminal-host session read here, so both entry points get one rule.
      // A swap that needs a handover names its own path, and that keeps precedence.
      const checkpoint = input.handover === undefined ? latestCheckpoint(readState(dir), name, session) : null;
      const handoverAsk = input.handover ?? (checkpoint === null ? undefined : { path: checkpoint.path });
      // The handover is read at the boundary, before the stop: the new conversation is given the
      // file a previous attempt already wrote. Nothing is typed into the old conversation to ask
      // for one. The pane is read again after this, so the stop acts on the screen it is about
      // to close, never the one the preflight read.
      if (handoverAsk !== undefined) {
        handoverPath = askForHandover({
          name,
          path: handoverAsk.path,
          log: (said) => logLine(dir, input.command, who, said, sources.now()),
        });
        // A checkpoint on record with no file there is the stale case: the launch goes on, and
        // the result names the ask that was not answered, so the lead is told the checkpoint may
        // be stale. A swap's own missing handover keeps its existing wording.
        if (handoverPath === undefined && checkpoint !== null) handoverAsked = checkpoint.path;
        const fresh = sources.agents(session);
        if (fresh === null) return { kind: 'herdr' };
        const records = readState(dir).sessions[session]?.seats ?? {};
        const seen = inspect(records[name], fresh, records);
        if (seen.kind === 'replaced') return { kind: 'replaced', takeable: seen.takeable };
        if (seen.kind === 'abandon-working') return { kind: 'abandon-working' };
        if (seen.kind === 'busy') return input.selfRequest !== undefined ? deferredOf(busyText(seen), input.selfRequest) : { kind: 'busy', message: busyText(seen) };
        // A self-restart's strict rule governs the last observation before the stop, too.
        if (input.selfRequest !== undefined) {
          const strict = selfStrictProblem(name, input.selfRequest, seen);
          if (strict !== null) return strict;
        }
        stopObs = seen;
      }

      // The last refusal before the stop: the reading is taken here, immediately before the
      // pane is closed, so a seat that goes down is never left down by a guard below.
      const stopMachineProblem = machineRefusal();
      if (stopMachineProblem) return { kind: 'not-ready', message: stopMachineProblem };
      // The same holds for a managed Codex seat's endpoint: what would stop it from starting is
      // read while the old CLI still runs, never found after the exit with the pane at its shell.
      const endpointProblem = restartEndpointProblem();
      if (endpointProblem) return { kind: 'not-ready', message: `${name}: ${endpointProblem}; left running, nothing typed` };

      if (input.selfRequest !== undefined) {
        const records = readState(dir).sessions[session]?.seats ?? {};
        const last = records[name];
        const newest = sources.agents(session);
        if (newest === null) return { kind: 'herdr' };
        if (input.selfRequest.restoreChannel) {
          // A fresh declaration can now protect this pane, or a reconnect can have recovered
          // the channel while the restart was waiting for the lock.
          const current = restoreChannelDeclaration(root, home, session, launchFile);
          const target = current?.seats.find((seat) => seat.name === name);
          if (current === null || target === undefined || !restorableChannelTarget(current, target, records, input.selfRequest)
            || channelLaunchFallback(current, target, root, home) !== undefined) {
            return { kind: 'not-ready', message: `${name}: no longer eligible for automatic channel restore; left as it is` };
          }
        }
        if (last?.pane !== input.selfRequest.pane || JSON.stringify(last.launched ?? null) !== input.selfRequest.launched
          || last.agent_session !== input.selfRequest.conversation) {
          return { kind: 'not-ready', message: `${name}: its launch or conversation changed before the stop; left as it is` };
        }
        const seen = inspect(last, newest, records);
        const problem = selfStrictProblem(name, input.selfRequest, seen);
        if (problem !== null) return problem;
        if (seen.kind === 'ok') stopObs = seen;
      }

      // A self-restart records that it is stopping before the first pane effect: a pass that ends
      // after this point is never replayed.
      if (input.selfRequest?.stopping !== undefined && !input.selfRequest.stopping()) {
        return deferredOf(`${name}: its self-restart could not record that it is stopping`);
      }
      // A pane herdr still lists is stopped; one it no longer lists is not typed into, and the
      // old record is cleared below either way.
      let stopped = true;
      // Explicit abandon and a proved unlisted Vibe pane close without input. A settings dialog
      // has its own guard; other running seats stop by signal.
      const closesProvenVibe = stopObs.restoredPane?.closeOnly === true;
      const closesWithoutAsking = closesProvenVibe || (abandon && stopObs.where !== 'free');
      const closesDialog = (stopObs.settingsDialog === true || stopObs.folderDialog !== undefined) && !abandon;
      // An unnamed pane is the seat's only by its own launch in front: read again right before every
      // effect.
      const provenNow = (): boolean => {
        if (stopObs.restoredPane !== undefined || stopObs.agent === undefined || stopObs.agent.name !== null || stopObs.proven !== undefined) return true;
        const listed = agentsNow(sources, session);
        return listed !== null && freshRecorded !== undefined
          && ownLaunchOf(sources, session, name, declared.cli, freshRecorded, listed, readState(dir).sessions[session]?.seats ?? {}) !== undefined;
      };
      if (!provenNow()) {
        return { kind: 'busy', message: `${name}: its launch is no longer proven in front of ${stopObs.agent?.pane ?? 'its pane'}; left as it is, nothing launched beside it (look at the pane, or close it by hand)${keptAt(draftCopy)}` };
      }
      if (stopObs.agent && !abandon && !closesProvenVibe) {
        const stopIo = sources.launch?.stopIo?.(session, stopObs.agent.pane, name);
        binding = bindPane({
          name, pane: stopObs.agent.pane, workspace: stopObs.agent.workspace, stop: stopIo,
          records: readState(dir).sessions[session]?.seats ?? {}, planned: freshRecorded,
          agents: () => agentsNow(sources, session),
        });
        if (binding.kind === 'no') return { kind: 'busy', message: `${name}: ${binding.why}; left as it is (team restart ${name} --abandon closes it)${keptAt(draftCopy)}` };
        if (binding.kind === 'proven') {
          const shell = stopIo?.processes()?.shell;
          const born = shell === undefined ? null : stopIo?.startOf(shell) ?? null;
          if (shell !== undefined && born !== null) boundShell = { shell, born };
        }
      }
      if (stopObs.agent) {
        const hold = quotaHoldOf();
        if (hold !== undefined) return { kind: 'not-ready', message: accountQuotaWords(hold) };
        if (input.selfRequest?.ownerRestore !== undefined && !input.selfRequest.ownerRestore()) {
          return { kind: 'not-ready', message: `${name}: the owner's relaunch answer could not be claimed for this pane. Nothing was stopped` };
        }
        const retired = stopObs.restoredPane;
        const launch = sources.launch;
        const guardedSources: RestartSources = retired === undefined || launch === undefined ? sources : {
          ...sources,
          launch: { ...launch, closeWorkspace(at, workspace) {
            const agents = agentsNow(sources, session);
            if (at !== session || workspace !== retired.workspace || agents === null) return false;
            const records = readState(dir).sessions[session]?.seats ?? {};
            const current = records[name];
            if (current?.id !== freshRecorded?.id || current?.presence_binding !== freshRecorded?.presence_binding
              || current?.pane_shell_start !== freshRecorded?.pane_shell_start
              || current?.start_cwd !== freshRecorded?.start_cwd) return false;
            const fresh = restoredPaneForAbandon(root, session, declared, current, agents, sources, records, retired.closeOnly ? vibeRules : undefined);
            return fresh !== undefined && fresh.pane === retired.pane && fresh.workspace === retired.workspace
              && fresh.shell === retired.shell && fresh.shellBirth === retired.shellBirth
              && fresh.cli === retired.cli && fresh.cliBirth === retired.cliBirth && fresh.closeOnly === retired.closeOnly
              && launch.closeWorkspace(at, workspace);
          } },
        };
        stopped = await stopRunning({
          io: noteIo,
          dir,
          session,
          sources: guardedSources,
          logCommand: input.command,
          caller: who,
          seat: {
            name,
            cli: declared.cli,
            pane: stopObs.agent.pane,
            workspace: stopObs.agent.workspace,
            state: closesDialog ? 'exited' : !abandon && (stopObs.brokenScreen || stopObs.blockingDialog !== undefined || stopObs.permissionPrompt === true || stopObs.resumePicker === true || stopObs.deadConnection === true || stopObs.liteUnknownIdle === true || draftCopy !== undefined) ? 'free' : stopObs.where,
            ...(closesDialog ? { notStarted: true as const } : {}),
            ...(stopObs.exitInBox ? { exitInBox: true } : {}),
            ...(stopObs.atExitQuestion ? { atExitQuestion: true } : {}),
            // A doubt pane the caller's `--abandon` takes is closed without typing: nothing is
            // read from it, no exit text is sent, and no key answers whatever is in front.
            ...(stopObs.taken === true ? { unproven: true as const } : {}),
            // The reading of the recorded pane is no proof of another one.
            ...(stopObs.proven === undefined || binding?.kind === 'proven' ? {} : { proven: stopObs.proven }),
          },
          keep: false,
          // The stop plan uses abandon for the guarded close-without-input path.
          abandon: closesWithoutAsking,
          closeUnasked: abandon || closesProvenVibe,
          // A clean exit leaves the pane at its shell and the relaunch below runs there, so the
          // workspace keeps its place in the sidebar instead of moving to the end.
          keepPane: !closesDialog,
          conversation: boundConversation() ?? null,
          ...(binding?.kind === 'proven' ? { binding } : {}),
          // Its launch's own process proved it: the host's missing name is no other seat's.
          ...(retired === undefined && stopObs.agent.name === null && stopObs.proven === undefined ? { unnamed: provenNow } : {}),
          ...(closeRecord() === undefined ? {} : { closeRecord: closeRecord() }),
          ...(stopObs.folderDialog === undefined ? {} : { notStarted: stopObs.folderDialog }),
          // The one-row draft copied above, exactly, stands for an empty box: the copy is pasted back.
          ...(draftText === undefined || draftCopy === undefined ? {} : { savedDraft: draftText }),
          ...(stopObs.blockingDialog !== undefined ? { allowBlockingDialog: true as const } : {}),
          ...(stopObs.permissionPrompt === true ? { allowPermissionPrompt: true as const } : {}),
          ...(stopObs.resumePicker === true ? { allowResumePicker: true as const } : {}),
          ...(stopObs.deadConnection === true ? { allowDeadConnection: true as const } : {}),
          ...(stopObs.liteUnknownIdle === true ? { allowLiteUnknownIdle: true as const } : {}),
          ...(stopObs.walledSwap === true ? { allowWalledScreen: true as const } : {}),
          unasked: `team ${input.command === 'swap' ? 'down' : input.command} ${name} --abandon closes it`,
        });
      }
      if (!stopped) {
        return { kind: 'busy', message: `${name} could not be stopped; left as it is${keptAt(draftCopy)}` };
      }
      if (stopObs.blockingDialog !== undefined) {
        const dialogLine = isOwnerReservedDialogKind(stopObs.blockingDialog)
          ? `${name}: stopped cleanly via SIGTERM from owner-reserved ${stopObs.blockingDialog} dialog (never answered)`
          : `${name}: stopped cleanly via SIGTERM from ${stopObs.blockingDialog} dialog (no key sent)`;
        if (json) notes.push(dialogLine);
        else out.stdout(`${plainLine(dialogLine)}\n`);
        logLine(dir, input.command, callerText, dialogLine, sources.now());
      }
      // The pane kept at its shell is the relaunch's: its shell's identity binds the launch to
      // it. One whose stop closed it (or whose shell cannot be read) relaunches in a new
      // workspace, as before.
      const keptPane = stopObs.agent !== undefined && !closesWithoutAsking && !closesDialog ? stopObs.agent : undefined;
      const keptShell = keptPane === undefined ? null : sources.upLaunch.processInfo?.(session, keptPane.pane) ?? null;
      // At a bare shell herdr names only the shell itself as the foreground process.
      // executePlan then proves the empty shell prompt (and rejects any agent screen) right
      // before sending the launch line.
      const atShell = paneHoldsOnlyShell(keptShell);
      // The pane is reused only where it provably runs in the folder today's launch plans: its
      // record names that same folder. A pane recorded elsewhere, or with no folder (or one that
      // is no path) on record, is closed and the seat starts in a fresh workspace, so the folder
      // its record keeps is always the one its process runs in.
      const plannedFolder = sameFolderOnDisk(root, recordedStartFolder(freshRecorded), planSeat.cwd);
      const keptFrame = keptPane === undefined ? undefined : sources.screenText(session, keptPane.pane, declared.cli);
      const keptCwd = keptPane === undefined ? null : sources.foregroundCwd?.(session, keptPane.pane) ?? null;
      const keptPromptClean = keptPane !== undefined && atShell && bareShellEmptyPrompt(keptFrame, undefined, keptCwd);
      // Under lite, when SIGTERM returned a pane TeamCLI launched for this seat to its bare sole
      // shell but left stale TUI residue on screen, close that stopped workspace instead of
      // reusing it so the relaunch starts in a clean shell prompt (never closes an unlaunched pane).
      const liteDirtyStoppedPane = liteMode && keptPane !== undefined && atShell
        && freshRecorded?.pane === keptPane.pane && !keptPromptClean;
      if (keptPane !== undefined && atShell && plannedFolder && !liteDirtyStoppedPane) {
        planSeat.repair = { pane: keptPane.pane, workspace: keptPane.workspace, launched: { shell: keptShell!.shell, cli: [] }, cli: next.cli, reuse: true };
        // The in-place launch checks the folder the reused pane really starts in: the record's,
        // which the line above proved is the planned one. Without it the plan refuses the reused
        // pane after the seat was already stopped.
        const recordedFolder = recordedStartFolder(freshRecorded);
        if (recordedFolder !== undefined) planSeat.startCwd = recordedFolder;
      } else if (keptPane !== undefined) {
        // Its CLI has exited, and the shell it left may be somebody's by now.
        const why = liteDirtyStoppedPane ? null : await closeRefused(keptPane);
        if (why !== null) return leftOpen(keptPane.workspace, why);
        if (!sources.upLaunch.closeWorkspace(session, keptPane.workspace)) {
          return { kind: 'busy', message: `${name} did not close its old pane; left as it is${keptAt(draftCopy)}` };
        }
      } else if (stopObs.agent && sources.upLaunch.agentPanes(session)?.includes(stopObs.agent.pane)) {
        return { kind: 'busy', message: `${name} did not close its old pane; left as it is${keptAt(draftCopy)}` };
      }
      let priorPane = freshRecorded?.pane;
      updateState(dir, (file) => {
        const current = file.sessions[session];
        if (!current) return;
        const prior = current.seats[name] ?? freshRecorded;
        priorPane = prior?.pane ?? priorPane;
        if (prior?.id && !prior.temporary) {
          (current.retained_seats ??= {})[name] = {
            id: prior.id,
            ...(prior.last_active ? { last_active: prior.last_active } : {}),
          };
        }
        // Where the seat ran stays on record, id or not, until the relaunch records it again: the
        // pane may still run there, and the client key's placement check reads it meanwhile.
        if (prior !== undefined && prior.start_cwd !== undefined) (current.retained_start_cwd ??= {})[name] = prior.start_cwd;
        delete current.seats[name];
      });
      if (priorPane) forgetLaunchedPane(sources.home, priorPane, session);
      // The old pane is closed: the seat's agent is stopped until the relaunch below re-points it.
      // The end event names the ask's path when one stood — file or not — so the chain holds its
      // checkpoint from both sides.
      const ended = registerEnd({ home, team, root, by: who, session, ...(freshRecorded === undefined ? {} : { cleanupState: freshRecorded }) }, name, 'stopped', input.endReason, handoverPath ?? handoverAsked);
      if (ended) logLine(dir, input.command, who, ended.note, sources.now());
    } else {
      if (rechecked.clearGoneRecord !== undefined && freshRecorded !== undefined) {
        updateState(dir, (file) => {
          const current = file.sessions[session];
          if (!current) return;
          const prior = current.seats[name] ?? freshRecorded;
          if (prior?.id && !prior.temporary) {
            (current.retained_seats ??= {})[name] = {
              id: prior.id,
              ...(prior.last_active ? { last_active: prior.last_active } : {}),
            };
          }
          if (prior !== undefined && prior.start_cwd !== undefined) (current.retained_start_cwd ??= {})[name] = prior.start_cwd;
          delete current.seats[name];
        });
        if (freshRecorded.pane) forgetLaunchedPane(sources.home, freshRecorded.pane, session);
      }
      // Nothing was stopped in this run, so the launch's one machine decision is taken here,
      // before the declaration lands and the plan is built.
      const machineProblemNow = machineRefusal();
      if (machineProblemNow) return { kind: 'not-ready', message: machineProblemNow };
    }

    input.stopped?.();

    // The team file's new declaration lands after the old pane is closed and before the hooks
    // and the launch, which reads the file's own words. A write that fails is a truthful abort:
    // the run ends non-zero and launches nothing — a swap's queue record stands and the failure
    // is reported (the ruling of 2026-10-19). The seat is already down either way, so the next
    // `team up` starts it from the file the run actually holds. A revival's sign-off is put back
    // by the `finally` unless the launch reaches ready: a failed run leaves the mark as it was.
    if (input.declare) {
      const wrote = input.declare();
      if (!wrote.ok) {
        const said = `the team file was not rewritten (${wrote.why}); nothing was launched`;
        if (json) notes.push(said);
        else out.stderr(`team ${input.command}: ${plainText(said)}\n`);
        logLine(dir, input.command, who, said, sources.now());
        return { kind: 'not-ready', message: said };
      }
      // Only a revival passes `restore`: this run lifted a sign-off the finally must put back
      // unless the launch below reaches ready.
      if (input.restore !== undefined) signOffLifted = true;
    }

    // A handover the old conversation wrote is passed to the new one through the brief and the
    // rules line it already reads first, whichever way this CLI carries its rules. One sentence,
    // built once: the brief appends its words verbatim and the rules line carries the same.
    const handoverSentence = handoverPath === undefined
      ? undefined
      : `Your predecessor wrote a handover for you at ${handoverPath}; read it before anything else.`;
    if (handoverSentence !== undefined) {
      planSeat.rules = `${planSeat.rules}\n\n${handoverSentence}`;
      // Reading the handover is the first turn's work, so that turn stays.
      if (planSeat.rulesFile) planSeat.rulesFile = { ...planSeat.rulesFile, line: `${planSeat.rulesFile.line} ${handoverSentence}`, firstTurn: true };
    }

    if (resumed !== undefined) {
      logLine(dir, input.command, callerText, `${name}: resuming session ${resumed} on the new declaration`, sources.now());
    }

    // What the launch declares: the recipe, with the resume line the plan carries where one was
    // applied. The record and the registry read this seat, never the old declaration.
    const launching: Seat = resumed === undefined ? next : { ...next, launch: planSeat.launch };

    const records = progressWriter(
      json
        ? { stdout: () => {}, stderr: (text) => { notes.push(...text.split('\n').filter((line) => line !== '')); }, isTTY: false }
        : { stdout: out.stdout, stderr: out.stderr, isTTY: out.stdoutIsTTY ?? false },
    );
    // The declaration this launch actually runs: on a swap, `team` still holds the seat's old
    // declaration, which would walk the general brief with the replaced CLI and route sign-in on
    // the old CLI instead of the new one.
    const launchedTeam = input.next === undefined ? team : { ...team, seats: team.seats.map((seat) => (seat.name === next.name ? next : seat)) };
    // The general seat brief goes first, before the state hook and the plan's rules line: the
    // claim is written before the hook that resolves it and the signed drop before the launch. A
    // delivery that cannot be written is said and logged, and the launch goes on; `team check`
    // names the seat with no record.
    const briefs = deliverBriefForAttribution({
      dir,
      root,
      session,
      home,
      now: sources.now?.() ?? new Date(),
      team: launchedTeam,
      state: readState(dir).sessions[session] ?? emptySession(),
      attributed: [planSeat.name],
      // A single-seat restart briefs that seat alone, never the whole team.
      onlyAttributed: true,
      ...(handoverSentence === undefined ? {} : { handover: handoverSentence }),
    });
    const briefWalkOpts = {
      dir,
      home,
      ...(sources.briefSendHost === undefined ? {} : { sendHost: sources.briefSendHost }),
    };
    // Walk any peer seats now; defer the restarted seat's own brief walk until after executePlan
    // brings the relaunched CLI to ready, so the stopped shell pane does not fail with "no CLI".
    const allWalks = briefs.walks ?? [];
    const peerWalks = allWalks.filter((walk) => walk.seat !== planSeat.name);
    const targetWalks = allWalks.filter((walk) => walk.seat === planSeat.name);
    if (peerWalks.length > 0) {
      await walkBriefDeliveries({ deliveries: briefs.deliveries, walks: peerWalks }, briefWalkOpts);
    }
    const briefLine = (said: string): void => {
      if (json) notes.push(said);
      else out.stderr(`team ${input.command}: ${plainText(said)}\n`);
      logLine(dir, input.command, who, said, sources.now());
    };
    for (const delivery of briefs.deliveries) {
      if (!delivery.ok) briefLine(`${delivery.seat}: the general seat brief was not delivered (${delivery.reason})`);
    }
    if (briefs.recording !== undefined) briefLine(`the general seat brief was written and not recorded (${briefs.recording})`);
    // The claim this seat's launch was delivered at. The launch's own record writes the pane
    // diagnostics onto it, and only while the state still holds exactly this claim: a recovery or
    // a replacement delivery that landed in between is the claim that stands, and this run must
    // not overwrite it. The identity is compared whole — id alone is no claim.
    const delivered = briefs.deliveries.find((delivery) => delivery.seat === planSeat.name && delivery.ok === true);
    const expectedBrief = delivered === undefined || !delivered.ok
      ? undefined
      : {
          id: delivered.id,
          incarnation: delivered.incarnation,
          epoch: delivered.epoch,
          sha256: GENERAL_BRIEF_SHA256,
          stage: 'ready' as const,
        };
    // The state hook lands before the plan types the launch line. A seat whose settings file did
    // not land is said once, in the log, and relaunches with the file's own line.
    const plannedHooks = plannedCliHooks(dir, session, [planSeat]);
    const leadBriefsRes = leadBriefsDirForLaunch(launchedTeam, home, root, planSeat.name);
    const hookRefusals: Record<string, string> = {};
    const installed = installCliHooks(dir, session, [{ ...planSeat, fresh: true, ...leadBriefsHookFields(launchedTeam, home, root, planSeat.name, leadBriefsRes), ...(home !== undefined && claudeTokenSeats({ home, root, team: launchedTeam, ...(sources.upLaunch.secretStore === undefined ? {} : { store: sources.upLaunch.secretStore }) }).has(planSeat.name) ? { claudeRoute: true as const } : {}), desktopControl: seatDesktopControl({ team, seat: planSeat.name, home: home ?? null, root }), ...(team.seats.find((item) => item.name === planSeat.name)?.inbound === undefined ? {} : { inbound: team.seats.find((item) => item.name === planSeat.name)!.inbound! }) }], { project: team.project, root, home, entity: launchedTeam.entity }, undefined, undefined, (line: string) => noteIo.stdout(`${line}\n`), hookRefusals);
    const preparedPresence = deadShell === undefined ? undefined : readState(dir).sessions[session]?.seats[name]?.presence_binding;
    if (plannedHooks[planSeat.name] !== undefined && installed[planSeat.name] === undefined) {
      const why = hookRefusals[planSeat.name];
      logLine(dir, input.command, who, `${planSeat.name}: no state hook written${why ? ` (${why})` : ''}; its launch line is the file's own`, sources.now());
    }
    const planNow = () => upPlan({
      root,
      session,
      sessionRunning: true,
      ...(input.dev.on || liteMode ? { freshUnresumable: true } : {}),
      seats: [planSeat],
      startFolders: placedStartFolders(team.seats, recordedSession),
      watchAlive: true,
      teamFile: launchFile,
      cliHooks: installed,
      cliHookRefusals: hookRefusals,
      briefEpochs: currentBriefEpochs(dir, session),
      watchLabel: watchLabel(team.project),
      // The home lets the plan read the seat's codex-daemon policy, so a restarted Codex seat is
      // attached to its managed endpoint exactly as `team up` attaches it.
      home,
      team,
      env: out.env,
      ...(sources.upLaunch.codexEndpoint === undefined ? {} : { stateDir: dir }),
      ...(sources.upLaunch.secretStore === undefined ? {} : { secretStore: sources.upLaunch.secretStore }),
      ...(resolveLaunch ? { resolveLaunch: true as const, launcherDiscovery } : {}),
    });
    let plan = planNow();
    // The seat is already stopped here. A plan that refuses the reused pane must not leave it
    // stopped: the pane is closed and the seat starts in a fresh workspace, as a pane that could
    // not be kept does. A plan that refuses the seat for any other reason refused it in the
    // preflight too, before anything was stopped.
    const reused = planSeat.repair?.reuse === true ? planSeat.repair : undefined;
    if (deadShell === undefined && reused !== undefined && plan.some((step) => step.do?.do === 'refuse' && step.do.seat === name)) {
      delete planSeat.repair;
      delete planSeat.startCwd;
      const why = await closeRefused(reused);
      if (why !== null) return leftOpen(reused.workspace, why);
      if (!sources.upLaunch.closeWorkspace(session, reused.workspace)) {
        return { kind: 'busy', message: `${name} did not close its old pane; left as it is${keptAt(draftCopy)}` };
      }
      logLine(dir, input.command, who, `${name}: the reused pane was refused; starting it in a new workspace`, sources.now());
      plan = planNow();
    }
    // The old pane is closed: whatever its last turn wrote says nothing about the seat this
    // plan starts.
    resetCliHookState(dir, session, [planSeat.name]);
    const bindings = provisionalBindings(dir, session, home, path,
      (_name, prior) => priorPresence(prior, preparedPresence, freshRecorded?.presence_binding));
    const host = hostOf({
      dir,
      session,
      team: team,
      root,
      home,
      command: input.command,
      endReason: input.endReason,
      ...(resumed === undefined ? {} : { resume: resumed }),
      ...(handoverPath === undefined ? {} : { handover: handoverPath }),
      ceilings,
      running: runningSeats,
      seat: launching,
      caller: who,
      owner,
      devMode: devModeMark(dev, devFolded),
      now: sources.now,
      launch: sources.upLaunch,
      io: json
        ? { ...out, stdout: () => {}, stderr: (text: string) => { notes.push(...text.split('\n').filter((line) => line !== '')); } }
        : out,
      standing,
      teamFile: path,
      startCwd: planSeat.cwd,
      inLobby: planSeat.lobby === true,
      confirmLobby: () => (lobbySeen ? recheckLaunchLobby(home, lobbySeen, { lobby: teamLobby, projectRoot: root, lite: liteMode, env: out.env, seatFolders: [...new Set([...team.seats.map((s) => s.name), planSeat.name])] }) : null),
      records,
      bindings,
      allowCodexFolderTrust: input.allowCodexFolderTrust === true,
      ...(input.selfRequest?.ownRestore === true && isMainOrchestrator(team, name) ? { leaveChannelDialog: true } : {}),
      ...(deadShell === undefined ? {} : { deadShell: deadShell.pane }),
      doctor: sources.doctor,
      workspaces: (s) => sources.workspaces(s)?.map((one) => ({ id: one.id, label: one.label ?? '' })) ?? null,
      ...(expectedBrief === undefined ? {} : { brief: expectedBrief }),
    });
    // The roster line this relaunch needs before its CLI starts when it starts from the
    // registry's record: the inbox registration and the server it starts resolve the seat by it,
    // before the run's own registerLaunch writes one. A launch that names a team file reads the
    // seat from that file, and the completed launch's own record writes the line.
    const channelSeats = plan.flatMap((step) => step.do?.do === 'launch' && step.do.channel !== undefined ? [step.do.seat] : []);
    for (const name of new Set([...registryLaunches(plan), ...channelSeats])) {
      const declared = team.seats.find((candidate) => candidate.name === name);
      if (declared === undefined) continue;
      const lined = ensureSeatLine({ home, team, root, by: who, session }, declared);
      if ('note' in lined) logLine(dir, input.command, who, lined.note, sources.now());
    }
    // A self-restart resumes its conversation or fails: the executor never falls back to a fresh one.
    const resumeRefused = new Set<string>();
    const restartTalkyOn = isTalkyCarrierEnabled({ home, root, team, env: out.env });
    const report = await executePlan(plan, session, host, {
      exitStateDir: dir,
      stopOnModelMismatch: true,
      ...(restartTalkyOn ? { talkyCarrier: { root, team: team.project, lite: liteMode, env: out.env } } : {}),
      restoreGuard: () => { const hold = quotaHoldOf(); return hold === undefined ? bindings.guard(name) : accountQuotaWords(hold); },
      ...(deadShell === undefined ? {} : { beforeLaunchLine: (_seat, pane) => {
        const latest = readState(dir).sessions[session]?.seats ?? {};
        const agents = agentsNow(sources, session);
        const proof = agents === null ? undefined : repairableLaunchShell(session, name, latest[name], agents, sources, latest, declared.cli === 'grok');
        const shell = proof?.ok === true ? proof.shell : undefined;
        if (shell?.pane !== deadShell.pane || pane !== deadShell.pane || shell.shell !== deadShell.shell || shell.born !== deadShell.born) {
          return 'its recorded shell or another pane changed before the launch line';
        }
        return sources.upLaunch.paneCwd !== undefined && !sameFolderOnDisk(root, shell.cwd ?? undefined, planSeat.cwd)
          ? 'its recorded shell is no longer in the planned start folder' : null;
      } }),
      ...(input.selfRequest === undefined || liteMode ? {} : { noFreshFallback: new Set([name]), resumeRefused }),
    }).finally(() => {
      for (const seat of bindings.restoreUnfinished()) logLine(dir, input.command, who, `${seat}: restored its prior pane binding after the failed launch`, sources.now());
      if (deadShell !== undefined && bindings.unprepared(name) && preparedPresence !== undefined && preparedPresence !== freshRecorded?.presence_binding) {
        updateState(dir, (state) => {
          const current = state.sessions[session];
          const held = current?.seats[name];
          if (current === undefined || held?.stage !== 'launched' || held.launched !== undefined || held.waiting !== undefined
            || held.launch_attempt?.token !== freshRecorded?.launch_attempt?.token || held.pane !== deadShell.pane || held.workspace !== deadShell.workspace
            || held.pane_shell !== deadShell.shell || held.pane_shell_start !== deadShell.born || held.presence_binding !== preparedPresence) return false;
          current.seats[name] = priorPresence(held, preparedPresence, freshRecorded?.presence_binding);
          return true;
        }, { writeWhen: (restored) => restored });
      }
    });
    if (resumeRefused.has(name)) {
      logLine(dir, input.command, who, `${name}: its conversation ${resumed ?? ''} could not be resumed; no fresh conversation was started`, sources.now());
      return { kind: 'continuity', message: `${name}: its conversation ${resumed ?? ''} could not be resumed, so continuity failed; the seat was stopped and no fresh conversation was started` };
    }
    let afterwards = readState(dir).sessions[session]?.seats[name];
    // A loaded conversation belongs to the incarnation-owned endpoint, independently of
    // whether its screen is recognised as idle. Bind before the ready-only return so an
    // unread startup footer cannot strand a running resume without native presence. Keep
    // every endpoint/record/write fence; an unfinished replacement restored its predecessor
    // above and must never bind that older launch on the replacement's behalf.
    let bindWhy: string | null = null;
    if (
      !bindings.unfinished(name)
      && afterwards !== undefined
      && nativePushBindingFor(launching.cli) === 'conversation'
      && inspectRecordedCodexEndpoint(afterwards.codex_endpoint, afterwards.presence_binding).kind === 'ok'
      && recordedSeatSession({
        home,
        root,
        herdrSession: session,
        seat: launching,
        state: afterwards,
      }).kind !== 'bound'
      && sources.codexThreads !== undefined
    ) {
      const bound = await bindCodexSeatThread({
        home,
        root,
        dir,
        session,
        seat: launching,
        state: afterwards,
        read: sources.codexThreads,
      });
      if (bound.kind === 'bound') {
        afterwards = readState(dir).sessions[session]?.seats[name] ?? afterwards;
        logLine(dir, input.command, who, `${name}: its Codex endpoint holds thread ${bound.id}; bound as the seat's session`, sources.now());
      } else {
        bindWhy = bound.why;
        logLine(dir, input.command, who, `${name}: no thread was bound from its Codex endpoint (${bound.why})`, sources.now());
      }
    }
    const launchedOk = !bindings.unfinished(name) && !report.held && !report.dropped.includes(name) && afterwards?.stage === 'ready' && !report.serverFailed;
    if (!launchedOk || !afterwards?.pane) {
      const naming = report.namingFailures?.[name];
      const failure = report.failureReasons?.[name];
      const exited = report.exitedToShell?.includes(name) === true;
      logLine(
        dir,
        input.command,
        who,
        `${name}: ${naming !== undefined ? `herdr refused its name (${naming})` : exited ? 'the CLI exited to the shell' : failure ?? 'launch did not reach ready'}${draftCopy === undefined ? '' : `; its unsent text is copied at ${draftCopy}`}`,
        sources.now(),
      );
      const message = naming !== undefined
        ? `${name}: herdr refused its name (${naming})`
        : exited
          ? `${name}: the CLI exited to the shell`
          : failure !== undefined ? `${name}: ${failure}` : `${name} did not reach a ready prompt`;
      return {
        kind: 'not-ready',
        message: `${message}${keptAt(draftCopy)}`,
        folder: planSeat.cwd,
        ...(report.modelMismatches?.includes(name) ? { modelMismatch: true as const } : {}),
      };
    }
    // The launch reached a ready prompt: the sign-off this run lifted stays off from here on,
    // whatever the binding reads below say about the record.
    launchReachedReady = true;
    // The unsent text goes back into the new pane's own box, its rows verified. On success the
    // copy is removed; where the paste did not read back, the copy stays and this run names it.
    if (draftText !== undefined && draftCopy !== undefined) {
      const restored = await restoreRestartDraft(sources.upLaunch, session, afterwards.pane, next.cli, draftText);
      if (restored.ok) {
        removeRestartDraft(draftCopy);
        const said = `${name}: unsent text pasted back${restored.note === undefined ? '' : ` (${restored.note})`}`;
        noteIo.stdout(`${plainLine(said)}\n`);
        logLine(dir, input.command, who, said, sources.now());
      } else {
        const why = restored.note ?? 'the paste did not read back as its rows';
        const said = `${name}: the unsent text could not be pasted back (${why}); its copy is at ${draftCopy}`;
        noteIo.stdout(`${plainLine(said)}\n`);
        logLine(dir, input.command, who, said, sources.now());
      }
    }
    if (afterwards === undefined || afterwards.pane === undefined) {
      // The ready check above returned for a seat whose state was already gone; a state that
      // vanished while the binding read ran is the same shape, and the result says so.
      logLine(dir, input.command, who, `${name}: launch did not reach ready; its state is gone`, sources.now());
      return { kind: 'not-ready', message: `${name} did not reach a ready prompt` };
    }
    // Refresh only after the replacement is ready and live placement agrees with its
    // registry identity. Use the launch host, including synthetic readers in tests.
    if (launching.cli === 'claude-code') {
      const agent = findRegisteredAgent(home, { team: teamIdOf(root), seat: name });
      if (agent !== null && agent.reach.session === session && agent.cli === launching.cli) {
        evictHerdrAgentList(aim(session));
        const placed = livePlacement({ agents: (targetSession) => sources.upLaunch.agents(targetSession)?.map((one) => ({
          name: one.name, pane: one.pane, cli: one.agent,
        })) ?? null }, agent);
        if (!('error' in placed) && placed.pane === afterwards.pane) {
          evictHerdrPaneProcessInfo(placed.pane, aim(session));
          const processes = sources.upLaunch.processInfo?.(session, placed.pane) ?? null;
          const address = liveSocketOf(agent.reach.address, processes, seatSocketDirs(home, root, session, name, sources.sockets));
          if (processes !== null && address !== null) {
            try {
              if (!recordProvenAgentAddress(home, agent, address)) {
                logLine(dir, input.command, who, `${name}: its address record changed; the socket address was not written`, sources.now());
              }
            } catch {
              logLine(dir, input.command, who, `${name}: the proven socket address could not be recorded`, sources.now());
            }
          }
        }
      }
    }
    // The state this run wrote is ready; the registry write that binds the seat to it may not
    // have landed. The record is read back with the binding the seat's native route needs: a
    // route addressed by the conversation the CLI holds needs the recorded agent session as well,
    // so a pane that has not reported one yet is pull-only; where the seat record is enough, a
    // missing or refused record alone says so. The result names the reason rather than calling a
    // restart done whose record was never written.
    const lookedUp = {
      home,
      root,
      herdrSession: session,
      seat: launching,
      state: afterwards,
    };
    const record = nativePushBindingFor(launching.cli) === 'conversation'
      ? recordedSeatSession(lookedUp)
      : recordedSeatRecord(lookedUp);
    const pendingTargetWalks = targetWalks.filter((walk) => briefs.deliveries.some((d) => d.ok && d.seat === walk.seat));
    if (pendingTargetWalks.length > 0) {
      const targetReport = { deliveries: briefs.deliveries, walks: pendingTargetWalks };
      await walkBriefDeliveries(targetReport, briefWalkOpts);
      for (const delivery of targetReport.deliveries) {
        if (delivery.seat !== planSeat.name || delivery.ok) continue;
        briefLine(`${delivery.seat}: the general seat brief was not delivered (${delivery.reason})`);
      }
    }
    for (const note of await armManagedRestore({
      root, dir, session, team, only: new Set([name]),
      sources: { home, launch: sources.upLaunch, codexThreads: sources.codexThreads },
    })) logLine(dir, input.command, who, note, sources.now());
    const screen = sources.screenText(session, afterwards.pane, next.cli);
    const effortNote = restartEffortNote(launching, screen);
    const expectedMode = launchPermissionMode(launching.cli, declaredLaunch);
    const measuredMode = runningPermissionMode(launching.cli, screen);
    const permissionModeNote = input.command === 'restart' && expectedMode !== null && measuredMode !== null && expectedMode !== measuredMode
      ? `permission mode ${measuredMode}; recorded launch says ${expectedMode}; restart did not restore it` : undefined;
    if (deadShell !== undefined && next.cli === 'grok' && resumed === undefined) {
      const said = `${name}: retired its dead launch record and started Grok fresh`;
      noteIo.stdout(`${plainLine(said)}\n`);
      logLine(dir, input.command, who, said, sources.now());
    }
    return {
      kind: 'ready',
      oldPane,
      pane: afterwards.pane,
      readBack: readBackOf(launching, screen),
      ...(effortNote === undefined ? {} : { effortNote }),
      ...(permissionModeNote === undefined ? {} : { permissionModeNote }),
      ...(handoverPath === undefined ? {} : { handover: handoverPath }),
      ...(handoverAsked === undefined ? {} : { handoverAsked }),
      ...(record.kind === 'bound' ? {} : { pullOnly: bindWhy ?? record.why }),
    };
  } finally {
    runLock.release();
    // A revival that did not launch is no revival: the sign-off comes back in its own validated
    // write, keeping whatever else the file gained while the launch ran. A write that cannot be
    // made is said with its reason — the seat may then start without its mark, which is the one
    // outcome this run must never leave silent.
    if (signOffLifted && !launchReachedReady && input.restore !== undefined) {
      let back: { ok: true } | { ok: false; why: string };
      try {
        back = input.restore();
      } catch (error) {
        back = { ok: false, why: error instanceof Error ? error.message : String(error) };
      }
      const what = input.command === 'swap' ? 'old declaration' : 'sign-off';
      const said = back.ok
        ? `${name}: the launch did not reach ready; its ${what} was put back in the team file`
        : `${name}: the launch did not reach ready and its ${what} could not be put back (${back.why})`;
      // A swap's own refusal says this in full, with the step that gets past the stop.
      if (input.command !== 'swap') {
        if (json) notes.push(said);
        else out.stderr(`team ${input.command}: ${plainText(said)}\n`);
      }
      logLine(dir, input.command, callerText, said, sources.now());
    }
  }
}

function fileHasText(path: string): boolean {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

/**
 * The handover the new conversation is given: the file a previous attempt already wrote at the
 * recorded path. The old conversation is never asked to write one — a request is a message, and
 * nothing is typed into a pane — so without a file already there the launch goes on without one.
 */
function askForHandover(input: { name: string; path: string; log(said: string): void }): string | undefined {
  if (fileHasText(input.path)) {
    input.log(`${input.name}: using the handover already at ${input.path}`);
    return input.path;
  }
  input.log(`${input.name}: the handover request was not typed; the launch goes on`);
  return undefined;
}

/** The words a model id is compared by: lowercased, split where a CLI or a file may spell the
 *  same id with a hyphen, a dot or a space. */
function modelIdWords(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== '');
}

/** The model id a launch line names with `--model`, where it names one. Read from the CLI's own
 *  words, so a flag inside a trailing quoted script counts. A line this version cannot prove is
 *  read as 0.5.10 read it — the raw text — so a model it plainly names is the id the banner is
 *  compared with, and one only a quoted flag name appears to name is not. */
function launchModelId(cli: string, launch: string): string | null {
  const words = cliWordList(cli, launch);
  const text = words === null ? launch : words.join(' ');
  const match = /(?:^|\s)--model(?:=|\s+)([A-Za-z0-9._/-]+)/.exec(text);
  if (match?.[1]) return match[1];
  const envMatch = /(?:^|\s)ANTHROPIC_MODEL=(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9._:/\[\]-]+))/.exec(launch);
  return envMatch?.[1] ?? envMatch?.[2] ?? envMatch?.[3] ?? null;
}

/**
 * What the new pane says the conversation is, compared with the declaration it was launched
 * from. The profile's own model reading comes first (`modelDiffers`); a model it cannot show is
 * read off the wrapper's banner instead, compared by normalized words with the id the recipe's
 * launch line carries — the id a donor seat running the same line shows. Neither reading is
 * `unread`, and `unread` never claims a match.
 */
export function readBackOf(seat: Seat, screen: string | undefined): ReadBack {
  // A wrapper's declaration is not a reading: the read-back asks what the new pane says, and
  // the banner below is the only thing a window into this CLI can add.
  const shown = wrapperSeat(seat) ? null : seatModel(seat, screen);
  if (shown !== null) {
    const want = `${seat.model} ${seat.version}`;
    const got = `${shown.model} ${shown.version}`;
    return modelDiffers(shown, seat) ? { kind: 'mismatch', expected: want, shown: got } : { kind: 'match', model: got };
  }
  const banner = bannerModel(screen);
  if (banner !== null) {
    const fromLaunch = launchModelId(seat.cli, seat.launch);
    const declaredName = seat.version && !seat.model.toLowerCase().includes(seat.version.toLowerCase())
      ? `${seat.model} ${seat.version}`
      : seat.model;
    const expected = fromLaunch ?? declaredName;
    const wanted = modelIdWords(expected);
    const got = modelIdWords(banner);
    const exactSame = wanted.length === got.length && wanted.every((word) => got.includes(word));
    // A banner or launch model id like `k3-256k` may carry a trailing context-window suffix
    // (`-256k`, `-1m`) and omit a leading vendor family (`kimi-k3` vs `k3-256k`, or `Kimi K3` vs `k3-256k`).
    const wantedBase = modelIdWords(expected.replace(/-[0-9]+[km]$/i, ''));
    const gotBase = modelIdWords(banner.replace(/-[0-9]+[km]$/i, ''));
    const baseSame = wantedBase.length === gotBase.length && wantedBase.every((word) => gotBase.includes(word));
    const suffixSame = gotBase.length >= 1
      && gotBase.some((word) => /[0-9]/.test(word))
      && gotBase.length <= wantedBase.length
      && gotBase.every((word, idx) => wantedBase[wantedBase.length - gotBase.length + idx] === word);
    // Kimi seats declared as model "Kimi", version "3" yield wantedBase ['kimi', '3'] while the
    // banner prints `k3` or `k3-256k` (gotBase ['k3']). Strip the `k` prefix before the version
    // digit so `Kimi 3` matches `k3`/`k3-256k`, while `k2.5` vs `Kimi 3` remains a mismatch.
    const kimiSame = wantedBase[0] === 'kimi'
      && gotBase.length >= 1
      && /^k[0-9]/.test(gotBase[0]!)
      && (() => {
        const stripped = [gotBase[0]!.slice(1), ...gotBase.slice(1)];
        const wantedVer = wantedBase.slice(1).map((w) => (/^k[0-9]/.test(w) ? w.slice(1) : w));
        return stripped.length === wantedVer.length && stripped.every((w, idx) => wantedVer[idx] === w);
      })();
    const providerSame = fromLaunch === null && bannerNames(banner, seat);
    return exactSame || baseSame || suffixSame || kimiSame || providerSame ? { kind: 'match', model: banner } : { kind: 'mismatch', expected, shown: banner };
  }
  return { kind: 'unread' };
}

type DeadLaunchShell = { pane: string; workspace: string; shell: number; born: number; cwd: string | null };

/** Finish an interrupted name handoff without stopping the live launch. The recorded launch
 * shell is the only pane eligible. Older records also need the exact sandbox printed by Grok,
 * since they do not have the process births captured at submission. */
async function adoptGrokLaunch(input: PerformInput): Promise<PerformResult | undefined> {
  const { dir, root, home, path, team, session, name, declared, recorded, sources } = input;
  const launch = sources.upLaunch;
  const linux = launch.grokProcesses;
  const start = recordedStartFolder(recorded);
  if (linux === undefined || start === undefined || !recorded || recorded.stage === 'ready'
    || recorded.waiting !== undefined
    || (recorded.cli !== undefined && recorded.cli !== 'grok')) return undefined;
  const { pane, workspace, pane_shell: shell, pane_shell_start: born, launch_attempt: attempt } = recorded;
  // A provisional launch may have survived its writer. Only a candidate for this file
  // with no displaced pane can be published here. The run lock protects the final write.
  if (attempt !== undefined && (attempt.file !== path || attempt.prior !== undefined)) return undefined;
  const saved = recorded.launched?.grok;
  const legacy = saved === undefined ? recorded.launched : undefined;
  if (pane === undefined || workspace === undefined || shell === undefined || born === undefined
    || (legacy !== undefined && legacy.shell !== shell)) return undefined;
  const cwd = linux.realpath(resolve(root, start));
  if (cwd === null) return undefined;
  const sandbox = grokSandboxProfileName(team.project, name);
  const conversation = input.continuity ?? recorded.agent_session ?? saved?.session;
  const processes = (at: string) => launch.processInfo?.(session, at, true) ?? null;
  // The existing empty-shell path may launch again. Any doubt about a live candidate is a
  // refusal, so this path cannot start a second Grok beside the first one.
  if (paneHoldsOnlyShell(processes(pane))) return undefined;
  const startOf = launch.processStartOf ?? processStartOf;
  const processNames = profileFor('grok')?.processNames ?? [];
  const owns = (seats: Readonly<Record<string, SeatState>>) => {
    const current = seats[name];
    return current !== undefined && current.id === recorded.id && current.stage === recorded.stage
      && current.pane === pane && current.workspace === workspace && current.pane_shell === shell
      && current.pane_shell_start === born && current.start_cwd === recorded.start_cwd
      && current.cli === recorded.cli && current.launch_line === recorded.launch_line
      && current.presence_binding === recorded.presence_binding && current.agent_session === recorded.agent_session
      && current.launch_attempt?.token === attempt?.token && current.launch_attempt?.file === attempt?.file
      && current.launch_attempt?.prior === undefined && current.waiting === undefined
      && JSON.stringify(current.launched) === JSON.stringify(recorded.launched)
      && !Object.entries(seats).some(([other, seat]) => other !== name && (seat.pane === pane || seat.workspace === workspace));
  };
  const placement = () => {
    const seats = readState(dir).sessions[session]?.seats ?? {};
    const agents = agentsNow(sources, session);
    if (!owns(seats) || agents === null) return null;
    const here = agents.filter((agent) => agent.pane === pane);
    const named = agents.filter((agent) => agent.name === name);
    const old = named[0]?.pane === pane ? undefined : named[0];
    if (here.length > 1 || named.length > 1
      || here.some((agent) => agent.workspace !== workspace || (agent.name && agent.name !== name)
        || (agent.agent && !reportedAgentIsCli(agent.agent, 'grok', processNames))
        || (agent.session && conversation !== undefined && agent.session !== conversation))
      || (old !== undefined && Object.entries(seats).some(([other, seat]) => other !== name && seat.pane === old.pane))) return null;
    return { here: here[0], old };
  };
  const prove = (exact = saved) => {
    const panes = launch.workspacePanes?.(session, workspace);
    if (panes?.length !== 1 || panes[0] !== pane || startOf(shell) !== born) return null;
    const node = linux.process(shell);
    const frame = launch.paneText(session, pane);
    if (node === null || !frame || grokSandboxUnapplied(frame) || readScreen('grok', frame).kind !== 'idle') return null;
    const submission = exact ?? { shell, shellBirth: node.birth, after: node.birth, cwd, sandbox,
      ...(conversation === undefined ? {} : { session: conversation }) };
    if (submission.shell !== shell || submission.cwd !== cwd || submission.sandbox !== sandbox
      || (submission.session !== undefined && conversation !== submission.session)
      || !grokLaunchFrame(frame, { ...submission, session: conversation }, saved === undefined)) return null;
    const front = processes(pane);
    const grok = proveGrokProcess(front, submission, linux, exact);
    if (grok !== null && legacy !== undefined) {
      // The old record must name a member of the proven sandbox launch and agree with
      // any recorded births. The screen's sandbox label cannot by itself replace a record.
      const member = legacy.cli.indexOf(grok.group) >= 0 ? grok.group : grok.pid;
      const at = legacy.cli.indexOf(member);
      if (at < 0 || (legacy.cli_start !== undefined && (legacy.cli_start.length !== legacy.cli.length
        || startOf(member) !== legacy.cli_start[at]))) return null;
    }
    const identity = grok === null ? null : launchedIdentity(front, startOf);
    return grok === null || identity === null ? null : { frame, launched: { ...identity, grok } };
  };
  const busy = (message: string): PerformResult => ({ kind: 'busy', message: `${name}: ${message}; left as it is` });
  // Read the old holder's shell twice, around the prompt and the name check. The holder stays
  // open: clearing a label requires no signal, close or keystroke.
  const emptyHolder = (old: HerdrAgent) => {
    const oldCwd = launch.paneCwd?.(session, old.pane) ?? old.cwd;
    if (oldCwd === null || linux.realpath(oldCwd) !== cwd) return null;
    const before = processes(old.pane);
    if (!before || !paneHoldsOnlyShell(before)) return null;
    const oldBorn = startOf(before.shell);
    if (oldBorn === null || !bareShellEmptyPrompt(launch.paneText(session, old.pane), undefined, oldCwd)) return null;
    const now = placement()?.old;
    return now?.pane === old.pane && now.workspace === old.workspace
      && cliExitedInRecordedShell({ pane_shell: before.shell, pane_shell_start: oldBorn }, processes(old.pane), startOf);
  };
  const seen = placement();
  if (seen === null || (seen.old !== undefined && !emptyHolder(seen.old))) {
    return busy('the old Grok name could not be tied to a bare shell');
  }
  const proof = prove();
  if (proof === null) return busy('its live Grok launch could not be proven at an empty prompt');
  if (input.dry) {
    const detail = `adopt the live Grok launch in ${pane}`;
    return { kind: 'dry', text: `+ ${plainLine(detail)}\n`, plan: [{ step: 'adopt', seat: name, detail, prefix: '+' }] };
  }
  const lock = await acquireRunLockWithin(dir, session, { sleep: (ms) => launch.sleep(ms) });
  if ('held' in lock) return { kind: 'run-lock', held: lock.held, startedAt: lock.startedAt };
  try {
    const hold = accountQuotaHold(home, quotaSeat(root, session, declared), sources.now().getTime());
    if (hold !== undefined) return { kind: 'not-ready', message: accountQuotaWords(hold) };
    const fresh = placement();
    if (fresh === null || prove(proof.launched.grok) === null) return busy('its live Grok launch changed before the handoff');
    if (fresh.old !== undefined && (!emptyHolder(fresh.old) || !launch.clearAgentName?.(session, fresh.old.pane, name))) {
      return busy('the old Grok name could not be released from its bare shell');
    }
    const target = placement();
    if (target === null || target.old !== undefined || prove(proof.launched.grok) === null) {
      return busy('its live Grok launch or name changed during the handoff');
    }
    if (target.here?.name !== name) {
      if (!target.here?.agent) launch.reportAgent?.(session, pane, 'grok');
      const renamed = launch.renameAgentResult?.(session, pane, name) ?? { ok: launch.renameAgent(session, pane, name), code: undefined, message: undefined };
      if (!renamed.ok) {
        const why = [renamed.code, renamed.message].filter(Boolean).join(': ');
        return { kind: 'not-ready', message: `${name}: herdr could not name its proven live Grok launch${why ? ` (${plainLine(why)})` : ''}` };
      }
    }
    const named = placement();
    const confirmed = prove(proof.launched.grok);
    if (named?.here?.name !== name || confirmed === null) return busy('its live Grok launch or name changed before the record was written');
    const updated = updateState(dir, (state) => {
      const current = state.sessions[session];
      if (current === undefined || !owns(current.seats)) return undefined;
      const prior = current.seats[name]!;
      const ready: SeatState = { ...prior, id: prior.id ?? mintSeatId(), stage: 'ready', cli: 'grok',
        launched: confirmed.launched, last_active: sources.now().toISOString(),
        ...(conversation === undefined ? {} : { agent_session: conversation }) };
      delete ready.launch_attempt;
      current.seats[name] = ready;
      current.launched_file = path;
      return ready;
    }, { writeWhen: (ready) => ready !== undefined });
    if (updated === undefined) return busy('its launch record changed during the handoff');
    noteLaunchedPane(home, path, pane, session);
    const registered = registerLaunch({ home, team, root, by: input.callerText, session, owner: input.owner,
      devMode: devModeMark(input.dev, input.devFolded), rebindSeatHandle: true }, declared, pane, updated.id, updated.agent_session);
    if ('note' in registered) logLine(dir, 'restart', input.callerText, registered.note, sources.now());
    const bound = recordedSeatRecord({ home, root, herdrSession: session, seat: declared, state: updated });
    const effortNote = restartEffortNote(declared, confirmed.frame);
    return { kind: 'ready', adopted: true, oldPane: fresh.old?.pane ?? pane, pane, readBack: readBackOf(declared, confirmed.frame),
      ...(effortNote === undefined ? {} : { effortNote }), ...(bound.kind === 'bound' ? {} : { pullOnly: bound.why }) };
  } finally {
    lock.release();
  }
}

function repairableLaunchShell(
  session: string, name: string, recorded: SeatState | undefined, agents: readonly HerdrAgent[],
  sources: RestartSources, records: Readonly<Record<string, SeatState>>, grok: boolean,
): { ok: true; shell: DeadLaunchShell } | { ok: false; why: string } {
  const fail = (why: string): { ok: false; why: string } => ({ ok: false, why });
  if (recorded?.stage !== 'launched' || recorded.waiting !== undefined
    || (recorded.launched !== undefined && (!grok || recorded.launched.shell !== recorded.pane_shell))) {
    return fail('its record is not an interrupted launch with a reusable shell');
  }
  const { pane, workspace, pane_shell: shell, pane_shell_start: born } = recorded;
  const launch = sources.upLaunch;
  if (pane === undefined || workspace === undefined || shell === undefined || born === undefined) {
    return fail('its record is missing the pane, workspace, shell PID or shell start time');
  }
  const otherSeat = Object.entries(records).find(([other, seat]) => other !== name && seat.pane === pane);
  if (otherSeat !== undefined) return fail(`${pane} is also recorded by seat ${otherSeat[0]}`);
  const otherAgent = agents.find((agent) => agent.pane === pane && agent.name !== null && agent.name !== name);
  if (otherAgent !== undefined) return fail(`${pane} is named ${otherAgent.name} by the terminal host`);
  if (agents.some((agent) => agent.pane === pane && agent.workspace !== workspace)) {
    return fail(`${pane} is no longer in recorded workspace ${workspace}`);
  }
  const panes = launch.workspacePanes?.(session, workspace);
  if (panes == null) return fail(`panes of recorded workspace ${workspace} could not be read`);
  if (panes.length !== 1 || panes[0] !== pane) return fail(`recorded workspace ${workspace} does not contain only ${pane}`);
  // A stale agent title can point to another shell. A live or unreadable competitor is enough
  // to refuse the start. No effect ever goes to one of these other panes.
  for (const agent of agents) {
    if (agent.name !== name || agent.pane === pane) continue;
    const process = launch.processInfo?.(session, agent.pane, true);
    if (process == null) return fail(`${agent.pane} is also named ${name}, and its process information could not be read`);
    if (!paneHoldsOnlyShell(process)) return fail(`${agent.pane} is also named ${name}, and is not at a verified bare shell`);
  }
  const startOf = launch.processStartOf ?? processStartOf;
  const problem = (): string | null => {
    const process = launch.processInfo?.(session, pane, true);
    if (process == null) return `process information for ${pane} could not be read`;
    if (process.shell !== shell) return `${pane}'s shell changed from ${shell} to ${process.shell}`;
    const liveBirth = startOf(shell);
    if (liveBirth === null) return `start time of shell ${shell} in ${pane} could not be read`;
    if (liveBirth !== born) return `${pane}'s shell ${shell} no longer has its recorded start time`;
    if (process.foreground.length === 0) return `${pane} reports no foreground process, so its bare shell could not be verified`;
    if (process.foreground.some((pid) => pid !== shell)) {
      // An idle screen and a same-named host row do not replace the missing historical PID.
      // Nothing ties an arbitrary current CLI to the launch that left only its shell record.
      return recorded.launched === undefined
        ? `${pane} still holds foreground processes, but no CLI process identity was recorded at launch`
        : `${pane} still holds foreground processes; the recorded CLI has not exited to its shell`;
    }
    return paneHoldsOnlyShell(process) ? null : `${pane}'s foreground process names do not prove a bare shell`;
  };
  const before = problem();
  if (before !== null) return fail(before);
  const cwd = launch.paneCwd?.(session, pane) ?? null;
  if (!bareShellEmptyPrompt(launch.paneText(session, pane), undefined, cwd)) return fail(`${pane} has no verified empty shell prompt`);
  const after = problem();
  if (after !== null) return fail(after);
  return { ok: true, shell: { pane, workspace, shell, born, cwd } };
}

type RestoredPane = {
  pane: string;
  workspace: string;
  shell: number;
  shellBirth: number;
  cli: number;
  cliBirth: number;
  cwd: string;
  closeOnly?: true;
};

/** A restored pane can lack an agent entry. Prove its recorded placement independently of
 * herdr's agent detection. The live process is unsigned and must never receive keys or signals. */
function restoredPaneForAbandon(
  root: string, session: string, declared: Seat, recorded: SeatState | undefined, agents: readonly HerdrAgent[],
  sources: RestartSources, records: Readonly<Record<string, SeatState>>, vibeRules?: string,
): RestoredPane | undefined {
  if (!recorded?.launched || recorded.waiting !== undefined
    || recorded.launch_attempt !== undefined || recorded.pane_shell_start === undefined) return undefined;
  const { pane, workspace } = recorded;
  const cwd = recordedStartFolder(recorded);
  if (!pane || !workspace || cwd === undefined) return undefined;

  const entries = agents.filter((agent) => agent.pane === pane);
  const unlistedVibe = declared.cli === 'vibe' && entries.length === 0;
  // A Vibe permission prompt can keep its own launch from ever reaching ready. Only the
  // unlisted Vibe path has the additional rules-argument proof to retire such a pane.
  if (recorded.stage !== 'ready' && !(recorded.stage === 'launched' && unlistedVibe)) return undefined;
  if (unlistedVibe && vibeRules === undefined) return undefined;
  if (entries.length > 1 || entries.some((agent) => agent.name !== null || agent.workspace !== workspace
    || (agent.status !== 'idle' && agent.status !== 'done'))) return undefined;
  if (agents.some((agent) => agent.name === declared.name || (agent.workspace === workspace && agent.pane !== pane))
    || Object.entries(records).some(([name, seat]) => name !== declared.name && (seat.pane === pane || seat.workspace === workspace))) return undefined;

  const launch = sources.upLaunch;
  const alone = () => {
    const panes = launch.workspacePanes?.(session, workspace);
    return panes?.length === 1 && panes[0] === pane;
  };
  if (!alone()) return undefined;
  const startOf = launch.processStartOf ?? processStartOf;
  const process = launch.processInfo?.(session, pane, true);
  if (!process || seatProcessVerdict(recorded.launched, process) !== 'replaced') return undefined;
  const shellBirth = startOf(process.shell);
  const front = process.foreground.filter((pid) => pid !== process.shell);
  const cli = front[0];
  if (shellBirth === null || (!unlistedVibe && shellBirth === recorded.pane_shell_start) || cli === undefined || front.length !== 1) return undefined;
  const cliBirth = startOf(cli);
  const names = profileFor(declared.cli)?.processNames ?? [];
  const child = () => {
    const info = (launch.readProcess ?? readWithPs)(cli);
    if (info?.ppid !== process.shell || !reportedAgentIsCli(info.name, declared.cli, names)) return false;
    if (!unlistedVibe) return true;
    // Inspect only the proved Vibe child's arguments, without recording or printing them.
    const command = sources.commandOf?.(cli);
    return command !== null && command !== undefined && command.split(/\s+/).includes(vibeRules!);
  };
  if (cliBirth === null || cliBirth < shellBirth
    || (unlistedVibe && recorded.launched.cli_start?.some((birth) => cliBirth < birth)) || !child()
    || entries.some((agent) => agent.agent !== null && !reportedAgentIsCli(agent.agent, declared.cli, names))) return undefined;
  const liveCwd = sources.foregroundCwd?.(session, pane);
  if (!liveCwd || !isAbsolute(liveCwd) || !sameFolderOnDisk(root, cwd, liveCwd)) return undefined;
  const raw = sources.screenText(session, pane, declared.cli);
  const opts = { cwd: liveCwd, home: sources.home };
  if (!raw) return undefined;
  const screen = readScreen(declared.cli, raw, opts);
  if (!(unlistedVibe && screen.kind === 'permission')
    && (screen.kind !== 'idle' || classifyComposer(declared.cli, raw.split('\n'), opts).kind !== 'idle')) return undefined;
  const still = launch.processInfo?.(session, pane, true);
  const stillFront = still?.foreground.filter((pid) => pid !== process.shell);
  const stillCwd = sources.foregroundCwd?.(session, pane);
  if (still?.shell !== process.shell || stillFront?.length !== 1 || stillFront[0] !== cli
    || !child() || startOf(process.shell) !== shellBirth || startOf(cli) !== cliBirth || !alone()
    || !stillCwd || !isAbsolute(stillCwd) || !sameFolderOnDisk(root, cwd, stillCwd)) return undefined;
  return { pane, workspace, shell: process.shell, shellBirth, cli, cliBirth, cwd: liveCwd, ...(unlistedVibe ? { closeOnly: true as const } : {}) };
}

type InspectedSeat =
  /** `takeable`: the recorded pane is the seat's, so `--abandon` would replace it. */
  | { kind: 'replaced'; takeable: boolean }
  | { kind: 'abandon-working' }
  /** `otherConversation`: its pane runs another conversation than its records name. */
  | { kind: 'busy'; message: string; otherConversation?: { live: string; recorded: string; unnamed?: string } }
  | {
      kind: 'ok';
      agent: HerdrAgent | undefined;
      where: DownSeat['state'];
      exitInBox: boolean;
      atExitQuestion: boolean;
      /** The raw screen the unsent box was read from, when its text can be copied and pasted
       *  back: the restart moves it out of the old pane and into the new one. */
      draftScreen?: string;
      /** An exact canonical own pointer, cleared under the seat lock before the stop. */
      ownPointer?: string;
      /** The screen reads as the CLI's rate limit, provider error, or dead-CLI error screen and
       *  either the caller observed it (`walledSwap`) or the CLI is back at its own empty prompt
       *  under it (`endedOnError`): nothing there waits for an answer, so the pane is closed
       *  without typing and never refused as busy. */
      brokenScreen: boolean;
      /** A swap observed a quota wall, rate limit, provider error, or dead-CLI error screen with
       *  no unsent user text: pass `allowWalledScreen` to the stop guard so live signalling decides
       *  the same way as the dry-run inspection. */
      walledSwap?: true;
      /** A proven non-working CLI dialog (login, trust, resume picker, vendor notice, feedback survey,
       *  exit question, permission, confirmation) cleared cleanly via SIGTERM without typing any choice. */
      blockingDialog?: string;
      /** A seat blocked at its CLI's own tool-permission prompt is stopped with SIGTERM (never keys). */
      permissionPrompt?: true;
      /** A dev-mode restart of a seat stuck on its CLI's session-not-found resume picker is stopped with SIGTERM (never keys) and launched fresh. */
      resumePicker?: true;
      /** A lite-mode restart of a resting seat with an unrecognised screen (e.g. a Codex error above an idle prompt) is stopped with SIGTERM (never keys). */
      liteUnknownIdle?: true;
      /** An explicit restart of a seat showing the profile's dead-connection screen copies any composer draft first, then stops with SIGTERM (never keys). */
      deadConnection?: true;
      clearGoneRecord?: string;
      /** A proven settings dialog is closed directly, without typing an exit or a choice. */
      settingsDialog?: true;
      folderDialog?: (frame: string) => boolean;
      /** The pane was a `replaced` doubt the caller's `--abandon` takes: close it without typing. */
      taken?: boolean;
      /** The pane reading this inspection proved is the seat's, when its pids are not the record's. */
      proven?: PaneProcesses;
      deadShell?: DeadLaunchShell;
      restoredPane?: RestoredPane;
    };

/** The host's unnamed entry on the seat's recorded pane, its own launch proven in front, read now. */
function ownLaunchOf(
  sources: RestartSources,
  session: string,
  name: string,
  cli: string,
  recorded: SeatState,
  agents: readonly HerdrAgent[],
  records: Readonly<Record<string, SeatState>>,
): HerdrAgent | undefined {
  if (recorded.pane === undefined) return undefined;
  evictHerdrPaneProcessInfo(recorded.pane, aim(session));
  return ownProcessEntry({
    name, cli, recorded, agents, records,
    processes: sources.upLaunch.processInfo?.(session, recorded.pane) ?? null,
    startOf: sources.upLaunch.processStartOf ?? processStartOf,
    readProcess: sources.upLaunch.readProcess ?? readWithPs,
  });
}

export function inspectSeat(
  root: string,
  session: string,
  name: string,
  declared: Seat,
  recorded: SeatState | undefined,
  agents: readonly HerdrAgent[],
  abandon: boolean,
  owner: boolean,
  sources: RestartSources,
  broken = false,
  /** Whether an unsent box may be copied and pasted back. A restart does; a swap leaves the
   *  box to the seat's own work — the queue stands and the swap waits, never typing over it. */
  draftCapture = true,
  continuitySession?: string,
  records: Readonly<Record<string, SeatState>> = {},
  codexTrustRetry?: (cwd: string, frame: string) => boolean,
  vibeRules?: string,
  devMode = false,
  liteMode = false,
): InspectedSeat {
  if (draftCapture && !abandon && recorded?.stage === 'launched'
    && recorded.waiting === undefined && recorded.pane !== undefined && recorded.pane_shell !== undefined && recorded.pane_shell_start !== undefined
    && (recorded.launched === undefined || (declared.cli === 'grok'
      && cliExitedInRecordedShell(recorded, sources.upLaunch.processInfo?.(session, recorded.pane, true),
        sources.upLaunch.processStartOf ?? processStartOf)))) {
    const deadShell = repairableLaunchShell(session, name, recorded, agents, sources, records, declared.cli === 'grok');
    if (deadShell.ok) {
      return { kind: 'ok', agent: undefined, where: 'free', exitInBox: false, atExitQuestion: false, brokenScreen: false, deadShell: deadShell.shell };
    }
    // Under lite mode, when the pane is recorded for this non-human seat (never another seat's
    // pane) and holds an agent TeamCLI launched in the recorded shell that restart cannot classify
    // (including herdr_status: unreliable CLIs like vibe or unnamed launched seats not listed in
    // herdr's agent list), stop it via SIGTERM (no keys), wait for the shell, and relaunch — still
    // refusing working or unsent text.
    let liteWhy: string | null = null;
    if (liteMode) {
      if (declared.human) {
        liteWhy = 'seat is marked human';
      } else {
        const otherSeat = Object.entries(records).find(([seatName, rec]) => seatName !== name && rec.pane === recorded.pane);
        const otherAgent = agents.find((a) => a.pane === recorded.pane && a.name !== null && a.name !== name);
        if (otherSeat !== undefined) {
          liteWhy = `other seat "${otherSeat[0]}" also records pane ${recorded.pane}`;
        } else if (otherAgent !== undefined) {
          liteWhy = `another agent "${otherAgent.name}" is named on pane ${recorded.pane}`;
        } else {
          const paneAgent = agents.find((a) => a.pane === recorded.pane && (a.name === name || a.name === null));
          const hostPanes = sources.upLaunch?.agentPanes?.(session) ?? null;
          if (paneAgent === undefined && hostPanes !== null && !hostPanes.includes(recorded.pane)) {
            // Under lite, a pane recorded for this seat that the host no longer lists is treated
            // as gone: clear the stale record and launch fresh in a new pane without --abandon.
            return {
              kind: 'ok',
              agent: undefined,
              where: 'free',
              exitInBox: false,
              atExitQuestion: false,
              brokenScreen: false,
              clearGoneRecord: recorded.pane,
            };
          }
          const paneProc = sources.upLaunch?.processInfo?.(session, recorded.pane, true)
            ?? sources.processes?.(session, recorded.pane)
            ?? null;
          if (paneProc === null) {
            liteWhy = `recorded pane ${recorded.pane} is missing or its process info is unreadable`;
          } else {
            const liveCwd = sources.foregroundCwd?.(session, recorded.pane) ?? paneAgent?.cwd ?? null;
            const raw = sources.screenText(session, recorded.pane, declared.cli);
            const screen = sources.screen(session, recorded.pane, declared.cli);
            const composerKind = raw === undefined
              ? undefined
              : classifyComposer(declared.cli, raw.split('\n'), { cwd: liveCwd ?? undefined, home: sources.home }).kind;
            if (paneAgent?.status === 'working' || screen.kind === 'working') {
              return { kind: 'busy', message: `${name} is working; left as it is` };
            }
            if (screen.kind === 'unsent' || composerKind === 'unsent') {
              return { kind: 'busy', message: `${name} holds unsent text in its input box; left as it is` };
            }
            const agentRow: HerdrAgent = paneAgent ?? {
              pane: recorded.pane,
              workspace: recorded.workspace ?? '',
              name: null,
              agent: declared.cli,
              status: 'unknown',
              cwd: liveCwd ?? declared.cwd,
            };
            return {
              kind: 'ok',
              agent: agentRow,
              where: 'unknown',
              exitInBox: false,
              atExitQuestion: false,
              brokenScreen: false,
              liteUnknownIdle: true,
              proven: paneProc,
            };
          }
        }
      }
    }
    return {
      kind: 'busy',
      message: `${name}: restart could not be proven safe (${liteWhy ?? deadShell.why}); left as it is. Inspect the named pane and record; only after verifying it is this seat's own, exit the CLI by hand, then run team restart ${name}`,
    };
  }
  const proc = recorded?.launched && recorded.pane && sources.upLaunch.processInfo
    ? sources.upLaunch.processInfo(session, recorded.pane)
    : null;
  const verdict = seatProcessVerdict(recorded?.launched, proc);
  const listedOnRecorded = recorded?.pane
    ? agents.find((agent) => agent.name === name && agent.pane === recorded.pane)
    : undefined;
  const continuity = replacedSeat(verdict, {
    asked: true,
    namedOnPane: Boolean(listedOnRecorded),
    // A restart proves continuity with the registry-bound session it can actually resume. Its
    // state-file copy alone cannot bless a restored process when that registry binding is absent.
    recordedSession: draftCapture ? continuitySession : recorded?.agent_session,
    liveSession: listedOnRecorded?.session,
  });
  // A restored process requires independent workspace proof and explicit abandon, except when
  // the unlisted Vibe child also proves ownership with its seat-specific rules argument.
  const restoredPane = draftCapture && verdict === 'replaced' && listedOnRecorded === undefined
    ? restoredPaneForAbandon(root, session, declared, recorded, agents, sources, records, vibeRules) : undefined;
  if (restoredPane !== undefined && (abandon || restoredPane.closeOnly)) {
    return {
      kind: 'ok', where: 'unknown', exitInBox: false, atExitQuestion: false, brokenScreen: false, taken: true,
      agent: { name: null, agent: declared.cli, pane: restoredPane.pane, workspace: restoredPane.workspace, status: 'idle', cwd: restoredPane.cwd },
      restoredPane,
    };
  }
  const takeable = abandon && listedOnRecorded !== undefined;
  const doubted = ((verdict === 'replaced' && continuity !== 'restored')
    || (continuity === 'doubt' && recorded?.workspace && recorded.pane && recorded.launched))
    && !takeable;
  // The pane the host restored after a machine restart, its name and pids gone (a Codex seat
  // whose app-server died with the machine is the common case): the same proof `team up` adopts
  // such a pane by — the recorded pane and workspace, no other seat's name on it, the declared
  // CLI in front, and the recorded conversation live on it — makes it this seat's pane, and the
  // restart closes and relaunches it as its own. Anything else stays the refusal below.
  let restored: HerdrAgent | undefined;
  if (doubted && verdict === 'replaced' && recorded?.pane && recorded.workspace && recorded.launched && recorded.stage === 'ready') {
    const proof = restoreProof({
      seat: declared,
      recorded: { stage: recorded.stage, pane: recorded.pane, workspace: recorded.workspace, launched: recorded.launched, ...(recorded.waiting === undefined ? {} : { waiting: recorded.waiting }) },
      agents,
      process: proc,
      foreground: sources.foreground(session, recorded.pane),
      recordedSession: draftCapture ? continuitySession : recorded.agent_session,
      screen: sources.screenText(session, recorded.pane, declared.cli) ?? null,
    });
    const elsewhere = agents.some((item) => item.name === name && item.pane !== recorded.pane);
    // Only the strong proof closes a pane: the conversation the records bind is the one the pane
    // runs. The weak one (the CLI alone at an idle prompt) is enough to rename a pane back, never
    // to close it.
    if (proof.kind === 'session' && proof.rebound === undefined && !elsewhere) restored = agents.find((item) => item.pane === recorded.pane);
  }
  if (doubted && restored === undefined) {
    return { kind: 'replaced', takeable: listedOnRecorded !== undefined || restoredPane !== undefined };
  }
  // A pane this inspection proved is the seat's although its pids are not the record's (the
  // registry-bound conversation, or the restore proof): the stop signals the CLI on that very
  // reading (src/launch/stop-signal.ts), never on the stale record.
  const provenOf = (): { proven?: PaneProcesses } => (verdict === 'replaced' && proc !== null && (continuity === 'restored' || restored !== undefined) ? { proven: proc } : {});

  const matched = agents.filter((item) => item.name === name);
  if (matched.length > 1) {
    return { kind: 'busy', message: `${name}: herdr lists more than one agent of this name; left as it is` };
  }
  // The host can drop the seat's name while its launch's own process runs on (a `/clear` does). That
  // launch, proven in front of the recorded pane, is the seat; where it is not proven, a live recorded
  // pid is never launched beside, and no flag closes the pane.
  const unlisted = matched.length === 0 && restored === undefined && recorded?.pane !== undefined && verdict === 'same';
  const own = unlisted ? ownLaunchOf(sources, session, name, declared.cli, recorded, agents, records) : undefined;
  const listing = agents.find((one) => one.pane === recorded?.pane);
  const rename = listing === undefined ? undefined : ['herdr', '--session', session, 'agent', 'rename', listing.pane, name].map(shellQuote).join(' ');
  const missingTrustProof = recorded?.waiting?.state === 'waiting-owner' && recorded.waiting.classification === 'trust'
    && (recorded.launched?.cli_start === undefined || recorded.pane_shell_start === undefined);
  const byHand = listing === undefined ? 'look at the pane: close it by hand'
    : `${missingTrustProof ? 'the trust wait was recorded without process birth proof; ' : ''}after verifying this pane is the seat's, run ${rename}, then team restart ${shellQuote(name)}; otherwise leave it alone or have the owner close it`;

  // No flag closes a pane the host lists under no name: its name comes back first.
  if (abandon && (unlisted || (matched.length === 0 && restored !== undefined && restored.name === null))) {
    return { kind: 'busy', message: `${name}: --abandon never closes a pane the host lists under no name (${recorded?.pane ?? 'its pane'}); left as it is, nothing launched beside it (${own === undefined ? byHand : `team up --rebind ${name} names it, then run this again`})` };
  }
  if (unlisted && own === undefined) {
    // Under lite, when the foreground process is proven to carry this seat's own recorded launch
    // pid (`verdict === 'same'`) and no other seat/agent owns the pane, stop it via SIGTERM (no
    // keys) and relaunch — still refusing human panes, working seats, unsent text, and non-lite.
    if (liteMode && !declared.human && !abandon && proc !== null && recorded?.pane !== undefined) {
      const pane = recorded.pane;
      const otherSeat = Object.entries(records).find(([seatName, rec]) => seatName !== name && rec.pane === pane);
      const otherAgent = agents.find((a) => a.pane === pane && a.name !== null && a.name !== name);
      if (otherSeat === undefined && otherAgent === undefined) {
        const liveCwd = sources.foregroundCwd?.(session, pane) ?? listing?.cwd ?? null;
        const raw = sources.screenText(session, pane, declared.cli);
        const screen = sources.screen(session, pane, declared.cli);
        const composerKind = raw === undefined
          ? undefined
          : classifyComposer(declared.cli, raw.split('\n'), { cwd: liveCwd ?? undefined, home: sources.home }).kind;
        if (listing?.status === 'working' || screen.kind === 'working') {
          return { kind: 'busy', message: `${name} is working; left as it is` };
        }
        if (screen.kind === 'unsent' || composerKind === 'unsent') {
          return { kind: 'busy', message: `${name} holds unsent text in its input box; left as it is` };
        }
        const agentRow: HerdrAgent = listing ?? {
          pane,
          workspace: recorded.workspace ?? '',
          name: null,
          agent: declared.cli,
          status: 'unknown',
          cwd: liveCwd ?? declared.cwd,
        };
        return {
          kind: 'ok',
          agent: agentRow,
          where: 'unknown',
          exitInBox: false,
          atExitQuestion: false,
          brokenScreen: false,
          liteUnknownIdle: true,
          proven: proc,
        };
      }
    }
    return { kind: 'busy', message: `${name}: a process of its launch's pid is in front of ${recorded.pane}, and it is not proven its launch's there${listing === undefined ? ' (the host lists the pane as no agent)' : ''}; left as it is, nothing launched beside it (${byHand})` };
  }
  const agent = matched[0] ?? restored ?? own;
  // The conversation the records bind is the seat's: a pane that runs another one is not the seat
  // to stop, even with the launch's own process still in front, and a resume would start the
  // other. Only an explicit `--abandon` takes it.
  const bound = (draftCapture ? continuitySession : undefined) ?? recorded?.agent_session;
  if (agent !== undefined && !abandon && bound !== undefined && bound !== '' && agent.session !== undefined && agent.session !== '' && agent.session !== bound) {
    return {
      kind: 'busy',
      message: `${name}: its pane runs conversation ${plainLine(agent.session)}, and its record names ${plainLine(bound)}${agent.name === null ? `; the agent in ${agent.pane} is unnamed` : ''}; left as it is`,
      otherConversation: { live: agent.session, recorded: bound, ...(agent.name === null ? { unnamed: agent.pane } : {}) },
    };
  }
  if (!agent) {
    return { kind: 'ok', ...provenOf(), agent: undefined, where: 'free', exitInBox: false, atExitQuestion: false, brokenScreen: false };
  }

  const liveCwd = sources.foregroundCwd ? sources.foregroundCwd(session, agent.pane) : null;
  const screen = sources.screen(session, agent.pane, declared.cli, liveCwd);
  const profile = profileFor(declared.cli);
  if (codexTrustRetry !== undefined && screen.kind === 'trust' && verdict === 'same' && recorded?.stage !== 'ready'
    && recorded?.start_cwd && agent.pane === recorded.pane && agent.workspace === recorded.workspace
    && agent.status !== 'working') {
    const cwd = recorded.start_cwd;
    const folderDialog = (frame: string) => sources.upLaunch.paneCwd?.(session, agent.pane) === cwd && codexTrustRetry(cwd, frame);
    const frame = sources.screenText(session, agent.pane, declared.cli);
    if (frame !== undefined && folderDialog(frame)) {
      return { kind: 'ok', agent, where: 'unknown', exitInBox: false, atExitQuestion: false, brokenScreen: false, folderDialog };
    }
  }
  if (draftCapture && agent.pane === recorded?.pane && agent.workspace === recorded?.workspace && featureDialogClose({
    screen: sources.screenText(session, agent.pane, declared.cli) ?? null,
    cli: declared.cli,
    launched: recorded?.launched,
    processes: proc,
    foreground: sources.foreground(session, agent.pane),
    liveSession: agent.session,
    recordedSession: continuitySession,
    status: agent.status,
  })) {
    return { kind: 'ok', ...provenOf(), agent, where: 'unknown', exitInBox: false, atExitQuestion: false, brokenScreen: false, settingsDialog: true };
  }
  const activity = readStateOfPane(agent.status, screen, {
    foreground: sources.foreground(session, agent.pane),
    shellBack: sources.shellBack ? sources.shellBack(session, agent.pane) : null,
    processNames: profile?.processNames ?? [],
    cli: declared.cli,
  });
  const where = activity.decision;
  const holdsExit = where === 'unsent' && restingStatus(agent.status, declared.cli)
    && boxHoldsOwnExit(declared.cli, sources.screenText(session, agent.pane, declared.cli), { cwd: liveCwd ?? undefined, home: sources.home });
  // Nothing is typed to clear it: the stop signals the process.
  const clearable = holdsExit;
  const ownPointer = draftCapture && where === 'unsent' && restingStatus(agent.status, declared.cli)
    ? ownPointerInBox(declared.cli, name, sources.screenText(session, agent.pane, declared.cli)) : null;
  // A broken seat is closed without typing: the screen is at a quota wall, rate limit, provider
  // error, or profile dead-CLI error screen (`dead connection`) and the caller observed it
  // (`broken`), with no running turn and no unsent user text in its composer. The screen is read
  // again here, so a seat that recovered or gained a draft between the observation and this
  // inspection is decided identically in dry-run and live execution. Real dialogs keep their refusal.
  const errorScreen = screen.kind === 'provider error' || screen.kind === 'rate limit';
  const walledKind = isWalledScreenKind(screen.kind);
  const rawWalled = broken && walledKind
    ? sources.screenText(session, agent.pane, declared.cli)
    : undefined;
  const walledUnsent = broken && walledKind && rawWalled !== undefined
    && walledScreenStop(declared.cli, rawWalled, { cwd: liveCwd ?? undefined, home: sources.home }) === 'unsent';
  // A restart needs no such caller: the same reading `team status` shows says the last turn ended
  // in a model, provider or quota error and the CLI is back at its own empty prompt (its
  // placeholder included), so nothing there waits for an answer. A dialog, a person's text in the
  // box, a box nothing reads, and a turn still running keep their refusal.
  const cause = draftCapture && errorScreen
    ? readSeatCause(declared.cli, sources.screenText(session, agent.pane, declared.cli), undefined, { cwd: liveCwd ?? undefined, home: sources.home })
    : null;
  const ended = cause !== null && agent.status !== 'working' && endedOnError(cause);
  const walledSwap = broken && walledKind && agent.status !== 'working' && !walledUnsent;
  const brokenScreen = walledSwap || ended;
  // A seat blocked at a proven non-working CLI dialog (login, trust, resume picker, vendor notice,
  // feedback survey, exit question, permission, confirmation — with no unsent user draft) is
  // stopped cleanly via SIGTERM without pressing any choice. Owner-reserved dialogs (login/account/
  // API-key) are never answered and are explicitly reported when stopped.
  const blockingDialog = draftCapture && agent.status !== 'working'
    && isBlockingDialogKind(screen.kind)
    && !(screen.kind === 'login' && screen.composer === 'unsent')
    ? screen.kind
    : undefined;
  const permissionPrompt = draftCapture && screen.kind === 'permission';
  // Under dev mode, a seat stuck on its CLI's "No session found" resume picker is non-resumable:
  // stop via SIGTERM (never keys, never --abandon) and launch fresh.
  const resumePicker = draftCapture && devMode && screen.kind === 'resume picker';
  // An explicit restart of a seat showing the profile's exact dead-connection screen copies any
  // composer draft first, then stops via SIGTERM (never keys, never --abandon).
  const deadConnection = draftCapture && screen.kind === 'dead connection';
  let deadConnectionDraftScreen: string | undefined;
  if (deadConnection && !abandon) {
    const raw = sources.screenText(session, agent.pane, declared.cli);
    const deadBox = boxUnderDeadConnection(declared.cli, raw, { cwd: liveCwd ?? undefined, home: sources.home });
    if (deadBox.kind === 'uncapturable') {
      return {
        kind: 'busy',
        message: `${name} holds unsent text in its input box ${deadBox.why}; left as it is (the owner clears it in its pane, or team restart ${name} --abandon closes it)`,
      };
    }
    if (deadBox.kind === 'unsent') {
      deadConnectionDraftScreen = raw;
    }
  }
  // Under lite mode, a resting seat whose screen is unrecognised (`unknown`, e.g. a Codex error
  // above an idle prompt) is stopped via SIGTERM (never keys, never --abandon) and relaunched,
  // provided herdr reports it resting (`idle`/`done`, never `working`) and the composer does not
  // hold unsent user text.
  const liteUnknownRaw = draftCapture && liteMode && where === 'unknown' && restingStatus(agent.status, declared.cli)
    ? sources.screenText(session, agent.pane, declared.cli)
    : undefined;
  const liteUnknownIdle = draftCapture && liteMode && where === 'unknown' && restingStatus(agent.status, declared.cli)
    && (liteUnknownRaw === undefined
      || classifyComposer(declared.cli, liteUnknownRaw.split('\n'), { cwd: liveCwd ?? undefined, home: sources.home }).kind !== 'unsent');

  if (abandon && !owner && where === 'working') {
    return { kind: 'abandon-working' };
  }
  // A screen the profile cannot read, or one scrolled back over its box, authorises no close of a
  // live CLI, whatever herdr's word for it: the box under it may hold a person's text, or a
  // dialog. It waits for a capture that can be read, or for an explicit `--abandon`. A CLI proven
  // to have left reads `exited` above and never reaches this.
  // Unsent text is not a block: the box is read now, the text is copied under the run lock
  // before the close, and pasted back once the relaunched seat is ready. What keeps the old
  // refusal is a text no measured surface can copy faithfully, and a seat herdr reports
  // mid-turn — its turn is not this command's to end. The CLI's own exit text in the box is
  // never pasted into the new pane; it stays the clearable case above.
  if (draftCapture && where === 'unsent' && !abandon && !clearable && !holdsExit && ownPointer === null) {
    if (profile !== null && profile.input !== null && (agent.status === 'idle' || agent.status === 'done')) {
      const raw = sources.screenText(session, agent.pane, declared.cli);
      const capture = raw === undefined ? { why: 'but its screen could not be read' } : captureDraft(declared.cli, raw);
      if ('text' in capture) {
        return {
          kind: 'ok', ...provenOf(),
          agent,
          where,
          exitInBox: false,
          atExitQuestion: false,
          draftScreen: raw ?? '',
          brokenScreen,
          taken: takeable,
        };
      }
      return {
        kind: 'busy',
        message: `${name} holds unsent text in its input box ${capture.why}; left as it is (the owner clears it in its pane, or team restart ${name} --abandon closes it)`,
      };
    }
    // No measured clear-and-paste surface for this CLI, or a seat herdr reports mid-turn: the
    // old word stands below.
  }

  if (where !== 'free' && where !== 'exited' && !abandon && !clearable && ownPointer === null && !brokenScreen && blockingDialog === undefined && !permissionPrompt && !resumePicker && !deadConnection && !liteUnknownIdle) {
    const way = where !== 'unknown'
      ? ''
      : owner
        ? ` (team restart ${name} --abandon closes its workspace without typing)`
        : ` (run this again once ${activity.source === 'terminal-host' ? 'its terminal host status' : 'its screen'} can be read, or team restart ${name} --abandon closes its workspace without typing)`;
    const held = screen.kind === 'exit question'
      ? `sits at its own exit question; left as it is (team restart ${name} --abandon closes it)`
      : where === 'unsent' && holdsExit
        ? `holds this CLI's exit text (${profile?.exit}) unsent in its input box; left as it is (the owner sends it or clears it in its pane)`
        : (where === 'blocked' && cause?.box === 'text') || walledUnsent
          ? LEFT.unsent
          : where === 'unknown' ? `${activity.reason}; left as it is` : LEFT[where];
    return { kind: 'busy', message: `${name} ${held}${way}` };
  }

  return {
    kind: 'ok', ...provenOf(),
    agent,
    where,
    exitInBox: clearable,
    ...(ownPointer === null ? {} : { ownPointer }),
    atExitQuestion: screen.kind === 'exit question',
    brokenScreen,
    ...(walledSwap ? { walledSwap: true as const } : {}),
    ...(blockingDialog !== undefined ? { blockingDialog } : {}),
    ...(permissionPrompt ? { permissionPrompt: true as const } : {}),
    ...(resumePicker ? { resumePicker: true as const } : {}),
    ...(deadConnection ? { deadConnection: true as const } : {}),
    ...(deadConnectionDraftScreen !== undefined ? { draftScreen: deadConnectionDraftScreen } : {}),
    ...(liteUnknownIdle ? { liteUnknownIdle: true as const } : {}),
    taken: takeable,
  };
}

/** What brings back a seat whose conversation changed in place: `team up --rebind` exactly when
 *  its own proof holds for the live conversation now; else the recorded conversation, resumed in
 *  the seat's CLI. */
function conversationWay(
  proof: Parameters<typeof proveSeatRebind>[0],
  seen: { live: string; recorded: string; unnamed?: string },
): string {
  const name = plainLine(proof.seat.name);
  const proven = proveSeatRebind(proof);
  if (proven.ok && proven.conversation === seen.live) return `team up --rebind ${name} records the conversation it runs now, then run this again`;
  return `resume conversation ${plainLine(seen.recorded)} in the seat's own CLI, then run this again; ${seen.unnamed === undefined ? '' : `once named (herdr agent rename ${seen.unnamed} ${name}), `}team restart ${name} --abandon closes it instead`;
}

type Running = { name: string; vendor: string; temporary: boolean };

function runningOf(agents: readonly HerdrAgent[], team: TeamFile, state: SessionState): Running[] {
  const seats = new Map(team.seats.map((seat) => [seat.name, seat]));
  const running: Running[] = [];
  for (const agent of agents) {
    if (!agent.name) continue;
    const seat = seats.get(agent.name);
    const known = state.seats[agent.name];
    const like = known?.temporary ? seats.get(known.temporary.like) : undefined;
    running.push({
      name: agent.name,
      vendor: seat?.vendor ?? like?.vendor ?? 'unknown',
      temporary: !seat || Boolean(known?.temporary),
    });
  }
  return running;
}

function ceilingProblem(ceilings: Ceilings, running: readonly Running[], seat: Seat): string | null {
  if (running.some((item) => item.name === seat.name)) return null;
  if (running.length + 1 > ceilings.seats) {
    return `the file allows ${ceilings.seats} seats; ${running.length + 1} would be running`;
  }
  const cap = ceilings.vendors[seat.vendor];
  if (cap !== undefined) {
    const vendors = running.filter((item) => item.vendor === seat.vendor || item.vendor === 'unknown').length + 1;
    if (vendors > cap) return `the file allows ${cap} ${seat.vendor} seats; ${vendors} would be running`;
  }
  return null;
}

function buildUpSeat(
  standing: Standing,
  team: TeamFile,
  seat: Seat,
  start: { cwd: string; lobby?: true },
  root: string,
  home: string,
  live = false,
  origin: RulesOrigin = 'file',
): UpSeat {
  return {
    name: seat.name,
    cli: seat.cli,
    launch: seat.launch,
    // Every launch-seat builder carries the declaration's opt-out.
    ...(seat.channelOff === true ? { channelOff: true as const } : {}),
    ...launcherFieldsOf(seat),
    cwd: start.cwd,
    ...(seat.cwdDefaulted === true ? { cwdDefaulted: true as const } : {}),
    label: workspaceLabel(seat),
    displayAgent: displayAgent(seat),
    model: seat.model,
    version: seat.version,
    ...(seat.effort === undefined ? {} : { effort: seat.effort }),
    repairLine: relaunchRepair(team, seat.name, 'markdown'),
    stopped: false,
    // A human's pane: no launch, no key, no line. The plan skips it before any of that.
    ...(seat.human ? { human: true as const } : {}),
    rules: rulesOf(team, seat, root, undefined, origin, home),
    ...withRulesProblem(inheritedRulesProblem(team, root, home)),
    sessionName: seatSessionName(seat, {
      team: teamIdOf(root),
      teamName: team.project,
      mode: senderNameModeFor({ home, root, seat: seat.name, file: team }),
      seats: team.seats,
    }),
    ...withFirstTurn(seatDeliveryOf(standing, team, seat, root, home, live, origin), root, team.session, seat.name, home),
    ...(start.lobby ? { lobby: true } : {}),
  };
}

function hostOf(input: {
  dir: string;
  session: string;
  team: TeamFile;
  root: string;
  home: string;
  /** The command whose relaunch this host serves: its log lines carry the word, and a session
   *  it closes on the way ends with its reason. */
  command: PerformCommand;
  endReason: 'restart' | 'swap';
  /** The recorded conversation the launch resumed, when it did. */
  resume?: string;
  /** The handover file the new conversation was told to read first. */
  handover?: string;
  ceilings: Ceilings;
  running: Running[];
  seat: Seat;
  caller: string;
  owner: boolean;
  devMode: boolean;
  now(): Date;
  launch: Launch;
  io: Io;
  standing: Standing;
  teamFile: string;
  startCwd: string;
  inLobby: boolean;
  confirmLobby?: () => LobbyRefusal | null;
  records: Progress;
  bindings: ReturnType<typeof provisionalBindings>;
  allowCodexFolderTrust?: boolean;
  leaveChannelDialog?: true;
  deadShell?: string;
  doctor: DoctorSources;
  /** The session's workspaces with their titles, read fresh: an orphan's close re-proves its title. */
  workspaces?: (session: string) => { id: string; label: string }[] | null;
  /** The claim this launch's general seat brief was delivered at, with the digest and the stage
   *  the delivery finalized it to. `record` writes the pane diagnostics onto the state's claim
   *  only while every field still matches: a claim a recovery or a replacement delivery wrote in
   *  between is left exactly as it is. */
  brief?: { id: string; incarnation: string; epoch: string; sha256: string; stage: 'claimed' | 'ready' };
}): Host {
  const { dir, session, launch, seat, records } = input;
  const running = [...input.running];
  return {
    startServer: launch.startServer,
    sessionUp: launch.sessionUp,
    createWorkspace: launch.createWorkspace,
    confirmLobby: input.confirmLobby ?? (() => null),
    paneRun: launch.paneRun,
    ...(launch.seatLaunch === undefined ? {} : { seatLaunch: launch.seatLaunch }),
    ...(launch.grokProcesses === undefined ? {} : { grokProcesses: launch.grokProcesses }),
    home: input.home,
    ...(input.allowCodexFolderTrust ? {
      codexTrustFolder: (name: string, cwd: string, created?: Parameters<typeof proveCodexFolder>[0]['created']) =>
        proveCodexFolder({ dir, root: input.root, home: input.home, team: input.team, session, name, cwd,
          ...(created === undefined ? {} : { created }) }),
    } : {}),
    ...(launch.codexEndpoint === undefined
      ? {}
      : {
          managedCodexEndpoint: (endpoint: { dir: string; session: string; seat: string; cwd?: string; config?: string[]; pane?: string; tempDir?: string; threadIsolation?: { threadsFile: string } }) => launch.codexEndpoint!.managed(endpoint),
          stopManagedCodexEndpoint: (endpoint: { dir: string; session: string; seat: string; expectedUrl?: string }) => launch.codexEndpoint!.stop(endpoint),
          ...(launch.codexEndpoint!.preflight === undefined ? {} : { codexEndpointProblem: (endpoint: { dir: string; session: string; seat: string }) => launch.codexEndpoint!.preflight!(endpoint) }),
        }),
    ...(launch.registerInbox
      ? { registerInbox: (cli: string, seat: string, cwd: string, session: string, teamFile?: string) => launch.registerInbox!(cli, seat, cwd, session, teamFile) }
      : {}),
    ...(launch.reportDisplayAgent
      ? {
          reportDisplayAgent: (s: string, pane: string, text: string) =>
            launch.reportDisplayAgent!(
              s,
              pane,
              text,
              sidebarPolicy({ home: input.home, root: input.root, team: input.team, now: input.now() }).ttlMs,
            ),
        }
      : {}),
    typeLine: () => false,
    deliverRules: async (s, pane, cli, file, seconds) => {
      const devProject = input.standing.kind !== 'verified' || input.caller === 'owner' ? input.team.project : undefined;
      const written = writeRulesFile(input.standing, file.seat, input.root, input.home, file.text, rulesFileHash(file.text), undefined, devProject);
      if (!written.ok) return fileRefusalOf(written);
      if (!typeablePath(file.path)) {
        return { stop: 'path', typed: false, sent: false, kind: 'unknown' as const, row: null };
      }
      // A launch that carries the rules line asks for the file only (src/launch/execute.ts).
      if (file.writeOnly === true) return true;
      const stopped: { why: Refusal | null } = { why: null };
      const delivered = await deliverRules(cli, file.line, seconds, {
        screen: () => launch.paneText(s, pane) ?? undefined,
        status: () => launch.agentStatus?.(s, pane) ?? null,
        type: (value) => launch.typeText?.(s, pane, value) ?? false,
        enter: () => launch.pressEnter?.(s, pane) ?? false,
        file: () => rulesFileHolds(file.path, rulesFileHash(file.text)),
        foreground: () => launch.foreground(s, pane),
        report: (why) => {
          stopped.why = why;
        },
        leadPane: (input.team.orchestrator !== '' && file.seat === input.team.orchestrator)
          || (input.team.operator !== '' && file.seat === input.team.operator),
        now: () => input.now().getTime(),
        sleep: launch.sleep,
      });
      return delivered === false && stopped.why !== null ? stopped.why : delivered;
    },
    renameAgent: launch.renameAgent,
    ...(launch.renameAgentResult === undefined ? {} : { renameAgentResult: launch.renameAgentResult }),
    ...(launch.clearAgentName === undefined ? {} : { clearAgentName: launch.clearAgentName }),
    ...(launch.reportAgent === undefined ? {} : { reportAgent: launch.reportAgent }),
    // The session's seat records, read fresh: the naming step declares a pane an agent only when
    // no other seat's record names it (`declarablePane`, src/launch/execute.ts).
    seatStates: () => readState(dir).sessions[session]?.seats ?? null,
    ...(launch.codexThreadWait === undefined ? {} : {
      codexThreadFree: codexThreadFreeFor({ home: input.home, dir, wait: launch.codexThreadWait }),
    }),
    closeWorkspace: launch.closeWorkspace,
    stopSession: () => false,
    dialog: { mode: 'keep' },
    recordWaiting(name, waiting, pane, workspace, proven) {
      // The terminal host is read before the state lock: its 10 s timeout must not hold team.lock
      // while another command waits to write.
      const identity = proven ?? launchedIdentity(launch.processInfo?.(session, pane, true) ?? null);
      let replaced: string | undefined;
      updateState(dir, (file) => {
        const current = (file.sessions[session] ??= emptySession());
        if (!input.bindings.canWrite(name, current.seats[name])) return;
        const prior = current.seats[name] ?? { stage: 'launched' as const };
        const retained = current.retained_seats?.[name];
        if (current.retained_seats?.[name]) delete current.retained_seats[name];
        const id = prior.id ?? retained?.id ?? mintSeatId();
        const next: SeatState = {
          ...prior,
          id,
          waiting,
          pane,
          ...(workspace ? { workspace } : {}),
          ...(identity ? { launched: identity } : {}),
        };
        const binding = input.bindings.record(current, name, next, false, true);
        if (!binding.ok) return;
        replaced = binding.priorPane;
        current.seats[name] = next;
        if (binding.publishedPane !== undefined) current.launched_file = input.teamFile;
      });
      if (replaced !== undefined) forgetLaunchedPane(input.home, replaced, session);
      input.bindings.publish(name);
    },
    kill: () => false,
    agentPanes: launch.agentPanes,
    agentList: launch.agents,
    ...(input.workspaces === undefined ? {} : { workspaces: input.workspaces }),
    workspacePanes: launch.workspacePanes ? (s, workspace) => launch.workspacePanes!(s, workspace) : undefined,
    ...(launch.paneCwd === undefined ? {} : { paneCwd: launch.paneCwd }),
    classify: (_name, pane, cli) => launchKind(readScreen(cli, launch.paneText(session, pane) ?? undefined).kind),
    // The one dialog a launch answers itself (src/launch/channel-dialog.ts).
    ...(input.leaveChannelDialog === true ? { channelDialog: 'leave' as const } : {}),
    channelDialogKey: (_name, pane) => launch.pressEnter?.(session, pane) ?? false,
    ...(launch.pressEnter === undefined ? {} : { pressEnter: launch.pressEnter }),
    paneText: (_name, pane) => launch.paneText(session, pane),
    foreground: (_name, pane) => launch.foreground(session, pane),
    shellBack: (_name, pane) => launch.shellBack?.(session, pane) ?? null,
    ...(launch.agentStatus === undefined ? {} : { agentStatus: (_name, pane) => launch.agentStatus!(session, pane) }),
    processInfo: (_name, pane, fresh) => launch.processInfo?.(session, pane, fresh) ?? null,
    // Keep the launch's process readers together. Without them the executor reads the process table.
    ...(launch.processStartOf ? { processStartOf: launch.processStartOf } : {}),
    ...(launch.readProcess ? { readProcess: launch.readProcess } : {}),
    sleep: launch.sleep,
    now: () => input.now().getTime(),
    allow(name) {
      if (name !== seat.name) return null;
      return ceilingProblem(input.ceilings, running, seat);
    },
    record(name, patch, keepProvenLaunch) {
      let replaced: string | undefined;
      let placed: string | undefined;
      let registerPane: string | undefined;
      // The terminal host is read before the state lock: its 10 s timeout must not hold team.lock
      // while another command waits to write. It is read only when the brief's diagnostics can
      // use it; whether they are written is still decided under the lock, below.
      const identity = name === seat.name && patch.pane !== undefined && input.brief !== undefined
        ? launchedIdentity(launch.processInfo?.(session, patch.pane, true) ?? null)
        : null;
      updateState(dir, (file) => {
        const current = (file.sessions[session] ??= emptySession());
        if (!input.bindings.canWrite(name, current.seats[name])) return;
        const prior = current.seats[name] ?? { stage: patch.stage };
        const retained = current.retained_seats?.[name];
        if (current.retained_seats?.[name]) delete current.retained_seats[name];
        const id = prior.id ?? retained?.id ?? mintSeatId();
        const isTarget = name === seat.name;
        const cli = (isTarget ? seat.cli : undefined) ?? prior.cli;
        const model = (isTarget ? seat.model : undefined) ?? prior.model;
        const version = (isTarget ? seat.version : undefined) ?? prior.version;
        const effort = (isTarget ? seat.effort : undefined) ?? prior.effort;
        // The line this run launched the target with, pins included when its profile has them;
        // any other seat keeps the line its own record holds.
        const launch_line = patch.launch_line ?? (isTarget ? seat.launch : undefined) ?? prior.launch_line;
        const last_active = patch.stage === 'ready'
          ? input.now().toISOString()
          : (prior.last_active ?? retained?.last_active);
        // A workspace this write made records its own folder; otherwise the folder the seat already
        // ran in stands — the record's, or the one kept beside its id when the close dropped the
        // record and the line runs again in the same pane — never today's declaration.
        const carried = current.retained_start_cwd?.[name];
        const start_cwd = keptStartFolder(
          input.root,
          patch.createdWorkspace ? (patch.start_cwd ?? input.startCwd) : patch.start_cwd,
          prior.start_cwd !== undefined ? prior.start_cwd : carried,
        );
        // The seat's record holds its folder again from here on.
        if (start_cwd !== undefined) retireCarriedStartFolder(current, name);
        const { waiting: written, effort: patchedEffort, ...rest } = patch;
        const seatState: SeatState = {
          ...prior,
          ...rest,
          id,
          ...(cli ? { cli } : {}),
          ...(model ? { model } : {}),
          ...(version ? { version } : {}),
          ...(effort ? { effort } : {}),
          ...(launch_line ? { launch_line } : {}),
          ...(last_active ? { last_active } : {}),
          // Any value present is kept, a malformed one too: only fresh evidence replaces it.
          ...(start_cwd !== undefined ? { start_cwd } : {}),
        };
        if (written === null) delete seatState.waiting;
        else if (written) seatState.waiting = written;
        if (patchedEffort === null) delete seatState.effort;
        else if (patchedEffort !== undefined) seatState.effort = patchedEffort;
        if (patch.pane !== undefined && prior.pane !== undefined && patch.pane !== prior.pane) {
          if (rest.launched === undefined) delete seatState.launched;
          if (rest.pane_shell === undefined) delete seatState.pane_shell;
          if (rest.pane_shell_start === undefined) delete seatState.pane_shell_start;
        }
        const binding = input.bindings.record(current, name, seatState,
          patch.createdWorkspace === true || (name === seat.name && prior.pane !== undefined && prior.pane === input.deadShell), keepProvenLaunch === true);
        if (!binding.ok) return;
        replaced = binding.priorPane;
        registerPane = binding.publishedPane ?? (binding.provisional === true ? undefined : patch.pane);
        current.seats[name] = seatState;
        // The brief's pane diagnostics, written under this same state lock and only while the
        // state still holds the claim this launch was delivered at: id, incarnation, epoch,
        // digest and stage, compared whole. A claim a recovery or a replacement delivery wrote
        // in between is the claim that stands, and nothing here overwrites it. The pane's
        // process identity was read before the lock, above.
        const expected = input.brief;
        if (isTarget && patch.pane !== undefined && expected !== undefined) {
          const claim = current.briefs?.[name];
          if (
            claim !== undefined
            && claim.id === expected.id
            && claim.incarnation === expected.incarnation
            && claim.epoch === expected.epoch
            && claim.sha256 === expected.sha256
            && claim.stage === expected.stage
          ) {
            const diagnosed = { ...claim, seat_handle: id, pane: patch.pane };
            if (identity === null) delete diagnosed.pane_root_pid;
            else diagnosed.pane_root_pid = identity.shell;
            current.briefs![name] = diagnosed;
          }
        }
        placed = binding.publishedPane ?? patch.pane;
        if (placed !== undefined && binding.provisional !== true) current.launched_file = input.teamFile;
      });
      if (replaced !== undefined) forgetLaunchedPane(input.home, replaced, session);
      if (placed !== undefined) noteLaunchedPane(input.home, input.teamFile, placed, session);
      input.bindings.publish(name);
      // The registry follows the ready binding, not a provisional replacement.
      if (registerPane !== undefined && name === seat.name) {
        // The state this run just wrote is the registry's reading too: the same seat id and
        // the same agent session, never a second derivation of either.
        const kept = readState(dir).sessions[session]?.seats[name];
        const made = registerLaunch(
          {
            home: input.home, team: input.team, root: input.root, by: input.caller, session, devMode: input.devMode, owner: input.owner,
            // This run launched the seat standing on the state id it just wrote: a record left
            // holding another incarnation's handle is bound to the live seat here.
            rebindSeatHandle: true,
          },
          seat,
          registerPane,
          kept?.id,
          kept?.agent_session,
        );
        if ('note' in made) logLine(dir, input.command, input.caller, made.note, input.now());
      }
    },
    // The new session's start, with the id TeamCLI set where the CLI takes one. The old record
    // ended as `restart` before the close; this one names it `previous`.
    sessionStarted(name, started) {
      if (name !== seat.name) return;
      // A resumed launch names no `--session-id` of its own: the id it carries is the recorded
      // conversation's, and the start record is that conversation's session.
      const sessionId = started.cli_session ?? input.resume;
      const startedAt = input.now();
      input.bindings.onPublish(name, () => {
        const began = beginSession({
          home: input.home,
          root: input.root,
          team: input.team,
          session,
          seat,
          pane: started.pane,
          ...(started.auth_kind === undefined ? {} : { auth_kind: started.auth_kind }),
          ...(started.workspace === undefined ? {} : { workspace: started.workspace }),
          ...(sessionId === undefined ? {} : { cli_session: sessionId }),
          ...(started.containment === undefined ? {} : { containment: started.containment }),
          ...(input.handover === undefined ? {} : { handover: input.handover }),
          now: startedAt,
        });
        if ('note' in began) logLine(dir, input.command, input.caller, began.note, input.now());
      });
    },
    running(name) {
      if (!running.some((item) => item.name === name)) {
        running.push({ name, vendor: seat.vendor, temporary: false });
      }
    },
    drop(name) {
      if (input.bindings.drop(name)) return;
      dropSeatRecord(dir, session, name, input.home);
      if (name === seat.name) {
        const ended = registerEnd({ home: input.home, team: input.team, root: input.root, by: input.caller, session }, name, 'stopped', input.endReason);
        if (ended) logLine(dir, input.command, input.caller, ended.note, input.now());
      }
    },
    say: (line) => input.io.stderr(plainText(line)),
    progress: (name, state) => records.progress(name, state),
    final: (name, record) => records.final(name, record),
    detail: (line) => records.detail(line),
    cliVersion(cli) {
      const prof = profileFor(cli);
      return prof ? input.doctor.version(prof.binary) : null;
    },
    ...(input.launch.conversationExists === undefined ? {} : { conversationExists: input.launch.conversationExists }),
    log: (who, what) => logLine(dir, input.command, input.caller, `${who}: ${what}`, input.now()),
  };
}

/** Takes a seat whose pane is closed off the session's record: its id and last activity stay
 *  beside the record for the next launch, and so does the folder it ran in. */
export function dropSeatRecord(dir: string, session: string, name: string, home: string): void {
  let pane: string | undefined;
  updateState(dir, (file) => {
    const current = file.sessions[session];
    if (!current) return;
    const prior = current.seats[name];
    pane = prior?.pane;
    if (prior?.id && !prior.temporary) {
      (current.retained_seats ??= {})[name] = {
        id: prior.id,
        ...(prior.last_active ? { last_active: prior.last_active } : {}),
      };
    }
    if (prior !== undefined && prior.start_cwd !== undefined) (current.retained_start_cwd ??= {})[name] = prior.start_cwd;
    delete current.seats[name];
  });
  if (pane) forgetLaunchedPane(home, pane, session);
}

/** Where a restart keeps the text it moves out of an unsent box: under the state folder, away
 *  from the drop scans, one file per seat and session. */
export function restartDraftPath(dir: string, session: string, name: string): string {
  return join(dir, 'restart-drafts', session, `${name}.draft`);
}

/** The clause a refusal carries while a copy exists: the text is safe there, never lost with
 *  the pane. */
function keptAt(copy: string | undefined): string {
  return copy === undefined ? '' : `; its unsent text is copied at ${copy}`;
}

/** Writes the copy before the pane is closed: 0600 in a 0700 folder, the same write a drop
 *  file makes. An identical copy is reused; one holding different text is an earlier restart's
 *  and is never overwritten — the box is left as it is and the old copy keeps its words. */
function keepRestartDraft(
  dir: string,
  session: string,
  name: string,
  text: string,
): { path: string } | { why: string } {
  const path = restartDraftPath(dir, session, name);
  try {
    if (readFileSync(path, 'utf8') === text) return { path };
    return { why: `a different copy already sits at ${path}` };
  } catch {
    // Absent, or unreadable: the write below is the one that says which.
  }
  try {
    const store = dirname(path);
    mkdirSync(store, { recursive: true });
    chmodSync(join(dir, 'restart-drafts'), 0o700);
    chmodSync(store, 0o700);
    dropMessage(store, `${name}.draft`, text);
    return { path };
  } catch (error) {
    return { why: `its text could not be copied (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** Removes the copy once the text is verified back in the new box. One that will not unlink is
 *  left: the safe side is a copy too many, never one too few. */
function removeRestartDraft(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Left in place; nothing reads it as a drop.
  }
}

/** Pastes the captured text into the relaunched seat's own box and reads it back as its rows —
 *  the same bracketed paste and verification a delivery's restore makes. The paste only goes
 *  to a pane herdr reports idle or done: anything else keeps the text in its copy. */
async function restoreRestartDraft(
  launch: Launch,
  session: string,
  pane: string,
  cli: string,
  text: string,
): Promise<{ ok: boolean; note?: string }> {
  const status = launch.agentStatus?.(session, pane) ?? null;
  if (status !== 'idle' && status !== 'done') {
    return { ok: false, note: status === null ? 'the pane status could not be read' : `the pane reads ${status}` };
  }
  const host: DeliverHost = {
    typeText: (id, value) => launch.typeText?.(session, id, value) ?? false,
    pressEnter: (id) => launch.pressEnter?.(session, id) ?? false,
    status: (id) => launch.agentStatus?.(session, id) ?? null,
    wait: launch.sleep,
    readAnsi: (id) => launch.paneText(session, id),
  };
  return pasteDraftBack(host, pane, cli, text);
}

function where(problem: Problem): string {
  return problem.line ? `line ${problem.line}: ` : '';
}

function usage(out: Io, json: boolean, message: string): number {
  refuse(out, json, 'restart', { id: 'restart.usage', message, repair: null, usage: USAGE });
  // exit: restart.usage
  return 2;
}

function configuration(out: Io, json: boolean, message: string): number {
  refuse(out, json, 'restart', { id: 'restart.configuration', message, repair: null });
  // exit: restart.configuration
  return 2;
}

function clientRefused(out: Io, json: boolean, message: string): number {
  refuse(out, json, 'restart', { id: 'restart.client-refused', message: plainText(message), repair: null });
  // exit: restart.client-refused
  return 1;
}

function detachedExit(out: Io, json: boolean, message: string): number {
  refuse(out, json, 'restart', { id: 'restart.detached', message, repair: null });
  // exit: restart.detached
  return 1;
}

/** The one command that unblocks a `restart` this caller cannot run: a `leads` seat's own, from
 *  its pane, or the owner's, in this folder from a terminal outside herdr. The caller's words are
 *  kept, the dry run's and the document's own flags dropped, so the printed line is a command
 *  that runs. */
function unblockingRestartRun(argv: string[]): string {
  const words = ['team', 'restart', ...withoutOutputFlags(argv).map(shellQuote)];
  return `a \`leads\` seat runs \`${words.join(' ')}\` from its own pane (the owner runs it from this folder, at a terminal outside herdr)`;
}

/** The caller's words without this run's own output flags: the repair names a command that
 *  runs on a terminal, so neither the dry run nor the document belongs in it. */
function withoutOutputFlags(argv: string[]): string[] {
  return argv.filter((word) => word !== '--dry-run' && word !== '--json' && !word.startsWith('--json='));
}

/** The gate's refusal: the sentence on stderr, or, with `dryAnswer`, the dry run's own words on
 *  stdout — the same outcome either way, so both leave through this one exit site. Under
 *  `--json` it is the `team.error` document, with the gate's rule on it. */
function callerRefused(
  out: Io,
  json: boolean,
  message: string,
  dryAnswer?: string,
  rule?: string,
  repair?: string,
): number {
  if (json) {
    refuse(out, true, 'restart', {
      id: 'restart.caller',
      message,
      repair: repair ?? null,
      ...(rule !== undefined ? { rule } : {}),
    });
  } else if (dryAnswer === undefined) out.stderr(`team restart: ${plainText(message)}\n`);
  else out.stdout(dryAnswer);
  // exit: restart.caller
  return 1;
}

/**
 * The entity's main orchestrator, when this run is it: the lead seat of the team whose project
 * is the entity itself — the head team send admission reads in `onMainCoordinator` — placed in
 * that team's own session on the pane its state records. The entity main orchestrator stands as,
 * and reaches as, each team lead, limited to the entity: the target's registry record must name
 * that entity, and the proof comes from the caller's own team's record, live file and state. A
 * name alone is never this proof, and the target team is never the head team this reach comes
 * from: its own orchestrator is judged by this team's map, exactly as before.
 */
export function entityMainOrchestrator(
  io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>,
  options: { home: string; root: string; entity: string | null },
): Caller | null {
  if (options.entity === null) return null;
  let records: ReturnType<typeof readTeams>;
  try {
    records = readTeams(options.home);
  } catch {
    // A registry that cannot be read admits nobody, never the registry's absence.
    return null;
  }
  const targetId = teamIdOf(options.root);
  const target = records[targetId];
  if (target === undefined || target.entity === null || target.entity !== options.entity) return null;
  for (const [id, record] of Object.entries(records)) {
    if (id === targetId) continue;
    if (record.entity !== options.entity || record.project !== options.entity) continue;
    const placed = callerOf(io, record.session);
    if (placed.kind !== 'seat' || placed.session !== record.session) continue;
    let loaded: ReturnType<typeof readTeamConfig>;
    try {
      loaded = readTeamConfig(record.root, { home: options.home });
    } catch {
      continue;
    }
    if (!loaded.ok) continue;
    if (loaded.team.entity !== options.entity || placed.name !== loaded.team.orchestrator) continue;
    const at = standingOf(dirname(loaded.path), record.session, placed);
    if (callerVerdict(placed, placed.name, at).kind !== 'ok') continue;
    return placed;
  }
  return null;
}

function selfRefused(out: Io, json: boolean, callerName: string): number {
  refuse(out, json, 'restart', {
    id: 'restart.self',
    message: `the ${callerName} cannot restart its own recorded pane; another \`leads\` seat (or the owner) restarts it`,
    repair: `team restart ${callerName} --self`,
  });
  // exit: restart.self
  return 1;
}

/**
 * `team restart <own-seat> --self`: the seat's restart of itself. A restart run here would close
 * the pane running it, so this records one signed request (`../launch/self-restart.ts`) and
 * returns; the daemon runs the ordinary restart with the seat's recorded conversation once the
 * seat is idle at an empty prompt. Only the seat itself, proven on its recorded pane in this
 * session, queues it: no seat queues another's, and this is no new reach for a lead.
 */
function queueSelfRestart(out: Io, json: boolean, input: {
  home: string; dir: string; team: TeamFile; name: string; session: string; caller: Caller; shown: Caller; now: Date;
}): number {
  const { name, session, caller } = input;
  const lifecyclePolicy = entityLifecyclePolicyOf(input.home, dirname(input.dir), input.now, input.team);
  if (lifecyclePolicy.seatSelfRestart !== 'on') {
    refuse(out, json, 'restart', {
      id: 'restart.self-policy',
      message: `entity policy seat-self-restart is off; ${plainLine(name)} cannot restart its own pane`,
      repair: null,
    });
    // exit: restart.self-policy
    return 1;
  }
  const own = caller.kind === 'seat' && callerVerdict(caller, name, standingOf(input.dir, session, caller)).kind === 'ok';
  if (!own) {
    refuse(out, json, 'restart', {
      id: 'restart.self-caller',
      message: `--self restarts only the seat this call runs as, from its own recorded pane; this call is ${plainLine(describeCaller(input.shown))}, not ${plainLine(name)}`,
      repair: null,
    });
    // exit: restart.self-caller
    return 1;
  }
  const declared = input.team.seats.find((seat) => seat.name === name);
  if (declared === undefined) return unknownRefused(out, json, name);
  const held = readState(input.dir).sessions[session]?.seats[name];
  if (declared.human === true || held?.pane === undefined || held.launched === undefined || !held.agent_session) {
    refuse(out, json, 'restart', {
      id: 'restart.self-unrecorded',
      message: declared.human === true
        ? `${name} is a human's pane: nothing is typed into it or launched over it`
        : `${name} records no launch and conversation on its pane, so there is nothing to resume; the owner or a \`leads\` seat restarts it`,
      repair: null,
    });
    // exit: restart.self-unrecorded
    return 1;
  }
  // A self-restart resumes or does not run: a line that cannot carry the conversation is refused
  // now. A seat on a launcher never runs its `launch:` text (the launcher's resolved line is the
  // one it runs, and the plan carries the conversation onto it), so that text is not judged
  // here; the daemon's run checks the final resolved line before the stop for every seat.
  const carried = selfLineFromResolver(true, declared) ? null : resumeCarry(declared.cli, declared.launch, held.agent_session);
  if (carried !== null && carried.kind === 'refuse') {
    refuse(out, json, 'restart', {
      id: 'restart.continuity',
      message: `${name}: its launch line cannot resume its conversation ${held.agent_session} (${carried.why}); a self-restart never starts a fresh one, so nothing was queued`,
      repair: null,
    });
    return 1;
  }
  writeSelfRestartRequest({
    home: input.home, dir: input.dir, session, seat: name, conversation: held.agent_session,
    pane: held.pane, launched: held.launched, now: input.now,
    ...(isLeadSeat(input.team, name) && held.channel_launch === false && claudeChannelSeat(declared) ? { channelRestore: true } : {}),
  });
  logLine(input.dir, 'restart', describeCaller(caller), `self-restart queued for ${name} with its conversation ${held.agent_session}`, input.now);
  out.stdout(`${name}: restart queued; the daemon relaunches it with its conversation ${held.agent_session} once its turn ends and its input line is empty\n`);
  // exit: restart.self-queued
  return 0;
}

function temporaryRefused(out: Io, json: boolean, name: string, like: string): number {
  refuse(out, json, 'restart', {
    id: 'restart.temporary',
    message: `${name} is a temporary copy; use team remove ${name} then team add --temporary --like ${like}`,
    repair: `team remove ${name} then team add --temporary --like ${like}`,
  });
  // exit: restart.temporary
  return 1;
}

function unknownRefused(out: Io, json: boolean, name: string): number {
  refuse(out, json, 'restart', {
    id: 'restart.unknown',
    message: `${name} is not a signed declared seat`,
    repair: 'team seats lists the seats the file declares',
  });
  // exit: restart.unknown
  return 1;
}

function leadRefused(out: Io, json: boolean, callerText: string): number {
  refuse(out, json, 'restart', {
    id: 'restart.lead',
    message: `a seat caller does not abandon the orchestrator's seat; this call is ${callerText}`,
    repair: null,
  });
  // exit: restart.lead
  return 1;
}

function signedOffRefused(out: Io, json: boolean, name: string): number {
  refuse(out, json, 'restart', {
    id: 'restart.signed-off',
    message: `${plainLine(name)} is signed off; a \`leads\` seat of its own team clears it with \`team restart ${plainLine(name)}\``,
    repair: `team restart ${name}`,
  });
  // exit: restart.signed-off
  return 1;
}

/**
 * One team-text write a revival makes: the seat's entry edited on the record as the source holds
 * it now, and the whole text validated before it replaces what was read. A text the schema
 * refuses is left as it was, and a seat the record no longer declares is said, never re-added.
 *
 * The seat's existence is the parsed record's answer, not the line writer's: a seat written as a
 * flow mapping or in a list at the `seats:` header's own column is declared, and the record editor
 * rewrites its mark where the line writer could not see it. A record that no longer validates
 * keeps the line writer's edit, so the write below refuses it with the problems it always did.
 */
function rewriteSeatEntry(
  path: string,
  name: string,
  home: string,
  stopped: boolean,
  audit: RecordWriteAudit,
  now: () => Date,
): { ok: true } | { ok: false; why: string } {
  const where = { home, command: 'restart', audit, now };
  let text: string;
  try {
    text = readTeamText(path, where);
  } catch (error) {
    return { ok: false, why: `${teamPlace(path, where, 'the file')} cannot be read (${error instanceof Error ? error.message : String(error)})` };
  }
  const place = teamPlace(path, where, 'the file');
  const parsed = validateTeamFile(text, { home });
  const declared = parsed.ok ? parsed.team.seats.some((seat) => seat.name === name) : hasSeat(text, name);
  if (!declared) return { ok: false, why: `${name} is no longer in ${place}` };
  let next: string;
  if (parsed.ok) {
    const edited = setSeatStopped(text, name, stopped);
    if (!edited.ok) {
      const what = stopped ? 'put the stopped mark back on' : 'clear the stopped mark on';
      return { ok: false, why: `couldn't ${what} ${name} in ${place}: ${edited.why}` };
    }
    next = edited.text;
  } else {
    next = stopped ? markStopped(text, name) : clearStopped(text, name);
  }
  const written = writeTeamText(path, next, where);
  if (!written.ok) {
    const problem = written.errors[0];
    return {
      ok: false,
      why: problem === undefined ? 'the rewritten file is invalid' : `${problem.line === undefined ? '' : `line ${problem.line}: `}${problem.message}`,
    };
  }
  return { ok: true };
}

function herdrRefused(out: Io, json: boolean): number {
  refuse(out, json, 'restart', { id: 'restart.herdr', message: "herdr doesn't answer", repair: null });
  // exit: restart.herdr
  return 1;
}

function noSessionRefused(out: Io, json: boolean, session: string): number {
  refuse(out, json, 'restart', {
    id: 'restart.no-session',
    message: `session "${session}" is not running; run team up first`,
    repair: 'team up',
  });
  // exit: restart.no-session
  return 1;
}

function replacedRefused(out: Io, json: boolean, name: string, takeable = false): number {
  refuse(out, json, 'restart', {
    id: 'restart.replaced',
    message: `${name} has a process in its old pane that is not the signed seat; left as it is`,
    // herdr names the seat on that pane: the caller's own `--abandon` replaces it, without a key.
    // Otherwise the pane may be the seat the host restored after a machine restart, its name and
    // pids gone: the rebind proves it (recorded conversation, pre-boot launch, declared CLI) or
    // refuses, and a re-tied seat restarts normally.
    repair: takeable ? `team restart ${name} --abandon` : `team up --rebind ${name}`,
  });
  // exit: restart.replaced
  return 1;
}

function abandonWorkingRefused(out: Io, json: boolean, name: string): number {
  refuse(out, json, 'restart', {
    id: 'restart.abandon-working',
    message: `${name} is working; a seat's --abandon leaves it (the owner's --abandon closes it)`,
    repair: null,
  });
  // exit: restart.abandon-working
  return 1;
}

/** A self-restart's rule for an observation before the stop: the request's own pane, free at a
 *  recognised empty prompt — no draft, dialog, unread screen, exit text or taken pane. Null
 *  when the stop may go on; the deferral (nothing stopped) otherwise. */
/**
 * The one rule every self-restart check uses for which line it judges: a seat on a launcher
 * runs the launcher's resolved line, never its `launch:` text or a recorded recipe (a first
 * launch can record the legacy text), so those are never judged for a self-restart; the plan
 * carries the conversation onto the resolved line and the check before the stop verifies it.
 * A seat with no launcher runs its own line, and that line is judged as before.
 */
function selfLineFromResolver(self: SelfRequest | true | undefined, seat: Pick<Seat, 'launcher'>): boolean {
  return self !== undefined && seat.launcher !== undefined && seat.launcher !== '';
}

/** Whether the planned launch of `name` names `conversation` as its resume target; the
 *  continuity refusal otherwise. */
function selfResumeProblem(name: string, cli: string, plan: readonly Step[], conversation: string): { kind: 'continuity'; message: string } | null {
  const launch = plan.find((step) => step.do?.do === 'launch' && step.do.seat === name);
  const command = launch?.do?.do === 'launch' ? launch.do.command : undefined;
  if (command !== undefined && namedResumeTarget(cli, command) === conversation) return null;
  return { kind: 'continuity', message: `${name}: its launch line would not resume its conversation ${conversation}; its self-restart does not run, nothing was stopped` };
}

/** The pre-stop deferral of a self-restart: nothing was stopped, and the request stays queued. */
function deferredOf(why: string, request?: SelfRequest): { kind: 'deferred'; message: string } {
  const action = request?.restoreChannel ? 'channel restore' : 'self-restart';
  return { kind: 'deferred', message: `${why}; its ${action} waits, nothing was stopped` };
}

function selfStrictProblem(name: string, request: SelfRequest, seen: InspectedSeat): { kind: 'deferred'; message: string } | null {
  if (seen.kind === 'ok' && seen.agent?.pane === request.pane && seen.where === 'free' && seen.draftScreen === undefined
    && seen.settingsDialog !== true && seen.blockingDialog === undefined && seen.permissionPrompt !== true && seen.resumePicker !== true && seen.deadConnection !== true && seen.liteUnknownIdle !== true && !seen.exitInBox && !seen.atExitQuestion && seen.taken !== true
    && (!request.restoreChannel || (seen.agent.session === request.conversation && !seen.brokenScreen
      && (seen.agent.status === 'idle' || seen.agent.status === 'done')))) return null;
  const context = request.restoreChannel ? ' in its recorded conversation' : '';
  return deferredOf(`${name} is not idle at an empty prompt${context}`, request);
}

function restorableChannelTarget(team: TeamFile, seat: Seat, records: Readonly<Record<string, SeatState>>, request: SelfRequest): boolean {
  const held = records[seat.name];
  if (!claudeChannelSeat(seat) || seat.parked || held?.stage !== 'ready' || held.channel_launch !== false) return false;
  if (request.ownRestore === true) return isLeadSeat(team, seat.name);
  if (request.ownerRestore !== undefined) return isMainOrchestrator(team, seat.name);
  if (!isMainOrchestrator(team, team.orchestrator)) return true;
  const ownerPane = records[team.orchestrator]?.pane;
  return seat.name !== team.orchestrator && (ownerPane === undefined || ownerPane !== held.pane);
}

function restoreChannelDeclaration(root: string, home: string, session: string, file?: string): TeamFile | null {
  try {
    const current = readTeamConfig(root, { home, ...(file === undefined ? {} : { file }) });
    return current.ok && current.team.session === session ? current.team : null;
  } catch {
    return null;
  }
}

function busyRefused(out: Io, json: boolean, message: string): number {
  refuse(out, json, 'restart', { id: 'restart.busy', message, repair: null });
  // exit: restart.busy
  return 1;
}

function notReadyRefused(out: Io, json: boolean, message: string): number {
  refuse(out, json, 'restart', { id: 'restart.not-ready', message, repair: null });
  // exit: restart.not-ready
  return 1;
}

function runLockRefused(out: Io, json: boolean, held: number, session: string, dir: string, startedAt: number | null = null): number {
  refuse(out, json, 'restart', { id: 'restart.run-lock', message: runLockText(held, session, dir, startedAt), repair: null });
  // exit: restart.run-lock
  return 1;
}

function dryRunExit(
  out: Io,
  json: boolean,
  text: string,
  spec: { project: string; session: string; seat: string; plan: readonly PlanStep[]; notes: readonly string[] },
): number {
  if (json) {
    writeJson(out, 'team.restart', {
      format: 1 as const,
      dry_run: true,
      status: 'dry-run',
      action_summary: 'dry run: nothing was run',
      project: spec.project,
      session: spec.session,
      seat: spec.seat,
      plan: spec.plan,
      ...(spec.notes.length > 0 ? { notes: spec.notes } : {}),
    });
  } else {
    out.stdout(text);
  }
  // exit: restart.dry-run
  return 0;
}

function restartEffortNote(seat: Seat, screen: string | undefined): string | undefined {
  if (seat.cli !== 'codex' || seat.effort === undefined) return undefined;
  const expected = plainLine(seat.effort);
  const shown = observedEffort(seat.cli, screen);
  if (shown === seat.effort) return `effort ${expected} verified`;
  const reason = shown === undefined ? 'running effort could not be read' : `running ${plainLine(shown)}`;
  return `effort ${expected} saved, not applied (${reason})`;
}

function readyExit(
  out: Io,
  json: boolean,
  dir: string,
  who: string,
  name: string,
  fromPane: string,
  toPane: string,
  now: Date,
  project: string,
  session: string,
  notes: readonly string[],
  pullOnly?: string,
  handoverAsked?: string,
  handover?: string,
  effortNote?: string,
  adopted = false,
): number {
  const action = adopted ? 'adopted the live Grok launch for' : 'restarted';
  logLine(dir, 'restart', who, `${action} ${name}; pane ${fromPane} -> ${toPane}`, now);
  const effortLine = effortNote === undefined ? undefined : `team restart: ${plainLine(name)}: ${effortNote}`;
  if (effortNote !== undefined) logLine(dir, 'restart', who, `${name}: ${effortNote}`, now);
  // The stale-checkpoint line is the design's own words for the case: the restart ran from the
  // previous checkpoint, and the lead is told it may be stale. The path is named so the lead can
  // see the ask the seat never answered.
  const stale = handoverAsked === undefined ? '' : `; the checkpoint may be stale: no handover at ${plainLine(handoverAsked)}`;
  const summary = `team restart: ${action} ${plainLine(name)}; pane ${plainLine(fromPane)} -> ${plainLine(toPane)}${pullOnly === undefined ? '' : `; pull-only: ${plainLine(pullOnly)}`}${stale}`;
  if (json) {
    writeJson(out, 'team.restart', {
      format: 1 as const,
      dry_run: false,
      status: 'ready',
      action_summary: summary,
      project,
      session,
      seat: name,
      pane: toPane,
      notes: effortLine === undefined ? notes : [...notes, effortLine],
      ...(pullOnly === undefined ? {} : { pull_only: pullOnly }),
      ...(handover === undefined ? {} : { handover }),
      ...(handoverAsked === undefined ? {} : { handover_asked: handoverAsked }),
    });
  } else {
    out.stdout(`${summary}\n`);
    if (effortLine !== undefined) out.stdout(`${effortLine}\n`);
  }
  // exit: restart.ready
  return 0;
}

/** Whether a recorded folder is the planned one on disk (links followed). Both are read against
 *  the team root as it is on disk — a legacy relative record too, never against the caller's
 *  working folder — and a folder missing on either side, a root that does not resolve, or no
 *  recorded folder at all, is not the same folder. */
function sameFolderOnDisk(root: string, recorded: string | undefined, planned: string): boolean {
  if (recorded === undefined) return false;
  try {
    const realRoot = realpathSync(root);
    const against = (path: string): string => (isAbsolute(path) ? path : resolve(realRoot, path));
    return realpathSync(against(recorded)) === realpathSync(against(planned));
  } catch {
    return false;
  }
}
