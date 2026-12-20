import { readScreenHost } from './screen-host.ts';
import { isCallerPane, type CallerPane } from './caller-pane.ts';
import { awaitScratchRetirement } from '../daemon/seat-cleanup.ts';
import type {AuthKind} from '../sessions/launch-context.ts';
import { createHash } from 'node:crypto';
import { installVibeBlockHooks } from './vibe-block-hooks.ts';
import { expectSeatExit, prepareExitWatch, seatExitOf } from './exit-record.ts';
import { withExitReturn } from './exit-command-adapter.ts';
import { readStateShared } from '../state.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { legacyDefaultSession } from '../file/sections/session.ts';
import { codexDirectoryCommand, existingLaunchDirectories, prepareSeatMailDirectory, type LaunchDirectories } from './allowed-dirs.ts';
import { grantCliHookDirectories, grantCliHookDirectoriesWithReason } from './cli-hook.ts';
import { namedLaunchDialog, signInStop, type NamedDialog } from './named-dialog.ts';
import { mkdirSync, writeFileSync, symlinkSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { isLite } from '../lite.ts';
import { mintSeatToken, readSeatToken, seatTokenPath, talkySeatAddress } from '../send/talky-carrier.ts';
import { applyConfinementToLaunch } from './confinement.ts';
import { verifySeatLobbyFolder } from '../lobby/launch-gate.ts';
import { ownedCodexFolder, type CodexFolderProof, type FolderStamp } from './codex-folder.ts';
import { PANE_RUN_PROMPT_WAIT_MS, SIDEBAR_TTL_CAP_MS, type AgentRenameResult, type ConfigReload, type HerdrAgent, type PaneProcesses, type SidebarApply } from '../herdr.ts';

function ensureClaudeSettingsSymlink(linkPath: string, targetPath: string, root: string): boolean {
  const absRoot = resolve(root);
  const absLink = resolve(linkPath);
  // Never create a link inside the protected checkout.
  if (absLink === absRoot || absLink.startsWith(`${absRoot}${sep}`)) return false;
  try {
    const st = lstatSync(absLink);
    // Already our own link -> keep as-is; never replace or touch a real file or foreign link.
    return st.isSymbolicLink() && readlinkSync(absLink) === targetPath;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  try {
    mkdirSync(dirname(absLink), { recursive: true });
    symlinkSync(targetPath, absLink);
    return true;
  } catch {
    return false;
  }
}

function hasBlockingWallAbove(cli: string, text: string | null, marker: RegExp): boolean {
  if (text === null) return false;
  const rows = text.split('\n');
  let at = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (marker.test(rows[i]!)) { at = i; break; }
  }
  if (at <= 0) return false;
  const above = rows.slice(0, at).join('\n');
  if (above.trim() === '') return false;
  const block = readSeatBlock({ cli, screenText: above });
  return block.blocked && (block.category === 'quota' || block.category === 'login' || block.category === 'dead-connection');
}

function saveTextFile(path: string, text: string): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text.endsWith('\n') ? text : `${text}\n`, { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}
import { reportedAgentIsCli, reportedLiveAgent } from './agent.ts';
import { boxHoldsText, refusalReport, type Refusal } from './deliver.ts';
import { abandonAnswerKeys, profileFor, shellQuote, versionVerdict, withLaunchSession, namedResumeTarget, directConversationLaunch, withResume, withoutResume, conversationMissingOnScreen, herdrUnreliable } from '../profiles/profile.ts';
import { formatSeatBlocked, readSeatBlock } from '../watch/seat-block.ts';
import { launchContainment, type LaunchContainment } from './containment-preview.ts';
import { canShowModel, modelDiffers, runningModel, signedSeatModel, type Running } from '../status/statusline.ts';
import { ownStartFolderProblem } from '../worktree/place.ts';
import { GROK_SANDBOX_UNAPPLIED, grokSandboxUnapplied, grokStartFolderProblem, settleGrokSandbox, withGrokWorktreeGitGrants, writeGrokSandbox } from './grok-sandbox.ts';
import { writeCursorCommandDeny } from './grok-command-deny.ts';
import { writeGrokDontAskSettings, writeGrokPushGuardSettings } from './grok-settings.ts';
import { grokPushGuardHookCommand } from './command-guard.ts';
import { FAILED_SEAT_GUARD } from './seat-program.ts';
import { readWithPs } from '../caller.ts';
import { freshLaunchedIdentity, launchedIdentity, paneHoldsOnlyShell, replacedSeat, seatProcessVerdict, type LaunchedIdentity } from './identity.ts';
import { processHasExited } from '../process-parent-adapter.ts';
import type { StopOutcome } from './stop-signal.ts';
import { paneInOwnWorktree, restoreProof, type RestoreWorktree } from './restore-proof.ts';
import type { CliWatcher } from './cli-hook.ts';
import { appendOnLaunchLine } from './cli-scope.ts';
import { prepareSeatTemp, withSeatTemp } from './seat-temp.ts';
import { withGitIdentity, type GitIdentityLaunch } from './git-identity.ts';
import { inboxLive } from '../mcp/inbox.ts';
import { recordCarriedBrief } from './carried-brief.ts';
import { codexLineModel, resumeCodexEffort, startStandingThread, startStandingTurn, type ResumeEffortInput, type StandingThread, type StandingThreadInput } from './codex-standing-thread.ts';
import { turnAttachmentOf, type CodexTurnAttachment } from './codex-live-effort.ts';
import { recordSeatAllowedThreads } from './codex-thread-isolation.ts';
import { mailFirstTurn } from './first-turn.ts';
import { seatDropDir } from '../queue/mail-tree.ts';
import { codexCommandHasFlag, codexEndpointConfig, codexEndpointStartConfig, IDLE_POLL_MS, remoteCodexCommand, type Op, type Step, type UpSeat } from './plan.ts';
import type { EndpointStopRead, ManagedEndpointRead } from './codex-endpoint.ts';
import {
  closeTarget,
  waitingProblem,
  type CloseReads,
  type PauseInput,
  type PauseResult,
  type WaitingProblem,
  type WaitingReads,
} from './pause.ts';
import { plainLine, plainPaneText, plainText } from './plain.ts';
import { bareShellEmptyPrompt, matchedAgentMarker } from './bare-shell.ts';
import { grokLaunchFrame, grokSubmission, proveGrokProcess, type GrokProcessReads, type GrokSubmission } from './linux-grok.ts';
import type { LaunchShell, SeatLaunchLine } from './shell-launch.ts';
import { signalProblem } from './stop-guard.ts';
import { unreadIdle } from './unread.ts';
import { recordWhat, cleanRecord, classificationOf, type Classification, type FinalRecord, type ProgressState } from './progress.ts';
import type { LobbyRefusal } from '../lobby/gate.ts';
import type { InboxRegistration } from '../mcp/register.ts';
import { channelLaunchEnabled, withoutChannel } from '../mcp/channel.ts';
import { freshFolderTrustChoice } from './fresh-folder-trust.ts';
import { channelDialogAnswerLine, channelDialogFor, teamInboxChannel } from './channel-dialog.ts';
import { channelApprovalCommand } from '../mcp/channel-approval.ts';
import { foreignChannelPairProblem, planChannelPair, prepareChannelConfig, type FreshChannelFolder } from '../mcp/launch-config.ts';
import { featureDialog, featureDialogClose } from './reboot.ts';
import type { SeatState, WaitingRecord } from '../state.ts';
import { continuitySessionOf } from '../registry/resume.ts';
import { processStartOf } from '../watch/pane.ts';
import { classifyComposer, GROK_PRIVACY_REPAIR, isGrokPrivacyNotice, readScreen, statusRow, stopReading, vendorNoticeRange, type Screen } from '../watch/screen.ts';
import { codexThreadLockedScreen } from './codex-thread-release.ts';

/** The conversation id a Codex line resumes (`codex … resume <id>`). */
const CODEX_RESUME_ID = /\bresume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/;
import type { SessionEndReason } from '../sessions/registry.ts';
import { endpointCleanupHost } from './endpoint-cleanup.ts';
import { reproveOrphan } from './orphan-panes.ts';

export type ScreenKind =
  | 'idle'
  | 'working'
  | 'permission'
  | 'plan approval'
  | 'confirmation'
  | 'login'
  | 'resume picker'
  | 'trust'
  | 'question'
  | 'exit question'
  | 'vendor notice'
  | 'provider error'
  | 'rate limit'
  | 'unsent'
  | 'unknown';

/** A screen reading as the launch host's kind: the closed list above has no scrolled-back
 *  prompt, because a launch types its rules into the composer and a back-scrolled pane hides
 *  that composer. A pane scrolled back over its transcript — idle behind the scroll, returned to
 *  a typed prompt only by the wake's own guarded key — is the `unknown` a launch saw before the
 *  kind existed, so every launch decision keeps its conservative reading of it. A home screen
 *  has no composer either and never proves that an agent is ready for its launch brief. */
export function launchKind(kind: Screen['kind']): ScreenKind {
  if (kind === 'home' || kind === 'scroll back' || kind === 'feedback survey' || kind === 'dead connection') return 'unknown';
  return kind;
}

/** What a live `up` or `down` can do, apart from deciding it. Tests stand in for all of it. */
export type Host = {
  startServer(session: string): boolean;
  sessionUp(session: string): boolean | null;
  /**
   * Confirms the starting folder of an `op.lobby` create is still the lobby the gate verified,
   * run directly before `createWorkspace` with nothing in between. A refusal stops everything:
   * nothing is created, that seat (or the watch) is left out — its record and the log hold the
   * reason in words — and the fuller sentence, the folder it names, is stderr detail alone.
   */
  confirmLobby?(): LobbyRefusal | null;
  createWorkspace(session: string, cwd: string, label: string): { pane: string; workspace: string } | null;
  /** Types a launch line and sends it. `once`: never offered again, for a pane that was reused. */
  paneRun(session: string, pane: string, command: string, once?: boolean): boolean;
  /** The terminal adapter's guarded seat send. Synthetic hosts can supply their own paneRun. */
  seatLaunch?: SeatLaunchLine;
  grokProcesses?: GrokProcessReads;
  /**
   * Starts (or reuses) the managed Codex app-server endpoint for this seat and records it on the
   * seat's current presence binding, just before the launch command runs. `dir` is the state
   * folder the plan carried for the seat. The caller appends `--remote <url>` to the command only
   * when this answers `up`. Absent on a host that starts no endpoint: the seat then launches on
   * its own line and its presence stays unproven.
   */
  managedCodexEndpoint?(input: { dir: string; session: string; seat: string; cwd?: string; config?: string[]; pane?: string; tempDir?: string; threadIsolation?: { threadsFile: string } }): Promise<ManagedEndpointRead>;
  /** Starts a fresh seat's thread with its standing instructions on its endpoint. The shipped one
   *  speaks the app-server protocol over the socket (`startStandingThread`). */
  standingThread?(input: StandingThreadInput): Promise<StandingThread>;
  resumeCodexEffort?(input: ResumeEffortInput): Promise<string | null>;
  /** Starts a turn on that thread, for mail that landed during the launch (`startStandingTurn`). */
  standingTurn?(input: { url: string; threadId: string; text: string }): Promise<{ ok: true } | { ok: false; why: string }>;
  /** The home the message key lives under, for the signed read of a brief a thread carries. */
  home?: string;
  /**
   * What would stop this seat's managed endpoint from starting, read before a step exits the
   * seat's running CLI in place (`codexEndpointPreflight`); null when nothing known in advance
   * would. Absent: nothing is read ahead, as before.
   */
  codexEndpointProblem?(input: { dir: string; session: string; seat: string }): string | null;
  /**
   * Stops the endpoint a launch this run started, including after a later failure. The record
   * is cleared only after a proven stop; an expected URL binds cleanup to this launch.
   */
  stopManagedCodexEndpoint?(input: { dir: string; session: string; seat: string; expectedUrl?: string }): EndpointStopRead;
  /** Whether the conversation a resume line names is on disk for its CLI; null when unknown. */
  conversationExists?(cli: string, cwd: string, id: string, command?: string): boolean | null;
  /**
   * Registers the seat's team inbox with its CLI, run in the seat's folder directly before the
   * launch command. `session` is the launch's own, which narrows the registry to the team the
   * seat is on; `teamFile` is the team file the launch read, absent for a registry team whose
   * launch names no file. Null when the profile carries no file route, and absent on a host
   * whose commands never launch. A refusal is retried once, then leaves the seat out: a seat
   * that runs with no inbox receives nothing, which is what this registration exists to prevent.
   */
  registerInbox?(cli: string, seat: string, cwd: string, session: string, teamFile?: string): InboxRegistration | null;
  /** Sets the pane's display_agent. False is reported in one line and does not leave the seat out. */
  reportDisplayAgent?(session: string, pane: string, text: string, ttlMs?: number): boolean;
  /** Writes the terminal host's sidebar layout (`sidebar` op): backup, one-pass splice of both
   *  keys, validate through the host, roll back from the bytes held in memory. The sessions to
   *  reload are their own steps, so the apply takes none here. Absent on a host that writes no
   *  config: the step then does nothing, and nothing is reloaded either. */
  applySidebar?(rows: readonly (readonly string[])[], indicators: string, rowGap?: number): SidebarApply;
  /** Reloads one running session's server onto the config the `sidebar` write left
   *  (`sidebar-reload` op). Absent on a host that reloads nothing. */
  reloadSidebar?(session: string): ConfigReload;
  /** Records one applied reload, beside the entity-level sources in the TeamCLI config
   *  directory. The executor calls it only after an applied reload; a host that records nothing
   *  leaves the witness missing, and a later comparison names it. */
  recordSidebarReload?(session: string, rows: readonly (readonly string[])[], indicators: string): void;
  /** Sets the workspace title. False is reported in one line and does not leave the seat out. */
  renameWorkspace?(session: string, workspace: string, label: string): boolean;
  /** Ends the seat's CLI process on `pane` without typing (src/launch/stop-signal.ts): the
   *  verified pid gets SIGTERM, then at most one SIGKILL after `seconds`. `refusal` is asked
   *  right before each signal. Absent: a run that cannot signal leaves the seat as it is. */
  endCli?(session: string, pane: string, seat: string, cli: string, seconds: number, proven?: PaneProcesses | null, refusal?: (signal: 'SIGTERM' | 'SIGKILL') => string | null): Promise<StopOutcome>;
  /** Why the workspace of a seat whose CLI has left may not be closed, read right before that
   *  close (src/launch/stop-guard.ts). Absent: a close that must be proven is refused. */
  closeProblem?(session: string, seat: string, at: { pane: string; workspace: string; notStarted?: boolean }): Promise<string | null>;
  /** Types one line into a pane. No step of a stop types. */
  typeLine(session: string, pane: string, text: string): boolean | Promise<boolean>;
  /** Types text into the pane's box, with no read-back and no Enter: the bare restored CLI's
   *  own exit word (`profile.exit`), typed by a wrapper seat's relaunch. False when the text
   *  was not typed; the caller then presses no Enter. */
  typeText?(session: string, pane: string, text: string): boolean | Promise<boolean>;
  /** Presses Enter in the pane, straight after `typeText`. False when the key was not sent. */
  pressEnter?(session: string, pane: string): boolean | Promise<boolean>;
  /**
   * Whether the wait after a launch answers Claude Code's development-channels dialog for the
   * team's own inbox channel on the seat's own pane (src/launch/channel-dialog.ts). On unless this
   * says `leave`: the owner delegated that one answer, on every platform. No other dialog is
   * ever answered by a launch.
   */
  channelDialog?: 'answer' | 'leave';
  /** The placed lead's normal launch may confirm only a folder this run created. */
  trustFreshLobby?: true;
  /** Available only on an ordinary placed lead's launch. Called before writing its new cwd. */
  codexTrustFolder?(seat: string, cwd: string, created?: FolderStamp): CodexFolderProof | null;
  /** The one key that answers that dialog: Enter, which confirms its marked first option.
   *  Absent: `pressEnter`, where the host has it; a host with neither answers nothing. */
  channelDialogKey?(session: string, pane: string): boolean | Promise<boolean>;
  /** One raw key into a pane, for `--abandon`'s prompt answers. Absent: the answer is skipped. */
  sendKey?(session: string, pane: string, key: string): boolean;
  /** Writes the unsent text `--abandon` saves; absent, it is written with node:fs. */
  saveText?(path: string, text: string): boolean;
  /** `false` is a delivery that stopped without a reading worth reporting (no host, or no live
   *  pane); a `Refusal` is one that stopped on a screen the report can name. `file` is the
   *  seat's rules delivery: the text the file holds, the file's path, the one line typed, and
   *  the seat's name — the writer builds its own path from the name, never from a path a
   *  caller hands it. */
  deliverRules?(
    session: string,
    pane: string,
    cli: string,
    file: { text: string; path: string; line: string; seat: string; writeOnly?: boolean },
    seconds: number,
  ): Promise<boolean | 'no-agent' | Refusal>;
  renameAgent(session: string, pane: string, name: string): boolean;
  renameAgentResult?(session: string, pane: string, name: string): AgentRenameResult;
  clearAgentName?(session: string, pane: string, name: string): boolean;
  /** Declares the pane an agent of the seat's CLI to herdr (`herdr pane report-agent`), for a
   *  CLI herdr does not detect on its own. Absent: the rename waits on herdr alone. */
  reportAgent?(session: string, pane: string, agent: string): boolean;
  closeWorkspace(session: string, workspace: string): boolean;
  /** A host may offer a team-file stop. A sandbox warning does not call it: that stop is
   *  `sandbox_unapplied` on the seat's state, and the approved team file stays byte for byte. */
  markStopped?(seat: string): boolean;
  /** Forgets the bus record once its workspace closed. */
  dropBus?(): void;
  stopSession(session: string): boolean;
  /** Clears the session this run has just stopped. Present on `down` only: `up` never deletes. */
  deleteSession?(session: string): boolean | Promise<boolean>;
  kill(pid: number): boolean;
  /** Whether a pid still exists, for the exit wait after a stale watch is signalled. Absent: the
   *  run cannot confirm an exit, and the replacement is held rather than started beside it. */
  alive?(pid: number): boolean;
  /** Pane ids herdr lists an agent in, or null when the list can't be read. */
  agentPanes(session: string): string[] | null;
  /** The session's agents as herdr lists them now; null when the list can't be read. The repair
   *  step reads it again, immediately before the close, to bind the seat to its pane. */
  agentList?(session: string, fresh?: true): HerdrAgent[] | null;
  /** Pane ids in a workspace as herdr lists them now; null when the list can't be read. The repair
   *  step checks that the workspace holds only the seat's pane before closing it. */
  workspacePanes?(session: string, workspace: string): string[] | null;
  /** The folder a pane was started in (`pane get`'s cwd); absent: an orphan with no agent row
   *  has no folder to prove and stays. */
  paneCwd?(session: string, pane: string): string | null;
  /** The session's workspaces with their labels as herdr lists them now; null when unreadable.
   *  The waiting proof compares the pane's workspace label with the seat's launch label. */
  workspaces?(session: string): { id: string; label: string }[] | null;
  /** The session's recorded seats, read fresh; null when unreadable. The waiting proof refuses a
   *  pane or workspace any other seat's record names. */
  seatStates?(session: string): Record<string, SeatState> | null;
  /** Waits, bounded, until no Codex app-server this seat can collide with lists the
   *  conversation as loaded. Read-only. Absent: no wait. */
  codexThreadFree?(session: string, seat: string, threadId: string): Promise<{ free: true } | { free: false; why: string }>;
  /** The pane this command itself runs in, when the caller's placement or the environment names
   *  one. A sweep or a close-leftover never closes a workspace holding it. */
  callerPane?: CallerPane;
  classify(session: string, pane: string, cli: string): ScreenKind;
  /** The pane's visible text, ANSI styling and all, or null when the pane can't be read. */
  paneText?(session: string, pane: string): string | null;
  /** The pane's foreground argv0 names, or null when the pane can't be read. The rename step
   *  reads it for a CLI herdr lists as an agent only after the rename: the pane's own process
   *  names the CLI there, and the pane is named by its id. */
  foreground?(session: string, pane: string): string[] | null;
  /** Whether the pane's foreground program is back to its shell; null when herdr can't tell. */
  shellBack?(session: string, pane: string): boolean | null;
  /** The status herdr reports for the pane's agent; null when herdr can't tell. Read when the
   *  screen is not recognised: an agent herdr reports idle or done is at its prompt, exactly as
   *  `reload` and `restart` read it before a close that types nothing. */
  agentStatus?(session: string, pane: string): string | null;
  /** The pane's process identity, read to record it for the seat; null when herdr can't tell. */
  processInfo?(session: string, pane: string, fresh?: boolean): PaneProcesses | null;
  /**
   * The instant a process started, in epoch milliseconds, or null when it is gone or its start
   * line does not read. Read when the pane is created or a launch reuses it, to record the shell's
   * start beside its pid: a pid the OS hands to another process after the shell exits is then
   * told from the same shell. Absent: the run reads the process table itself.
   */
  processStartOf?(pid: number): number | null;
  /** Confirms an exited helper during this run's fresh CLI capture; permission failure is not an exit. */
  processGone?(pid: number): boolean;
  /** One process's parent and command name (`ps -o ppid=,comm=`), read at the idle prompt to
   *  verify which recorded pid is the CLI itself (`cli_anchor`). Absent: the run reads `ps`. */
  readProcess?(pid: number): { ppid: number; name: string } | null;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Null when this seat may launch. A string is the reason it may not. */
  allow(seat: string): string | null;
  record(
    seat: string,
    patch: {
      stage: 'launched' | 'named' | 'ready';
      pane?: string;
      workspace?: string;
      rules?: 'option' | 'message' | 'prepend';
      launch_rules_sha256?: string;
      createdWorkspace?: boolean;
      /** The actual scoped start folder, written only after a channel workspace was created. */
      start_cwd?: string;
      launched?: LaunchedIdentity;
      /** The pane's shell pid and start, captured at creation and refreshed on a same-pane
       *  launch: the identity used before the terminal host has named the seat. */
      pane_shell?: number;
      pane_shell_start?: number;
      /** The agent session read with the process, stored beside `launched`. */
      agent_session?: string;
      conversation_launch?: import('../sessions/launch-context.ts').ConversationLaunch;
      /** The declaration this launch reached the prompt with. `effort: null` clears a stored word. */
      model?: string;
      version?: string;
      effort?: string | null;
      launch_line?: string;
      codex_turn_attachment?: CodexTurnAttachment;
      /** Whether the command about to run carries the team's development channel. */
      channel_launch?: boolean;
      /** A waiting record to write, or null to remove the seat's waiting field. */
      waiting?: WaitingRecord | null;
      /** A Grok launch whose frames said the sandbox was not applied. */
      sandbox_unapplied?: { why: string };
      /** How this launch leaves the seat watching for drops (`CliWatcher`). */
      watcher?: CliWatcher;
      /** TalkyAI 0.0.2 carrier registration metadata (address, epoch, token file path). */
      talky?: { address: string; epoch: number; tokenFile: string };
    },
    /** Publish the proof of a launch still alive after naming failed. */
    keepProvenLaunch?: true,
  ): void;
  /**
   * A seat's launch command has started in `pane`: the session registry records the session's
   * start, with the id TeamCLI set where the CLI takes one. Called after the pane run succeeded
   * and before the seat is counted running; a command that did not run starts no session.
   */
  sessionStarted?(
    seat: string,
    started: {
      pane: string;
      workspace?: string;
      command: string;
      cli_session?: string;
      auth_kind?: AuthKind;
      containment?: LaunchContainment;
      /** Why the open session this launch replaces ended, when this run closed it on purpose. */
      replaces?: SessionEndReason;
    },
  ): void;
  /** The seat is really running, so the next seat's ceiling check counts it. */
  running(seat: string): void;
  /** Drops the seat's launch record. `false`: the record was kept because its endpoint stop could
   *  not be proven; anything else: the record went. */
  drop(seat: string): boolean | void;
  say(line: string): void;
  log(who: string, what: string): void;
  /** Records the file the watch's pane may read, before that pane's command runs. */
  noteWatchFile?(pane: string, file: string): void;
  /** Records the watch's pane once its command has started. */
  noteWatch?(pane: string, workspace?: string): void;
  /** Records the bus's pane and workspace once its command started, so `team down` can close it. */
  noteBus?(pane: string, workspace?: string): void;
  /** The seat's line: first drawn before its workspace is created, rewritten in place as it
   *  advances. Present on `up` and `add`; `down` has none, and its records keep their old lines. */
  progress?(seat: string, state: ProgressState): void;
  /** The seat's one final record, already cleaned (`cleanRecord`: its fields are one physical
   *  line each). Present wherever `progress` is. */
  final?(seat: string, record: FinalRecord): void;
  /** One detail line of the record just finalized: one call per line, on stderr, after the
   *  record. Present wherever `final` is. */
  detail?(line: string): void;
  /** What the installed `<cli>` reports as its version, for a vendor notice's `untested on`
   *  detail. Null when it can't be read. */
  cliVersion?(cli: string): string | null;
  /**
   * How this run treats a seat it finds at a dialog, and one it resumes from a recorded
   * waiting state. `prompt`: the owner is at a terminal — `pause.ts` asks with `o`/`s`/`q`.
   * `keep`: `add` — the workspace stays, the waiting record is written, the seat is left out.
   * `close-no-terminal`: an owner whose stdin is not a terminal — the workspace is closed
   * without input and the record says so. `timeoutIsDialog` on that mode: a delegated run,
   * whose idle wait's timeout is a dialog like any other stop — closed without input, never
   * left at launched. `notice`: a run the owner charter covers — the unattended limit is said
   * and the seat continues, with no waiting record and no prompt. Absent: the close path that
   * predates the pause.
   */
  dialog?:
    | { mode: 'prompt'; run(input: PauseInput): Promise<PauseResult> }
    | { mode: 'keep' }
    | { mode: 'notice' }
    | { mode: 'close-no-terminal'; timeoutIsDialog?: boolean };
  /** Records a seat's waiting state, with the process identity read at that moment in the same
   *  write. `add`'s keep path; `up`'s prompt path records through `pause.ts`'s own write. */
  recordWaiting?(seat: string, waiting: WaitingRecord, pane: string, workspace?: string, proven?: LaunchedIdentity): void;
  /** Removes a seat's waiting field alone, leaving the rest of its state: the screen is back at
   *  the seat's prompt and the seat carries on. */
  clearWaiting?(seat: string): void;
  /** The seat's exclusive lock, as `pause.ts` takes it: the release, or the pid holding it.
   *  The stop pass takes it before it closes a seat this run created. Absent: none is taken. */
  seatLock?(seat: string): { release(): void } | { held: number };
};

export type Report = {
  serverFailed: boolean;
  watchFailed: boolean;
  /** A seat or the watch was left behind, so the session must not be stopped. */
  held: boolean;
  /** `team down` asked the terminal host to stop the session and it did not. */
  sessionLeft?: true;
  dropped: readonly string[];
  namingFailures?: Readonly<Record<string, string>>;
  /** The concrete final refusal, retained by single-seat callers instead of a generic timeout. */
  failureReasons?: Readonly<Record<string, string>>;
  /** Seat names whose relaunched CLI exited back to the shell without reaching a ready prompt. */
  exitedToShell?: readonly string[];
  /** Seat names refused at startup because the launched screen showed a different model than declared. */
  modelMismatches?: readonly string[];
  /** The restore sweep's outcome per seat, in the plan's order. Empty when the caller passed
   *  no `restoreSeats` (`down`, `restart`, `reload`, `add`, `remove`). */
  restoreBuckets: readonly SeatRestoreBucket[];
  /** Set when a restore found the daemon not hosting this session's watch or its bus root.
   *  The sweep appends it to the one line it logs. Absent when both are hosted, and on a run
   *  that was not a restore. */
  daemonHostNote?: string;
  /** Set when a restore saw unrecorded running agents that could not be proven to a declared seat
   *  and were left untouched. */
  unrecordedNote?: string;
};

/** One seat's outcome in a restore pass. A start needs a submitted launch line and readiness;
 *  a repair counts only once the seat reached ready through `finishReady`. */
export type SeatRestoreBucket =
  | { seat: string; outcome: 'started' }
  | { seat: string; outcome: 'repaired' }
  | { seat: string; outcome: 'skipped_working'; detail: string }
  | { seat: string; outcome: 'refused'; reason: string };

export type RestoreSweepSummary = {
  started: number;
  repaired: number;
  skipped_working: number;
  refused: number;
  started_seats: string[];
  repaired_seats: string[];
  skipped_working_seats: string[];
  refused_seats: Array<{ seat: string; reason: string }>;
  /** Canonical one-line owner summary: "N seats started, M seats repaired, K skipped (working), L refused
   *  [ (seat: why; ...)]". */
  line: string;
};

/** Folds the per-seat buckets into the one line the owner reads once per sweep, even when it
 *  is 0/0/0/0. A refused seat's own words follow in parentheses, `seat: why` pairs. */
export function restoreSummaryOf(buckets: readonly SeatRestoreBucket[]): RestoreSweepSummary {
  const started_seats: string[] = [];
  const repaired_seats: string[] = [];
  const skipped_working_seats: string[] = [];
  const refused_seats: Array<{ seat: string; reason: string }> = [];
  for (const bucket of buckets) {
    if (bucket.outcome === 'started') started_seats.push(bucket.seat);
    else if (bucket.outcome === 'repaired') repaired_seats.push(bucket.seat);
    else if (bucket.outcome === 'skipped_working') skipped_working_seats.push(bucket.seat);
    else refused_seats.push({ seat: bucket.seat, reason: bucket.reason });
  }
  const base =
    `${started_seats.length} ${started_seats.length === 1 ? 'seat' : 'seats'} started, ` +
    `${repaired_seats.length} ${repaired_seats.length === 1 ? 'seat' : 'seats'} repaired, ` +
    `${skipped_working_seats.length} skipped (working), ${refused_seats.length} refused`;
  const line =
    refused_seats.length === 0
      ? base
      : `${base} (${refused_seats.map((entry) => `${entry.seat}: ${entry.reason}`).join('; ')})`;
  return {
    started: started_seats.length,
    repaired: repaired_seats.length,
    skipped_working: skipped_working_seats.length,
    refused: refused_seats.length,
    started_seats,
    repaired_seats,
    skipped_working_seats,
    refused_seats,
    line,
  };
}

/** What the run recorded about the seats it passed through. Every set is filled where the
 *  outcome was decided, so a bucket never has to be inferred from an attempted launch. */
type RestoreEvidence = {
  /** Seats whose launch line actually ran in this invocation. */
  launched: ReadonlySet<string>;
  /** Seats that reached ready through `finishReady`. */
  ready: ReadonlySet<string>;
  /** Seats the pre-close re-read found working: nothing was closed, and the run does not fail. */
  working: ReadonlySet<string>;
  /** Seats a repair was planned for that the close proved were already the seat's. */
  restored: ReadonlySet<string>;
  /** Seats whose final record is a plain ready (already ready, or proven restored by the plan). */
  settledReady: ReadonlySet<string>;
  /** The words of every final record that is not ready. */
  reasons: ReadonlyMap<string, string>;
};

/** One restore bucket per configured, non-stopped, non-human seat. The classification is the
 *  run's actual outcome: `started` where a fresh line ran and reached ready; `repaired` where a
 *  repair plan met `finishReady`; `skipped_working` where the seat was left to finish its turn;
 *  `refused` with the reason the record names. An existing ready seat counts nowhere. */
function restoreBucketsOf(seats: readonly UpSeat[], evidence: RestoreEvidence): SeatRestoreBucket[] {
  const buckets: SeatRestoreBucket[] = [];
  for (const seat of seats) {
    // A stopped or human seat is not the sweep's to launch, and a granted run keeps the seat
    // it was granted for. None of them is a restore outcome.
    if (seat.stopped || seat.human || seat.grantKeep !== undefined) continue;
    const name = seat.name;
    if (seat.restoreKeep !== undefined) {
      if (seat.restoreKeep.uncertain) buckets.push({ seat: name, outcome: 'refused', reason: seat.restoreKeep.reason });
      continue;
    }
    const candidate = seat.repair !== undefined || seat.replacedPane !== undefined;
    if (seat.driftHold !== undefined) {
      buckets.push({ seat: name, outcome: 'skipped_working', detail: seat.driftHold });
      continue;
    }
    if (seat.doubtWorking === true) {
      buckets.push({
        seat: name,
        outcome: 'skipped_working',
        detail: seat.sessionDoubt ?? 'it is working; nothing closed',
      });
      continue;
    }
    if (evidence.working.has(name)) {
      buckets.push({
        seat: name,
        outcome: 'skipped_working',
        detail: evidence.reasons.get(name) ?? 'it is working; nothing closed',
      });
      continue;
    }
    if (candidate && evidence.ready.has(name)) {
      buckets.push({ seat: name, outcome: 'repaired' });
      continue;
    }
    if (evidence.restored.has(name)) continue;
    if (seat.resumeHold !== undefined || seat.sessionDoubt !== undefined || seat.driftRefused !== undefined || seat.unidentifiedHold !== undefined || seat.launchProblem !== undefined || seat.rulesRefusal !== undefined || seat.budget?.kind === 'refuse') {
      const planned =
        seat.resumeHold ??
        seat.driftRefused ??
        seat.unidentifiedHold ??
        seat.sessionDoubt ??
        seat.launchProblem ??
        seat.rulesRefusal ??
        (seat.budget?.kind === 'refuse' ? seat.budget.why : undefined);
      buckets.push({
        seat: name,
        outcome: 'refused',
        reason: evidence.reasons.get(name) ?? planned ?? 'left out',
      });
      continue;
    }
    if (evidence.launched.has(name) && evidence.ready.has(name)) {
      buckets.push({ seat: name, outcome: 'started' });
      continue;
    }
    // A seat the plan kept or found ready: a survivor, counted nowhere.
    if (evidence.ready.has(name) || evidence.settledReady.has(name)) continue;
    buckets.push({
      seat: name,
      outcome: 'refused',
      reason: evidence.reasons.get(name) ?? 'left out',
    });
  }
  return buckets;
}

type Place = { pane: string; workspace?: string };

/** Where the launch line's echo sits among the lines, or -1 when it is not there. A prompt may
 *  stand in front of the echo and the command may wrap after it, so only the command's first
 *  characters are looked for — never the program word alone, which the failure message below
 *  the echo often repeats. A marker too short to be sure of is not used. */
function echoIndex(lines: readonly string[], command: string): number {
  const head = (command.trim().split('\n')[0] ?? '').slice(0, 24).trimEnd();
  return head.length >= 8 ? lines.findLastIndex((line) => line.includes(head)) : -1;
}

/** The last drawn (non-empty) row of the screen; -1 when the screen is blank. */
function lastDrawnRow(lines: readonly string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    if ((lines[i] ?? '').trim() !== '') return i;
  }
  return -1;
}

/** Whether the launch line still sits at its shell's prompt, typed and not executed: its echo
 *  is on the screen and nothing was drawn below it. A line that wraps fills row after row with
 *  its own text, so the rows from the echo down are joined and the line's tail is looked for at
 *  their end — a wrap can split the tail across two rows, or fall where the command holds a
 *  space the tty did not draw. A prompt or output row below the echo is what the shell wrote
 *  after reading it, and a screen with no echo of the line is not a box this can be said of:
 *  neither is ever treated as the line sitting. The rows are the pane's own text, uncut: the
 *  excerpt `plainPaneText` makes is for the report, and its cut would lose a long line's tail. */
function lineAtPrompt(lines: readonly string[], command: string): boolean {
  const echo = echoIndex(lines, command);
  if (echo < 0) return false;
  const last = lastDrawnRow(lines);
  if (last < echo) return false;
  if (last === echo) return true;
  const tail = command.trimEnd().slice(-24);
  if (tail.length < 8) return false;
  if ((lines[last] ?? '').includes(tail)) return true;
  return lines.slice(echo, last + 1).join('').replace(/\s+/g, '').endsWith(tail.replace(/\s+/g, ''));
}

/** How long a relaunch's line may sit at its shell's prompt before the Enter the host sent is
 *  read as lost and one more is pressed. A fresh shell can leave a typed line unread while the
 *  tty's echo sits on the screen — 8.9 s to 10.3 s across seven of 24 synthetic trials, 10 265
 *  ms the longest — and past that a shell still drawing nothing below the line cannot be told
 *  from one whose Enter never arrived. The extra Enter costs a slow shell nothing (it becomes
 *  an empty command after the line the shell finally reads) and is what submits a line whose
 *  first Enter was dropped. */
const UNREAD_LAUNCH_MS = 12_000;

/** Whether a relaunch's pane is still one to press Enter in: no other seat is named on it, the
 *  agent list can be read (one that cannot be read cannot show the pane is free), and — when the
 *  host reads processes — nothing but the pane's own shell is in front. The launch step's own
 *  guard, read fresh for the one key the wait may press. */
function launchPaneFree(host: Host, session: string, pane: string, seat: string): boolean {
  const agents = host.agentList?.(session) ?? null;
  if (agents === null) return false;
  if (agents.some((agent) => agent.pane === pane && agent.name !== null && agent.name !== seat)) return false;
  return host.processInfo === undefined || paneHoldsOnlyShell(host.processInfo(session, pane, true));
}

/** The pane's last lines for a report: at most six, the newest kept, empty lines dropped,
 *  control characters and styling gone (`plainPaneText`). The launch line's own echo comes
 *  first when it is within reach: the last line holding the start of the command that was
 *  typed, when six lines or fewer follow it. A launch line that scrolled further up leaves
 *  only the newest six, with the failure among them. */
export function paneExcerpt(text: string | null, command: string, limit = 6): string {
  if (text === null) return '';
  const lines = plainPaneText(text)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '');
  if (lines.length === 0) return '';
  const echo = echoIndex(lines, command);
  const tail = Math.max(0, lines.length - limit);
  const start = echo >= tail ? echo : tail;
  return lines.slice(start).map((line) => `  | ${line}\n`).join('');
}

/** A timeout snapshot, separate from the last poll: preserve the blank composer frame and
 * the reader's structural boundary. Diagnostic only; it never authorises a launch or wake.
 * Twenty rows match the data reader's window; 512 characters retain wide warning footers
 * while bounding output, with control sequences removed before the rows enter JSON. */
export function idleWaitDiagnostic(cli: string, text: string | null, lastDuringWait: ScreenKind): string {
  const reading = readScreen(cli, text ?? undefined);
  const composer = text === null ? { kind: 'unknown' as const } : classifyComposer(cli, text.split('\n'));
  let reason: string;
  if (text === null) reason = 'the timeout screen could not be read';
  else if ('reason' in reading && typeof reading.reason === 'string') reason = reading.reason;
  else if (reading.kind === 'unknown' && reading.matched !== undefined) reason = `matched ${reading.matched}`;
  else if (reading.kind === 'unknown' && reading.provenance !== undefined) reason = `${reading.provenance} rule reported unknown`;
  else if (reading.kind === 'unknown' && composer.kind === 'unknown') {
    reason = statusRow(cli, text) === null
      ? 'no status row with accepted trailing chrome'
      : 'status row found; a complete composer frame was not proven';
  } else reason = `the timeout snapshot reads ${reading.kind}; an idle prompt was required`;
  return `  idle-wait diagnostic: ${JSON.stringify({ cli, lastDuringWait, reading: reading.kind,
    composer: composer.kind, reason: plainPaneText(reason, 512),
    rows: text === null ? [] : plainPaneText(text, 512).split('\n').slice(-20) })}\n`;
}

/** How often, and how far apart, a reused pane's shell is read for its empty prompt. */
const SHELL_PROOF_TRIES = 6;
const SHELL_PROOF_MS = 500;

async function until(
  seconds: number,
  pace: number,
  host: Host,
  ready: () => boolean,
  sleep: (ms: number) => Promise<void> = (ms) => host.sleep(ms),
  cancelled: () => boolean = () => false,
): Promise<boolean> {
  const deadline = host.now() + seconds * 1000;
  for (;;) {
    if (cancelled()) return false;
    if (ready()) return true;
    if (host.now() >= deadline) return false;
    const before = host.now();
    await sleep(pace);
    if (cancelled()) return false;
    // A clock that does not move would spin. Treat that as the wait running out.
    if (host.now() <= before) return false;
  }
}

/** How long the rename step reads the agent list for the seat's name after a rename call (2 s,
 *  read every 200 ms), and how long it waits for herdr to detect the CLI as an agent before its
 *  one retry (10 s). After that the seat is left at launched, with the reason reported. */
const RENAME_VERIFY_MS = 2000;
const RENAME_VERIFY_POLL_MS = 200;
const RENAME_DETECT_MS = 10_000;

/** Whether the host lists the pane under another seat's name now. A rename of it would take that
 *  seat's pane, so the naming stops there; an unreadable list is not such a reading. */
function namedForAnotherSeat(host: Host, session: string, pane: string, seat: string): boolean {
  const agents = host.agentList?.(session) ?? null;
  return agents !== null
    && agents.some((agent) => agent.pane === pane && agent.name !== null && agent.name !== seat);
}

/**
 * Whether this seat's naming step may declare its pane an agent to herdr. Every reading must be
 * fresh and readable: herdr's agent list does not hold the pane at all (an agent listed there,
 * under any name, is not declared again, and one named for another seat is that seat's), and
 * the session's seat records name the pane for no other seat. An unreadable list or record is
 * never absence: nothing is declared.
 */
function declarablePane(host: Host, session: string, pane: string, seat: string): boolean {
  if (host.agentList === undefined || host.seatStates === undefined) return false;
  const agents = host.agentList(session);
  if (agents === null || agents.some((agent) => agent.pane === pane)) return false;
  const records = host.seatStates(session);
  if (records === null) return false;
  return !Object.entries(records).some(([name, record]) => name !== seat && record?.pane === pane);
}

/** What the naming settled on: the host holds the name and lists it, the pane turned out to be
 *  another seat's, or the name was not listed when the attempts ran out. */
type RenameOutcome = 'named' | 'other seat' | 'not named';

/** Reads the agent list until it shows the pane under `seat`, or `ms` runs out. A host with no
 *  agent list answers at once: the herdr adapter names a pane only after reading the list back
 *  (herdr.ts, `agentRename`), so its answer is the verified one, and the fake hosts of the suite
 *  keep that reading. A clock that does not move ends the wait rather than spinning. */
async function verifiedName(
  host: Host,
  session: string,
  pane: string,
  seat: string,
  ms: number,
  sleep: (ms: number) => Promise<void>,
  cancelled: () => boolean,
): Promise<boolean> {
  if (host.agentList === undefined) return true;
  const lists = (): boolean =>
    host.agentList?.(session)?.some((agent) => agent.pane === pane && agent.name === seat) === true;
  const deadline = host.now() + ms;
  for (;;) {
    if (cancelled()) return false;
    if (lists()) return true;
    if (host.now() >= deadline) return false;
    const before = host.now();
    await sleep(Math.min(RENAME_VERIFY_POLL_MS, deadline - before));
    if (cancelled()) return false;
    if (host.now() <= before) return false;
  }
}

export type ExecuteOptions = {
  /** The real launch's state folder; synthetic execution hosts may omit it. */
  exitStateDir?: string;
  /** A command-specific proof at the point the launch line can first be sent or retried. */
  beforeLaunchLine?: (seat: string, pane: string, command: string) => string | null;
  /** A restore which must confirm this exact conversation before recording the new CLI ready. */
  restoreConversation?: (seat: string) => string | undefined;
  /** Resume a ready check against the seat's already recorded owned endpoint. Null refuses. */
  restoreEndpoint?: (seat: string) => string | null | undefined;
  /** Rules already carried by this exact recorded managed launch, with unchanged text. */
  restoreCarriedRules?: (seat: string, rules: string) => boolean;
  verifyRestoreEndpoint?: (endpoint: string, conversation: string) => Promise<boolean>;
  /** Maximum number of seats to launch and wait on concurrently. Defaults to 1 (serial). */
  concurrency?: number;
  /** The continuity each seat's plan read, per seat: the registry's bound session where it
   *  exists, the state's own copy where no record does, `null` where a record refuses. The close
   *  path decides a replaced pane the same way the plan did; without a map it reads the state
   *  copy alone, as it always did. */
  continuityIds?: ReadonlyMap<string, string | null>;
  /** The plan's seats, in the team file's order, when this run is a restore pass (or an `up`
   *  that a restore summary will read). The run's buckets are decided from these at the end. */
  restoreSeats?: readonly UpSeat[];
  /** The host is closing: stop between seat steps, and let the stop pass finish what this run
   *  made. The daemon's restore sweep passes its closing flag here. */
  isClosing?: () => boolean;
  /** Seats whose resume must not fall back to a fresh conversation (a queued self-restart): a
   *  resume the CLI refuses at runtime leaves the seat out, and its name is added to
   *  `resumeRefused` so the caller can say continuity failed. */
  noFreshFallback?: ReadonlySet<string>;
  resumeRefused?: Set<string>;
  /** Recheck original-pane absence before automatic restore mutates a seat. */
  restoreGuard?(seat: string): string | null;
  /** A fresh read of a seat's worktree evidence (its folder, every other seat's, and whether
   *  another seat's record names its pane), for an adoption that changes the seat's conversation:
   *  the evidence that authorized the change is read again before the record is written. */
  restoreWorktree?(seat: string, pane: string): RestoreWorktree | undefined;
  /** A fresh read of whether a seat has no recorded conversation at all (no registry binding, no
   *  state copy, nothing refused). An id-less worktree adoption is only for that case. */
  restoreBindingAbsent?(seat: string): boolean;
  /** TalkyAI carrier registration target. When set, registers each launched seat with the hub
   *  and ensures TALKYAI_CARRIER=1, TALKY_SEAT, and TALKY_TOKEN_FILE are present on launch. */
  talkyCarrier?: { sockPath?: string; root: string; team: string; lite?: boolean; env?: Record<string, string | undefined> };
  /** Stop the mismatched CLI (and close a workspace created by this run) when the startup screen
   *  shows a different model than declared, leaving the seat stopped rather than running unnamed. */
  stopOnModelMismatch?: true;
};

/** Runs a plan. Steps carry the operation beside the command the dry run prints. */
/** How often, and how far apart, the pane is proven again after a Codex conversation wait when
 *  a reading that can settle failed: about two seconds in all. */
const POST_WAIT_REPROOF_TRIES = 4;
const POST_WAIT_REPROOF_MS = 500;

/** How long a seat with no first turn is given for its inbox server to answer before the launch
 *  says it is still starting. */
const INBOX_WAIT_MS = 10_000;
const INBOX_POLL_MS = 100;

/** How often a Codex pane's prompt is peeked at between two idle polls. */
const IDLE_PEEK_MS = 200;

/** Whether this launch's own inbox server is up: a live listener for the seat, written at or
 *  after `since` (a marker from the seat's previous process is not this launch's). */
function inboxListenerUp(root: string, session: string, seat: string, since: number): boolean {
  const read = inboxLive(seatDropDir(root, session, seat), root, session, seat);
  return read.live && Date.parse(read.listener.ts) >= since;
}

/** Waits on the launch's own clock and sleep. A clock that does not move ends the wait, as it
 *  ends the idle wait: the launch says the seat is still starting rather than hang on it. */
async function awaitInboxListener(
  root: string,
  session: string,
  seat: string,
  since: number,
  stop: () => boolean,
  now: () => number,
  sleep: (ms: number) => Promise<unknown>,
): Promise<boolean> {
  const deadline = now() + INBOX_WAIT_MS;
  for (;;) {
    if (inboxListenerUp(root, session, seat, since)) return true;
    if (stop() || now() >= deadline) return false;
    const before = now();
    await sleep(INBOX_POLL_MS);
    if (now() <= before) return false;
  }
}

export async function executePlan(
  steps: readonly Step[],
  session: string,
  source: Host,
  options?: ExecuteOptions,
): Promise<Report> {
  const baseHost = endpointCleanupHost(source, (seat, why) => {
    held = true;
    hold(seat, `${seat}: ${why}\n`);
  });
  // The intent is set only at an actual stop entry and undone on refusal. It also covers
  // endpoint cleanup that can disconnect the UI before the final process stop.
  const expect = (name: string, sessionName = session) => options?.exitStateDir ? expectSeatExit(options.exitStateDir, sessionName, name) : () => {};
  const records = (sessionName: string) => options?.exitStateDir
    ? readStateShared(options.exitStateDir).sessions[sessionName]?.seats ?? {}
    : baseHost.seatStates?.(sessionName) ?? {};
  const host: Host = {
    ...baseHost,
    closeWorkspace(sessionName, workspace) {
      const names = Object.entries(records(sessionName)).filter(([, record]) => record.workspace === workspace).map(([name]) => name);
      const undo = names.map(name => expect(name, sessionName));
      try { const closed = baseHost.closeWorkspace(sessionName, workspace); if (!closed) undo.forEach(run => run()); return closed; }
      catch (error) { undo.forEach(run => run()); throw error; }
    },
    ...(baseHost.endCli === undefined ? {} : { endCli: async (...args: Parameters<NonNullable<Host['endCli']>>) => {
      const undo = expect(args[2], args[0]);
      try { const result = await baseHost.endCli!(...args); if (!result.ok) undo(); return result; }
      catch (error) { undo(); throw error; }
    } }),
    stopSession(sessionName) {
      const undo = Object.keys(records(sessionName)).map(name => expect(name, sessionName));
      try { const stopped = baseHost.stopSession(sessionName); if (!stopped) undo.forEach(run => run()); return stopped; }
      catch (error) { undo.forEach(run => run()); throw error; }
    },
  };
  const concurrency = Math.max(1, options?.concurrency ?? 1);
  const parallel = concurrency > 1;
  const closing = options?.isClosing ?? (() => false);
  const places = new Map<string, Place>();
  const dropped = new Set<string>();
  // Seats whose launch preconditions (machine load, ceilings) were checked before their CLI was
  // exited or their old workspace closed, including orphan cleanup. The launch that follows
  // does not ask again: a
  // load reading that crossed in the seconds between would leave the seat a bare shell, half
  // stopped. A seat is either refused while it still runs, or relaunched.
  const allowedBeforeExit = new Set<string>();
  const allowLaunch = (seat: string): string | null => (allowedBeforeExit.has(seat) ? null : host.allow(seat));
  /** The launch preconditions, asked before a step that stops the seat's running CLI. A refusal
   *  leaves the seat running as it is, out of this run; nothing is typed or closed. */
  // The state folder a seat's managed Codex launch in this plan starts its endpoint under: its
  // preconditions are read before the exit too, so an endpoint that could not start is found
  // while the old CLI still runs.
  const managedEndpointDir = new Map<string, string>();
  for (const step of steps) {
    const op = step.do;
    if (op !== undefined && op.do === 'launch' && op.seat && op.codexEndpoint !== undefined) managedEndpointDir.set(op.seat, op.codexEndpoint.dir);
  }
  const allowBeforeExit = (seat: string, unchanged = 'left running, nothing typed'): boolean => {
    if (allowedBeforeExit.has(seat)) return true;
    const endpointDir = managedEndpointDir.get(seat);
    const why = host.allow(seat)
      ?? (endpointDir === undefined || host.codexEndpointProblem === undefined
        ? null
        : host.codexEndpointProblem({ dir: endpointDir, session, seat }));
    if (why) {
      if (restoreSeatNames.has(seat)) held = true;
      dropped.add(seat);
      final(seat, { kind: 'left out', reason: `${why}; ${unchanged}` });
      return false;
    }
    allowedBeforeExit.add(seat);
    return true;
  };
  // A recipe that cannot carry the channel can declare a plan-time notice. Runtime
  // configuration refusals stop the launch and never enter this fallback.
  const channelAside = new Map<string, string>();
  const noteChannelAside = (seat: string, notice: string) => {
    if (channelAside.has(seat)) return;
    channelAside.set(seat, notice);
    host.say(`${seat}: ${notice}\n`);
    host.log(seat, notice);
  };
  const invalidStart = new Set<string>();
  const launches = new Map(steps.flatMap(step => step.do?.do === 'launch' ? [[step.do.seat, step.do] as const] : []));
  const startProblem = (op: Extract<Op, { do: 'launch' }>): string | null => {
    if (op.cli === 'claude-code' && op.cwd !== undefined && (op.channel !== undefined || op.channelNotice !== undefined)) {
      const foreign = foreignChannelPairProblem(op.cwd, op.seat);
      if (foreign !== null) return foreign;
    }
    const problem = op.ownStartFolder === undefined ? null : ownStartFolderProblem(op.ownStartFolder);
    return problem ?? (op.grokSandbox === undefined ? null :
      grokStartFolderProblem(op.cwd ?? '', op.grokSandbox, op.ownStartFolder?.lobby));
  };
  // Seats whose launch line carried their rules line as the CLI's initial prompt: their rules
  // file was written before the launch, and nothing is ever typed (0.5.9).
  const rulesAtLaunch = new Set<string>();
  /** When this run launched a seat on standing rules: its inbox listener must be newer. */
  const launchStarts = new Map<string, number>();
  /** Seats whose thread this run started with their standing instructions. */
  const standingThreads = new Map<string, { url: string; threadId: string; prompted: boolean }>();
  const logged = new Set<string>();
  let serverFailed = false;
  let watchFailed = false;
  // The Bus this run started or found already answering. A stray Bus workspace closes only
  // once this is true, so a failed start never leaves the team with no Bus at all.
  let busLive = false;
  // A stale watch that was not confirmed gone suppresses the replacement's workspace and pane
  // command: the run holds instead of leaving two watches on the route.
  let watchHeld = false;
  let held = false;
  let sessionLeft = false;
  let abort = false;
  // `q` (and Ctrl-C, which is the same): the run stops cleanly after the loop — what this
  // invocation created is closed, and every seat without a final record gets one (§3).
  let stopped = false;
  /** The seats that reached ready in this run: the stop pass never closes one. */
  const ready = new Set<string>();
  /** seat -> what this run created for it: the workspace the stop pass closes, and the seat's
   *  own repair line (`relaunchRepair`), for a refusal that leaves its record behind. */
  const created = new Map<string, { workspace: string; repairLine: string }>();
  /** Seats whose workspace this run closed: no path closes one twice. */
  const closed = new Set<string>();
  /** Whether this run started the session: only then may `q` stop it. */
  let createdSession = false;
  // Restore bookkeeping, only read when the caller passed `restoreSeats`. A seat is repaired
  // only when `finishReady` ran for it; a working skip and a proven-restored survivor are
  // tracked where they are decided, and a refusal's own words are the final record's.
  const finalReady = new Set<string>();
  const leftOutReasons = new Map<string, string>();
  const namingFailures = new Map<string, string>();
  const exitedToShell = new Set<string>();
  const modelMismatches = new Set<string>();
  const skippedWorking = new Set<string>();
  const provedRestored = new Set<string>();
  /** The seats this run is restoring, when the caller named them. A plan-time refusal is held
   *  only for one of these: an ordinary launch already reports the left-out seat, while a
   *  refused restore would otherwise end zero with the seat's stale record untouched. */
  const restoreSeatNames = new Set((options?.restoreSeats ?? []).map((seat) => seat.name));

  // Concurrent seats polling at the same timestamp share one sleep call, so virtual clocks
  // and real timers advance once per poll interval rather than once per concurrent seat.
  const sleepAt = new Map<string, Promise<void>>();
  const sharedSleep = (ms: number): Promise<void> => {
    if (!parallel) return host.sleep(ms);
    const key = `${host.now()}:${ms}`;
    const existing = sleepAt.get(key);
    if (existing) return existing;
    const promise = host.sleep(ms).finally(() => sleepAt.delete(key));
    sleepAt.set(key, promise);
    return promise;
  };

  // The idle wait's sleep on a Codex pane. Its evidence is calibrated to the two-second poll (three
  // shell readings, a second herdr reading), so the poll keeps that pace; this only ends the sleep
  // early once two peeks in a row read the prompt with the CLI in front, which the next poll then
  // takes as idle. A seat at its prompt no longer waits out the rest of a poll. One seat at a time
  // (a swap, a restart): a parallel launch keeps its seats on one shared poll.
  const sleepUntilPrompt = async (ms: number, pane: string, processNames: readonly string[]): Promise<void> => {
    const end = host.now() + ms;
    let seen = 0;
    for (;;) {
      const before = host.now();
      if (before >= end) return;
      await sharedSleep(Math.min(IDLE_PEEK_MS, end - before));
      if (stopped || closing() || host.now() <= before) return;
      const atPrompt = host.classify(session, pane, 'codex') === 'idle'
        && (host.shellBack?.(session, pane) ?? null) !== true
        && reportedLiveAgent(host.foreground?.(session, pane) ?? null, processNames);
      seen = atPrompt ? seen + 1 : 0;
      if (seen >= 2) return;
    }
  };

  let dialogOpen = 0;
  let dialogChain: Promise<void> = Promise.resolve();
  const lastProgress = new Map<string, ProgressState>();
  const reportProgress = (seat: string, state: ProgressState) => {
    lastProgress.set(seat, state);
    if (dialogOpen > 0) return;
    host.progress?.(seat, state);
  };

  type BufferedFinal = { clean: FinalRecord; what: string; rest: string; logSuffix: string };
  type SeatBuffer = {
    beforeSay: string[];
    settled?: BufferedFinal;
    afterSay: string[];
    done: boolean;
    flushed: boolean;
  };
  const outputOrder: string[] = [];
  const seatBuffers = new Map<string, SeatBuffer>();
  let flushCursor = 0;

  const ensureBuffer = (seat: string): SeatBuffer => {
    let buf = seatBuffers.get(seat);
    if (!buf) {
      buf = { beforeSay: [], afterSay: [], done: false, flushed: false };
      seatBuffers.set(seat, buf);
      outputOrder.push(seat);
    }
    return buf;
  };

  const emitFinal = (seat: string, clean: FinalRecord, what: string, rest: string, logSuffix = '') => {
    if (host.final) {
      host.final(seat, clean);
      for (const line of rest.split('\n')) host.detail?.(line);
    } else host.say(`${seat}: ${what}\n${rest}`);
    host.log(seat, `${what}${logSuffix}`);
  };

  const flushSettled = () => {
    if (!parallel || dialogOpen > 0) return;
    let flushedAny = false;
    while (flushCursor < outputOrder.length) {
      const seat = outputOrder[flushCursor]!;
      const buf = seatBuffers.get(seat);
      if (!buf || (!buf.settled && !buf.done)) break;
      for (const line of buf.beforeSay) host.say(line);
      buf.beforeSay.length = 0;
      if (buf.settled) {
        emitFinal(seat, buf.settled.clean, buf.settled.what, buf.settled.rest, buf.settled.logSuffix);
        flushedAny = true;
      }
      for (const line of buf.afterSay) host.say(line);
      buf.afterSay.length = 0;
      buf.flushed = true;
      flushCursor++;
    }
    if (flushedAny && dialogOpen === 0) {
      for (let i = flushCursor; i < outputOrder.length; i++) {
        const nextSeat = outputOrder[i]!;
        const state = lastProgress.get(nextSeat);
        if (state) {
          host.progress?.(nextSeat, state);
          break;
        }
      }
    }
  };

  const sayForSeat = (seat: string | undefined, line: string) => {
    if (!parallel || !seat) {
      host.say(line);
      return;
    }
    const buf = ensureBuffer(seat);
    if (buf.flushed) host.say(line);
    else if (buf.settled) buf.afterSay.push(line);
    else buf.beforeSay.push(line);
  };

  const withDialogLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = dialogChain;
    let release!: () => void;
    dialogChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    dialogOpen++;
    try {
      return await fn();
    } finally {
      dialogOpen--;
      release();
      flushSettled();
    }
  };

  // The reading is what is logged: screen text may follow it on the terminal (`detail`), and
  // never reaches the log file. `down`'s records keep this line exactly.
  const finish = (seat: string, what: string, detail = '') => {
    if (logged.has(seat)) return;
    logged.add(seat);
    host.say(`${seat}: ${what}\n${detail}`);
    host.log(seat, what);
  };

  // The lines a run says about a seat between its line's first draw and its final record are
  // held and said right after the record: while a seat's line is provisional, that line is the
  // only one open on the terminal.
  const pending = new Map<string, string[]>();
  const hold = (seat: string, line: string) => {
    const lines = pending.get(seat);
    if (lines) lines.push(line);
    else pending.set(seat, [line]);
  };
  const release = (seat: string): string => {
    const lines = (pending.get(seat) ?? []).join('');
    pending.delete(seat);
    return lines;
  };

  // A seat's one final record: the record line, then its detail lines on stderr, one writer call
  // each. The record is cleaned once here, before the log and the writer both take it, so the log
  // line and the terminal line are the same cleaned words; the writer cleans again at its own
  // boundary. A host without `final` (no `up` or `add` record path reaches it) says the record's
  // own words as one line. The log's line is the record's words, with one exception: §7 writes
  // the stopped-cleanly record's log line as `<seat>: stopped cleanly`, without the `left out:`
  // the terminal line and §3's record keep.
  const final = (seat: string, given: FinalRecord, detail = '', logSuffix = '') => {
    if (logged.has(seat)) return;
    logged.add(seat);
    lastProgress.delete(seat);
    // A seat this run ended for its relaunch and then did not launch is down because of this run:
    // that is said in so many words, with the way back, never as an ordinary skip. One whose line
    // did run (a timeout, a dialog) may well be running, and keeps its own record.
    const why = ranLines.has(seat) ? undefined : relaunched.get(seat);
    const record: FinalRecord = given.kind === 'left out' && (why === 'own-line' || why === 'endpoint' || why === 'drift')
      ? { ...given, reason: `its CLI was ended for the relaunch, and the relaunch did not run: ${given.reason}; the seat is not running — restart it: team restart ${seat}` }
      : given;
    if (record !== given) host.log(seat, record.kind === 'left out' ? record.reason : '');
    const clean = cleanRecord(record);
    // The restore bucket reads what the run settled on: ready seats are survivors (or repairs,
    // decided by `finishReady`), and every other record carries the words a refusal is said in.
    if (clean.kind === 'ready') finalReady.add(seat);
    else if (clean.kind === 'left out') leftOutReasons.set(seat, clean.reason);
    else leftOutReasons.set(seat, `waiting for the owner (${clean.classification})`);
    const what = clean.kind === 'left out' && clean.reason === 'stopped cleanly' ? 'stopped cleanly' : recordWhat(clean);
    const rest = detail + release(seat);
    if (!parallel) {
      emitFinal(seat, clean, what, rest, logSuffix);
      return;
    }
    const buf = ensureBuffer(seat);
    buf.settled = { clean, what, rest, logSuffix };
    flushSettled();
  };

  /** A seat this run will not touch again, left exactly as it is, with its record said. */
  const leftOut = (seat: string, reason: string, detail = ''): 'settled' => {
    held = true;
    dropped.add(seat);
    final(seat, { kind: 'left out', reason }, detail);
    return 'settled';
  };

  const guardRestore = (seat: string): boolean => {
    if (options?.restoreGuard === undefined) return true;
    if (invalidStart.has(seat)) return false;
    const problem = options.restoreGuard(seat);
    if (problem === null) return true;
    invalidStart.add(seat);
    leftOut(seat, problem);
    return false;
  };

  const guardStart = (op: Extract<Op, { do: 'launch' }>): boolean => {
    if (!guardRestore(op.seat)) return false;
    const problem = startProblem(op);
    if (problem === null) return true;
    invalidStart.add(op.seat);
    leftOut(op.seat, problem);
    return false;
  };

  const dropRecord = (seat: string): boolean => {
    if (!guardRestore(seat)) return false;
    if (host.drop(seat)) return true;
    leftOut(seat, 'its endpoint was not stopped; its launch record was kept');
    return false;
  };

  /** A pause's outcome, become this run's final record or its continuation into the seat's
   *  ordinary steps. `stopped` carries `q` out to the pass after the loop. */
  const settle = (seat: string, result: PauseResult): 'idle' | 'settled' => {
    switch (result.kind) {
      case 'idle':
        return 'idle';
      case 'ready':
        ready.add(seat);
        final(seat, { kind: 'ready' }, result.detail);
        return 'settled';
      case 'skipped':
        // The pause closed the workspace itself, without input, and cleared the state.
        closed.add(seat);
        dropped.add(seat);
        final(seat, { kind: 'left out', reason: 'skipped by owner' });
        return 'settled';
      case 'stopped':
        stopped = true;
        abort = true;
        return 'settled';
      default:
        // A fail-closed refusal, or a close that did not happen: the seat keeps its state,
        // and nothing may claim a close that did not happen.
        return leftOut(seat, result.reason, result.detail);
    }
  };

  // A seat whose pane no longer held the process team launched is closed without input and
  // launched again; it is ready when it reaches its prompt, and the detail says why it was
  // launched. Any other end of that seat keeps its own record, and the close is what the plan
  // and the state already show.
  const relaunched = new Map<string, 'gone' | 'replaced' | 'drift' | 'own-line' | 'endpoint'>();
  // The seats whose pane took their launch line in this run.
  const ranLines = new Set<string>();
  // The conversation id each launch is known to carry: the `--session-id` it minted, or the id its
  // line resumes. The seat state records it (and the registry's reach from it), so the next
  // relaunch can resume it when herdr's reading after the launch has none (herdr's reading, when present, wins).
  const launchSessions = new Map<string, string>();
  // The line each seat's pane actually ran this run, read again when its resume fails on screen.
  const launchedCommands = new Map<string, string>();
  const grokSettingsChecks = new Map<string, () => string | null>();
  const gitIdentities = new Map<string, GitIdentityLaunch>();
  const typedCommands = new Map<string, string>();
  const seatTemps = new Map<string, string>();
  const submittedLine = (seat: string, command: string): string | null => {
    const binding = gitIdentities.get(seat);
    const tempDir = seatTemps.get(seat);
    const line = tempDir === undefined ? command : withSeatTemp(command, tempDir);
    const submitted = binding === undefined ? line : withGitIdentity(line, binding);
    if (submitted !== null && (binding !== undefined || tempDir !== undefined)) typedCommands.set(seat, submitted);
    return submitted;
  };
  // The seats whose launch this run ran in their own recorded pane (item 7's relaunch). The
  // idle wait that follows reads the line it typed for submission, gives a line still sitting
  // at the prompt one more guarded Enter, and takes its end from the foreground.
  const reusedPanes = new Set<string>();
  // The shell selected at creation or when an existing pane was proven. Once a line
  // is submitted, a retry must return to that shell at the same birth.
  const launchShells = new Map<string, LaunchShell>();
  const grokSubmissions = new Map<string, GrokSubmission>();
  const bornOf = (pid: number): number | null => (host.processStartOf ?? processStartOf)(pid);
  const keepShell = (seat: string, shell: number, born = bornOf(shell)): void => {
    launchShells.set(seat, { shell, born });
  };
  /** Why no launch line may be typed into a pane whose CLI was there before, or null: its own shell
   *  alone, the same one at the same birth, at a proven empty prompt with the process read after it. */
  const shellTakesNoLine = (seat: string, pane: string): string | null => {
    const kept = launchShells.get(seat);
    let latestProcesses: ReturnType<NonNullable<typeof host.processInfo>> = null;
    const own = (): string | null => {
      const now = host.processInfo?.(session, pane) ?? null;
      latestProcesses = now;
      if (now === null) return 'could not be read';
      if (!paneHoldsOnlyShell(now)) return 'has a process in front of it';
      if (kept !== undefined && now.shell !== kept.shell) return 'is not the shell its CLI exited to';
      if (kept === undefined) return null;
      const born = bornOf(now.shell);
      // A first birth read that failed is taken again here, and pinned: from then on it must stand.
      if (kept.born === null) kept.born = born;
      return born !== kept.born ? 'is not the shell its CLI exited to' : null;
    };
    const before = own();
    if (before !== null) return before;
    const frame = host.paneText?.(session, pane) ?? null;
    const cwd = host.paneCwd?.(session, pane) ?? null;
    if (!bareShellEmptyPrompt(frame, undefined, cwd, undefined, latestProcesses)) {
      const marker = frame === null ? null : matchedAgentMarker(frame, undefined, cwd);
      return marker !== null ? `shows an agent screen (matched ${marker}), not a shell prompt` : 'is not at a proven empty prompt';
    }
    return own();
  };
  type LineRefusal = { why: string; shell?: true };
  const launchRefusalText = (seat: string, pane: string, refusal: LineRefusal): string => refusal.shell === true
    ? `its shell in pane ${pane} ${refusal.why}, so nothing was typed there; clear it, then team restart ${seat}`
    : refusal.why;
  const sendLaunchLine = async (seat: string, pane: string, command: string, sessionId: string | undefined, checkLease?: () => void): Promise<LineRefusal | null> => {
    let submittedLineText = submittedLine(seat, command);
    if (submittedLineText === null) return { why: 'its final launch line cannot be bound to the entity GitHub identity; nothing typed' };
    const reused = reusedPanes.has(seat);
    const launch = launches.get(seat);
    let submission: GrokSubmission | null = null;
    let sentShell: LaunchShell | undefined;
    let beforeSendRefusal: string | null = null;
    const beforeSend = (shell: number, born: number): string | null => {
      const grokSettingsProblem = grokSettingsChecks.get(seat)?.() ?? null;
      if (grokSettingsProblem !== null) {
        beforeSendRefusal = grokSettingsProblem;
        return grokSettingsProblem;
      }
      sentShell = { shell, born };
      if (host.grokProcesses !== undefined && launch?.grokSandbox !== undefined && launch.cwd !== undefined) {
        submission = grokSubmission(shell, launch.cwd, launch.grokSandbox.profile, sessionId, host.grokProcesses);
      }
      return null;
    };
    const refusal = (): LineRefusal | null => {
      if (stopped || closing() || !guardRestore(seat)) return { why: 'its launch was stopped before the line was typed' };
      const launchProblem = options?.beforeLaunchLine?.(seat, pane, command) ?? null;
      if (launchProblem !== null) return { why: launchProblem };
      const grokSettingsProblem = grokSettingsChecks.get(seat)?.() ?? null;
      if (grokSettingsProblem !== null) return { why: grokSettingsProblem };
      try { checkLease?.(); } catch { return { why: 'its channel lease was no longer current' }; }
      if (launch?.cli === 'claude-code' && launch.cwd !== undefined && (launch.channel !== undefined || launch.channelNotice !== undefined)) {
        const foreign = foreignChannelPairProblem(launch.cwd, seat);
        if (foreign !== null) return { why: foreign };
      }
      return null;
    };
    if (host.seatLaunch === undefined) {
      const refused = refusal();
      if (refused !== null) return refused;
      const why = reused ? shellTakesNoLine(seat, pane) : null;
      if (why !== null) return { why, shell: true };
      if (!host.paneRun(session, pane, submittedLineText, reused || undefined)) {
        return { why: `the terminal host did not take the line in pane ${pane}${reused ? `, so nothing was typed there; team restart ${seat}` : ''}` };
      }
    } else {
      let expected = launchShells.get(seat);
      if (expected === undefined && !(created.has(seat) && places.get(seat)?.pane === pane)) {
        // A launched seat with no live agent may have no create step or explicit reuse step.
        // The saved shell and workspace must identify it before sending a line there again.
        const held = host.seatStates?.(session)?.[seat];
        const agents = host.agentList?.(session) ?? null;
        if (held?.pane !== pane || held.workspace === undefined || held.pane_shell === undefined
          || held.pane_shell_start === undefined || agents === null
          || agents.some((agent) => agent.pane === pane && agent.name !== null && agent.name !== seat)
          || host.workspacePanes?.(session, held.workspace)?.includes(pane) !== true) {
          return { why: `the pane ${pane} is not proven to belong to this seat` };
        }
        expected = { shell: held.pane_shell, born: held.pane_shell_start };
      }
      const tries = reused ? SHELL_PROOF_TRIES : 1 + Math.ceil(PANE_RUN_PROMPT_WAIT_MS / SHELL_PROOF_MS);
      let watchedExit = false;
      for (let attempt = 1; ; attempt++) {
        const refused = refusal();
        if (refused !== null) return refused;
        if (options?.exitStateDir !== undefined && !watchedExit) {
          if (!paneHoldsOnlyShell(host.processInfo?.(session, pane, true))) {
            if (attempt < tries) { await host.sleep(SHELL_PROOF_MS); continue; }
            return { why: 'the exit recorder cannot prove an empty launch shell', shell: true };
          }
          try {
            const watch = prepareExitWatch(options.exitStateDir, session, seat, pane, launch?.cli ?? '', command);
            submittedLineText = withExitReturn(submittedLineText!, { dir: options.exitStateDir, session, seat, pane, ...watch });
            typedCommands.set(seat, submittedLineText);
            watchedExit = true;
          } catch (error) { return { why: `the exit recorder could not be prepared: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        beforeSendRefusal = null;
        const sent = host.seatLaunch(session, pane, submittedLineText, expected, beforeSend);
        if (sent.sent) break;
        if (beforeSendRefusal !== null) return { why: beforeSendRefusal };
        if (!sent.retry || attempt >= tries) {
          return { why: sent.why, shell: true };
        }
        await host.sleep(SHELL_PROOF_MS);
      }
      if (sentShell !== undefined) {
        launchShells.set(seat, sentShell);
        submittedShells.add(seat);
      }
    }
    if (launch?.cli === 'grok' && host.grokProcesses !== undefined) {
      grokSubmissions.delete(seat);
      identities.delete(seat);
      if (submission !== null) grokSubmissions.set(seat, submission);
    }
    return null;
  };
  const grokInFront = (seat: string, pane: string, frame: string | null): LaunchedIdentity | null => {
    const submitted = grokSubmissions.get(seat);
    if (host.grokProcesses === undefined || submitted === undefined || frame === null || !grokLaunchFrame(frame, submitted)) return null;
    const processes = host.processInfo?.(session, pane, true) ?? null;
    const recorded = identities.get(seat);
    const grok = proveGrokProcess(processes, submitted, host.grokProcesses, recorded?.grok);
    if (grok === null) return null;
    const identity = recorded?.grok === undefined ? launchedIdentity(processes, bornOf) : recorded;
    return identity === null ? null : { ...identity, grok };
  };
  // A channel pair prepared before an in-place relaunch exits the CLI. The launch step uses
  // this lease; a relaunch that does not reach that launch releases it.
  const preparedChannels = new Map<string, ReturnType<typeof prepareChannelConfig>>();
  // The line each seat's record keeps when this run records it. A resolved launch stores the
  // plan's command. Every other launch stores the pinned recipe, never the expanded command.
  // A seat this run did not launch has no entry, so a later record keeps what an earlier launch wrote.
  const recordLines = new Map<string, string>();
  const restoreEndpoints = new Map<string, string>();
  const startedEndpoints = new Map<string, { dir: string; url: string }>();
  const turnAttachments = new Map<string, { pane: string; url: string }>();
  // A reading of the very pids the record already names never drops the CLI starts the record
  // holds (a launch's, or the restart rebind's `rebindRestartedSeats`): plan-time and re-tie
  // readings carry pids only, and the typed path's proof needs the starts beside them.
  const keptStarts = (seat: string, patch: Parameters<Host['record']>[1]): Parameters<Host['record']>[1] => {
    const next = patch.launched;
    if (next === undefined || next.cli_start !== undefined) return patch;
    const stored = host.seatStates?.(session)?.[seat]?.launched;
    if (stored?.cli_start === undefined || stored.shell !== next.shell || stored.cli.length !== next.cli.length
      || !stored.cli.every((pid, at) => next.cli[at] === pid)) return patch;
    return { ...patch, launched: { ...next, cli_start: [...stored.cli_start], ...(stored.cli_anchor === undefined ? {} : { cli_anchor: stored.cli_anchor }) } };
  };
  /** Writes the seat's record; false when the restore guard refused the seat, which leaves it
   *  out: a caller about to run a command stops there. */
  const recordSeat = (seat: string, patch: Parameters<Host['record']>[1], proved = false, keepProvenLaunch?: true): boolean => {
    // `proved`: the adoption's re-tie, written only after its own fresh proof that the recorded
    // pane holds this seat's own process; it touches no pane, so the restore guard does not hold it.
    if (!proved && !guardRestore(seat)) return false;
    const line = recordLines.get(seat);
    // The managed handoff hashes the predecessor recipe. Staging its channel must
    // not overwrite that recipe before the final handoff check validates it.
    const preparingManaged = options?.restoreConversation?.(seat) !== undefined && !ranLines.has(seat);
    const write = preparingManaged || line === undefined || patch.launch_line !== undefined ? keptStarts(seat, patch) : { ...keptStarts(seat, patch), launch_line: line };
    // Only this run's successfully submitted line may state the conversation's
    // launch context. Carry it with the proven session binding so deferred
    // registry publication cannot retain the preceding conversation's context.
    const launch = launches.get(seat);
    const context = ranLines.has(seat) && write.agent_session !== undefined
      && launchSessions.get(seat) === write.agent_session && launch?.conversationProvider !== undefined
      ? { id: write.agent_session, provider: launch.conversationProvider, auth_kind: launch.authKind ?? 'unknown' as const }
      : undefined;
    const recorded = context === undefined ? write : { ...write, conversation_launch: context };
    if (keepProvenLaunch === true) host.record(seat, recorded, true);
    else host.record(seat, recorded);
    return true;
  };
  // The seats this run launched: only a launch carries rules; a seat already running is never
  // typed into to give it them.
  const launchedThisRun = new Set<string>();
  // The seats whose development-channels dialog this run's wait has already answered: a second
  // showing in the same launch is never answered, and the wait stops at it as at any dialog.
  const freshFolders = new Map<string, FreshChannelFolder>();
  const codexFolders = new Map<string, CodexFolderProof>();
  const submittedShells = new Set<string>();
  const trustSelection = new Map<string, { proof: string; until: number; retried: boolean }>();
  const trustAnswered = new Set<string>();
  const codexTrustWait = new Map<string, { proof: string; until: number }>();
  const channelDialogAnswered = new Set<string>();
  const finishReady = (seat: string) => {
    ready.add(seat);
    const verdict = relaunched.get(seat);
    if (verdict === 'gone') {
      final(seat, { kind: 'ready' }, '  its pane held no CLI; closed without input and launched again\n');
    } else if (verdict === 'replaced') {
      final(seat, { kind: 'ready' }, '  its pane held a process team did not launch; closed without input and launched again\n');
    } else if (verdict === 'drift') {
      final(seat, { kind: 'ready' }, '  its model drifted; closed without input and launched again\n');
    } else if (verdict === 'own-line') {
      final(seat, { kind: 'ready' }, '  its pane held the bare restored CLI, not its launch line; exited in place and launched again in the same pane\n');
    } else if (verdict === 'endpoint') {
      final(seat, { kind: 'ready' }, '  its recorded Codex endpoint was not live; exited in place and launched again in the same pane\n');
    } else final(seat, { kind: 'ready' });
  };
  // The identity read after the idle prompt, to carry into every later record of the seat.
  const identities = new Map<string, LaunchedIdentity>();
  const liveSession = (seat: string, pane: string, cli: string): string | undefined => {
    const listed = host.agentList?.(session, options?.restoreConversation?.(seat) === undefined ? undefined : true)?.find((agent) => agent.pane === pane
      && (agent.name === null || agent.name === undefined || agent.name === seat));
    // A reading explicitly attributed to another CLI is never a resume id for this one. Herdr
    // names the agent by kind, which is not always the process name (`cursor` for
    // `cursor-agent`), so the kind is read as either the profile's cli or its process names.
    if (listed?.agent && !reportedAgentIsCli(listed.agent, cli, profileFor(cli)?.processNames ?? [])) return undefined;
    return listed?.session || undefined;
  };
  const laterLaunchSession = (seat: string, pane: string, cli: string): { agent_session?: string } => {
    // Only finish a launch this run owns. A later command finding a different live thread
    // must still refuse the mismatch rather than rewriting the record to make it agree.
    if (!launchedThisRun.has(seat)
      || seatProcessVerdict(identities.get(seat), host.processInfo?.(session, pane)) !== 'same') return {};
    const id = liveSession(seat, pane, cli);
    if (id === undefined || (options?.restoreConversation?.(seat) ?? id) !== id) return {};
    launchSessions.set(seat, id);
    return { agent_session: id };
  };

  // The display label may be shared. The seat's name is the only key; the watch has no seat.
  const place = (key: string, pane?: string, workspace?: string): Place | null => {
    const have = places.get(key);
    if (have) return have;
    if (!pane) return null;
    const made = { pane, workspace };
    places.set(key, made);
    return made;
  };

  /** The reads a waiting record's proof and its closes are made of: herdr's list, the pane's
   *  process, the workspaces with their labels, the session's recorded seats, the workspace's
   *  panes. Every one is read at the moment it is called — directly before the act it guards. */
  const waitingReads = (pane: string): WaitingReads & CloseReads => ({
    agents: () => host.agentList?.(session) ?? null,
    process: () => host.processInfo?.(session, pane) ?? null,
    workspaces: () => host.workspaces?.(session) ?? null,
    seats: () => host.seatStates?.(session) ?? null,
    workspacePanes: (workspace) => host.workspacePanes?.(session, workspace) ?? null,
  });

  /**
   * Answers Claude Code's development-channels dialog on a seat this run just launched, at most
   * once per seat (OD-20261112-03, delegated or owner): only with the host's answer on, only for a
   * claude-code line this run ran with the development-channels flag naming the team's inbox, only
   * on the seat's own pane — one the agent list can be read for and names for no other seat, with
   * the seat's CLI in front — and only when the screen is exactly that dialog for exactly that
   * channel. Enter confirms its marked first option. Every answer is logged; true when the key went.
   */
  const answerChannelDialog = async (seat: string, cli: string, pane: string, processNames: readonly string[]): Promise<boolean> => {
    if ((host.channelDialog ?? 'answer') !== 'answer' || cli !== 'claude-code') return false;
    const key = host.channelDialogKey ?? host.pressEnter;
    if (channelDialogAnswered.has(seat) || host.paneText === undefined || key === undefined) return false;
    const launched = launchedCommands.get(seat);
    if (launched === undefined || !channelLaunchEnabled(launched)) return false;
    const channel = teamInboxChannel();
    const text = host.paneText(session, pane);
    const block = readSeatBlock({ cli, screenText: text });
    if (!block.blocked || block.category !== 'dialog' || block.screen.kind !== 'question') return false;
    if (hasBlockingWallAbove(cli, text, /Loading development channels/i)) return false;
    if (!channelDialogFor(text, channel)) return false;
    const agents = host.agentList?.(session) ?? null;
    if (agents === null || agents.some((agent) => agent.pane === pane && agent.name !== null && agent.name !== seat)) return false;
    if (!reportedLiveAgent(host.foreground?.(session, pane) ?? null, processNames)) return false;
    if (!guardRestore(seat)) return false;
    channelDialogAnswered.add(seat);
    if (!(await key.call(host, session, pane))) {
      host.log(seat, `its development-channels dialog for ${channel} was not answered: the key was not sent`);
      return false;
    }
    host.log(seat, channelDialogAnswerLine(channel));
    hold(seat, `${seat}: ${channelDialogAnswerLine(channel)}\n`);
    return true;
  };

  const advanceFolderTrust = async (seat: string, pane: string, cli: string, processNames: readonly string[]): Promise<boolean> => {
    const codex = cli === 'codex';
    const folder = codex ? codexFolders.get(seat) : freshFolders.get(seat);
    const workspace = created.get(seat)?.workspace ?? (codex && reusedPanes.has(seat) ? launches.get(seat)?.workspace : undefined);
    const shell = launchShells.get(seat);
    if (folder === undefined || workspace === undefined || shell?.born == null
      || !launchedThisRun.has(seat) || host.pressEnter === undefined
      || (codex ? !submittedShells.has(seat) : (!host.trustFreshLobby || trustAnswered.has(seat)
        || reusedPanes.has(seat) || host.sendKey === undefined))) return false;
    const agents = host.agentList?.(session, true) ?? null;
    const panes = host.workspacePanes?.(session, workspace);
    if (agents === null || agents.some((agent) => agent.pane === pane && agent.name !== null && agent.name !== seat)
      || panes?.length !== 1 || panes[0] !== pane || host.paneCwd?.(session, pane) !== folder.path
      || !folder.intact() || !guardRestore(seat)) return false;
    const current = launchedIdentity(host.processInfo?.(session, pane, true), bornOf);
    if (current?.shell !== shell.shell || bornOf(shell.shell) !== shell.born || current.cli_start === undefined
      || current.cli_start.some((started) => started < shell.born!) || !reportedLiveAgent(host.foreground?.(session, pane) ?? null, processNames)) return false;
    const proof = JSON.stringify(current.cli.map((pid, at) => [pid, current.cli_start![at]]).sort((a, b) => a[0]! - b[0]!));
    const text = host.paneText?.(session, pane) ?? null;
    const block = readSeatBlock({ cli, screenText: text });
    if (!block.blocked || block.screen.kind !== 'trust') return false;
    if (hasBlockingWallAbove(cli, text, codex ? /^\s*Folder access\s*$/ : /^\s*Accessing workspace:\s*$/)) return false;
    const choice = freshFolderTrustChoice(text, folder.path, host.home, cli);
    if (codex) {
      if (choice !== 'trust') return false;
      const previous = codexTrustWait.get(seat);
      if (previous !== undefined) return previous.proof === proof && host.now() < previous.until;
      if (trustAnswered.has(seat)) return false;
      trustAnswered.add(seat);
      if (!(await host.pressEnter(session, pane))) return false;
      codexTrustWait.set(seat, { proof, until: host.now() + 2 * IDLE_POLL_MS });
      host.log(seat, 'confirmed Codex’s trust dialog for its verified TeamCLI seat folder');
      return true;
    }
    const selected = trustSelection.get(seat);
    if (selected !== undefined && selected.proof !== proof) return false;
    if (choice === 'exit') {
      const now = host.now();
      if (selected !== undefined) {
        if (now < selected.until) return true;
        if (selected.retried) return false;
      }
      // A pane may still show the old selection after herdr accepts the key, or the CLI may
      // ignore the first key during startup. Wait for a redraw, then retry only this exact box
      // on the same process, once. Enter still needs a fresh read of the marked Yes row.
      if (!host.sendKey?.(session, pane, 'down')) return false;
      trustSelection.set(seat, { proof, until: now + 2 * IDLE_POLL_MS, retried: selected !== undefined });
      return true;
    }
    if (selected === undefined || choice !== 'trust') return false;
    trustAnswered.add(seat);
    if (!(await host.pressEnter(session, pane))) return false;
    host.log(seat, 'confirmed Claude Code’s trust dialog for its new TeamCLI lobby folder');
    return true;
  };

  /** The identity a dialog is judged by, and the one a refused close writes back: the identity
   *  this run recorded when it launched the seat — its records' own, where an earlier run left
   *  one, else the read taken when the dialog was found. Read once, here, and never read again;
   *  the close's own fresh read of a changed process is never the identity kept. */
  const dialogIdentity = (seat: string, pane: string): LaunchedIdentity | undefined => {
    const recorded = identities.get(seat) ?? host.seatStates?.(session)?.[seat]?.launched;
    if (recorded) return recorded;
    // Only the launch this invocation submitted may gain new birth/anchor proof.
    // A dialog often arrives before recordIdle; without this capture its unnamed pane
    // later has pids but no birth proof, so restart must refuse it.
    const cli = launches.get(seat)?.cli ?? '';
    const live = launchedIdentity(host.processInfo?.(session, pane, true) ?? null,
      ranLines.has(seat) ? bornOf : undefined,
      ranLines.has(seat) ? { processNames: profileFor(cli)?.processNames ?? [], read: host.readProcess ?? readWithPs } : undefined) ?? undefined;
    if (live) identities.set(seat, live);
    return live;
  };

  /** A seat left behind by a close this run refused. Its waiting record — with the reading that
   *  stopped it — and the identity recorded at launch go back into its state, so the next `up`
   *  reads it as a waiting seat instead of adopting a pane it finds idle, or refusing the whole
   *  session over state that records none. The identity the close itself reads is never written:
   *  it is the changed process the close was refused for, and proves nothing. */
  const keepWaiting = (seat: string, here: Place, classification: Classification, launched?: LaunchedIdentity): void => {
    recordSeat(seat, {
      stage: 'launched',
      pane: here.pane,
      ...(here.workspace ? { workspace: here.workspace } : {}),
      ...(launched ? { launched } : {}),
      waiting: { state: 'waiting-owner', classification },
    });
  };

  /** The screen a close is judged on: a signed-out prompt counts as the box it is. */
  const closeKind = (pane: string, cli: string): ScreenKind => {
    const read = host.classify(session, pane, cli);
    return read === 'login' ? launchKind(stopReading(readScreen(cli, host.paneText?.(session, pane) ?? undefined)).kind) : read;
  };

  /** A fresh seat found at a dialog. `prompt` asks the owner; `keep` records the wait and
   *  leaves the seat out; `close-no-terminal` closes without input and says so. The identity is
   *  read once, here, and the close is judged against it; a close that is refused writes the
   *  seat's state back the way the next `up` can read it. */
  const atDialog = async (
    seat: string,
    here: Place,
    label: string,
    classification: Classification,
    identity: LaunchedIdentity | undefined,
    repairLine: string,
  ): Promise<'idle' | 'settled'> => {
    const dialog = host.dialog;
    // Read the pane once before any close so both named-dialog detection and the close excerpt
    // share the same reading; a failed read must never stop the close.
    let paneScreen: string | null = null;
    try {
      paneScreen = host.paneText?.(session, here.pane) ?? null;
    } catch {
      paneScreen = null;
    }
    // A dialog known by its words is named, with the owner's step. No key goes to it from here.
    const dialogCli = launches.get(seat)?.cli ?? '';
    const named = namedLaunchDialog(dialogCli, paneScreen)
      ?? (classification === 'login' ? signInStop(dialogCli) : null);
    const stoppedBy = named?.name ?? classification;
    const ownerStep = named === null ? '' : `  ${named.step}\n`;
    if (dialog?.mode === 'prompt') {
      if (named !== null) host.say(`${seat}: ${named.name}. ${named.step}\n`);
      return withDialogLock(async () => {
        if (stopped) return 'settled';
        return settle(
          seat,
          await dialog.run({
            seat,
            classification,
            ...(named === null ? {} : { dialogName: named.name }),
            pane: here.pane,
            label,
            repairLine,
            ...(here.workspace ? { workspace: here.workspace } : {}),
            ...(identity === undefined ? {} : { launched: identity }),
          }),
        );
      });
    }
    if (dialog?.mode === 'keep') {
      host.recordWaiting?.(seat, { state: 'waiting-owner', classification }, here.pane, here.workspace, identity);
      dropped.add(seat);
      final(seat, { kind: 'left out', reason: stoppedBy }, named === null ? `  a lead finishes it with \`team up\`\n` : ownerStep);
      return 'settled';
    }
    if (dialog?.mode === 'notice') {
      host.say('unattended runtime limit reached; continuing under the owner charter\n');
      return 'idle';
    }
    if (dialog?.mode === 'close-no-terminal') {
      // An owner whose stdin is not a terminal: the workspace is closed without input, and the
      // record says why. Nothing is read from stdin, and nothing is sent into the pane. The close
      // itself makes the stop pass's reads, directly before it: the workspace is the one herdr
      // returns for the seat's pane, holding that pane and no other seat's, and the pane's
      // process must still be the one read when the dialog was found — a pane whose process
      // changed is not closed, and neither is one with no identity to prove it by. A close that
      // cannot be proven leaves everything as it is — and, so the next `up` can read the seat,
      // writes its waiting record and the launch identity the close was judged by back.
      if (here.workspace) {
        const target = closeTarget(waitingReads(here.pane), { seat, pane: here.pane, workspace: here.workspace, repairLine, ...(identity ? { launched: identity } : {}) });
        if ('problem' in target) {
          keepWaiting(seat, here, classification, identity);
          return leftOut(seat, target.problem.reason, target.problem.detail);
        }
        if (!host.closeWorkspace(session, target.workspace)) {
          keepWaiting(seat, here, classification, identity);
          return leftOut(seat, `${classification}; its workspace did not close; left as it is`);
        }
      }
      if (!dropRecord(seat)) return 'settled';
      dropped.add(seat);
      if (here.workspace) {
        closed.add(seat);
        freshFolders.get(seat)?.rememberClosed(identity, here.pane);
      }
      const excerpt = paneScreen === null ? null : paneExcerpt(paneScreen, launchedCommands.get(seat) ?? '');
      const excerptDetail = excerpt === null ? '  pane unreadable\n' : excerpt;
      const excerptLog = excerpt === null
        ? '; pane unreadable'
        : excerpt === ''
          ? ''
          : `; pane: ${excerpt.trimEnd().split('\n').map((line) => line.replace(/^\s*\|\s?/, '')).join(' | ')}`;
      final(
        seat,
        { kind: 'left out', reason: `${stoppedBy} (no terminal for owner)` },
        `  its workspace was closed without input\n${excerptDetail}${ownerStep}`,
        excerptLog,
      );
      return 'settled';
    }
    return 'settled';
  };

  /** §5: a seat recorded waiting, resumed. Its recorded pane and workspace are reused — nothing
   *  is created for it — and its screen is read fresh. Only a pause, or an `add` or a
   *  terminal-less run, ever closes it, and only after its pane is verified to be the seat's. */
  const resumeWaiting = async (op: {
    seat: string;
    cli: string;
    label: string;
    pane: string;
    workspace?: string;
    record: WaitingRecord;
    launched?: LaunchedIdentity;
    repairLine: string;
  }): Promise<'idle' | 'settled'> => {
    const dialog = host.dialog;
    if (!dialog) {
      // No pause path at all (a host that predates it): nothing here may close or type into a
      // waiting seat, so it is left exactly as it is, record and all.
      return leftOut(op.seat, 'its waiting pane cannot be asked about; left as it is');
    }
    const lock = host.seatLock?.(op.seat);
    if (lock && 'held' in lock) return leftOut(op.seat, 'another command holds it; left as it is');
    let classification: Classification = op.record.classification;
    let named: NamedDialog | null = null;
    try {
      // The state is a hint of where to look, never an authority: the pane is proven this seat's
      // from fresh reads before anything acts on the record — nothing else's record names the
      // pane or the workspace, the multiplexer's agent is unnamed or this seat, the workspace
      // carries this seat's launch label, and the process is still the recorded one (`pause.ts`).
      const proof = {
        seat: op.seat,
        pane: op.pane,
        ...(op.workspace ? { workspace: op.workspace } : {}),
        label: op.label,
        repairLine: op.repairLine,
        ...(op.launched ? { launched: op.launched } : {}),
      };
      const problem = waitingProblem(waitingReads(op.pane), proof);
      if (problem) return leftOut(op.seat, problem.reason, problem.detail);
      const kind = host.classify(session, op.pane, op.cli);
      const back = host.shellBack?.(session, op.pane) ?? null;
      const cliSeen = reportedLiveAgent(host.foreground?.(session, op.pane) ?? null, profileFor(op.cli)?.processNames ?? []);
      if (back !== true && cliSeen && (kind === 'idle' || (kind === 'unknown' && unreadIdle(host.agentStatus?.(session, op.pane))))) {
        // The owner answered in the pane between runs: the seat carries on and finishes.
        host.clearWaiting?.(op.seat);
        return 'idle';
      }
      classification = kind === 'working' || kind === 'idle' ? op.record.classification : classificationOf(kind);
      if (op.record.state === 'waiting-owner' && kind !== 'working' && kind !== 'idle') {
        try { named = namedLaunchDialog(op.cli, host.paneText?.(session, op.pane) ?? null); }
        catch { /* an unreadable pane keeps its generic classification */ }
      }
      if (dialog.mode === 'keep') {
        host.recordWaiting?.(op.seat, { state: 'waiting-owner', classification }, op.pane, op.workspace);
        dropped.add(op.seat);
        final(op.seat, { kind: 'left out', reason: named?.name ?? classification }, `  a lead finishes it with \`team up\`\n`);
        return 'settled';
      }
      if (dialog.mode === 'notice') {
        host.say('unattended runtime limit reached; continuing under the owner charter\n');
        host.clearWaiting?.(op.seat);
        return 'idle';
      }
      if (dialog.mode === 'close-no-terminal') {
        // A resumed wait is not closed from a run with no terminal. The workspace stays, and
        // the record stays. A fresh launch that meets a dialog still closes, above.
        return leftOut(op.seat, 'a run with no terminal does not close a waiting seat; left as it is');
      }
    } finally {
      // §1: the lock is never held while the owner's key is waited for, nor across a poll. The
      // resume's fresh read was under it; the prompt below takes it again for each of open,
      // skip and close, through the pause's own `o`/`s`/`q` paths.
      if (lock && 'release' in lock) lock.release();
    }
    if (dialog.mode === 'prompt') {
      return withDialogLock(async () => {
        if (stopped) return 'settled';
        return settle(
          op.seat,
          await dialog.run({
            seat: op.seat,
            classification,
            ...(named === null ? {} : { dialogName: named.name }),
            pane: op.pane,
            label: op.label,
            repairLine: op.repairLine,
            ...(op.workspace ? { workspace: op.workspace } : {}),
            recorded: op.record,
            ...(op.launched === undefined ? {} : { launched: op.launched }),
          }),
        );
      });
    }
    return 'settled';
  };

  const retiredScratchChecked = new Set<string>();
  const runStep = async (step: Step, unitSeat?: string): Promise<void> => {
    const op = step.do;
    const seat = op && 'seat' in op ? op.seat : undefined;
    if (stopped) return;
    if (!parallel && abort) return;
    // The host is closing: no further seat is started. The stop pass below closes what this run
    // made and leaves every seat without a final record one of its own.
    if (closing()) {
      stopped = true;
      abort = true;
      return;
    }
    // The old workspace's close is the one step a settled seat still runs: it is planned after
    // everything that makes the seat ready, and it reads the seat's own record before closing.
    // A vacated workspace's sweep is the same kind of step, for a seat this run settled.
    const leftover = op?.do === 'close-leftover' || op?.do === 'sweep';
    if (seat && dropped.has(seat) && !leftover) return;
    if (seat && !retiredScratchChecked.has(seat)) {
      retiredScratchChecked.add(seat);
      const temp = launches.get(seat)?.seatTemp;
      if (temp !== undefined) {
        try { await awaitScratchRetirement(temp); }
        catch (error) { leftOut(seat, error instanceof Error ? error.message : String(error)); return; }
      }
    }
    // A seat settled ready during its idle wait — the owner answered its prompt with
    // `team answer` — has nothing left in the plan: a rename would overwrite the ready stage,
    // and a delivery would send the rules a second time while the first turn is still running.
    if (seat && ready.has(seat) && !leftover) return;
    // A path can change after planning or workspace creation. Check before the first write
    // for this seat, including inbox registration; a refused start also suppresses cleanup.
    if (seat && invalidStart.has(seat)) return;
    // A restore pass leaves a still-present recorded pane as the host restored it, with two
    // exceptions that type nothing, launch nothing and close nothing: the sidebar repaint
    // (`relabel`) and the adoption (`adopt`), which renames the pane back to its seat only after
    // its own fresh proof that the pane holds that seat. A host restart drops every pane's name
    // and sidebar line while keeping the pane, so without them a restored team came back unplaced.
    const paintsOnly = op?.do === 'relabel' || op?.do === 'adopt';
    if (seat && !paintsOnly && (step.kind !== 'skip' || (op?.do === 'record' && op.launched !== undefined)) && !guardRestore(seat)) return;
    const launch = seat === undefined ? undefined : launches.get(seat);
    if (launch !== undefined && !guardStart(launch)) return;

    if (step.kind === 'skip') {
      if (op?.do === 'record' && op.seat) {
        if (op.mailDirectory !== undefined) {
          if (!guardRestore(op.seat)) return;
          try { prepareSeatMailDirectory(op.mailDirectory, session, op.seat); }
          catch {
            held = true;
            final(op.seat, { kind: 'left out', reason: 'its private seat-state mail folder could not be proved; the running seat was left as it is' });
            return;
          }
        }
        if (op.held) held = true;
        if (op.launched) {
          recordSeat(op.seat, {
            stage: 'ready',
            ...(op.pane ? { pane: op.pane } : {}),
            ...(op.workspace ? { workspace: op.workspace } : {}),
            launched: op.launched,
            ...(op.agentSession ? { agent_session: op.agentSession } : {}),
            ...(op.channelDropped === true ? { channel_launch: false } : {}),
          });
        }
        final(op.seat, op.record, op.detail ?? '');
      } else if (op?.do === 'ready' && op.seat) {
        if (op.notice) hold(op.seat, `${op.seat}: ${op.notice}\n`);
        recordSeat(op.seat, { stage: 'ready', rules: op.rules });
        finishReady(op.seat);
      } else if (op?.do === 'refuse') {
        // The record carries the reason in words; the full finding — the start folder it names —
        // follows as the record's detail, on stderr alone. The seat's recorded state is left
        // exactly as it was; a restored seat's refusal also ends the run nonzero, because
        // nothing was repaired.
        if (restoreSeatNames.has(op.seat)) held = true;
        final(op.seat, { kind: 'left out', reason: `refused: ${op.why}` }, op.detail ? `  ${op.detail}\n` : '');
      } else if (op?.do === 'hold') {
        held = true;
        host.say(`${op.text}\n`);
        host.log('watch', op.text);
      } else sayForSeat(unitSeat, `  skip ${step.text}\n`);
      return;
    }
    if (!op) return;

    // A seat this run asked, whose exit could not be typed or confirmed, cannot be asked.
    // `--abandon` closes its workspace in this same run, the close a not-free seat gets at
    // planning. Without it the seat stays, and the line names that close.
    const unasked = (
      asked: { seat: string; closeUnasked?: boolean; workspace?: string; unasked?: string },
      heldLine: string,
      closedLine: string,
    ) => {
      if (asked.closeUnasked && asked.workspace) {
        if (!host.closeWorkspace(session, asked.workspace)) {
          held = true;
          finish(asked.seat, `${closedLine}; its workspace did not close`);
        } else {
          if (dropRecord(asked.seat)) finish(asked.seat, closedLine);
        }
      } else {
        held = true;
        finish(asked.seat, asked.unasked ? `${heldLine} (${asked.unasked})` : heldLine);
      }
      dropped.add(asked.seat);
    };

    switch (op.do) {
      case 'sidebar': {
        if (!host.applySidebar) break;
        const applied = host.applySidebar(op.rows, op.indicators, op.rowGap);
        if (applied.kind === 'refused') {
          held = true;
          abort = true;
          const tail =
            applied.restored === 'untouched'
              ? ' (the config was left untouched)'
              : applied.restored
                ? ' (the prior config was restored)'
                : ' (and the prior config could not be restored)';
          const what = `the terminal host's sidebar layout was refused: ${applied.reason}${tail}`;
          host.say(`sidebar: ${what}\n`);
          host.log('sidebar', what);
        }
        break;
      }
      case 'sidebar-reload': {
        if (!host.reloadSidebar) break;
        const reloaded = host.reloadSidebar(op.session);
        if (!reloaded.applied) {
          const what = `session ${op.session}: its sidebar config did not reload: ${reloaded.text}`;
          host.say(`sidebar: ${what}\n`);
          host.log('sidebar', what);
          break;
        }
        try {
          host.recordSidebarReload?.(op.session, op.rows, op.indicators);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          const what = `session ${op.session}: its sidebar reload was not recorded: ${reason}`;
          host.say(`sidebar: ${what}\n`);
          host.log('sidebar', what);
        }
        break;
      }
      case 'server': {
        if (!host.startServer(op.session)) {
          serverFailed = true;
          abort = true;
          host.say(`session ${op.session}: its server did not start\n`);
        } else createdSession = true;
        break;
      }
      case 'wait-session': {
        const up = await until(op.seconds, 1000, host, () => host.sessionUp(op.session) === true, sharedSleep, () => stopped || closing());
        if (!up) {
          // A closing host cancelled the wait: the session was simply not read again, and the
          // stop pass owns what this run made. It is not a server failure.
          if (closing()) {
            stopped = true;
            abort = true;
            break;
          }
          serverFailed = true;
          abort = true;
          host.say(`session ${op.session}: it was not running within ${op.seconds} s\n`);
        }
        break;
      }
      case 'create': {
        // The replacement watch's workspace is the one create with no seat. A stale watch that
        // was not confirmed gone leaves none: the next steps say why, and nothing sits in an
        // empty watch workspace beside a watch that is still there.
        if (!op.seat && watchHeld) break;
        // Before the allow and lobby checks, and before the workspace: the seat's line is drawn
        // whole, and nothing sits between the lobby's last look and the create it guards.
        if (op.seat) reportProgress(op.seat, 'launching');
        if (op.seat && op.notice) hold(op.seat, `${op.seat}: ${op.notice}\n`);
        if (op.seat) {
          const why = allowLaunch(op.seat);
          if (why) {
            if (restoreSeatNames.has(op.seat)) held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: why });
            break;
          }
        }
        if (op.seat && op.channel !== undefined && !channelAside.has(op.seat)) {
          const linkTarget = launches.get(op.seat)?.claudeSettingsLink?.targetPath;
          const configured = prepareChannelConfig(
            { ...op.channel, seat: op.seat, session, cwd: op.cwd, ...(linkTarget === undefined ? {} : { claudeSettingsTarget: linkTarget }) },
            { retry: host.trustFreshLobby === true },
          );
          if (!configured.ok) {
            leftOut(op.seat, `its channel could not be prepared: ${configured.reason}; nothing was launched`);
            break;
          } else {
            if (configured.freshFolder !== undefined) {
              freshFolders.set(op.seat, configured.freshFolder);
              preparedChannels.set(op.seat, configured);
            } else configured.lease.release();
          }
        }
        if (op.seat && op.channel !== undefined) {
          try { channelApprovalCommand(launches.get(op.seat)!.command, op.channel.root, session, op.seat, join(op.cwd, '.mcp.json')).check(); }
          catch (error) {
            const prepared = preparedChannels.get(op.seat);
            if (prepared?.ok) prepared.lease.release();
            preparedChannels.delete(op.seat);
            leftOut(op.seat, `its channel could not be prepared: ${error instanceof Error ? error.message : String(error)}; nothing was launched`);
            break;
          }
        }
        if (op.seat && op.codexFolder) {
          let stamp: FolderStamp | undefined;
          if (op.makeCodexFolder) {
            try {
              const parent = dirname(op.cwd);
              mkdirSync(parent, { recursive: true });
              if (realpathSync(parent) === parent) {
                mkdirSync(op.cwd, { mode: 0o700 });
                stamp = ownedCodexFolder(op.cwd) ?? undefined;
              }
            } catch { /* An existing or unproved folder never gains creation proof. */ }
          }
          const proof = host.codexTrustFolder?.(op.seat, op.cwd, stamp);
          if (proof) codexFolders.set(op.seat, proof);
        }
        if (op.seat && op.lobby && (op.channel === undefined || channelAside.has(op.seat))) {
          try {
            mkdirSync(op.cwd, { recursive: true, mode: 0o700 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
              dropped.add(op.seat);
              final(op.seat, { kind: 'left out', reason: 'its lobby folder could not be created' });
              break;
            }
          }
        }
        if (op.lobby && host.confirmLobby) {
          // The last look at the starting folder, with nothing between it and the create. The
          // host call takes a path, not a handle, so the multiplexer resolves the path itself:
          // that window is left, and the page says exactly which.
          const why = host.confirmLobby();
          if (why) {
            // The record (and the log) hold the reason in words; the folder the fuller sentence
            // names is stderr detail, under the record, for the owner's terminal alone.
            abort = true;
            if (op.seat) {
              dropped.add(op.seat);
              final(op.seat, { kind: 'left out', reason: why.reason }, `  ${why.detail}\n`);
            } else {
              watchFailed = true;
              host.say(`watch: ${why.reason}\n  ${why.detail}\n`);
              host.log('watch', why.reason);
            }
            break;
          }
        }
        if (op.seat && !guardRestore(op.seat)) break;
        if (op.seat && op.lobby) {
          // Last look immediately before createWorkspace, with nothing awaited in between.
          const lobbyRoot = basename(op.cwd) === op.seat ? dirname(op.cwd) : op.cwd;
          const folderError = verifySeatLobbyFolder(lobbyRoot, op.cwd, op.seat);
          if (folderError !== null) {
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: folderError });
            break;
          }
        }
        const made = host.createWorkspace(session, op.cwd, op.label);
        if (!made) {
          if (op.seat) {
            recordSeat(op.seat, { stage: 'launched' });
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: 'its workspace was not created; left at launched' });
          } else if ('bus' in op && op.bus) {
            host.say('bus: its workspace was not created; seats poll their inboxes\n');
            host.log('bus', 'its workspace was not created');
          } else {
            watchFailed = true;
            host.say('watch: its workspace was not created\n');
            host.log('watch', 'its workspace was not created');
          }
          break;
        }
        places.set(op.seat ?? op.label, made);
        if (op.seat) {
          created.set(op.seat, { workspace: made.workspace, repairLine: op.repairLine });
          // A seat whose earlier workspace was closed and then made again in the same run — a
          // repair followed by a create — is not "already closed": the stop pass must close
          // this new workspace too.
          closed.delete(op.seat);
          // The pane's own shell and its start instant are the identity a caller on this pane is
          // placed by before herdr names the agent in it: a seat's launch starts its MCP servers
          // during CLI boot, before any name exists (caller.ts). The shell outlives the CLI it
          // runs, and the start instant tells a reused pid from the same shell. Both are read
          // here, beside the create, and written with the pane record; a reading the host cannot
          // give writes neither, and placement then keeps the refusal it had. The pane is not
          // named here: herdr refuses a name on a pane with no effective agent, and an answer
          // nothing verified must never skip the rename step, which owns naming.
          const shell = host.processInfo?.(session, made.pane, true)?.shell ?? null;
          const shellStart = shell === null ? null : (host.processStartOf ?? processStartOf)(shell);
          if (shell === null) launchShells.delete(op.seat);
          else keepShell(op.seat, shell, shellStart);
          // A fresh workspace is a fresh seat: any waiting record named an older pane, and is
          // void here. Clearing it in the same write is what makes the whole-team repair
          // (`team down` then `team up`) clear the record the next `up` would otherwise resume.
          recordSeat(op.seat, {
            stage: 'launched',
            pane: made.pane,
            workspace: made.workspace,
            createdWorkspace: true,
            // The folder this workspace was made in, for every seat: the record of where it runs.
            start_cwd: op.cwd,
            waiting: null,
            ...(shell !== null ? { pane_shell: shell } : {}),
            ...(shellStart !== null ? { pane_shell_start: shellStart } : {}),
            ...(op.watcher ? { watcher: op.watcher } : {}),
          });
          host.running(op.seat);
        }
        break;
      }
      case 'launch': {
        reportProgress(op.seat, 'launching');
        // A Codex line that resumes a conversation runs only once no app-server it can collide
        // with still lists that conversation loaded (the TUI a relaunch or a restart just exited,
        // the seat's previous endpoint keep it about a minute; a resume inside that window opens
        // on "This conversation is open in another app", 17 Nov). The wait comes first, so every
        // reading below — the run's own stop, the pane, its workspace, its name, its process, the
        // start guard and the channel lease — is taken after it, immediately before the line.
        const resumedId = op.cli === 'codex' ? CODEX_RESUME_ID.exec(op.command)?.[1] : undefined;
        if (resumedId !== undefined && host.codexThreadFree !== undefined) {
          const free = await host.codexThreadFree(session, op.seat, resumedId);
          if (stopped || closing()) {
            stopped = true;
            abort = true;
            break;
          }
          if (!free.free) {
            held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: `its conversation is still held by another Codex app-server (${free.why}); nothing launched` });
            break;
          }
          // A pane the line would be typed into is proven again after the wait: still listed in
          // its workspace, named for no other seat, its own shell alone in front, and that shell
          // at an empty prompt (a line typed there meanwhile is never run over).
          // The place the line goes to, however it came to be: the plan's recorded pane, or the
          // workspace a create step made for this seat earlier in the run (review round 7).
          const target = place(op.seat, op.pane, op.workspace);
          if (target !== null) {
            const targetPane = target.pane;
            const targetSpace = target.workspace;
            const prove = (): { why: string | null; settles: boolean } => {
              const panesNow = targetSpace === undefined ? null : host.workspacePanes?.(session, targetSpace) ?? null;
              const agentsNow = host.agentList?.(session) ?? null;
              const processAfter = host.processInfo?.(session, targetPane) ?? null;
              if (targetSpace !== undefined && (panesNow === null || !panesNow.includes(targetPane))) {
                return { why: 'its pane is no longer listed in its workspace', settles: false };
              }
              if (agentsNow === null) return { why: 'its pane could not be checked against the agent list', settles: true };
              if (agentsNow.some((agent) => agent.pane === targetPane && agent.name !== null && agent.name !== op.seat)) {
                return { why: 'its pane is named for another seat', settles: false };
              }
              // A reading the host could not give is said as such, never as a process beside the
              // shell; both are read again below before the seat is left out.
              if (processAfter === null || processAfter.foreground.length === 0) {
                return { why: 'its pane\'s processes could not be read', settles: true };
              }
              if (!paneHoldsOnlyShell(processAfter)) return { why: 'its pane no longer holds only its shell', settles: true };
              if (!bareShellEmptyPrompt(host.paneText?.(session, targetPane) ?? null, undefined, host.paneCwd?.(session, targetPane) ?? null)) {
                return { why: 'its shell prompt is not empty', settles: true };
              }
              return { why: null, settles: false };
            };
            // One reading after a wait of up to two minutes, on a loaded host, left a seat out
            // whose fresh pane was a bare shell a moment later (a restart that launched nothing).
            // A reading that can settle — a process read, a foreground job finishing, the prompt
            // redrawing — is taken again a few times, briefly, before the seat is left out. A
            // pane gone from its workspace or named for another seat is final at once.
            let proof = prove();
            for (let attempt = 0; proof.why !== null && proof.settles && attempt < POST_WAIT_REPROOF_TRIES; attempt++) {
              await host.sleep(POST_WAIT_REPROOF_MS);
              proof = prove();
            }
            const why = proof.why;
            if (why !== null) {
              held = true;
              dropped.add(op.seat);
              final(op.seat, { kind: 'left out', reason: `${why} after the wait for its conversation; nothing launched` });
              break;
            }
          }
        }
        // A launch that reuses the seat's own recorded pane re-reads the pane and its workspace
        // immediately before anything is typed, and judges the process reading against the
        // identity the seat's record holds. Only a pane the workspace still lists and whose own
        // shell is the only process in front is launched in: a shell with another process beside
        // it is not a bare pane, whatever the `gone` verdict says. A pane back at the recorded
        // CLI is the seat's again: nothing launches, and the seat is not an error. A pane whose
        // process team cannot name, or that cannot be read, launches nothing and fails the run.
        // The agent list is read with the pane, and a pane the host names for another seat is
        // never typed into either — the launch line would land in that seat's pane.
        if (op.reuse !== undefined) {
          const panes = op.workspace === undefined ? null : host.workspacePanes?.(session, op.workspace) ?? null;
          const left = (reason: string, error: boolean) => {
            if (error) held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason });
          };
          if (panes === null) {
            left('its recorded workspace could not be read; nothing launched, nothing closed', true);
            break;
          }
          if (op.pane === undefined || !panes.includes(op.pane)) {
            left('its recorded pane is no longer listed in its recorded workspace; nothing launched, nothing closed', true);
            break;
          }
          // The agent list is read with the pane, and before the process: the process reading
          // stays the last one before the launch line, and the name read is one release older
          // than nothing at all. A list that cannot be read leaves the pane alone — the same
          // fail-closed reading a pane's own process gets.
          const agents = host.agentList?.(session) ?? null;
          const process = host.processInfo?.(session, op.pane, true) ?? null;
          const verdict = seatProcessVerdict(op.reuse, process);
          if (verdict === 'same') {
            provedRestored.add(op.seat);
            left("its pane is the seat's again; left as it is", false);
            break;
          }
          if (verdict === 'replaced') {
            left('the process in its pane is not the one team launched; nothing launched, nothing closed', true);
            break;
          }
          if (verdict === 'unknown') {
            left('its pane could not be read; nothing launched, nothing closed', true);
            break;
          }
          // `gone` only says the shell is in front, which is also true with a process beside it.
          // Only a pane whose own shell is the only process in front is a bare pane to type into.
          if (process === null || !paneHoldsOnlyShell(process)) {
            left('the process in its pane is not the one team launched; nothing launched, nothing closed', true);
            break;
          }
          if (agents === null) {
            left('its pane could not be checked against the agent list; nothing launched, nothing closed', true);
            break;
          }
          // The pane is never typed into while the host names another seat on it: the launch
          // line would land in that seat's pane.
          if (agents.some((agent) => agent.pane === op.pane && agent.name !== null && agent.name !== op.seat)) {
            left('its pane is named for another seat; nothing launched, nothing closed', true);
            break;
          }
          // `gone`: the seat's own pane is bare at its shell, and the launch line runs there.
          reusedPanes.add(op.seat);
          keepShell(op.seat, process.shell);
        }
        if (op.notice) {
          hold(op.seat, `${op.seat}: ${op.notice}\n`);
          // The plan's fallback placement is said once here, and `team.log` keeps the same
          // words: a seat that lacks its rules must be explainable after the scrollback is gone.
          host.log(op.seat, op.notice);
        }
        const why = allowLaunch(op.seat);
        if (why) {
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: why });
          break;
        }
        if (!guardStart(op)) break;
        if (op.cli === 'codex' && op.cwd !== undefined && !created.has(op.seat)) {
          const proof = host.codexTrustFolder?.(op.seat, op.cwd);
          if (proof) codexFolders.set(op.seat, proof);
        }
        if (op.channelNotice !== undefined) noteChannelAside(op.seat, op.channelNotice);
        const heldChannel = preparedChannels.get(op.seat);
        let channel: { ok: true; lease: { check(): void; release(): void } } | undefined;
        if (op.channel !== undefined && !channelAside.has(op.seat)) {
          const linkTarget = op.claudeSettingsLink?.targetPath;
          const prepared = heldChannel !== undefined ? heldChannel
            : op.cwd === undefined || !(created.has(op.seat) || reusedPanes.has(op.seat))
              ? { ok: false as const, reason: 'a Claude channel requires a fresh scoped workspace; restart the seat' }
              : prepareChannelConfig({ ...op.channel, seat: op.seat, session, cwd: op.cwd, ...(linkTarget === undefined ? {} : { claudeSettingsTarget: linkTarget }) });
          if (!prepared.ok) {
            leftOut(op.seat, `its channel could not be prepared: ${prepared.reason}; nothing was launched`);
            break;
          } else if (heldChannel?.ok && heldChannel.freshFolder !== undefined) {
            try {
              prepared.lease.check();
              channel = prepared;
            } catch (error) {
              freshFolders.delete(op.seat);
              prepared.lease.release();
              leftOut(op.seat, `its channel could not be prepared: ${error instanceof Error ? error.message : 'its channel lease was no longer current'}; nothing was launched`);
              break;
            }
          } else channel = prepared;
        }
        // Ensure the external Claude settings symlink is in place during preparation (lite only),
        // before inbox registration, TalkyAI join, or sending the CLI launch line.
        const liteForLink = op.claudeSettingsLink !== undefined
          && (options?.talkyCarrier?.lite ?? isLite({
            home: host.home,
            root: op.claudeSettingsLink.root,
            env: op.channel?.env ?? options?.talkyCarrier?.env,
          }));
        if (op.claudeSettingsLink !== undefined && liteForLink) {
          ensureClaudeSettingsSymlink(
            op.claudeSettingsLink.linkPath,
            op.claudeSettingsLink.targetPath,
            op.claudeSettingsLink.root,
          );
        }
        try {
        // The seat's inbox is registered before its command runs, in the folder the command
        // starts in, for the session this launch serves and from the team file it read, when it
        // read one. A refused registration is retried once — a CLI's own add can fail
        // transiently — and a refusal that stands leaves the seat out loudly: a seat running
        // with no inbox receives nothing at all, which is the defect, not the repair.
        if (op.cli !== undefined && op.cwd !== undefined) {
          const cli = op.cli;
          const cwd = op.cwd;
          const register = (): InboxRegistration | null | undefined =>
            host.registerInbox?.(cli, op.seat, cwd, session, op.teamFile);
          let inbox = register();
          if (inbox && !inbox.ok) inbox = register();
          if (inbox && !inbox.ok) {
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: `the team inbox was not registered: ${inbox.reason}` });
            break;
          }
          if (inbox?.ok && inbox.note !== undefined) {
            hold(op.seat, `${op.seat}: ${inbox.note}\n`);
            host.log(op.seat, inbox.note);
          }
        }
        if (op.projectBlockHooks !== undefined && op.cwd !== undefined) {
          const why = installVibeBlockHooks({ ...op.projectBlockHooks, cwd: op.cwd, session, seat: op.seat, home: host.home ?? homedir() });
          if (why !== null) {
            leftOut(op.seat, `its project block hooks could not be prepared: ${why}; nothing was launched`);
            break;
          }
        }
        if (!guardStart(op)) break;
        const here = place(op.seat, op.pane, op.workspace);
        // The rules line rides this launch: its file is written before anything starts, so the
        // CLI reads it on its first turn, and a file that cannot be written leaves the seat out
        // before a managed endpoint is started for it. Whether the launch carries the line is the
        // plan's own decision (`rulesCarried`), never a search of the built command: the line is
        // shell-quoted on it, and a profile with no launch prompt carries none at all.
        const rulesOp = steps
          .map((step) => step.do)
          .find((d): d is Extract<Op, { do: 'deliver' }> => d?.do === 'deliver' && d.seat === op.seat);
        if (here && rulesOp && host.deliverRules && op.rulesCarried === true) {
          const written = await host.deliverRules(
            session, here.pane, rulesOp.cli,
            { text: rulesOp.rules, path: rulesOp.path, line: rulesOp.line, seat: rulesOp.seat, writeOnly: true },
            rulesOp.seconds,
          );
          if (written !== true) {
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: typeof written === 'object' ? refusalReport(written) : 'its rules file was not written; nothing was launched' });
            break;
          }
          rulesAtLaunch.add(op.seat);
        }
        // The managed Codex endpoint is started here, after the seat was allowed and its inbox
        // registered: the plan's command stays the deterministic line a dry run prints, and the
        // attach is added only once an endpoint exists to attach to. A start that is not up
        // leaves the seat out. It does not append --no-daemon and continue. A line the plan
        // did not mark stays unmanaged and still launches on the line it had.
        if (!guardStart(op)) break;
        grokSettingsChecks.delete(op.seat);
        if (op.grokDenyByDefault === true) {
          if (op.ownStartFolder === undefined) {
            leftOut(op.seat, 'its deny-by-default settings have no guarded own start folder; nothing was launched');
            break;
          }
          const written = writeGrokDontAskSettings(op.ownStartFolder, undefined, { allowLocalGit: op.grokSandbox !== undefined });
          if (!written.ok) {
            leftOut(op.seat, `its deny-by-default settings file was not written and verified: ${written.why}; nothing was launched`);
            break;
          }
          grokSettingsChecks.set(op.seat, written.check);
          if (!guardStart(op)) break;
        }
        if (op.grokPushGuard !== undefined) {
          if (op.ownStartFolder === undefined) {
            leftOut(op.seat, 'its push-guard settings have no guarded own start folder; nothing was launched');
            break;
          }
          const hookCommand = grokPushGuardHookCommand(op.grokPushGuard, session, op.seat);
          if (hookCommand === null || hookCommand === FAILED_SEAT_GUARD) {
            leftOut(op.seat, 'its push-guard hook could not be prepared; nothing was launched');
            break;
          }
          const written = writeGrokPushGuardSettings(op.ownStartFolder, hookCommand);
          if (!written.ok) {
            leftOut(op.seat, `its push-guard settings file was not written and verified: ${written.why}; nothing was launched`);
            break;
          }
          grokSettingsChecks.set(op.seat, written.check);
          if (!guardStart(op)) break;
        }
        if (op.cursorCommandDeny !== undefined || op.cli === 'cursor' && op.seatTemp !== undefined) {
          if (op.ownStartFolder === undefined) {
            leftOut(op.seat, 'its command-deny policy has no guarded own start folder; nothing was launched');
            break;
          }
          const written = writeCursorCommandDeny(op.cursorCommandDeny ?? 'off', op.ownStartFolder, undefined,
            op.seatTemp === undefined ? {} : { scratch: op.seatTemp.path });
          if (!written.ok) {
            leftOut(op.seat, `its command-deny file was not written and verified: ${written.why}; nothing was launched`);
            break;
          }
          if (written.note !== undefined) { host.say(`${op.seat}: ${written.note}\n`); host.log(op.seat, written.note); }
          if (!guardStart(op)) break;
        }
        let tempDir: string | undefined;
        if (op.seatTemp !== undefined) {
          try {
            const seat = op.seat;
            tempDir = prepareSeatTemp(op.seatTemp, (line) => { host.say(`${seat}: ${line}\n`); host.log(seat, line); });
            seatTemps.set(op.seat, tempDir);
          } catch (error) {
            leftOut(op.seat, `its temporary folder was not prepared: ${error instanceof Error ? error.message : String(error)}; nothing was launched`);
            break;
          }
        }
        let command = channelAside.has(op.seat) ? withoutChannel(op.command) : op.command;
        let directoryGrants: LaunchDirectories | undefined;
        if (op.directoryAccess !== undefined) {
          for (const note of op.directoryAccess.notes ?? []) {
            hold(op.seat, `${op.seat}: ${note}\n`);
            host.log(op.seat, note);
          }
          let access = op.directoryAccess;
          if (op.cli === 'codex' && access.seatStateDir !== undefined) {
            try {
              const own = prepareSeatMailDirectory(access.seatStateDir, session, op.seat);
              access = { ...access, readWrite: [...access.readWrite, own] };
            } catch {
              leftOut(op.seat, 'its private seat-state mail folder could not be proved; nothing was launched');
              break;
            }
          }
          const grants = existingLaunchDirectories(access.home, access, tempDir);
          if (!grants.ok) {
            // Its current resolver refused this set: retire only this writer's old entries.
            const path = op.directoryAccess.settingsPath;
            const retired = op.cli !== 'claude-code' || path === undefined
              || grantCliHookDirectories(path, { readOnly: [], readWrite: [] }, op.directoryAccess.settingsBinding === undefined ? undefined
                : { ...op.directoryAccess.settingsBinding, refusedLocations: [...access.readOnly, ...access.readWrite] });
            leftOut(op.seat, `${grants.why}${retired ? '' : '; its previous directory grants could not be retired'}; nothing was launched`);
            break;
          }
          directoryGrants = grants.directories;
          if (op.cli === 'codex') {
            const placed = codexDirectoryCommand(command, grants.directories.readWrite, codexEndpointConfig(command));
            if (!placed.ok) { leftOut(op.seat, `${placed.why}; nothing was launched`); break; }
            command = placed.command;
          }
          if (op.cli === 'claude-code' && (op.directoryAccess.settingsPath !== undefined || grants.directories.readOnly.length > 0 || grants.directories.readWrite.length > 0)) {
            const path = op.directoryAccess.settingsPath;
            if (path === undefined) {
              const why = op.directoryAccess.settingsRefusal ?? 'no private generated settings file was installed';
              leftOut(op.seat, `its allowed directories could not be added to its private generated Claude settings (${why}); nothing was launched`);
              break;
            }
            const granted = grantCliHookDirectoriesWithReason(path, grants.directories, op.directoryAccess.settingsBinding);
            if (!granted.ok) {
              leftOut(op.seat, `its allowed directories could not be added to its private generated Claude settings (${granted.why}); nothing was launched`);
              break;
            }
          }
          // Codex workspace sandboxes and Grok's workspace profile already permit outside
          // reads. A vault is deliberately never added to their native writable-root lists.
          if (!guardStart(op)) break;
        }
        // Directory grants rewrite the generated settings file. Bind the final approval only
        // after that authorized write; every subsequent inode or byte change still refuses.
        let approval: ReturnType<typeof channelApprovalCommand> | undefined;
        if (channel !== undefined && op.channel !== undefined) {
          try {
            approval = channelApprovalCommand(command, op.channel.root, session, op.seat, op.cwd === undefined ? undefined : join(op.cwd, '.mcp.json'));
            command = approval.command;
          } catch (error) {
            leftOut(op.seat, `its channel could not be prepared: ${error instanceof Error ? error.message : String(error)}; nothing was launched`);
            break;
          }
        }
        let startedEndpoint = false;
        let attachedEndpoint = false;
        let turnUrl: string | undefined;
        turnAttachments.delete(op.seat);
        let endpointConfig: string[] | undefined;
        let freshFrom: string | undefined;
        let launch = { command, sessionId: undefined as string | undefined, notice: undefined as string | undefined };
        // The sandbox file and the managed endpoint belong to the file's own launch line.
        // A resolved argv already carries the profile's words; those two stays are the next
        // commit. Resume and the session mint still run: a resolved line is a seat launch.
        // A shipped launcher's resolved line carries its Grok sandbox and managed Codex endpoint
        // like a plain line (the plan names them only for those); a launcher file's does not.
        if (op.resolved !== true || op.grokSandbox !== undefined || op.codexEndpoint !== undefined) {
        // A Grok seat's sandbox profile is written before its command runs, the same place the
        // plan decided to name it. The profile is the seat's write wall, so a file that cannot
        // be written refuses the seat. Nothing is launched without it. The record names the
        // cause and the repair.
        if (op.grokSandbox !== undefined) {
          const extra = directoryGrants?.readWrite ?? (tempDir === undefined ? [] : [tempDir]);
          const settled = settleGrokSandbox(withGrokWorktreeGitGrants(
            op.grokSandbox,
            op.grokSandbox.denyScope?.home ?? host.home ?? homedir(),
            extra,
            op.directoryAccess?.worktreeContainers ?? [],
          ));
          if (!settled.ok) {
            leftOut(op.seat, settled.why);
            break;
          }
          const problem = startProblem({ ...op, grokSandbox: settled.sandbox });
          if (problem !== null) {
            invalidStart.add(op.seat);
            leftOut(op.seat, problem);
            break;
          }
          const written = writeGrokSandbox(settled.sandbox);
          if (!written.ok) {
            leftOut(op.seat, `its sandbox profile was not written: ${written.why}; nothing was launched. Repair the sandbox file, then launch the seat again`);
            break;
          }
          for (const warning of written.warnings ?? []) {
            hold(op.seat, `${op.seat}: ${warning}\n`);
            host.log(op.seat, warning);
          }
        }
        if (op.codexEndpoint !== undefined) {
          const effort = op.codexEndpoint.effort;
          const isolateThreads = op.codexEndpoint.threadIsolation === true;
          const isoHome = host.home ?? homedir();
          const isoRoot = op.codexEndpoint.root ?? op.standingRoot ?? op.cwd;
          let threadIsolation: { threadsFile: string } | undefined;
          if (isolateThreads) {
            if (isoRoot === undefined) {
              leftOut(op.seat, 'codex-thread-isolation requires a team root to prepare the seat thread allowlist; nothing was launched');
              break;
            }
            const seedIds: string[] = [];
            const resumeSeed = namedResumeTarget('codex', command);
            if (resumeSeed !== null && resumeSeed !== '') seedIds.push(resumeSeed);
            const stateSession = host.seatStates?.(session)?.[op.seat]?.agent_session;
            if (typeof stateSession === 'string' && stateSession.trim() !== '') seedIds.push(stateSession.trim());
            try {
              const threadsFile = recordSeatAllowedThreads(isoHome, isoRoot, session, op.seat, seedIds);
              threadIsolation = { threadsFile };
            } catch (error) {
              const why = error instanceof Error ? error.message : 'seat thread allowlist could not be prepared';
              leftOut(op.seat, `codex-thread-isolation failed closed: ${why}`);
              break;
            }
          }
          const config = codexEndpointStartConfig(command, op.desktopControl !== false, isolateThreads);
          const read = host.managedCodexEndpoint === undefined
            ? { kind: 'unmanaged' as const, why: 'this launch starts no managed Codex endpoint' }
            : await host.managedCodexEndpoint({ dir: op.codexEndpoint.dir, session, seat: op.seat, config, ...(tempDir === undefined ? {} : { tempDir }), ...(here ? { pane: here.pane } : {}), ...(op.cwd === undefined ? {} : { cwd: op.cwd }), ...(threadIsolation === undefined ? {} : { threadIsolation }) });
          if (read.kind === 'up') {
            if (isolateThreads && read.attachUrl === undefined) {
              if (read.started) host.stopManagedCodexEndpoint?.({ dir: op.codexEndpoint.dir, session, seat: op.seat });
              leftOut(op.seat, 'codex-thread-isolation requires attaching through the isolated per-seat relay; nothing was launched');
              break;
            }
            const model = codexLineModel(command);
            const threadId = namedResumeTarget('codex', command);
            if (effort !== undefined && /^[a-z]+$/.test(effort) && threadId !== null && threadId !== '') {
              const problem = await (host.resumeCodexEffort ?? resumeCodexEffort)({
                url: read.url,
                threadId,
                effort,
                ...(model === null ? {} : { model }),
                ...(op.cwd === undefined ? {} : { cwd: op.cwd }),
              });
              if (problem !== null) {
                const said = `${op.seat}: could not confirm effort ${effort} before attaching (${problem})`;
                hold(op.seat, `${said}\n`);
                host.log(op.seat, said);
              }
            }
            // A fresh seat's rules reach its thread over the endpoint's socket, and the TUI attaches
            // to that thread. If it cannot be started, the seat takes them as its first turn.
            let prompt: string | undefined;
            if (op.standingRules !== undefined) {
              const thread = await (host.standingThread ?? startStandingThread)({
                url: read.url,
                instructions: op.standingRules,
                ...(op.cwd === undefined ? {} : { cwd: op.cwd }),
                ...(model === null ? {} : { model }),
              });
              const resumed = thread.ok ? withResume('codex', command, thread.threadId) : null;
              if (thread.ok && resumed !== null) {
                if (isolateThreads && isoRoot !== undefined) {
                  try {
                    recordSeatAllowedThreads(isoHome, isoRoot, session, op.seat, [thread.threadId]);
                  } catch (error) {
                    const why = error instanceof Error ? error.message : 'standing thread could not be recorded in seat allowlist';
                    if (read.started) host.stopManagedCodexEndpoint?.({ dir: op.codexEndpoint.dir, session, seat: op.seat });
                    leftOut(op.seat, `codex-thread-isolation failed closed: ${why}`);
                    break;
                  }
                }
                command = resumed;
                prompt = op.standingPrompt;
                standingThreads.set(op.seat, { url: read.url, threadId: thread.threadId, prompted: prompt !== undefined });
              } else if (op.standingFallback !== undefined) {
                const why = thread.ok ? 'its line has no resume form' : thread.why;
                const said = `${op.seat}: its rules could not be given to its thread (${why}); it takes them as its first turn`;
                hold(op.seat, `${said}\n`);
                host.log(op.seat, said);
                command = op.standingFallback;
              } else {
                leftOut(op.seat, 'its rules could not be given to its thread, and its line has no other way to carry them; nothing was launched');
                break;
              }
            }
            const attached = remoteCodexCommand(command);
            const placed = appendOnLaunchLine(attached, `--remote ${shellQuote(read.attachUrl ?? read.url)}`, 'codex');
            command = placed.line;
            if (!placed.uncertain) turnUrl = read.attachUrl;
            if (prompt !== undefined) command = appendOnLaunchLine(command, shellQuote(prompt), 'codex').line;
            startedEndpoint = read.started;
            if (read.started && op.codexEndpoint !== undefined) {
              startedEndpoints.set(op.seat, { dir: op.codexEndpoint.dir, url: read.url });
            }
            attachedEndpoint = true;
            if (options?.restoreConversation?.(op.seat) !== undefined) restoreEndpoints.set(op.seat, read.url);
            endpointConfig = config;
            for (const note of read.notes ?? []) hold(op.seat, `${op.seat}: ${note}\n`);
          } else {
            leftOut(op.seat, `the managed Codex endpoint was not started: ${read.why}`);
            break;
          }
        }
        if (op.cli === 'codex' && !attachedEndpoint && !codexCommandHasFlag(command, '--no-daemon')) {
          command = appendOnLaunchLine(command, '--no-daemon', 'codex').line;
        }
        }
        // The seat's standing rules went to its thread above, and nothing long is typed into the
        // pane. Without the endpoint the seat would start with no rules at all, so it does not start.
        if (op.standingRules !== undefined) {
          if (!attachedEndpoint) {
            leftOut(op.seat, 'its rules ride its managed endpoint, which this launch did not attach; nothing was launched');
            break;
          }
          launchStarts.set(op.seat, Date.now());
        }
        // A resume of a conversation its CLI never wrote stops at the CLI's own error and leaves
        // the pane at its shell: the seat is launched fresh instead, and says so.
        const resumeTarget = namedResumeTarget(op.cli ?? '', command);
        if (resumeTarget && op.cwd !== undefined && directConversationLaunch(op.cli ?? '', command)
          && host.conversationExists?.(op.cli ?? '', op.cwd, resumeTarget, command) === false) {
          const fresh = withoutResume(op.cli ?? '', command);
          if (fresh !== null) {
            freshFrom = resumeTarget;
            command = fresh;
          }
        }
        // The session id is minted here, not in the plan: the plan's command stays the
        // deterministic line a dry run prints, and each launch gets its own id. An id that could
        // not be placed where the CLI reads it is not recorded, and the run says so.
        const minted = withLaunchSession(op.cli ?? '', command);
        launch = { command: minted.command, sessionId: minted.sessionId, notice: minted.notice };
        if (op.confinement !== undefined) {
          applyConfinementToLaunch({
            cli: op.cli ?? '',
            command: launch.command,
            cwd: op.confinement.cwd,
            root: op.confinement.root,
            session,
            seat: op.seat,
            writeFiles: true,
            ...(op.confinement.extraWritableRoots === undefined ? {} : { extraWritableRoots: op.confinement.extraWritableRoots }),
          });
        }
        // Under the TalkyAI carrier, TalkyAI's own SessionStart hook owns the seat's hub
        // registration (/v0/join). TeamCLI must never pre-register the seat with its own
        // launcher PID (which stays alive while waiting for ready and causes HTTP 409
        // seat_in_use). Ensure only the mode-0600 token file and launch env prefix are present.
        if (options?.talkyCarrier !== undefined) {
          const address = talkySeatAddress(op.seat, options.talkyCarrier.team);
          const tokenPath = readSeatToken(options.talkyCarrier.root, session, op.seat) === null
            ? mintSeatToken(options.talkyCarrier.root, session, op.seat).path
            : seatTokenPath(options.talkyCarrier.root, session, op.seat);
          const prefixParts: string[] = [];
          if (!/\bTALKYAI_CARRIER=/.test(launch.command)) prefixParts.push('TALKYAI_CARRIER=1');
          if (!/\bTALKY_SEAT=/.test(launch.command)) prefixParts.push(`TALKY_SEAT=${shellQuote(address)}`);
          if (!/\bTALKY_TOKEN_FILE=/.test(launch.command)) prefixParts.push(`TALKY_TOKEN_FILE=${shellQuote(tokenPath)}`);
          if (prefixParts.length > 0) {
            launch = { ...launch, command: `${prefixParts.join(' ')} ${launch.command}` };
          }
        }
        if (launch.notice !== undefined) {
          hold(op.seat, `${op.seat}: ${launch.notice}\n`);
          host.log(op.seat, launch.notice);
        }
        launchedCommands.set(op.seat, launch.command);
        if (op.gitIdentity !== undefined) gitIdentities.set(op.seat, op.gitIdentity);
        if (op.recordLine !== undefined) recordLines.set(op.seat, op.recordLine);
        launchedThisRun.add(op.seat);
        // A shell that has just taken its pane back draws its prompt a moment later: waited for here,
        // and proven once more right before the line below.
        if (here && reusedPanes.has(op.seat) && host.seatLaunch === undefined) {
          for (let attempt = 1; attempt < SHELL_PROOF_TRIES && shellTakesNoLine(op.seat, here.pane) !== null; attempt++) await host.sleep(SHELL_PROOF_MS);
        }
        if (!guardRestore(op.seat)) break;
        // Restart retires the stopped incarnation before reusing its proven empty pane.
        // Unlike a new workspace or managed endpoint, a native reuse has created no row.
        // Record this launch before its exit hook needs that row, through the same guarded
        // writer as workspace creation; never reconstruct it inside the exit evidence reader.
        if (options?.exitStateDir !== undefined && host.seatLaunch !== undefined && here
          && host.seatStates?.(session)?.[op.seat] === undefined) {
          const shell = launchShells.get(op.seat);
          if (!recordSeat(op.seat, { stage: 'launched', pane: here.pane, workspace: here.workspace,
            ...(op.cwd === undefined ? {} : { start_cwd: op.cwd }),
            ...(shell === undefined ? {} : { pane_shell: shell.shell,
              ...(shell.born === null ? {} : { pane_shell_start: shell.born }) }) })) break;
        }
        // The channel this launch's command really carries, recorded before it runs: the seat's
        // inbox server, started by the CLI, advertises the channel only on this word, so a launch
        // that fell back (a refused pair, a lease lost) never advertises one its client lacks.
        if (op.cli === 'claude-code') {
          const stage = host.seatStates?.(session)?.[op.seat]?.stage;
          // A refusal here left the seat out: its command is never sent.
          if (!recordSeat(op.seat, { stage: stage === 'ready' || stage === 'named' ? stage : 'launched', channel_launch: channelLaunchEnabled(launch.command) })) break;
        }
        // The last check before the command is sent: a refusal stands for the rest of this run
        // (`invalidStart`), so a pane that reappears after it never takes the line.
        if (!guardRestore(op.seat)) break;
        // Each way the line can fail to run is named: one sentence for three causes hid which
        // one a stale pane hit (the Kimi and DeepSeek testers, 2026-11-12).
        const knownSession = launch.sessionId ?? (namedResumeTarget(op.cli ?? '', launch.command) || undefined);
        const containment = !here || host.sessionStarted === undefined || op.cli === undefined ? undefined
          : launchContainment({
            cli: op.cli, recipe: op.recordLine ?? op.command, command: launch.command, cwd: op.cwd,
            home: host.home ?? homedir(), fromProfile: op.containmentProfile === true,
            ...(endpointConfig === undefined ? {} : {
              codexEndpoint: { effective: endpointConfig, recipe: codexEndpointConfig(op.recordLine ?? op.command) },
            }),
          });
        const refused = !here ? null
          : await sendLaunchLine(op.seat, here.pane, launch.command, knownSession, channel?.ok ? () => {
            channel.lease.check();
            approval?.check();
            freshFolders.get(op.seat)?.submitting();
          } : undefined);
        if (refused !== null || !here) {
          const notRun = !here || refused === null ? 'no pane was found for it' : launchRefusalText(op.seat, here.pane, refused);
          // The fresh-start fallback is logged with its real outcome, never as a launch that
          // did not happen: the terminal's scrollback loses this, so the log keeps the truth.
          if (freshFrom !== undefined) {
            hold(op.seat, `${op.seat}: its recorded conversation ${freshFrom} is not on disk; the fresh launch did not run\n`);
            host.log(op.seat, `its recorded conversation ${freshFrom} is not on disk; the fresh launch did not run: the pane did not take its line`);
          }
          // A server this call started was never attached: it is this run's to stop, so a pane
          // that did not run leaves no endpoint behind.
          if (startedEndpoint && op.codexEndpoint !== undefined) {
            const stopped = host.stopManagedCodexEndpoint?.({ dir: op.codexEndpoint.dir, session, seat: op.seat });
            if (stopped !== undefined && !stopped.stopped && stopped.why !== undefined) {
              hold(op.seat, `${op.seat}: ${stopped.why}\n`);
            }
          }
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: `its launch command did not run (${notRun}); left at launched` });
          break;
        }
        ranLines.add(op.seat);
        const managedLaunch = options?.restoreConversation?.(op.seat) !== undefined;
        if (managedLaunch || host.seatStates?.(session)?.[op.seat]?.launch_rules_sha256 !== undefined) {
          // Bind carried-rules proof to this submitted launch. A later ordinary
          // restart clears an older handoff's digest instead of inheriting it.
          recordSeat(op.seat, { stage: 'launched', pane: here.pane,
            launch_rules_sha256: managedLaunch && rulesAtLaunch.has(op.seat) && rulesOp !== undefined
              ? createHash('sha256').update(rulesOp.rules).digest('hex') : undefined });
        }
        if (turnUrl !== undefined) turnAttachments.set(op.seat, { pane: here.pane, url: turnUrl });
        // The line attached to a thread holding the general brief: no wake is owed for it, and the
        // signed read says so. A launch that fell back to a first turn owes the ordinary read.
        if (standingThreads.has(op.seat) && op.codexEndpoint !== undefined && op.standingRoot !== undefined) {
          const recorded = recordCarriedBrief({ dir: op.codexEndpoint.dir, root: op.standingRoot, session, seat: op.seat, home: host.home ?? homedir() });
          if (!recorded) host.log(op.seat, 'the read receipt of the brief its thread carries was not written');
        }
        if (freshFrom !== undefined) {
          hold(op.seat, `${op.seat}: its recorded conversation ${freshFrom} is not on disk; launched a fresh one\n`);
          // The fallback is also evidence the terminal's scrollback loses: the log keeps it.
          host.log(op.seat, `its recorded conversation ${freshFrom} is not on disk; launched a fresh one`);
        }
        if (knownSession !== undefined) launchSessions.set(op.seat, knownSession);
        host.sessionStarted?.(op.seat, {
          pane: here.pane,
          auth_kind: op.authKind ?? 'unknown',
          ...(here.workspace === undefined ? {} : { workspace: here.workspace }),
          command: launch.command,
          ...(containment === undefined ? {} : { containment }),
          ...(launch.sessionId === undefined ? {} : { cli_session: launch.sessionId }),
          // A launch that follows a repair this run made on purpose replaces a session it chose
          // to close: its record ends as a swap, never as a crash, and the new one links to it.
          ...(relaunched.get(op.seat) === 'drift' ? { replaces: 'swap' as const } : {}),
        });
        host.running(op.seat);
        // The watcher is what this run left beside the seat: a hook the map installed, an MCP
        // inbox the launch registered, or nothing. Written even when the launch path had no
        // created workspace to record it with. Also refresh the pane's current shell pid so a
        // seat left at `launched` never keeps a stale shell pid from an older pane.
        const knownShell = launchShells.get(op.seat);
        const launchedShell = knownShell?.shell ?? host.processInfo?.(session, here.pane, true)?.shell ?? null;
        const launchedShellStart = knownShell !== undefined
          ? knownShell.born
          : (launchedShell === null ? null : (host.processStartOf ?? processStartOf)(launchedShell));
        if (knownShell === undefined && launchedShell !== null) keepShell(op.seat, launchedShell, launchedShellStart);
        if (op.watcher || launchedShell !== null) {
          recordSeat(op.seat, {
            stage: 'launched',
            pane: here.pane,
            ...(here.workspace ? { workspace: here.workspace } : {}),
            ...(launchedShell !== null ? { pane_shell: launchedShell } : {}),
            ...(launchedShellStart !== null ? { pane_shell_start: launchedShellStart } : {}),
            ...(op.watcher ? { watcher: op.watcher } : {}),
          });
        }
        break;
        } finally {
          if (channel?.ok) channel.lease.release();
        }
      }
      case 'idle': {
        reportProgress(op.seat, 'waiting for its prompt');
        if (op.notice) hold(op.seat, `${op.seat}: ${op.notice}\n`);
        if (op.waiting && op.resumeGap) {
          dropped.add(op.seat);
          final(
            op.seat,
            {
              kind: 'left out',
              reason: op.resumeGap === 'many'
                ? 'herdr lists more than one agent of this name; left as it is'
                : op.resumeGap === 'held'
                  ? 'the multiplexer names another seat in its recorded pane; nothing renamed, nothing closed, the state as it was'
                  : 'its waiting pane is gone',
            },
            op.resumeGap === 'none' ? `  its record still names it; ${op.repairLine}, clears it\n` : '',
          );
          break;
        }
        const here = place(op.seat, op.pane, op.workspace);
        if (!here) {
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'has no pane to read; left at launched' });
          break;
        }
        // The names the seat's own CLI runs under. A foreground process is read as the CLI only
        // when its argv0 is one of these: "anything that is not the pane's shell" also names a
        // wrapper's interpreter, which is not a prompt and not a launch.
        const processNames = op.cli ? profileFor(op.cli)?.processNames ?? [] : [];
        const launchPromptFirstTurn = (op.cli === 'vibe' || op.cli === 'antigravity') && ranLines.has(op.seat) && rulesAtLaunch.has(op.seat);
        // Record readiness and compare the model without yielding the seat's launch slot.
        const recordIdle = (grok: LaunchedIdentity | null, restoredSession?: string): void => {
          // What this run leaves watching for a drop is recorded before the screen is read, so
          // a seat whose identity cannot be read still carries the truth beside it.
          if (op.watcher) recordSeat(op.seat, { stage: 'launched', watcher: op.watcher });
          const model = op.model;
          const version = op.version;
          const screen = model !== undefined && version !== undefined
            ? (host.paneText?.(session, here.pane) ?? null)
            : null;
          // The seat's own process, read now that its idle prompt is on the screen: the pane's
          // shell and the pids in front of it that are not the shell. Nothing is recorded when
          // herdr can't tell: a seat without the record keeps today's behaviour.
          const processInfo = host.processInfo?.(session, here.pane, true) ?? null;
          const birthReader = host.processStartOf ?? processStartOf;
          const anchorReader = { processNames, read: host.readProcess ?? readWithPs };
          // Only a CLI actually started by this run may gain fresh births. Existing panes keep
          // their recorded proof; a helper exiting during launch does not erase the CLI anchor.
          const fresh = op.cli === 'antigravity' && ranLines.has(op.seat)
            ? freshLaunchedIdentity(processInfo, birthReader, anchorReader, host.processGone ?? processHasExited)
            : undefined;
          if (fresh !== undefined) {
            identities.delete(op.seat);
            if (fresh.exited.length > 0) host.log(op.seat, 'a helper exited before its birth was recorded; kept the verified CLI births');
            if (fresh.unreadable.length > 0) host.log(op.seat, 'a helper birth could not be read; left that helper for the descendant proof');
            if (fresh.identity === null) host.log(op.seat, 'the fresh CLI anchor or its birth could not be proven; no process identity was recorded');
          }
          const identity = grok ?? (fresh === undefined ? launchedIdentity(processInfo, birthReader, anchorReader) : fresh.identity);
          if (identity) {
            identities.set(op.seat, identity);
            // A same-pane relaunch skips workspace creation. Refresh its shell anchor beside
            // the launched CLI identity too, so it cannot keep a pre-anchor workspace record.
            const shellStart = (host.processStartOf ?? processStartOf)(identity.shell);
            const sessionId = restoredSession ?? liveSession(op.seat, here.pane, op.cli) ?? launchSessions.get(op.seat);
            const turnRoute = turnAttachments.get(op.seat);
            const turnAttachment = turnRoute?.pane === here.pane
              ? turnAttachmentOf(host.seatStates?.(session)?.[op.seat], here.pane, identity, turnRoute.url) : null;
            recordSeat(op.seat, {
              stage: 'launched',
              pane: here.pane,
              launched: identity,
              pane_shell: identity.shell,
              ...(shellStart === null ? {} : { pane_shell_start: shellStart }),
              ...(here.workspace ? { workspace: here.workspace } : {}),
              ...(sessionId ? { agent_session: sessionId } : {}),
              ...(turnAttachment === null ? {} : { codex_turn_attachment: turnAttachment }),
              ...(model !== undefined && version !== undefined
                ? { model, version, effort: op.effort ?? null }
                : {}),
            });
          }
          // After the idle wait, before the rename and the rules: the same "differs" the watch uses.
          // Unread is not a difference, and the seat continues. A different model is left unnamed.
          if (model !== undefined && version !== undefined) {
            // Read the same launch provenance as status. A provider wrapper cannot be proved
            // from cli/model alone; use the actual submitted command where one is recorded.
            const launch = launchedCommands.get(op.seat) ?? launches.get(op.seat)?.command;
            const running = screen === null ? null : signedSeatModel({ cli: op.cli, model, version, launch }, screen);
            const declared = { model, version };
            // `init` writes version "0" — the placeholder before the owner fills the release
            // number in — and the release before this one left whole teams carrying it. Exactly
            // that literal is read as "no version declared": the family is still compared, and
            // any other value ("0.0", "00", a real number) is compared as today.
            const differs = running !== null
              && (version === '0' ? running.model !== model : modelDiffers(running, declared));
            if (differs) {
              dropped.add(op.seat);
              modelMismatches.add(op.seat);
              if (options?.stopOnModelMismatch === true) {
                const workspace = here.workspace ?? places.get(op.seat)?.workspace;
                let stoppedCleanly = false;
                if (workspace !== undefined && created.has(op.seat)) {
                  stoppedCleanly = host.closeWorkspace(session, workspace);
                  if (stoppedCleanly) closed.add(op.seat);
                } else if (identity !== null && identity.cli.length > 0) {
                  stoppedCleanly = identity.cli.every((pid) => host.kill(pid));
                  if (stoppedCleanly && workspace !== undefined && !reusedPanes.has(op.seat)) {
                    stoppedCleanly = host.closeWorkspace(session, workspace);
                    if (stoppedCleanly) closed.add(op.seat);
                  }
                } else if (workspace !== undefined && !reusedPanes.has(op.seat)) {
                  stoppedCleanly = host.closeWorkspace(session, workspace);
                  if (stoppedCleanly) closed.add(op.seat);
                }
                if (stoppedCleanly) {
                  dropRecord(op.seat);
                } else {
                  held = true;
                }
                const reason =
                  `runs ${running.model} ${running.version}; the recipe declares ${declared.model} ${declared.version}; ` +
                  (stoppedCleanly ? 'seat stopped' : 'its workspace did not close; left unnamed');
                const detail = stoppedCleanly
                  ? '  its workspace was closed and the seat left stopped\n'
                  : `  pane ${here.pane}; ${op.repairLine}, clears it\n`;
                final(op.seat, { kind: 'left out', reason }, detail);
                return;
              }
              final(
                op.seat,
                { kind: 'left out', reason: modelLeft(running, declared, op.cli) },
                `  pane ${here.pane}; ${op.repairLine}, clears it\n`,
              );
              return;
            }
            if (!running) {
              // The note is not a record: it is held and said as the seat's record's detail —
              // stderr alone — and the log keeps the one line the record writes, `ready`.
              hold(op.seat, `${op.seat}: its screen doesn't show a model this version knows; not checked\n`);
            }
          }
        };
        let pendingManagedRecorded = false;
        const rememberManagedLaunch = (timeoutCapture = false): void => {
          const expected = options?.restoreConversation?.(op.seat);
          if (pendingManagedRecorded || (expected === undefined && !timeoutCapture) || !ranLines.has(op.seat)
            || !reportedLiveAgent(host.foreground?.(session, here.pane) ?? null, processNames)) return;
          // Fresh submission owns this capture even while prompt/conversation proof
          // is pending. Never add births to a CLI that this invocation did not start.
          const process = host.processInfo?.(session, here.pane, true) ?? null;
          const reader = { processNames: profileFor(op.cli)?.processNames ?? [], read: host.readProcess ?? readWithPs };
          const live = op.cli === 'antigravity'
            ? freshLaunchedIdentity(process, bornOf, reader, host.processGone ?? processHasExited).identity
            : launchedIdentity(process, bornOf, reader);
          const born = live === null ? null : bornOf(live.shell);
          const shell = launchShells.get(op.seat);
          if (live === null || born === null || live.cli_start?.length !== live.cli.length
            || (timeoutCapture && live.cli_anchor === undefined)
            || shell?.shell !== live.shell || shell.born !== born) return;
          identities.set(op.seat, live);
          pendingManagedRecorded = recordSeat(op.seat, { stage: 'launched', pane: here.pane,
            ...(here.workspace ? { workspace: here.workspace } : {}), launched: live,
            pane_shell: live.shell, pane_shell_start: born,
            ...(expected === undefined ? {} : { agent_session: expected }) }, timeoutCapture);
        };
        // Only a managed endpoint readback needs to yield. Ordinary launches keep their
        // existing ordering relative to the other seats in the parallel launch window.
        const idleOnwards = (): Promise<void> | void => {
          const submitted = grokSubmissions.get(op.seat);
          const grokFrame = submitted === undefined ? null : host.paneText?.(session, here.pane) ?? null;
          const grok = grokInFront(op.seat, here.pane, grokFrame);
          const reading = readScreen('grok', grokFrame ?? undefined);
          const seen = grok !== null
            ? reading.kind === 'idle' || isGrokPrivacyNotice(reading)
            : identities.get(op.seat)?.grok === undefined && reportedLiveAgent(host.foreground?.(session, here.pane) ?? null, processNames);
          if ((host.shellBack?.(session, here.pane) ?? null) === true
            || (submitted !== undefined && (grokFrame === null || !grokLaunchFrame(grokFrame, submitted)))
            || !seen) {
            leftOut(op.seat, 'its CLI is not in the foreground; left at launched');
            return;
          }
          const expected = options?.restoreConversation?.(op.seat);
          if (expected === undefined) {
            recordIdle(grok);
            return;
          }
          rememberManagedLaunch();
          const reported = liveSession(op.seat, here.pane, op.cli);
          const finishRestore = (matches: boolean): void => {
            if (matches) {
              recordIdle(grok, expected);
            } else {
              leftOut(op.seat, reported !== undefined && reported !== expected
                ? 'the relaunched CLI reported another conversation; left at launched'
                : 'the relaunched CLI did not prove its recorded conversation; left at launched');
            }
          };
          const endpoint = restoreEndpoints.get(op.seat) ?? options?.restoreEndpoint?.(op.seat);
          const readback = typeof endpoint === 'string' ? options?.verifyRestoreEndpoint?.(endpoint, expected) : undefined;
          if (readback !== undefined) {
            return readback.then((matches) => finishRestore(matches && (reported === undefined || reported === expected)));
          }
          finishRestore(endpoint === undefined && reported === expected
            && (op.cli !== 'codex' || !codexCommandHasFlag(launchedCommands.get(op.seat) ?? op.command, '--remote')));
        };
        if (op.waiting) {
          // §5: a seat recorded waiting. Its recorded pane and workspace are reused — nothing is
          // created for it — and its screen is read fresh, before any unnamed or wrong-name
          // handling. The pause's outcome is this seat's outcome; only an idle screen lets it
          // carry on into its ordinary steps.
          const settled = await resumeWaiting({
            seat: op.seat,
            cli: op.cli,
            label: op.label,
            pane: here.pane,
            ...(here.workspace ? { workspace: here.workspace } : {}),
            record: op.waiting.record,
            ...(op.waiting.launched ? { launched: op.waiting.launched } : {}),
            repairLine: op.repairLine,
          });
          const readback = settled === 'idle' ? idleOnwards() : undefined;
          if (readback !== undefined) await readback;
          break;
        }
        const startedAt = host.now();
        let deadline = startedAt + op.seconds * 1000;
        let freshAfterMissing = false;
        let herdrIdleBefore = false;
        const pollMs = IDLE_POLL_MS;
        let outcome: 'idle' | 'permission' | 'plan approval' | 'confirmation' | 'login' | 'trust' | 'question' | 'vendor notice' | 'provider error' | 'rate limit' | 'ended' | 'timeout' | 'sandbox unapplied' = 'timeout';
        let last: ScreenKind = 'unknown';
        let readinessHold: string | undefined;
        let endedRead: string | null = null;
        let endedFor = 0;
        // The launch line was run a moment ago, and herdr can still report the pane's shell for
        // a poll or two after it. Captured on herdr 0.7.1 in a scratch pane: right after
        // `pane run node -e …`, `pane process-info` listed the pane's shell (`shell_pid` 11915)
        // beside the shell's own startup child, and 600 ms later listed the program alone; a
        // launch line whose relative path was missing listed the shell at once, and 400 ms later
        // still. A slow wrapper looks the same for longer: one drew its CLI on the
        // fourth poll, so a stretch of one or two polls is not an end.
        //
        // The echo is NOT evidence the line ran: captured over 24 synthetic trials, a fresh
        // pane's shell can leave the typed line unread for seconds while the tty's echo sits on
        // the screen — 8.9 s to 10.3 s across 7 trials, and one capture had the pane's process
        // appear 60 ms after the verdict was said. The end is said only on what was read: the
        // shell's own process is the pane's foreground program, with the launch line's echo
        // still up, across the stretch of `12 * pollMs` — one reading starts it and twelve more
        // carry it past twelve poll intervals (24 s at the 2 s poll, 2.3x the longest silence
        // measured) — and a single reading, the verdict's mutation, can never reach it. A pane
        // read before the line arrived, one whose echo scrolled away, or a herdr that can't say
        // (no shell process info) is waited out to the deadline: the end is never inferred from
        // the screen's text.
        let shellBackSince: number | null = null;
        // The whole time the shell has been seen back in this wait, for the report: unlike the
        // stretch above it is never cleared, so a stretch broken by one unreadable poll does not
        // restart the count the message states.
        let shellBackFirst: number | null = null;
        // A launch that reuses a recorded pane (item 7's relaunch) typed into a shell that was
        // already at its prompt. The same screen — the line's echo with the shell in front —
        // covers both a shell that has not read the line yet and an Enter that never arrived,
        // so neither may be called an end. The wait tracks whether the line was ever submitted
        // (the echo left the prompt row, something was drawn below it, or the foreground left
        // the shell), gives a line still sitting past every captured unread echo one more Enter
        // under the typed-wake guard, and reads the end off the foreground rather than a stretch
        // of echo. The echo-budget stretch below stays the verdict for a fresh pane, where the
        // line was typed into a shell this run found.
        const reusedPane = reusedPanes.has(op.seat);
        let launchEchoSeen = false;
        let launchSubmitted = false;
        let launchSittingSince: number | null = null;
        let launchEnterAgain = false;
        let shellBackAfterSubmit = 0;
        for (;;) {
          if (stopped || closing()) break;
          if (!guardRestore(op.seat)) return;
          rememberManagedLaunch();
          const returned = seatExitOf(host.seatStates?.(session)?.[op.seat]);
          if (returned) {
            outcome = 'ended';
            endedRead = returned.last_screen.join('\n');
            endedFor = Math.max(0, (host.now() - startedAt) / 1000);
            break;
          }
          if (parallel && !grokSubmissions.has(op.seat) && !identities.has(op.seat)) {
            const live = launchedIdentity(host.processInfo?.(session, here.pane, true) ?? null,
              ranLines.has(op.seat) ? bornOf : undefined,
              ranLines.has(op.seat) ? { processNames, read: host.readProcess ?? readWithPs } : undefined);
            if (live) identities.set(op.seat, live);
          }
          const submitted = grokSubmissions.get(op.seat);
          const grokFrame = op.cli === 'grok' ? host.paneText?.(session, here.pane) ?? null : null;
          const grokReading = grokFrame === null ? null : readScreen('grok', grokFrame);
          const kind = submitted !== undefined && grokReading !== null
            ? launchKind(grokReading.kind)
            : host.classify(session, here.pane, op.cli);
          last = kind;
          if (kind === 'working' && op.readyWhileWorking !== undefined && inboxListenerUp(op.readyWhileWorking, session, op.seat, launchStarts.get(op.seat) ?? 0)) {
            outcome = 'idle';
            break;
          }
          if ((op.cli === 'claude-code' || op.cli === 'codex') && (kind === 'trust' || trustSelection.has(op.seat))
            && await advanceFolderTrust(op.seat, here.pane, op.cli, processNames)) {
            await sharedSleep(pollMs);
            continue;
          }
          // A self-relaunched owner pane leaves this exact screen for the owner. Keep its
          // waiting record so the next restore can finish it once the owner has answered.
          if (host.channelDialog === 'leave' && op.cli === 'claude-code'
            && channelLaunchEnabled(launchedCommands.get(op.seat) ?? '')
            && channelDialogFor(host.paneText?.(session, here.pane) ?? null, teamInboxChannel())) {
            const identity = launchedIdentity(host.processInfo?.(session, here.pane, true), bornOf) ?? dialogIdentity(op.seat, here.pane);
            host.recordWaiting?.(op.seat, { state: 'waiting-owner', classification: 'question' }, here.pane, here.workspace, identity);
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: "development-channels dialog waits for the owner" });
            break;
          }
          // Claude Code's development-channels question, on a line this run launched with the
          // team's inbox channel: the one dialog a launch answers (src/launch/channel-dialog.ts).
          if (kind !== 'idle' && kind !== 'working' && await answerChannelDialog(op.seat, op.cli, here.pane, processNames)) {
            await sharedSleep(pollMs);
            if (stopped || closing()) break;
            continue;
          }
          // The first frames are the pane text. Grok draws `sandbox could not be applied` there
          // (the same words it writes to stderr). Seen once, the wait stops before any key.
          let grok: LaunchedIdentity | null = null;
          let grokFrameMatches = true;
          if (op.cli === 'grok') {
            if (grokFrame !== null && grokSandboxUnapplied(grokFrame)) {
              outcome = 'sandbox unapplied';
              break;
            }
            if (submitted !== undefined) {
              grokFrameMatches = grokFrame !== null && grokLaunchFrame(grokFrame, submitted);
              if (grokFrameMatches) grok = grokInFront(op.seat, here.pane, grokFrame);
              if (grok !== null && identities.get(op.seat)?.grok === undefined) {
                identities.set(op.seat, grok);
                const shellStart = bornOf(grok.shell);
                recordSeat(op.seat, { stage: 'launched', pane: here.pane, launched: grok, pane_shell: grok.shell,
                  ...(shellStart === null ? {} : { pane_shell_start: shellStart }),
                  ...(here.workspace === undefined ? {} : { workspace: here.workspace }) });
              }
            }
          }
          // The pane's shell, read once this poll: the relaunch below types a line, and the ended
          // read further down reads the same evidence.
          const back = host.shellBack?.(session, here.pane) ?? null;
          // A resume the CLI refused at runtime ("No conversation found") is launched once more,
          // fresh, in the same pane. Check for a shell before reading the error, then use the
          // same immediate empty-shell proof as the initial send before submitting a fresh line.
          if (kind === 'unknown' && !freshAfterMissing) {
            const ran = launchedCommands.get(op.seat);
            const fresh = ran !== undefined && namedResumeTarget(op.cli ?? '', ran) ? withoutResume(op.cli ?? '', ran) : null;
            const shellBackNow = (): boolean => paneHoldsOnlyShell(host.processInfo?.(session, here.pane, true));
            const screen = fresh === null || !shellBackNow() ? null : (host.paneText?.(session, here.pane) ?? null);
            if (fresh !== null && screen !== null && conversationMissingOnScreen(op.cli ?? '', plainPaneText(screen)) && (options?.noFreshFallback?.has(op.seat) === true || standingThreads.has(op.seat))) {
              // No fresh conversation for this seat: it is left at its shell and said as such. A
              // fresh line would hold neither its rules nor its brief, which its lost thread did.
              options?.resumeRefused?.add(op.seat);
              host.log(op.seat, 'its recorded conversation was not found by the CLI; no fresh conversation was started');
              endedRead = screen;
              endedFor = Math.round((host.now() - startedAt) / 1000);
              outcome = 'ended';
              break;
            }
            if (fresh !== null && screen !== null && conversationMissingOnScreen(op.cli ?? '', plainPaneText(screen))) {
              freshAfterMissing = true;
              const relaunch = withLaunchSession(op.cli ?? '', fresh);
              if (relaunch.notice !== undefined) {
                hold(op.seat, `${op.seat}: ${relaunch.notice}\n`);
                host.log(op.seat, relaunch.notice);
              }
              if (!guardRestore(op.seat)) return;
              const notRun = await sendLaunchLine(op.seat, here.pane, relaunch.command, relaunch.sessionId);
              if (notRun === null) {
                hold(op.seat, `${op.seat}: its recorded conversation was not found by the CLI; launched a fresh one\n`);
                // The runtime refusal is logged too: the pane's own error text never reaches the
                // log, so this line is the log's only record that the resume fell back.
                host.log(op.seat, 'its recorded conversation was not found by the CLI; launched a fresh one');
                launchedCommands.set(op.seat, relaunch.command);
                // A new launch asks its development-channels question again, and may be answered
                // once more: the mark is per launch, not per seat.
                channelDialogAnswered.delete(op.seat);
                if (relaunch.sessionId !== undefined) launchSessions.set(op.seat, relaunch.sessionId);
                else launchSessions.delete(op.seat);
                shellBackSince = null;
                shellBackFirst = null;
                // A line typed now is a new one: its own echo, its own submission, and its own
                // one guarded Enter.
                launchEchoSeen = false;
                launchSubmitted = false;
                launchSittingSince = null;
                launchEnterAgain = false;
                shellBackAfterSubmit = 0;
                deadline = host.now() + op.seconds * 1000;
                await sharedSleep(pollMs);
                if (stopped || closing()) break;
                continue;
              }
              if (reusedPane || host.seatLaunch !== undefined) {
                host.log(op.seat, `its recorded conversation was not found by the CLI; no fresh launch was typed: ${notRun.shell === true ? 'its shell ' : ''}${notRun.why}`);
                hold(op.seat, `${op.seat}: its recorded conversation was not found by the CLI, and ${launchRefusalText(op.seat, here.pane, notRun)}\n`);
                endedRead = screen;
                endedFor = Math.round((host.now() - startedAt) / 1000);
                outcome = 'ended';
                break;
              }
            }
          }
          const at = host.now();
          // The relaunch's line is confirmed submitted before its pane may say anything about
          // the launch: the echo left the prompt row (something was drawn below it, or the echo
          // itself moved off the screen), or the foreground left the shell. A line still sitting
          // at the prompt past every captured unread echo is given one more Enter — under the
          // launch step's own guard, read fresh this poll: the key goes only while the agent list
          // can be read, no other seat is named on the pane, the pane's own shell alone is in
          // front, and the line is exactly where it was. A screen with no echo of the line, an
          // unreadable pane, and a herdr that cannot read the shell get no key.
          if (reusedPane) {
            const typedLine = typedCommands.get(op.seat) ?? launchedCommands.get(op.seat) ?? op.command;
            const read = host.paneText?.(session, here.pane) ?? null;
            const lines = read === null ? null : plainText(read).split('\n').map((line) => line.trimEnd());
            const echo = lines === null ? -1 : echoIndex(lines, typedLine);
            if (echo >= 0) launchEchoSeen = true;
            const atPrompt = lines !== null && lineAtPrompt(lines, typedLine);
            if (!launchSubmitted) {
              if (back === false) launchSubmitted = true;
              else if (lines !== null && echo >= 0 && !atPrompt) launchSubmitted = true;
              else if (launchEchoSeen && lines !== null && echo < 0) launchSubmitted = true;
            }
            if (!launchSubmitted && back === true && atPrompt) {
              launchSittingSince ??= at;
              if (
                !launchEnterAgain &&
                host.pressEnter !== undefined &&
                at - launchSittingSince >= UNREAD_LAUNCH_MS &&
                launchPaneFree(host, session, here.pane, op.seat)
              ) {
                launchEnterAgain = true;
                if (await host.pressEnter(session, here.pane)) {
                  host.log(op.seat, 'its launch line had not been submitted; pressed Enter again');
                }
              }
            } else if (!launchSubmitted) launchSittingSince = null;
          }
          if (kind === 'unknown' && back === true) {
            shellBackFirst ??= at;
            if (reusedPane) {
              // The relaunch's end is the foreground's verdict: the line was submitted, and the
              // pane's own shell has held the front since. Three readings in a row, so a process
              // that has only just exec'd — herdr can still name the shell for a poll after the
              // line runs — is seen before the end is said. An unsubmitted line is never an end,
              // however long its echo sits: the re-press above is its answer, and the deadline
              // its report.
              shellBackAfterSubmit = launchSubmitted ? shellBackAfterSubmit + 1 : 0;
              if (shellBackAfterSubmit >= 3) {
                const read = host.paneText?.(session, here.pane) ?? null;
                if (read !== null && echoIndex(plainText(read).split('\n'), typedCommands.get(op.seat) ?? launchedCommands.get(op.seat) ?? op.command) >= 0) {
                  endedRead = read;
                  endedFor = Math.round((at - shellBackFirst) / 1000);
                  outcome = 'ended';
                  break;
                }
              }
            } else {
              shellBackSince ??= at;
              if (at - shellBackSince >= 12 * pollMs) {
                const read = host.paneText?.(session, here.pane) ?? null;
                if (read !== null && echoIndex(plainPaneText(read).split('\n'), op.command) >= 0) {
                  endedRead = read;
                  endedFor = Math.round((at - shellBackFirst) / 1000);
                  outcome = 'ended';
                  break;
                }
              }
            }
          } else {
            shellBackSince = null;
            shellBackAfterSubmit = 0;
          }
          // Herdr's own status is the last word on a screen the profile cannot read: an agent it
          // reports idle or done is at its prompt, the same reading `reload` and `restart` make
          // before a close that types nothing. The shell in front of the pane is not: a pane back
          // at its shell shows no CLI prompt whatever herdr reports, and the ended read below is
          // left to say so. The rules delivery still waits for its own recognised idle screen, so
          // a ready taken on herdr's word never types into a screen this run could not read.
          // herdr's word is taken only while a foreground process is one the seat's profile runs
          // as, and only on a second reading in a row: a CLI that draws and exits at once (a
          // resume it refused) left herdr's status at idle while the pane went back to its shell,
          // and the seat was reported ready on a bare shell. The CLI is named, never "anything
          // that is not the shell": a wrapper that has not exec'd its CLI, or one still starting
          // on a reused pane whose status is stale, is a foreground process of its own, and the
          // seat was reported ready over a CLI that had not drawn yet.
          if (kind === 'unknown' && back !== true && grokFrameMatches && unreadIdle(host.agentStatus?.(session, here.pane))) {
            const cliSeen = identities.get(op.seat)?.grok === undefined
              && reportedLiveAgent(host.foreground?.(session, here.pane) ?? null, processNames);
            if (cliSeen) {
              if (herdrIdleBefore) {
                outcome = 'idle';
                break;
              }
              herdrIdleBefore = true;
            } else herdrIdleBefore = false;
          } else herdrIdleBefore = false;
          // Vibe and Antigravity take the rules prompt on their launch line and can start working
          // before ever drawing an idle box. Either frame still needs the live CLI in the foreground.
          // This banner stands above Grok's prompt. Bind the proven process normally so the
          // watch can report it, but let the lead act. All input paths still see a vendor notice.
          const privacyNotice = kind === 'vendor notice' && grokReading !== null && isGrokPrivacyNotice(grokReading);
          // Vibe 3.1.4 paints the previous run's cached model from ui_startup_config.json while
          // `Initializing…` is still on screen, then switches to VIBE_ACTIVE_MODEL once startup
          // completes. Do not treat `Initializing…` as a running first turn or ready prompt.
          const vibeInitializing = op.cli === 'vibe' && kind === 'working'
            && /\bInitializing…/.test(plainText(host.paneText?.(session, here.pane) ?? ''));
          // The same pure activity reading governs a stop's preview and fresh signal guard.
          // No status seam means this adapter supplies only its profile reading; a failed read
          // remains missing. A readable host (`agentList !== null`) that has not yet listed this
          // freshly launched pane has no opinion yet (`unknown`), not an unreadable host — `herdr`'s
          // `agentStatus` returns `null` for both unlisted panes and unreadable lists. Explicit busy
          // words from either live source always hold readiness.
          const listedAgents = host.agentList?.(session);
          const listedEntry = listedAgents?.find(agent => agent.pane === here.pane);
          const listedStatus = listedEntry?.status;
          const directStatus = host.agentStatus === undefined ? undefined : host.agentStatus(session, here.pane);
          const hostStatus = listedAgents === null
            ? null
            : listedEntry === undefined && listedAgents !== undefined
              ? (directStatus ?? 'unknown')
              : (host.agentStatus === undefined ? (listedStatus ?? 'unknown') : directStatus);
          const busyStatus = [listedStatus, directStatus].find(status => status === 'working' || status === 'blocked');
          const activity = kind === 'idle' ? readScreenHost({ cli: op.cli, kind: 'idle', composer: 'empty', status: busyStatus ?? hostStatus }) : null;
          readinessHold = activity !== null && activity.decision !== 'free' ? activity.reason : undefined;
          if (((kind === 'idle' && activity?.decision === 'free') || privacyNotice || (launchPromptFirstTurn && kind === 'working' && !vibeInitializing)) && back !== true && grokFrameMatches
            && (grok !== null || (identities.get(op.seat)?.grok === undefined
              && reportedLiveAgent(host.foreground?.(session, here.pane) ?? null, processNames)))) {
            if (privacyNotice) hold(op.seat, `${op.seat}: shows Help improve Grok: ${GROK_PRIVACY_REPAIR}\n`);
            outcome = 'idle';
            break;
          }
          if (kind === 'permission' || kind === 'plan approval' || kind === 'confirmation' || kind === 'login' || kind === 'trust' || kind === 'question' || kind === 'vendor notice' || kind === 'provider error' || kind === 'rate limit') {
            outcome = kind;
            break;
          }
          if (host.now() >= deadline) break;
          const before = host.now();
          if (op.cli === 'codex' && !parallel) await sleepUntilPrompt(pollMs, here.pane, processNames);
          else await sharedSleep(pollMs);
          if (stopped || closing()) break;
          if (host.now() <= before) break;
        }
        if (stopped || closing()) {
          // A closing host cancelled the idle wait: the seat is left at the stage it had, and the
          // stop pass owns what this run made. It is not a timeout and not a dialog.
          stopped = true;
          abort = true;
          break;
        }
        if (outcome === 'idle') {
          const readback = idleOnwards();
          if (readback !== undefined) await readback;
          break;
        }
        if (outcome === 'sandbox unapplied') {
          // The frames already said the sandbox was not applied. The stop is the seat's state
          // record. The workspace is closed, no key is sent, and the team file is not rewritten.
          recordSeat(op.seat, { stage: 'launched', sandbox_unapplied: { why: GROK_SANDBOX_UNAPPLIED } });
          const workspace = here.workspace ?? places.get(op.seat)?.workspace;
          const closed = workspace !== undefined && host.closeWorkspace(session, workspace);
          dropped.add(op.seat);
          if (!closed) held = true;
          host.log(op.seat, GROK_SANDBOX_UNAPPLIED);
          const detail = closed
            ? '  its workspace was closed without input and the seat left out\n'
            : '  its workspace did not close; nothing was typed\n';
          final(op.seat, { kind: 'left out', reason: GROK_SANDBOX_UNAPPLIED }, detail);
          break;
        }
        const workspace = here.workspace ?? places.get(op.seat)?.workspace;
        if (outcome === 'permission' || outcome === 'plan approval' || outcome === 'confirmation' || outcome === 'login' || outcome === 'trust' || outcome === 'question' || outcome === 'vendor notice' || outcome === 'provider error' || outcome === 'rate limit') {
          const reading = outcome === 'trust' ? 'trust' : outcome;
          const named = namedLaunchDialog(op.cli, host.paneText?.(session, here.pane) ?? null);
          const signIn = outcome === 'login' ? signInStop(op.cli) : null;
          if (host.dialog) {
            // The seat's owner decides what happens next, at their own keyboard. The identity is
            // read once, now that the dialog is found, and the close that may follow (a
            // no-terminal owner's) is judged against this read: a pane whose process changed
            // while the owner looked is not closed. This run's own read wins; the state's record
            // is the fallback for a seat an earlier run launched; a live read is all that is left
            // for a dialog found before the seat was ever recorded — and it is the identity a
            // refused close writes back, so the next `up` has one to compare against.
            const settled = await atDialog(op.seat, here, op.label, reading, dialogIdentity(op.seat, here.pane), op.repairLine);
            const readback = settled === 'idle' ? idleOnwards() : undefined;
            if (readback !== undefined) await readback;
            break;
          }
          // A trust question is closed with no key and no text. The same for a permission or a
          // question, and for a vendor notice: it is never answered here, or anywhere.
          // The installed version is read only after the close: nothing sits between the reading
          // and the act it decides. A version outside the record's range never changes the
          // reading — a reading is never made less cautious by a version — it is what the
          // detail adds.
          const untested = () => (outcome === 'vendor notice' ? untestedOn(op.cli, host.cliVersion?.(op.cli) ?? null) : '');
          const closedIdentity = workspace && freshFolders.has(op.seat) ? dialogIdentity(op.seat, here.pane) : undefined;
          if (workspace && !host.closeWorkspace(session, workspace)) {
            // The close did not happen: nothing may claim it did, and the seat keeps its state
            // exactly as it is — a later `up` finds it where this run left it.
            held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: `${named?.name ?? signIn?.name ?? reading}; its workspace did not close; left as it is` }, untested() + (signIn === null ? '' : `  ${signIn.step}\n`));
            break;
          }
          if (!dropRecord(op.seat)) break;
          if (workspace) freshFolders.get(op.seat)?.rememberClosed(closedIdentity, here.pane);
          dropped.add(op.seat);
          const closed = `  its workspace was closed without ${outcome === 'trust' ? 'an answer' : 'input'} and the seat left out\n`;
          final(op.seat, { kind: 'left out', reason: named?.name ?? signIn?.name ?? reading }, untested() + closed + (signIn === null ? '' : `  ${signIn.step}\n`));
          break;
        }
        // An unread Codex prompt is not a missing CLI. Retain only this invocation's
        // submitted process, with complete births, a direct CLI anchor and the same launch
        // shell generation. Publishing this proof also keeps a provisional replacement
        // from restoring its predecessor after timeout; readiness itself remains refused.
        if (outcome === 'timeout' && op.cli === 'codex') rememberManagedLaunch(true);
        if (
          outcome === 'timeout' &&
          (host.dialog?.mode === 'prompt' ||
            host.dialog?.mode === 'notice' ||
            (host.dialog?.mode === 'close-no-terminal' && host.dialog.timeoutIsDialog === true))
        ) {
          // The idle wait ran out with the owner at a terminal: the owner is asked about the
          // timeout itself — open the pane, skip the seat, or stop cleanly. (The identity read is
          // the same one a found dialog makes; a prompt never closes on it.) A delegated run
          // takes the same stop as any dialog it finds: closed without input, its record saying
          // the timeout — never left at launched, which only a run that can ask may do.
          const settled = await atDialog(op.seat, here, op.label, 'timeout', dialogIdentity(op.seat, here.pane), op.repairLine);
          const readback = settled === 'idle' ? idleOnwards() : undefined;
          if (readback !== undefined) await readback;
          break;
        }
        dropped.add(op.seat);
        // Refresh the pane's current shell pid when leaving a seat at `launched` so a subsequent
        // restart never sees a stale shell pid from an older pane.
        const leftShell = host.processInfo?.(session, here.pane, true)?.shell ?? null;
        const leftShellStart = leftShell === null ? null : (host.processStartOf ?? processStartOf)(leftShell);
        if (leftShell !== null) {
          recordSeat(op.seat, {
            stage: 'launched',
            pane: here.pane,
            ...(here.workspace ? { workspace: here.workspace } : {}),
            pane_shell: leftShell,
            ...(leftShellStart !== null ? { pane_shell_start: leftShellStart } : {}),
          });
        }
        const read = endedRead ?? host.paneText?.(session, here.pane) ?? null;
        if (outcome === 'ended') {
          exitedToShell.add(op.seat);
          const startedEp = startedEndpoints.get(op.seat);
          if (startedEp !== undefined) {
            startedEndpoints.delete(op.seat);
            const stopped = host.stopManagedCodexEndpoint?.({
              dir: startedEp.dir,
              session,
              seat: op.seat,
              expectedUrl: startedEp.url,
            });
            if (stopped !== undefined && !stopped.stopped) {
              const said = `${op.seat}: ${stopped.why ?? 'the managed Codex endpoint could not be stopped'}`;
              hold(op.seat, `${said}\n`);
              host.log(op.seat, said);
            }
          }
          // The report says only what was read: the shell has been the pane's foreground
          // program for `endedFor` seconds — the whole time since it was first seen back in
          // this wait — and no CLI prompt is on the screen. The workspace is left open; the
          // seat stays at launched, and a later `up` resumes it — the same reading covers a CLI
          // that exited and one that never began.
          final(
            op.seat,
            { kind: 'left out', reason: `its pane has been back at its shell for ${endedFor} s and shows no CLI prompt; left at launched` },
            `${paneExcerpt(read, op.command)}  run \`team up\` again to resume it\n`,
          );
          break;
        }
        const waited = Math.round((host.now() - startedAt) / 1000);
        final(
          op.seat,
          { kind: 'left out', reason: 'timeout' },
          (readinessHold === undefined
            ? `  timed out after ${waited} s waiting for its idle prompt; the screen last read ${last}; left at launched\n`
            : `  timed out after ${waited} s waiting for readiness: ${readinessHold}; the screen last read ${last}; left at launched\n`)
            + idleWaitDiagnostic(op.cli, read, last)
            + `${paneExcerpt(read, op.command)}  run \`team up\` again to resume it\n`,
        );
        break;
      }
      case 'adopt': {
        reportProgress(op.seat, 'naming');
        // The host is read again with nothing between the readings and the write, and the same
        // proof the plan ran decides again. A changed world is a refusal, never a partial
        // adoption: no rename, no record.
        const agentsNow = host.agentList?.(session) ?? null;
        const processNow = host.processInfo?.(session, op.pane, true) ?? null;
        // A conversation change is proved again from the binding the records hold, with the
        // worktree and claim evidence read again now: a folder or a competing record that moved
        // since the plan refuses the adoption, never an exact-id proof on the new id.
        const rebound = op.rebound;
        const worktreeNow = rebound === undefined ? undefined : options?.restoreWorktree?.(op.seat, op.pane);
        const proof = restoreProof({
          seat: { name: op.seat, cli: op.cli },
          recorded: { stage: 'ready', pane: op.pane, workspace: op.workspace, launched: op.recordedLaunched },
          agents: agentsNow,
          process: processNow,
          foreground: host.foreground?.(session, op.pane) ?? null,
          recordedSession: rebound === undefined ? op.session : rebound.from,
          screen: host.paneText?.(session, op.pane) ?? null,
          ...(worktreeNow === undefined ? {} : { worktree: worktreeNow }),
          ...(op.sameProcess === true ? { allowSame: true } : {}),
        });
        if (rebound !== undefined && (proof.kind !== 'session' || proof.rebound?.to !== rebound.to)) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, {
            kind: 'left out',
            reason: proof.kind === 'none'
              ? proof.why
              : `its conversation no longer proves the change the plan read (${rebound.from} to ${rebound.to}); left as the host restored it`,
          });
          break;
        }
        if (proof.kind === 'none') {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: proof.why });
          break;
        }
        // The worktree stood in for a conversation id the CLI never reports: it is read again now,
        // with the pane's folder from this same host reading and the claims from disk.
        if (op.worktreeProof === true) {
          const entryNow = agentsNow?.find((agent) => agent.pane === op.pane);
          if (proof.kind !== 'cli' || options?.restoreBindingAbsent?.(op.seat) !== true
            || !paneInOwnWorktree(entryNow?.cwd, options?.restoreWorktree?.(op.seat, op.pane))) {
            held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: "its pane no longer stands in the seat's own worktree as the plan read it; left as the host restored it" });
            break;
          }
        }
        // The rename is the host's verified one, and where the host lists its agents the list is
        // read once more here: a call that returns true but leaves no name listed is held, and
        // the seat is left as the host restored it.
        const renamed = host.renameAgent(session, op.pane, op.seat)
          && await verifiedName(host, session, op.pane, op.seat, RENAME_VERIFY_MS, sharedSleep, () => stopped || closing());
        if (!renamed) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its pane was not named; left as the host restored it' });
          break;
        }
        // Line 2, after the name, as the launch's own rename does. A failed call is one line;
        // the seat stays re-tied.
        if (op.displayAgent && host.reportDisplayAgent && !host.reportDisplayAgent(session, op.pane, op.displayAgent)) {
          sayForSeat(op.seat, `${op.seat}: its display was not reported\n`);
        }
        // A record that never reached ready is re-tied by its conversation, but its stage and
        // its wait describe the screen, and the conversation says nothing about that. Only a
        // pane read at its idle prompt now, with herdr not reporting a turn, makes it ready and
        // clears the wait; a dialog, a running turn, unsent text or an unreadable screen keeps
        // both, and the seat is said as left out with its identity re-tied.
        // A pane the host restored runs a process no launch line started: a Claude seat's channel
        // flag is not on it, so its record says so (`channel_launch: false`) until the next launch.
        // A seat whose own launched process still runs keeps the record it has.
        const restoredChannel = op.sameProcess !== true && op.cli === 'claude-code' ? { channel_launch: false } : {};
        if (op.unready !== undefined) {
          const screenNow = host.paneText?.(session, op.pane) ?? null;
          const statusNow = agentsNow?.find((agent) => agent.pane === op.pane)?.status;
          const atPrompt = (proof.kind === 'session' || (op.worktreeProof === true && proof.kind === 'cli')) && screenNow !== null && screenNow !== ''
            && statusNow !== 'working' && readScreen(op.cli, screenNow).kind === 'idle';
          if (!atPrompt) {
            recordSeat(op.seat, {
              stage: op.unready,
              pane: op.pane,
              workspace: op.workspace,
              launched: launchedIdentity(processNow) ?? op.launched,
              ...(proof.kind === 'session' && op.session !== undefined ? { agent_session: op.session } : {}),
              ...restoredChannel,
            }, true);
            held = true;
            dropped.add(op.seat);
            final(op.seat, {
              kind: 'left out',
              reason: 're-tied to its restored pane; its screen is not at the idle prompt, so its record and any wait are kept',
            }, `  restored and re-tied: ${proof.sentence}\n`);
            break;
          }
        }
        recordSeat(op.seat, {
          stage: 'ready',
          pane: op.pane,
          workspace: op.workspace,
          // The identity the pane holds now, read in the same breath as the proof; the plan's
          // is the fallback for a reading the host could not give twice.
          launched: launchedIdentity(processNow) ?? op.launched,
          ...(proof.kind === 'session' && op.session !== undefined ? { agent_session: op.session } : {}),
          ...restoredChannel,
          // A record adopted from `launched` or from a wait, read at its idle prompt just now:
          // the dialog the record waited on is not there any more.
          ...(op.unready !== undefined ? { waiting: null } : {}),
        }, true);
        provedRestored.add(op.seat);
        dropped.add(op.seat);
        // The audit line for a conversation the record did not hold: the plan proved the pane by
        // the seat's own worktree, and the record now names the conversation the pane runs.
        const reboundLine = op.rebound === undefined
          ? ''
          : `  its conversation moved from ${op.rebound.from} to ${op.rebound.to} in the seat's own worktree; the record now names ${op.rebound.to}\n`;
        final(op.seat, { kind: 'ready' }, `  restored and re-tied: ${proof.sentence}\n${reboundLine}`);
        break;
      }
      case 'rename': {
        reportProgress(op.seat, 'naming');
        const here = place(op.seat, op.pane);
        if (!here) {
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'has no pane to name; left at launched' });
          break;
        }
        // Herdr lists a pane as an agent once it recognises the CLI in it; some CLIs (the jules
        // TUI) are recognised only after the rename, so waiting for the list alone never ends.
        // The pane's own foreground process names the CLI in that case: the pane is named by
        // its id, which is what `renameAgent` takes either way. The agent list stays the first
        // reading, and an unreadable pane is neither.
        const processNames = op.cli ? profileFor(op.cli)?.processNames ?? [] : [];
        const listed = (): boolean => host.agentPanes(session)?.includes(here.pane) === true;
        const wrappedGrok = (): boolean => {
          if (identities.get(op.seat)?.grok === undefined) return false;
          const frame = host.paneText?.(session, here.pane) ?? null;
          if (frame === null) return false;
          const read = readScreen('grok', frame);
          return (read.kind === 'idle' || isGrokPrivacyNotice(read)) && grokInFront(op.seat, here.pane, frame) !== null;
        };
        const runsCli = (): boolean =>
          reportedLiveAgent(host.foreground?.(session, here.pane) ?? null, processNames) || wrappedGrok();
        const cancelled = (): boolean => stopped || closing();
        const seen = await until(
          op.seconds,
          2000,
          host,
          () => listed() || runsCli(),
          sharedSleep,
          cancelled,
        );
        if (stopped || closing()) {
          // A closing host cancelled the wait: the pane exists but was never read into the agent
          // list, which is not the same as it never appearing. The seat keeps the stage it had.
          stopped = true;
          abort = true;
          break;
        }
        if (!seen) {
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'was not in the agent list in time; left at launched' });
          break;
        }
        // Naming is one call, then one retry, and each answer is verified against the agent
        // list: a rename that returns true but leaves no name listed is not a name. A pane the
        // host already lists under the seat's name is not renamed again. A pane the host has
        // begun naming for another seat is never renamed here: it is that seat's, and a rename
        // would take it. The retry waits for herdr to detect the CLI as an agent first: its
        // startup can still be pending when the CLI's own prompt appears. A name that is still
        // not listed after both attempts leaves the seat at launched, with the reason reported.
        const listsName = (): boolean =>
          host.agentList?.(session)?.some((agent) => agent.pane === here.pane && agent.name === op.seat) === true;
        const verify = (ms: number): Promise<boolean> =>
          verifiedName(host, session, here.pane, op.seat, ms, sharedSleep, cancelled);
        const freshGrok = () => identities.get(op.seat)?.grok === undefined
          ? null : grokInFront(op.seat, here.pane, host.paneText?.(session, here.pane) ?? null);
        const nameHolder = () => {
          const agents = host.agentList?.(session, true);
          if (!agents || agents.some((agent) => agent.pane === here.pane && agent.name !== null && agent.name !== op.seat)) return null;
          const holders = agents.filter((agent) => agent.name === op.seat);
          return holders.length === 1 && holders[0]?.pane !== here.pane ? holders[0] ?? null : null;
        };
        const releaseOldName = (): boolean => {
          const candidate = freshGrok()?.grok;
          const old = nameHolder();
          const records = host.seatStates?.(session);
          if (!candidate || !old || !records || !host.clearAgentName
            || Object.entries(records).some(([name, record]) => name !== op.seat && record?.pane === old.pane)) return false;
          const cwd = host.paneCwd?.(session, old.pane) ?? old.cwd;
          if (cwd === null || host.grokProcesses?.realpath(cwd) !== candidate.cwd) return false;
          const front = () => host.processInfo?.(session, old.pane, true) ?? null;
          const before = front();
          if (before === null || !paneHoldsOnlyShell(before)) return false;
          const born = bornOf(before.shell);
          if (born === null || !bareShellEmptyPrompt(host.paneText?.(session, old.pane) ?? null, undefined, cwd)) return false;
          const current = nameHolder();
          if (current?.pane !== old.pane || current.workspace !== old.workspace || !guardRestore(op.seat)) return false;
          const after = front();
          return after?.shell === before.shell && paneHoldsOnlyShell(after) && bornOf(before.shell) === born
            && host.clearAgentName(session, old.pane, op.seat);
        };
        let renameError: string | undefined;
        let handoffTried = false;
        const askName = (): boolean => {
          const result = () => host.renameAgentResult?.(session, here.pane, op.seat)
            ?? { ok: host.renameAgent(session, here.pane, op.seat) };
          let answer: AgentRenameResult = result();
          if (!answer.ok && answer.code === 'agent_name_taken' && op.cli === 'grok' && !handoffTried) {
            handoffTried = true;
            if (releaseOldName()) answer = result();
          }
          if (!answer.ok && (answer.code || answer.message)) {
            renameError = plainLine([answer.code, answer.message].filter(Boolean).join(': '));
          }
          return answer.ok;
        };
        // A CLI herdr does not detect (`herdr_status: unreliable`, the jules TUI on herdr 0.7.x)
        // is never listed, so no rename of its pane can be verified. The pane is declared an
        // agent to herdr first, and the rename below is verified against the list as for any
        // other seat, only when the pane is proven this seat's (`declarablePane`) and its own
        // foreground process is the seat's CLI.
        if (op.cli && host.reportAgent
          && (herdrUnreliable(op.cli) || identities.get(op.seat)?.grok !== undefined)
          && declarablePane(host, session, here.pane, op.seat) && runsCli()) {
          if (host.reportAgent(session, here.pane, op.cli)) {
            host.log(op.seat, `herdr did not detect its ${op.cli} pane; declared it an agent so it can be named`);
          }
        }
        let outcome: RenameOutcome;
        if (namedForAnotherSeat(host, session, here.pane, op.seat)) {
          outcome = 'other seat';
        } else if (listsName()) {
          outcome = 'named';
        } else if (askName() && await verify(RENAME_VERIFY_MS)) {
          outcome = 'named';
        } else {
          // The first answer is not a listed name: wait for herdr to detect the pane as an
          // agent, then ask once more, and verify that answer the same way.
          await until(RENAME_DETECT_MS / 1000, RENAME_VERIFY_POLL_MS, host, listed, sharedSleep, cancelled);
          if (stopped || closing()) {
            // A closing host cancelled the naming wait: the seat keeps the stage it had.
            stopped = true;
            abort = true;
            break;
          }
          if (namedForAnotherSeat(host, session, here.pane, op.seat)) {
            outcome = 'other seat';
          } else if (listsName()) {
            outcome = 'named';
          } else if (askName() && await verify(RENAME_VERIFY_MS)) {
            outcome = 'named';
          } else {
            outcome = 'not named';
          }
        }
        if (stopped || closing()) {
          // A closing host cancelled the naming wait: the seat keeps the stage it had.
          stopped = true;
          abort = true;
          break;
        }
        if (outcome === 'other seat') {
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its pane is named for another seat; left at launched' });
          break;
        }
        if (outcome !== 'named') {
          const live = freshGrok();
          const listed = live === null ? null : host.agentList?.(session, true) ?? null;
          if (live !== null && listed !== null
            && !listed.some((agent) => agent.pane === here.pane && agent.name !== null && agent.name !== op.seat)) {
            recordSeat(op.seat, { stage: 'launched', pane: here.pane, launched: live,
              ...(here.workspace === undefined ? {} : { workspace: here.workspace }),
              ...laterLaunchSession(op.seat, here.pane, op.cli ?? ''),
            }, false, true);
          }
          dropped.add(op.seat);
          if (renameError) namingFailures.set(op.seat, renameError);
          final(op.seat, { kind: 'left out', reason: renameError === undefined
            ? 'its name was not listed after the rename; left at launched'
            : `herdr refused its name (${renameError}); left at launched` });
          break;
        }
        recordSeat(op.seat, {
          stage: 'named',
          pane: here.pane,
          ...laterLaunchSession(op.seat, here.pane, op.cli ?? ''),
          ...(here.workspace ? { workspace: here.workspace } : {}),
          ...(identities.has(op.seat) ? { launched: identities.get(op.seat) } : {}),
        });
        // Rules carried on the launch line, or prepended to each brief: there is nothing left
        // to deliver, so the seat is ready at its name.
        if (op.rules !== 'message') {
          recordSeat(op.seat, {
            stage: 'ready',
            rules: op.rules,
            pane: here.pane,
            ...laterLaunchSession(op.seat, here.pane, op.cli ?? ''),
            ...(here.workspace ? { workspace: here.workspace } : {}),
            ...(identities.has(op.seat) ? { launched: identities.get(op.seat) } : {}),
          });
          finishReady(op.seat);
        }
        // Line 2, after the name. Absent on a host that does not launch seats. A call that
        // fails is one line; the seat stays named, and nothing here reads the owner's terminal.
        if (
          op.displayAgent &&
          host.reportDisplayAgent &&
          !host.reportDisplayAgent(session, here.pane, op.displayAgent, SIDEBAR_TTL_CAP_MS)
        ) {
          sayForSeat(op.seat, `${op.seat}: its display was not reported\n`);
        }
        break;
      }
      case 'relabel': {
        // The seat stays. Neither call types into the pane or launches it again.
        if (host.renameWorkspace && !host.renameWorkspace(session, op.workspace, op.title)) {
          sayForSeat(op.seat, `${op.seat}: its title was not reported\n`);
        }
        if (
          host.reportDisplayAgent &&
          !host.reportDisplayAgent(session, op.pane, op.displayAgent, SIDEBAR_TTL_CAP_MS)
        ) {
          sayForSeat(op.seat, `${op.seat}: its display was not reported\n`);
        } else if (host.reportDisplayAgent && op.differs !== undefined) {
          host.log(op.seat, `sidebar line 2 painted from the pane: ${op.differs}`);
        }
        break;
      }
      case 'deliver': {
        reportProgress(op.seat, 'sending its rules');
        if (op.notice) hold(op.seat, `${op.seat}: ${op.notice}\n`);
        const here = place(op.seat, op.pane);
        const file = { text: op.rules, path: op.path, line: op.line, seat: op.seat };
        // Rules that rode the launch line are delivered: the CLI took them as its initial prompt.
        // A seat this run did not launch is never typed into to give it its rules (no pane
        // messaging): its rules file is written, and the rules reach it with its next launch.
        // Absolute: rules are never typed into any pane. Only a launch line that carried them
        // delivers them; any other seat, launched by this run or not, gets its file written and
        // is left out until a launch carries them.
        if (here && !rulesAtLaunch.has(op.seat) && options?.restoreCarriedRules?.(op.seat, op.rules) !== true) {
          const written = await host.deliverRules?.(session, here.pane, op.cli, { ...file, writeOnly: true }, op.seconds);
          if (stopped) break;
          dropped.add(op.seat);
          // A profile that names no launch prompt can never carry the line, on this launch or on
          // a restart that builds the same one: the report says so instead of advising a restart.
          const held = written === true ? '; its rules file is written' : '';
          final(op.seat, {
            kind: 'left out',
            reason: op.launchCanCarryRules === false
              ? `rules not typed: its CLI takes no initial prompt at launch, so no launch carries them${held}`
              : `rules not typed: its rules ride only a launch${held}: run team restart ${op.seat} to carry them`,
          });
          break;
        }
        if (stopped) break;
        if (!here) {
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its rules were not delivered; left at named' });
          break;
        }
        // A seat with no first turn shows nothing between its first idle screen and its inbox
        // server coming up: ready waits for this launch's own listener, and says so if it is late.
        let listening = false;
        if (op.awaitInbox !== undefined) {
          const since = launchStarts.get(op.seat) ?? 0;
          listening = await awaitInboxListener(op.awaitInbox, session, op.seat, since, () => stopped || closing(), () => host.now(), sharedSleep);
          if (stopped) break;
          if (!listening) {
            const late = `${op.seat}: still starting: its inbox did not answer within ${String(INBOX_WAIT_MS / 1000)} s; a message sent now waits in its inbox`;
            hold(op.seat, `${late}\n`);
            host.log(op.seat, late);
          }
        }
        recordSeat(op.seat, {
          stage: 'ready',
          rules: 'message',
          pane: here.pane,
          ...laterLaunchSession(op.seat, here.pane, op.cli),
          ...(identities.has(op.seat) ? { launched: identities.get(op.seat) } : {}),
        });
        // Mail sent while the seat was being replaced was held for this launch (a send holds while
        // the record is not ready), and this seat has no first turn that would find it: its first
        // turn is that mail's own copies, started on its thread. The inbox is read only after the
        // record says ready, so a send that read the seat as starting wrote its drop before this.
        const standing = standingThreads.get(op.seat);
        if (op.awaitInbox !== undefined && listening && standing !== undefined && !standing.prompted) {
          const text = mailFirstTurn(op.awaitInbox, session, op.seat, host.home ?? homedir());
          if (text !== null) {
            const turn = await (host.standingTurn ?? startStandingTurn)({ url: standing.url, threadId: standing.threadId, text });
            host.log(op.seat, turn.ok ? 'mail landed during its launch; its first turn carries it' : `mail landed during its launch, and its first turn did not start (${turn.why}); the watch wakes it`);
          }
        }
        finishReady(op.seat);
        break;
      }
      case 'watch': {
        if (watchHeld) {
          host.say('watch: not started; the old watch is not confirmed gone\n');
          host.log('watch', 'not started; the old watch is not confirmed gone');
          break;
        }
        // The file lands before the pane's command can read it. The pane is recorded once the
        // command has started, so a run whose typing failed leaves no watch in the state.
        const here = places.get(op.label);
        if (here && op.file) host.noteWatchFile?.(here.pane, op.file);
        if (!here || !host.paneRun(session, here.pane, op.command)) {
          watchFailed = true;
          host.say('watch: it did not start\n');
          host.log('watch', 'it did not start');
          break;
        }
        host.noteWatch?.(here.pane, here.workspace);
        host.say('watch: started\n');
        host.log('watch', 'started');
        break;
      }
      case 'bus': {
        if (op.pane !== undefined && op.workspace !== undefined) {
          // The Bus workspace outlived the Bus: its pane is reused, and every reading the typing
          // is judged by is taken here, immediately before it. A pane holding anything beside its
          // own shell — or one the host cannot read — is not typed into, and no second workspace
          // is made in its place: a duplicate Bus would answer the same route twice.
          const said = (why: string) => {
            host.say(`bus: its workspace ${op.workspace} ${why}\n`);
            host.log('bus', `its workspace ${op.workspace} ${why}`);
          };
          const panes = host.workspacePanes?.(session, op.workspace) ?? null;
          if (panes === null) {
            said('could not be read; not started there, and no second workspace was made');
            break;
          }
          if (!panes.includes(op.pane)) {
            said('no longer lists its pane; not started there, and no second workspace was made');
            break;
          }
          const process = host.processInfo?.(session, op.pane) ?? null;
          if (process === null) {
            said('holds a pane that could not be read; not started there, and no second workspace was made');
            break;
          }
          if (!paneHoldsOnlyShell(process)) {
            said('holds a process beside its shell; not started there');
            break;
          }
          const named = host.agentList?.(session) ?? null;
          if (named === null) {
            said('holds a pane whose name could not be read; not started there, and no second workspace was made');
            break;
          }
          if (named.some((agent) => agent.pane === op.pane && agent.name !== null)) {
            said('holds a pane named for a seat; not started there, and no second workspace was made');
            break;
          }
          if (!host.paneRun(session, op.pane, op.command)) {
            host.say('bus: it did not start; seats poll their inboxes\n');
            host.log('bus', 'it did not start');
            break;
          }
          host.noteBus?.(op.pane, op.workspace);
          busLive = true;
          host.say('bus: started\n');
          host.log('bus', 'started');
          break;
        }
        const here = places.get(op.label);
        if (!here || !host.paneRun(session, here.pane, op.command)) {
          host.say('bus: it did not start; seats poll their inboxes\n');
          host.log('bus', 'it did not start');
          break;
        }
        host.noteBus?.(here.pane, here.workspace);
        busLive = true;
        host.say('bus: started\n');
        host.log('bus', 'started');
        break;
      }
      case 'end': {
        // The stop types nothing: the verified CLI process is signalled (src/launch/stop-signal.ts).
        if (!host.endCli) {
          unasked(op, 'this run cannot end a CLI process; left as it is', 'this run cannot end a CLI process; its workspace was closed');
          break;
        }
        const ended = await host.endCli(session, op.pane, op.seat, op.cli, op.seconds, op.proven);
        if (!ended.ok) {
          unasked(op, `${ended.why}; left as it is`, `${ended.why}; its workspace was closed`);
          break;
        }
        host.log(op.seat, ended.how === 'kill' ? `its CLI did not end on SIGTERM in ${op.seconds} s; pid ${ended.pid ?? '?'} got SIGKILL` : ended.how === 'term' ? `its CLI ended on SIGTERM (pid ${ended.pid ?? '?'}); nothing was typed` : 'its CLI had already ended');
        break;
      }
      case 'gone': {
        // A profile herdr cannot report is never in the agent list, so the list would answer
        // "gone" before the key was pressed. The pane's own foreground process is the reading
        // there: no process of the CLI's names is the seat left. An unreadable pane is not a
        // departure, exactly as the launch's shell wait treats it.
        const profile = op.cli ? profileFor(op.cli) : null;
        const processNames = profile?.processNames ?? [];
        const gone = await until(
          op.seconds,
          2000,
          host,
          () => {
            if (profile?.herdrStatus !== 'unreliable') {
              return host.agentPanes(session)?.includes(op.pane) === false;
            }
            const foreground = host.foreground?.(session, op.pane) ?? null;
            if (foreground === null) return false;
            return !reportedLiveAgent(foreground, processNames);
          },
          sharedSleep,
          () => stopped || closing(),
        );
        if (!gone) {
          // A closing host cancelled the wait: the pane was not read again, which is not a
          // timeout. Nothing is finished or closed for it here; the stop pass owns the seat.
          if (closing()) {
            stopped = true;
            abort = true;
            break;
          }
          if (op.closeUnasked && op.workspace) {
            if (!host.closeWorkspace(session, op.workspace)) {
              held = true;
              finish(op.seat, 'timed out leaving its pane; its workspace did not close');
            } else {
              if (dropRecord(op.seat)) finish(op.seat, 'timed out leaving its pane; its workspace was closed');
            }
          } else {
            held = true;
            finish(op.seat, op.unasked ? `timed out leaving its pane; left as it is (${op.unasked})` : 'timed out leaving its pane; left as it is');
          }
          dropped.add(op.seat);
        }
        break;
      }
      case 'relaunch': {
        reportProgress(op.seat, 'launching');
        // The launch preconditions come first: the exit below must never run for a seat whose
        // relaunch would then be refused (a load reading over the gate left a bare shell).
        if (!allowBeforeExit(op.seat)) break;
        // The plan found a restored pane that is not the seat's running form: the bare CLI on a
        // seat whose own line starts a wrapper (adopting it would leave the wrapper's settings
        // behind), or a Codex seat whose recorded managed endpoint died with the host (adopting
        // it would leave the seat on Codex's own endpoint). The CLI is exited in that same pane —
        // its recorded workspace is neither closed nor replaced — and the steps after this one
        // launch the seat through its own line there, resuming the conversation where one is
        // proven. The plan's reading may be minutes
        // old, so the host is read again with nothing between the readings and the exit, and the
        // same proof decides: a changed world is a refusal, never a partial exit. The exit word
        // is typed only into a fresh idle prompt. A working turn, unsent text, or any other
        // screen is left where it stands, and nothing is typed.
        const agentsNow = host.agentList?.(session) ?? null;
        const processNow = host.processInfo?.(session, op.pane) ?? null;
        // A conversation change is proved again exactly as an adoption proves it: from the
        // recorded binding, with the worktree and claim evidence read again now.
        const rebound = op.rebound;
        const proofOf = (agents: HerdrAgent[] | null, process: PaneProcesses | null) => {
          const worktree = rebound === undefined ? undefined : options?.restoreWorktree?.(op.seat, op.pane);
          return restoreProof({
            seat: { name: op.seat, cli: op.cli },
            recorded: { stage: 'ready', pane: op.pane, workspace: op.workspace, launched: op.launched },
            agents,
            process,
            foreground: host.foreground?.(session, op.pane) ?? null,
            recordedSession: rebound === undefined ? op.session : rebound.from,
            screen: host.paneText?.(session, op.pane) ?? null,
            ...(op.endpoint === true ? { allowSame: true } : {}),
            ...(worktree === undefined ? {} : { worktree }),
          });
        };
        const proof = proofOf(agentsNow, processNow);
        if (rebound !== undefined && (proof.kind !== 'session' || proof.rebound?.to !== rebound.to)) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, {
            kind: 'left out',
            reason: proof.kind === 'none'
              ? proof.why
              : `its conversation no longer proves the change the plan read (${rebound.from} to ${rebound.to}); nothing typed`,
          });
          break;
        }
        // A dead-endpoint relaunch (`op.endpoint`) exists to give the seat a fresh managed
        // server, not to carry a conversation: the weak proof — the CLI alone at an idle
        // prompt — is enough there. A model or channel relaunch whose record has no
        // conversation id is the same kind of launch: the record's own line, nothing resumed.
        // A relaunch that names a conversation still needs that conversation on the pane.
        const proven = proof.kind === 'session'
          || ((op.endpoint === true || op.session === undefined) && proof.kind === 'cli');
        if (!proven) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, {
            kind: 'left out',
            reason: proof.kind === 'none'
              ? proof.why
              : 'its pane no longer proves the recorded conversation; nothing typed',
          });
          break;
        }
        const listedNow = agentsNow?.find((agent) => agent.pane === op.pane && (agent.name === null || agent.name === op.seat));
        // A launcher-bypass relaunch is authorised by structure, never by screen text, and the
        // structure is proven again here, right before any key: the seat's record still names the
        // launch the plan read (nothing launched it since), and the pane still holds a process
        // team did not launch. Either changed: nothing is typed.
        if (op.launcherBypass === true) {
          const storedNow = host.seatStates?.(session)?.[op.seat]?.launched;
          const sameRecord = storedNow !== undefined && JSON.stringify(storedNow) === JSON.stringify(op.launched);
          if (!sameRecord || seatProcessVerdict(storedNow, processNow) !== 'replaced') {
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: 'its record or its process changed since the plan; nothing typed' });
            break;
          }
        }
        // That relaunch may also exit a provider-error screen (a turn that failed on the model),
        // but only while the composer itself is empty: a draft, a dialog or a working turn is
        // still refused below, and no other repair widens.
        const composerEmpty = (frame: string | null | undefined): boolean =>
          frame != null && frame !== '' && classifyComposer(op.cli, frame.split('\n')).kind === 'idle';
        const screenKind = (): ScreenKind => {
          const read = host.classify(session, op.pane, op.cli);
          // This step only exits the CLI to launch it again, and a signed-out prompt takes that.
          if (read === 'login') return launchKind(stopReading(readScreen(op.cli, host.paneText?.(session, op.pane) ?? undefined)).kind);
          return read === 'provider error' && op.launcherBypass === true && composerEmpty(host.paneText?.(session, op.pane)) ? 'idle' : read;
        };
        const kind = screenKind();
        if (listedNow?.status === 'working' || kind === 'working') {
          // A seat that came back working is left to finish its turn: nothing is typed and the
          // run does not fail on it (the restore sweep reports it as skipped working).
          skippedWorking.add(op.seat);
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'is working; nothing typed' });
          break;
        }
        if (kind === 'unsent') {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'holds unsent text; nothing typed' });
          break;
        }
        // A Codex TUI that could not open the conversation because another app-server still
        // held it ("This conversation is open in another app"): no composer, nothing to lose,
        // and its own exit key leaves. Only that exact screen, read fresh before the key.
        // The whole frame must be that screen (codexThreadLockedScreen: the exact lock rows last,
        // no composer), and the same frame must classify as no dialog, draft or working turn.
        const lockedFrame = (frame: string | null): boolean => {
          if (op.cli !== 'codex' || !codexThreadLockedScreen(frame)) return false;
          const read = launchKind(readScreen(op.cli, frame ?? undefined).kind);
          return read === 'provider error' || read === 'unknown';
        };
        const locked = kind !== 'idle' && lockedFrame(host.paneText?.(session, op.pane) ?? null);
        // Allow-list: the profile idle prompt is the only screen that may be typed into. A
        // permission, trust, question, or unknown dialog that appeared after the plan holds
        // here, with nothing typed.
        if (kind !== 'idle' && !locked) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'is not at an idle prompt; nothing typed' });
          break;
        }
        const profile = profileFor(op.cli);
        if (profile === null) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its CLI has no profile to exit with; left as it is' });
          break;
        }
        // Prepare the channel before exiting. A refusal keeps the running CLI untouched;
        // the restore proof above still governs input.
        const launchAfter = launches.get(op.seat);
        if (launchAfter?.channel !== undefined) {
          const linkTarget = launchAfter.claudeSettingsLink?.targetPath;
          const prepared = launchAfter.cwd === undefined
            ? { ok: false as const, reason: 'a Claude channel requires a fresh scoped workspace; restart the seat' }
            : prepareChannelConfig({ ...launchAfter.channel, seat: op.seat, session, cwd: launchAfter.cwd, ...(linkTarget === undefined ? {} : { claudeSettingsTarget: linkTarget }) });
          if (!prepared.ok) {
            leftOut(op.seat, `its channel could not be prepared: ${prepared.reason}; left running, nothing typed`);
            break;
          }
          try { channelApprovalCommand(launchAfter.command, launchAfter.channel.root, session, op.seat, launchAfter.cwd === undefined ? undefined : join(launchAfter.cwd, '.mcp.json')).check(); }
          catch (error) {
            prepared.lease.release();
            leftOut(op.seat, `its channel could not be prepared: ${error instanceof Error ? error.message : String(error)}; left running, nothing typed`);
            break;
          }
          preparedChannels.set(op.seat, prepared);
        }
        const releasePrepared = (): void => {
          const ready = preparedChannels.get(op.seat);
          if (ready?.ok) ready.lease.release();
          preparedChannels.delete(op.seat);
        };
        // The CLI is ended, never typed into: its own process, proven against the seat's
        // record, gets SIGTERM, and at most one SIGKILL after the profile's exit time
        // (src/launch/stop-signal.ts). The conversation is on disk as the CLI writes it, so the
        // launch after this resumes it exactly as it did after a typed exit. The idle reading
        // above still stands: a dialog, a draft or a running turn is never ended here.
        let refused: string | null = null;
        if (!host.endCli) {
          refused = 'this run cannot end a CLI process; left as it is';
        } else if (locked && (!lockedFrame(host.paneText?.(session, op.pane) ?? null)
          || JSON.stringify(host.processInfo?.(session, op.pane) ?? null) !== JSON.stringify(processNow))) {
          // The lock screen is read fresh once more, with the process: a draft or a dialog that
          // took its place since the plan is never ended.
          refused = 'its screen or its process changed before the stop; nothing was signalled';
        } else if (!locked && screenKind() !== 'idle') {
          // Read again after the channel was prepared, with nothing between it and the signal.
          refused = 'is not at an idle prompt; nothing was signalled';
        } else {
          // The pane this op proved above (its conversation, or the launcher-bypass structure):
          // a seat the terminal host restored runs pids its record does not name.
          // Asked right before each signal: the host still gives this pane to the seat, on the same
          // proof and conversation, and calls no turn or prompt on it.
          const refusal = (signal: 'SIGTERM' | 'SIGKILL'): string | null => {
            const agents = host.agentList?.(session) ?? null;
            const again = proofOf(agents, host.processInfo?.(session, op.pane) ?? null);
            if (again.kind === 'none') return again.why;
            if (again.kind !== proof.kind || (again.kind === 'session' && again.rebound?.to !== (proof.kind === 'session' ? proof.rebound?.to : undefined))) {
              return 'its conversation changed since it was proven';
            }
            return signalProblem(signal, { seat: op.seat, cli: op.cli, pane: op.pane, workspace: op.workspace, proven: true }, {
              agents: () => agents,
              screen: () => host.paneText?.(session, op.pane),
              home: host.home,
              // Codex's "open in another app" frame has no box at all: that whole frame stands for
              // the empty box of the SIGTERM, and waives nothing else.
              ...(locked ? { noComposer: lockedFrame } : {}),
            });
          };
          const ended = await host.endCli(session, op.pane, op.seat, op.cli, profile.exitTimeout, processNow, refusal);
          if (!ended.ok) refused = `${ended.why}; left as it is`;
          else if (ended.how === 'kill') host.log(op.seat, `its CLI did not end on SIGTERM in ${profile.exitTimeout} s; pid ${ended.pid ?? '?'} got SIGKILL`);
        }
        if (refused !== null) {
          releasePrepared();
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: refused });
          break;
        }
        // The pane is back at its own shell when nothing but the shell is in front. The wait is
        // the profile's exit time; a pane that does not come back is left exactly as it is, its
        // record untouched, so the next run reads the same world this one left.
        const back = await until(
          profile.exitTimeout,
          2000,
          host,
          () => paneHoldsOnlyShell(host.processInfo?.(session, op.pane) ?? null),
          sharedSleep,
          () => stopped || closing(),
        );
        if (!back) {
          releasePrepared();
          if (closing()) {
            stopped = true;
            abort = true;
            break;
          }
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: `its pane was not back at its shell in ${profile.exitTimeout} s; left as it is` });
          break;
        }
        // The same pane, still in its recorded workspace, named for no other seat: the launch
        // steps after this one run there. Anything else is left exactly as it is.
        const agentsAfter = host.agentList ? host.agentList(session) : null;
        const entryAfter = agentsAfter?.find((agent) => agent.pane === op.pane);
        const foreign = entryAfter !== undefined && entryAfter.name !== null && entryAfter.name !== op.seat;
        const panesAfter = host.workspacePanes ? host.workspacePanes(session, op.workspace) : null;
        const inWorkspace = panesAfter !== null
          ? panesAfter.includes(op.pane)
          : entryAfter?.workspace === op.workspace;
        const shellAfter = host.processInfo?.(session, op.pane, true) ?? null;
        if (agentsAfter === null || foreign || !inWorkspace
          || shellAfter === null || !paneHoldsOnlyShell(shellAfter)) {
          releasePrepared();
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its pane did not come back to its shell in the recorded workspace; left as it is' });
          break;
        }
        // The seat stands on its recorded pane with nothing but its shell in front, and the
        // launch steps after this one run there. Its record is kept, never dropped — a drop is
        // for a pane this run closed — and moves to launched on that same pane: a line that
        // fails to run, or one stopped at a dialog, leaves a seat a later `up` reads as launched
        // there, never as one that ended with its pane still open. The identity the record holds
        // stays: a pane back at its shell alone gives no new process reading to record.
        recordSeat(op.seat, { stage: 'launched', pane: op.pane, workspace: op.workspace });
        // The launch steps after this one run the seat's line in that same pane, with no
        // `reuse` flag on the launch op: the shell is already at its prompt, so the idle wait
        // that follows reads the line it typed for submission and takes its end from the
        // foreground, exactly as for a launch that reuses a recorded pane.
        reusedPanes.add(op.seat);
        keepShell(op.seat, shellAfter.shell);
        relaunched.set(op.seat, op.endpoint === true ? 'endpoint' : 'own-line');
        break;
      }
      case 'repair': {
        reportProgress(op.seat, 'launching');
        // As for a relaunch: the close below stops the seat, so its launch must be allowed first.
        if (!allowBeforeExit(op.seat)) break;
        // The pane holds a process team did not launch (or no CLI at all): the workspace is
        // closed with no key and no text sent into it, the seat's launch state is cleared, and
        // the steps after this one launch the seat fresh, exactly as for a seat never launched.
        //
        // The close is the one destructive thing here, and the plan's reading may be minutes
        // old. Read herdr again, with nothing between these reads and the close, and close
        // only what is provably still the seat's stale pane: herdr must name this seat on the
        // recorded pane, that pane's workspace must be the recorded one, the process reading
        // must still be gone or replaced against the record, and a replaced pane's screen must
        // not read working. A drift close asks the opposite of the process: it must still be
        // the one team launched, the model must still differ, and the seat must still be free.
        // Anything else: nothing closed, nothing launched for this seat, its state left as it
        // is, and the seat out of this run.
        const agentListNow = host.agentList ? host.agentList(session) : null;
        // The feature-settings dialog is closed with no key and no menu choice. The host
        // restore clears the name, so the pane is found by its id. Immediately before the
        // close the screen must still be that dialog, the process this seat's CLI, the
        // conversation the one recorded, and the seat not working.
        if (op.dialog) {
          const listed = agentListNow?.find((agent) => agent.pane === op.pane && (agent.name === null || agent.name === op.seat));
          const panes = host.workspacePanes ? host.workspacePanes(session, op.workspace) : null;
          const text = host.paneText?.(session, op.pane) ?? null;
          const place = listed !== undefined && listed.workspace === op.workspace
            && panes !== null && panes.length === 1 && panes[0] === op.pane;
          // Read again immediately before the close. The screen must be the dialog itself,
          // the process must be this seat's CLI, the pane must still hold the recorded
          // conversation, and the seat must not be working. No key is sent either way.
          const still = place && featureDialogClose({
            screen: text,
            cli: op.cli,
            launched: op.launched,
            processes: host.processInfo?.(session, op.pane) ?? null,
            foreground: host.foreground?.(session, op.pane) ?? null,
            liveSession: listed?.session,
            recordedSession: op.session,
            status: listed?.status,
          });
          if (!still) {
            held = true;
            dropped.add(op.seat);
            const working = listed?.status === 'working' || (text !== null && readScreen(op.cli, text).kind === 'working');
            const reason = !place || !featureDialog(text)
              ? 'its pane is no longer the feature-settings dialog; nothing closed'
              : working
                ? 'the process in its pane is working; nothing closed'
                : 'its pane does not run its own CLI on the recorded conversation; nothing closed';
            final(op.seat, { kind: 'left out', reason });
            break;
          }
          if (!host.closeWorkspace(session, op.workspace)) {
            held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: 'its workspace did not close; left as it is' });
            break;
          }
          if (!dropRecord(op.seat)) break;
          relaunched.set(op.seat, 'replaced');
          break;
        }
        const named = agentListNow?.find((agent) => agent.name === op.seat);
        // A drift close re-reads the pane even when the host cleared the seat's name (a restore
        // clears it): the process identity and the model, not the name, are what it closes on.
        // A seat the host names on another pane still refuses; any other repair keeps the name
        // binding it always had.
        const listed = named
          ?? (op.drift ? agentListNow?.find((agent) => agent.pane === op.pane && agent.name === null) : undefined);
        if (!listed || listed.pane !== op.pane || listed.workspace !== op.workspace) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'herdr no longer shows this seat on its recorded pane; nothing closed; run team status' });
          break;
        }
        const panes = host.workspacePanes ? host.workspacePanes(session, op.workspace) : null;
        if (panes === null || panes.length === 0) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its pane could not be read; nothing closed' });
          break;
        }
        if (panes.length !== 1 || panes[0] !== op.pane) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its workspace holds other panes; nothing closed (close its pane there, then run team up)' });
          break;
        }
        const verdict = seatProcessVerdict(op.launched, host.processInfo?.(session, op.pane));
        // Set when this repair is a reload whose re-read passed. Logged once, immediately
        // before the close, and not on any refusal above it.
        let reloadDetail: string | undefined;
        if (op.reload) {
          const refuse = (reason: string) => {
            held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason });
          };
          if (verdict === 'unknown') {
            refuse('its pane could not be read; nothing closed');
            break;
          }
          if (verdict !== 'same') {
            refuse('the process in its pane is not the one team launched; nothing closed');
            break;
          }
          const kind = closeKind(op.pane, op.cli);
          const status = listed.status;
          if (status === 'working' || kind === 'working') {
            refuse('is working; nothing closed');
            break;
          }
          if (kind === 'unsent') {
            refuse('holds unsent text; nothing closed');
            break;
          }
          // herdr's own status is the last word on a screen the profile cannot read: one it
          // reports idle or done is closed without typing into it, exactly as `reload` and
          // `restart` read it before the close. A working seat was refused above.
          if (!(unreadIdle(status) && (kind === 'idle' || kind === 'unknown'))) {
            refuse('is not at an idle prompt; nothing closed');
            break;
          }
          reloadDetail = op.reload.detail;
        } else if (op.drift) {
          // The process must still be the one team launched: a drift close is not the
          // stale-pane repair. Then the model must still differ, and the seat must still
          // be free. A match is the seat's again and is not an error. Anything unreadable
          // closes nothing.
          const refuse = (reason: string, error: boolean) => {
            if (error) held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason });
          };
          if (verdict === 'unknown') {
            refuse('its pane could not be read; nothing closed', true);
            break;
          }
          if (verdict !== 'same') {
            refuse('the process in its pane is not the one team launched; nothing closed', true);
            break;
          }
          const text = host.paneText?.(session, op.pane) ?? null;
          const running = text === null || text === '' ? null : runningModel(op.cli, text);
          if (text === null || text === '' || running === null) {
            refuse('its pane could not be read; nothing closed', true);
            break;
          }
          if (!modelDiffers(running, op.drift)) {
            // The seat's own model is back on the pane: the plan's drift is gone, and nothing
            // was repaired.
            provedRestored.add(op.seat);
            refuse('its model matches the file again; left as it is', false);
            break;
          }
          const kind = closeKind(op.pane, op.cli);
          const status = listed.status;
          if (status === 'working' || kind === 'working') {
            // A seat that came back working is left to finish its turn: nothing is closed and
            // the run does not fail on it (the restore sweep reports it as skipped working).
            skippedWorking.add(op.seat);
            refuse(`its model drifted; left as it is (${op.drift.way})`, false);
            break;
          }
          if (!((status === 'idle' || status === 'done') && kind === 'idle')) {
            refuse('its screen is not idle or done; nothing closed', true);
            break;
          }
          // The close ends a live CLI no person asked to stop: it asks what a SIGKILL asks
          // (src/launch/stop-guard.ts), a positively empty box. No text of any kind, TeamCLI's own
          // leftover included, and no box that cannot be read, is closed over.
          const conversation = host.seatStates?.(session)?.[op.seat]?.agent_session;
          const guarded = signalProblem('SIGKILL', {
            seat: op.seat, cli: op.cli, pane: op.pane, workspace: op.workspace, proven: true,
            ...(conversation === undefined ? {} : { conversation }),
          }, {
            agents: () => (host.agentList ? host.agentList(session) : null),
            screen: () => host.paneText?.(session, op.pane),
            home: host.home,
          });
          if (guarded !== null) {
            refuse(`${guarded}; nothing closed`, true);
            break;
          }
          if (seatProcessVerdict(op.launched, host.processInfo?.(session, op.pane)) !== 'same') {
            refuse('the process in its pane is not the one team launched; nothing closed', true);
            break;
          }
        } else if (verdict === 'same') {
          provedRestored.add(op.seat);
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: "its pane is the seat's again; left as it is" });
          break;
        } else if (verdict === 'unknown') {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its pane could not be read; nothing closed' });
          break;
        } else if (verdict === 'replaced') {
          // A program is in front. It is closed only when this plan still believes the pane is
          // a shell; a program is either the stored session or a process the record cannot tie
          // to the launch, and neither is closed.
          const agents = host.agentList ? host.agentList(session) : null;
          const listed = agents?.find((agent) => agent.name === op.seat && agent.pane === op.pane);
          const stored = host.seatStates?.(session)?.[op.seat];
          const recordedSession = continuitySessionOf(options?.continuityIds, op.seat, stored?.agent_session);
          const continuity = replacedSeat(verdict, {
            asked: agents !== null,
            namedOnPane: Boolean(listed),
            recordedSession,
            liveSession: listed?.session,
          });
          if (continuity === 'restored' && recordedSession !== undefined) {
            const identity = launchedIdentity(host.processInfo?.(session, op.pane, true) ?? null);
            if (identity) {
              recordSeat(op.seat, {
                stage: 'ready',
                pane: op.pane,
                workspace: op.workspace,
                launched: identity,
                agent_session: recordedSession,
                // The host resumed the conversation without the launch line: no channel flag.
                ...(op.cli === 'claude-code' ? { channel_launch: false } : {}),
              });
            }
            provedRestored.add(op.seat);
            dropped.add(op.seat);
            final(op.seat, { kind: 'ready' }, '  restored; left as it is\n');
            break;
          }
          const kind = host.classify(session, op.pane, op.cli);
          if (kind === 'unknown') {
            held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: 'its pane could not be read; nothing closed' });
            break;
          }
          if (kind === 'working') {
            // A turn is running in the pane: nothing is closed, and it is not a refusal — the
            // restore sweep reports the seat as skipped working.
            skippedWorking.add(op.seat);
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: `the process in its pane is working; nothing closed (stop it there, or run team remove ${op.seat})` });
            break;
          }
          if (kind === 'unsent') {
            held = true;
            dropped.add(op.seat);
            final(op.seat, { kind: 'left out', reason: `the process in its pane holds unsent text; nothing closed (send or clear it there, or run team remove ${op.seat})` });
            break;
          }
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its pane holds a process this record cannot tie to the launch' });
          break;
        }
        if (reloadDetail !== undefined) host.log(op.seat, reloadDetail);
        if (!host.closeWorkspace(session, op.workspace)) {
          held = true;
          dropped.add(op.seat);
          final(op.seat, { kind: 'left out', reason: 'its workspace did not close; left as it is' });
          break;
        }
        if (!dropRecord(op.seat)) break;
        relaunched.set(op.seat, op.drift || op.reload || verdict === 'same' ? 'drift' : verdict);
        break;
      }
      case 'answer': {
        if (host.paneText !== undefined) {
          const cli = op.cli ?? launches.get(op.seat)?.cli ?? '';
          const liveText = host.paneText(session, op.pane);
          const block = readSeatBlock({ cli, screenText: liveText });
          if (block.blocked) {
            const provenAbandon = op.saveTo === undefined
              && block.category === 'dialog'
              && liveText !== null
              && abandonAnswerKeys(profileFor(cli), liveText) !== null;
            if (!provenAbandon) {
              host.log(op.seat, `answer skipped: ${formatSeatBlocked(block)}`);
              break;
            }
          }
        }
        if (op.saveTo !== undefined && op.text !== undefined) {
          const saved = host.saveText ? host.saveText(op.saveTo, op.text) : saveTextFile(op.saveTo, op.text);
          host.say(saved ? `${op.seat}: its unsent text was saved to ${op.saveTo}\n` : `${op.seat}: its unsent text could not be saved to ${op.saveTo}; it was not cleared\n`);
          if (!saved) break;
        }
        for (const key of op.keys) {
          if (!host.sendKey || !host.sendKey(session, op.pane, key)) break;
        }
        break;
      }
      case 'close': {
        // The pane may have been given away or occupied since the plan: it is read again here.
        const kept = op.vacated === undefined ? null
          : host.closeProblem === undefined ? 'this run cannot prove its workspace'
            : await host.closeProblem(session, op.seat, { pane: op.vacated.pane, workspace: op.workspace, notStarted: op.vacated.notStarted });
        if (kept !== null) {
          unasked({ seat: op.seat, unasked: op.vacated?.unasked }, `${kept}; its workspace was not closed`, '');
          break;
        }
        if (!host.closeWorkspace(session, op.workspace)) {
          held = true;
          finish(op.seat, 'its workspace did not close');
          break;
        }
        if (!dropRecord(op.seat)) break;
        finish(op.seat, op.said ?? 'stopped');
        break;
      }
      case 'close-bus': {
        if (!host.closeWorkspace(session, op.workspace)) {
          host.say('bus: its workspace did not close\n');
          break;
        }
        host.dropBus?.();
        host.say('bus: stopped\n');
        break;
      }
      case 'close-leftover': {
        // The seat was relaunched in a fresh workspace, and its recorded workspace was left to
        // close only now. The seat must be ready on a pane that is not the old one; then every
        // reading the close is judged by is taken here, immediately before it, and never from
        // the plan's minutes-old list. The old pane must read as its own shell alone — a reading
        // that returns nothing is not a bare pane — and must not be named for another seat.
        // Anything else leaves the workspace exactly as it is.
        const said = (why: string) => {
          host.say(`${op.seat}: its recorded workspace ${op.workspace} ${why}\n`);
          host.log(op.seat, `its recorded workspace ${op.workspace} ${why}`);
        };
        const current = host.seatStates?.(session)?.[op.seat];
        if (current?.stage !== 'ready' || current.pane === undefined || current.pane === op.pane) {
          said('was left as it is; the seat is not ready on a replacement');
          break;
        }
        const panes = host.workspacePanes?.(session, op.workspace) ?? null;
        if (panes === null) {
          said('could not be read; left as it is');
          break;
        }
        if (panes.some(pane => isCallerPane(host.callerPane ?? null, pane, session))) {
          said('holds the pane this command runs in; left as it is');
          break;
        }
        if (!panes.includes(op.pane)) {
          said('no longer lists its old pane; left as it is');
          break;
        }
        if (panes.length !== 1) {
          said('holds other panes; left as it is');
          break;
        }
        const process = host.processInfo?.(session, op.pane) ?? null;
        if (process === null) {
          said('holds a pane that could not be read; left as it is');
          break;
        }
        if (!paneHoldsOnlyShell(process)) {
          said('holds a process in its old pane; left as it is');
          break;
        }
        // The name is read with the pane: a pane the host names for another seat is that
        // seat's now, and this workspace is not the one to close. A list that cannot be read
        // leaves the workspace alone, as every other unreadable reading here does.
        const agents = host.agentList?.(session) ?? null;
        if (agents === null) {
          said('holds a pane whose name could not be read; left as it is');
          break;
        }
        if (agents.some((agent) => agent.pane === op.pane && agent.name !== null && agent.name !== op.seat)) {
          said('holds a pane named for another seat; left as it is');
          break;
        }
        const kind = host.classify(session, op.pane, op.cli ?? '');
        if (kind === 'working') {
          said('holds a screen that is working; left as it is');
          break;
        }
        if (kind === 'unsent') {
          said('holds unsent text; left as it is');
          break;
        }
        if (!host.closeWorkspace(session, op.workspace)) {
          held = true;
          said('did not close; left as it is');
          break;
        }
        host.say(`${op.seat}: its recorded workspace ${op.workspace} was closed\n`);
        host.log(op.seat, `its recorded workspace ${op.workspace} was closed`);
        break;
      }
      case 'close-orphan': {
        const launch = launches.get(op.seat);
        if (launch !== undefined) {
          // Cleanup is this launch's first destructive action. Admit it before closing,
          // then carry that decision through create/launch as for a same-pane relaunch.
          if (!allowBeforeExit(op.seat, 'nothing was launched or closed')) break;
          const create = steps.find(step => step.do?.do === 'create' && step.do.seat === op.seat)?.do;
          if (create?.do === 'create' && create.lobby && host.confirmLobby) {
            const why = host.confirmLobby();
            if (why) {
              leftOut(op.seat, why.reason, `  ${why.detail}\n`);
              break;
            }
          }
          // Read existing pair members before cleanup; publication still reloads the record
          // and repeats its file, claim and folder guards immediately before submission.
          if (launch.channel !== undefined && launch.cwd !== undefined) {
            try {
              let present = true;
              try { lstatSync(launch.cwd); }
              catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') present = false; else throw error; }
              if (present) {
                // Match publication's canonical session transition, rather than treating
                // this team's old pair as a foreign configuration during a rename.
                const loaded = readTeamConfig(launch.channel.root, { home: launch.channel.home });
                if (!loaded.ok) throw new Error('the registered channel team cannot be read');
                const prior = options?.exitStateDir === undefined ? undefined
                  : readStateShared(options.exitStateDir).sessions[session]?.renamed_from;
                const { entity, inProject, project } = loaded.team;
                const previousSession = session === project && prior !== session
                  && (prior === legacyDefaultSession(project, entity, inProject) || entity !== null && prior === `${entity}-${project}`)
                  ? prior : undefined;
                planChannelPair({ ...launch.channel, seat: op.seat, session, cwd: launch.cwd,
                  ...(previousSession === undefined ? {} : { previousSession }) },
                create?.do === 'create' && create.lobby === true);
              }
            } catch (error) {
              leftOut(op.seat, `its channel could not be prepared: ${error instanceof Error ? error.message : String(error)}; nothing was launched or closed`);
              break;
            }
          }
        }
        // A workspace `team` made for this seat that no record names: every reading the close is
        // judged by is taken here, immediately before it, never from the plan's. The close is the
        // host's own workspace close, as every seat workspace's; nothing is typed or signalled.
        const said = (what: string) => {
          host.say(`${op.seat}: its orphaned workspace ${op.workspace} ${what}\n`);
          host.log(op.seat, `its orphaned workspace ${op.workspace} (${op.panes.join(', ')} in ${op.folder}) ${what}`);
        };
        const reads = {
          workspaces: host.workspaces?.(session) ?? null,
          agents: host.agentList?.(session) ?? null,
          workspacePanes: (workspace: string) => host.workspacePanes?.(session, workspace) ?? null,
          paneCwd: (pane: string) => host.paneCwd?.(session, pane) ?? null,
        };
        const identity = host.callerPane ?? null;
        const keep = new Set(identity !== null && isCallerPane(identity, identity.pane, session) ? [identity.pane] : []);
        let why = reproveOrphan(op, reads, host.seatStates?.(session) ?? null, keep);
        // Nothing anyone is using is closed: a shell whose CLI exited closes only at an empty
        // prompt with nothing typed, and a CLI only when its screen is neither working nor
        // holding unsent text.
        for (const pane of why === null ? op.panes : []) {
          const process = host.processInfo?.(session, pane) ?? null;
          if (process === null) {
            why = `holds a pane (${pane}) that could not be read`;
            break;
          }
          if (paneHoldsOnlyShell(process)) {
            if (!bareShellEmptyPrompt(host.paneText?.(session, pane) ?? null, undefined, host.paneCwd?.(session, pane) ?? null)) {
              why = `holds a pane (${pane}) not proven to be an empty shell prompt`;
              break;
            }
            continue;
          }
          const kind = host.classify(session, pane, op.cli ?? '');
          if (kind === 'working' || kind === 'unsent') {
            why = `holds a pane (${pane}) whose screen is ${kind === 'working' ? 'working' : 'holding unsent text'}`;
            break;
          }
        }
        if (why !== null) {
          said(`was left as it is: ${why}`);
          break;
        }
        if (!host.closeWorkspace(session, op.workspace)) {
          said('did not close; left as it is');
          break;
        }
        said('was closed');
        break;
      }
      case 'sweep': {
        // A workspace a seat vacated — a stopped seat's, a record the file no longer declares, or
        // the one a host-moved seat left — is closed only from readings taken here, immediately
        // before the close, and never from the plan's. It closes when every pane in it is back at
        // its own shell alone, no pane is named, no other seat's record names the workspace, and
        // no screen is working or holding unsent text. Anything else leaves it exactly as it is
        // and says why. A stray Bus workspace waits for the Bus this run started (`after: 'bus'`);
        // a replacement's workspace waits for the seat to be ready on another pane (`replaced`).
        const who = op.seat ?? 'bus';
        const said = (why: string) => {
          host.say(`${who}: its workspace ${op.workspace} ${why}\n`);
          host.log(who, `its workspace ${op.workspace} ${why}`);
        };
        if (op.after === 'bus' && !busLive) {
          said('was left as it is; the Bus is not up');
          break;
        }
        if (op.replaced === true && op.seat !== undefined) {
          const current = host.seatStates?.(session)?.[op.seat];
          if (current?.stage !== 'ready' || current.pane === undefined || (op.pane !== undefined && current.pane === op.pane)) {
            said('was left as it is; the seat is not ready on a replacement');
            break;
          }
        }
        const panes = host.workspacePanes?.(session, op.workspace) ?? null;
        // An empty list is not a workspace with nothing in it: a workspace is closed with its
        // last pane, so no panes means the reading proved nothing and the close is not made.
        if (panes === null || panes.length === 0) {
          said('could not be read; left as it is');
          break;
        }
        if (panes.some(pane => isCallerPane(host.callerPane ?? null, pane, session))) {
          said('holds the pane this command runs in; left as it is');
          break;
        }
        if (op.pane !== undefined && !panes.includes(op.pane)) {
          said('no longer lists its pane; left as it is');
          break;
        }
        // Every name and record below is read with the panes: a workspace the host gives another
        // seat, or one another seat's own record still names, is that seat's to keep. A reading
        // that cannot be taken leaves the workspace alone, as every unreadable reading here does.
        const seats = host.seatStates?.(session) ?? null;
        if (seats === null) {
          said('was left as it is; the seat records could not be read');
          break;
        }
        if (Object.entries(seats).some(([other, held]) => other !== op.seat && held.workspace === op.workspace)) {
          said("is named by another seat's record; left as it is");
          break;
        }
        if (op.orphan === true && op.seat !== undefined && seats[op.seat]?.workspace === op.workspace) {
          said("is named by the seat's own record now; left as it is");
          break;
        }
        const agents = host.agentList?.(session) ?? null;
        if (agents === null) {
          said('holds panes whose names could not be read; left as it is');
          break;
        }
        if (agents.some((agent) => agent.pane !== undefined && panes.includes(agent.pane) && agent.name !== null && agent.name !== op.seat)) {
          said('holds a pane named for another seat; left as it is');
          break;
        }
        let blocked: string | undefined;
        for (const pane of panes) {
          const process = host.processInfo?.(session, pane) ?? null;
          if (process === null) {
            blocked = `holds a pane (${pane}) that could not be read; left as it is`;
            break;
          }
          if (!paneHoldsOnlyShell(process)) {
            blocked = 'holds a process beside its shell; left as it is';
            break;
          }
          // A labelled leftover has no CLI to read its screen by: it closes only on readable
          // proof of an empty shell prompt with nothing typed, and is left alone otherwise.
          if (op.orphan === true && !bareShellEmptyPrompt(host.paneText?.(session, pane) ?? null, undefined, host.paneCwd?.(session, pane) ?? null)) {
            blocked = `holds a pane (${pane}) not proven to be an empty shell prompt; left as it is`;
            break;
          }
          const kind = host.classify(session, pane, op.cli ?? '');
          if (kind === 'working') {
            blocked = 'holds a screen that is working; left as it is';
            break;
          }
          if (kind === 'unsent') {
            blocked = 'holds unsent text; left as it is';
            break;
          }
        }
        if (blocked !== undefined) {
          said(blocked);
          break;
        }
        if (!host.closeWorkspace(session, op.workspace)) {
          held = true;
          said('did not close; left as it is');
          break;
        }
        host.say(`${who}: its workspace ${op.workspace} was closed\n`);
        host.log(who, `its workspace ${op.workspace} was closed`);
        break;
      }
      case 'kill': {
        if (!host.kill(op.pid)) {
          watchHeld = true;
          held = true;
          host.say(`watch: pid ${op.pid} did not stop\n`);
        } else host.say('watch: the stop signal was sent\n');
        break;
      }
      case 'watch-gone': {
        // A signal is delivery, not an exit: the replacement waits until the pid is gone.
        if (host.alive === undefined) {
          watchHeld = true;
          held = true;
          host.say(`watch: this run cannot confirm pid ${op.pid} exited; no replacement is started\n`);
          break;
        }
        const gone = await until(op.seconds, 100, host, () => !host.alive!(op.pid));
        if (gone) host.say('watch: stopped\n');
        else {
          watchHeld = true;
          held = true;
          host.say(`watch: pid ${op.pid} is still running; no replacement is started\n`);
        }
        break;
      }
      case 'stop': {
        if (held) {
          host.say(`session ${op.session}: not stopped, something was left in it\n`);
          break;
        }
        if (!host.stopSession(op.session)) {
          sessionLeft = true;
          host.say(`session ${op.session}: it did not stop\n`);
          break;
        }
        // Without a `deleteSession` the stop is the whole step. `down` goes one further and clears
        // the session it has itself just stopped, retrying while herdr still lists it running.
        // A clear that does not happen is reported here; the next `up` of this team's own
        // session clears a stopped one itself.
        if (host.deleteSession === undefined) host.say(`session ${op.session}: stopped\n`);
        else if (await host.deleteSession(op.session)) host.say(`session ${op.session}: stopped and cleared\n`);
        else host.say(`session ${op.session}: stopped; it did not clear\n`);
        break;
      }
      default:
        break;
    }
  };

  const hasDownStep = steps.some((step) => {
    const kind = step.do?.do;
    return kind === 'end' || kind === 'gone' || kind === 'close';
  });

  if (!parallel || hasDownStep) {
    for (const step of steps) {
      await runStep(step);
    }
  } else {
    let start = 0;
    while (start < steps.length) {
      const step = steps[start];
      const kind = step?.do?.do;
      if (
        kind === 'sidebar' ||
        kind === 'sidebar-reload' ||
        kind === 'server' ||
        kind === 'wait-session' ||
        (step?.kind === 'skip' && step.do === undefined && step.text.startsWith('sidebar:'))
      ) {
        start++;
      } else {
        break;
      }
    }
    let end = steps.length;
    while (end > start) {
      const op = steps[end - 1]?.do;
      if ((op?.do === 'create' && !op.seat) || op?.do === 'watch' || op?.do === 'bus' || op?.do === 'kill' || op?.do === 'watch-gone' || op?.do === 'hold' || op?.do === 'stop') end--;
      else break;
    }

    const leadingSteps = steps.slice(0, start);
    const middleSteps = steps.slice(start, end);
    const trailingSteps = steps.slice(end);

    type SeatUnit = {
      seat: string;
      standalone: boolean;
      launchSteps: Step[];
      waitSteps: Step[];
    };
    const units: SeatUnit[] = [];
    const unitBySeat = new Map<string, SeatUnit>();
    for (const step of middleSteps) {
      const op = step.do;
      const seat = op && 'seat' in op ? op.seat : undefined;
      if (!seat) {
        const key = `__skip_${units.length}`;
        const unit: SeatUnit = { seat: key, standalone: true, launchSteps: [step], waitSteps: [] };
        units.push(unit);
        ensureBuffer(key);
        continue;
      }
      let unit = unitBySeat.get(seat);
      if (!unit) {
        unit = { seat, standalone: false, launchSteps: [], waitSteps: [] };
        unitBySeat.set(seat, unit);
        units.push(unit);
        ensureBuffer(seat);
      }
      const isWait = op?.do === 'idle' || op?.do === 'rename' || op?.do === 'deliver';
      if (isWait || unit.waitSteps.length > 0) unit.waitSteps.push(step);
      else unit.launchSteps.push(step);
    }

    for (const step of leadingSteps) {
      if (abort) break;
      await runStep(step);
    }

    if (!abort) {
      let nextIndex = 0;
      const inFlight = new Set<Promise<void>>();
      const fillWindow = async (): Promise<void> => {
        const readyToWait: SeatUnit[] = [];
        while (nextIndex < units.length && !abort && inFlight.size + readyToWait.length < concurrency) {
          const unit = units[nextIndex++]!;
          for (const step of unit.launchSteps) {
            if (abort) break;
            if (!unit.standalone && dropped.has(unit.seat)) break;
            await runStep(step, unit.seat);
          }
          if (abort || unit.standalone || dropped.has(unit.seat) || unit.waitSteps.length === 0) {
            lastProgress.delete(unit.seat);
            if (unit.standalone) {
              const buf = seatBuffers.get(unit.seat);
              if (buf) buf.done = true;
            }
            flushSettled();
            continue;
          }
          readyToWait.push(unit);
        }
        for (const unit of readyToWait) {
          let task!: Promise<void>;
          task = (async () => {
            try {
              for (const step of unit.waitSteps) {
                if (stopped || dropped.has(unit.seat)) break;
                await runStep(step, unit.seat);
              }
            } finally {
              lastProgress.delete(unit.seat);
              inFlight.delete(task);
              flushSettled();
            }
          })();
          inFlight.add(task);
        }
      };

      while ((nextIndex < units.length && !abort) || inFlight.size > 0) {
        await fillWindow();
        if (inFlight.size > 0) {
          await Promise.race(inFlight);
        }
      }
    }

    if (abort && !stopped) {
      for (const unit of units) {
        const buf = seatBuffers.get(unit.seat);
        if (buf && !buf.settled) buf.done = true;
      }
      flushSettled();
    }

    if (!abort) {
      for (const step of trailingSteps) {
        if (abort) break;
        await runStep(step);
      }
    }
  }

  if (stopped) {
    // §3's `q`, and Ctrl-C, which is the same: every workspace this invocation created that
    // isn't already ready is closed without input, and its seat's state cleared; then every
    // seat this run never gave a final record — the current one and the later configured,
    // non-stopped ones — is recorded `stopped cleanly`, in file order, while earlier final
    // records stand. The session goes only when this run created it and nothing is left in it:
    // a session that existed before, a ready seat and the watch stay. `q` is only ever read
    // inside a seat's pause, and the plan appends the watch's two steps after every seat's
    // (`upPlan`), so a session this run created holds no watch at this point — its absence
    // needs no check of its own; a watch running in a session is a previous run's, and such a
    // session is not this run's to stop. The agent list is what still tells of a ready seat:
    // a watch pane would not be on it (captured on herdr 0.7.1: a pane running `node -e …`
    // answered `herdr agent list` with `"agents":[]`).
    for (const [seat, made] of created) {
      if (ready.has(seat) || closed.has(seat)) continue;
      const lock = host.seatLock?.(seat);
      if (lock && 'held' in lock) {
        held = true;
        dropped.add(seat);
        final(seat, { kind: 'left out', reason: 'another command holds it; its workspace was left as it is' });
        continue;
      }
      try {
        // The state is never the authority for this close either: herdr's list, the workspace's
        // panes and the pane's process are read now, directly before it, with nothing between
        // the last read and the close — and the process must still be the one this run started
        // (its own read, then the record; never the pane read at the close, which would prove
        // nothing). A workspace whose pane's process changed, or cannot be proven, is left as it
        // is. The close is the workspace herdr returns for the pane, never the stored one when
        // they differ.
        const here = places.get(seat);
        const launched = identities.get(seat) ?? host.seatStates?.(session)?.[seat]?.launched;
        const target: { workspace: string } | { problem: WaitingProblem } = here
          ? closeTarget(waitingReads(here.pane), { seat, pane: here.pane, workspace: made.workspace, repairLine: made.repairLine, launched })
          : { problem: { reason: 'its pane is not known; left as it is', detail: '' } };
        if ('problem' in target) {
          held = true;
          dropped.add(seat);
          final(seat, { kind: 'left out', reason: target.problem.reason }, target.problem.detail);
          continue;
        }
        if (!host.closeWorkspace(session, target.workspace)) {
          // The close did not happen: nothing may claim it did, and the seat keeps its state.
          held = true;
          dropped.add(seat);
          final(seat, { kind: 'left out', reason: 'its workspace did not close; left as it is' });
          continue;
        }
        if (!dropRecord(seat)) continue;
        closed.add(seat);
      } finally {
        if (lock && 'release' in lock) lock.release();
      }
    }
    for (const step of steps) {
      const op = step.do;
      const seat = op && 'seat' in op ? op.seat : undefined;
      if (!seat || logged.has(seat)) continue;
      if (step.kind === 'skip' && op?.do === 'ready') {
        if (op.notice) hold(seat, `${seat}: ${op.notice}\n`);
        recordSeat(seat, { stage: 'ready', rules: op.rules });
        finishReady(seat);
      } else if (step.kind === 'skip' && op?.do === 'record') {
        if (op.held) held = true;
        final(seat, op.record, op.detail ?? '');
      } else {
        dropped.add(seat);
        final(seat, { kind: 'left out', reason: 'stopped cleanly' });
      }
    }
    if (parallel) {
      for (const buf of seatBuffers.values()) buf.done = true;
      flushSettled();
    }
    if (createdSession) {
      const left = host.agentList?.(session) ?? null;
      if (held) host.say(`session ${session}: not stopped, something was left in it\n`);
      else if (left === null) host.say(`session ${session}: not stopped, its agents could not be read\n`);
      else if (left.length > 0) host.say(`session ${session}: not stopped, something is left in it\n`);
      else if (host.stopSession(session)) host.say(`session ${session}: stopped\n`);
      else host.say(`session ${session}: it did not stop\n`);
    }
  }

  const restoreBuckets = restoreBucketsOf(options?.restoreSeats ?? [], {
    launched: ranLines,
    ready,
    working: skippedWorking,
    restored: provedRestored,
    settledReady: finalReady,
    reasons: leftOutReasons,
  });
  return {
    serverFailed, watchFailed, held, ...(sessionLeft ? { sessionLeft: true as const } : {}), dropped: [...dropped], restoreBuckets,
    ...(namingFailures.size === 0 ? {} : { namingFailures: Object.fromEntries(namingFailures) }),
    ...(leftOutReasons.size === 0 ? {} : { failureReasons: Object.fromEntries(leftOutReasons) }),
    ...(exitedToShell.size === 0 ? {} : { exitedToShell: [...exitedToShell] }),
    ...(modelMismatches.size === 0 ? {} : { modelMismatches: [...modelMismatches] }),
  };
}

// A vendor notice is classified by its predicate whatever version the CLI reports — a reading is
// never made less cautious by a version — and the record's detail says the reading was not tested
// there. Nothing is added while the record's own range covers the installed version, and nothing
// when the version cannot be read.
function untestedOn(cli: string, version: string | null): string {
  const range = vendorNoticeRange(cli);
  if (range === null || version === null) return '';
  const verdict = versionVerdict(version, range);
  return verdict === 'older' || verdict === 'newer' ? `  untested on ${version}\n` : '';
}

// The owner adds the CLI's model flag for the file's model, or corrects the file and approves it.
function modelLeft(running: Running, declared: { model: string; version: string }, cli: string): string {
  const profile = profileFor(cli);
  const flag = profile?.modelFlag(declared.model, declared.version) ?? { option: '--model', id: null };
  const id = flag.id ?? '<id>';
  return (
    `runs ${running.model} ${running.version}; the file says ${declared.model} ${declared.version}; ` +
    `left at launched, not named. Add ${flag.option} ${id} to its launch, or correct the file's model and version`
  );
}
