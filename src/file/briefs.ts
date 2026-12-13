// Shared validation and resolution for a team's declared `briefs` folder.
// Used both when validating/editing `team.yaml` (`mode: 'config'`) and when resolving
// a lead's allowed write root at launch (`mode: 'launch'`).
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { entityFolders } from '../entities.ts';
import type { TeamFile } from './types.ts';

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

function hasGitSegment(path: string, worktreesRoot: string): boolean {
  const rel = path.slice(worktreesRoot.length + 1);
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

export function resolveBriefsDir(input: {
  raw: string | undefined | null;
  home: string;
  entity: string | null | undefined;
  root?: string;
  seatCwds?: readonly string[];
  mode: 'config' | 'launch';
}): BriefsResolution {
  if (input.raw === undefined || input.raw === null) return { kind: 'none' };
  const trimmed = input.raw.trim();
  if (trimmed === '') return { kind: 'refused', why: 'briefs must be a non-empty folder path' };
  if (/[\x00-\x1f\x7f`]/.test(trimmed)) {
    return { kind: 'refused', why: 'briefs must not contain control characters or backticks' };
  }
  if (input.entity === null || input.entity === undefined || input.entity === '') {
    return { kind: 'refused', why: 'briefs requires entity: so the folder can be bounded to the entity worktrees root' };
  }
  const folders = entityFolders(input.home, input.entity);
  if (!folders.ok || folders.worktrees === null) {
    return { kind: 'refused', why: `entity "${input.entity}" declares no worktrees root on this machine` };
  }
  const worktreesRaw = resolve(expandHome(folders.worktrees, input.home));
  const worktreesRoot = existsSync(worktreesRaw) ? realpathSync(worktreesRaw) : worktreesRaw;

  const expanded = expandHome(trimmed, input.home);
  if (!isAbsolute(expanded)) {
    return { kind: 'refused', why: `briefs "${trimmed}" must be an absolute path inside the entity's worktrees root (use {worktrees}/...)` };
  }
  const resolved = canonicalExistingOrResolved(resolve(expanded));
  if (!resolved.ok) return { kind: 'refused', why: `briefs: ${resolved.why}` };

  if (resolved.path === worktreesRoot) {
    return { kind: 'refused', why: `briefs must be strictly inside the entity's worktrees root (${worktreesRoot}), never the root itself` };
  }
  if (!isInside(worktreesRoot, resolved.path)) {
    return { kind: 'refused', why: `briefs "${trimmed}" resolves to ${resolved.path}, outside the entity's worktrees root (${worktreesRoot})` };
  }
  if (hasGitSegment(resolved.path, worktreesRoot)) {
    return { kind: 'refused', why: `briefs "${trimmed}" must not point to or inside a .git directory` };
  }
  const gitProblem = isGitDirOrWorktree(resolved.path, resolved.exists);
  if (gitProblem !== null) return { kind: 'refused', why: `briefs: ${gitProblem}` };

  if (input.seatCwds !== undefined) {
    for (const rawCwd of input.seatCwds) {
      const absCwd = input.root !== undefined && !isAbsolute(rawCwd)
        ? resolve(input.root, rawCwd)
        : resolve(expandHome(rawCwd, input.home));
      const realCwd = existsSync(absCwd) ? realpathSync(absCwd) : absCwd;
      if (resolved.path === realCwd || isInside(realCwd, resolved.path)) {
        return { kind: 'refused', why: `briefs "${trimmed}" must not be a seat worktree (${realCwd})` };
      }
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
  team: Pick<TeamFile, 'orchestrator' | 'entity' | 'briefs' | 'seats'> | undefined | null,
  home: string | undefined,
  root: string,
  seatName: string,
): BriefsResolution {
  if (!team || !home || seatName !== team.orchestrator || team.briefs === undefined) {
    return { kind: 'none' };
  }
  const seatCwds = team.seats
    .map((seat) => seat.cwd)
    .filter((cwd): cwd is string => typeof cwd === 'string' && cwd !== '' && cwd !== '.');
  return resolveBriefsDir({
    raw: team.briefs,
    home,
    entity: team.entity,
    root,
    seatCwds,
    mode: 'launch',
  });
}
