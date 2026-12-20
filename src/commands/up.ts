import {withoutResume} from '../profiles/profile.ts';
import { createHash } from 'node:crypto';
import { placedSeatGrantAdmits } from '../permissions/placed-seat-grant-runtime.ts';
import { existsSync, realpathSync } from 'node:fs';
import { anthropicClaudeSeat, claudeTokenSeats } from '../settings/claude-auth-policy.ts';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { budgetsInForceOf, ceilingsOf, notInForce, recordNamedSeatDigestsOf, watchInForceOf } from '../approve/approval.ts';
import { KEY_ISOLATION_LINE, activeClientUpGrant, withClientGrantLock, type ClientUpGrantRecord } from '../client/records.ts';
import { verifyClientUp } from '../client/up-grant.ts';
import { admitGeneral } from '../client/general-grant.ts';
import { ownerAuthorized, upFingerprint } from '../approve/owner-token.ts';
import { charterTargetOf, ownerSeatRuleAdmits, ownerSeatRuleCovers, ownerSeatStep } from '../client/owner-action-step.ts';
import { spawnInheritedBus } from '../bus/supervise.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import type { SecretStore } from '../secrets/store.ts';
import { readArgs, type Args } from '../args.ts';
import { callerLabel, callerOf, describeCaller, detachedRefusal, judgeCallerIn, mayLaunchSeats, standingOf, walkCaller, type Caller, type SeatStanding } from '../caller.ts';
import { daemonHealth, type DaemonHealth } from '../daemon/health.ts';
import { delegateGate, delegateNamedFor, logDelegated } from '../delegate.ts';
import { entityHasGeneralGrant } from './forget.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { isTalkyCarrierEnabled } from '../send/talky-route.ts';
import { devModeCallerGate, devModeExpiryLine, devModeExpiryNote, devModeMark, devModeOwnerLift, devModeOwnerLiftAtCwd, logDevMode, logDevModeState, machineLocalFast, resolveDevMode } from '../dev_mode.ts';
import { entityCoordinatorUpAdmits, projectGrandOrchestratorForTeam } from '../entity-coordinator.ts';
import { leadsAuthorityOf } from '../leads-authority.ts';
import { entityGrantAdmits, grantGate, logGranted } from '../grant.ts';
import { dialogsTrustInForce } from '../permissions/dialogs-trust.ts';
import { gateVerdict } from '../permissions/who.ts';
import { launchTeamFile, TEAM_FILE } from '../file/load.ts';
import { readTeamText, writeTeamText } from '../file/team-text.ts';
import { validateTeamFile } from '../file/validate.ts';
import { autoNamedText, claimNames, namesAutoOf, unnamedSeat, withNamingLock } from '../registry/names.ts';
import { leftoverNote, readTeamConfig } from '../file/team-config.ts';
import { bootstrapRecordProblem, freshTeamBootstrapLaunchOf, teamBootstrapLaunchOf } from '../config/team-bootstrap.ts';
import { importForUp } from '../file/team-import.ts';
import { derivedTrust, migrationText } from '../file/migrate.ts';
import { insideTrust, isLegacyTrust, isMigratedTrust } from '../file/paths.ts';
import { declaredModel } from '../file/model.ts';
import { isLeadSeat, relaunchRepair, unidentifiedRepair } from '../file/sections/lead.ts';
import { displayAgent, workspaceLabel } from '../file/sections/seats.ts';
import { observeLabel } from '../labels/observe.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { effectiveDeliveryClass, seatDeliveryClass, wakeableWhileIdle, type DeliveryClass } from '../launch/delivery-class.ts';
import {
  agentList,
  reportAgentPresent,
  reportRestoreHandoff,
  agentStatus,
  agentRename,
  agentRenameResult,
  clearAgentName,
  applySidebarLayout,
  focusAgent,
  hostConfigCheck,
  paneForeground,
  paneProcesses,
  evictHerdrAgentList,
  evictHerdrPaneProcessInfo,
  paneRead,
  paneRun,
  reloadConfig,
  reportDisplayAgent,
  SIDEBAR_TTL_CAP_MS,
  workspaceRename,
  paneShellBack,
  sessionDelete,
  sessionList,
  sessionStop,
  typeText,
  pressEnter,
  sendKey,
  sessionRunning,
  sessionState,
  startServer,
  workspaceClose,
  workspaceCreate,
  paneCwd,
  workspaceList,
  workspacePanes,
  type ConfigReload,
  type AgentRenameResult,
  type HerdrAgent,
  type HerdrWorkspace,
  type PaneProcesses,
  type SessionState,
  type SidebarApply,
} from '../herdr.ts';
import { sidebarConfigText, sidebarStepOf } from '../launch/sidebar-step.ts';
import { sidebarPolicy } from '../settings/sidebar-policy.ts';
import { sidebarRowsWord } from '../policy/types.ts';
import { recordSidebarReloads } from '../registry/sidebar-reloads.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { endpointCleanupHost } from '../launch/endpoint-cleanup.ts';
import { reportedLiveAgent } from '../launch/agent.ts';
import { leadBriefsHookFields } from '../file/briefs.ts';
import { dropClaudeRoutes, installCliHooks, plannedCliHooks, resetCliHookState, restorePresenceBinding, withoutOwnCliHookSettings } from '../launch/cli-hook.ts';
import { executePlan, launchKind, restoreSummaryOf, type Report, type RestoreSweepSummary } from '../launch/execute.ts';
import { launcherCoverRefusal } from '../launch/launcher-cover.ts';
import { isShippedLauncher, launcherFieldsOf } from '../launchers/shipped.ts';
import { loadTeamLaunchers, rawAgentSession } from '../launch/resolve-flag.ts';
import { channelLaunchEnabled } from '../mcp/channel.ts';
import { inboxLive } from '../mcp/inbox.ts';
import { channelLaunchFallback, channelLobbyFolder, claudeChannelSeat } from '../mcp/launch-config.ts';
import type { EndpointStopRead, ManagedEndpointRead } from '../launch/codex-endpoint.ts';
import { isSocketFile, codexEndpointPreflight, launchCodexEndpoint, processStartOf, recordedEndpointState, stopSeatCodexEndpoint } from '../launch/codex-endpoint.ts';
import { bindCodexSeatThread } from '../launch/codex-thread-binding.ts';
import { readLoadedCodexThreads, type CodexLoadedThreadsRead } from '../daemon/presence/codex-source.ts';
import { inspectRecordedCodexEndpoint, readRecordedCodexEndpoint } from '../daemon/presence/endpoint-record.ts';
import { currentBriefClaim, currentBriefEpochs, deliverBriefForAttribution, GENERAL_BRIEF_SHA256, walkBriefDeliveries } from '../launch/general-brief.ts';
import { cliExitedInRecordedShell, launchedIdentity, paneHoldsOnlyShell, paneHoldsShell, replacedSeat, seatProcessVerdict } from '../launch/identity.ts';
import { priorPresence, provisionalBindings } from '../launch/provisional.ts';
import { codexThreadFreeFor, shippedCodexThreadWait, type ThreadWait } from '../launch/codex-thread-release.ts';
import { CHANNEL_RESTORE_STEP_MS, CHANNEL_RESTORE_WINDOW_MS, liveConversationElsewhere, restoredBypassesLauncher, restorePaneBusy, restoreProof, restoreRelaunch, restoreWorktreeOf, unreadyRestoreProof, paneInOwnWorktree, type RestoreProof, type RestoreWorktree } from '../launch/restore-proof.ts';
import { signInStop } from '../launch/named-dialog.ts';
import {
  classifyUnrecordedRestoreAgents,
  featureDialogClose,
  formatUnrecordedUntouchedNote,
  restoredPaneByConversation,
  type AdoptedUnrecordedAgent,
  type UnrecordedAgentSummary,
} from '../launch/reboot.ts';
import { launchLineFinding, launchedCliBinary } from '../launch/line.ts';
import { launchRefusal, readEntityModelRule, type EntityModelRule } from '../launch/model-guard.ts';
import { charterGate } from '../charter/check.ts';
import { charterFolderPretrust, grantedFolderPretrust, lobbyPretrustLine, projectRootPretrust } from '../launch/pretrust.ts';
import { pretrustModeOf } from '../policy/first-minute.ts';
import { codexCommandHasFlag, formatPlan, launchWillRun, managedCodexLaunch, registryLaunches, upPlan, type Op, type UpSeat } from '../launch/plan.ts';
import { proveCodexFolder } from '../launch/codex-folder.ts';
import { seatDesktopControl } from '../launch/desktop-control.ts';
import { runPause, type PauseHost, type PauseInput } from '../launch/pause.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import { unreadIdle } from '../launch/unread.ts';
import { recordWhat, progressWriter, classificationOf } from '../launch/progress.ts';
import { coldSessionHold, moveColdTeamSession, oldTeamSession } from '../launch/team-session-name.ts';
import { acquireRunLock, runLockText } from '../launch/run-lock.ts';
import { acquireSeatLock } from '../launch/seat-lock.ts';
import { processSignals, terminalReader, type Terminal } from '../launch/terminal.ts';
import { inheritedRulesProblem, rulesOf, rulesOriginOf, type RulesOrigin, withRulesProblem } from '../launch/rules.ts';
import { withFirstTurn } from '../launch/first-turn.ts';
import { quietRulesDelivery, rulesFileHash, rulesFileHolds, seatDeliveryOf, typeablePath, writeRulesFile } from '../launch/rules-file.ts';
import { deliverRules, fileRefusalOf, type Refusal } from '../launch/deliver.ts';
import { type FsReader, type LobbySeen } from '../lobby/gate.ts';
import { verifyLaunchLobby as verifyLobby, recheckLaunchLobby as recheckLobby } from '../lobby/launch-gate.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { logLine } from '../log.ts';
import { hasJsonFlag, planStepsOf, refuse, writeJson, type PlanStep } from '../output/index.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { placedEntityMain, placedProjectGrandOrchestrator, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';
import { codexDaemonForSeat } from '../policy/codex-daemon.ts';
import { waitingChannelRestore } from '../launch/restore-relaunch.ts';
import { recordedPaneRead, type RecordedPane } from '../launch/restore-pane.ts';
import { conversationOnDisk, namedResumeTarget, resumeCarry, shellQuote, statusOnLine } from '../profiles/profile.ts';
import { profileFor, shippedStartupReads } from '../profiles/index.ts';
import { reachProjectionNote, writeReachProjection } from '../reach/projection.ts';
import { ensureSeatLine, ensureTeam, registerRun } from '../registry/sync.ts';
import { beginSession } from '../sessions/registry.ts';
import { findAgent, recordProvenAgentAddress, recordProvenSeatConversation } from '../registry/agents.ts';
import type { ProcessParent } from '../process-parent-adapter.ts';
import { sameGeneration } from '../launch/reboot-rebind.ts';
import { isMainOrchestrator } from '../send/main-pane-fallback.ts';
import { armManagedRestore, checkManagedConversation, lockManagedConversation, managedRestoreReading, type ManagedRestore } from '../launch/managed-restore.ts';
import { processStartOf as processStartOfPane } from '../watch/pane.ts';
import { linuxGrokProcesses, type GrokProcessReads } from '../launch/linux-grok.ts';
import { liveLaunchProcesses, liveSeatLaunchLine, type SeatLaunchLine } from '../launch/shell-launch.ts';
import { proveSeatRebind, rebindRestartedSeats, runSeatRebind } from './up-rebind.ts';
import { continuityIdOf, continuityIdsOf, recordedSeatContinuity, recordedSeatSession } from '../registry/resume.ts';
import { findTeams, getTeam, readTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { readStoredTeamConfig } from '../registry/team-config-store.ts';
import { enterRunMemo, leaveRunMemo } from '../run-memo.ts';
import { seatSessionName, senderNameModeFor } from '../send/names.ts';
import { nativePushBindingFor } from '../send/push.ts';
import { livePlacement } from '../send/placement.ts';
import { declaredInboundOf, inboundStaleReason } from '../send/inbound.ts';
import { seatSocketDirs, liveSocketOf } from '../send/address.ts';
import { approvalStanding, type Ceilings, type Standing } from '../store/store.ts';
import { forgetLaunchedPane, noteLaunchedPane } from '../file/launched-file.ts';
import { liveStopIo, stopSeatProcess, type StopIo } from '../launch/stop-signal.ts';
import { pauseText } from '../state.ts';
import { ownBoxText } from '../watch/own-box.ts';
import { emptySession, liveHold, mintSeatId, pidAlive, readState, seatOfFile, carriedStartFolderProblem, keptStartFolder, recordedStartFolder, retireCarriedStartFolder, updateState, worktreeOf, type RetainedSeat, type SeatState, type WaitingRecord } from '../state.ts';
import { seatBudget } from '../budgets/gate.ts';
import { loadReadings, loadSpendReadings } from '../budgets/readings.ts';
import { blocksLaunch, doctorFindings, realSources as doctorSources, type DoctorSources } from './doctor.ts';
import { leftoverName } from './remove.ts';
import { launchConcurrency, launchLimit, readMachine, readingsText, type Machine, type SwapSample } from '../watch/machine.ts';
import { bannerModel, canShowModel, modelDiffers, recordSignedModel, seatModel, wrapperSeat } from '../status/statusline.ts';
import { quotaSeat, accountQuotaHold, accountQuotaWords } from '../quota/account-hold.ts';
import { daemonRouteGaps, daemonRouteHost, watchSitting } from '../watch/liveness.ts';
import { busLabel, watchIdentity, watchLabel } from '../watch/pane.ts';
import { busAnswers } from '../bus/follow.ts';
import { readScreen, statusRow } from '../watch/screen.ts';
import { placedStartFolders, seatCwdRefusal, seatStart } from '../worktree/place.ts';
import { registerInbox, type InboxRegistration } from '../mcp/register.ts';
import { expiryPhrase } from '../client/duration-policy.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { callerPaneIdentity, isCallerPane } from '../launch/caller-pane.ts';
import { declaredOrphanSeats, declaredSeatFolders, teamSeatOrphans, teamPlaces } from '../launch/orphan-records.ts';
import { seatDropDir } from '../queue/mail-tree.ts';

// What `up` reads from outside the file, so tests can stand in for it.
export type UpSources = {
  /** The credential store an owner-seat answer's signer key is confirmed against. Absent: the system one. */
  ownerSeatStore?: OwnerSeatKeyStore;
  /** Injected for tests: the ssh runner for `team up --machine <node>`. */
  remoteRun?: RemoteMainRun;
  /** Pre-verified team configuration bound by remote-main before execution. */
  boundConfig?: Extract<ReturnType<typeof readTeamConfig>, { ok: true }>;
  sessionRunning(session: string): boolean | null;
  sessionState?(session: string): SessionState | null;
  agents(session: string): HerdrAgent[] | null;
  /** The session's workspaces with their labels now; null when herdr can't tell. The waiting
   *  proof compares a pane's workspace label with the seat's launch label. */
  workspaces?(session: string): HerdrWorkspace[] | null;
  home: string;
  getuid?(): number;
  fs?: FsReader;
  doctor?: DoctorSources;
  machine?(root: string): Machine;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
  alive?(pid: number): boolean;
  watchCommand?(session: string): string;
  /** Whether this checkout's event bus answers on its socket. Absent: no bus step is planned, so a
   *  world that does not probe it never starts one. */
  busAlive?(root: string): Promise<boolean>;
  busCommand?(): string;
  /** The machine daemon's reading, for the hosted watch that may own this team's route. Absent in
   *  a world that does not probe it, and then no pane watch is suppressed by a hosted one. */
  daemonHealth?(home: string): Promise<DaemonHealth>;
  // The owner's terminal, for the pause at a dialog. Absent: Node's own stdin, read in raw
  // mode for one key at a time (`terminal.ts`). A dry run and a caller without a terminal
  // never read it.
  terminal?(): Terminal;
  /** Present on the shipped command. A test leaves it unset, so `up` never spawns a bus there. */
  superviseBus?: boolean;
  // The approval store's one read, overridable so a test can count it or swap the record
  // after the gate. Absent: the real read.
  standing?(root: string): Standing;
  // The budget gate, overridable so a test can count its calls. Absent: the real gate.
  // A standing that is not verified refuses below before this is consulted at all.
  seatBudget?: typeof seatBudget;
  // The delegate gate, overridable so a test can fake its verdict without the real preflight.
  // Absent: the real gate. The audit line of a delegated run, overridable the same way.
  delegateGate?: typeof delegateGate;
  logDelegated?: typeof logDelegated;
  // The grant gate, overridable the same way. Absent: the real gate. The audit line of a
  // granted run, overridable the same way.
  grantGate?: typeof grantGate;
  logGranted?: typeof logGranted;
  // Present on the shipped command. A dry run never calls it.
  launch?: Launch;
  // The folders a session's socket is discovered in, where the run records an address. Absent:
  // the real ones. A test passes its own, so no scene reads a socket of the machine's.
  sockets?: string | readonly string[];
  // The loaded threads a managed Codex endpoint holds, for binding a ready seat whose records
  // name no conversation to the one thread its endpoint proves. Absent in a world that binds
  // nothing: the launch's summary then names no pull-only reason.
  codexThreads?(endpoint: string): Promise<CodexLoadedThreadsRead>;
  // The readings a restored Codex seat's recorded managed endpoint is judged by — the record for
  // its current binding, the socket's liveness and the recorded pid's start, exactly as `team
  // check` judges them. Absent in a world that does not judge endpoints: no restored seat is
  // relaunched for one.
  codexEndpoint?: {
    alive(pid: number): boolean;
    startOf(pid: number): number | null;
    isSocket(path: string): boolean;
    runtimeRoot?: string;
  };
  /** Every session the terminal host lists, with its running state, for the sidebar layout step.
   *  Absent: no sidebar step is planned unless `launch` carries a sidebar seam, so a world that
   *  does not probe the host's sessions plans none. */
  hostSessions?(): readonly { name: string; running: boolean }[] | null;
  /** The terminal host's config text for the sidebar step (`''` when absent, `null` when
   *  unreadable). Absent: reads `hostConfigPath(home)` on disk. */
  sidebarConfigText?(home: string): string | null;
};

export type Launch = {
  /** Whether a resume line's conversation is on disk; absent in fixtures, so nothing is read. */
  conversationExists?(cli: string, cwd: string, id: string, command?: string): boolean | null;
  /** Writes the sidebar layout (`rows` and `indicators`) to the terminal host's config, validates
   *  it through the host, and rolls back on failure. Absent: runs `applySidebarLayout` on
   *  `sources.home` with `checkSidebarConfig`. */
  applySidebar?(rows: readonly (readonly string[])[], indicators: string, rowGap?: number): SidebarApply;
  /** The host's `config check` answer for the default `applySidebar` path. */
  checkSidebarConfig?(): { ok: boolean; text: string };
  /** Reloads one running session's server onto the sidebar config (`server reload-config`). */
  reloadSidebar?(session: string): ConfigReload;
  /** Records one applied session reload in the machine-scoped reload store. Absent: writes to
   *  `sidebar-reloads.yaml` under `sources.home`. */
  recordSidebarReload?(session: string, rows: readonly (readonly string[])[], indicators: string): void;
  sessionState(session: string): SessionState | null;
  startServer(session: string): boolean;
  sessionUp(session: string): boolean | null;
  createWorkspace(session: string, cwd: string, label: string): { pane: string; workspace: string } | null;
  paneRun(session: string, pane: string, command: string, once?: boolean): boolean;
  seatLaunch?: SeatLaunchLine;
  grokProcesses?: GrokProcessReads;
  /** Registers the seat's team inbox with its CLI, in the seat's folder, before its launch
   *  command. `session` is the launch's own, which narrows the registry to the team the seat is
   *  on; `teamFile` is the team file the run read, absent for a registry team's launch, whose
   *  file need not exist. Null when the profile carries no file route; a refusal that stands
   *  leaves the seat out. Absent on a world that registers nothing: fake launches and reads. */
  registerInbox?(cli: string, seat: string, cwd: string, session: string, teamFile?: string): InboxRegistration | null;
  /** Starts and stops the managed Codex app-server endpoint a launch owns. Present on the shipped
   *  launch surface; a fake launch that omits it plans no endpoint, so no scene reaches a real
   *  process. */
  codexEndpoint?: {
    managed(input: { dir: string; session: string; seat: string; cwd?: string; config?: string[]; pane?: string; tempDir?: string; threadIsolation?: { threadsFile: string } }): Promise<ManagedEndpointRead>;
    stop(input: { dir: string; session: string; seat: string; expectedUrl?: string }): EndpointStopRead;
    /** What would stop the managed endpoint from starting, read before an in-place exit. */
    preflight?(input: { dir: string; session: string; seat: string }): string | null;
  };
  /** Waits, bounded and read-only, until none of these Codex app-servers lists the conversation
   *  as loaded (src/launch/codex-thread-release.ts). Absent: no wait — a fake launch asks no
   *  real app-server. */
  codexThreadWait?(input: { sockets: string[]; threadId: string }): Promise<ThreadWait>;
  /** The secret store a seat's key word is looked up in (`{secret:<entry>}`, src/launch/secret-words.ts).
   *  Absent: the system's own store; a scene passes a fake so no launch reads the machine's store. */
  secretStore?: SecretStore | null;
  /** Sets the pane's display_agent after launch. False is one line and does not leave the seat out. */
  reportDisplayAgent?(session: string, pane: string, text: string, ttlMs?: number): boolean;
  /** Sets the workspace title of a seat already running. False is one line and does not leave it out. */
  renameWorkspace?(session: string, workspace: string, label: string): boolean;
  renameAgent(session: string, pane: string, name: string): boolean;
  renameAgentResult?(session: string, pane: string, name: string): AgentRenameResult;
  clearAgentName?(session: string, pane: string, name: string): boolean;
  /** Declares a pane running the seat's CLI an agent to herdr, for a CLI herdr does not detect
   *  (`herdr_status: unreliable`). Absent: such a pane is never named. */
  reportRestoreHandoff?(session: string, pane: string, agent: string, source: string, conversation: string, receipt: string): boolean;
  reportAgent?(session: string, pane: string, agent: string): boolean;
  closeWorkspace(session: string, workspace: string): boolean;
  agentPanes(session: string): string[] | null;
  /** The session's agents as herdr lists them now; null when the list can't be read. */
  agents(session: string, fresh?: true): HerdrAgent[] | null;
  /** Pane ids in a workspace as herdr lists them now; null when the list can't be read. */
  workspacePanes?(session: string, workspace: string): string[] | null;
  /** The folder a pane was started in (`pane get`'s cwd); absent: an orphan with no agent row
   *  has no folder to prove and stays. */
  paneCwd?(session: string, pane: string): string | null;
  paneText(session: string, pane: string): string | null;
  typeText?(session: string, pane: string, text: string): boolean;
  pressEnter?(session: string, pane: string): boolean;
  /** The readers and the signal a relaunch's stop uses on one seat's pane
   *  (src/launch/stop-signal.ts). Absent: the relaunch cannot end the CLI and leaves the seat. */
  stopIo?(session: string, pane: string, seat: string): StopIo;
  /** The profile's one clearing key. Absent: a failed rules read-back leaves the line. */
  sendKey?(session: string, pane: string, key: string): boolean;
  agentStatus?(session: string, pane: string): string | null;
  /** Foreground argv0 names, or null when the pane can't be read. */
  foreground(session: string, pane: string): string[] | null;
  /** Whether the pane's foreground program is back to its shell; null when herdr can't tell. */
  shellBack?(session: string, pane: string): boolean | null;
  /** The pane's process identity, compared with the one recorded for the seat. */
  processInfo?(session: string, pane: string, fresh?: boolean): PaneProcesses | null;
  /** The instant a process started, read beside the create when the pane's shell is known;
   *  absent: the run reads the process table itself. */
  processStartOf?(pid: number): number | null;
  /** One process's parent and command name; absent: the run reads the process table itself. */
  readProcess?(pid: number): { ppid: number; name: string } | null;
  /** Pid, parent and birth read together, for the restart rebind's process tree; absent: the
   *  run reads the process table itself. */
  processParent?(pid: number): ProcessParent | null;
  /** Brings the pane to the owner's attention, without sending a key or a text into it. */
  focus?(session: string, pane: string): boolean;
  /** Stops the session (`q` in the pause, only for a session this invocation started). */
  stopSession?(session: string): boolean;
  /** Clears a stopped session this team's state records, so the run can start it. */
  deleteSession?(session: string): boolean | Promise<boolean>;
  /** Stops a process this run is replacing: the stale pane watch the plan kills before it starts
   *  the replacement. Absent on a fake launch, which then cannot repair a live stale watch. */
  kill?(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

function aim(session: string): string | undefined {
  return session === 'default' ? undefined : session;
}

function sameFile(a: string, b: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  return real(a) === real(b);
}

/** Whether a flagless watch started in `start` would read `flagged`. The decision is that load,
 *  not the shape of the path: the same function the watch runs, with no `--file`. */
export function watchWouldRead(start: string, flagged: string, home?: string): boolean {
  const found = readTeamConfig(start, home ? { home } : {});
  return found.ok && sameFile(found.path, flagged);
}

/** Whether a pane holds no live process: its foreground list is empty or holds only the pane's
 *  own shell. Null when the pane cannot be read, which is not proof of an idle pane. */
function paneHoldsNoProcess(info: PaneProcesses | null): boolean | null {
  if (info === null) return null;
  return info.foreground.every((pid) => pid === info.shell);
}

/**
 * The legacy watch workspaces this run may close: a workspace labelled as this team's watch
 * whose every pane is readable and holds no live process. A workspace with a process is left
 * alone — the pane-to-daemon hand-over is what stops a pane watch, and this run never closes a
 * pane something is running in. A workspace whose panes cannot be read is left alone too.
 */
export function closableLegacyWatchWorkspaces(input: {
  label: string;
  workspaces(): HerdrWorkspace[] | null;
  panes(workspace: string): string[] | null;
  processInfo(pane: string): PaneProcesses | null;
}): string[] {
  const spaces = input.workspaces();
  if (spaces === null) return [];
  const closable: string[] = [];
  for (const space of spaces) {
    if (space.label !== input.label) continue;
    const panes = input.panes(space.id);
    if (panes === null) continue;
    if (panes.every((pane) => paneHoldsNoProcess(input.processInfo(pane)) === true)) {
      closable.push(space.id);
    }
  }
  return closable;
}

/** The watchdog command, from this process and this install: `team` may not be on the PATH. */
/** The bus command, from this process and this install, as the watch's is. */
export function busCommand(): string {
  const here = fileURLToPath(import.meta.url);
  const cli = join(dirname(here), '..', here.endsWith('.ts') ? 'cli.ts' : 'cli.js');
  return `${shellQuote(process.execPath)} ${shellQuote(cli)} bus`;
}

export function watchCommand(session: string): string {
  const here = fileURLToPath(import.meta.url);
  const cli = join(dirname(here), '..', here.endsWith('.ts') ? 'cli.ts' : 'cli.js');
  const suffix = session === 'default' ? '' : ` --session ${shellQuote(session)}`;
  return `${shellQuote(process.execPath)} ${shellQuote(cli)} watch${suffix}`;
}

const realLaunch: Launch = {
  conversationExists: (cli, cwd, id, command) => conversationOnDisk(cli, cwd, id, process.env, command),
  checkSidebarConfig: () => hostConfigCheck(),
  reloadSidebar: (session) => reloadConfig(session),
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
    managed: (input) => launchCodexEndpoint(input),
    preflight: (input) => codexEndpointPreflight(input),
    stop: (input) => stopSeatCodexEndpoint(input),
  },
  codexThreadWait: shippedCodexThreadWait,
  reportDisplayAgent: (session, pane, text, ttlMs = SIDEBAR_TTL_CAP_MS) =>
    reportDisplayAgent(pane, text, aim(session), ttlMs),
  renameWorkspace: (session, workspace, label) => workspaceRename(workspace, label, aim(session)),
  renameAgent: (session, pane, name) => agentRename(pane, name, aim(session)),
  renameAgentResult: (session, pane, name) => agentRenameResult(pane, name, aim(session)),
  clearAgentName: (session, pane, name) => clearAgentName(pane, name, aim(session)),
  processStartOf: processStartOfPane,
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
  stopIo: liveStopIo,
  sendKey: (session, pane, key) => sendKey(pane, key, aim(session)),
  agentStatus: (session, pane) => agentStatus(pane, aim(session)),
  foreground: (session, pane) => paneForeground(pane, aim(session)),
  shellBack: (session, pane) => paneShellBack(pane, aim(session)),
  processInfo: liveLaunchProcesses,
  focus: (session, pane) => focusAgent(pane, aim(session)),
  stopSession: (session) => sessionStop(session),
  deleteSession: sessionDelete,
  kill(pid) {
    try {
      hostedCommit('process.kill');
      process.kill(pid, 'SIGTERM');
      return true;
    } catch (error) {
      // A process that died on its own between the reading and this call is already the
      // outcome the caller wanted; only a refusal that leaves it running is a failure.
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => new Date(),
};

export const realSources: UpSources = {
  sessionRunning,
  sessionState,
  hostSessions: () => sessionList(),
  sidebarConfigText: (home) => sidebarConfigText(home),
  agents: (session) => agentList(aim(session)),
  workspaces: (session) => workspaceList(aim(session)),
  home: homedir(),
  getuid: () => process.getuid?.() ?? 0,
  doctor: doctorSources,
  machine: readMachine,
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
  watchCommand,
  busAlive: (root) => busAnswers(root),
  busCommand,
  daemonHealth: (home) => daemonHealth(home),
  launch: realLaunch,
  codexThreads: (endpoint) => readLoadedCodexThreads({ endpoint }),
  // The same three readings `team check` wires for the seat's managed server.
  codexEndpoint: { alive: pidAlive, startOf: processStartOf, isSocket: isSocketFile },
  /** Present on the shipped command only: a dead bus is started in its own process before launch. */
  superviseBus: true,
};

/** The reason the hold `up --no-launch` places carries. */
export const QUIET_HOLD_REASON = 'quiet start (team up --no-launch): the watch wakes no seat; release with team hold --release';

export const USAGE = 'Usage: team up [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--session <name>] [--file <path>] [--json]\n       team up <seat...> [--dry-run] [--serial] [--session <name>] [--file <path>] [--json]\n       team up --team <team> [<seat...>] [--dry-run] [--serial] [--json]\n       team up --machine <machine> --team <team> [<seat>] [--dry-run] [--json]\n       team up --rebind <seat> [--dry-run] [--session <name>] [--file <path>] [--json]\n       team up --retie [--dry-run] [--session <name>] [--file <path>] [--json]\n       team up --all [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--json]\n       team up --client <grant-file> --key <client-key> [--team <team>] [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--json]\n       team up --general <grant.json> --key <client-key> [--all] [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--json]\n       team up --request [--reason <text>] [--serial] [--json]\n       team up --approval <request-id> [--dry-run] [--serial] [--resolve-launch] [--json]\n\n--machine <node>: start --team, or its named seat, on another machine listed in the entity\'s alarm-sources.\n\nGiven seat names, team up starts or repairs only those seats and leaves every other seat, the watch, the bus and every sweep as they are.\n\n--all runs the restore pass across every registered team whose session is running in the terminal host with recorded seats, in parent-first then session order, without cold-starting inactive teams.\n\nA seat that names a launcher uses its resolved argv as the base line and still places the profile launch words on it. A seat without one keeps its launch line. --resolve-launch is accepted for compatibility and changes nothing. A resolution that cannot be placed refuses that seat and starts it nowhere.\n\n--retie is the repair after a machine restart: in a running session it re-ties every seat whose restored pane proves it (renamed back, its record re-tied), and launches, closes, relaunches and sweeps nothing. A seat it would have started is listed and left as it is.\n\n--no-launch is a quiet start: the seats get their rules only, told to read their inbox and act on what is addressed to them, and not to continue earlier work unless a message asks for it; no general seat brief (the launch message) is dropped or typed, and a team hold stops the watch typing anything automatic until team hold --release.\n\nThe owner-seat form needs no owner terminal: --request records this launch (repository, team, HEAD, arguments; fifteen minutes; --reason <text> is the short reason the card shows) and sends it to the owner seat, where the owner answers on the owner page with a passkey or Touch ID; --approval <request-id> then runs it, once, as signed. A signed always rule for team-up covering this folder admits the run with no request. team init --request --then-up asks for the team and its first launch in one request.\n\nThe --client form is for a client with no terminal that the owner signed an up grant for (team grant --client <id> --entity <entity> --public-key <file> --team <team> --up --request): it brings up that one team at that one folder, as signed, and nothing else.\n\nExits 0 when the team is ready or the dry-run plan is printed, 1 when launch is refused or fails, 2 when the invocation or team file can\'t be read.\n';

export const up: Command = (argv, io) => runUp(argv, io, realSources);
export default up;

/** The invocation problems the client form or `--all` owns, or null: `--client` takes its grant and
 *  its key together, never the owner's `--file` or `--session`, `--team` only names the team the
 *  grant is for, and `--all` takes no single-team flag. */
function clientInvocationProblem(args: Args): string | null {
  if (args.values.rebind !== undefined && (args.flags.has('all') || args.flags.has('no-launch') || args.flags.has('resolve-launch')
    || args.flags.has('request') || ['client', 'key', 'general', 'team', 'approval', 'reason'].some((name) => args.values[name] !== undefined))) {
    return '--rebind names one seat and uses ordinary owner or lead admission; it takes no launch, sweep, client or owner-request flags';
  }
  if (args.flags.has('retie') && (args.values.rebind !== undefined || args.flags.has('all') || args.flags.has('no-launch') || args.flags.has('request')
    || ['client', 'key', 'general', 'team', 'approval', 'reason'].some((name) => args.values[name] !== undefined))) {
    return '--retie re-ties one running team\'s restored seats and launches nothing; it takes no --rebind, --all, --no-launch, client or owner-request flags';
  }
  if (args.flags.has('all')) {
    if (args.values.file !== undefined) return '--all and --file can\'t be used together: --all reads every registered team';
    if (args.values.session !== undefined) return '--all and --session can\'t be used together: each registered team uses its own session';
    if (args.values.client !== undefined || args.values.team !== undefined) return '--client runs the one team its grant names; it takes no --all';
    if (args.flags.has('request') || args.values.approval !== undefined || args.values.reason !== undefined) {
      return '--all takes no single-team owner-seat request flag';
    }
  }
  const client = args.values.client !== undefined;
  if (client && args.values.key === undefined) return '--client needs --key <client-key-file>';
  if (args.values.general !== undefined) return client || args.values.key === undefined ? '--general takes --key <client-key-file> and no --client' : null;
  if (!client && args.values.key !== undefined) return '--key belongs to the --client form: team up --client <grant-file> --key <client-key-file>';
  if (client && (args.values.file !== undefined || args.values.session !== undefined)) {
    return '--client runs the one team its grant names: --file and --session are the owner\'s and take no --client';
  }
  if (!client && args.values.team !== undefined && (args.values.file !== undefined || args.values.session !== undefined || args.flags.has('no-launch'))) {
    return '--team names the team to start; it takes no --file, --session or --no-launch';
  }
  return null;
}

/** A client-form refusal: the sentence, then the exit. The grant verified or it did not; nothing ran. */
function clientRefused(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'up', { id: 'up.client-refused', message: plainText(message), repair: null });
  // exit: up.client-refused
  return 1;
}

/** One refusal this run carries to its single exit site: its contract row, the sentence, and
 *  the repair when one is known. */
type UpRefusal = { id: string; message: string; repair?: string | null };

function resolveState(sources: UpSources, session: string): SessionState | null {
  if (sources.sessionState) return sources.sessionState(session);
  const running = sources.sessionRunning(session);
  if (running === null) return null;
  return running ? 'running' : 'absent';
}

type Running = { name: string; vendor: string; temporary: boolean };

function overCeiling(ceilings: Ceilings, running: readonly Running[], seat: Seat): string | null {
  if (running.some((item) => item.name === seat.name)) return null;
  const count = running.length + 1;
  if (count > ceilings.seats) return `the file allows ${ceilings.seats} seats; ${count} would be running`;
  const cap = ceilings.vendors[seat.vendor];
  if (cap !== undefined) {
    const vendors = running.filter((item) => item.vendor === seat.vendor).length + 1;
    if (vendors > cap) return `the file allows ${cap} ${seat.vendor} seats; ${vendors} would be running`;
  }
  return null;
}

/** The refusal a proven conversation gets when the line the repair would actually run cannot
 *  carry it — the record's own launch where there is one, the declared line otherwise. The
 *  repair is not attempted, because its close would destroy a conversation the launch cannot
 *  put back. A line naming another id, or resuming without naming one, is never rewritten; a
 *  fresh start there is the caller's own edit of the launch line, not `--abandon`, which would
 *  run the same selection. */
function uncarryableResume(seat: { name: string; cli: string; launch: string }, session: string, freshUnresumable = false): string | undefined {
  if (freshUnresumable || isLite()) return undefined;
  const carried = resumeCarry(seat.cli, seat.launch, session);
  if (carried.kind !== 'refuse') return undefined;
  const way = namedResumeTarget(seat.cli, seat.launch) !== null
    ? 'its launch line names a conversation of its own: clear that selection from its launch line for a fresh start'
    : `team restart ${seat.name} --abandon for a fresh start`;
  return `its recorded conversation cannot be resumed: ${carried.why}; left as it is (${way})`;
}

/** The one warning a fresh start says, on the terminal and in the team log. */
const FRESH_START = 'started fresh: its CLI cannot resume the recorded conversation';

/** The CLI has no measured way to carry a conversation. A line that names one, or resumes
 *  without naming one, is a different refusal and is not this. */
function noMeasuredResumeForm(seat: { cli: string; launch: string }, session: string): boolean {
  const carried = resumeCarry(seat.cli, seat.launch, session);
  return carried.kind === 'refuse' && carried.why === 'its launch line has no measured resume form';
}

/** Nothing of the seat's CLI is in the pane: no reading, an empty foreground, or the shell alone. */
function paneHasNoCli(process: PaneProcesses | null | undefined): boolean {
  if (process == null || process.foreground.length === 0) return true;
  return paneHoldsOnlyShell(process);
}

/** What a caller is told when a drifted seat is working and this `up` will not close it. */
function driftWay(owner: boolean, name: string): string {
  return owner
    ? `team remove ${name} --abandon`
    : 'run this again once herdr reports the seat idle or done';
}

// A ready seat whose process is still the one team launched. `skip` is today's ready line.
// `hold` is a drift this run will not close (a running turn). `cycle` closes without input
// and launches the file's line. `refuse` is a drift this run must not close even at a free
// prompt: a lead seat, or the seat this run is inside. A screen that names no model is never
// cycled: unread is not a difference.
function modelDrift(
  team: TeamFile,
  seat: Seat,
  recorded: SeatState,
  agents: readonly HerdrAgent[],
  processes: Readonly<Record<string, PaneProcesses | null>>,
  screenOf: (pane: string) => string | null,
  owner: boolean,
  /** The registry's own signing and provenance where the seat has a record; the file's seat
   *  object itself where it has none. */
  expected: { model: string; version: string; cli?: string; launch?: string } = seat,
  restored = false,
  /** The seat this run is running inside, when it is one: its pane is never closed here. */
  callerSeat: string | null = null,
): { kind: 'skip' } | { kind: 'hold'; detail: string } | { kind: 'cycle'; way: string } | { kind: 'refuse'; detail: string } {
  if (!recorded.launched || !recorded.pane || !recorded.workspace || !seat.version) return { kind: 'skip' };
  if (!restored && seatProcessVerdict(recorded.launched, processes[seat.name] ?? null) !== 'same') return { kind: 'skip' };
  // The entry is the seat's by its place: a restore clears the name it was given, and a cleared
  // name is no other seat's. Only an entry named for another seat is not this seat's.
  const listed = agents.find((agent) => agent.pane === recorded.pane);
  if (!listed || (listed.name !== null && listed.name !== seat.name)) return { kind: 'skip' };
  const text = screenOf(recorded.pane);
  if (text == null || text === '') return { kind: 'skip' };
  // Registry signing governs even a model that the team file says a different CLI hosts (for
  // example DeepSeek via Claude Code), so it stands in as the declaration the comparison reads
  // against: a provider wrapper's own banner id, or the signing where it prints none, instead of
  // the wrapper CLI's default family. The record's own cli and launch are the provenance the
  // reader takes — the line the process was started from, never the file's line edited since.
  // The file's own comparison keeps the display read.
  const running = expected === seat
    ? seatModel(seat, text)
    : recordSignedModel({ ...seat, model: expected.model, version: expected.version }, expected, text);
  if (!running || !modelDiffers(running, expected)) return { kind: 'skip' };
  const kind = readScreen(seat.cli, text).kind;
  const way = driftWay(owner, seat.name);
  // Herdr's word and the screen: either one saying the seat is mid-turn keeps the pane.
  if (listed.status === 'working' || kind === 'working') return { kind: 'hold', detail: `its model drifted; left as it is (${way})` };
  // A difference proven on a seat this run must never close. Its own seat first: closing the
  // pane this command is running inside would kill the run. A lead next: its repair is the
  // whole team's, in the file's own words. Both are refused, not skipped, so the sweep reports
  // them and exits 1 without touching the pane.
  if (callerSeat !== null && seat.name === callerSeat) {
    return { kind: 'refuse', detail: 'its model drifted; this run is inside its pane and cannot close itself (run team up from outside this pane)' };
  }
  if (isLeadSeat(team, seat.name)) {
    return { kind: 'refuse', detail: `its model drifted; lead seat is not cycled in place (${relaunchRepair(team, seat.name, 'plain')})` };
  }
  // Idle or done. The close itself asks the stop guard, which wants an empty box. A dialog is not closed from here,
  // and neither is a screen this version does not classify.
  if ((listed.status === 'idle' || listed.status === 'done') && kind === 'idle') {
    return { kind: 'cycle', way };
  }
  return { kind: 'skip' };
}

/** A record with no process identity whose pane is a bare shell or another model. `up` does not
 *  close it: without an identity there is no proof the pane is the seat's. Null when the record
 *  has an identity, or when the pane cannot be told apart from the seat the file describes. */
/** The refusal a replaced pane already had when its screen is working or unsent.
 *  Null when the screen is free or was not read: that seat is left with the cannot-tie line.
 *  `working` separates a running turn — left to finish, reported as skipped working — from a
 *  box holding unsent text, which is a refusal. */
export function replacedScreenRefusal(
  seat: Pick<Seat, 'name' | 'cli'>,
  pane: string,
  screenOf: (pane: string) => string | null,
  status: string | undefined,
): { why: string; working: boolean } | null {
  const text = screenOf(pane);
  if (text == null || text === '') return null;
  const kind = readScreen(seat.cli, text).kind;
  if (status === 'working' || kind === 'working') {
    return {
      why: `the process in its pane is working; nothing closed (stop it there, or run team remove ${seat.name})`,
      working: true,
    };
  }
  // A box holding exactly a line TeamCLI typed (src/watch/own-box.ts) — a typed stop's `/exit`,
  // an own wake line — is TeamCLI's leftover, the same reading `team status` and the watch use:
  // no person's text stands in the way, and the watch takes it out. Seen 2026-11-28: `team up`
  // refused to rename tester-codex back over its own `/exit`, while the clear waited on the name.
  if (kind === 'unsent' && ownBoxText(seat.cli, seat.name, text) === null) {
    return {
      why: `the process in its pane holds unsent text; nothing closed (send or clear it there, or run team remove ${seat.name})`,
      working: false,
    };
  }
  return null;
}

function unidentifiedHold(
  team: TeamFile,
  seat: Seat,
  recorded: SeatState,
  processes: Readonly<Record<string, PaneProcesses | null>>,
  screenOf: (pane: string) => string | null,
): string | null {
  if (recorded.launched || !recorded.pane) return null;
  const proc = processes[seat.name];
  const repair = recorded.stage === 'launched' && recorded.pane_shell_start !== undefined
    && proc?.shell === recorded.pane_shell && paneHoldsOnlyShell(proc)
    ? `team restart ${seat.name} checks the recorded shell and starts the seat there`
    : unidentifiedRepair(team, seat.name);
  if (paneHoldsShell(proc ?? null)) {
    return `its pane runs no CLI and its process was never recorded (${repair})`;
  }
  // No process reading: the screen is not consulted. A ready seat keeps today's relaunch note,
  // and a seat still at launch is finished.
  if (proc == null) return null;
  // A seat still at launch is finished: a CLI is in the pane. Only a seat already recorded
  // ready is left in place when its screen names another model.
  if (recorded.stage !== 'ready') return null;
  if (!canShowModel(seat) || !seat.version) return null;
  const text = screenOf(recorded.pane);
  if (text == null || text === '') return null;
  const running = seatModel(seat, text);
  if (!running || !modelDiffers(running, { model: seat.model, version: seat.version })) return null;
  return `its screen runs ${running.model} ${running.version}; the file says ${declaredModel(seat)}; its process was never recorded (${repair})`;
}

/** The seat as this run launches it: the file's own role, vendor, CLI and capabilities, with the
 *  bound record's model, version and base launch recipe substituted where the plan resolved one.
 *  `planned` comes from the UpSeat this run already resolved, so it carries the bound policy when
 *  the binding was valid and the declaration otherwise; no registry is read again here. */
function effectiveSeatOf(seat: Seat, planned: UpSeat | undefined): Seat {
  if (planned === undefined) return seat;
  return {
    ...seat,
    launch: planned.launch,
    model: planned.model ?? seat.model,
    version: planned.version ?? seat.version,
  };
}

/** The live line 2 for a seat whose recorded pane reads, when it differs from the file's. */
export function liveLineOf(
  seat: Seat,
  registry: { model: string; version: string; launch: string } | undefined,
  screen: string | null,
): { liveDisplayAgent?: string; liveDisplayNote?: string } {
  if (screen === null || screen === '') return {};
  const declared = displayAgent(seat);
  const live = observeLabel({
    cli: seat.cli,
    model: registry?.model ?? seat.model,
    version: registry?.version ?? seat.version,
    display: seat.display,
    ...(seat.effort === undefined ? {} : { effort: seat.effort }),
    ...((registry?.launch ?? seat.launch) === undefined ? {} : { launch: registry?.launch ?? seat.launch }),
    ...(seat.modelFrom === undefined ? {} : { modelFrom: seat.modelFrom }),
  }, screen).line;
  if (live === declared) return {};
  return { liveDisplayAgent: live, liveDisplayNote: `its pane shows ${live}; the file declares ${declared}` };
}

/**
 * Workspaces that carry a declared seat's own label while no seat record names them: a host
 * restart restores a stopped or missing seat's workspace as a bare shell under its old title
 * (a tester's and a reviewer's workspaces in one project, 2026-11-16), and nothing else ever
 * closes it. Only a seat that is stopped, or whose record names another workspace or none, is
 * offered; a workspace whose label names no declared seat is never offered. Each is planned as a
 * sweep, which closes it only from fresh readings: every pane bare at its own shell, no pane
 * named, no seat record naming it, no screen working or holding unsent text.
 */
export function labelledLeftovers(
  seats: readonly { name: string; role: string; label: string; labelWritten?: boolean; stopped?: boolean; human?: boolean; cli?: string }[],
  records: Readonly<Record<string, { workspace?: string }>>,
  workspaces: readonly { id: string; label: string }[] | null,
  already: readonly { workspace: string }[] = [],
): { seat: string; workspace: string; cli?: string }[] {
  if (workspaces === null) return [];
  const named = new Set(Object.values(records).flatMap((held) => (held.workspace === undefined ? [] : [held.workspace])));
  for (const item of already) named.add(item.workspace);
  const out: { seat: string; workspace: string; cli?: string }[] = [];
  for (const workspace of workspaces) {
    if (named.has(workspace.id)) continue;
    const owners = seats.filter((seat) => seat.human !== true && workspaceLabel(seat) === workspace.label);
    // Two seats with one label leave no owner to name: the workspace stays.
    if (owners.length !== 1) continue;
    const owner = owners[0]!;
    const held = records[owner.name];
    if (owner.stopped !== true && held?.workspace !== undefined && held.workspace === workspace.id) continue;
    out.push({ seat: owner.name, workspace: workspace.id, ...(owner.cli === undefined ? {} : { cli: owner.cli }) });
    named.add(workspace.id);
  }
  return out;
}

/** The workspace a host-moved seat left, when the host still lists it and the seat now reads
 *  somewhere else: the sweep that closes it is planned after the seat is ready, and the execute
 *  re-reads every fact before the close. */
function vacatedWorkspace(
  workspaces: { id: string; label: string }[] | null,
  left: string,
  now: string,
  pane: string,
): { workspace: string; pane: string; replaced: true } | undefined {
  if (left === now) return undefined;
  if (!workspaces?.some((item) => item.id === left)) return undefined;
  return { workspace: left, pane, replaced: true };
}

/** True when the record declares the channel and no live listener answers inside the restore window. */
async function channelRestoreQuiet(
  root: string,
  session: string,
  seat: string,
  sources: { sleep?: (ms: number) => Promise<void> },
): Promise<boolean> {
  const drop = seatDropDir(root, session, seat);
  let waited = 0;
  for (;;) {
    if (inboxLive(drop, root, session, seat).live) return false;
    if (waited >= CHANNEL_RESTORE_WINDOW_MS) return true;
    const step = Math.min(CHANNEL_RESTORE_STEP_MS, CHANNEL_RESTORE_WINDOW_MS - waited);
    if (sources.sleep) await sources.sleep(step);
    waited += step;
    if (!sources.sleep) return true;
  }
}

/** A restored pane whose model row the record cannot accept. A bare Claude seat's status line
 *  names Claude's families only, so a provider banner that names another model — or a status
 *  row of the model shape that names none — differs when the record names a model. A wrapper
 *  is read by `seatModel`. A pane with no such row stays unread. */
function restoredModelUnread(
  seat: Seat,
  screen: string | null | undefined,
  declared: { model: string; version: string },
): boolean {
  if (screen == null || screen === '') return false;
  const row = statusRow(seat.cli, screen);
  if (row !== null) {
    const hit = statusOnLine(seat.cli, row);
    if (hit === 'unreadable') return true;
    if (hit === null && /API Usage Billing/.test(row)) return true;
  }
  if (wrapperSeat(seat)) return false;
  const banner = bannerModel(screen);
  if (banner === null) return false;
  const words = `${declared.model} ${declared.version}`
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && /[a-z]/.test(word));
  const id = banner.toLowerCase();
  return !words.some((word) => id.includes(word));
}

/**
 * Whether a seat has no recorded conversation at all: the registry holds no binding for it
 * (`none`, never a refusal) and the state names none. A refused binding (the state and the
 * registry naming different conversations, a record that is another agent's) is a doubt, never
 * the id-less case the worktree adoption is for.
 */
export function conversationAbsent(home: string, root: string, session: string, seat: Pick<Seat, 'name' | 'cli'>, recorded: SeatState | undefined): boolean {
  if (recorded?.agent_session !== undefined && recorded.agent_session !== '') return false;
  const bound = recordedSeatContinuity({ home, root, herdrSession: session, seat, state: recorded });
  return bound.kind === 'none';
}

/**
 * Why `--retie` leaves a seat the plan would start. A pane proven the seat's own that needs an
 * in-place relaunch (its managed Codex endpoint died, or its launcher's settings are gone) names
 * that cause and the plain `team up` that repairs it, resuming its conversation; anything else
 * keeps the general sentence.
 */
export function retieSkipReason(planned: UpSeat, heldPane: string | undefined, session: string): string {
  if (heldPane === undefined) return 'not launched: --retie only re-ties seats whose panes are running';
  const own = planned.repair?.ownLine;
  if (own !== undefined && planned.repair?.pane === heldPane) {
    const cause = own.endpoint === true
      ? 'its managed Codex endpoint died with the restart, so its tools run on a server another pane started'
      : "its pane runs the bare CLI without its launch line's settings";
    const resumes = own.session === undefined ? '' : `, resuming ${own.session}`;
    return `its pane is the seat's own, but ${cause}; --retie never relaunches: team up --session ${session} exits it in place and launches its own line there${resumes}`;
  }
  return 'not launched or closed: --retie only re-ties seats whose panes are running; its pane cannot be re-tied as it stands';
}

/**
 * Whether a seat's plan runs its launch line (fresh, again in its pane, or after a repair's exit
 * or close). A seat the plan keeps, adopts, restores, holds or refuses starts nothing, whatever
 * its stage and pane fields read: those plans carry their own place.
 */
export function planStartsProcess(planned: UpSeat): boolean {
  if (planned.stopped || planned.human || planned.waiting !== undefined || planned.grantKeep !== undefined
    || planned.restoreKeep !== undefined || planned.adopted !== undefined || planned.restored !== undefined
    || planned.sessionDoubt !== undefined || planned.resumeHold !== undefined || planned.driftHold !== undefined
    || planned.driftRefused !== undefined || planned.unidentifiedHold !== undefined) return false;
  return launchWillRun(planned) || planned.repair !== undefined || planned.replacedPane !== undefined;
}

/** The conversation change a worktree proof authorized, for an op that must prove it again. */
function reboundOf(proof: RestoreProof): { rebound?: { from: string; to: string } } {
  return proof.kind === 'session' && proof.rebound !== undefined ? { rebound: proof.rebound } : {};
}

/**
 * The conversation a relaunch resumes once the pane proved it: the one id every reader takes.
 * The launch line reads `registry.sessionId` before `resume`, and the duplicate check reads
 * `resume` first, so a registry binding still naming the conversation the records held must be
 * replaced too: a pane proven in conversation B is never exited and then resumed as A.
 */
function provenResume(planned: UpSeat, proven: string | null): Pick<UpSeat, 'resume' | 'registry'> {
  if (proven === null) return {};
  return {
    resume: proven,
    ...(planned.registry === undefined ? {} : { registry: { ...planned.registry, sessionId: proven } }),
  };
}

/**
 * Whether a restore that keeps a live pane may run the open plan's endpoint repair instead: an
 * in-place relaunch for a lost managed Codex endpoint (`ownLine.endpoint`), on the very pane and
 * workspace the seat's record names, that starts a process (so no hold, doubt or busy pane). Any
 * other repair, a fresh launch elsewhere, or a pane the record does not name stays kept.
 */
export function restoreEndpointRepair(open: UpSeat, held: Pick<SeatState, 'pane' | 'workspace'> | undefined): boolean {
  if (held === undefined || held.pane === undefined || held.workspace === undefined) return false;
  const repair = open.repair;
  if (repair === undefined || repair.ownLine?.endpoint !== true) return false;
  if (repair.pane !== held.pane || repair.workspace !== held.workspace) return false;
  if (open.pane !== held.pane || open.workspace !== held.workspace) return false;
  return planStartsProcess(open);
}

function seatPlan(
  standing: Standing,
  team: TeamFile,
  seat: Seat,
  recorded: SeatState | undefined,
  agents: readonly HerdrAgent[] | null,
  workspaces: HerdrWorkspace[] | null,
  resume: boolean,
  root: string,
  home: string,
  /** The session this run addresses: the lobby the seat is told to move into is that session's. */
  session: string,
  processes: Readonly<Record<string, PaneProcesses | null>> = {},
  /** Pane readings for a ready seat the host moved: the pane naming it, tied to its recorded
   *  conversation. Only read when the recorded pane holds no process at all. */
  movedProcesses: Readonly<Record<string, PaneProcesses | null>> = {},
  screenOf: (pane: string) => string | null = () => null,
  owner = true,
  /** Dev-mode mount: a message seat's rules come from the live file, with no approval in force. */
  liveRules = false,
  /** The seat this run is running inside, when it is one: its drift is refused, never closed. */
  callerSeat: string | null = null,
  /** Registry wording when this run read the registry; file wording for a real team.yaml. */
  origin: RulesOrigin = 'file',
  /** What `team down` kept of a seat it stopped: its handle and the conversation it ran. */
  retained?: RetainedSeat,
  /** The recorded pane's foreground argv0 names, read for the restore proof; null when unread. */
  foregroundOf: (pane: string) => string[] | null = () => null,
  /** Whether a restored seat's recorded managed Codex endpoint is provably gone and the seat's
   *  own launch line would start one now: the pane must be relaunched in place for it, never
   *  adopted on the endpoint it lost. */
  endpointRelaunch: (seat: Seat, recorded: SeatState, launch: string) => boolean = () => false,
  /** The seat's recorded worktree, when one is recorded. Cursor and Grok start there when their cwd is `.`. */
  worktree?: string,
  /** A pane the record does not name, read when a restore may have minted a new id. */
  processOf: (pane: string) => PaneProcesses | null = () => null,
  /** The record declares the channel and no live channel answered inside the restore window. */
  channelQuiet = false,
  restoreKeep?: UpSeat['restoreKeep'],
  /** The seat's own worktree evidence, for a restored pane holding another conversation. */
  restoreWorktree?: RestoreWorktree,
): UpSeat {
  // After `team down` the seat has no state record, only what down retained. That is still the
  // state's half of the resume binding: without it the registry's recorded conversation was
  // never offered, and every seat came back on a fresh session (seen live on material).
  const bindingState: SeatState | undefined = recorded
    ?? (retained?.agent_session === undefined ? undefined : ({ id: retained.id, agent_session: retained.agent_session } as SeatState));
  const binding = bindingState
    ? recordedSeatSession({ home, root, herdrSession: session, seat, state: bindingState })
    : { kind: 'none' as const, why: 'no state record' };
  // The registry's own binding, for recognition and for the recipe a relaunch runs: a state
  // copy that names no session does not withhold it, so a restored seat a CLI without a resume
  // flag left behind is still proven by the record. The resume id above stays the one the
  // state agrees with; this read never resumes by itself.
  const bound = bindingState
    ? recordedSeatContinuity({ home, root, herdrSession: session, seat, state: bindingState })
    : { kind: 'none' as const, why: 'no state record' };
  const launchMismatch = binding.kind === 'refused' && binding.fresh === true ? binding.why : undefined;
  let mismatchHold: string | undefined;
  if (launchMismatch !== undefined && namedResumeTarget(seat.cli, seat.launch) !== null) {
    const stripped = withoutResume(seat.cli, seat.launch);
    if (stripped === null) mismatchHold = `cannot start fresh: ${launchMismatch}; its resume selection cannot be removed safely`;
    else seat = { ...seat, launch: stripped };
  }
  const registry = launchMismatch === undefined && bound.kind === 'bound' && bound.recorded.launch && bound.recorded.model && bound.recorded.version
    ? bound.recorded as typeof bound.recorded & { launch: string; model: string; version: string }
    : undefined;
  const continuitySession = continuityIdOf(bound, recorded);
  const resumeSession = binding.kind === 'bound' ? binding.recorded.sessionId : undefined;
  const registryLaunch = registry?.launch === undefined ? undefined : withoutOwnCliHookSettings(seat.cli, registry.launch, join(root, '.agents'), session, seat.name);
  // An explicitly configured shipped recipe takes its model from the signed declaration.
  // Keep the registry's separate continuity proof for a resume.
  const declaredRecipe = seat.launcher === 'muse' || seat.gitIdentity !== undefined || seat.permissionMode !== undefined;
  const planned: UpSeat = {
    name: seat.name,
    cli: seat.cli,
    launch: declaredRecipe ? seat.launch : registryLaunch ?? seat.launch,
    ...(launchMismatch === undefined ? {} : { freshStart: `started fresh: ${launchMismatch}` }),
    ...(mismatchHold === undefined ? {} : { resumeHold: mismatchHold }),
    ...(seat.channelOff === true ? { channelOff: true as const } : {}),
    ...launcherFieldsOf(seat),
    cwd: seat.cwd,
    ...(seat.cwdDefaulted === true ? { cwdDefaulted: true as const } : {}),
    label: workspaceLabel(seat),
    displayAgent: displayAgent(seat),
    model: declaredRecipe ? seat.model : registry?.model ?? seat.model,
    version: declaredRecipe ? seat.version : registry?.version ?? seat.version,
    // `sessionId` is the resume id, and only the state-agreeing reader offers one: a restored
    // seat's record can prove the pane without the launch line resuming anything.
    ...(registry ? { registry: { launch: registryLaunch ?? registry.launch, model: registry.model, version: registry.version, ...(resumeSession === undefined ? {} : { sessionId: resumeSession }) } } : {}),
    ...(seat.effort ? { effort: seat.effort } : {}),
    // The team file's own repair for this seat — a lead seat is told only the whole-team
    // sequence, never a `remove --keep` its file refuses (`lead.ts`).
    repairLine: relaunchRepair(team, seat.name, 'markdown'),
    stopped: seat.stopped,
    // A human's pane: no launch, no key, no line. The plan skips it before any of that.
    ...(seat.human ? { human: true as const } : {}),
    // An option seat's launch line and a message seat's rules file both come from the live
    // file. A stored copy is not the text a seat is told to obey.
    rules: rulesOf(team, seat, root, undefined, origin, home),
    ...withRulesProblem(inheritedRulesProblem(team, root, home)),
    sessionName: seatSessionName(seat, {
      team: teamIdOf(root),
      teamName: team.project,
      mode: senderNameModeFor({ home, root, seat: seat.name, file: team }),
      seats: team.seats,
    }),
    ...withFirstTurn(seatDeliveryOf(standing, team, seat, root, home, liveRules, origin), root, team.session, seat.name, home),
  };
  if (restoreKeep !== undefined) return {
    ...planned,
    ...(recorded?.stage === undefined ? {} : { stage: recorded.stage }),
    ...(recorded?.pane === undefined ? {} : { pane: recorded.pane }),
    ...(recorded?.workspace === undefined ? {} : { workspace: recorded.workspace }),
    restoreKeep,
  };
  const known = agents ?? [];
  const asked = agents !== null;
  if (!resume || !recorded || seat.stopped || seat.human) {
    // A stopped seat's record still names the workspace it left, and nothing this run starts
    // replaces it: the sweep closes that workspace from a fresh reading and leaves it otherwise.
    // A human's declaration has no launch of ours to sweep — its record never moves and its
    // workspace is not ours to close — and a seat with no record names none.
    return seat.stopped && !seat.human && recorded?.workspace !== undefined
      ? {
          ...planned,
          sweep: { workspace: recorded.workspace, ...(recorded.pane === undefined ? {} : { pane: recorded.pane }) },
        }
      : planned;
  }
  // §5: a seat recorded waiting takes precedence over everything below. Its recorded pane is
  // reused while the host still lists it and the process there is still the one this run
  // launched: the pause reads it fresh and verifies it before doing anything. A process that
  // is gone or has been replaced is not that seat — a fresh workspace is made, and the old
  // pane is left, not closed and not typed into. A pane the host no longer lists is the same
  // fresh workspace, and a workspace the host still lists is named and left. An unreadable
  // process stays fail-closed, so the pane is not duplicated.
  if (recorded.waiting) {
    // A waiting record whose process is gone or has been replaced is not that seat any more.
    // A later `up` must not stay blocked on it, and must not close the old pane or type into it:
    // a new workspace is made and the old one is left. `same` still resumes the wait. `unknown`
    // stays fail-closed, so an unreadable pane is not duplicated.
    const reading = Object.hasOwn(processes, seat.name) ? processes[seat.name] : undefined;
    if (recorded.launched && recorded.pane && reading !== undefined) {
      const waitingVerdict = seatProcessVerdict(recorded.launched, reading);
      // A machine restart replaces every pid, and the host brings the pane back with the seat's
      // own conversation in it. That pane is the seat: it is adopted where it stands (renamed
      // back, its record re-tied, its wait cleared), never relaunched beside itself.
      if (waitingVerdict === 'replaced' && recorded.workspace !== undefined) {
        const proof = unreadyRestoreProof({
          seat,
          recorded,
          agents,
          process: reading,
          foreground: foregroundOf(recorded.pane),
          recordedSession: continuitySession ?? undefined,
          screen: screenOf(recorded.pane),
        });
        const next = proof === null ? null : launchedIdentity(reading);
        if (proof !== null && next !== null && continuitySession !== null) {
          return {
            ...planned,
            stage: 'ready',
            adopted: {
              pane: recorded.pane,
              workspace: recorded.workspace,
              recordedLaunched: recorded.launched,
              launched: next,
              via: 'session',
              sentence: proof.sentence,
              session: continuitySession,
              unready: recorded.stage ?? 'launched',
            },
          };
        }
      }
      if (waitingVerdict === 'gone' || waitingVerdict === 'replaced') {
        const leftWorkspace = recorded.workspace !== undefined && workspaces?.some((item) => item.id === recorded.workspace)
          ? recorded.workspace
          : undefined;
        return { ...planned, replacedPane: recorded.pane, ...(leftWorkspace ? { leftWorkspace } : {}) };
      }
    }
    const named = known.filter((agent) => agent.name === seat.name);
    const paneListed = recorded.pane !== undefined && known.some((agent) => agent.pane === recorded.pane);
    // A CLI herdr has no agent kind for can be left out of the agent list while its pane is
    // still there: a recorded pane whose process the host still reads is present, never a pane
    // to launch beside. The pause proves it the seat's from fresh reads before anything acts.
    const paneAnswers = reading !== undefined && reading !== null;
    if (named.length === 0 && recorded.pane && !paneListed && !paneAnswers) {
      // The old workspace stays when the host still lists it. A listed workspace still holds
      // a pane — herdr closes a workspace with its last pane — so it is named, not closed.
      const leftWorkspace = recorded.workspace !== undefined
        && workspaces?.some((item) => item.id === recorded.workspace)
        ? recorded.workspace
        : undefined;
      return { ...planned, replacedPane: recorded.pane, ...(leftWorkspace ? { leftWorkspace } : {}) };
    }
    // A seat waiting at any dialog is found by its recorded pane even before herdr names it: a
    // seat is named only once it reaches its prompt, so a dialog met at launch (trust, a
    // question, a permission) leaves the pane unnamed, or unlisted for a CLI herdr has no agent
    // kind for. The pause verifies the pane, workspace label and process before acting on it.
    const recordedEntry = recorded.pane === undefined ? undefined : known.find((agent) => agent.pane === recorded.pane);
    // Trust keeps its rule that the recorded pane wins over one other pane of its name; any
    // other dialog is found there only while no pane carries its name.
    const byRecorded = recorded.waiting.classification === 'trust' ? named.length <= 1 : named.length === 0;
    const onRecorded = recorded.pane !== undefined && byRecorded
      ? recordedEntry !== undefined
        ? (recordedEntry.name === null || recordedEntry.name === seat.name ? recordedEntry : undefined)
        : paneAnswers && recorded.workspace !== undefined ? { pane: recorded.pane, workspace: recorded.workspace } : undefined
      : undefined;
    const live = onRecorded ?? (named.length === 1 ? named[0] : undefined);
    // Its recorded pane is still there under another seat's name: not gone, and not this seat's.
    const held = recordedEntry !== undefined && recordedEntry.name !== null && recordedEntry.name !== seat.name;
    return {
      ...planned,
      ...(recorded.stage ? { stage: recorded.stage } : {}),
      ...(live ? { pane: live.pane, workspace: live.workspace ?? recorded.workspace } : {}),
      waiting: recorded.waiting,
      ...(recorded.launched ? { waitingLaunched: recorded.launched } : {}),
      ...(live ? {} : { resumeGap: named.length > 1 ? 'many' as const : held ? 'held' as const : 'none' as const }),
    };
  }
  // A record with no process identity cannot prove its pane. A bare shell or another model is
  // reported, with the repair that works, and is not closed and not launched again.
  const hold = unidentifiedHold(team, seat, recorded, processes, screenOf);
  if (hold) return { ...planned, stage: recorded.stage, unidentifiedHold: hold };
  const dialogClose = (pane: string, paneProcesses: PaneProcesses | null): boolean => {
    if (callerSeat === seat.name || isLeadSeat(team, seat.name)) return false;
    const entry = agents?.find((agent) => agent.pane === pane);
    return featureDialogClose({
      screen: screenOf(pane),
      cli: seat.cli,
      launched: recorded?.launched,
      processes: paneProcesses,
      foreground: foregroundOf(pane),
      liveSession: entry?.session,
      recordedSession: continuitySession ?? undefined,
      status: entry?.status,
    });
  };
  // The host can bring a restored seat back on another pane. Its recorded pane is gone, so the
  // recorded process identity proves nothing; the pane the host names for the seat is the seat
  // only while its live agent session is the recorded conversation itself. A pane that cannot be
  // tied that way, or a name the host lists twice, is a doubt: nothing is closed and nothing is
  // launched. Proven, the record moves to that pane: a free drifted model is repaired there, a
  // running one is left, a matching one is adopted with the pids the pane holds now.
  // A pane the host no longer lists is missing only when nothing runs on it: a live process on
  // the recorded pane (listed or not) is the doubt below, never a replacement.
  const paneListed = recorded.pane !== undefined && known.some((agent) => agent.pane === recorded.pane);
  const recordedGone = !paneListed
    && Object.hasOwn(processes, seat.name)
    && (processes[seat.name] ?? null) === null;
  const moved = asked && recordedGone && recorded.stage === 'ready' && recorded.launched && recorded.pane !== undefined && recorded.workspace !== undefined
    ? { pane: recorded.pane, workspace: recorded.workspace, named: known.filter((agent) => agent.name === seat.name) }
    : null;
  if (moved !== null) {
    const { pane: movedPane, workspace: movedWorkspace, named } = moved;
    const next = launchedIdentity(movedProcesses[seat.name] ?? null);
    const working = (agent: HerdrAgent): boolean => {
      if (agent.status === 'working') return true;
      const text = screenOf(agent.pane);
      return text != null && text !== '' && readScreen(seat.cli, text).kind === 'working';
    };
    if (named.length === 0) {
      // The pane is gone and no name survived. A recorded conversation is resumed on a fresh
      // pane when the launch line can carry it — never replaced by a blank one — and the
      // replaced pane is named only on that path: a record with no conversation to protect
      // takes the ordinary fresh launch, with no notice about a pane nothing was resumed from.
      // A CLI with no measured resume form takes that same fresh launch: the pane is already
      // empty, so nothing live is closed. A line that names another conversation, or resumes
      // without naming one, still stops before anything is launched. The recorded workspace,
      // when the host still lists it, is closed only after the seat is ready on its replacement
      // (`plan.ts`'s close-leftover step), never before it: this reading only says the host
      // listed it then, and the close re-reads everything itself.
      if (continuitySession === null) return planned;
      // The pane is already gone. A CLI with no resume form starts fresh from its recorded
      // line: nothing live is closed. A line that names another conversation still refuses.
      if (paneHasNoCli(processes[seat.name] ?? null) && noMeasuredResumeForm(planned, continuitySession)) {
        return { ...planned, freshStart: FRESH_START };
      }
      const resumeHold = uncarryableResume(planned, continuitySession);
      if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
      const leftWorkspace = workspaces?.some((item) => item.id === movedWorkspace) ? movedWorkspace : undefined;
      return {
        ...planned,
        replacedPane: movedPane,
        resume: continuitySession,
        ...(leftWorkspace ? { closeLeftover: { pane: movedPane, workspace: leftWorkspace } } : {}),
      };
    }
    const candidate = named.length === 1 ? named[0] : undefined;
    const tied = candidate !== undefined
      && continuitySession !== null
      && candidate.session !== undefined
      && candidate.session !== ''
      && candidate.session === continuitySession;
    if (!tied) {
      const why = named.length > 1
        ? 'its recorded pane is gone and more than one agent in the terminal host is named for it; nothing closed'
        : 'its recorded pane is gone and the pane naming this seat cannot be tied to its recorded conversation; nothing closed';
      return {
        ...planned,
        stage: 'ready',
        sessionDoubt: why,
        ...(named.some(working) ? { doubtWorking: true } : {}),
      };
    }
    if (candidate !== undefined && next === null) {
      return {
        ...planned,
        stage: 'ready',
        sessionDoubt: 'its recorded pane is gone and the pane naming this seat gives no process identity; nothing closed',
        ...(working(candidate) ? { doubtWorking: true } : {}),
      };
    }
    if (candidate !== undefined && next !== null) {
      const movedRecord = { ...recorded, pane: candidate.pane, workspace: candidate.workspace || movedWorkspace };
      if (recorded.launched && seat.cli === 'codex' && dialogClose(candidate.pane, movedProcesses[seat.name] ?? null)) {
        const resumeHold = uncarryableResume(planned, continuitySession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return { ...planned, repair: { pane: candidate.pane, workspace: movedRecord.workspace,
          launched: recorded.launched, cli: seat.cli, dialog: true, session: continuitySession }, resume: continuitySession };
      }
      const drift = modelDrift(team, seat, movedRecord, known, processes, screenOf, owner, registry ?? seat, true, callerSeat);
      if (drift.kind === 'refuse') return { ...planned, stage: 'ready', driftRefused: drift.detail };
      if (drift.kind === 'cycle') {
        const resumeHold = uncarryableResume(planned, continuitySession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        // The seat relaunches where the host moved it; the workspace it left closes after the
        // replacement is ready, never before, and only from a fresh reading.
        const vacated = vacatedWorkspace(workspaces, movedWorkspace, movedRecord.workspace, movedPane);
        return {
          ...planned,
          repair: {
            pane: candidate.pane,
            workspace: movedRecord.workspace,
            launched: next,
            cli: seat.cli,
            drift: { way: drift.way },
          },
          resume: continuitySession,
          ...(vacated === undefined ? {} : { sweep: vacated }),
        };
      }
      if (drift.kind === 'hold') return { ...planned, stage: 'ready', driftHold: drift.detail };
      const vacated = vacatedWorkspace(workspaces, movedWorkspace, movedRecord.workspace, movedPane);
      // Moved by the host and resumed bare: a launcher seat lost what its launcher sets, a Codex
      // seat lost its managed endpoint. Relaunched where the host moved it, carrying the
      // conversation; a working, unsent or dialog pane is held and said.
      const movedEndpointGone = endpointRelaunch(seat, movedRecord, planned.launch);
      if (recorded.launched && (restoredBypassesLauncher(effectiveSeatOf(seat, planned)) || movedEndpointGone)) {
        const held = replacedScreenRefusal(seat, candidate.pane, screenOf, candidate.status);
        if (held) {
          return {
            ...planned,
            stage: 'ready',
            sessionDoubt: held.why,
            ...(held.working ? { doubtWorking: true } : {}),
          };
        }
        const resumeHold = uncarryableResume(planned, continuitySession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return {
          ...planned,
          pane: candidate.pane,
          workspace: movedRecord.workspace,
          // The identity the record proves, not the one the pane holds now: execution re-proves
          // the host's replacement of that recorded process before it types anything.
          repair: {
            pane: candidate.pane,
            workspace: movedRecord.workspace,
            launched: recorded.launched,
            cli: seat.cli,
            ownLine: { session: continuitySession, ...(movedEndpointGone ? { endpoint: true } : { launcherBypass: true }) },
          },
          resume: continuitySession,
          ...(vacated === undefined ? {} : { sweep: vacated }),
        };
      }
      return {
        ...planned,
        stage: 'ready',
        restored: {
          launched: next,
          session: continuitySession,
          detail: restoredDetail({ ...seat, model: registry?.model ?? seat.model, version: registry?.version ?? seat.version }, movedRecord, screenOf),
          pane: candidate.pane,
          workspace: movedRecord.workspace,
        },
        ...(vacated === undefined ? {} : { sweep: vacated }),
      };
    }
  }
  // The pane is the seat only while the process team launched is still in it: a pane that runs
  // no CLI, or one whose process is not the recorded one, is not the seat. Its workspace is
  // closed without input and the seat is launched fresh — the stage it stopped at is not
  // resumed. No workspace recorded, no close to make: the seat is left as it is. The close
  // itself reads the terminal host again, immediately before it (`execute.ts`), so this
  // reading only decides that the seat needs repair, never that its recorded workspace is
  // still its own.
  const verdict = seatProcessVerdict(recorded.launched, processes[seat.name] ?? null);
  const onRecordedPane = recorded.pane
    ? known.find((agent) => agent.name === seat.name && agent.pane === recorded.pane)
    : undefined;
  const continuity = replacedSeat(verdict, {
    asked,
    namedOnPane: Boolean(onRecordedPane),
    recordedSession: continuitySession ?? undefined,
    liveSession: onRecordedPane?.session,
  });
  if (recorded.pane && recorded.workspace && recorded.launched && seat.cli === 'codex' && dialogClose(recorded.pane, processes[seat.name] ?? null)) {
    const resumeHold = continuitySession === null ? undefined : uncarryableResume(planned, continuitySession);
    if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
    return {
      ...planned,
      stage: undefined,
      pane: undefined,
      workspace: undefined,
      repair: {
        pane: recorded.pane,
        workspace: recorded.workspace,
        launched: recorded.launched,
        cli: seat.cli,
        dialog: true,
        ...(continuitySession === null ? {} : { session: continuitySession }),
      },
      ...(continuitySession === null ? {} : { resume: continuitySession }),
    };
  }
  const restoredSession = continuity === 'restored' ? continuitySession : null;
  // A program is in front and its agent session is the one the records bind. The pids changed;
  // the seat did not. Nothing is closed, and the record takes the pids the pane holds now.
  if (restoredSession !== null && recorded.pane && recorded.workspace && recorded.launched) {
    const next = launchedIdentity(processes[seat.name] ?? null);
    if (next) {
      // The expected side is the signed record where there is one, and the file it was declared
      // from otherwise: a restored seat the host brought back on another model is repaired too.
      const drift = modelDrift(team, seat, recorded, known, processes, screenOf, owner, registry ?? seat, true, callerSeat);
      if (drift.kind === 'refuse') return { ...planned, stage: 'ready', driftRefused: drift.detail };
      if (drift.kind === 'cycle') {
        // A proven conversation this seat's own launch line cannot carry stops the repair before
        // its close: the conversation would not come back. The line checked is the one the
        // repair would run — the record's launch, not the line the file was declared with.
        const resumeHold = uncarryableResume(planned, restoredSession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return {
          ...planned,
          repair: {
            pane: recorded.pane,
            workspace: recorded.workspace,
            launched: next,
            cli: seat.cli,
            drift: { way: drift.way },
          },
          // The pane's live agent is the recorded conversation (`restored`): the relaunch through
          // the record's launch resumes it, whether or not the state copy names it.
          resume: restoredSession,
        };
      }
      if (drift.kind === 'hold') return { ...planned, stage: 'ready', driftHold: drift.detail };
      // The structural proof, never screen text: this branch is a pane whose process is not the
      // one team launched (the host restored it), and the seat's line runs a launcher that sets
      // what the CLI needs (an endpoint, a key) and then execs it. A host restore resumes the
      // bare CLI, so the launcher's settings are gone (17 Nov: every DeepSeek turn failed on the
      // model). It is exited in place and launched again from its own line, carrying the
      // conversation; a working, unsent or dialog pane is held and said, and execution re-proves
      // both conditions before any key.
      if (recorded.pane && restoredBypassesLauncher(effectiveSeatOf(seat, planned))) {
        const held = replacedScreenRefusal(seat, recorded.pane, screenOf, onRecordedPane?.status);
        if (held) {
          return {
            ...planned,
            stage: 'ready',
            sessionDoubt: held.why,
            ...(held.working ? { doubtWorking: true } : {}),
          };
        }
        const resumeHold = uncarryableResume(planned, restoredSession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return {
          ...planned,
          pane: recorded.pane,
          workspace: recorded.workspace,
          repair: {
            pane: recorded.pane,
            workspace: recorded.workspace,
            launched: recorded.launched,
            cli: seat.cli,
            ownLine: { session: restoredSession, launcherBypass: true },
          },
          resume: restoredSession,
        };
      }
      // The record declares the channel and nothing is answering. An idle pane is exited in
      // place and launched again from that line; a working, unsent, or dialog pane stays.
      if (
        channelQuiet
        && recorded.pane
        && !restorePaneBusy(seat.cli, screenOf(recorded.pane), onRecordedPane?.status)
      ) {
        const resumeHold = uncarryableResume(planned, restoredSession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return {
          ...planned,
          pane: recorded.pane,
          workspace: recorded.workspace,
          repair: {
            pane: recorded.pane,
            workspace: recorded.workspace,
            launched: recorded.launched,
            cli: seat.cli,
            ownLine: { session: restoredSession },
          },
          resume: restoredSession,
        };
      }
      // The recorded managed endpoint died, or the seat is live with no usable record: the
      // pane's CLI is not the seat's running form any more. It is exited in place and the seat
      // is launched again there through its own line — the launch starts a fresh endpoint and
      // attaches to it — carrying the conversation this proof names where the line can. A live
      // endpoint, or a reading this build cannot take, leaves the pane adopted as it is.
      if (endpointRelaunch(seat, recorded, planned.launch)) {
        const held = replacedScreenRefusal(seat, recorded.pane, screenOf, onRecordedPane?.status);
        if (held) {
          return {
            ...planned,
            stage: 'ready',
            sessionDoubt: held.why,
            ...(held.working ? { doubtWorking: true } : {}),
          };
        }
        const resumeHold = uncarryableResume(planned, restoredSession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return {
          ...planned,
          pane: recorded.pane,
          workspace: recorded.workspace,
          repair: {
            pane: recorded.pane,
            workspace: recorded.workspace,
            launched: recorded.launched,
            cli: seat.cli,
            ownLine: { session: restoredSession, endpoint: true },
          },
          resume: restoredSession,
        };
      }
      return {
        ...planned,
        stage: 'ready',
        restored: {
          launched: next,
          session: restoredSession,
          detail: restoredDetail({ ...seat, model: registry?.model ?? seat.model, version: registry?.version ?? seat.version }, recorded, screenOf),
          // The pane and workspace the seat holds now: `up` paints both sidebar lines there.
          pane: onRecordedPane?.pane ?? recorded.pane,
          workspace: onRecordedPane?.workspace || recorded.workspace,
        },
      };
    }
  }
  // The host restored the pane and cleared the name: the record's place still holds a process,
  // and the proof says whether the program there is the seat's own. Adoption renames the pane
  // back and records the identity it holds now — no launch, no typing, no close, and no
  // `team register` call, so the root gate keeps that command the owner's walk. It never closes,
  // so the drift reading (which decides closes) is not consulted here; the next `up` reads the
  // seat as the record's own and handles a drift the way it always does.
  let restoreRefusal: string | undefined;
  if (
    recorded.pane && recorded.workspace && recorded.launched && continuitySession !== null
    && agents !== null && !agents.some((agent) => agent.pane === recorded.pane)
  ) {
    const match = restoredPaneByConversation({
      home,
      session,
      seat: seat.name,
      cli: seat.cli,
      recordedPane: recorded.pane,
      recordedSession: continuitySession,
      agents,
      foreground: foregroundOf,
      processes: processOf,
    });
    if (match && seat.cli === 'codex' && dialogClose(match.pane, processOf(match.pane))) {
      const resumeHold = uncarryableResume(planned, continuitySession);
      if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
      return {
        ...planned,
        stage: undefined,
        pane: undefined,
        workspace: undefined,
        repair: {
          pane: match.pane,
          workspace: match.workspace,
          launched: recorded.launched,
          cli: seat.cli,
          dialog: true,
          session: continuitySession,
        },
        resume: continuitySession,
      };
    }
    const next = match === null ? null : launchedIdentity(processOf(match.pane));
    const matchedStatus = match === null ? undefined : agents.find((agent) => agent.pane === match.pane)?.status;
    if (match && next && channelQuiet && !restorePaneBusy(seat.cli, screenOf(match.pane), matchedStatus)) {
      const resumeHold = uncarryableResume(planned, continuitySession);
      if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
      return {
        ...planned,
        pane: match.pane,
        workspace: match.workspace,
        repair: {
          pane: match.pane,
          workspace: match.workspace,
          launched: recorded.launched,
          cli: seat.cli,
          ownLine: { session: continuitySession },
        },
        resume: continuitySession,
      };
    }
    if (match && next) {
      return {
        ...planned,
        stage: 'ready',
        adopted: {
          pane: match.pane,
          workspace: match.workspace,
          recordedLaunched: recorded.launched,
          launched: next,
          via: 'session',
          sentence: 'its conversation is the one the record names',
          session: continuitySession,
        },
      };
    }
  }
  // A record that stopped at `launched` or `named` before the restart is not a launch record
  // the proof below re-ties, but a pane holding its own recorded conversation is still the seat:
  // adopted on the strong proof alone, never relaunched beside itself.
  if (verdict === 'replaced' && recorded.stage !== 'ready' && recorded.pane && recorded.workspace && recorded.launched && continuitySession !== null) {
    const unready = unreadyRestoreProof({
      seat,
      recorded,
      agents,
      process: processes[seat.name] ?? null,
      foreground: foregroundOf(recorded.pane),
      recordedSession: continuitySession,
      screen: screenOf(recorded.pane),
    });
    const next = unready === null ? null : launchedIdentity(processes[seat.name] ?? null);
    // The proof says the pane is the seat, but a host restore runs the bare CLI (a process team
    // did not launch): a launcher seat lost what its launcher sets, and a Codex seat lost its managed endpoint (its control socket
    // is gone, so every push leg answers ENOENT: material's operator after the 17 Nov restart).
    // Either is exited in place and launched again from its own line, carrying the conversation.
    const endpointGone = unready !== null && next !== null && endpointRelaunch(seat, recorded, planned.launch);
    if (unready !== null && next !== null && (restoredBypassesLauncher(effectiveSeatOf(seat, planned)) || endpointGone)) {
      const held = replacedScreenRefusal(seat, recorded.pane, screenOf, agents?.find((agent) => agent.pane === recorded.pane)?.status);
      if (held) {
        return {
          ...planned,
          stage: 'ready',
          sessionDoubt: held.why,
          ...(held.working ? { doubtWorking: true } : {}),
        };
      }
      const resumeHold = uncarryableResume(planned, continuitySession);
      if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
      return {
        ...planned,
        pane: recorded.pane,
        workspace: recorded.workspace,
        repair: {
          pane: recorded.pane,
          workspace: recorded.workspace,
          launched: recorded.launched,
          cli: seat.cli,
          ownLine: { session: continuitySession, ...(endpointGone ? { endpoint: true } : { launcherBypass: true }) },
        },
        resume: continuitySession,
      };
    }
    if (unready !== null && next !== null) {
      return {
        ...planned,
        stage: 'ready',
        adopted: {
          pane: recorded.pane,
          workspace: recorded.workspace,
          recordedLaunched: recorded.launched,
          launched: next,
          via: 'session',
          sentence: unready.sentence,
          session: continuitySession,
          unready: recorded.stage ?? 'launched',
        },
      };
    }
  }
  // A record that stopped before ready with no conversation on either side (a CLI that reports no
  // id, such as agy): the strong proof has nothing to compare, and the weak one never adopts an
  // unready record on its own. The seat's own worktree is the place evidence that stands in for
  // the id: the pane's folder inside this seat's worktree and no other seat's, no other record
  // naming the pane, the declared CLI alone in its workspace at an idle prompt. A seat that needs
  // a relaunch (a launcher, a dead endpoint) is left to the paths that relaunch it.
  if (verdict === 'replaced' && recorded.stage !== 'ready' && recorded.pane && recorded.workspace && recorded.launched
    && continuitySession === null && conversationAbsent(home, root, session, seat, recorded) && restoreWorktree !== undefined
    && !restoredBypassesLauncher(effectiveSeatOf(seat, planned)) && !endpointRelaunch(seat, recorded, planned.launch)) {
    const entry = agents?.find((agent) => agent.pane === recorded.pane);
    const proof = entry !== undefined && (entry.session === undefined || entry.session === '')
      && paneInOwnWorktree(entry.cwd, restoreWorktree)
      ? restoreProof({
          seat,
          recorded: { stage: 'ready', pane: recorded.pane, workspace: recorded.workspace, launched: recorded.launched },
          agents,
          process: processes[seat.name] ?? null,
          foreground: foregroundOf(recorded.pane),
          recordedSession: undefined,
          screen: screenOf(recorded.pane),
        })
      : null;
    const next = proof?.kind === 'cli' ? launchedIdentity(processes[seat.name] ?? null) : null;
    if (proof?.kind === 'cli' && next !== null) {
      return {
        ...planned,
        stage: 'ready',
        adopted: {
          pane: recorded.pane,
          workspace: recorded.workspace,
          recordedLaunched: recorded.launched,
          launched: next,
          via: 'cli',
          sentence: `${proof.sentence}, in the seat's own worktree`,
          unready: recorded.stage ?? 'launched',
          worktreeProof: true,
        },
      };
    }
  }
  if (verdict === 'replaced' && recorded.pane && recorded.workspace && recorded.launched) {
    const proof = restoreProof({
      seat,
      recorded,
      agents,
      process: processes[seat.name] ?? null,
      foreground: foregroundOf(recorded.pane),
      recordedSession: continuitySession ?? undefined,
      screen: screenOf(recorded.pane),
      ...(restoreWorktree === undefined ? {} : { worktree: restoreWorktree }),
    });
    // A conversation the pane moved to inside the seat's own worktree is the one the record takes,
    // and the one a relaunch resumes.
    const provenSession = proof.kind === 'session' ? proof.rebound?.to ?? continuitySession : null;
    const live = effectiveSeatOf(seat, planned);
    const paneStatus = known.find((agent) => agent.pane === recorded.pane)?.status;
    const text = screenOf(recorded.pane);
    const shown = text != null && text !== '' && canShowModel(live) && live.version
      ? seatModel(live, text)
      : null;
    const declared = live.version ? { model: live.model, version: live.version } : null;
    const differs = declared !== null && (
      (shown !== null && modelDiffers(shown, declared))
      || restoredModelUnread(live, text, declared)
    );
    const why = proof.kind === 'none' ? null : restoreRelaunch({
      seat: live,
      proof,
      screen: text,
      status: paneStatus,
      modelDiffers: differs,
      channelQuiet,
      ...(recorded.launch_line === undefined ? {} : { recordedLaunch: recorded.launch_line }),
    });
    if (proof.kind === 'none') {
      restoreRefusal = proof.why;
    } else if (why === 'busy-line') {
      // A launcher or a model that is not the record's, on a pane that is working, unsent, or
      // in a dialog: nothing is typed. The working and unsent sentences stay the ones the close
      // used to give.
      const held = replacedScreenRefusal(seat, recorded.pane, screenOf, paneStatus);
      return {
        ...planned,
        stage: 'ready',
        sessionDoubt: held?.why ?? 'its pane holds a dialog; nothing closed',
        ...(held?.working ? { doubtWorking: true } : {}),
      };
    } else if (why !== null) {
      // The bare CLI, another model, or a channel the record declares and nothing is answering:
      // exit in place and launch the recorded line again. The resume id rides that command. It
      // is not written into the stored launch line. A conversation that line cannot carry stops
      // the relaunch before any key is typed.
      const proven = provenSession ?? null;
      const resumeHold = proven === null ? undefined : uncarryableResume(planned, proven);
      if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
      const resumed = provenResume(planned, proven);
      const recordedLine = recorded.launch_line;
      const launch = why === 'channel' && recordedLine !== undefined && !channelLaunchEnabled(planned.launch) && channelLaunchEnabled(recordedLine)
        ? recordedLine
        : planned.launch;
      return {
        ...planned,
        launch,
        pane: recorded.pane,
        workspace: recorded.workspace,
        repair: {
          pane: recorded.pane,
          workspace: recorded.workspace,
          launched: recorded.launched,
          cli: seat.cli,
          ownLine: proven === null ? {} : { session: proven, ...reboundOf(proof) },
        },
        ...resumed,
      };
    } else if ((proof.kind === 'session' || proof.kind === 'cli') && endpointRelaunch(seat, recorded, planned.launch)) {
      // A Codex seat whose recorded managed endpoint died, or that is live with no usable
      // record, is not adopted on the endpoint it lost: the CLI is exited in place and the
      // seat's own launch line runs there, starting a fresh endpoint and attaching to it. The
      // weak (`cli`) proof is enough — the
      // exit is for the endpoint, not for a conversation — and the strong one carries its
      // conversation. The pane guards are item 7's own: a working or unsent pane is held before
      // any key is typed, and a line that cannot carry a proven conversation stops here.
      const held = replacedScreenRefusal(seat, recorded.pane, screenOf, known.find((agent) => agent.pane === recorded.pane)?.status);
      if (held) {
        return {
          ...planned,
          stage: 'ready',
          sessionDoubt: held.why,
          ...(held.working ? { doubtWorking: true } : {}),
        };
      }
      const proven = provenSession ?? null;
      const resumeHold = proven === null ? undefined : uncarryableResume(planned, proven);
      if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
      return {
        ...planned,
        pane: recorded.pane,
        workspace: recorded.workspace,
        repair: {
          pane: recorded.pane,
          workspace: recorded.workspace,
          launched: recorded.launched,
          cli: seat.cli,
          ownLine: { ...(proven === null ? {} : { session: proven, ...reboundOf(proof) }), endpoint: true },
        },
        ...provenResume(planned, proven),
      };
    } else {
      const next = launchedIdentity(processes[seat.name] ?? null);
      if (next) {
        return {
          ...planned,
          stage: 'ready',
          adopted: {
            pane: recorded.pane,
            workspace: recorded.workspace,
            // The launch's own identity, which the execute re-reads the world against — a proof
            // run against the identity the pane holds now would read its own adoption as `same`.
            recordedLaunched: recorded.launched,
            launched: next,
            via: proof.kind,
            sentence: proof.sentence,
            ...(provenSession !== null && provenSession !== undefined ? { session: provenSession } : {}),
            ...(proof.kind === 'session' && proof.rebound !== undefined ? { rebound: proof.rebound } : {}),
          },
        };
      }
    }
  }
  // A program is in front and the session cannot be shown. Leave the record. Do not close.
  // A working or unsent screen keeps the refusal the close used to give.
  if (continuity === 'doubt' && recorded.workspace && recorded.pane && recorded.launched) {
    const held = replacedScreenRefusal(seat, recorded.pane, screenOf, onRecordedPane?.status);
    // The proof's own reason replaces the generic sentence when it says something specific; a
    // working or unsent screen keeps the refusal the close used to give.
    const refusal = held?.why ?? restoreRefusal;
    return {
      ...planned,
      stage: recorded.stage,
      sessionDoubt: refusal ?? 'its pane holds a process this record cannot tie to the launch',
      ...(held?.working ? { doubtWorking: true } : {}),
    };
  }
  // The shell is in front. The seat's name surviving on the pane does not make it the CLI. The
  // pane is still the seat's own, at its shell: the launch line runs there, and nothing is
  // created or closed. The live run re-reads the pane and its workspace immediately before the
  // launch (`execute.ts`), and a changed reading leaves the seat out with nothing launched.
  if (verdict === 'gone' && recorded.workspace && recorded.pane && recorded.launched) {
    // A Grok or Cursor pane started in a folder that is not the seat's own folder today (a seat
    // whose cwd moved since, such as out of the lobby) cannot take the seat's line in place: its
    // start folder is refused for that CLI. The seat is repaired in a new workspace instead,
    // as `team restart` does; the old one is closed.
    const startsElsewhere = (seat.cli === 'grok' || seat.cli === 'cursor') && seat.cwd !== '.'
      && recorded.start_cwd !== undefined && resolve(root, seat.cwd) !== recorded.start_cwd;
    // A seat with no live process here is not this session's to relaunch when its agent record
    // stands in another session's pane: the registry's reach names the pane a send resolves, so
    // a launch here would write this session's pane over a seat another session still holds —
    // the same record the address pass refuses to refresh. Nothing is closed, typed into or
    // recorded; the run names the conflict and leaves the seat to that session.
    const elsewhere = findAgent(home, { team: teamIdOf(root), seat: seat.name });
    if (elsewhere !== null && elsewhere.reach.session !== session) {
      return {
        ...planned,
        stage: recorded.stage,
        sessionDoubt: `its agent record names ${elsewhere.reach.pane === null ? 'no pane' : `pane ${elsewhere.reach.pane}`} in session ${elsewhere.reach.session}, not this one; this run leaves the seat to that session`,
      };
    }
    // The shell is alone. A recorded conversation this CLI cannot carry is a fresh start in
    // this same pane, with no resume id. A line that names another conversation, or resumes
    // without naming one, keeps that refusal and nothing runs — the line this repair would
    // launch, and the recorded line when it differs, each compared with the conversation the
    // records name.
    const registrySession = elsewhere !== null
      && elsewhere.reach.session === session
      && typeof elsewhere.reach.agent_session === 'string'
      && elsewhere.reach.agent_session !== ''
      ? elsewhere.reach.agent_session
      : null;
    const stateSession = typeof recorded.agent_session === 'string' && recorded.agent_session !== ''
      ? recorded.agent_session
      : null;
    const recordedConversation = continuitySession ?? registrySession ?? stateSession;
    if (recordedConversation !== null) {
      if (
        continuitySession !== null
        && paneHasNoCli(processes[seat.name] ?? null)
        && noMeasuredResumeForm(planned, recordedConversation)
      ) {
        return {
          ...planned,
          repair: { pane: recorded.pane, workspace: recorded.workspace, launched: recorded.launched, cli: seat.cli, ...(startsElsewhere ? {} : { reuse: true }) },
          freshStart: FRESH_START,
        };
      }
      const lines = recorded.launch_line !== undefined && recorded.launch_line !== planned.launch
        ? [planned.launch, recorded.launch_line]
        : [planned.launch];
      for (const line of lines) {
        const named = namedResumeTarget(seat.cli, line);
        if (named !== null && named !== recordedConversation) {
          const resumeHold = uncarryableResume(
            { name: seat.name, cli: seat.cli, launch: line },
            recordedConversation,
          );
          if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        }
      }
    }
    return {
      ...planned,
      repair: { pane: recorded.pane, workspace: recorded.workspace, launched: recorded.launched, cli: seat.cli, ...(startsElsewhere ? {} : { reuse: true }) },
    };
  }
  const named = known.find((agent) => agent.name === seat.name);
  const onPane = recorded.pane ? known.some((agent) => agent.pane === recorded.pane) : false;
  if (recorded.stage === 'ready') {
    if (named || onPane) {
      const drift = modelDrift(team, seat, recorded, known, processes, screenOf, owner, registry ?? seat, false, callerSeat);
      // A drift this run must not close at all — its own seat or a lead — keeps the ready
      // record, closes nothing, and is reported with the way the file itself gives.
      if (drift.kind === 'refuse') return { ...planned, stage: 'ready', driftRefused: drift.detail };
      // The pane's own agent names the conversation the records bind: a relaunch may resume it,
      // even where the state copy names no id. A pane naming another session proves nothing.
      // The entry is the seat's by its place: a restore clears the name it was given, so an
      // entry with no name on the recorded pane is still the seat's, and the conversation it
      // reports is the record's. Only an entry named for another seat is not this seat's.
      const paneEntry = recorded.pane
        ? known.find((agent) => agent.pane === recorded.pane && (agent.name === null || agent.name === seat.name))
        : undefined;
      const provenSession = continuitySession !== null
        && paneEntry?.session !== undefined
        && paneEntry.session !== ''
        && paneEntry.session === continuitySession
        ? continuitySession
        : undefined;
      if (drift.kind === 'cycle' && recorded.pane && recorded.workspace && recorded.launched) {
        // The line checked is the one the repair would run — the record's launch where there is
        // one — so a record naming another conversation is refused before the close.
        const resumeHold = provenSession === undefined ? undefined : uncarryableResume(planned, provenSession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return {
          ...planned,
          repair: {
            pane: recorded.pane,
            workspace: recorded.workspace,
            launched: recorded.launched,
            cli: seat.cli,
            drift: { way: drift.way },
          },
          ...(provenSession === undefined ? {} : { resume: provenSession }),
        };
      }
      if (drift.kind === 'hold') return { ...planned, stage: 'ready', driftHold: drift.detail };
      if (
        verdict === 'same'
        && recorded.pane
        && recorded.workspace
        && recorded.launched
        && paneEntry !== undefined
        && callerSeat !== seat.name
        && endpointRelaunch(seat, recorded, planned.launch)
      ) {
        const held = replacedScreenRefusal(seat, recorded.pane, screenOf, paneEntry.status);
        if (held) {
          return {
            ...planned,
            stage: 'ready',
            sessionDoubt: held.why,
            ...(held.working ? { doubtWorking: true } : {}),
          };
        }
        const resumedSession =
          provenSession ?? (paneEntry.session === undefined && continuitySession !== null ? continuitySession : undefined);
        const resumeHold = resumedSession === undefined ? undefined : uncarryableResume(planned, resumedSession);
        if (resumeHold) return { ...planned, stage: 'ready', resumeHold };
        return {
          ...planned,
          pane: recorded.pane,
          workspace: recorded.workspace,
          repair: {
            pane: recorded.pane,
            workspace: recorded.workspace,
            launched: recorded.launched,
            cli: seat.cli,
            ownLine: { ...(provenSession === undefined ? {} : { session: provenSession }), endpoint: true },
          },
          ...(resumedSession === undefined ? {} : { resume: resumedSession }),
        };
      }
      // A ready seat whose own launched process still runs on its recorded pane, in its recorded
      // workspace, but whose host name is gone (a host restore drops names; `team status` reads
      // it `wrong name`): the pane is renamed back, by the adoption's own proof run again at
      // execution with the recorded process accepted. Nothing is launched, typed or closed. A
      // pane named for anything else is not this seat's to rename.
      if (named === undefined && verdict === 'same' && recorded.pane && recorded.workspace && recorded.launched
        && paneEntry !== undefined && paneEntry.name === null) {
        const proof = restoreProof({
          seat,
          recorded: { stage: 'ready', pane: recorded.pane, workspace: recorded.workspace, launched: recorded.launched },
          agents,
          process: processes[seat.name] ?? null,
          foreground: foregroundOf(recorded.pane),
          recordedSession: continuitySession ?? undefined,
          screen: screenOf(recorded.pane),
          allowSame: true,
          // A conversation the CLI moved to in the seat's own worktree is still this seat's: a
          // Codex `resume` reports a new thread id (tester-codex, floor, 2026-11-28).
          ...(restoreWorktree === undefined ? {} : { worktree: restoreWorktree }),
        });
        const next = launchedIdentity(processes[seat.name] ?? null);
        if (proof.kind !== 'none' && next !== null) {
          return {
            ...planned,
            stage: 'ready',
            pane: recorded.pane,
            workspace: recorded.workspace,
            adopted: {
              pane: recorded.pane,
              workspace: recorded.workspace,
              recordedLaunched: recorded.launched,
              launched: next,
              via: proof.kind,
              sentence: `its host name was gone and its own launched process still runs there; ${proof.sentence}`,
              sameProcess: true,
              ...(proof.kind === 'session' && continuitySession !== null ? { session: continuitySession } : {}),
            },
          };
        }
        // The proof refused: said, never a silent "nothing was run". The record stays ready and
        // nothing is renamed, launched, typed or closed.
        if (proof.kind === 'none') {
          return {
            ...planned,
            stage: 'ready',
            pane: recorded.pane,
            workspace: recorded.workspace,
            unidentifiedHold: `its host name is gone from ${recorded.pane}, where its own launched process still runs, and the pane was not renamed back: ${proof.why} (team up --rebind ${seat.name} names it and records its conversation where its process proves it)`,
          };
        }
      }
      const listed = named ?? known.find((agent) => agent.pane === recorded.pane);
      return {
        ...planned,
        stage: 'ready',
        ...(listed ? { pane: listed.pane, workspace: listed.workspace } : {}),
        ...restartNote(team, seat, recorded, home, root, session, worktree),
      };
    }
    // Nothing the host lists is the seat, and its launch's own process still runs on its pane: a live
    // CLI is never launched beside.
    if (verdict === 'same' && recorded.pane && recorded.workspace) {
      return {
        ...planned,
        stage: 'ready',
        pane: recorded.pane,
        workspace: recorded.workspace,
        unidentifiedHold: `its launched process still runs in pane ${recorded.pane}, which the host lists as no agent; nothing launched beside it (look at the pane)`,
      };
    }
    return planned;
  }
  // A record that never reached ready while the very process its launch started still runs on
  // its pane (a CLI herdr does not detect never shows the prompt the launch waits for): that pane
  // is not a shell to type the launch line into. The seat is left out, nothing typed; a restart
  // is the repair. Herdr not listing an agent there proves nothing about the process. A pane
  // herdr does list keeps the launch's own finishing path (its idle wait and rules).
  if (verdict === 'same' && recorded.pane && recorded.workspace && !named && !onPane) {
    return {
      ...planned,
      stage: recorded.stage,
      pane: recorded.pane,
      workspace: recorded.workspace,
      agentLive: true,
      liveHold: `its launched process still runs in pane ${recorded.pane} but never reached ready; nothing typed into it (look at the pane: close it by hand, then run this again)`,
    };
  }
  const workspaceLive =
    recorded.workspace && workspaces ? workspaces.some((workspace) => workspace.id === recorded.workspace) : null;
  const live = Boolean(named || onPane || workspaceLive);
  if (!live) return planned;
  return {
    ...planned,
    stage: recorded.stage,
    pane: recorded.pane,
    workspace: recorded.workspace,
    agentLive: Boolean(named || onPane),
  };
}

// What a ready seat this `up` leaves as it is needs: a process team it never recorded (a launch
// from before identities were), repaired in place by `team register <seat>`; or a start outside
// the team's lobby (an old release's start), repaired by a relaunch — one seat at a time, or the
// whole team for a seat the file names as its orchestrator or operator. The skip line says which.
/** The restored seat's detail. A model that differs from the file is reported and is not closed. */
function restoredDetail(
  seat: Seat,
  recorded: SeatState,
  screenOf: (pane: string) => string | null,
): string {
  const kept = 'restored; left as it is';
  if (!recorded.pane || !seat.version || !canShowModel(seat)) return kept;
  const text = screenOf(recorded.pane);
  if (text == null || text === '') return kept;
  const running = seatModel(seat, text);
  if (!running || !modelDiffers(running, { model: seat.model, version: seat.version })) return kept;
  return `${kept}; its model drifted; left as it is`;
}

function restartNote(
  team: TeamFile,
  seat: Seat,
  recorded: SeatState,
  home: string,
  root: string,
  session: string,
  worktree?: string,
): { restartNote: string } | Record<string, never> {
  const fix = relaunchRepair(team, seat.name, 'plain');
  // The identity a launch predating the record could not write is `team register`'s to write:
  // the seat is ready on its pane, and recording it is one per-seat command — never a
  // whole-team restart for one seat's bookkeeping, and a lead runs it for its own seat too.
  if (!recorded.launched) return { restartNote: `its process was never recorded: run team register ${seat.name} to record it, nothing relaunched` };
  if (!recorded.start_cwd) return {};
  // A Claude channel seat starts in its lobby folder. The cwd on the seat is not that folder,
  // so the note follows the start, not the cwd.
  if (claudeChannelSeat(seat)) {
    const start = seatStart({ ...team, session }, seat, root, home);
    if ('problem' in start || recorded.start_cwd === start.cwd) return {};
    return { restartNote: start.lobby
      ? `a relaunch moves it into the lobby: ${fix}`
      : `a relaunch moves it to its own folder: ${fix}` };
  }
  // Cursor and Grok with "." start in the recorded worktree. A record that already names it
  // needs no note, and a record that names the lobby is moved to that folder, not into the lobby.
  if ((seat.cli === 'grok' || seat.cli === 'cursor') && (seat.cwd === '.' || seat.cwdDefaulted === true) && worktree !== undefined) {
    if (recorded.start_cwd === worktree) return {};
    return { restartNote: `a relaunch moves it to its own folder: ${fix}` };
  }
  // A seat with its own folder is not waiting in the lobby. A relaunch stays there when the
  // record already names it, and otherwise moves to that folder, not into the lobby.
  if (seat.cwd !== '.') {
    const own = resolve(root, seat.cwd);
    if (recorded.start_cwd === own) return {};
    return { restartNote: `a relaunch moves it to its own folder: ${fix}` };
  }
  // A running lead is at home in the lobby or in the project. Either recording is left as it
  // is. Every other seat still outside the lobby is told how to move.
  if (recorded.start_cwd !== lobbyOf(home, root, { ...team, session })) {
    if (isLeadSeat(team, seat.name) && recorded.start_cwd === root) return {};
    return { restartNote: `a relaunch moves it into the lobby: ${fix}` };
  }
  return {};
}

/** A caller who is not the owner and is not named for `up`. Stderr is the word `deny`, and,
 *  when an expired dev-mode declaration is why the gate is quiet, a note line of its own after
 *  it — so the word the page promises is exactly the word, alone on its line. Under `--json` the
 *  same word is the error document, with the contract row of the gate that refused it (`up.deny`
 *  when no gate named one) and the resolver's rule. */
function denyUp(
  out: { stderr(text: string): void },
  io: Io,
  json: boolean,
  id = 'up.deny',
  rule: string | null = 'no-record',
  expiry = '',
): number {
  if (json) refuse(io, true, 'up', { id, message: 'deny', repair: null, rule });
  else {
    out.stderr('deny\n');
    if (expiry !== '') out.stderr(`${expiry}\n`);
  }
  // exit: up.deny
  // exit: up.delegate
  // exit: up.delegate-approval
  // exit: up.delegate-evidence
  // exit: up.delegate-placement
  // exit: up.delegate-command
  // exit: up.grant-another-pane
  // exit: up.grant-approval
  // exit: up.grant-caller
  // exit: up.grant-no-pane
  // exit: up.grant-scope
  return 1;
}

/** The sentence a caller the run does not admit is refused with. One spelling, so the bare
 *  `deny` a real run answers with, the warning dev mode folds it into, and the `! up would
 *  refuse:` line a dry run prints are the same words. The rule is the map's `up` row
 *  (`owner-or-leads`): the owner, or a seat this team's record marks `leads`. */
function placementRefusal(caller: Caller): string {
  return `only the owner or \`leads\` starts the team; this call is ${describeCaller(caller)}`;
}

/** The one command that unblocks a run this caller cannot start: a `leads` seat's own, from its
 *  pane, or the owner's, in this folder from a terminal outside a terminal host session. The
 *  flags the caller named are kept, spelled the way the plan spells a word, so the printed line
 *  is a command that runs. */
function unblockingUpRun(values: { file?: string; session?: string }): string {
  const words = ['team up'];
  if (values.file !== undefined) words.push('--file', shellQuote(values.file));
  if (values.session !== undefined) words.push('--session', shellQuote(values.session));
  return `a \`leads\` seat runs \`${words.join(' ')}\` from its own pane (the owner runs it from this folder, at a terminal outside herdr)`;
}

/** Pulls the dev-mode warnings out of `refusals` and joins them into the one line. */
function devWarningLine(refusals: UpRefusal[], standing: Standing, caller: Caller): string {
  const placement = placementRefusal(caller);
  const kept: UpRefusal[] = [];
  const warnings: string[] = [];
  for (const line of refusals) {
    if (devModeWarning(line.message, standing, placement)) warnings.push(line.message);
    else kept.push(line);
  }
  refusals.splice(0, refusals.length, ...kept);
  return [...new Set(warnings)].join('; ');
}

function devModeWarning(line: string, standing: Standing, placement: string): boolean {
  if (line === placement) return true;
  if (standing.kind === 'verified') return false;
  // A registry read names the team's registry config; a team-file read names the file. Both
  // are the never-approved warning dev mode folds, and neither stays a refusal.
  if (standing.kind === 'none') {
    return line === notInForce(standing) || line === notInForce(standing, 'registry');
  }
  return line === notInForce(standing);
}

/** The notice a run says when the team has no approval record. It is a fact, never a refusal:
 *  the file is what a run acts on, and a run admits without a record in every mode. Its
 *  destination is the inventory's — the "Team change" workflow's step "apply over the file's
 *  digest", the owner's step over the digest — so the notice names that step, which is where a
 *  record is required. */
const NO_APPROVAL_NOTICE =
  'the team has no approval record; the Team change workflow\'s step "apply over the file\'s digest" requires one';

/** The run's refusals, each sentence once, in the order the run reached them: the same cause can
 *  arrive from two readers (the gate and `doctor` both read the approval). */
function uniqueRefusals(refusals: readonly UpRefusal[]): UpRefusal[] {
  const seen = new Set<string>();
  return refusals.filter((refusal) => {
    if (seen.has(refusal.message)) return false;
    seen.add(refusal.message);
    return true;
  });
}

/** The daemon's own entry into this run: the restore sweep calls `runUp` with the run lock
 *  already held and the caller it is judged as. No CLI dispatch passes these. */
export type UpInternal = {
  /** Who the run is judged as. The daemon sweeps a route as its owner; without this the
   *  daemon's own process places as no caller and every admission path would refuse it. */
  caller?: Caller;
  /** The caller holds the session's run lock and releases it; this run neither takes nor
   *  releases it. */
  lockHeld?: boolean;
  /** The run's report, before it returns. The restore sweep folds it into its summary. */
  onReport?(report: Report): void;
  /** The host is closing: stop between seat steps, leaving no seat half-made. */
  isClosing?(): boolean;
  /** No terminal is reading this run: a dialog found at a seat is recorded as waiting for the
   *  owner, neither prompted nor closed. The daemon's restore sweep runs detached and passes
   *  this. */
  nonInteractive?: boolean;
  /** This run is a restore pass. It checks the daemon's watch and bus root and opens no
   *  Watch pane, including when every seat was already in place. */
  restore?: boolean;
  /** Automatic restore may change a seat only while its original recorded pane is proven absent. */
  restoreMissingOnly?: boolean;
  /** Restore-only: the session the caller already checked and holds the run lock for. The run
   *  refuses, before any session read, lock or launch, when its own load of the team names
   *  another, so a team changed between the caller's load and this one never acts under the
   *  wrong lock. A CLI caller cannot provide this. */
  expectedSession?: string;
  /** Restore-only observation of an unchanged load refusal. The sweep may retry it; this
   *  never changes this run's guard or exit, and a CLI caller cannot provide this callback. */
  onLoadDeferred?(input: { reason: string; seat?: string }): void;
  /** The owner page has verified an answer for this exact shell handoff. Claim immediately
   * before the launch effect, under the session and conversation locks. */
  ownerHandoff?: { seat: string; generation: string; claim(): boolean };
  onHandoffHold?(seat: string, reason: string): void;
  onHandoffRestored?(seat: string): void;
};

type UpAllTeamEntry = {
  project: string;
  session: string;
  root: string;
  status: 'ready' | 'dry-run' | 'pending' | 'lock-held' | 'unreadable' | 'refused';
  failed: boolean;
  summary: string;
  restore_summary?: RestoreSweepSummary;
};

function canonicalTeamRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

function holdsTeamRoot(parent: string, child: string): boolean {
  const rel = relative(canonicalTeamRoot(parent), canonicalTeamRoot(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function lastSaidFrom(err: string[], out: string[]): string | undefined {
  const lines = `${err.join('')}\n${out.join('')}`
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const said = lines.at(-1);
  if (said === undefined) return undefined;
  return said.length > 400 ? `${said.slice(0, 397)}...` : said;
}

async function runUpAll(
  args: Args,
  io: Io,
  out: Io,
  sources: UpSources,
  json: boolean,
  dry: boolean,
  noLaunch: boolean,
  jsonNotes: string[],
  stderrLine: (text: string) => void,
): Promise<0 | 1 | 2> {
  const home = sources.home ?? homedir();
  const now = sources.now?.() ?? new Date();
  const refusal = 'only the owner or a lead in development mode runs team up --all';

  if (args.values.general === undefined) {
    const walked = walkCaller(io);
    if (walked.kind === 'owner-no-tty') {
      const detached = detachedRefusal(walked, {
        who: 'the owner or a lead in development mode',
        where: "a terminal outside the terminal host or the lead's own pane",
      }) ?? "only the owner or a lead in development mode runs this, from a terminal outside the terminal host or the lead's own pane";
      refuse(io, json, 'up', { id: 'up.detached', message: plainText(detached), repair: null });
      return 1;
    }
    if (walked.kind !== 'owner') {
      let lift = devModeOwnerLiftAtCwd(io, {
        command: 'up',
        gate: 'all',
        refusal,
        home,
        now,
        admitsOperator: false,
        audit: 'later',
      });
      if ((lift === null || !lift.lifted) && (walked.kind === 'seat' || (walked.kind === 'unplaced' && walked.reason === 'it runs under herdr'))) {
        try {
          const registry = readTeams(home);
          for (const record of Object.values(registry)) {
            if (record.lifecycle === 'stopped' || record.lifecycle === 'archived') continue;
            const placed = callerOf(io, record.session);
            if (placed.kind !== 'seat' || placed.session !== record.session) continue;
            let loaded: ReturnType<typeof readTeamConfig>;
            try {
              loaded = readTeamConfig(record.root, { home });
            } catch {
              continue;
            }
            if (!loaded.ok) continue;
            const candidate = devModeOwnerLift(io, {
              command: 'up',
              gate: 'all',
              refusal,
              home,
              team: loaded.team,
              root: loaded.root,
              dir: dirname(loaded.path),
              now,
              admitsOperator: false,
              audit: 'later',
            });
            if (candidate.lifted) {
              lift = candidate;
              break;
            }
          }
        } catch {
          // A corrupt registry is reported at the registry read below once the caller gate passes.
        }
      }
      if (lift === null || !lift.lifted) {
        refuse(io, json, 'up', { id: 'up.not-owner', message: refusal, repair: null });
        return 1;
      }
      if (lift.warning !== null) stderrLine(`${plainText(lift.warning)}\n`);
      if (!dry) lift.audit();
    }
  }

  let recordsById: Record<string, TeamRecord>;
  try {
    recordsById = readTeams(home);
  } catch (error) {
    refuse(io, json, 'up', {
      id: 'up.file',
      message: plainText(error instanceof Error ? error.message : String(error)),
      repair: null,
    });
    return 2;
  }

  const seenRoots = new Set<string>();
  const activeRecords: TeamRecord[] = [];
  for (const record of Object.values(recordsById)) {
    if (record.lifecycle === 'stopped' || record.lifecycle === 'archived') continue;
    const canon = canonicalTeamRoot(record.root);
    if (seenRoots.has(canon)) continue;
    seenRoots.add(canon);
    activeRecords.push(record);
  }

  if (activeRecords.length === 0) {
    refuse(io, json, 'up', {
      id: 'up.pending',
      message: 'nothing restored yet: no teams are registered',
      repair: null,
    });
    return 1;
  }

  const ancestorsOf = (record: TeamRecord): number =>
    activeRecords.filter((other) => other !== record && holdsTeamRoot(other.root, record.root)).length;
  activeRecords.sort(
    (a, b) =>
      ancestorsOf(a) - ancestorsOf(b) ||
      a.session.localeCompare(b.session) ||
      (a.id ?? '').localeCompare(b.id ?? ''),
  );

  let anyStateAnswered = false;
  let nullStateCount = 0;
  let inactiveSkipped = 0;
  let swept = 0;
  let totalStarted = 0;
  let totalRepaired = 0;
  let totalSkipped = 0;
  let totalRefused = 0;
  const allSeats: string[] = [];
  const teamEntries: UpAllTeamEntry[] = [];

  for (const record of activeRecords) {
    const state = resolveState(sources, record.session);
    if (state === null) {
      nullStateCount += 1;
      continue;
    }
    anyStateAnswered = true;
    if (state !== 'running') {
      inactiveSkipped += 1;
      continue;
    }

    let loaded: ReturnType<typeof readTeamConfig>;
    try {
      loaded = readTeamConfig(record.root, { home });
    } catch (error) {
      swept += 1;
      const reason = plainText(error instanceof Error ? error.message : String(error));
      teamEntries.push({
        project: record.project,
        session: record.session,
        root: record.root,
        status: 'unreadable',
        failed: true,
        summary: reason,
      });
      stderrLine(`team up: ${plainText(record.project)} (session ${plainText(record.session)}): ${reason}\n`);
      continue;
    }
    if (!loaded.ok) {
      swept += 1;
      const said = plainText(loaded.errors.map((problem) => problem.message).join('; ') || 'the team file could not be read');
      teamEntries.push({
        project: record.project,
        session: record.session,
        root: record.root,
        status: 'unreadable',
        failed: true,
        summary: said,
      });
      stderrLine(`team up: ${plainText(record.project)} (session ${plainText(record.session)}): ${said}\n`);
      continue;
    }

    const dir = dirname(loaded.path);
    const session = loaded.team.session;
    let hasRecordedSeats = false;
    try {
      const recorded = readState(dir).sessions[session];
      hasRecordedSeats = recorded !== undefined && Object.keys(recorded.seats).length > 0;
    } catch (error) {
      swept += 1;
      const reason = plainText(error instanceof Error ? error.message : String(error));
      teamEntries.push({
        project: loaded.team.project,
        session,
        root: loaded.root,
        status: 'unreadable',
        failed: true,
        summary: reason,
      });
      stderrLine(`team up: ${plainText(loaded.team.project)} (session ${plainText(session)}): ${reason}\n`);
      continue;
    }
    if (!hasRecordedSeats) {
      inactiveSkipped += 1;
      continue;
    }

    swept += 1;
    for (const seat of loaded.team.seats) {
      allSeats.push(`${loaded.team.project}/${seat.name}`);
    }

    const lock = dry ? null : acquireRunLock(dir, session);
    if (lock !== null && 'held' in lock) {
      const reason = plainText(runLockText(lock.held, session, dir, lock.startedAt));
      teamEntries.push({
        project: loaded.team.project,
        session,
        root: loaded.root,
        status: 'lock-held',
        failed: true,
        summary: reason,
      });
      stderrLine(`team up: ${plainText(loaded.team.project)} (session ${plainText(session)}): ${reason}\n`);
      continue;
    }

    try {
      const launchFile = launchTeamFile(loaded);
      const subArgv: string[] = [];
      if (launchFile !== undefined) subArgv.push('--file', launchFile);
      if (dry) subArgv.push('--dry-run');
      if (args.flags.has('serial')) subArgv.push('--serial');
      if (noLaunch) subArgv.push('--no-launch');

      const subOut: string[] = [];
      const subErr: string[] = [];
      const seen: { report: Report | null } = { report: null };
      const subIo: Io = {
        cwd: loaded.root,
        env: { ...io.env },
        stdinIsTTY: false,
        stdoutIsTTY: false,
        stderrIsTTY: false,
        caller: { kind: 'owner' },
        stdout: (text) => subOut.push(text),
        stderr: (text) => subErr.push(text),
      };
      const exit = await runUp(subArgv, subIo, sources, {
        caller: { kind: 'owner' },
        lockHeld: !dry,
        nonInteractive: true,
        restore: true,
        onReport: (next) => {
          seen.report = next;
        },
      });

      if (dry) {
        if (exit !== 0) {
          const detail = plainText(lastSaidFrom(subErr, subOut) ?? `exited ${exit}`);
          teamEntries.push({
            project: loaded.team.project,
            session,
            root: loaded.root,
            status: 'refused',
            failed: true,
            summary: detail,
          });
          stderrLine(`team up: ${plainText(loaded.team.project)} (session ${plainText(session)}): ${detail}\n`);
        } else {
          teamEntries.push({
            project: loaded.team.project,
            session,
            root: loaded.root,
            status: 'dry-run',
            failed: false,
            summary: 'dry run: nothing was run',
          });
          if (!json) {
            out.stdout(`=== ${plainText(loaded.team.project)} (session ${plainText(session)}) ===\n${subOut.join('')}`);
          }
        }
        continue;
      }

      if (seen.report === null) {
        const detail = plainText(lastSaidFrom(subErr, subOut) ?? `exited ${exit}`);
        teamEntries.push({
          project: loaded.team.project,
          session,
          root: loaded.root,
          status: 'refused',
          failed: true,
          summary: detail,
        });
        stderrLine(`team up: ${plainText(loaded.team.project)} (session ${plainText(session)}): ${detail}\n`);
        continue;
      }

      const summary = restoreSummaryOf(seen.report.restoreBuckets);
      const line = plainText(lastSaidFrom(subErr, []) ?? summary.line);
      totalStarted += summary.started;
      totalRepaired += summary.repaired;
      totalSkipped += summary.skipped_working;
      totalRefused += summary.refused;
      const cleanedSummary: RestoreSweepSummary = {
        ...summary,
        refused_seats: summary.refused_seats.map((entry) => ({
          seat: entry.seat,
          reason: plainText(entry.reason),
        })),
        line,
      };
      teamEntries.push({
        project: loaded.team.project,
        session,
        root: loaded.root,
        status: exit === 0 ? 'ready' : 'pending',
        failed: exit !== 0,
        summary: line,
        restore_summary: cleanedSummary,
      });
      stderrLine(`${plainText(loaded.team.project)} (session ${plainText(session)}): ${line}\n`);
    } catch (error) {
      const reason = plainText(error instanceof Error ? error.message : String(error));
      teamEntries.push({
        project: loaded.team.project,
        session,
        root: loaded.root,
        status: 'unreadable',
        failed: true,
        summary: reason,
      });
      stderrLine(`team up: ${plainText(loaded.team.project)} (session ${plainText(session)}): ${reason}\n`);
    } finally {
      if (lock !== null && 'release' in lock) lock.release();
    }
  }

  if (!anyStateAnswered && nullStateCount > 0) {
    refuse(io, json, 'up', {
      id: 'up.herdr',
      message: "the terminal host doesn't answer",
      repair: null,
    });
    return 1;
  }

  if (swept === 0) {
    refuse(io, json, 'up', {
      id: 'up.pending',
      message: 'nothing restored yet: no registered team has a running session in the terminal host',
      repair: null,
    });
    return 1;
  }

  const anyFailed = teamEntries.some((entry) => entry.failed);
  const inactiveClause = inactiveSkipped > 0 ? `; ${inactiveSkipped} inactive skipped` : '';
  const aggregateLine = dry
    ? `all teams: ${swept} team${swept === 1 ? '' : 's'} planned${inactiveClause}`
    : `all teams: ${swept} team${swept === 1 ? '' : 's'} swept (${totalStarted} seat${totalStarted === 1 ? '' : 's'} started, ${totalRepaired} seat${totalRepaired === 1 ? '' : 's'} repaired, ${totalSkipped} skipped, ${totalRefused} refused)${inactiveClause}`;

  if (!dry) {
    stderrLine(`${aggregateLine}\n`);
  }

  if (json) {
    if (anyFailed) {
      const failedSummary = teamEntries
        .filter((entry) => entry.failed)
        .map((entry) => `${entry.project} (${entry.session}): ${entry.summary}`)
        .join('; ');
      refuse(io, true, 'up', {
        id: 'up.pending',
        message: `${aggregateLine} — ${failedSummary}`,
        repair: null,
      });
    } else {
      writeJson(io, 'team.up', {
        format: 1,
        all: true,
        dry_run: dry,
        ...(noLaunch ? { no_launch: true } : {}),
        status: dry ? 'dry-run' : 'ready',
        action_summary: aggregateLine,
        seats: [...new Set(allSeats)],
        teams: teamEntries,
        notes: jsonNotes,
      });
    }
  }

  return anyFailed ? 1 : 0;
}

export async function runUp(argv: string[], io: Io, sources: UpSources, internal?: UpInternal): Promise<number> {
  // The run reads the owner's entities and projects files once and composes every seat's rules
  // from that one read. The scope is entered here and discarded in `finally`, so nothing crosses
  // a run boundary.
  enterRunMemo();
  try {
    return await runUpInMemo(argv, io, sources, internal);
  } finally {
    leaveRunMemo();
  }
}

async function runUpInMemo(argv: string[], io: Io, sources: UpSources, internal?: UpInternal): Promise<number> {
  // Every line this run writes goes through the cleaned writers from here; the raw pair stays
  // reachable for the progress writer alone, which draws its own `\r\x1b[K` on a TTY.
  const out = cleanedIo(io);
  if (argv.includes('--machine') || argv.some((arg) => arg.startsWith('--machine='))) {
    const wantsJson = hasJsonFlag(argv);
    const rargs = readArgs(argv, ['machine', 'team'], ['dry-run', 'json']);
    if (rargs.error || rargs.rest.length > 1) {
      refuse(out, wantsJson, 'up', { id: 'up.invocation', message: rargs.error ?? `unexpected "${rargs.rest[1] ?? rargs.rest[0]}"`, repair: null, usage: USAGE });
      return 2;
    }
    const machine = rargs.values.machine;
    const teamName = rargs.values.team;
    const seatName = rargs.rest[0];
    if (machine === undefined || teamName === undefined || teamName.trim() === '') {
      refuse(out, wantsJson, 'up', { id: 'up.invocation', message: '--machine requires --team <team>', repair: null, usage: USAGE });
      return 2;
    }
    const home = sources.home ?? homedir();
    const now = sources.now ? sources.now() : new Date();
    const main = placedEntityMain(home, io) ?? placedProjectGrandOrchestrator(home, io);
    if (main === null) {
      refuse(out, wantsJson, 'up', { id: 'up.refused', message: 'only the placed entity main or project grand orchestrator can start a team on another machine', repair: null });
      return 1;
    }
    const resolved = resolveAlarmSources(home, main.entity, now);
    if (!resolved.ok) {
      refuse(out, wantsJson, 'up', { id: 'up.refused', message: resolved.why, repair: null });
      return 1;
    }
    const found = resolved.nodes.find((one) => one.node === machine);
    if (found === undefined) {
      refuse(out, wantsJson, 'up', { id: 'up.refused', message: `machine "${plainLine(machine)}" is not listed in alarm-sources for entity ${main.entity}`, repair: null });
      return 1;
    }
    const remoteArgs = [
      'team-up',
      '--entity', main.entity,
      '--as', `${main.seat}@${main.team}`,
      '--from-machine', main.machine,
      ...(main.origin === undefined ? [] : ['--for', `${main.origin.seat}@${main.origin.team}`]),
      '--team', teamName,
      ...(seatName === undefined ? [] : ['--seat', seatName]),
      ...(rargs.flags.has('dry-run') ? ['--dry-run'] : []),
      ...(wantsJson ? ['--json'] : []),
    ];
    const ran = (sources.remoteRun ?? realRemoteMainRun)(found.target, remoteArgs, '');
    return reportRemote(out, 'up', found.node, ran);
  }
  // A bad option stops the parser before `--json` is read when it comes first, and the
  // structured refusal is still the one the caller asked for.
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, ['session', 'file', 'client', 'key', 'team', 'approval', 'general', 'reason', 'rebind'], ['dry-run', 'serial', 'json', 'request', 'no-launch', 'all', 'resolve-launch', 'retie']);
  // The lines plain output writes beside the records ride on the document as notes under
  // `--json`; stdout carries the one document and nothing else.
  const jsonNotes: string[] = [];
  const collect = (text: string): void => {
    for (const line of text.split('\n')) if (line !== '') jsonNotes.push(line);
  };
  const stderrLine = (text: string): void => {
    if (json) collect(text);
    else out.stderr(text);
  };
  // `team up <seat>…`: the run starts or repairs the named seats and leaves every other seat,
  // and the team's sweeps, exactly as they are. It is the ordinary run otherwise, with the same
  // admission; it takes none of the forms that act on a whole team or on another door's terms.
  const scopeProblem = args.rest.length > 0 && (args.flags.has('all') || args.flags.has('retie') || args.values.rebind !== undefined
    || ['client', 'key', 'general', 'team'].some((name) => args.values[name] !== undefined))
    ? 'team up <seat> names the seats of one team to start; it takes no --all, --retie, --rebind or client flags'
    // `--no-launch` places a hold on the whole team; a run that leaves every other seat as it is
    // cannot place one.
    : args.rest.length > 0 && args.flags.has('no-launch')
      ? 'team up <seat> takes no --no-launch: a quiet start holds the whole team, and this form leaves every other seat as it is'
      : null;
  const clientProblem = args.error === undefined ? scopeProblem ?? clientInvocationProblem(args) : null;
  const badInvocation = Boolean(args.error || clientProblem !== null);
  const scopedSeats = new Set(args.rest);
  let scoped = scopedSeats.size > 0;
  const dry = args.flags.has('dry-run');
  // `--no-launch`: seats get their rules and nothing else — no general seat brief is dropped in
  // their folder and no launch-line inbox route names a brief epoch.
  const noLaunch = args.flags.has('no-launch');
  // `--retie`: the repair after a machine restart. Seats whose panes are running are re-tied by
  // the plan's own proofs (adopted, restored, repainted); every seat the plan would launch, close
  // or relaunch is left out with a line, and no workspace is swept. A parked seat stays parked.
  const retie = args.flags.has('retie');
  // The client form: a grant the owner signed for ONE team at ONE folder, proven by the client's own
  // key. It is verified whole here, before anything else is read, and then the run is the grant's
  // folder alone — a no-terminal owner launch that never prompts, whose seats are the signed team
  // file's and no others. Every other caller goes through the ordinary gates below, unchanged.
  let clientUp: { grant: ClientUpGrantRecord; signature: string; requestId: string } | null = null;
  if (!badInvocation && args.values.client !== undefined) {
    stderrLine(`${KEY_ISOLATION_LINE}\n`);
    const clientNow = sources.now?.() ?? new Date();
    const verified = verifyClientUp({
      home: sources.home,
      grantFile: resolve(io.cwd, args.values.client),
      keyFile: resolve(io.cwd, args.values.key!),
      cwd: io.cwd,
      ...(args.values.team !== undefined ? { team: args.values.team } : {}),
      now: clientNow,

      io,    });
    if (!verified.ok) {
      // A refusal for a client the key identified goes on the team's own log, where the owner reads
      // what ran; a grant that did not verify identifies no one and writes nothing.
      const named = verified.identified;
      if (!dry && named !== null && existsSync(join(named.up.root, '.agents'))) {
        logLine(join(named.up.root, '.agents'), 'up', `client:${named.clientId}`, `client-up-refused: grant ${named.grantId}: ${verified.why}`, clientNow);
      }
      return clientRefused(io, json, verified.why);
    }
    clientUp = { grant: verified.grant, signature: verified.signature, requestId: verified.requestId };
    // The folder is the grant's, whatever the caller's: from here every read is of that team.
    io = { ...io, cwd: verified.root };
    stderrLine(`client grant ${verified.grant.grantId}: ${verified.grant.clientId} for team ${verified.grant.up.project} at ${verified.root}, ${expiryPhrase(verified.grant.expires)}\n`);
  }
  if (!badInvocation && clientUp === null && args.values.team !== undefined) {
    const home = sources.home ?? homedir();
    const callerMain = placedEntityMain(home, io) ?? placedProjectGrandOrchestrator(home, io);
    const matches = (() => { try { return findTeams(home, args.values.team!); } catch { return []; } })();
    const scopedMatches = callerMain === null ? matches : matches.filter((t) => t.entity === callerMain.entity);
    if (scopedMatches.length !== 1) {
      refuse(out, json, 'up', {
        id: 'up.refused',
        message: scopedMatches.length === 0
          ? `no team "${plainLine(args.values.team)}" is registered on this machine`
          : `"${plainLine(args.values.team)}" names more than one registered team here`,
        repair: null,
      });
      return 1;
    }
    io = { ...io, cwd: scopedMatches[0]!.root };
  }
  // §RFC0007: a caller the ordinary rule refuses is judged by the delegate gate against the
  // DEFAULT live file of this cwd, read with no flag — before any `--file` or `--session` is
  // honoured. Both are the owner's alone: the gate refuses them for a delegated run, and a
  // delegate's eligibility never comes from a file the caller names. A gate refusal replaces the
  // ordinary caller refusal, and the flagged target is never read; a passed verdict makes
  // the run the delegate's, on that same default file. The owner's runs never come here, and
  // with no `delegates` section, a non-owner's `--session`, or a `--file` other than this
  // folder's own team file, is the ordinary refusal and returns before that file or session is
  // read. A delegate verdict that already refused the same aim returns here too, in the gate's
  // own words. This folder's own file, with no `--session`, continues below. The path comparison
  // is the resolved spelling: a link, or a differently-cased spelling of this folder's own team
  // file, is not that file, and is refused here before it is opened.
  // The owner-seat door (src/client/owner-action-step.ts): `--request` asks the owner seat and
  // returns; `--approval <id>` admits this run when the owner seat signed for exactly it. An
  // admitted run is a no-terminal owner launch: it never prompts and never types into a pane.
  // A general grant (src/client/general-grant.ts): the owner signed this principal once for this
  // entity, so the run is admitted as an owner-seat approval would admit it, with no request.
  if (!badInvocation && args.values.general !== undefined) {
    let entity: string | null = null;
    if (!args.flags.has('all')) {
      try {
        const here = readTeamConfig(io.cwd, { home: sources.home, checkOnly: true });
        if (here.ok) entity = here.team.entity;
      } catch {}
    }
    const general = admitGeneral(sources.home ?? homedir(), resolve(io.cwd, args.values.general), resolve(io.cwd, args.values.key!), 'up', entity, sources.now?.() ?? new Date());
    if (!general.ok) {
      refuse(io, json, 'up', { id: 'up.general-refused', message: general.why, repair: null });
      // exit: up.general-refused
      return 1;
    }
    stderrLine(`team up: admitted by general grant ${general.grant.grant_id} (${general.grant.client_id})\n`);
  }
  const allCode = !badInvocation && args.flags.has('all')
    ? await runUpAll(args, io, out, sources, json, dry, noLaunch, jsonNotes, stderrLine)
    : null;
  const approvalRequested = (): number => {
    // exit: up.approval-requested
    return 0;
  };
  const approvalRefused = (): number => {
    // exit: up.approval-refused
    return 1;
  };
  if (badInvocation || allCode === 2) {
    if (badInvocation) {
      refuse(io, json, 'up', {
        id: 'up.invocation',
        message: plainText(args.error ?? clientProblem!),
        repair: null,
        usage: USAGE,
      });
    }
    // exit: up.invocation
    return 2;
  }
  if (allCode === 0) return approvalRequested();
  if (allCode === 1) return approvalRefused();
  const walked = internal?.caller ?? walkCaller(io);
  const otherFile = args.values.file !== undefined && resolve(io.cwd, args.values.file) !== resolve(io.cwd, TEAM_FILE);
  const aimed = otherFile || args.values.session !== undefined;
  // A non-owner's aimed flags meet their existing delegate, grant and owner-only refusals
  // before the owner-seat door can read a caller or apply a charter. Runs that survive those
  // gates still take the same door below; the own-file spelling keeps its ordinary route.
  const ownerFlagsFirst = aimed && !mayLaunchSeats(walked)
    && detachedRefusal(walked) === undefined;
  const ownerSeatDoor = () => args.values.general !== undefined
    ? { kind: 'admitted' as const }
    : clientUp !== null && (args.flags.has('request') || args.values.approval !== undefined)
    ? (refuse(io, json, 'up', { id: 'up.approval-refused', message: '--client and the owner-seat door are two doors: pass one', repair: null }), { kind: 'refused' as const })
    : ownerSeatStep('up', 'team-up', argv, { request: args.flags.has('request'), approval: args.values.approval, dry, json, reason: args.values.reason, devGate: 'all' }, io, sources, [charterTargetOf(io.cwd, args.values.file)]);
  let seatStep = ownerFlagsFirst ? { kind: 'pass' as const } : ownerSeatDoor();
  if (seatStep.kind === 'requested') return approvalRequested();
  if (seatStep.kind === 'refused') return approvalRefused();
  let seatApproved = seatStep.kind === 'admitted';
  // A run with no terminal is not the owner, and it is not asked of the delegate gate, the grant,
  // or the token. The refusal is one sentence, on the dry run and the real run.
  const detached = clientUp !== null || seatApproved ? undefined : detachedRefusal(walked, { who: 'the owner or a `leads` seat', where: 'a terminal outside herdr or its own pane' });
  let imported: string | null = null;
  const importAdmitted = (): void => {
    // The owner's run on a team still only in its file imports it first, with a notice
    // (docs/commands/up.md): moving to the registry never stands between the owner and a launch.
    imported = sources.boundConfig === undefined && args.values.rebind === undefined && clientUp === null && detached === undefined && (walked.kind === 'owner' || seatApproved) && !args.values.file
      ? importForUp(io.cwd, sources.home, dry, sources.now?.() ?? new Date())
      : null;
    if (imported !== null) {
      if (dry && !json) out.stdout(`${imported}\n`);
      else stderrLine(`team up: ${imported}\n`);
    }
  };
  if (!ownerFlagsFirst) importAdmitted();
  const defaultLoad = sources.boundConfig ?? (mayLaunchSeats(walked) || detached !== undefined ? null : readTeamConfig(io.cwd, { home: sources.home }));
  // Dev mode, as the default live file's chain states it: this folder's own file is the caller's
  // place, never a file the caller names. The aimed branch below decides before that file is
  // mounted, so it reads this verdict; the run's own, after the load, is the one every later
  // line uses (`dev`). An owner's `--file` therefore cannot carry a laxer policy in with it.
  const aimedDev = resolveDevMode('up', io, {
    home: sources.home,
    team: defaultLoad !== null && defaultLoad.ok ? defaultLoad.team : null,
    root: defaultLoad !== null && defaultLoad.ok ? defaultLoad.root : null,
    now: sources.now?.() ?? new Date(),
  });
  // The folder the aimed branch logs in: the default live file's own, the place its chain was
  // read from; a file that would not load leaves the folder's own team file as the place.
  const aimedDir = defaultLoad !== null && defaultLoad.ok ? dirname(defaultLoad.path) : dirname(join(io.cwd, TEAM_FILE));
  // A non-owner passing `--session`, or a `--file` other than this folder's own team file, is
  // refused before the map is walked for this run: the aim is the owner's, the walk reads a
  // session and asks the host, and the flagged path and the named session are never read. The
  // gate's own sentence replaces the walk's where a delegate refused the aim, and a granted
  // seat that aims either flag is refused in its own words. The owner-only rule is the first
  // thing the aim meets: a grant that refused the run — for any reason — never turns the aim
  // into an ordinary one on the file's own session. This folder's own file, with no
  // `--session`, continues below.
  if (detached !== undefined && aimed && !(ownerSeatRuleCovers(io.cwd, [charterTargetOf(io.cwd, args.values.file)]) && ownerSeatRuleAdmits('team-up', io.cwd, dry, io, sources))) {
    refuse(io, json, 'up', { id: 'up.detached', message: detached, repair: null });
    // exit: up.detached
    return 1;
  }
  // The two fallbacks, read from the DEFAULT live file of this cwd, with no flag: a delegate's
  // eligibility never comes from a file the caller names, and neither gate opens the aim.
  const delegatesFile = defaultLoad !== null && defaultLoad.ok && defaultLoad.team.delegates ? defaultLoad : null;
  const grantFile = defaultLoad !== null && defaultLoad.ok && defaultLoad.team.grant !== null ? defaultLoad : null;
  const judgeGates = (): {
    verdict: ReturnType<typeof delegateGate> | null;
    delegated: string | null;
    grantedSeat: string | null;
    grantRefusal: string | null;
    /** The warning line a dev-mode approval fold owed, and the file whose folder logs it. */
    approval: string | null;
    approvalDir: string;
  } => {
    const verdict = delegatesFile
      ? (sources.delegateGate ?? delegateGate)({
          command: 'up',
          team: delegatesFile.team,
          root: delegatesFile.root,
          dir: dirname(delegatesFile.path),
          flags: [...args.flags, ...Object.keys(args.values)],
          io,
          home: sources.home,
          // Dev mode folds the delegation's approval precondition, and the verdict carries
          // the warning naming the live file. `aimedDev` is that same default file's chain.
          dev: aimedDev,
          file: delegatesFile.path,
        })
      : null;
    // The approved `<session>/<pane id>` when this run is a delegated one: the default file's
    // `delegates` section named a pane, and the gate passed it.
    const delegated = verdict?.kind === 'passed' ? verdict.pane : null;
    // The grant is asked where no delegate took the run. A delegate refusal that already named a
    // listed pane — a flag, a drift, an approval — keeps that sentence. `up.delegate` is the
    // caller who is not a listed pane, and that caller may be the granted seat. A file that
    // omits `grant` does not ask.
    const delegateMissed = verdict === null || (verdict.kind === 'refused' && verdict.id === 'up.delegate');
    let grantedSeat: string | null = null;
    let grantRefusal: string | null = null;
    let approval: string | null = verdict?.kind === 'passed' ? verdict.devApproval ?? null : null;
    let approvalDir = aimedDir;
    if (delegated === null && delegateMissed && grantFile) {
      const said = (sources.grantGate ?? grantGate)({ act: 'up', io, home: sources.home, dev: aimedDev });
      if (said.kind === 'passed') {
        grantedSeat = said.grant.seat;
        if (said.devApproval !== undefined) {
          approval = said.devApproval;
          approvalDir = dirname(grantFile.path);
        }
      } else grantRefusal = said.text;
    }
    return { verdict, delegated, grantedSeat, grantRefusal, approval, approvalDir };
  };
  if (!mayLaunchSeats(walked) && aimed && !isLite({ home: sources.home, root: io.cwd, env: io.env })) {
    const gates = judgeGates();
    if (gates.grantedSeat !== null) {
      const flag = args.values.session !== undefined ? 'session' : 'file';
      refuse(io, json, 'up', {
        id: 'up.grant-flag',
        message: `--${flag} is the owner's; the granted seat cannot use it`,
        repair: null,
      });
      // exit: up.grant-flag
      return 1;
    }
    // Dev mode does not return here: the file is mounted, and the same sentence is a warning below.
    // One return answers both runs: a real one with the bare word, a dry one never denied but told
    // the reason and the owner's own command. Either way the flagged file stays unread, so the dry
    // run prints no plan for it.
    if (gates.verdict === null && !aimedDev.on) {
      // The state the aim's chain owed once, before the refusal ends the run: the variable
      // ignored under a governing policy, an expiry, a source that could not be read. The
      // run never reaches the main log below, so it writes the lines here; the dry run's
      // refusal names the expiry, while a real run keeps the page's bare word.
      if (!dry) logDevModeState(aimedDir, 'up', callerLabel(walked), aimedDev, sources.now?.() ?? new Date());
      if (json) {
        refuse(io, true, 'up', { id: 'up.not-owner', message: 'deny', repair: null, rule: 'no-record' });
      } else if (dry) {
        out.stdout(`! up would refuse: ${plainText(placementRefusal(walked))}${devModeExpiryNote(aimedDev)}\n`);
        out.stdout(`! to unblock: ${plainText(unblockingUpRun(args.values))}\n`);
      } else {
        out.stderr('deny\n');
        const expiry = devModeExpiryLine(aimedDev);
        if (expiry !== '') out.stderr(`${expiry}\n`);
      }
      // exit: up.not-owner
      return 1;
    }
    if (gates.verdict?.kind === 'refused') {
      refuse(io, json, 'up', {
        id: 'up.delegate-flag',
        message: plainText(gates.verdict.text),
        repair: null,
      });
      // exit: up.delegate-flag
      return 1;
    }
  }
  if (ownerFlagsFirst) {
    seatStep = ownerSeatDoor();
    if (seatStep.kind === 'requested') return approvalRequested();
    if (seatStep.kind === 'refused') return approvalRefused();
    seatApproved = seatStep.kind === 'admitted';
  }
  if (ownerFlagsFirst) importAdmitted();
  // The caller rule is the map's row (`owner-or-leads`): the owner, or a seat the team's record
  // marks `leads` — its orchestrator, or a roster mark. The decision is made where the caller
  // stands, by the same search `down` makes (`judgeCallerIn`), and the pane proof stays the
  // standing's: a lead the state does not record on its pane is still refused below. The row
  // reads the file the run is on. It is decided before either fallback is used: an admitted run
  // owes neither gate, and neither gate's audit line.
  const gate = defaultLoad !== null && defaultLoad.ok ? defaultLoad : null;
  let judged: ReturnType<typeof judgeCallerIn> | null = null;
  let rule: ReturnType<typeof gateVerdict> | null = null;
  if (gate !== null) {
    const gateDir = dirname(gate.path);
    const verdictOf = (who: Caller, at: SeatStanding): ReturnType<typeof gateVerdict> =>
      gateVerdict(who, gate.team, gate.root, sources.home ?? homedir(), 'up', at, sources.now);
    judged = judgeCallerIn(io, gateDir, gate.team, verdictOf);
    rule = verdictOf(judged.caller, standingOf(gateDir, judged.session, judged.caller));
  }
  const ordinaryAdmitted = mayLaunchSeats(walked) || rule?.kind === 'ok';
  let caller = internal?.caller ?? judged?.caller ?? callerOf(io);
  // The pane this run's command stands in, with the session it belongs to (pane ids are per
  // session): its placement, else the terminal host's own hints. No repair exits or closes it.
  // A pane whose session cannot be told is `session: null`, and held as possibly this one.
  let restoreCaller = callerPaneIdentity(caller, io.env);
  // The two fallbacks are used only where the map refused. A gate refusal replaces the ordinary
  // caller refusal; a passed one makes the run the gate's, and its audit line is written where
  // the run has effects — never beside the map's own admission.
  const delegateTeam = !ordinaryAdmitted && clientUp === null && delegatesFile !== null ? delegatesFile : null;
  const gates = ordinaryAdmitted || clientUp !== null ? null : judgeGates();
  const verdict = gates?.verdict ?? null;
  const delegated = gates?.delegated ?? null;
  const grantedSeat = gates?.grantedSeat ?? null;
  const grantRefusal = gates?.grantRefusal ?? null;
  // The file this run is whole on: the default one whenever the gate decided on it — a refused
  // run stops on the gate's words without reading a flagged target, a delegated one runs the
  // file its delegation was read from — and otherwise today's load, `--file` honoured exactly
  // as before.
  const loaded =
    sources.boundConfig ??
    delegateTeam ??
    (defaultLoad !== null && !args.values.file
      ? defaultLoad
      : readTeamConfig(io.cwd, {
          ...(args.values.file ? { file: args.values.file } : {}),
          home: sources.home,
          // The session this run addresses: the placement check reads that session's recorded
          // lobby, which `up --session alt` records apart from the file's own.
          ...(args.values.session !== undefined ? { session: args.values.session } : {}),
        }));
  if (!loaded.ok) {
    // A file that does not load refuses both runs, one voice each: the real one stops in
    // `team up`'s own words, the dry one says what a real run would stop on (`! up would
    // refuse:`, the dry run's line for every refusal it reaches) and prints no plan, because
    // this file builds none. Both exit as the file error does, and neither launches anything.
    const said = loaded.errors.map(
      (problem) => `${problem.line ? `line ${problem.line}: ` : ''}${plainText(problem.message)}`,
    );
    if (json) {
      const id = loaded.errors.some((problem) => problem.message.startsWith('not inside a git repository'))
        ? 'up.not-a-repo'
        : loaded.errors.some((problem) => problem.line > 0) ? 'up.file-invalid' : 'up.file';
      refuse(io, true, 'up', { id, message: said.join('; '), repair: null });
    } else {
      for (const problem of said) {
        if (dry) out.stdout(`! up would refuse: ${problem}\n`);
        else out.stderr(`team up: ${problem}\n`);
      }
    }
    // exit: up.not-a-repo
    // exit: up.file
    // exit: up.file-invalid
    return 2;
  }
  const { root } = loaded;
  // An untouched init can be retired while up is planning. Remember its generation so a
  // launch under the run lock cannot start a definition retired or recreated in the meantime.
  const registryDefinition = (() => {
    try { return loaded.source === 'registry' ? readStoredTeamConfig(sources.home, teamIdOf(root)) : null; }
    catch { return null; }
  })();
  const unusedSkeleton = registryDefinition?.created_by === 'init' && registryDefinition.edited_by === 'init'
    && registryDefinition.edited_at === registryDefinition.created_at ? registryDefinition : null;
  let team = loaded.team;
  const leftover = imported === null ? leftoverNote(loaded.leftover) : null;
  if (leftover !== null) {
    if (dry && !json) out.stdout(`${leftover}\n`);
    else stderrLine(`team up: ${leftover}\n`);
  }
  // Owner-only targets are honoured only when no gate decided: a delegated run is the default
  // file's own session, and an aimed run by anyone but the owner has already returned above.
  const oldSession = verdict !== null ? team.session : (args.values.session ?? team.session);
  const legacyCold = internal === undefined && clientUp === null && delegated === null && !retie
    && args.values.rebind === undefined && !aimed && args.values.file === undefined && oldTeamSession(team)
    && sources.sessionState !== undefined
    && (getTeam(sources.home, teamIdOf(root))?.session === oldSession
      || readState(dirname(loaded.path)).sessions[team.project]?.renamed_from === oldSession)
    && args.values.approval === undefined && !args.flags.has('request')
    && ['absent', 'stopped'].includes(sources.sessionState(oldSession) ?? '');
  const moveHold = legacyCold ? coldSessionHold(sources.home, root, team) : null;
  const coldMove = legacyCold && moveHold === null;
  const session = dry && coldMove ? team.project : oldSession;
  if (internal?.expectedSession !== undefined && internal.expectedSession !== session) {
    out.stderr(`team up: the team's session is now "${plainText(session)}", not the locked "${plainText(internal.expectedSession)}"; nothing was restored\n`);
    return 1;
  }
  // The lobby this session operates on: the one the registry recorded for it, else its own when
  // the file sets `entity` or `lobby`, else the machine-global one. Every lobby read and make
  // below runs against it, so a second team on the machine — or another session of this one —
  // no longer waits behind the first lobby.
  const teamLobby = lobbyOf(sources.home, root, { ...team, session });
  const dir = dirname(loaded.path);
  // The run's own dev mode, from the file it mounts: a policy value anywhere in the caller's
  // chain governs, and `TEAMCLI_DEV_MODE` is then ignored; before any such value, the variable
  // set to exactly `1` keeps its behaviour. The caller gate is folded here; the grant and
  // delegate gates folded theirs earlier, from the default file's chain (`aimedDev`).
  const dev = resolveDevMode('up', io, { home: sources.home, team, root, now: sources.now?.() ?? new Date() });
  // The configuration lines the run owes once: the variable ignored under a governing policy,
  // and a policy source that could not be read or ordered. Written before any refusal returns,
  // and never by a dry run.
  if (!dry) logDevModeState(dir, 'up', callerLabel(caller), dev, sources.now?.() ?? new Date());
  let state = resolveState(sources, session);
  // A stopped session this team's state records is cleared under the run lock, then started.
  // The plan below is built as for an absent session. One the state does not record is refused,
  // and nothing here tells the caller to run a herdr command.
  let clearStopped = false;

  // Read the approval before the caller gate so an out-of-band owner token can be
  // matched against its fingerprints and generation. Launch limits come from the live file.
  const standing = sources.standing?.(root) ?? approvalStanding(root, sources.home);
  // The out-of-band owner authorization: a non-owner caller is admitted as the owner for this one
  // launch when the token equals the fingerprint of the approved record `up` would launch — its
  // fingerprints and generation, recomputed now. Only when an approval is in force, and never on a
  // delegated run (the gate decides those). Downstream treats it as a no-terminal owner: it never
  // prompts, which is right for an agent with no terminal.
  const upFp =
    standing.kind === 'verified' ? upFingerprint(standing.record.approval.fingerprints, standing.generation) : undefined;
  const ownerToken =
    detached === undefined &&
    clientUp === null &&
    !ordinaryAdmitted &&
    verdict === null &&
    grantedSeat === null &&
    grantRefusal === null &&
    upFp !== undefined &&
    ownerAuthorized(io.env, upFp, sources.home);
  // A verified owner-seat answer for this run, or a signed always rule asked only where every
  // other door refused.
  const ownerSeat = seatApproved || (
    detached === undefined && clientUp === null && !ordinaryAdmitted && !ownerToken && verdict === null && grantedSeat === null &&
    ownerSeatRuleCovers(io.cwd, [root]) && ownerSeatRuleAdmits('team-up', io.cwd, dry, io, sources));

  const reprovePlacedGrant = () => placedSeatGrantAdmits({
    home: sources.home, io, entity: team.entity, root, cwd: io.cwd, op: 'up', now: sources.now?.(),
  });
  const placedGrant = clientUp === null && Object.keys(args.values).length === 0
    && [...args.flags].every(flag => flag === 'dry-run' || flag === 'json' || flag === 'serial')
    && reprovePlacedGrant();
  const createGranted = placedGrant || entityGrantAdmits(root, io, { home: sources.home, now: sources.now?.(), cwd: io.cwd });
  const noOwnerUpFlags = args.values.file === undefined && args.values.session === undefined
    && !args.flags.has('no-launch') && !args.flags.has('all') && !args.flags.has('retie') && args.values.rebind === undefined;
  const coordinatorUp = clientUp === null && noOwnerUpFlags && team.entity !== null
    && (entityCoordinatorUpAdmits(io, { home: sources.home, root, cwd: io.cwd, entity: team.entity, now: sources.now?.() ?? new Date(), team })
      || (leadsAuthorityOf(sources.home, root, sources.now?.() ?? new Date(), team) === 'own-team'
        && projectGrandOrchestratorForTeam(io, { home: sources.home, root, entity: team.entity }) !== null));
  // The map's admission, the trusted owner token, the granted seat, a passed delegation, a pane
  // the live file names for `up`, the entity coordinator inside owner-declared entity roots, or
  // the seat whose own registry record an active entity create-grant names.
  let named =
    ordinaryAdmitted ||
    ownerToken ||
    ownerSeat ||
    grantedSeat !== null ||
    delegated !== null ||
    delegateNamedFor(team, 'up', io) ||
    createGranted ||
    coordinatorUp ||
    clientUp !== null;

  const bootstrapRecord = !named && internal === undefined ? getTeam(sources.home, teamIdOf(root)) : null;
  const bootstrapManaged = bootstrapRecord?.bootstrap !== undefined;
  const bootstrapRefusal = (message: string): number => {
    refuse(io, json, 'up', { id: 'up.placement', message: plainText(message), repair: null });
    return 1;
  };
  const bootstrapInput = { home: sources.home, root, team, text: loaded.text, now: sources.now?.() ?? new Date() };
  const firstFile = !named && internal === undefined && bootstrapRecord === null && loaded.source === 'team-file';
  const bootstrapCheck = bootstrapManaged
    ? teamBootstrapLaunchOf(bootstrapInput, io)
    : firstFile ? freshTeamBootstrapLaunchOf(bootstrapInput, io) : null;
  if (bootstrapCheck !== null && 'why' in bootstrapCheck) return bootstrapRefusal(bootstrapCheck.why);
  const bootstrapLaunch = bootstrapCheck;
  const bootstrap = bootstrapLaunch?.enrollment ?? null;
  if (bootstrapManaged || bootstrapLaunch !== null) {
    if (bootstrapLaunch === null || bootstrap === null) return bootstrapRefusal(placementRefusal(caller));
    caller = bootstrapLaunch.lead.caller;
    restoreCaller = callerPaneIdentity(caller, io.env);
    if (Object.keys(args.values).length > 0 || [...args.flags].some((flag) => flag !== 'dry-run' && flag !== 'json')
      || [...scopedSeats].some((name) => name !== team.orchestrator)) {
      return bootstrapRefusal(`bootstrap starts only ${team.orchestrator} in its declared session`);
    }
    if (bootstrapLaunch.fresh === true && state !== 'absent') {
      return bootstrapRefusal('the proposed team needs an unused terminal-host session');
    }
    const why = bootstrapRecordProblem({ ...bootstrapInput, enrollment: bootstrap }, { checkSeats: true });
    if (why !== null) return bootstrapRefusal(why);
    scopedSeats.add(team.orchestrator);
    scoped = true;
    named = true;
  }

  // What would make `up` refuse. A dry run prints the plan anyway; a real run stops first.
  const refusals: UpRefusal[] = [];
  // No create-grant admits a run with no terminal: the record matches the caller's own registry
  // record, and a caller outside a terminal host session has none.
  if (detached !== undefined && !createGranted) {
    refusals.push({ id: 'up.detached', message: detached });
  } else if (!named) {
    // Dev mode mounts and says the placement as a warning; a dry run says it beside the plan it
    // would refuse. Anyone else is denied, and the bare word is the whole answer.
    if (!dev.on && !dry) {
      // The gate that refused names the contract row it refuses on; a run neither fallback
      // took is the bare `up.deny`.
      const grantedId = grantRefusal !== null && grantRefusal.startsWith('grant.')
        ? `up.grant-${grantRefusal.slice('grant.'.length)}`
        : undefined;
      const id = verdict?.kind === 'refused' ? verdict.id : grantedId;
      return denyUp(out, io, json, id, 'no-record', devModeExpiryLine(dev));
    }
    refusals.push({ id: 'up.placement', message: placementRefusal(caller) });
  }
  // The live file is the record. A verified copy that no longer matches is not a refusal.
  // A legacy or refused record still is: its text is the case, and dev mode warns instead.
  // No record at all is neither: it is the ordinary file, refused in no mode — a refusal pushed
  // only when dev mode was on was the inverse of what its id said. Dev mode keeps the notice.
  const approvalSource = loaded.source === 'registry' ? 'registry' as const : 'team-file' as const;
  const noApprovalNotice = dev.on && standing.kind === 'none'
    ? (isLite({ home: sources.home, root, env: io.env, team }) ? null : NO_APPROVAL_NOTICE)
    : null;
  if (standing.kind !== 'none' && standing.kind !== 'verified') {
    refusals.push({ id: 'up.never-approved', message: notInForce(standing, approvalSource) });
  }
  if (args.values.rebind !== undefined) {
    // This narrower operation uses the ordinary owner/lead map only. It consumes no client
    // grant or one-use owner token, and changes no caller-placement or send admission rule.
    if (!ordinaryAdmitted) return denyUp(out, io, json);
    const warning = dev.on ? devWarningLine(refusals, standing, caller) : '';
    if (refusals.length > 0) {
      const first = refusals[0]!;
      refuse(io, json, 'up', { id: first.id, message: first.message, repair: first.repair ?? null });
      return 1;
    }
    if (warning) stderrLine(`${devModeCallerGate(dev, warning) ?? warning}\n`);
    if (state !== 'running') {
      refuse(io, json, 'up', { id: 'up.rebind-session', message: `session ${session} is not running; nothing was rebound`, repair: null });
      return 1;
    }
    const seat = team.seats.find((one) => one.name === args.values.rebind);
    if (seat === undefined) {
      refuse(io, json, 'up', { id: 'up.rebind-seat', message: `no declared seat ${plainText(args.values.rebind)}`, repair: null });
      return 2;
    }
    return runSeatRebind({ root, dir, session, team, seat, sources, dry, json, io: out, actor: callerLabel(caller) });
  }
  // The budget readings the gate refuses on are the live file's own: a standing that is not
  // verified names no account at all, not even for a dry run's plan.
  const budgets = budgetsInForceOf(standing, team);

  // Doctor describes the whole team's lobby. Actual startup-read refusals come from the
  // fresh launch folders and CLIs below, including the final live recheck.
  const cliLookupWarnings: string[] = [];
  if (sources.doctor) {
    const findings = doctorFindings(team, root, dir, session, sources.doctor, loaded.warnings, standing, team, [], [], rulesOriginOf(loaded.source));
    for (const finding of findings) {
      // A restore child's version probe cannot establish what the existing terminal session
      // can launch. Run each eligible seat's planned command through the normal terminal-host
      // launch path; its own launch result reports a failure without holding sibling seats.
      // This exception is only the typed version-probe failure, never another doctor refusal.
      if (internal?.restore === true && finding.cliVersionUnavailable !== undefined) {
        const { binary, seats } = finding.cliVersionUnavailable;
        cliLookupWarnings.push(`${seats.join(', ')}: the restore process could not read ${binary}'s version; the terminal host will resolve each seat's launch command`);
        continue;
      }
      // When bringing up named seats only, a missing client on an unnamed seat is a warning, never a refusal.
      if (scopedSeats.size > 0 && finding.cliVersionUnavailable !== undefined
        && !finding.cliVersionUnavailable.seats.some((seatName) => scopedSeats.has(seatName))) {
        cliLookupWarnings.push(`warning: ${finding.text}`);
        continue;
      }
      if (!blocksLaunch(finding)) continue;
      if (!dev.on && (finding.text.includes('team approve') || finding.text.includes('never approved'))) continue;
      if (!finding.text.includes(' is read at start by ')) refusals.push({ id: 'up.doctor', message: finding.text });
    }
  }
  const samples: SwapSample[] = [];
  const readAt = () => (sources.now?.() ?? new Date()).getTime();
  const crossed = (machine: Machine) => launchLimit(machine, team.machine, samples, readAt());
  const machine = sources.machine?.(root);
  let loadRefusal: string | null = null;
  if (machine) {
    const problem = crossed(machine);
    if (problem) {
      if (machine.loadPerCore !== null && machine.loadPerCore > team.machine.loadStart) loadRefusal = problem;
      // The incident log: the refusal and the readings it was decided on, one line in the
      // project's own log, through the same sink every command logs through. It changes no
      // decision. Written only when this call is one that may run `up` — the refusals above
      // accumulate rather than return, so a caller the caller gate refused must leave every
      // file as it was — and not on a dry run, which decides nothing.
      if (!dry && (ordinaryAdmitted || delegated !== null || grantedSeat !== null || createGranted || ownerToken || ownerSeat || clientUp !== null)) {
        logLine(dir, 'up', callerLabel(caller), `refused: ${problem} — readings: ${readingsText(machine)}`, sources.now?.() ?? new Date());
      }
      refusals.push({ id: 'up.machine', message: problem });
    }
  }

  if (dry && coldMove && state !== 'absent') {
    refusals.push({ id: 'up.stopped', message: `herdr does not prove session ${team.project} is unused` });
  }
  if (state === null) refusals.push({ id: 'up.herdr', message: "herdr doesn't answer" });
  if (state === 'stopped') {
    if (coldMove) {
      state = 'absent';
    } else if (Object.hasOwn(readState(dir).sessions, session)) {
      clearStopped = true;
      state = 'absent';
    } else {
      refusals.push({ id: 'up.stopped', message: `session ${session} is stopped` });
    }
  }
  if (retie && state !== 'running' && state !== null) {
    refusals.push({ id: 'up.retie-session', message: `session ${session} is not running; --retie re-ties a running team and starts nothing` });
  }
  const adoptedUnrecorded = new Map<string, AdoptedUnrecordedAgent>();
  const unrecordedUntouched: UnrecordedAgentSummary[] = [];
  const agents = state === 'running' ? sources.agents(session) : [];
  if (state === 'running') {
    const recorded = readState(dir).sessions[session]?.seats ?? {};
    if (agents === null) {
      refusals.push({ id: 'up.agents', message: `session ${session} runs, and its agents can't be read` });
    } else {
      // §5: a seat recorded waiting was left in its pane for the owner — by `add`, whose seat
      // was never renamed, so herdr lists its pane with no `name` field at all. That agent is
      // known by its pane, whatever its name is now: the resume path verifies pane and process
      // itself, and its prompt is the only way the owner can finish the seat.
      // The file is the truth: a record for a seat the file no longer declares names nothing of
      // this team's, and the pane it claims is no reason to know an agent there (`seatOfFile`).
      const declared = new Set(team.seats.map((seat) => seat.name));
      const waitingPanes = new Set(
        Object.entries(recorded)
          .filter(([name, seat]) => seat.waiting && seatOfFile(name, seat, declared))
          .map(([, seat]) => seat.pane)
          .filter((pane) => pane !== undefined),
      );
      // A seat left at `launched` — a run stopped between "the pane exists" and "the seat has
      // its name" — is the run's own half-finished work, and herdr lists its agent with no name
      // (or another one) on the pane this state records. That pane is known the way the waiting
      // one is: the resume path verifies pane, process and rename before recording anything.
      // Only `launched` qualifies here — a seat at `named` or `ready` normally has its name, so
      // a foreign agent on its pane is refused exactly as before. The exception is the host
      // restore below: a launch record's pane comes back unnamed, and only the proof may decide
      // it.
      const launchedPanes = new Set(
        Object.entries(recorded)
          .filter(([name, seat]) => seat.stage === 'launched' && seatOfFile(name, seat, declared))
          .map(([, seat]) => seat.pane)
          .filter((pane) => pane !== undefined),
      );
      // A host restore keeps the places and clears the names: a launch record's pane comes back
      // with an entry the host does not name (or names with something else). That pane is still
      // this state's own to read: `seatPlan` proves it — the recorded place, the process the
      // launch did not leave, the declared CLI and the conversation — and adopts it only when
      // the proof holds. A failed proof is that seat's `left out`, never a touch, so the run
      // goes on instead of refusing the whole session for a record it can examine. A pane no
      // launch record names still refuses exactly as before.
      const launchRecords = Object.entries(recorded)
        .filter(([name, seat]) => seat.stage === 'ready' && seat.pane !== undefined && seat.workspace !== undefined && seat.launched !== undefined && seat.waiting === undefined && seatOfFile(name, seat, declared));
      const restorePanes = new Set(launchRecords.map(([, seat]) => seat.pane).filter((pane) => pane !== undefined));
      // A restored pane can come back under an id the record has never stored. It is this
      // state's when the running CLI and the conversation id match the agent record. The title
      // is not read. A pane that does not match still refuses below.
      const conversationPanes = new Set<string>();
      if (sources.launch?.foreground && sources.launch.processInfo) {
        for (const [name, held] of launchRecords) {
          const declaredSeat = team.seats.find((item) => item.name === name);
          if (!declaredSeat || held.pane === undefined || held.agent_session === undefined) continue;
          const match = restoredPaneByConversation({
            home: sources.home,
            session,
            seat: name,
            cli: declaredSeat.cli,
            recordedPane: held.pane,
            recordedSession: held.agent_session,
            agents,
            foreground: (pane) => sources.launch?.foreground(session, pane) ?? null,
            processes: (pane) => sources.launch?.processInfo?.(session, pane) ?? null,
          });
          if (match) conversationPanes.add(match.pane);
        }
      }
      // The workspace is part of the same reading: a restore can leave a second pane beside the
      // seat's own in it, and the weak proof is the reading that refuses that seat when the
      // second pane leaves no way to tell which is the seat. The pane itself is never touched.
      const restoreWorkspaces = new Set(
        launchRecords
          .filter(([, seat]) => agents.some((agent) => agent.pane === seat.pane && agent.name === null))
          .map(([, seat]) => seat.workspace)
          .filter((workspace) => workspace !== undefined),
      );
      // A force-close — a non-owner's `remove` — leaves its seat's pane running and renames the
      // agent out of the seat's name (`<name>-left`, then `-left-2`, `-left-3`, …: remove.ts's
      // `leftName`). That base may no longer be a seat the file declares, so the family is read
      // off the name's shape alone (`leftoverName`, beside the mint), never off this file: a
      // leftover is skipped the way the two pane sets above are, left running and un-managed,
      // and every other unrecorded name still refuses below.
      // An orphaned seat pane — a workspace this team made for one of its seats, every pane in
      // that seat's folder, named by no record (src/launch/orphan-panes.ts) — is the team's own
      // leftover, which this run closes before the seat's launch; it does not refuse the run. A
      // restore pass and `--retie` read it as before.
      const orphanPanes = new Set(internal?.restore === true || internal?.restoreMissingOnly === true || retie
        ? []
        : teamSeatOrphans({
            places: teamPlaces({ ...team, session }, root, sources.home),
            declared: team.seats,
            root,
            home: sources.home,
            session,
            state: readState(dir).sessions[session],
            seats: declaredOrphanSeats({ ...team, session }, root, sources.home, readState(dir).sessions[session]),
            reads: {
              workspaces: sources.workspaces?.(session) ?? null,
              agents,
              workspacePanes: (workspace) => sources.launch?.workspacePanes?.(session, workspace) ?? null, paneCwd: (pane) => sources.launch?.paneCwd?.(session, pane) ?? null, processes: (pane) => sources.launch?.processInfo?.(session, pane) ?? null, foreground: (pane) => sources.launch?.foreground(session, pane) ?? null,
            },
          }).flatMap((orphan) => orphan.panes));
      const unknown = agents.filter(
        (agent) =>
          !(agent.name && Object.hasOwn(recorded, agent.name)) &&
          !(agent.name && leftoverName(agent.name)) &&
          !waitingPanes.has(agent.pane) &&
          !launchedPanes.has(agent.pane) &&
          !restorePanes.has(agent.pane) &&
          !conversationPanes.has(agent.pane) &&
          !restoreWorkspaces.has(agent.workspace) &&
          !orphanPanes.has(agent.pane),
      );
      if (unknown.length) {
        if (internal?.restore === true || internal?.restoreMissingOnly === true) {
          const classified = classifyUnrecordedRestoreAgents({
            home: sources.home,
            session,
            seats: team.seats,
            recorded,
            unknown,
            workspacePanes: (workspace) => sources.launch?.workspacePanes?.(session, workspace) ?? null,
            paneCwd: (pane) => sources.launch?.paneCwd?.(session, pane) ?? null,
            foreground: (pane) => sources.launch?.foreground(session, pane) ?? null,
            processes: (pane) => sources.launch?.processInfo?.(session, pane) ?? null,
          });
          for (const one of classified.adopted) adoptedUnrecorded.set(one.seat, one);
          unrecordedUntouched.push(...classified.untouched);
        } else {
          refusals.push({
            id: 'up.unknown',
            message: `session ${session} has ${unknown.length} agent${unknown.length === 1 ? '' : 's'} this file's state doesn't record: \`up\` never touches a running team`,
          });
        }
      }
    }
  }

  const lobby = teamLobby;
  // Missing or project-relative trust is not a refusal: the run trusts the lobby and the project
  // root, both absolute, and says so once (src/file/migrate.ts derivedTrust).
  const derived = derivedTrust({ ...team, session }, root, sources.home);
  if (derived !== null) {
    team = { ...team, trust: derived.trust };
    // Said to a run that may launch; a caller the gate refused is told only its refusal.
    if (named) stderrLine(`team up: ${plainText(derived.warning)}\n`);
  }

  const recorded = readState(dir).sessions[session];
  // Carried start folders that do not read stop the run here, before anything is launched.
  const carriedProblem = carriedStartFolderProblem(recorded, session, dir);
  if (carriedProblem !== null) {
    refuse(io, json, 'up', { id: 'up.carried-start', message: plainText(carriedProblem), repair: null });
    return 1; // exit: up.carried-start
  }
  const workspaces = sources.workspaces?.(session) ?? null;
  // What each recorded seat's pane holds, read from its pane: what decides whether the seat is
  // still the seat, or whether it must be launched again. Only a running session has panes, and
  // a herdr that can't tell gives null — read exactly as a seat with no record.
  const processes: Record<string, PaneProcesses | null> = {};
  const movedProcesses: Record<string, PaneProcesses | null> = {};
  // Pin the old location: a later record write must not turn the new pane into the proof target.
  const restoreOriginals = new Map<string, RecordedPane>(Object.entries(recorded?.seats ?? {})
    .map(([name, seat]) => [name, { pane: seat.pane, workspace: seat.workspace }]));
  const restoreKept = new Map<string, NonNullable<UpSeat['restoreKeep']>>();
  for (const adopted of adoptedUnrecorded.values()) {
    restoreKept.set(adopted.seat, { reason: 'adopted unrecorded agent in place', uncertain: false });
  }
  const restoreAtShell = new Set<string>();
  const managedScope = { root, dir, session, team, sources };
  const managedTargets = new Map<string, ManagedRestore>();
  const managedFinishing = new Set<string>();
  const managedHolds = new Set<string>();
  const ownerHandoff = internal?.ownerHandoff;
  // Seats whose CLI exited in their own live shell: kept as they are, with no adoption or repair.
  const restoreExited = new Set<string>();
  // Seats the restore relaunches in their own pane for the managed Codex endpoint they lost: no
  // longer kept, so every later step (the guard, the rename, the record) treats them as planned.
  const restoreEndpointRepairs = new Set<string>();
  const restoreKeepOf = (name: string): UpSeat['restoreKeep'] => {
    if (restoreEndpointRepairs.has(name) || managedTargets.has(name)) return undefined;
    const kept = restoreKept.get(name);
    if (kept !== undefined) return kept;
    if (internal?.restoreMissingOnly !== true) return undefined;
    const held = recorded?.seats[name];
    if (isLeadSeat(team, name) && held !== undefined && waitingChannelRestore(dir, session, name, held)) return undefined;
    const reading = recordedPaneRead(restoreOriginals.get(name), {
      workspaces: () => sources.workspaces?.(session) ?? null,
      panes: (workspace) => sources.launch?.workspacePanes?.(session, workspace) ?? null,
      agents: () => {
        evictHerdrAgentList(aim(session));
        return sources.launch?.agents(session) ?? null;
      },
      process: (pane) => {
        evictHerdrPaneProcessInfo(pane, aim(session));
        return sources.launch?.processInfo?.(session, pane) ?? null;
      },
    });
    if (reading === 'gone') return undefined;
    // A pane the host restored at its own bare shell holds no seat: a host restart brings back
    // a CLI that cannot resume (Grok Build on 2026-11-12) as an empty prompt. The restore runs
    // the seat's own line in that same pane, as `team up` does; nothing is created or closed.
    // The reading is fresh each time it is asked (a kept pane is cached, this one is not), so a
    // program that appears in the pane before the launch makes it kept again and nothing runs.
    // Once read at its bare shell, the seat stays launchable for the rest of this run: the launch
    // it plans puts a CLI in that pane, and the steps after it (the rename, the record) must not
    // read that CLI as a pane to keep. The launch itself re-reads the pane just before it runs.
    if (restoreAtShell.has(name)) return undefined;
    if (reading === 'present') {
      const pane = restoreOriginals.get(name)?.pane;
      if (pane !== undefined) {
        evictHerdrPaneProcessInfo(pane, aim(session));
        const inPane = sources.launch?.processInfo?.(session, pane) ?? null;
        if (paneHoldsOnlyShell(inPane)) {
          // The launch's own shell, still alive: the host never restarted this pane, so the CLI
          // exited by itself. A restore does not bring it back; the seat notice tells its lead.
          if (cliExitedInRecordedShell(recorded?.seats[name], inPane, sources.launch?.processStartOf ?? processStartOfPane)) {
            const exited = { reason: `its CLI exited in its own pane; a restore does not restart it (team restart ${name})`, uncertain: false, exited: true as const };
            restoreExited.add(name);
            restoreKept.set(name, exited);
            return exited;
          }
          restoreAtShell.add(name);
          return undefined;
        }
      }
    }
    // A pane the restore keeps whose Claude Code shows it is not signed in is kept, not ready.
    const keptSeat = team.seats.find((one) => one.name === name);
    const keptPane = restoreOriginals.get(name)?.pane;
    if (reading === 'present' && keptPane !== undefined && keptSeat !== undefined
      && anthropicClaudeSeat({ cli: keptSeat.cli, vendor: keptSeat.vendor })
      && readScreen(keptSeat.cli, sources.launch?.paneText(session, keptPane) ?? undefined).kind === 'login') {
      const stop = signInStop(keptSeat.cli);
      const signedOut = { reason: `${stop.name}. ${stop.step}`, uncertain: false, signedOut: true as const };
      restoreKept.set(name, signedOut);
      return signedOut;
    }
    const result = {
      reason: reading === 'present'
        ? 'restore left the recorded pane untouched; it is still present'
        : 'restore cannot prove the recorded pane is gone; left untouched',
      uncertain: reading === 'unread',
    };
    restoreKept.set(name, result);
    return result;
  };
  if (state === 'running' && sources.launch?.processInfo) {
    const readProcess = sources.launch.processInfo;
    for (const [name, held] of Object.entries(recorded?.seats ?? {})) {
      // A pane with no recorded identity is read too: a bare shell is visible without one.
      // The close path still requires the identity; this reading only lets the plan say so.
      if (held.pane) processes[name] = readProcess(session, held.pane);
    }
    // A ready seat the host moved: the pane naming it is read when the recorded pane holds no
    // process at all, exactly one agent names the seat, and that agent's live session is the
    // recorded conversation. The plan proves the same tie again; this reading lets it adopt the
    // moved pane's process identity.
    if (agents !== null) {
      for (const [name, held] of Object.entries(recorded?.seats ?? {})) {
        const seat = team.seats.find((item) => item.name === name);
        if (!seat || held.stage !== 'ready' || !held.launched || !held.pane || !held.workspace) continue;
        if ((processes[name] ?? null) !== null) continue;
        if (agents.some((agent) => agent.pane === held.pane)) continue;
        const named = agents.filter((agent) => agent.name === name);
        if (named.length !== 1) continue;
        const candidate = named[0];
        if (candidate === undefined || candidate.session === undefined || candidate.session === '') continue;
        const continuity = continuityIdOf(
          recordedSeatContinuity({ home: sources.home, root, herdrSession: session, seat, state: held }),
          held,
        );
        if (continuity === null || candidate.session !== continuity) continue;
        movedProcesses[name] = readProcess(session, candidate.pane);
      }
    }
  }
  const readings = loadReadings(dir);
  const spend = loadSpendReadings(dir);
  // What makes a standing that is not verified safe is not the defaults' own values —
  // `defaultBudgets` names no account, and `seatBudget` reads it `clear`: permissive as a
  // value. It is the ordering: the refusal above is carried into every exit below, and this
  // guard keeps the planning pass from consulting a budget at all, so a file no approval
  // covers
  // buys nothing from the budget, not even a mark in a dry run's plan.
  const budgetGate = sources.seatBudget ?? seatBudget;
  const budgetOf = (seat: (typeof team.seats)[number]) =>
    standing.kind === 'verified' ? budgetGate(budgets, readings, seat, readAt(), spend) : { kind: 'clear' as const };
  // One writer per run: a seat's provisional line on a terminal, its one final record either
  // way, and every other line of the run on stderr, after the record it belongs to. It exists
  // from here, before the planning pass, because the launch-line note is one of its detail lines.
  // It is handed the raw pair on purpose: the writer cleans its own fields and draws its own
  // `\r\x1b[K` on a TTY, and the cleaned pair would strip those bytes. Under `--json` the same
  // writer feeds the document instead of the terminal: the final records are kept whole, in
  // order — the last one is the run's `action_summary` — and every other line is a note. The
  // provisional lines are off (nothing is a terminal in that mode).
  const finalRecords: string[] = [];
  const records = progressWriter({
    stdout: (text) => {
      if (!json) {
        io.stdout(text);
        return;
      }
      for (const line of text.split('\n')) if (line !== '') finalRecords.push(line);
    },
    stderr: (text) => {
      if (json) collect(text);
      else io.stderr(text);
    },
    isTTY: json ? false : (io.stdoutIsTTY ?? false),
  });
  const seats: UpSeat[] = [];
  const refused = new Set<string>();
  // Whether a restored seat must be launched again for its managed endpoint. The seat's own
  // launch line must be one that would start a managed endpoint now. A usable record that is
  // provably dead is relaunched, and so is a ready seat whose record is absent or unusable,
  // including a recorded line that carries the --no-daemon a failed start appended. A policy
  // that plans no endpoint, or a live record this build cannot prove dead, keeps the pane.
  const endpointRelaunch = (seat: Seat, held: SeatState, launch: string): boolean => {
    const liveness = sources.codexEndpoint;
    if (liveness === undefined || sources.launch?.codexEndpoint === undefined) return false;
    const profile = profileFor(seat.cli);
    if (profile === null) return false;
    const daemon = codexDaemonForSeat({ home: sources.home, root, team, seat: seat.name, session });
    if (!managedCodexLaunch({
      cli: profile.cli,
      binary: profile.binary,
      codexDaemon: daemon,
      stateDir: dir,
      launch,
      command: launch,
      ...(seat.gitIdentity === undefined ? {} : { gitIdentity: seat.gitIdentity }),
    })) return false;
    const record = readRecordedCodexEndpoint(held.codex_endpoint, held.presence_binding);
    if (record === null) return true;
    if (held.launch_line !== undefined && codexCommandHasFlag(held.launch_line, '--no-daemon')) return true;
    const read = recordedEndpointState({
      dir,
      session,
      seat: seat.name,
      record,
      ...(liveness.runtimeRoot === undefined ? {} : { runtimeRoot: liveness.runtimeRoot }),
      alive: liveness.alive,
      startOf: liveness.startOf,
      isSocket: liveness.isSocket,
    });
    return read.kind === 'dead';
  };
  // The entity model rule, read at the first seat this run would launch and kept for the rest:
  // a run with nothing to start reads no policy.
  let launchRule: EntityModelRule | null = null;
  const ruleOf = (): EntityModelRule => (launchRule ??= readEntityModelRule(sources.home, team));
  const undeclared = [...scopedSeats].filter((name) => !team.seats.some((seat) => seat.name === name));
  if (undeclared.length > 0) {
    refusals.push({ id: 'up.seat', message: `no declared seat ${undeclared.map(plainText).join(', ')}; nothing was started` });
  }
  for (const seat of team.seats) {
    if (internal?.restore === true && recorded?.stopped_seats?.[seat.name] !== undefined) continue;
    const held = recorded?.seats[seat.name];
    const declaresChannel = channelLaunchEnabled(held?.launch_line) || channelLaunchEnabled(seat.launch);
    const restoring = held?.launched !== undefined
      && seatProcessVerdict(held.launched, processes[seat.name] ?? null) === 'replaced';
    const quiet = held?.pane !== undefined && restoring && declaresChannel
      ? await channelRestoreQuiet(root, session, seat.name, sources)
      : false;
    // The pane text the plan read for this seat, so the sign-in check below adds no second read.
    const readForPlan = new Map<string, string | null>();
    const planSeat = (keep: UpSeat['restoreKeep']): UpSeat => seatPlan(
      standing,
      team,
      seat,
      recorded?.seats[seat.name],
      agents,
      workspaces,
      state === 'running',
      root,
      sources.home,
      session,
      processes,
      movedProcesses,
      (pane) => {
        const text = sources.launch?.paneText(session, pane) ?? null;
        readForPlan.set(pane, text);
        return text;
      },
      // A passed delegation is not the owner, pane or seat. Every other caller keeps today's
      // reading: anyone but a seat.
      delegated === null && caller.kind !== 'seat',
      true,
      // The seat this run is inside: a proven drift on it is refused where the plan is built,
      // before any close can reach the pane that holds this process.
      caller.kind === 'seat' ? caller.name : null,
      rulesOriginOf(loaded.source),
      recorded?.seats[seat.name] === undefined ? recorded?.retained_seats?.[seat.name] : undefined,
      (pane) => sources.launch?.foreground(session, pane) ?? null,
      endpointRelaunch,
      worktreeOf(recorded, seat.name)?.path,
      (pane) => sources.launch?.processInfo?.(session, pane) ?? null,
      quiet,
      keep,
      restoreWorktreeOf(team, root, recorded, seat.name),
    );
    const handoff = internal?.restore === true && !seat.human && !seat.stopped && !seat.parked
      ? managedRestoreReading(managedScope, seat) : { kind: 'ordinary' as const };
    let planned: UpSeat;
    if (handoff.kind === 'ready') {
      const target = handoff.target;
      const grantOrDevAdmits = isLite({ home: sources.home, root, team, env: io.env })
        || machineLocalFast(sources.home)?.on === true
        || (team.entity !== null && entityHasGeneralGrant(sources.home, team.entity, 'up', sources.now?.() ?? new Date()));
      if (isLite({ home: sources.home, root, team, env: io.env })) noteLiteOnce({ home: sources.home, root, team, env: io.env }, io);
      const ownerRequiresAnswer = isMainOrchestrator(team, seat.name)
        && !grantOrDevAdmits
        && (ownerHandoff?.seat !== seat.name || ownerHandoff.generation !== target.generation);
      const why = ownerRequiresAnswer ? "its empty shell awaits the owner's signed answer on the owner page"
        : checkManagedConversation(managedScope, seat, target);
      if (why === null) {
        const { restoreKeep: _keep, stage: _stage, ...base } = planSeat({ reason: 'shell handoff', uncertain: false });
        managedTargets.set(seat.name, target);
        restoreAtShell.add(seat.name);
        planned = {
          ...base,
          ...provenResume(base, target.id),
          launch: held?.launch_line !== undefined ? withoutOwnCliHookSettings(seat.cli, held.launch_line, dir, session, seat.name) : base.launch,
          resolveSession: target.id,
          resumeRequired: true,
          ...(held?.start_cwd === undefined ? {} : { startCwd: held.start_cwd }),
          repair: { pane: target.pane, workspace: target.workspace, launched: { shell: target.shell, cli: [] }, cli: seat.cli, reuse: true },
        };
      } else {
        const kept = { reason: why, uncertain: true };
        restoreKept.set(seat.name, kept);
        managedHolds.add(seat.name);
        internal?.onHandoffHold?.(seat.name, why);
        planned = planSeat(kept);
      }
    } else if (handoff.kind === 'finishing') {
      const base = planSeat(undefined);
      const target = handoff.target;
      const why = checkManagedConversation(managedScope, seat, target);
      if (why === null && (base.stage === 'launched' || base.stage === 'named') && base.agentLive
        && base.repair === undefined && base.adopted === undefined
        && base.pane === target.pane && base.workspace === target.workspace) {
        managedTargets.set(seat.name, target);
        managedFinishing.add(seat.name);
        planned = { ...base, launch: held?.launch_line !== undefined ? withoutOwnCliHookSettings(seat.cli, held.launch_line, dir, session, seat.name) : base.launch, resolveSession: target.id, resumeRequired: true };
      } else {
        const reason = why ?? 'its recorded CLI cannot yet finish its ready proof without another launch';
        const kept = { reason, uncertain: true };
        restoreKept.set(seat.name, kept);managedHolds.add(seat.name);
        internal?.onHandoffHold?.(seat.name, reason);
        planned = planSeat(kept);
      }
    } else if (handoff.kind === 'hold') {
      const kept = { reason: handoff.reason, uncertain: true };
      restoreKept.set(seat.name, kept);
      managedHolds.add(seat.name);
      internal?.onHandoffHold?.(seat.name, handoff.reason);
      planned = planSeat(kept);
    } else {
      planned = planSeat(restoreKeepOf(seat.name));
    }
    const quotaHold = !retie && !seat.human && !seat.stopped && (!scoped || scopedSeats.has(seat.name))
      ? accountQuotaHold(sources.home, quotaSeat(root, session, seat), readAt())
      : undefined;
    if (quotaHold !== undefined) {
      seats.push({ ...planned, stopped: true, retieSkip: `${accountQuotaWords(quotaHold)}; left as it is` });
      continue;
    }
    // A live seat recorded ready whose screen shows it is not signed in is not ready: it is left
    // out with the owner's step, and nothing is typed into it.
    if (anthropicClaudeSeat({ cli: seat.cli, vendor: seat.vendor }) && planned.restoreKeep === undefined && planned.stage === 'ready'
      && planned.pane !== undefined && planned.repair === undefined && !planned.human && !planned.stopped
      && readScreen(seat.cli, (readForPlan.has(planned.pane) ? readForPlan.get(planned.pane) : sources.launch?.paneText(session, planned.pane)) ?? undefined).kind === 'login') {
      const stop = signInStop(seat.cli);
      const reason = `${stop.name}. ${stop.step}`;
      const { adopted: _adopted, restored: _restored, ...held } = planned;
      planned = { ...held, liveHold: reason, signedOut: true };
    }
    // A host restart keeps a seat's pane and drops its name. The restore keeps that pane as it
    // is, but the seat is still read for an adoption: one in the very pane and workspace the
    // record names is carried, so the plan renames the pane back (by the adoption's own proof)
    // instead of leaving the team unplaced. Anything else the open reading planned is dropped.
    if (!managedHolds.has(seat.name) && planned.restoreKeep !== undefined && planned.restoreKeep.signedOut !== true && !planned.human && !planned.stopped && !restoreExited.has(seat.name)) {
      const open = planSeat(undefined);
      const held = recorded?.seats[seat.name];
      if (open.adopted !== undefined && held !== undefined
        && open.adopted.pane === held.pane && open.adopted.workspace === held.workspace) {
        planned = { ...planned, adopted: open.adopted };
      } else if (restoreEndpointRepair(open, held)) {
        // A Codex seat whose managed endpoint died with the machine: its restored TUI runs on an
        // app-server some other Codex process started, so adopting it in place would leave its
        // tools under that server, placed in no seat's pane (or another seat's). The open plan
        // already proved the pane (its conversation, or the CLI alone at an idle prompt) and held
        // a busy one; it exits that CLI in its own pane and runs the seat's line there, resuming
        // the proven conversation on a fresh endpoint. Nothing else the open reading planned is
        // carried.
        restoreEndpointRepairs.add(seat.name);
        restoreKept.delete(seat.name);
        planned = open;
      }
    }
    // The last word on a launch that resumes: a conversation already live on another pane is
    // never started a second time, whatever the record's stage said. The seat is held with
    // nothing launched and nothing closed; `team up --rebind <seat>` ties the live pane.
    if (planStartsProcess(planned)) {
      const livePane = liveConversationElsewhere({
        resume: planned.resume ?? planned.registry?.sessionId,
        inPlace: planned.repair?.pane,
        cli: seat.cli,
        agents,
      });
      if (livePane !== null) {
        const kept: UpSeat = { ...planned };
        delete kept.repair;
        delete kept.replacedPane;
        delete kept.leftWorkspace;
        delete kept.closeLeftover;
        delete kept.resume;
        delete kept.freshStart;
        delete kept.sweep;
        planned = {
          ...kept,
          stage: held?.stage ?? 'ready',
          ...(held?.pane === undefined ? {} : { pane: held.pane }),
          ...(held?.workspace === undefined ? {} : { workspace: held.workspace }),
          sessionDoubt: `its recorded conversation is live on pane ${livePane}; a second copy is never launched; nothing closed (team up --rebind ${seat.name} ties that pane)`,
        };
      }
    }
    // `--retie` launches, closes and relaunches nothing. A seat the plan would start (a parked
    // seat with no running pane, a gone pane, a repair that exits the CLI) is left out with its
    // reason, before its start folder is checked, so one parked seat's folder never refuses the
    // whole repair. Nothing is swept either: a vacated workspace waits for a plain `team up`.
    if (retie && !planned.stopped && !planned.human) {
      const wouldStart = planStartsProcess(planned);
      const kept: UpSeat = { ...planned };
      delete kept.sweep;
      delete kept.closeLeftover;
      if (wouldStart && planned.sessionDoubt === undefined) {
        seats.push({
          ...kept,
          stopped: true,
          retieSkip: retieSkipReason(planned, held?.pane, session),
        });
        continue;
      }
      planned = kept;
    } else if (retie) {
      const kept: UpSeat = { ...planned };
      delete kept.sweep;
      planned = kept;
    }
    // `team up <seat>`: a seat this run does not name is left exactly as it is — nothing launched,
    // closed, relaunched, renamed or swept for it.
    if (scoped && !scopedSeats.has(seat.name)) {
      if (!planned.human) {
        const kept: UpSeat = { ...planned };
        delete kept.sweep;
        delete kept.closeLeftover;
        seats.push({ ...kept, stopped: true, retieSkip: 'not named in this run; left as it is' });
        continue;
      }
    }
    // A repair that exits or closes a live pane never runs on the pane this run's own command
    // stands in (it would end the run), and never on the orchestrator's live pane unless this run
    // names that seat: the orchestrator's pane is where the owner talks to the team, so an
    // unattended restore leaves it and says how to cycle it. A repair that only
    // launches into a pane already back at its shell (`reuse`) closes nothing and stays.
    if (planned.repair !== undefined && planned.repair.reuse !== true) {
      const holdsCaller = isCallerPane(restoreCaller, planned.repair.pane, session);
      const leadUnnamed = seat.name === team.orchestrator && !scopedSeats.has(seat.name);
      if (holdsCaller || leadUnnamed) {
        const kept: UpSeat = { ...planned };
        delete kept.sweep;
        delete kept.closeLeftover;
        delete kept.repair;
        seats.push({
          ...kept,
          stopped: true,
          retieSkip: holdsCaller
            ? restoreCaller?.session === null
              ? 'its pane may be the one this command runs in (that pane\'s session could not be told); nothing exited or closed (run team restart for it from another pane)'
              : 'its pane is the one this command runs in; nothing exited or closed (run team restart for it from another pane)'
            : `the orchestrator's live pane is not exited by a restore that does not name it; left as it is (team restart ${seat.name}, or team up ${seat.name})`,
        });
        continue;
      }
    }
    // The granted seat's own pane is not relaunched and not closed. The skip is the whole of
    // that seat's plan, including a repair the owner's `up` would have performed.
    if (grantedSeat !== null && seat.name === grantedSeat) {
      seats.push({
        ...planned,
        grantKeep: 'left as it is; a granted up does not relaunch or close the orchestrator\'s seat',
      });
      continue;
    }
    // A stopped seat, a human's pane, one without a profile, and one already ready are left out
    // of the budget. A seat resumed into a live workspace starts nowhere new, but its reading is
    // still said.
    if (planned.restoreKeep !== undefined || planned.human || planned.unidentifiedHold || planned.sessionDoubt || planned.stopped || !profileFor(seat.cli) || planned.stage === 'ready') {
      seats.push(planned);
      continue;
    }
    const placed = planned.stage === undefined || !planned.pane;
    // Whether this plan runs the seat's launch line — the same test the plan's launch step and
    // its launch refusal use. A recorded seat whose pane the host still lists while no agent is
    // live in it launches again in that pane, so its line is judged even though nothing new is
    // placed. A waiting seat and one resumed into a live pane run nothing now, and are not judged.
    const willLaunch = launchWillRun(planned);
    // The entity model rule's word on the model this line names, read before the workspace is
    // made. The planned line is the one the launch runs — the file's, or the registry's recorded
    // line for a restored seat.
    const policyProblem = willLaunch
      ? launchRefusal({ name: seat.name, role: seat.role, cli: planned.cli, launch: planned.launch }, ruleOf())
      : null;
    // The seat's own launch line, checked where the seat starts: a `miss` leaves this seat out
    // before its workspace is made, and the other seats go on. A note is told, never refused —
    // once, on the terminal, and on stderr on a real run as `doctor` says it. A seat resumed
    // into an existing pane is checked where that pane runs, when the state records it
    // (`start_cwd`); without it the line is not checked at all — the file's folder is not
    // where that pane is, so refusing or passing on it would be a guess.
    const doctor = sources.doctor;
    const resumeCwd = recordedStartFolder(recorded?.seats[seat.name]);
    const line = doctor
      ? placed
        ? launchLineFinding(team, seat, root, { onPath: (binary) => doctor.onPath(binary), home: doctor.home, state: recorded })
        : typeof resumeCwd === 'string' && resumeCwd !== ''
          ? launchLineFinding(
              team,
              seat,
              root,
              { onPath: (binary) => doctor.onPath(binary), home: doctor.home, state: recorded },
              { cwd: resolve(root, resumeCwd), folder: resumeCwd },
            )
          : {
              level: 'note' as const,
              why: 'its launch line was not checked: the seat is resumed and its state records no start folder',
            }
      : null;
    // The note is the writer's detail line on a real run: one line, cleaned like a record's
    // fields, whatever the launch line's word holds. A dry run has no run, and its note goes to
    // stdout with the plan it belongs to.
    if (line?.level === 'note') {
      const note = `  note ${seat.name}: ${line.why}`;
      if (dry) {
        if (json) collect(note);
        else out.stdout(`${plainLine(note)}\n`);
      } else records.detail(note);
    }
    // The plan, the record and the log hold the reason in words (`record`); the full finding —
    // the start folder it names — rides along as the record's stderr detail only.
    const launchProblem =
      line?.level === 'miss'
        ? {
            launchProblem: line.record ?? line.why,
            ...(line.record ? { launchProblemDetail: line.why } : {}),
          }
        : policyProblem === null
          ? {}
          : { launchProblem: policyProblem };
    if (!placed) {
      const budget = budgetOf(seat);
      const tree = worktreeOf(recorded, seat.name);
      seats.push({
        ...planned,
        ...launchProblem,
        ...(budget.kind === 'clear' ? {} : { budget }),
        ...(tree === undefined ? {} : { worktree: tree.path }),
        ...(resumeCwd === undefined ? {} : { startCwd: resumeCwd }),
      });
      continue;
    }
    const tree = worktreeOf(recorded, seat.name);
    const cwdRefusal = seatCwdRefusal(seat, recorded?.worktrees, root, { home: sources.home, env: io.env });
    if (cwdRefusal !== null) {
      seats.push({
        ...planned,
        launchProblem: cwdRefusal,
        ...(tree === undefined ? {} : { worktree: tree.path }),
        ...(resumeCwd === undefined ? {} : { startCwd: resumeCwd }),
      });
      continue;
    }
    const start = seatStart({ ...team, session }, seat, root, sources.home, undefined, tree?.path, recorded);
    if ('problem' in start) {
      // A restore pass leaves one misplaced seat out and goes on with the rest: a host restart
      // drops every pane's name and sidebar line, and one seat's start folder refusing the whole
      // pass left vlist unrepainted and unswept on 2026-11-16 (tester-cursor in the protected
      // checkout). A file-level problem (`once`) still refuses the run.
      if (internal?.restore === true && start.once !== true) {
        seats.push({
          ...planned,
          launchProblem: start.problem,
          ...(tree === undefined ? {} : { worktree: tree.path }),
          ...(resumeCwd === undefined ? {} : { startCwd: resumeCwd }),
        });
        continue;
      }
      if (!start.once || !refused.has(start.problem)) {
        refused.add(start.problem);
        refusals.push({ id: 'up.placement', message: start.problem });
      }
      continue;
    }
    const budget = budgetOf(seat);
    seats.push({
      ...planned,
      cwd: start.cwd,
      ...(start.lobby ? { lobby: true } : {}),
      ...launchProblem,
      ...(budget.kind === 'clear' ? {} : { budget }),
      ...(tree === undefined ? {} : { worktree: tree.path }),
      ...(resumeCwd === undefined ? {} : { startCwd: resumeCwd }),
    });
  }
  // Records the file no longer declares: a removal that could not drop its state, or a file
  // edited by hand. Their workspaces are vacated and nothing this run starts replaces them, so
  // the plan sweeps them after its own steps — each close re-reads the host first.
  const declaredNames = new Set(team.seats.map((seat) => seat.name));
  const vacated: { seat: string; workspace: string; pane?: string; cli?: string; orphan?: true }[] = internal?.restoreMissingOnly === true || retie || scoped ? [] : Object.entries(recorded?.seats ?? {})
    .filter(([vacatedName, held]) => !declaredNames.has(vacatedName) && held.workspace !== undefined)
    .map(([vacatedName, held]) => ({
      seat: vacatedName,
      workspace: held.workspace as string,
      ...(held.pane === undefined ? {} : { pane: held.pane }),
      ...(held.cli === undefined ? {} : { cli: held.cli }),
    }));
  // After a host restart only: a restore pass offers the labelled leftovers the restart brought
  // back, each closed only from fresh readings and never while any record, the seat's own
  // included, names it.
  if (internal?.restore === true) {
    const protectedWorkspaces = [...vacated, ...unrecordedUntouched.map((u) => ({ workspace: u.workspace }))];
    vacated.push(...labelledLeftovers(team.seats, recorded?.seats ?? {}, workspaces, protectedWorkspaces)
      .map((one) => ({ ...one, orphan: true as const })));
  }
  // The policy this run resolved per seat, cached before any writer runs: a later writer must
  // use what the launch actually ran, never re-read a record an earlier writer may have changed.
  const plannedByName = new Map(seats.map((planned) => [planned.name, planned]));
  let verifiedLobby: string | null = null;
  let lobbySeen: LobbySeen | null = null;
  let createLobby = false;
  const skippedChannelFindings = new Set<string>();
  const onSkippedChannelPair = (detail: { seat: string; path: string; finding: string }): void => {
    if (skippedChannelFindings.has(detail.finding)) return;
    skippedChannelFindings.add(detail.finding);
    io.stderr(`team up: skipped the stored team-inbox pair for ${detail.seat} (not being launched); left for that seat’s next channel regeneration\n`);
  };
  const launchingSeats: string[] = [];
  const lobbyStarts: { cli: string; cwd: string }[] = [];
  // The shipped profiles supply the names; only each actual start's own CLI and folder
  // consume them. Keep this same scope for the creating pass and final launch recheck.
  const startupReads = shippedStartupReads();
  if (isMigratedTrust(team.trust)) {
    // Only a fresh seat whose start is the lobby. A lead starts in the project and does not
    // open this folder; a seat already ready is not launched again.
    launchingSeats.push(...seats.filter((seat) => {
      if (seat.unidentifiedHold || seat.stopped || seat.launchProblem) return false;
      if (!profileFor(seat.cli)) return false;
      const fresh = seat.stage === undefined || !seat.pane || (seat.stage === 'launched' && !seat.agentLive);
      if (!fresh) return false;
      return seat.budget?.kind !== 'refuse';
    }).map(seat => seat.name));
    lobbyStarts.push(...seats.filter(seat => seat.lobby && launchingSeats.includes(seat.name))
      .map(seat => ({ cli: seat.cli, cwd: channelLobbyFolder(teamLobby, seat) })));
    const launchingIntoLobby = seats.some(seat => seat.lobby && launchingSeats.includes(seat.name));
    // Every migrated run checks links and ownership. A file a CLI reads at start is refused
    // only when a seat is about to start in the lobby.
    // Read-only: a refusal stops the run before anything is made, and the run lock below is
    // held before the first write. A lobby that is simply absent is not a refusal here — the
    // creating pass runs under the lock (`createLobby`). Making it here, as this once did, is
    // the run's first filesystem effect outside the lock, and two fresh runs can both see the
    // lobby absent: the loser's mkdir meets the winner's component and `verifyLobby` turns the
    // EEXIST into a refusal the losing run never earned (`lobby/gate.ts`, the create branch).
    const gate = verifyLobby(sources.home, {
      create: false, getuid: sources.getuid, fs: sources.fs,
      reads: launchingIntoLobby ? startupReads : [], lobby: teamLobby,
      projectRoot: root, lite: isLite({ home: sources.home, root, env: io.env, team }), env: io.env,
      seatFolders: team.seats.map((s) => s.name), launchingSeats, starts: lobbyStarts, onSkippedChannelPair,
    });
    if (!gate.ok) refusals.push({ id: 'up.lobby', message: gate.text });
    else if ('path' in gate) {
      verifiedLobby = gate.path;
      lobbySeen = { path: gate.path, dev: gate.dev, ino: gate.ino, files: gate.files };
      for (const seat of seats) if (seat.lobby) seat.cwd = channelLobbyFolder(gate.path, seat);
    } else if (launchingIntoLobby) createLobby = !dry;
  }
  // The team's event bus: started beside the watch unless the file sets `bus.autostart: false`,
  // and only when the bus does not already answer. A world that cannot probe it plans none.
  // `--retie` starts and closes nothing: no Bus, no stray Bus sweep.
  const startBus = !retie && !scoped && team.bus?.autostart !== false && sources.busAlive !== undefined;
  const busAlive = startBus ? await sources.busAlive!(root) : false;
  // One Bus per team. A workspace already carrying the Bus's label is reused rather than
  // duplicated, and any extra labelled workspace is a stray that closes only after the live Bus
  // is up. Every choice is made from this plan's reading; the execute re-reads the pane, its
  // process and its name immediately before it types, and refuses one that is not bare.
  const busWorkspaceLabel = busLabel(team.project);
  const busLabelled = startBus && workspaces !== null ? workspaces.filter((item) => item.label === busWorkspaceLabel) : [];
  let busReuse: { workspace: string; pane: string } | undefined;
  let busHold: string | undefined;
  let busStrays: { workspace: string }[] | undefined;
  if (startBus && workspaces === null && !busAlive) {
    busHold = "bus: the terminal host's workspaces could not be read; no Bus workspace is started and no second one is made";
  } else if (startBus) {
    const readPanes = (workspace: string) => sources.launch?.workspacePanes?.(session, workspace) ?? null;
    const processIn = (pane: string) => sources.launch?.processInfo?.(session, pane) ?? null;
    const recordedBus = recorded?.bus;
    if (busAlive) {
      // The workspace an answering Bus runs in is found by reading the host's panes, never
      // assumed from the record: a workspace holding a process beside its own shell is where it
      // runs and is never a stray. Only a workspace whose every pane reads as its own shell is a
      // stray, and never the keeper — the recorded one when it holds a process, or when none
      // shows one; otherwise the first live one.
      const read = busLabelled.map((item) => {
        const panes = readPanes(item.id);
        const live = panes !== null && panes.some((pane) => {
          const process = processIn(pane);
          return process !== null && !paneHoldsOnlyShell(process);
        });
        const bare = panes !== null && panes.length > 0 && panes.every((pane) => paneHoldsOnlyShell(processIn(pane)));
        return { workspace: item.id, live, bare };
      });
      const keeper = (recordedBus?.workspace === undefined
        ? undefined
        : read.find((item) => item.workspace === recordedBus.workspace && item.live))
        ?? read.find((item) => item.live)
        ?? (recordedBus?.workspace === undefined ? undefined : read.find((item) => item.workspace === recordedBus.workspace))
        ?? read[0];
      busStrays = read
        .filter((item) => item.workspace !== keeper?.workspace && item.bare)
        .map((item) => ({ workspace: item.workspace }));
    } else {
      const listed = busLabelled.map((item) => ({ workspace: item.id, panes: readPanes(item.id) }));
      const withPanes = listed.filter((item): item is { workspace: string; panes: string[] } => item.panes !== null && item.panes.length > 0);
      // The workspace the Bus last recorded comes first: a pane there is the Bus's own, even if
      // it is busy — the execute then refuses rather than start a second one elsewhere.
      const picked = recordedBus?.workspace === undefined
        ? withPanes[0]
        : (withPanes.find((item) => item.workspace === recordedBus.workspace) ?? withPanes[0]);
      if (picked === undefined) {
        // Every labelled workspace whose panes could be read holds none. With an unreadable one
        // beside them, the Bus could be sitting in it: nothing is started and nothing is made.
        if (listed.some((item) => item.panes === null)) {
          busHold = 'bus: its workspace could not be read; not started there and no second one is made';
        } else {
          busStrays = busLabelled.map((item) => ({ workspace: item.id }));
        }
      } else {
        const recordedPane = recordedBus?.workspace === picked.workspace && recordedBus.pane !== undefined && picked.panes.includes(recordedBus.pane)
          ? recordedBus.pane
          : undefined;
        const bare = picked.panes.find((pane) => paneHoldsOnlyShell(processIn(pane)));
        const first = picked.panes[0];
        if (first !== undefined) {
          busReuse = { workspace: picked.workspace, pane: recordedPane ?? bare ?? first };
          busStrays = listed.filter((item) => item.workspace !== picked.workspace).map((item) => ({ workspace: item.workspace }));
        }
      }
    }
  }
  const watch = recorded?.watch;
  // Which watch owns this route now. A hosted watch the daemon carries — anything but standing
  // by — is doing the job, and this run starts no second one beside it. Otherwise the pane
  // record decides: a live process with a fresh beat is left alone, a dead or missing one starts
  // one, and a live process behind an old beat is stale and the plan replaces it. A daemon
  // reading that cannot say whether a hosted watch exists starts nothing.
  const daemon = sources.daemonHealth === undefined ? undefined : await sources.daemonHealth(sources.home);
  const sitting = watchSitting({
    daemon,
    root,
    pane: watch,
    alive: (pid) => sources.alive?.(pid) ?? false,
    now: (sources.now?.() ?? new Date()).getTime(),
    interval: watchInForceOf(standing, team).interval,
  });
  const paneHealth = sitting.kind === 'hosted' ? null : sitting.health;
  const watchAlive = sitting.kind === 'hosted' || paneHealth?.state === 'live';
  // A live pid behind an old beat is only the watch's when the pane its own record names still
  // shows it as that pane's process. A pid alone cannot tell a reused process from the watch, so
  // an unprovable record is held: nothing is signalled and no replacement is started.
  const identity = paneHealth?.state === 'stale' && paneHealth.pid !== null
    ? watchIdentity(
        { pid: paneHealth.pid, ...(paneHealth.pane ? { pane: paneHealth.pane } : {}) },
        {
          alive: (pid) => sources.alive?.(pid) ?? false,
          processInfo: (pane) => sources.launch?.processInfo?.(session, pane) ?? null,
        },
      )
    : null;
  // `--retie` signals no process: a stale watch waits for a plain `team up`.
  const watchPid = identity?.kind === 'verified' && !retie && !scoped ? identity.pid : null;
  const watchHold = sitting.kind === 'pane' && identity?.kind === 'unproven'
    ? `watch: ${identity.why}; nothing was signalled and no replacement is started`
    : null;
  const watchUnknown = sitting.kind === 'unknown' && !watchAlive;
  // A dead pane-watch record is cleared on the admitted run, after a dry run and a refusal
  // have returned. Neither of those writes the record or an audit line.
  // The watch starts in `root` and runs `watch` with no `--file`. When that load would miss
  // this file, or read another one, the resolved path is recorded for the pane.
  const watchFile = watchWouldRead(root, loaded.path, sources.home) ? undefined : loaded.path;
  // The seats' own state hooks: a settings file per seat, named at the end of its launch line.
  // A dry run plans the map it would write; the real run writes the files below, before the
  // plan is built, and a seat whose file did not land launches exactly as the file declares.
  const inboundOf = (name: string) => team.seats.find((item) => item.name === name)?.inbound;
  // The seats handed the store's subscription token get the direct route in their file.
  const tokenSeats = sources.home === undefined ? new Set<string>() : claudeTokenSeats({ home: sources.home, root, team, ...(sources.launch?.secretStore === undefined ? {} : { store: sources.launch.secretStore }) });
  const hookSeats = (fresh: readonly string[] = []) => seats.map(({ name, cli, launch, human, launcher, vendor, account, model, role, access, permissionMode }) => {
    return {
      name, cli, launch,
      ...(launcher === undefined ? {} : { launcher }),
      ...(vendor === undefined ? {} : { vendor }),
      ...(account === undefined ? {} : { account }),
      ...(model === undefined ? {} : { model }),
      ...(role === undefined ? {} : { role }),
      ...(access === undefined ? {} : { access }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...leadBriefsHookFields(team, sources.home, root, name),
      ...(tokenSeats.has(name) ? { claudeRoute: true as const } : {}),
      desktopControl: seatDesktopControl({ team, seat: name, home: sources.home ?? null, root }),
      ...(inboundOf(name) === undefined ? {} : { inbound: inboundOf(name) }),
      ...(human ? { human: true as const } : {}),
      ...(fresh.includes(name) ? { fresh: true as const } : {}),
    };
  });
  // An automatic restore pass never stops or relaunches a seat of a paused team, or a seat paused
  // on its own: a pause means take nothing new, and a relaunch is new work. Seen 2026-11-28: the
  // daemon's restore pass after a restart ended two idle Codex seats of the paused floor team for
  // an own-line relaunch, and the relaunch did not run. The seat is left exactly as it is, and the
  // log says why; `team up <seat>` after `team resume` repairs it.
  if (internal?.restore === true) {
    const whole = readState(dir);
    for (let at = seats.length - 1; at >= 0; at -= 1) {
      const seat = seats[at]!;
      // A seat this plan would stop, close or start (`planStartsProcess`).
      if (!planStartsProcess(seat)) continue;
      const pause = whole.seat_pauses?.[seat.name] ?? whole.pause;
      if (pause === undefined) continue;
      // Out of this run's plan altogether: no step of it touches the seat or its pane.
      seats.splice(at, 1);
      logLine(dir, 'up', callerLabel(caller), `${seat.name}: left as it is: ${pauseText(pause)}; a restore pass does not stop, relaunch or start a paused seat (team up ${seat.name} after team resume)`, sources.now?.() ?? new Date());
    }
  }
  let cliHooks = plannedCliHooks(dir, session, hookSeats());
  let cliHookRefusals: Record<string, string> = {};
  const planSidebar =
    sources.hostSessions !== undefined ||
    sources.sidebarConfigText !== undefined ||
    sources.launch?.applySidebar !== undefined ||
    sources.launch?.checkSidebarConfig !== undefined ||
    sources.launch?.reloadSidebar !== undefined;
  const sidebar = planSidebar
    ? sidebarStepOf({
        home: sources.home,
        root,
        session,
        team,
        now: sources.now?.() ?? new Date(),
        hostSessions: () => sources.hostSessions?.() ?? null,
        configText: () => (sources.sidebarConfigText ?? sidebarConfigText)(sources.home),
      })
    : null;
  // Built where it is needed: on a dry run, just below, before anything is made; on a real run,
  // after the lock, so the lobby made there under it is already every lobby seat's `cwd`.
  const resolveLaunch = seats.some((seat) => seat.launcher !== undefined);
  if (resolveLaunch) {
    // A shipped launcher is package code and needs no cover; a launcher file in the team's folder does.
    const covered = seats.every((seat) => seat.launcher === undefined || isShippedLauncher(seat.launcher)) ? null : launcherCoverRefusal(
      root,
      standing.kind === 'verified' ? standing.record.approval.fingerprints.sections : undefined,
      { home: sources.home, root, env: io.env, team },
    );
    if (covered !== null) refusals.push({ id: 'up.launcher-cover', message: covered });
    for (const seat of seats) {
      const raw = rawAgentSession(dir, session, seat.name);
      if (raw !== undefined) seat.resolveSession = raw;
    }
  }
  // The workspaces `team` made for a seat this run starts or keeps that no record names any more
  // (src/launch/orphan-panes.ts): the plan closes each before the seat's own steps, re-proved
  // immediately before the close. A restore pass and `--retie` close none: a host restart's
  // panes are the restore's to adopt, and a retie closes nothing.
  if (internal?.restore !== true && internal?.restoreMissingOnly !== true && !retie && state === 'running') {
    const orphanCaller = callerPaneIdentity(caller, io.env);
    const looked = seats.filter((seat) => !seat.human && !seat.stopped && seat.grantKeep === undefined
      && seat.restoreKeep === undefined && seat.retieSkip === undefined);
    const orphans = teamSeatOrphans({
      places: teamPlaces({ ...team, session }, root, sources.home),
      declared: team.seats,
      root,
      home: sources.home,
      session,
      state: recorded,
      seats: looked.map((seat) => {
        const declaredSeat = team.seats.find((one) => one.name === seat.name);
        const declaredFolders = declaredSeat === undefined ? [] : declaredSeatFolders({ ...team, session }, declaredSeat, root, sources.home, recorded);
        return { name: seat.name, folders: [seat.cwd, seat.worktree, seat.startCwd, ...declaredFolders] };
      }),
      // What this run is about to adopt, reuse, repair or sweep is never an orphan.
      alsoNamed: {
        panes: seats.flatMap((seat) => [seat.pane, seat.adopted?.pane, seat.repair?.pane, seat.closeLeftover?.pane, seat.sweep?.pane, seat.restored?.pane]),
        workspaces: [
          ...seats.flatMap((seat) => [seat.workspace, seat.adopted?.workspace, seat.repair?.workspace, seat.closeLeftover?.workspace, seat.sweep?.workspace, seat.restored?.workspace]),
          ...vacated.map((one) => one.workspace),
        ],
      },
      keep: new Set(orphanCaller !== null && isCallerPane(orphanCaller, orphanCaller.pane, session) ? [orphanCaller.pane] : []),
      reads: {
        workspaces: sources.workspaces?.(session) ?? null,
        agents: sources.agents(session),
        workspacePanes: (workspace) => sources.launch?.workspacePanes?.(session, workspace) ?? null, paneCwd: (pane) => sources.launch?.paneCwd?.(session, pane) ?? null, processes: (pane) => sources.launch?.processInfo?.(session, pane) ?? null, foreground: (pane) => sources.launch?.foreground(session, pane) ?? null,
      },
    });
    for (const seat of looked) {
      const own = orphans.filter((orphan) => orphan.seat === seat.name).map(({ seat: _seat, ...orphan }) => orphan);
      if (own.length > 0) seat.orphans = own;
    }
  }
  // A restore, including one that only repairs a feature-settings dialog, never opens a
  // Watch pane. The same reading says whether the daemon carries this session's watch and
  // this checkout's bus, and the plan names whichever is missing.
  const routeHost = internal?.restore === true
    || seats.some((seat) => seat.restored !== undefined || seat.adopted !== undefined || seat.repair?.dialog === true)
    ? daemonRouteHost(daemon, root, session)
    : undefined;
  const daemonLine = routeHost === undefined ? '' : daemonRouteGaps(routeHost).join('; ');
  const buildPlan = () => upPlan({
    // A quiet start's note is in each rules file: the first turn is what reads and obeys it.
    ...(noLaunch ? { keepFirstTurn: true } : {}),
    ...(bootstrap === null || noLaunch ? {} : { bootstrapLead: team.orchestrator }),
    ...(dev.on || isLite({ home: sources.home, root, env: io.env, team }) ? { freshUnresumable: true } : {}),
    env: io.env,
    root,
    session,
    // A stopped session this team records was marked absent above, and this plan starts it.
    // One that is still `stopped` here is not this team's: the refusal already stopped the run.
    sessionRunning: state === 'running' || state === 'stopped',
    seats,
    startFolders: placedStartFolders(team.seats, recorded),
    watchLabel: watchLabel(team.project),
    watchAlive,
    // The daemon is the only watch. `up` opens no Watch pane and starts no `team watch`.
    startWatch: false,
    ...(watchPid !== null ? { watchPid } : {}),
    ...(watchHold !== null ? { watchHold } : {}),
    ...(watchUnknown ? { watchUnknown: true } : {}),
    ...(routeHost === undefined ? {} : { restoreDaemon: routeHost }),
    watchLine: (sources.watchCommand ?? watchCommand)(session),
    ...(watchFile ? { watchFile } : {}),
    ...(startBus
      ? {
          startBus,
          busAlive,
          busLabel: busWorkspaceLabel,
          busLine: (sources.busCommand ?? busCommand)(),
          ...(busReuse === undefined ? {} : { busReuse }),
          ...(busHold === undefined ? {} : { busHold }),
          ...(busStrays === undefined || busStrays.length === 0 ? {} : { busStrays }),
        }
      : {}),
    ...(vacated.length === 0 ? {} : { vacated }),
    teamFile: launchTeamFile(loaded),
    cliHooks,
    cliHookRefusals,
    ...(noLaunch ? {} : { briefEpochs: currentBriefEpochs(dir, session) }),
    home: sources.home,
    team,
    // A launch surface with no endpoint seam plans none: the marker is what makes the launch
    // start one, and a scene's fake launch must never reach a real process.
    ...(sources.launch?.codexEndpoint === undefined ? {} : { stateDir: dir }),
    ...(sources.launch?.secretStore === undefined ? {} : { secretStore: sources.launch.secretStore }),
    ...(sidebar === null ? {} : { sidebar }),
    ...(resolveLaunch ? { resolveLaunch: true, launcherDiscovery: loadTeamLaunchers(root) } : {}),
  }).map((step): ReturnType<typeof upPlan>[number] => {
    const op = step.do;
    if (op?.do !== 'sweep' && op?.do !== 'close-leftover' && op?.do !== 'close-orphan') return step;
    const identity = callerPaneIdentity(caller, io.env);
    if (identity === null) return step;
    const panes = sources.launch?.workspacePanes?.(session, op.workspace) ?? [];
    if (!panes.some(pane => isCallerPane(identity, pane, session))) return step;
    // Physical protection is session-scoped in both previews and live plans. The executor
    // repeats it from fresh panes before cleanup; this keep rule grants no authority.
    return { kind: 'skip', text: `${op.seat ?? 'bus'}: its workspace ${op.workspace} holds the pane this command runs in; left as it is` };
  });

  /** The legacy watch workspaces this run closes, or would close on a dry run: only when the
   *  daemon's hosted watch owns this route. A pane watch still holding a workspace keeps it. */
  const legacyWatchWorkspaces = (launch: Launch): string[] => sitting.kind !== 'hosted' || retie || scoped
    ? []
    : closableLegacyWatchWorkspaces({
        label: watchLabel(team.project),
        workspaces: () => sources.workspaces?.(session) ?? null,
        panes: (workspace) => launch.workspacePanes?.(session, workspace) ?? null,
        processInfo: (pane) => launch.processInfo?.(session, pane) ?? null,
      });
  const legacyCount = (count: number): string =>
    `${String(count)} legacy watch workspace${count === 1 ? '' : 's'}`;

  // A dry run only reports a CLI whose trust record is unknown. The real run writes
  // the records below, after the lobby exists.
  const stampLobbyTrust = (write: boolean) => {
    const now = sources.now?.() ?? new Date();
    const mode = pretrustModeOf({ home: sources.home, entity: team.entity, teamRoot: root, team, now });
    for (let index = 0; index < seats.length; index++) {
      const seat = seats[index];
      if (!seat) continue;
      const declared = team.seats.find((one) => one.name === seat.name);
      const line = lobbyPretrustLine(
        { ...seat, ...(declared?.channelOff === true || (declared !== undefined && channelLaunchFallback(team, declared, root, sources.home) !== undefined)
          ? { channelOff: true as const } : {}) },
        sources.home,
        { write, now, mode },
      );
      if (line) seats[index] = { ...seat, launchProblem: line };
      // The project root, for a seat that starts there: pre-accepted in its CLI's own record.
      // A start folder under a charter root is pre-accepted the same way, wherever it sits.
      else if (write) {
        projectRootPretrust(seat, sources.home, { now, root, mode });
        charterFolderPretrust(seat, sources.home, { now, store: sources.ownerSeatStore });
      }
    }
  };

  // A run an entity create-grant admitted trusts the folders its own seats start in — the project,
  // for a lead — in each seat CLI's record: no one is at a terminal to answer that CLI's folder
  // dialog. A folder is written only when the grant's paths cover it and the file's `trust:` lists
  // it. The owner at a terminal, and every caller the grant does not admit, write nothing here.
  const stampGrantedTrust = () => {
    if (!createGranted || ordinaryAdmitted) return;
    const now = sources.now?.() ?? new Date();
    const mode = pretrustModeOf({ home: sources.home, entity: team.entity, teamRoot: root, team, now });
    const grant = {
      covers: (folder: string) => entityGrantAdmits(root, io, { home: sources.home, now, cwd: folder }),
      listed: (folder: string) => insideTrust(folder, team.trust ?? [], root, sources.home),
    };
    for (const seat of seats) grantedFolderPretrust(seat, sources.home, { now, grant, root, mode });
  };

  // Dev mode says the no-approval lines and the caller-placement line once, as a warning,
  // and mounts. Every other refusal stays a refusal. Unset, the list is unchanged. A policy
  // says which level set it — but only when a gate actually folded: an admitted run owes no
  // warning and no provenance mark, whatever set dev mode.
  const foldedLine = dev.on ? devWarningLine(refusals, standing, caller) : '';
  const warning = foldedLine;
  // The one override sentence every lifecycle command prints, its tail included.
  const folded = warning ? devModeCallerGate(dev, warning) ?? warning : '';
  // A grant or delegate gate that folded its own approval comes with the line the gate
  // returned: the refusal's words, the live file that counted, the fold. It printed where the
  // gate is used, so it is one more warning line beside the caller's, never wrapped again.
  const gateApproval = gates?.approval ?? null;
  // A lead or reviewer is asked to answer between its turns; a seat whose effective class cannot
  // wake it while it is idle — pull-on-turn, or nothing at all — is never given time-bound work.
  // The class is read the way a send reads it: for a seat this run starts, from the plan's own
  // launch step (the line it runs, the watcher it installs, and the managed endpoint it starts);
  // for a seat it keeps, from the records the last launch left; and with neither, from the
  // declared line. Nothing is recorded for a launch this run has not made, so that projection
  // claims no socket. A person's pane is left out: a person is not woken by an adapter, and that
  // is expected. The warning is said only for the run every gate admits: a refused run is told its
  // refusal and nothing else, so the class is not even read, and the real run says it once past
  // the launch, run-lock, client, lobby and clear gates — a run that stops at any of them launches
  // nothing and hears only why it stopped.
  type LaunchOp = Extract<Op, { do: 'launch' }>;
  let launchOps: Map<string, LaunchOp> | null = null;
  const launchOpOf = (name: string): LaunchOp | undefined => {
    if (launchOps === null) {
      launchOps = new Map();
      for (const step of buildPlan()) {
        if (step.do === undefined || step.do.do !== 'launch') continue;
        launchOps.set(step.do.seat, step.do);
      }
    }
    return launchOps.get(name);
  };
  const deliveryClassOf = (seat: Seat): { cli: string; cls: DeliveryClass } => {
    const op = launchOpOf(seat.name);
    if (op !== undefined) {
      const read = seatDeliveryClass({
        dir, root, session, seat: seat.name, home: sources.home,
        declared: {
          cli: op.cli ?? seat.cli, launch: op.command,
          ...(seat.inbound === undefined ? {} : { inbound: seat.inbound }),
        },
      });
      return {
        cli: read.evidence.cli,
        cls: effectiveDeliveryClass({
          declared: read.evidence.declared,
          watcher: op.watcher ?? read.evidence.watcher,
          channel: read.evidence.channel,
          socket: false,
          endpoint: op.codexEndpoint !== undefined,
          ...(read.evidence.typedWake ? { typedWake: true } : {}),
        }),
      };
    }
    const state = recorded?.seats[seat.name];
    const read = seatDeliveryClass({
      dir, root, session, seat: seat.name, home: sources.home,
      declared: {
        cli: seat.cli, launch: seat.launch,
        ...(seat.inbound === undefined ? {} : { inbound: seat.inbound }),
      },
      ...(state === undefined ? {} : { state }),
    });
    return { cli: read.evidence.cli, cls: read.class };
  };
  // Read where it is said, never for a run the top gate already refuses: the real run calls this
  // after its last pre-launch gate, and the dry run only while it would go ahead.
  const deliveryWarnings = (): string[] => refusals.length > 0
    ? []
    : team.seats
        .filter((seat) => isLeadSeat(team, seat.name) || seat.role === 'reviewer')
        .filter((seat) => seat.human !== true)
        .map((seat) => ({ seat, ...deliveryClassOf(seat) }))
        .filter(({ cls }) => !wakeableWhileIdle(cls))
        .map(({ seat, cli }) => `${seat.name} is a ${isLeadSeat(team, seat.name) ? 'lead' : 'reviewer'} seat and ${cli} cannot be woken while it is idle; time-bound work is never dispatched to it`);
  const warnings: string[] = [
    ...(moveHold === null ? [] : [`keeping session ${oldSession} for this start because ${moveHold}`]),
    ...cliLookupWarnings,
    ...(folded ? [folded] : []),
    ...(gateApproval === null ? [] : [gateApproval]),
    ...(noApprovalNotice === null ? [] : [noApprovalNotice]),
  ];
  // The audit line each fold owes: written where the gate is used, on a real run, whether a
  // later refusal stops the start or it goes on. A dry run decides nothing and logs none.
  if (!dry) {
    if (folded) logDevMode(dir, 'up', callerLabel(caller), folded, sources.now?.() ?? new Date());
    if (gateApproval !== null) {
      logDevMode(gates?.approvalDir ?? dir, 'up', callerLabel(caller), gateApproval, sources.now?.() ?? new Date());
    }
  }

  let dryPlan: ReturnType<typeof buildPlan> | undefined;
  if (dry) {
    stampLobbyTrust(false);
    // The executor treats planned refusals and holds as failed steps. Read the same plan's
    // verdict in the preview; live up still rebuilds it under the lock and starts eligible peers.
    // An earlier JSON refusal does not inspect a launch plan or its provider settings.
    if (!json || refusals.length === 0) dryPlan = buildPlan();
    if (refusals.length === 0) {
      const held = (dryPlan ?? []).flatMap((step) => step.do?.do === 'refuse'
        ? [`${step.do.seat}: ${step.do.why}`]
        : step.do?.do === 'hold' ? [step.do.text] : []);
      if (held.length > 0) refusals.push({ id: 'up.pending', message: held.join('; ') });
    }
    for (const seat of team.seats) {
      const proof = proveSeatRebind({ root, dir, session, seat, sources });
      if (proof.ok && proof.conversation !== proof.agent.reach.agent_session) {
        const line = `${seat.name}: would rebind the live conversation on its recorded pane, including while its CLI is working`;
        if (json) collect(line);
        else out.stdout(`+ ${line}\n`);
      }
    }
    if (!json) {
      for (const line of [...warnings, ...deliveryWarnings()]) out.stdout(`! ${plainText(line)}\n`);
      // The same cause can reach the list twice — the gate and `doctor` both read the
      // approval — so a refusal is said once. A refusal leaves through the real run's
      // return below, so the status and the exit id are that refusal's; the words stay these.
      const said = uniqueRefusals(refusals).map((refusal) => refusal.message);
      for (const refusal of said) out.stdout(`! up would refuse: ${plainText(refusal)}\n`);
      // A caller the run does not admit is the one refusal with a command of its own behind it:
      // nothing in the file changes it, the owner's run does. So the dry run names that command.
      if (said.includes(placementRefusal(caller))) {
        out.stdout(`! to unblock: ${plainText(unblockingUpRun(args.values))}\n`);
      }
      if (sources.launch !== undefined) {
        const legacy = legacyWatchWorkspaces(sources.launch);
        if (legacy.length > 0) {
          out.stdout(
            `watch: the machine daemon hosts this route's watch; ${legacyCount(legacy.length)} with no live process would be closed\n`,
          );
        }
      }
      out.stdout(plainText(formatPlan(dryPlan ?? buildPlan())));
    }
  }
  if (refusals.length) {
    // Lead restore-under-load brief, 2026-11-11: only the load guard is a retryable startup
    // condition. An admission, login, root or other refusal must keep its ordinary ending.
    const only = uniqueRefusals(refusals);
    if (internal?.restore === true && only.length === 1 && only[0]?.id === 'up.machine' && loadRefusal !== null) {
      internal.onLoadDeferred?.({ reason: loadRefusal });
    }
    // Under `--json` the run's first refusal is the document's: its contract row, its sentence.
    // A dev-mode warning rides in the same sentence, so it is not lost in the envelope.
    if (json) {
      const first = refusals[0]!;
      const lead = warnings.map(plainText).join('; ');
      const message = lead === '' ? plainText(first.message) : `${lead}; ${plainText(first.message)}`;
      refuse(io, true, 'up', { id: first.id, message, repair: first.repair ?? null });
    } else if (!dry) {
      for (const line of warnings) out.stderr(`team up: ${plainText(line)}\n`);
      for (const refusal of uniqueRefusals(refusals)) out.stderr(`team up: ${plainText(refusal.message)}\n`);
    }
    // exit: up.never-approved
    // exit: up.doctor
    // exit: up.machine
    // exit: up.seat
    // exit: up.herdr
    // exit: up.stopped
    // exit: up.agents
    // exit: up.unknown
    // exit: up.placement
    return 1;
  }
  if (!dry) for (const line of warnings) stderrLine(`team up: ${plainText(line)}\n`);
  if (dry) {
    if (json) {
      // The plan is the document's: the warning first when there is one, then one step per
      // plan line, each with the prefix the terminal draws (`+`, `!`, `skip`).
      const plan: PlanStep[] = [
        ...warnings.map((line) => ({ step: 'warning' as const, detail: line, prefix: '!' as const })),
        ...deliveryWarnings().map((line) => ({ step: 'warning' as const, detail: line, prefix: '!' as const })),
        ...planStepsOf(dryPlan ?? buildPlan()),
      ];
      writeJson(io, 'team.up', {
        format: 1,
        dry_run: true,
        ...(noLaunch ? { no_launch: true } : {}),
        status: 'dry-run',
        action_summary: 'dry run: nothing was run',
        project: team.project,
        session,
        seats: [...new Set(team.seats.map((seat) => seat.name))],
        plan,
        notes: jsonNotes,
      });
    }
    // exit: up.dry-run
    return 0;
  }
  const launch = sources.launch;
  if (!launch) {
    refuse(io, json, 'up', {
      id: 'up.no-launch',
      message: 'this call has no way to reach herdr',
      repair: null,
    });
    // exit: up.no-launch
    return 1;
  }

  // One session-mutating run at a time: from here the run has effects — the delegated audit line
  // below is a write — and two runs started in two terminals read the same state before either
  // records a pane, so they launch over each other (one sitting at a dialog while the other
  // reports). The lock is the session mutator lock shared with `add`, `down` and `remove`, which
  // take the same `.run` before their own first effect (`launch/run-lock.ts`). A dry run and a
  // refused run returned above and never take it, and a lock left by a killed run is taken over
  // by the next one (`launch/seat-lock.ts`).
  // A caller that already holds the session's run lock (the daemon's restore sweep) passed it
  // in: this run neither takes nor releases it, and the sweep's own release is the one that
  // ends the hold.
  const skeletonLock = unusedSkeleton !== null && session !== team.session ? acquireRunLock(dir, team.session) : null;
  const runLock = skeletonLock !== null && 'held' in skeletonLock
    ? skeletonLock : internal?.lockHeld === true ? null : acquireRunLock(dir, session);
  if (runLock !== null && 'held' in runLock) {
    if (skeletonLock !== null && 'release' in skeletonLock) skeletonLock.release();
    refuse(io, json, 'up', {
      id: 'up.run-lock',
      message: plainText(runLockText(runLock.held, session, dir, runLock.startedAt)),
      repair: null,
    });
    // exit: up.run-lock
    return 1;
  }
  if (unusedSkeleton !== null || (loaded.source === 'registry' && registryDefinition === null)) {
    let unchanged = false;
    try {
      const current = readStoredTeamConfig(sources.home, teamIdOf(root));
      unchanged = unusedSkeleton !== null && current !== null && current.created_at === unusedSkeleton.created_at
        && current.text === loaded.text;
    } catch { /* a missing or unreadable definition cannot be launched */ }
    if (!unchanged) {
      runLock?.release();
      if (skeletonLock !== null && 'release' in skeletonLock) skeletonLock.release();
      return bootstrapRefusal('the stored skeleton was retired or changed while planning the launch');
    }
  }
  if (placedGrant && !ordinaryAdmitted && !reprovePlacedGrant()) {
    runLock?.release();
    if (skeletonLock !== null && 'release' in skeletonLock) skeletonLock.release();
    return bootstrapRefusal('the placed-seat grant or its holder changed while planning the launch');
  }
  if (bootstrap !== null) {
    let unchanged = false;
    try {
      const gate = { ...bootstrapInput, now: sources.now?.() ?? new Date() };
      const fresh = bootstrapLaunch?.fresh === true
        ? freshTeamBootstrapLaunchOf(gate, io)
        : teamBootstrapLaunchOf(gate, io);
      unchanged = fresh !== null && !('why' in fresh) && fresh.lead.agent === bootstrapLaunch?.lead.agent
        && fresh.enrollment.agent === bootstrap.agent && fresh.enrollment.protectedHash === bootstrap.protectedHash
        && (fresh.fresh !== true || resolveState(sources, session) === 'absent')
        && readTeamText(join(root, TEAM_FILE), { home: sources.home }) === loaded.text
        && bootstrapRecordProblem({ ...gate, enrollment: fresh.enrollment }, { checkSeats: true }) === null;
    } catch { /* an unreadable record is not a launch authority */ }
    if (!unchanged) {
      runLock?.release();
      if (skeletonLock !== null && 'release' in skeletonLock) skeletonLock.release();
      return bootstrapRefusal('the bootstrap authority, record or limits changed while planning the launch');
    }
  }
  if (!coldMove && !aimed && oldTeamSession(team)
    && readState(dir).sessions[team.project]?.renamed_from === oldSession
    && getTeam(sources.home, teamIdOf(root))?.session === team.project) {
    runLock?.release();
    if (skeletonLock !== null && 'release' in skeletonLock) skeletonLock.release();
    refuse(io, json, 'up', { id: 'up.stopped', message: `session ${oldSession} was already moved to ${team.project}; retry with the registered session`, repair: null });
    return 1;
  }
  if (coldMove && (ordinaryAdmitted || bootstrap !== null)) {
    let moveProblem: string | null;
    try {
      moveProblem = await moveColdTeamSession({
        home: sources.home, root, path: loaded.path, text: loaded.text, team,
        state: (name) => resolveState(sources, name),
        deleteSession: (name) => launch.deleteSession?.(name) ?? false,
      });
    } finally {
      runLock?.release();
      if (skeletonLock !== null && 'release' in skeletonLock) skeletonLock.release();
    }
    if (moveProblem !== null) {
      refuse(io, json, 'up', { id: 'up.stopped', message: `session ${oldSession} could not move to ${team.project}: ${moveProblem}`, repair: null });
      return 1;
    }
    logLine(dir, 'up', callerLabel(caller), `session ${oldSession} moved to ${team.project}`, sources.now?.() ?? new Date());
    stderrLine(`team up: session ${oldSession} moved to ${team.project}\n`);
    return runUp(argv, io, sources);
  }
  // At team up, every unnamed seat of the team gets a name, whether or not this run starts it —
  // a stopped or already running seat too (with `<seat...>`, every unnamed seat the run names):
  // the first free name of its entity's pool, written as a manual name is
  // (src/registry/names.ts:autoNamedText), and this run's labels and session names read it. Only
  // the team's own record, on an admitted run past every refusal: a delegated, client, retie or
  // restore run, or one aimed at another file, writes no record, and a name that cannot be handed
  // out never stops the launch. No lock, read or registry re-read at all unless the entity hands
  // out names and a seat in scope has none: an ordinary up pays nothing for the step.
  if (delegated === null && clientUp === null && !retie && internal?.restore !== true && args.values.file === undefined
    && namesAutoOf(sources.home, team.entity).auto
    && team.seats.some((seat) => unnamedSeat(seat) && (!scoped || scopedSeats.has(seat.name)))) {
    const file = join(root, TEAM_FILE);
    // The pick and the write are one transaction under the registry's teams lock, which every
    // naming write takes: no other checkout can take the same name between the two.
    const { named, wrote } = withNamingLock(sources.home, () => {
      let current: string | null = null;
      try {
        current = readTeamText(file, { home: sources.home });
      } catch {}
      const planned = current === null ? null : autoNamedText({ home: sources.home, root, text: current, ...(scoped ? { only: [...scopedSeats] } : {}) });
      if (planned === null || planned.assignments.length === 0) return { named: planned, wrote: null };
      const wrote = writeTeamText(file, planned.text, {
        home: sources.home, command: 'up', ...(sources.now !== undefined ? { now: sources.now } : {}),
        audit: { caller, rule: ownerToken || ownerSeat ? 'owner-seat' : 'owner-or-leads' },
      });
      // The names are claimed before the lock is released (src/registry/names.ts:claimNames).
      const was = validateTeamFile(current as string, { home: sources.home, root });
      const now = validateTeamFile(planned.text, { home: sources.home, root });
      if (wrote.ok && now.ok) claimNames({ home: sources.home, root, before: was.ok ? was.team : null, after: now.team, ...(sources.now !== undefined ? { now: sources.now() } : {}) });
      return { named: planned, wrote };
    });
    if (named !== null && wrote !== null) {
      if (wrote.ok) {
        const before = team;
        const byName = new Map(named.assignments.map((assignment) => [assignment.seat, assignment]));
        team = {
          ...team,
          seats: team.seats.map((seat) => {
            const assignment = byName.get(seat.name);
            return assignment === undefined ? seat : { ...seat, nickname: assignment.nickname, label: assignment.label, labelWritten: true as const };
          }),
        };
        for (const planned of seats) {
          const seat = team.seats.find((one) => one.name === planned.name);
          if (seat === undefined || !byName.has(seat.name)) continue;
          planned.label = workspaceLabel(seat);
          planned.sessionName = seatSessionName(seat, {
            team: teamIdOf(root),
            teamName: team.project,
            mode: senderNameModeFor({ home: sources.home, root, seat: seat.name, file: team }),
            seats: team.seats,
          });
        }
        // The approval follows the name and nothing else (src/approve/approval.ts).
        recordNamedSeatDigestsOf(standing, before, team, root, named.assignments.map((assignment) => assignment.seat), sources.home);
        for (const assignment of named.assignments) stderrLine(`team up: ${plainText(assignment.seat)} is named ${plainText(assignment.nickname)}\n`);
      } else {
        stderrLine(`team up: no name handed out: ${plainText(wrote.errors.map((problem) => problem.message).join('; '))}\n`);
      }
    } else if (named?.problem) {
      stderrLine(`team up: no name handed out: ${plainText(named.problem)}\n`);
    }
  }
  const refreshAddresses = (): void => {
    // Refresh existing live seats before the launch pass. A reboot can leave a null or old
    // address even when the restored session already owns a live socket. Dry and refused
    // runs returned above; protected automatic restores must leave their records untouched.
    for (const seat of team.seats) {
      if (seat.cli !== 'claude-code' || seat.human === true || seat.stopped === true
        || restoreKeepOf(seat.name) !== undefined) continue;
      const agent = findAgent(sources.home, { team: teamIdOf(root), seat: seat.name });
      if (!agent || agent.cli !== seat.cli || agent.lifecycle !== 'running'
        || agent.reach.session !== session || agent.reach.pane === null) continue;
      evictHerdrAgentList(aim(session));
      const live = launch.agents(session);
      const placed = livePlacement({ agents: () => live?.map((one) => ({
        name: one.name, pane: one.pane, cli: one.agent,
      })) ?? null }, agent);
      if ('error' in placed || placed.pane !== agent.reach.pane) continue;
      evictHerdrPaneProcessInfo(placed.pane, aim(session));
      const measured = launch.processInfo?.(session, placed.pane) ?? null;
      if (measured === null) continue;
      const held = readState(dir).sessions[session]?.seats[seat.name];
      // The recorded generation, proved with the births the record holds: reused pids in a new
      // generation are the restart rebind's to prove, never an address or conversation refresh.
      if (held?.pane !== placed.pane || !sameGeneration(held.launched, held.pane_shell_start, measured, launch.processStartOf ?? processStartOfPane)) continue;
      const address = liveSocketOf(agent.reach.address, measured, seatSocketDirs(sources.home, root, session, seat.name, sources.sockets));
      const inbound = declaredInboundOf({ dir, root, session, seat: seat.name, launch: agent.launch });
      if (address === null || inboundStaleReason(inbound, address) !== null) continue;
      // A compaction or session switch can rotate the conversation while this same launched
      // CLI stays on its recorded pane. Only one live report on that pane supplies a new id;
      // neither a seat name nor a conversation alone is permission to rebind it.
      const reports = live?.filter((one) => one.pane === placed.pane) ?? [];
      const conversation = reports.length === 1 ? reports[0]?.session : undefined;
      try {
        if (conversation !== undefined && conversation !== agent.reach.agent_session) {
          if (!recordProvenSeatConversation(sources.home, agent, dir, held, conversation, address)) {
            logLine(dir, 'up', callerLabel(caller), `${seat.name}: its conversation proof changed; the binding was not written`, sources.now?.() ?? new Date());
          } else {
            logLine(dir, 'up', callerLabel(caller), `${seat.name}: rebound the live conversation on its recorded pane`, sources.now?.() ?? new Date());
          }
          continue;
        }
        if (!recordProvenAgentAddress(sources.home, agent, address)) {
          logLine(dir, 'up', callerLabel(caller), `${seat.name}: its address record changed; the socket address was not written`, sources.now?.() ?? new Date());
        }
      } catch {
        logLine(dir, 'up', callerLabel(caller), `${seat.name}: the proven socket address could not be recorded`, sources.now?.() ?? new Date());
      }
    }
  };
  try {
    // A restore whose daemon already hosts this session's watch drops a dead pane-watch record.
    // The pane and the pid go; one audit line names the pane. A live or fresh record stays.
    // Under the lock the holder is read again: the same pane and pid, no epoch, the beat still
    // stale, the pid still dead. A daemon that took the record over in the meantime — an epoch,
    // a new pid, a fresh beat, a live process — is left as it is.
    if (sitting.kind === 'hosted' && sitting.watch.session === session && watch?.pane !== undefined && watch.epoch === undefined) {
      const intervalMs = watchInForceOf(standing, team).interval * 1000;
      const nowMs = (sources.now?.() ?? new Date()).getTime();
      const beat = Date.parse(watch.heartbeat);
      const age = nowMs - beat;
      const stale = !Number.isFinite(age) || age > 3 * intervalMs;
      const pidDead = watch.pid === undefined || !(sources.alive?.(watch.pid) ?? false);
      if (stale && pidDead) {
        const pane = watch.pane;
        const pid = watch.pid;
        const heartbeat = watch.heartbeat;
        const dropped = updateState(dir, (state) => {
          const current = state.sessions[session];
          const held = current?.watch;
          if (current === undefined || held === undefined) return false;
          if (held.epoch !== undefined) return false;
          if (held.pane !== pane || held.pid !== pid) return false;
          if (held.heartbeat !== heartbeat) return false;
          const heldAge = nowMs - Date.parse(held.heartbeat);
          if (Number.isFinite(heldAge) && heldAge <= 3 * intervalMs) return false;
          if (held.pid !== undefined && (sources.alive?.(held.pid) ?? false)) return false;
          delete held.pane;
          delete held.pid;
          return true;
        }, { writeWhen: (wrote) => wrote });
        if (dropped) {
          logLine(
            dir,
            'up',
            'daemon',
            `cleared pane watch ${pane}: the daemon hosts this session's watch`,
            sources.now?.() ?? new Date(),
          );
        }
      }
    }
    // The audit line of a delegated run: the gate passed it and this run is about to have effects,
    // so the delegation is on the record before the first workspace is made. A dry run returned
    // above and writes nothing; a run that refused never got here.
    if (delegated !== null) (sources.logDelegated ?? logDelegated)(dir, delegated, 'up', sources.now?.());
    // The granted seat's line, at the same moment: the gate passed and this run is about to
    // have effects, before the first workspace is made.
    if (grantedSeat !== null) (sources.logGranted ?? logGranted)(dir, grantedSeat, 'up', sources.now?.());
    // Provenance for an owner-token launch: the caller that ran it, and that the owner authorized
    // it out of band for this approved record.
    if (ownerToken) logLine(dir, 'up', callerLabel(caller), 'owner-token-authorized', sources.now?.() ?? new Date());
    if (ownerSeat) logLine(dir, 'up', callerLabel(caller), 'owner-seat-approved', sources.now?.() ?? new Date());
    // The client's grant is read once more under the grant lock, immediately before the first
    // effect: a revocation appended since the check at the top stops this run here, and a run that
    // passes writes its audit line while it still holds the lock, so one of the two is always first.
    if (clientUp !== null) {
      const at = sources.now?.() ?? new Date();
      const held = clientUp;
      let standing: string | null;
      try {
        standing = withClientGrantLock(sources.home, () => {
          const still = activeClientUpGrant(sources.home, { grant: held.grant, signature: held.signature }, at);
          if (!still.ok) return still.why;
          logLine(dir, 'up', `client:${held.grant.clientId}`, `client-up-authorized: grant ${held.grant.grantId} client ${held.grant.clientId} team ${held.grant.up.project} root ${held.grant.up.root} request ${held.requestId}`, at);
          return null;
        });
      } catch {
        standing = 'the client grant lock could not be taken';
      }
      if (standing !== null) {
        logLine(dir, 'up', `client:${held.grant.clientId}`, `client-up-refused: grant ${held.grant.grantId}: ${standing}`, at);
        return clientRefused(io, json, standing);
      }
    }

    // A restart (the machine's, or the terminal host's session) carried seats across with new
    // pids: each one the restart proof ties is rebound, after every admission check and before
    // the plan's steps run, so it is reachable again. It is admitted as `--rebind` is (the
    // ordinary owner/lead map) or as the daemon's own restore, never by a delegation or a client
    // grant, and it visits only the seats this run names. A restore's kept panes are included.
    if (state === 'running' && (ordinaryAdmitted || internal?.restore === true)) {
      rebindRestartedSeats({ root, dir, session, seats: team.seats.filter((seat) => !scoped || scopedSeats.has(seat.name)), sources, actor: callerLabel(caller) });
    }
    // The address refresh follows the restart rebind and the last admission check, so the
    // restart proof reads the binding as it was, and a refused run refreshes nothing.
    refreshAddresses();

    if (createLobby) {
      // The run's first write, under the lock: the lobby the read-only pass above found absent.
      // Serialised here, no competing mkdir can turn into this run's refusal, and this run's own
      // make cannot land on another run's — which is what the read-only pass exists for.
      const gate = verifyLobby(sources.home, { create: true, getuid: sources.getuid, fs: sources.fs, reads: startupReads, lobby: teamLobby, projectRoot: root, lite: isLite({ home: sources.home, root, env: io.env, team }), env: io.env, seatFolders: team.seats.map((s) => s.name), launchingSeats, starts: lobbyStarts, onSkippedChannelPair });
      if (!gate.ok) {
        refuse(io, json, 'up', { id: 'up.lobby', message: plainText(gate.text), repair: null });
        // exit: up.lobby
        return 1;
      }
      if ('path' in gate) {
        verifiedLobby = gate.path;
        lobbySeen = { path: gate.path, dev: gate.dev, ino: gate.ino, files: gate.files };
        for (const seat of seats) if (seat.lobby) seat.cwd = channelLobbyFolder(gate.path, seat);
      }
    }
    // A stopped session this team's state records is cleared here, under the run lock, before
    // the plan starts it. Herdr lists a stopped session until `session delete`; that delete
    // works once the session is stopped and refuses while it is running.
    if (clearStopped) {
      const cleared = await launch.deleteSession?.(session);
      if (!cleared) {
        refuse(io, json, 'up', {
          id: 'up.clear',
          message: `session ${session} is stopped and did not clear`,
          repair: null,
        });
        // exit: up.clear
        return 1;
      }
    }
    // Built after the make above: the lobby it may have made is every lobby seat's `cwd`.
    // The trust record is written for that path, before the workspace, and a seat whose
    // record cannot be written is left out of the launch.
    stampLobbyTrust(true);
    stampGrantedTrust();
    // The last gate above may still have returned; from here the run delivers and launches, so the
    // delivery warning is said now, before the briefs it is about and before the first line runs.
    for (const line of deliveryWarnings()) stderrLine(`team up: ${plainText(line)}\n`);
    // The daemon's hosted watch owns this route: every legacy `Watch · <team>` workspace with
    // no live process is closed before this run plans anything, so activation leaves no second
    // watch's pane behind. A workspace a process still holds is left for the hand-over.
    const legacy = legacyWatchWorkspaces(launch);
    if (legacy.length > 0) {
      const closed = legacy.filter((workspace) => launch.closeWorkspace(session, workspace));
      if (closed.length > 0) {
        const said = `closed ${legacyCount(closed.length)} with no live process`;
        logLine(dir, 'up', callerLabel(caller), said, sources.now?.() ?? new Date());
        stderrLine(`team up: ${said}\n`);
      }
      if (closed.length < legacy.length) {
        const said = `${legacyCount(legacy.length - closed.length)} with no live process did not close`;
        logLine(dir, 'up', callerLabel(caller), said, sources.now?.() ?? new Date());
        stderrLine(`team up: ${said}\n`);
      }
    }
    // The general seat brief goes first: one signed drop in the folder of every seat this plan
    // launches or relaunches, and of every declared seat the session records no launch of that
    // does not already hold a ready claim for this brief. A seat the state records as already
    // launched, which this run leaves as it is, is left exactly so: no drop and no state entry. A
    // delivery that cannot be written is said and logged, and the launch goes on; `team check`
    // names the seat with no record. The plan is built here with the planned settings map — the
    // launch set does not depend on the files — so the claim exists before the settings files are
    // written below, which name the epoch it was delivered under.
    // Recheck under the run lock, before briefs, hook files or presence bindings are changed.
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!;
      const keep = restoreKeepOf(seat.name);
      if (keep !== undefined) seats[index] = { ...seat, restoreKeep: keep, sweep: undefined };
      // A restore pass repaints a seat that stays with the model its pane shows now: the host
      // restart dropped line 2, and painting the file's line put a stale model back (an orchestrator
      // seat, 2026-11-16). One screen read, for a kept, adopted or restored seat only.
      const now = seats[index]!;
      if (internal?.restore === true && now.pane !== undefined
        && (now.restoreKeep !== undefined || now.adopted !== undefined || now.restored !== undefined)) {
        const declared = team.seats.find((one) => one.name === now.name);
        if (declared !== undefined) {
          const text = sources.launch?.paneText(session, now.pane) ?? null;
          const pinned = now.model !== undefined && now.version !== undefined
            ? { model: now.model, version: now.version, launch: now.launch }
            : undefined;
          seats[index] = { ...now, ...liveLineOf(declared, pinned, text) };
        }
      }
    }
    const planned = buildPlan();
    const launchedSeats = planned.flatMap((step) => (step.do !== undefined && step.do.do === 'launch' ? [step.do.seat] : []));
    // A declared seat this session never launched is delivered to only until it holds a ready
    // claim for this build's brief: an unchanged second run leaves that claim and its drop as
    // they are, while a missing, failed or older claim is delivered again.
    const claimStands = (name: string): boolean => {
      const claim = currentBriefClaim(recorded?.briefs?.[name]);
      return claim !== null && claim.stage === 'ready' && claim.sha256 === GENERAL_BRIEF_SHA256;
    };
    const briefSeats = noLaunch ? [] : team.seats
      .filter((seat) => !restoreKept.has(seat.name))
      // `team up <seat>`: the brief goes to the named seats only, never to a seat this run leaves.
      .filter((seat) => !scoped || scopedSeats.has(seat.name))
      .filter((seat) => launchedSeats.includes(seat.name)
        || (recorded?.seats[seat.name] === undefined && !claimStands(seat.name)))
      .map((seat) => seat.name);
    // `--no-launch` is a quiet start: a team hold stands so the watch types nothing automatic
    // (no unread wake, no ring, no work offer) until `team hold --release`. A hold already
    // standing is kept as it is.
    if (noLaunch) {
      try {
        const placedAt = sources.now?.() ?? new Date();
        updateState(dir, (state) => {
          if (liveHold(state, placedAt) !== null) return;
          state.hold = { reason: QUIET_HOLD_REASON, by: callerLabel(caller), at: placedAt.toISOString() };
        });
      } catch (error) {
        stderrLine(`team up: the quiet-start hold was not placed (${plainText(error instanceof Error ? error.message : String(error))})\n`);
      }
    }
    // `--no-launch` delivers no brief at all: not to the launched seats, not to a seat behind.
    if (!noLaunch) {
      const briefs = deliverBriefForAttribution({
        dir,
        root,
        session,
        home: sources.home,
        now: sources.now?.() ?? new Date(),
        team,
        state: recorded ?? emptySession(),
        attributed: briefSeats,
        // A sweep's protected seats must not be added back by the brief rollout path.
        // A scoped run's unnamed seats must not be added back by it either.
        onlyAttributed: internal?.restoreMissingOnly === true || scoped,
      });
      await walkBriefDeliveries(briefs, { dir, home: sources.home });
      for (const delivery of briefs.deliveries) {
        if (delivery.ok) continue;
        const said = `${delivery.seat}: the general seat brief was not delivered (${delivery.reason})`;
        stderrLine(`team up: ${said}\n`);
        logLine(dir, 'up', callerLabel(caller), said, sources.now?.() ?? new Date());
      }
      if (briefs.recording !== undefined) {
        const said = `the general seat briefs were written and not recorded (${briefs.recording})`;
        stderrLine(`team up: ${said}\n`);
        logLine(dir, 'up', callerLabel(caller), said, sources.now?.() ?? new Date());
      }
    }
    // The binding each planned seat holds before this install mints its successor. A seat whose
    // line never runs keeps it; one this install creates goes back out without a record.
    const beforeInstall = readState(dir).sessions[session]?.seats ?? {};
    const priorBindings = new Map(launchedSeats.map((name) => [name, beforeInstall[name]?.presence_binding]));
    // The settings files land before the plan types a line, so every launch carries its flag. A
    // seat whose file did not land is said once, in the log, and its launch is the plain line.
    // Only the seats this run launches get a file: a pass with no launch steps (the daemon's
    // restore sweep finding every seat healthy) must not touch a running seat's file at all —
    // its mtime is that seat's declaration, and writing it is not this pass's to do.
    const launched = new Set(launchedSeats);
    // A seat whose declaration is not Claude Code on Anthropic keeps no route, launched or adopted
    // from a restored pane: its record may have been edited since a launch wrote that file. The
    // test is the declaration alone, so a store that cannot be read now never strips a seat that
    // does run on the route.
    dropClaudeRoutes(dir, session, team.seats
      .filter((seat) => seat.human !== true && !anthropicClaudeSeat(seat) && (!scoped || scopedSeats.has(seat.name)))
      .map((seat) => seat.name));
    const hookRefusals: Record<string, string> = {};
    const installed = installCliHooks(
      dir,
      session,
      hookSeats(launchedSeats).filter((seat) => launched.has(seat.name)),
      { project: team.project, root, home: sources.home, entity: team.entity },
      undefined,
      undefined,
      (line) => (json ? out.stderr(`${line}\n`) : out.stdout(`${line}\n`)),
      hookRefusals,
    );
    for (const name of Object.keys(cliHooks)) {
      if (installed[name] === undefined) {
        const why = hookRefusals[name];
        logLine(dir, 'up', callerLabel(caller), `${name}: no state hook written${why ? ` (${why})` : ''}; its launch line is the file's own`, sources.now?.() ?? new Date());
      }
    }
    cliHooks = installed;
    cliHookRefusals = hookRefusals;
    // The successor binding this install minted for each launch, when it is not the one the seat
    // already held. The settings files name it, and a repair's close drops the state record the
    // install put it on: this map is the only copy left for a process that runs to carry.
    const afterInstall = readState(dir).sessions[session]?.seats ?? {};
    const mintedBindings = new Map<string, string>();
    for (const name of launchedSeats) {
      const held = afterInstall[name]?.presence_binding;
      if (held !== undefined && held !== priorBindings.get(name)) mintedBindings.set(name, held);
    }
    const plan = buildPlan();
    // A relaunch starts from no reading at all: the `working` a killed turn left behind says
    // nothing about the seat this run starts.
    resetCliHookState(dir, session, launchedSeats);

    // Every launch uses the limits declared in the live file, with or without a stored approval.
    const ceilings = ceilingsOf(team);
    const running: Running[] = [];
    // The planned seats whose launch line the pane actually ran (`sessionStarted`).
    const startedSeats = new Set<string>();
    // The seats whose state entry the plan took away before their line ran — a repair closes the
    // old pane and drops the record first.
    const droppedSeats = new Set<string>();
    // The pane each seat's state held when a close this run confirmed took that entry away: the
    // negative boundary a launch is read against. A closed pane is never the route the registry
    // keeps, and the pane a later line started on is told apart from it here.
    const closedPanes = new Map<string, string | undefined>();
    if (agents) {
      const byName = new Map(team.seats.map((seat) => [seat.name, seat]));
      for (const agent of agents) {
        if (!agent.name) continue;
        const seat = byName.get(agent.name);
        const known = recorded?.seats[agent.name];
        if (!seat && !known) continue;
        const like = known?.temporary?.like;
        const vendor = seat?.vendor ?? (like ? byName.get(like)?.vendor : undefined) ?? 'unknown';
        running.push({ name: agent.name, vendor, temporary: Boolean(known?.temporary) });
      }
    }
    const now = () => sources.now?.() ?? launch.now();
    const bindings = provisionalBindings(dir, session, sources.home, loaded.path,
      (name, prior) => priorPresence(prior, mintedBindings.get(name), priorBindings.get(name)));
    // Lead restore-under-load brief, 2026-11-11: reuse the existing --serial one-seat window
    // for restore batches. The existing allow guard re-reads load before each start; ordinary
    // interactive launches retain their existing headroom-based concurrency.
    const concurrency = launchConcurrency(machine, team.machine, args.flags.has('serial') || internal?.restore === true);
    const rawSleep = sources.sleep ?? launch.sleep;
    const sleepAt = new Map<string, Promise<void>>();
    const sharedSleep = (ms: number): Promise<void> => {
      if (concurrency <= 1) return rawSleep(ms);
      const key = `${now().getTime()}:${ms}`;
      const existing = sleepAt.get(key);
      if (existing) return existing;
      const promise = rawSleep(ms).finally(() => sleepAt.delete(key));
      sleepAt.set(key, promise);
      return promise;
    };
    /** Writes a seat's waiting record, with the process identity read before the write. The
     *  pause's own `[s]` and a run with no terminal (the daemon's restore sweep, a `keep` dialog)
     *  both leave a seat this way: the next `up` reads it as a waiting seat, not an idle pane.
     *  The terminal host is read before the state lock: its 10 s timeout must not hold team.lock
     *  while another command waits to write. */
    const writeWaiting = (name: string, waiting: WaitingRecord, pane: string, workspace?: string, proven?: SeatState['launched']): void => {
      if (restoreKeepOf(name) !== undefined) return;
      const identity = proven ?? launchedIdentity(launch.processInfo?.(session, pane, true) ?? null);
      let replaced: string | undefined;
      updateState(dir, (file) => {
        const current = (file.sessions[session] ??= emptySession());
        if (!bindings.canWrite(name, current.seats[name])) return;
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
        const binding = bindings.record(current, name, next, false, true);
        if (!binding.ok) return;
        replaced = binding.priorPane;
        current.seats[name] = next;
        if (binding.publishedPane !== undefined) current.launched_file = loaded.path;
      });
      if (replaced !== undefined) forgetLaunchedPane(sources.home, replaced, session);
      bindings.publish(name);
    };
    // The pane this run's own command stands in, when the caller's placement names one, or the
    // environment hint when the placement does not: a sweep or close-leftover must never close
    // the terminal this command runs in.
    const callerPane = callerPaneIdentity(caller, io.env);
    const host = endpointCleanupHost({
      startServer: launch.startServer,
      sessionUp: launch.sessionUp,
      createWorkspace: launch.createWorkspace,
      // The lobby is read again directly before each workspace this run makes in it, with nothing
      // in between (`execute.ts`). Null when it is still the folder the gate read and every file
      // it allowed still the file it read. The declared files travel with it, so the recheck
      // walks the same closed tree the gate did.
      confirmLobby() {
        return lobbySeen ? recheckLobby(sources.home, lobbySeen, { getuid: sources.getuid, fs: sources.fs, reads: startupReads, lobby: teamLobby, projectRoot: root, lite: isLite({ home: sources.home, root, env: io.env, team }), env: io.env, seatFolders: team.seats.map((s) => s.name), launchingSeats, starts: lobbyStarts, onSkippedChannelPair }) : null;
      },
      paneRun: launch.paneRun,
      home: sources.home ?? homedir(),
      ...(launch.conversationExists === undefined ? {} : { conversationExists: launch.conversationExists }),
      ...(launch.codexEndpoint === undefined
        ? {}
        : {
            managedCodexEndpoint: (input: { dir: string; session: string; seat: string; cwd?: string; config?: string[]; pane?: string; tempDir?: string; threadIsolation?: { threadsFile: string } }) => launch.codexEndpoint!.managed(input),
            stopManagedCodexEndpoint: (input: { dir: string; session: string; seat: string; expectedUrl?: string }) => launch.codexEndpoint!.stop(input),
            ...(launch.codexEndpoint!.preflight === undefined ? {} : { codexEndpointProblem: (input: { dir: string; session: string; seat: string }) => launch.codexEndpoint!.preflight!(input) }),
          }),
      ...(launch.registerInbox
        ? { registerInbox: (cli: string, seat: string, cwd: string, session: string, teamFile?: string) => launch.registerInbox!(cli, seat, cwd, session, teamFile) }
        : {}),
      ...(launch.reportDisplayAgent
        ? {
            reportDisplayAgent: (session: string, pane: string, text: string) =>
              launch.reportDisplayAgent!(
                session,
                pane,
                text,
                sidebarPolicy({ home: sources.home, root, team, now: now() }).ttlMs,
              ),
          }
        : {}),
      ...(launch.renameWorkspace
        ? { renameWorkspace: (session: string, workspace: string, label: string) => launch.renameWorkspace!(session, workspace, label) }
        : {}),
      ...(planSidebar
        ? {
            applySidebar:
              launch.applySidebar ??
              ((rows, indicators, rowGap) =>
                applySidebarLayout(sources.home, rows, indicators, [], {
                  checkConfig: () => launch.checkSidebarConfig?.() ?? { ok: true, text: 'config: ok' },
                  reload: () => ({ applied: true, text: 'applied' }),
                }, rowGap)),
            reloadSidebar: (targetSession: string) =>
              launch.reloadSidebar?.(targetSession) ?? { applied: true, text: 'applied' },
            recordSidebarReload:
              launch.recordSidebarReload ??
              ((targetSession, rows, indicators) =>
                recordSidebarReloads(sources.home, [
                  {
                    session: targetSession,
                    record: {
                      rows: sidebarRowsWord(rows),
                      indicators,
                      at: now().toISOString(),
                    },
                  },
                ])),
          }
        : {}),
      typeLine: () => false,
      // A relaunch ends the seat's CLI without typing: its own process, proven against its
      // record, is signalled (src/launch/stop-signal.ts).
      ...(launch.stopIo
        ? {
            endCli: async (s: string, pane: string, seat: string, cli: string, seconds: number, proven?: PaneProcesses | null, refusal?: (signal: 'SIGTERM' | 'SIGKILL') => string | null) => {
              const record = readState(dir).sessions[s]?.seats[seat];
              return stopSeatProcess(record, profileFor(cli)?.processNames ?? [], seconds, launch.stopIo!(s, pane, seat), proven, refusal);
            },
          }
        : {}),
      // The bare restored CLI's exit, typed in place by a wrapper seat's relaunch: the same two
      // raw calls `deliverRules` types with, with no read-back — the exit's own step reads the
      // pane's process after it, not the screen before it.
      typeText: (session, pane, text) => launch.typeText?.(session, pane, text) ?? false,
      pressEnter: (session, pane) => launch.pressEnter?.(session, pane) ?? false,
      ...(launch.sendKey
        ? { sendKey: (session: string, pane: string, key: string) => launch.sendKey!(session, pane, key) }
        : {}),
      deliverRules: async (session, pane, cli, planned, seconds) => {
        // A quiet start (`--no-launch`) adds its stop instruction to the rules file itself, so the
        // typed line keeps its ordinary length and shape — only the hash it names changes.
        const file = noLaunch ? quietRulesDelivery(planned) : planned;
        // The rules go to the file first; nothing is typed until it holds them. The writer
        // builds the path itself, from the live project and the seat's name — the same folder
        // the typed line names.
        const written = writeRulesFile(
          standing,
          file.seat,
          root,
          sources.home,
          file.text,
          rulesFileHash(file.text),
          undefined,
          team.project,
        );
        if (!written.ok) return fileRefusalOf(written);
        // The plan already refused a path that can't be typed; this is the same check again, so a
        // path that reached this far by a caller's mistake is refused before anything is typed.
        if (!typeablePath(file.path)) {
          return { stop: 'path', typed: false, sent: false, kind: 'unknown' as const, row: null };
        }
        // A launch that carries the rules line asks for the file only (src/launch/execute.ts).
        if (file.writeOnly === true) return true;
        // The delivery reports why it stopped through this box; the caller turns the stopped
        // reading into the report, and a plain refusal stays `false`.
        const stopped: { why: Refusal | null } = { why: null };
        const delivered = await deliverRules(cli, file.line, seconds, {
          screen: () => launch.paneText(session, pane) ?? undefined,
          status: () => launch.agentStatus?.(session, pane) ?? null,
          type: (value) => launch.typeText?.(session, pane, value) ?? false,
          enter: () => launch.pressEnter?.(session, pane) ?? false,
          ...(launch.sendKey
            ? { key: (name: string) => launch.sendKey!(session, pane, name) }
            : {}),
          // The last look before Enter: the file, read without following a link, must still hold
          // the text whose hash the line names.
          file: () => rulesFileHolds(file.path, rulesFileHash(file.text)),
          foreground: () => launch.foreground(session, pane),
          report: (why) => { stopped.why = why; },
          leadPane: (team.orchestrator !== '' && file.seat === team.orchestrator)
            || (team.operator !== '' && file.seat === team.operator),
          now: () => now().getTime(),
          sleep: sharedSleep,
        });
        return delivered === false && stopped.why !== null ? stopped.why : delivered;
      },
      renameAgent: launch.renameAgent,
      ...(launch.renameAgentResult === undefined ? {} : { renameAgentResult: launch.renameAgentResult }),
      ...(launch.clearAgentName === undefined ? {} : { clearAgentName: launch.clearAgentName }),
      ...(launch.reportAgent === undefined ? {} : { reportAgent: launch.reportAgent }),
      closeWorkspace: launch.closeWorkspace,
      stopSession: (session) => launch.stopSession?.(session) ?? false,
      kill: (pid) => launch.kill?.(pid) ?? false,
      // The replacement's exit wait reads the same process table the plan did.
      alive: (pid) => sources.alive?.(pid) ?? pidAlive(pid),
      agentPanes: launch.agentPanes,
      ...(ordinaryAdmitted && caller.kind === 'seat' && isLeadSeat(team, caller.name)
        && standingOf(dir, session, caller).recordedPane === caller.pane
        && caller.session === session && delegated === null && clientUp === null ? {
          trustFreshLobby: true as const,
          ...(pretrustModeOf({ home: sources.home ?? homedir(), entity: team.entity, teamRoot: root, team, now: now() }) === 'off' ? {} : {
            codexTrustFolder: (name: string, cwd: string, created?: Parameters<typeof proveCodexFolder>[0]['created']) =>
              proveCodexFolder({ dir, root, home: sources.home ?? homedir(), team, session, name, cwd,
                ...(created === undefined ? {} : { created }) }),
          }),
        } : {}),
      agentList: launch.agents,
      ...(callerPane === null ? {} : { callerPane }),
      // The session's workspaces with their labels now; the pause compares the label of the pane's
      // live workspace with the one this seat's launch gives (`pause.ts`, `waitingProblem`).
      workspaces: () => sources.workspaces?.(session) ?? null,
      // The proof a waiting pane is asked for looks at the session's seat records (`pause.ts`,
      // `waitingProblem`): a record for a seat the file no longer declares names no pane of this
      // team's, and does not block the seat that now stands there (`seatOfFile`).
      ...(launch.codexThreadWait === undefined ? {} : {
        codexThreadFree: codexThreadFreeFor({ home: sources.home, dir, wait: launch.codexThreadWait }),
      }),
      seatStates: () => {
        const seats = readState(dir).sessions[session]?.seats ?? null;
        if (seats === null) return null;
        const declared = new Set(team.seats.map((seat) => seat.name));
        return Object.fromEntries(Object.entries(seats).filter(([name, seat]) => seatOfFile(name, seat, declared)));
      },
      workspacePanes: launch.workspacePanes ? (session, workspace) => launch.workspacePanes!(session, workspace) : undefined,
      ...(launch.paneCwd === undefined ? {} : { paneCwd: launch.paneCwd }),
      classify: (name, pane, cli) => launchKind(readScreen(cli, launch.paneText(name, pane) ?? undefined).kind),
      paneText: (session, pane) => launch.paneText(session, pane),
      foreground: (session, pane) => launch.foreground(session, pane),
      shellBack: (session, pane) => launch.shellBack?.(session, pane) ?? null,
      ...(launch.agentStatus === undefined ? {} : { agentStatus: (session, pane) => launch.agentStatus!(session, pane) }),
      processInfo: (session, pane, fresh) => launch.processInfo?.(session, pane, fresh) ?? null,
      ...(launch.processStartOf ? { processStartOf: launch.processStartOf } : {}),
      ...(launch.seatLaunch === undefined ? {} : { seatLaunch: launch.seatLaunch }),
      ...(launch.grokProcesses === undefined ? {} : { grokProcesses: launch.grokProcesses }),
      sleep: sharedSleep,
      now: () => now().getTime(),
      allow(name) {
        if (sources.machine) {
          const machine = sources.machine(root);
          const problem = crossed(machine);
          if (problem) {
            if (internal?.restore === true && machine.loadPerCore !== null && machine.loadPerCore > team.machine.loadStart) {
              internal.onLoadDeferred?.({ seat: name, reason: problem });
            }
            // The incident log, as at the gate above: this reading stops a launch, and it is
            // taken after the caller gate let the run through, so it is always the call's own.
            logLine(dir, 'up', callerLabel(caller), `refused: ${problem} — readings: ${readingsText(machine)}`, now());
            return problem;
          }
        }
        const seat = team.seats.find((item) => item.name === name);
        if (!seat) return null;
        return overCeiling(ceilings, running, seat);
      },
      record(name, patch, keepProvenLaunch) {
        if (restoreKeepOf(name) !== undefined) return;
        let replaced: string | undefined;
        let placed: string | undefined;
        updateState(dir, (file) => {
          const current = (file.sessions[session] ??= emptySession());
          if (!bindings.canWrite(name, current.seats[name])) return;
          const prior = current.seats[name] ?? { stage: patch.stage };
          const retained = current.retained_seats?.[name];
          if (current.retained_seats?.[name]) delete current.retained_seats[name];
          const id = prior.id ?? retained?.id ?? mintSeatId();
          if (patch.stage === 'ready' && current.stopped_seats) delete current.stopped_seats[name];
          const isSkipReady = current.seats[name]?.stage === 'ready' && patch.stage === 'ready';
          const declared = team.seats.find((seat) => seat.name === name);
          // The policy this run kept or launched with: the bound record's model, version and
          // base recipe where the plan resolved them, the declaration otherwise. A keep writes
          // it back like a launch, so the next recognition compares against what is on the pane
          // and never against a declaration this run did not use.
          const effective = declared === undefined ? undefined : effectiveSeatOf(declared, plannedByName.get(name));
          // The CLI the seat was launched with: `down` needs it when the file no longer names the seat.
          const cli = declared?.cli ?? prior.cli;
          const model = effective?.model ?? prior.model;
          const version = effective?.version ?? prior.version;
          const effort = isSkipReady ? prior.effort : (declared?.effort ?? prior.effort);
          // The line this run launched with, when it launched one; the record's own line
          // otherwise, so a profile's pinned features written by an earlier launch are never
          // erased by a keep; a record that holds none falls back to the effective base.
          const launch_line = patch.launch_line ?? prior.launch_line ?? effective?.launch;
          const last_active = patch.stage === 'ready'
            ? now().toISOString()
            : (prior.last_active ?? retained?.last_active);
          // A replacement workspace records the folder it was made in (the launch names it), never
          // the prior record's; failing that, the verified lobby for a lobby seat or the planned
          // folder. Otherwise the folder the seat already ran in stands. Kept absolute.
          const planned = seats.find((item) => item.name === name);
          const fresh = patch.createdWorkspace
            ? (patch.start_cwd ?? (planned?.lobby ? (verifiedLobby ?? undefined) : planned?.cwd))
            : patch.start_cwd;
          const start_cwd = keptStartFolder(root, fresh, prior.start_cwd !== undefined ? prior.start_cwd : current.retained_start_cwd?.[name]);
          // The record holds its folder again: a folder a relaunch carried for it is retired here.
          if (start_cwd !== undefined) retireCarriedStartFolder(current, name);
          // `waiting: null` removes the field alone; anything else written replaces it.
          // `effort: null` is a launch that set no word: the stored word goes with it.
          const { waiting: written, effort: patchedEffort, ...rest } = patch;
          const seat: SeatState = {
            ...prior,
            ...rest,
            id,
            ...(cli ? { cli } : {}),
            ...(model ? { model } : {}),
            ...(version ? { version } : {}),
            ...(effort ? { effort } : {}),
            ...(launch_line ? { launch_line } : {}),
            ...(last_active ? { last_active } : {}),
            ...(start_cwd !== undefined ? { start_cwd } : {}),
          };
          if (written === null) delete seat.waiting;
          else if (written) seat.waiting = written;
          if (patchedEffort === null) delete seat.effort;
          else if (patchedEffort !== undefined) seat.effort = patchedEffort;
          // A new pane is a new process. The identity the previous pane was launched under does
          // not move with the seat: a later `up` would treat those pids as this pane's, and
          // either refuse a healthy seat or adopt a stranger. A patch that names the new
          // identity writes it; one that does not leaves the field empty until the pane is read.
          if (patch.pane && prior.pane && patch.pane !== prior.pane) {
            if (rest.launched === undefined) delete seat.launched;
            if (rest.pane_shell === undefined) delete seat.pane_shell;
            if (rest.pane_shell_start === undefined) delete seat.pane_shell_start;
          }
          if (patch.stage === 'ready' && patch.sandbox_unapplied === undefined) delete seat.sandbox_unapplied;
          const binding = bindings.record(current, name, seat, patch.createdWorkspace === true, keepProvenLaunch === true);
          if (!binding.ok) return;
          replaced = binding.priorPane;
          current.seats[name] = seat;
          placed = binding.publishedPane ?? patch.pane;
          if (placed !== undefined && binding.provisional !== true) current.launched_file = loaded.path;
        });
        if (replaced !== undefined) forgetLaunchedPane(sources.home, replaced, session);
        if (placed !== undefined) noteLaunchedPane(sources.home, loaded.path, placed, session);
        bindings.publish(name);
      },
      // A seat found at a dialog by a run with no terminal (`keep`): the wait is recorded and
      // the seat left for a lead to finish, exactly as `team restart` and `team add` leave one.
      recordWaiting(name, waiting, pane, workspace, proven) {
        writeWaiting(name, waiting, pane, workspace, proven);
      },
      // The session registry records the launch itself, with the id TeamCLI set where the CLI
      // takes one; a registry that cannot be written is a note in the run's log, never a refusal.
      sessionStarted(name, started) {
        if (restoreKeepOf(name) !== undefined) return;
        const declared = team.seats.find((item) => item.name === name);
        if (!declared) return;
        // The session's model and version are the effective policy the line ran, as the seat
        // record and the agent registry state it; the command and session history are the
        // launch's own reading (`started`), never rewritten from the file.
        const seat = effectiveSeatOf(declared, plannedByName.get(name));
        startedSeats.add(name);
        updateState(dir, (file) => { const current = file.sessions[session]; if (current?.stopped_seats) delete current.stopped_seats[name]; });
        // The pane ran this seat's launch line: the settings file the install wrote is in a
        // process now, so its minted successor is the seat's from here on, whatever the run
        // reaches afterwards. A repair's close dropped the record the install put it on; it is
        // written back before the launch's own records, so every later record carries it.
        const successor = mintedBindings.get(name);
        if (successor !== undefined) {
          const recorded = updateState(dir, (file) => {
            const one = (file.sessions[session] ??= emptySession());
            const current = one.seats[name];
            if (!bindings.canWrite(name, current)) return false;
            if (current === undefined) one.seats[name] = { stage: 'launched', presence_binding: successor };
            else current.presence_binding = successor;
            return true;
          }, { writeWhen: (recorded) => recorded });
          if (!recorded) return;
        }
        const startedAt = now();
        bindings.onPublish(name, () => {
          const began = beginSession({
            home: sources.home,
            root,
            team,
            session,
            seat,
            pane: started.pane,
            ...(started.auth_kind === undefined ? {} : { auth_kind: started.auth_kind }),
            ...(started.workspace === undefined ? {} : { workspace: started.workspace }),
            ...(started.cli_session === undefined ? {} : { cli_session: started.cli_session }),
            ...(started.containment === undefined ? {} : { containment: started.containment }),
            ...(started.replaces === undefined ? {} : { replaces: started.replaces }),
            now: startedAt,
          });
          if ('note' in began) logLine(dir, 'up', callerLabel(caller), `${name}: ${began.note}`, now());
        });
      },
      running(name) {
        if (running.some((item) => item.name === name)) return;
        const seat = team.seats.find((item) => item.name === name);
        if (seat) running.push({ name, vendor: seat.vendor, temporary: false });
      },
      drop(name) {
        if (restoreKeepOf(name) !== undefined) return false;
        if (bindings.drop(name)) return;
        let pane: string | undefined;
        updateState(dir, (file) => {
          const current = file.sessions[session];
          if (!current) return;
          const prior = current.seats[name];
          pane = prior?.pane;
          // The binding this entry holds goes out with the drop. A line that runs afterwards has
          // the successor the install minted written back by `sessionStarted`; a line that never
          // runs must not be given the closed process's binding back by the rollback below.
          droppedSeats.add(name);
          if (prior?.id && !prior.temporary) {
            (current.retained_seats ??= {})[name] = {
              id: prior.id,
              ...(prior.last_active ? { last_active: prior.last_active } : {}),
            };
          }
          delete current.seats[name];
        });
        closedPanes.set(name, pane);
        if (pane) forgetLaunchedPane(sources.home, pane, session);
      },
      // What is not a record — a skip line, a session failure, the watch's sentence — is cleaned
      // here with the same function the records use: no escape sequence or bidi override reaches
      // the terminal from a file's word, a screen's word or a folder's name.
      say: (line) => stderrLine(plainText(line)),
      progress: (seat, state) => records.progress(seat, state),
      final: (seat, record) => records.final(seat, record),
      detail: (line) => records.detail(line),
      cliVersion(cli) {
        const profile = profileFor(cli);
        if (!profile || !sources.doctor) return null;
        return sources.doctor.version(profile.binary);
      },
      log: (who, what) => logLine(dir, 'up', callerLabel(caller), `${who}: ${what}`, now()),
      noteWatchFile(pane, file) {
        updateState(dir, (state) => {
          const current = (state.sessions[session] ??= emptySession());
          current.watchdog = { file, pane };
        });
      },
      noteBus(pane, workspace) {
        updateState(dir, (state) => {
          const current = (state.sessions[session] ??= emptySession());
          current.bus = { pane, started: now().toISOString(), ...(workspace ? { workspace } : {}) };
        });
      },
      noteWatch(pane, workspace) {
        updateState(dir, (state) => {
          const current = (state.sessions[session] ??= emptySession());
          current.watch = { pane, heartbeat: now().toISOString(), ...(workspace ? { workspace } : {}) };
        });
      },
      /**
       * §3/§4: what happens to a seat this run finds at a dialog. The owner at a terminal is
       * asked, in `pause.ts`, with `o`/`s`/`q`; an owner whose stdin is not a terminal never
       * reads it — the workspace is closed without input and the record says so (§2). A delegated
       * run takes that no-terminal path whatever its stdin: it never prompts, never focuses a pane,
       * never sends a key or a text, and its idle wait's timeout is a dialog like any other stop —
       * closed without input, not left at launched. A run the daemon drives (the restore sweep)
       * has no terminal to close a workspace for and no owner to read the seat: it records the
       * wait and leaves the seat out, exactly as `team restart` and `team add` do.
       */
      dialog:
        charterGate(sources.home, { operation: 'up', cwd: root }, sources.ownerSeatStore).kind === 'admit'
          ? { mode: 'notice' }
          : internal?.nonInteractive === true
            ? { mode: 'keep' }
            : delegated !== null
              ? { mode: 'close-no-terminal', timeoutIsDialog: true }
              : caller.kind === 'owner' && clientUp === null
                ? { mode: 'prompt', run: (input: PauseInput) => runPause(input, pauseHostFor(input)) }
                : { mode: 'close-no-terminal' },
      clearWaiting(name) {
        if (restoreKeepOf(name) !== undefined) return;
        updateState(dir, (file) => {
          const seatState = file.sessions[session]?.seats[name];
          if (seatState) delete seatState.waiting;
        });
      },
      seatLock: (name) => acquireSeatLock(dir, session, name),
    });

    // §2: the owner's terminal. Only a run that may prompt builds a reader, and a read only
    // happens from the pause's own key(): a caller whose stdin is not a terminal never gets here
    // (`dialog` is `close-no-terminal` for it), and a dry run returns before the host is built.
    const terminal = sources.terminal ? sources.terminal() : terminalReader(process.stdin, processSignals);
    const seatCli = (name: string) => team.seats.find((item) => item.name === name)?.cli ?? '';
    /** The pause's host for one seat: this run's state, seat lock, screen reads and writer. Every
     *  line it says goes through the writer, and nothing here sends a key or a text into a pane. */
    const pauseHostFor = (input: PauseInput): PauseHost => ({
      lock: () => acquireSeatLock(dir, session, input.seat),
      state: () => readState(dir).sessions[session]?.seats[input.seat],
      write(change) {
        // The terminal host is read before the state lock, so a slow read holds no writer; the
        // `change` itself still runs under the lock, against the record the write replaces.
        // `[o]`, `[s]`, a resumed `up` and `team answer` all refuse a pane whose process is gone
        // or replaced.
        const identity = input.launched ?? launchedIdentity(launch.processInfo?.(session, input.pane, true) ?? null);
        updateState(dir, (file) => {
          const current = (file.sessions[session] ??= emptySession());
          const prior = current.seats[input.seat] ?? { stage: 'launched' as const };
          const retained = current.retained_seats?.[input.seat];
          if (current.retained_seats?.[input.seat]) delete current.retained_seats[input.seat];
          const id = prior.id ?? retained?.id ?? mintSeatId();
          const record = change(prior.waiting);
          current.seats[input.seat] = {
            ...prior,
            id,
            waiting: record,
            pane: input.pane,
            ...(input.workspace ? { workspace: input.workspace } : {}),
            ...(identity ? { launched: identity } : {}),
          };
        });
      },
      clear() {
        updateState(dir, (file) => {
          const seatState = file.sessions[session]?.seats[input.seat];
          if (seatState) delete seatState.waiting;
        });
      },
      drop: () => host.drop(input.seat),
      screen: () => {
        const kind = readScreen(seatCli(input.seat), launch.paneText(session, input.pane) ?? undefined).kind;
        if (kind === 'working') return kind;
        const cliSeen = reportedLiveAgent(launch.foreground(session, input.pane), profileFor(seatCli(input.seat))?.processNames ?? []);
        const back = launch.shellBack?.(session, input.pane) ?? null;
        if (kind === 'idle') return back !== true && cliSeen ? 'idle' : 'timeout';
        if (
          kind === 'unknown'
          && back !== true && cliSeen
          && unreadIdle(launch.agentStatus?.(session, input.pane) ?? null)
        ) {
          return 'idle';
        }
        return classificationOf(kind);
      },
      process: () => launch.processInfo?.(session, input.pane) ?? null,
      agents: () => launch.agents(session),
      workspaces: () => sources.workspaces?.(session) ?? null,
      workspacePanes: (workspace) => launch.workspacePanes?.(session, workspace) ?? null,
      seats: () => readState(dir).sessions[session]?.seats ?? null,
      focus: () => launch.focus?.(session, input.pane) ?? false,
      close: (workspace) => launch.closeWorkspace(session, workspace),
      record: (label) => records.waiting(input.seat, label),
      prompt: (line) => records.prompt(line),
      drain: () => terminal.drain(),
      // A line beside the record: the writer owns the line's termination, and the cleaning of
      // every string it writes once the records slice's round lands.
      say: (line) => records.prompt(line.endsWith('\n') ? line.slice(0, -1) : line),
      entering: (classification) => host.log(input.seat, recordWhat({ kind: 'waiting for owner', classification })),
      key: (ms) => terminal.key(ms),
      sleep: (ms) => rawSleep(ms),
      now: () => now().getTime(),
      idleTimeout: profileFor(seatCli(input.seat))?.idleTimeout ?? 90,
      // The key is the lead answering, and the setting is the owner's live grant: a team grant
      // carrying `dialogs.trust`, read fresh here. No file key and no approval turn it on.
      polled: dialogsTrustInForce(sources.home, root, now()) && input.classification === 'trust',
    });

    // The continuity the plan read, in one map for the close path: execute re-reads the pane and
    // must decide the same way this plan did, including a seat whose state copy names no session.
    const continuityIds = continuityIdsOf({
      home: sources.home,
      root,
      herdrSession: session,
      seats: team.seats,
      states: recorded?.seats ?? {},
    });
    // A dead bus is started in its own process, with no owner at a terminal. The up process does
    // not serve the bus: that process would die when up exits. A test leaves superviseBus unset.
    if (sources.superviseBus === true && !retie && !scoped) {
      try {
        await spawnInheritedBus(root, sources.home);
      } catch {
        // The launch does not depend on the bus. A start that cannot be spawned is the daemon's
        // heartbeat to retry.
      }
    }
    // Channel preparation checks the admitted root's registry record before any workspace is
    // made. A first up of a file-backed team has not reached registerLaunch yet: record its
    // team through the existing registry path now, preserving lifecycle until a start is
    // confirmed. A registry that cannot take the record is a log note, never a refusal.
    if (plan.some((step) => (step.do?.do === 'create' && step.do.seat !== undefined && step.do.channel !== undefined) || (step.do?.do === 'launch' && step.do.channel !== undefined))) {
      const note = ensureTeam({ home: sources.home, team, root, by: callerLabel(caller), session });
      if (note !== null) logLine(dir, 'up', callerLabel(caller), note, sources.now?.() ?? new Date());
    }
    // Before any launch line runs, the roster holds every seat this plan starts from the
    // registry's record: the launch's inbox registration and the server it starts both resolve
    // the seat by that line, and only a completed launch writes one otherwise. A launch that
    // names a team file needs no line first — its registration reads the seat from that file.
    // A registry that cannot take the line is a log note, never a refusal: the launch goes on,
    // and the run's own registerRun writes it afterwards.
    for (const name of registryLaunches(plan)) {
      const seat = team.seats.find((candidate) => candidate.name === name);
      if (seat === undefined) continue;
      const lined = ensureSeatLine({ home: sources.home, team, root, by: callerLabel(caller), session }, seat);
      if ('note' in lined) logLine(dir, 'up', callerLabel(caller), lined.note, sources.now?.() ?? new Date());
    }
    const managedLocks = new Map<string, { release(): void }>();
    let ownerHandoffClaimed = false;
    const upTalkyOn = isTalkyCarrierEnabled({ home: sources.home, root, team, env: io.env });
    const upLiteOn = isLite({ home: sources.home, root, env: io.env, team });
    const report = await executePlan(plan, session, host, {
      exitStateDir: dir,
      ...(upTalkyOn ? { talkyCarrier: { root, team: team.project, lite: upLiteOn, env: io.env } } : {}),
      restoreConversation: (name) => managedTargets.get(name)?.id,
      restoreCarriedRules: (name, rules) => managedFinishing.has(name)
        && readState(dir).sessions[session]?.seats[name]?.launch_rules_sha256 === createHash('sha256').update(rules).digest('hex'),
      restoreEndpoint: (name) => {
        if (!managedFinishing.has(name) || !managedTargets.get(name)?.requireEndpoint) return undefined;
        const held = readState(dir).sessions[session]?.seats[name];
        const endpoint = inspectRecordedCodexEndpoint(held?.codex_endpoint, held?.presence_binding);
        return endpoint.kind === 'ok' ? endpoint.record.url : null;
      },
      noFreshFallback: new Set(managedTargets.keys()),
      verifyRestoreEndpoint: async (endpoint, conversation) => {
        const threads = await sources.codexThreads?.(endpoint);
        return threads?.kind === 'read' && threads.ids.length === 1 && threads.ids[0] === conversation;
      },
      beforeLaunchLine: (name, pane, command) => {
        const target = managedTargets.get(name);
        if (target === undefined) return null;
        const seat = team.seats.find((row) => row.name === name)!;
        if (pane !== target.pane) return 'its TeamCLI restore is bound to another pane';
        if (namedResumeTarget(seat.cli, command) !== target.id) return 'its final launch line does not select the recorded conversation';
        if (seat.cli === 'codex' && !codexCommandHasFlag(command, '--remote')) {
          if (target.requireEndpoint) return 'its managed Codex endpoint is missing from the final launch line';
          if (!codexCommandHasFlag(command, '--no-daemon')) return 'its Codex launch would use the shared background server';
        }
        if (seat.cli === 'claude-code' && target.requireChannel && !channelLaunchEnabled(command)) return 'its final launch line does not carry the recorded channel';
        if (!managedLocks.has(name)) return 'its restore is missing the conversation claim';
        const why = checkManagedConversation(managedScope, seat, target);
        if (why !== null) return why;
        const current = managedRestoreReading(managedScope, seat);
        if (current.kind !== 'ready' || current.target.generation !== target.generation
          || current.target.shell !== target.shell || current.target.born !== target.born) {
          return 'its pane or restore handoff changed before the launch';
        }
        if (isMainOrchestrator(team, name) && !ownerHandoffClaimed) {
          ownerHandoffClaimed = ownerHandoff?.seat === name && ownerHandoff.claim();
          if (!ownerHandoffClaimed) return "the owner's signed answer could not be claimed for its exact restore handoff";
        }
        return null;
      },
      concurrency,
      continuityIds,
      restoreSeats: seats,
      // Read again from disk at the adoption: another seat recorded on the pane since the plan
      // read the state is a claim the evidence must see.
      restoreWorktree: (name: string, pane: string) => {
        try {
          return restoreWorktreeOf(team, root, readState(dir).sessions[session], name, pane);
        } catch {
          return undefined;
        }
      },
      restoreBindingAbsent: (name: string) => {
        try {
          const seat = team.seats.find((candidate) => candidate.name === name);
          if (seat === undefined) return false;
          return conversationAbsent(sources.home, root, session, seat, readState(dir).sessions[session]?.seats[name]);
        } catch {
          return false;
        }
      },
      restoreGuard: (name: string) => {
        const changed = bindings.guard(name);
        if (changed !== null) return changed;
        const seat = team.seats.find((one) => one.name === name);
        const hold = accountQuotaHold(sources.home, quotaSeat(root, session, seat), readAt());
        if (hold !== undefined) return accountQuotaWords(hold);
        const target = managedTargets.get(name);
        if (target !== undefined && seat !== undefined && !managedLocks.has(name)) {
          const lock = lockManagedConversation(sources.home, target.id);
          if ('held' in lock) return 'another TeamCLI restore is holding its conversation';
          managedLocks.set(name, lock);
          const why = checkManagedConversation(managedScope, seat, target);
          if (why !== null) return why;
        }
        return restoreKeepOf(name)?.reason ?? null;
      },
      ...(internal?.isClosing ? { isClosing: internal.isClosing } : {}),
    }).finally(() => {
      for (const lock of managedLocks.values()) lock.release();
      for (const name of bindings.restoreUnfinished()) logLine(dir, 'up', callerLabel(caller), `${name}: restored its prior pane binding after the failed launch`, now());
    });
    for (const entry of restoreSummaryOf(report.restoreBuckets).refused_seats) {
      if (managedTargets.has(entry.seat)) internal?.onHandoffHold?.(entry.seat, entry.reason);
    }
    const unrecordedNote = formatUnrecordedUntouchedNote(unrecordedUntouched);
    if (adoptedUnrecorded.size > 0) {
      updateState(dir, (s) => {
        const sess = (s.sessions[session] ??= emptySession());
        for (const adopted of adoptedUnrecorded.values()) {
          sess.seats[adopted.seat] = {
            stage: 'ready',
            pane: adopted.pane,
            workspace: adopted.workspace,
            cli: adopted.cli,
            launched: adopted.launched,
            ...(adopted.agentSession ? { agent_session: adopted.agentSession } : {}),
          };
        }
      });
      for (const adopted of adoptedUnrecorded.values()) {
        logLine(dir, 'up', callerLabel(caller), `${adopted.seat}: adopted unrecorded running agent at ${adopted.pane} (pane, process and CLI verified)`, now());
      }
    }
    if (unrecordedNote !== '') logLine(dir, 'up', callerLabel(caller), unrecordedNote, now());
    internal?.onReport?.({
      ...report,
      ...(daemonLine === '' ? {} : { daemonHostNote: daemonLine }),
      ...(unrecordedNote === '' ? {} : { unrecordedNote }),
    });
    // A fresh install minted a binding for every seat this run planned to launch. A seat whose
    // line ran keeps the successor `sessionStarted` wrote back. A seat whose line never ran —
    // refused before it, or its step left out — never loaded the settings file that names the
    // successor, so it keeps the binding it held. The same rule `add` and `reload` apply follows
    // here; a seat the install itself created goes back out with no record.
    //
    // A repair is the exception. Its close took the seat's state entry away, and the old process
    // went with its pane, so no process carries that binding any more: an entry the relaunch wrote
    // must not be given it back when the line never ran.
    for (const name of launchedSeats) {
      if (bindings.unfinished(name)) continue;
      if (startedSeats.has(name)) continue;
      if (droppedSeats.has(name)) restorePresenceBinding(dir, session, name, undefined);
      else restorePresenceBinding(dir, session, name, priorBindings.get(name));
    }
    // The reach projection, after the plan's effects and outside the lobby's identity rechecks
    // (its temporary is a declared lobby file): the owner-approved `reach` grants written where
    // the bridge and the seat-shuttle daemon read them. A skip — no lobby, a lobby not 0700,
    // nothing changed — is a log line, never a refusal: the launch is done.
    const projectionNote = reachProjectionNote(writeReachProjection(team, sources.home));
    if (projectionNote) logLine(dir, 'up', callerLabel(caller), projectionNote, now());
    const afterwards = readState(dir).sessions[session]?.seats ?? {};
    // The registry follows the state this run left: a ready seat is registered, or re-pointed to
    // its pane when it was relaunched; a seat the file stops, or one not ready, is stopped. The
    // run's own dev mode is stated with the write, so a record an un-gated run registered says so
    // — and the owner's run in force, stating it false, takes any earlier mark off; anyone
    // else's write in force leaves the mark for the owner.
    for (const note of registerRun(
      {
        home: sources.home, team, root, by: callerLabel(caller), session, devMode: bootstrap !== null || devModeMark(dev, warning !== ''), owner: caller.kind === 'owner',
        // The delegation this run was admitted by, on the record it writes: the owner as signer,
        // the gate's pane as actor, the one command `up` — never the pane as signer.
        ...(delegated === null ? {} : { delegated: { actor: delegated, command: 'up' as const } }),
      },
      team.seats.filter((seat) => restoreKeepOf(seat.name) === undefined && !bindings.unfinished(seat.name)).map((seat) => {
        const held = afterwards[seat.name];
        const readyPane = held?.stage === 'ready' ? (held.pane ?? null) : null;
        // A launch this run positively started (its line ran, `sessionStarted`) and left short of
        // ready on a pane this run did not close: the registry follows that pane, and never claims
        // ready. A created workspace alone is not this evidence, and a pane the run closed after
        // starting is not either.
        const partial = readyPane === null
          && startedSeats.has(seat.name)
          && held !== undefined
          && held.pane !== undefined
          && closedPanes.get(seat.name) !== held.pane
          ? { pane: held.pane }
          : undefined;
        // A close this run confirmed, with no live successor: the record's route is dead. That is
        // any seat whose pane this run closed and did not replace with a pane a line started on —
        // including a replaced seat whose line never ran. A refused or unproven close never gets
        // here: only a real close calls `drop`.
        const ended = readyPane === null && partial === undefined && closedPanes.has(seat.name);
        return {
          // The registry records the policy this run kept or launched with: the bound record's
          // recipe where the plan resolved one, the declaration otherwise.
          seat: effectiveSeatOf(seat, plannedByName.get(seat.name)),
          pane: readyPane,
          ...(held?.id ? { handle: held.id } : {}),
          // The same measured id the launch wrote into the seat's record: the registry keeps it
          // beside the pane, and a seat with no reading leaves the record's own id in place.
          ...(held?.agent_session ? { agent_session: held.agent_session } : {}),
          ...(partial === undefined ? {} : { partial }),
          ...(ended ? { closed: true as const } : {}),
        };
      }),
      { preserveLifecycle: internal?.restoreMissingOnly === true },
    )) logLine(dir, 'up', callerLabel(caller), note, now());
    // Newly launched sockets use the same proof and guarded write as the entry refresh.
    refreshAddresses();
    const pending = team.seats.filter((seat) => {
      // A human's pane is left as it is: nothing this run could have made ready, nothing pending.
      if (seat.stopped || seat.human || !profileFor(seat.cli)) return false;
      // `--retie` left this seat out on purpose: it is reported, not pending.
      if (seats.some((planned) => planned.name === seat.name && planned.retieSkip !== undefined)) return false;
      return bindings.unfinished(seat.name) || afterwards[seat.name]?.stage !== 'ready';
    });
    // The sweep's outcome summary: ready-confirmed starts and repairs, working skips, and
    // refusals with per-seat reasons, emitted once per pass even on 0/0/0/0.
    const restoreSummary = restoreSummaryOf(report.restoreBuckets);
    // A ready Codex seat whose records name no conversation is bound to the one thread its own
    // managed endpoint holds — the same bind a restart makes, under the same proofs: the endpoint
    // is the seat's own, the registry record is this seat's own, and a read that proves nothing
    // (no thread, several, or an endpoint that does not answer) leaves both records exactly as
    // they were. A seat this run refused is never bound: its identity is in doubt. The summary
    // names each seat left pull-only and the binder's own reason, so a seat this run could not
    // bind is never mistaken for one it healed.
    const refusedSeats = new Set(restoreSummary.refused_seats.map((entry) => entry.seat));
    const pullOnly: { seat: string; why: string }[] = [];
    for (const seat of team.seats) {
      if (restoreKeepOf(seat.name) !== undefined || refusedSeats.has(seat.name)) continue;
      const held = afterwards[seat.name];
      if (held === undefined || held.stage !== 'ready') continue;
      if (nativePushBindingFor(seat.cli) !== 'conversation' || sources.codexThreads === undefined) continue;
      if (inspectRecordedCodexEndpoint(held.codex_endpoint, held.presence_binding).kind !== 'ok') continue;
      const read = recordedSeatSession({
        home: sources.home,
        root,
        herdrSession: session,
        seat: { name: seat.name, cli: seat.cli },
        state: held,
      });
      if (read.kind === 'bound') continue;
      const bound = await bindCodexSeatThread({
        home: sources.home,
        root,
        dir,
        session,
        seat: { name: seat.name, cli: seat.cli },
        state: held,
        read: sources.codexThreads,
      });
      if (bound.kind === 'bound') {
        logLine(dir, 'up', callerLabel(caller), `${seat.name}: its Codex endpoint holds thread ${bound.id}; bound as the seat's session`, now());
      } else {
        pullOnly.push({ seat: seat.name, why: bound.why });
        logLine(dir, 'up', callerLabel(caller), `${seat.name}: no thread was bound from its Codex endpoint (${bound.why})`, now());
      }
    }
    for (const [name, target] of managedTargets) {
      if (!report.dropped.includes(name) && afterwards[name]?.stage === 'ready'
        && afterwards[name]?.agent_session === target.id && afterwards[name]?.pane === target.pane) {
        internal?.onHandoffRestored?.(name);
      }
    }
    for (const note of await armManagedRestore({ ...managedScope, ...(scoped ? { only: scopedSeats } : {}) })) logLine(dir, 'up', callerLabel(caller), note, now());
    const pullOnlyLine = pullOnly
      .map((one) => `pull-only: ${plainText(one.seat)} (${plainText(one.why)})`)
      .join('; ');
    const summaryLine = [plainText(restoreSummary.line), pullOnlyLine, daemonLine, unrecordedNote].filter((part) => part !== '').join('; ');
    const cleanedRestoreSummary: RestoreSweepSummary = {
      ...restoreSummary,
      refused_seats: restoreSummary.refused_seats.map((entry) => ({
        seat: entry.seat,
        reason: plainText(entry.reason),
      })),
      line: summaryLine,
    };
    logLine(dir, 'up', callerLabel(caller), summaryLine, now());
    if (!json) out.stderr(`${summaryLine}\n`);
    // A seat the plan left behind (a repair it would not close, a dialog it timed out at) is a
    // seat left short of ready even when its state still says ready: `held` makes that exit 1.
    // `up` never plans a watch step (`startWatch: false`), so the executor's watchFailed flag
    // stays false for this command and is not an exit.
    const failed = pending.length > 0 || report.serverFailed || report.held;
    if (json) {
      if (failed) {
        // The run's own failure named by its row: the seats short of ready first, then what the
        // plan reported; a held step with nothing pending is the pending row too.
        const id = pending.length > 0
          ? 'up.pending'
          : report.serverFailed ? 'up.server' : 'up.pending';
        const message = pending.length > 0
          ? `${pending.length} seat${pending.length === 1 ? '' : 's'} not ready: ${pending.map((seat) => seat.name).join(', ')} (${summaryLine})`
          : report.serverFailed ? 'the herdr server did not start'
            : restoreSummary.refused > 0 ? summaryLine : `a step was held (${summaryLine})`;
        refuse(io, true, 'up', { id, message, repair: null });
      } else {
        writeJson(io, 'team.up', {
          format: 1,
          dry_run: false,
          ...(noLaunch ? { no_launch: true } : {}),
          status: 'ready',
          action_summary: summaryLine,
          project: team.project,
          session,
          seats: [...new Set(team.seats.map((seat) => seat.name))],
          notes: [...jsonNotes, ...finalRecords],
          restore_summary: cleanedRestoreSummary,
        });
      }
    }
    // exit: up.ready
    // exit: up.pending
    // exit: up.server
    return failed ? 1 : 0;
  } finally {
    if (runLock !== null && 'release' in runLock) runLock.release();
    if (skeletonLock !== null && 'release' in skeletonLock) skeletonLock.release();
  }
}
