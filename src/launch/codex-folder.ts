import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { TeamFile } from '../file/types.ts';
import { ownersPrivateGroup, systemAccountRecords } from '../mcp/private-group.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { readState, recordedStartFolder } from '../state.ts';
import { git } from '../worktree/git.ts';

export type FolderStamp = { dev: number; ino: number; birthtimeMs: number };
export type CodexFolderProof = { path: string; intact(): boolean };

function controlled(path: string, stat: Stats): boolean {
  return stat.uid === process.getuid?.() && (stat.mode & 0o7002) === 0
    && ((stat.mode & 0o020) === 0 || ownersPrivateGroup(path, stat.gid, systemAccountRecords));
}

export function ownedCodexFolder(path: string): FolderStamp | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || !controlled(path, stat) || realpathSync(path) !== path) return null;
    return { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs };
  } catch { return null; }
}

function sameStamp(a: FolderStamp, b: FolderStamp | null): boolean {
  return b !== null && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

function linkedCheckout(root: string, cwd: string, branch?: string): boolean {
  try {
    const pointerPath = join(cwd, '.git');
    const pointer = lstatSync(pointerPath);
    if (!pointer.isFile() || !controlled(pointerPath, pointer)) return false;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const listed = git(root, ['worktree', 'list', '--porcelain', '-z'], env);
    if (listed.code !== 0 || !listed.stdout.split('\0\0').some((entry) => {
      const [path, ...fields] = entry.split('\0');
      return path === `worktree ${cwd}` && (branch === undefined || fields.includes(`branch refs/heads/${branch}`))
        && !fields.some((field) => /^(?:bare|prunable)(?: |$)/.test(field));
    })) return false;
    const repository = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], env);
    const checkout = git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], env);
    if (repository.code !== 0 || checkout.code !== 0) return false;
    const common = realpathSync(repository.stdout.trimEnd());
    const [top, gitDir, linkedCommon] = checkout.stdout.trimEnd().split('\n');
    return top === cwd && gitDir !== undefined && linkedCommon !== undefined
      && realpathSync(linkedCommon) === common && dirname(realpathSync(gitDir)) === join(common, 'worktrees');
  } catch { return false; }
}

/** Call before publishing this launch's new cwd, so the launch cannot supply its own history.
 * A checkout needs both the seat record and Git's linked-worktree proof. A plain directory
 * needs either this run's exclusive creation or a prior TeamCLI seat record and a dedicated
 * declared start folder. The project root and shared lobby are never covered. */
export function proveCodexFolder(input: {
  dir: string; root: string; home: string; team: TeamFile; session: string; name: string; cwd: string; created?: FolderStamp;
}): CodexFolderProof | null {
  const { dir, root, home, team, session, name, cwd, created } = input;
  const seat = team.seats.find((row) => row.name === name);
  if (seat?.cli !== 'codex' || seat.human || seat.stopped) return null;
  const stamp = ownedCodexFolder(cwd);
  if (stamp === null) return null;
  const sameFolder = (path: unknown) => {
    if (typeof path !== 'string' || path === '') return false;
    try { return realpathSync(resolve(root, path)) === cwd; } catch { return resolve(root, path) === cwd; }
  };
  if (sameFolder(root) || sameFolder(lobbyOf(home, root, team)) || sameFolder(home)) return null;
  const state = readState(dir).sessions[session];
  if (team.seats.some((other) => other.name !== name && sameFolder(other.cwd))
    || Object.entries(state?.seats ?? {}).some(([other, held]) => other !== name && sameFolder(recordedStartFolder(held)))) return null;
  const worktrees = Object.entries(state?.worktrees ?? {}).filter(([, tree]) => sameFolder(tree.path));
  const recorded = sameFolder(recordedStartFolder(state?.seats[name]))
    || sameFolder(state?.retained_start_cwd?.[name]);
  if (worktrees.length > 0) {
    if (worktrees.length !== 1) return null;
    const [task, tree] = worktrees[0]!;
    if ((tree.seat ?? task) !== name || tree.setup !== 'ok' || typeof tree.branch !== 'string' || tree.branch === ''
      || !linkedCheckout(root, cwd, tree.branch)) return null;
    return { path: cwd, intact: () => sameStamp(stamp, ownedCodexFolder(cwd)) && linkedCheckout(root, cwd, tree.branch) };
  }
  if (recorded && linkedCheckout(root, cwd)) {
    return { path: cwd, intact: () => sameStamp(stamp, ownedCodexFolder(cwd)) && linkedCheckout(root, cwd) };
  }
  const declared = seat.cwd !== '.' && sameFolder(seat.cwd);
  if (!declared || !(recorded || (created !== undefined && sameStamp(created, stamp)))) return null;
  // An unproved .git entry is not a plain seat folder.
  const plain = (): boolean => {
    try { lstatSync(join(cwd, '.git')); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  };
  return plain() ? { path: cwd, intact: () => sameStamp(stamp, ownedCodexFolder(cwd)) && plain() } : null;
}
