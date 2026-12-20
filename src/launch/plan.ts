import {findAgent as resumeAgent} from '../registry/agents.ts';
import {teamIdOf as resumeTeamId} from '../registry/teams.ts';
import {launchAuthKind, resumeLaunchProblem, type AuthKind} from '../sessions/launch-context.ts';
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { operatorLaunchDirectories, vaultLaunchDirectories, type LaunchDirectoryRequest } from './allowed-dirs.ts';
import { launchEffortPolicyProblem } from './effort-cap.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ownStartFolderProblem, type StartFolder, type OwnStartFolderInput } from '../worktree/place.ts';
import { DISPLAY_AGENT_SOURCE, type PaneProcesses } from '../herdr.ts';
import { MAIL_FIRST_TURN } from './rules-file.ts';
import { seatRunner } from './seat-program.ts';
import { channelLaunchFallback, channelStart, claudeChannelSeat, foreignChannelPairProblem, provenVendorWrapperRoute, type ChannelLaunchScope } from '../mcp/launch-config.ts';
import { channelLaunchEnabled, withoutChannel } from '../mcp/channel.ts';
import { isMigratedTrust } from '../file/paths.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import { channelOnLaunch, mcpConfigOnLaunch } from '../mcp/setup.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { codexDaemonForSeat, type CodexDaemonValue } from '../policy/codex-daemon.ts';
import { codexThreadIsolationForSeat, type CodexThreadIsolationValue } from '../policy/codex-thread-isolation.ts';
import { sidebarRowsWord } from '../policy/types.ts';
import type { SidebarIndicator } from '../settings/sidebar-policy.ts';
import { profileFor } from '../profiles/index.ts';
import type { Discovery, ResolveContext } from '../launchers/resolve.ts';
import { seatEffortLine, cliWordList, launchCommandOrRefusal, namedResumeTarget, pinnedRecordLine, resumeCarry, shellQuote, standingRulesText, supportsCliHook, withoutResume } from '../profiles/profile.ts';
import { isLite } from '../lite.ts';
import { resolveSeatWorktreePath } from '../worktree/place.ts';
import { leadBriefsDirForLaunch } from '../file/briefs.ts';
import { applyConfinementToLaunch, isConfinementEnabled } from './confinement.ts';
import { seatTokenPath, talkySeatAddress } from '../send/talky-carrier.ts';
import { isTalkyCarrierEnabled } from '../send/talky-route.ts';
import { resolvedCommand } from './resolve-flag.ts';
import type { LaunchedIdentity } from './identity.ts';
import type { FinalRecord } from './progress.ts';
import { cliWatcher, setsSettings, type CliWatcher } from './cli-hook.ts';
import { placedOnLaunchLine, shellScriptWordOf } from './cli-scope.ts';
import { readShellWords } from './shell-words.ts';
import { GENERAL_BRIEF } from './general-brief-text.ts';
import { grokSandboxOf, grokStartFolderProblem, type GrokSandbox } from './grok-sandbox.ts';
import { discover } from '../launchers/resolve.ts';
import { accountKeyCommand, claudeProviderEnv, shippedEnv, shippedLauncher } from '../launchers/shipped.ts';
import { defaultLaunchAccountName, launchAccountFor, type LaunchAccount } from '../launchers/accounts.ts';
import { systemSecretStore, type SecretStore } from '../secrets/store.ts';
import { fillSecretWords, hasSecretWord } from './secret-words.ts';
import { anthropicClaudeSeat, claudeAuthInForce, managedClaudeSettings, routedSettingsFile, withClaudeToken } from '../settings/claude-auth-policy.ts';
import { CLAUDE_TOKEN_ENTRY, claudeRouteWords } from '../settings/claude-auth.ts';
import { githubAppLaunchEnv } from '../github-app/launch.ts';
import { identityFor } from '../commands/git.ts';
import { seatTempOf, withSeatTemp, type SeatTemp } from './seat-temp.ts';
import { gitIdentityFor, withGitIdentity, type GitIdentityLaunch } from './git-identity.ts';
import { grokCommandDenyLine, grokCommandDenyPolicy } from './grok-command-deny.ts';
import { grokLaunchUsesBypass, grokLaunchUsesDontAsk } from './grok-settings.ts';
import type { CommandGuardContext } from './command-guard.ts';
import { getRelativeDirOps } from '../send/drop-retention.ts';
import type { GrokCommandDeny } from '../settings/grok-command-deny.ts';
import { launchedCliBinary } from './line.ts';
import { codexServerConfig, featureToggle, seatPins, withPinnedConfig } from './features.ts';
import { codexConfigArg, configPair } from './codex-config.ts';
import { seatDesktopControl } from './desktop-control.ts';
import { channelRestoreStep } from './reboot.ts';
import type { WaitingRecord } from '../state.ts';
import type { TeamFile } from '../file/types.ts';

/** The pace the idle wait polls a pane at — and the one a pause re-reads an opened pane at, and
 *  reads a trust prompt's terminal with, when `team answer` may be racing it. */
export const IDLE_POLL_MS = 2000;

function samePlace(a: string, b: string): boolean {
  const place = (folder: string): string => {
    try {
      return realpathSync(folder);
    } catch {
      return resolve(folder);
    }
  };
  return place(a) === place(b);
}

/** How long a replacement waits for a signalled watch to be confirmed gone. A watch stopped by a
 *  signal ends its wait and returns well inside this; a process still alive at the deadline is
 *  held, never treated as stopped. */
export const WATCH_STOP_SECONDS = 10;

/**
 * What running a step does. The printed command stays in `argv`; this is how the live command
 * performs that same step, so a dry run and a real run share one plan.
 */
export type Op =
  | { do: 'server'; session: string }
  | { do: 'wait-session'; session: string; seconds: number }
  /** Writes the terminal host's sidebar layout before any seat starts: backup, one-pass splice
   *  of both keys, validate through the host's own `config check`, roll back on refusal. A
   *  refusal aborts the plan — nothing was started yet — with the reason the splice or the check
   *  gave. Reloads are their own steps (`sidebar-reload`), so one session's refusal is one line. */
  | { do: 'sidebar'; rows: readonly (readonly string[])[]; indicators: SidebarIndicator; rowGap?: number }
  /** Reloads one already-running session's server onto the layout the `sidebar` write left, and
   *  records it. A refusal names the session and fails nothing else: the file holds the layout,
   *  and check names any session without a record. */
  | { do: 'sidebar-reload'; session: string; rows: readonly (readonly string[])[]; indicators: SidebarIndicator }
  | { do: 'create'; seat: string; label: string; cwd: string; repairLine: string; notice?: string; lobby?: true; watcher?: CliWatcher; channel?: ChannelLaunchScope; codexFolder?: true; makeCodexFolder?: true }
  /** The watchdog's workspace: no seat, so no seat repair either. */
  | { do: 'create'; seat?: undefined; label: string; cwd: string; notice?: string; lobby?: undefined; bus?: true }
  /** `cli` and `cwd` let the launch register the seat's team inbox in its folder before the
   *  command runs (`execute.ts`); `teamFile` is the team file the run read, which the seat's
   *  inbox server resolves the team from when the folder is a lobby. `watcher` is how the seat
   *  will learn a drop is waiting, as this run leaves it; recorded with the launch. Absent only
   *  on a hand-built op: every planned launch names them. */
  | { do: 'launch'; seat: string; label: string; command: string; pane?: string;
      /**
       * The seat's own recorded pane is reused: the command runs there, nothing is created and
       * nothing is closed. The value is the process identity the seat's record holds; the live
       * run reads the pane, its workspace, its process and the agent list again immediately
       * before the launch. Only a pane the workspace still lists, whose own shell is the only
       * process in front and that the host does not name for another seat, is launched in — a
       * pane back at the recorded CLI is the seat's again, and a pane holding anything else
       * leaves the seat out with nothing launched.
       */
      reuse?: LaunchedIdentity;
      /**
       * The workspace the pane sits in: the reused pane's own for a launch that re-uses one
       * (`reuse` above), and the recorded workspace of a seat launched again in its own pane
       * after its bare restored CLI was exited there. Read again with the pane before the
       * launch.
       */
      workspace?: string;
      notice?: string; cli?: string; cwd?: string; teamFile?: string; watcher?: CliWatcher; channel?: ChannelLaunchScope;
      /** Optional-channel repair, said and logged separately from the restore result. */
      channelNotice?: string;
      /**
       * The base recipe the seat's record keeps when this run records it: `seat.launch` with the
       * profile's pinned feature words appended, never the expanded command the pane runs (the
       * environment prefix, the unattended flags, the rules line). Set only for a profile that
       * pins features; absent leaves the record path exactly as it was.
       */
      recordLine?: string;
      /** Kind proven by the planned line, never a credential value. */
      authKind?: AuthKind;
      conversationProvider?: string;
      projectBlockHooks?: { dir: string; settings: string };
      gitIdentity?: GitIdentityLaunch;
      seatTemp?: SeatTemp;
      containmentProfile?: true;
      /**
       * True when the command this step runs carries the seat's rules line: decided here, where
       * the line is given to `launchCommand`, never re-derived from the built command — the line
       * is shell-quoted on it, and a profile with no launch prompt carries none at all. Absent on
       * a hand-built op: no rules ride its launch.
       */
      rulesCarried?: boolean;
      /** The seat's whole rules and brief, as standing instructions for the thread the launch
       *  starts on its managed endpoint. Sent over the socket: never part of any command line. */
      standingRules?: string;
      /** The first prompt of a seat on standing rules, placed after its `resume <id>`. */
      standingPrompt?: string;
      /** The line to run when that thread cannot be started: the rules line as its first turn. */
      standingFallback?: string;
      /** The project root, for the signed read of the brief the thread carries. */
      standingRoot?: string;
      /**
       * This launch starts (or reuses) the managed Codex app-server endpoint recorded on the
       * seat's current presence binding, and attaches the TUI to it with `--remote`. Set only
       * for a Codex seat with the signed `codex-daemon` policy on, a plain Codex launch line,
       * and no `--remote`/`--no-daemon` of the file's own to collide with. The endpoint and the
       * attach are decided at launch time, so the printed line stays the file's own. `dir` is the
       * state folder the endpoint's record is written in, carried by the plan so the launch's
       * host methods take no folder of their own.
       */
      codexEndpoint?: { dir: string; effort?: string; threadIsolation?: true; root?: string };
      /**
       * A Grok seat's sandbox profile, written at launch before the pane's command runs. Set
       * only when this plan named the profile on the line. A file that cannot be written
       * refuses the seat; the line is not launched without the profile.
       */
      grokSandbox?: GrokSandbox;
      /** Resolved directory requests, checked against existing physical folders at launch. */
      directoryAccess?: LaunchDirectoryRequest;
      /** When set, write and verify `<seat-cwd>/.claude/settings.json` with
       *  `permissions.defaultMode: "dontAsk"` before submitting the Grok launch line. */
      grokDenyByDefault?: true;
      /** When set, write and verify `<seat-cwd>/.claude/settings.json` with a PreToolUse Bash
       *  push-guard hook before submitting a Grok bypass/always-approve launch line. */
      grokPushGuard?: CommandGuardContext;
      /** Verified team policy, regenerated and checked before each Cursor/Grok launch. */
      cursorCommandDeny?: Exclude<GrokCommandDeny, 'off'>;
      /** When set, materialize per-seat worktree confinement files before launching. */
      confinement?: { root: string; cwd: string; extraWritableRoots?: string[] };
      /** When set, symlink `<seat-cwd>/.claude/settings.json -> <project>/.claude/settings.local.json`
       *  only when absent or already our own link, and never inside the protected checkout. */
      claudeSettingsLink?: { linkPath: string; targetPath: string; root: string };
      /** The seat may not control the computer: its managed app-server starts with the
       *  profile's computer, browser and connector pins. Absent: on, the default, and the server
       *  carries none of them. */
      desktopControl?: false;
      /**
       * The command is the declarative launcher's argv and is run as given. The launch does
       * not mint a session, attach an endpoint, or rewrite a sandbox flag onto it.
       */
      resolved?: true;
      /** Placement facts rechecked before each seat operation and again before profile writes. */
      ownStartFolder?: OwnStartFolderInput }
  /** `why` is the reason the record and the log carry; `detail`, when the reason has a fuller
   *  sentence with a folder in it, is the stderr line said under the record. */
  | { do: 'refuse'; seat: string; why: string; detail?: string }
  /** The run is held with this sentence: nothing is signalled and nothing is started. */
  | { do: 'hold'; text: string }
  /** Waits, bounded, for a signalled watch to be gone. A process still alive at the deadline
   *  holds the run and suppresses the replacement. */
  | { do: 'watch-gone'; pid: number; seconds: number }
  /** A seat's final record, decided by the plan: no profile, already ready. The step's printed
   *  text stays for the dry run; `detail` is the stderr lines said after the record. */
  | {
      do: 'record';
      seat: string;
      record: FinalRecord;
      detail?: string;
      /** A restored seat: the process ids to store, so the next `up` sees `same`. */
      launched?: LaunchedIdentity;
      /** A restored seat the host moved: the pane the record points at now. */
      pane?: string;
      workspace?: string;
      /** The agent session kept beside those pids. */
      agentSession?: string;
      /** A restored Claude seat: the host resumed it without its launch line, so the record says
       *  its process carries no channel flag (`channel_launch: false`) until the next launch. */
      channelDropped?: true;
      /** This record is a refusal: the run exits 1 even when the stored stage stays ready. */
      held?: boolean;
      /** A retained native seat can predate the private mail leaf. Provision only that leaf
       * through the launch's guarded creator; this never grants a running sandbox anything. */
      mailDirectory?: string;
    }
  | {
      do: 'idle';
      seat: string;
      label: string;
      cli: string;
      /** How this launch leaves the seat watching for drops; recorded with the idle record. */
      watcher?: CliWatcher;
      seconds: number;
      command: string;
      pane?: string;
      workspace?: string;
      notice?: string;
      model?: string;
      version?: string;
      /** The file's effort word for this launch. Absent when the file sets none. */
      effort?: string;
      /** The team file's repair for this seat (`relaunchRepair`, markdown text): what every
       *  refusal of this seat that names a repair prints — for a lead seat, only `team down`
       *  then `team up`, which its file accepts. */
      repairLine: string;
      /** A seat recorded waiting: its idle step re-reads the screen and enters the owner's
       *  prompt (`pause.ts`) — it is never launched or closed from here (§5). */
      waiting?: { record: WaitingRecord; launched?: LaunchedIdentity };
      /** The project root, for a seat launched to work through waiting mail. Its first turn can
       *  run long, so it is ready once it is working and this launch's inbox server is up: a
       *  message sent then waits its turn in the CLI's queue. */
      readyWhileWorking?: string;
      /** A waiting seat herdr does not name exactly once: left out, nothing launched. */
      resumeGap?: 'none' | 'many' | 'held';
    }
  | {
      do: 'rename';
      seat: string;
      label: string;
      /** The seat's CLI: its profile's process names tell a pane herdr has not listed yet. */
      cli?: string;
      seconds: number;
      rules: 'option' | 'message' | 'prepend';
      pane?: string;
      /** Sidebar line 2, reported once this rename has named the seat. A failure is one line. */
      displayAgent?: string;
    }
  /** A seat already running, painted from the file without typing into it or launching it again.
   *  Line 1 is the workspace title; line 2 is display_agent. A failed call is one line. */
  | { do: 'relabel'; seat: string; pane: string; workspace: string; title: string; displayAgent: string;
      /** The pane's live line differed from the file's: said and logged when painted. */
      differs?: string }
  | { do: 'deliver'; seat: string; label: string; cli: string; rules: string; path: string; line: string; seconds: number; pane?: string; notice?: string;
      /**
       * Whether a launch line for this seat can carry the rules at all: its profile names a
       * launch prompt. False means no launch ever carries them, so the left-out report says that
       * and never advises a restart.
       */
      launchCanCarryRules?: boolean;
      /** The project root, when the seat took its rules as standing instructions and has an inbox
       *  server: with no first turn to show it working, ready waits for that server's listener. */
      awaitInbox?: string }
  | { do: 'ready'; seat: string; rules: 'option' | 'message' | 'prepend'; notice?: string }
  | {
      do: 'repair';
      seat: string;
      cli: string;
      pane: string;
      workspace: string;
      launched: LaunchedIdentity;
      /** The pane still holds the process team launched, and its model differs from the file.
       *  The close re-reads that difference. `way` is the caller's own way out when the seat
       *  is working and nothing is closed. */
      drift?: { model: string; version: string; way: string };
      /**
       * The declared model or effort differs from the launch record. The close re-reads the
       * pane and closes only at an idle prompt: not while working, and not while the box
       * holds unsent text. `detail` is the audit line's difference.
       */
      reload?: { detail: string };
      /** Codex is on its feature-settings dialog. The close sends no key and chooses no
       *  option; the steps after it launch the seat with the profile's pinned features.
       *  `session` is the conversation that close re-proves on the pane. */
      dialog?: true;
      session?: string;
    }
  /** A seat relaunched in a fresh workspace had a recorded pane the host did not restore. Its
   *  recorded workspace is closed only here, after the seat is ready on its replacement, and only
   *  when a fresh reading still shows that workspace holding the one old pane, bare at its own
   *  shell and not named for another seat. Every other reading — an unreadable pane, one with a
   *  process beside its shell, a name the host gives another seat — leaves the workspace and
   *  says why. */
  | { do: 'close-leftover'; seat: string; pane: string; workspace: string; cli?: string }
  /**
   * A workspace `team` made for this seat (its title) that no seat record names any more, every
   * pane in a place the team starts seats (src/launch/orphan-panes.ts). Closed before the seat's own steps, only
   * when a fresh reading immediately before the close proves it again; left otherwise, with why.
   */
  | { do: 'close-orphan'; seat: string; workspace: string; label: string; panes: string[]; folder: string; cli?: string }
  /**
   * A workspace a seat vacated — a stopped seat's record, a record the file no longer declares,
   * or the workspace a host-moved seat left — is closed only from readings taken immediately
   * before the close. It closes when its pane list, its panes' processes, the agent names, the
   * seat records and the screens all say no CLI and no seat is there; anything else leaves it
   * exactly as it is, with the reason said. `replaced` holds the close until the seat's record
   * reads ready on a pane other than `pane` (the one it left). `after: 'bus'` holds a stray Bus
   * workspace until the Bus this run started is up.
   */
  | {
      do: 'sweep';
      workspace: string;
      seat?: string;
      pane?: string;
      cli?: string;
      replaced?: true;
      after?: 'bus';
      /** A labelled leftover a host restart brought back: no record, the seat's own included,
       *  may name it when it closes. */
      orphan?: true;
    }
  /**
   * A restored pane is not the seat's own running form: it runs the bare CLI where the seat's
   * launch line starts a wrapper, or its managed Codex endpoint died with the host. Re-read the
   * host, re-run the same restore proof, then exit the CLI in that same pane — in its recorded
   * workspace, which stays open — and let the steps after this one launch the seat through its
   * own line there. A pane that is working or holds unsent text, or one whose exit does not come
   * back to its shell in time, is left exactly as it is.
   */
  | {
      do: 'relaunch';
      seat: string;
      cli: string;
      pane: string;
      workspace: string;
      /** The launch record's identity: the proof's expected side, re-read before the exit. */
      launched: LaunchedIdentity;
      /** The recorded conversation the relaunch resumes; absent when none is proven. */
      session?: string;
      /** The pane moved to another conversation inside the seat's own worktree: `session` is
       *  `to`, and the execute proves the change again, as the adopt op does. */
      rebound?: { from: string; to: string };
      /** The seat's managed Codex endpoint is recorded but not live. The weak (`cli`) restore
       *  proof is enough here: the pane is exited for the launch's fresh endpoint, not for a
       *  conversation. */
      endpoint?: true;
      /** A launcher seat whose pane the host restored: the process is not the one team launched,
       *  so the launcher's settings are gone. Execution re-proves that the record still names the
       *  launch it planned from and the pane still holds a process team did not launch, and types
       *  only into an empty composer. */
      launcherBypass?: true;
    }
  /**
   * The host restored the seat's pane and cleared its name. Re-read the host, re-run the same
   * proof, and only then rename the pane back and record the identity it holds now. No typing,
   * no launch, no close, and no `team register` call.
   */
  | {
      do: 'adopt';
      seat: string;
      cli: string;
      pane: string;
      workspace: string;
      /** The pids the plan read; the execute re-reads them and records the live identity. */
      launched: LaunchedIdentity;
      /** The launch's own identity: what the execute's re-run of the proof reads the pane
       *  against. It is never the identity the record takes (that is `launched`). */
      recordedLaunched: LaunchedIdentity;
      /** The recorded conversation the proof named; absent on a declared-CLI proof. */
      session?: string;
      /** The pane moved to another conversation inside the seat's own worktree: `session` is
       *  `to`, and the execute says the change on the seat's own line. */
      rebound?: { from: string; to: string };
      /** An unready record with no conversation, adopted on the declared CLI at an idle prompt in
       *  the seat's own worktree: the execute reads the worktree evidence again before writing. */
      worktreeProof?: true;
      /** Sidebar line 2, painted by the rename's own step (`also`). */
      displayAgent?: string;
      /** The record never reached ready (stopped at `launched`, or waiting at a dialog). The
       *  identity is re-tied; the seat is recorded ready, and a wait cleared, only when the pane
       *  is read at its idle prompt immediately before the write. The value is the stage the
       *  record holds, kept as it is when the prompt is not proven. */
      unready?: 'launched' | 'named' | 'ready';
      /** A ready seat whose own launched process still runs on its recorded pane and whose host
       *  name is gone: the execute's proof accepts that recorded process (`allowSame`) and only
       *  the name is put back. */
      sameProcess?: true;
    }
  | { do: 'watch'; label: string; command: string; file?: string }
  /** The event bus's pane: `team bus` in its own workspace, recorded like the watch's. A reused
   *  workspace carries its pane and workspace here; the plan made no new workspace for it. */
  | { do: 'bus'; label: string; command: string; pane?: string; workspace?: string }
  | {
      /** Ends the seat's CLI process (src/launch/stop-signal.ts): the verified pid gets SIGTERM,
       *  the pane is waited on for `seconds`, then that same pid gets at most one SIGKILL. Nothing
       *  is typed into the pane. */
      do: 'end';
      seat: string;
      pane: string;
      cli: string;
      seconds: number;
      /** The pane reading the caller proved (see `DownSeat.proven`). */
      proven?: PaneProcesses;
      closeUnasked?: boolean;
      workspace?: string;
      unasked?: string;
    }
  | {
      do: 'gone';
      seat: string;
      pane: string;
      /** The seat's CLI, for a profile herdr cannot report: the pane's own process then says
       *  whether it left, since herdr never lists that pane. */
      cli?: string;
      seconds: number;
      closeUnasked?: boolean;
      workspace?: string;
      unasked?: string;
    }
  | {
      do: 'close';
      seat: string;
      workspace: string;
      /** What the seat's line says instead of `stopped`. The bare-shell close names what it
       *  saw in the pane. */
      said?: string;
      /** The close of a seat whose CLI has left: proven again right before it
       *  (`Host.closeProblem`). Absent on an `--abandon` close, the explicit way past it. */
      vacated?: { pane: string; unasked?: string; notStarted?: true };
    }
  | {
      /** `--abandon` only: answer the seat's prompt with the profile's safe keys, after saving
       *  the unsent text it held (when one was read) to `saveTo`. Never fails the seat: the
       *  steps after it ask the exit, and the workspace close follows whatever this did. */
      do: 'answer';
      seat: string;
      pane: string;
      cli?: string;
      keys: readonly string[];
      saveTo?: string;
      text?: string;
    }
  | { do: 'kill'; pid: number }
  /** The event bus's workspace `team up` recorded: closed, which ends `team bus` in it. */
  | { do: 'close-bus'; workspace: string }
  | { do: 'stop'; session: string };

/** One thing `up` or `down` does, in order. */
export type Step =
  /** A command that is run. `also` is a second command printed with it; the live run performs
   *  that work inside this step's `do`, so it adds no step and no wait of its own. */
  | { kind: 'run'; argv: string[]; also?: string[]; note?: string; do?: Op }
  /** A wait, with its time limit. */
  | { kind: 'wait'; text: string; note?: string; do?: Op }
  /** A seat that is left out, and why. */
  | { kind: 'skip'; text: string; note?: string; do?: Op };

/**
 * The seats a plan starts from the registry's record rather than through a named team file: the
 * launches whose inbox registration resolves the seat by the registry's roster, so the roster
 * must hold the seat's line before the plan runs. A launch that names a team file resolves the
 * seat from that file instead, and the line its own completed launch writes is enough.
 */
export function registryLaunches(steps: readonly Step[]): string[] {
  return steps.flatMap((step) =>
    step.do !== undefined && step.do.do === 'launch' && step.do.teamFile === undefined ? [step.do.seat] : []);
}

export interface UpSeat {
  /** The seat's launch account name in the team file, when it names one. */
  account?: string;
  /** The seat's vendor in the team file. A shipped launcher reads it to choose its provider. */
  vendor?: string;
  /** The seat's role in the team file. A shipped launcher reads it to choose its permission line. */
  role?: string;
  /** The seat's own `access`, over its role's default (shipped launchers). */
  access?: 'read' | 'write';
  gitIdentity?: 'entity';
  permissionMode?: 'default' | 'bypass';
  name: string;
  cli: string;
  launch: string;
  /** Preserve the declaration while the verified lobby path is canonicalized. */
  channelOff?: true;
  /** The declarative launcher name, when the seat names one. */
  launcher?: string;
  /** The session the resolver is given, including a blank one it refuses. Absent when this
   *  run has no session to give. Ignored unless the launch is asked to resolve a launcher. */
  resolveSession?: string;
  /** The launch must resume `resolveSession` (a queued self-restart): a launcher's resolved line
   *  is given the resume words, and a line that cannot carry them refuses the seat. */
  resumeRequired?: true;
  /** Relative to the root. */
  cwd: string;
  /** The seat's recorded worktree, relative to the root or absolute. */
  worktree?: string;
  /** The file names no cwd, so placement supplies a private seat folder (`Seat.cwdDefaulted`). */
  cwdDefaulted?: true;
  /** A dry-run add creates its verified worktree before any launch steps run. */
  worktreeToCreate?: true;
  /** Actual recorded start of a pane reused for an in-place launch. */
  startCwd?: string;
  label: string;
  /** Sidebar line 2, set on the pane after launch. Absent: the plan does not report one. */
  displayAgent?: string;
  /** Line 2 as the recorded pane shows it now, when that differs from `displayAgent`: a seat
   *  that stays is repainted with this one, and `liveDisplayNote` says what differed. */
  liveDisplayAgent?: string;
  liveDisplayNote?: string;
  /** The team file's repair for this seat (`relaunchRepair`'s markdown text): every line this
   *  run prints that names a repair prints this one, never a `remove --keep` a lead seat's file
   *  would refuse. */
  repairLine: string;
  stopped: boolean;
  /** The pane is a human's: the file marks it `human: true`. Nothing is launched into it and
   *  no key or line is typed into it; the plan leaves the seat as it is and says why. */
  human?: true;
  /** The seat's rules, as one text: what a launch option embeds and what its file holds. */
  rules: string;
  /** Why those rules cannot launch: an inherited rule writes `{root}` or `{worktrees}` this machine
   *  cannot fill (`inheritedRulesProblem`, src/launch/rules.ts). The seat is refused. */
  rulesProblem?: string;
  /**
   * The display name the seat's session carries, when its CLI takes one (Claude Code's `--name`):
   * the seat's readable name under the project's `sender_name` word (`src/send/names.ts`), so a
   * person reading the session sees whom it belongs to. Absent leaves the launch line as the file
   * wrote it.
   */
  sessionName?: string;
  /** The resolved `codex-daemon` policy (`on | off`) for a Codex seat. When omitted, `upPlan`
   *  resolves it from the signed policy chain (`entity -> project -> team -> seat`). */
  codexDaemon?: CodexDaemonValue;
  /** The resolved `codex-thread-isolation` policy (`on | off`) for a Codex seat. When omitted,
   *  `upPlan` resolves it from the signed policy chain (`entity -> project -> team -> seat`). */
  codexThreadIsolation?: CodexThreadIsolationValue;
  /** The seat's resolved `desktop_control` (src/settings/desktop-control.ts). When omitted,
   *  `upPlan` reads it from the team file and the signed settings chain; on unless a word sets
   *  it false. */
  desktopControl?: boolean;
  /** For a seat whose rules travel as a first message: the file its rules are written to and the
   *  one line typed in its pane. Absent when the path can't be typed safely. */
  rulesFile?: {
    path: string;
    line: string;
    /** The first turn has a task in the rules line itself (a handover), so that line stays the
     *  initial prompt and no standing instructions replace it. */
    firstTurn?: true;
    /** Mail waits for this seat: it still takes its rules as standing instructions, and its
     *  initial prompt is the short inbox line, so its first turn is that mail. */
    mailWaits?: true;
  };
  /** Why the seat's rules can't be delivered; set instead of `rulesFile`. */
  rulesRefusal?: string;
  /** The file's model and version, compared with the screen after the idle wait. */
  model?: string;
  version?: string;
  /** The file's effort word. Absent when the file sets none; the launch record then drops it. */
  effort?: string;
  /** Set when a running session is being resumed. Omitted: launch from the start. */
  stage?: 'launched' | 'named' | 'ready';
  pane?: string;
  workspace?: string;
  /** Herdr already lists an agent in the recorded pane. */
  agentLive?: boolean;
  /**
   * The seat's recorded waiting record: it stopped at a dialog an earlier run could not answer.
   * Its recorded pane and workspace are reused and nothing is created, launched or repaired;
   * the idle step reads the screen fresh and enters the owner's prompt (§5). `waitingLaunched`
   * is the process identity recorded with it, compared with the pane before the prompt.
   */
  waiting?: WaitingRecord;
  waitingLaunched?: LaunchedIdentity;
  /** Set when a waiting seat has no single herdr agent of its name: the resume is left out. */
  resumeGap?: 'none' | 'many' | 'held';
  /** The waiting seat's recorded pane, when the host no longer lists it. The seat is launched
   *  in a fresh workspace, and this id is the one line that says the old pane was replaced. */
  replacedPane?: string;
  /** The recorded workspace, when the host still lists it. Named on that same line, and not closed. */
  leftWorkspace?: string;
  /**
   * A missing pane's recorded workspace, when the host still lists it: closed after the seat is
   * ready on its replacement, never before. The plan's reading only says the host listed it; the
   * close re-reads the workspace and its old pane immediately before it (`execute.ts`), and any
   * other reading leaves the workspace and says so.
   */
  closeLeftover?: { pane: string; workspace: string };
  /**
   * A workspace this seat vacated and this run's close should sweep: a stopped seat's recorded
   * workspace (nothing replaces the seat), or the workspace a host-moved seat left for another
   * one. The sweep reads the host afresh immediately before the close; `replaced` says the close
   * waits until the seat's own record reads ready on a pane other than `pane`.
   */
  sweep?: { workspace: string; pane?: string; replaced?: true };
  /** Workspaces `team` made for this seat (its title) that no record names, each pane in a place
   *  the team starts seats (src/launch/orphan-panes.ts): closed before the seat's own steps, each re-proved
   *  immediately before its close. */
  orphans?: readonly { workspace: string; label: string; panes: string[]; folder: string }[];
  /** The seat works in worktrees: it waits in the lobby until a brief names its worktree. */
  lobby?: boolean;
  /**
   * Set when the seat's pane no longer holds the process team launched: its workspace is closed
   * without input, its launch state cleared, and the seat launched fresh. The plan step that
   * does the closing comes before everything else for this seat. The close itself re-reads the
   * pane immediately before it (`execute.ts`): this plan's reading only decides that the seat
   * is repaired, never that the recorded workspace is still the seat's to close.
   */
  repair?: {
    pane: string;
    workspace: string;
    launched: LaunchedIdentity;
    /** The CLI the seat starts with, for the classifier that guards a replaced pane. */
    cli: string;
    /** The pane still holds the launched process and the model on its screen is not the file's.
     *  The close re-reads the screen; `way` is what the refusal names for this caller. */
    drift?: { way: string };
    /** Set by `team reload`: close only at an idle prompt, then launch the file's line. */
    reload?: { detail: string };
    /** The restored pane is not the seat's running form: the bare CLI where this seat's launch
     *  line starts a wrapper, or a Codex seat whose recorded managed endpoint died with the host.
     *  The step re-proves the pane (strongly, or weakly for a dead endpoint), then exits the CLI
     *  in place; the seat is launched through its own line in that same pane, never adopted. */
    /** `launcherBypass`: a launcher seat the host restored bare (structural proof, not screen text).
     *  `rebound`: the conversation the restore proof accepted in place of the recorded one; the
     *  step re-proves it from `from` with fresh worktree and claim evidence before any key. */
    ownLine?: { session?: string; endpoint?: true; launcherBypass?: true; rebound?: { from: string; to: string } };
    /** Codex is sitting on its feature-settings dialog. The workspace is closed with no key
     *  and no menu choice, and the seat is launched again with the profile's pinned features.
     *  `session` is the conversation the close re-proves immediately before it. */
    dialog?: true;
    session?: string;
    /**
     * The pane is back at its shell and still the seat's own: the launch runs in it, and nothing
     * is created or closed. The live run re-reads the pane and its workspace immediately before
     * the launch, and a changed reading leaves the seat out with nothing launched.
     */
    reuse?: true;
  };
  /** A ready seat whose model drifted and that this `up` will not close: herdr reports it
   *  working, or its screen shows a running turn. The record stays ready. */
  driftHold?: string;
  /**
   * A drifted seat this run must not close even at a free prompt: a lead seat, or the seat this
   * run is inside. The record stays ready, nothing is closed, and the run exits 1 with this
   * reason.
   */
  driftRefused?: string;
  /**
   * The pane's pids differ and its agent session is the one stored at launch. Nothing is
   * closed. `launched` is the process in the pane now; the record stores it. `pane` and
   * `workspace` are set when the seat came back on another pane: the record moves with it.
   */
  restored?: { launched: LaunchedIdentity; session: string; detail: string; pane?: string; workspace?: string };
  /**
   * The host restored the pane and cleared the seat's name: the place and the process prove the
   * seat without it. `up` renames the pane back and records the identity it holds now — no
   * launch, no typing, no close. `via` is the proof: the recorded conversation, or the declared
   * CLI alone. `sentence` is the proof's own words, for the plan and the audit line.
   */
  adopted?: {
    pane: string;
    workspace: string;
    /** The launch's own identity, for the execute's re-run of the proof. */
    recordedLaunched: LaunchedIdentity;
    launched: LaunchedIdentity;
    session?: string;
    /** See the adopt op's `rebound`. */
    rebound?: { from: string; to: string };
    /** See the adopt op's `worktreeProof`. */
    worktreeProof?: true;
    via: 'session' | 'cli';
    sentence: string;
    /** The record never reached ready: see the adopt op's `unready`. */
    unready?: 'launched' | 'named' | 'ready';
    /** See the adopt op's `sameProcess`. */
    sameProcess?: true;
  };
  /** A bound registry policy. Its launch/model are authoritative over the team file. */
  registry?: { launch: string; model: string; version: string; sessionId?: string };
  /**
   * The conversation a relaunch through this seat's line resumes, when the pane itself proved
   * it: the registry binding read against the live agent's session, even where the seat state
   * names no id. Set on a repair the proof decided (a restored seat whose model drifted, or the
   * seat's own process drifted); `registry.sessionId`, where present, stays the first choice.
   */
  resume?: string;
  /** Restart gives Codex the planned working directory when resuming a conversation. */
  explicitResumeCwd?: true;
  /**
   * A proven conversation this seat's launch line cannot carry: it names another resume id, or
   * resumes without naming one, or the CLI has no measured resume form and a live CLI is still
   * in the pane. Nothing is closed and nothing is launched; the record stays ready and the run
   * exits 1.
   */
  resumeHold?: string;
  /**
   * The CLI has no measured resume form and the restored pane holds no CLI of the seat. The
   * launch is the recorded line with no resume id. The words are one warning and one log line.
   */
  freshStart?: string;
  /**
   * The pane holds a program this record cannot tie to the launch. Nothing is closed and
   * the stored process is left as it is.
   */
  sessionDoubt?: string;
  /** The doubt's screen is working: the seat keeps its record, nothing is closed, and the run
   *  reports it as skipped working — not as a refusal. */
  doubtWorking?: boolean;
  /**
   * A seat recorded with no process identity whose pane is a bare shell or another model.
   * This `up` does not close it: the record cannot prove the pane is the seat's. The line
   * names the repair (`--abandon`, then `up`). A ready seat keeps that record; any earlier
   * stage is left out and is not resumed.
   */
  unidentifiedHold?: string;
  /**
   * Set when the seat's own launch line can't run where the seat starts — the program is not
   * there, or a relative path in it resolves from neither the start folder nor the root. The
   * seat is left out before its workspace is made; the other seats go on. The words only: no
   * folder this machine resolved (`launchProblemDetail` holds the full finding for the terminal).
   */
  launchProblem?: string;
  /** The finding in full — the start folder and the path to write — said on stderr under the
   *  seat's record, never logged. Present where `launchProblem` came from a `miss` that names
   *  a folder; absent when the words are the whole finding. */
  launchProblemDetail?: string;
  /**
   * Set when a counted reading is inside the reserve, or the figure is unknown
   * or a first sight. A refusal stops the seat only when this plan would launch it.
   */
  budget?: { kind: 'refuse'; why: string } | { kind: 'unknown'; account: string; text: string };
  /**
   * Set when a ready seat's own state needs a repair this `up` never performs — its process was
   * never recorded (a per-seat `team register` run records it), or it still starts outside the
   * team's lobby (a relaunch moves it). The skip line says it, so the owner is not left with a
   * seat that is "already ready" and stale.
   */
  restartNote?: string;
  /**
   * Set when this `up` is the granted orchestrator's and this seat is that seat. The plan
   * skips it before any close or launch: the run does not relaunch or close the caller's pane.
   */
  grantKeep?: string;
  /** Automatic restore keeps a live or unmeasured original pane and its record untouched. */
  restoreKeep?: { reason: string; uncertain: boolean; exited?: true; signedOut?: true };
  /** The seat's own launched process still runs on its recorded pane, short of ready: nothing is
   *  typed into it, and the seat is left out with this reason (the run does not fail on it). */
  liveHold?: string;
  /** That hold is a CLI with no sign-in: the run reports it as a failure, not a quiet skip. */
  signedOut?: true;
  /** `team up --retie` left this seat out: the plan would have launched, closed or relaunched
   *  it. The seat is carried as `stopped` so no step reaches it; this is the line said for it. */
  retieSkip?: string;
}

/**
 * Whether this plan runs the seat's launch line now: the one test every launch step and every
 * launch refusal uses. A fresh seat launches; so does a recorded seat whose pane the host still
 * lists while no agent is live in it (a launch that stopped before ready) — the line runs again
 * in that pane, with no workspace made. A waiting seat never launches, and a ready or named one
 * is left as it is.
 */
export function launchWillRun(
  seat: Pick<UpSeat, 'stage' | 'pane' | 'agentLive' | 'waiting' | 'repair'>,
): boolean {
  const waiting = seat.waiting;
  // A seat whose own pane came back at its shell runs its line again in that pane: nothing is
  // created beside it and nothing is closed.
  if (!waiting && seat.repair?.reuse === true) return true;
  const fresh = !waiting && (seat.stage === undefined || !seat.pane);
  return !waiting && (fresh || (seat.stage === 'launched' && !seat.agentLive));
}

/**
 * Whether this launch is the seat's own Codex binary under the managed-endpoint policy: the one
 * condition that makes a launch start an app-server and attach to it, and the same condition
 * `team up` reads to decide a restored seat must be launched again for the endpoint it lost.
 * A wrapper's own endpoint is not ours to bind, a `--remote` or `--no-daemon` the file already
 * names is a collision, and a policy that is off or unreadable plans none. The collision is read
 * from the CLI's own decoded words — a flag inside a trailing quoted script is one the CLI will
 * read, a quoted flag name is the flag, and words before it are the shell's — with 0.5.10's
 * whole-line question for a line this version cannot prove.
 */
export function managedCodexLaunch(input: {
  cli: string;
  binary: string;
  codexDaemon: CodexDaemonValue | undefined;
  stateDir: string | undefined;
  launch: string;
  command: string;
  gitIdentity?: 'entity';
}): boolean {
  if (input.cli !== 'codex' || input.codexDaemon !== 'on' || input.stateDir === undefined || input.gitIdentity === 'entity') return false;
  if (launchedCliBinary(input.launch) !== input.binary) return false;
  const words = cliWordList(input.cli, input.command);
  const names = words === null
    ? (flag: string): boolean => new RegExp(`(^|\\s)${flag}(=|\\s|$)`).test(input.command)
    : (flag: string): boolean => words.some((word) => word === flag || word.startsWith(`${flag}=`));
  return !names('--remote') && !names('--no-daemon');
}

/** The initial prompt of a seat on standing rules that has mail waiting. */
export { MAIL_FIRST_TURN };

export interface UpInput {
  /** The project root; seats start in it. */
  root: string;
  session: string;
  /** This run gives every seat a task in its rules file (a quiet start's note), so each keeps its
   *  first turn rather than taking the rules as standing instructions. */
  keepFirstTurn?: boolean;
  /** The admitted bootstrap may prepare its own lead channel in the new checkout. */
  bootstrapLead?: string;
  /** The caller already carries a verified owner-seat signed approval for this run's effort
   *  override (only set by an explicit `--approval` that verified for these exact arguments). */
  effortCapApproved?: boolean;
  /** Under lite or dev mode, when a seat's recorded conversation cannot be resumed (including a
   *  launch line that pins a different/dead conversation), strip the resume selection and start
   *  fresh with a note rather than skipping the seat. */
  freshUnresumable?: boolean;
  /** Whether TalkyAI carrier is active for this team (overrides env/team.yaml detection). */
  talkyCarrier?: boolean;
  /** Whether per-CLI worktree confinement is active (under lite; overrides env/team.yaml). */
  confinement?: boolean;
  /** Caller environment for carrier detection (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Whether the herdr session is already running, empty. */
  sessionRunning: boolean;
  seats: readonly UpSeat[];
  /** Other seats' actual recorded starts, including peers outside a single-seat plan. */
  startFolders?: readonly StartFolder[];
  /** The watch's workspace label: the one `watchLabel` makes for this team. */
  watchLabel: string;
  /** The watch is running, so no second watch is started. */
  watchAlive?: boolean;
  /** A recorded pane watch whose process lives but whose heartbeat is stale, and that the pane
   *  its own record names still shows as that pane's process. The plan stops it, waits for it to
   *  be confirmed gone, and only then starts the replacement; without this the replacement would
   *  be the second watcher on the route. */
  watchPid?: number;
  /** A stale pid that cannot be shown to be the watch — no pane recorded, an unreadable pane, or
   *  another process in it. Nothing is signalled and nothing is started; the run is held with
   *  this sentence. */
  watchHold?: string;
  /** The daemon health cannot say whether a hosted watch owns the route. No pane watch is
   *  started, and the plan says why rather than leaving the reader to guess. */
  watchUnknown?: boolean;
  /** After a restore: the daemon's reading for this session. The plan opens no Watch pane.
   *  It names a watch or a bus root the daemon is not hosting. */
  restoreDaemon?: { watch: boolean; bus: boolean };
  /** When false, no watch is started: a flagless watch started in `root` would
   *  not read the file this plan was built from. Absent means start one, as before. */
  startWatch?: boolean;
  /** The command the watch's pane runs. Defaults to `team watch`. */
  watchLine?: string;
  /** Start the team's event bus in its own workspace (`bus.autostart`, on unless the file sets
   *  it false). Absent means no bus step at all: a plan built by hand starts none. */
  startBus?: boolean;
  /** The bus answers on its socket, so no second one is started. */
  busAlive?: boolean;
  /** The bus's workspace label: the one `busLabel` makes for this team. */
  busLabel?: string;
  /** The command the bus's pane runs. Defaults to `team bus`. */
  busLine?: string;
  /** A workspace already labelled for the Bus whose pane this run starts the Bus in, instead of
   *  making a second one. Absent: no such workspace was found, and one is made. */
  busReuse?: { workspace: string; pane: string };
  /** Labelled Bus workspaces left over beside the one the Bus lives in. Each is swept after the
   *  Bus is up (or at once when it already answers), never before, and only from a fresh
   *  reading that finds no CLI in it. */
  busStrays?: readonly { workspace: string; pane?: string }[];
  /** The Bus cannot be placed: a sentence the plan says instead of creating a second workspace.
   *  Set when a labelled Bus workspace exists whose pane cannot be chosen safely. */
  busHold?: string;
  /** Records the team file no longer declares: each seat's vacated workspace is swept after the
   *  plan's own steps. A seat this run declares is swept through its own `sweep`. */
  vacated?: readonly { seat: string; workspace: string; pane?: string; cli?: string; orphan?: true }[];
  /**
   * The team file a flagless watch in `root` would not read. Recorded for the watch's pane
   * before its command runs. Absent when that flagless watch already reads the file.
   */
  watchFile?: string;
  /**
   * The per-launch settings file each seat's CLI loads for its state hooks, by seat name, when
   * the run installed them. Absent on a dry run that has not written anything yet; a dry run
   * plans the map it would install and prints the line the real run would type.
   */
  cliHooks?: Readonly<Record<string, string>>;
  /** Exact refusal cause per seat when `installCliHooks` did not install a private generated settings file. */
  cliHookRefusals?: Readonly<Record<string, string>>;
  /**
   * The runtime epoch each seat's general brief was delivered under, by seat name, when this run
   * wrote a claim. A launch-line inbox route names it to the server, so the server serves only
   * that delivery. Absent on a dry run, and for a seat this run delivered no brief to.
   */
  briefEpochs?: Readonly<Record<string, string>>;
  /**
   * The team file this run read and validated, as its absolute path. A seat's folder may be a
   * lobby with no team file, so the launch's inbox registration and the server it names are told
   * this file. Absent on a plan built by hand, whose launches register from the seat's folder.
   */
  teamFile?: string;
  /** The home directory used to resolve signed policies (`entity`, `project`, `team`, `seat`). */
  home?: string;
  /**
   * The team's state folder (`.agents`). A managed Codex seat's app-server endpoint is recorded
   * there, so a launch without it manages no endpoint: presence stays whatever it was, and no
   * path is guessed in the state's place. Present on every real launch.
   */
  stateDir?: string;
  /** The team the run already read. The seat policies are resolved from it, so a team whose
   *  record lives in the registry is not looked up again through a file path it has no file at
   *  (which reads as unresolved, and a managed Codex endpoint would then never be planned). */
  team?: TeamFile;
  /** The terminal host's sidebar step (`src/launch/sidebar-step.ts`), planned first — before the
   *  server and every seat — wherever `workspace.sidebar.manage` resolves on. Absent: no step,
   *  including every plan where managing resolved off. `skip` prints as one skipped line and
   *  writes nothing; otherwise the write runs once and each of `sessions` reloads in its own
   *  step. */
  sidebar?: {
    rows: readonly (readonly string[])[];
    indicators: SidebarIndicator;
    /** Written into the marked table when set. Absent: an existing `row_gap` line is not touched. */
    rowGap?: number;
    /** The running sessions of the entity's teams the layout reloads into, minus the session
     *  this run starts, which reads the config when it starts. */
    sessions: readonly string[];
    /** The whole step is already in force: the sentence says so, and nothing runs. */
    skip?: string;
  };
  /** Accepted for compatibility. A seat's launcher now selects resolution on its own. */
  resolveLaunch?: boolean;
  /** Launcher homes for seats that name a launcher. */
  launcherDiscovery?: Discovery;
  /** The secret store a provider seat's key word is looked up in. Injected by a test that must
   *  not read the machine; absent, the system's own store (null: this platform has none). */
  secretStore?: SecretStore | null;
  /** The managed Claude settings that stand above a seat's own settings file, injected by a test;
   *  absent, this machine's are looked for (`managedClaudeSettings`). Present, no seat gets the
   *  store's subscription token. */
  managedClaudeSettings?: string | null;
}

/** The variables a herdr server starts with: nothing else reaches a seat's pane. */
export const SERVER_ENVIRONMENT = ['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'LANG'] as const;

/** `herdr` aimed at a session; herdr's default session takes no option. */
export function herdr(session: string, ...args: string[]): string[] {
  return session === 'default' ? ['herdr', ...args] : ['herdr', '--session', session, ...args];
}

/** What stands for a pane id that only exists once its workspace is created. */
export function paneOf(label: string): string {
  return `<pane of ${label}>`;
}

/** How the seat learns that a drop is waiting, in the dry run's own words. Said on the launch
 *  line, so a seat that watches nothing is known before a send leaves it a file no one reads. */
function watcherNote(watcher: CliWatcher): string {
  if (watcher === 'hook') return 'reads its drops at each turn start';
  if (watcher === 'inbox') return 'reads its drops through its MCP inbox';
  return 'watches nothing: a drop sent here is never read';
}

/** Every step of `team up`, in order. Nothing here runs anything. */
/** A Codex line's words, read by the one shell-word reader the TUI's own words come from too
 *  (`readShellWords`, under `cliWordList`): single quotes are literal, and inside double quotes
 *  a backslash goes only before `$`, a backtick, `"`, a backslash or a newline, so a TOML `\u`
 *  or `\U` in a `-c` value reaches the TOML reader as the CLI receives it. A stretch the reader
 *  cannot read ends the words: the ones before it stand, and nothing after it is guessed. Each
 *  word comes with its text as the CLI receives it and its source as the line spells it. */
function codexLineWords(line: string): { words: { text: string; source: string }[]; unread: string } {
  const read = readShellWords(line);
  return {
    words: read.words.map((word) => ({ text: word.text, source: line.slice(word.start, word.end) })),
    unread: 'unreadable' in read ? line.slice(read.at) : '',
  };
}

function unwrapCodexCommand(command: string): string {
  let current = command;
  for (let depth = 0; depth < 4; depth += 1) {
    const found = shellScriptWordOf(current);
    if (found === null) break;
    current = found.word.text;
  }
  return current;
}

export function codexCommandHasFlag(command: string, flag: string): boolean {
  const words = cliWordList('codex', command);
  if (words !== null) {
    let positional = false;
    for (const word of words) {
      if (word === '--') {
        positional = true;
        continue;
      }
      if (positional) continue;
      if (word === flag || word.startsWith(`${flag}=`)) return true;
    }
    return false;
  }
  const unwrapped = unwrapCodexCommand(command);
  for (const { text: word } of codexLineWords(unwrapped).words) {
    if (word === '--') break;
    if (word === flag || word.startsWith(`${flag}=`)) return true;
  }
  return new RegExp(`(^|\\s)${flag}(=|\\s|$)`).test(unwrapped);
}

export function codexCommandRemoteUrl(command: string): string | null {
  const words = codexLineWords(unwrapCodexCommand(command)).words.map((word) => word.text);
  let found: string | null = null;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--') break;
    if (word === '--remote') {
      const next = words[i + 1];
      if (next !== undefined) {
        found = next;
        i++;
      }
    } else if (word.startsWith('--remote=')) {
      found = word.slice('--remote='.length);
    }
  }
  return found;
}

/**
 * The configuration a managed Codex endpoint is started with, from the seat's own line.
 * Measured on codex-cli 0.161.0: a TUI attached with `--remote` runs its turns under the
 * app-server's configuration, not its own: the TUI's `-c mcp_servers.…` pairs are not loaded
 * (the seat loses its team inbox server), and a resumed thread's permissions are the
 * app-server's (a danger-full-access thread read "Workspace" under a default app-server and
 * "Full Access" under one started with `-c sandbox_mode="danger-full-access"`). So every config
 * override of the line, in every spelling the CLI reads (`codexConfigArg`), goes to the endpoint
 * without the TUI-only keys (`CODEX_TUI_CONFIG`: the pair itself, or its field inside a parent
 * table, whose other fields stay). Its `-a`/`-s` overrides go as their config keys, however the
 * line spells them (spaced, `=`-joined, or attached short). A bare `--` ends option parsing as it does for the CLI: every word after the
 * first one is positional (a prompt), so a prompt word shaped like an option never becomes an
 * endpoint permission. A line's own `--enable`/`--disable <FEATURE>` goes as the
 * `-c features.<name>=…` pair it stands for.
 */
export function codexEndpointConfig(command: string): string[] {
  // The words as the CLI receives them (`codexLineWords`): every decision below reads the text
  // the TUI's own reader reads, so a `-c` value reaches `codexServerConfig` byte for byte.
  const words = codexLineWords(unwrapCodexCommand(command)).words.map((word) => word.text);
  const config: string[] = [];
  const toml = (value: string): string => JSON.stringify(value);
  // A joined value is part of its flag's own word: `--flag=value`, and a short option's
  // `-a=value` or `-avalue`. Measured on codex-cli 0.161.0: `codex -abogus --version` exits 2
  // with "invalid value 'bogus' for '--ask-for-approval <APPROVAL_POLICY>'" and `codex
  // -aon-request -sworkspace-write completion bash` exits 0, so the attached forms name the
  // same options as the spaced ones.
  const joined = (word: string): { flag: string; value: string } | null => {
    const long = /^(--[a-z-]+)=(.*)$/.exec(word);
    if (long !== null) return { flag: long[1]!, value: long[2]! };
    const short = /^-([as])=(.*)$/.exec(word);
    if (short !== null) return { flag: `-${short[1]!}`, value: short[2]! };
    const attached = /^-([as])(.+)$/.exec(word);
    if (attached !== null) return { flag: `-${attached[1]!}`, value: attached[2]! };
    return null;
  };
  // A bare `--` ends option parsing, as it does for the CLI: every later word is positional (the
  // prompt), in every spelling — spaced, `=`-joined, attached short or long. An attached-looking
  // prompt word such as `-sdanger-full-access` after it names no sandbox.
  let positional = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--') { positional = true; continue; }
    if (positional) continue;
    const next = words[i + 1];
    const option = codexConfigArg(word, next);
    if (option !== null) {
      // A TUI-only key (`CODEX_TUI_CONFIG`) stays on the TUI's line: never a server word.
      const value = codexServerConfig(option.value);
      if (value !== null) config.push('-c', value);
      i += option.took;
      continue;
    }
    const own = joined(word);
    const flag = own === null ? word : own.flag;
    const value = own === null ? next : own.value;
    const took = own === null ? 1 : 0;
    if ((flag === '-a' || flag === '--ask-for-approval') && value !== undefined && !value.startsWith('-')) {
      config.push('-c', `approval_policy=${toml(value)}`); i += took;
    } else if ((flag === '-s' || flag === '--sandbox') && value !== undefined && !value.startsWith('-')) {
      config.push('-c', `sandbox_mode=${toml(value)}`); i += took;
    } else if (word === '--dangerously-bypass-approvals-and-sandbox') {
      config.push('-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"');
    } else if (word === '--full-auto') {
      config.push('-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="workspace-write"');
    } else {
      const toggle = featureToggle(word, next);
      if (toggle !== null) {
        config.push('-c', `features.${toggle.name}=${String(toggle.value)}`);
        if (toggle.took) i++;
      }
    }
  }
  return config;
}

/**
 * The words a seat's managed Codex app-server starts with, and the ones its reuse and `team
 * check` compare a live server against: the line's own (`codexEndpointConfig`), closed by the
 * seat's pins for its `desktop_control` word (`withPinnedConfig`). The server's feature set is then the
 * team's even for a line whose pins a wrapper script adds where no reader can see them, and an
 * attached TUI — which runs its turns under the server's configuration — gets that set too.
 */
export function codexEndpointStartConfig(
  command: string,
  desktopControl = true,
  threadIsolation = false,
): string[] {
  const pins = seatPins(profileFor('codex'), desktopControl);
  const effectivePins = threadIsolation
    ? { ...pins, config: [...pins.config, 'history.persistence="none"'] }
    : pins;
  return withPinnedConfig(codexEndpointConfig(command), effectivePins);
}

/**
 * The line a managed Codex seat runs once it attaches to its endpoint. Keep the selected
 * conversation; permission overrides belong to `codexEndpointConfig` on a remote resume.
 * Other configuration and quoted arguments stay on the line. A fresh launch is unchanged.
 *
 * Measured 2026-10-31 on codex-cli 0.161.0 with a synthetic home, local response fixture and
 * scratch terminal session: start the endpoint with `-c approval_policy="never" -c
 * sandbox_mode="danger-full-access"`, launch a fresh thread with `-a never -s danger-full-access`,
 * then detach and run `codex resume <id> --remote <endpoint>` without permission overrides.
 * Repeat after stopping that endpoint and starting another with the same config. All three
 * completed turns recorded `approval_policy: "never"` and `sandbox_policy.type:
 * "danger-full-access"` in the synthetic rollout's `turn_context`, on the same thread.
 * Evidence: ~/Code/floor/briefs/teamcli-notes/briefs-0.5.10/a7-measurement/measurement.json
 * and provider.py. This measurement used an endpoint carrying the line's config words.
 */
export function remoteCodexCommand(command: string): string {
  const trimmed = command.trimEnd();
  const script = shellScriptWordOf(trimmed);
  if (script !== null && script.trailing.length === 0) {
    const inner = remoteCodexCommand(script.word.text);
    if (inner === script.word.text) return command;
    const open = trimmed[script.word.start];
    const close = trimmed[script.word.end - 1];
    if (open === "'" && close === "'") {
      const encoded = `'${inner.replaceAll("'", "'\\''")}'`;
      return `${trimmed.slice(0, script.word.start)}${encoded}${trimmed.slice(script.word.end)}${command.slice(trimmed.length)}`;
    }
    if (open === '"' && close === '"') {
      const encoded = `"${inner.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`')}"`;
      return `${trimmed.slice(0, script.word.start)}${encoded}${trimmed.slice(script.word.end)}${command.slice(trimmed.length)}`;
    }
  }
  // The line's shell words, read as `codexEndpointConfig` reads them (`codexLineWords`): each
  // decision reads a whole word as the CLI receives it, so an argument (the rules line, a `-c`
  // value) that merely holds `resume` is never touched, and each kept word goes back as the
  // line spells it. A stretch the reader cannot read stays as written, after the kept words.
  const read = codexLineWords(command);
  const words = read.words.map((word) => word.text);
  const sources = read.words.map((word) => word.source);
  if (!words.includes('resume')) return command;
  const kept: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--') {
      kept.push(...sources.slice(i));
      break;
    }
    if (['--full-auto', '--dangerously-bypass-approvals-and-sandbox'].includes(word)
      || /^--(ask-for-approval|sandbox)=/.test(word)
      // A short option's joined value: `-a=value` or the attached `-avalue` (measured on
      // codex-cli 0.161.0: `-abogus` is refused as `--ask-for-approval`'s invalid value and
      // the valid attached forms run). Both are permission overrides for the endpoint.
      || /^-[as]=?.+/.test(word)) continue;
    if (['-a', '-s', '--ask-for-approval', '--sandbox'].includes(word)) {
      if (words[i + 1] !== undefined && !words[i + 1]!.startsWith('-')) i++;
      continue;
    }
    // A config override in any spelling the CLI reads (`codexConfigArg`). Its value is one shell
    // word even when quotes or spaces occur inside it.
    const option = codexConfigArg(word, words[i + 1]);
    if (option !== null) {
      const key = configPair(option.value)?.key ?? '';
      const own = sources.slice(i, i + 1 + option.took);
      i += option.took;
      if (/^(approval_policy|sandbox_mode|sandbox_workspace_write)(\.|$)/.test(key)) continue;
      kept.push(...own);
      continue;
    }
    kept.push(sources[i]!);
  }
  if (kept.length === sources.length) return command;
  return read.unread === '' ? kept.join(' ') : [...kept, read.unread].join(' ');
}

export function upPlan(input: UpInput): Step[] {
  const { session } = input;
  const steps: Step[] = [];
  const carrierOn = input.talkyCarrier ?? isTalkyCarrierEnabled({
    home: input.home,
    root: input.root,
    team: input.team,
    env: input.env ?? process.env,
  });
  const confinementOn = input.confinement ?? isConfinementEnabled({
    home: input.home,
    root: input.root,
    team: input.team,
    env: input.env ?? process.env,
  });

  // A seat's sidebar is painted from the record: line 1 its label, line 2 its display-agent.
  // The same step serves a ready seat and a restored one. Nothing is typed into the pane, and
  // the seat is not launched again.
  // A seat that stays is painted with the line its recorded pane shows now, where that reads and
  // differs from the file's; the step's note names the difference.
  // Only a restore's repaint (a kept, adopted or restored pane) reads the pane: the restart took
  // line 2 away and the watch cannot paint a pane it has not placed yet.
  const repaint = (seat: UpSeat, pane: string | undefined, workspace: string | undefined, fromPane = true): void => {
    if (!pane || !workspace || !seat.displayAgent) return;
    const live = fromPane && pane === seat.pane ? seat.liveDisplayAgent : undefined;
    const line = live ?? seat.displayAgent;
    steps.push({
      kind: 'run',
      argv: herdr(session, 'workspace', 'rename', workspace, seat.label),
      also: herdr(session, 'pane', 'report-metadata', pane, '--source', DISPLAY_AGENT_SOURCE, '--display-agent', line),
      ...(live !== undefined && seat.liveDisplayNote !== undefined ? { note: seat.liveDisplayNote } : {}),
      do: {
        do: 'relabel',
        seat: seat.name,
        pane,
        workspace,
        title: seat.label,
        displayAgent: line,
        ...(live !== undefined && seat.liveDisplayNote !== undefined ? { differs: seat.liveDisplayNote } : {}),
      },
    });
  };

  // The sidebar layout goes in before anything starts: the session this run creates reads the
  // config as it comes up, and the sessions already running are reloaded onto it. A refusal of
  // the write stops the plan here, with no seat left half-started behind it.
  if (input.sidebar !== undefined) {
    const { rows, indicators, sessions, skip, rowGap } = input.sidebar;
    if (skip !== undefined) {
      steps.push({ kind: 'skip', text: `sidebar: ${skip}` });
    } else {
      steps.push({
        kind: 'run',
        argv: ['herdr', 'config', 'check'],
        note: `after writing the marked sidebar block — rows ${sidebarRowsWord(rows)}; indicators ${indicators}`,
        do: { do: 'sidebar', rows, indicators, ...(rowGap === undefined ? {} : { rowGap }) },
      });
      for (const one of sessions) {
        steps.push({
          kind: 'run',
          argv: ['herdr', '--session', one, 'server', 'reload-config'],
          note: `the sidebar layout onto the running session; recorded when it applies`,
          do: { do: 'sidebar-reload', session: one, rows, indicators },
        });
      }
    }
  }

  if (!input.sessionRunning) {
    steps.push({
      kind: 'run',
      argv: ['env', '-i', ...SERVER_ENVIRONMENT.map((name) => `${name}=$${name}`), ...herdr(session, 'server')],
      note: 'detached, in a clean environment; SSH_AUTH_SOCK is passed too when it is set',
      do: { do: 'server', session },
    });
    steps.push({
      kind: 'wait',
      text: `until session ${session} is running (30 s at most)`,
      do: { do: 'wait-session', session, seconds: 30 },
    });
  }

  for (const seat of input.seats) {
    if (seat.grantKeep) {
      steps.push({ kind: 'skip', text: `${seat.name}: ${seat.grantKeep}` });
      continue;
    }
    // A pane that is a human's is never launched into or typed into: no workspace is made,
    // no command runs, and the seat is left exactly as it was.
    if (seat.human) {
      steps.push({
        kind: 'skip',
        text: `${seat.name}: the pane is a human's; nothing is launched into it or typed into it; left as it is`,
      });
      continue;
    }
    if (seat.retieSkip !== undefined) {
      steps.push({ kind: 'skip', text: `${seat.name}: ${seat.retieSkip}` });
      continue;
    }
    if (seat.stopped) {
      steps.push({ kind: 'skip', text: `${seat.name}: stopped in the file; start it with \`team add ${seat.name}\`` });
      continue;
    }
    // A host restart keeps the panes and drops their names and sidebar lines. A restore pass
    // leaves a still-present recorded pane as it is, but gives it back what the restart took:
    // a pane proven to hold this seat's own process is adopted (renamed back, then re-tied, by
    // the adoption's own fresh proof), and every kept pane has its sidebar painted again. Neither
    // types into the pane, launches it or closes it.
    const adoptsInPlace = seat.restoreKeep !== undefined && seat.adopted !== undefined
      && seat.adopted.pane === seat.pane && seat.adopted.workspace === seat.workspace;
    if (seat.restoreKeep !== undefined && !adoptsInPlace) {
      repaint(seat, seat.pane, seat.workspace);
      steps.push({
        kind: 'skip',
        text: `${seat.name}: ${seat.restoreKeep.reason}`,
        do: {
          do: 'record', seat: seat.name,
          record: seat.restoreKeep.uncertain || seat.restoreKeep.exited === true || seat.restoreKeep.signedOut === true || seat.stage !== 'ready'
            ? { kind: 'left out', reason: seat.restoreKeep.reason } : { kind: 'ready' },
          detail: `  ${seat.restoreKeep.reason}\n`,
          held: seat.restoreKeep.uncertain || seat.restoreKeep.signedOut === true,
        },
      });
      continue;
    }
    // The seat's orphaned workspaces close before anything else of the seat runs: a second copy
    // of the seat in the sidebar is never left beside the one this run launches or keeps. A
    // workspace this seat's own plan reuses, repairs, adopts or sweeps is never among them.
    const ownWorkspaces = new Set([seat.workspace, seat.repair?.workspace, seat.adopted?.workspace, seat.closeLeftover?.workspace, seat.sweep?.workspace, seat.restored?.workspace]);
    for (const orphan of seat.orphans ?? []) {
      if (ownWorkspaces.has(orphan.workspace)) continue;
      steps.push({
        kind: 'run',
        argv: herdr(session, 'workspace', 'close', orphan.workspace),
        note: `an orphaned workspace of ${seat.name} (${orphan.panes.join(', ')} in ${orphan.folder}, named by no seat record); closed only if a fresh reading proves it again`,
        do: { do: 'close-orphan', seat: seat.name, workspace: orphan.workspace, label: orphan.label, panes: [...orphan.panes], folder: orphan.folder, cli: seat.cli },
      });
    }
    const profile = profileFor(seat.cli);
    if (!profile) {
      steps.push({
        kind: 'skip',
        text: `${seat.name}: no launch profile for \`${seat.cli}\` in this version; left out`,
        do: {
          do: 'record',
          seat: seat.name,
          record: { kind: 'left out', reason: `no launch profile for \`${seat.cli}\` in this version; left out` },
        },
      });
      continue;
    }
    // How this seat's CLI will learn a drop is waiting, as this run leaves it: the turn-start
    // hook only when the run's settings map holds the seat's file, so a hook that did not land
    // is a seat on its MCP inbox (or watching nothing). No map at all is a plan built by hand:
    // it reads what the launch would install.
    const watcher = cliWatcher(
      seat.cli,
      seat.launch,
      input.cliHooks === undefined || input.cliHooks[seat.name] !== undefined,
    );
    // No recorded process, and the pane is a shell or another model. Nothing is closed and
    // nothing is launched: a ready seat keeps its record, and a seat still at launch is left
    // out instead of being waited on.
    if (seat.unidentifiedHold) {
      if (seat.stage === 'ready') {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${seat.unidentifiedHold}`,
          do: {
            do: 'record',
            seat: seat.name,
            record: { kind: 'ready' },
            detail: `  ${seat.unidentifiedHold}\n`,
          },
        });
      } else {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${seat.unidentifiedHold}`,
          do: {
            do: 'record',
            seat: seat.name,
            record: { kind: 'left out', reason: seat.unidentifiedHold },
          },
        });
      }
      continue;
    }
    if (seat.adopted) {
      // The pane is renamed back in one line, its sidebar line with it; the re-tie itself is the
      // record step the run makes when that rename lands. Nothing is launched, typed or closed.
      steps.push({
        kind: 'run',
        argv: herdr(session, 'agent', 'rename', seat.adopted.pane, seat.name),
        ...(seat.displayAgent
          ? { also: herdr(session, 'pane', 'report-metadata', seat.adopted.pane, '--source', DISPLAY_AGENT_SOURCE, '--display-agent', seat.displayAgent) }
          : {}),
        do: {
          do: 'adopt',
          seat: seat.name,
          cli: seat.cli,
          pane: seat.adopted.pane,
          workspace: seat.adopted.workspace,
          launched: seat.adopted.launched,
          recordedLaunched: seat.adopted.recordedLaunched,
          ...(seat.displayAgent ? { displayAgent: seat.displayAgent } : {}),
          ...(seat.adopted.session === undefined ? {} : { session: seat.adopted.session }),
          ...(seat.adopted.rebound === undefined ? {} : { rebound: seat.adopted.rebound }),
          ...(seat.adopted.worktreeProof === true ? { worktreeProof: true as const } : {}),
          ...(seat.adopted.unready === undefined ? {} : { unready: seat.adopted.unready }),
          ...(seat.adopted.sameProcess === true ? { sameProcess: true as const } : {}),
        },
      });
      // The plan's own line. It carries no `do`: the re-tie is the run step above, so a walk
      // that stops before it leaves the seat exactly as the host restored it.
      repaint(seat, seat.adopted.pane, seat.adopted.workspace);
      const channel = channelRestoreStep(seat.launch);
      steps.push({
        kind: 'skip',
        text: `${seat.name}: restored and re-tied: ${seat.adopted.sentence}; left as it is${channel === null ? '' : `; ${channel}`}`,
      });
      continue;
    }
    if (seat.restored) {
      // The seat keeps its pane; its sidebar is painted from the record like a ready seat's.
      // A channel launch that did not come back names the seat and the one step, the same
      // sentence an adopted channel seat gets.
      repaint(seat, seat.restored.pane ?? seat.pane, seat.restored.workspace ?? seat.workspace);
      const channel = channelRestoreStep(seat.launch);
      const channelText = channel === null ? '' : `; ${channel}`;
      steps.push({
        kind: 'skip',
        text: `${seat.name}: ${seat.restored.detail}${channelText}`,
        do: {
          do: 'record',
          seat: seat.name,
          record: { kind: 'ready' },
          detail: `  ${seat.restored.detail}\n${channel === null ? '' : `${seat.name}: ${channel}\n`}`,
          launched: seat.restored.launched,
          ...(seat.restored.pane === undefined ? {} : { pane: seat.restored.pane }),
          ...(seat.restored.workspace === undefined ? {} : { workspace: seat.restored.workspace }),
          agentSession: seat.restored.session,
          ...(seat.cli === 'claude-code' ? { channelDropped: true as const } : {}),
        },
      });
      continue;
    }
    if (seat.liveHold) {
      steps.push({
        kind: 'skip',
        text: `${seat.name}: ${seat.liveHold}`,
        do: { do: 'record', seat: seat.name, record: { kind: 'left out', reason: seat.liveHold }, ...(seat.signedOut === true ? { held: true } : {}) },
      });
      continue;
    }
    if (seat.sessionDoubt) {
      // The pane holds a process this record cannot tie to the launch. A working screen is left
      // to finish its turn and reported as skipped working, so the run does not fail. Any other
      // unresolved doubt is a refusal and holds the run — the stored ready stage does not turn
      // it into success: nothing was proven, and nothing was closed.
      if (seat.doubtWorking) {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${seat.sessionDoubt}`,
          do: seat.stage === 'ready'
            ? {
                do: 'record',
                seat: seat.name,
                record: { kind: 'ready' },
                detail: `  ${seat.sessionDoubt}\n`,
              }
            : {
                do: 'record',
                seat: seat.name,
                record: { kind: 'left out', reason: seat.sessionDoubt },
              },
        });
      } else {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${seat.sessionDoubt}`,
          do: {
            do: 'record',
            seat: seat.name,
            record: { kind: 'left out', reason: seat.sessionDoubt },
            // The refusal's own sentence stays the record's stderr detail, as the stored-ready
            // record carried it before the seat was refused.
            detail: `  ${seat.sessionDoubt}\n`,
            held: true,
          },
        });
      }
      continue;
    }
    if (seat.stage === 'ready') {
      // A proven conversation the seat's own launch line cannot carry: the repair stops before
      // the close, so nothing is destroyed that cannot be put back. The record stays ready and
      // the run exits 1 with the reason.
      if (seat.resumeHold) {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${seat.resumeHold}`,
          do: {
            do: 'record',
            seat: seat.name,
            record: { kind: 'ready' },
            detail: `  ${seat.resumeHold}\n`,
            held: true,
          },
        });
        continue;
      }
      // A drift this run must not close at all — a lead seat, or the seat it runs inside — keeps
      // the ready record and closes nothing; the run exits 1 with the reason the file itself
      // gives (the lead's whole-team repair, or the outside-the-pane run).
      if (seat.driftRefused) {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${seat.driftRefused}`,
          do: {
            do: 'record',
            seat: seat.name,
            record: { kind: 'ready' },
            detail: `  ${seat.driftRefused}\n`,
            held: true,
          },
        });
        continue;
      }
      // A drifted seat this run will not close keeps the ready record. The detail names the
      // caller's own way; the skip words are that line, not the ordinary "left as it is".
      if (seat.driftHold) {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${seat.driftHold}`,
          do: {
            do: 'record',
            seat: seat.name,
            record: { kind: 'ready' },
            detail: `  ${seat.driftHold}\n`,
          },
        });
        continue;
      }
      // Seats launched before the sidebar took the file's lines still show the CLI or the role.
      // A ready seat's line 2 is the watch's to keep live; this run paints the file's.
      repaint(seat, seat.pane, seat.workspace, false);
      steps.push({
        kind: 'skip',
        text: `${seat.name}: already ready; left as it is${seat.restartNote ? `; ${seat.restartNote}` : ''}`,
        do: {
          do: 'record',
          seat: seat.name,
          record: { kind: 'ready' },
          detail: `  already ready; left as it is${seat.restartNote ? `; ${seat.restartNote}` : ''}\n`,
          ...(profile.cli === 'codex' && input.stateDir !== undefined ? { mailDirectory: input.stateDir } : {}),
        },
      });
      continue;
    }
    const declaredChannelSeat = input.team?.seats.find((one) => one.name === seat.name);
    const declinesChannel = declaredChannelSeat?.channelOff === true;
    const asChannel = { ...seat, ...(declinesChannel ? { channelOff: true as const } : {}) };
    const bootstrapProject = input.bootstrapLead === seat.name && declaredChannelSeat !== undefined && declaredChannelSeat.cwdDefaulted !== true
      && claudeChannelSeat(declaredChannelSeat) && samePlace(resolve(input.root, declaredChannelSeat.cwd), input.root);
    const channelFallback = input.team === undefined ? undefined : channelLaunchFallback(
      input.team, { ...asChannel, cwd: declaredChannelSeat?.cwd ?? seat.cwd }, input.root, input.home, bootstrapProject,
    );
    const channelPlace = claudeChannelSeat(asChannel) && input.home !== undefined && input.team !== undefined
      && (channelFallback === undefined || (seat.lobby === true && isMigratedTrust(input.team.trust)))
      ? channelStart(asChannel, input.root, lobbyOf(input.home, input.root, input.team), isLeadSeat(input.team, seat.name))
      : null;
    // Always absolute: the workspace starts here, and the seat's record keeps it as its start folder.
    let cwd = channelPlace !== null
      ? (isAbsolute(channelPlace.cwd) ? channelPlace.cwd : resolve(input.root, channelPlace.cwd))
      : isAbsolute(seat.cwd) ? seat.cwd : resolve(input.root, seat.cwd);
    // A seat whose folder is the team's seat folder (it names no cwd) gets that folder made when
    // it is missing, whatever its CLI, as a Grok or Cursor seat's start check makes it: only inside
    // the team's folder, never its state folder. Its inbox registration and its pane start there.
    let makeCodexFolder = false;
    if (seat.cwdDefaulted === true && channelPlace === null && !existsSync(cwd)) {
      const below = relative(input.root, cwd);
      if (below !== '' && !below.startsWith('..') && !isAbsolute(below) && below.split(sep)[0] !== '.agents') {
        if (profile.cli === 'codex') makeCodexFolder = true;
        else try { mkdirSync(cwd, { recursive: true }); } catch { /* the start checks below report it */ }
      }
    }
    const channel = channelFallback === undefined && claudeChannelSeat(asChannel)
      ? { root: input.root, ...(bootstrapProject ? { bootstrapProject: true as const } : {}), ...(input.home === undefined ? {} : { home: input.home }),
          ...(input.briefEpochs?.[seat.name] === undefined ? {} : { epoch: input.briefEpochs[seat.name] }),
          ...(input.env === undefined ? {} : { env: input.env }) }
      : undefined;
    // A seat recorded waiting is never launched again: its recorded pane is reused, and the
    // idle step below reads it fresh and asks its owner (§5).
    const waiting = seat.waiting;
    // The seat's own recorded pane came back at its shell: the line runs there, and neither a
    // workspace is created nor one is closed.
    const reuse = !waiting && seat.repair?.reuse === true ? seat.repair : undefined;
    // A wrapper seat restored to its bare CLI: its own pane is exited in place, with no
    // workspace closed and none made, and the launch below runs in that same pane.
    const ownLine = seat.repair?.ownLine;
    const fresh = !waiting && reuse === undefined && (seat.stage === undefined || !seat.pane);
    const pane = reuse?.pane ?? seat.pane ?? paneOf(seat.name);
    // The same condition as the launch step below. A seat already running keeps
    // its idle wait, rename and rules, and hears the reading as a notice.
    const wouldLaunch = launchWillRun(seat);
    const inPlace = reuse !== undefined || ownLine !== undefined || (!fresh && seat.pane !== undefined);
    const actualChannelCwd = inPlace ? (seat.startCwd === undefined ? undefined : resolve(input.root, seat.startCwd)) : cwd;
    const foreignChannel = !wouldLaunch || !claudeChannelSeat(asChannel) ? null
      : actualChannelCwd === undefined ? 'its reused pane has no proven start folder; restart it in a new workspace before launching its channel'
      : foreignChannelPairProblem(actualChannelCwd, seat.name)
        ?? (samePlace(actualChannelCwd, cwd) ? null : `its reused pane starts in ${actualChannelCwd}, not its channel folder ${cwd}; restart it in a new workspace`);
    if (foreignChannel !== null) {
      steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${foreignChannel}`,
        do: { do: 'refuse', seat: seat.name, why: foreignChannel } });
      continue;
    }
    const grokModel = seat.model ?? input.team?.seats.find(one => one.name === seat.name)?.model ?? '';
    const denySeat = profile.cli === 'grok' || (profile.cli === 'cursor' && /^grok(?:\b|[-_])/i.test(grokModel));
    const denyPolicy = wouldLaunch && denySeat && input.home !== undefined && input.team !== undefined
      ? grokCommandDenyPolicy(input.home, input.root, input.team)
      : { ok: true as const, value: 'off' as const };
    if (!denyPolicy.ok) {
      steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${denyPolicy.why}`,
        do: { do: 'refuse', seat: seat.name, why: denyPolicy.why } });
      continue;
    }
    const commandDeny = denyPolicy.value;
    if (profile.cli === 'cursor' && commandDeny !== 'off' && getRelativeDirOps() === null) {
      const why = 'its command-deny policy needs relative file operations, which this runtime lacks; run team on Bun or Node with --experimental-ffi, or set grok-command-deny off';
      steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`,
        do: { do: 'refuse', seat: seat.name, why } });
      continue;
    }
    const resolvedSeatWorktree = resolveSeatWorktreePath(input.root, seat.worktree);
    if (inPlace && (profile.cli === 'grok' || profile.cli === 'cursor') && (seat.cwd === '.' || seat.cwdDefaulted === true) && resolvedSeatWorktree !== undefined) {
      cwd = resolvedSeatWorktree;
    }
    if (seat.launchProblem && wouldLaunch) {
      steps.push({
        // The dry run prints the finding in full, as it always did; the record is left out with
        // the words, and the full sentence follows it on stderr as the record's detail.
        kind: 'skip',
        text: `${seat.name}: would refuse: ${seat.launchProblemDetail ?? seat.launchProblem}`,
        do: {
          do: 'refuse',
          seat: seat.name,
          why: seat.launchProblem,
          ...(seat.launchProblemDetail ? { detail: seat.launchProblemDetail } : {}),
        },
      });
      continue;
    }
    if (seat.budget?.kind === 'refuse' && wouldLaunch) {
      steps.push({
        kind: 'skip',
        text: `${seat.name}: would refuse: ${seat.budget.why}`,
        do: { do: 'refuse', seat: seat.name, why: seat.budget.why },
      });
      continue;
    }
    // The place's session is the herdr session this launch aims at. A file route binds the
    // team file's own session instead (`mcp/register.ts`), read from the file this run read:
    // the server refuses any other. A launch-line route names the same file to its server, so
    // both resolve the team from it rather than from the seat's folder.
    let codexDaemon: CodexDaemonValue | undefined = seat.codexDaemon;
    if (codexDaemon === undefined && profile.cli === 'codex' && input.home !== undefined) {
      codexDaemon = codexDaemonForSeat({
        home: input.home,
        root: input.root,
        ...(input.team !== undefined
          ? { team: input.team }
          : input.teamFile === undefined ? {} : { teamFile: input.teamFile }),
        seat: seat.name,
        session,
      });
    }
    let codexThreadIsolation: CodexThreadIsolationValue | undefined = seat.codexThreadIsolation;
    if (codexThreadIsolation === undefined && profile.cli === 'codex' && input.home !== undefined) {
      codexThreadIsolation = codexThreadIsolationForSeat({
        home: input.home,
        root: input.root,
        ...(input.team !== undefined
          ? { team: input.team }
          : input.teamFile === undefined ? {} : { teamFile: input.teamFile }),
        seat: seat.name,
        session,
      });
    }
    // Whether this seat may control the computer: on unless the seat's own word, or the team's
    // under it, sets it false. Off, its launch carries the profile's computer, browser and
    // connector pins.
    const desktopControl = seat.desktopControl ?? seatDesktopControl({
      team: input.team,
      seat: seat.name,
      ...(input.home === undefined ? {} : { home: input.home }),
      root: input.root,
    });
    const pins = seatPins(profile, desktopControl);
    // The id a proven conversation writes into the launch line: the state-agreeing record's
    // first, then the one the pane itself proved (`seat.resume`). A CLI with no measured resume
    // form cannot carry either; the plan says so on the launch rather than losing it silently.
    // Under the TalkyAI carrier, TalkyAI's own hook owns the wake leg rather than Claude's
    // development channel, so `--dangerously-load-development-channels` is omitted while
    // `team-inbox` remains configured in `.mcp.json` for inbox_check / inbox_read.
    if (!carrierOn && channelFallback === undefined && claudeChannelSeat(asChannel) && !channelLaunchEnabled(seat.launch)) {
      try {
        seat.launch = channelOnLaunch(seat.launch);
      } catch (error) {
        const why = error instanceof Error ? error.message : 'the launch flag cannot be placed safely on this launch line';
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
        continue;
      }
    }
    if (channelFallback === undefined && claudeChannelSeat(asChannel) && provenVendorWrapperRoute(asChannel, input.root, input.home)) {
      try {
        seat.launch = mcpConfigOnLaunch(seat.launch, join(cwd, '.mcp.json'));
      } catch (error) {
        const why = error instanceof Error ? error.message : 'the mcp-config flag cannot be placed safely on this launch line';
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
        continue;
      }
    }
    const resumeId = seat.freshStart === undefined ? seat.registry?.sessionId ?? seat.resume : undefined;
    const carried = resumeId === undefined ? undefined : resumeCarry(profile.cli, seat.launch, resumeId);
    const freshOnUnresumable = input.freshUnresumable === true || isLite({ home: input.home, root: input.root, team: input.team });
    let freshFromUnresumable = false;
    let recordedLine = carried?.kind === 'line' ? carried.line : seat.launch;
    // A line that names another conversation, or resumes without naming one, is not rewritten
    // and is not run when lite and dev mode are both off. Under lite or dev mode, strip the dead
    // resume selection and start fresh with a plain note.
    if (
      carried?.kind === 'refuse'
      && (seat.resumeRequired === true && seat.launcher === undefined || carried.why === 'its launch line resumes a different conversation'
        || carried.why === 'its launch line resumes without naming the recorded conversation')
    ) {
      if (freshOnUnresumable) {
        const stripped = withoutResume(profile.cli, seat.launch);
        recordedLine = stripped ?? seat.launch;
        freshFromUnresumable = true;
      } else {
        const why = `its recorded conversation cannot be resumed: ${carried.why}; left as it is (its launch line names a conversation of its own: clear that selection from its launch line for a fresh start)`;
        steps.push({
          kind: 'skip',
          text: `${seat.name}: ${why}`,
          do: {
            do: 'record',
            seat: seat.name,
            record: { kind: 'ready' },
            detail: `  ${why}\n`,
            held: true,
          },
        });
        continue;
      }
    }
    const resumeGap = freshFromUnresumable
      ? 'fresh: conversation not resumable'
      : carried?.kind === 'refuse'
        ? `its recorded conversation cannot be resumed: ${carried.why}`
        : undefined;
    // The rules line this launch gives `launchCommandOrRefusal`, and whether that call carries
    // it: only a message-mode profile with a launch prompt carries one. Whether the built line
    // really hands it to the CLI is read from the CLI's own decoded words — the same reader the
    // placement proves — so a line whose shape this version cannot place reports no carry
    // instead of writing the file on the assumption of one. `execute.ts` writes the rules file
    // before the command runs from this decision, never by searching the built command's text,
    // which is shell-quoted there.
    const rulesLine = profile.rulesMode === 'message' && !seat.rulesRefusal ? seat.rulesFile?.line : undefined;
    // A Grok seat runs inside the sandbox profile this run writes for it: its worktree, its
    // start folder, and only that seat's own paths under the git common dir and under `.agents`.
    // The profile belongs to the seat. A launch line that names its own `--sandbox` keeps it —
    // nothing is written for a profile this run did not name. A plan with no home or no team
    // file cannot place the file, and names no profile rather than one Grok could not find.
    const sandboxWorktree = resolveSeatWorktreePath(input.root, seat.worktree);
    const grokSandbox = profile.cli === 'grok' && input.home !== undefined && input.team !== undefined
      ? grokSandboxOf({
        home: input.home,
        root: input.root,
        project: input.team.project,
        seat: seat.name,
        session,
        cwd,
        ...(sandboxWorktree === undefined ? {} : { worktree: sandboxWorktree }),
        ...(seat.rulesFile === undefined ? {} : { rulesFile: seat.rulesFile.path }),
      })
      : undefined;
    // The line's own `--sandbox` keeps the file's choice. Asked of the CLI's decoded words,
    // exactly as the launch command asks every "does the line already set this": a flag inside a
    // wrapper's trailing script is the CLI's flag, and a quoted mention in a prompt value is not.
    // A line whose shape this version cannot prove is asked of the whole line, where a plainly
    // written flag is still seen.
    const lineWords = cliWordList(profile.cli, recordedLine);
    const lineNamesSandbox = lineWords === null
      ? /(^|\s)--sandbox(=|\s|$)/.test(recordedLine)
      : lineWords.some((word) => word === '--sandbox' || word.startsWith('--sandbox='));
    // Every Grok seat takes its profile, a read-only seat on a shipped launcher too: the CLI's
    // own permission policy is a second hold beside it, never a reason to go without it.
    const plannedSandbox = grokSandbox !== undefined && !lineNamesSandbox ? grokSandbox : undefined;
    // A start folder that is the shared project root would grant that whole checkout, including
    // `.agents` and the checkout's git directory. The launch refuses it. The repair is a worktree
    // or a clone of the seat's own, not a grant of the root.
    if (grokSandbox !== undefined && wouldLaunch && samePlace(cwd, input.root)) {
      const why = 'its start folder is the shared project root, which would grant the whole checkout; give the seat its own worktree or clone';
      steps.push({
        kind: 'skip',
        text: `${seat.name}: would refuse: ${why}`,
        do: { do: 'refuse', seat: seat.name, why },
      });
      continue;
    }
    const ownStartFolder: OwnStartFolderInput | undefined =
      (profile.cli === 'grok' || profile.cli === 'cursor') && input.home !== undefined && input.team !== undefined
        ? { cli: profile.cli, seat: seat.name, cwd, root: input.root, home: input.home,
            lobby: lobbyOf(input.home, input.root, input.team),
            ...(inPlace && seat.startCwd !== undefined ? { inPlaceCwd: resolve(input.root, seat.startCwd) } : {}),
            // Keep occupied records as well as placements planned by this run. Single-seat
            // commands still compare the complete team, and new peers compare each other.
            peers: [...(input.startFolders ?? input.team.seats.filter(peer => !input.seats.some(placed => placed.name === peer.name))), ...input.seats.map(peer => ({ ...peer,
              cwd: peer.cwd === '.' || peer.cwdDefaulted === true ? peer.worktree ?? peer.cwd : peer.cwd,
            }))] }
        : undefined;
    if (ownStartFolder !== undefined && wouldLaunch && inPlace) {
      const actual = seat.startCwd === undefined ? undefined : resolve(input.root, seat.startCwd);
      const problem = actual === undefined
        ? 'its reused pane has no recorded start folder; set the seat cwd to its own worktree or clone and restart it in a new workspace'
        : ownStartFolderProblem({ ...ownStartFolder, cwd: actual }) ??
          (samePlace(actual, cwd) ? null : 'its reused pane starts in another folder; set the seat cwd to its own worktree or clone and restart it in a new workspace');
      if (problem !== null) {
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${problem}`,
          do: { do: 'refuse', seat: seat.name, why: problem } });
        continue;
      }
    }
    if (ownStartFolder !== undefined && wouldLaunch) {
      const problem = ownStartFolderProblem(ownStartFolder, seat.worktreeToCreate === true) ??
        (grokSandbox === undefined ? null : grokStartFolderProblem(cwd, grokSandbox, ownStartFolder.lobby, seat.worktreeToCreate === true));
      if (problem !== null) {
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${problem}`,
          do: { do: 'refuse', seat: seat.name, why: problem } });
        continue;
      }
    }
    // Rules that name a folder this machine cannot fill are refused before anything is made.
    if (seat.rulesProblem !== undefined) {
      steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${seat.rulesProblem}`, do: { do: 'refuse', seat: seat.name, why: seat.rulesProblem } });
      continue;
    }
    // The line is built before the steps that create or close a workspace: a refusal must come
    // before any of them, and the warnings it produces are said on the launch step where they
    // have always been said.
    const launchWarnings: string[] = [];
    let command: string;
    let fromResolver = false;
    // A launcher TeamCLI ships: its line is resolved like a launcher file's, but the seat still
    // takes everything a plain line takes at launch — the Grok sandbox profile written for it and
    // the managed Codex endpoint — because nothing in the package's line provides them.
    let shippedLaunch = false;
    let gitIdentity: GitIdentityLaunch | undefined;
    let cliPermissions = false;
    const vendor = seat.vendor ?? input.team?.seats.find((one) => one.name === seat.name)?.vendor;
    let baseLine = recordedLine;
    if (seat.launcher !== undefined) {
      const ctx: ResolveContext = {
        teamRoot: input.root,
        teamHome: input.home ?? input.root,
        cwd,
        parentEnv: {},
        ...(shippedLauncher(seat.launcher, {}) !== null ? { existingPaths: [] } : {}),
        seatNames: input.seats.map((one) => one.name),
        ...(seat.resolveSession === undefined ? {} : { sessionArg: seat.resolveSession }),
      };
      // A launcher TeamCLI ships is resolved from the package, configured by this seat's role
      // and effort; any other name is looked up in the team's launcher files.
      const shippedOptions = {
        ...(seat.role === undefined ? {} : { role: seat.role }),
        ...(seat.access === undefined ? {} : { access: seat.access }),
        ...(seat.effort === undefined ? {} : { effort: seat.effort }),
        ...(seat.version === undefined ? {} : { version: seat.version }),
        ...(seat.model === undefined ? {} : { model: seat.model }),
        ...(vendor === undefined ? {} : { vendor }),
        ...(seat.permissionMode === undefined ? {} : { permissionMode: seat.permissionMode }),
        // The file its first message tells it to read, which a CLI that refuses paths outside
        // its folder is let read on its own (Vibe's `outside_workdir = deny`).
        ...(rulesLine !== undefined && seat.rulesFile !== undefined ? { rulesFile: seat.rulesFile.path } : {}),
      };
      // A Claude Code seat on another provider takes its entity's launch account. Its key word is
      // the machine's secret store's own lookup of the account's entry; a store that has none on
      // this machine refuses the seat here, before any workspace is created, rather than starting
      // it against the provider with an empty key.
      if (seat.launcher === 'claude-code' && vendor !== undefined && vendor !== 'anthropic') {
        if (input.home === undefined) {
          const why = `its provider launch account for vendor ${JSON.stringify(vendor)} cannot be resolved without a home folder`;
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
        const account = launchAccountFor(input.home, input.team?.entity, seat.account, vendor);
        const defaultAccount = defaultLaunchAccountName(vendor);
        if (account === null) {
          const why = `its provider launch account ${JSON.stringify(seat.account ?? defaultAccount ?? vendor)} is missing or invalid for entity ${JSON.stringify(input.team?.entity ?? '(none)')}`;
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
        if (claudeProviderEnv(account, seat.model) === undefined) {
          const why = `its provider launch account ${JSON.stringify(account.name)} has no usable wire model`;
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
        const entity = input.team?.entity;
        const store = input.secretStore !== undefined
          ? input.secretStore
          : systemSecretStore({ home: input.home, ...(typeof entity === 'string' && entity !== '' ? { entity } : {}) });
        const key = accountKeyCommand(account, store);
        if (!key.ok) {
          const why = `its provider key cannot be read: ${key.reason}`;
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
        const provider = shippedOptions as { account?: LaunchAccount; keyCommand?: string };
        provider.account = account;
        provider.keyCommand = key.command;
      }
      const shipped = shippedLauncher(seat.launcher, shippedOptions);
      const decided = resolvedCommand({
        launcher: seat.launcher,
        discovery: shipped !== null
          ? discover([{ level: 'machine', files: { [`${seat.launcher}.yaml`]: shipped } }])
          : input.launcherDiscovery ?? { launchers: new Map(), diagnostics: [] },
        ctx,
      });
      if ('refusal' in decided) {
        steps.push({
          kind: 'skip',
          text: `${seat.name}: would refuse: ${decided.refusal}`,
          do: { do: 'refuse', seat: seat.name, why: decided.refusal },
        });
        continue;
      }
      // The resolver argv is the base line. The profile still places its rules, hooks,
      // inbox words, channel flag and session words on that line, and refuses when they
      // cannot be placed.
      // A shipped launcher's env words (a provider's endpoint, its key lookup, the effort) stand
      // in front of the CLI as `env` assignments; they are the profile's own words, not quoted
      // again, so the pane's shell runs the key lookup itself.
      const envWords = shipped !== null ? shippedEnv(seat.launcher, shippedOptions) : [];
      // No GitHub credential reaches a seat on a shipped launcher: plain gh finds no login and
      // git no credential helper, so the owner's own GitHub login is never used by a seat. GitHub
      // goes through `team git` and `team gh`, which hold the entity's token per command. Local
      // commits carry the entity's identity when it declares one.
      const grokPushRefuse = profile.cli === 'grok' && shipped !== null;
      const appLaunch = input.home !== undefined && input.team !== undefined
        ? githubAppLaunchEnv(input.home, input.session, seat.name, input.team, { refusePush: grokPushRefuse })
        : ({ kind: 'absent' } as const);
      if (appLaunch.kind === 'refuse') {
        const why = `GitHub App identity cannot be bound: ${appLaunch.why}`;
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
        continue;
      }
      if (appLaunch.kind === 'ok') {
        envWords.push(...appLaunch.envWords);
        const entity = input.team?.entity;
        const id = entity && input.home !== undefined ? identityFor(input.home, entity) : null;
        if (id !== null && !('why' in id) && /^[A-Za-z0-9._@+-]+$/.test(id.authorName) && /^[A-Za-z0-9._@+-]+$/.test(id.authorEmail)) {
          envWords.push(`GIT_AUTHOR_NAME=${id.authorName}`, `GIT_AUTHOR_EMAIL=${id.authorEmail}`,
            `GIT_COMMITTER_NAME=${id.authorName}`, `GIT_COMMITTER_EMAIL=${id.authorEmail}`);
        }
      } else if (seat.gitIdentity === 'entity') {
        const entity = input.team?.entity;
        const home = input.home;
        const bound = shipped === null || !entity || home === undefined
          ? { why: 'a shipped launcher and the team entity are required' }
          : gitIdentityFor(home, entity, input.secretStore !== undefined ? input.secretStore : systemSecretStore({ home, entity }), { refusePush: grokPushRefuse });
        if ('why' in bound) {
          const why = `its entity GitHub identity cannot be bound: ${bound.why}`;
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
        gitIdentity = bound.binding;
      } else if (shipped !== null && input.home !== undefined) {
        envWords.push(
          'GH_TOKEN=', 'GITHUB_TOKEN=', `GH_CONFIG_DIR=${join(input.home, '.config', 'team', 'gh-none')}`,
          'GIT_TERMINAL_PROMPT=0',
          `GIT_CONFIG_COUNT=${grokPushRefuse ? '5' : '2'}`,
          'GIT_CONFIG_KEY_0=credential.helper', 'GIT_CONFIG_VALUE_0=',
          // No SSH either (review finding 4): the owner's SSH agent would otherwise let a builder
          // push an ssh GitHub URL as the owner. The agent socket is cleared and git's ssh command
          // is `false`, so an ssh remote fails at once; GitHub goes through team git over HTTPS.
          'GIT_CONFIG_KEY_1=core.sshCommand', 'GIT_CONFIG_VALUE_1=false', 'SSH_AUTH_SOCK=',
          // Parse-free second push-denial layer for Grok seats: rewrite standard https://, ssh://,
          // and git@ remote push URLs to an invalid scheme while fetch works. Note: Git does not
          // apply pushInsteadOf to a remote's explicit pushurl; those stay covered by the Layer 1
          // PreToolUse hook, blanked credentials/SSH, and the sandbox's network boundary.
          ...(grokPushRefuse ? [
            'GIT_CONFIG_KEY_2=url.refused-push:.pushInsteadOf', 'GIT_CONFIG_VALUE_2=https://',
            'GIT_CONFIG_KEY_3=url.refused-push:.pushInsteadOf', 'GIT_CONFIG_VALUE_3=ssh://',
            'GIT_CONFIG_KEY_4=url.refused-push:.pushInsteadOf', 'GIT_CONFIG_VALUE_4=git@',
          ] : []),
        );
        const entity = input.team?.entity;
        const id = entity ? identityFor(input.home, entity) : null;
        if (id !== null && !('why' in id) && /^[A-Za-z0-9._@+-]+$/.test(id.authorName) && /^[A-Za-z0-9._@+-]+$/.test(id.authorEmail)) {
          envWords.push(`GIT_AUTHOR_NAME=${id.authorName}`, `GIT_AUTHOR_EMAIL=${id.authorEmail}`,
            `GIT_COMMITTER_NAME=${id.authorName}`, `GIT_COMMITTER_EMAIL=${id.authorEmail}`);
        }
      }
      // A non-shipped preset launcher whose executable fell back to the profile name (e.g.
      // `claude-code`) must never execute the profile name or erase a seat's real wrapper launch
      // line (e.g. `as-account.sh claude-kimi.sh`). Preserve the seat's wrapper line, or fall back
      // to `profile.binary` (`claude`) when no wrapper line is declared.
      const resolvedBaseCommand = (() => {
        if (shipped !== null) return decided.command;
        const cliPrefix = new RegExp(`^(?:'${profile.cli}'|"${profile.cli}"|${profile.cli})(?=\\s|$)`);
        if (!cliPrefix.test(decided.command)) return decided.command;
        if (recordedLine.trim() !== '' && !cliPrefix.test(recordedLine.trim())) return recordedLine;
        if (profile.binary && profile.binary !== profile.cli) {
          return decided.command.replace(cliPrefix, shellQuote(profile.binary));
        }
        return decided.command;
      })();
      // A launch that must resume carries the conversation on the resolved line itself: the
      // resolver's resume decision is not part of its argv, and a shipped line names none.
      let resolvedLine = resolvedBaseCommand;
      if (shipped === null && seat.effort !== undefined) {
        const tuned = seatEffortLine(seat.cli, resolvedLine, seat.effort, seat.model, seat.version, seat.vendor);
        if (tuned !== null) resolvedLine = tuned.line;
      }
      if (seat.resumeRequired === true && seat.resolveSession !== undefined) {
        const carried = resumeCarry(seat.cli, resolvedLine, seat.resolveSession);
        if (carried.kind === 'refuse') {
          const why = `its launcher's line cannot resume its conversation (${carried.why})`;
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
        resolvedLine = carried.line;
      } else if (shipped !== null && seat.freshStart === undefined) {
        // A shipped launcher owns argv. Carry the selected resume from the old argv explicitly.
        const selected = namedResumeTarget(seat.cli, recordedLine);
        if (selected !== null) {
          const onResolved = selected === '' ? { kind: 'refuse' as const, why: 'its launch line resumes without naming a conversation' }
            : resumeCarry(seat.cli, resolvedLine, selected);
          if (onResolved.kind === 'line') resolvedLine = onResolved.line;
          else {
            const why = `its launcher cannot carry the declared resume (${onResolved.why})`;
            steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
            continue;
          }
        }
      }
      baseLine = envWords.length === 0 ? resolvedLine : `${envWords.join(' ')} ${resolvedLine}`;
      fromResolver = true;
      shippedLaunch = shipped !== null;
      cliPermissions = shippedLaunch && (seat.permissionMode === 'default' || (seat.launcher === 'muse' && seat.permissionMode === undefined));
      // The resolver's line replaces the declared one, so the channel flag placed on the declared
      // line above never reaches it: a Claude Code seat on a launcher (a shipped one, on another
      // provider's endpoint included) takes the flag on the resolved line itself, under the same
      // rule and the same refusal as a plain line.
      if (!carrierOn && channelFallback === undefined && claudeChannelSeat(asChannel) && !channelLaunchEnabled(baseLine)) {
        try {
          baseLine = channelOnLaunch(baseLine);
        } catch (error) {
          const why = error instanceof Error ? error.message : 'the launch flag cannot be placed safely on this launch line';
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
      }
    }
    // The entity's own secrets: a store that keeps one file per entity opens this team's.
    const entity = input.team?.entity;
    const seatStore = (): SecretStore | null => input.secretStore !== undefined
      ? input.secretStore
      : systemSecretStore({
        ...(input.home === undefined ? {} : { home: input.home }),
        ...(typeof entity === 'string' && entity !== '' ? { entity } : {}),
      });
    // A Claude Code seat on Anthropic signs in from the store's subscription token when the store
    // holds one and `claude-auth` is `store` (src/settings/claude-auth-policy.ts): its line takes
    // the entry's secret word, filled below like any other, so only the seat's shell reads the
    // value. The store is asked whether it holds the entry by name; its value is never read here.
    // The route is enforced, not inferred: the seat's own settings file must hold the direct route
    // to Anthropic (written by the hook install for the seats `claudeTokenSeats` names), and the
    // launch clears the routing and credential variables in front of the CLI (below).
    let claudeToken = false;
    // The resolved recipe before the token and the profile's own words (its rules, its generated
    // --settings file): what a seat handed the token records, so any reuse of the record passes
    // through this planner again, which decides the token afresh.
    let tokenlessRecipe = baseLine;
    let launchMismatchNote: string | undefined;
    const recipeAuthKind = launchAuthKind(profile.cli, baseLine);
    if (wouldLaunch && input.home !== undefined && input.team !== undefined && anthropicClaudeSeat({ cli: profile.cli, vendor })
      && routedSettingsFile(input.cliHooks?.[seat.name])
      && (input.managedClaudeSettings !== undefined ? input.managedClaudeSettings : managedClaudeSettings()) === null) {
      const auth = claudeAuthInForce({ home: input.home, root: input.root, team: input.team });
      const held = auth === 'store' ? seatStore()?.holds?.(CLAUDE_TOKEN_ENTRY) ?? null : null;
      const withToken = withClaudeToken(baseLine, { cli: profile.cli, vendor, auth, held });
      claudeToken = withToken !== baseLine;
      baseLine = withToken;
    }
    // Launcher resolution/token selection can prove a kind that the declared
    // recipe could not. Reuse the same compatibility rule before generating
    // session flags; never read credentials or answer an account dialog.
    const wantedResume = namedResumeTarget(profile.cli, baseLine);
    if (wouldLaunch && wantedResume && input.home !== undefined) {
      const context = resumeAgent(input.home, { team: resumeTeamId(input.root), seat: seat.name })?.conversation_launch;
      if (context?.id === wantedResume) {
        const why = resumeLaunchProblem(context, { cli: profile.cli, vendor, auth_kind: claudeToken ? 'subscription' : recipeAuthKind });
        if (why !== null) {
          const stripped = withoutResume(profile.cli, baseLine);
          const recipe = namedResumeTarget(profile.cli, tokenlessRecipe) === null ? tokenlessRecipe : withoutResume(profile.cli, tokenlessRecipe);
          const declared = namedResumeTarget(profile.cli, seat.launch) === null ? seat.launch : withoutResume(profile.cli, seat.launch);
          if (stripped === null || recipe === null || declared === null) {
            const problem = `cannot start fresh: ${why}; its resume selection cannot be removed safely`;
            steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${problem}`, do: { do: 'refuse', seat: seat.name, why: problem } });
            continue;
          }
          baseLine = stripped; tokenlessRecipe = recipe; seat.launch = declared;
          launchMismatchNote = `started fresh: ${why}`;
        }
      }
    }
    // A provider key the seat's own line names (`NAME={secret:<entry>}`, the profile's vendor
    // word a swap wrote) is filled with the machine's secret store's lookup here, before any
    // workspace is made: a store with no lookup for it refuses the seat rather than starting it
    // against the provider with an empty key. A line that names none is left byte for byte, and
    // the seat's record keeps the line as its file writes it.
    if (hasSecretWord(baseLine)) {
      const store = seatStore();
      const filled = fillSecretWords(baseLine, store);
      if (!filled.ok) {
        const why = `its provider key cannot be read: ${filled.why}`;
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
        continue;
      }
      baseLine = filled.line;
    }
    let denyRecordLine: string | undefined;
    if (profile.cli === 'grok' && commandDeny !== 'off') {
      const actual = grokCommandDenyLine(commandDeny, baseLine);
      const recorded = fromResolver ? actual : grokCommandDenyLine(commandDeny, pinnedRecordLine(profile.cli, seat.launch, pins.features, pins.config));
      if (!actual.ok || !recorded.ok) {
        const why = !actual.ok ? actual.why : !recorded.ok ? recorded.why : 'native deny placement failed';
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
        continue;
      }
      baseLine = actual.line;
      if (!fromResolver) denyRecordLine = recorded.line;
    }
    // A Claude seat set `desktop_control: false` carries its deny list and connector switch only in
    // the settings file this run installs, and the file rides only a line that names no
    // `--settings` of its own (src/profiles/profile.ts). The line read is the one that launches —
    // a launcher's resolved command included — so a resolved line with its own settings, or a seat
    // whose file did not land, would start with neither: that launch is refused, never run without them.
    const desktopHook = !setsSettings(profile.cli, baseLine) && (input.cliHooks === undefined || input.cliHooks[seat.name] !== undefined);
    if (wouldLaunch && !desktopControl && supportsCliHook(profile.cli) && !desktopHook) {
      const why = 'its desktop_control is false, and its launch carries no settings file of this run to deny the computer, browser and connector tools (its line names its own --settings, or the file did not land)';
      steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
      continue;
    }
    // A fresh seat of a CLI with a standing-instructions setting takes its whole rules there, so it
    // spends no model turn on them and its first turn is its first real message. The text goes to
    // a thread on the seat's managed endpoint, so a seat with no such endpoint keeps the
    // first-message path. A resume keeps the rules line too: the conversation
    // exists, and the key's effect on it was not measured. So does a launch whose first turn has
    // a task in that line.
    const endpointCarries = (!fromResolver || shippedLaunch) && managedCodexLaunch({
      cli: profile.cli,
      binary: profile.binary,
      codexDaemon,
      stateDir: input.stateDir,
      launch: seat.launch,
      command: baseLine,
      ...(seat.gitIdentity === undefined ? {} : { gitIdentity: seat.gitIdentity }),
    });
    const standingRules = endpointCarries && rulesLine !== undefined && wouldLaunch && seat.rulesFile?.firstTurn !== true
      && input.keepFirstTurn !== true && namedResumeTarget(profile.cli, baseLine) === null
      ? standingRulesText(profile, `${seat.rules}\n\n${GENERAL_BRIEF}`)
      : null;
    let launchBase = baseLine;
    if (wouldLaunch && seat.explicitResumeCwd === true) {
      const words = cliWordList('codex', baseLine) ?? [];
      const delimiter = words.indexOf('--');
      const options = delimiter === -1 ? words : words.slice(0, delimiter);
      if (options.includes('resume') && !options.some((word) => /^(?:--cd(?:=|$)|-C)/.test(word))) {
        const placed = placedOnLaunchLine(baseLine, `--cd ${shellQuote(cwd)}`, 'codex');
        if (placed === null) {
          const why = 'its launch line cannot safely pass a working directory to Codex resume';
          steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
          continue;
        }
        launchBase = placed;
      }
    }
    const launchLine = (line: string, prompt: string | undefined, warn: (text: string) => void) => launchCommandOrRefusal(profile, line, seat.rules, input.cliHooks?.[seat.name], {
      seat: seat.name,
      session,
      ...(input.home === undefined ? {} : { scratch: seatTempOf(input.home, input.root, session, seat.name).path }),
      ...(profile.cli !== 'gemini' || input.cliHooks?.[seat.name] === undefined ? {} : { nativePolicy: `${input.cliHooks[seat.name]}.inbox-policy.toml` }),
      ...seatRunner(input.home),
      ...(input.teamFile === undefined ? {} : { file: input.teamFile }),
      ...(input.briefEpochs?.[seat.name] === undefined ? {} : { epoch: input.briefEpochs[seat.name] }),
    }, seat.sessionName, {
      ...(profile.cli === 'codex' && gitIdentity !== undefined ? { codexDaemon: 'off' as const }
        : codexDaemon === undefined ? {} : { codexDaemon }),
      ...(codexThreadIsolation === undefined ? {} : { codexThreadIsolation }),
      desktopControl, cliPermissions,
    }, prompt, warn, cwd, plannedSandbox?.profile, wouldLaunch);
    // A launch line whose shape this version cannot prove keeps 0.5.10's placement of the options
    // after it; the seat says so on the launch step rather than losing the words.
    const launchPrompt = standingRules === null ? rulesLine : undefined;
    const launcher = launchLine(launchBase, launchPrompt, (text) => { launchWarnings.push(text); });
    // The same line with the rules as its first turn, for a launch whose thread cannot be started.
    const standingFallback = standingRules === null ? undefined : launchLine(launchBase, rulesLine, () => {}).command;
    const standingPrompt = standingRules !== null && seat.rulesFile?.mailWaits === true ? MAIL_FIRST_TURN : undefined;
    // A line the profile's words cannot be placed on is refused before any workspace is created
    // or closed: its options would be read as prompt text, or its rules line lost.
    if (launcher.refusal !== undefined) {
      steps.push({
        kind: 'skip',
        text: `${seat.name}: would refuse: ${launcher.refusal}`,
        do: { do: 'refuse', seat: seat.name, why: launcher.refusal },
      });
      continue;
    }
    command = launcher.command;
    if (wouldLaunch && input.effortCapApproved !== true) {
      const why = launchEffortPolicyProblem({ home: input.home, root: input.root, team: input.team,
        seat, command, resolvedLine: launchBase });
      if (why !== null) {
        steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
        continue;
      }
    }
    const submitted = !wouldLaunch || gitIdentity === undefined ? undefined
      : withGitIdentity(claudeToken ? `${claudeRouteWords().join(' ')} ${command}` : command, gitIdentity);
    if (submitted === null) {
      const why = 'its launch line cannot be bound to the entity GitHub identity';
      steps.push({ kind: 'skip', text: `${seat.name}: would refuse: ${why}`, do: { do: 'refuse', seat: seat.name, why } });
      continue;
    }
    let notice: string | undefined;
    if (seat.budget?.kind === 'unknown') notice = seat.budget.text;
    else if (seat.budget?.kind === 'refuse') notice = seat.budget.why;
    if (seat.replacedPane) {
      const gone = seat.closeLeftover
        ? `its recorded pane ${seat.replacedPane} was gone and was replaced; its recorded workspace ${seat.closeLeftover.workspace} is closed once the seat is ready, if it still holds only the old pane`
        : seat.leftWorkspace
          ? `its recorded pane ${seat.replacedPane} was gone and was replaced; its workspace ${seat.leftWorkspace} was left`
          : `its recorded pane ${seat.replacedPane} was gone and was replaced`;
      notice = notice ? `${notice}; ${gone}` : gone;
    }
    if (reuse !== undefined && seat.freshStart === undefined) {
      const same = `its recorded pane ${reuse.pane} was at its shell; launched in the same pane`;
      notice = notice ? `${notice}; ${same}` : same;
    }
    const takeNotice = (): string | undefined => {
      const text = notice;
      notice = undefined;
      return text;
    };
    if (fresh) {
      // A seat whose pane stopped holding the process team launched: what is in it now is not
      // the seat, so it is closed with no key and no text, and everything after this step
      // launches the seat from the beginning, in a workspace of its own. A wrapper seat the
      // host restored to its bare CLI is the exception: its pane is the seat's own, and the
      // exit — the profile's own way out — is typed in it, with no workspace closed or made.
      if (seat.repair) {
        const drift = !seat.repair.reload && !ownLine && seat.repair.drift && seat.model !== undefined && seat.version !== undefined
          ? { model: seat.model, version: seat.version, way: seat.repair.drift.way }
          : undefined;
        const reload = seat.repair.reload;
        const repair = seat.repair;
        if (ownLine) {
          steps.push({
            kind: 'run',
            // Nothing is typed: the proven CLI process is signalled (src/launch/stop-signal.ts).
            argv: ['kill', '-TERM', `<${seat.name} CLI pid>`],
            note: ownLine.endpoint === true
              ? 'its recorded Codex endpoint is not live; its CLI is ended in place, nothing typed, and launched again here with its own endpoint'
              : 'its pane holds the bare restored CLI, not its launch line; its CLI is ended in place, nothing typed, and launched again here',
            do: {
              do: 'relaunch',
              seat: seat.name,
              cli: repair.cli,
              pane: repair.pane,
              workspace: repair.workspace,
              launched: repair.launched,
              ...(ownLine.session === undefined ? {} : { session: ownLine.session }),
              ...(ownLine.rebound === undefined ? {} : { rebound: ownLine.rebound }),
              ...(ownLine.endpoint === true ? { endpoint: true as const } : {}),
              ...(ownLine.launcherBypass === true ? { launcherBypass: true as const } : {}),
            },
          });
        } else {
          steps.push({
            kind: 'run',
            argv: herdr(session, 'workspace', 'close', repair.workspace),
            note: repair.dialog
              ? 'closed without choosing a dialog option; launched again with the coordination flag'
              : reload
                ? 'closed without input, at an idle prompt: its declared model, effort or rules differ from the launch'
                : drift
                  ? 'closed without input: its model drifted from the file'
                  : 'closed without input: its pane no longer holds the process team launched',
            do: {
              do: 'repair',
              seat: seat.name,
              cli: repair.cli,
              pane: repair.pane,
              workspace: repair.workspace,
              launched: repair.launched,
              ...(drift ? { drift } : {}),
              ...(reload ? { reload } : {}),
              ...(repair.dialog ? { dialog: true as const } : {}),
              ...(repair.session === undefined ? {} : { session: repair.session }),
            },
          });
        }
      }
      if (!ownLine) {
        const said = takeNotice();
        steps.push({
          kind: 'run',
          argv: herdr(session, 'workspace', 'create', '--cwd', cwd, '--label', seat.label, '--no-focus'),
          ...(said ? { note: `${said}; would launch` } : {}),
          // A seat that waits in the lobby is created in it: the host confirms that folder again
          // directly before this create (`execute.ts`), with nothing in between.
          do: { do: 'create', seat: seat.name, label: seat.label, cwd, repairLine: seat.repairLine, ...(seat.lobby ? { lobby: true as const } : {}), ...(said ? { notice: said } : {}), watcher, ...(channel === undefined ? {} : { channel }), ...(profile.cli === 'codex' ? { codexFolder: true as const } : {}), ...(makeCodexFolder ? { makeCodexFolder: true as const } : {}) },
        });
      }
    }
    // A fresh start says its one sentence on the launch, which prints it and logs it once.
    // The create step does not take it, so the log is not split from the warning.
    if (seat.freshStart !== undefined) notice = seat.freshStart;
    if (launchMismatchNote !== undefined) notice = notice ? `${notice}; ${launchMismatchNote}` : launchMismatchNote;
    // A launch line whose shape this version cannot prove keeps 0.5.10's placement of the
    // options after it; the seat says so on the launch step rather than losing the words.
    if (channelFallback !== undefined || carrierOn) command = withoutChannel(command);
    for (const text of launchWarnings) notice = notice ? `${notice}; ${text}` : text;
    // The launch carries the line exactly when the CLI's own decoded words end with it: a
    // message-mode CLI reads its initial prompt as its last positional word, and a line this
    // version could not place it on names no such word.
    const launchWords = cliWordList(profile.cli, command);
    const rulesCarried = standingRules !== null || (rulesLine !== undefined && profile.rulesPrompt !== null
      && launchWords !== null && launchWords.at(-1) === rulesLine);
    // What the seat's record keeps as its launch line when this run records it. A resolved
    // launch records the line the plan built, so check and restart compare that command.
    // Every other launch keeps the base recipe, with the profile's pins placed where the
    // launch puts them, never the expanded command. A resume id this run appended rides the
    // command only: the record keeps the recipe, so a later fresh start is not blocked by it.
    const pinned = denyRecordLine ?? pinnedRecordLine(profile.cli, seat.launch, pins.features, pins.config);
    const addedResume = namedResumeTarget(profile.cli, command) !== null
      && namedResumeTarget(profile.cli, seat.launch) === null;
    // A resolved launch records the command it built; one handed the token records its resolved
    // recipe from before the token and the generated settings were added (`tokenlessRecipe`).
    // The restart's directory is chosen again on the next launch, so it never enters the recipe.
    const recordLine = addedResume || !fromResolver ? pinned : claudeToken ? tokenlessRecipe
      : launchBase === baseLine ? command : launchLine(baseLine, launchPrompt, () => {}).command;
    // A seat handed the token starts on Anthropic's own endpoint with no other provider switch or
    // Anthropic credential its pane's shell exported: those words stand in front of the whole
    // line, after the record is taken, so the record keeps the recipe it always kept.
    if (claudeToken) command = `${claudeRouteWords().join(' ')} ${command}`;
    // A managed Codex seat's endpoint, decided from the same signed policy that shaped the line:
    // the launch must be the Codex binary itself (a wrapper's own endpoint is not ours to bind),
    // and a `--remote` or `--no-daemon` the file already names is a collision, refused rather
    // than probed past. Nothing is recorded when the policy is off or unreadable. A resume line
    // attaches too: the attach sheds its permission overrides (`remoteCodexCommand`), which
    // codex-cli 0.161.0 refuses on a remote resume.
    const managedCodex = managedCodexLaunch({
      cli: profile.cli,
      binary: profile.binary,
      codexDaemon,
      stateDir: input.stateDir,
      launch: seat.launch,
      command,
      ...(seat.gitIdentity === undefined ? {} : { gitIdentity: seat.gitIdentity }),
    });
    // A Grok seat started from a declared launcher takes the same per-seat sandbox profile as a
    // seat started from its raw line: `plannedSandbox` above is computed for both paths and rides
    // the launch step, which writes the profile before the pane starts.
    if (fromResolver && !shippedLaunch && managedCodex) {
      const why = 'resolve-launch refuses a seat that needs the managed Codex endpoint';
      steps.push({
        kind: 'skip',
        text: `${seat.name}: would refuse: ${why}`,
        do: { do: 'refuse', seat: seat.name, why },
      });
      continue;
    }
    // The `waiting` guard is not this condition's alone: §5's seat is never launched again,
    // whatever its live-ness reads, so the wait above is the whole of its plan.
    if (wouldLaunch) {
      const said = takeNotice();
      const watched = watcherNote(watcher);
      const codexEndpoint = (fromResolver && !shippedLaunch) || !managedCodex || input.stateDir === undefined
        ? undefined
        : {
            dir: input.stateDir,
            ...(seat.effort === undefined ? {} : { effort: seat.effort }),
            ...(codexThreadIsolation === 'on' ? { threadIsolation: true as const, root: input.root } : {}),
          };
      // `would launch` joins a notice or a resume gap; a plain watcher note stands alone.
      const permissions = seat.permissionMode === undefined ? undefined : `permission mode ${seat.permissionMode}`;
      const launchNote = [said, channelFallback, resumeGap, said === undefined && channelFallback === undefined && resumeGap === undefined ? undefined : 'would launch', permissions, watched]
        .filter((part): part is string => part !== undefined)
        .join('; ');
      let effectiveCommand = command;
      let effectiveSubmitted = submitted;
      let confinementMeta: { root: string; cwd: string; extraWritableRoots?: string[] } | undefined;
      const briefsNotes: string[] = [];
      const briefsRes = leadBriefsDirForLaunch(input.team, input.home, input.root, seat.name, note => briefsNotes.push(note));
      const briefsProblem = briefsRes.kind === 'missing'
        ? briefsRes.note
        : briefsRes.kind === 'refused'
          ? `briefs folder refused (${briefsRes.why}); not added to write roots`
          : undefined;
      const leadBriefsNote = [...new Set([...briefsNotes, ...(briefsProblem === undefined ? [] : [briefsProblem])])].join('; ') || undefined;
      const extraWritableRoots = briefsRes.kind === 'ok' ? [briefsRes.path] : undefined;
      if (confinementOn) {
        const confined = applyConfinementToLaunch({
          cli: profile.cli,
          command: effectiveCommand,
          cwd,
          root: input.root,
          session,
          seat: seat.name,
          writeFiles: false,
          ...(extraWritableRoots === undefined ? {} : { extraWritableRoots }),
        });
        if (confined.applied) {
          effectiveCommand = confined.command;
          confinementMeta = {
            root: input.root,
            cwd,
            ...(extraWritableRoots === undefined ? {} : { extraWritableRoots }),
          };
          if (effectiveSubmitted !== undefined) {
            effectiveSubmitted = applyConfinementToLaunch({
              cli: profile.cli,
              command: effectiveSubmitted,
              cwd,
              root: input.root,
              session,
              seat: seat.name,
              writeFiles: false,
              ...(extraWritableRoots === undefined ? {} : { extraWritableRoots }),
            }).command;
          }
        }
      }
      const launchNoteWithBriefs = [launchNote === '' ? undefined : launchNote, leadBriefsNote]
        .filter((part): part is string => part !== undefined)
        .join('; ');
      const noticeWithBriefs = [said, leadBriefsNote]
        .filter((part): part is string => part !== undefined)
        .join('; ') || undefined;
      // Generic Claude Code hook scope: a Claude seat whose cwd is outside the project does not
      // load <project>/.claude/settings.local.json automatically, and Claude only loads the last
      // --settings flag. Symlink <seat-cwd>/.claude/settings.json -> <project>/.claude/settings.local.json
      // only when absent or already our own link, never touching a real file or creating a link
      // inside the protected checkout. TeamCLI never reads or copies hook contents.
      let claudeSettingsLink: { linkPath: string; targetPath: string; root: string } | undefined;
      const liteForLink = isLite({ home: input.home, root: input.root, team: input.team, env: input.env });
      if (profile.cli === 'claude-code' && liteForLink) {
        const absRoot = resolve(input.root);
        const absCwd = resolve(cwd);
        const outsideProject = absCwd !== absRoot && !absCwd.startsWith(`${absRoot}${sep}`);
        const projectLocalSettings = join(absRoot, '.claude', 'settings.local.json');
        if (outsideProject && existsSync(projectLocalSettings)) {
          const linkPath = join(absCwd, '.claude', 'settings.json');
          let canLink = false;
          try {
            const st = lstatSync(linkPath);
            if (st.isSymbolicLink() && readlinkSync(linkPath) === projectLocalSettings) canLink = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') canLink = true;
          }
          if (canLink) {
            claudeSettingsLink = { linkPath, targetPath: projectLocalSettings, root: absRoot };
          }
        }
      }
      const claudeLinkNote = claudeSettingsLink === undefined
        ? undefined
        : `symlink ${claudeSettingsLink.linkPath} -> ${claudeSettingsLink.targetPath}`;
      const fullLaunchNote = [launchNoteWithBriefs, claudeLinkNote]
        .filter((part): part is string => part !== undefined && part !== '')
        .join('; ');
      if (carrierOn) {
        const talkySeat = talkySeatAddress(seat.name, input.team?.project ?? session);
        const carrierPrefix = `TALKYAI_CARRIER=1 TALKY_SEAT=${shellQuote(talkySeat)} TALKY_TOKEN_FILE=${shellQuote(seatTokenPath(input.root, session, seat.name))} `;
        effectiveCommand = `${carrierPrefix}${effectiveCommand}`;
        if (effectiveSubmitted !== undefined) effectiveSubmitted = `${carrierPrefix}${effectiveSubmitted}`;
      }
      const seatTemp = input.home === undefined ? undefined : seatTempOf(input.home, input.root, session, seat.name);
      const operatorDirectories = input.home === undefined || input.team === undefined ? { readWrite: [], notes: [], worktreeContainers: [] }
        : operatorLaunchDirectories(input.home, input.root, input.team, seat.name);
      const directoryAccess = input.home === undefined || input.team === undefined || !['claude-code', 'codex', 'grok'].includes(profile.cli) ? undefined : {
        ...vaultLaunchDirectories(input.home, input.root, input.team), home: input.home,
        settingsBinding: { root: input.root, session, seat: seat.name },
        readWrite: [...(seatTemp === undefined ? [] : [seatTemp.path]), ...operatorDirectories.readWrite],
        notes: operatorDirectories.notes,
        ...(operatorDirectories.worktreeContainers.length === 0 ? {} : { worktreeContainers: operatorDirectories.worktreeContainers }),
        ...(profile.cli !== 'codex' || input.stateDir === undefined ? {} : { seatStateDir: input.stateDir }),
        ...(input.cliHooks?.[seat.name] !== undefined
          ? { settingsPath: input.cliHooks[seat.name] }
          : input.cliHookRefusals?.[seat.name] === undefined
            ? {}
            : { settingsRefusal: input.cliHookRefusals[seat.name] }),
      };
      const localLine = seatTemp === undefined ? effectiveCommand : withSeatTemp(effectiveCommand, seatTemp.path);
      const previewLine = seatTemp === undefined ? effectiveSubmitted ?? effectiveCommand
        : gitIdentity === undefined ? localLine : withGitIdentity(localLine, gitIdentity) ?? localLine;
      const grokDenyByDefault = profile.cli === 'grok' && grokLaunchUsesDontAsk(effectiveCommand);
      const grokPushGuard = profile.cli === 'grok' && shippedLaunch && !grokDenyByDefault && grokLaunchUsesBypass(effectiveCommand)
        && input.home !== undefined && input.team !== undefined
        ? { project: input.team.project, root: input.root, home: input.home }
        : undefined;
      steps.push({
        kind: 'run',
        argv: herdr(session, 'pane', 'run', pane, previewLine),
        note: [fullLaunchNote, ...operatorDirectories.notes].filter(Boolean).join('; '),
        do: { do: 'launch', seat: seat.name, label: seat.label, command: effectiveCommand, ...(profile.cli === 'vibe' && input.stateDir !== undefined && input.cliHooks?.[seat.name] !== undefined ? { projectBlockHooks: { dir: input.stateDir, settings: input.cliHooks[seat.name]! } } : {}), pane: reuse?.pane ?? seat.pane, ...(reuse === undefined ? {} : { reuse: reuse.launched, workspace: reuse.workspace }), ...(reuse === undefined && seat.workspace !== undefined ? { workspace: seat.workspace } : {}), cli: profile.cli, cwd, ...(input.teamFile === undefined ? {} : { teamFile: input.teamFile }), ...(noticeWithBriefs ? { notice: noticeWithBriefs } : {}), ...(channelFallback === undefined ? {} : { channelNotice: channelFallback }), watcher, rulesCarried, ...(seatTemp === undefined ? {} : { seatTemp }), ...(directoryAccess === undefined ? {} : { directoryAccess }), ...(gitIdentity === undefined ? {} : { gitIdentity }), ...(standingRules === null ? {} : { standingRules, standingRoot: input.root }), ...(standingPrompt === undefined ? {} : { standingPrompt }), ...(standingFallback === undefined ? {} : { standingFallback }), recordLine, conversationProvider: vendor, authKind: claudeToken ? 'subscription' : recipeAuthKind, ...(fromResolver && shippedLaunch ? { containmentProfile: true as const } : {}), ...(channel === undefined ? {} : { channel }), ...(fromResolver ? { resolved: true as const } : {}), ...(codexEndpoint === undefined ? {} : { codexEndpoint }), ...((fromResolver && !shippedLaunch) || plannedSandbox === undefined ? {} : { grokSandbox: plannedSandbox }), ...(grokDenyByDefault ? { grokDenyByDefault: true as const } : {}), ...(grokPushGuard === undefined ? {} : { grokPushGuard }), ...(ownStartFolder === undefined ? {} : { ownStartFolder }), ...(profile.cli === 'cursor' && commandDeny !== 'off' ? { cursorCommandDeny: commandDeny } : {}), ...(confinementMeta === undefined ? {} : { confinement: confinementMeta }), ...(claudeSettingsLink === undefined ? {} : { claudeSettingsLink }), ...(desktopControl ? {} : { desktopControl: false as const }) },
      });
    }
    const rules = profile.rulesMode;
    // A waiting seat is asked even when its stage says named: the prompt is the only way its
    // owner can finish or skip it, and nothing here launches it again.
    if (seat.stage !== 'named' || waiting) {
      const said = takeNotice();
      steps.push({
        kind: 'wait',
        text: waiting
          ? `${seat.name}: waiting for owner (${waiting.classification}); its recorded pane is read fresh and the caller is asked (${profile.idleTimeout} s at most)`
          : `until ${seat.name} shows its idle prompt (${profile.idleTimeout} s at most); ` +
            'anything else is reported, its workspace closed without input, and the seat left out',
        ...(said ? { note: said } : {}),
        do: {
          do: 'idle',
          seat: seat.name,
          label: seat.label,
          cli: seat.cli,
          watcher,
          seconds: profile.idleTimeout,
          command,
          pane: reuse?.pane ?? seat.pane,
          workspace: reuse?.workspace ?? seat.workspace,
          repairLine: seat.repairLine,
          ...(standingRules !== null && seat.rulesFile?.mailWaits === true && profile.mcpInbox != null ? { readyWhileWorking: input.root } : {}),
          ...(seat.model !== undefined && seat.version !== undefined
            ? { model: seat.model, version: seat.version, ...(seat.effort ? { effort: seat.effort } : {}) }
            : {}),
          ...(said ? { notice: said } : {}),
          ...(waiting ? { waiting: { record: waiting, ...(seat.waitingLaunched ? { launched: seat.waitingLaunched } : {}) } } : {}),
          ...(seat.resumeGap ? { resumeGap: seat.resumeGap } : {}),
        },
      });
    }
    if (seat.stage !== 'named' || waiting) {
      steps.push({
        kind: 'run',
        argv: herdr(session, 'agent', 'rename', pane, seat.name),
        // Line 2 is printed with the rename. The live run reports it after the name lands,
        // so the idle wait and anything it asks the owner stay as they were.
        ...(seat.displayAgent
          ? { also: herdr(session, 'pane', 'report-metadata', pane, '--source', DISPLAY_AGENT_SOURCE, '--display-agent', seat.displayAgent) }
          : {}),
        do: {
          do: 'rename',
          seat: seat.name,
          label: seat.label,
          cli: seat.cli,
          seconds: profile.idleTimeout,
          rules,
          pane: reuse?.pane ?? seat.pane,
          ...(seat.displayAgent ? { displayAgent: seat.displayAgent } : {}),
        },
      });
    }
    if (profile.rulesMode === 'message') {
      if (seat.rulesRefusal || !seat.rulesFile) {
        const why = seat.rulesRefusal ?? "its rules file's path can't be typed safely";
        steps.push({
          kind: 'skip',
          text: `${seat.name}: would refuse: ${why}`,
          do: { do: 'refuse', seat: seat.name, why },
        });
        continue;
      }
      const said = takeNotice();
      const file = seat.rulesFile;
      // Where no launch prompt exists, restart builds the same line the launch did: the note
      // says no launch carries them rather than advising a restart that cannot.
      const carryNote = profile.rulesPrompt === null
        ? 'the rules go to a per-seat file in the project state folder; its CLI takes no initial prompt at launch, so no launch carries them, and a seat is never typed into: it is left out'
        : 'the rules go to a per-seat file in the project state folder and ride the launch line; a seat this run does not launch is never typed into: it is left out until team restart carries them';
      steps.push({
        kind: 'run',
        argv: ['team', 'rules', '--with-launch', file.line],
        note: said ? `${said}; ${carryNote}` : carryNote,
        do: {
          do: 'deliver',
          seat: seat.name,
          label: seat.label,
          cli: seat.cli,
          rules: seat.rules,
          path: file.path,
          line: file.line,
          seconds: profile.idleTimeout,
          launchCanCarryRules: profile.rulesPrompt !== null,
          ...(standingRules !== null && profile.mcpInbox != null ? { awaitInbox: input.root } : {}),
          pane: reuse?.pane ?? seat.pane,
          ...(said ? { notice: said } : {}),
        },
      });
    } else if (seat.stage === 'named' && !waiting) {
      const said = takeNotice();
      steps.push({
        kind: 'skip',
        text: `${seat.name}: named, and its rules went with the launch; marked ready`,
        ...(said ? { note: said } : {}),
        do: { do: 'ready', seat: seat.name, rules: 'option', ...(said ? { notice: said } : {}) },
      });
    }
    // The old workspace closes last, after every step that makes the seat ready on its
    // replacement: a seat this run does not launch never reaches it. The close re-reads the
    // workspace and its old pane immediately before it, and says why when it leaves them.
    if (seat.closeLeftover !== undefined && wouldLaunch) {
      steps.push({
        kind: 'run',
        argv: herdr(session, 'workspace', 'close', seat.closeLeftover.workspace),
        note: 'closed once the seat is ready on its replacement, if it still holds only the old pane, with no CLI in it',
        do: { do: 'close-leftover', seat: seat.name, pane: seat.closeLeftover.pane, workspace: seat.closeLeftover.workspace, cli: seat.cli },
      });
    }
  }

  // Orphans precede a seat's launch steps, but every plan-time admission must be known
  // before offering that close, including in the dry run. A refused seat keeps its old folders.
  const refusedSeats = new Set(steps.flatMap(step => {
    const op = step.do;
    return op?.do === 'refuse' || op?.do === 'record' && op.record.kind === 'left out' ? [op.seat] : [];
  }));
  for (let index = steps.length - 1; index >= 0; index--) {
    const op = steps[index]?.do;
    if (op?.do === 'close-orphan' && refusedSeats.has(op.seat)) steps.splice(index, 1);
  }

  // The workspaces seats vacated close last, after every step that makes a replacement ready —
  // and after a stopped seat's own (there is no replacement to wait for). Each close re-reads
  // the host immediately before it; this plan only says which workspace to read.
  // A human's pane and a granted seat's are not this run's to close, whatever a plan built by
  // hand attached to them: neither reaches the swept collection.
  const swept = [
    ...input.seats.flatMap((seat) => (seat.sweep === undefined || seat.human || seat.grantKeep !== undefined || seat.restoreKeep !== undefined
      ? []
      : [{ seat: seat.name, cli: seat.cli, ...seat.sweep }])),
    ...(input.vacated ?? []),
  ];
  for (const held of swept) {
    steps.push({
      kind: 'run',
      argv: herdr(session, 'workspace', 'close', held.workspace),
      note: 'closed only if a fresh reading shows every pane bare at its own shell, with no other seat there',
      do: {
        do: 'sweep',
        seat: held.seat,
        workspace: held.workspace,
        ...(held.pane === undefined ? {} : { pane: held.pane }),
        ...(held.cli === undefined ? {} : { cli: held.cli }),
        ...('replaced' in held && held.replaced === true ? { replaced: true as const } : {}),
        ...('orphan' in held && held.orphan === true ? { orphan: true as const } : {}),
      },
    });
  }

  const busLabel = input.busLabel;
  const busStarting = input.startBus === true && input.busAlive !== true && busLabel !== undefined;
  if (busStarting && busLabel !== undefined) {
    const busLine = input.busLine ?? 'team bus';
    if (input.busHold !== undefined) {
      // A Bus workspace with the team's label exists and its pane cannot be chosen from an
      // unreadable host: a second workspace now could sit beside a Bus already running in it.
      steps.push({ kind: 'skip', text: input.busHold });
    } else if (input.busReuse !== undefined) {
      steps.push({
        kind: 'run',
        argv: herdr(session, 'pane', 'run', input.busReuse.pane, busLine),
        note: 'seats follow it for message.arrived; without it they poll',
        do: { do: 'bus', label: busLabel, command: busLine, pane: input.busReuse.pane, workspace: input.busReuse.workspace },
      });
    } else {
      steps.push({
        kind: 'run',
        argv: herdr(session, 'workspace', 'create', '--cwd', input.root, '--label', busLabel, '--no-focus'),
        do: { do: 'create', label: busLabel, cwd: input.root, bus: true },
      });
      steps.push({
        kind: 'run',
        argv: herdr(session, 'pane', 'run', paneOf(busLabel), busLine),
        note: 'seats follow it for message.arrived; without it they poll',
        do: { do: 'bus', label: busLabel, command: busLine },
      });
    }
  }
  // A stray Bus workspace closes only once the Bus this team runs is up: after the step that
  // starts it, or at once when it already answers. With no Bus planned at all (autostart off,
  // or a hold), strays stay exactly where they are.
  if (input.busStrays !== undefined && (busStarting || (input.startBus === true && input.busAlive === true))) {
    if (!(busStarting && input.busHold !== undefined)) {
      for (const stray of input.busStrays) {
        steps.push({
          kind: 'run',
          argv: herdr(session, 'workspace', 'close', stray.workspace),
          note: 'a second Bus workspace; closed only after the Bus is up and only from a fresh reading',
          do: {
            do: 'sweep',
            workspace: stray.workspace,
            ...(stray.pane === undefined ? {} : { pane: stray.pane }),
            ...(busStarting ? { after: 'bus' as const } : {}),
          },
        });
      }
    }
  }
  if (input.restoreDaemon !== undefined) {
    if (!input.restoreDaemon.watch) {
      steps.push({ kind: 'skip', text: "watch: the daemon does not host this session's watch" });
    }
    if (!input.restoreDaemon.bus) {
      steps.push({ kind: 'skip', text: "bus: the daemon does not host this session's bus root" });
    }
    return steps;
  }
  if (input.watchAlive || input.startWatch === false) return steps;
  if (input.watchUnknown) {
    steps.push({
      kind: 'skip',
      text: 'watch: the daemon health cannot be read; no pane watch is started this run',
    });
    return steps;
  }
  if (input.watchHold !== undefined) {
    steps.push({
      kind: 'skip',
      text: input.watchHold,
      do: { do: 'hold', text: input.watchHold },
    });
    return steps;
  }
  if (input.watchPid !== undefined) {
    steps.push({
      kind: 'run',
      argv: ['kill', String(input.watchPid)],
      note: 'the stale watch, before its replacement',
      do: { do: 'kill', pid: input.watchPid },
    });
    steps.push({
      kind: 'wait',
      text: `until pid ${input.watchPid} is confirmed gone (${WATCH_STOP_SECONDS} s at most); no replacement is started while it runs`,
      do: { do: 'watch-gone', pid: input.watchPid, seconds: WATCH_STOP_SECONDS },
    });
  }
  const watchArguments = session === 'default' ? '' : ` --session ${shellQuote(session)}`;
  const watchLine = input.watchLine ?? `team watch${watchArguments}`;
  steps.push({
    kind: 'run',
    argv: herdr(session, 'workspace', 'create', '--cwd', input.root, '--label', input.watchLabel, '--no-focus'),
    do: { do: 'create', label: input.watchLabel, cwd: input.root },
  });
  steps.push({
    kind: 'run',
    argv: herdr(session, 'pane', 'run', paneOf(input.watchLabel), watchLine),
    note: 'a desktop notification follows when the watch exits',
    do: { do: 'watch', label: input.watchLabel, command: watchLine, ...(input.watchFile ? { file: input.watchFile } : {}) },
  });
  return steps;
}

export interface DownSeat {
  name: string;
  cli: string;
  pane: string;
  workspace: string;
  /** What the watch's reading says of the seat: a free seat or proven non-working dialog stops.
   *  `exited` comes from the process reading alone — the pane's own shell is back in front and
   *  no CLI process is in its foreground list — never from an unrecognised screen. */
  state: 'free' | 'working' | 'blocked' | 'unknown' | 'unsent' | 'exited';
  /** Why a reading is unknown, without mislabelling a host-word failure as a bad screen. */
  stateReason?: string;
  /** The pane is a human's: the file marks it `human: true`. No exit line or key is typed into
   *  it, and the seat is left running; the plan says why. */
  human?: true;
  /** The seat's box holds exactly the profile's exit text — left by an earlier run that never
   *  confirmed it — and the profile carries the key that empties the box. */
  exitInBox?: boolean;
  /** The pane shows the profile's not-started screen: nothing ran there. */
  notStarted?: true;
  /** The pane already shows this CLI's framed exit question. This run did not ask it. */
  atExitQuestion?: boolean;
  /** Fully read non-working CLI dialog; re-proven by the signal guard, never answered. */
  blockingDialog?: true;
  /** Herdr has not named this pane. The state records it for this seat: close it, type nothing,
   *  unless `keep` names the seat. */
  unnamed?: boolean;
  /** Herdr's name for this pane, when it is not the seat's name. The state records the pane
   *  and the workspace for this seat: close it, type nothing, unless `keep` names the seat.
   *  The name is not the match. */
  title?: string;
  /** The caller's `--abandon` takes a pane herdr names as this seat but whose process cannot be
   *  tied to the launch: close its workspace, type nothing — no key, no exit text, no draft. */
  unproven?: true;
  /** The pane reading the caller proved is this seat's though its pids are not the record's (a
   *  restart's conversation proof of a seat the terminal host restored): the stop signals the CLI
   *  on that reading. */
  proven?: PaneProcesses;
  /** `--abandon` only: the profile's safe keys that answer the prompt this pane shows, or the
   *  clearing key for a box holding unsent text. */
  answerKeys?: readonly string[];
  /** `--abandon` only: the unsent text read off the box, and the file it is saved to first. */
  unsentText?: string;
  saveTo?: string;
}

export interface DownInput {
  session: string;
  /** The running seats the file names, plus a pane whose pane and workspace the state records
   *  for a seat, named or not. A name the file does not carry is not closed on that name. */
  seats: readonly DownSeat[];
  /** Agents in the session that the file and the state don't name. */
  extra: number;
  /** The watch's pid, when its state records one that is alive. */
  watchPid: number | null;
  /** The bus's workspace, when `team up` recorded one for this session. */
  busWorkspace?: string | null;
  /** The caller's own seat, and the orchestrator's and operator's, when a seat calls. */
  keep: readonly string[];
  /** The owner is closing workspaces that are not free, without typing into them. */
  abandon?: boolean;
  /** A seat this run asks, whose exit cannot be typed or confirmed, is closed the same way. */
  closeUnasked?: boolean;
  /** The clause a failed ask names when the seat is left running. */
  unasked?: string;
}

const LEFT: Record<Exclude<DownSeat['state'], 'free'>, string> = {
  working: 'is working (`--wait` waits for it)',
  blocked: 'is blocked at a prompt, which `team` never answers',
  unknown: 'shows a screen the profile does not recognise',
  unsent: 'holds unsent text in its input box',
  // Unreachable: `downPlan` closes an exited seat before any line that reads this map. It is
  // here because the type names a clause for every state.
  exited: 'its CLI had exited',
};

/** The `--abandon` answer step: save the unsent text, then press the profile's safe keys. */
function answerStep(session: string, seat: DownSeat): Step {
  const keys = seat.answerKeys ?? [];
  return {
    kind: 'run',
    argv: herdr(session, 'pane', 'send-keys', seat.pane, ...keys),
    note: seat.saveTo !== undefined ? `abandoned: its unsent text is saved to ${seat.saveTo}, then cleared (${keys.join(' ')})` : `abandoned: its prompt is answered with ${keys.join(' then ')}`,
    do: { do: 'answer', seat: seat.name, pane: seat.pane, cli: seat.cli, keys, ...(seat.saveTo !== undefined && seat.unsentText !== undefined ? { saveTo: seat.saveTo, text: seat.unsentText } : {}) },
  };
}

/** Every step of `team down`, in order. Nothing here runs anything. */
export function downPlan(input: DownInput): Step[] {
  const { session } = input;
  const steps: Step[] = [];
  let left = input.extra;

  for (const seat of input.seats) {
    // Before every close: a kept seat stays, whatever herdr calls its pane.
    if (input.keep.includes(seat.name)) {
      steps.push({
        kind: 'skip',
        text: `${seat.name}: left running; only the owner stops the orchestrator's or the operator's seat`,
      });
      left++;
      continue;
    }
    // A pane that is a human's is never typed into: no exit line, no key, and no close of the
    // workspace it is in. The seat is left running and said so.
    if (seat.human) {
      steps.push({
        kind: 'skip',
        text: `${seat.name}: the pane is a human's; nothing is typed into it; left running`,
      });
      left++;
      continue;
    }
    // Every close below proves the pane again, whatever the caller inferred: only the explicit
    // `--abandon` of an admitted caller (`closeUnasked`) does not ask.
    const vacated = input.closeUnasked ? {} : {
      vacated: {
        pane: seat.pane,
        ...(input.unasked ? { unasked: input.unasked } : {}),
        ...(seat.notStarted ? { notStarted: true as const } : {}),
      },
    };
    // A pane herdr names as this seat, whose process is not the launched one, and which the
    // caller's `--abandon` takes: its conversation is not this run's to answer, so nothing is
    // typed into it. The workspace close ends whatever is in front.
    if (seat.unproven) {
      steps.push({
        kind: 'run',
        argv: herdr(session, 'workspace', 'close', seat.workspace),
        note: 'abandoned: its process is not the launched one; closed without typing',
        do: {
          do: 'close',
          seat: seat.name,
          workspace: seat.workspace,
          said: 'its process is not the launched one; its workspace was closed without typing',
          ...vacated,
        },
      });
      continue;
    }
    if (seat.unnamed || seat.title) {
      const said = seat.title
        ? `titled ${seat.title}, not its seat name; the state records its pane and workspace, so its workspace was closed`
        : 'created for this seat and never named; its workspace was closed';
      // A CLI may run there: it is stopped as any seat's, by its record and the same guard, and the
      // workspace closes only once it is proven left.
      const profile = profileFor(seat.cli);
      if (profile && !input.closeUnasked) {
        steps.push({
          kind: 'run',
          argv: ['kill', '-TERM', `<${seat.name} CLI pid>`],
          note: `nothing is typed: its verified CLI process gets SIGTERM, then at most one SIGKILL after ${profile.exitTimeout} s`,
          do: { do: 'end', seat: seat.name, pane: seat.pane, cli: profile.cli, seconds: profile.exitTimeout, ...(input.unasked ? { unasked: input.unasked } : {}) },
        });
        steps.push({
          kind: 'wait',
          text: `until ${seat.name}'s pane is back at its shell (${profile.exitTimeout} s at most); on a time-out it is left as it is`,
          do: { do: 'gone', seat: seat.name, pane: seat.pane, cli: profile.cli, seconds: profile.exitTimeout, ...(input.unasked ? { unasked: input.unasked } : {}) },
        });
      }
      steps.push({
        kind: 'run',
        argv: herdr(session, 'workspace', 'close', seat.workspace),
        note: seat.title
          ? `titled ${seat.title}; recorded for this seat; closed without typing`
          : 'created for this seat and never named; closed without typing',
        do: {
          do: 'close',
          seat: seat.name,
          workspace: seat.workspace,
          said,
          ...vacated,
        },
      });
      continue;
    }
    const profile = profileFor(seat.cli);
    if (!profile) {
      if (input.abandon) {
        steps.push({
          kind: 'run',
          argv: herdr(session, 'workspace', 'close', seat.workspace),
          note: 'abandoned: nothing was typed',
          do: { do: 'close', seat: seat.name, workspace: seat.workspace, ...vacated },
        });
        continue;
      }
      if (seat.cli === 'unknown') {
        steps.push({
          kind: 'skip',
          text:
            `${seat.name}: the state doesn't say which CLI it runs, so it can't be asked to exit; ` +
            'left running (`team down --abandon` closes it without typing)',
        });
        left++;
        continue;
      }
      steps.push({
        kind: 'skip',
        text: `${seat.name}: no launch profile for \`${seat.cli}\` in this version; left running`,
      });
      left++;
      continue;
    }
    if (seat.state !== 'free') {
      // The CLI process is gone and the pane's own shell is back in front: there is nothing in
      // this pane to ask and nothing a key could reach. It is closed in this same ordinary run —
      // no `--abandon`, which a delegate cannot pass — and the seat's line names what was seen.
      // Not counted among `left`: the seat is no longer in the session, so the session stop
      // below follows in this same run.
      if (seat.state === 'exited') {
        if (input.abandon && seat.answerKeys && seat.answerKeys.length > 0) steps.push(answerStep(session, seat));
        steps.push({
          kind: 'run',
          argv: herdr(session, 'workspace', 'close', seat.workspace),
          note: 'its CLI had exited; closed without typing',
          do: { do: 'close', seat: seat.name, workspace: seat.workspace, said: 'its CLI had exited; its workspace was closed', ...vacated },
        });
        continue;
      }
      if (input.abandon && seat.answerKeys && seat.answerKeys.length > 0 && (seat.state === 'unsent' || seat.state === 'blocked' || seat.state === 'unknown')) {
        // The prompt is answered (or the box saved and cleared) by TeamCLI itself, and the seat
        // is then asked to exit as a free one is; the owner's `--abandon` closes it if that fails.
        steps.push(answerStep(session, seat));
      } else if (input.abandon) {
        steps.push({
          kind: 'run',
          argv: herdr(session, 'workspace', 'close', seat.workspace),
          note: 'abandoned: nothing was typed',
          do: { do: 'close', seat: seat.name, workspace: seat.workspace, ...vacated },
        });
        continue;
      } else if (!(seat.state === 'unsent' && seat.exitInBox) && !(seat.state === 'blocked' && seat.blockingDialog)) {
        // A box holding exactly this CLI's exit text is TeamCLI's own leftover, never a
        // person's draft: the stop below ends the process with nothing typed, so it goes on.
        // A framed exit question already on screen is named for what it is: this run never
        // asked it. Every other not-free seat keeps its own line: a draft or a dialog is left.
        steps.push({
          kind: 'skip',
          text: seat.atExitQuestion
            ? `${seat.name}: sits at its own exit question; left running (team down --abandon closes it)`
            : `${seat.name}: ${seat.state === 'unknown' ? seat.stateReason ?? LEFT.unknown : LEFT[seat.state]}; left running`,
        });
        left++;
        continue;
      }
      // (An answered seat, above, goes on to the stop below.)
    }
    // The stop types nothing: the CLI process team launched is verified and signalled
    // (src/launch/stop-signal.ts). The printed command names the signal; the pid is read and
    // proven by the live step, never at plan time.
    const asked = {
      ...(input.closeUnasked ? { closeUnasked: true, workspace: seat.workspace } : {}),
      ...(input.unasked ? { unasked: input.unasked } : {}),
    };
    steps.push({
      kind: 'run',
      argv: ['kill', '-TERM', `<${seat.name} CLI pid>`],
      note: `nothing is typed: its verified CLI process gets SIGTERM, then at most one SIGKILL after ${profile.exitTimeout} s`,
      do: { do: 'end', seat: seat.name, pane: seat.pane, cli: profile.cli, seconds: profile.exitTimeout, ...(seat.proven === undefined ? {} : { proven: seat.proven }), ...asked },
    });
    steps.push({
      kind: 'wait',
      text: `until ${seat.name}'s pane is back at its shell (${profile.exitTimeout} s at most); on a time-out it is left as it is`,
      do: { do: 'gone', seat: seat.name, pane: seat.pane, cli: profile.cli, seconds: profile.exitTimeout, ...asked },
    });
    steps.push({
      kind: 'run',
      argv: herdr(session, 'workspace', 'close', seat.workspace),
      do: {
        do: 'close',
        seat: seat.name,
        workspace: seat.workspace,
        ...vacated,
      },
    });
  }

  if (input.watchPid !== null) {
    steps.push({
      kind: 'run',
      argv: ['kill', String(input.watchPid)],
      note: 'the watch',
      do: { do: 'kill', pid: input.watchPid },
    });
  }

  if (input.busWorkspace) {
    steps.push({
      kind: 'run',
      argv: herdr(session, 'workspace', 'close', input.busWorkspace),
      note: 'the event bus',
      do: { do: 'close-bus', workspace: input.busWorkspace },
    });
  }

  if (session === 'default') {
    steps.push({ kind: 'skip', text: "session default: herdr's default session is never stopped" });
  } else if (left > 0) {
    steps.push({
      kind: 'skip',
      text: `session ${session}: not stopped, ${left} agent${left === 1 ? '' : 's'} left in it`,
    });
  } else {
    steps.push({
      kind: 'run',
      argv: ['herdr', 'session', 'stop', session],
      note: 'stopped, then cleared: the session this run stopped, so a later `up` starts from the beginning',
      do: { do: 'stop', session },
    });
  }
  return steps;
}

/** The plan as `--dry-run` prints it. */
export function formatPlan(steps: readonly Step[]): string {
  const lines = steps.map((step) => {
    if (step.kind === 'run') {
      const show = (argv: readonly string[]) => argv
        .map((word) => (/^<pane of .+>$|^[A-Z_]+=\$[A-Z_]+$/.test(word) ? word : shellQuote(word)))
        .join(' ');
      const note = step.note ? `\n    (${step.note})` : '';
      const extra = step.also ? `\n+ ${show(step.also)}` : '';
      return `+ ${show(step.argv)}${note}${extra}`;
    }
    if (step.kind === 'wait') return `  wait ${step.text}${step.note ? `\n    (${step.note})` : ''}`;
    return `  skip ${step.text}${step.note ? `\n    (${step.note})` : ''}`;
  });
  return `${lines.join('\n')}\ndry run: nothing was run\n`;
}
