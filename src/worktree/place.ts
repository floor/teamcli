import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { mkdirSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { migrationText } from '../file/migrate.ts';
import { insideTrust, isLegacyTrust, isMigratedTrust, protectedBy } from '../file/paths.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { isLite } from '../lite.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { channelStart, claudeChannelSeat } from '../mcp/launch-config.ts';
import { recordedStartFolder, worktreeOf, type SessionState } from '../state.ts';

// A task name is one path segment. It is also the last segment of the folder and part of the branch.
const TASK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function taskProblem(task: string): string | null {
  if (!TASK_NAME.test(task)) {
    return 'a task name is one segment of letters, digits, ".", "_" and "-", and it starts with a letter or a digit';
  }
  return null;
}

// Fills `{kind}` and `{task}`. Null when a placeholder has no value, or one is left that this command doesn't know.
export function fillPattern(pattern: string, values: Record<string, string | undefined>): string | null {
  let unknown = false;
  const filled = pattern.replace(/\{([^}]*)\}/g, (token, name: string) => {
    const value = values[name];
    if (value === undefined) {
      unknown = true;
      return token;
    }
    return value;
  });
  return unknown ? null : filled;
}

// The lobby: the neutral folder a seat that works in worktrees waits in until a brief names its
// worktree — the folder the worktrees go in, with ".lobby" beside them, so a trust pattern that
// covers the worktrees covers it too. Null when the file names no folder to take a parent from.
export function lobbyPath(team: Pick<TeamFile, 'project' | 'workspace'>): string | null {
  const path = team.workspace.path;
  if (!path) return null;
  const parent = path.split('/').slice(0, -1).join('/').replaceAll('{repo}', team.project) || '.';
  return join(parent, '.lobby');
}

// Where a folder will really land, `root` being the project root: `logical` is the path the file
// names; `real` follows a symlink in an ancestor that already exists. The worktree command tests
// both, and so does a seat's start: a worktrees folder that is a symlink into the project puts the
// lobby — and any folder under it — physically inside the protected checkout.
export function realLanding(root: string, folder: string): { logical: string; real: string } {
  const logical = resolve(root, folder);
  const tail: string[] = [];
  let current = logical;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return { logical, real: logical };
    tail.push(basename(current));
    current = parent;
  }
  return { logical, real: join(realpathSync(current), ...tail.reverse()) };
}

// The protected checkout `folder` is in, in the text and then on disk: `protectedBy` reads the path
// as written, then the folder and the checkouts are resolved — symlinks in the ancestors that exist
// today followed — and tested again, so a folder that is physically inside one is inside it here.
export function protectedLanding(root: string, folder: string, checkouts: readonly string[]): string | null {
  const written = protectedBy(folder, checkouts);
  if (written) return written;
  const real = realLanding(root, folder).real;
  for (const checkout of checkouts) {
    const land = realLanding(root, checkout).real;
    if (real === land || real.startsWith(`${land}${sep}`)) return checkout;
  }
  return null;
}

export type StartFolder = { name: string; cli: string; cwd: string; stopped?: boolean; cwdDefaulted?: true };

/** Resolves a seat's declared or recorded `worktree` relative to the project `root`.
 *  Shared between `src/launch/plan.ts` and `src/file/briefs.ts` so both see the exact same path. */
export function resolveSeatWorktreePath(root: string, worktree: string | undefined): string | undefined {
  if (worktree === undefined || worktree === '') return undefined;
  return isAbsolute(worktree) ? worktree : resolve(root, worktree);
}

export type EffectiveWorktreeSeat = {
  name: string;
  cli?: string;
  cwd?: string;
  cwdDefaulted?: true;
  mode?: 'worktree' | 'shared';
  worktree?: string;
};

/** Collects every effective seat worktree path (including not-yet-created worktrees derived from
 *  `workspace.path` and recorded state worktrees/start folders) and the `workspace.path` parent
 *  folder for one team. Paths are canonicalized through `realLanding` so symlinks in existing
 *  ancestors are resolved even when the leaf directory does not exist yet. */
export function effectiveTeamWorktreePaths(input: {
  root: string;
  project?: string;
  workspaceMode?: 'worktree' | 'shared';
  workspacePath?: string | null;
  seats: readonly EffectiveWorktreeSeat[];
  states?: readonly Pick<SessionState, 'seats' | 'worktrees'>[];
}): { seatWorktrees: string[]; workspaceParents: string[] } {
  const seatWorktrees = new Set<string>();
  const workspaceParents = new Set<string>();
  const addWorktree = (raw: string | undefined): void => {
    if (raw === undefined || raw === '' || raw === '.') return;
    seatWorktrees.add(realLanding(input.root, raw).real);
  };

  const startInputs: StartFolder[] = input.seats.map((seat) => ({
    name: seat.name,
    cli: seat.cli ?? '',
    cwd: seat.cwd ?? '.',
    ...(seat.cwdDefaulted ? { cwdDefaulted: true as const } : {}),
  }));
  for (const state of input.states ?? []) {
    for (const placed of placedStartFolders(startInputs, state)) {
      addWorktree(placed.cwd);
    }
    for (const seatState of Object.values(state.seats ?? {})) {
      addWorktree(recordedStartFolder(seatState));
    }
    for (const wt of Object.values(state.worktrees ?? {})) {
      if (typeof wt.path === 'string') {
        addWorktree(resolveSeatWorktreePath(input.root, wt.path));
      }
    }
  }
  for (const seat of input.seats) {
    addWorktree(seat.cwd);
    addWorktree(resolveSeatWorktreePath(input.root, seat.worktree));
  }

  const wsPath = input.workspacePath ?? null;
  if (wsPath !== null && wsPath !== '') {
    const project = input.project ?? 'project';
    const expandedPattern = wsPath.replaceAll('{repo}', project);
    const parentRaw = expandedPattern.split('/').slice(0, -1).join('/');
    if (parentRaw !== '' && parentRaw !== '.') {
      workspaceParents.add(realLanding(input.root, parentRaw).real);
    }
    for (const seat of input.seats) {
      const mode = seat.mode ?? input.workspaceMode ?? 'worktree';
      if (mode === 'worktree') {
        addWorktree(expandedPattern.replaceAll('{task}', seat.name));
      }
    }
  }

  return {
    seatWorktrees: [...seatWorktrees],
    workspaceParents: [...workspaceParents],
  };
}

/** Occupied start folders come from the placement record, not a later file edit. Worktrees
 *  keyed by task are included too, even when a single-seat add or restart plans no peers. */
export function placedStartFolders(
  seats: readonly StartFolder[], state?: Pick<SessionState, 'seats' | 'worktrees'>,
): StartFolder[] {
  return seats.map(seat => ({ ...seat,
    cwd: recordedStartFolder(state?.seats[seat.name]) ||
      (seat.cwd === '.' || seat.cwdDefaulted === true ? worktreeOf(state, seat.name)?.path : undefined) || seat.cwd,
  }));
}

export type OwnStartFolderInput = {
  cli: string; seat: string; cwd: string; root: string; home: string; lobby: string;
  peers: readonly StartFolder[];
  /** Recorded cwd of a pane whose existing process/workspace will be reused. */
  inPlaceCwd?: string;
  /** Inspect a folder that would be created at launch without creating it now. */
  preview?: boolean;
};

/** Profiles that write their start folder need an explicit own folder, never shared startup
 *  instruction space. Used for Grok's workspace preset and Cursor's project MCP configuration. */
export function ownStartFolderProblem(input: OwnStartFolderInput, beforeWorktreeCreate = false): string | null {
  const repair = 'set the seat cwd to its own worktree or clone, then launch it again';
  let start: string;
  // A seat's own folder inside the team's folder is made when it is missing: it is where the
  // team's seat_folder setting puts a Grok or Cursor seat that names no cwd. Never the team's
  // folder itself, never its state folder, never a path outside it.
  const wanted = resolve(input.root, input.cwd);
  const below = relative(input.root, wanted);
  const canCreate = below !== '' && !below.startsWith('..') && !isAbsolute(below) && below.split(sep)[0] !== '.agents';
  const missing = !existsSync(wanted);
  if (!beforeWorktreeCreate && !input.preview && canCreate && missing) {
    try { mkdirSync(wanted, { recursive: true }); } catch { /* the check below reports it */ }
  }
  try {
    if (missing && (beforeWorktreeCreate || (input.preview && canCreate))) start = realLanding(input.root, wanted).real;
    else {
      start = realpathSync(wanted);
      if (!statSync(start).isDirectory()) throw new Error('not a directory');
    }
  } catch {
    return `${input.cli} needs an existing start folder of its own; ${repair}`;
  }
  if (input.inPlaceCwd !== undefined) {
    try {
      if (realpathSync(resolve(input.root, input.inPlaceCwd)) !== start) {
        return `${input.cli} reused pane starts in another folder; ${repair} in a new workspace`;
      }
    } catch {
      return `${input.cli} reused pane's recorded start folder cannot be verified; ${repair} in a new workspace`;
    }
  }
  const inside = (folder: string, parent: string): boolean => {
    const tail = relative(parent, folder);
    return tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`));
  };
  const projectRoot = realLanding(input.root, '.').real;
  const userHome = realLanding(input.root, input.home).real;
  const lobby = realLanding(input.root, input.lobby).real;
  const teamConfig = realLanding(input.root, join(input.home, '.config', 'team')).real;
  // Granting an ancestor also grants every shared folder below it. A child of the project
  // root can be a seat's own worktree, but no start may contain that root or the shared state.
  if (start === dirname(start) || start === userHome || inside(projectRoot, start) ||
      inside(start, lobby) || inside(lobby, start) ||
      inside(start, teamConfig) || inside(teamConfig, start)) {
    return `${input.cli} cannot start in or grant an ancestor of the shared project root, lobby or team config folder; ${repair}`;
  }
  for (const peer of input.peers) {
    if (peer.name === input.seat) continue;
    // A seat the team file marks stopped runs nothing and holds no start folder. When it is
    // started again, this same check runs for it against every seat that is then standing.
    if (peer.stopped === true) continue;
    const other = realLanding(input.root, peer.cwd).real;
    // A shared-root peer does not claim every worktree below the root. Keep overlap checks
    // for profile-writing peers and for every peer with a separate start folder.
    if (peer.cli !== 'grok' && peer.cli !== 'cursor' && other === projectRoot) continue;
    if (inside(start, other) || inside(other, start)) {
      return `${input.cli} start folder overlaps seat ${peer.name}'s start folder; ${repair}`;
    }
  }
  return null;
}

/** Where a seat starts: the folder it waits in, or why it can't start. */
export type SeatStart = { cwd: string; lobby?: true } | { problem: string; once?: true };

/** Under lite mode, admits a seat cwd outside the project when it is a git worktree of the same
 *  repo located under the same user home — while keeping the protected-checkout guard (never the
 *  project checkout itself) and the never-inside-lobby / team-config rule intact. */
export function liteSameRepoWorktreeUnderHome(cwd: string, root: string, home: string, lobby?: string): boolean {
  const inside = (folder: string, parent: string): boolean => {
    const tail = relative(parent, folder);
    return tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`));
  };
  const target = realLanding(root, cwd).real;
  if (!existsSync(target)) return false;
  const projectRoot = realLanding(root, '.').real;
  const userHome = realLanding(root, home).real;
  const lobbyReal = realLanding(root, lobby ?? join(home, '.config', 'team', 'lobby')).real;
  const teamConfig = realLanding(root, join(home, '.config', 'team')).real;
  // Must stay strictly inside the user's home, never the project checkout itself, and never inside
  // the lobby or team config folder.
  if (target === userHome || !inside(target, userHome)) return false;
  if (target === projectRoot || inside(projectRoot, target)) return false;
  if (inside(target, lobbyReal) || inside(lobbyReal, target)
    || inside(target, teamConfig) || inside(teamConfig, target)) return false;
  // Same 3000 ms bound as src/launch/confinement.ts:65 (decision: cap local git rev-parse).
  const GIT_REV_PARSE_TIMEOUT_MS = 3000;
  const commonGitDir = (dir: string): string | null => {
    try {
      const out = execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: GIT_REV_PARSE_TIMEOUT_MS,
      }).trim();
      if (out === '') return null;
      return realpathSync(resolve(dir, out));
    } catch {
      return null;
    }
  };
  const targetCommon = commonGitDir(target);
  const rootCommon = commonGitDir(projectRoot);
  if (targetCommon === null || rootCommon === null || targetCommon !== rootCommon) return false;
  try {
    const top = execFileSync('git', ['-C', target, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_REV_PARSE_TIMEOUT_MS,
    }).trim();
    if (top === '' || realpathSync(top) === projectRoot) return false;
  } catch {
    return false;
  }
  return true;
}

/** The sentence a cwd outside the project and outside trust used to fail the whole file with.
 *  The file now loads; up, add and check refuse this seat with it, unless a session worktree
 *  record names this seat, carries a branch, and its path is the cwd. */
export function seatCwdRefusal(
  seat: Pick<Seat, 'name' | 'cwd' | 'cwdOutside'>,
  worktrees: SessionState['worktrees'] | undefined,
  root: string,
  opts?: { home?: string; env?: NodeJS.ProcessEnv; lobby?: string },
): string | null {
  if (seat.cwdOutside !== true) return null;
  if (recordedForSeat(worktrees, seat.name, seat.cwd, root)) return null;
  const home = opts?.home ?? homedir();
  const env = opts?.env ?? process.env;
  if (isLite({ home, root, env }) && liteSameRepoWorktreeUnderHome(seat.cwd, root, home, opts?.lobby)) {
    return null;
  }
  return `seat "${seat.name}": cwd "${seat.cwd}" is outside the project and matches no trust path`;
}

/** A `team worktree new` record admits the cwd only when path, branch and seat are all present
 *  and the seat is the one asking. The task key is not the seat. */
function recordedForSeat(
  worktrees: SessionState['worktrees'] | undefined,
  seat: string,
  cwd: string,
  root: string,
): boolean {
  if (worktrees === undefined) return false;
  for (const record of Object.values(worktrees)) {
    if (record.seat !== seat || typeof record.branch !== 'string' || record.branch === '') continue;
    if (!sameRecordedPlace(root, cwd, record.path)) continue;
    return true;
  }
  return false;
}

/** Whether `cwd` and the recorded worktree path are the same folder once both are resolved
 *  from the project root. A path that only looks like a worktree is not this. */
function sameRecordedPlace(root: string, cwd: string, recorded: string): boolean {
  const left = resolve(root, cwd);
  const right = resolve(root, recorded);
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return left === right;
  }
}

// Where a seat starts. The existing placement is decided first: a protected checkout, a lead in
// the project, a lobby seat, and every other refusal. A Claude channel seat whose start was
// accepted then uses its channel folder, except a lead keeps its project cwd. Cursor and Grok
// keep their own branch. In a legacy file, a shared seat starts in its cwd, and a worktree seat
// starts in the old derived lobby.
export function seatStart(
  team: Pick<TeamFile, 'project' | 'session' | 'workspace' | 'trust' | 'seats' | 'entity' | 'lobby' | 'orchestrator' | 'operator'>, seat: Seat, root: string, home: string = homedir(), verifiedLobby?: string, worktree?: string, recorded?: Pick<SessionState, 'seats' | 'worktrees'>, preview = false,
): SeatStart {
  // An omitted Claude channel cwd means the private lobby, including a lead or operator.
  // Check that actual placement instead of a default worktree or implicit project root.
  const placement = claudeChannelSeat(seat) && seat.cwdDefaulted === true && isMigratedTrust(team.trust)
    ? { ...seat, cwd: relative(root, verifiedLobby ?? lobbyOf(home, root, team)) || '.' } : seat;
  const placed = placedSeatStart(team, placement, root, home, verifiedLobby, worktree, recorded, preview);
  if ('problem' in placed || !claudeChannelSeat(seat)) return placed;
  if (!isMigratedTrust(team.trust)) return placed;
  const start = channelStart(seat, root, verifiedLobby ?? lobbyOf(home, root, team), isLeadSeat(team, seat.name));
  if (start === null) return placed;
  return start.lobby ? { cwd: start.cwd, lobby: true } : { cwd: start.cwd };
}

function placedSeatStart(
  team: Pick<TeamFile, 'project' | 'session' | 'workspace' | 'trust' | 'seats' | 'entity' | 'lobby' | 'orchestrator' | 'operator'>, seat: Seat, root: string, home: string, verifiedLobby?: string, worktree?: string, recorded?: Pick<SessionState, 'seats' | 'worktrees'>, preview = false,
): SeatStart {
  if (!team.trust || team.trust.length === 0) {
    const lobby = lobbyOf(home, root, team);
    return {
      problem:
        `the file is legacy: migrate trust to absolute paths including the lobby ${lobby}:\n${migrationText(team, root, home)}`,
      once: true,
    };
  }

  // Grok's preset and Cursor's MCP configuration write the start folder. Both require a
  // folder of the seat's own, including lead seats; neither waits in the shared lobby.
  if (seat.cli === 'grok' || seat.cli === 'cursor') {
    const lobby = verifiedLobby ?? lobbyOf(home, root, team);
    // A fresh workspace can use the seat's recorded worktree. An explicit file cwd still
    // stands and is checked, so naming a lobby is refused rather than silently repaired.
    const cwd = (seat.cwd === '.' || seat.cwdDefaulted === true) && worktree !== undefined ? worktree : seat.cwd;
    const problem = ownStartFolderProblem({ cli: seat.cli, seat: seat.name, cwd, root, home, lobby, peers: placedStartFolders(team.seats, recorded), preview });
    if (problem !== null) return { problem: `seat ${seat.name}: ${problem}` };
    const start = realLanding(root, cwd);
    // A worktree this seat recorded is its own checkout, even when it sits inside a protected one.
    const hit = recordedForSeat(recorded?.worktrees, seat.name, cwd, root)
      ? null
      : protectedLanding(root, relative(root, start.logical), team.workspace.protected);
    if (hit) return { problem: `seat ${seat.name} would start inside the protected checkout ${hit}; set its cwd to its own worktree or clone, then launch it again` };
    return { cwd };
  }

  if (isLegacyTrust(team.trust)) {
    if (seat.mode === 'shared') return { cwd: seat.cwd };
    if (seat.cwd !== '.') {
      const hit = recordedForSeat(recorded?.worktrees, seat.name, seat.cwd, root)
        ? null
        : protectedLanding(root, seat.cwd, team.workspace.protected);
      if (hit) {
        return {
          problem:
            `seat ${seat.name} would start in ${seat.cwd}, inside the protected checkout ${hit}; ` +
            "a seat that isn't `mode: shared` never starts in one",
        };
      }
      return { cwd: seat.cwd };
    }
    const lobby = lobbyPath(team);
    if (lobby === null) {
      return {
        problem: 'a seat that works in worktrees has no lobby to wait in: workspace.path must name the folder {task} goes under',
        once: true,
      };
    }
    const hit = protectedLanding(root, lobby, team.workspace.protected);
    if (hit) {
      return {
        problem:
          `seat ${seat.name} would start in the lobby ${lobby}, inside the protected checkout ${hit}; ` +
          "a seat that isn't `mode: shared` never starts in one",
      };
    }
    if (!insideTrust(lobby, team.trust)) {
      return {
        problem:
          `the lobby ${lobby} matches no trust pattern (${team.trust.join(', ') || 'none'}): ` +
          'add one that covers it',
        once: true,
      };
    }
    return { cwd: lobby, lobby: true };
  }

  if (isMigratedTrust(team.trust)) {
    if (seat.cwd !== '.') {
      const hit = recordedForSeat(recorded?.worktrees, seat.name, seat.cwd, root)
        ? null
        : protectedLanding(root, seat.cwd, team.workspace.protected);
      if (hit) {
        return {
          problem:
            `seat ${seat.name} would start in ${seat.cwd}, inside the protected checkout ${hit}; ` +
            (seat.mode === 'shared'
              ? 'a shared seat never works in a protected checkout'
              : "a seat that isn't `mode: shared` never starts in one"),
        };
      }
    }
    if (team.workspace.path) {
      const folder = team.workspace.path.split('/').slice(0, -1).join('/').replaceAll('{repo}', team.project) || '.';
      const hit = protectedLanding(root, folder, team.workspace.protected);
      if (hit) {
        return {
          problem:
            `seat ${seat.name} workspace would land in ${folder}, inside the protected checkout ${hit}; ` +
            'worktrees never land in a protected checkout',
        };
      }
    }
    // An explicit folder is where this seat starts. `.` falls through: a lead starts in the
    // project, and every other seat waits in the lobby.
    if (seat.cwd !== '.') return { cwd: realLanding(root, seat.cwd).logical };
    // `.` is this project, which is where a lead starts. The check is whether that root
    // physically lands inside some other protected checkout.
    if (isLeadSeat(team, seat.name)) {
      const others = team.workspace.protected.filter((checkout) => checkout !== '.');
      const hit = others.length > 0 ? protectedLanding(root, '.', others) : null;
      if (hit) {
        return {
          problem:
            `seat ${seat.name} would start in the project, inside the protected checkout ${hit}; ` +
            'a lead never starts in one',
        };
      }
      return { cwd: root };
    }
    return { cwd: verifiedLobby ?? lobbyOf(home, root, team), lobby: true };
  }

  return { problem: 'trust configuration is invalid', once: true };
}

// The first name a public project's forbidden_public pattern matches, as "name matches pattern".
export function publicNameHit(team: Pick<TeamFile, 'visibility' | 'identity'>, names: string[]): string | null {
  if (team.visibility !== 'public') return null;
  for (const source of team.identity.forbiddenPublic) {
    let regex: RegExp;
    try {
      regex = new RegExp(source);
    } catch (error) {
      return `forbidden_public pattern ${JSON.stringify(source)} is not a regular expression: ${(error as Error).message}`;
    }
    for (const name of names) {
      if (regex.test(name)) return `${JSON.stringify(name)} matches forbidden_public ${JSON.stringify(source)}`;
    }
  }
  return null;
}
