// A Grok seat starts inside a sandbox profile TeamCLI writes for it. The profile names that
// seat's worktree, its start folder, and only the seat's own paths under the git common dir and
// under `.agents`. Nothing under the team config directory is granted. `extends = "workspace"`
// also grants the process start folder (live measurement on grok 1.0.77). The launch therefore
// requires that start to be inside a listed grant already. Measured on grok 1.0.70
// (f50904eaee6c) in a scratch home:
//   GROK_HOME=<dir> grok --trust --sandbox team-seat-demo -p hi
// found the profile in `<dir>/sandbox.toml` and reached its auth check, while
//   GROK_HOME=<dir> grok --trust --sandbox team-seat-absent -p hi
// printed `warning: sandbox could not be applied: Custom sandbox profile 'team-seat-absent' not
// found. Define it in ~/.grok/sandbox.toml or .grok/sandbox.toml:` and exited 1. `--sandbox`
// takes only a profile name: a path, inline TOML and `GROK_SANDBOX=<path>` are each read as a
// name and refused. The profile's `read_write` entries are taken literally — `~` and `$HOME` are
// not expanded, and a relative entry is anchored at the workspace — so every grant below is
// written as an absolute path. The file is the user-level one (`$GROK_HOME/sandbox.toml`, default
// `~/.grok/sandbox.toml`): a project `.grok/sandbox.toml` would put a machine-specific map
// inside a repository, and the user-level file is read when the project has none.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { OWN_FOLDER_MODE, makeOwnFolder } from '../own-folder.ts';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { syncChildTimeout } from '../child.ts';
import { cliHookStatePath } from './cli-hook.ts';
import { tomlString, writePrivateAtomic } from './private-file.ts';
import { parseToml } from './toml.ts';
import { seatMailDirIn } from '../queue/mail-tree.ts';
import { credentialGrantBoundaries, grokCredentialPathOverrides, grokSandboxDenies, hasDeniedAncestor, type GrokDenyScope } from './grok-sandbox-deny.ts';
import { seatLockPath } from './seat-lock.ts';

/** The filesystem root Grok reads beside its own home, and the profile TeamCLI keeps there. */
export interface GrokSandbox {
  /** The `--sandbox` profile name, `team-seat-<project>-<seat>`. */
  profile: string;
  /** The user-level `sandbox.toml` this launch writes or updates. */
  file: string;
  /** The absolute folders the profile grants `read_write`, in file order. */
  readWrite: readonly string[];
  /** The seat and account whose existing deny paths are resolved just before the write. */
  denyScope?: GrokDenyScope;
  /** The exact Linux session lock directory. An alias must not widen this shared grant. */
  sessionLocks?: string;
  /** Paths the launch creates before it writes the profile: the seat's mail, messages and
   *  state folders, the Linux session lock folder, and git's `objects/`, `refs/` and `logs/`. */
  prepare: readonly string[];
  /** The project-wide profile a 0.5.12–0.5.14 launch wrote, when it is a different table.
   *  Writing this profile removes that table. */
  retire?: string;
  /** The root the link guard walks: the home the file sits under, else the file's parent. */
  guard: string;
}

/** The root Grok reads: `$GROK_HOME` when the environment sets an absolute one, else the
 *  default `~/.grok`. A relative `GROK_HOME` is resolved by Grok against the pane's own
 *  folder, which this launch cannot know, so it is left to Grok and the default is written. */
export function grokHomeFor(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const named = env.GROK_HOME?.trim();
  return named !== undefined && named !== '' && isAbsolute(named) ? named : join(home, '.grok');
}

/** `team-seat-<project>-<seat>`, the name the profile and the launch line share. Each word is
 *  reduced to TOML bare-key characters so the same string is a table name and a profile name;
 *  a word that reduces to nothing is dropped, and an empty pair still names a profile. */
export function grokSandboxProfileName(project: string, seat: string): string {
  const slug = (word: string) => word.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const parts = [slug(project), slug(seat)].filter((part) => part !== '');
  return parts.length === 0 ? 'team-seat' : `team-seat-${parts.join('-')}`;
}

/** What a Grok seat's launch writes and names. The grant is that seat's worktree, its start
 *  folder, and only these paths of its own: under the git common dir, `objects/`, `refs/`,
 *  `logs/` and `worktrees/<that worktree>`; under `.agents`,
 *  `send-drops/<session>/<seat>`, `messages/<seat>` and `seat-state/<session>/<seat>/`.
 *  The session's seat-state folder is not granted. `hooks/<session>/<seat>.json` is written by
 *  the launcher and is not granted. The team config directory is never granted, nor is the lobby
 *  or any other start folder or worktree inside it (the seat is not moved), nor the `.agents`
 *  folder, nor the common dir, nor that dir's `hooks/`, `config` or `info/`. A path is resolved
 *  when it or an ancestor exists, because the sandbox takes the path literally and a grant to a
 *  link's own name would not cover its target. Before the profile is written, the launch creates
 *  the seat's drop folder, `messages/<seat>` and `seat-state/<session>/<seat>/`, then names a
 *  path only when it exists as a directory. A path of the wrong type refuses the
 *  launch. */
export function grokSandboxOf(input: {
  home: string;
  root: string;
  project: string;
  seat: string;
  session: string;
  /** The folder the seat starts in. Absent when this launch has none. */
  cwd?: string;
  /** The seat's worktree. Absent when the seat has none recorded. */
  worktree?: string;
  /** The resolved Grok home; `grokHomeFor` reads the environment when absent. */
  grokHome?: string;
  rulesFile?: string;
  env?: NodeJS.ProcessEnv;
}): GrokSandbox {
  const env = input.env ?? process.env;
  const grokHome = input.grokHome ?? grokHomeFor(input.home, env);
  const file = join(grokHome, 'sandbox.toml');
  const folders: string[] = [];
  const worktree = input.worktree === undefined ? undefined : realFolder(input.worktree);
  const start = input.cwd === undefined ? undefined : realFolder(input.cwd);
  placeGrant(input.home, worktree, folders);
  // A recorded worktree is the grant; an unrelated start must not grant itself access.
  // Without a recorded worktree, the explicitly placed own folder supplies that grant.
  if (worktree === undefined) placeGrant(input.home, start, folders);
  const prepare: string[] = [];
  for (const grant of gitGrants(input.worktree ?? input.cwd ?? input.root)) {
    placeGrant(input.home, grant, folders);
    // `objects/`, `refs/` and `logs/` are directories a commit writes. A missing one is created
    // before the profile is written. The common dir itself and its files are never granted.
    if (basename(grant) === 'objects' || basename(grant) === 'refs' || basename(grant) === 'logs') {
      placeGrant(input.home, grant, prepare);
    }
  }
  for (const grant of agentGrants(input.root, input.session, input.seat)) {
    placeGrant(input.home, grant, folders);
    placeGrant(input.home, grant, prepare);
  }
  const sessionLocks = process.platform === 'linux' && oneSegment(input.session) && oneSegment(input.seat)
    ? dirname(seatLockPath(join(realFolder(input.root), '.agents'), input.session, input.seat))
    : undefined;
  if (sessionLocks !== undefined) {
    placeGrant(input.home, sessionLocks, folders);
    placeGrant(input.home, sessionLocks, prepare);
  }
  const profile = grokSandboxProfileName(input.project, input.seat);
  const retire = grokSandboxProfileName(input.project, '');
  return {
    profile,
    file,
    readWrite: [...new Set(folders)],
    ...(sessionLocks === undefined ? {} : { sessionLocks }),
    denyScope: {
      home: input.home, root: input.root, project: input.project, seat: input.seat, session: input.session, grokHome,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.rulesFile === undefined ? {} : { rulesFile: input.rulesFile }),
      overrides: grokCredentialPathOverrides(env),
    },
    prepare,
    ...(retire === profile ? {} : { retire }),
    guard: grokHome === input.home || grokHome.startsWith(`${input.home}/`) ? input.home : dirname(grokHome),
  };
}

/** The workspace preset grants the start folder in addition to read_write. Validate its real
 *  location against the existing grants, and never accept the team's shared lobby. The planner
 *  checks before creating a workspace; execution checks again before writing the profile. */
export function grokStartFolderProblem(cwd: string, sandbox: GrokSandbox, lobby?: string, beforeWorktreeCreate = false): string | null {
  const repair = 'nothing was launched. Set the Grok seat cwd to its own worktree or clone, then launch it again';
  let start: string;
  try {
    if (beforeWorktreeCreate && !existsSync(cwd)) start = realFolder(cwd);
    else {
      start = realpathSync(cwd);
      if (!lstatSync(start).isDirectory()) throw new Error('not a directory');
    }
  } catch {
    return `its start folder ${cwd} is not an existing directory; ${repair}`;
  }
  if (lobby !== undefined && insideFolder(start, realFolder(lobby))) {
    return `its start folder ${cwd} is in the shared lobby, which Grok would grant write access; ${repair}`;
  }
  for (const grant of sandbox.readWrite) {
    try {
      const folder = realpathSync(grant);
      if (lstatSync(folder).isDirectory() && insideFolder(start, folder)) return null;
    } catch {
      // Only a preview of the allocated worktree can name a directory that is still absent.
      if (beforeWorktreeCreate && !existsSync(cwd) && realFolder(grant) === start) return null;
    }
  }
  return `its start folder ${cwd} is outside its sandbox grants, and Grok would grant that folder write access; ${repair}`;
}

function insideFolder(folder: string, parent: string): boolean {
  const tail = relative(parent, folder);
  return tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`));
}

function placeGrant(home: string, folder: string | undefined, into: string[]): void {
  if (folder === undefined || folder === '') return;
  if (coveredByTeamConfig(home, folder)) return;
  into.push(folder);
}

/** True when `folder` is the team config directory or anything inside it. */
function coveredByTeamConfig(home: string, folder: string): boolean {
  const base = realFolder(join(home, '.config', 'team'));
  const path = realFolder(folder);
  const root = base.length > 1 && base.endsWith('/') ? base.slice(0, -1) : base;
  return path === root || path.startsWith(`${root}/`);
}

function oneSegment(word: string): boolean {
  return word !== '' && word !== '.' && word !== '..' && !word.includes('/') && !word.includes('\\') && !word.includes('\0');
}

/** The seat's own files under `.agents`. The folder itself is not a grant. */
function agentGrants(root: string, session: string, seat: string): string[] {
  const agents = join(root, '.agents');
  const grants: string[] = [];
  if (oneSegment(session) && oneSegment(seat)) {
    grants.push(realFolder(seatMailDirIn(agents, session, seat)));
    // E7b revision 3: the seat's stamped folder, where its stamped mail and their receipts sit.
    grants.push(realFolder(seatMailDirIn(agents, session, seat, 'stamped')));
    grants.push(realFolder(join(agents, 'messages', seat)));
  }
  const state = cliHookStatePath(agents, session, seat);
  if (state !== null) grants.push(realFolder(dirname(state)));
  return grants;
}

function containedCommonChild(common: string, name: string): string | null {
  const commonReal = realFolder(common);
  const literal = join(commonReal, name);
  const stat = lstatOrNull(literal);
  if (stat !== null && stat.isSymbolicLink()) return null;
  const resolved = realFolder(literal);
  return insideFolder(resolved, commonReal) ? resolved : null;
}

/** `objects/`, `refs/`, `logs/`, and this worktree's own `worktrees/<name>`
 *  under the git common dir. The common dir itself, `hooks/`, `config` and `info/` are not
 *  grants. A folder that is not a checkout names nothing. `packed-refs` is never granted:
 *  Grok requires directories, and replacing packed refs needs a lock in the common dir. */
function gitGrants(folder: string): string[] {
  const common = gitAnswer(folder, '--git-common-dir');
  if (common === undefined) return [];
  const grants = (['objects', 'refs', 'logs'] as const)
    .map((name) => containedCommonChild(common, name))
    .filter((grant): grant is string => grant !== null);
  const gitDir = gitAnswer(folder, '--git-dir');
  const ownPrefix = `${realFolder(common)}/worktrees/`;
  if (gitDir !== undefined) {
    const own = realFolder(gitDir);
    const name = own.startsWith(ownPrefix) ? own.slice(ownPrefix.length) : '';
    if (name !== '' && !name.includes('/')) grants.push(own);
  }
  return grants;
}

function readSmallRegularFile(path: string): string | null {
  const stat = lstatOrNull(path);
  if (stat === null || !stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Verifies a true linked Git worktree: `<folder>/.git` points to `<common>/worktrees/<name>`,
 *  `<gitDir>/commondir` resolves back to `<common>` (with `HEAD` and `objects/`), `<gitDir>/gitdir`
 *  reciprocally points back to `<folder>/.git`, and `git rev-parse` agrees on both canonical paths.
 *  A separate-git-dir checkout (`git init --separate-git-dir=...`) has no `commondir` or reciprocal
 *  `gitdir` registration and returns null. */
function linkedWorktreeCommonOf(folder: string): { common: string; gitDir: string } | null {
  const dotGitText = readSmallRegularFile(join(folder, '.git'));
  if (dotGitText === null) return null;
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(dotGitText);
  if (match === null || match[1] === '') return null;
  const raw = match[1]!;
  const gitDir = realFolder(isAbsolute(raw) ? raw : resolve(folder, raw));
  if (lstatOrNull(gitDir)?.isDirectory() !== true) return null;

  const commondirText = readSmallRegularFile(join(gitDir, 'commondir'));
  if (commondirText === null || commondirText.trim() === '') return null;
  const common = realFolder(resolve(gitDir, commondirText.trim()));
  if (common === gitDir || lstatOrNull(common)?.isDirectory() !== true) return null;
  if (dirname(gitDir) !== join(common, 'worktrees')) return null;
  if (lstatOrNull(join(common, 'HEAD'))?.isFile() !== true) return null;
  if (lstatOrNull(join(common, 'objects'))?.isDirectory() !== true) return null;

  const backGitDirText = readSmallRegularFile(join(gitDir, 'gitdir'));
  if (backGitDirText === null || backGitDirText.trim() === '') return null;
  const backDotGit = realFolder(resolve(gitDir, backGitDirText.trim()));
  if (backDotGit !== join(realFolder(folder), '.git')) return null;

  const reportedGitDir = gitAnswer(folder, '--git-dir');
  const reportedCommon = gitAnswer(folder, '--git-common-dir');
  if (reportedGitDir === undefined || reportedCommon === undefined) return null;
  if (realFolder(reportedGitDir) !== gitDir || realFolder(reportedCommon) !== common) return null;
  return { common, gitDir };
}

function isSafeGitGrant(home: string, path: string, boundaries: readonly string[]): boolean {
  if (coveredByTeamConfig(home, path)) return false;
  const resolved = realFolder(path);
  return !boundaries.some((boundary) => insideFolder(resolved, boundary) || insideFolder(boundary, resolved));
}

/** Expands a Grok sandbox's `readWrite` with extra launch directories and git metadata grants
 *  for verified linked worktrees (newly created seat worktrees, directly granted linked worktrees,
 *  and direct children of explicit `worktreeContainers` such as an operator's `{worktrees}`).
 *  Grants the git common dir (needed for `packed-refs.lock` on branch deletion, plus `objects/`,
 *  `refs/`, `logs/`, and the worktree admin dir) — never the main checkout or an unverified
 *  separate-git-dir parent. */
export function withGrokWorktreeGitGrants(
  sandbox: GrokSandbox,
  home: string,
  extraReadWrite: readonly string[] = [],
  worktreeContainers: readonly string[] = [],
): GrokSandbox {
  const baseFolders = [...new Set([...sandbox.readWrite, ...extraReadWrite])];
  const readWrite = [...baseFolders];
  const prepare = [...sandbox.prepare];
  const boundaries = credentialGrantBoundaries(realFolder(home)).map(realFolder);
  const explicitContainers = new Set(worktreeContainers.map(realFolder));
  const addGrant = (grant: string, shouldPrepare: boolean): void => {
    if (!isSafeGitGrant(home, grant, boundaries)) return;
    readWrite.push(grant);
    if (shouldPrepare) prepare.push(grant);
  };
  const containerCommons = new Set<string>();
  for (const folder of baseFolders) {
    if (lstatOrNull(folder)?.isDirectory() !== true) continue;
    const direct = linkedWorktreeCommonOf(folder);
    if (direct !== null) {
      addGrant(direct.common, false);
      for (const name of ['objects', 'refs', 'logs'] as const) {
        const child = containedCommonChild(direct.common, name);
        if (child !== null) addGrant(child, true);
      }
      addGrant(direct.gitDir, false);
      continue;
    }
    if (!explicitContainers.has(realFolder(folder))) continue;
    if (lstatOrNull(join(folder, '.git')) !== null) continue;
    let entries: string[];
    try {
      entries = readdirSync(folder);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(folder, entry);
      if (lstatOrNull(child)?.isDirectory() !== true) continue;
      const linked = linkedWorktreeCommonOf(child);
      if (linked !== null) containerCommons.add(linked.common);
    }
  }
  for (const common of [...containerCommons].sort()) {
    addGrant(common, false);
    for (const name of ['objects', 'refs', 'logs'] as const) {
      const child = containedCommonChild(common, name);
      if (child !== null) addGrant(child, true);
    }
    const worktreesChild = containedCommonChild(common, 'worktrees');
    if (worktreesChild !== null) addGrant(worktreesChild, false);
  }
  return {
    ...sandbox,
    readWrite: [...new Set(readWrite)],
    prepare: [...new Set(prepare)],
  };
}

function gitAnswer(folder: string, flag: '--git-common-dir' | '--git-dir'): string | undefined {
  if (!existsSync(folder)) return undefined;
  try {
    const said = execFileSync('git', ['rev-parse', '--path-format=absolute', flag], {
      cwd: folder,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: syncChildTimeout(5_000),
    }).trim();
    if (said === '') return undefined;
    return isAbsolute(said) ? said : resolve(folder, said);
  } catch {
    return undefined;
  }
}

function realFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    const parent = dirname(folder);
    if (parent === folder) return folder;
    const resolved = realFolder(parent);
    return resolved === parent ? folder : join(resolved, basename(folder));
  }
}

/** The profile this launch can write. The seat's drop folder, `messages/<seat>` and seat-state
 *  folder are created first, at 0700, and so are a missing `objects/`, `refs/` or `logs/`. A path
 *  that is still not there is left out of the list. Every surviving grant must be a directory;
 *  any other type refuses the launch before the profile is written. */
export function settleGrokSandbox(sandbox: GrokSandbox): { ok: true; sandbox: GrokSandbox } | { ok: false; why: string } {
  if (sandbox.sessionLocks !== undefined && realFolder(sandbox.sessionLocks) !== sandbox.sessionLocks) {
    return { ok: false, why: grantRefusal(sandbox.sessionLocks, 'reached through a symbolic link', 'the session lock directory') };
  }
  const readWrite: string[] = [];
  for (const path of sandbox.readWrite) {
    if (lstatOrNull(path) === null && sandbox.prepare.includes(path)) {
      const made = prepareGrant(path);
      if (!made.ok) return made;
    }
    const held = lstatOrNull(path);
    if (held === null) continue;
    if (held.isSymbolicLink()) {
      return { ok: false, why: grantRefusal(path, 'a symbolic link', 'a directory') };
    }
    if (!held.isDirectory()) return { ok: false, why: grantRefusal(path, held.isFile() ? 'a file' : 'not a directory', 'a directory') };
    readWrite.push(path);
  }
  return { ok: true, sandbox: { ...sandbox, readWrite } };
}

function prepareGrant(path: string): { ok: true } | { ok: false; why: string } {
  try {
    makeOwnFolder(path, OWN_FOLDER_MODE);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, why: `its sandbox path ${path} could not be created: ${message}; nothing was launched. Repair that path and launch the seat again` };
  }
}

function grantRefusal(path: string, found: string, needed: string): string {
  return `its sandbox grant ${path} is ${found}, and the launch needs ${needed}; nothing was launched. Repair that path and launch the seat again`;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Writes or updates the seat's profile in the user-level `sandbox.toml`. Every other table and
 *  every other key in this one is kept; a line that only looks like a table header or a field
 *  because it sits inside a multi-line string is text, and is never read or rewritten. The file
 *  is replaced whole through a private temporary file in the same folder, so a failed write leaves
 *  the original as it was; the result is 0600 even when the old file was not. A file that already
 *  holds the profile as this launch would write it is not rewritten, and a symbolic link is not
 *  written through at all. A write that fails leaves the file as it was; the caller refuses the
 *  seat rather than launching it without the profile. */
export function writeGrokSandbox(sandbox: GrokSandbox): { ok: true; warnings?: readonly string[] } | { ok: false; why: string } {
  try {
    const text = existsSync(sandbox.file) ? readFileSync(sandbox.file, 'utf8') : '';
    const parsed = parseSandbox(text);
    const fields: Field[] = [
      { key: 'extends', value: tomlString('workspace'), parsed: 'workspace' },
      { key: 'read_write', value: arrayValue(sandbox.readWrite), parsed: [...sandbox.readWrite] },
    ];
    const inventory = sandbox.denyScope === undefined ? undefined : grokSandboxDenies(sandbox.denyScope);
    if (inventory !== undefined) {
      const deny = denyField(text, parsed, sandbox.profile, inventory.paths);
      if (deny !== null) fields.push(deny);
    }
    const merged = mergeProfile(text, parsed, sandbox.profile, fields);
    const next = withoutRetired(merged ?? text, sandbox.retire, sandbox.profile);
    if (next !== text) writePrivateAtomic(sandbox.file, next, sandbox.guard);
    return inventory?.warnings.length ? { ok: true, warnings: inventory.warnings } : { ok: true };
  } catch (error) {
    return { ok: false, why: error instanceof Error ? error.message : String(error) };
  }
}

/** The words Grok prints when it did not apply the sandbox it was asked for. */
export const GROK_SANDBOX_UNAPPLIED = 'sandbox could not be applied';

/** Grok's own warning line, never a phrase in an echoed launch or a model answer. Synthetic
 *  frames exercise the same line match without starting a CLI. */
export function grokSandboxUnapplied(text: string): boolean {
  return /^\s*warning: sandbox could not be applied\b/im.test(text);
}

/** The line `team status` and `team check` show for a seat stopped on that refusal. The words
 *  are fixed: a stored reason is not copied onto the line. */
export function sandboxUnappliedNotes(
  seats: readonly { name: string }[],
  state: { seats: Readonly<Record<string, { sandbox_unapplied?: { why: string } } | undefined>> },
): string[] {
  const notes: string[] = [];
  for (const seat of seats) {
    if (state.seats[seat.name]?.sandbox_unapplied === undefined) continue;
    notes.push(`${seat.name}: stopped: ${GROK_SANDBOX_UNAPPLIED}`);
  }
  return notes;
}

/** The shell words of a launch line, each with the quotes and escapes that spell it. A quoted
 *  prompt is one word: the words inside it are text, not options. */
const SHELL_WORD = /(?:[^\s'"\\]+|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/g;

/** The launch line without the `--sandbox <profile>` pair. The option is removed as the argv
 *  pair it is, never as a substring: the same words inside a quoted prompt are one argument. */
export function withoutGrokSandbox(command: string, profile: string): string {
  const words = [...command.matchAll(SHELL_WORD)];
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!;
    const raw = word[0]!;
    const start = word.index!;
    let end = start + raw.length;
    const joined = raw.startsWith('--sandbox=') ? raw.slice('--sandbox='.length) : null;
    if (joined !== null) {
      if (joined !== profile) continue;
    } else if (raw === '--sandbox') {
      const value = words[at + 1];
      if (value === undefined || value[0] !== profile) continue;
      end = value.index! + value[0]!.length;
    } else {
      continue;
    }
    let from = start;
    while (from > 0 && /\s/.test(command[from - 1]!)) from--;
    return command.slice(0, from) + command.slice(end);
  }
  return command;
}

/** A field as it is spelled on its line and as the profile must parse it: the write is checked
 *  against `parsed`, not only against the key being there. */
type Field = { key: string; value: string; parsed: unknown };

const MANAGED_DENY = '# TeamCLI managed deny';

/** Keep the owner's values (including missing paths and globs). Mark only added entries so
 *  a later launch can remove its own paths that no longer exist without deleting owner entries. */
function denyField(text: string, parsed: Record<string, unknown>, profile: string, generated: string[]): Field | null {
  const table = profileTables(parsed)[profile];
  const held = (table as Record<string, unknown> | undefined)?.deny;
  if (held !== undefined && (!Array.isArray(held) || held.some((path) => typeof path !== 'string'))) {
    throw new Error(`the sandbox profile ${profile} has a deny value other than a list of paths; it was left as it is`);
  }
  const owner: string[] = Array.isArray(held) ? [...held] : [];
  const lines = text.split('\n');
  const outside = lineScopes(lines);
  const header = lines.findIndex((line, at) => outside[at] === true && isProfileHeader(line, profile));
  const section = header < 0 ? [] : lines.slice(header + 1, tableEnd(lines, outside, header));
  const sectionOutside = lineScopes(section);
  const at = fieldIndex(section, sectionOutside, 'deny');
  let managed = false;
  if (at >= 0) {
    const end = valueEnd(section, at);
    for (let index = at + 1; index < end; index++) {
      if (sectionOutside[index] !== true) continue;
      const line = section[index]!.trim();
      const previous = owner.findIndex((path) => line === `${tomlString(path)}, ${MANAGED_DENY}`);
      if (previous < 0) continue;
      managed = true;
      owner.splice(previous, 1);
    }
  }
  const ownerPaths = new Set(owner);
  const added = generated.filter((path) => !ownerPaths.has(path) && !hasDeniedAncestor(path, ownerPaths));
  if (!managed && added.length === 0) return null;
  const value = ['[', ...owner.map((path) => `  ${tomlString(path)},`),
    ...added.map((path) => `  ${tomlString(path)}, ${MANAGED_DENY}`), ']'].join('\n');
  return { key: 'deny', value, parsed: [...owner, ...added] };
}

function mergeProfile(text: string, parsed: Record<string, unknown>, profile: string, fields: readonly Field[]): string | null {
  // The table is decided by parsing, never by one spelling of its header. A file that does not
  // parse is left exactly as it is and the seat is refused: rewriting a broken
  // file is not this launch's repair, and appending to it could not be checked.
  const exists = Object.prototype.hasOwnProperty.call(profileTables(parsed), profile);
  let next: string | null;
  const lines = text.split('\n');
  // A header or a key spelled inside a multi-line string is text. Every line decision below reads
  // the document's string state, not just the line, so `notes = """` cannot lend its contents a
  // table.
  const outside = lineScopes(lines);
  if (!exists) {
    const block = [`[profiles.${profile}]`, ...fields.map((field) => `${field.key} = ${field.value}`), ''].join('\n');
    if (text === '') next = block;
    else {
      const base = text.endsWith('\n') ? text : `${text}\n`;
      next = base.endsWith('\n\n') ? base + block : `${base}\n${block}`;
    }
  } else {
    const at = lines.findIndex((line, index) => outside[index] === true && isProfileHeader(line, profile));
    if (at < 0) {
      // The parse proves the key exists, but not as a table header this version can edit — an
      // inline value under `[profiles]`, for example. Appending a second definition would make
      // the file unparseable, so nothing is written.
      throw new Error(`the sandbox file defines profiles.${profile} in a form this version cannot rewrite; it was left as it is`);
    }
    let end = at + 1;
    while (end < lines.length && !(outside[end] === true && headerPath(lines[end] ?? '') !== null)) end++;
    const section = lines.slice(at + 1, end);
    let changed = false;
    for (const field of fields) {
      if (upsertField(section, lineScopes(section), field)) changed = true;
    }
    if (!changed) return null;
    next = [...lines.slice(0, at + 1), ...section, ...lines.slice(end)].join('\n');
  }
  // The text is re-parsed before anything replaces the file, and the profile's requested values
  // are read back: a rewrite that landed in a look-alike table inside a string, or that left the
  // old grants standing, is refused instead of written.
  const written = parseSandbox(next, 'writing the sandbox profile would leave the file unreadable');
  const table = profileTables(written)[profile];
  if (
    table === null || typeof table !== 'object' || Array.isArray(table) ||
    fields.some((field) => !Object.prototype.hasOwnProperty.call(table, field.key) ||
      !sameValue((table as Record<string, unknown>)[field.key], field.parsed))
  ) {
    throw new Error('writing the sandbox profile did not land in the file; it was left as it is');
  }
  return next;
}

/** The text with the retired profile's table removed, when that table is a header this version
 *  can see outside a string. A table that is still there afterwards is left unread: the write
 *  fails and the file stays as it was. */
function withoutRetired(text: string, retire: string | undefined, profile: string): string {
  if (retire === undefined || retire === profile || retire === '') return text;
  const lines = text.split('\n');
  const outside = lineScopes(lines);
  const at = lines.findIndex((line, index) => outside[index] === true && isProfileHeader(line, retire));
  const dropped = at < 0
    ? text
    : [...lines.slice(0, at), ...lines.slice(tableEnd(lines, outside, at))].join('\n');
  const parsed = parseSandbox(dropped, 'removing the old sandbox profile would leave the file unreadable');
  if (Object.prototype.hasOwnProperty.call(profileTables(parsed), retire)) {
    throw new Error(`the sandbox file still holds profiles.${retire}; it was left as it is`);
  }
  return dropped;
}

function tableEnd(lines: readonly string[], outside: readonly boolean[], at: number): number {
  let end = at + 1;
  while (end < lines.length && !(outside[end] === true && headerPath(lines[end] ?? '') !== null)) end++;
  return end;
}

function isProfileHeader(line: string, profile: string): boolean {
  const path = headerPath(line);
  return path !== null && path.length === 2 && path[0] === 'profiles' && path[1] === profile;
}

function sameValue(actual: unknown, wanted: unknown): boolean {
  if (Array.isArray(actual) || Array.isArray(wanted)) {
    return Array.isArray(actual) && Array.isArray(wanted) && actual.length === wanted.length &&
      actual.every((item, index) => sameValue(item, wanted[index]));
  }
  return actual === wanted;
}

/** A sandbox file parsed as a TOML document. A file that does not parse is not written: the
 *  error tells the caller why, and the seat is refused. */
function parseSandbox(text: string, prefix = 'the sandbox file is not valid TOML'): Record<string, unknown> {
  try {
    return parseToml(text);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    throw new Error(`${prefix} (${said}); it was left as it is`);
  }
}

function profileTables(parsed: Record<string, unknown>): Record<string, unknown> {
  const profiles = parsed.profiles;
  return profiles !== null && typeof profiles === 'object' && !Array.isArray(profiles)
    ? profiles as Record<string, unknown>
    : {};
}

/** The key path a table header line names, decoded. `[profiles.x]`, `[profiles.x] # note`,
 *  `[ profiles . "x" ]` and `[profiles.'x']` all name the same table; a line that is not a table
 *  header (`[[array]]`, a key, a continuation of a multi-line value) names nothing. */
function headerPath(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return null;
  let quote: '"' | "'" | null = null;
  let close = -1;
  for (let index = 1; index < trimmed.length; index++) {
    const char = trimmed[index]!;
    if (quote !== null) {
      if (quote === '"' && char === '\\') index++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === ']') {
      close = index;
      break;
    }
  }
  if (close < 0) return null;
  const rest = trimmed.slice(close + 1).trim();
  if (rest !== '' && !rest.startsWith('#')) return null;
  return keyPath(trimmed.slice(1, close));
}

function keyPath(inner: string): string[] | null {
  const parts: string[] = [];
  let part = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index]!;
    if (quote !== null) {
      part += char;
      if (quote === '"' && char === '\\' && index + 1 < inner.length) part += inner[++index]!;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      part += char;
    } else if (char === '.') {
      parts.push(part);
      part = '';
    } else part += char;
  }
  if (quote !== null) return null;
  parts.push(part);
  const keys: string[] = [];
  for (const raw of parts) {
    const key = bareOrQuoted(raw.trim());
    if (key === null) return null;
    keys.push(key);
  }
  return keys;
}

function bareOrQuoted(raw: string): string | null {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(`"${raw.slice(1, -1)}"`) as string;
    } catch {
      return null;
    }
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  return /^[A-Za-z0-9_-]+$/.test(raw) ? raw : null;
}

function fieldIndex(section: readonly string[], outside: readonly boolean[], key: string): number {
  return section.findIndex((line, at) => {
    const equal = line.indexOf('=');
    return outside[at] === true && equal > 0 && bareOrQuoted(line.slice(0, equal).trim()) === key;
  });
}

function upsertField(section: string[], outside: readonly boolean[], field: Field): boolean {
  const wanted = `${field.key} = ${field.value}`;
  const at = fieldIndex(section, outside, field.key);
  if (at >= 0) {
    const end = valueEnd(section, at);
    if (section.slice(at, end).join('\n').trim() === wanted) return false;
    section.splice(at, end - at, wanted);
    return true;
  }
  let insert = section.length;
  while (insert > 0 && (section[insert - 1] ?? '').trim() === '') insert--;
  section.splice(insert, 0, wanted);
  return true;
}

/** The line after a field's value: an array written over several lines is replaced whole, and a
 *  `#` comment, a quoted bracket or a bracket inside a multi-line string does not end it early. */
function valueEnd(section: string[], at: number): number {
  let open = 0;
  let state: StringState = 'none';
  for (let index = at; index < section.length; index++) {
    const step = scanLine(section[index] ?? '', state);
    open += step.open;
    state = step.state;
    if (open <= 0 && state === 'none') return index + 1;
  }
  return section.length;
}

/** A TOML string that can span lines. A single-line string never carries over, so only the
 *  multi-line forms are states here. */
type StringState = 'none' | 'basic' | 'literal';

/** For each line, whether it begins outside a multi-line string. */
function lineScopes(lines: readonly string[]): boolean[] {
  let state: StringState = 'none';
  return lines.map((line) => {
    const outside = state === 'none';
    state = scanLine(line, state).state;
    return outside;
  });
}

/** One line read with the string state carried from the line before: the brackets the line opens
 *  outside strings and comments, and the state the next line starts in. `#` ends a line only
 *  outside a string; a quoted bracket is text; a multi-line string keeps its contents opaque. */
function scanLine(line: string, state: StringState): { open: number; state: StringState } {
  let open = 0;
  let index = 0;
  if (state !== 'none') {
    const delimiter = state === 'basic' ? '"""' : "'''";
    const close = closingAt(line, 0, delimiter, state === 'basic');
    if (close < 0) return { open, state };
    index = afterQuotes(line, close, state === 'basic' ? '"' : "'");
    state = 'none';
  }
  while (index < line.length) {
    const char = line[index]!;
    if (char === '#') break;
    if (char === '[') {
      open++;
      index++;
      continue;
    }
    if (char === ']') {
      open--;
      index++;
      continue;
    }
    if (char === '"') {
      if (line.startsWith('"""', index)) {
        const close = closingAt(line, index + 3, '"""', true);
        if (close < 0) return { open, state: 'basic' };
        index = afterQuotes(line, close, '"');
        continue;
      }
      index = skipSingle(line, index, '"');
      continue;
    }
    if (char === "'") {
      if (line.startsWith("'''", index)) {
        const close = closingAt(line, index + 3, "'''", false);
        if (close < 0) return { open, state: 'literal' };
        index = afterQuotes(line, close, "'");
        continue;
      }
      index = skipSingle(line, index, "'");
      continue;
    }
    index++;
  }
  return { open, state };
}

/** The index after the single-line string that opens at `at`. A backslash escapes the next
 *  character in a basic string; an unterminated string is a parse error found elsewhere. */
function skipSingle(line: string, at: number, quote: string): number {
  let index = at + 1;
  while (index < line.length) {
    const char = line[index]!;
    if (quote === '"' && char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) return index + 1;
    index++;
  }
  return index;
}

/** The first closing delimiter, skipping a run a backslash escapes (`\"""` is content in a basic
 *  string). */
function closingAt(line: string, from: number, delimiter: string, escaped: boolean): number {
  for (let index = from; index <= line.length - delimiter.length; index++) {
    if (!line.startsWith(delimiter, index)) continue;
    if (escaped) {
      let slashes = 0;
      for (let back = index - 1; back >= 0 && line[back] === '\\'; back--) slashes++;
      if (slashes % 2 === 1) continue;
    }
    return index;
  }
  return -1;
}

/** The index after a run of quote characters that closes a multi-line string. A run of four or
 *  five carries one or two quotes of content before the delimiter. */
function afterQuotes(line: string, at: number, quote: string): number {
  let index = at;
  while (line[index] === quote) index++;
  return index;
}

function arrayValue(values: readonly string[]): string {
  return `[${values.map(tomlString).join(', ')}]`;
}
