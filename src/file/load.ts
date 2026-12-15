import { traceBeatWork } from '../diagnostics/beat-work.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { syncChildTimeout } from '../child.ts';
import { lobbyWorktreesDir, type FsReader } from '../lobby/gate.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { protectedLanding } from '../worktree/place.ts';
import { canonicalLanding, fixedFolder, isLegacyTrust, isMigratedTrust } from './paths.ts';
import type { LoadResult, Problem, TeamFile } from './types.ts';
import { validateTeamFile } from './validate.ts';
import { insideEntityWorktrees } from './seat-worktree.ts';
import { readPolicyChain } from '../policy/sources.ts';
import { fileDeclaresWorkspaceMode, resolveWorkSettings } from '../policy/work-settings.ts';
import { ofTeam as projectOfTeam } from '../registry/projects.ts';
import { readStoredTeamConfig, TeamConfigStoreError, teamConfigRecordPath } from '../registry/team-config-store.ts';
import { readTeams, teamIdOf } from '../registry/teams.ts';
import { listedTeam, withRecordedSession } from './recorded-session.ts';
import { noteRegistryRead, resolveTeamConfigSource } from './team-config.ts';
import { currentRunMemo } from '../run-memo.ts';

export const TEAM_FILE = '.agents/team.yaml';

export const NOT_A_REPO = 'not inside a git repository: run team from a project, or pass --file';

// The no-repository refusal when `.agents` or `team.yaml` is a link. The link is not followed.
// `--file` still opens the path it names.
export const LINK_NOT_FOLLOWED = `${NOT_A_REPO}: a link was found and not followed`;

// The same refusal for a command whose options have no `--file`: the shared sentence ends by
// offering one, and a command that takes none cannot keep it.
export const NOT_A_REPO_NO_FILE = 'not inside a git repository: run team from a project';

/** `message` with the `--file` offer removed when it is the no-repository refusal, unchanged
 *  otherwise. A command that takes no `--file` prints this instead of the shared sentence. */
export function withoutFileOffer(message: string): string {
  return message.replace(NOT_A_REPO, NOT_A_REPO_NO_FILE);
}

/**
 * Whether a `loadTeamFile` / `currentTeam` problem is a line-attributed parse/validation error
 * (`problem.line > 0`, mapped to `*.file-invalid`) rather than an unparsed file-locate/read
 * problem (`problem.line === 0`, mapped to `*.not-a-repo` or `*.file`).
 */
export function isParseError(problem: Problem): boolean {
  return problem.line > 0;
}

/**
 * Whether a `loadTeamFile` / `currentTeam` problem is the no-repository refusal — no checkout
 * names this folder and no plain team root stands in it (a link found instead of one included) —
 * rather than an unreadable or invalid team file. The shared sentence offers `--file`; a command
 * that takes none prints `withoutFileOffer(problem.message)`.
 */
export function isNoRepository(problem: Problem): boolean {
  return problem.line === 0 && problem.message.startsWith(NOT_A_REPO);
}

// The team file in a folder that is not a git repository. The folder the process was given is
// resolved first: when that path is itself a link, the real directory is the folder (the shell
// chose it). Inside it, `.agents` must be a real directory and `team.yaml` a real file. A link at
// either is not opened. `null` is the ordinary miss (nothing there); `'link'` is a link standing
// where the file would be.
/** A seat's own folder, `<root>/worktrees/<project>/<team>/<seat>` (the seat_folder default), is
 *  read as `<root>`'s team: a seat started there runs `team` commands that find their team from
 *  the folder (2026-11-12: a seat moved there could not read its inbox). Only when the shape is
 *  exact and the team agrees with it: `<project>` and `<team>` are that team's own, and `<seat>` is
 *  one of its seats (review finding, 2026-11-12). No other parent is walked. */
function seatFolderTeam(cwd: string): { root: string; path: string } | 'link' | null {
  const shape = seatFolderShape(cwd);
  if (shape === null) return null;
  const plain = plainFolderTeam(shape.root);
  if (plain === null || plain === 'link') return plain;
  let text: string;
  try {
    text = readFileSync(plain.path, 'utf8');
  } catch {
    return null;
  }
  return teamOwnsSeatFolder(text, shape) ? plain : null;
}

type SeatFolderShape = { root: string; project: string; team: string; seat: string };

/** The four segments of a seat folder path, or null for any other shape. */
function seatFolderShape(cwd: string): SeatFolderShape | null {
  let here: string;
  try {
    here = realpathSync(cwd);
  } catch {
    return null;
  }
  const teamDir = dirname(here);
  const projectDir = dirname(teamDir);
  const worktrees = dirname(projectDir);
  if (basename(worktrees) !== 'worktrees') return null;
  return { root: dirname(worktrees), project: basename(projectDir), team: basename(teamDir), seat: basename(here) };
}

/** Whether the team this text defines owns that seat folder: its project (in_project, else the
 *  team's project) and team name are the middle segments, and the leaf names one of its seats. */
function teamOwnsSeatFolder(text: string, shape: SeatFolderShape): boolean {
  const checked = validateWithWorkspaceMode(text, shape.root, {});
  if (!checked.ok) return false;
  const team = checked.team;
  return team.project === shape.team && (team.inProject ?? team.project) === shape.project
    && team.seats.some((seat) => seat.name === shape.seat);
}

/** The team root of a seat's own folder for the registry: the same exact shape and the same
 *  agreement as seatFolderTeam, judged on the registry's record of that root (a team whose
 *  `.agents/team.yaml` was migrated away still has one), or else on its own team file. */
function seatFolderRoot(cwd: string, home: string): string | null {
  const shape = seatFolderShape(cwd);
  if (shape === null) return null;
  let stored;
  try {
    stored = readStoredTeamConfig(home, teamIdOf(shape.root));
  } catch {
    return null;
  }
  if (stored !== null) return teamOwnsSeatFolder(stored.text, shape) ? shape.root : null;
  return seatFolderTeam(cwd) !== null ? shape.root : null;
}

/** When `cwd` is a declared seat's lobby folder (`<lobby>/<seat>`), resolve that seat's team
 *  root from the registry. Returns null when no unique registered team owns `<lobby>` and
 *  declares `<seat>`. Never called when `cwd` is inside a git checkout (`findRoot` runs first). */
function lobbySeatRoot(cwd: string, home: string): string | null {
  let here: string;
  try {
    here = realpathSync(cwd);
  } catch {
    return null;
  }
  const parentLobby = dirname(here);
  const seatName = basename(here);
  if (!seatName || seatName === '.' || seatName === '..') return null;
  let teams: ReturnType<typeof readTeams>;
  try {
    teams = readTeams(home);
  } catch {
    return null;
  }
  const matches: string[] = [];
  for (const record of Object.values(teams)) {
    const lobbyPaths = new Set<string>();
    if (typeof record.lobby === 'string' && record.lobby !== '') lobbyPaths.add(realOrResolved(record.lobby));
    for (const value of Object.values(record.lobbies ?? {})) {
      if (typeof value === 'string' && value !== '') lobbyPaths.add(realOrResolved(value));
    }
    if (!lobbyPaths.has(parentLobby)) continue;
    let declaresSeat = Array.isArray(record.roster) && record.roster.some((entry) => entry.seat === seatName);
    if (!declaresSeat) {
      try {
        const stored = readStoredTeamConfig(home, teamIdOf(record.root));
        const text = stored?.text ?? (existsSync(join(record.root, TEAM_FILE)) ? readFileSync(join(record.root, TEAM_FILE), 'utf8') : null);
        if (text !== null) {
          const checked = validateWithWorkspaceMode(text, record.root, {});
          if (checked.ok) declaresSeat = checked.team.seats.some((s) => s.name === seatName);
        }
      } catch { /* ignore unreadable candidate */ }
    }
    if (declaresSeat) matches.push(record.root);
  }
  return matches.length === 1 ? matches[0]! : null;
}

function lobbySeatTeam(cwd: string, home: string): { root: string; path: string } | null {
  const root = lobbySeatRoot(cwd, home);
  if (root === null) return null;
  const path = join(root, TEAM_FILE);
  return existsSync(path) ? { root, path } : null;
}

function plainFolderTeam(cwd: string): { root: string; path: string } | 'link' | null {
  let here: string;
  try {
    lstatSync(cwd);
    here = realpathSync(cwd);
  } catch {
    return null;
  }
  const agents = join(here, '.agents');
  let agentsStat: Stats;
  try {
    agentsStat = lstatSync(agents);
  } catch {
    return null;
  }
  if (agentsStat.isSymbolicLink()) return 'link';
  if (!agentsStat.isDirectory()) return null;
  const file = join(agents, 'team.yaml');
  let fileStat: Stats;
  try {
    fileStat = lstatSync(file);
  } catch {
    return null;
  }
  if (fileStat.isSymbolicLink()) return 'link';
  if (!fileStat.isFile()) return null;
  return { root: here, path: file };
}

// The project's root: the main checkout, found through git's common directory, so a command run
// in a subfolder or in a linked worktree reads the same `.agents/`.
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** A long-lived process's own memory of the roots git named: the machine daemon and its children
 *  read the same dozen checkouts on every beat, and each read was a synchronous `git` child on
 *  the one event loop (2026-11-15: 14 reads, up to 12.9 s, inside one endpoint refresh under
 *  load). Only a found root is kept, and a hit stands only while its binding reads the same
 *  (`gitWitness`); a folder git did not place is asked again every time, as before. A CLI run
 *  never holds one: its per-run memo covers it. */
type HeldGitRoot = { root: string; common: string; at: number; binding: string };

/** One path's identity, read with lstat alone; `-` when nothing is there, null on any other
 *  failure. A `.git` directory is judged by device and inode only (git rewrites its contents on
 *  ordinary reads; a moved or recloned repository is a new directory). A `.git` file is a
 *  worktree's one-line pointer, and its words are part of it, since a replaced file can reuse an
 *  inode and a size. */
function pathId(path: string, pointer: boolean): string | null {
  try {
    const st = lstatSync(path);
    const kind = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f';
    const base = `${kind}:${String(st.dev)}:${String(st.ino)}`;
    if (!pointer || kind !== 'f') return base;
    const words = st.size <= 4096 ? readFileSync(path, 'utf8') : '';
    return `${base}:${String(st.mtimeMs)}:${String(st.size)}:${words}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '-' : null;
  }
}

type GitWitness = { text: string; bound: { level: string; kind: 'd' | 'f' | 'l' } | null };

/** Everything git's answer for `key` can depend on in the tree, read without git: the folder's
 *  real path and inode, and every `.git` entry (or its absence) from that folder up to the
 *  filesystem's top. A folder or worktree replaced at the same path, or a repository initialised
 *  anywhere above the folder, reads differently. `bound` is the nearest `.git` entry: the one
 *  git binds the folder to. Null when any part cannot be read. */
function gitWitness(key: string): GitWitness | null {
  const real = realOrResolved(key);
  const folder = pathId(real, false);
  if (folder === null || folder === '-') return null;
  const parts = [`${real}=${folder}`];
  let bound: GitWitness['bound'] = null;
  let at = real;
  for (let depth = 0; depth < 256; depth++) {
    const entry = pathId(join(at, '.git'), true);
    if (entry === null) return null;
    parts.push(entry);
    if (bound === null && entry !== '-') bound = { level: at, kind: entry[0] as 'd' | 'f' | 'l' };
    const up = dirname(at);
    if (up === at) return { text: parts.join('|'), bound };
    at = up;
  }
  return null;
}

/** Whether git's common directory is the one the nearest `.git` entry names: the directory
 *  itself, or the `commondir` of the worktree folder a pointer file names. Anything else (a link,
 *  an unreadable pointer, an environment that steered git elsewhere) is not held. */
function witnessAgrees(witness: GitWitness, common: string): boolean {
  const bound = witness.bound;
  if (bound === null) return false;
  const named = realOrResolved(common);
  const dotGit = join(bound.level, '.git');
  if (bound.kind === 'd') return realOrResolved(dotGit) === named;
  if (bound.kind !== 'f') return false;
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    if (pointer === undefined) return false;
    const gitdir = resolve(bound.level, pointer);
    let shared = gitdir;
    try {
      shared = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    return realOrResolved(shared) === named;
  } catch {
    return false;
  }
}

/** The held binding: the witness and the common directory's own identity. */
function heldBinding(witness: GitWitness | null, common: string): string | null {
  if (witness === null) return null;
  const shared = pathId(common, false);
  if (shared === null || shared === '-') return null;
  return `${witness.text}|${shared}`;
}

type GitRootHold = { entries: Map<string, HeldGitRoot>; ttlMs: number; now: () => number; holders: number };
let gitRootHold: GitRootHold | null = null;

/** How many times this process has started git for a root: what a test reads to tell an answer
 *  the hold gave from one git gave. */
let gitRootReads = 0;
export function gitRootReadCount(): number {
  return gitRootReads;
}

/** A test's seam between git's answer and the second witness; null outside a test. */
let gitAnsweredHook: ((cwd: string) => void) | null = null;
export function setGitAnsweredHook(hook: ((cwd: string) => void) | null): void {
  gitAnsweredHook = hook;
}

/** How long a held root stands before git is asked again, and how many folders are held. */
export const HELD_GIT_ROOT_MS = 10 * 60_000;
export const HELD_GIT_ROOT_LIMIT = 512;

/** Keeps the roots git names for this process until the returned release runs. Nested holds share
 *  one memory; the last release drops it. */
export function holdGitRoots(options: { ttlMs?: number; now?: () => number } = {}): () => void {
  if (gitRootHold === null) {
    gitRootHold = { entries: new Map(), ttlMs: options.ttlMs ?? HELD_GIT_ROOT_MS, now: options.now ?? Date.now, holders: 0 };
  }
  const hold = gitRootHold;
  hold.holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    hold.holders -= 1;
    if (hold.holders <= 0 && gitRootHold === hold) gitRootHold = null;
  };
}

/** The inputs, besides the folder and its files, that decide which root git names: the program
 *  `PATH` finds, the configuration `HOME` and `XDG_CONFIG_HOME` select, and every `GIT_*`
 *  variable. A held root is reused only by a run whose inputs digest the same, so a process that
 *  serves runs with different environments (the warm send host) never answers one run with a
 *  root git gave another. Exported for tests. */
export function gitEnvDigest(env: Record<string, string | undefined> = process.env): string {
  const parts: string[] = [];
  for (const name of ['PATH', 'HOME', 'XDG_CONFIG_HOME']) parts.push(`${name}=${env[name] ?? '\u0000unset'}`);
  for (const name of Object.keys(env).filter((key) => key.startsWith('GIT_')).sort()) parts.push(`${name}=${env[name] ?? ''}`);
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

function heldGitRoot(holdKey: string, key: string): string | undefined {
  const hold = gitRootHold;
  if (hold === null) return undefined;
  const held = hold.entries.get(holdKey);
  if (held === undefined) return undefined;
  if (held.root === '') {
    // A held "no repository": it stands while the folder and every `.git` absence above it read
    // the same (keepNoRoot), within the same time bound.
    const now = gitWitness(key);
    if (hold.now() - held.at >= hold.ttlMs || now === null || now.bound !== null || now.text !== held.binding) {
      hold.entries.delete(holdKey);
      return undefined;
    }
    return '';
  }
  if (hold.now() - held.at >= hold.ttlMs || heldBinding(gitWitness(key), held.common) !== held.binding) {
    hold.entries.delete(holdKey);
    return undefined;
  }
  return held.root;
}

/** Holds git's answer only when one stable binding produced it: the witness read before git ran
 *  and the one read after it are the same, and the nearest `.git` entry names the common
 *  directory git answered. A change while git ran leaves its answer unheld, never paired with a
 *  later tree. */
function keepGitRoot(holdKey: string, key: string, before: GitWitness | null, root: string, common: string): void {
  const hold = gitRootHold;
  if (hold === null || before === null) return;
  const after = gitWitness(key);
  if (after === null || after.text !== before.text || !witnessAgrees(after, common)) return;
  const binding = heldBinding(after, common);
  if (binding === null) return;
  if (!hold.entries.has(holdKey) && hold.entries.size >= HELD_GIT_ROOT_LIMIT) {
    const oldest = hold.entries.keys().next();
    if (oldest.done !== true) hold.entries.delete(oldest.value);
  }
  hold.entries.set(holdKey, { root, common, at: hold.now(), binding });
}

export function findRoot(cwd: string): string | null {
  const memo = currentRunMemo();
  const key = resolve(cwd);
  if (memo !== null) {
    const cached = memo.gitRoots.get(key);
    if (cached !== undefined) return cached === '' ? null : cached;
  }
  const holdKey = gitRootHold === null ? key : `${gitEnvDigest()}\u0000${key}`;
  const held = heldGitRoot(holdKey, key);
  if (held !== undefined) {
    memo?.gitRoots.set(key, held);
    return held === '' ? null : held;
  }
  const before = gitRootHold === null ? null : gitWitness(key);
  gitRootReads += 1;
  try {
    const common = traceBeatWork('git root read (sync)', () => execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: syncChildTimeout(5_000),
    })).trim();
    const root = common ? dirname(common) : null;
    if (root !== null && gitRootHold !== null) {
      gitAnsweredHook?.(cwd);
      keepGitRoot(holdKey, key, before, root, common);
    }
    if (memo !== null) {
      memo.gitRoots.set(key, root ?? '');
      if (root !== null) {
        memo.gitRoots.set(root, root);
        memo.gitRoots.set(resolve(root), root);
      }
    }
    return root;
  } catch (error) {
    if (gitRootHold !== null) keepNoRoot(holdKey, key, before, error);
    memo?.gitRoots.set(key, '');
    return null;
  }
}

/** Variables that move git's repository discovery away from the folder it runs in. */
const REPOSITORY_LOCATION_VARIABLES = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
] as const;

/** Holds git's "not a repository" answer for a folder with no `.git` entry anywhere above it,
 *  read the same before and after git ran, and only when git itself said so (exit status 128): a
 *  timeout or a missing git is never held. The entry sits in the run's git-environment partition
 *  (`gitEnvDigest`), like a found root, so a run with another `GIT_DIR` asks git itself. A
 *  long-lived process (the daemon, the warm send host) then stops starting a git child for a
 *  folder such as a team home that is not a checkout. */
function keepNoRoot(holdKey: string, key: string, before: GitWitness | null, error: unknown): void {
  const hold = gitRootHold;
  if (hold === null || before === null || before.bound !== null) return;
  // Only ordinary discovery from the folder is witnessed: a variable that points git at a
  // repository elsewhere (or bounds its search) names files the folder witness never sees, so a
  // "no repository" answer under one is asked again every time.
  if (REPOSITORY_LOCATION_VARIABLES.some((name) => process.env[name] !== undefined)) return;
  if ((error as { status?: unknown } | null)?.status !== 128) return;
  const after = gitWitness(key);
  if (after === null || after.bound !== null || after.text !== before.text) return;
  if (!hold.entries.has(holdKey) && hold.entries.size >= HELD_GIT_ROOT_LIMIT) {
    const oldest = hold.entries.keys().next();
    if (oldest.done !== true) hold.entries.delete(oldest.value);
  }
  hold.entries.set(holdKey, { root: '', common: '', at: hold.now(), binding: after.text });
}

/** Said once, on a read that had to use the team file because the registry holds no config record. */
export const FILE_FALLBACK_LISTED =
  'the registry lists this team but holds no config record yet, so .agents/team.yaml was read; run `team migrate` to import it, then edit the team with `team config`';

/** The same sentence when the registry does not list the root either. */
export const FILE_FALLBACK_UNLISTED =
  'no team config record exists yet, so .agents/team.yaml was read; run `team migrate` to import it, then edit the team with `team config`';

export type LoadTeamFileOptions = {
  file?: string;
  home?: string;
  checkOnly?: boolean;
  /** A non-launching mail or repair read does not interpret the configured worktree landing. */
  skipWorktreeLanding?: true;
  fs?: FsReader;
  session?: string;
  /** This read's source. Absent: the `team-config.source` resolution (registry by default). */
  source?: 'registry' | 'file';
  /** `keep` reads `{root}` and `{worktrees}` it cannot fill as written, refusing nothing: the
   *  reads of `team down` and `team status`, which stop and show a team, never launch one. */
  unfilled?: 'strict' | 'keep';
  env?: Record<string, string | undefined>;
};

// Finds, reads and validates the team. The registry's config record is the definition. The team
// file is read only when that record does not exist — and then one sentence says so — or when
// the caller names a file (`--file`, a snapshot, `team migrate`).
export function loadTeamFile(cwd: string, options: LoadTeamFileOptions = {}): LoadResult {
  if (options.file !== undefined) return readTeamYaml(cwd, options);
  const source = options.source ?? configSource(options);
  if (typeof source !== 'string') return source;
  if (source === 'file') return readTeamYaml(cwd, options);
  return readRegistryThenFile(cwd, options);
}

/**
 * The team file a launch names to the CLI it starts: the file the launch read, when it read one.
 * A registry read carries a path for a file that need not exist — `team init` writes only the
 * record, and `team migrate` moves `.agents/team.yaml` away — so a registry-sourced load names no
 * file, and everything downstream resolves the team from the registry instead. A file read (a
 * named `--file`, or a root the registry holds no record for) names the file it actually read.
 * The question is put to anything carrying the read's own marks, so the commands' remembered read
 * (`Current`), which has no text, answers it as a load does.
 */
export function launchTeamFile(
  loaded: { ok: true; path?: string; source?: 'registry' | 'team-file' } | { ok: false },
): string | undefined {
  return loaded.ok && loaded.source === 'team-file' ? loaded.path : undefined;
}

function configSource(options: LoadTeamFileOptions): 'registry' | 'file' | LoadResult {
  const resolved = resolveTeamConfigSource({
    ...(options.home !== undefined ? { home: options.home } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  if (!resolved.ok) return { ok: false, errors: [{ line: 0, message: resolved.message }] };
  return resolved.source;
}

function readRegistryThenFile(cwd: string, options: LoadTeamFileOptions): LoadResult {
  const home = options.home ?? homedir();
  // A checkout's team is the git root's. A folder that is not a repository is its own root, the
  // same root `team migrate` imports: the registry is still looked up there, and only a folder
  // with no record falls through to the plain team file.
  const found = findRoot(cwd);
  // A seat's own folder (`<root>/worktrees/<project>/<team>/<seat>`) or declared lobby folder
  // (`<lobby>/<seat>`) resolves to its team root from the registry.
  const seatRoot = found === null ? (seatFolderRoot(cwd, home) ?? lobbySeatRoot(cwd, home)) : null;
  const root = found ?? seatRoot ?? realOrResolved(cwd);
  const path = join(root, TEAM_FILE);
  const id = teamIdOf(root);
  let stored;
  try {
    stored = readStoredTeamConfig(home, id);
  } catch (error) {
    if (error instanceof TeamConfigStoreError) {
      return { ok: false, path, source: 'registry', errors: [{ line: 0, message: `the registry's record of this team cannot be read: ${error.message}` }] };
    }
    throw error;
  }
  if (stored !== null) {
    const loaded = loadTeamText(stored.text, root, path, options);
    // The definition was the record's stored text: a failure here is the record's, whatever
    // `path` names (the team file's conventional place, which a migrated team no longer has).
    if (!loaded.ok) return { ...loaded, source: 'registry' };
    // A stored definition that omits `session:` keeps the session the team registry recorded.
    // Deriving `<entity>-<project>` here addresses a herdr session the running crew is not in.
    const team = withRecordedSession(loaded.team, loaded.text, home, root);
    const read = team === loaded.team ? loaded : { ...loaded, team };
    return noteRegistryRead(read, path, root, { home });
  }
  if (!found) return withLoadSource(readTeamYaml(cwd, options), 'team-file');
  const listed = listedTeam(home, root) != null;
  const file = readTeamYaml(cwd, options);
  if (!file.ok) {
    if (listed) {
      return {
        ok: false,
        path: file.path ?? path,
        source: 'team-file',
        errors: [{
          line: 0,
          message: `the registry lists this team but holds no config record, and ${TEAM_FILE} is not here to import: restore the file and run \`team migrate\`, or recreate the team with \`team init\``,
        }],
      };
    }
    const missing = file.errors.some((problem) => problem.message.startsWith('no team file'));
    if (missing) {
      return {
        ok: false,
        path: file.path ?? path,
        source: 'team-file',
        errors: [{
          line: 0,
          message: `no team is registered for ${root} (${teamConfigRecordPath(home, id)}): run \`team init\`, then \`team migrate\``,
        }],
      };
    }
    return { ...file, source: 'team-file' };
  }
  const team = withRecordedSession(file.team, file.text, home, root);
  return {
    ...file,
    team,
    source: 'team-file',
    notice: listed ? FILE_FALLBACK_LISTED : FILE_FALLBACK_UNLISTED,
  };
}

/** The read's source, on a success and a failure alike: a reader that has only the result (the
 *  usage report's own block read) learns from it which file a failed read was about — the
 *  registry's record, or the team file. */
function withLoadSource(result: LoadResult, source: 'registry' | 'team-file'): LoadResult {
  return { ...result, source };
}

// Finds, reads and validates the team file. With `file`, the root is the folder that holds the
// file's `.agents/`, or the file's own folder when it sits elsewhere.
function readTeamYaml(cwd: string, options: LoadTeamFileOptions = {}): LoadResult {
  let path: string;
  let root: string;
  // A named file is read and only that file: an empty name is not "no name", it names the
  // folder it resolves to, and a folder, a missing file or an unreadable one is a refusal.
  if (options.file !== undefined) {
    path = isAbsolute(options.file) ? options.file : resolve(cwd, options.file);
    const folder = dirname(path);
    root = folder.endsWith('.agents') ? dirname(folder) : folder;
  } else {
    const found = findRoot(cwd);
    if (!found) {
      // No git repository, so there is no checkout this folder belongs to. The team file is
      // `.agents/team.yaml` in this folder, and not in a parent: a walk up would read a
      // neighboring project. A repository that has no team file is unchanged — the git root's
      // file, present or missing, stays the one file — so a nested `.agents/team.yaml` cannot
      // take its place. A link at `.agents` or at `team.yaml` is not that file: it is refused
      // and not followed. `--file` still opens the path it names.
      const plain = plainFolderTeam(cwd) ?? seatFolderTeam(cwd) ?? lobbySeatTeam(cwd, options.home ?? homedir());
      if (plain === 'link') {
        return { ok: false, errors: [{ line: 0, message: LINK_NOT_FOLLOWED }] };
      }
      if (!plain) {
        return { ok: false, errors: [{ line: 0, message: NOT_A_REPO }] };
      }
      root = plain.root;
      path = plain.path;
    } else {
      root = found;
      path = join(root, TEAM_FILE);
    }
  }
  if (!existsSync(path)) {
    return {
      ok: false,
      path,
      errors: [{
        line: 0,
        message: options.file !== undefined
          ? `no team file at ${options.file}`
          : 'no team file here; it is private to each clone: run `team init`, or `team init --restore` to bring back the copy this machine stored',
      }],
    };
  }
  // One read. Callers that store the text (approve) use this string, the one that was validated.
  // A path that cannot be read — a folder, a denied file — is a refusal, never a fallback to the
  // folder this command started in.
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { ok: false, path, errors: [{ line: 0, message: `the team file at ${path} could not be read`, unreadable: true }] };
  }
  return loadTeamText(text, root, path, options, () => readFileSync(path, 'utf8'));
}

// Validates a team's text as the file reader does once it has read it: the same validation, the
// same placement problems, the same result. The registry source (src/file/team-config.ts) hands
// the text it stores here, so a team read from the registry is checked exactly as a file is.
export function loadTeamText(
  text: string,
  root: string,
  path: string,
  options: { home?: string; checkOnly?: boolean; skipWorktreeLanding?: true; fs?: FsReader; session?: string; unfilled?: 'strict' | 'keep' } = {},
  reread?: () => string,
): LoadResult {
  return loadTeamTextOnce(text, root, path, options, reread);
}

// One command run validates the same team text several times (the prologue, the charter targets,
// the session and the leads admission each load it). The text's own validation is pure for a
// given text, root and options, so within one run it is kept, keyed by the text's digest: a write
// in the run that changes the file is a new key, and each caller gets its own copy. The placement
// checks that read the live filesystem (realpath and symbolic links of trust entries, seat folders
// and the workspace path) are never kept: every load runs them again. Validation also reads the
// policy chain, the lead chain and the project registry; every atomic write (state, policy,
// config) and every registry or entity write in the run drops the kept results.
function validatedText(
  text: string,
  root: string,
  options: { home?: string; checkOnly?: boolean; fs?: FsReader; session?: string; unfilled?: 'strict' | 'keep' },
): ReturnType<typeof validateWithWorkspaceMode> {
  // A custom filesystem reader is a test's or a dry plan's own view: never memoised.
  const memo = options.fs === undefined ? currentRunMemo() : null;
  if (memo === null) return validateWithWorkspaceMode(text, root, options);
  const key = `${createHash('sha256').update(text).digest('hex')}\0${root}\0${options.home ?? ''}\0${options.session ?? ''}\0${options.unfilled ?? ''}`;
  const hit = memo.teamLoads.get(key);
  if (hit !== undefined) return structuredClone(hit as ReturnType<typeof validateWithWorkspaceMode>);
  const result = validateWithWorkspaceMode(text, root, options);
  if (result.ok) memo.teamLoads.set(key, structuredClone(result));
  return result;
}

function loadTeamTextOnce(
  text: string,
  root: string,
  path: string,
  options: { home?: string; checkOnly?: boolean; skipWorktreeLanding?: true; fs?: FsReader; session?: string; unfilled?: 'strict' | 'keep' },
  reread?: () => string,
): LoadResult {
  let result = validatedText(text, root, options);
  if (!result.ok && result.parse === true && reread !== undefined) {
    // The parse itself failed, which a file replaced under this reader can do transiently
    // (a writer that is not the atomic one): read and validate the settled file once more,
    // and report that attempt's problems if it fails too. A file that parses and then fails
    // validation is not re-read: its problems are its own.
    try {
      text = reread();
    } catch {
      return { ok: false, path, errors: [{ line: 0, message: `the team file at ${path} could not be read`, unreadable: true }] };
    }
    result = validatedText(text, root, options);
  }
  if (!result.ok) return { ...result, path };
  if (options.checkOnly) return { ...result, root, path, text };
  const errors = placedProblems(result.team, root, options.home, options.fs, options.session, options.skipWorktreeLanding);
  return errors.length ? { ok: false, errors, path } : { ...result, root, path, text };
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// What only shows once the root is known: a folder named by its own name can still be the
// project's parent, as "../../Code/*" is for a project at ~/Code/acme. Validation on the text
// alone can't see that; here every fixed folder is resolved, symlinks included.
export function placedProblems(
  team: TeamFile,
  root: string,
  home: string = homedir(),
  fs?: FsReader,
  /** The session the command addresses: the lobby trust must list is that session's recorded
   *  one, which is the file's own unless the run names another (`up --session alt`). */
  session: string = team.session,
  skipWorktreeLanding = false,
): Problem[] {
  const problems: Problem[] = [];
  const readLanding = (path: string) => {
    const res = canonicalLanding(path, fs);
    if (res.error) return { error: `cannot read ${res.error.path}: ${res.error.code}` as const };
    return res;
  };
  const project = real(root);
  const holdsProject = (folder: string) => {
    const full = real(resolve(project, folder));
    return full !== project && project.startsWith(full.endsWith(sep) ? full : full + sep);
  };
  const insideProj = (folder: string) => {
    const full = real(resolve(project, folder));
    return full === project || full.startsWith(project.endsWith(sep) ? project : project + sep);
  };

  // What the workspace.path itself must never do: put worktrees in the project's parent or above.
  const path = skipWorktreeLanding ? null : team.workspace.path;
  const folder = path ? path.split('/').slice(0, -1).join('/').replaceAll('{repo}', team.project) || '.' : null;
  if (path && folder && holdsProject(folder)) {
    problems.push({ line: 0, message: `workspace.path: "${path}" puts worktrees in the project's parent or a folder above it: give them a folder of their own` });
  }
  // A migrated file's worktrees are held to the same containment as its seats: never inside the
  // project, never inside a protected checkout. Main loaded legacy files and refused the seat at
  // placement, so these two checks stay off legacy files and seatStart keeps refusing them.
  if (path && folder && isMigratedTrust(team.trust)) {
    if (insideProj(folder)) {
      problems.push({ line: 0, message: `workspace.path: "${path}" puts worktrees inside the project: give them a folder of their own` });
    }
    const hit = protectedLanding(root, folder, team.workspace.protected);
    if (hit) {
      problems.push({ line: 0, message: `workspace.path: "${path}" puts worktrees inside the protected checkout ${hit}` });
    }
  }

  if (isLegacyTrust(team.trust)) {
    for (const pattern of team.trust) {
      if (holdsProject(fixedFolder(pattern))) {
        problems.push({ line: 0, message: `trust: "${pattern}" names the project's parent or a folder above it: it would trust every folder beside the project` });
      }
    }
    return problems;
  }

  if (isMigratedTrust(team.trust)) {
    const lobby = lobbyOf(home, root, { ...team, session });
    const lobbyRead = readLanding(lobby);
    const lobbyLanding = 'error' in lobbyRead ? null : lobbyRead.landing;
    if ('error' in lobbyRead) problems.push({ line: 0, message: `trust: ${lobbyRead.error}` });

    for (const entry of team.trust) {
      const expanded = resolve(entry.replace(/^~(?=$|\/)/, home));
      if (expanded === lobby || lobby.startsWith(expanded + sep)) continue;
      const res = readLanding(expanded);
      if ('error' in res) problems.push({ line: 0, message: `trust: "${entry}": ${res.error}` });
      else if (res.symlink) problems.push({ line: 0, message: `trust: "${entry}": ${res.symlink} is a symbolic link` });
    }

    const hasLobby = lobbyLanding !== null && team.trust.some((entry) => {
      const expanded = resolve(entry.replace(/^~(?=$|\/)/, home));
      const res = readLanding(expanded);
      return !('error' in res) && res.landing === lobbyLanding;
    });
    if (!hasLobby && lobbyLanding !== null) {
      problems.push({ line: 0, message: `trust: must list the lobby ${lobby}` });
    }

    // Every seat's cwd must equal an approved entry or be a descendant of one
    for (const seat of team.seats) {
      const seatPath = resolve(root, seat.cwd);
      const res = readLanding(seatPath);
      if ('error' in res) {
        problems.push({ line: seat.line, message: `seat ${seat.name}: cwd "${seat.cwd}": ${res.error}` });
        continue;
      }
      if (res.symlink) {
        problems.push({ line: seat.line, message: `seat ${seat.name}: cwd "${seat.cwd}" follows a symbolic link: ${res.symlink}` });
        continue;
      }
      const seatLanding = res.landing;
      const trusted = team.trust.some((entry) => {
        const expanded = resolve(entry.replace(/^~(?=$|\/)/, home));
        const landed = readLanding(expanded);
        if ('error' in landed) return false;
        return seatLanding === landed.landing || seatLanding.startsWith(landed.landing.endsWith(sep) ? landed.landing : landed.landing + sep);
      });
      // A relative cwd outside the project and outside every trust path is kept
      // (`cwdOutside`) and judged per seat. A worktree recorded for that seat is
      // accepted there; anything else refuses only that seat at up, add, and check.
      // Failing the file here rejected the recorded worktree and every other seat.
      if (!trusted && seat.cwdOutside !== true && !insideEntityWorktrees(seat.cwd, { root, home, entity: team.entity, fs })) {
        problems.push({ line: seat.line, message: `seat ${seat.name}: cwd "${seat.cwd}" is outside trust` });
      }
    }

    // Workspace landing (workspace.path for any task)
    if (path) {
      const sample = path.replaceAll('{repo}', team.project).replace('{task}', 'task');
      const wtPath = resolve(root, sample);
      if ((wtPath === lobby || wtPath.startsWith(lobby + sep)) && dirname(wtPath) !== lobbyWorktreesDir(lobby, team.project)) {
        problems.push({ line: 0, message: `workspace.path: "${path}" puts worktrees in the lobby outside .worktrees/${team.project}/{task}` });
      }
      const res = readLanding(wtPath);
      if ('error' in res) {
        problems.push({ line: 0, message: `workspace.path: "${path}": ${res.error}` });
      } else if (res.symlink) {
        problems.push({ line: 0, message: `workspace.path: "${path}" follows a symbolic link: ${res.symlink}` });
      } else {
        const wtLanding = res.landing;
        const trusted = team.trust.some((entry) => {
          const expanded = resolve(entry.replace(/^~(?=$|\/)/, home));
          const landed = readLanding(expanded);
          if ('error' in landed) return false;
          return wtLanding === landed.landing || wtLanding.startsWith(landed.landing.endsWith(sep) ? landed.landing : landed.landing + sep);
        });
        if (!trusted) problems.push({ line: 0, message: `workspace.path: "${path}" is outside trust` });
      }
    }
  }

  return problems;
}

// A file that writes no `workspace.mode` works in the mode the signed policy chain resolves
// (`workspace-mode`, src/policy/work-settings.ts): it is read once without the worktree
// requirements to learn its entity and project, then validated for real in the resolved mode.
// A file that writes its mode is validated once, as before; so is every file when the chain holds
// no `workspace-mode` (the release default is `worktree`).
export function validateWithWorkspaceMode(text: string, root: string, options: { home?: string; fs?: FsReader; unfilled?: 'strict' | 'keep' }): ReturnType<typeof validateTeamFile> {
  // The default lead's chain is read from the same home the policy chain uses, so a team that
  // names no lead in its file resolves one the same way under either source.
  const leadHome = options.home ?? homedir();
  const unfilled = options.unfilled !== undefined ? { unfilled: options.unfilled } : {};
  const plain = () => validateTeamFile(text, { home: options.home, leadHome, fs: options.fs, root, ...unfilled });
  if (fileDeclaresWorkspaceMode(text)) return plain();
  const probe = validateTeamFile(text, { home: options.home, leadHome, fs: options.fs, root, workspaceMode: 'shared', ...unfilled });
  if (!probe.ok) return plain();
  let mode: 'worktree' | 'shared' = 'worktree';
  try {
    const home = leadHome;
    let projectId: string | null = null;
    try {
      projectId = projectOfTeam(home, teamIdOf(root))?.id ?? null;
    } catch {}
    mode = resolveWorkSettings(readPolicyChain({ home, teamRoot: root, team: probe.team, projectId }), {}, { home }).workspaceMode.value;
  } catch {
    mode = 'worktree';
  }
  return mode === 'shared' ? probe : plain();
}
