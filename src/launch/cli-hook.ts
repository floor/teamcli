// The seat's own state signal, written by its CLI: a per-launch settings file installs two
// command hooks — turn start and turn end — that keep one small file per seat under the
// project state folder (`.agents/seat-state/<session>/<seat>/state.json`). The reader is
// `src/labels/state.ts` through `src/commands/seats.ts`, as the `cli-hook` source. Both files
// are keyed by session as well as seat: two sessions may each hold a seat of the same name, and
// neither session's file may answer for the other's seat.
//
// The turn-start hook is also the seat's watcher for the drop leg: it runs this install's
// `team drops --read --seat <seat> --session <session>` before the turn begins and prints what
// that command prints as the turn's context. The read verifies each signed record with the
// message key, writes the signed `<id>.read.json` status receipt through the one receipt module
// (`src/send/record.ts`) before any body is shown, and prints the bodies; the hook only escapes
// them into the `additionalContext` object the CLI reads, so no receipt is ever written by the
// shell. The seat and session are the launch's, written into this settings file at install time —
// the same rule as `team mcp serve`.
// A CLI whose launch installs this hook takes the drop leg; one whose launch installs neither
// this hook nor an MCP inbox is a CLI that watches nothing (`cliWatcher`).
//
// Only a CLI whose own per-launch settings file reaches command hooks is served here
// (`supportsCliHook`). Nothing under the owner's CLI home is read or written: the settings file
// is one this run names on the seat's launch line, and the hooks take nothing from the CLI's
// stdin — no session id, no transcript path, no environment.
import { guardHookProblem, guardProblemWords } from './guard-check.ts';
import { claudeOwnPermissions, GEMINI_OWN_INBOX_POLICY, mergeClaudeSeatSettings, readSeatSettings } from './seat-permissions.ts';
import { seatTempOf } from './seat-temp.ts';
import { addedManagedPermissions, holdManagedPermissionRecord, managedPermissionBinding, permissionFileIdentity, permissionTextHash, readManagedPermissions, withoutManagedPermissions, writeManagedPermissions } from './managed-permissions.ts';
import type { ManagedPermissions, PermissionBinding } from './managed-permissions.ts';
import { acquireLockAt } from './seat-lock.ts';
import { claudeDirectorySettings, type LaunchDirectories } from './allowed-dirs.ts';
import { logLine } from '../log.ts';
import { blockHookSettings } from './block-hooks.ts';
import { ANTHROPIC_ENDPOINT, PROVIDER_SWITCHES, claudeRouteEnv, routedSettingsText } from '../settings/claude-auth.ts';
import { claudeProviderEnv, shippedClaudeSettings } from '../launchers/shipped.ts';
import { CLAUDE_TEAM_ALLOW } from './confinement.ts';
import { isLite } from '../lite.ts';
import { launchAccountFor } from '../launchers/accounts.ts';
import { claudeDesktopDeny, claudeDesktopSettings } from './desktop-control.ts';
import { closeSync, constants, lstatSync, readFileSync, readSync, realpathSync, type Stats } from 'node:fs';
import { fchmodSync, lutimesSync, openSync, renameSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { OWN_FOLDER_MODE, makeOneFolder, makeOwnFolder, octalMode, systemFolderOps, type FolderOps } from '../own-folder.ts';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEAT_NAME } from '../file/sections/seats.ts';
import { inboundPolicyOf, wrapperInboundOf, type CrossSessionInbound } from './declaration.ts';
import { namesRuntimeCopy, stableHookPath } from '../daemon/runtime-entry.ts';
export { namesRuntimeCopy } from '../daemon/runtime-entry.ts';
import { installSeatProgram, seatRunner } from './seat-program.ts';
import type { CliHookReading } from '../labels/state.ts';
import { cliWordList, profileFor, shellQuote, supportsCliHook, withoutSettingsPaths } from '../profiles/profile.ts';
import { STATE_FILE, emptySession, readState, updateState } from '../state.ts';
import { isPresenceBinding, mintPresenceBinding } from '../daemon/presence/contract.ts';
import { currentBriefClaim } from './general-brief.ts';
import {
  commandGuardAvailable, commandGuardEntry, commandGuardHookCommand, type CommandGuardContext,
} from './command-guard.ts';

/** `O_NOFOLLOW` is POSIX: a platform without it gets 0, and the `lstat` checks above every open
 *  still refuse a link. */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** What a launch needs to decide on a hook: the seat's name, its CLI, and the line it runs. A
 *  human's pane is never launched into, and it carries no guard even if a caller names it. */
export type CliHookSeat = {
  name: string;
  cli: string;
  launch: string;
  human?: boolean;
  /** True when this install runs for a fresh launch of the seat. Only a fresh launch mints a
   *  new presence binding; a running seat keeps the one its process was started with, and a
   *  seat with no recorded binding gets no presence entry rather than a binding its running
   *  process never loaded. */
  fresh?: boolean;
  /** The seat's inbound word. Generated Claude settings default to accept; explicit hold
   *  and refuse override that default and any accepting launch script. */
  inbound?: CrossSessionInbound;
  /** The seat's shipped launcher and role, when it has them: a read-only seat on the claude-code
   *  launcher gets its sandbox and denials in this same settings file, since the CLI reads one. */
  launcher?: string;
  vendor?: string;
  account?: string;
  model?: string;
  /** A running seat keeps the non-secret provider route it launched with during hook refresh. */
  providerEnv?: Record<string, string>;
  role?: string;
  /** The seat's own `access`, over its role's default (shipped launchers). */
  access?: 'read' | 'write';
  permissionMode?: 'default' | 'bypass';
  /** The seat's resolved `desktop_control`. Only false writes the deny rules for the computer-use,
   *  browser-control and claude.ai connector MCP tools into the seat's settings file. */
  desktopControl?: boolean;
  /** True for a Claude Code seat the launch hands the store's subscription token: its file holds
   *  the direct route to Anthropic (`claudeRouteEnv`), so no lower settings file and no exported
   *  variable can send the CLI, and the token, to another endpoint. */
  claudeRoute?: boolean;
  /** Validated declared briefs folder for the team's lead seat only. When the Claude Code lead
   *  runs in `default` or `dontAsk` permission mode, its settings add this folder to
   *  `permissions.additionalDirectories` and allow `Read`, `Edit` and `Write` scoped to it. */
  briefsDir?: string;
  /** Exact declared location rejected by the current briefs resolver; legacy grants only. */
  refusedBriefsDir?: string;
};

/** Whether a seat's name can become a file name: the team file's own rule (one path segment,
 *  no `/`, no leading `.` or `..`), and a `.json` name within the filesystem's limit. */
function seatFileName(seat: string): boolean {
  return SEAT_NAME.test(seat) && Buffer.byteLength(`${seat}.json`) <= 255;
}

/** A session name as one folder name: ASCII letters, digits, `_` and `-` kept as they are, every
 *  other byte of its UTF-8 form written `%XX`. The encoding is injective — `%` itself is always
 *  escaped — so two session names never share a folder, no name can read as `.` or `..`, and the
 *  folder is always one path segment, whatever the name holds (a session name is any string but
 *  `default`: `src/file/sections/session.ts`). Null when the encoded name cannot be a folder,
 *  the filesystem's 255-byte limit; the hook is then simply not installed for that session. */
/** Bounded cache for the pure deterministic `sessionFolderName` encoding (256 entries,
 *  matching small per-host cache caps). Avoids repeated UTF-8 byte scans on every outbox/hook lookup. */
const SESSION_FOLDER_CACHE_MAX = 256;
const sessionFolderCache = new Map<string, string | null>();

function sessionFolderName(session: string): string | null {
  if (session.length === 0) return null;
  const cached = sessionFolderCache.get(session);
  if (cached !== undefined) return cached;
  let encoded = '';
  for (const byte of Buffer.from(session, 'utf8')) {
    const kept = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a)
      || (byte >= 0x61 && byte <= 0x7a) || byte === 0x5f || byte === 0x2d;
    encoded += kept ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  const result = Buffer.byteLength(encoded) <= 255 ? encoded : null;
  if (sessionFolderCache.size >= SESSION_FOLDER_CACHE_MAX) {
    const oldest = sessionFolderCache.keys().next().value;
    if (oldest !== undefined) sessionFolderCache.delete(oldest);
  }
  sessionFolderCache.set(session, result);
  return result;
}

/** Where the seats' generated settings files live: TeamCLI's own machine folder, outside every
 *  checkout, worktree and lobby. `TEAM_HOOKS_HOME` moves it (the test suite points it at a
 *  scratch folder); otherwise `~/.config/team/hooks`. */
export function cliHooksHome(): string {
  const set = process.env.TEAM_HOOKS_HOME;
  return set !== undefined && set !== '' ? set : join(homedir(), '.config', 'team', 'hooks');
}

/** One folder per project state folder, named by a hash of its real path, so two teams never
 *  share a seat's file and nothing about the project's path is spelled out in the name. */
function hooksFolderOf(dir: string): string {
  let real = dir;
  try { real = realpathSync(dir); } catch { /* not created yet: the path as given */ }
  return createHash('sha256').update(real).digest('hex').slice(0, 12);
}

/** The settings file the launch of one seat in one session names: under TeamCLI's machine
 *  folder (`cliHooksHome`), never in the project. The file holds the seat's hooks and, for a
 *  read-only seat, its sandbox and denials; in a checkout a seat could read and edit it.
 *  (Until 2026-11-12 it lived at `<project state folder>/hooks/<session>/<seat>.json`, which
 *  `cliHookLegacySettingsPath` still names for seats launched before the move.) */
export function cliHookSettingsPath(dir: string, session: string, seat: string): string | null {
  const folder = sessionFolderName(session);
  if (folder === null || !seatFileName(seat)) return null;
  if (hooksInProject()) return join(dir, 'hooks', folder, `${seat}.json`);
  return join(cliHooksHome(), hooksFolderOf(dir), folder, `${seat}.json`);
}

/** `TEAM_HOOKS_HOME=project` keeps the layout from before the move (the files in the project
 *  state folder). Only the test suite's older scenes set it; they build that path by hand. */
function hooksInProject(): boolean {
  return process.env.TEAM_HOOKS_HOME === 'project';
}

/** The folders, outermost first, the installer makes for one session's settings files. */
function hooksFoldersFor(dir: string, folder: string): string[] {
  if (hooksInProject()) return [join(dir, 'hooks'), join(dir, 'hooks', folder)];
  const home = cliHooksHome();
  return [home, join(home, hooksFolderOf(dir)), join(home, hooksFolderOf(dir), folder)];
}

/** The path a seat launched before the move still runs with: its line names it until the next
 *  launch, so the socket check reads it. Nothing new is written there. */
export function cliHookLegacySettingsPath(dir: string, session: string, seat: string): string | null {
  const folder = sessionFolderName(session);
  if (folder === null || !seatFileName(seat)) return null;
  return join(dir, 'hooks', folder, `${seat}.json`);
}

/** The session folder under `seat-state/` that holds every seat's state and outbox folders for
 *  one session. Null when the session name cannot be encoded as a single folder segment. */
export function cliHookSessionDir(dir: string, session: string): string | null {
  const folder = sessionFolderName(session);
  return folder === null ? null : join(dir, 'seat-state', folder);
}

/** The state file the hooks write for one seat in one session. It lives in that seat's own
 *  folder, so the hook's temp file and the rename stay inside the folder the sandbox grants.
 *  The session folder is not granted: it holds every seat's state. */
export function cliHookStatePath(dir: string, session: string, seat: string): string | null {
  const folder = sessionFolderName(session);
  if (folder === null || !seatFileName(seat)) return null;
  return join(dir, 'seat-state', folder, seat, 'state.json');
}

/** The state file this version's predecessor wrote in the session folder, one file per seat.
 *  A read moves it into the seat's own folder. */
function flatSessionStatePath(dir: string, session: string, seat: string): string | null {
  const folder = sessionFolderName(session);
  if (folder === null || !seatFileName(seat)) return null;
  return join(dir, 'seat-state', folder, `${seat}.json`);
}

/** Where this version's predecessor kept a seat's state file: one per seat, keyed by no session,
 *  so every session read the same word. A read claims such a file for the session reading it;
 *  a reset takes it away with the rest. */
function legacyStatePath(dir: string, seat: string): string | null {
  if (!seatFileName(seat)) return null;
  return join(dir, 'seat-state', `${seat}.json`);
}

/** TeamCLI's own generated per-seat settings paths for one session and seat (current and legacy). */
export function ownCliHookSettingsPaths(dir: string, session: string, seat: string): string[] {
  return [...new Set([cliHookSettingsPath(dir, session, seat), cliHookLegacySettingsPath(dir, session, seat)].filter((p): p is string => p !== null))];
}

/** Strips `--settings <path>` / `--settings=<path>` when the value is TeamCLI's own generated
 *  hooks path for this session and seat. A `--settings` flag naming any other path (declared by
 *  the seat itself) is left untouched. */
export function withoutOwnCliHookSettings(cli: string, launch: string, dir: string, session: string, seat: string): string {
  return withoutSettingsPaths(cli, launch, ownCliHookSettingsPaths(dir, session, seat));
}

/** The launch line already sets its own settings: the seat is left alone — no file is written
 *  and no flag appended. `--settings <file>` and `--settings=<file>` both count. The send side
 *  asks the same question before it reads the generated file as the effective declaration
 *  (`src/send/inbound.ts`), so the two readings agree on when the generated file is on the line. */
export function setsSettings(cli: string, launch: string): boolean;
/** The line alone: no CLI is named, so the whole line is read as before. */
export function setsSettings(launch: string): boolean;
export function setsSettings(cliOrLaunch: string, launch?: string): boolean {
  if (launch === undefined) return /(^|\s)--settings(=|\s|$)/.test(cliOrLaunch);
  // The CLI's own decoded words: a quoted `--settings` is the flag, one inside a trailing quoted
  // script is the CLI's setting, and the shell's options before that script are not the CLI's to
  // read. A line this version cannot prove is asked 0.5.10's question of the whole line: a
  // settings flag it plainly sets is still seen — the run installs no second one — and one only
  // a quoted flag name appears to set is not.
  const words = cliWordList(cliOrLaunch, launch);
  if (words === null) return setsSettings(launch);
  return words.some((word) => word === '--settings' || word.startsWith('--settings='));
}

/** How a seat's CLI learns that a drop is waiting for it: the start-of-turn hook this module
 *  installs, the MCP inbox server the launch registers where the CLI has an MCP front, or
 *  nothing. A launch line that sets its own settings gets no hook from this run, so that seat is
 *  served by its MCP inbox when it has one; a CLI with neither route watches nothing, and the
 *  send side leaves the drop leg out of its order (`src/send/delivery.ts`). The launch records
 *  the watcher it leaves (`SeatState.watcher`) and the dry run says it on the launch line. */
export type CliWatcher = 'hook' | 'inbox' | 'none';

/**
 * `hookInstalled` is what this run knows about the hook: false when the seat is absent from the
 * run's own settings map, so the hook will not be there and the seat falls back to its MCP
 * inbox. A caller that has no map (a plan built by hand, a file-shape reading that has no run)
 * leaves it true and reads what the launch would install.
 */
export function cliWatcher(cli: string, launch: string, hookInstalled = true): CliWatcher {
  if (hookInstalled && supportsCliHook(cli) && !setsSettings(cli, launch)) return 'hook';
  const inbox = profileFor(cli)?.mcpInbox ?? null;
  return inbox === null ? 'none' : 'inbox';
}

/** One hook command: the state file, replaced whole. The word goes to a temp file beside it and
 *  is renamed over the name, so a link planted at the state path is replaced, never written
 *  through — plain `> path` would follow it. The temp name comes from `mktemp`, which creates it
 *  exclusively in the same folder (the rename never crosses a filesystem and cannot land on a
 *  planted link); the mode comes from the hook's own umask, and the command reads nothing from
 *  its stdin. */
/** Where a seat's CLI writes the model it reports itself: beside its state file. */
export function reportedModelPath(statePath: string): string {
  return join(dirname(statePath), 'model.json');
}

/** The hook command that keeps the CLI's own word on its model: Claude Code's SessionStart
 *  (`model`) and PostModelSwitch (`to_model`) payloads, written whole and atomically. The seat
 *  reports; TeamCLI reads it (`reportedModel`) instead of reading the model off the screen. */
export function modelReportCommand(statePath: string): string {
  const target = reportedModelPath(statePath);
  return `umask 077; f=$(mktemp ${shellQuote(`${target}.new.XXXXXX`)}) && cat > "$f" && mv -f "$f" ${shellQuote(target)}`;
}

/** The model the seat's CLI last reported, as the profile spells it, or null when no report is
 *  there, it cannot be read, or its id is not one the CLI's profile knows (a provider id behind a
 *  wrapper reads null and keeps the older reading). */
export function reportedModel(statePath: string, cli: string): { model: string; version: string } | null {
  try {
    const raw = JSON.parse(readFileSync(reportedModelPath(statePath), 'utf8')) as { model?: unknown; to_model?: unknown };
    const id = typeof raw.to_model === 'string' ? raw.to_model : typeof raw.model === 'string' ? raw.model : null;
    if (id === null || !/^[A-Za-z0-9._:\[\]-]{1,120}$/.test(id)) return null;
    // A context-size suffix (`claude-opus-5-5[1m]`) is the same model.
    return profileFor(cli)?.modelOf(`${cli} --model ${id.replace(/\[[^\]]*\]$/, '')}`) ?? null;
  } catch {
    return null;
  }
}

export function hookCommand(statePath: string, state: 'working' | 'idle'): string {
  return `umask 077; f=$(mktemp ${shellQuote(`${statePath}.new.XXXXXX`)}) && printf '{"state":"${state}","since":"%s"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$f" && mv -f "$f" ${shellQuote(statePath)}`;
}

/**
 * The `team` entry a hook command names, for one `cli-hook` module location: this build's own
 * CLI, the way `watchCommand` builds the watchdog's line, so `team` need not be on the CLI's
 * PATH. A run from a daemon runtime copy (the daemon's restore pass installs hooks in-process)
 * resolves to the installed program the copy was made from — never the private copy, which a
 * later install may replace or delete. Null when the copy's origin is not recorded and resolvable:
 * the seat then gets no CLI hook rather than a command that names a path a refresh can remove.
 */
export function hookRunnerFor(here: string, home: string = homedir()): string | null {
  const cli = join(dirname(here), '..', here.endsWith('.ts') ? 'cli.ts' : 'cli.js');
  const stable = stableHookPath(cli, home);
  if (stable === null) return null;
  return `${shellQuote(process.execPath)} ${shellQuote(stable)}`;
}

/** This install's own CLI entry for a hook command. */
function cliRunner(home = homedir()): string | null {
  const runner = seatRunner(home);
  return `${shellQuote(runner.command)} ${shellQuote(runner.entry)}`;
}

/**
 * The command the hook runs to read the seat's drops: this install's own CLI. The seat and
 * session are appended by `dropReadCommand`; the read itself is `team drops --read`, the one
 * place a record is verified and its signed receipt written.
 */
export function dropReadRunner(): string | null {
  const runner = cliRunner();
  return runner === null ? null : `${runner} drops --read`;
}

/** The fields the presence hook needs: every one is written into its argv at install time. The
 *  turn commands read nothing from the CLI's stdin, so a turn's prompt bytes never pass through
 *  them; the notification command reads the bounded Notification payload the CLI hands it and
 *  stages only the exact measured permission prompt. */
export type CliHookPresence = {
  dir: string;
  session: string;
  seat: string;
  binding: string;
};

/**
 * One presence hook: stage the runtime event with the launch's binding. The hidden subcommand
 * validates every field again and writes only the seat's spool record. Its output is discarded
 * and its exit ignored — a presence observation must never break the turn it observes — and a
 * failed stage leaves the previous state in place rather than a guessed one. The notification
 * command carries `--notification permission_prompt`: the hook then stages `human-wait` only if
 * the CLI's payload names that exact notification, so a dialog or an idle notice cannot claim a
 * person is being waited on.
 */
function presenceHookCommand(
  presence: CliHookPresence,
  event: 'turn-start' | 'turn-end' | 'human-wait',
  runner: string,
  start = false,
): string {
  const filter = event === 'human-wait'
    ? ' --notification permission_prompt'
    : start ? ' --start session-start' : '';
  return `${runner} presence-hook --dir ${shellQuote(presence.dir)} --session ${shellQuote(presence.session)} --seat ${shellQuote(presence.seat)} --binding ${shellQuote(presence.binding)} --event ${event}${filter} >/dev/null 2>&1 || true`;
}

/**
 * The awk program that makes one body safe inside `additionalContext`: a JSON string may hold any
 * byte only when the quote, the backslash and every control character are escaped. Each character
 * is written as itself or as its exact JSON escape (`\n` is the record separator the program
 * inserts between lines); the escaping is pinned by `test/cli-hook.test.ts` against bodies
 * holding quotes, backslashes, tabs and control bytes.
 */
const LANDING_ESCAPER = (() => {
  // The escape this byte writes, as the exact text JSON needs. JSON.stringify is also the awk
  // literal for it: JSON and awk agree on `\\` and `\"`, and none of these texts holds a control
  // byte of its own.
  const written = (byte: number, text: string): [number, string] => [byte, text];
  const entries: Array<[number, string]> = [
    written(0x5c, '\\\\'),
    written(0x22, '\\"'),
    written(0x09, '\\t'),
    written(0x0d, '\\r'),
    written(0x08, '\\b'),
    written(0x0c, '\\f'),
  ];
  const named = new Set(entries.map(([byte]) => byte));
  for (let byte = 0x01; byte <= 0x1f; byte++) {
    if (byte === 0x0a || named.has(byte)) continue;
    entries.push(written(byte, `\\u${byte.toString(16).padStart(4, '0')}`));
  }
  const compare = (byte: number): string => {
    if (byte === 0x5c) return '"\\\\"';
    if (byte === 0x22) return '"\\""';
    // Not a literal control byte: the awk macOS ships reads a raw CR as a line end, which splits
    // the program. `sprintf("%c", n)` names the same byte without putting it in the source.
    return `sprintf("%c", ${String(byte)})`;
  };
  // A character loop, not `gsub`: measured on this machine's awk (20200816), a replacement's
  // `\\` came out as two backslashes rather than one, so a `gsub` table would depend on the awk
  // reading it. Concatenation has no replacement escapes; the text each branch writes is exactly
  // the JSON escape.
  const branches = entries
    .map(([byte, text], index) => `${index === 0 ? 'if' : 'else if'} (c == ${compare(byte)}) out = out ${JSON.stringify(text)}`)
    .join('; ');
  return `function esc(s,   out, i, c) { out = ""; for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); ${branches}; else out = out c } return out } { printf "%s%s", (NR > 1 ? "\\\\n" : ""), esc($0) }`;
})();

/**
 * The turn-start command that hands the seat's waiting drops to the turn. `team drops --read`
 * does the work — it lists the seat's folder, verifies each signed record with the message key,
 * writes the signed `<id>.read.json` receipt after the body has been handed over, and prints at most
 * `DROP_READ_BATCH` bodies; this command only turns that text into the one
 * `additionalContext` object the CLI reads. A read that fails or finds nothing prints no object
 * at all. The body is read from the runner's stdout and escaped here, so a body holding quotes,
 * backslashes or control bytes cannot break the JSON; a pipe that fails still prints nothing.
 * `epoch`, when the launch has written the seat's claim, is the runtime the read is bound to: the
 * hook then serves only a brief delivered under the same epoch. `--due`: a stamped message is
 * handed over again only when its re-send ladder step is due (`rereadDue`), never at every prompt.
 */
function dropReadCommand(seat: string, session: string, runner: string, epoch?: string): string {
  const envelope = shellQuote('{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"%s"}}\\n');
  const bound = epoch === undefined ? '' : ` --epoch ${shellQuote(epoch)}`;
  return [
    `ctx=$(${runner} drops --read --due --seat ${shellQuote(seat)} --session ${shellQuote(session)}${bound} 2>/dev/null | awk ${shellQuote(LANDING_ESCAPER)})`,
    `if [ -n "$ctx" ]; then printf ${envelope} "$ctx"; fi`,
  ].join('\n');
}

/** The settings text one seat's launch loads: `working` at turn start, `idle` at turn end, the
 *  turn-start read of the seat's drop folder when it has one, and — for a claude-code seat — the
 *  PreToolUse command guard. Two commands share `UserPromptSubmit`: the state word first, so a
 *  read that takes a moment still leaves the seat reading `working`, then the folder read whose
 *  stdout the CLI adds to the turn. `presence`, when the launch has a binding, adds one command
 *  after each state word: the hidden hook stages the turn's presence event under that binding, so
 *  the reading comes from the runtime itself rather than from a screen. It also adds the
 *  `Notification` entry, whose one command stages `human-wait` only when the payload is the
 *  measured permission prompt; the filter lives in the hook, not in a settings matcher.
 *
 *  `inbound`, when the seat's own launch line declares one, is written into this same file as the
 *  top-level `crossSessionInbound`. The launch command appends this file's flag at the END of the
 *  line, and a CLI keeps the LAST `--settings` it is given: a wrapper's earlier accept is
 *  overridden by this file, so the receiver's word must be carried here as well or the CLI reads
 *  it as unset and holds every cross-session frame. The wrapper's word is merged, not guessed. */
/** Explicit timeout (seconds) on generated Claude Stop hook entries.
 *  Engineering decision: 6x below Claude Code's 60 s default command-hook timeout so a slow
 *  turn-end hook never stalls a session for a minute, while leaving headroom for cold Node/Bun
 *  startup under heavy host load. */
export const STOP_HOOK_TIMEOUT_SECONDS = 10;

export function cliHookSettings(
  statePath: string,
  drops?: { seat: string; session: string; epoch?: string },
  guard?: string,
  inbound?: CrossSessionInbound | null,
  presence?: CliHookPresence,
  /** The CLI a command hook runs. `undefined` resolves this build's own entry; `null` writes the
   *  state and declaration without a command that needs the CLI — the seat keeps its declaration
   *  rather than naming a path this run cannot prove stable. */
  runner?: string | null,
): string {
  const cli = runner === undefined ? cliRunner() : runner;
  const hook = (state: 'working' | 'idle', timeout?: number): unknown => ({
    hooks: [{ type: 'command', command: hookCommand(statePath, state), ...(timeout === undefined ? {} : { timeout }) }],
  });
  const start: unknown[] = [hook('working')];
  if (presence !== undefined && cli !== null) {
    start.push({ hooks: [{ type: 'command', command: presenceHookCommand(presence, 'turn-start', cli) }] });
  }
  if (drops !== undefined && cli !== null) {
    start.push({ hooks: [{ type: 'command', command: dropReadCommand(drops.seat, drops.session, cli, drops.epoch) }] });
  }
  const stop: unknown[] = [hook('idle', STOP_HOOK_TIMEOUT_SECONDS)];
  if (presence !== undefined && cli !== null) {
    stop.push({ hooks: [{ type: 'command', command: presenceHookCommand(presence, 'turn-end', cli), timeout: STOP_HOOK_TIMEOUT_SECONDS }] });
  }
  const hooks: Record<string, unknown> = {};
  if (guard !== undefined) hooks.PreToolUse = [commandGuardEntry(guard)];
  if (presence !== undefined && cli !== null) {
    hooks.Notification = [{ hooks: [{ type: 'command', command: presenceHookCommand(presence, 'human-wait', cli) }] }];
    // PermissionRequest is immediate; Notification permission_prompt is the vendor's delayed
    // fallback (including sandbox network prompts). Observers never answer either prompt.
    Object.assign(hooks, blockHookSettings(presence, cli, 'claude-code'));
  }
  hooks.UserPromptSubmit = start;
  hooks.Stop = stop;
  // The CLI's own word on its model, at session start and at every /model switch (2026-11-13: a
  // lead the owner switched with /model kept its old model on record and every send carried a
  // drift notice). Written beside the state file; nothing here reads the screen.
  const sessionStart: unknown[] = [{ hooks: [{ type: 'command', command: modelReportCommand(statePath) }] }];
  hooks.SessionStart = sessionStart;
  // A fresh incarnation's first presence word: the CLI is at its prompt after a startup, resume
  // or clear (the hook reads the payload's `source`; `compact` declines). Without it a restarted
  // seat has no projection under its new binding until its first turn, and the watch holds the
  // very message that would start that turn.
  if (presence !== undefined && cli !== null) {
    sessionStart.push({ hooks: [{ type: 'command', command: presenceHookCommand(presence, 'turn-end', cli, true) }] });
  }
  hooks.PostModelSwitch = [{ hooks: [{ type: 'command', command: modelReportCommand(statePath) }] }];
  const document: Record<string, unknown> = { hooks };
  if (inbound !== undefined && inbound !== null) document.crossSessionInbound = inbound;
  // A seat that starts in its own folder inside the project sees the project's `.mcp.json`, and
  // Claude Code asked to approve its `team-inbox` server on every fresh launch (a consent dialog
  // that stopped the seat, 2026-11-12). That server is TeamCLI's own inbox: the seat's settings
  // approve exactly that one name, and no other project server.
  document.enabledMcpjsonServers = ['team-inbox'];
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** What this run would install, without touching anything: the settings path per seat whose CLI
 *  supports the hook and whose launch line does not set its own settings. A dry run prints the
 *  launch line the real run types. A human's pane is never launched into, so it is planned none. */
export function plannedCliHooks(dir: string, session: string, seats: readonly CliHookSeat[]): Record<string, string> {
  const planned: Record<string, string> = {};
  for (const seat of seats) {
    if (seat.human === true || (!supportsCliHook(seat.cli) && seat.cli !== 'gemini' && seat.cli !== 'vibe') || setsSettings(seat.cli, withoutOwnCliHookSettings(seat.cli, seat.launch, dir, session, seat.name))) continue;
    const path = cliHookSettingsPath(dir, session, seat.name);
    if (path !== null) planned[seat.name] = path;
  }
  return planned;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function mine(held: Stats): boolean {
  return process.getuid === undefined || held.uid === process.getuid();
}

/** A folder the writer keeps: made at `0700` when absent (one `mkdir`, never wider than asked),
 *  and otherwise a real directory of this account at `0700`.
 *  When a pre-existing generated folder is a real directory owned by this account (`lstat`, no
 *  symlink, `uid === euid`, matching `dev` and `ino` on an `O_NOFOLLOW` descriptor) but has a
 *  mode other than `0700`, its contents are never reused and no `chmod` is ever called: it is
 *  atomically renamed aside in the same parent to `<name>.too-open-<UTC stamp>` (with collision
 *  suffixes if needed) and recreated clean at `0700` via `makeOneFolder`.
 *  Symlinks, non-directories, foreign owners, and unverified swaps refuse with the folder and
 *  cause, with no shell command. */
export function ensureCliHookFolder(
  path: string,
  ops: FolderOps = systemFolderOps,
  label = 'folder',
  options: { allowSetAside?: boolean } = {},
): { ok: true; aside?: string; note?: string } | { ok: false; why: string } {
  const allowSetAside = options.allowSetAside ?? true;
  const euid = ops === systemFolderOps ? (process.geteuid?.() ?? ops.uid()) : ops.uid();
  const owned = (st: Stats): boolean => euid === undefined || st.uid === euid;
  let held = ops.lstat(path);
  let made = false;
  if (held === undefined) {
    try {
      made = makeOneFolder(path, OWN_FOLDER_MODE, ops);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { ok: false, why: `${label} ${path} could not be created${code ? ` (${code})` : ''}` };
    }
    held = ops.lstat(path);
    if (held === undefined) return { ok: false, why: `${label} ${path} disappeared immediately after creation` };
  }
  if (!held.isDirectory()) {
    return {
      ok: false,
      why: `${label} ${path} is ${held.isSymbolicLink() ? 'a symbolic link' : 'not a directory'}`,
    };
  }
  if (!owned(held)) {
    return { ok: false, why: `${label} ${path} is not owned by this user` };
  }
  if (made) {
    if ((held.mode & 0o7777 & ~OWN_FOLDER_MODE) !== 0) {
      return { ok: false, why: `${label} ${path} was made with mode 0700 but has mode ${octalMode(held.mode)}` };
    }
    if ((held.mode & 0o777) !== OWN_FOLDER_MODE) {
      return { ok: false, why: `${label} ${path} mode is ${octalMode(held.mode)}, expected 0700` };
    }
    return { ok: true };
  }
  const mode = held.mode & 0o777;
  if (mode === OWN_FOLDER_MODE) return { ok: true };
  if (!allowSetAside) {
    return { ok: false, why: `${label} ${path} mode is ${octalMode(mode)}, expected 0700` };
  }

  // Verify the pre-existing directory via an O_NOFOLLOW descriptor before renaming aside.
  let fd: number;
  try {
    fd = ops.open(path);
  } catch {
    return { ok: false, why: `${label} ${path} changed or could not be opened without following links` };
  }
  try {
    const opened = ops.fstat(fd);
    if (!opened.isDirectory() || opened.dev !== held.dev || opened.ino !== held.ino || !owned(opened)) {
      return { ok: false, why: `${label} ${path} changed or could not be verified as an owned directory` };
    }
  } finally {
    ops.close(fd);
  }

  // Atomically rename aside in the same parent without modifying mode or reusing contents.
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const baseAside = join(dirname(path), `${basename(path)}.too-open-${stamp}`);
  let aside: string | null = null;
  for (let n = 0; n < 100; n += 1) {
    const candidate = n === 0 ? baseAside : `${baseAside}-${n}`;
    if (ops.lstat(candidate) !== undefined) continue;
    try {
      renameSync(path, candidate);
      aside = candidate;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR' || code === 'EISDIR') continue;
      return { ok: false, why: `${label} ${path} mode is ${octalMode(mode)}, expected 0700, and could not be set aside${code ? ` (${code})` : ''}` };
    }
  }
  if (aside === null) {
    return { ok: false, why: `${label} ${path} mode is ${octalMode(mode)}, expected 0700, and no free aside path was available` };
  }

  let recreated: boolean;
  try {
    recreated = makeOneFolder(path, OWN_FOLDER_MODE, ops);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, why: `${label} ${path} was set aside to ${aside} but could not be recreated${code ? ` (${code})` : ''}` };
  }
  const fresh = ops.lstat(path);
  if (fresh === undefined) {
    return { ok: false, why: `${label} ${path} disappeared immediately after recreation` };
  }
  if (!fresh.isDirectory()) {
    return { ok: false, why: `${label} ${path} is ${fresh.isSymbolicLink() ? 'a symbolic link' : 'not a directory'}` };
  }
  if (!owned(fresh)) {
    return { ok: false, why: `${label} ${path} is not owned by this user` };
  }
  if (recreated && (fresh.mode & 0o7777 & ~OWN_FOLDER_MODE) !== 0) {
    return { ok: false, why: `${label} ${path} was made with mode 0700 but has mode ${octalMode(fresh.mode)}` };
  }
  if ((fresh.mode & 0o777) !== OWN_FOLDER_MODE) {
    return { ok: false, why: `${label} ${path} mode is ${octalMode(fresh.mode)}, expected 0700` };
  }
  return {
    ok: true,
    aside,
    note: `${label} ${path} had mode ${octalMode(mode)} (expected 0700); set aside to ${aside} and recreated at 0700`,
  };
}

/** Whether the file already holds exactly this text, read without following a link. False on
 *  every fault, and on any byte the write would change. */
function holdsText(path: string, text: string): boolean {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const wanted = Buffer.from(text, 'utf8');
    const buffer = Buffer.alloc(wanted.length + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return read === wanted.length && buffer.subarray(0, read).equals(wanted);
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** A settings file is small; a file past this is not one this writer made, and its word is not
 *  guessed from a prefix. */
const MAX_SETTINGS_BYTES = 262_144;

/** The top-level `crossSessionInbound` word one settings text declares: `null` for a document
 *  that omits it or names a value the CLI does not accept, the way the send side reads it. */
function declaredWordIn(text: string): CrossSessionInbound | null {
  try {
    return inboundPolicyOf(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/** The word the settings file at `path` already declares, read without following a link.
 *  `undefined` when the file cannot be read whole — a fault, another owner, a link, or a file
 *  past the size cap: the caller then treats the write as a real change rather than guessing
 *  that the declaration stood still. A document that does not parse declares no word, the same
 *  reading the send side makes of it. */
function declaredWordAt(path: string): CrossSessionInbound | null | undefined {
  const held = lstatOrNull(path);
  if (held === null || !held.isFile() || !mine(held) || held.size > MAX_SETTINGS_BYTES) return undefined;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(held.size);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read !== buffer.length) return undefined;
    return declaredWordIn(buffer.toString('utf8'));
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Writes one settings file without following a link: the name may hold this user's regular
 *  file or nothing at all, the open carries `O_NOFOLLOW`, and the mode is set on the descriptor
 *  so an existing wider file comes out `0600`. False on every fault — the seat then launches
 *  without the flag, exactly as it does today.
 *
 *  A file already holding this text at `0600` is left untouched. Its mtime is the seat's
 *  `declaredAt` (`src/send/inbound.ts` compares it with a running seat's socket), so the times
 *  mean the declaration, not the last write: a rewrite whose top-level `crossSessionInbound`
 *  word is unchanged — a new command path, a claim epoch, a presence binding — puts the old
 *  atime and mtime back after writing, and a running session stays live. A real word change
 *  (unset to `accept`), a fresh file, or one whose current bytes cannot be read whole lets the
 *  mtime advance; the seat is then stale until its next launch, the declaration rule's question. */
function writeSettings(path: string, text: string): boolean {
  const held = lstatOrNull(path);
  if (held !== null && (!held.isFile() || !mine(held))) return false;
  const privateHeld = held !== null && (held.mode & 0o777) === 0o600;
  if (privateHeld && holdsText(path, text)) return true;
  const before = held === null ? undefined : declaredWordAt(path);
  // The declaration time stands only when the file was already the private declaration and
  // still holds the same word: then the rewrite changed nothing but the command paths. A
  // wider mode is a protection change rather than a command-path-only rewrite, and an
  // unreadable file or a different word is a new declaration either way.
  const kept = privateHeld && before !== undefined && before === declaredWordIn(text) ? held : null;
  let fd;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o600);
  } catch {
    return false;
  }
  try {
    const buffer = Buffer.from(text, 'utf8');
    for (let wrote = 0; wrote < buffer.length;) {
      wrote += writeSync(fd, buffer, wrote, buffer.length - wrote);
    }
    // `O_CREAT` leaves an existing file's mode alone: the descriptor sets the one we keep.
    fchmodSync(fd, 0o600);
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
  // The link form: a name swapped for a link between the write and here has its own times set,
  // never the target's. A failure to restore them leaves the write in place.
  if (kept !== null) {
    try {
      lutimesSync(path, kept.atime, kept.mtime);
    } catch {
      // The file still holds the new text; only the declaration time moved.
    }
  }
  return true;
}

/** The top-level `crossSessionInbound` word one settings text declares: null for a document
 *  that omits it, names a value the CLI does not accept, or does not parse — the send side's
 *  reading of the same bytes. */
function wordIn(text: string): CrossSessionInbound | null {
  try {
    return inboundPolicyOf(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/** One settings file as a refresh may rewrite it: the bytes it holds, the word it declares,
 *  and the times the declaration stands on. Null when there is no regular file of this user's,
 *  or it cannot be read whole — a file the refresh cannot account for is left alone. */
function settingsBefore(path: string): {
  text: string;
  word: CrossSessionInbound | null;
  mode: number;
  atime: Date;
  mtime: Date;
} | null {
  const held = lstatOrNull(path);
  if (held === null || !held.isFile() || !mine(held) || held.size > MAX_SETTINGS_BYTES) return null;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  let text: string;
  try {
    const buffer = Buffer.alloc(held.size);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read !== buffer.length) return null;
    text = buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
  return { text, word: wordIn(text), mode: held.mode & 0o777, atime: held.atime, mtime: held.mtime };
}

/** This build's CLI entry, the file a hook command this process writes would name. */
function ownEntry(): string {
  const here = fileURLToPath(import.meta.url);
  return join(dirname(here), '..', here.endsWith('.ts') ? 'cli.ts' : 'cli.js');
}

/** The runtime epoch the seat's current claim names, when this run has written one. A state
 *  file that cannot be read has no claim to bind: the hook then reads the claim it serves. */
function claimEpochAt(dir: string, session: string, seat: string): string | undefined {
  try {
    return currentBriefClaim(readState(dir).sessions[session]?.briefs?.[seat])?.epoch;
  } catch {
    return undefined;
  }
}

/** The binding a running seat's process was launched with, when the state records one. Read
 *  only: an install for a running seat never rotates the incarnation its process loaded. */
function presenceBindingAt(dir: string, session: string, seat: string): string | null {
  try {
    const value = readState(dir).sessions[session]?.seats[seat]?.presence_binding;
    return isPresenceBinding(value) ? value : null;
  } catch {
    return null;
  }
}

/** Mints and records the successor incarnation before its settings are written, so the hook and
 *  the state agree on one binding from the first record. Null leaves the launch without presence
 *  entries: staging under a binding the state does not hold would only fill `stale/`, so a failed
 *  record fails closed. A missing state file is not this installer's to create. */
function recordPresenceBinding(dir: string, session: string, seat: string): string | null {
  if (lstatOrNull(join(dir, STATE_FILE)) === null) return null;
  const binding = mintPresenceBinding();
  try {
    updateState(dir, (state) => {
      const one = (state.sessions[session] ??= emptySession());
      const existing = one.seats[seat];
      if (existing === undefined) one.seats[seat] = { stage: 'launched', presence_binding: binding };
      else existing.presence_binding = binding;
    });
    return binding;
  } catch {
    return null;
  }
}

/** Puts back the binding a seat held before an install minted a successor for a launch the run
 *  never typed. No process loaded the new settings file, so the incarnation it named never
 *  existed: the seat keeps the record its previous process was started with. Only the field the
 *  install writes is touched. A seat the install itself created is taken back out when nothing
 *  else was written to it; a seat the run recorded otherwise keeps that record, minus the
 *  binding no process carries. A state that cannot be written is left as it is. */
export function restorePresenceBinding(
  dir: string,
  session: string,
  seat: string,
  prior: string | undefined,
): void {
  try {
    updateState(dir, (state) => {
      const seats = state.sessions[session]?.seats;
      const current = seats?.[seat];
      if (seats === undefined || current === undefined || current.presence_binding === prior) return;
      if (prior !== undefined) {
        current.presence_binding = prior;
        return;
      }
      delete current.presence_binding;
      // Exactly the install's own entry, and nothing the run wrote beside it: the seat had no
      // state at all before this run, and the refusal leaves none.
      if (current.stage === 'launched' && Object.keys(current).length === 1) delete seats[seat];
    });
  } catch {
    // Unreadable or unwritable state: nothing is guessed in its place.
  }
}

type HookContext = CommandGuardContext & { entity?: string | null };

/** Installs one settings file per planned seat. Returns the settings path of every seat whose
 *  file landed; a seat that failed is absent, and its launch goes without the flag. A claude-code
 *  seat's file also carries the PreToolUse command guard when the caller hands the context the
 *  refusal event is raised with — every launch path (`up`, `add`, `restart`, `reload`) does. A
 *  seat whose brief this run delivered names the claim's epoch on its turn-start read.
 *
 *  A seat whose launch scripts declare `crossSessionInbound` gets that word merged into the same
 *  file: the file is appended last on the launch line, so it overrides the scripts' own
 *  `--settings` and would otherwise leave the CLI with the setting unset. `root` resolves a
 *  relative script word; it defaults to the folder holding the state folder. Generated Claude
 *  settings default to accept when neither seat nor script declares a word; the seat's explicit
 *  hold or refuse always wins. Existing script refusals are retained.
 *
 *  A seat marked `fresh` (a launch this run is about to type) mints and records a new presence
 *  binding before its settings are written, so its hooks carry the successor incarnation. A
 *  running seat keeps the binding it was launched with; one with no recorded binding gets no
 *  presence entries. A binding that cannot be recorded falls back to the legacy settings, never
 *  to a hook staging records no state will accept. */
export function installCliHooks(
  dir: string,
  session: string,
  seats: readonly CliHookSeat[],
  guard?: HookContext,
  root: string = dirname(dir),
  /** The CLI a hook command runs; see `cliHookSettings`. Callers leave it to this build. */
  runner?: string | null,
  /** Where the run's own output takes a line: a Claude Code seat whose file landed without the
   *  current command guard is said there and in the team log, never left silent. */
  say?: (line: string) => void,
  /** Optional output map populated with the exact refusal cause for any seat whose settings file
   *  was not installed. */
  refusals?: Record<string, string>,
): Record<string, string> {
  const landed = writeCliHooks(dir, session, seats, guard, root, runner, refusals);
  if (guard !== undefined) sayUnguarded(dir, seats, landed, guard.home, say);
  // Every launch path comes through here. A seat this run starts without the route, and whose
  // file was not rewritten (a CLI with no generated file, a line with its own settings), must not
  // leave the route behind in the file an earlier declaration wrote.
  dropClaudeRoutes(dir, session, seats
    .filter((seat) => seat.fresh === true && seat.human !== true && seat.claudeRoute !== true && landed[seat.name] === undefined)
    .map((seat) => seat.name));
  return landed;
}

/** Every Claude Code seat whose freshly written settings file does not run the current command
 *  guard (src/launch/guard-check.ts) — a launch whose guard path could not be named writes none —
 *  is said in the team log and on the run's output, never left silent. */
export function sayUnguarded(
  dir: string,
  seats: readonly { name: string; cli: string }[],
  landed: Readonly<Record<string, string>>,
  home: string,
  say?: (line: string) => void,
): void {
  for (const seat of seats) {
    const path = landed[seat.name];
    if (path === undefined || seat.cli !== 'claude-code') continue;
    const problem = guardHookProblem(path, home);
    if (problem === null) continue;
    const line = guardProblemWords(seat.name, problem);
    logLine(dir, 'launch', seat.name, line);
    say?.(line);
  }
}

function writeCliHooks(
  dir: string,
  session: string,
  seats: readonly CliHookSeat[],
  guard: HookContext | undefined,
  root: string,
  runner: string | null | undefined,
  refusals?: Record<string, string>,
): Record<string, string> {
  if (refusals !== undefined) {
    for (const seat of seats) {
      if (seat.human === true || (!supportsCliHook(seat.cli) && seat.cli !== 'gemini' && seat.cli !== 'vibe')) continue;
      if (setsSettings(seat.cli, withoutOwnCliHookSettings(seat.cli, seat.launch, dir, session, seat.name))) {
        refusals[seat.name] = 'the launch line declares its own --settings flag';
      } else if (cliHookSettingsPath(dir, session, seat.name) === null) {
        refusals[seat.name] = 'the session or seat name cannot form a generated settings path';
      }
    }
  }
  const planned = plannedCliHooks(dir, session, seats);
  if (Object.keys(planned).length === 0) return {};
  const failAll = (why: string): Record<string, string> => {
    if (refusals !== undefined) for (const seat of Object.keys(planned)) refusals[seat] = why;
    return {};
  };
  const folder = sessionFolderName(session);
  if (folder === null) return failAll('the session name cannot form a settings folder');
  // The settings files go under TeamCLI's machine folder, each level the owner's alone (0700);
  // create missing parents above cliHooksHome() (e.g. ~/.config/team on a fresh account) at 0700
  // before ensuring each hooks folder. The hooks' own state files stay in the project state folder,
  // which the seat's sandbox grants.
  if (!hooksInProject()) {
    const parent = dirname(cliHooksHome());
    if (lstatOrNull(parent) === null) {
      try {
        makeOwnFolder(parent, OWN_FOLDER_MODE);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failAll(`hooks parent folder ${parent} could not be prepared (${message})`);
      }
    }
  }
  const ensureAndLog = (path: string, label: string): string | null => {
    const result = ensureCliHookFolder(path, systemFolderOps, label);
    if (!result.ok) return result.why;
    if (result.note !== undefined) logLine(dir, 'launch', 'team', result.note);
    return null;
  };
  for (const each of hooksFoldersFor(dir, folder)) {
    const problem = ensureAndLog(each, 'hooks folder');
    if (problem !== null) return failAll(problem);
  }
  const seatStateParentProblem = ensureAndLog(join(dir, 'seat-state'), 'seat-state folder');
  if (seatStateParentProblem !== null) return failAll(seatStateParentProblem);
  const states = join(dir, 'seat-state', folder);
  const statesProblem = ensureAndLog(states, 'session seat-state folder');
  if (statesProblem !== null) return failAll(statesProblem);
  const guarded = guard !== undefined && commandGuardAvailable();
  const home = guard?.home ?? homedir();
  const lite = isLite({ home, root, entity: guard?.entity });
  const cli = runner === undefined ? (installSeatProgram(home) ? cliRunner(home) : null) : runner;
  const launches = new Map(seats.map((seat) => [seat.name, seat.launch]));
  const byName = new Map(seats.map((seat) => [seat.name, seat]));
  const landed: Record<string, string> = {};
  for (const [seat, settingsPath] of Object.entries(planned)) {
    const statePath = cliHookStatePath(dir, session, seat);
    if (statePath === null) {
      if (refusals !== undefined) refusals[seat] = 'the seat-state path could not be formed';
      continue;
    }
    const seatDirProblem = ensureAndLog(dirname(statePath), 'seat-state folder');
    if (seatDirProblem !== null) {
      if (refusals !== undefined) refusals[seat] = seatDirProblem;
      continue;
    }
    const epoch = claimEpochAt(dir, session, seat);
    const drops = { seat, session, ...(epoch === undefined ? {} : { epoch }) };
    const command = guarded ? commandGuardHookCommand(guard, session, seat) ?? undefined : undefined;
    const launchWord = wrapperInboundOf({ root, launch: launches.get(seat) ?? '' }).policy;
    const teamWord = byName.get(seat)?.inbound;
    const inbound = byName.get(seat)?.cli === 'claude-code'
      ? (teamWord === 'hold' || teamWord === 'refuse' ? teamWord : launchWord ?? teamWord ?? 'accept')
      : launchWord ?? (teamWord === 'accept' ? teamWord : launchWord);
    const fresh = byName.get(seat)?.fresh === true;
    const binding = fresh
      ? recordPresenceBinding(dir, session, seat)
      : presenceBindingAt(dir, session, seat);
    const presence = binding === null ? undefined : { dir, session, seat, binding };
    const base = byName.get(seat)?.cli === 'vibe'
      ? JSON.stringify({ v: 1, cli: 'vibe', ...presence })
      : byName.get(seat)?.cli === 'gemini'
      ? JSON.stringify({ hooks: presence !== undefined && cli !== null ? blockHookSettings(presence, cli, 'gemini') : {} })
      : cliHookSettings(statePath, drops, command, inbound, presence, cli);
    const shipped = shippedClaudeSettings(byName.get(seat)?.launcher, byName.get(seat)?.role, byName.get(seat)?.access, byName.get(seat)?.permissionMode);
    // A seat whose `desktop_control` is set false is denied the computer-use, browser-control and
    // claude.ai connector MCP tools in this same file: the CLI reads one --settings.
    const declaration = byName.get(seat);
    const claude = declaration?.cli === 'claude-code';
    const deny = claude ? claudeDesktopDeny(declaration?.desktopControl) : [];
    const denied = withDeny(shipped, deny);
    const withLiteAllow = claude && lite ? withAllow(denied, CLAUDE_TEAM_ALLOW) : denied;
    const withBriefs = claude && declaration?.briefsDir !== undefined && claudeUsesPermissionRules(declaration)
      ? withAdditionalDirectories(
        withAllow(withLiteAllow, [
          `Read(${declaration.briefsDir}/**)`,
          `Edit(${declaration.briefsDir}/**)`,
          `Write(${declaration.briefsDir}/**)`,
        ]),
        [declaration.briefsDir],
      )
      : withLiteAllow;
    const account = guard !== undefined && declaration?.launcher === 'claude-code'
      && declaration.vendor !== undefined && declaration.vendor !== 'anthropic'
      ? launchAccountFor(guard.home, guard.entity, declaration.account, declaration.vendor) : null;
    const provider = declaration?.providerEnv ?? (account === null ? undefined : claudeProviderEnv(account, declaration?.model));
    const env = declaration?.claudeRoute === true ? claudeRouteEnv() : provider;
    const off = {
      ...(claude ? claudeDesktopSettings(declaration?.desktopControl) : {}),
      ...(claude && env !== undefined ? { env } : {}),
    };
    const extra = Object.keys(off).length === 0 ? withBriefs : { ...(withBriefs ?? {}), ...off };
    let text = extra === undefined ? base : `${JSON.stringify({ ...extra, ...(JSON.parse(base) as Record<string, unknown>) }, null, 2)}\n`;
    if (claude) {
      const wrote = writeClaudeManagedSettingsWithReason(settingsPath, text, home, root, session, seat, declaration?.refusedBriefsDir);
      if (wrote.ok) landed[seat] = settingsPath;
      else if (refusals !== undefined) refusals[seat] = wrote.why;
      continue;
    }
    if (declaration?.cli === 'gemini') {
      const policy = `${settingsPath}.inbox-policy.toml`, held = lstatOrNull(policy);
      if (held !== null && (!held.isFile() || !mine(held) || held.nlink !== 1 || settingsBefore(policy)?.text !== GEMINI_OWN_INBOX_POLICY)) continue;
      if (!writeSettings(policy, GEMINI_OWN_INBOX_POLICY)) continue;
    }
    if (!writeSettings(settingsPath, text)) continue;
    landed[seat] = settingsPath;
  }
  return landed;
}

export type CliHookDirGrantResult = { ok: true } | { ok: false; why: string };

/** One per-settings lock covers the settings and its private ownership record. */
function writeClaudeManagedSettingsWithReason(path: string, generatedText: string, home: string, root: string, session: string, seat: string, refused?: string): CliHookDirGrantResult {
  const lock = acquireLockAt(`${path}.permissions-lock`, dirname(path));
  if (!('release' in lock)) return { ok: false, why: 'the generated settings permissions lock is busy' };
  try {
    const held = lstatOrNull(path);
    if (held !== null) {
      if (!held.isFile()) return { ok: false, why: 'the existing generated settings path is not a regular file' };
      if (!mine(held)) return { ok: false, why: 'the existing generated settings file is not owned by this user' };
      if (held.nlink !== 1) return { ok: false, why: 'the existing generated settings file has multiple hard links' };
    }
    const before = held === null ? undefined : settingsBefore(path);
    if (held !== null && before === null) {
      return { ok: false, why: 'the existing generated settings file could not be read or exceeds the size limit' };
    }
    const binding = { settings: path, root, session, seat };
    const priorText = before?.text ?? '{}';
    const previous = readManagedPermissions(binding, priorText);
    const base = withoutManagedPermissions(readSeatSettings(priorText), previous, refused === undefined ? [] : [refused]);
    const generated = claudeOwnPermissions(readSeatSettings(generatedText), seatTempOf(home, root, session, seat).path);
    const next = addedManagedPermissions(base, generated);
    const text = `${JSON.stringify(mergeClaudeSeatSettings(base, generated), null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_SETTINGS_BYTES) {
      return { ok: false, why: `the generated settings exceed ${String(MAX_SETTINGS_BYTES)} bytes` };
    }
    const current = lstatOrNull(path);
    if (held === null ? current !== null : current === null || current.dev !== held.dev || current.ino !== held.ino || current.nlink !== 1
      || current.size !== held.size || current.mtimeMs !== held.mtimeMs || current.ctimeMs !== held.ctimeMs) {
      return { ok: false, why: 'the generated settings file changed concurrently while installing hooks' };
    }
    return writeManagedSettingsPairWithReason(binding, priorText, text, previous, next);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    logLine(join(root, '.agents'), 'launch', seat, `its managed permission record could not be verified or written (${why}); generated settings were not installed`, new Date());
    return { ok: false, why };
  } finally { lock.release(); }
}

function writeManagedSettingsPairWithReason(binding: PermissionBinding, before: string, text: string, previous: ManagedPermissions, next: ManagedPermissions): CliHookDirGrantResult {
  if (Buffer.byteLength(text) > MAX_SETTINGS_BYTES) {
    return { ok: false, why: `the generated settings exceed ${String(MAX_SETTINGS_BYTES)} bytes` };
  }
  writeManagedPermissions(binding, { identity: permissionFileIdentity(binding.settings), owned: previous,
    pending: { before: permissionTextHash(before), after: permissionTextHash(text), next } });
  if (!writeSettings(binding.settings, text)) {
    return { ok: false, why: 'the generated settings file could not be written' };
  }
  if (settingsBefore(binding.settings)?.text !== text) {
    return { ok: false, why: 'the generated settings file changed immediately after writing' };
  }
  writeManagedPermissions(binding, { identity: permissionFileIdentity(binding.settings), owned: next });
  return { ok: true };
}

/** The shipped settings with `allow` added to their `permissions.allow`, or the allow alone when
 *  there are none; undefined when there is nothing to add. */
function withAllow(settings: Record<string, unknown> | undefined, allow: readonly string[]): Record<string, unknown> | undefined {
  if (allow.length === 0) return settings;
  const permissions = (settings?.permissions ?? {}) as Record<string, unknown>;
  const held = Array.isArray(permissions.allow) ? (permissions.allow as string[]) : [];
  return { ...(settings ?? {}), permissions: { ...permissions, allow: [...new Set([...held, ...allow])] } };
}

/** The shipped settings with `dirs` added to `permissions.additionalDirectories`. */
function withAdditionalDirectories(settings: Record<string, unknown> | undefined, dirs: readonly string[]): Record<string, unknown> | undefined {
  if (dirs.length === 0) return settings;
  const permissions = (settings?.permissions ?? {}) as Record<string, unknown>;
  const held = Array.isArray(permissions.additionalDirectories) ? (permissions.additionalDirectories as string[]) : [];
  return { ...(settings ?? {}), permissions: { ...permissions, additionalDirectories: [...new Set([...held, ...dirs])] } };
}

/** Extend only the launcher's private generated file. A custom/linked/shared settings file
 * is never rewritten to make a directory reachable. Called after actual folder preparation. */
export function grantCliHookDirectoriesWithReason(path: string, directories: LaunchDirectories, context?: { root: string; session: string; seat: string; refusedLocations?: string[] }): CliHookDirGrantResult {
  const stat = lstatOrNull(path);
  if (stat === null) return { ok: false, why: 'the generated settings file does not exist' };
  if (!stat.isFile()) return { ok: false, why: 'the generated settings path is not a regular file' };
  if (!mine(stat)) return { ok: false, why: 'the generated settings file is not owned by this user' };
  if (stat.nlink !== 1) return { ok: false, why: 'the generated settings file has multiple hard links' };
  if ((stat.mode & 0o077) !== 0) {
    return { ok: false, why: `the generated settings file mode is ${(stat.mode & 0o777).toString(8).padStart(4, '0')}, expected 0600` };
  }
  const lock = acquireLockAt(`${path}.permissions-lock`, dirname(path));
  if (!('release' in lock)) return { ok: false, why: 'the generated settings permissions lock is busy' };
  try {
    const before = settingsBefore(path);
    if (before === null) return { ok: false, why: 'the generated settings file could not be read or exceeds the size limit' };
    const inherited = managedPermissionBinding(path);
    const source = context ?? inherited;
    if (source === null || source === undefined) return { ok: false, why: 'the managed permission binding is missing' };
    if (inherited !== null && (source.root !== inherited.root || source.session !== inherited.session || source.seat !== inherited.seat)) {
      return { ok: false, why: 'the managed permission binding does not match this seat, session, and root' };
    }
    const binding: PermissionBinding = { settings: path, root: source.root, session: source.session, seat: source.seat, writer: 'launch-directories' };
    const previous = readManagedPermissions(binding, before.text);
    const base = withoutManagedPermissions(readSeatSettings(before.text), previous, context?.refusedLocations ?? []);
    const generated = claudeDirectorySettings(base, directories);
    const next = addedManagedPermissions(base, generated);
    const text = `${JSON.stringify(generated, null, 2)}\n`;
    const fresh = lstatOrNull(path);
    if (fresh === null || fresh.dev !== stat.dev || fresh.ino !== stat.ino || fresh.nlink !== 1
      || fresh.size !== stat.size || fresh.mtimeMs !== stat.mtimeMs || fresh.ctimeMs !== stat.ctimeMs) {
      return { ok: false, why: 'the generated settings file changed concurrently while adding allowed directories' };
    }
    return writeManagedSettingsPairWithReason(binding, before.text, text, previous, next);
  } catch (error) {
    return { ok: false, why: error instanceof Error ? error.message : String(error) };
  } finally { lock.release(); }
}

/** Extend only the launcher's private generated file. Boolean wrapper over `grantCliHookDirectoriesWithReason`. */
export function grantCliHookDirectories(path: string, directories: LaunchDirectories, context?: { root: string; session: string; seat: string; refusedLocations?: string[] }): boolean {
  return grantCliHookDirectoriesWithReason(path, directories, context).ok;
}

/** Whether a Claude Code seat launches in `default` or `dontAsk` permission mode (as opposed to
 *  bypassing permissions). Only those modes need explicit `additionalDirectories` and scoped
 *  `Read`/`Edit`/`Write` allows for a declared briefs folder. */
function claudeUsesPermissionRules(seat: CliHookSeat): boolean {
  if (seat.permissionMode === 'default') return true;
  if (seat.permissionMode === 'bypass') return false;
  return /(?:^|\s)--permission-mode(?:\s+|=)(?:default|dontAsk)(?=\s|$)/.test(seat.launch ?? '');
}

/** The shipped settings with `deny` added to their `permissions.deny`, or the deny alone when
 *  there are none; undefined when there is nothing to add. */
function withDeny(settings: Record<string, unknown> | undefined, deny: readonly string[]): Record<string, unknown> | undefined {
  if (deny.length === 0) return settings;
  const permissions = (settings?.permissions ?? {}) as Record<string, unknown>;
  const held = Array.isArray(permissions.deny) ? (permissions.deny as string[]) : [];
  return { ...(settings ?? {}), permissions: { ...permissions, deny: [...new Set([...held, ...deny])] } };
}

/** The seat's generated settings file as it stands now, and the call that puts it back: its bytes,
 *  its times (a launch reads them as the declaration's), or its absence. False when a file this
 *  writer cannot read whole stands there, or the put-back could not be written. */
export function holdSeatSettings(dir: string, session: string, seat: string): () => boolean {
  const path = cliHookSettingsPath(dir, session, seat);
  if (path === null) return () => true;
  const absent = lstatOrNull(path) === null;
  const held = absent ? null : settingsBefore(path);
  const restoreHooks = holdManagedPermissionRecord(path);
  const restoreDirectories = holdManagedPermissionRecord(path, 'launch-directories');
  const restoreOwnership = () => restoreHooks() && restoreDirectories();
  return () => {
    const lock = acquireLockAt(`${path}.permissions-lock`, dirname(path));
    if (!('release' in lock)) return false;
    try {
    if (absent) {
      if (lstatOrNull(path) === null) return restoreOwnership();
      try {
        unlinkSync(path);
        return restoreOwnership();
      } catch {
        return false;
      }
    }
    if (held === null || !writeSettings(path, held.text)) return false;
    try {
      lutimesSync(path, held.atime, held.mtime);
    } catch {
      // The bytes are back; only the declaration time moved.
    }
    return restoreOwnership();
    } finally { lock.release(); }
  };
}

/** Takes the direct Claude route out of the settings files a seat no longer launches with. Only
 *  the variables TeamCLI's route wrote go, and only from a file holding that whole route: any
 *  other `env` entry and every other word stay. The file's times stay too (`writeSettings`). False
 *  only when a file that holds the route could not be rewritten. */
export function dropClaudeRoute(dir: string, session: string, seat: string): boolean {
  const paths = new Set([cliHookSettingsPath(dir, session, seat), cliHookLegacySettingsPath(dir, session, seat)]);
  let dropped = true;
  for (const path of paths) {
    if (path === null || lstatOrNull(path) === null) continue;
    const held = settingsBefore(path);
    if (held === null) {
      dropped = false;
      continue;
    }
    if (!routedSettingsText(held.text)) continue;
    const document = JSON.parse(held.text) as Record<string, unknown>;
    const route = claudeRouteEnv();
    const left = Object.entries(document.env as Record<string, unknown>).filter(([name]) => !(name in route));
    if (left.length === 0) delete document.env;
    else document.env = Object.fromEntries(left);
    if (!writeSettings(path, `${JSON.stringify(document, null, 2)}\n`)) dropped = false;
  }
  return dropped;
}

/** `dropClaudeRoute` for several seats; a file that could not be rewritten is said in the log. */
export function dropClaudeRoutes(dir: string, session: string, seats: readonly string[]): void {
  for (const seat of seats) {
    if (dropClaudeRoute(dir, session, seat)) continue;
    logLine(dir, 'launch', 'team', `${seat}: its settings file still holds the Claude route and could not be rewritten`);
  }
}

/** What one no-restart refresh did, per seat it looked at. A seat is in exactly one list, and a
 *  seat with no settings file is in none: a running session never reads a file created after its
 *  launch, and the file's own appearance would declare a time newer than its socket. */
export type CliHookRefresh = {
  /** Seats whose settings file was rewritten. */
  rewritten: string[];
  /** Seats whose file already held the text and mode this install would write. */
  unchanged: string[];
  /** Seats whose file was there and could not be written. */
  failed: string[];
  /** Rewritten seats whose previous atime and mtime were put back, because the inbound word did
   *  not change: the declaration time still answers the send walk's staleness question. */
  kept: string[];
  /** Why no seat was looked at, when this run's own CLI is itself a runtime copy: writing its
   *  path into the files would name the very copy a later install may remove. */
  refused?: string;
};

/** Preserve only the non-secret words written by our provider settings on a live refresh. */
function priorProviderEnv(text: string): Record<string, string> | undefined {
  let value: Record<string, unknown> | undefined;
  try {
    value = (JSON.parse(text) as { env?: Record<string, unknown> } | null)?.env;
  } catch {
    return undefined;
  }
  if (typeof value?.ANTHROPIC_BASE_URL !== 'string' || value.ANTHROPIC_BASE_URL === ANTHROPIC_ENDPOINT
    || typeof value.ANTHROPIC_MODEL !== 'string' || value.ANTHROPIC_API_KEY !== ''
    || value.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST !== '') return undefined;
  const keys = [
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
  ];
  const models = Object.fromEntries(keys.flatMap((key) => typeof value[key] === 'string' ? [[key, value[key]]] : []));
  return {
    ...models,
    ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '',
    ...Object.fromEntries(PROVIDER_SWITCHES.map((name) => [name, ''])),
    ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
  };
}

/**
 * Rewrites the hook settings file of a running seat without launching or closing anything: the
 * command a seat's launch line would install today, written over the file its process already
 * has. The seat keeps the presence binding its process was launched with (`fresh` is forced
 * false, so no successor incarnation is minted), and a seat with no settings file is left as it
 * is rather than gaining one its running process never loaded.
 *
 * A file whose top-level `crossSessionInbound` word does not change keeps its atime and mtime:
 * the send walk compares the file's time with the seat's socket, and a rewrite that only moved
 * command paths must not make a live session look stale (`src/send/inbound.ts`). A file that was
 * wider than 0600 is tightened and declared again, as the writer treats it; a word that changed
 * is a new declaration and its time advances. This file puts the times back itself because this
 * branch's writer does not; the declaration-time lane moves the same rule into `writeSettings`.
 */
export function refreshCliHooks(
  dir: string,
  session: string,
  seats: readonly CliHookSeat[],
  guard?: CommandGuardContext,
  root: string = dirname(dir),
): CliHookRefresh {
  const result: CliHookRefresh = { rewritten: [], unchanged: [], failed: [], kept: [] };
  if (namesRuntimeCopy(ownEntry())) {
    result.refused = 'this run\'s own CLI is a retained runtime copy, which a later install may remove; run the refresh from the installed team';
    return result;
  }
  const planned = plannedCliHooks(dir, session, seats);
  const prior = new Map<string, NonNullable<ReturnType<typeof settingsBefore>>>();
  for (const [seat, path] of Object.entries(planned)) {
    const held = settingsBefore(path);
    if (held !== null) prior.set(seat, held);
  }
  // Only seats with a file are installed for: `installCliHooks` writes every seat it plans, and
  // a file this refresh created would declare a time newer than a running seat's socket.
  const running = seats.filter((seat) => prior.has(seat.name));
  if (running.length === 0) return result;
  // A running seat keeps the route its file was launched with: a refresh that dropped it would let
  // a lower settings file route the token elsewhere when the CLI reloads its settings.
  const landed = installCliHooks(dir, session, running.map((seat) => {
    const text = prior.get(seat.name)!.text;
    const providerEnv = priorProviderEnv(text);
    return { ...seat, fresh: false, claudeRoute: seat.claudeRoute ?? routedSettingsText(text),
      ...(providerEnv === undefined ? {} : { providerEnv }) };
  }), guard, root);
  for (const seat of running) {
    const before = prior.get(seat.name)!;
    const path = landed[seat.name];
    if (path === undefined) {
      result.failed.push(seat.name);
      continue;
    }
    const now = settingsBefore(path);
    if (now === null) {
      result.failed.push(seat.name);
      continue;
    }
    if (now.text === before.text && now.mode === before.mode) {
      result.unchanged.push(seat.name);
      continue;
    }
    result.rewritten.push(seat.name);
    if (before.mode === 0o600 && before.word === now.word) {
      try {
        // The link form: a name swapped for a link between the write and here has its own times
        // set, never the target's. A failed restore leaves the new text in place.
        lutimesSync(path, before.atime, before.mtime);
        result.kept.push(seat.name);
      } catch {
        // The file still holds the new text; only the declaration time moved.
      }
    }
  }
  return result;
}

/** Clears the state file of the seats a run is about to launch: a `working` left by a killed
 *  turn must not outlive its relaunch. The file kept before the session keying is cleared with
 *  it: it answered for every session, and this run launches the seat in one. A seat the run
 *  leaves running keeps its reading, and the next turn's own hook writes the file again. */
export function resetCliHookState(dir: string, session: string, seats: readonly string[]): void {
  for (const seat of seats) {
    for (const path of [cliHookStatePath(dir, session, seat), flatSessionStatePath(dir, session, seat), legacyStatePath(dir, seat)]) {
      if (path === null) continue;
      try {
        unlinkSync(path);
      } catch {
        // Nothing was there, or it is not ours to take: the first prompt writes it again.
      }
    }
  }
}

/** Reads one state file: a regular file of this user's holding
 *  `{"state":"working"|"idle","since":"<ISO>"}`. Null — no file, an unreadable one, another
 *  owner, or a shape this version does not know — so the reading falls through to the screen. */
function readHookFile(path: string): CliHookReading | null {
  const held = lstatOrNull(path);
  if (held === null || !held.isFile() || !mine(held)) return null;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  let text: string;
  try {
    const parts: Buffer[] = [];
    const buffer = Buffer.alloc(4096);
    for (;;) {
      const took = readSync(fd, buffer, 0, buffer.length, null);
      if (took === 0) break;
      parts.push(Buffer.from(buffer.subarray(0, took)));
    }
    text = Buffer.concat(parts).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as { state?: unknown; since?: unknown };
  if ((record.state !== 'working' && record.state !== 'idle') || typeof record.since !== 'string') return null;
  return { state: record.state, since: record.since };
}

/** Moves a state file written before the session keying into the reading session's folder, best
 *  effort: a folder that cannot be made or a move that fails leaves the file where it was, and
 *  the reading stands either way. */
function claimLegacyState(older: string, path: string): void {
  const seatDir = dirname(path);
  const sessionDir = dirname(seatDir);
  const seatStateDir = dirname(sessionDir);
  try {
    for (const folder of [seatStateDir, sessionDir, seatDir]) {
      if (!ensureCliHookFolder(folder, systemFolderOps, 'seat-state folder', { allowSetAside: false }).ok) return;
    }
    renameSync(older, path);
  } catch {
    // The reading has already happened; the file is left for the next reader.
  }
}

/** One seat's state reading, in one session. A seat launched before this layout keeps writing
 *  `seat-state/<session>/<seat>.json` until it restarts, so both that file and
 *  `seat-state/<session>/<seat>/state.json` are read and the newer one wins. Nothing is moved
 *  or deleted: moving the flat file would leave the restarted hook's folder file looking final
 *  while the still-running hook wrote a new flat file. The flat path is dropped in the next
 *  minor, once every seat has restarted on the new hook. A file kept before the session keying
 *  is still claimed into the seat's folder when neither of these two is present. A file that is
 *  present and does not read is final; the older one is never consulted behind it. */
export function readCliHook(dir: string, session: string, seat: string): CliHookReading | null {
  const path = cliHookStatePath(dir, session, seat);
  if (path === null) return null;
  const flat = flatSessionStatePath(dir, session, seat);
  const own = dated(path);
  const previous = dated(flat);
  if (own !== null && previous !== null) return own.mtimeMs >= previous.mtimeMs ? own.reading : previous.reading;
  if (own !== null) return own.reading;
  if (previous !== null) return previous.reading;
  if ((lstatOrNull(path) ?? (flat === null ? null : lstatOrNull(flat))) !== null) return null;
  const older = legacyStatePath(dir, seat);
  if (older === null) return null;
  const inherited = readHookFile(older);
  if (inherited !== null) claimLegacyState(older, path);
  return inherited;
}

/** A state file that reads, with the mtime of the lstat that found it. A missing path or a file
 *  this version does not trust is null, so the other path can still answer. */
function dated(path: string | null): { reading: CliHookReading; mtimeMs: number } | null {
  if (path === null) return null;
  const held = lstatOrNull(path);
  if (held === null || !held.isFile()) return null;
  const reading = readHookFile(path);
  return reading === null ? null : { reading, mtimeMs: held.mtimeMs };
}
