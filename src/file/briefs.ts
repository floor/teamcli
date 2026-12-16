// Shared validation and resolution for a team's declared `briefs` folder.
// Used both when validating/editing `team.yaml` (`mode: 'config'`) and when resolving
// a lead's allowed write root at launch (`mode: 'launch'`).
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { entityFolders } from '../entities.ts';
import { readTeams } from '../registry/teams.ts';
import { readState, type SessionState } from '../state.ts';
import { effectiveTeamWorktreePaths, realLanding, type EffectiveWorktreeSeat } from '../worktree/place.ts';
import { parseYaml, toValue } from '../yaml.ts';
import { fillRootWords } from './root-word.ts';
import type { TeamFile } from './types.ts';
import { credentialGrantBoundaries } from '../launch/grok-sandbox-deny.ts';

export type BriefsResolution =
  | { kind: 'none' }
  | { kind: 'missing'; path: string; note: string }
  | { kind: 'ok'; path: string }
  | { kind: 'refused'; why: string };

function expandHome(raw: string, home: string): string {
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith(`~${sep}`)) return join(home, raw.slice(2));
  return raw;
}

function canonicalExistingOrResolved(target: string): { ok: true; path: string; exists: boolean } | { ok: false; why: string } {
  let lstat: ReturnType<typeof lstatSync> | null = null;
  try {
    lstat = lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { ok: false, why: `cannot inspect "${target}": ${(error as Error).message}` };
    }
  }
  if (lstat !== null) {
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      return { ok: false, why: `"${target}" is a broken symlink or unreadable` };
    }
    try {
      if (!statSync(real).isDirectory()) {
        return { ok: false, why: `"${target}" must be a directory` };
      }
    } catch {
      return { ok: false, why: `"${target}" cannot be read as a directory` };
    }
    return { ok: true, path: real, exists: true };
  }
  // Target does not exist yet: walk up to nearest existing ancestor and realpath it so
  // symlink escapes in any parent segment are caught even when the leaf does not exist.
  const tail: string[] = [];
  let cursor = resolve(target);
  while (true) {
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { ok: false, why: `cannot inspect ancestor "${cursor}": ${(error as Error).message}` };
      }
    }
    if (st !== null) {
      let realAncestor: string;
      try {
        realAncestor = realpathSync(cursor);
      } catch {
        return { ok: false, why: `ancestor "${cursor}" is a broken symlink or unreadable` };
      }
      return { ok: true, path: join(realAncestor, ...tail.reverse()), exists: false };
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return { ok: true, path: resolve(target), exists: false };
    }
    tail.push(basename(cursor));
    cursor = parent;
  }
}

function isInside(parent: string, child: string): boolean {
  return child !== parent && child.startsWith(`${parent}${sep}`);
}

function hasGitSegment(path: string, entityRoot: string): boolean {
  const rel = path.slice(entityRoot.length + 1);
  return rel.split(sep).some((seg) => seg === '.git');
}

function isGitDirOrWorktree(path: string, exists: boolean): string | null {
  if (!exists) return null;
  if (existsSync(join(path, '.git'))) {
    return `"${path}" is a git worktree or checkout; briefs must be a dedicated folder`;
  }
  if (existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects'))) {
    return `"${path}" is a git directory; briefs must be a dedicated folder`;
  }
  return null;
}

function sessionsOfState(root: string): { ok: true; sessions: Pick<SessionState, 'seats' | 'worktrees'>[] } | { ok: false; why: string } {
  try {
    const state = readState(join(root, '.agents'));
    return { ok: true, sessions: Object.values(state.sessions ?? {}) };
  } catch (error) {
    return { ok: false, why: `cannot read team state at ${join(root, '.agents', 'team.state.json')}: ${(error as Error).message}` };
  }
}

/** Lightly reads a sibling team's `team.yaml` (without recursive `validateTeamFile`) to extract
 *  its `workspace` and `seats` so its effective worktrees are excluded across the whole entity.
 *  Missing/unreadable files are skippable; malformed files still fail closed. */
function readSiblingTeamSpec(root: string, home: string): {
  ok: true;
  spec: {
    project?: string;
    workspaceMode?: 'worktree' | 'shared';
    workspacePath?: string | null;
    seats: EffectiveWorktreeSeat[];
  };
} | { ok: false; why: string; skip?: true } {
  const path = join(root, '.agents', 'team.yaml');
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) {
    const why = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
    return { ok: false, skip: true, why: `briefs: skipped sibling team.yaml at ${path} (${why}); its registered root remains protected` };
  }
  try {
    const tree = parseYaml(text);
    fillRootWords(tree, home, { unfilled: 'keep' });
    const val = toValue(tree);
    if (val === null || typeof val !== 'object' || Array.isArray(val)) {
      return { ok: false, why: `sibling team.yaml at ${path} is not a YAML map` };
    }
    const obj = val as Record<string, unknown>;
    const project = typeof obj.project === 'string' ? obj.project : undefined;
    const ws = obj.workspace !== null && typeof obj.workspace === 'object' && !Array.isArray(obj.workspace)
      ? (obj.workspace as Record<string, unknown>)
      : undefined;
    const workspaceMode = ws?.mode === 'shared' || ws?.mode === 'worktree' ? ws.mode : undefined;
    const workspacePath = typeof ws?.path === 'string' ? ws.path : null;
    const seats: EffectiveWorktreeSeat[] = [];
    if (Array.isArray(obj.seats)) {
      for (const item of obj.seats) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
        const s = item as Record<string, unknown>;
        if (typeof s.name !== 'string' || s.name === '') continue;
        seats.push({
          name: s.name,
          ...(typeof s.cli === 'string' ? { cli: s.cli } : {}),
          ...(typeof s.cwd === 'string' ? { cwd: s.cwd } : {}),
          ...(s.mode === 'worktree' || s.mode === 'shared' ? { mode: s.mode } : {}),
        });
      }
    }
    return { ok: true, spec: { project, workspaceMode, workspacePath, seats } };
  } catch (error) {
    return { ok: false, why: `sibling team.yaml at ${path} could not be parsed: ${(error as Error).message}` };
  }
}

function collectEntityExclusions(input: {
  home: string;
  entity: string;
  root?: string;
  project?: string;
  workspaceMode?: 'worktree' | 'shared';
  workspacePath?: string | null;
  seats?: readonly EffectiveWorktreeSeat[];
  note?: (message: string) => void;
}): { ok: true; seatWorktrees: string[]; workspaceParents: string[]; otherTeamRoots: string[] } | { ok: false; why: string } {
  const seatWorktrees = new Set<string>();
  const workspaceParents = new Set<string>();
  const otherTeamRoots = new Set<string>();
  const currentRootReal = input.root === undefined ? null : realLanding(input.root, '.').real;

  if (input.root !== undefined) {
    const ownStates = sessionsOfState(input.root);
    if (!ownStates.ok) return ownStates;
    const own = effectiveTeamWorktreePaths({
      root: input.root,
      ...(input.project === undefined ? {} : { project: input.project }),
      ...(input.workspaceMode === undefined ? {} : { workspaceMode: input.workspaceMode }),
      ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
      seats: input.seats ?? [],
      states: ownStates.sessions,
    });
    for (const p of own.seatWorktrees) seatWorktrees.add(p);
    for (const p of own.workspaceParents) workspaceParents.add(p);
  }

  let teams: ReturnType<typeof readTeams>;
  try {
    teams = readTeams(input.home);
  } catch (error) {
    return { ok: false, why: `cannot read team registry: ${(error as Error).message}` };
  }
  for (const record of Object.values(teams)) {
    if (record.entity !== input.entity || typeof record.root !== 'string' || record.root === '') continue;
    const recRootReal = realLanding(record.root, '.').real;
    if (currentRootReal !== null && recRootReal === currentRootReal) continue;
    if (otherTeamRoots.has(recRootReal)) continue;
    otherTeamRoots.add(recRootReal);
    const siblingRead = readSiblingTeamSpec(record.root, input.home);
    if (!siblingRead.ok) {
      if (!siblingRead.skip) return siblingRead;
      input.note?.(siblingRead.why);
      continue;
    }
    const siblingStates = sessionsOfState(record.root);
    if (!siblingStates.ok) return siblingStates;
    const spec = siblingRead.spec;
    const sibling = effectiveTeamWorktreePaths({
      root: record.root,
      project: spec.project ?? record.project,
      ...(spec.workspaceMode === undefined ? {} : { workspaceMode: spec.workspaceMode }),
      ...(spec.workspacePath === undefined ? {} : { workspacePath: spec.workspacePath }),
      seats: spec.seats,
      states: siblingStates.sessions,
    });
    for (const p of sibling.seatWorktrees) seatWorktrees.add(p);
    for (const p of sibling.workspaceParents) workspaceParents.add(p);
  }

  return {
    ok: true,
    seatWorktrees: [...seatWorktrees],
    workspaceParents: [...workspaceParents],
    otherTeamRoots: [...otherTeamRoots],
  };
}

export function resolveBriefsDir(input: {
  raw: string | undefined | null;
  home: string;
  entity: string | null | undefined;
  root?: string;
  project?: string;
  workspaceMode?: 'worktree' | 'shared';
  workspacePath?: string | null;
  seats?: readonly EffectiveWorktreeSeat[];
  mode: 'config' | 'launch';
  note?: (message: string) => void;
}): BriefsResolution {
  if (input.raw === undefined || input.raw === null) return { kind: 'none' };
  const trimmed = input.raw.trim();
  if (trimmed === '') return { kind: 'refused', why: 'briefs must be a non-empty folder path' };
  if (/[\x00-\x1f\x7f`]/.test(trimmed)) {
    return { kind: 'refused', why: 'briefs must not contain control characters or backticks' };
  }
  if (input.entity === null || input.entity === undefined || input.entity === '') {
    return { kind: 'refused', why: 'briefs requires entity: so the folder can be bounded to the entity root' };
  }
  const folders = entityFolders(input.home, input.entity);
  if (!folders.ok || folders.root === null) {
    return { kind: 'refused', why: `entity "${input.entity}" declares no entity root on this machine` };
  }
  const boundary = canonicalExistingOrResolved(resolve(expandHome(folders.root, input.home)));
  if (!boundary.ok) return { kind: 'refused', why: `entity root: ${boundary.why}` };
  const entityRoot = boundary.path;

  const expanded = expandHome(trimmed, input.home);
  if (!isAbsolute(expanded)) {
    return { kind: 'refused', why: `briefs "${trimmed}" must be an absolute path inside the entity root (use {root}/...)` };
  }
  const resolved = canonicalExistingOrResolved(resolve(expanded));
  if (!resolved.ok) return { kind: 'refused', why: `briefs: ${resolved.why}` };

  if (resolved.path === entityRoot) {
    return { kind: 'refused', why: `briefs must be strictly inside the entity root (${entityRoot}), never the root itself` };
  }
  if (!isInside(entityRoot, resolved.path)) {
    return { kind: 'refused', why: `briefs "${trimmed}" resolves to ${resolved.path}, outside the entity root (${entityRoot})` };
  }
  if (input.root !== undefined) {
    const teamRoot = realLanding(input.root, '.').real;
    if (resolved.path === teamRoot || isInside(resolved.path, teamRoot)) {
      return { kind: 'refused', why: 'briefs must be a dedicated folder, never the team root or a folder covering it' };
    }
  }
  for (const credential of credentialGrantBoundaries(input.home)) {
    let path: string;
    try { path = realpathSync(credential); }
    catch {
      const read = canonicalExistingOrResolved(credential);
      if (!read.ok) return { kind: 'refused', why: 'briefs credential boundary cannot be verified' };
      path = read.path;
    }
    if (resolved.path === path || isInside(path, resolved.path) || isInside(resolved.path, path)) {
      return { kind: 'refused', why: 'briefs overlaps a credential or owner-private path' };
    }
  }
  if (folders.worktrees !== null) {
    const worktrees = canonicalExistingOrResolved(resolve(expandHome(folders.worktrees, input.home)));
    if (!worktrees.ok) return { kind: 'refused', why: `entity worktrees folder: ${worktrees.why}` };
    if (resolved.path === worktrees.path) return { kind: 'refused', why: 'briefs must be a dedicated folder, never the entity worktrees folder itself' };
  }
  if (hasGitSegment(resolved.path, entityRoot)) {
    return { kind: 'refused', why: `briefs "${trimmed}" must not point to or inside a .git directory` };
  }
  const gitProblem = isGitDirOrWorktree(resolved.path, resolved.exists);
  if (gitProblem !== null) return { kind: 'refused', why: `briefs: ${gitProblem}` };

  const exclusions = collectEntityExclusions({
    note: input.note,
    home: input.home,
    entity: input.entity,
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.workspaceMode === undefined ? {} : { workspaceMode: input.workspaceMode }),
    ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
    ...(input.seats === undefined ? {} : { seats: input.seats }),
  });
  if (!exclusions.ok) {
    return { kind: 'refused', why: `briefs: ${exclusions.why}` };
  }

  for (const otherRoot of exclusions.otherTeamRoots) {
    // The entity root is the shared projects container even when its coordinator runs
    // there. Its dedicated child folders remain eligible; the root itself was refused above.
    if (otherRoot === entityRoot) continue;
    if (resolved.path === otherRoot || isInside(otherRoot, resolved.path) || isInside(resolved.path, otherRoot)) {
      return { kind: 'refused', why: `briefs "${trimmed}" overlaps another team's root (${otherRoot})` };
    }
  }
  for (const wt of exclusions.seatWorktrees) {
    if (wt === entityRoot) continue;
    if (resolved.path === wt || isInside(wt, resolved.path) || isInside(resolved.path, wt)) {
      return { kind: 'refused', why: `briefs "${trimmed}" overlaps a seat worktree (${wt})` };
    }
  }
  for (const wp of exclusions.workspaceParents) {
    if (resolved.path === wp || isInside(resolved.path, wp)) {
      return { kind: 'refused', why: `briefs "${trimmed}" covers a team's worktrees folder (${wp})` };
    }
  }

  if (input.mode === 'launch' && !resolved.exists) {
    return {
      kind: 'missing',
      path: resolved.path,
      note: `declared briefs folder ${resolved.path} does not exist; not added to write roots`,
    };
  }
  return { kind: 'ok', path: resolved.path };
}

/** Resolves the team's declared `briefs` folder at launch time for the team's lead seat only.
 *  Non-lead seats and teams without a declared `briefs` folder always get `{ kind: 'none' }`. */
export function leadBriefsDirForLaunch(
  team: Pick<TeamFile, 'orchestrator' | 'entity' | 'project' | 'workspace' | 'briefs' | 'seats'> | undefined | null,
  home: string | undefined,
  root: string,
  seatName: string,
  note?: (message: string) => void,
): BriefsResolution {
  if (!team || !home || seatName !== team.orchestrator || team.briefs === undefined) {
    return { kind: 'none' };
  }
  return resolveBriefsDir({
    raw: team.briefs,
    home,
    entity: team.entity,
    root,
    project: team.project,
    ...(team.workspace === undefined ? {} : { workspaceMode: team.workspace.mode, workspacePath: team.workspace.path }),
    seats: team.seats.map((seat) => ({
      name: seat.name,
      cli: seat.cli,
      ...(seat.cwd === undefined ? {} : { cwd: seat.cwd }),
      ...(seat.cwdDefaulted ? { cwdDefaulted: true as const } : {}),
      ...(seat.mode === undefined ? {} : { mode: seat.mode }),
    })),
    mode: 'launch',
    note,
  });
}

/** Carry only an exact declared location for legacy grant retirement; never infer ownership
 * from a permission pattern. Loaded team records have already expanded their folder words. */
export function leadBriefsHookFields(
  team: Parameters<typeof leadBriefsDirForLaunch>[0], home: string | undefined, root: string, seat: string,
  result = leadBriefsDirForLaunch(team, home, root, seat),
): { briefsDir?: string; refusedBriefsDir?: string } {
  if (result.kind === 'ok') return { briefsDir: result.path };
  if (!team || !home || !team.briefs) return {};
  // Operators acquire their admitted briefs through the post-launch writer, not here.
  // Carry only a refusal for retiring an exact legacy entry; never add a grant here.
  if (result.kind === 'none' && team.seats.find(item => item.name === seat)?.role === 'operator') {
    result = resolveBriefsDir({ raw: team.briefs, home, entity: team.entity, root, project: team.project,
      ...(team.workspace === undefined ? {} : { workspaceMode: team.workspace.mode, workspacePath: team.workspace.path }),
      seats: team.seats, mode: 'launch' });
    if (result.kind !== 'refused') return {};
  } else if (result.kind !== 'refused' || team.orchestrator !== seat) return {};
  const candidate = expandHome(team.briefs.trim(), home);
  if (!isAbsolute(candidate) || /[\x00-\x1f\x7f`*?\[\]{}()]/.test(candidate)) return {};
  return { refusedBriefsDir: resolve(candidate) };
}
