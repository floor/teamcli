import { spawnSync } from 'node:child_process';
import { unnamedSeatNotes } from '../registry/names.ts';
import { permittedEventLegs } from './send.ts';
import { channelUnproven } from '../queue/resend.ts';
import { unreachableAfterRestore } from '../launch/restore-relaunch.ts';
import { socketSuppressed } from '../queue/floor.ts';
import { seatMailDirIn } from '../queue/mail-tree.ts';
import { channelPairNamesRuntimeCopy, channelPairPinsEpoch, channelPairPresent, samePlace } from '../mcp/launch-config.ts';
import { messageKeyState } from '../store/keys.ts';
import { readTeams, teamIdOf } from '../registry/teams.ts';
import { personaCollision, registryIdentityView, type PersonaCollision } from '../comms/identity.ts';
import { spawnProcessToolSync } from '../process-tools-adapter.ts';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { budgetsInForceOf, watchInForceOf } from '../approve/approval.ts';
import { daemonHealth, type DaemonHealth } from '../daemon/health.ts';
import { sendHostLine, sendHostStanding, type SendHostStanding } from '../host/standing.ts';
import { climbTargetGap } from '../watch/status-events.ts';
import { ALARM_PIN_STANDING, outboxStanding } from '../alarms/outbox.ts';
import { daemonStateAlive, readDaemonState } from '../daemon/state.ts';
import { tempFolderRow, type DaemonTempDir, type TempFolderRow } from '../temp-folders.ts';
import { daemonHostsNoWatch, hostedWatchRunning } from '../daemon/watch_display.ts';
import { readArgs } from '../args.ts';
import { callerOf, isOwner, type Caller } from '../caller.ts';
import { checkCommands, type ApprovedCheck } from '../budgets/checks.ts';
import { parseOutput, runCommand, type CheckReading } from '../budgets/run.ts';
import { shownTeamFile } from '../check/team.ts';
import { generalGrantChainNotes, widenedGrantNotes } from '../client/general-grant.ts';
import { staleRegistryRoots, startFolderProblems } from '../client/records.ts';
import { canonicalLanding as showLanding } from '../file/landing.ts';
import { isParseError } from '../file/load.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { migrationText } from '../file/migrate.ts';
import { canonicalLanding, insideTrust, isLegacyTrust } from '../file/paths.ts';
import { isLeadSeat, relaunchRepair } from '../file/sections/lead.ts';
import { declaredModel } from '../file/model.ts';
import type { BudgetAccount, Deprecation, Seat, TeamFile } from '../file/types.ts';
import { HERDR_TESTED, herdrVersion, paneProcesses, paneRead, sessionRunning, agentList, workspaceList, workspacePanes, type HerdrAgent, type PaneProcesses } from '../herdr.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { isLite } from '../lite.ts';
import { verifyAddLobby } from '../lobby/add-gate.ts';
import { verifyLaunchLobby as verifyLobby } from '../lobby/launch-gate.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { launchBinary, launchLineFindings } from '../launch/line.ts';
import { DESKTOP_PIN_GAP, pinMismatch, seatPins } from '../launch/features.ts';
import { seatDesktopControl } from '../launch/desktop-control.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import { lobbyFileOwners, profileFor, shippedLobbyFiles, shippedStartupReads } from '../profiles/index.ts';
import { checkRulesFile, rulesFilePath } from '../launch/rules-file.ts';
import { rulesOf, rulesOriginOf, workSettingsFor, type RulesOrigin } from '../launch/rules.ts';
import { foldersUnsigned, hasRootWord, ROOT_WORD, rootPathUses, rootPathWarning, setRootCommand } from '../file/root-word.ts';
import { overridesInForceOf, quotaWith } from '../profiles/overrides.ts';
import { cliWordList, versionVerdict, type Profile } from '../profiles/profile.ts';
import { extractFolder, isEligible, versionMatches } from '../profiles/trust-answer.ts';
import { holdText, liveHold, readState, type SeatState } from '../state.ts';
import { canShowModel, modelDiffers, seatModel } from '../status/statusline.ts';
import { approvalStanding, LEGACY_LINE, otherMatchingStores, otherStoreNote, type Standing } from '../store/store.ts';
import { readScreen } from '../watch/screen.ts';
import { systemSecretStore, type SecretStore } from '../secrets/store.ts';
import { anthropicClaudeSeat, claudeAuthInForce, claudeTokenSeat, claudeTokenSeats, managedClaudeSettings } from '../settings/claude-auth-policy.ts';
import { CLAUDE_TOKEN_ENTRY } from '../settings/claude-auth.ts';
import { lobbyPath as derivedLobby } from '../worktree/place.ts';

// What `doctor` reads from the machine, so tests can stand in for it.
export type DoctorSources = {
  // What `<binary> --version` prints, or null when the binary can't be run.
  version(binary: string): string | null;
  // Whether a command is an executable on the PATH. A seat's launcher is never run to find out.
  onPath(binary: string): boolean;
  // Whether the owner is logged in to a CLI; null when this version can't tell.
  loggedIn(profile: Profile): boolean | null;
  herdrVersion(): string | null;
  sessionRunning(session: string): boolean | null;
  agentList?(session?: string): HerdrAgent[] | null;
  now(): Date;
  home: string;
  env?: Record<string, string | undefined>;
  getuid?(): number;
  // One approved check's raw stdout, or null when it failed or timed out. Absent: the real
  // runner, the same one the watch uses. The raw bytes are parsed and dropped, never returned.
  runCheck?(path: string): string | null;
  // The approval store's one read, overridable so a test can count it or swap the record
  // after the gate. Absent: the real read.
  standing?(root: string): Standing;
  /** A pane's process identity (its shell and the pids in front). Absent: not read. */
  paneProcesses?(session: string, pane: string): PaneProcesses | null;
  /** A pane's visible text. Absent in a test that does not read panes; the real command reads them. */
  paneText?(session: string, pane: string): string | undefined;
  /** Whether the watch's pid is alive. Absent: a fresh heartbeat is read as running, as before. */
  watchAlive?(pid: number): boolean;
  /** The process's own name, never its arguments. Null when it cannot be read. */
  processComm?(pid: number): string | null;
  /** Whether the session still has this pane. Null when herdr can't say, which says nothing. */
  watchPane?(session: string, pane: string, workspace?: string): boolean | null;
  /** One command's raw answer, both streams — the reads that are not a seat's launcher (a `git`
   *  remote, the Jules CLI). Absent in a test: "could not be run", never consent to touch the
   *  machine. */
  command?(binary: string, args: string[]): CommandRead | null;
  /** The machine daemon's health. Absent: doctor does not probe, and a session with no pane
   *  watch record is still reported missing. */
  daemonHealth?(home: string): Promise<DaemonHealth>;
  /** The temporary folder the running daemon recorded at its start. Absent: the temp-folder row
   *  is not reported, so a test that does not read the machine prints none. */
  daemonTempDir?(home: string): DaemonTempDir;
  /** Whether this machine's send host runs, and why not. Absent: doctor says nothing about it. */
  sendHost?(home: string): Promise<SendHostStanding>;
  /** The temporary folder this process answers (`os.tmpdir()`). Absent: the system's. */
  ownTempDir?(): string;
  /** The entity's secret store, asked only whether it holds an entry by name (never for a value).
   *  Absent: not asked, as a store that holds nothing. */
  secretStore?(entity: string | null): SecretStore | null;
  /** The managed Claude settings found on this machine (`managedClaudeSettings`), or null. Absent:
   *  not looked for, as a machine with none. */
  managedClaudeSettings?(): string | null;
};

/** The running daemon's recorded temp folder, read from its state record. */
export function readDaemonTempDir(home: string): DaemonTempDir {
  const read = readDaemonState(home);
  if (read.kind !== 'ok' || !daemonStateAlive(read.state)) return { kind: 'none' };
  return read.state.tempDir === undefined ? { kind: 'unrecorded' } : { kind: 'recorded', dir: read.state.tempDir };
}

export type CommandRunner = (binary: string, args: string[]) => { status: number | null; stdout: string } | null;

/** A command's status and both streams, as the two `--jules` reads see them: a CLI names the
 *  missing step on standard error as often as on standard output, and the first line it printed
 *  is what the report repeats. */
export type CommandRead = { status: number | null; stdout: string; stderr: string };

export function run(binary: string, args: string[]): { status: number | null; stdout: string } | null {
  hostedCommit('node:child_process.spawnSync');
  // A vendor can trap SIGTERM. A synchronous probe does not return until the child exits,
  // so its deadline must end and reap that child rather than leave the daemon's caller stuck.
  const result = spawnSync(binary, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, killSignal: 'SIGKILL' });
  return result.error ? null : { status: result.status, stdout: result.stdout };
}

/** `run` with standard error kept: the same spawn, both streams, for `--jules`'s two reads. */
export function readCommand(binary: string, args: string[]): CommandRead | null {
  const result = spawnSync(binary, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' });
  return result.error ? null : { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export const realCommandRunner = run;

/** The process's own name: `ps` `comm`, the file name only, never an argument. A name that is
 *  not a single token is unreadable — a path's directory and a command line are not the name. */
export function processComm(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let result;
  try {
    result = spawnProcessToolSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    });
  } catch {
    return null;
  }
  if (result.error || result.status !== 0) return null;
  const base = result.stdout.trim().split('/').pop() ?? '';
  return /^[A-Za-z0-9._+-]+$/.test(base) ? base : null;
}

export function checkLogin(profile: Profile, runner: CommandRunner = run): boolean | null {
  if (!profile.loginCheck) return null;
  // Only the exit code is read: the output names the account.
  const result = runner(profile.binary, [...profile.loginCheck]);
  return result ? result.status === 0 : null;
}

export const realSources: DoctorSources = {
  paneProcesses: (session, pane) => paneProcesses(pane, session),
  version(binary) {
    const result = run(binary, ['--version']);
    return result && result.status === 0 ? result.stdout.trim() : null;
  },
  onPath(binary) {
    const folders = isAbsolute(binary) ? [''] : (process.env.PATH ?? '').split(delimiter).filter(Boolean);
    return folders.some((folder) => {
      try {
        accessSync(folder ? join(folder, binary) : binary, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  },
  loggedIn(profile) {
    return checkLogin(profile, run);
  },
  herdrVersion,
  sessionRunning,
  agentList,
  now: () => new Date(),
  home: homedir(),
  getuid: () => process.getuid?.() ?? 0,
  runCheck: (path) => runCommand(path),
  command: readCommand,
  paneText: (session, pane) => paneRead(pane, 40, session) ?? undefined,
  watchAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  processComm,
  watchPane(session, pane, workspace) {
    const aim = session === 'default' ? undefined : session;
    const id = workspace || pane.split(':')[0];
    if (!id) return null;
    const listed = workspaceList(aim);
    if (listed === null) return null;
    if (!listed.some((item) => item.id === id)) return false;
    const panes = workspacePanes(id, aim);
    if (panes === null) return null;
    return panes.includes(pane);
  },
  daemonHealth,
  daemonTempDir: readDaemonTempDir,
  sendHost: (home) => sendHostStanding(home),
  managedClaudeSettings: () => managedClaudeSettings(),
  secretStore: (entity) => systemSecretStore({ home: homedir(), ...(entity === null || entity === '' ? {} : { entity }) }),
};

export const USAGE =
  "Usage: team doctor [--session <name>] [--file <path>] [--login] [--jules] [--json]\nExits 0 when nothing is missing, 1 when something is missing, 2 when the invocation or team file can't be read.\n";

export type Level = 'ok' | 'warn' | 'miss' | 'note';
export type Finding = {
  level: Level;
  text: string;
  /** A failed process-side version probe, not proof that the terminal host cannot launch it. */
  cliVersionUnavailable?: { binary: string; seats: string[] };
  /** A shared-lobby finding outside this team's scoped tree (another team's seat subfolder):
   *  reported by `team doctor`, never blocking this team's own launch, add, or restart. */
  nonBlocking?: true;
};

// A missing or stale watch is not a reason for `up` to refuse: `up` starts the watch itself.
export function blocksLaunch(finding: Finding): boolean {
  if (finding.level !== 'miss' || finding.nonBlocking === true) return false;
  // A watch with no pane is `up`'s to repair: refusing the launch would make the repair impossible.
  return !finding.text.startsWith('no watch has run')
    && !finding.text.startsWith("the watch's heartbeat")
    && !finding.text.startsWith("the watch's pane is gone")
    && !finding.text.startsWith('the watch ended with its pane')
    // A restored seat's missing reach is repaired by its own restart: it never blocks one.
    && !finding.text.includes(': unreachable after restore: ')
    // A seat missing its computer and browser pins is repaired by its own relaunch.
    && !finding.text.includes(DESKTOP_PIN_GAP);
}

export const doctor: Command = (argv, io) => runDoctor(argv, io, realSources);
export default doctor;

function range(tested: { from: string; to: string }): string {
  return tested.from === tested.to ? tested.from : `${tested.from} to ${tested.to}`;
}

function versionFinding(name: string, printed: string, tested: { from: string; to: string }, cli: boolean): Finding {
  const shown = plainLine(printed);
  const verdict = versionVerdict(shown, tested);
  if (verdict === 'tested') return { level: 'ok', text: plainLine(`${name} ${shown}`) };
  if (verdict === 'unread') return { level: 'warn', text: plainLine(`${name}: its version can't be read from "${shown}"`) };
  // Only a CLI has screens to misread; herdr's version line says just where it sits.
  const tail = cli ? ": its screens are untested with this version; a seat that isn't read at launch is left out, never typed into" : '';
  return { level: 'warn', text: plainLine(`${name} ${shown} is ${verdict} than the tested ${range(tested)}${tail}`) };
}

// The approved bytes rule, as the watch applies it (budgets/checks.ts): a check whose file no
// longer hashes to the approval is not the approved check, and is not run.
function changedSinceApproval(check: ApprovedCheck): boolean {
  try {
    if (!statSync(check.path).isFile()) return true;
    return createHash('sha256').update(readFileSync(check.path)).digest('hex') !== check.hash;
  } catch {
    return true;
  }
}

function checkFindings(standing: Standing, team: TeamFile): Finding[] {
  if (standing.kind !== 'verified') return [];
  const approved = standing.record.approval.checks;
  return checkCommands(budgetsInForceOf(standing, team)).flatMap(({ account }) => {
    const known = approved?.[account];
    if (!known) {
      return [{ level: 'warn' as const, text: `the check for ${account} is unapproved; that account reads unknown` }];
    }
    if (changedSinceApproval(known)) {
      return [{ level: 'warn' as const, text: `the check for ${account} changed after approval and was not run; that account reads unknown` }];
    }
    return [];
  });
}

// The CLIs of the seats that spend an account: its own `account:` when the file names one, its
// vendor otherwise — the gate's resolution.
function clisOf(team: TeamFile, account: string): string[] {
  return team.seats.filter((seat) => (seat.account ?? seat.vendor) === account).map((seat) => seat.cli);
}

function figureOf(reading: CheckReading): string {
  if (reading.kind === 'spend') return `${reading.amount.toFixed(2)} ${reading.currency}`;
  return reading.windows.map((one) => `${one.window} ${one.used}% used`).join(', ');
}

/**
 * The budget checks, one line per account, plus the accounts nothing can read. The checks run
 * the way the watch runs them (RFC 0003 § 5): the approved command's file, hashed again before
 * it runs, in a clean environment with the watch's timeout. The raw output is parsed and
 * dropped — never printed, never logged, never written anywhere. Only the owner's `doctor` runs
 * a check, for the same reason the watch is the owner's: a check reads a vendor home. Any other
 * caller gets the same report without the readings, and the one line that says so.
 */
export function budgetCheckFindings(team: TeamFile, standing: Standing, root: string, sources: DoctorSources, caller: Caller): Finding[] {
  const budgets = budgetsInForceOf(standing, team);
  const findings: Finding[] = [];
  // An account nothing can read: its sources name the status line but no seat of its CLIs
  // ships a quota pattern for it, or they name a check with no command. A file that names a
  // `check` source without a command is refused on read; the guard is for the type, not the file.
  const patterns = overridesInForceOf(standing, team.project, root, sources.home).profiles;
  for (const [name, account] of Object.entries(budgets.accounts)) {
    const noPattern = account.sources.includes('status_line') && !clisOf(team, name).some((cli) => quotaWith(cli, patterns).some((one) => one.account === name));
    const noCommand = account.sources.includes('check') && account.check === null;
    if (noPattern || noCommand) findings.push({ level: 'warn', text: plainLine(`${name}: no pattern can read this account`) });
  }
  const commands = checkCommands(budgets);
  if (!isOwner(caller)) {
    if (commands.length) findings.push({ level: 'note', text: 'the budget checks were not run: only the owner runs them' });
    return findings;
  }
  // A check command is the owner's own privilege: it runs only from a record
  // this machine's key signed, never from bytes the verification refused.
  if (standing.kind !== 'verified') return findings;
  const run = sources.runCheck ?? runCommand;
  const now = sources.now().getTime();
  for (const { account } of commands) {
    const known = standing.record.approval.checks?.[account];
    const entry: BudgetAccount | undefined = budgets.accounts[account];
    // Unapproved and changed checks are said above, and never run.
    if (!known || !entry || changedSinceApproval(known)) continue;
    const text = run(known.path);
    if (text === null) {
      findings.push({ level: 'warn', text: plainLine(`the check for ${account} failed or timed out; that account reads unknown`) });
      continue;
    }
    const reading = parseOutput(entry, text, now);
    findings.push(
      reading
        ? { level: 'ok', text: plainLine(`the check for ${account} reads ${figureOf(reading)}`) }
        : { level: 'warn', text: plainLine(`the check for ${account} broke its output contract; that account reads unknown`) },
    );
  }
  return findings;
}

function overrideFindings(standing: Standing, team: TeamFile, root: string, home: string): Finding[] {
  const report = overridesInForceOf(standing, team.project, root, home);
  // A stored copy is not a gate. A difference against it is not a miss, and doctor does not
  // name the deleted command. A file that cannot be parsed still is.
  return report.problems.map((line): Finding => ({ level: 'miss', text: line }));
}

function approvalFindings(standing: Standing): Finding[] {
  // The live file is the record. "Never approved" and "the file differs" are not misses.
  // A legacy or refused record still names its own case.
  if (standing.kind === 'legacy') return [{ level: 'miss', text: LEGACY_LINE }];
  if (standing.kind === 'refused') return [{ level: 'miss', text: standing.why }];
  return [];
}

/**
 * What doctor says of a Claude Code CLI with no session login, when the team runs Claude Code seats
 * the launch would hand the store's subscription token (`claudeTokenSeat`: on Anthropic, on a line
 * proved to run Claude Code there) and `claude-auth` is `store`. The store holds the entry: an
 * `ok` naming those seats, with a `MISS` for the login still beside it when other Claude seats
 * need one. It holds none: the `MISS` names both fixes, the login and the token a machine with no
 * browser keeps in its store. Null: the plain login line stands alone.
 */
export function claudeNoLoginFindings(team: TeamFile, root: string | undefined, seats: Seat[], sources: DoctorSources, hint: string): Finding[] | null {
  if (root === undefined) return null;
  const eligible = seats.filter((seat) => claudeTokenSeat(seat));
  if (eligible.length === 0) return null;
  if (claudeAuthInForce({ home: sources.home, root, team }) !== 'store') return null;
  // Managed settings stand above a seat's own file and may route it anywhere: the launch withholds
  // the token on such a machine, and this line says why.
  const managed = sources.managedClaudeSettings?.() ?? null;
  if (managed !== null) {
    return [{
      level: 'miss',
      text: `log in to claude-code: \`${hint}\`; the secret store's ${CLAUDE_TOKEN_ENTRY} is withheld on this machine, because its managed Claude settings (${managed}) stand above a seat's own and may route it to another endpoint`,
    }];
  }
  // The launch's own determination: the same seats, the same setting, the same store asked by name.
  const store = sources.secretStore?.(team.entity) ?? null;
  const given = claudeTokenSeats({ home: sources.home, root, team, store, managed });
  if (!eligible.some((seat) => given.has(seat.name))) {
    // The store was never asked for the token: it keeps one file per entity and this team names
    // none. Saying "log in" alone sends the reader after a login that may already be in place.
    if (store?.needsEntity?.() === true) {
      return [{
        level: 'miss',
        text: `this team names no entity, so the system's secret store (one file per entity) cannot be asked for ${CLAUDE_TOKEN_ENTRY}: set the team's entity, or log in to claude-code: \`${hint}\``,
      }];
    }
    return [{
      level: 'miss',
      text: `log in to claude-code: \`${hint}\`; on a machine with no browser, run \`claude setup-token\` and keep the token in the system's secret store as ${CLAUDE_TOKEN_ENTRY}`,
    }];
  }
  const findings: Finding[] = [{
    level: 'ok',
    text: `claude-code: no session login; ${eligible.map((seat) => seat.name).join(', ')} sign in with the secret store's ${CLAUDE_TOKEN_ENTRY} (claude-auth store), held to Anthropic's endpoint by their own settings, with no managed Claude settings file on this machine; store is only for a personal subscription that receives no organization-managed settings (delivered from the servers, they stand above these and cannot be detected here)`,
  }];
  const others = seats.filter((seat) => !eligible.includes(seat) && anthropicClaudeSeat(seat));
  if (others.length > 0) {
    findings.push({ level: 'miss', text: `log in to claude-code: \`${hint}\` (${others.map((seat) => seat.name).join(', ')} take no stored token)` });
  }
  return findings;
}

function cliFindings(cli: string, seats: Seat[], sources: DoctorSources, team?: TeamFile, root?: string): Finding[] {
  const names = seats.map((seat) => seat.name).join(', ');
  const profile = profileFor(cli);
  if (!profile) {
    return [{ level: 'warn', text: `${cli}: no launch profile in this version; \`up\` leaves out ${names}` }];
  }
  const printed = sources.version(profile.binary);
  if (printed === null) {
    return [{
      level: 'miss',
      text: `install \`${profile.binary}\`: it is not on the PATH (${cli}: ${names})`,
      cliVersionUnavailable: { binary: profile.binary, seats: seats.map((seat) => seat.name) },
    }];
  }
  const findings = [versionFinding(profile.binary, printed, profile.tested, true)];
  const loggedIn = sources.loggedIn(profile);
  const noLogin = loggedIn === false && cli === 'claude-code' && team !== undefined ? claudeNoLoginFindings(team, root, seats, sources, profile.loginHint) : null;
  if (noLogin !== null) findings.push(...noLogin);
  else if (loggedIn === false) findings.push({ level: 'miss', text: `log in to ${cli}: \`${profile.loginHint}\`` });
  else if (loggedIn === null)
    findings.push({ level: 'note', text: `${cli}: the login is not checked in this version` });
  else findings.push({ level: 'ok', text: `${cli}: logged in` });

  for (const seat of seats) {
    const named = profile.modelOf(seat.launch);
    if (named === null) {
      const finding = modelFlagFinding(seat, profile);
      if (finding) findings.push(finding);
    } else if (modelDiffers(named, { model: seat.model, version: seat.version })) {
      // The same comparison `team check` and `status` use: a name in another word order, or a
      // version spelled inside the launch's model name, is the model the file declares.
      findings.push({
        level: 'warn',
        text: `${seat.name}: the launch starts ${named.model} ${named.version}, the file says ${declaredModel(seat)}`,
      });
    }
  }
  return findings;
}

// What `doctor` says of a seat whose launch names no model the profile knows. Silence only when
// the running seat will really be checked: the launch runs the CLI's own binary, bare — no path,
// no wrapper in front of it — and the profile's screen can name the model the file declares, so
// `status` and the watch would flag a seat that runs something else. Every other shape names
// what the owner can do: declare `model_from` for a launcher that chooses the model, add a model
// flag, or know that nothing checks the model. The last-used case keeps its warning, whose text
// another change rewords.
export function modelFlagFinding(
  seat: Pick<Seat, 'name' | 'cli' | 'launch' | 'display' | 'model' | 'version' | 'modelFrom'>,
  profile: Pick<Profile, 'binary' | 'lastUsedModel'>,
): Finding | null {
  const declared = declaredModel(seat);
  // The first word that is not a variable assignment: the program the launch runs. Bare — equal
  // to the binary's own name — is the one shape whose model flag is certainly the CLI's own.
  const first = launchBinary(seat.launch) ?? seat.launch.trim().split(/\s+/)[0] ?? '';
  const bare = first === profile.binary;
  const shows = canShowModel(seat);
  if (seat.modelFrom === 'launcher') {
    // The owner wrote the key and approved it: that is what makes a note enough, and the note
    // says the truth for the seat — checked on the running seat, or nothing checks it.
    return shows
      ? { level: 'note', text: plainLine(`${seat.name}: the model is chosen by its launcher; checked on the running seat`) }
      : {
          level: 'note',
          text: plainLine(`${seat.name}: the model is chosen by its launcher (declared in the file); this version can't read ${declared} on this CLI's screen, so nothing checks it`),
        };
  }
  if (bare && profile.lastUsedModel) {
    return { level: 'warn', text: plainLine(`${seat.name}: the launch names no model this version knows; the file says ${declared}`) };
  }
  if (bare) {
    return shows ? null : { level: 'warn', text: plainLine(`${seat.name}: no model flag, and this version can't read ${declared} on this CLI's screen: nothing checks that it runs it`) };
  }
  return {
    level: 'warn',
    text: plainLine(`${seat.name}: the launch runs ${first}, not ${profile.binary}, and names no model: if the launcher chooses the model, say so with model_from: launcher`),
  };
}

// The team's hold, when one stands (`team hold`). A `--` line like the readings around it: a
// hold is intended state, so it counts in nothing and blocks nothing, and a record past its
// `until` reads as no hold at all. The line names the way out, because doctor is where a
// reader goes to ask what is going on.
export function holdFindings(dir: string, sources: DoctorSources): Finding[] {
  const hold = liveHold(readState(dir), sources.now());
  return hold === null ? [] : [{ level: 'note', text: `${holdText(hold)} (\`team hold --release\` clears it)` }];
}

/** The repair a doctor line names for a missing or stale watch, in the doctor's own backquoted
 *  words: the daemon's `--watch` when its reading proves it hosts none. */
function doctorWatchRepair(health: DaemonHealth | null): string {
  return health !== null && daemonHostsNoWatch(health)
    ? 'the machine daemon runs without `--watch`, so no watch runs for any team: the owner runs `team daemon install --watch`, naming again every opt-in the unit runs with (such as `--presence`)'
    : 'run `team daemon status`, or the lead runs `team daemon install`';
}

// `watch` is the watch values in force — the live file's under a verified standing — so a standing
// move the verdict either way.
function watchFindings(
  watch: TeamFile['watch'],
  dir: string,
  root: string,
  session: string,
  running: boolean | null,
  now: Date,
  sources: DoctorSources,
  health: DaemonHealth | null,
): Finding[] {
  const recorded = readState(dir).sessions[session]?.watch;
  if (!running) return [];
  // `up` writes no pane-watch record once the daemon carries the session. The same reading
  // the status note uses: a hosted watch in phase `running` for this session is the watch.
  if (!recorded && health !== null && hostedWatchRunning(health, root, session)) {
    return [{ level: 'ok', text: 'the watch is running in the daemon' }];
  }
  if (!recorded) return [{ level: 'miss', text: `no watch has run for session ${session}: ${doctorWatchRepair(health)}` }];
  const age = (now.getTime() - Date.parse(recorded.heartbeat)) / 1000;
  if (!(age <= 2 * watch.interval)) {
    return [
      {
        level: 'miss',
        text: `the watch's heartbeat is ${Math.round(age / 60)} min old (two intervals are ${(2 * watch.interval) / 60} min): ${doctorWatchRepair(health)}`,
      },
    ];
  }
  // The pane is the one the watch recorded. Herdr not answering is not a missing pane.
  if (recorded.pane && sources.watchPane && sources.watchAlive) {
    const there = sources.watchPane(session, recorded.pane, recorded.workspace);
    if (there === false) {
      if (recorded.pid !== undefined && sources.watchAlive(recorded.pid)) {
        const name = sources.processComm?.(recorded.pid) ?? 'process';
        return [{
          level: 'miss',
          text: `the watch's pane is gone and ${name} (pid ${recorded.pid}) is still running: stop it, then run \`team up\``,
        }];
      }
      return [{ level: 'miss', text: 'the watch ended with its pane: run `team up`' }];
    }
  }
  return [{ level: 'ok', text: 'the watch is running' }];
}

// The session already carries the project, so a seat whose name or label repeats either is a
// warning, never a refusal. One line per seat, naming the field.
export function seatNameFindings(team: TeamFile, session: string): Finding[] {
  const needles = [...new Set([team.project, session].filter((value) => value !== ''))];
  const findings: Finding[] = [];
  for (const seat of team.seats) {
    const hits = (['name', 'label'] as const).map((field) => ({
      field,
      found: needles.filter((needle) => seat[field].toLowerCase().includes(needle.toLowerCase())),
    })).filter((hit) => hit.found.length > 0);
    if (hits.length === 0) continue;
    const same = hits.length === 2 && hits[0]?.found.join('\0') === hits[1]?.found.join('\0');
    const which = same
      ? `its name and its label repeat ${quoted(hits[0]?.found ?? [])}`
      : hits.map((hit) => `its ${hit.field} repeats ${quoted(hit.found)}`).join(' and ');
    findings.push({ level: 'warn', text: plainLine(`${seat.name}: ${which}; the session already carries it`) });
  }
  return findings;
}

function quoted(values: string[]): string {
  return values.map((value) => `"${value}"`).join(' and ');
}

/** A waiting trust dialog, and a trust key already sent. A warn blocks `answer`, not the owner's `up`. */
function trustFindings(team: TeamFile, root: string, dir: string, session: string, sources: DoctorSources): Finding[] {
  if (!sources.paneText) return [];
  const seats = readState(dir).sessions[session]?.seats ?? {};
  const findings: Finding[] = [];
  for (const [name, recorded] of Object.entries(seats)) {
    const waiting = recorded.waiting;
    if (!waiting) continue;
    if (waiting.state === 'trust-sent-recovery') {
      findings.push({ level: 'warn', text: `${name}: trust sent; recovery required; a lead runs team up` });
      continue;
    }
    if (waiting.state === 'question-sent-recovery') {
      findings.push({ level: 'warn', text: `${name}: question sent; recovery required; a lead runs team answer ${name} question` });
      continue;
    }
    if (waiting.state !== 'waiting-owner' || waiting.classification !== 'trust') continue;
    const pane = recorded.pane;
    if (!pane) {
      findings.push({ level: 'warn', text: `${name}: waiting at trust; its pane can't be read` });
      continue;
    }
    const screen = sources.paneText(session, pane);
    if (screen === undefined) {
      findings.push({ level: 'warn', text: `${name}: waiting at trust; its pane can't be read` });
      continue;
    }
    const cli = cliOf(team, name, recorded);
    const profile = cli ? profileFor(cli) : null;
    const kind = profile ? readScreen(profile.cli, screen).kind : 'unknown';
    if (kind !== 'trust') {
      findings.push({ level: 'warn', text: `${name}: waiting at trust; the pane is not the trust dialog` });
      continue;
    }
    findings.push({ level: 'note', text: `${name}: waiting for owner at trust` });
    const printed = profile ? sources.version(profile.binary) : null;
    const inRange = printed && profile
      ? profile.answers.find((item) => versionMatches(item, printed))
      : undefined;
    const eligible = inRange && profile ? isEligible(profile.cli, inRange) : false;
    if (!eligible) findings.push({ level: 'warn', text: `${name}: waiting at trust; this version has no trust answer` });
    if (inRange) {
      const shown = extractFolder(inRange.extract, screen);
      const landed = shown ? showLanding(shown) : null;
      const lobby = showLanding(lobbyOf(sources.home, root, { ...team, session }));
      const project = showLanding(root);
      // A lead may be showing the lobby or the project: both are folders `up` leaves a running
      // lead in. The shown spelling must be that folder itself, not something that only
      // canonicalises to it: `answer` refuses a trailing slash, another case, `//` or `/./`.
      const atLobby = Boolean(landed && lobby && landed === lobby && shown === lobby);
      const atProject = isLeadSeat(team, name) && Boolean(landed && project && landed === project && shown === project);
      if (!atLobby && !atProject) {
        findings.push({ level: 'warn', text: `${name}: waiting at trust; the folder is not the lobby` });
      }
    }
  }
  return findings;
}

// The repair that relaunches one seat `up` leaves as it is: `up` never restarts a ready seat,
// so a line that names `up` alone names a command that skips the seat. For an orchestrator or
// an operator, `team remove <seat> --keep` is a swap: it never marks the lead stopped
// in the file, and it is the owner's or an authorised swapper's; the line still offers the
// whole-team sequence, which every caller of these lines may follow. For every other seat — stop it, keep it in the
// file, add it again: the add launches it fresh, which is what records the process, writes the
// rules file and starts the seat in the team's lobby — or the whole team at once.
export const relaunch = (team: Pick<TeamFile, 'orchestrator' | 'operator'>, name: string): string =>
  relaunchRepair(team, name, 'markdown');

// A seat the state records from a launch that predates the process identity: neither the watch
// nor `status` can tell whether its pane still holds what team launched, and nothing would
// notice a restore. One note per such seat, naming `team register <seat>`: it completes the
// record where the seat stands — the id and the process identity a launch would have written,
// without relaunching anything. A record whose launch wrote the process but not the id draws the
// sibling note: `team seats` shows `-` in its id column, and the same registration writes it. A
// lead's own seat draws neither note: it is the seat reading this line, and the register repair
// is never shown to it. A seat the state doesn't record was not left running by this session,
// and a stopped seat is never started by `up`: neither is told.
function identityFindings(team: TeamFile, dir: string, session: string, sources?: Pick<DoctorSources, 'paneProcesses'>): Finding[] {
  const recorded = readState(dir).sessions[session]?.seats ?? {};
  const findings: Finding[] = [];
  for (const seat of team.seats) {
    const held = recorded[seat.name];
    if (seat.stopped || !held) continue;
    // An orchestrator or an operator is the seat this line is read from: telling it to register
    // its own pane is a whole-team act dressed as a repair, and is never shown.
    if (isLeadSeat(team, seat.name)) continue;
    if (!held.launched) {
      findings.push({
        level: 'note',
        text: `${seat.name}: launched before team recorded its process; run \`team register ${seat.name}\` to record its process`,
      });
      continue;
    }
    if (seat.cli === 'claude-code' && held.pane !== undefined && held.pane_shell === undefined && held.pane_shell_start === undefined) {
      findings.push({ level: 'note', text: `${seat.name}: shell anchors absent; typed pointers require the recorded conversation until relaunch` });
    }
    // The launch recorded the process but not its CLI's start time (a launch before E7b's re-send
    // fix): the watch's typed wake proves the pane by the older check (pane, shell pid and start,
    // a recorded CLI pid in front) until the seat is relaunched, which records the CLI's start.
    if (held.launched.cli_start === undefined) {
      findings.push({
        level: 'note',
        text: `${seat.name}: launched before team recorded its CLI's start time; typed wakes use the older pane proof until it is relaunched`,
      });
    } else if (held.pane !== undefined) {
      // The typed wake's full proof needs every recorded process in front; one that exited (a
      // helper that ended normally) fails it closed, and no typed wake reaches the seat.
      const live = sources?.paneProcesses?.(session, held.pane) ?? null;
      if (live !== null && !held.launched.cli.every((pid) => live.foreground.includes(pid))) {
        findings.push({ level: 'note', text: `${seat.name}: typed proof incomplete: relaunch` });
      }
    }
    // The launch recorded the process and not the seat's id, so the registry row shows `-` where
    // the id goes. `team register` writes the id from the same reads, with nothing relaunched.
    if (held.id === undefined) {
      findings.push({
        level: 'note',
        text: `${seat.name}: launched before team recorded its id; run \`team register ${seat.name}\` to record it`,
      });
    }
  }
  return findings;
}

// The Claude adapter §5: on an E7b-active root, each Claude seat whose channel is not proven,
// with the reason, and each stale piece a relaunch would repair — a checkout pair that names a
// retained daemon runtime copy or pins an `--epoch`, a lead with no pair in its folder, a launch
// line that pins `--resume`. A lead restarts the listed seats. A person's pane takes no
// keys: it is named as waiting. A dark root has nothing here.
/** Whether every `--resume` on the line names the seat's own recorded conversation (the state's
 *  `agent_session`): the resume TeamCLI writes at a restart, never a pin. Unreadable: a pin. */
export function resumesRecordedConversation(launch: string, dir: string, session: string, seat: string): boolean {
  let recorded: string | undefined;
  try {
    recorded = readState(dir).sessions[session]?.seats[seat]?.agent_session;
  } catch {
    return false;
  }
  if (recorded === undefined || recorded === '') return false;
  const named = [...launch.matchAll(/(?:^|\s)--resume(?:=|\s+)(\S+)/g)].map((match) => match[1]!.replace(/^["']|["']$/g, ''));
  return named.length > 0 && named.every((id) => id === recorded);
}

function claudeChannelFindings(team: TeamFile, dir: string, root: string, session: string, home: string, now: Date): Finding[] {
  const findings: Finding[] = [];
  if (!socketSuppressed(root, home)) return findings;
  const key = messageKeyState(home);
  for (const seat of team.seats) {
    if (seat.stopped || seat.cli !== 'claude-code' || seat.webhook !== undefined) continue;
    const dropDir = seatMailDirIn(dir, session, seat.name);
    const reasons: string[] = [];
    const unproven = key.kind !== 'key'
      ? 'no message key'
      : channelUnproven({ dropDir, root, session, seat: seat.name, context: { to: seat.name, root, session, ...(team.orchestrator === '' ? {} : { lead: team.orchestrator }) }, key: key.key, nowMs: now.getTime() });
    if (unproven !== null) reasons.push(unproven);
    const folder = resolve(root, seat.cwd);
    if (samePlace(folder, root)) {
      if (!channelPairPresent(folder, seat.name)) {
        if (isLeadSeat(team, seat.name)) reasons.push('no pair');
      } else {
        if (channelPairNamesRuntimeCopy(folder)) reasons.push('stale pair (a daemon-runtime/ server path)');
        if (channelPairPinsEpoch(folder)) reasons.push('stale pair (a pinned --epoch)');
      }
    }
    // The file's own launch line: a resume a restart adds to the running line is not a pin. A
    // registry-held team file carries the line the last launch ran, so a `--resume` naming the
    // seat's own recorded conversation is TeamCLI's, not the owner's pin.
    if (/(^|\s)--resume(\s|=|$)/.test(seat.launch) && !resumesRecordedConversation(seat.launch, dir, session, seat.name)) reasons.push('a pinned --resume on the launch line');
    // A seat the restore brought back and that is still not reachable past the relaunch's bound
    // (src/launch/restore-relaunch.ts) fails, whatever its pane: it has no working push.
    const unreachable = unreachableAfterRestore(dir, session, seat.name, unproven, now);
    if (unreachable !== null) {
      findings.push({ level: 'miss', text: plainLine(unreachable) });
      continue;
    }
    if (reasons.length === 0) continue;
    // A protected pane takes no pointer: a person's pane, or one whose declared order leaves the
    // `typed` word out (the same answer the watch asks, src/commands/send.ts permittedEventLegs).
    const legs = permittedEventLegs({ dir, root, home, session, seat: seat.name, team, now: () => now });
    if (seat.human === true || legs.pointer !== true) {
      if (unproven !== null) findings.push({ level: 'note', text: plainLine(`${seat.name}: waiting: protected pane, no proven channel`) });
      continue;
    }
    findings.push({ level: 'warn', text: plainLine(`${seat.name}: no proven channel (${reasons.join('; ')}); messages reach it by typed pointer until a lead restarts it`) });
  }
  return findings;
}

// A seat whose own written label persona is a name another seat carries — its nickname or its
// persona, in any registered team: the sender line never prints it (src/comms/identity.ts), and
// the seat reads as its seat name until the label or the other seat changes. One note per seat.
function personaFindings(team: TeamFile, root: string, home: string): Finding[] {
  const findings: Finding[] = [];
  let roster: ReadonlyArray<{ agent: string; seat: string }> = [];
  try {
    roster = readTeams(home)[teamIdOf(root)]?.roster ?? [];
  } catch {
    return findings;
  }
  const view = registryIdentityView(home);
  for (const seat of team.seats) {
    const line = roster.find((entry) => entry.seat === seat.name);
    if (line === undefined) continue;
    let collision: PersonaCollision | null = null;
    try {
      collision = personaCollision(view, line.agent);
    } catch {
      collision = null;
    }
    if (collision === null) continue;
    findings.push({
      level: 'note',
      text: plainLine(`${seat.name}: label persona "${collision.persona}" is another seat's name; messages name it as ${seat.name}`),
    });
  }
  return findings;
}

// A seat recorded as running whose launch line does not carry the one feature set its profile
// pins: the launch that wrote the record predates the pin, or the file names its own feature
// words. Every seat of such a CLI joins one background server, and a front end whose settings
// differ is refused until its owner chooses "run without daemon", which costs the seat the route
// its drops arrive on. The repair is a relaunch, which records the pinned line. The reading is
// the RECORDED launch line in team's own state, never a running process's command line; a
// record that holds no line says unknown rather than a guess. A seat the state does not record
// was not left running by this session and is not named.
//
// The pins follow the seat's `desktop_control` word. A seat on the default (on) is asked for none
// of the pins the setting lifts. A seat set false whose line lacks the computer, browser and
// connector pins is a miss, not a warning: it may be driving the user's apps. It never blocks the
// relaunch that repairs it (`blocksLaunch`).
function featureFindings(team: TeamFile, dir: string, session: string, home?: string, root?: string): Finding[] {
  const recorded = readState(dir).sessions[session]?.seats ?? {};
  const findings: Finding[] = [];
  for (const seat of team.seats) {
    if (seat.stopped) continue;
    const pins = seatPins(profileFor(seat.cli), seatDesktopControl({ team, seat: seat.name, home: home ?? null, ...(root === undefined ? {} : { root }) }));
    if (pins.features.length === 0 && pins.config.length === 0) continue;
    const held = recorded[seat.name];
    if (!held) continue;
    // The line is read through the launch scope: a pin inside a quoted script that runs the CLI
    // is one the CLI reads, and a line that scope cannot decode is reported as unreadable rather
    // than as carrying a pin written after a script the CLI never receives.
    const said = pinMismatch(held.launch_line, pins, held.launch_line === undefined ? undefined : cliWordList(seat.cli, held.launch_line));
    if (said === null) continue;
    findings.push({ level: pins.config.length > 0 ? 'miss' : 'warn', text: `${seat.name}: ${said}; run \`team restart ${seat.name}\`` });
  }
  return findings;
}

// A lead `team remove <lead> --keep` stopped for a swap and nothing started again: the file still
// names it the lead, the state no longer records it running. Said as the swap it is, with the one
// command that ends it, so the gap never reads as a lost orchestrator. A record whose seat runs
// again (an `up` relaunched it) is stale and says nothing.
export function swapFindings(team: TeamFile, dir: string, session: string): Finding[] {
  const current = readState(dir).sessions[session];
  const findings: Finding[] = [];
  for (const [name, swap] of Object.entries(current?.swapping ?? {})) {
    if (current?.seats[name] || !team.seats.some((seat) => seat.name === name)) continue;
    findings.push({ level: 'warn', text: `${name}: stopped for a swap by ${swap.by} at ${swap.at}; run \`team add ${name}\` to start its new agent` });
  }
  return findings;
}

// A seat whose file still carries the "0" init writes before the owner fills the release
// number. The launch no longer stops on it (the model family is still checked), so this is
// information: what the running seat really runs, and the one edit that pins it. Said only
// when the seat is live in a pane whose screen names a model of the declared family. When
// the screen shows another family than the file declares, warn with the mismatch the launch
// check will print, naming the edit to both model and version so the first upgrade edit covers it.
function placeholderVersionFindings(team: TeamFile, dir: string, session: string, sources: DoctorSources): Finding[] {
  if (!sources.paneText) return [];
  const recorded = readState(dir).sessions[session]?.seats ?? {};
  const findings: Finding[] = [];
  for (const seat of team.seats) {
    if (seat.stopped || seat.version !== '0') continue;
    const held = recorded[seat.name];
    if (!held?.pane) continue;
    const screen = sources.paneText(session, held.pane);
    if (screen === undefined) continue;
    const running = seatModel(seat, screen);
    if (!running) continue;
    // A read that only repeats the declaration names no version to write: a provider wrapper's
    // pane without its banner id reads the launcher's declaration, and "write 0" is not advice.
    if (running.model === seat.model && running.version === seat.version) continue;
    if (running.model === seat.model) {
      findings.push({
        level: 'note',
        text:
          `${seat.name}: runs ${running.model} ${running.version}; the file's version "0" is the placeholder init writes — ` +
          `write "${running.version}" into the file`,
      });
    } else {
      findings.push({
        level: 'warn',
        text:
          `${seat.name}: runs ${running.model} ${running.version}; the file says ${seat.model} 0 — ` +
          `write model: "${running.model}" and version: "${running.version}" into the file`,
      });
    }
  }
  return findings;
}

function cliOf(team: TeamFile, name: string, recorded: SeatState): string | null {
  return team.seats.find((seat) => seat.name === name)?.cli
    ?? team.seats.find((seat) => seat.name === recorded.temporary?.like)?.cli
    ?? null;
}

/** The file's deprecated keys as doctor's `the file, line N:` warnings: the message and the
 *  repair `team check` prints. 0.3.5's approve line sent users to `team doctor` for the rest,
 *  so a key that still loads but grants nothing is reported here too. */
function deprecatedFileWarnings(
  deprecations: readonly Deprecation[],
  file: string,
): { line: number; message: string }[] {
  return deprecations.map((deprecation) => ({
    line: deprecation.line,
    message: `${deprecation.message}; repair: ${deprecation.repair.replace('{file}', file)}`,
  }));
}

export function doctorFindings(
  team: TeamFile,
  root: string,
  dir: string,
  session: string,
  sources: DoctorSources,
  warnings: { line: number; message: string }[],
  /** The one read of the approval store, done by the caller — `runDoctor`, `up` or `add`. */
  standing: Standing,
  /** The file whose seats are judged — the live file, or for `add` the team about to run, whose
   *  `stopped` mark is already cleared. */
  approved: TeamFile = team,
  /** The budget-check lines, which only the report runs: `up` and `add` scan, they never run a check. */
  budgetChecks: Finding[] = [],
  /** The per-seat launch-line findings. `up` and `add` hand them in so a seat's own line can leave
   *  that seat out before its workspace is made; the report prints them as they come. */
  launchLines: Finding[] = [],
  /** Registry wording when the team was read from the registry; file wording for a real team.yaml. */
  rulesOrigin: RulesOrigin = 'file',
  /** The daemon health `runDoctor` already probed. Absent for a caller that did not probe:
   *  a missing pane record is then still a miss. */
  health: DaemonHealth | null = null,
  /** Add checks the one new seat; standalone doctor, launch and restart keep the full walk. */
  context?: { adding: { seat: string; cli: string } },
): Finding[] {
  const findings: Finding[] = warnings.map((warning) => ({
    level: 'warn',
    text: `the file, line ${warning.line}: ${warning.message}`,
  }));
  findings.push(...seatNameFindings(team, session));
  // A seat with no name, while the entity hands none out: a note, never a miss.
  findings.push(...unnamedSeatNotes(team, sources.home).map((text): Finding => ({ level: 'note', text })));

  findings.push(
    ...approvalFindings(standing),
    ...otherMatchingStores(root, sources.home).map((name): Finding => ({ level: 'note', text: otherStoreNote(name) })),
    ...overrideFindings(standing, team, root, sources.home),
    ...checkFindings(standing, team),
    ...budgetChecks,
  );
  // The rules file each message seat runs by, checked against the live file's text. A file
  // that differs is warned about, never rewritten here. A stopped seat is not checked: its
  // file is written at the launch that starts it again. The file is written at a delivery,
  // and a delivery happens only at a launch — which `up` skips for a ready seat, so the line
  // names `team reload`, which closes a ready seat and launches the file's line. The check
  // runs only once a record exists, so a folder no launch has delivered to grows no warning.
  if (standing.kind === 'verified') {
    for (const seat of approved.seats) {
      if (seat.stopped || (profileFor(seat.cli)?.rulesMode ?? 'message') !== 'message') continue;
      const path = rulesFilePath(approved.project, root, sources.home, seat.name);
      if (path === null) continue;
      const check = checkRulesFile(path, rulesOf(approved, seat, root, undefined, rulesOrigin, sources.home), rulesOrigin);
      if (!check.ok) findings.push({ level: 'warn', text: `${seat.name}: ${check.what}; run team reload ${seat.name}` });
    }
  }

  const herdr = sources.herdrVersion();
  const running = herdr === null ? null : sources.sessionRunning(session);
  if (herdr === null) findings.push({ level: 'miss', text: 'install herdr: it is not on the PATH' });
  else {
    findings.push(versionFinding('herdr', herdr, HERDR_TESTED, false));
    if (running === null) findings.push({ level: 'miss', text: "herdr doesn't answer" });
    else findings.push({ level: 'note', text: `session ${session} is ${running ? 'running' : 'not running'}` });
  }

  const launched = team.seats.filter((seat) => !seat.stopped);
  for (const cli of new Set(launched.map((seat) => seat.cli))) {
    findings.push(
      ...cliFindings(
        cli,
        launched.filter((seat) => seat.cli === cli),
        sources,
        team,
        root,
      ),
    );
  }

  findings.push(...launchLines);

  findings.push(...identityFindings(team, dir, session, sources));
  findings.push(...swapFindings(team, dir, session));
  findings.push(...placeholderVersionFindings(team, dir, session, sources));
  findings.push(...featureFindings(team, dir, session, sources.home, root));
  findings.push(...personaFindings(team, root, sources.home));
  findings.push(...claudeChannelFindings(team, dir, root, session, sources.home, sources.now()));

  findings.push(...watchFindings(watchInForceOf(standing, team), dir, root, session, running, sources.now(), sources, health));
  findings.push(...trustFindings(team, root, dir, session, sources));

  const lobby = lobbyOf(sources.home, root, { ...team, session });
  // The same walk `up` and `add` use before a launch into the lobby: a path a shipped CLI
  // reads at start is a miss. A file a CLI only writes is named afterwards, so an owner
  // still sees whose lock is sitting in the folder.
  const gateOpts = {
    create: false as const,
    getuid: sources.getuid,
    reads: shippedStartupReads(),
    lobby,
    projectRoot: root,
    lite: isLite({ home: sources.home, root, team, env: sources.env }),
    env: sources.env,
  };
  const gate = context?.adding === undefined
    ? verifyLobby(sources.home, gateOpts)
    : verifyAddLobby(sources.home, { ...gateOpts, ...context.adding });
  if (!gate.ok) {
    if (context?.adding !== undefined) findings.push({ level: 'miss', text: gate.text });
    else {
      const scoped = verifyLobby(sources.home, {
        ...gateOpts,
        seatFolders: team.seats.map((seat) => seat.name),
      });
      if (scoped.ok) {
        findings.push({ level: 'miss', text: gate.text, nonBlocking: true });
      } else {
        findings.push({ level: 'miss', text: gate.text });
        if (scoped.text !== gate.text) findings.push({ level: 'miss', text: scoped.text });
      }
    }
  } else if ('missing' in gate) {
    findings.push({ level: 'ok', text: `the lobby ${lobby}: will be created at the first launch` });
  } else {
    findings.push({ level: 'ok', text: `the lobby ${lobby}: verified` });
    const owners = lobbyFileOwners();
    for (const rel of shippedLobbyFiles()) {
      const full = join(lobby, rel);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const whose = owners.get(rel);
      if (whose !== undefined) findings.push({ level: 'ok', text: `the lobby ${lobby}: ${rel} is ${whose.join("'s and ")}'s` });
    }
  }

  const oldLobby = derivedLobby(team);
  if (oldLobby) {
    const oldLogical = resolve(root, oldLobby);
    let oldStat: { isSymbolicLink(): boolean; isDirectory(): boolean } | null = null;
    let oldReadError: string | null = null;
    try {
      oldStat = lstatSync(oldLogical);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'ENOENT') oldReadError = String(code ?? (err as { message?: string }).message ?? 'unknown');
    }
    if (oldReadError) {
      findings.push({ level: 'warn', text: `the old lobby ${oldLobby}: cannot read ${oldLogical}: ${oldReadError}` });
    } else if (oldStat?.isSymbolicLink()) {
      findings.push({ level: 'warn', text: `the old lobby ${oldLobby}: is a symbolic link; can't tell if it may be removed` });
    } else if (oldStat?.isDirectory()) {
      const landed = canonicalLanding(oldLogical);
      if (landed.error) {
        findings.push({ level: 'warn', text: `the old lobby ${oldLobby}: cannot read ${landed.error.path}: ${landed.error.code}` });
      } else {
        const oldLanding = landed.landing;
        const recordedSeats = Object.entries(readState(dir).sessions[session]?.seats ?? {});
        const getAgents = sources.agentList ?? agentList;
        const liveList = running ? getAgents(session) : null;
        if (!running || liveList === null) {
          findings.push({ level: 'warn', text: `the old lobby ${oldLobby}: can't tell if live seats are using it: ${!running ? 'no session running' : "herdr doesn't answer"}` });
        } else {
          const livePanes = new Set(liveList.map((a) => a.pane));
          const activeSeats = recordedSeats.filter(([, s]) => {
            const isRecovery = s.waiting !== undefined;
            const isLive = Boolean(s.pane && livePanes.has(s.pane));
            return isLive || isRecovery;
          });
          // Where a seat really started. A recorded start_cwd says it. A seat with none is read
          // from the file the way the release before the lobby started it: a worktree-mode seat
          // in cwd "." waited in this old lobby, and every other seat — shared, or with a cwd of
          // its own — started elsewhere, so it never sat in the folder and is not named. A seat
          // the file no longer names is unknown: the line keeps its hold on the folder rather
          // than clear it wrongly.
          const inOld: string[] = [];
          const unknown: string[] = [];
          for (const [name, s] of activeSeats) {
            if (s.start_cwd) {
              // The team's lobby and the project root are not this old folder. A lead recorded
              // in either is not told to move.
              if (s.start_cwd === oldLanding) inOld.push(name);
              continue;
            }
            const declared = team.seats.find((seat) => seat.name === name);
            if (!declared) unknown.push(name);
            else if (declared.mode !== 'shared' && declared.cwd === '.') inOld.push(name);
          }
          if (inOld.length > 0) {
            const who = inOld.length === 1 ? `seat ${inOld[0]} started in it` : `seats ${inOld.join(', ')} started in it`;
            const move = inOld.length === 1
              ? `run ${relaunch(team, inOld[0]!)} to move it into the lobby`
              : inOld.some((name) => isLeadSeat(team, name))
                ? 'run `team down` then `team up` to move them into the lobby (to restart the whole team)'
                : 'run `team remove <seat> --keep` then `team add <seat>` for each to move it into the lobby (or `team down` then `team up` for the whole team)';
            findings.push({ level: 'warn', text: `the old lobby ${oldLobby}: ${who}; ${move}, then remove the folder` });
          } else if (unknown.length > 0) {
            findings.push({
              level: 'warn',
              text: `the old lobby ${oldLobby}: where seat ${unknown.join(', ')} started is not recorded and the file no longer names it; stop it before removing the folder`,
            });
          } else {
            findings.push({ level: 'ok', text: `the old lobby ${oldLobby}: may be removed` });
          }
        }
      }
    }
  }

  for (let index = 0; index < findings.length; index++) {
    const finding = findings[index]!;
    // Sanitize only display text: restore consumes the typed CLI-probe metadata.
    findings[index] = { ...finding, text: plainLine(finding.text) };
  }

  // The legacy note is told only while the file really is legacy: once the owner has written the
  // absolute trust entries, a note that still says "migrate" would name a step already taken.
  if (!team.trust || team.trust.length === 0 || isLegacyTrust(team.trust)) {
    const fromText = oldLobby ? `from ${plainLine(oldLobby)} to ${plainLine(lobby)}` : `to ${plainLine(lobby)}`;
    findings.push({
      level: 'note',
      text: plainText(`the file is legacy: migrate ${fromText} by writing:\n${migrationText({ ...team, session }, root, sources.home)}`),
    });
  }
  return findings;
}

/** The project's `owner/repo` from a github `origin` remote URL, or null — `git@github.com:o/r.git`
 *  and `https://github.com/o/r` (a trailing slash, a `.git` suffix) are the same repository, and any
 *  other host is not one this check can speak about. */
export function githubOrigin(text: string): string | null {
  const value = text.trim().replace(/\/+$/, '');
  const found = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/\s]+)\/([^/\s]+)$/.exec(value);
  if (!found) return null;
  const repo = (found[2] as string).replace(/\.git$/, '');
  return repo === '' ? null : `${found[1]}/${repo}`;
}

/** The first line a failed CLI printed, cleaned for the report: the missing step the CLI itself
 *  names, kept short. Null when it printed nothing this can repeat. */
function saidLine(read: CommandRead): string | null {
  for (const stream of [read.stderr, read.stdout]) {
    const line = stream.split('\n').map((text) => text.trim()).find((text) => text !== '');
    if (line !== undefined) return line.length > 160 ? `${line.slice(0, 157)}...` : line;
  }
  return null;
}

/** A team in an entity whose main team is not registered on this machine: its alarms reach
 *  nobody, because the entity's orchestrator is looked up in this machine's registry only. A team
 *  with no entity, or one that finds its orchestrator here, draws nothing. */
export function climbTargetFindings(home: string, root: string): Finding[] {
  const gap = climbTargetGap(home, root);
  if (gap === null || gap === 'the team names no entity') return [];
  if (gap.startsWith('no main team of the entity')) {
    // Such alarms wait in this machine's alarm outbox for the machine that hosts the
    // entity's orchestrator to pull. The row says how many wait and when they were last read.
    const standing = outboxStanding(home);
    const fetched = standing.lastFetched === null ? 'never fetched' : `last fetched ${standing.lastFetched}`;
    const text = `this team's alarms wait in this machine's alarm outbox for the entity's orchestrator on another machine: ${String(standing.waiting)} waiting, ${fetched}; ${ALARM_PIN_STANDING}`;
    return [{ level: standing.waiting > 0 || standing.lastFetched === null ? 'warn' : 'ok', text: plainLine(text) }];
  }
  return [{ level: 'warn', text: plainLine(`this team's alarms reach nobody: ${gap}; the unread-lead alarm, the prompt escalation, the team-idle notice and a seat notice its lead cannot take climb to the entity's main orchestrator`) }];
}

/** The send host row: `ok` while it answers, `warn` with its own last word while it does not;
 *  nothing when the daemon does not run it. */
export function sendHostFindings(standing: SendHostStanding | null): Finding[] {
  if (standing === null || standing.kind === 'off') return [];
  if (standing.kind === 'running') return [{ level: 'ok', text: 'the send server is running' }];
  return [{ level: 'warn', text: plainLine(sendHostLine(standing)!) }];
}

/** The temp-folder row: the daemon's recorded folder against the seats'. A seat's folder is
 *  this process's own when doctor runs in one of the terminal host's panes, where the seats' own
 *  environment is; otherwise it is the folder a pane `team up` starts gets. Nothing is reported
 *  without a running daemon, or on a source that does not read the daemon's record. */
export function tempFolderFindings(sources: DoctorSources, caller: Caller | null): Finding[] {
  if (sources.daemonTempDir === undefined) return [];
  const inPane = caller !== null && (caller.kind === 'seat' || caller.kind === 'pane');
  const row: TempFolderRow | null = tempFolderRow({
    daemon: sources.daemonTempDir(sources.home),
    home: sources.home,
    ...(inPane ? { measured: sources.ownTempDir?.() ?? tmpdir() } : {}),
  });
  return row === null ? [] : [row];
}

/**
 * `team doctor --jules`: whether the Jules CLI, the owner's Google login, the GitHub link and this
 * project's repository are all in place, and which step is missing when they are not. Two reads —
 * `jules remote list --repo` (the login and the GitHub link answer in its status, the connected
 * repositories in its lines) and `git remote get-url origin` (which repository this project means)
 * — and nothing else: no login, no session, no API key, no write.
 */
export function doctorJulesFindings(root: string, sources: DoctorSources): Finding[] {
  const findings: Finding[] = [];
  if (!sources.onPath('jules')) {
    findings.push({ level: 'miss', text: plainLine("install the Jules CLI: `npm install -g @google/jules` — the owner's step") });
    return findings;
  }
  const answer = sources.command?.('jules', ['remote', 'list', '--repo']) ?? null;
  if (answer === null || answer.status !== 0) {
    // One line names both: the refusal is repeated, never parsed, so which half is missing is the
    // CLI's own line to say. The repair is the same either way.
    findings.push({ level: 'miss', text: plainLine("log in to Jules and link it to GitHub: `jules login` — the owner's step") });
    const said = answer === null ? null : saidLine(answer);
    if (said !== null) findings.push({ level: 'note', text: plainLine(`jules said: ${said}`) });
    return findings;
  }
  findings.push({ level: 'ok', text: plainLine('jules: logged in, with GitHub linked') });
  const origin = sources.command?.('git', ['-C', root, 'remote', 'get-url', 'origin']) ?? null;
  const repo = origin !== null && origin.status === 0 ? githubOrigin(origin.stdout) : null;
  if (repo === null) {
    findings.push({ level: 'note', text: plainLine("the project's github repository was not read from the origin remote") });
    return findings;
  }
  const connected = answer.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (connected.includes(repo)) findings.push({ level: 'ok', text: plainLine(`jules: ${repo} is connected`) });
  else findings.push({ level: 'miss', text: plainLine(`connect ${repo} to Jules: https://jules.google.com — the owner's step`) });
  return findings;
}

export function doctorLoginFindings(team: TeamFile, sources: DoctorSources, root?: string): Finding[] {
  const clis: string[] = [];
  for (const seat of team.seats) {
    if (!clis.includes(seat.cli)) clis.push(seat.cli);
  }
  const findings: Finding[] = [];
  for (const cli of clis) {
    const profile = profileFor(cli);
    if (!profile) {
      findings.push({ level: 'note', text: plainLine(`${cli}: no launch profile in this version`) });
      continue;
    }
    const loggedIn = sources.loggedIn(profile);
    const noLogin = loggedIn === false && cli === 'claude-code'
      ? claudeNoLoginFindings(team, root, team.seats.filter((seat) => seat.cli === cli), sources, profile.loginHint)
      : null;
    if (noLogin !== null) {
      findings.push(...noLogin.map((finding) => ({ ...finding, text: plainLine(finding.text) })));
    } else if (loggedIn === false) {
      findings.push({ level: 'miss', text: plainLine(`log in to ${cli}: \`${profile.loginHint}\``) });
    } else if (loggedIn === null) {
      findings.push({ level: 'note', text: plainLine(`${cli}: the login is not checked in this version`) });
    } else {
      findings.push({ level: 'ok', text: plainLine(`${cli}: logged in`) });
    }
    const seen = sources.version(profile.binary);
    if (seen !== null) {
      const argv = cli === 'codex' ? codexOwnServerArgv('unix://seat.sock') : [];
      for (const verdict of firstRunVerdicts(cli, seen, argv)) {
        findings.push({
          level: verdict.state === 'skipped' ? 'ok' : 'note',
          text: plainLine(firstRunLine(cli, verdict)),
        });
      }
    }
  }
  return findings;
}

import { firstRunLine, firstRunVerdicts, codexOwnServerArgv } from '../launchers/first-run.ts';
import { contextLine, hasJsonFlag, pluralCount, renderFinding, ttyStyle, writeJson, writeJsonError } from '../output/index.ts';
import { NOT_PRETENDED, NOT_PRETENDED_ENTRIES } from '../permissions/must-not-pretend.ts';
import { hostedCommit } from '../host/request-scope.ts';

/**
 * The projects-root findings (src/file/root-word.ts): each value of the team's text that writes
 * this machine's projects root of its entity in full, where `{root}` would read the same on every
 * machine; and the entity's or project's rules that write `{root}` where this machine names no root
 * for the entity, which a seat would read as written. Warnings: none blocks a launch.
 */
export function rootWordFindings(text: string, team: TeamFile, root: string, home: string): Finding[] {
  const findings: Finding[] = rootPathUses(text, home).map((use) => ({
    level: 'warn',
    text: plainLine(`the file, line ${use.line}: ${rootPathWarning(use)}`),
  }));
  const work = workSettingsFor(team, root, home);
  // With no charter the entities file's folders are filled as written: say they are unsigned,
  // wherever a word stands — the team file, the entity's or project's rules, the vault.
  const words = hasRootWord(text) || work?.ruleWords === true || work?.vaultWords === true;
  if (team.entity !== null && words && foldersUnsigned(home)) {
    findings.push({ level: 'warn', text: plainLine(`the team's words ${ROOT_WORD} or {worktrees} are filled on this machine, and it has no owner charter: entity "${team.entity}"'s folders are filled from the entities file as written, bound to no signature; \`team setup\` signs one`) });
  }
  if (work?.vaultProblem !== undefined) findings.push({ level: 'warn', text: plainLine(`${work.vaultProblem}: seats get no vault rule`) });
  if (work !== null && team.entity !== null) {
    const held = [...(work.entityRules ?? []), ...(work.projectRules ?? [])].some(hasRootWord);
    if (held) {
      findings.push({
        level: 'warn',
        text: plainLine(`the entity's or project's rules write ${ROOT_WORD} or {worktrees}, and entity "${team.entity}" names no such folder on this machine: seats read the word as written; run \`${setRootCommand(team.entity)}\``),
      });
    }
  }
  return findings;
}

export async function runDoctor(argv: string[], io: Io, sources: DoctorSources): Promise<number> {
  const out = cleanedIo(io);
  const args = readArgs(argv, ['session', 'file'], ['login', 'jules', 'json']);
  const json = hasJsonFlag(argv);
  if (args.error || args.rest.length) {
    const why = plainText(args.error ?? `unexpected "${args.rest[0]}"`);
    if (json) {
      writeJsonError(io, 'doctor.invocation', why, null);
    } else {
      out.stderr(`team doctor: ${why}\n${USAGE}`);
    }
    // exit: doctor.invocation
    return 2;
  }
  if (args.flags.has('login') && args.flags.has('jules')) {
    // The two focused modes answer different questions and have no meaningful order: asking both
    // is an invocation error, refused before the file or any source is read.
    out.stderr(`team doctor: --login and --jules answer different questions; ask one at a time\n${USAGE}`);
    // exit: doctor.both-modes
    return 2;
  }
  let home: string | undefined;
  try {
    home = sources?.home;
  } catch {
    // Tests may supply a proxy that throws on any read to prove no source was touched before validation.
  }
  const loaded = readTeamConfig(io.cwd, {
    ...(args.values.file ? { file: args.values.file } : {}),
    ...(home ? { home } : {}),
    // The session this run addresses: the placement check reads that session's recorded lobby.
    ...(args.values.session !== undefined ? { session: args.values.session } : {}),
  });
  if (!loaded.ok) {
    if (json) {
      const id = loaded.errors[0]?.message.includes('not inside a git repository')
        ? 'doctor.not-a-repo'
        : loaded.errors.some(isParseError)
          ? 'doctor.file-invalid'
          : 'doctor.file';
      const msg = loaded.errors.map((p) => `${p.line ? `line ${p.line}: ` : ''}${plainText(p.message)}`).join('; ');
      writeJsonError(io, id, msg, null);
    } else {
      for (const problem of loaded.errors) {
        out.stderr(`team doctor: ${problem.line ? `line ${problem.line}: ` : ''}${plainText(problem.message)}\n`);
      }
    }
    // exit: doctor.not-a-repo
    // exit: doctor.file
    // exit: doctor.file-invalid
    return 2;
  }
  const { team, root } = loaded;
  const session = args.values.session ?? team.session;
  // The one read of the approval store: every finding below derives from it.
  const standing = sources.standing?.(root) ?? approvalStanding(root, sources.home);
  const loginOnly = args.flags.has('login');
  const julesOnly = !loginOnly && args.flags.has('jules');
  // A focused report (`--login`, `--jules`) carries only its own findings.
  const focused = loginOnly || julesOnly;
  const health = sources.daemonHealth === undefined || focused ? null : await sources.daemonHealth(sources.home);
  const sendHost = sources.sendHost === undefined || focused ? null : await sources.sendHost(sources.home);
  // The caller is placed once: the budget checks read it, and so does the temp-folder row, which
  // measures a seat's own folder when it runs in one of the terminal host's panes.
  const caller = focused ? null : callerOf(io);
  const findings = loginOnly
    ? doctorLoginFindings(team, sources, root)
    : args.flags.has('jules')
    ? doctorJulesFindings(root, sources)
    : [
        ...doctorFindings(
          team,
          root,
          dirname(loaded.path),
          session,
          sources,
          [
            ...loaded.warnings,
            ...deprecatedFileWarnings(loaded.deprecations ?? [], shownTeamFile(loaded.path, root)),
          ],
          standing,
          undefined,
          budgetCheckFindings(team, standing, root, sources, caller ?? callerOf(io)),
          launchLineFindings({ ...team, session }, root, { onPath: (binary) => sources.onPath(binary), home: sources.home, state: readState(dirname(loaded.path)).sessions[session] }),
          rulesOriginOf(loaded.source),
          health,
        ),
        // Full paths inside the entity's projects root, and rules whose {root} cannot be filled.
        ...rootWordFindings(loaded.text, team, root, sources.home),
        // A seat record whose start folder is no path stops every client send on the machine.
        ...startFolderProblems(root).map((text): Finding => ({ level: 'warn', text: plainLine(text) })),
        // A registry entry whose root is gone stops every client send on the machine too.
        ...staleRegistryRoots(sources.home).map((text): Finding => ({ level: 'warn', text: plainLine(text) })),
        // Each verified general grant's chain, one note, in neither count, blocking nothing.
        ...generalGrantChainNotes(sources.home, sources.now()).map((text): Finding => ({ level: 'note', text })),
        // A wildcard general grant signed before the release that first shipped an op reaches that
        // op without a new approval: one `note` finding per grant, in neither count, blocking nothing.
        ...widenedGrantNotes(sources.home, sources.now()).map((text): Finding => ({ level: 'note', text })),
        // Whether the daemon and the seats keep their temporary files in one folder.
        ...tempFolderFindings(sources, caller),
        // Whether this team's alarms have the entity's orchestrator to climb to on this machine.
        ...climbTargetFindings(sources.home, root),
        // Whether the machine's send host runs, and its own last word when it does not.
        ...sendHostFindings(sendHost),
        // The team's hold, when one stands: the last line before the summary.
        ...holdFindings(dirname(loaded.path), sources),
      ];

  const missing = findings.filter((finding) => finding.level === 'miss').length;
  const warnings = findings.filter((finding) => finding.level === 'warn').length;
  // The same rule `up` and `add` refuse on. A missing watch is `miss` but blocks nothing, so the
  // refusal line is printed only when at least one finding blocks, and counts those. `--jules`
  // findings never reach a launch: `up` and `add` run the full report, which does not read Jules.
  const blockers = julesOnly ? 0 : findings.filter(blocksLaunch).length;

  if (json) {
    writeJson(io, 'team.doctor', {
      format: 1,
      project: plainLine(team.project),
      session: plainLine(session),
      login_only: loginOnly,
      jules_only: julesOnly,
      findings: findings.map((finding) => ({
        level: finding.level,
        text: finding.text,
        blocks_launch: !julesOnly && blocksLaunch(finding),
      })),
      summary: {
        missing,
        warnings,
        blockers,
      },
      ...(focused
        ? {}
        : {
            must_not_pretend: NOT_PRETENDED_ENTRIES.map((entry) => ({
              text: entry.text,
              ref: entry.ref,
            })),
          }),
    });
  } else {
    const style = ttyStyle(io);
    const warnText = pluralCount(warnings, 'warning');
    let summary = `team doctor: ${missing} missing, ${warnText}`;
    if (!missing) summary = `team doctor: nothing missing, ${warnText}`;
    else if (blockers) summary += `: ${blockers} of them block \`up\` and \`add\``;

    const lines: string[] = [];
    if (!focused) lines.push(contextLine(team.project, session));
    for (const finding of findings) lines.push(renderFinding(finding, style, sources.home));
    lines.push(summary);
    if (!focused) lines.push(...NOT_PRETENDED);

    const rendered = `${lines.join('\n')}\n`;
    if (style.enabled) {
      io.stdout(rendered);
    } else {
      out.stdout(rendered);
    }
  }
  // exit: doctor.clear
  // exit: doctor.missing
  return missing ? 1 : 0;
}
