import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdirSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isBriefEpoch } from '../launch/brief-id.ts';
import { historicalSeatRunner, seatProgramPath, seatRunner } from '../launch/seat-program.ts';
import { isLite } from '../lite.ts';
import { assertNoDuplicateJsonKeys } from '../mcp/json-text.ts';
import { shippedStartupReads } from '../profiles/profile.ts';
import { ownBlockHookSettings } from '../launch/block-hooks.ts';
import { ownVibeBlockHooks } from '../launch/vibe-block-hooks.ts';
import { readStateFile } from '../file-write.ts';

/** The machine-global lobby path for a given user home: `<home>/.config/team/lobby`. This is the
 *  lobby a team that sets neither `entity` nor `lobby` uses, the shape every team used before
 *  per-entity lobbies existed. The approval-store containment checks (`file/paths.ts`) stay on
 *  this folder: it, and the per-entity lobbies beside it, all sit under `<home>/.config/team`. */
export function lobbyDir(home: string = homedir()): string {
  return join(home, '.config', 'team', 'lobby');
}

/** A team’s dedicated worktree directory within a shared lobby. */
export function lobbyWorktreesDir(lobby: string, team: string): string {
  return join(lobby, '.worktrees', team);
}

/** How a team names the lobby its seats start and wait in. A team that sets neither key uses the
 *  machine-global lobby (`lobbyDir`), the backward-compatible default; one that sets `entity`
 *  gets a lobby of its own under `<home>/.config/team/lobbies/<slug>`; one that sets `lobby`
 *  names the folder outright (a `~` prefix is the home). */
export interface LobbyConfig {
  entity?: string | null;
  lobby?: string | null;
}

/** The path segment an entity resolves to under `.config/team/lobbies`. The section validator
 *  holds `entity` to the project-name shape — letters, digits, ".", "_" and "-", starting with a
 *  letter or digit — so lower-casing is the whole slug and never yields "", "." or "..". */
export function lobbySlug(entity: string): string {
  return entity.toLowerCase();
}

/** Expands a leading `~` to the home. A `~` anywhere else is left as written: the gate's own
 *  symlink and realpath checks refuse a path that does not resolve to a real folder under it. */
function expandHome(path: string, home: string): string {
  return resolve(path.replace(/^~(?=$|\/)/, home));
}

/**
 * The absolute lobby path a team operates on. Explicit `lobby` wins; then `entity`, under
 * `<home>/.config/team/lobbies/<slug>`; then, when neither is set, the machine-global lobby —
 * so a team that declares neither key is byte-for-byte unchanged.
 */
export function resolveLobby(home: string = homedir(), config?: LobbyConfig): string {
  if (config?.lobby) return expandHome(config.lobby, home);
  if (config?.entity) return join(home, '.config', 'team', 'lobbies', lobbySlug(config.entity));
  return lobbyDir(home);
}

/** The lobby entry a team's trust must list, spelled with a `~` when the lobby is under the home
 *  (so the block a migration prints stays portable), and absolute otherwise. For a team that sets
 *  neither key this is exactly `~/.config/team/lobby`, as it has always been. */
export function lobbyTrustEntry(home: string = homedir(), config?: LobbyConfig): string {
  const abs = resolveLobby(home, config);
  const rel = relative(home, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return abs;
  return `~/${rel.split(sep).join('/')}`;
}

/** The components from `home` (inclusive) down to the resolved lobby (inclusive): the chain the
 *  gate verifies and, with `create`, makes one at a time. For a lobby under the home this is
 *  `home`, every folder on the way, and the lobby itself; for the default lobby that is exactly
 *  `[home, .config, .config/team, .config/team/lobby]`. A lobby that is not under the home has no
 *  chain to walk through the home: only the home and the lobby are checked directly. */
function lobbyChain(home: string, lobby: string): string[] {
  const rel = relative(home, lobby);
  if (!rel) return [home];
  if (rel.startsWith('..') || isAbsolute(rel)) return [home, lobby];
  const chain = [home];
  let current = home;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    chain.push(current);
  }
  return chain;
}

export interface FsStats {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFile(): boolean;
  mode: number;
  uid: number;
  dev: number;
  ino: number;
}

/** What one `lstat` with `bigint: true` says of a declared file: the numbers, at full
 *  nanosecond resolution, a file created again under the same name cannot all keep. Where the
 *  platform reports no birth time, `birthtimeNs` is what that platform reports instead — zero,
 *  or the change time — and is never compared. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
}

export interface FsReader {
  lstat(path: string): FsStats;
  /** Optional symlink target reader (defaults to `readlinkSync`). */
  readlink?(path: string): string;
  /** A declared file's identity fields, at full resolution. Still only an `lstat`: the gate
   *  never opens a declared file. */
  lstatIdentity(path: string): FileIdentity;
  mkdir(path: string, options?: { mode?: number }): void;
  readdir(path: string): string[];
  realpath(path: string): string;
}

export const defaultFs: FsReader = {
  lstat: (p) => lstatSync(p),
  lstatIdentity: (p) => lstatSync(p, { bigint: true }),
  mkdir: (p, opts) => mkdirSync(p, { recursive: false, mode: opts?.mode }),
  readdir: (p) => readdirSync(p),
  realpath: (p) => realpathSync(p),
};

function codeOf(err: unknown): string {
  const error = err as { code?: string; message?: string };
  return String(error?.code ?? error?.message ?? 'unknown');
}

export type RepoSearch = { root: string | null; error?: { path: string; code: string } };

/** Walks ancestors for a `.git` entry. A read error other than absence is returned, never treated as "no repository". */
export function searchRepo(startPath: string, fs: FsReader = defaultFs): RepoSearch {
  let current = resolve(startPath);
  while (true) {
    const gitPath = join(current, '.git');
    try {
      const stat = fs.lstat(gitPath);
      if (stat.isDirectory() || stat.isFile()) return { root: current };
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') return { root: null, error: { path: gitPath, code: codeOf(err) } };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { root: null };
}

/** The repository that holds `startPath`, or null when none does. A read error is null here; the gate uses `searchRepo`. */
export function findRepoRoot(startPath: string, fs: FsReader = defaultFs): string | null {
  return searchRepo(startPath, fs).root;
}

export type LobbyGateResult =
  | { ok: true; path: string; dev: number; ino: number; files: readonly LobbyFileSeen[] }
  | { ok: true; missing: true }
  /** A refusal: `text` is the whole finding — the folders this machine resolved — for the
   *  terminal; `words` is the same cause with no folder in it, what a record and the log may
   *  hold. Every refusal arm authors both, so no later caller has to guess. */
  | { ok: false; problem: 'symlink' | 'owner' | 'mode' | 'not-empty' | 'repo' | 'not-directory' | 'not-file' | 'read-error' | string; text: string; words: string; component?: string };

/** One declared file the gate allowed: its path relative to the lobby, and the identity it
 *  carried when the gate read it — its device and inode, and what a file created again under
 *  the same name cannot keep even where the filesystem hands it the same inode number: its
 *  size, its inode change time and, where the platform reports one, its birth time, both at
 *  full nanosecond resolution. */
export interface LobbyFileSeen {
  path: string;
  dev: number;
  ino: number;
  size: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
}

export interface VerifyLobbyOptions {
  create?: boolean;
  getuid?: () => number;
  fs?: FsReader;
  /** Paths a shipped CLI reads at start. A `directory` entry includes its descendants.
   * Without `starts`, names match at any depth; with it, they are relative to each start.
   * Absent, nothing in the tree is refused for being read. */
  reads?: readonly LobbyRead[];
  /** Actual lobby starts. When supplied, only each CLI's startup paths relative to its
   * own cwd are startup reads; sibling folders and other CLIs' settings do not match.
   * An empty list still checks links and ownership but has no startup reads. */
  starts?: readonly { cli: string; cwd: string }[];
  /** Confirms a separate Git checkout whose startup instructions belong to that checkout. */
  checkout?: (path: string, stat: FsStats) => boolean;
  /** The resolved lobby the team operates on (`resolveLobby`). Absent, the machine-global lobby
   *  is used — the backward-compatible default for a team that sets neither `entity` nor
   *  `lobby`. The ancestor chain the gate verifies runs from the home down to this path. */
  lobby?: string;
  /** Explicit lite override (defaults to `isLite({ home, env })`). */
  lite?: boolean;
  /** Optional caller environment for lite detection (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Optional project root to pin the allowed `<project>/.claude/settings.local.json` symlink target. */
  projectRoot?: string;
  /** When set, top-level directory recursion in a shared lobby is scoped to these seat subfolder
   *  names (plus any top-level startup-read directories). Top-level entries (symlinks, ownership,
   *  startup-read files) and the lobby root chain are always verified. Omitted keeps the full walk. */
  seatFolders?: readonly string[];
  /** Actual fresh starts, separate from the whole declared team's closed walk. */
  launchingSeats?: readonly string[];
  /** A verified generated pair belongs to a seat outside this launch. `finding`
   * is the gate-authored startup refusal it supersedes, for a caller's earlier doctor pass. */
  onSkippedChannelPair?: (detail: { seat: string; path: string; finding: string }) => void;
}

function isOwnClaudeSettingsSymlink(
  childRel: string,
  full: string,
  home: string,
  fs: FsReader,
  options?: VerifyLobbyOptions,
): boolean {
  const liteOn = options?.lite ?? isLite({ home, env: options?.env ?? process.env });
  if (!liteOn) return false;
  if (!childRel.endsWith('/.claude/settings.json') || childRel.includes('..')) return false;
  let target: string;
  try {
    target = (fs.readlink ?? readlinkSync)(full);
  } catch {
    return false;
  }
  if (!isAbsolute(target) || !target.endsWith(`${sep}.claude${sep}settings.local.json`)) return false;
  if (options?.projectRoot !== undefined) {
    if (resolve(target) !== join(resolve(options.projectRoot), '.claude', 'settings.local.json')) return false;
    try {
      return !fs.lstat(target).isSymbolicLink();
    } catch {
      return false;
    }
  }
  const projectDir = dirname(dirname(target));
  try {
    let realProjectDir: string;
    try {
      realProjectDir = fs.realpath(projectDir);
    } catch {
      realProjectDir = resolve(projectDir);
    }
    const projectId = createHash('sha256').update(realProjectDir).digest('hex').slice(0, 12);
    const knownProject = existsSync(join(projectDir, '.agents', 'team.yaml'))
      || existsSync(join(home, '.config', 'team', 'team-config', `${projectId}.json`));
    return knownProject && !fs.lstat(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOwnedRegularJson(path: string, myUid: number, fs: FsReader): Record<string, unknown> | null {
  try {
    const st = fs.lstat(path);
    if (st.isSymbolicLink() || !st.isFile() || st.uid !== myUid) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.uid !== myUid || fst.nlink !== 1 || fst.size > 64 * 1024) return null;
      const raw = readFileSync(fd, 'utf8');
      assertNoDuplicateJsonKeys(raw);
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Verifies ONLY a TeamCLI-generated per-seat channel pair (`lobby/<seat>/.mcp.json` paired with
 *  `lobby/<seat>/.claude/settings.local.json`) for the seat being checked:
 *  - strictly `<seat>/.mcp.json` (never root `.mcp.json`, never deeper, never a symlink);
 *  - when `scopedSeats` is set, `<seat>` must belong to the launched team and its channel scope
 *    must match `options.projectRoot`;
 *  - `.mcp.json` holds ONLY `mcpServers['team-inbox']` invoking TeamCLI's own runner for `<seat>`;
 *  - approval holds ONLY `enabledMcpjsonServers: ['team-inbox']`, or the absent/empty
 *    legacy approval that the launch planner repairs before starting the CLI.
 *  For another unlaunched seat, the runner may be a historical installed CLI and the scope
 *  belongs to that seat's own team/session; its exact named approval must already exist.
 *  This shape can be skipped, never used to launch or admit that other seat's channel. */
function isOwnGeneratedChannelPair(
  lobby: string,
  childRel: string,
  full: string,
  myUid: number,
  home: string,
  fs: FsReader,
  scopedSeats: ReadonlySet<string> | null,
  foldName: (segment: string) => string,
  options?: VerifyLobbyOptions,
  otherSeat = false,
): boolean {
  const parts = childRel.split('/');
  if (parts.length !== 2 || parts[1] !== '.mcp.json') return false;
  const seat = parts[0]!;
  if (seat === '' || seat === '.' || seat === '..') return false;
  // Generated seat folders use the team schema's ASCII seat-name alphabet.
  if (otherSeat && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(seat)) return false;
  if (!otherSeat && scopedSeats !== null && !scopedSeats.has(foldName(seat))) return false;

  const mcp = readOwnedRegularJson(full, myUid, fs);
  if (mcp === null) return false;
  const topKeys = Object.keys(mcp);
  if (topKeys.length !== 1 || topKeys[0] !== 'mcpServers') return false;
  const servers = mcp.mcpServers;
  if (!isPlainObject(servers)) return false;
  const serverKeys = Object.keys(servers);
  if (serverKeys.length !== 1 || serverKeys[0] !== 'team-inbox') return false;

  const entry = servers['team-inbox'];
  if (!isPlainObject(entry) || Object.keys(entry).sort().join(',') !== 'args,command,env') return false;
  const runner = seatRunner(home);
  if (!Array.isArray(entry.args) || entry.args.some((word) => typeof word !== 'string')) return false;
  const args = entry.args as string[];
  if ((args.length !== 7 && args.length !== 9)
    || !((entry.command === runner.command && args[0] === runner.entry)
      || (entry.command === '/bin/sh' && args[0] === seatProgramPath(home))
      || (otherSeat && historicalSeatRunner(home, entry.command, args[0]!)))
    || args[1] !== 'mcp' || args[2] !== 'serve'
    || args[3] !== '--seat' || args[4] !== seat
    || args[5] !== '--session' || args[6] === ''
    || (args.length === 9 && (args[7] !== '--epoch' || !isBriefEpoch(args[8])))) {
    return false;
  }

  const env = entry.env;
  if (!isPlainObject(env) || typeof env.TEAMCLI_CHANNEL_SCOPE !== 'string') return false;
  const envKeys = Object.keys(env).sort().join(',');
  const envAllowed = envKeys === 'TEAMCLI_CHANNEL_SCOPE'
    || (envKeys === 'TALKYAI_CARRIER,TALKY_SEAT,TALKY_TOKEN_FILE,TEAMCLI_CHANNEL_SCOPE'
      && env.TALKYAI_CARRIER === '1'
      && typeof env.TALKY_SEAT === 'string' && env.TALKY_SEAT !== ''
      && typeof env.TALKY_TOKEN_FILE === 'string' && env.TALKY_TOKEN_FILE !== '');
  if (!envAllowed) return false;

  let scope: unknown;
  try {
    assertNoDuplicateJsonKeys(env.TEAMCLI_CHANNEL_SCOPE);
    scope = JSON.parse(env.TEAMCLI_CHANNEL_SCOPE);
  } catch { return false; }
  if (!isPlainObject(scope) || scope.v !== 1 || scope.seat !== seat || scope.session !== args[6]
    || typeof scope.team !== 'string' || scope.team === '') {
    return false;
  }
  if (otherSeat && (Object.keys(scope).sort().join(',') !== 'seat,session,team,v' || !/^[0-9a-f]{12}$/.test(scope.team))) return false;
  if (!otherSeat && options?.projectRoot !== undefined && scopedSeats !== null) {
    let realProjectDir: string;
    try { realProjectDir = fs.realpath(options.projectRoot); }
    catch { realProjectDir = resolve(options.projectRoot); }
    const expectedTeam = createHash('sha256').update(realProjectDir).digest('hex').slice(0, 12);
    if (scope.team !== expectedTeam) return false;
  }

  // Older generated pairs can lack their approval. Only absence or the empty/closed
  // named approval is repairable; symlinks, extra settings and other approvals stay foreign.
  const claudeDir = join(lobby, seat, '.claude');
  try {
    const dirStat = fs.lstat(claudeDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== myUid) return false;
  } catch (error) {
    return !otherSeat && (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  const approvalPath = join(claudeDir, 'settings.local.json');
  try { fs.lstat(approvalPath); }
  catch (error) { return !otherSeat && (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  const settings = readOwnedRegularJson(approvalPath, myUid, fs);
  if (settings === null) return false;
  const settingKeys = Object.keys(settings);
  if (settingKeys.some((key) => key !== 'enabledMcpjsonServers' && key !== 'hooks')) return false;
  if (settings.hooks !== undefined && !ownBlockHookSettings(settings.hooks, seat, args[6]!, scope.team as string, home)) return false;
  const enabled = settings.enabledMcpjsonServers;
  if (otherSeat && (!Array.isArray(enabled) || enabled.length !== 1 || enabled[0] !== 'team-inbox')) return false;
  if (enabled !== undefined && (!Array.isArray(enabled) || enabled.length > 1 || enabled.some((name) => name !== 'team-inbox'))) return false;
  return true;
}

type CompCheck = { ok: true; stat: FsStats } | { ok: false; problem: string; text: string; words: string; component?: string };

type TreeCheck = { ok: true; files: LobbyFileSeen[] } | { ok: false; problem: string; text: string; words: string };

/** A path a shipped CLI reads at start. `directory` matches that directory and everything
 *  under it. `clis` is the profile `cli` names, in ship order. */
export interface LobbyRead {
  path: string;
  directory: boolean;
  clis: readonly string[];
}

function cliList(clis: readonly string[]): string {
  if (clis.length <= 1) return clis[0] ?? '';
  if (clis.length === 2) return `${clis[0]} and ${clis[1]}`;
  return `${clis.slice(0, -1).join(', ')} and ${clis[clis.length - 1]}`;
}

function readBy(rel: string, reads: readonly LobbyRead[], anchored = false): readonly string[] {
  const clis: string[] = [];
  for (const read of reads) {
    const actual = anchored ? rel.normalize('NFC').toLowerCase() : rel;
    const wanted = anchored ? read.path.normalize('NFC').toLowerCase() : read.path;
    const hit = read.directory
      ? actual === wanted || actual.startsWith(`${wanted}/`) || (!anchored && (actual.endsWith(`/${wanted}`) || actual.includes(`/${wanted}/`)))
      : actual === wanted || (!anchored && actual.endsWith(`/${wanted}`));
    if (!hit) continue;
    for (const cli of read.clis) if (!clis.includes(cli)) clis.push(cli);
  }
  return clis;
}

/** The lobby's whole tree. A symbolic link or a file owned by someone else is refused
 *  wherever it sits in the closed walk. Startup reads are anchored to actual starts when
 *  supplied; legacy callers keep their whole-tree read policy. Collect every refusal without
 *  following unsafe entries. Only the generated-channel exception opens its named JSON pair. */
function checkClosedTree(lobby: string, reads: readonly LobbyRead[], fs: FsReader, myUid: number, checkout?: VerifyLobbyOptions['checkout'], home: string = homedir(), options?: VerifyLobbyOptions): TreeCheck {
  const anchored = options?.starts !== undefined;
  if (options?.starts !== undefined) {
    const scoped: LobbyRead[] = [];
    for (const start of options.starts) {
      const rel = relative(resolve(lobby), resolve(start.cwd)).split(sep).join('/');
      if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
        return { ok: false, problem: 'startup-read', text: `the lobby ${lobby}: a startup folder is outside it`,
          words: 'the lobby: a startup folder is outside it' };
      }
      for (const read of reads.filter((one) => one.clis.includes(start.cli))) {
        scoped.push({ ...read, path: rel === '' ? read.path : `${rel}/${read.path}`, clis: [start.cli] });
      }
    }
    reads = scoped;
  }
  const findings: Extract<TreeCheck, { ok: false }>[] = [];
  const refuseRead = (rel: string, clis: readonly string[]): Extract<TreeCheck, { ok: false }> => ({
    ok: false, problem: 'startup-read',
    text: `the lobby ${lobby}: ${rel} is read at start by ${cliList(clis)}`,
    words: `the lobby: ${rel} is read at start by ${cliList(clis)}`,
  });
  const foldName = (segment: string): string => segment.normalize('NFC').toLowerCase();
  const scopedSeats = options?.seatFolders === undefined
    ? null
    : new Set(
        options.seatFolders
          .filter((s) => s !== '' && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\'))
          .map(foldName),
      );
  const foldedReadPrefixes = scopedSeats === null
    ? null
    : new Set(
        [...reads, ...shippedStartupReads()]
          .map((r) => foldName(r.path.split('/')[0] ?? ''))
          .filter((prefix) => prefix !== ''),
      );

  const walk = (rel: string, checkReads: boolean): void => {
    let entries: string[];
    try {
      entries = fs.readdir(rel === '' ? lobby : join(lobby, rel));
    } catch (err) {
      findings.push({
        ok: false, problem: 'read-error',
        text: `the lobby ${lobby}: ${rel || '.'} cannot be listed: ${codeOf(err)}`,
        words: `the lobby: ${rel || '.'} cannot be listed`,
      });
      return;
    }
    for (const name of entries) {
      const childRel = rel === '' ? name : `${rel}/${name}`;
      const full = join(lobby, childRel);
      let stat: FsStats;
      try {
        stat = fs.lstat(full);
      } catch (err) {
        findings.push({
          ok: false, problem: 'read-error',
          text: `the lobby ${lobby}: cannot read ${full}: ${codeOf(err)}`,
          words: `the lobby: ${childRel} cannot be read`,
        });
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (isOwnClaudeSettingsSymlink(childRel, full, home, fs, options)) continue;
        findings.push({
          ok: false, problem: 'symlink',
          text: `the lobby ${lobby}: ${full} is a symbolic link`,
          words: `the lobby: ${childRel} is a symbolic link`,
        });
        continue;
      }
      if (stat.uid !== myUid) {
        findings.push({
          ok: false, problem: 'owner',
          text: `the lobby ${lobby}: ${full} is not owned by you`,
          words: `the lobby: ${childRel} is not owned by you`,
        });
        continue;
      }
      // A directory is walked first, so a file under a read directory is named itself.
      // An empty directory that is itself a read is named after the walk finds nothing.
      const ownCheckout = checkReads && stat.isDirectory() && checkout?.(full, stat) === true;
      const foldedName = foldName(name);
      const isReadPrefix = foldedReadPrefixes !== null && foldedReadPrefixes.has(foldedName);
      const inScope = rel !== '' || scopedSeats === null || scopedSeats.has(foldedName) || isReadPrefix || readBy(childRel, reads, anchored).length > 0;
      const before = findings.length;
      if (stat.isDirectory() && inScope) {
        walk(childRel, checkReads && !ownCheckout);
      }
      // Name the refusing children; an empty startup-read directory is named itself.
      const clis = checkReads && !ownCheckout && findings.length === before ? readBy(childRel, reads, anchored) : [];
      if (clis.length) {
        if (childRel.endsWith('.vibe/hooks.toml') && stat.isFile() && stat.uid === myUid) {
          try {
            const text = readStateFile(full, undefined, lobby);
            if (text !== null && ownVibeBlockHooks(text, home, options?.projectRoot)) continue;
          } catch { /* The ordinary startup-file refusal below remains authoritative. */ }
        }
        const seat = childRel.split('/')[0]!;
        if (options?.launchingSeats !== undefined
          && !options.launchingSeats.includes(seat)
          && isOwnGeneratedChannelPair(lobby, childRel, full, myUid, home, fs, scopedSeats, foldName, options, true)) {
          options.onSkippedChannelPair?.({ seat, path: childRel, finding: refuseRead(childRel, clis).text });
          continue;
        }
        if (childRel.endsWith('/.mcp.json')
          && isOwnGeneratedChannelPair(lobby, childRel, full, myUid, home, fs, scopedSeats, foldName, options)) {
          continue;
        }
        findings.push(refuseRead(childRel, clis));
      }
    }
  };

  walk('', reads.length > 0);
  if (findings.length > 0) {
    return { ...findings[0]!, text: findings.map((one) => one.text).join('\n'),
      words: findings.map((one) => one.words).join('; ') };
  }
  return { ok: true, files: [] };
}

/**
 * Verifies the lobby folder and every component from `home` down to it.
 * When `create` is set, missing components are made one at a time, without following a link,
 * and the lobby is created with mode `0700` in its own mkdir call, as are `~/.config` and the
 * folders under `~/.config/team` on the way — this runtime applies that mode under umask 022, 002
 * and 077 alike: a umask only takes bits away — and nothing chmods it afterwards: the mode is checked
 * below and a wrong one is refused, never repaired, so no link swapped in after creation can
 * steer a mode change at a folder the gate did not create. The successful result's `path` is
 * the canonical path rebuilt from the components just `lstat`ed: the same string `realpath` of
 * the lobby returned. A read-only check of a lobby that is simply absent — including when
 * `~/.config` or `team` is not there yet — is `{ missing: true }`, not a failure.
 *
 * With `reads`, startup paths refuse at any depth unless `starts` anchors them to the
 * actual launch folders and CLIs. Links and wrong owners still refuse in the closed tree.
 * All readable findings are collected; a refused directory is never followed. The only
 * opened files are the named JSON pair checked by the generated-channel exception.
 */
export function verifyLobby(home: string, options?: VerifyLobbyOptions): LobbyGateResult {
  const lobby = options?.lobby ?? lobbyDir(home);
  const fs = options?.fs ?? defaultFs;
  const myUid = options?.getuid ? options.getuid() : process.getuid?.() ?? 0;

  const chain = lobbyChain(home, lobby);

  // How a refusal's words name the component that caused it, without the folder itself: the
  // lobby, your home folder, or a folder on the way to it. The words travel in records and the
  // log; the folder travels only in `text`, on the terminal.
  const where = (comp: string): string =>
    comp === lobby ? 'it' : comp === home ? 'your home folder' : 'a folder on the way to it';

  function checkComp(comp: string): CompCheck {
    let stat: FsStats;
    try {
      stat = fs.lstat(comp);
    } catch (err) {
      if (codeOf(err) === 'ENOENT') {
        return {
          ok: false, problem: 'not-directory',
          text: `the lobby ${lobby}: ${comp} does not exist`,
          words: `the lobby: ${where(comp)} is not there`,
          component: comp,
        };
      }
      return {
        ok: false, problem: 'read-error',
        text: `the lobby ${lobby}: cannot read ${comp}: ${codeOf(err)}`,
        words: `the lobby: ${where(comp)} cannot be read`,
        component: comp,
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false, problem: 'symlink',
        text: `the lobby ${lobby}: ${comp} is a symbolic link`,
        words: `the lobby: ${where(comp)} is a symbolic link`,
        component: comp,
      };
    }
    if (!stat.isDirectory()) {
      const text = comp === lobby ? `the lobby ${lobby}: is not a directory` : `the lobby ${lobby}: ${comp} is not a directory`;
      return { ok: false, problem: 'not-directory', text, words: `the lobby: ${where(comp)} is not a directory`, component: comp };
    }
    if (stat.uid !== myUid) {
      return {
        ok: false, problem: 'owner',
        text: `the lobby ${lobby}: ${comp} is not owned by you`,
        words: `the lobby: ${where(comp)} is not owned by you`,
        component: comp,
      };
    }
    return { ok: true, stat };
  }

  const homeCheck = checkComp(home);
  if (!homeCheck.ok) return homeCheck;
  const teamRoot = join(home, '.config', 'team');

  if (options?.create) {
    for (let i = 1; i < chain.length; i++) {
      const comp = chain[i] as string;
      const parent = chain[i - 1] as string;
      const parentCheck = checkComp(parent);
      if (!parentCheck.ok) return parentCheck;

      try {
        fs.lstat(comp);
      } catch (err) {
        if (codeOf(err) !== 'ENOENT') {
          return {
            ok: false, problem: 'read-error',
            text: `the lobby ${lobby}: cannot read ${comp}: ${codeOf(err)}`,
            words: `the lobby: ${where(comp)} cannot be read`,
            component: comp,
          };
        }
        try {
          // `~/.config` and every folder under TeamCLI's own `~/.config/team` are made 0700 like
          // the lobby, so no umask leaves them writable by the group; a folder elsewhere on the
          // way to a lobby the team file places keeps the umask's mode.
          const own = comp === join(home, '.config') || comp === teamRoot || comp.startsWith(`${teamRoot}${sep}`);
          fs.mkdir(comp, comp === lobby || own ? { mode: 0o700 } : undefined);
        } catch (mkErr) {
          return {
            ok: false, problem: 'not-directory',
            text: `the lobby ${lobby}: failed to create ${comp}: ${codeOf(mkErr)}`,
            words: `the lobby: ${where(comp)} could not be created`,
            component: comp,
          };
        }
      }

      const seen = checkComp(comp);
      if (!seen.ok) return seen;
    }
  } else {
    for (const comp of chain) {
      let stat: FsStats;
      try {
        stat = fs.lstat(comp);
      } catch (err) {
        if (codeOf(err) === 'ENOENT') {
          if (comp === home) {
            return {
              ok: false, problem: 'not-directory',
              text: `the lobby ${lobby}: ${comp} does not exist`,
              words: `the lobby: ${where(comp)} is not there`,
              component: comp,
            };
          }
          return { ok: true, missing: true };
        }
        return {
          ok: false, problem: 'read-error',
          text: `the lobby ${lobby}: cannot read ${comp}: ${codeOf(err)}`,
          words: `the lobby: ${where(comp)} cannot be read`,
          component: comp,
        };
      }
      if (stat.isSymbolicLink()) {
        return {
          ok: false, problem: 'symlink',
          text: `the lobby ${lobby}: ${comp} is a symbolic link`,
          words: `the lobby: ${where(comp)} is a symbolic link`,
          component: comp,
        };
      }
      if (!stat.isDirectory()) {
        const text = comp === lobby ? `the lobby ${lobby}: is not a directory` : `the lobby ${lobby}: ${comp} is not a directory`;
        return { ok: false, problem: 'not-directory', text, words: `the lobby: ${where(comp)} is not a directory`, component: comp };
      }
      if (stat.uid !== myUid) {
        return {
          ok: false, problem: 'owner',
          text: `the lobby ${lobby}: ${comp} is not owned by you`,
          words: `the lobby: ${where(comp)} is not owned by you`,
          component: comp,
        };
      }
    }
  }

  for (const comp of chain) {
    const verified = checkComp(comp);
    if (!verified.ok) return verified;
  }

  let homeReal: string;
  try {
    homeReal = fs.realpath(home);
  } catch (err) {
    return {
      ok: false, problem: 'read-error',
      text: `the lobby ${lobby}: cannot resolve ${home}: ${codeOf(err)}`,
      words: 'the lobby: your home folder cannot be resolved',
    };
  }
  // The lobby's canonical path anchored to the canonical home: the same relative tail the
  // resolved lobby has from the home. For the default lobby this is `<homeReal>/.config/team/lobby`,
  // as before. A lobby that is not under the home keeps its own resolved path.
  const lobbyRel = relative(home, lobby);
  const expectedLobby = lobbyRel && !lobbyRel.startsWith('..') && !isAbsolute(lobbyRel)
    ? join(homeReal, lobbyRel)
    : lobby;

  let real: string;
  try {
    real = fs.realpath(lobby);
  } catch (err) {
    return {
      ok: false, problem: 'symlink',
      text: `the lobby ${lobby}: cannot resolve canonical path: ${codeOf(err)}`,
      words: 'the lobby: its canonical path cannot be resolved',
    };
  }
  if (real !== expectedLobby) {
    return {
      ok: false, problem: 'symlink',
      text: `the lobby ${lobby}: canonical path ${real} does not match ${expectedLobby}`,
      words: 'the lobby: its canonical path leads somewhere else',
    };
  }

  let lobbyStat: FsStats;
  try {
    lobbyStat = fs.lstat(lobby);
  } catch (err) {
    return {
      ok: false, problem: 'read-error',
      text: `the lobby ${lobby}: cannot read ${lobby}: ${codeOf(err)}`,
      words: 'the lobby: it cannot be read',
      component: lobby,
    };
  }
  const mode = lobbyStat.mode & 0o7777;
  if (mode !== 0o700) {
    return {
      ok: false, problem: 'mode',
      text: `the lobby ${lobby}: has mode 0${mode.toString(8)}, not 0700`,
      words: `the lobby: it has mode 0${mode.toString(8)}, not 0700`,
    };
  }

  const tree = checkClosedTree(lobby, options?.reads ?? [], fs, myUid, options?.checkout, home, options);
  if (!tree.ok) return tree;

  const logicalRepo = searchRepo(lobby, fs);
  if (logicalRepo.error) {
    return {
      ok: false, problem: 'repo',
      text: `the lobby ${lobby}: cannot read ${logicalRepo.error.path}: ${logicalRepo.error.code}`,
      words: `the lobby: it cannot be checked for a repository above it (${logicalRepo.error.code})`,
    };
  }
  if (logicalRepo.root) {
    return {
      ok: false, problem: 'repo',
      text: `the lobby ${lobby}: is inside the repository ${logicalRepo.root}`,
      words: 'the lobby: it is inside a repository',
    };
  }
  const canonicalRepo = searchRepo(real, fs);
  if (canonicalRepo.error) {
    return {
      ok: false, problem: 'repo',
      text: `the lobby ${lobby}: cannot read ${canonicalRepo.error.path}: ${canonicalRepo.error.code}`,
      words: `the lobby: it cannot be checked for a repository above it (${canonicalRepo.error.code})`,
    };
  }
  if (canonicalRepo.root) {
    return {
      ok: false, problem: 'repo',
      text: `the lobby ${lobby}: is inside the repository ${canonicalRepo.root}`,
      words: 'the lobby: its canonical path is inside a repository',
    };
  }

  return { ok: true, path: real, dev: lobbyStat.dev, ino: lobbyStat.ino, files: tree.files };
}

/** The lobby the gate verified, so a later check can say it is still the same folder — and
 *  the declared files it allowed then, so the same check can say each is still the file the
 *  gate read: same device and inode, size and times. Absent when the caller recorded none, as
 *  before this field existed. */
export interface LobbySeen {
  path: string;
  dev: number;
  ino: number;
  files?: readonly LobbyFileSeen[];
}

/** Whether a declared file is still the one the gate read: the same device and inode, and —
 *  because a deleted file's inode can be handed straight to a new file under the same name —
 *  the same size and the same inode change time, and the same birth time where the platform
 *  reports one at both reads. What remains possible, and is said in the docs: a file rewritten
 *  in place inside one filesystem timestamp tick, without a size change. */
function isSameFile(seen: LobbyFileSeen, read: LobbyFileSeen): boolean {
  if (seen.dev !== read.dev || seen.ino !== read.ino) return false;
  if (seen.size !== read.size || seen.ctimeNs !== read.ctimeNs) return false;
  if (seen.birthtimeNs !== 0n && read.birthtimeNs !== 0n && seen.birthtimeNs !== read.birthtimeNs) return false;
  return true;
}

/**
 * A refusal, in the two forms the run needs: `reason` is the cause in words, with no folder
 * this machine resolved — what a seat's record and the log may hold; `detail` is the fuller
 * sentence, the folder included, said on stderr under the record, for the owner's terminal
 * only.
 */
export type LobbyRefusal = { reason: string; detail: string };

/**
 * The confirmation a starting folder gets directly before it is used: the gate's own checks
 * again, and that it is still the folder the gate read — the same canonical path, the same
 * device and inode. Null when it is; the refusal when it is not — the gate's own words and
 * text where the check refuses, so the operator reads the same cause the gate would have
 * given. Used by `up` and `add` before each workspace they make in the lobby, with nothing
 * between this and the create.
 */
export function recheckLobby(
  home: string,
  seen: LobbySeen,
  options?: Omit<VerifyLobbyOptions, 'create'>,
): LobbyRefusal | null {
  const again = verifyLobby(home, { ...options, create: false });
  if (!again.ok) return { reason: again.words, detail: again.text };
  if (!('path' in again)) {
    return { reason: 'the lobby: it is not there any more', detail: `the lobby ${seen.path}: it is not there any more` };
  }
  if (again.path !== seen.path || again.dev !== seen.dev || again.ino !== seen.ino) {
    return {
      reason: 'the lobby: it is not the folder the gate read',
      detail: `the lobby ${seen.path}: it is not the folder the gate read`,
    };
  }
  // The whole tree is re-checked above; what remains is that each file the gate allowed is
  // still the file it read — the same device and inode, and the size and times a file created
  // again under the same name cannot keep, because a deleted file's inode can be handed
  // straight to a new file on that name (Linux did, in CI, twice). A file gone missing is
  // allowed: the CLI that made it may have removed it, and a later check will see the lobby
  // clean again.
  const now = new Map(again.files.map((one) => [one.path, one]));
  for (const one of seen.files ?? []) {
    const read = now.get(one.path);
    if (read && !isSameFile(one, read)) {
      return {
        reason: `the lobby: ${one.path} is not the file the gate read`,
        detail: `the lobby ${seen.path}: ${one.path} is not the file the gate read`,
      };
    }
  }
  return null;
}
