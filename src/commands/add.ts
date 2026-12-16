import { hostedCommit } from '../host/request-scope.ts';
import { placedSeatGrantAdmits } from '../permissions/placed-seat-grant-runtime.ts';
import { entityCoordinatorForTeam } from '../entity-coordinator.ts';
import { declaredRoots, entityFolders } from '../entities.ts';
import { spawnSync } from 'node:child_process';
import { syncChildTimeout } from '../child.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import { leadsAuthorityOf } from '../leads-authority.ts';
import { entityLifecyclePolicyOf } from '../policy/lifecycle.ts';
import { teamCyclePhase } from '../policy/cycle.ts';
import { isCycleGatedRole, refuseCycleBuild } from '../policy/cycle-gate.ts';
import { reportAgentPresent, reportRestoreHandoff } from '../herdr.ts';
import { linuxGrokProcesses } from '../launch/linux-grok.ts';
import { liveLaunchProcesses, liveSeatLaunchLine } from '../launch/shell-launch.ts';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { claudeTokenSeats } from '../settings/claude-auth-policy.ts';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { auditClientRefusal, authorizeClientRun, clientFormProblem, clientRosterText, verifyClientForm, type ClientRun } from '../client/client-form.ts';
import { KEY_ISOLATION_LINE } from '../client/records.ts';
import { editedRecordText, withValue } from '../config/team-record.ts';
import { declarationModelId } from '../config/seat-limits.ts';
import { checkStaffingLimits, isTemporaryEndMet, recordLeadChurn, runningSummaryOf } from '../config/staffing-limits.ts';
import { approvedFingerprints, budgetsInForceOf, ceilingsOf, envelopeMatchesStanding, notInForce, recordNamedSeatDigestsOf, recordSeatDigestOf } from '../approve/approval.ts';
import { fingerprints } from '../approve/fingerprint.ts';
import { readArgs } from '../args.ts';
import { callerOf, describeCaller, detachedRefusal, fileOwnerRefusal, isOwner, judgeCallerIn, judgeCallerOf, sessionOwnerRefusal, standingOf, walkCaller, type Caller, type SeatStanding } from '../caller.ts';
import { blocksLaunch, doctorFindings, realSources as doctorSources, type DoctorSources } from '../commands/doctor.ts';
import { seatBudget } from '../budgets/gate.ts';
import { loadReadings, loadSpendReadings } from '../budgets/readings.ts';
import { armManagedRestore } from '../launch/managed-restore.ts';
import { processStartOf } from '../watch/pane.ts';
import type { Launch } from '../commands/up.ts';
import { ADD_DELEGATE_EDIT, delegateGate, logDelegated } from '../delegate.ts';
import { devModeExpiryNote, devModeFileApproval, devModeMark, devModeOwnerLift, logDevMode, logDevModeState, projectIdOfTeam, resolveDevMode } from '../dev_mode.ts';
import type { ActingCommand } from '../delegate-types.ts';
import { entityGrantAdmits, readEntityCreateGrants } from '../grant.ts';
import { pathInsideRoot } from '../charter/body.ts';
import { leadsOwnTeamAdmits, orchestratorSeatStaysOwner } from '../leads-authority.ts';
import { maybeAutoOrder, realAutoOrderSources } from '../launch/auto-order.ts';
import { deliverRules, fileRefusalOf, type Refusal } from '../launch/deliver.ts';
import { removeRulesFile, rulesFileHash, rulesFileHolds, seatDeliveryOf, typeablePath, writeRulesFile } from '../launch/rules-file.ts';
import { inheritedRulesProblem, rulesOf, rulesOriginOf, type RulesOrigin, withRulesProblem } from '../launch/rules.ts';
import { nextFreeSeatNumber, type SeatNumbering } from '../seat-names.ts';
import { seatNumberingInForce } from '../settings/seat-numbering.ts';
import { sidebarPolicy } from '../settings/sidebar-policy.ts';
import { branchPresent, readMerge } from '../end/condition.ts';
import { branchProblem, resultPathProblem } from '../end/until.ts';
import { copySeat, hasSeat, rewriteSeatModel, seatBlocks, seatIsStopped } from '../file/lines.ts';
import { setSeatStopped } from '../file/stopped-mark.ts';
import { findRoot, launchTeamFile, placedProblems } from '../file/load.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { addressedTeam } from '../registry/binding.ts';
import { launchedTeamFile, forgetLaunchedPane, noteLaunchedPane } from '../file/launched-file.ts';
import { derivedTrust, migrationText } from '../file/migrate.ts';
import { isLegacyTrust, isMigratedTrust } from '../file/paths.ts';
import { isLeadSeat, relaunchRepair } from '../file/sections/lead.ts';
import { DAEMON_NAME, displayAgent, LEAD_NAME, workspaceLabel } from '../file/sections/seats.ts';
import type { Problem, Seat, TeamFile } from '../file/types.ts';
import { defaultLabel, validateTeamFile } from '../file/validate.ts';
import { type FsReader, type LobbyRefusal, type LobbySeen } from '../lobby/gate.ts';
import { verifyAddLobby as verifyLobby, recheckAddLobby as recheckLobby, type AddLobbyResult } from '../lobby/add-gate.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import {
  agentList, agentRename, agentStatus, paneCwd, paneForeground, paneProcesses, paneRead, paneRun, paneShellBack, pressEnter, reportDisplayAgent, sendKey, sessionRunning,
  sessionState, SIDEBAR_TTL_CAP_MS, startServer, typeText, workspaceClose, workspaceCreate, workspaceList, workspacePanes,
  type HerdrAgent, type PaneProcesses,
} from '../herdr.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { executePlan, launchKind, type Host } from '../launch/execute.ts';
import { codexEndpointPreflight, launchCodexEndpoint, stopSeatCodexEndpoint } from '../launch/codex-endpoint.ts';
import { currentBriefEpochs, deliverBriefForAttribution, walkBriefDeliveries } from '../launch/general-brief.ts';
import { leadBriefsDirForLaunch, leadBriefsHookFields } from '../file/briefs.ts';
import { installCliHooks, plannedCliHooks, resetCliHookState, restorePresenceBinding } from '../launch/cli-hook.ts';
import { launchedIdentity, replacedSeat, seatProcessVerdict } from '../launch/identity.ts';
import { launchLineFinding } from '../launch/line.ts';
import { launchRefusal, readEntityModelRule } from '../launch/model-guard.ts';
import { lobbyPretrustLine, projectRootPretrust } from '../launch/pretrust.ts';
import { charterTargetOf, ownerSeatRuleAdmits, ownerSeatStep } from '../client/owner-action-step.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { formatPlan, registryLaunches, upPlan, type Step, type UpSeat } from '../launch/plan.ts';
import { isShippedLauncher, launcherFieldsOf, shippedLauncherNames } from '../launchers/shipped.ts';
import { seatDesktopControl } from '../launch/desktop-control.ts';
import { loadTeamLaunchers } from '../launch/resolve-flag.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import { progressWriter, type Progress } from '../launch/progress.ts';
import { acquireRunLock, runLockText } from '../launch/run-lock.ts';
import { logLine } from '../log.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { isTalkyCarrierEnabled } from '../send/talky-route.ts';
import { hasJsonFlag, planStepsOf, refuse, writeJson, type PlanStep } from '../output/index.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { placedEntityMain, realRemoteMainRun, reportRemote, type RemoteMainRun } from '../remote-main/route.ts';
import { parseSpec } from '../send/resolve.ts';
import { gateVerdict } from '../permissions/who.ts';
import { effortRank } from '../profiles/efforts.ts';
import { profileFor, shippedStartupReads } from '../profiles/index.ts';
import { assignmentWordName, cliWordList, explicitSeatModel, launchWithVendorWords, namedResumeTarget, resolveEffortOverride, resolveModelOverride, seatEffortLine, shellQuote, supportsEffortLaunch, withLaunchOverrides, type Profile, type VendorBlock } from '../profiles/profile.ts';
import { presetRecipe, shippedRecipe, type ShippedChoice } from '../swap/preset.ts';
import { presetFolder } from '../swap/folder.ts';
import { findRecipe, listModelRuleBreaches } from '../swap/rule.ts';
import { reachProjectionNote, writeReachProjection } from '../reach/projection.ts';
import { ensureSeatLine, ensureTeam, registerEnd, registerLaunch } from '../registry/sync.ts';
import { beginSession } from '../sessions/registry.ts';
import { refreshAgentAddress, seatSocketDirs } from '../send/address.ts';
import { seatSessionName, senderNameModeFor } from '../send/names.ts';
import { findTeams, teamIdOf } from '../registry/teams.ts';
import { emptySession, mintSeatId, readState, carriedStartFolderProblem, keptStartFolder, recordedStartFolder, retireCarriedStartFolder, updateState, withLock, worktreeOf, type SeatState, type SessionState } from '../state.ts';
import { approvalStanding, recordLedger, storePath, type Ceilings, type Standing } from '../store/store.ts';
import { modelDiffers } from '../status/statusline.ts';
import { launchLimit, readMachine, readingsText, type Machine, type SwapSample } from '../watch/machine.ts';
import { watchLabel } from '../watch/pane.ts';
import { readScreen } from '../watch/screen.ts';
import { placedStartFolders, seatCwdRefusal, seatStart, type SeatStart } from '../worktree/place.ts';
import { planCopyWorktree, prepareCopyWorktree } from '../worktree/copy.ts';
import { registerInbox } from '../mcp/register.ts';
import { channelLaunchFallback, channelLobbyFolder } from '../mcp/launch-config.ts';
import { withoutChannel } from '../mcp/channel.ts';
import { readLaunchedTeam, readTeamText, readTeamTextTarget, teamPlace, writeTeamText } from '../file/team-text.ts';
import { autoNamedText, claimNames, namesAutoOf, nicknameChangeGate, withNamingLock } from '../registry/names.ts';
import { parseYaml, stripComment, toValue, YamlError } from '../yaml.ts';
import { teamConfigRecordPath } from '../registry/team-config-store.ts';
import type { SendHost } from './send.ts';

export type AddSources = {
  /** The credential store an owner-seat answer's signer key is confirmed against. Absent: the system one. */
  ownerSeatStore?: OwnerSeatKeyStore;
  /** Whether a request is presented to the owner seat's Touch ID signer at once. */
  present?: boolean;
  /** Injected for tests: the ssh runner for `team add --machine <node>`. */
  remoteRun?: RemoteMainRun;
  home: string;
  getuid?(): number;
  fs?: FsReader;
  sessionState(session: string): 'absent' | 'running' | 'stopped' | null;
  agents(session: string): HerdrAgent[] | null;
  workspaces(session: string): { id: string }[] | null;
  doctor: DoctorSources;
  machine?: (root: string) => Machine;
  now(): Date;
  launch: Launch;
  // The approval store's one read, overridable so a test can count it or swap the record
  // after the gate. Absent: the real read.
  standing?(root: string): Standing;
  // The budget gate, overridable so a test can count its calls. Absent: the real gate.
  // The standing gate refuses before it is ever consulted.
  seatBudget?: typeof seatBudget;
  // The delegate gate, overridable so a test can hand a delegated run its verdict. Absent: the
  // real gate (`src/delegate.ts`).
  delegateGate?: typeof delegateGate;
  /** The automatic order pass after a ready launch. Absent: the real one. */
  autoOrder?: typeof maybeAutoOrder;
  /** Optional send host override for walking the general seat brief in tests. */
  briefSendHost?: SendHost;
};

const realLaunch: Launch = {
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
  processStartOf,
  reportRestoreHandoff: (session, pane, agent, source, id, receipt) => reportRestoreHandoff(pane, agent, source, id, receipt, aim(session)),
  reportAgent: (session, pane, agent) => reportAgentPresent(pane, agent, aim(session)),
  closeWorkspace: (session, workspace) => workspaceClose(workspace, aim(session)),
  agentPanes(session) {
    const agents = agentList(aim(session));
    return agents === null ? null : agents.map((agent) => agent.pane);
  },
  agents: (session) => agentList(aim(session)),
  workspacePanes: (session, workspace) => workspacePanes(workspace, aim(session)),
  paneCwd: (session, pane) => paneCwd(pane, aim(session)),
  paneText: (session, pane) => paneRead(pane, 200, aim(session)),
  typeText: (session, pane, text) => typeText(pane, text, aim(session)),
  pressEnter: (session, pane) => pressEnter(pane, aim(session)),
  sendKey: (session, pane, key) => sendKey(pane, key, aim(session)),
  agentStatus: (session, pane) => agentStatus(pane, aim(session)),
  foreground: (session, pane) => paneForeground(pane, aim(session)),
  shellBack: (session, pane) => paneShellBack(pane, aim(session)),
  processInfo: liveLaunchProcesses,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  now: () => new Date(),
};

function aim(session: string): string | undefined {
  return session === 'default' ? undefined : session;
}

export const realSources: AddSources = {
  home: homedir(),
  getuid: () => process.getuid?.() ?? 0,
  sessionState,
  agents: (session) => agentList(aim(session)),
  workspaces(session) {
    const listed = workspaceList(aim(session));
    return listed === null ? null : listed.map((workspace) => ({ id: workspace.id }));
  },
  doctor: doctorSources,
  machine: readMachine,
  now: () => new Date(),
  launch: realLaunch,
};

/**
 * Refuses reserved leadership/non-worker `--role` values on `team add`. A valid TeamCLI team has
 * exactly one lead seat (`leads: true` / `coordinator:`, created by `team init`), so adding a
 * second orchestrator/coordinator/lead seat is intentionally refused; the refusal names the
 * team's existing lead seat and the supported `team swap` path to re-staff it.
 */
function reservedAddRoleRefusal(
  rawRole: string,
  cwd: string,
  home: string,
): { message: string; repair: string | null } | null {
  const normalized = rawRole.trim().toLowerCase();
  if (normalized === 'orchestrator' || normalized === 'coordinator' || normalized === 'lead') {
    const existing = (() => {
      try {
        const loaded = readTeamConfig(cwd, { home, checkOnly: true });
        if (loaded.ok && loaded.team.orchestrator !== '') {
          return { lead: loaded.team.orchestrator, project: loaded.team.project };
        }
      } catch {
        // Fall through to generic guidance when cwd has no readable team config.
      }
      return null;
    })();
    if (existing !== null) {
      return {
        message: `invalid --role ${JSON.stringify(rawRole)}: team "${existing.project}" already has lead seat "${existing.lead}" (a team has one lead); re-staff it with \`team swap ${existing.lead} <preset>\` (or \`team swap ${existing.lead}@${existing.project} <preset> --machine <machine>\` remotely)`,
        repair: `team swap ${existing.lead} <preset>`,
      };
    }
    return {
      message: `invalid --role ${JSON.stringify(rawRole)}: a team has one lead (created by \`team init\`); re-staff the existing lead seat with \`team swap <lead> <preset>\``,
      repair: 'team swap <lead> <preset>',
    };
  }
  if (normalized === 'operator' || normalized === 'owner' || normalized === 'human') {
    return {
      message: `invalid --role ${JSON.stringify(rawRole)}: lead staffing cannot add an operator, owner, or human role`,
      repair: null,
    };
  }
  return null;
}

export const USAGE = `Usage: team add <name> [--like <seat> | --preset <preset> | --recipe <recipe>] [--model <model>] [--effort <effort>] [--dry-run] [--session <name>] [--file <path>] [--json]
       team add <name> --cli <cli> --model <model> [--vendor <vendor>] [--version <version>] [--role <role>] [--access <access>] [--dry-run] [--json]
       team add --temporary --like <seat> --until <result:path|merged:branch> [--worktree <task>] [--model <model>] [--effort <effort>] [--dry-run] [--session <name>] [--file <path>] [--json]
       team add <name> [--like <seat>] --client <grant-file> --key <client-key> --team <team> [--dry-run] [--json]
       team add --temporary --like <seat> --until <result:path|merged:branch> --client <grant-file> --key <client-key> --team <team> [--dry-run] [--json]
       team add <name> [--like <seat>] --request [--reason <text>] [--json]
       team add <name> [--like <seat>] --approval <request-id> [--dry-run] [--json]
       team add <name> --machine <node> --team <team> [--like <seat>] [--preset <preset>] [--recipe <recipe>] [--vendor <vendor>] [--model <model>] [--version <version>] [--role <role>] [--access <access>] [--effort <effort>] [--worktree <task>] [--temporary] [--until <condition>] [--dry-run] [--json]

--machine <node>: add a seat to --team on another machine listed in the entity's alarm-sources; <name>@<team> is an alternative address.

The owner-seat form needs no owner terminal: --request records this add (repository, team, HEAD, arguments; fifteen minutes; --reason <text> is the short reason the card shows) and sends it to the owner seat, where the owner answers on the owner page with a passkey or Touch ID; --approval <request-id> then runs the same add, once, as signed. A signed always rule for team-add covering this folder admits the run with no request.

The --client form is for a client with no terminal that the owner signed a manager bundle grant carrying add for one team (team grant --client <id> --entity <entity> --public-key <file> --team <team> --bundle manager --request): it adds a seat to that one team, as signed, and nothing else. It never prompts, is never the owner, and takes no --file, --session, --model or --effort. It never adds a human's pane, and never starts the orchestrator or the operator.

Exits 0 when the seat is ready or the dry-run plan is printed, 1 when add is refused or launch fails, 2 when the invocation or team file can't be read.
`;

/** The gate's refusal as this command prints it: the verdict's own sentence behind the prefix.
 *  Both delegate branches print it — the caller rule's below and the owner-only flags' — so the
 *  exit ids sit at one site. */
function delegateRefused(io: Io, json: boolean, verdict: { id: string; text: string }): number {
  // The gate names the row it refused on (`add.delegate-flag`, `add.delegate-approval`, …): the
  // document carries that id, the plain line the same sentence it always printed.
  refuse(io, json, 'add', { id: verdict.id, message: verdict.text, repair: null });
  // exit: add.delegate-approval
  // exit: add.delegate-evidence
  // exit: add.delegate-placement
  // exit: add.delegate
  // exit: add.delegate-command
  // exit: add.delegate-flag
  return 1;
}

type Running = { name: string; vendor: string; temporary: boolean };
type Until = { kind: 'result'; path: string } | { kind: 'merged'; branch: string };
/** What a builder hands the run: the seat to start and the file its entry is written into.
 *  `copiedFrom` names the source of a declared copy; `temporary` the end a temporary seat runs to. */
type PresetWorktree = { task: string; path: string; relPath: string; branch: string; base: string };
type Built = { name: string; seat: Seat; edited: string; temporary?: SeatState['temporary']; copiedFrom?: string; presetWorktree?: PresetWorktree };
type BuildRefusal = { error: string; id: string; repair?: string; problems?: Problem[] };

/** A registry envelope contains YAML text: its line is a YAML line, not a JSON line. */
function teamYamlProblems(path: string, problems: readonly Problem[], home: string, proposed = false, namedFile = false): string {
  const read = namedFile ? { ok: true as const, target: { kind: 'file' as const, path } } : readTeamTextTarget(path, { home });
  const source = read.ok && read.target.kind === 'registry'
    ? `${teamConfigRecordPath(read.target.home, read.target.id)} (team YAML)` : path;
  return problems.map(problem => `${proposed ? 'proposed edit of ' : ''}${source}${problem.line > 0 ? `:${problem.line}` : ''}: ${plainLine(problem.message)}`).join('; ');
}

export const add: Command = (argv, io) => runAdd(argv, io, realSources);
export default add;

function resolvedPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The flagged file's real path. A file that is not there yet uses its parent's real path plus
 *  its own name. A symlink is followed. Null when the path cannot be resolved. */
function flaggedFileReal(cwd: string, file: string): string | null {
  const aimed = resolve(cwd, file);
  const own = resolvedPath(aimed);
  if (own !== null) return own;
  const parent = resolvedPath(dirname(aimed));
  if (parent === null) return null;
  return join(parent, basename(aimed));
}

/** The placed lead or operator of the team at `cwd`, and whether these flags stay inside it.
 *  The flagged file is not read. Null when this caller is not that lead or operator.
 *  The caller is placed in the team's own session: `walkCaller` answers unplaced for every
 *  real seat, so it cannot be the admission. The standing is the pane that session records. */
function ownTeamFlagBounds(
  io: Io,
  sources: AddSources,
  file: string | undefined,
  session: string | undefined,
): { fileInside: boolean; sessionOwn: boolean } | null {
  const named = readTeamConfig(io.cwd, { home: sources.home });
  if (!named.ok) return null;
  // Another session cannot use this team's lead exception. A file is compared by the same
  // real path as before; proving it outside needs no caller placement or file-content read.
  if (session !== undefined && session !== named.team.session) return null;
  const rootReal = resolvedPath(named.root);
  if (rootReal === null) return null;
  const real = file === undefined ? null : flaggedFileReal(io.cwd, file);
  const fileInside = file === undefined || (real !== null && pathInsideRoot(rootReal, real));
  if (!fileInside) return null;
  const dir = dirname(named.path);
  const caller = callerOf(io, named.team.session);
  if (leadsOwnTeamAdmits({
    caller,
    team: named.team,
    teamFile: named.team,
    at: standingOf(dir, named.team.session, caller),
    home: sources.home,
    root: named.root,
    command: 'add',
    now: sources.now(),
    dir,
  }) === null) return null;
  return { fileInside, sessionOwn: true };
}

export async function runAdd(argv: string[], io: Io, sources: AddSources = realSources): Promise<number> {
  // `--json` is read off the raw argv before the parser: an invocation the parser refuses still
  // owes the `team.error` document rather than the plain usage line.
  const wantsJson = hasJsonFlag(argv);
  // Under `--json` nothing but the one document reaches stdout: the seat's records (the run's
  // closing line last) and every other line the plain output prints are collected here instead.
  const finalRecords: string[] = [];
  const jsonNotes: string[] = [];
  const collectInto = (into: string[]): ((text: string) => void) => (text) => {
    for (const line of text.split('\n')) if (line !== '') into.push(line);
  };
  // Every line this run writes goes through the cleaned writers from here; the raw pair stays
  // reachable for the progress writer alone, which draws its own `\r\x1b[K` on a TTY.
  const out = cleanedIo(wantsJson ? { ...io, stdout: collectInto(finalRecords), stderr: collectInto(jsonNotes) } : io);
  if (argv.includes('--machine') || argv.some((arg) => arg.startsWith('--machine='))) {
    const rargs = readArgs(argv, ['machine', 'team', 'like', 'preset', 'recipe', 'cli', 'vendor', 'version', 'role', 'access', 'until', 'worktree', 'model', 'effort'], ['temporary', 'dry-run', 'json']);
    if (rargs.error || rargs.rest.length !== 1) {
      refuse(out, wantsJson, 'add', { id: 'add.invocation', message: rargs.error ?? 'remote add needs <seat>@<team> --machine <node>', repair: null, usage: USAGE });
      return 2;
    }
    if (rargs.values.cli !== undefined) {
      // This remote refusal returns before the local JSON record collector is flushed.
      refuse(cleanedIo(io), wantsJson, 'add', { id: 'add.invocation', message: '--cli is not supported with --machine; use --like, --preset or --recipe for a remote add', repair: null });
      return 2;
    }
    const spec = rargs.rest[0]!;
    const parsed = spec.includes('@') ? parseSpec(spec) : null;
    if (parsed !== null && ('error' in parsed || parsed.kind !== 'at' || parsed.target === '')) {
      refuse(out, wantsJson, 'add', { id: 'add.invocation', message: `${plainLine(spec)}: address another team's seat as <seat>@<team>`, repair: null, usage: USAGE });
      return 2;
    }
    const seatName = parsed !== null && parsed.kind === 'at' ? parsed.target : spec;
    const teamName = parsed !== null && parsed.kind === 'at' ? parsed.scope : rargs.values.team;
    const machine = rargs.values.machine;
    if (machine === undefined || teamName === undefined || teamName.trim() === '') {
      refuse(out, wantsJson, 'add', { id: 'add.invocation', message: '--machine requires <seat>@<team> (or --team <team>)', repair: null, usage: USAGE });
      return 2;
    }
    const home = sources.home ?? homedir();
    const now = sources.now ? sources.now() : new Date();
    const main = placedEntityMain(home, io);
    if (main === null) {
      refuse(out, wantsJson, 'add', { id: 'add.refused', message: 'only the placed entity main orchestrator can add a seat on another machine', repair: null });
      return 1;
    }
    const resolved = resolveAlarmSources(home, main.entity, now);
    if (!resolved.ok) {
      refuse(out, wantsJson, 'add', { id: 'add.refused', message: resolved.why, repair: null });
      return 1;
    }
    const found = resolved.nodes.find((one) => one.node === machine);
    if (found === undefined) {
      refuse(out, wantsJson, 'add', { id: 'add.refused', message: `machine "${plainLine(machine)}" is not listed in alarm-sources for entity ${main.entity}`, repair: null });
      return 1;
    }
    const remoteArgs = [
      'team-add',
      '--entity', main.entity,
      '--as', `${main.seat}@${main.team}`,
      '--from-machine', main.machine,
      '--team', teamName,
      '--seat', seatName,
      ...(rargs.values.preset === undefined ? [] : ['--preset', rargs.values.preset]),
      ...(rargs.values.recipe === undefined ? [] : ['--recipe', rargs.values.recipe]),
      ...(rargs.values.vendor === undefined ? [] : ['--vendor', rargs.values.vendor]),
      ...(rargs.values.model === undefined ? [] : ['--model', rargs.values.model]),
      ...(rargs.values.version === undefined ? [] : ['--version', rargs.values.version]),
      ...(rargs.values.role === undefined ? [] : ['--role', rargs.values.role]),
      ...(rargs.values.access === undefined ? [] : ['--access', rargs.values.access]),
      ...(rargs.values.effort === undefined ? [] : ['--effort', rargs.values.effort]),
      ...(rargs.values.like === undefined ? [] : ['--like', rargs.values.like]),
      ...(rargs.values.worktree === undefined ? [] : ['--worktree', rargs.values.worktree]),
      ...(rargs.values.until === undefined ? [] : ['--until', rargs.values.until]),
      ...(rargs.flags.has('temporary') ? ['--temporary'] : []),
      ...(rargs.flags.has('dry-run') ? ['--dry-run'] : []),
      ...(wantsJson ? ['--json'] : []),
    ];
    const ran = (sources.remoteRun ?? realRemoteMainRun)(found.target, remoteArgs, '');
    return reportRemote(out, 'add', found.node, ran);
  }
  const args = readArgs(argv, ['like', 'preset', 'recipe', 'cli', 'vendor', 'version', 'role', 'access', 'until', 'worktree', 'model', 'effort', 'session', 'file', 'client', 'key', 'team', 'approval', 'reason'], ['temporary', 'dry-run', 'json', 'request']);
  const json = wantsJson;
  // The one refusal of the client form, at every site.
  const clientRefused = (message: string): number => {
    refuse(io, json, 'add', { id: 'add.client-refused', message, repair: null });
    // exit: add.client-refused
    return 1;
  };
  const clientProblem = args.error === undefined
    ? clientFormProblem(args.values, 'team add <name> --client <grant-file> --key <client-key-file>')
      ?? (args.values.client !== undefined && args.values.team === undefined
        ? '--client needs --team <team>: a roster change names the one team it is for'
        : args.values.client !== undefined && ['file', 'session', 'model', 'effort', 'preset', 'recipe', 'cli', 'vendor', 'version', 'role', 'access'].some((flag) => args.values[flag] !== undefined)
          ? "--client adds a seat to the one team its grant names: --file, --session, --model, --effort, --preset, --recipe and --cli are not for --client"
          : null)
    : null;
  if (args.error || clientProblem !== null) {
    refuse(io, json, 'add', { id: 'add.invocation', message: args.error ?? clientProblem ?? 'the invocation cannot be read', repair: null, usage: USAGE });
    // exit: add.invocation
    return 2;
  }
  const sourceModes = Number(args.values.like !== undefined) + Number(args.values.preset !== undefined) + Number(args.values.recipe !== undefined) + Number(args.values.cli !== undefined);
  if (sourceModes > 1) {
    refuse(io, json, 'add', { id: 'add.invocation', message: 'choose at most one of --like, --preset, --recipe, or --cli', repair: null });
    return 2;
  }
  if (args.values.cli !== undefined && (args.values.model === undefined || args.values.model.trim() === '')) {
    refuse(io, json, 'add', { id: 'add.invocation', message: '--cli requires --model <model>', repair: null });
    return 2;
  }
  if (args.values.recipe !== undefined && ['model', 'version', 'vendor', 'effort'].some((flag) => args.values[flag] !== undefined)) {
    refuse(io, json, 'add', { id: 'add.invocation', message: '--model, --version, --vendor and --effort apply to --preset, not --recipe', repair: null });
    return 2;
  }
  if (args.values.role !== undefined) {
    const roleRefusal = reservedAddRoleRefusal(args.values.role, io.cwd, sources.home ?? homedir());
    if (roleRefusal !== null) {
      refuse(io, json, 'add', { id: 'add.invocation', message: roleRefusal.message, repair: roleRefusal.repair });
      return 2;
    }
  }
  if (args.values.access !== undefined && args.values.access !== 'read' && args.values.access !== 'write') {
    refuse(io, json, 'add', { id: 'add.invocation', message: `--access must be "read" or "write", not ${JSON.stringify(args.values.access)}`, repair: null });
    return 2;
  }
  // The client form: a manager grant the owner signed for ONE team at ONE folder, proven by the client's
  // own key and verified whole before anything else is read — before the terminal check below, which no
  // client has a record for. The verified run is the second door past the caller gates, never the owner's:
  // it is logged as `client:<id>`, takes no owner-only flag, and leaves the approval record as it is. Every
  // other caller goes through the ordinary gates below, unchanged.
  let clientRun: ClientRun | null = null;
  if (args.values.client !== undefined) {
    if (!wantsJson) io.stderr(`${KEY_ISOLATION_LINE}\n`);
    const at = sources.now();
    const verified = verifyClientForm({ home: sources.home, now: at, io }, { op: 'add', values: args.values, cwd: io.cwd });
    if (!verified.ok) {
      if (!args.flags.has('dry-run')) auditClientRefusal('add', verified.named, verified.why, at);
      return clientRefused(plainText(verified.why));
    }
    clientRun = verified.run;
    io = { ...io, cwd: verified.run.root };
    if (!wantsJson) io.stderr(`client grant ${clientRun.grant.grantId}: ${clientRun.grant.clientId} for team ${clientRun.grant.up.project} at ${clientRun.root}, until ${clientRun.grant.expires}\n`);
  }
  const clientText = clientRun === null ? null : `client:${clientRun.grant.clientId}`;
  const temporary = args.flags.has('temporary');
  const declaredCopy = !temporary && args.values.like !== undefined;
  const presetOrRecipeAdd = !temporary && (args.values.preset !== undefined || args.values.recipe !== undefined || args.values.cli !== undefined);
  const dry = args.flags.has('dry-run');
  if (temporary ? args.rest.length > 0 : args.rest.length !== 1) {
    refuse(io, json, 'add', {
      id: temporary ? 'add.temporary-unexpected' : 'add.seat-name',
      message: temporary ? `unexpected "${args.rest[0]}"` : 'a seat name is required',
      repair: null,
      usage: USAGE,
    });
    // exit: add.seat-name
    // exit: add.temporary-unexpected
    return 2;
  }
  if (!temporary && (args.values.until || args.values.worktree)) {
    refuse(io, json, 'add', { id: 'add.temporary-flags', message: '--until and --worktree are for --temporary', repair: null });
    // exit: add.temporary-flags
    return 2;
  }

  // The `--file` check is the walk's, and it runs before that file is read: a non-owner aiming
  // `--file` must not make this command read and validate another project's team file, nor leave
  // its `last_valid` in that project's state. The one place every command whose `--file` is the owner's
  // decides it is `fileOwnerRefusal` (caller.ts).
  //
  // A placed lead or operator of this team is the exception, and only for a path that stays
  // inside this team's own root, or a `--session` that names this team's own session. An outside
  // path, a symlink that leaves the root, or a path that cannot be resolved is still the owner's
  // sentence, and it is decided before the flagged file is read. Any other session is another team.
  //
  // A `delegates` section hands these owner-only flags to the gate as well: a non-owner aiming
  // either is still refused before the flagged file or the flag's session is read — never the
  // walk's sentence but the gate's verdict, which names the flag for the approved delegate and
  // the caller for anyone else. The eligibility that asks is the default live file's alone, so
  // the flagged file is not read at all; with no `delegates` section there, today's refusal
  // stands, byte for byte.
  const ownerFlagRefused = (file: boolean, message: string): number => {
    refuse(io, json, 'add', { id: file ? 'add.file-owner' : 'add.session-owner', message, repair: null });
    // exit: add.file-owner
    // exit: add.session-owner
    return 1;
  };
  const overrideOwnerRefused = (): number => {
    refuse(io, json, 'add', {
      id: 'add.override-owner',
      message: "--model and --effort on a declared seat are the owner's; use --temporary --like <seat> for a temporary seat",
      repair: null,
    });
    // exit: add.override-owner
    return 1;
  };
  const flagWalk = args.values.file !== undefined || args.values.session !== undefined ? walkCaller(io) : undefined;
  // A no-terminal owner keeps the detached sentence, which is asked after the owner-seat door.
  // Every other non-owner is the owner-only sentence, decided before that door places anyone.
  const flagIsDetached = flagWalk !== undefined && detachedRefusal(flagWalk) !== undefined;
  let fileFlag = flagIsDetached ? undefined : fileOwnerRefusal(io, args.values.file);
  let sessionFlag = flagWalk !== undefined && !flagIsDetached && args.values.session !== undefined && !isOwner(flagWalk)
    && !isLite({ home: sources.home, root: io.cwd, env: io.env })
    ? sessionOwnerRefusal(flagWalk) : undefined;
  if (fileFlag !== undefined || sessionFlag !== undefined) {
    const bounds = ownTeamFlagBounds(io, sources, args.values.file, args.values.session);
    if (bounds !== null) {
      const fileOutside = args.values.file !== undefined && !bounds.fileInside;
      if (fileOutside) sessionFlag = undefined;
      else if (args.values.session !== undefined && !bounds.sessionOwn) fileFlag = undefined;
      else {
        fileFlag = undefined;
        sessionFlag = undefined;
      }
    }
  }
  const flagRefusal = fileFlag ?? sessionFlag;
  if (flagRefusal !== undefined) {
    const named = readTeamConfig(io.cwd, { home: sources.home });
    if (named.ok && named.team.delegates) {
      const flagged = (sources.delegateGate ?? delegateGate)({
        command: 'add',
        team: named.team,
        root: named.root,
        dir: dirname(named.path),
        flags: [...args.flags, ...Object.keys(args.values)],
        io,
        home: sources.home,
      });
      if (flagged.kind === 'refused') return delegateRefused(io, json, flagged);
    }
    return ownerFlagRefused(fileFlag !== undefined, flagRefusal);
  }
  // A placed lead may pass --model / --effort on a declared non-reserved seat subject to
  // owner-signed staffing limits checked after the team file is loaded.

  // The owner-seat door (src/client/owner-action-step.ts) runs after the owner-only flags above.
  // `--request` asks the owner seat after every validation gate below has passed, so a command
  // that would fail locally never opens an owner card or prompts Touch ID; `--approval <id>` and
  // a signed charter still admit here. The root it records and admits is the one the record's
  // readers resolve: a checkout's root, or the plain folder itself (the registry record is keyed
  // by that folder). The step's own findRoot alone refused every team whose folder is not a repository.
  const approvalRefused = (): number => {
    // exit: add.approval-refused
    return 1;
  };
  // Resolve the addressed team only after owner-only flag preflight, before any owner-seat door.
  const bindingHome = sources.home ?? homedir();
  const targetBinding = args.values.file !== undefined || clientRun !== null
    ? { kind: 'unbound' as const }
    : addressedTeam(bindingHome, io.cwd, args.rest[0] ?? '', io);
  const launchedForTarget = args.values.file !== undefined || clientRun !== null || targetBinding.kind !== 'unbound'
    ? undefined
    : launchedTeamFile(io, sources.home);
  const launchedRead = launchedForTarget === undefined
    ? undefined
    : readLaunchedTeam(launchedForTarget, { home: sources.home });
  const targetKnown = targetBinding.kind !== 'ambiguous' && targetBinding.kind !== 'unreadable';
  const seatRoot = clientRun !== null
    ? io.cwd
    : targetBinding.kind === 'bound'
      ? targetBinding.team.root
      : args.values.file !== undefined
        ? charterTargetOf(io.cwd, args.values.file)
        : launchedRead?.ok === true
          ? launchedRead.root
          : findRoot(io.cwd) ?? resolve(io.cwd);
  const seatStep = !targetKnown
    ? { kind: 'none' as const }
    : clientRun !== null && (args.flags.has('request') || args.values.approval !== undefined)
    ? (refuse(io, json, 'add', { id: 'add.approval-refused', message: '--client and the owner-seat door are two doors: pass one', repair: null }), { kind: 'refused' as const })
    : args.flags.has('request') && args.values.approval !== undefined
      ? (refuse(io, json, 'add', { id: 'add.approval-refused', message: '--request asks the owner seat and --approval runs an answered request: pass one', repair: null }), { kind: 'refused' as const })
      : ownerSeatStep('add', 'team-add', argv, {
        request: false, approval: args.values.approval, dry, json, reason: args.values.reason,
        ...(declaredCopy && args.values.approval !== undefined ? { ownerAnswerOnly: true as const } : {}),
      }, io, { ...sources, root: seatRoot }, [seatRoot]);
  if (seatStep.kind === 'refused') return approvalRefused();
  // `--request` files a card later. A charter that covers this folder does not run the add in
  // this same invocation when the caller asked for the card.
  const lite = isLite({ home: sources.home, root: seatRoot, env: io.env });
  if (lite) noteLiteOnce({ home: sources.home, root: seatRoot, env: io.env }, io);
  const seatApproved = (seatStep.kind === 'admitted' || lite) && (!args.flags.has('request') || lite);
  const requesting = args.flags.has('request') && !seatApproved;
  // No create-grant admits a run with no terminal: the record matches the caller's own registry
  // record, and a caller outside herdr has none. This sentence is answered before any file is
  // read, as `down` and `init` ask it; the route names who may run it, so the sentence does not
  // send every reader to the owner. An owner-only flag above has already answered for every
  // other non-owner.
  const detached = clientRun !== null || seatApproved || requesting ? undefined : detachedRefusal(walkCaller(io), { who: 'the owner or an approved delegate', where: 'a terminal outside herdr or its own pane' });
  if (detached !== undefined) {
    refuse(io, json, 'add', { id: 'add.detached', message: detached, repair: null });
    // exit: add.detached
    return 1;
  }
  // Admission does not hand a caller without a terminal the owner's file or session flags.
  // Those checks were deferred only to preserve the unapproved caller's detached sentence.
  if (flagIsDetached && flagWalk !== undefined) {
    const detachedFileFlag = fileOwnerRefusal(io, args.values.file);
    const detachedSessionFlag = args.values.session !== undefined ? sessionOwnerRefusal(flagWalk) : undefined;
    const detachedFlagRefusal = detachedFileFlag ?? detachedSessionFlag;
    if (detachedFlagRefusal !== undefined) {
      return ownerFlagRefused(detachedFileFlag !== undefined, detachedFlagRefusal);
    }
  }

  // The same target the owner-seat door was asked for. A `--file` names its file. Otherwise
  // the pane's team is that root and roster. None leaves the launched pointer, then the cwd's
  // longest registered root, and a shared seat name outside every root is refused rather than picked.
  const binding = targetBinding;
  const launched = launchedForTarget;
  const readOptions = {
    home: sources.home,
    // The session this run addresses: the placement check reads that session's recorded lobby.
    ...(args.values.session !== undefined ? { session: args.values.session } : {}),
  };
  // A launched pointer names where this session was launched from, not a copy to read: the team
  // is read where the edits write it, so a seat `team rename` wrote into the registry's record is
  // started under the name the record gives it, never missed over the file the session launched
  // from. A cwd inside a registered root does not consult that pointer.
  const loaded = binding.kind === 'unreadable' || binding.kind === 'ambiguous'
    ? { ok: false as const, errors: [{ line: 0, message: binding.message }] }
    : args.values.file !== undefined
      ? readTeamConfig(io.cwd, { ...readOptions, file: args.values.file })
      : binding.kind === 'bound'
        ? readTeamConfig(binding.team.root, readOptions)
        : launched !== undefined
          ? readLaunchedTeam(launched, readOptions)
          : readTeamConfig(io.cwd, readOptions);
  if (!loaded.ok) {
    if (json) {
      const id = loaded.errors.some((problem) => problem.message.startsWith('not inside a git repository'))
        ? 'add.not-a-repo'
        : loaded.errors.some((problem) => problem.line > 0) ? 'add.file-invalid' : 'add.file';
      refuse(io, json, 'add', {
        id,
        message: 'path' in loaded && loaded.path !== undefined ? teamYamlProblems(loaded.path, loaded.errors, sources.home, false, args.values.file !== undefined) : loaded.errors.map((problem) => `${where(problem)}${problem.message}`).join('; '),
        repair: null,
      });
    } else if ('path' in loaded && loaded.path !== undefined) out.stderr(`team add: ${teamYamlProblems(loaded.path, loaded.errors, sources.home, false, args.values.file !== undefined)}\n`);
    else for (const problem of loaded.errors) out.stderr(`team add: ${where(problem)}${plainText(problem.message)}\n`);
    // exit: add.not-a-repo
    // exit: add.file
    // exit: add.file-invalid
    return 2;
  }
  const { team, root, path } = loaded;
  // A client never starts a lead seat: that is the second half of a swap, which is the owner's.
  if (clientRun !== null && !temporary && isLeadSeat(team, args.rest[0] ?? '')) {
    auditClientRefusal('add', clientRun.grant, `${args.rest[0]} is a lead seat of the team`, sources.now());
    return clientRefused(`${plainText(args.rest[0] ?? '')} is the team's orchestrator or operator: a client grant never starts a lead seat (that is the owner's swap)`);
  }
  // The send grammar's team-lead address is `lead@<team>` (src/send/resolve.ts), so the word may
  // not become a new seat's name. A file written before 0.5.0 may already declare a seat of that
  // name: it keeps loading, `lead@<team>` still addresses the seat holding `leads`, and this
  // command may still start it — the reservation binds only a name that would be new, and a new
  // name it refuses is one the file does not declare (the file's own load refuses a new nickname
  // of the word, src/file/sections/seats.ts).
  if (!temporary && args.rest[0] === LEAD_NAME && !team.seats.some((seat) => seat.name === LEAD_NAME)) {
    out.stderr(`team add: "${LEAD_NAME}" is reserved: lead@<team> addresses the team's lead, so no new seat takes it as a name\n${USAGE}`);
    // exit: add.reserved-name
    return 2;
  }
  // The machine daemon's own reminder sends are named `daemon` in every record and history line
  // they write, with no registry id, so no new seat may take the word: a seat of that name would
  // be indistinguishable from the daemon. A file written before this rule may already declare
  // one; it keeps loading, and re-adding it is a restart, never a new name.
  if (!temporary && args.rest[0] === DAEMON_NAME && !team.seats.some((seat) => seat.name === DAEMON_NAME)) {
    out.stderr(`team add: "${DAEMON_NAME}" is reserved: the machine daemon's reminders send under that name, so no new seat takes it as a name\n${USAGE}`);
    // exit: add.reserved-daemon
    return 2;
  }
  // The create-grant, decided on the loaded root: the team this run would change must be under
  // the granted paths. The early detached sentence above stands alone: no record admits a
  // caller with no terminal.
  const dir = dirname(path);
  // The gate judges the caller placed in the session this command asks about — the proof its pane
  // is that session's. With no `--session` the session judged is the caller's own placement: the
  // file's session first, then a session the state records this caller's pane in (`team up
  // --session <other>`) — never one a non-owner chose. The refusal names the caller's own
  // placement, exactly as main described it.
  const judged = args.values.session !== undefined
    ? { ...judgeCallerOf(io, args.values.session === 'default' ? undefined : args.values.session), session: args.values.session }
    : judgeCallerIn(io, dir, team);
  const { caller, shown } = judged;
  // A client run is never the owner's, whatever terminal it stands in.
  const ownerRun = clientRun === null && caller.kind === 'owner';
  const session = judged.session;
  // Dev mode, from the file this run edits: a `dev-mode` value anywhere in the caller's chain
  // governs, and `TEAMCLI_DEV_MODE` is then ignored; before any such value the variable set to
  // exactly `1` keeps its behaviour. The caller line and the approval are folded below, and the
  // delegate gate's approval fold carries its own line.
  const dev = resolveDevMode('add', io, { home: sources.home, team, root, now: sources.now() });
  if (!dry) logDevModeState(dir, 'add', describeCaller(shown), dev, sources.now());
  let devFolded = false;
  // The approval sentence dev mode stood in for, when the standing check below folded: the
  // doctor's own approval finding repeats it, and that finding does not stop the add any more
  // than the never-approved miss does.
  let devApprovalRefusal: string | null = null;
  // The gate is the map's (`gateVerdict`), read in the verdict shape the branches below already
  // speak: the `add` row is the owner's alone in 0.5.0, so every seat is refused here whatever
  // pane it sits on, and the delegate gate below is the one standing grant that opens a seat's
  // run. The map's own rows are the judge; a caller it refuses is refused before any standing.
  const verdictOf = (who: Caller, at: SeatStanding): ReturnType<typeof gateVerdict> =>
    gateVerdict(who, team, root, sources.home, 'add', at, sources.now);
  const mayChange = requesting ? { kind: 'ok' as const } : verdictOf(caller, standingOf(dir, session, caller));
  // A create-grant the record holds for this loaded root is the run's admission: the ordinary
  // rule's sentence is then not a refusal, and the delegate gate — which the ordinary refusal
  // alone summons — has nothing to replace. Asked only where the ordinary rule has just refused,
  // and only when a record exists, so a caller with none reads no clock for it, exactly as
  // `down` asks it. A lead seat is not granted: the second half of a swap is the owner's, the
  // granted seat's or an approved delegate's, as `remove`'s own gate says, so a run naming a
  // lead seat is not admitted by the record and the ordinary caller refusal below stands.
  const leadSeat = !temporary && isLeadSeat(team, args.rest[0] ?? '');
  // An owner-seat approval for this run, or a signed always rule asked only where the ordinary
  // rule refused, admits it the way a create-grant does.
  const placedGrant = () => !leadSeat && !temporary && args.values.file === undefined && args.values.session === undefined
    && placedSeatGrantAdmits({ home: sources.home, io, entity: team.entity, root, cwd: io.cwd, op: 'add', now: sources.now() });
  const placedGranted = mayChange.kind !== 'ok' && placedGrant();
  const lifecyclePolicy = entityLifecyclePolicyOf(sources.home, root, sources.now(), team);
  const coordinatorLeadAllowed = leadSeat
    && lifecyclePolicy.coordinatorLeadManagement === 'on'
    && (!orchestratorSeatStaysOwner(team, args.rest[0] ?? '') || lifecyclePolicy.leadOrchestratorEdit === 'owner-or-coordinator');
  const coordinatorLeadExisting = coordinatorLeadAllowed && !presetOrRecipeAdd && !declaredCopy
    && team.seats.some((seat) => seat.name === (args.rest[0] ?? ''));
  const coordinatorGranted = mayChange.kind !== 'ok' && !temporary
    && (((!leadSeat || coordinatorLeadAllowed) && (presetOrRecipeAdd || declaredCopy)) || coordinatorLeadExisting)
    && args.values.file === undefined && args.values.session === undefined
    && leadsAuthorityOf(sources.home, root, sources.now(), team) === 'own-team'
    && entityCoordinatorForTeam(io, { home: sources.home, root, entity: team.entity }) !== null;
  const createGranted = placedGranted || coordinatorGranted || clientRun !== null || seatApproved || (mayChange.kind !== 'ok' && !leadSeat && ownerSeatRuleAdmits('team-add', root, dry, io, sources)) || (mayChange.kind !== 'ok'
    && !leadSeat
    && readEntityCreateGrants(sources.home).length > 0
    && entityGrantAdmits(root, io, { home: sources.home, now: sources.now(), cwd: root }));
  // The delegate branch, tried only when the ordinary rule just refused and the file names a
  // delegate at all: with no `delegates` section every refusal below stays exactly today's, and
  // the gate is never asked. A refused verdict takes the ordinary refusal's place; a passed one
  // sends this run on as the approved delegate's — the gate has by then verified the approval,
  // the approved copy, the drift and the placement, that this caller is the entry's pane, that
  // `add` is in its list and that no flag of the owner's was passed. The run the rest of this
  // command performs is then a delegated one: the would-edit refusal below keeps it from
  // writing the file or the approval, and `logDelegated` attributes it at its effects.
  let delegatePane: string | null = null;
  if (mayChange.kind !== 'ok' && team.delegates && !createGranted) {
    const verdict = (sources.delegateGate ?? delegateGate)({
      command: 'add',
      team,
      root,
      dir,
      flags: [...args.flags, ...Object.keys(args.values)],
      io,
      home: sources.home,
      // The second half of a swap: an entry that lists `swap` starts the lead it
      // stopped, as an entry that lists `add` already could.
      ...(!temporary && isLeadSeat(team, args.rest[0] ?? '') ? { swap: true } : {}),
      // Dev mode folds the delegation's approval precondition, and the verdict carries the
      // warning naming the live file; the add then goes on as a delegated one.
      dev,
      file: path,
    });
    if (verdict.kind === 'refused') return delegateRefused(io, json, verdict);
    delegatePane = verdict.pane;
    if (verdict.devApproval !== undefined) {
      devFolded = true;
      if (json) (dry ? finalRecords : jsonNotes).push(verdict.devApproval);
      else if (dry) out.stdout(`! ${verdict.devApproval}\n`);
      else out.stderr(`team add: ${plainText(verdict.devApproval)}\n`);
      if (!dry) logDevMode(dir, 'add', describeCaller(caller), verdict.devApproval, sources.now());
    }
  }
  // The who-may-run-it gate: the map's `add` row, the owner's alone, with the standing grant the
  // delegate gate above may have answered read as its opening. Dev mode's owner admission is the
  // one the sibling record writers use (`config`, `settings`): the target team's own lead or its
  // entity's main orchestrator, each placed by the walk, continues with the warning; a plain
  // seat, a lead of another team and another entity's orchestrator keep this refusal byte for
  // byte. The audit waits for the write below: this gate answers before the change is validated,
  // and a refused, dry or unchanged run writes no record line. Every other refusal stays a
  // refusal: the target placement, the CLI, the records, the approvals and trust.
  const mayRun = mayChange.kind === 'refused' && delegatePane === null && !createGranted
    ? `only the owner or a standing grant (delegate) runs this, from a terminal outside herdr; this call is ${plainLine(describeCaller(shown))}${devModeExpiryNote(dev)}`
    : null;
  let liftAudit: (() => void) | null = null;
  if (mayRun !== null) {
    const asked = args.rest[0] ?? '';
    const declared = team.seats.some((seat) => seat.name === asked);
    // A name the live file does not declare, and not a `--like` copy, is putting a seat back.
    // That is owner-reserved. A declared seat and a `--like` copy stay the development check.
    const gate = !temporary && !declared && args.values.like === undefined ? 'restore-seat' : 'caller';
    const lift = devModeOwnerLift(io, {
      command: 'add',
      gate,
      refusal: mayRun,
      home: sources.home,
      team,
      root,
      dir,
      now: sources.now(),
      audit: 'later',
    });
    if (lift.lifted) {
      devFolded = true;
      if (!dry) liftAudit = lift.audit;
      // The document's note is the sentence itself; only the terminal's line carries the
      // dry run's `! ` and the command's name in front.
      if (json) (dry ? finalRecords : jsonNotes).push(lift.warning!);
      else if (dry) out.stdout(`! ${lift.warning}\n`);
      else out.stderr(`team add: ${plainText(lift.warning!)}\n`);
    } else {
      if (json) {
        refuse(io, true, 'add', {
          id: 'add.caller',
          message: mayRun,
          repair: 'an approved delegate runs `team add …` from its own pane when team config names one; otherwise the owner runs it from this folder, at a terminal outside herdr',
          rule: 'owner-only',
        });
      } else if (dry) {
        out.stdout(`! add would refuse: ${plainText(mayRun)}\n! to unblock: ${plainText(unblockingAddRun(argv))}\n`);
      } else out.stderr(`team add: ${plainText(mayRun)}\n`);
      // exit: add.caller
      return 1;
    }
  }
  // The orchestrator seat stays the owner's only when the default rule is what admitted the run.
  // A passed delegate, a grant, a client run and the owner keep the start they had before this limit.
  const admittedByLeads = seatStep.kind === 'admitted' && seatStep.admission.via === 'leads';
  const ownTeam = delegatePane === null && clientRun === null && !isOwner(caller)
    && !(createGranted && !admittedByLeads)
    && leadsOwnTeamAdmits({
      caller,
      team,
      teamFile: team,
      at: standingOf(dir, session, caller),
      home: sources.home,
      root,
      command: 'add',
      now: sources.now(),
    });
  if (!temporary && orchestratorSeatStaysOwner(team, args.rest[0] ?? '') && ownTeam) {
    refuse(io, json, 'add', {
      id: 'add.coordinator',
      message: `the owner or the entity coordinator changes the orchestrator's seat; this call is ${describeCaller(caller)}`,
      repair: null,
    });
    // exit: add.coordinator
    return 1;
  }
  if (session === 'default') {
    refuse(io, json, 'add', { id: 'add.default-session', message: 'session can\'t be "default", herdr\'s own session', repair: null });
    // exit: add.default-session
    return 1;
  }
  // A missing record is the live file, and so is a verified one: the edit starts from the live
  // text, and a seat is read from the file as it stands. A legacy or refused record is still not
  // in force — unless dev mode is on, where the live file this run edits counts as approved, with
  // the warning saying so and the caller in the audit log, exactly as the caller gate above folds.
  const standing = sources.standing?.(root) ?? approvalStanding(root, sources.home);
  if (standing.kind !== 'verified' && standing.kind !== 'none') {
    const said = notInForce(standing);
    // Decision 4: an invalid/refused signature refuses in both `add` and `swap`, dev mode included.
    // Only a pre-signing legacy (Format 1) record may still fold in dev mode.
    const folded = standing.kind === 'legacy' ? devModeFileApproval(dev, said, path) : null;
    if (folded !== null) {
      devFolded = true;
      devApprovalRefusal = said;
      if (json) (dry ? finalRecords : jsonNotes).push(folded);
      else if (dry) out.stdout(`! ${folded}\n`);
      else out.stderr(`team add: ${plainText(folded)}\n`);
      if (!dry) logDevMode(dir, 'add', describeCaller(caller), folded, sources.now());
    } else {
      refuse(io, json, 'add', {
        // Both kinds that reach here — `legacy` and `refused` — are a record not in force; a file
        // never approved is still run, so this site's document is `add.ceilings`.
        id: 'add.ceilings',
        message: said,
        repair: null,
      });
      // exit: add.never-approved
      // exit: add.ceilings
      return 1;
    }
  }
  const ceilings = ceilingsOf(team);

  // A request records the add and starts nothing, so a session the host cannot read is not a
  // refusal. The approval run reads the session when it adds. Until then the session counts as
  // absent: no live agents, and no launch.
  const read = sources.sessionState(session);
  const live = read === null && requesting ? 'absent' : read;
  if (live === null) {
    refuse(io, json, 'add', { id: 'add.herdr', message: 'herdr doesn\'t answer', repair: null });
    // exit: add.herdr
    return 1;
  }
  if (live === 'stopped') {
    refuse(io, json, 'add', {
      id: 'add.stopped',
      message: `session ${plainLine(session)} is stopped; clear it with \`herdr session delete ${plainLine(session)}\``,
      repair: `herdr session delete ${plainLine(session)}`,
    });
    // exit: add.stopped
    return 1;
  }
  const agents = live === 'running' ? sources.agents(session) : [];
  // Read so a session whose workspace list can't be read is refused. The title is not a key.
  const workspaces = live === 'running' ? sources.workspaces(session) : [];
  if (agents === null || workspaces === null) {
    refuse(io, json, 'add', { id: 'add.agents', message: `session ${plainLine(session)} runs, and its agents can't be read`, repair: null });
    // exit: add.agents
    return 1;
  }

  let recorded = readState(dir).sessions[session] ?? emptySession();
  // Carried start folders that do not read stop the run here, before anything is launched.
  const carriedProblem = carriedStartFolderProblem(recorded, session, dir);
  if (carriedProblem !== null) {
    refuse(io, json, 'add', { id: 'add.carried-start', message: carriedProblem, repair: null });
    return 1; // exit: add.carried-start
  }

  const original = loaded.text ?? readTeamText(path, { home: sources.home ?? homedir() });
  // The place the refusals below name: the file this run read, or the registry's record when that
  // is the team's source — a seat the team does not declare is absent from that, not from a file
  // a registry team need not have.
  const place = teamPlace(path, { home: sources.home ?? homedir() }, 'the file');
  const asked = args.rest[0] ?? '';
  let built: Built | BuildRefusal;
  try {
    built = temporary
    ? temporarySeat(args.values, original, team, recorded, agents, root, team.workspace.base, sources.home, sources.now(), place)
    : args.values.preset !== undefined
      ? presetAddedSeat(asked, args.values, original, team, sources.home, sources.fs, place, root)
      : args.values.recipe !== undefined
        ? recipeAddedSeat(asked, args.values, original, team, sources.home, sources.fs, place, root)
        : args.values.cli !== undefined
          ? cliAddedSeat(asked, args.values, original, team, sources.home, sources.fs, place, root)
          : args.values.like !== undefined
            ? copiedSeat(asked, args.values.like, original, team, sources.home, sources.fs, place, root, args.values.role)
            : declaredSeat(asked, original, team, sources.home, sources.fs, place, root);
  } catch (error) {
    if (!(error instanceof YamlError)) throw error;
    refuse(io, json, 'add', { id: 'add.file-invalid', message: teamYamlProblems(path, [{ line: error.line, message: error.message }], sources.home, true, args.values.file !== undefined), repair: null });
    return 1; // exit: add.file-invalid
  }
  if ('error' in built) {
    // The builder names the row its refusal is (`add.no-seat`, `add.until`, `add.branch-missing`,
    // …); the plain line is the sentence it always printed, and the repair, when the builder has
    // one, is the form that declares the seat the refusal is about.
    refuse(io, json, 'add', { id: built.id, message: built.problems === undefined ? built.error : teamYamlProblems(path, built.problems, sources.home, true, args.values.file !== undefined), repair: built.repair ?? null });
    // exit: add.no-seat
    // exit: add.human
    // exit: add.not-restored
    // exit: add.no-like
    // exit: add.like-exists
    // exit: add.until
    // exit: add.result-absolute
    // exit: add.result-exists
    // exit: add.merged-base
    // exit: add.branch-missing
    // exit: add.worktree-missing
    // exit: add.worktree-failed
    return 1;
  }
  if (built.temporary && isCycleGatedRole(built.seat.role)
    && teamCyclePhase(sources.home, root, sources.now(), team) === 'build') {
    return refuseCycleBuild({
      io,
      json,
      command: 'add',
      id: 'add.cycle-blocked',
      project: team.project,
      target: `--temporary ${built.name} (${built.seat.role})`,
      caller: describeCaller(caller),
      dir,
      now: sources.now(),
    });
  }
  // The pane is the seat only while the process team launched is still in it. A recorded seat
  // whose pane runs no CLI is not "already running": its own pane is launched in again, and
  // nothing is created or closed, exactly as `up` does. A pane holding a process team did not
  // launch is left, and the add is refused. A seat with no record, or a herdr that can't tell,
  // keeps today's reading. The launch itself reads the pane and its workspace again, immediately
  // before it (`execute.ts`), so this reading only decides that the seat needs repair, never
  // that its recorded pane is still its own.
  const held = recorded.seats[built.name];
  const proc = held?.launched && held.pane && sources.launch.processInfo ? sources.launch.processInfo(session, held.pane) : null;
  const verdict = seatProcessVerdict(held?.launched, proc);
  const listed = held?.pane ? agents.find((agent) => agent.name === built.name && agent.pane === held.pane) : undefined;
  const continuity = replacedSeat(verdict, {
    asked: true,
    namedOnPane: Boolean(listed),
    recordedSession: held?.agent_session,
    liveSession: listed?.session,
  });
  // The session matches: write the pids the pane holds now, then the already-running refusal.
  // Refusing first would skip that write.
  if (continuity === 'restored' && held?.agent_session && proc) {
    const next = launchedIdentity(proc);
    if (next && !requesting) {
      const sessionId = held.agent_session;
      updateState(dir, (file) => {
        const seat = file.sessions[session]?.seats[built.name];
        if (!seat) return;
        seat.launched = next;
        seat.agent_session = sessionId;
      });
    }
  }
  // A program the record cannot tie to the launch is not closed and not launched again.
  if (continuity === 'doubt' && held?.workspace && held.pane && held.launched) {
    refuse(io, json, 'add', {
      id: 'add.session-doubt',
      message: `${built.name}: its pane holds a process this record cannot tie to the launch`,
      repair: null,
    });
    // exit: add.session-doubt
    return 1;
  }
  // The shell is in front. The seat is not already running, and its pane is still its own: the
  // launch line runs there again, with nothing created and nothing closed (`up` does the same
  // through the same plan). The run re-reads the pane and its workspace immediately before the
  // launch, and a changed reading leaves the seat out with nothing launched.
  const repair = verdict === 'gone' && held?.workspace && held.pane && held.launched
    ? { pane: held.pane, workspace: held.workspace, launched: held.launched, cli: built.seat.cli, reuse: true as const }
    : undefined;
  const runningNow = !repair ? agents.find((agent) => agent.name === built.name) : undefined;
  if (runningNow) {
    const unknown = screenUnknown(built.seat.cli, sources.launch.paneText(session, runningNow.pane));
    const owner = ownerRun;
    if (json) {
      refuse(io, true, 'add', {
        id: 'add.already-running',
        message: alreadyRunningText(built.name, owner, unknown),
        repair: null,
      });
    } else out.stderr(alreadyRunningLine(built.name, owner, unknown));
    // exit: add.already-running
    return 1;
  }
  // A delegated add is a copy and nothing else: the one seat it may start is one the last
  // approval already holds, its stanza hash for hash as the approved copy wrote it, and the add
  // must write nothing. A missing seat, a stopped seat or a stanza the approval does not hold
  // would extend or edit the file, and that stays the owner's. Refused after the
  // already-running refusal, before the write, the digest and any dry-run plan — so a
  // non-copy delegated add writes neither file nor approval. The rule is not the caller gate
  // dev mode lifts: a delegate's edit is refused in every mode, so a folded caller gate above
  // still ends here.
  if (delegatePane !== null) {
    const isEnvelopeDelegate = standing.kind === 'verified' && standing.record.approval.format === 3
      && envelopeMatchesStanding(standing, team, sources.home)
      && built.name !== team.orchestrator && !built.seat.human;
    const stanza = fingerprints(team).seats[built.name];
    const inCopy = standing.kind === 'verified' ? approvedFingerprints(standing.record, sources.home).seats[built.name] : undefined;
    let admitted = isEnvelopeDelegate || (built.edited === original && inCopy !== undefined && inCopy === stanza);
    // The seat a delegate adds by copy is new to the file, so the record cannot hold it: the
    // source is what is compared, hash for hash with the record's own seat, and the edit is the
    // copy that source makes and nothing else — the command builds it from the live text, never
    // from the delegate's. A source the record does not hold, or holds differently, stays the
    // owner's.
    if (!admitted && built.copiedFrom !== undefined && standing.kind === 'verified') {
      const beside = fingerprints(team).seats[built.copiedFrom];
      const held = approvedFingerprints(standing.record, sources.home).seats[built.copiedFrom];
      admitted = held !== undefined && held === beside && copySeat(original, built.copiedFrom, built.name, built.seat.role) === built.edited;
    }
    if (!admitted) {
      refuse(io, json, 'add', { id: 'add.delegate-edit', message: ADD_DELEGATE_EDIT.text, repair: null });
      // exit: add.delegate-edit
      return 1;
    }
  }
  const profile = profileFor(built.seat.cli);
  if (!profile) {
    refuse(io, json, 'add', {
      id: 'add.no-profile',
      message: `no launch profile for \`${plainLine(built.seat.cli)}\` in this version`,
      repair: null,
    });
    // exit: add.no-profile
    return 1;
  }
  const overrides = !presetOrRecipeAdd && (args.values.model !== undefined || args.values.effort !== undefined);
  const isLiveTeam = (): boolean => {
    if (args.values.file === undefined) return true;
    const active = readTeamConfig(root, { home: sources.home });
    return active.ok && active.path === path && active.source === loaded.source;
  };
  const seatReservedForOwner = built.seat.name === team.orchestrator
    || built.seat.name === team.operator
    || built.seat.human === true
    || built.seat.role === 'orchestrator'
    || built.seat.role === 'coordinator'
    || built.seat.role === 'operator';
  const leadCopy = (declaredCopy || presetOrRecipeAdd) && ownTeam && ownTeam.role === 'lead' && io.general === undefined;
  const leadOverride = !temporary && overrides && !seatReservedForOwner && Boolean(ownTeam && ownTeam.role === 'lead' && io.general === undefined);
  const ownerAnswered = seatStep.kind === 'admitted' && seatStep.admission.via === 'owner-seat';
  if (!temporary && overrides && !ownerRun && !ownerAnswered && !requesting && !leadCopy && !leadOverride && !lite) {
    return overrideOwnerRefused();
  }
  const resolvedModel = !presetOrRecipeAdd && args.values.model !== undefined
    ? declaredCopy
      ? resolveCopyModel(args.values.model, built.seat, profile, team, sources.home)
      : resolveModelOverride(profile, args.values.model, built.seat.version)
    : undefined;
  if (!presetOrRecipeAdd && args.values.model !== undefined && !resolvedModel) {
    refuse(io, json, 'add', {
      id: 'add.model',
      message: `${plainLine(built.name)}: unknown model ${JSON.stringify(args.values.model)} for ${plainLine(built.seat.cli)}`,
      repair: null,
    });
    // exit: add.model
    return 2;
  }
  const resolvedEffort = !presetOrRecipeAdd && args.values.effort !== undefined
    ? resolveEffortOverride(built.seat.cli, built.seat.vendor, args.values.effort)
    : undefined;
  const effortProblem = resolvedEffort === undefined ? null
    : 'error' in resolvedEffort ? resolvedEffort.error
    : declaredCopy && effortRank(resolvedEffort.effort) < 0 ? `unknown effort ${JSON.stringify(resolvedEffort.effort)}`
    : null;
  if (effortProblem !== null) {
    refuse(io, json, 'add', {
      id: 'add.effort',
      message: `${plainLine(built.name)}: ${plainText(effortProblem)}`,
      repair: null,
    });
    // exit: add.effort
    return 2;
  }
  if (resolvedModel || (resolvedEffort && !('error' in resolvedEffort))) {
    const nextModel = resolvedModel?.model ?? built.seat.model;
    const nextVersion = resolvedModel?.version ?? built.seat.version;
    const nextEffort = resolvedEffort && !('error' in resolvedEffort) ? resolvedEffort.effort : built.seat.effort;
    const nextVendor = resolvedModel == null
      ? built.seat.vendor
      : resolvedModel.vendor !== undefined
        ? resolvedModel.vendor
        : profile.vendors.some((v) => v.name === built.seat.vendor)
          ? vendorForProfileModel(built.seat.cli, resolvedModel.model, undefined, profile.vendors)
          : built.seat.vendor;
    const vendorChanged = nextVendor !== built.seat.vendor;
    const vendorBlock = resolvedModel == null ? null : (profile.vendors.find((v) => v.name === nextVendor) ?? null);
    const vendorModel = vendorBlock?.models.find((m) => m.id === resolvedModel?.id);
    const sameModel = resolvedModel && !vendorChanged && !modelDiffers(resolvedModel, built.seat);
    const nextDisplay = resolvedModel && !sameModel
      ? (vendorModel !== undefined ? vendorModel.display : defaultLabel(nextModel, nextVersion))
      : built.seat.display;
    const useVendorEnv = resolvedModel != null && !sameModel && (vendorBlock !== null || vendorChanged);
    const shipped = declaredCopy && !useVendorEnv && isShippedLauncher(built.seat.launcher);
    let nextLaunch = useVendorEnv
      ? vendorEnvLaunch(profile, built.seat.launch, vendorBlock, resolvedModel.id)
      : withLaunchOverrides(profile, built.seat.launch, {
        ...(resolvedModel && (!declaredCopy || (!shipped && !sameModel)) ? { modelId: resolvedModel.id } : {}),
        ...(!declaredCopy && nextEffort && supportsEffortLaunch(built.seat.cli) ? { effort: nextEffort } : {}),
      });
    if (useVendorEnv && !declaredCopy && nextEffort && supportsEffortLaunch(built.seat.cli)) {
      nextLaunch = withLaunchOverrides(profile, nextLaunch, { effort: nextEffort });
    }
    if (declaredCopy && !shipped && !useVendorEnv && resolvedModel && !sameModel && explicitSeatModel(built.seat.cli, nextLaunch)?.id !== resolvedModel.id) {
      refuse(io, json, 'add', { id: 'add.model', message: `${built.name}: its launcher does not prove that the selected model will run`, repair: null });
      return 2; // exit: add.model
    }
    if (declaredCopy && !shipped && nextEffort !== undefined) {
      const read = seatEffortLine(built.seat.cli, nextLaunch, nextEffort, nextModel, nextVersion, nextVendor);
      if (read !== null) nextLaunch = read.line;
      else if (built.seat.cli === 'claude-code' && profile.vendors.some((vendor) => vendor.name === nextVendor)
        && cliWordList(built.seat.cli, nextLaunch) !== null) {
        nextLaunch = withLaunchOverrides(profile, nextLaunch, { effort: nextEffort });
      } else {
        refuse(io, json, 'add', { id: 'add.effort', message: `${built.name}: its launch cannot be proved to pass the requested effort. Use a declared launcher`, repair: null });
        return 2; // exit: add.effort
      }
    }
    built.seat = {
      ...built.seat,
      vendor: nextVendor,
      model: nextModel,
      version: nextVersion,
      display: nextDisplay,
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(useVendorEnv ? { account: undefined, modelFrom: undefined, launcher: undefined } : {}),
      launch: nextLaunch,
    };
    if (declaredCopy) {
      built.edited = rewriteSeatModel(built.edited, built.name, built.seat);
    }
  }

  const copyPolicyProblem = (): string | null => {
    if (!isLiveTeam()) return 'the owner’s limits must be read from this team’s active record';
    const liveState = sources.sessionState(session);
    const liveAgents = liveState === null ? null : liveState === 'running' ? sources.agents(session) : [];
    const liveRunning = liveAgents === null
      ? null
      : runningSummaryOf(liveAgents, team, readState(dir).sessions[session] ?? emptySession(), root);
    return checkStaffingLimits({
      home: sources.home, root, team, seat: built.seat,
      now: sources.now(), projectId: projectIdOfTeam(sources.home, team, root),
      running: liveRunning, isAdd: true, temporary: Boolean(built.temporary),
      churnDir: dir,
    });
  };
  const refuseCopyLimit = (message: string): number => {
    refuse(io, json, 'add', {
      id: 'add.override-owner',
      message: `${built.name}: ${message}. This add needs the owner's signed answer. Run it with --request`,
      repair: null,
    });
    return 1; // exit: add.override-owner
  };
  const checkCopyLimits = (declaredCopy || presetOrRecipeAdd || (leadOverride && !lite) || (temporary && overrides && !lite)) && !ownerRun && !ownerAnswered;
  const copyLimit = checkCopyLimits ? copyPolicyProblem() : null;
  if (copyLimit !== null && !requesting) return refuseCopyLimit(copyLimit);

  const refuseCopyWorktree = (why: string): number => {
    refuse(io, json, 'add', { id: 'add.copy-worktree', message: `${built.name}: ${plainLine(why)}`, repair: null });
    return 1; // exit: add.copy-worktree
  };
  // This Git operation belongs to the direct add. Delegated copies and client grants keep the
  // scope of their existing roster edit, and an alternate file cannot supply worktree policy.
  const template = team.seats.find((seat) => seat.name === built.copiedFrom);
  const copyTreeInput = template !== undefined && delegatePane === null && clientRun === null && isLiveTeam()
    && (ownerRun || ownerAnswered || leadCopy || requesting)
    ? { team, source: template, copy: built.seat, root, dir, home: sources.home, session }
    : undefined;
  const copyTree = copyTreeInput === undefined ? undefined : planCopyWorktree(copyTreeInput);
  if (copyTree !== undefined && 'why' in copyTree) return refuseCopyWorktree(copyTree.why);
  if (copyTree !== undefined) {
    const key = ['seats', built.name, 'cwd'];
    const changed = withValue(toValue(parseYaml(built.edited)), key, copyTree.path);
    if (!changed.ok) return refuseCopyWorktree(changed.why);
    built.edited = editedRecordText(built.edited, key, copyTree.path, changed.root).text;
    built.seat = { ...built.seat, cwd: copyTree.path, cwdDefaulted: undefined, cwdOutside: undefined };
  }

  // A seat with no name takes the first free one of its entity's pool, written into the same edit
  // (src/registry/names.ts:autoNamedText) and held to the same `names.unique` check a manual name
  // is. A delegated add writes nothing, so it hands out none; a name that cannot be handed out
  // never stops the add.
  // The name is said once the record carries it, below.
  let namedLine: string | null = null;
  // Read only for a team whose entity hands out names: no other team pays a parse for it.
  if (delegatePane === null && namesAutoOf(sources.home, team.entity).auto) {
    const named = autoNamedText({ home: sources.home, root, text: built.edited, only: [built.name] });
    const assignment = named.assignments[0];
    if (assignment !== undefined) {
      built.edited = named.text;
      built.seat = { ...built.seat, nickname: assignment.nickname, label: assignment.label, labelWritten: true };
      namedLine = `team add: ${plainLine(assignment.seat)} is named ${plainLine(assignment.nickname)}\n`;
    } else if (named.problem !== null) out.stderr(`team add: no name handed out: ${plainText(named.problem)}\n`);
  }
  const prepared = validateTeamFile(built.edited, { home: sources.home, fs: sources.fs, root });
  if (!prepared.ok) {
    if (json) {
      refuse(io, json, 'add', {
        id: 'add.prepared',
        message: teamYamlProblems(path, prepared.errors, sources.home, true, args.values.file !== undefined),
        repair: null,
      });
    } else for (const problem of prepared.errors) out.stderr(`team add: ${where(problem)}${plainText(problem.message)}\n`);
    // exit: add.prepared
    return 2;
  }
  const placed = placedProblems(prepared.team, root, sources.home, sources.fs, session);
  if (placed.length > 0) {
    if (json) {
      refuse(io, json, 'add', {
        id: 'add.placed',
        message: placed.map((problem) => plainText(problem.message)).join('; '),
        repair: null,
      });
    } else for (const problem of placed) out.stderr(`team add: ${plainText(problem.message)}\n`);
    // exit: add.placed
    return 1;
  }
  // Nothing here is held to the entity's `names.unique` word: an add never sets a new nickname.
  // A plain `team add` writes `label: <name>`, the seat's own name, and a copy drops the source's
  // `nickname:` line so the new seat takes no persona. A team file's own wording is the only
  // nickname an add can bring.
  // The session this run addresses — `--session`, or the caller's own placement — reads its own
  // recorded lobby, which is the file's own unless the run names another.
  const runTeam = { ...prepared.team, session };
  const lobby = lobbyOf(sources.home, root, runTeam);
  let startProblem: string | null = null;
  let verifiedLobby: string | null = null;
  let lobbySeen: LobbySeen | null = null;
  // Paths a shipped CLI reads at start. The lobby is checked only when this seat is about
  // to launch there, after `wouldLaunch` is known, so a dry run refuses in the same words.
  const startupReads = shippedStartupReads();
  const lobbyNotes = new Set<string>();
  const reportLobbyNotes = (gate: AddLobbyResult) => {
    for (const note of gate.notes ?? []) {
      if (lobbyNotes.has(note)) continue;
      lobbyNotes.add(note);
      if (json) jsonNotes.push(`note: ${note}`);
      else out.stderr(`team add: note: ${plainLine(note)}\n`);
    }
  };
  // Missing or project-relative trust is not a refusal: this run trusts the lobby and the project
  // root, both absolute, and says so once (src/file/migrate.ts derivedTrust). The file is not edited for it.
  const derived = derivedTrust(runTeam, root, sources.home);
  if (derived !== null) {
    prepared.team.trust = derived.trust;
    runTeam.trust = derived.trust;
    if (json) jsonNotes.push(`team add: ${derived.warning}`);
    else out.stderr(`team add: ${plainText(derived.warning)}\n`);
  }
  // On a real add, create and record the planned worktree before seatCwdRefusal, seatStart,
  // launchLineFinding, and doctorFindings so both running and not-up sessions see the real folder.
  // A re-run when the folder already exists reuses it.
  let preparedPresetWorktree: PresetWorktree | null = null;
  if (!dry && !requesting && built.presetWorktree !== undefined) {
    const wt = built.presetWorktree;
    if (!existsSync(wt.path)) {
      mkdirSync(dirname(wt.path), { recursive: true });
      // The branch probe and creating worktree share a runner; neither bypasses the effect fence.
      hostedCommit('node:child_process.spawnSync');
      const branchExists = spawnSync('git', ['rev-parse', '--verify', `refs/heads/${wt.branch}`], {
        cwd: root, encoding: 'utf8', timeout: syncChildTimeout(5_000),
      }).status === 0;
      const gitArgs = branchExists
        ? ['worktree', 'add', '-q', wt.path, wt.branch]
        : ['worktree', 'add', '-q', '-b', wt.branch, wt.path, wt.base];
      const ran = spawnSync('git', gitArgs, { cwd: root, encoding: 'utf8', timeout: syncChildTimeout(8_000) });
      if (ran.status !== 0) {
        const msg = (ran.stderr || ran.error?.message || 'git worktree add refused').split('\n')[0]!;
        refuse(io, json, 'add', { id: 'add.copy-worktree', message: `${built.name}: could not create worktree at ${wt.path}: ${msg}`, repair: null });
        return 1;
      }
    }
    updateState(dir, (state) => {
      const sess = state.sessions[session] ??= emptySession();
      sess.worktrees[wt.task] = { path: wt.relPath, branch: wt.branch, seat: built.name, own_commits: false, setup: 'ok' };
    });
    recorded = readState(dir).sessions[session] ?? emptySession();
    preparedPresetWorktree = wt;
  }
  const reportLeftWorktree = (code: number): number => {
    if (code !== 0 && preparedPresetWorktree !== null) {
      const note = `${built.name}: worktree left at ${preparedPresetWorktree.path} (branch ${preparedPresetWorktree.branch}); re-running team add will reuse it`;
      if (json) jsonNotes.push(note);
      else out.stderr(`team add: ${plainText(note)}\n`);
    }
    return code;
  };
  const cwdRefusal = (dry || requesting) && built.presetWorktree !== undefined
    ? null
    : seatCwdRefusal(built.seat, recorded.worktrees, root, { home: sources.home, env: io.env });
  if (cwdRefusal !== null) {
    refuse(io, json, 'add', { id: 'add.cwd', message: cwdRefusal, repair: null });
    // exit: add.cwd
    return reportLeftWorktree(1);
  }
  const recordedTree = worktreeOf(recorded, built.name);
  // Where the seat waits: the lobby the gate verified, or a refusal — before the file is edited.
  const recordOnlyNotUp = live === 'absent' && presetOrRecipeAdd;
  const pendingPresetWorktree = dry && built.presetWorktree !== undefined;
  const start: SeatStart = recordOnlyNotUp || pendingPresetWorktree
    ? { cwd: built.seat.cwd }
    : startProblem
      ? { problem: startProblem }
      : copyTree !== undefined ? { cwd: copyTree.absolute }
        : seatStart(runTeam, built.seat, root, sources.home, verifiedLobby ?? undefined, recordedTree?.path, recorded);
  if ('problem' in start) {
    refuse(io, json, 'add', { id: 'add.start', message: start.problem, repair: null });
    // exit: add.start
    return reportLeftWorktree(1);
  }
  // Whether the seat is launched fresh or adopted into an existing pane is decided first, the
  // way `up` decides it for a resumed seat: a seat whose state names a workspace that holds an
  // unnamed pane does not run its launch line now, so that line is checked where the pane runs
  // — the folder the state's `start_cwd` records — or, with no folder recorded, not at all. Its
  // own launch line is checked before the file is edited and before any workspace is made. A
  // note is told, never refused: once, on the terminal, and on stderr on a real run as `doctor`
  // says it. A `miss` joins the doctor findings below, for a seat this `add` would launch.
  // A seat whose pane holds a process team did not launch is never adopted into that pane:
  // it is closed and launched fresh, so no stray is looked for.
  const stray =
    repair || (held?.launched !== undefined && verdict !== 'same')
      ? undefined
      : unnamedIn(built.name, recorded.seats, agents);
  const resumeCwd = recordedStartFolder(recorded.seats[built.name]);
  // The new ref and workspace.setup can supply relative launch files. Check those in the
  // created worktree before saving the seat. The model and doctor gates still read here.
  const line = recordOnlyNotUp || copyTree !== undefined || pendingPresetWorktree ? null : !stray
    ? launchLineFinding(prepared.team, built.seat, root, {
        onPath: (binary) => sources.doctor.onPath(binary),
        home: sources.doctor.home,
        state: recorded,
      })
    : typeof resumeCwd === 'string' && resumeCwd !== ''
      ? launchLineFinding(
          prepared.team,
          built.seat,
          root,
          { onPath: (binary) => sources.doctor.onPath(binary), home: sources.doctor.home, state: recorded },
          { cwd: resolve(root, resumeCwd), folder: resumeCwd },
        )
      : {
          level: 'note' as const,
          why: 'its launch line was not checked: the seat is resumed and its state records no start folder',
        };
  // One writer per run: the seat's provisional line on a terminal, its one final record either
  // way, and every other line of the run on stderr, after the record it belongs to. It exists
  // from here, before the run, because the launch-line note is one of its detail lines.
  // It is handed the raw pair on purpose: the writer cleans its own fields and draws its own
  // `\r\x1b[K` on a TTY, and the cleaned pair would strip those bytes. Under `--json` the same
  // writer feeds the document instead of the terminal: the final records are kept whole, in
  // order — the last one is the run's `action_summary` — and every other line is a note. The
  // provisional lines are off (nothing is a terminal in that mode).
  const records = progressWriter({
    stdout: (text) => {
      if (!json) {
        io.stdout(text);
        return;
      }
      for (const line of text.split('\n')) if (line !== '') finalRecords.push(line);
    },
    stderr: (text) => {
      if (json) collectInto(jsonNotes)(text);
      else io.stderr(text);
    },
    isTTY: json ? false : (io.stdoutIsTTY ?? false),
  });
  // The note is the writer's detail line on a real run: one line, cleaned like a record's
  // fields, whatever the launch line's word holds. A dry run has no run, and its note goes to
  // stdout with the plan it belongs to.
  if (line?.level === 'note') {
    const note = `  note ${built.name}: ${line.why}`;
    if (dry) out.stdout(`${plainLine(note)}\n`);
    else records.detail(note);
  }
  // The entity model rule's word on the model this line names, read before the file is edited:
  // a seat adopted into a pane team did not launch runs nothing now, so its line is not judged.
  // A refused line is the seat's doctor miss below, the same way an unavailable launch is.
  const policyProblem = stray ? null : launchRefusal(built.seat, readEntityModelRule(sources.home, prepared.team));
  // The plan, the record and the log hold the reason in words (`record`); the full finding — the
  // start folder it names — is the record's stderr detail and the doctor line below, both for a
  // terminal. Without a `record` the words are the whole finding.
  const launchProblem = line?.level === 'miss' ? line.record ?? line.why : policyProblem;
  const launchProblemDetail = line?.level === 'miss' && line.record ? line.why : undefined;
  const doctorTeam = built.temporary
    ? { ...prepared.team, seats: prepared.team.seats.map((item) => item.name === built.temporary?.like ? { ...item, stopped: false } : item) }
    : { ...prepared.team, seats: prepared.team.seats.map((item) => item.name === built.name ? built.seat : item) };
  // `team` is the file on disk, the one every read trusts. `doctorTeam` is the
  // seat about to run, so a stopped seat's CLI is still checked. The digest is
  // recorded with the write, after a refusal has left the file alone. The seat's own launch
  // line is the last finding: a miss refuses this `add` like any other doctor finding. A dry
  // run prints that miss as the plan's `  skip <name>: would refuse: …` and leaves through
  // this same return. A `miss` found at a resumed seat's recorded folder is only said, never
  // refused — that seat runs nothing now, and its miss is left out here exactly as `up` leaves
  // one out of the plan for a resumed seat.
  const targetSeat = built.temporary ? built.temporary.like : built.name;
  for (const finding of [
    ...doctorFindings(doctorTeam, root, dir, session, sources.doctor, prepared.warnings, standing, team, [], [], rulesOriginOf(loaded.source), null, { adding: { seat: built.name, cli: built.seat.cli } }),
    ...(launchProblem && !stray
      ? [{ level: 'miss' as const, text: `${built.name}: ${launchProblemDetail ?? launchProblem}` }]
      : []),
  ]) {
    if (blocksLaunch(finding)) {
      // A request or a not-up record-only preset/recipe add starts nothing now, so launch-only
      // doctor misses do not refuse recording the seat (a model-rule or launchProblem still refuses).
      if (requesting) continue;
      if (recordOnlyNotUp && !(launchProblem && !stray && finding.text === `${built.name}: ${launchProblemDetail ?? launchProblem}`)) continue;
      // A missing approval record is the live file, the same way `up` reads it. The doctor's
      // never-approved miss is that record's absence, and it does not stop this add.
      if (finding.text.includes('team approve') || finding.text.includes('never approved')) continue;
      // The approval miss dev mode's fold answered is that same absence: the live file counts
      // as approved, so the sentence the fold took does not stop the add either.
      if (devApprovalRefusal !== null && finding.text === devApprovalRefusal) continue;
      // A missing client on another seat is a warning, never a refusal of this seat's add.
      if (finding.cliVersionUnavailable !== undefined && !finding.cliVersionUnavailable.seats.includes(targetSeat)) {
        const warning = `warning: ${plainText(finding.text)}`;
        if (json) (dry ? finalRecords : jsonNotes).push(warning);
        else if (dry) out.stdout(`team add: ${warning}\n`);
        else out.stderr(`team add: ${warning}\n`);
        continue;
      }
      // A file a CLI reads at start is said here and refused later, only when this seat is
      // about to start in the lobby. Other misses still stop the run here.
      if (finding.text.includes(' is read at start by ')) {
        // The document's note is the sentence itself; only the terminal's line carries the
        // command's name in front.
        const warning = `warning: ${plainText(finding.text)}`;
        if (json) (dry ? finalRecords : jsonNotes).push(warning);
        else if (dry) out.stdout(`team add: ${warning}\n`);
        else out.stderr(`team add: ${warning}\n`);
        continue;
      }
      const launchText = launchProblem ? `${built.name}: ${launchProblemDetail ?? launchProblem}` : '';
      if (json) {
        // Under `--json` a dry run's refusal is the error envelope too: the plan it would
        // otherwise print is no document, and the row is the same one the real run takes.
        refuse(io, true, 'add', { id: 'add.doctor', message: finding.text, repair: null });
      } else if (dry && launchProblem && !stray && finding.text === launchText) {
        const starting = seatPlan(standing, prepared.team, built.seat, start, root, sources.home, rulesOriginOf(loaded.source));
        const planned = repair ? { ...starting, repair } : starting;
        const preview = upPlan({
          root,
          session,
          sessionRunning: live === 'running',
          ...(dev.on || lite ? { freshUnresumable: true } : {}),
          env: out.env,
          ...(planned.launcher !== undefined ? { launcherDiscovery: loadTeamLaunchers(root) } : {}),
          seats: [{
            ...planned,
            launchProblem,
            ...(launchProblemDetail ? { launchProblemDetail } : {}),
          }],
          watchAlive: true,
          teamFile: launchTeamFile(loaded),
          cliHooks: plannedCliHooks(dir, session, [planned]),
          briefEpochs: currentBriefEpochs(dir, session),
          watchLabel: watchLabel(prepared.team.project),
          home: sources.home,
          ...(ownerAnswered ? { effortCapApproved: true } : {}),
          ...(sources.launch.secretStore === undefined ? {} : { secretStore: sources.launch.secretStore }),
        });
        out.stdout(plainText(formatPlan(preview)));
      } else {
        out.stderr(`team add: ${plainLine(finding.text)}\n`);
      }
      // exit: add.doctor
      return reportLeftWorktree(1);
    }
  }
  const samples: SwapSample[] = [];
  const crossed = () => {
    if (recordOnlyNotUp) return null;
    const machine = sources.machine?.(root);
    return machine ? { machine, problem: launchLimit(machine, team.machine, samples, sources.now().getTime()) } : null;
  };
  const first = crossed();
    if (first?.problem) {
    // The incident log: the printed refusal and the readings it was decided on, one line in the
    // project's own log, through the same sink every command logs through. It changes no
    // decision. Every caller refusal above returns before this gate, so a line is only ever
    // written for a call that was allowed this far; a dry run decides nothing and writes none.
    if (!dry) logLine(dir, 'add', describeCaller(caller), `refused: ${first.problem} — readings: ${readingsText(first.machine)}`, sources.now());
    refuse(io, json, 'add', { id: 'add.machine', message: first.problem, repair: null });
    // exit: add.machine
    return reportLeftWorktree(1);
  }
  const running = runningOf(agents, prepared.team, recorded, root);
  const room = ceilingProblem(ceilings, running, built.seat, Boolean(built.temporary));
  if (room) {
    refuse(io, json, 'add', { id: 'add.ceiling', message: room, repair: null });
    // exit: add.ceiling
    return reportLeftWorktree(1);
  }
  const again = crossed();
  if (again?.problem) {
    if (!dry) logLine(dir, 'add', describeCaller(caller), `refused: ${again.problem} — readings: ${readingsText(again.machine)}`, sources.now());
    refuse(io, json, 'add', { id: 'add.machine-again', message: again.problem, repair: null });
    // exit: add.machine-again
    return reportLeftWorktree(1);
  }
  // The gate reads the approved budgets, never the edited file's: the seat this `add` inserts
  // changes no section of its own, and no unapproved reserve may unblock a launch (#50).
  const budgets = budgetsInForceOf(standing, prepared.team);
  const decision = (sources.seatBudget ?? seatBudget)(budgets, loadReadings(dir), built.seat, sources.now().getTime(), loadSpendReadings(dir));
  const starting = seatPlan(standing, prepared.team, built.seat, start, root, sources.home, rulesOriginOf(loaded.source));
  const planned = repair
    ? { ...starting, repair }
    : stray
      ? { ...starting, stage: 'launched' as const, pane: stray.pane, workspace: stray.workspace, agentLive: true }
      : starting;
  const wouldLaunch = planned.stage === undefined || !planned.pane || (planned.stage === 'launched' && !planned.agentLive);
  const seatForPlan = {
    ...planned,
    ...(built.seat.channelOff === true ? { channelOff: true as const } : {}),
    ...(copyTree !== undefined ? { worktree: copyTree.absolute } : recordedTree === undefined ? {} : { worktree: recordedTree.path }),
    ...(launchProblem && wouldLaunch
      ? { launchProblem, ...(launchProblemDetail ? { launchProblemDetail } : {}) }
      : {}),
    ...(decision.kind === 'refuse' && !wouldLaunch ? { budget: decision } : {}),
  };
  if (decision.kind === 'refuse' && wouldLaunch) {
    if (json) {
      refuse(io, true, 'add', { id: 'add.budget', message: decision.why, repair: null });
    } else if (dry) {
      out.stdout(`${plainLine(built.name)}: would refuse: ${plainText(decision.why)}\ndry run: nothing was run\n`);
    } else {
      out.stderr(`team add: refused: ${plainText(decision.why)}\n`);
    }
    // exit: add.budget
    return reportLeftWorktree(1);
  }
  // Links and ownership are checked on every migrated run. A file a CLI reads at start is
  // refused only when this seat is about to start in the lobby. A lead starts in the project.
  // Adding a new seat by --preset or --recipe while the session is not yet up writes the seat
  // into the team record so the first `team up` launches the whole wanted roster, without
  // spinning up a partial session.
  const migrated = isMigratedTrust(prepared.team.trust);
  const intoLobby = !recordOnlyNotUp && migrated && wouldLaunch && start.lobby === true;
  if (migrated && !recordOnlyNotUp) {
    const gate = verifyLobby(sources.home, {
      create: false, getuid: sources.getuid, fs: sources.fs,
      reads: intoLobby ? startupReads : [], lobby,
      projectRoot: root, lite: isLite({ home: sources.home, root, env: io.env, team: prepared.team }), env: io.env,
      seat: built.name, cli: built.seat.cli,
    });
    if (!gate.ok) return refuseLobby(io, json, built.name, gate.text, dry);
    reportLobbyNotes(gate);
    if ('path' in gate) {
      verifiedLobby = gate.path;
      lobbySeen = { path: gate.path, dev: gate.dev, ino: gate.ino, files: gate.files };
    }
  }
  const trustCwd = verifiedLobby && seatForPlan.lobby ? verifiedLobby : seatForPlan.cwd;
  const trustSeat = { ...seatForPlan, cwd: trustCwd,
    ...(channelLaunchFallback(runTeam, built.seat, root, sources.home) === undefined ? {} : { channelOff: true as const }) };
  // A CLI with no captured trust record is refused before the file is edited. A dry
  // run writes nothing and still shows that line. A CLI with a record is written
  // below, once the lobby exists.
  if (intoLobby && wouldLaunch && !trustSeat.launchProblem) {
    const line = lobbyPretrustLine(trustSeat, sources.home, { write: false, now: sources.now() });
    if (line) return refusePretrust(io, json, built.name, line, dry);
  }
  if (requesting) {
    // The gate the run itself asks dev mode for: putting a seat back stays owner-reserved.
    const devGate = !temporary && !runTeam.seats.some((seat) => seat.name === (args.rest[0] ?? '')) && args.values.like === undefined ? 'restore-seat' : 'caller';
    const askedStep = ownerSeatStep('add', 'team-add', argv, {
      request: true, approval: undefined, dry, json, reason: args.values.reason,
      ...(copyLimit === null ? { devGate } : {}),
      ...(declaredCopy ? { quoteRerun: true as const } : {}),
    }, io, { ...sources, root }, [root]);
    if (askedStep.kind === 'requested') {
      // exit: add.approval-requested
      return 0;
    }
    if (askedStep.kind === 'refused') return approvalRefused();
  }
  if (dry) {
    if (decision.kind === 'unknown') out.stdout(`${plainLine(built.name)}: ${plainText(decision.text)}\n`);
    if (built.presetWorktree !== undefined) {
      const wt = built.presetWorktree;
      if (json) {
        writeJson(io, 'team.add', {
          format: 1,
          dry_run: true,
          status: 'planned',
          action_summary: `${plainLine(built.name)}: would record with worktree ${wt.path} (${wt.branch})`,
          project: prepared.team.project,
          session,
          seat: built.name,
          pane: null,
          worktree: { path: wt.path, branch: wt.branch },
          notes: [...jsonNotes, ...(recordOnlyNotUp ? ['session is not running; run team up to launch'] : [])],
        });
      } else {
        out.stdout(`${plainLine(built.name)}: would record in ${place}\n  worktree: ${wt.path} (branch ${wt.branch})\n${recordOnlyNotUp ? '  session not running; run team up to launch\n' : ''}dry run: nothing was run\n`);
      }
      return 0;
    }
    const preview = upPlan({
      root,
      session,
      sessionRunning: live === 'running',
      ...(dev.on || lite ? { freshUnresumable: true } : {}),
      env: out.env,
      seats: [copyTree !== undefined && !copyTree.reuse ? { ...seatForPlan, worktreeToCreate: true } : seatForPlan],
      startFolders: placedStartFolders(prepared.team.seats, recorded),
      team: prepared.team,
      ...(seatForPlan.launcher !== undefined ? { launcherDiscovery: loadTeamLaunchers(root) } : {}),
      watchAlive: true,
      teamFile: launchTeamFile(loaded),
      cliHooks: plannedCliHooks(dir, session, [seatForPlan]),
      briefEpochs: currentBriefEpochs(dir, session),
      watchLabel: watchLabel(prepared.team.project),
      home: sources.home,
      ...(ownerAnswered ? { effortCapApproved: true } : {}),
      ...(sources.launch.secretStore === undefined ? {} : { secretStore: sources.launch.secretStore }),
    });
    if (copyTree !== undefined) {
      const step: Step = copyTree.reuse
        ? { kind: 'skip', text: `reuse worktree ${copyTree.absolute} on branch ${copyTree.branch}` }
        : { kind: 'run', argv: ['git', '-C', root, 'worktree', 'add', '-q', '-b', copyTree.branch, copyTree.absolute, copyTree.ref] };
      preview.unshift(step);
    }
    if (json) {
      writeJson(io, 'team.add', {
        format: 1,
        dry_run: true,
        status: 'dry-run',
        action_summary: 'dry run: nothing was run',
        project: prepared.team.project,
        session,
        seat: built.name,
        plan: planStepsOf(preview),
        notes: [...jsonNotes, ...finalRecords],
      });
    } else out.stdout(plainText(formatPlan(preview)));
    // exit: add.dry-run
    return 0;
  }
  // The session mutator lock: from here this run has effects — the lobby make below when it
  // is absent, the delegated audit line, the file edit, the launch — and no other session
  // command may interleave its own. Every refusal above is decided first, a dry run returned
  // above, and the lock is released on every exit path (`launch/run-lock.ts`).
  const runLock = acquireRunLock(dir, session);
  if ('held' in runLock) {
    refuse(io, json, 'add', {
      id: 'add.run-lock',
      message: runLockText(runLock.held, session, dir, runLock.startedAt),
      repair: null,
    });
    // exit: add.run-lock
    return 1;
  }
  try {
    if (placedGranted && !placedGrant()) {
      refuse(io, json, 'add', { id: 'add.caller', message: 'the placed-seat grant or its holder changed while planning the launch', repair: null });
      return 1;
    }
    // The client's grant, read once more under its own lock immediately before the first effect (the
    // lobby, the file edit and the launch all come after), and its audit line written while that lock
    // is held. A dry run returned above and decides nothing.
    if (clientRun !== null) {
      const stood = authorizeClientRun(sources.home, clientRun, 'add', sources.now(), `seat ${built.name}`);
      if (stood !== null) {
        auditClientRefusal('add', clientRun.grant, stood, sources.now());
        return clientRefused(plainText(stood));
      }
    }
    if (copyTree !== undefined && copyTreeInput !== undefined) {
      const stillAllowed = (): string | null => {
        if (readTeamText(path, { home: sources.home }) !== original) return 'the team record changed while add was checking';
        return checkCopyLimits ? copyPolicyProblem() : null;
      };
      const problem = prepareCopyWorktree(copyTreeInput, copyTree, stillAllowed);
      if (problem !== null) return refuseCopyWorktree(problem);
      const ready = readState(dir).sessions[session];
      const actual = seatStart(runTeam, built.seat, root, sources.home, undefined, copyTree.absolute, ready);
      if ('problem' in actual) return refuseCopyWorktree(actual.problem);
      if (resolve(root, actual.cwd) !== copyTree.absolute) return refuseCopyWorktree('the launch directory changed after worktree setup');
      const line = launchLineFinding(prepared.team, built.seat, root,
        { onPath: (binary) => sources.doctor.onPath(binary), home: sources.doctor.home, state: ready },
        { cwd: copyTree.absolute, folder: copyTree.path });
      if (line?.level === 'miss') return refuseCopyWorktree(line.why);
      if (line?.level === 'note') records.detail(`  note ${built.name}: ${line.why}`);
    }
    if (intoLobby) {
      const gate = verifyLobby(sources.home, { create: true, getuid: sources.getuid, fs: sources.fs, reads: startupReads, lobby, projectRoot: root, lite: isLite({ home: sources.home, root, env: io.env, team: prepared.team }), env: io.env, seat: built.name, cli: built.seat.cli });
      if (!gate.ok) return refuseLobby(io, json, built.name, gate.text, false);
      reportLobbyNotes(gate);
      if ('path' in gate) {
        verifiedLobby = gate.path;
        lobbySeen = { path: gate.path, dev: gate.dev, ino: gate.ino, files: gate.files };
      }
    }
    // Before the file edit: a record that cannot be written leaves the seat out of the file.
    if (!recordOnlyNotUp) {
      const trustPath = verifiedLobby && seatForPlan.lobby ? verifiedLobby : seatForPlan.cwd;
      const line = lobbyPretrustLine(
        { ...trustSeat, cwd: trustPath },
        sources.home,
        { write: true, now: sources.now() },
      );
      if (line) return refusePretrust(io, json, built.name, line, false);
      // A seat that starts in the project root: its CLI's folder question is pre-accepted too.
      projectRootPretrust(seatForPlan, sources.home ?? homedir(), { now: sources.now(), root });
    }
    if (decision.kind === 'unknown') out.stderr(`${plainLine(built.name)}: ${plainText(decision.text)}\n`);
    // The audit line, exactly at the effects boundary: a delegated run that reaches here is
    // committed to its effects — the write below when the seat needs one, the launch after it.
    // A dry run returned above; every refusal came sooner.
    if (delegatePane !== null) logDelegated(dir, delegatePane, 'add', sources.now());
    if (built.edited !== original) {
      const written = withLock(dir, () => {
        const where = {
          // A seat added from another's lines carries its words filled: they are written back as words.
          home: sources.home ?? homedir(), command: 'add', now: sources.now, keepWords: true,
          audit: {
            caller,
            rule: io.general !== undefined ? `general-grant:${io.general.grantId}`
              : clientRun !== null ? `client-grant:${clientRun.grant.grantId}`
              : seatApproved && seatStep.kind === 'admitted' ? seatStep.admission.via
                : delegatePane !== null ? 'delegate:add'
                  : liftAudit !== null ? 'dev-mode:record'
                    : createGranted ? 'standing-create-grant'
                      : ownerRun ? 'owner-only' : 'owner-or-leads',
            ...(clientRun !== null ? { client: clientRun.grant.clientId } : io.general !== undefined ? { client: io.general.clientId } : {}),
          },
        };
        // A handed-out name is checked again and written in one transaction under the naming
        // lock: another checkout that took it meanwhile refuses this write, and nothing lands.
        return withNamingLock(namedLine === null ? undefined : sources.home ?? homedir(), () => {
          if (readTeamText(path, where) !== original) return { kind: 'changed' as const };
          if (checkCopyLimits) {
            const limit = copyPolicyProblem();
            if (limit !== null) return { kind: 'limit' as const, limit };
          }
          if (copyTree !== undefined && copyTreeInput !== undefined) {
            const state = readState(dir);
            const verified = planCopyWorktree(copyTreeInput, state);
            if (!verified || 'why' in verified || !verified.reuse || verified.key !== copyTree.key
              || state.sessions[session]?.worktrees[copyTree.task]?.setup !== 'ok') {
              return { kind: 'worktree' as const, why: 'the new worktree changed before the seat could be saved' };
            }
          }
          if (namedLine !== null) {
            const gate = nicknameChangeGate({ home: sources.home ?? homedir(), teamId: teamIdOf(root), root, before: team, after: prepared.team });
            if (!gate.ok) return { kind: 'name-taken' as const, message: gate.message };
          }
          const wrote = writeTeamText(path, built.edited, where);
          // The name is claimed before the lock is released (src/registry/names.ts:claimNames).
          if (wrote.ok && namedLine !== null) claimNames({ home: sources.home ?? homedir(), root, before: team, after: prepared.team, now: sources.now() });
          return wrote.ok ? { kind: 'ok' as const } : { kind: 'invalid' as const, errors: wrote.errors };
        });
      });
      if (written.kind === 'name-taken') {
        refuse(io, json, 'add', {
          id: 'add.name-taken',
          message: `the name handed out was taken while add was checking (${written.message}); nothing was written, and a new add picks the next free name`,
          repair: null,
        });
        // exit: add.name-taken
        return 1;
      }
      if (written.kind === 'changed') {
        refuse(io, json, 'add', {
          id: 'add.changed',
          message: `${teamPlace(path, { home: sources.home ?? homedir() }, 'the file')} changed while add was checking; nothing was written`,
          repair: null,
        });
        // exit: add.changed
        return 1;
      }
      if (written.kind === 'limit') return refuseCopyLimit(written.limit);
      if (written.kind === 'worktree') return refuseCopyWorktree(written.why);
      if (written.kind === 'invalid') {
        if (json) {
          refuse(io, json, 'add', {
            id: 'add.locked',
            message: teamYamlProblems(path, written.errors, sources.home, false, args.values.file !== undefined),
            repair: null,
          });
        } else for (const problem of written.errors) out.stderr(`team add: ${where(problem)}${plainText(problem.message)}\n`);
        // exit: add.locked
        return 2;
      }
      if (namedLine !== null) out.stderr(namedLine);
      if (copyTree !== undefined) {
        updateState(dir, (state) => {
          const tree = state.sessions[session]?.worktrees[copyTree.task];
          if (tree?.add_copy?.key !== copyTree.key) return false;
          delete tree.add_copy;
          return true;
        }, { writeWhen: (changed) => changed });
        const note = `${built.name}: worktree ${copyTree.path} on branch ${copyTree.branch}`;
        if (json) jsonNotes.push(note);
        else io.stdout(`team add: ${plainLine(note)}\n`);
      }
      const parsed = validateTeamFile(built.edited, { home: sources.home, fs: sources.fs, root });
      // The approval follows a handed-out name and nothing else (src/approve/approval.ts).
      if (namedLine !== null && parsed.ok && clientRun === null) recordNamedSeatDigestsOf(standing, team, parsed.team, root, [built.name], sources.home);
      // The amendment re-signs from the command's own one snapshot, read at its gate.
      // A client's roster change is the owner's to approve: the approval record is left as it was.
      if (parsed.ok && standing.kind === 'verified' && clientRun === null) recordSeatDigestOf(standing, parsed.team, root, built.name, sources.home);
      // The reach projection, from the file just written: a seat added with a `reach` grant
      // reaches the bridge and the shuttle at this approval, without waiting for an `up`.
      if (parsed.ok) {
        const projectionNote = reachProjectionNote(writeReachProjection(parsed.team, sources.home));
        if (projectionNote) logLine(dir, 'add', describeCaller(caller), projectionNote, sources.now());
      }
    }
    // The lead's dev-mode admission leaves its audit line only now: the record is on disk, or
    // the seat was already in it and this run only launches. Every refusal above — the changed
    // file, the invalid edit, the pretrust question — returned with the folder as it was.
    if (liftAudit !== null) liftAudit();
    if (recordOnlyNotUp) {
      const who = clientText ?? describeCaller(caller);
      logLine(dir, 'add', who, `${built.name}: recorded in ${place} (session not running)`, sources.now());
      if (!ownerRun && !ownerAnswered) recordLeadChurn(dir, 'add', who, built.name, sources.now());
      if (json) {
        writeJson(io, 'team.add', {
          format: 1,
          dry_run: false,
          status: 'recorded',
          action_summary: `${plainLine(built.name)}: recorded (session not running)`,
          project: prepared.team.project,
          session,
          seat: built.name,
          pane: null,
          notes: [...jsonNotes, 'session is not running; run team up to launch'],
        });
      } else {
        out.stdout(`team add: ${plainLine(built.name)} recorded in ${place} (session not running; run team up to launch)\n`);
      }
      return 0;
    }

    const planSeat = verifiedLobby && seatForPlan.lobby ? { ...seatForPlan, cwd: channelLobbyFolder(verifiedLobby, seatForPlan) } : seatForPlan;
    const tree = worktreeOf(readState(dir).sessions[session], planSeat.name);
    if (copyTree !== undefined && (tree?.path !== copyTree.path || tree.branch !== copyTree.branch || tree.setup !== 'ok')) {
      return refuseCopyWorktree('the recorded worktree changed before the launch');
    }
    if (tree !== undefined) planSeat.worktree = tree.path;
    const who = clientText ?? describeCaller(caller);
    if (clientRun !== null && built.edited !== original) {
      const said = clientRosterText('add', built.name, clientRun);
      out.stderr(`team add: ${plainText(said)}\n`);
      logLine(dir, 'add', who, said, sources.now());
    }
    // The general seat brief goes first, before the state hook and the plan's rules line: the
    // claim is written before the hook that resolves it and the signed drop before the launch,
    // human seats included. A delivery that cannot be written is said and logged, and the launch
    // goes on; `team check` names the seat with no record.
    const briefs = deliverBriefForAttribution({
      dir,
      root,
      session,
      home: sources.home,
      now: sources.now?.() ?? new Date(),
      team: prepared.team,
      state: readState(dir).sessions[session] ?? emptySession(),
      attributed: [planSeat.name],
      broadcast: true,
    });
    const briefWalkOpts = {
      dir,
      home: sources.home,
      ...(sources.briefSendHost === undefined ? {} : { sendHost: sources.briefSendHost }),
    };
    // Walk peer seats now (their routes are already live); defer the newly-added seat's walk
    // until after executePlan brings it to ready, so its route is live and no premature
    // "no live route" refusal is logged (at-least-once, single walk, no duplicate).
    const allWalks = briefs.walks ?? [];
    const peerWalks = allWalks.filter((walk) => walk.seat !== planSeat.name);
    const newSeatWalks = allWalks.filter((walk) => walk.seat === planSeat.name);
    if (peerWalks.length > 0) {
      await walkBriefDeliveries({ deliveries: briefs.deliveries, walks: peerWalks }, briefWalkOpts);
    }
    for (const delivery of briefs.deliveries) {
      if (delivery.ok) continue;
      const said = `${delivery.seat}: the general seat brief was not delivered (${delivery.reason})`;
      out.stderr(`team add: ${plainText(said)}\n`);
      logLine(dir, 'add', who, said, sources.now());
    }
    if (briefs.recording !== undefined) {
      const said = `the general seat brief was written and not recorded (${briefs.recording})`;
      out.stderr(`team add: ${plainText(said)}\n`);
      logLine(dir, 'add', who, said, sources.now());
    }
    // The state hook lands before the plan types the launch line. A seat whose settings file did
    // not land is said once, in the log, and launches with the file's own line.
    // The binding the seat holds before this run's install: a minted successor belongs to the
    // launch only if the plan runs the seat's line, and a refusal before that puts this back.
    const priorBinding = readState(dir).sessions[session]?.seats[planSeat.name]?.presence_binding;
    const plannedHooks = plannedCliHooks(dir, session, [planSeat]);
    const addBriefsRes = leadBriefsDirForLaunch(prepared.team, sources.home, root, planSeat.name);
    const hookRefusals: Record<string, string> = {};
    const installed = installCliHooks(dir, session, [{ ...planSeat, fresh: true, ...leadBriefsHookFields(prepared.team, sources.home, root, planSeat.name, addBriefsRes), ...(sources.home !== undefined && claudeTokenSeats({ home: sources.home, root, team: prepared.team, ...(sources.launch.secretStore === undefined ? {} : { store: sources.launch.secretStore }) }).has(planSeat.name) ? { claudeRoute: true as const } : {}), desktopControl: seatDesktopControl({ team: prepared.team, seat: planSeat.name, home: sources.home ?? null, root }), ...(prepared.team.seats.find((item) => item.name === planSeat.name)?.inbound === undefined ? {} : { inbound: prepared.team.seats.find((item) => item.name === planSeat.name)!.inbound! }) }], { project: prepared.team.project, root, home: sources.home, entity: prepared.team.entity }, undefined, undefined, (line: string) => (json ? io.stderr(`${line}\n`) : io.stdout(`${line}\n`)), hookRefusals);
    if (plannedHooks[planSeat.name] !== undefined && installed[planSeat.name] === undefined) {
      const why = hookRefusals[planSeat.name];
      logLine(dir, 'add', who, `${planSeat.name}: no state hook written${why ? ` (${why})` : ''}; its launch line is the file's own`, sources.now());
    }
    const plan = upPlan({ root, session, sessionRunning: live === 'running', ...(dev.on || lite ? { freshUnresumable: true } : {}), ...(ownerAnswered ? { effortCapApproved: true } : {}), env: out.env, seats: [planSeat], ...(planSeat.launcher !== undefined ? { launcherDiscovery: loadTeamLaunchers(root) } : {}), startFolders: placedStartFolders(prepared.team.seats, recorded), watchAlive: true, teamFile: launchTeamFile(loaded), cliHooks: installed, cliHookRefusals: hookRefusals, briefEpochs: currentBriefEpochs(dir, session), watchLabel: watchLabel(prepared.team.project), home: sources.home, team: prepared.team, ...(sources.launch.codexEndpoint === undefined ? {} : { stateDir: dir }), ...(sources.launch.secretStore === undefined ? {} : { secretStore: sources.launch.secretStore }) });
    // A new seat starts from no reading at all: nothing a previous run left says what it is doing.
    resetCliHookState(dir, session, [planSeat.name]);
    const outcome = { swallowed: false, unknown: false, launched: false };
    const host = hostOf({
      dir, session, team: prepared.team, root, home: sources.home, ceilings, running, seat: built.seat, temporary: built.temporary,
      caller: who, owner: ownerRun, devMode: devModeMark(dev, devFolded), now: sources.now, launch: sources.launch, readMachine: sources.machine, samples, limits: team.machine, io: out, standing,
      ...(delegatePane === null ? {} : { delegated: { actor: delegatePane, command: 'add' as const } }),
      verifiedLobby, startCwd: planSeat.cwd, inLobby: planSeat.lobby === true, records, teamFile: path, outcome,
      doctor: sources.doctor,
      // The lobby is read again directly before the workspace this run makes in it, with nothing
      // in between (`execute.ts`). Null when it is still the folder the gate read and every file
      // it allowed still the file it read. The declared files travel with it, so the recheck
      // walks the same closed tree the gate did.
      confirmLobby() {
        return lobbySeen ? recheckLobby(sources.home, lobbySeen, { getuid: sources.getuid, fs: sources.fs, reads: startupReads, lobby, projectRoot: root, lite: isLite({ home: sources.home, root, env: io.env, team: prepared.team }), env: io.env, seat: built.name, cli: built.seat.cli }) : null;
      },
    });
    // Channel preparation checks the admitted root's registry and lobby before any workspace
    // is made. A file-backed first add has not reached registerLaunch yet: record its team
    // through the existing registry path now, preserving lifecycle until a start is confirmed.
    if (plan.some((step) => step.do?.do === 'create' && step.do.seat !== undefined && step.do.channel !== undefined)) {
      const note = ensureTeam({ home: sources.home, team: prepared.team, root, by: who, session });
      if (note !== null) logLine(dir, 'add', who, note, sources.now());
    }
    // The roster line this launch needs before its CLI starts when it starts from the registry's
    // record: the inbox registration and the server it starts resolve the seat by it, before the
    // run's own registerLaunch writes one. A launch that names a team file reads the seat from
    // that file, and the completed launch's own record writes the line.
    for (const name of registryLaunches(plan)) {
      const declared = prepared.team.seats.find((candidate) => candidate.name === name);
      if (declared === undefined) continue;
      const lined = ensureSeatLine({ home: sources.home, team: prepared.team, root, by: who, session }, declared);
      if ('note' in lined) logLine(dir, 'add', who, lined.note, sources.now());
    }
    const addTalkyOn = isTalkyCarrierEnabled({ home: sources.home, root, team: prepared.team, env: out.env });
    const report = await executePlan(plan, session, host, {
      exitStateDir: dir,
      stopOnModelMismatch: true,
      ...(addTalkyOn ? { talkyCarrier: { root, team: prepared.team.project, lite, env: out.env } } : {}),
    });
    // A binding is minted for a launch this run is about to type. A refusal that leaves the
    // seat before its line runs never gave the new settings file to a process, so the seat
    // keeps the incarnation it had: the rotation is undone, and a seat the install itself
    // created goes with it. The run's own records of the seat stand otherwise.
    if (!outcome.launched) restorePresenceBinding(dir, session, planSeat.name, priorBinding);
    const afterwards = readState(dir).sessions[session]?.seats[built.name];
    const launched = !report.held && !report.dropped.includes(built.name) && afterwards?.stage === 'ready';
    const pendingNewSeatWalks = newSeatWalks.filter((walk) => briefs.deliveries.some((d) => d.ok && d.seat === walk.seat));
    if (launched && pendingNewSeatWalks.length > 0) {
      const newSeatReport = { deliveries: briefs.deliveries, walks: pendingNewSeatWalks };
      await walkBriefDeliveries(newSeatReport, briefWalkOpts);
      for (const delivery of newSeatReport.deliveries) {
        if (delivery.seat !== planSeat.name || delivery.ok) continue;
        const said = `${delivery.seat}: the general seat brief was not delivered (${delivery.reason})`;
        out.stderr(`team add: ${plainText(said)}\n`);
        logLine(dir, 'add', who, said, sources.now());
      }
    }
    // A lead stopped for a swap runs again: the swap's record goes, and the log says who closed it.
    // A launch that did not reach ready keeps it, so `doctor` still names the gap as a swap.
    const swapped = launched ? readState(dir).sessions[session]?.swapping?.[built.name] : undefined;
    if (swapped) {
      updateState(dir, (file) => {
        const current = file.sessions[session];
        if (current?.swapping) {
          delete current.swapping[built.name];
          if (Object.keys(current.swapping).length === 0) delete current.swapping;
        }
      });
      logLine(dir, 'add', who, `${built.name} runs its new agent (swap started by ${swapped.by} at ${swapped.at})`, sources.now());
    }
    if (launched && !built.temporary) {
      for (const note of await armManagedRestore({
        root, dir, session, team: prepared.team, only: new Set([built.name]),
        sources: { home: sources.home, launch: sources.launch },
      })) logLine(dir, 'add', who, note, sources.now());
    }
    if (launched && built.temporary) {
      recordLedger(storePath(team.project, root, sources.home), [built.seat]);
    }
    if (launched && !ownerRun && !ownerAnswered) {
      recordLeadChurn(dir, 'add', who, built.name, sources.now());
    }
    // The new seat sits at the sidebar's end: the automatic order pass runs detached when
    // the tail is idle, or the answer carries its one hint line. Off under the sidebar
    // policy's manage word. The launch is already earned; this never bends its answer.
    const orderNote = launched && !report.serverFailed && !outcome.swallowed
      ? (sources.autoOrder ?? maybeAutoOrder)(
        {
          root, dir, team: prepared.team, session,
          ...(args.values.file !== undefined ? { file: args.values.file } : {}),
          manage: sidebarPolicy({ home: sources.home, root, team: prepared.team, now: sources.now() }).manage,
        },
        { ...realAutoOrderSources, workspaces: sources.workspaces, agents: sources.agents },
      )
      : null;
    if (orderNote !== null) {
      if (json) jsonNotes.push(`team add: ${orderNote}`);
      else out.stdout(`team add: ${plainText(orderNote)}\n`);
    }
    if (json) {
      if (outcome.swallowed) {
        // The writer swallowed the seat's one record: its pane is the seat's again, and the
        // run's own sentence — not a record — is this document's error.
        refuse(io, true, 'add', {
          id: 'add.already-running',
          message: alreadyRunningText(built.name, ownerRun, outcome.unknown),
          repair: null,
        });
      } else if (launched && !report.serverFailed) {
        writeJson(io, 'team.add', {
          format: 1,
          dry_run: false,
          status: 'ready',
          // The last record is the run's closing line (`<seat>: ready`); with no record at all
          // the seat's own outcome is said.
          action_summary: finalRecords.at(-1) ?? `${plainLine(built.name)}: ready`,
          project: prepared.team.project,
          session,
          seat: built.name,
          pane: afterwards?.pane ?? null,
          notes: [...jsonNotes, ...finalRecords.slice(0, -1)],
        });
      } else if (report.serverFailed) {
        refuse(io, true, 'add', {
          id: 'add.server',
          message: "the session's server did not start",
          repair: null,
        });
      } else {
        refuse(io, true, 'add', {
          id: 'add.not-ready',
          message: report.failureReasons?.[built.name] ?? 'the launch finished without a ready seat',
          repair: null,
        });
      }
    }
    // exit: add.ready
    // exit: add.not-ready
    // exit: add.server
    return reportLeftWorktree(launched && !report.serverFailed ? 0 : 1);
  } finally {
    runLock.release();
  }
}

/** The repair for a seat the team does not declare: declare it by copying one the team does
 *  hold. Which seat to copy is the owner's to choose, so that word stays a placeholder. */
function declaringForm(name: string): string {
  return `team add ${name === '' ? '<name>' : name} --like <seat>`;
}

function declaredSeat(
  name: string, current: string, team: TeamFile, home: string, fs: FsReader | undefined, place: string, root?: string,
): Built | BuildRefusal {
  const seat = team.seats.find((item) => item.name === name);
  if (!seat) return { id: 'add.no-seat', error: `${place} has no seat ${JSON.stringify(name)}`, repair: declaringForm(name) };
  // A human's pane is never launched into or typed into. `add` names one seat, so it refuses
  // with the reason rather than walk a plan that would skip the only seat it was asked to add.
  if (seat.human) return { id: 'add.human', error: `${name} is a human's pane: nothing is typed into it or launched over it; left as it is` };
  let edited = current;
  if (seat.stopped || seatIsStopped(edited, name)) {
    const cleared = setSeatStopped(edited, name, false);
    if (!cleared.ok) return { id: 'add.not-restored', error: `couldn't clear the stopped mark on ${name} in ${place}: ${cleared.why}` };
    edited = cleared.text;
  }
  const again = validateTeamFile(edited, { home, fs, root });
  const restored = again.ok ? again.team.seats.find((item) => item.name === name) : undefined;
  if (!restored) return { id: 'add.not-restored', error: `couldn't put ${name} back into ${place}` };
  return { name, seat: { ...restored, stopped: false }, edited, temporary: undefined };
}

function resolveCopyModel(raw: string, seat: Seat, profile: Profile, team: TeamFile, home: string):
  ReturnType<typeof resolveModelOverride> {
  const modelId = declarationModelId(seat, team, home);
  // Provider display names can put the version before the variant. A match for the template's
  // current model keeps its provider and its existing alias.
  if (modelId !== undefined && (raw === modelId || !modelDiffers({ model: raw, version: seat.version }, seat))) {
    const vendor = profile.vendors.some((entry) => entry.name === seat.vendor) ? seat.vendor : undefined;
    return { id: modelId, model: seat.model, version: seat.version, ...(vendor === undefined ? {} : { vendor }) };
  }
  if (profile.vendors.some((vendor) => vendor.name === seat.vendor)) {
    const sameVendor = resolveModelOverride(profile, raw, seat.version, seat.vendor);
    if (sameVendor !== null) return sameVendor;
  }
  return resolveModelOverride(profile, raw, seat.version);
}

function defaultProfileLaunch(profile: Profile): string {
  const quoteArg = (arg: string) => (/^[A-Za-z0-9._/@:+=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
  return [profile.binary, ...profile.unattended].map(quoteArg).join(' ');
}

function vendorEnvLaunch(profile: Profile, baseLaunch: string, vendorBlock: VendorBlock | null, modelId: string): string {
  const words = vendorBlock === null
    ? []
    : vendorBlock.env.map((word) => word.replaceAll('{credential}', vendorBlock.credential).replaceAll('{model}', modelId));
  const replaced = new Set<string>();
  for (const other of profile.vendors) {
    for (const word of other.env) {
      const name = assignmentWordName(word.replaceAll('{credential}', other.credential).replaceAll('{model}', modelId));
      if (name !== null) replaced.add(name);
    }
  }
  const move = {
    words,
    replaced: [...replaced],
    option: profile.modelFlag('', '').option,
    modelId,
  };
  const direct = launchWithVendorWords(profile, baseLaunch, move);
  if (direct.ok) return direct.launch;
  const fallback = launchWithVendorWords(profile, defaultProfileLaunch(profile), move);
  return fallback.ok ? fallback.launch : defaultProfileLaunch(profile);
}

/** A launch recipe conveys no owner-reserved seat privileges, including for temporary copies. */
function ordinaryCopyTemplate(source: Seat): Seat {
  const { reach: _reach, human: _human, cwdOutside: _outside, cwd_outside: _writtenOutside,
    delegates: _delegates, ...recipe } = source as Seat & { cwd_outside?: unknown; delegates?: unknown };
  return recipe;
}

function copyTemplate(team: TeamFile, source: Seat): Seat | BuildRefusal {
  // Only the seat the team resolves as its lead supplies a leadership template.
  if (source.human) return { id: 'add.human', error: `${source.name} is a human's pane: nothing is typed into it or launched over it; left as it is` };
  if (source.name !== team.orchestrator) return ordinaryCopyTemplate(source);

  const builders = team.seats.filter((seat) => seat.role === 'builder' && !seat.human
    && !seat.assistant && !seat.parked && !isLeadSeat(team, seat.name));
  const matching = builders.filter((seat) => seat.cli === source.cli && seat.vendor === source.vendor
    && !modelDiffers(seat, source));
  const builder = matching[0];
  // Compare the actual launch as well as its fields. A raw line can carry an account,
  // permission or identity choice that has no separate field.
  const recipe = (seat: Seat): string => JSON.stringify([
    seat.launch, seat.launcher, seat.account, seat.permissionMode, seat.gitIdentity,
    seat.access, seat.modelFrom, seat.effort, seat.mode,
  ]);
  if (builder !== undefined) {
    const first = recipe(builder);
    if (matching.every((seat) => recipe(seat) === first)) return ordinaryCopyTemplate(builder);
  }

  const reason = builder === undefined ? 'has no matching builder launch' : 'matches different builder launches';
  const suggestion = builder ?? builders[0];
  const next = suggestion === undefined ? 'declare a builder seat and use --like <builder-seat>' : `use --like ${suggestion.name}`;
  return { id: 'add.no-like', error: `${source.name}: this leadership template ${reason}. ${next}` };
}

/**
 * The new declared seat `team add <name> --like <seat>` writes: the file gains one entry, named
 * `name`, with its own start folder and label and without a lead marker. The
 * copy starts now and has no nickname. A source that is a human's pane is refused:
 * nothing is launched over it.
 */
/** Re-bases an absolute cwd to a project-relative path from `root`, never returning `/` or `~`. */
function toRelativeCwd(raw: string, root: string): string {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '.' || trimmed.startsWith('~')) return '.';
  if (isAbsolute(trimmed)) {
    const rel = relative(resolve(root), trimmed);
    return rel === '' ? '.' : rel;
  }
  return trimmed;
}

/**
 * Re-bases a donor seat's cwd onto the target team as a project-relative path, or drops it
 * (`undefined`) when it points into the donor's checkout or outside the target team's checkout.
 */
function rebaseCopiedCwd(donorCwd: string | undefined, donorRoot: string, targetRoot: string): string | undefined {
  if (donorCwd === undefined) return undefined;
  const trimmed = donorCwd.trim();
  if (trimmed === '' || trimmed === '.' || trimmed.startsWith('~')) return undefined;
  const resolvedDonorRoot = resolve(donorRoot);
  const resolvedTargetRoot = resolve(targetRoot);
  const resolvedCwd = isAbsolute(trimmed) ? resolve(trimmed) : resolve(resolvedDonorRoot, trimmed);
  const relFromDonor = relative(resolvedDonorRoot, resolvedCwd);
  if (relFromDonor === '' || (!relFromDonor.startsWith(`..${sep}`) && relFromDonor !== '..' && !isAbsolute(relFromDonor))) {
    return undefined;
  }
  const relFromTarget = relative(resolvedTargetRoot, resolvedCwd);
  if (relFromTarget === '') return '.';
  if (!relFromTarget.startsWith(`..${sep}`) && relFromTarget !== '..' && !isAbsolute(relFromTarget)) {
    return relFromTarget;
  }
  return undefined;
}

function resolveCrossTeamLike(
  like: string,
  team: TeamFile,
  home: string,
): { template: Seat; donorTeam: TeamFile; donorRoot: string } | BuildRefusal {
  const at = like.indexOf('@');
  if (at <= 0 || at === like.length - 1 || like.indexOf('@', at + 1) !== -1) {
    return { id: 'add.no-like', error: `--like must be <seat> or <seat>@<team>, not ${JSON.stringify(like)}` };
  }
  const seatName = like.slice(0, at);
  const donorName = like.slice(at + 1);
  if (team.entity === null || team.entity === '') {
    return { id: 'add.no-like', error: `cannot copy from ${JSON.stringify(like)}: this team has no entity` };
  }
  const allMatches = (() => { try { return findTeams(home, donorName); } catch { return []; } })();
  const mine = allMatches.filter((record) => record.entity === team.entity);
  if (mine.length === 0) {
    if (allMatches.length > 0) {
      return { id: 'add.no-like', error: `team ${JSON.stringify(donorName)} belongs to another entity, not ${team.entity}` };
    }
    return { id: 'add.no-like', error: `no team ${JSON.stringify(donorName)} of entity ${team.entity} is registered on this machine` };
  }
  if (mine.length > 1) {
    return { id: 'add.no-like', error: `${JSON.stringify(donorName)} names more than one team of entity ${team.entity} here` };
  }
  const donorRecord = mine[0]!;
  let donorLoaded: ReturnType<typeof readTeamConfig>;
  try {
    donorLoaded = readTeamConfig(donorRecord.root, { home });
  } catch {
    return { id: 'add.no-like', error: `team ${JSON.stringify(donorName)} could not be read` };
  }
  if (!donorLoaded.ok || donorLoaded.team.entity !== team.entity) {
    return { id: 'add.no-like', error: `team ${JSON.stringify(donorName)} could not be read for entity ${team.entity}` };
  }
  if (team.visibility === 'public' && donorLoaded.team.visibility === 'private') {
    return { id: 'add.no-like', error: `cannot copy from private team ${JSON.stringify(donorName)} into public team ${team.project}` };
  }
  const source = donorLoaded.team.seats.find((item) => item.name === seatName);
  if (!source) {
    return { id: 'add.no-like', error: `team ${JSON.stringify(donorName)} has no seat ${JSON.stringify(seatName)}` };
  }
  if (source.human) {
    return { id: 'add.human', error: `${like} is a human's pane: nothing is typed into it or launched over it; left as it is` };
  }
  const template = copyTemplate(donorLoaded.team, source);
  if ('error' in template) return template;
  if (namedResumeTarget(template.cli, template.launch) !== null) {
    return { id: 'add.no-like', error: `${like}: the source launch pins a conversation; use a fresh launch line` };
  }
  return { template, donorTeam: donorLoaded.team, donorRoot: donorLoaded.root };
}

function copiedSeat(
  name: string, like: string, current: string, team: TeamFile, home: string, fs: FsReader | undefined, place: string, root?: string, explicitRole?: string,
): Built | BuildRefusal {
  if (team.seats.some((item) => item.name === name)) {
    return { id: 'add.like-exists', error: `${place} already declares ${JSON.stringify(name)}; --like adds a copy under a new name` };
  }
  if (like.includes('@')) {
    const resolved = resolveCrossTeamLike(like, team, home);
    if ('error' in resolved) return resolved;
    const { template, donorRoot } = resolved;
    const role = explicitRole !== undefined && explicitRole.trim() !== ''
      ? explicitRole.trim()
      : template.role && template.role !== 'orchestrator' && template.role !== 'coordinator' && template.role !== 'operator'
        ? template.role
        : defaultRoleForName(name);
    const launch = template.cli === 'claude-code' ? withoutChannel(template.launch) : template.launch;
    const targetRoot = resolve(root ?? '.');
    const rebasedCwd = rebaseCopiedCwd(template.cwd, donorRoot, targetRoot);
    const dummySeat = {
      name,
      role,
      cli: template.cli,
      vendor: template.vendor,
      model: template.model,
      version: template.version,
      display: template.display,
      cwd: rebasedCwd ?? '.',
      launch,
    } as Seat;
    const folder = rebasedCwd !== undefined && template.cli !== 'grok' && template.cli !== 'cursor'
      ? { cwd: rebasedCwd }
      : planPresetSeatFolder(team, name, role, template.cli, targetRoot, home, dummySeat);
    if ('why' in folder) return { id: 'add.no-like', error: folder.why };
    const safeCwd = toRelativeCwd(folder.cwd, targetRoot);
    const edited = appendSeatStanza(current, {
      name,
      role,
      cli: template.cli,
      vendor: template.vendor,
      model: template.model,
      version: template.version,
      display: template.display,
      launch,
      cwd: safeCwd,
      ...(template.launcher ? { launcher: template.launcher } : {}),
      ...(template.effort ? { effort: template.effort } : {}),
      ...(template.access ? { access: template.access } : {}),
      ...(template.account ? { account: template.account } : {}),
      ...(template.modelFrom ? { modelFrom: template.modelFrom } : {}),
    });
    const again = validateTeamFile(edited, { home, fs, root });
    const copied = again.ok ? again.team.seats.find((item) => item.name === name) : undefined;
    return {
      name,
      seat: copied ? { ...copied, nickname: undefined, stopped: false }
        : { ...dummySeat, nickname: undefined, cwd: safeCwd, cwdDefaulted: undefined, cwdOutside: undefined, stopped: false },
      edited,
      copiedFrom: like,
      temporary: undefined,
      ...(folder.worktree ? { presetWorktree: folder.worktree } : {}),
    };
  }
  const source = team.seats.find((item) => item.name === like);
  if (!source) return { id: 'add.no-like', error: `${place} has no seat ${JSON.stringify(like)}`, repair: declaringForm(name) };
  if (source.human) return { id: 'add.human', error: `${like} is a human's pane: nothing is typed into it or launched over it; left as it is` };
  const template = copyTemplate(team, source);
  if ('error' in template) return template;
  const role = defaultRoleForName(name, explicitRole);
  const edited = copySeat(current, template.name, name, role);
  if (edited === current || !hasSeat(edited, name)) {
    return { id: 'add.not-restored', error: `couldn't copy ${template.name} into ${place} as ${name}` };
  }
  // If the edited file refuses the copy, the validation before the write reports its reasons.
  const again = validateTeamFile(edited, { home, fs, root });
  const copied = again.ok ? again.team.seats.find((item) => item.name === name) : undefined;
  return {
    name,
    seat: copied ? { ...copied, role, nickname: undefined, stopped: false }
      : { ...template, role, name, label: name, nickname: undefined, cwd: '.', cwdDefaulted: undefined, cwdOutside: undefined, stopped: false },
    edited,
    copiedFrom: template.name,
    temporary: undefined,
  };
}

function defaultRoleForName(name: string, explicit?: string): string {
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim();
  const lower = name.toLowerCase();
  if (lower.startsWith('reviewer')) return 'reviewer';
  if (lower.startsWith('tester')) return 'tester';
  if (lower.startsWith('architect')) return 'architect';
  if (lower.startsWith('researcher')) return 'researcher';
  if (lower.startsWith('implementer')) return 'implementer';
  if (lower.startsWith('writer')) return 'writer';
  return 'builder';
}

function yamlScalar(value: string): string {
  return /^[A-Za-z0-9._/@:+-]+$/.test(value) && !/^(true|false|null|yes|no|on|off|\d+(\.\d+)?)$/i.test(value)
    ? value
    : JSON.stringify(value);
}

function appendSeatStanza(
  current: string,
  fields: {
    name: string;
    role: string;
    cli: string;
    vendor: string;
    model: string;
    version: string;
    display: string;
    launch: string;
    launcher?: string;
    effort?: string;
    access?: 'read' | 'write';
    account?: string;
    modelFrom?: 'launcher';
    cwd?: string;
  },
): string {
  const lines = [
    `  - name: ${yamlScalar(fields.name)}`,
    `    role: ${yamlScalar(fields.role)}`,
    `    cli: ${yamlScalar(fields.cli)}`,
    `    vendor: ${yamlScalar(fields.vendor)}`,
    ...(fields.launcher ? [`    launcher: ${yamlScalar(fields.launcher)}`] : []),
    `    model: ${yamlScalar(fields.model)}`,
    `    version: ${JSON.stringify(fields.version)}`,
    `    display: ${yamlScalar(fields.display)}`,
    ...(fields.effort ? [`    effort: ${yamlScalar(fields.effort)}`] : []),
    ...(fields.access ? [`    access: ${fields.access}`] : []),
    ...(fields.account ? [`    account: ${yamlScalar(fields.account)}`] : []),
    ...(fields.modelFrom ? [`    model_from: ${fields.modelFrom}`] : []),
    `    cwd: ${yamlScalar(fields.cwd ?? '.')}`,
    `    launch: ${yamlScalar(fields.launch)}`,
  ];
  const source = current.split('\n');
  const last = seatBlocks(current).at(-1);
  if (last !== undefined) {
    // Seats need not be the last root field. Keep later owner sections and their comments
    // in place, and use the existing list's dash column (including indentless lists).
    let at = last.end;
    while (at > last.start && (source[at - 1]!.trim() === '' || /^\s*#/.test(source[at - 1]!))) at--;
    const pad = /^ */.exec(source[last.start]!)![0].length;
    const inserted = lines.map(line => ' '.repeat(pad) + line.slice(2));
    source.splice(at, 0, ...inserted);
    return source.join('\n');
  }
  // A root flow sequence has no block stanzas; append one flow map inside its brackets.
  const tree = parseYaml(current);
  const seats = tree.kind === 'map' ? tree.entries.find(entry => entry.key === 'seats') : undefined;
  if (seats?.value.kind === 'seq') {
    const row = seats.line - 1;
    const close = stripComment(source[row]!, seats.line).lastIndexOf(']');
    if (/^seats:\s*\[/.test(source[row]!) && close >= 0) {
      const { modelFrom, ...entry } = fields;
      const item = JSON.stringify({ ...entry, cwd: fields.cwd ?? '.', ...(modelFrom ? { model_from: modelFrom } : {}) });
      source[row] = source[row]!.slice(0, close) + `${seats.value.items.length > 0 ? ', ' : ''}${item}` + source[row]!.slice(close);
      return source.join('\n');
    }
  }
  // Never invent an EOF insertion beneath an unrelated field.
  throw new YamlError(seats?.line ?? tree.line, 'cannot insert a seat into this seats layout');
}

function planPresetSeatFolder(
  team: TeamFile, name: string, role: string, cli: string, root: string, home: string, dummySeat: Seat,
): { cwd: string; worktree?: PresetWorktree } | { why: string } {
  const resolvedRoot = resolve(root);
  if (role !== 'orchestrator' && name !== team.orchestrator) {
    const folders = entityFolders(home, team.entity);
    let wtBase: string | null = folders.ok ? folders.worktrees : null;
    if (wtBase === null && team.entity !== null) {
      const roots = declaredRoots(home).get(team.entity) ?? [];
      const homeResolved = resolve(home);
      let best: string | null = null;
      for (const raw of roots) {
        if (!raw.startsWith('/') && !raw.startsWith('~/')) continue;
        const expanded = resolve(raw.replace(/^~(?=$|\/)/, homeResolved));
        if (resolvedRoot === expanded || resolvedRoot.startsWith(`${expanded}/`)) {
          if (best === null || expanded.length > best.length) best = expanded;
        } else if (best === null) {
          best = expanded;
        }
      }
      if (best !== null) wtBase = join(best, 'worktrees');
    }
    if (wtBase !== null) {
      const wtPath = resolve(wtBase, team.project, name);
      const relCwd = relative(resolvedRoot, wtPath) || '.';
      return {
        cwd: relCwd,
        worktree: { task: `seat-${name}`, path: wtPath, relPath: relCwd, branch: `seat/${team.project}/${name}`, base: team.workspace.base ?? 'HEAD' },
      };
    }
    if ((cli === 'grok' || cli === 'cursor') && !team.workspace.path) {
      return {
        why: team.entity !== null
          ? `entity "${team.entity}" has no worktrees folder configured; set it with \`team config set ${team.entity}.worktrees <folder>\``
          : 'this team has no worktrees folder configured; set workspace.path or an entity worktrees folder',
      };
    }
  }
  const folder = presetFolder({ team, seat: dummySeat, cli, root: resolvedRoot, dir: join(resolvedRoot, '.agents'), home });
  if ('why' in folder) return folder;
  return { cwd: toRelativeCwd(folder.cwd, resolvedRoot) };
}

function vendorForProfileModel(cli: string, model: string, resolvedVendor: string | undefined, profileVendors: readonly { name: string }[]): string {
  if (resolvedVendor) return resolvedVendor;
  const lower = model.toLowerCase();
  if (lower.startsWith('gpt')) return 'openai';
  if (lower.startsWith('grok')) return 'xai';
  if (lower.startsWith('gemini')) return 'google';
  if (lower.startsWith('claude')) return 'anthropic';
  if (lower.startsWith('mistral') || lower.startsWith('devstral')) return 'mistral';
  if (lower.startsWith('muse')) return 'meta';
  return profileVendors[0]?.name ?? cli;
}

export function profileFallbackRecipe(
  cli: string,
  rawModel: string,
  profileOverride?: ReturnType<typeof profileFor>,
): { cli: string; vendor: string; model: string; version: string; display: string; launch: string; launcher?: string } | { why: string } {
  const profile = profileOverride === undefined ? profileFor(cli) : profileOverride;
  if (profile === null) return { why: `no CLI profile named ${JSON.stringify(cli)}` };
  const resolved = resolveModelOverride(profile, rawModel);
  if (resolved === null) {
    const flags = profile.modelFlags ?? [];
    const accepted = flags.length > 0 ? `; accepted ids: ${flags.join(', ')}` : '';
    return { why: `${cli}: unknown model ${JSON.stringify(rawModel)}${accepted}` };
  }
  const vendor = vendorForProfileModel(cli, resolved.model, resolved.vendor, profile.vendors);
  if (cli === 'claude-code' && vendor !== 'anthropic') {
    const hasProviderRoute = profile.vendors.some((entry) => entry.name === vendor);
    if (!hasProviderRoute) {
      return {
        why: `${cli} model "${resolved.model} ${resolved.version}" (${vendor}) has no shipped provider launcher; use --like <seat>@<team> to copy an existing seat on that provider`,
      };
    }
    return {
      cli,
      vendor,
      model: resolved.model,
      version: resolved.version,
      display: profile.vendors.find(entry => entry.name === vendor)?.models.find(entry => entry.id === resolved.id)?.display
        ?? `${resolved.model} ${resolved.version}`,
      launch: 'claude',
      launcher: 'claude-code',
    };
  }
  const flagged = profile.modelFlag(resolved.model, resolved.version);
  const modelId = flagged.id || resolved.id;
  const quoteArg = (arg: string) => (/^[A-Za-z0-9._/@:+=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
  const argv = [profile.binary, ...profile.unattended, ...(flagged.option && modelId ? [flagged.option, modelId] : [])];
  return {
    cli,
    vendor,
    model: resolved.model,
    version: resolved.version,
    display: `${resolved.model} ${resolved.version}`,
    launch: argv.map(quoteArg).join(' '),
  };
}

/** Resolve an implicit remote model declaration through the same shipped recipes as --preset.
 * Ambiguous or unknown selections require an explicit source; never guess a CLI or launch line. */
export function modelDeclarationPreset(choice: ShippedChoice): { preset: string } | { why: string } {
  const matches: string[] = [];
  if (!choice.vendor?.trim() || !choice.model?.trim()) return { why: 'a new model declaration needs --vendor and --model, or an explicit --preset, --recipe or --like' };
  const vendor = choice.vendor.trim().toLowerCase();
  const seat = { cli: '', vendor: '', model: '', version: '', launch: '' } as Seat;
  for (const preset of shippedLauncherNames()) {
    const recipe = shippedRecipe(preset, { ...choice, vendor }, seat);
    if ('why' in recipe || recipe.vendor !== vendor) continue;
    const profile = profileFor(recipe.cli);
    if (profile === null) continue;
    const resolved = resolveModelOverride(profile, `${recipe.model} ${recipe.version}`, recipe.version, vendor)
      ?? resolveModelOverride(profile, choice.model, choice.version, vendor);
    if (resolved === null || vendorForProfileModel(recipe.cli, resolved.model, resolved.vendor, profile.vendors) !== vendor
      || resolved.model !== recipe.model || resolved.version !== recipe.version) continue;
    matches.push(preset);
  }
  return matches.length === 1 ? { preset: matches[0]! }
    : { why: matches.length === 0
      ? 'no shipped recipe matches this vendor, model and version; name --preset, --recipe or --like explicitly'
      : 'more than one shipped recipe matches this model; name --preset, --recipe or --like explicitly' };
}

function presetAddedSeat(
  name: string,
  values: Record<string, string>,
  current: string,
  team: TeamFile,
  home: string,
  fs: FsReader | undefined,
  place: string,
  root: string,
): Built | BuildRefusal {
  if (team.seats.some((item) => item.name === name)) {
    return { id: 'add.like-exists', error: `${place} already declares ${JSON.stringify(name)}; --preset adds a seat under a new name` };
  }
  const preset = values.preset!;
  const role = defaultRoleForName(name, values.role);
  const access = values.access as 'read' | 'write' | undefined;
  const choice: ShippedChoice = {
    ...(values.model === undefined ? {} : { model: values.model }),
    ...(values.version === undefined ? {} : { version: values.version }),
    ...(values.vendor === undefined ? {} : { vendor: values.vendor }),
    ...(values.effort === undefined ? {} : { effort: values.effort }),
  };
  if (isShippedLauncher(preset) && preset === 'claude-code' && choice.model !== undefined && choice.version === undefined) {
    const claudeProfile = profileFor('claude-code');
    const resolved = claudeProfile ? resolveModelOverride(claudeProfile, choice.model, undefined, choice.vendor) : null;
    if (resolved !== null) {
      choice.model = resolved.model;
      choice.version = resolved.version;
      if (choice.vendor === undefined && resolved.vendor !== undefined) choice.vendor = resolved.vendor;
    }
  }
  if (!isShippedLauncher(preset) && Object.keys(choice).length > 0) {
    return { id: 'add.invocation', error: '--model, --version, --vendor and --effort apply to a shipped launcher (grok-build, claude-code, codex, antigravity, vibe, muse)' };
  }
  const dummySeat = { name, role, cli: '', vendor: '', model: '', version: '', display: '', cwd: '.', launch: '' } as Seat;
  const recipe = isShippedLauncher(preset)
    ? shippedRecipe(preset, choice, dummySeat)
    : presetRecipe(preset, team, root, '.');
  if ('why' in recipe) return { id: 'add.preset', error: recipe.why };
  if (profileFor(recipe.cli) === null || namedResumeTarget(recipe.cli, recipe.launch) !== null) {
    return { id: 'add.preset', error: 'the preset must name a supported CLI and a fresh launch line' };
  }
  const folder = planPresetSeatFolder(team, name, role, recipe.cli, root, home, dummySeat);
  if ('why' in folder) return { id: 'add.preset', error: folder.why };
  const edited = appendSeatStanza(current, {
    name,
    role,
    cli: recipe.cli,
    vendor: recipe.vendor,
    model: recipe.model,
    version: recipe.version,
    display: recipe.display,
    launch: recipe.launch,
    cwd: folder.cwd,
    ...(recipe.launcher ? { launcher: recipe.launcher } : {}),
    ...(recipe.effort ? { effort: recipe.effort } : {}),
    ...(access ? { access } : {}),
    ...(recipe.account ? { account: recipe.account } : {}),
    ...(recipe.modelFrom ? { modelFrom: recipe.modelFrom } : {}),
  });
  const again = validateTeamFile(edited, { home, fs, root });
  if (!again.ok) {
    return { id: 'add.preset', error: again.errors.map((e) => e.message).join('; '), problems: again.errors };
  }
  const added = again.team.seats.find((item) => item.name === name);
  if (!added) return { id: 'add.not-restored', error: `couldn't add ${name} into ${place}` };
  return { name, seat: { ...added, stopped: false }, edited, temporary: undefined, ...(folder.worktree ? { presetWorktree: folder.worktree } : {}) };
}

function cliAddedSeat(
  name: string,
  values: Record<string, string>,
  current: string,
  team: TeamFile,
  home: string,
  fs: FsReader | undefined,
  place: string,
  root: string,
): Built | BuildRefusal {
  if (team.seats.some((item) => item.name === name)) {
    return { id: 'add.like-exists', error: `${place} already declares ${JSON.stringify(name)}; --cli adds a seat under a new name` };
  }
  const cli = values.cli!.trim();
  const rawModel = values.model!.trim();
  const profile = profileFor(cli);
  if (profile === null) return { id: 'add.cli', error: `no CLI profile named ${JSON.stringify(cli)}` };
  const requestedVendor = values.vendor?.trim().toLowerCase();
  const resolved = resolveModelOverride(profile, rawModel, undefined, requestedVendor);
  if (resolved === null) {
    const constraint = requestedVendor === undefined ? '' : ` with --vendor ${JSON.stringify(requestedVendor)}`;
    return { id: 'add.model', error: `${plainLine(name)}: unknown model ${JSON.stringify(rawModel)} for ${plainLine(cli)}${constraint}` };
  }
  const vendor = vendorForProfileModel(cli, resolved.model, resolved.vendor, profile.vendors);
  // Resolution is pure. Honor an explicit constraint before constructing provider env or
  // credential words, including when the resolver did not recognize the selector.
  if (requestedVendor !== undefined && requestedVendor !== vendor.toLowerCase()) {
    return { id: 'add.vendor', error: `${plainLine(name)}: --vendor ${JSON.stringify(requestedVendor)} does not match model ${JSON.stringify(rawModel)} (vendor ${JSON.stringify(vendor)})` };
  }
  const vendorBlock = profile.vendors.find((entry) => entry.name === vendor) ?? null;
  const vendorModel = vendorBlock?.models.find((entry) => entry.id === resolved.id);
  const display = vendorModel?.display ?? `${resolved.model} ${resolved.version}`;
  const baseLaunch = defaultProfileLaunch(profile);
  let launch = vendorBlock !== null
    ? vendorEnvLaunch(profile, baseLaunch, vendorBlock, resolved.id)
    : (() => {
      const flagged = profile.modelFlag(resolved.model, resolved.version);
      const modelId = flagged.id || resolved.id;
      const quoteArg = (arg: string) => (/^[A-Za-z0-9._/@:+=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
      const argv = [profile.binary, ...profile.unattended, ...(flagged.option && modelId ? [flagged.option, modelId] : [])];
      return argv.map(quoteArg).join(' ');
    })();
  let effort: string | undefined;
  if (values.effort !== undefined) {
    const resolvedEffort = resolveEffortOverride(cli, vendor, values.effort);
    if ('error' in resolvedEffort) return { id: 'add.effort', error: `${plainLine(name)}: ${resolvedEffort.error}` };
    if (effortRank(resolvedEffort.effort) < 0) return { id: 'add.effort', error: `${plainLine(name)}: unknown effort ${JSON.stringify(resolvedEffort.effort)}` };
    effort = resolvedEffort.effort;
    if (supportsEffortLaunch(cli)) launch = withLaunchOverrides(profile, launch, { effort });
  }
  const role = defaultRoleForName(name, values.role);
  const access = values.access as 'read' | 'write' | undefined;
  const dummySeat = { name, role, cli, vendor, model: resolved.model, version: resolved.version, display, cwd: '.', launch } as Seat;
  const folder = planPresetSeatFolder(team, name, role, cli, root, home, dummySeat);
  if ('why' in folder) return { id: 'add.cli', error: folder.why };
  const edited = appendSeatStanza(current, {
    name,
    role,
    cli,
    vendor,
    model: resolved.model,
    version: resolved.version,
    display,
    launch,
    cwd: folder.cwd,
    ...(effort ? { effort } : {}),
    ...(access ? { access } : {}),
  });
  const again = validateTeamFile(edited, { home, fs, root });
  if (!again.ok) {
    return { id: 'add.cli', error: again.errors.map((e) => e.message).join('; '), problems: again.errors };
  }
  const added = again.team.seats.find((item) => item.name === name);
  if (!added) return { id: 'add.not-restored', error: `couldn't add ${name} into ${place}` };
  return { name, seat: { ...added, stopped: false }, edited, temporary: undefined, ...(folder.worktree ? { presetWorktree: folder.worktree } : {}) };
}

function recipeAddedSeat(
  name: string,
  values: Record<string, string>,
  current: string,
  team: TeamFile,
  home: string,
  fs: FsReader | undefined,
  place: string,
  root: string,
): Built | BuildRefusal {
  if (team.seats.some((item) => item.name === name)) {
    return { id: 'add.like-exists', error: `${place} already declares ${JSON.stringify(name)}; --recipe adds a seat under a new name` };
  }
  const raw = values.recipe ?? '';
  const at = raw.indexOf(':');
  if (at <= 0 || at === raw.length - 1) {
    return { id: 'add.recipe', error: `--recipe must be <cli>:<model>, not ${JSON.stringify(raw)}` };
  }
  const cli = raw.slice(0, at).trim();
  const model = raw.slice(at + 1).trim();
  const role = defaultRoleForName(name, values.role);
  const access = values.access as 'read' | 'write' | undefined;
  const listed = listModelRuleBreaches({ home, team, root });
  if (!listed.ok) return { id: 'add.recipe', error: listed.why };
  const found = findRecipe(listed.listing, { name, role, cli }, { cli, model });
  let recipe: { cli: string; vendor: string; model: string; version: string; display: string; launch: string; launcher?: string; effort?: string; account?: string; modelFrom?: 'launcher' };
  if (found.ok) {
    recipe = found.recipe;
  } else if (/private|visibility/i.test(found.why)) {
    return { id: 'add.recipe', error: found.why };
  } else {
    const fallback = profileFallbackRecipe(cli, model);
    if ('why' in fallback) return { id: 'add.recipe', error: `${found.why} (${fallback.why})` };
    recipe = fallback;
  }
  if (profileFor(recipe.cli) === null || namedResumeTarget(recipe.cli, recipe.launch) !== null) {
    return { id: 'add.recipe', error: 'the donor recipe must name a supported CLI and a fresh launch line' };
  }
  const dummySeat = { name, role, cli: recipe.cli, vendor: recipe.vendor, model: recipe.model, version: recipe.version, display: recipe.display, cwd: '.', launch: recipe.launch, ...(recipe.launcher ? { launcher: recipe.launcher } : {}) } as Seat;
  const folder = planPresetSeatFolder(team, name, role, recipe.cli, root, home, dummySeat);
  if ('why' in folder) return { id: 'add.recipe', error: folder.why };
  const edited = appendSeatStanza(current, {
    name,
    role,
    cli: recipe.cli,
    vendor: recipe.vendor,
    model: recipe.model,
    version: recipe.version,
    display: recipe.display,
    launch: recipe.launch,
    cwd: folder.cwd,
    ...(recipe.launcher ? { launcher: recipe.launcher } : {}),
    ...(recipe.effort ? { effort: recipe.effort } : {}),
    ...(access ? { access } : {}),
    ...(recipe.account ? { account: recipe.account } : {}),
    ...(recipe.modelFrom ? { modelFrom: recipe.modelFrom } : {}),
  });
  const again = validateTeamFile(edited, { home, fs, root });
  if (!again.ok) {
    return { id: 'add.recipe', error: again.errors.map((e) => e.message).join('; '), problems: again.errors };
  }
  const added = again.team.seats.find((item) => item.name === name);
  if (!added) return { id: 'add.not-restored', error: `couldn't add ${name} into ${place}` };
  return { name, seat: { ...added, stopped: false }, edited, temporary: undefined, ...(folder.worktree ? { presetWorktree: folder.worktree } : {}) };
}

function temporarySeat(
  values: Record<string, string>, current: string, approved: TeamFile, state: SessionState, agents: readonly HerdrAgent[],
  root: string, base: string | null, home: string, now: Date, place: string,
): Built | BuildRefusal {
  let like: Seat;
  if ((values.like ?? '').includes('@')) {
    const resolved = resolveCrossTeamLike(values.like!, approved, home);
    if ('error' in resolved) return resolved;
    like = resolved.template;
  } else {
    const source = approved.seats.find((item) => item.name === values.like);
    if (!source) return { id: 'add.no-like', error: `${place} has no seat ${JSON.stringify(values.like)}` };
    const checked = copyTemplate(approved, source);
    if ('error' in checked) return checked;
    like = checked;
  }
  const until = parseUntil(values.until ?? '');
  if (!until) return { id: 'add.until', error: '--until is result:<path> or merged:<branch>' };
  let own: boolean | undefined;
  if (until.kind === 'result') {
    const problem = resultPathProblem(root, until.path);
    if (problem) return { id: 'add.result-absolute', error: problem };
    if (existsSync(resolve(root, until.path))) return { id: 'add.result-exists', error: `${until.path} already exists` };
  } else if (!base) {
    return { id: 'add.merged-base', error: 'workspace.base is required to read a merged end' };
  } else {
    const name = branchProblem(root, until.branch);
    // A name git itself refuses is a malformed `--until` target, not a branch that is gone.
    if (name) return { id: 'add.until', error: name };
    const read = readMerge(root, until.branch, base, false);
    const here = branchPresent(root, until.branch);
    if (read.detail.includes('the branch is gone') || here === false) return { id: 'add.branch-missing', error: `branch ${until.branch} doesn't exist` };
    if (here !== true && read.verdict === 'unproven') return { id: 'add.branch-missing', error: read.detail };
    own = read.ownNow > 0;
  }
  const task = values.worktree;
  const worktree = task ? state.worktrees[task] : undefined;
  if (task && !worktree) return { id: 'add.worktree-missing', error: `no worktree named ${JSON.stringify(task)} is recorded` };
  if (worktree?.setup === 'failed') return { id: 'add.worktree-failed', error: `worktree ${task} has a failed setup; team worktree remove ${task}` };
  const name = temporaryName(like.name, approved, state, agents, seatNumberingInForce({ home, root, team: approved, now }));
  const tempRole = values.role !== undefined && values.role.trim() !== ''
    ? values.role.trim()
    : like.role && like.role !== 'orchestrator' && like.role !== 'coordinator' && like.role !== 'operator'
      ? like.role
      : defaultRoleForName(name);
  return {
    name,
    edited: current,
    // A temporary seat is not declared and starts without this team's channel.
    seat: {
      ...like, name, role: tempRole, label: name, nickname: undefined, cwd: worktree ? toRelativeCwd(worktree.path, root) : '.', cwdDefaulted: undefined, cwdOutside: undefined, stopped: false,
      channelOff: true,
      launch: like.cli === 'claude-code' ? withoutChannel(like.launch) : like.launch,
    },
    temporary: {
      like: like.name,
      until: values.until ?? '',
      ...(task ? { task } : {}),
      ...(until.kind === 'merged' && !task && own !== undefined ? { own_commits: own } : {}),
    },
  };
}

/**
 * The temporary seat's name: the like seat's own name, `-tmp`, and the next free seat number in
 * the numbering in force — the `seat-numbering` setting's width and separator (`worker-tmp-01`
 * at the shipped default). The number is read as a number, so a `worker-tmp-1` minted under an
 * older width still holds 1 and the next name is `worker-tmp-02`; a name already running in the
 * session or listed by herdr holds its number too.
 */
function temporaryName(like: string, team: TeamFile, state: SessionState, agents: readonly HerdrAgent[], numbering: SeatNumbering): string {
  const used = new Set([...team.seats.map((seat) => seat.name), ...Object.keys(state.seats), ...agents.map((agent) => agent.name ?? '')]);
  return nextFreeSeatNumber(`${like}-tmp`, used, numbering);
}

function parseUntil(value: string): Until | null {
  if (value.startsWith('result:') && value.length > 'result:'.length) return { kind: 'result', path: value.slice('result:'.length) };
  if (value.startsWith('merged:') && value.length > 'merged:'.length) return { kind: 'merged', branch: value.slice('merged:'.length) };
  return null;
}

function seatPlan(
  standing: Standing,
  team: TeamFile,
  seat: Seat,
  start: { cwd: string; lobby?: true },
  root: string,
  home: string,
  origin: RulesOrigin = 'file',
): UpSeat {
  return {
    name: seat.name,
    cli: seat.cli,
    launch: seat.launch,
    // A seat that names a launcher starts from it, as on `team up` and `team restart`.
    ...launcherFieldsOf(seat),
    cwd: start.cwd,
    ...(seat.cwdDefaulted === true ? { cwdDefaulted: true as const } : {}),
    label: workspaceLabel(seat),
    displayAgent: displayAgent(seat),
    model: seat.model,
    version: seat.version,
    ...(seat.effort ? { effort: seat.effort } : {}),
    // The team file's own repair for this seat — a lead seat is told only the whole-team
    // sequence, never a `remove --keep` its file refuses (`lead.ts`).
    repairLine: relaunchRepair(team, seat.name, 'markdown'),
    stopped: false,
    // A human's pane: no launch, no key, no line. The plan skips it before any of that.
    ...(seat.human ? { human: true as const } : {}),
    // An option seat's launch line and a message seat's rules file both come from the live file.
    rules: rulesOf(team, seat, root, undefined, origin, home),
    ...withRulesProblem(inheritedRulesProblem(team, root, home)),
    sessionName: seatSessionName(seat, {
      team: teamIdOf(root),
      teamName: team.project,
      mode: senderNameModeFor({ home, root, seat: seat.name, file: team }),
      seats: team.seats,
    }),
    ...seatDeliveryOf(standing, team, seat, root, home, true, origin),
    ...(start.lobby ? { lobby: true } : {}),
  };
}

function unnamedIn(
  seatName: string,
  seats: Readonly<Record<string, SeatState>>,
  agents: readonly HerdrAgent[],
): HerdrAgent | undefined {
  const held = seats[seatName];
  const workspace = held?.workspace;
  if (!workspace) return undefined;
  const shared = Object.entries(seats).some(
    ([name, other]) =>
      name !== seatName
      && (other.workspace === workspace || (held.pane !== undefined && other.pane === held.pane)),
  );
  if (shared) return undefined;
  return agents.find(
    (agent) => !agent.name && agent.workspace === workspace && (held.pane === undefined || agent.pane === held.pane),
  );
}

function runningOf(agents: readonly HerdrAgent[], team: TeamFile, state: SessionState, root?: string): Running[] {
  const seats = new Map(team.seats.map((seat) => [seat.name, seat]));
  const running: Running[] = [];
  for (const agent of agents) {
    if (!agent.name) continue;
    const seat = seats.get(agent.name);
    const known = state.seats[agent.name];
    if (root !== undefined && !seat && known?.temporary && isTemporaryEndMet(root, team, state, agent.name)) {
      continue;
    }
    const like = known?.temporary ? seats.get(known.temporary.like) : undefined;
    running.push({
      name: agent.name,
      vendor: seat?.vendor ?? like?.vendor ?? 'unknown',
      temporary: !seat || Boolean(known?.temporary),
    });
  }
  return running;
}

function ceilingProblem(ceilings: Ceilings, running: readonly Running[], seat: Seat, temporary: boolean): string | null {
  if (running.some((item) => item.name === seat.name)) return null;
  if (running.length + 1 > ceilings.seats) return `the file allows ${ceilings.seats} seats; ${running.length + 1} would be running`;
  if (temporary && running.filter((item) => item.temporary).length + 1 > ceilings.temporary) {
    return `the file allows ${ceilings.temporary} temporary seats; ${running.filter((item) => item.temporary).length + 1} would be running`;
  }
  const cap = ceilings.vendors[seat.vendor];
  if (cap !== undefined) {
    const vendors = running.filter((item) => item.vendor === seat.vendor || item.vendor === 'unknown').length + 1;
    if (vendors > cap) return `the file allows ${cap} ${seat.vendor} seats; ${vendors} would be running`;
  }
  return null;
}


function where(problem: Problem): string {
  return problem.line ? `line ${problem.line}: ` : '';
}

/** A screen the profile does not recognise, including one that could not be read. */
function screenUnknown(cli: string, text: string | null | undefined): boolean {
  return readScreen(cli, text ?? undefined).kind === 'unknown';
}

/**
 * The already-running refusal. A screen the profile recognises keeps the sentence a normal
 * seat gets. A screen it does not recognise names the way out for this caller: the owner is
 * told to run `team remove <seat> --abandon`; anyone else is told that the owner runs it.
 */
function alreadyRunningText(name: string, owner: boolean, unknown: boolean): string {
  const who = plainLine(name);
  const base = `${who} is already running`;
  if (!unknown) return base;
  const way = owner
    ? `team remove ${who} --abandon closes its workspace without typing`
    : `the owner runs team remove ${who} --abandon, which closes its workspace without typing`;
  return `${base} (${way})`;
}

function alreadyRunningLine(name: string, owner: boolean, unknown: boolean): string {
  return `team add: ${alreadyRunningText(name, owner, unknown)}\n`;
}

function hostOf(input: {
  dir: string; session: string; team: TeamFile; root: string; home: string; ceilings: Ceilings; running: Running[];
  seat: Seat; temporary?: SeatState['temporary']; caller: string; owner: boolean; devMode: boolean; now(): Date; launch: Launch;
  /** The delegation this add ran under, when it is the approved delegate's: the owner as signer,
   *  this pane as actor, the one command `add`. Absent: no delegation. */
  delegated?: { actor: string; command: ActingCommand };
  readMachine?: (root: string) => Machine; samples: SwapSample[]; limits: TeamFile['machine']; io: Io;
  standing: Standing;
  teamFile: string;
  verifiedLobby: string | null;
  /** The folder this seat's workspace is created in. A lead's is the project; a lobby seat's is the verified lobby. */
  startCwd: string;
  inLobby: boolean;
  /** The run's writer, made by the caller before the launch-line note is said. */
  records: Progress;
  /** What the writer swallowed: the one record whose line the command replaces with its own
   *  sentence, and whether the screen named the way out. Read after the run for `--json`. */
  outcome: { swallowed: boolean; unknown: boolean; launched: boolean };
  doctor: DoctorSources;
  confirmLobby(): LobbyRefusal | null;
}): Host {
  const { dir, session, launch, seat, temporary } = input;
  const running = [...input.running];
  const records = input.records;
  // Set while the one record whose line is replaced by `team add:`'s own sentence is said: its
  // detail lines go unspoken with it.
  let swallowed = false;
  return {
    startServer: launch.startServer,
    sessionUp: launch.sessionUp,
    createWorkspace: launch.createWorkspace,
    confirmLobby: input.confirmLobby,
    paneRun: launch.paneRun,
    ...(launch.seatLaunch === undefined ? {} : { seatLaunch: launch.seatLaunch }),
    ...(launch.grokProcesses === undefined ? {} : { grokProcesses: launch.grokProcesses }),
    home: input.home,
    ...(launch.codexEndpoint === undefined
      ? {}
      : {
          managedCodexEndpoint: (endpoint: { dir: string; session: string; seat: string; cwd?: string; config?: string[]; pane?: string; tempDir?: string; threadIsolation?: { threadsFile: string } }) => launch.codexEndpoint!.managed(endpoint),
          stopManagedCodexEndpoint: (endpoint: { dir: string; session: string; seat: string }) => launch.codexEndpoint!.stop(endpoint),
          ...(launch.codexEndpoint!.preflight === undefined ? {} : { codexEndpointProblem: (endpoint: { dir: string; session: string; seat: string }) => launch.codexEndpoint!.preflight!(endpoint) }),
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
              sidebarPolicy({ home: input.home, root: input.root, team: input.team, now: input.now() }).ttlMs,
            ),
        }
      : {}),
    typeLine: () => false,
    deliverRules: async (session, pane, cli, file, seconds) => {
      // The rules go to the file first; nothing is typed until it holds them. The writer
      // builds the path itself, from the live project and the seat's name.
      const written = writeRulesFile(
        input.standing, file.seat, input.root, input.home, file.text, rulesFileHash(file.text), undefined, input.team.project,
      );
      if (!written.ok) return fileRefusalOf(written);
      if (!typeablePath(file.path)) {
        return { stop: 'path', typed: false, sent: false, kind: 'unknown' as const, row: null };
      }
      // A launch that carries the rules line asks for the file only (src/launch/execute.ts).
      if (file.writeOnly === true) return true;
      const stopped: { why: Refusal | null } = { why: null };
      const delivered = await deliverRules(cli, file.line, seconds, {
        screen: () => launch.paneText(session, pane) ?? undefined,
        status: () => launch.agentStatus?.(session, pane) ?? null,
        type: (value) => launch.typeText?.(session, pane, value) ?? false,
        enter: () => launch.pressEnter?.(session, pane) ?? false,
        leadPane: (input.team.orchestrator !== '' && file.seat === input.team.orchestrator)
          || (input.team.operator !== '' && file.seat === input.team.operator),
        ...(launch.sendKey
          ? { key: (name: string) => launch.sendKey!(session, pane, name) }
          : {}),
        // The last look before Enter: the file, read without following a link, must still hold
        // the text whose hash the line names.
        file: () => rulesFileHolds(file.path, rulesFileHash(file.text)),
        foreground: () => launch.foreground(session, pane),
        report: (why) => { stopped.why = why; },
        now: () => input.now().getTime(),
        sleep: launch.sleep,
      });
      return delivered === false && stopped.why !== null ? stopped.why : delivered;
    },
    ...(launch.paneCwd === undefined ? {} : { paneCwd: launch.paneCwd }),
    renameAgent: launch.renameAgent,
    ...(launch.reportAgent === undefined ? {} : { reportAgent: launch.reportAgent }),
    seatStates: () => readState(dir).sessions[session]?.seats ?? null,
    closeWorkspace: launch.closeWorkspace,
    stopSession: () => false,
    /**
     * §6: `add` has no prompt. A seat that meets a dialog keeps its workspace, is recorded
     * `waiting-owner` with the classification, and is reported left out — its owner finishes
     * it with `team up`.
     */
    dialog: { mode: 'keep' },
    recordWaiting(name, waiting, pane, workspace, proven) {
      // The terminal host is read before the state lock: its 10 s timeout must not hold team.lock
      // while another command waits to write. The identity goes in the same write as the waiting
      // record, so the owner's later `team up` — and `team answer` — can tell a pane that is
      // still the seat's from one that is not.
      const identity = proven ?? launchedIdentity(launch.processInfo?.(session, pane, true) ?? null);
      updateState(dir, (file) => {
        const current = (file.sessions[session] ??= emptySession());
        const prior = current.seats[name] ?? { stage: 'launched' as const };
        const retained = current.retained_seats?.[name];
        if (current.retained_seats?.[name]) delete current.retained_seats[name];
        const id = prior.id ?? retained?.id ?? mintSeatId();
        current.seats[name] = {
          ...prior,
          id,
          waiting,
          pane,
          ...(workspace ? { workspace } : {}),
          ...(identity ? { launched: identity } : {}),
        };
      });
    },
    kill: () => false,
    agentPanes: launch.agentPanes,
    agentList: launch.agents,
    workspacePanes: launch.workspacePanes ? (session, workspace) => launch.workspacePanes!(session, workspace) : undefined,
    classify: (_name, pane, cli) => launchKind(readScreen(cli, launch.paneText(session, pane) ?? undefined).kind),
    // The one dialog a launch answers itself (src/launch/channel-dialog.ts).
    channelDialogKey: (_name, pane) => launch.pressEnter?.(session, pane) ?? false,
    paneText: (_name, pane) => launch.paneText(session, pane),
    foreground: (_name, pane) => launch.foreground(session, pane),
    shellBack: (_name, pane) => launch.shellBack?.(session, pane) ?? null,
    ...(launch.agentStatus === undefined ? {} : { agentStatus: (_name, pane) => launch.agentStatus!(session, pane) }),
    processInfo: (_name, pane, fresh) => launch.processInfo?.(session, pane, fresh) ?? null,
    ...(launch.processStartOf ? { processStartOf: launch.processStartOf } : {}),
    sleep: launch.sleep,
    now: () => input.now().getTime(),
    allow(name) {
      if (input.readMachine) {
        const machine = input.readMachine(input.root);
        const problem = launchLimit(machine, input.limits, input.samples, input.now().getTime());
        if (problem) {
          // The incident log, as at the gates above: this reading stops a launch, and it is
          // taken after the caller gate let the run through, so it is always the call's own.
          logLine(dir, 'add', input.caller, `refused: ${problem} — readings: ${readingsText(machine)}`, input.now());
          return problem;
        }
      }
      if (name !== seat.name) return null;
      return ceilingProblem(input.ceilings, running, seat, Boolean(temporary));
    },
    record(name, patch) {
      let replaced: string | undefined;
      updateState(dir, (file) => {
        const current = (file.sessions[session] ??= emptySession());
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
        // A workspace this write made records the folder it was made in (the launch names it);
        // failing that, the verified lobby for a lobby seat or the planned folder. Otherwise the
        // folder the seat already ran in stands. Kept absolute, against the team root.
        const fresh = patch.createdWorkspace
          ? (patch.start_cwd ?? (input.inLobby ? (input.verifiedLobby ?? undefined) : input.startCwd))
          : patch.start_cwd;
        const start_cwd = keptStartFolder(input.root, fresh, prior.start_cwd !== undefined ? prior.start_cwd : current.retained_start_cwd?.[name]);
        // The record holds its folder again: a folder a relaunch carried for it is retired here.
        if (start_cwd !== undefined) retireCarriedStartFolder(current, name);
        // `waiting: null` removes the field alone; anything else written replaces it.
        // `effort: null` is a launch that set no word: the stored word goes with it.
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
          ...(temporary && isTarget ? { temporary } : {}),
          ...(start_cwd !== undefined ? { start_cwd } : {}),
        };
        if (written === null) delete seatState.waiting;
        else if (written) seatState.waiting = written;
        if (patchedEffort === null) delete seatState.effort;
        else if (patchedEffort !== undefined) seatState.effort = patchedEffort;
        current.seats[name] = seatState;
        if (patch.pane) {
          replaced = prior.pane !== patch.pane ? prior.pane : undefined;
          current.launched_file = input.teamFile;
        }
      });
      if (patch.pane) {
        if (replaced) forgetLaunchedPane(input.home, replaced, session);
        noteLaunchedPane(input.home, input.teamFile, patch.pane, session);
        // The registry: the seat's agent is registered at its first launch, re-pointed after.
        if (name === seat.name) {
          // The state this run just wrote is the registry's reading too: the same seat id and
          // the same agent session, never a second derivation of either.
          const kept = readState(dir).sessions[session]?.seats[name];
          const made = registerLaunch(
            {
              home: input.home, team: input.team, root: input.root, by: input.caller, session, devMode: input.devMode, owner: input.owner,
              started: input.outcome.launched,
              ...(input.delegated === undefined ? {} : { delegated: input.delegated }),
            },
            seat,
            patch.pane,
            kept?.id,
            kept?.agent_session,
          );
          if ('note' in made) logLine(dir, 'add', input.caller, made.note, input.now());
          else {
            // The address: the live session socket this launch answers at, recorded on the agent.
            const refreshed = refreshAgentAddress(input.home, made.id, patch.pane, session, seatSocketDirs(input.home, input.root, session, name));
            if (refreshed.note) logLine(dir, 'add', input.caller, refreshed.note, input.now());
          }
        }
      }
    },
    // The session registry records this seat's launch, with the id TeamCLI set where the CLI
    // takes one; a registry that cannot be written is a note in the run's log.
    sessionStarted(name, started) {
      if (name !== seat.name) return;
      // The plan ran this seat's launch line: the settings file it names is in a process now,
      // so the binding its hooks carry is the seat's incarnation from here on.
      input.outcome.launched = true;
      updateState(dir, (file) => { const current = file.sessions[session]; if (current?.stopped_seats) delete current.stopped_seats[name]; });
      // A started CLI is running even when readiness later stops at a dialog or times out.
      // Preparation never demotes lifecycle, so a refused add cannot undo a concurrent start.
      const note = ensureTeam({
        home: input.home, team: input.team, root: input.root, by: input.caller, session,
        devMode: input.devMode, owner: input.owner,
        ...(input.delegated === undefined ? {} : { delegated: input.delegated }),
      }, 'running');
      if (note !== null) logLine(dir, 'add', input.caller, note, input.now());
      const began = beginSession({
        home: input.home,
        root: input.root,
        team: input.team,
        session,
        seat,
        pane: started.pane,
        ...(started.auth_kind === undefined ? {} : { auth_kind: started.auth_kind }),
        ...(started.workspace === undefined ? {} : { workspace: started.workspace }),
        ...(started.cli_session === undefined ? {} : { cli_session: started.cli_session }),
        ...(started.containment === undefined ? {} : { containment: started.containment }),
        now: input.now(),
      });
      if ('note' in began) logLine(dir, 'add', input.caller, began.note, input.now());
    },
    running(name) {
      if (!running.some((item) => item.name === name)) running.push({ name, vendor: seat.vendor, temporary: Boolean(temporary) });
    },
    drop(name) {
      // A temporary seat's rules file goes with the seat. The remover builds the path itself,
      // from the live project and the seat's name, and walks the writer's checked chain.
      if (temporary && name === seat.name) removeRulesFile(input.standing, name, input.root, input.home, input.team.project);
      let pane: string | undefined;
      updateState(dir, (file) => {
        const current = file.sessions[session];
        if (!current) return;
        const prior = current.seats[name];
        pane = prior?.pane;
        if (!temporary && prior?.id && !prior.temporary) {
          (current.retained_seats ??= {})[name] = {
            id: prior.id,
            ...(prior.last_active ? { last_active: prior.last_active } : {}),
          };
        }
        delete current.seats[name];
      });
      if (pane) forgetLaunchedPane(input.home, pane, session);
      // The registry: a temporary seat's agent ends with it; a declared seat's comes back as itself.
      if (name === seat.name) {
        const ended = registerEnd({ home: input.home, team: input.team, root: input.root, by: input.caller, session }, name, temporary ? 'retired' : 'stopped');
        if (ended) logLine(dir, 'add', input.caller, ended.note, input.now());
      }
    },
    // What is not a record — a skip line, a session failure, the watch's sentence — is cleaned
    // here with the same function the records use: no escape sequence or bidi override reaches
    // the terminal from a file's word, a screen's word or a folder's name.
    say: (line) => input.io.stderr(plainText(line)),
    progress: (name, state) => records.progress(name, state),
    final(name, record) {
      // `add` on a pane that is the seat's again: nothing was launched and nothing closed. The
      // record says so, and this is the already-running line instead. A screen the profile does
      // not recognise names the way out for this caller. The record's detail lines go unspoken.
      if (record.kind === 'left out' && record.reason === "its pane is the seat's again; left as it is") {
        swallowed = true;
        const listed = launch.agents(session)?.find((agent) => agent.name === name);
        const unknown = screenUnknown(seat.cli, listed ? launch.paneText(session, listed.pane) : undefined);
        input.outcome.swallowed = true;
        input.outcome.unknown = unknown;
        input.io.stderr(alreadyRunningLine(input.seat.name, input.owner, unknown));
        return;
      }
      swallowed = false;
      input.outcome.swallowed = false;
      records.final(name, record);
    },
    detail(line) {
      if (!swallowed) records.detail(line);
    },
    cliVersion(cli) {
      const profile = profileFor(cli);
      return profile ? input.doctor.version(profile.binary) : null;
    },
    log: (who, what) => logLine(dir, 'add', input.caller, `${who}: ${what}`, input.now()),
  };
}

/** The one command that unblocks an `add` this caller cannot run: an approved delegate's own,
 *  from its pane, when the file names one, otherwise the owner's, in this folder from a terminal
 *  outside herdr. The caller's words are kept, the dry run's and the document's own flags
 *  dropped, so the printed line is a command that runs. */
function unblockingAddRun(argv: string[]): string {
  const words = ['team', 'add', ...withoutOutputFlags(argv).map(shellQuote)];
  return `an approved delegate runs \`${words.join(' ')}\` from its own pane when team config names one; otherwise the owner runs it from this folder, at a terminal outside herdr`;
}

/** The caller's words without this run's own output flags: the repair names a command that
 *  runs on a terminal, so neither the dry run nor the document belongs in it. */
function withoutOutputFlags(argv: string[]): string[] {
  return argv.filter((word) => word !== '--dry-run' && word !== '--json' && !word.startsWith('--json='));
}

function refusePretrust(io: Io, json: boolean, name: string, line: string, dry: boolean): number {
  if (json) {
    refuse(io, true, 'add', { id: 'add.pretrust', message: line, repair: null });
  } else if (dry) io.stdout(`${plainLine(name)}: would refuse: ${plainText(line)}\ndry run: nothing was run\n`);
  else io.stderr(`team add: refused: ${plainText(line)}\n`);
  // exit: add.pretrust
  return 1;
}

function refuseLobby(io: Io, json: boolean, name: string, text: string, dry: boolean): number {
  if (json) {
    refuse(io, true, 'add', { id: 'add.lobby', message: text, repair: null });
  } else if (dry) io.stdout(`${plainLine(name)}: would refuse: ${plainText(text)}\ndry run: nothing was run\n`);
  else io.stderr(`team add: ${plainText(text)}\n`);
  // exit: add.lobby
  return 1;
}
