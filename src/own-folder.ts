// TeamCLI's own folders under the account's `~/.config/team`: made at an explicit mode whatever
// the umask, and on Linux tightened when one is found writable by its group. A folder of another
// account, one outside TeamCLI's roots (`~/.config` itself is shared with other programs), a
// folder every account can write and any folder on macOS are never changed here: their checks
// refuse them.
//
// No mode is changed by path. Each folder is made by its own mkdir, so a folder another process
// made first (EEXIST) is told apart and left as it is; a mode is set through a descriptor opened
// without following a link, after its fstat names the same folder, of this account, that the
// lstat of the path named just before. A path that no longer leads there is left alone.
import { closeSync, constants, fstatSync, lstatSync, statSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { fchmodSync, mkdirSync, openSync } from './host/guarded-fs.ts';
import { macAccessList } from './mcp/private-group.ts';

/** The mode TeamCLI makes its own folders with unless a caller needs another. */
export const OWN_FOLDER_MODE = 0o700;

/** A mode as `ls` and `chmod` write it, e.g. 0755. */
export const octalMode = (mode: number): string => `0${(mode & 0o777).toString(8).padStart(3, '0')}`;

/** The file system calls the folder rules make; tests replace them to stage a race or a platform. */
export type FolderOps = {
  platform: NodeJS.Platform;
  uid(): number | undefined;
  lstat(path: string): Stats | undefined;
  /** The entry a link leads to. */
  stat(path: string): Stats | undefined;
  /** One folder, never its parents; throws EEXIST when the name is taken. */
  mkdir(path: string, mode: number): void;
  /** A descriptor on the folder itself: refused for a link or anything but a folder. */
  open(path: string): number;
  fstat(fd: number): Stats;
  fchmod(fd: number, mode: number): void;
  close(fd: number): void;
  /** macOS: whether the folder carries an access list; null when that cannot be read. */
  accessList(path: string): boolean | null;
};

export const systemFolderOps: FolderOps = {
  platform: process.platform,
  uid: () => process.getuid?.(),
  lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
  stat: (path) => statSync(path, { throwIfNoEntry: false }),
  mkdir: (path, mode) => { mkdirSync(path, { mode }); },
  open: (path) => openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
  fstat: (fd) => fstatSync(fd),
  fchmod: (fd, mode) => { fchmodSync(fd, mode); },
  close: (fd) => { closeSync(fd); },
  accessList: (path) => macAccessList(path),
};

const realFolder = (st: Stats | undefined): st is Stats => st !== undefined && st.isDirectory() && !st.isSymbolicLink();
/** Whether `st` belongs to this account; where the platform has no uids, every entry does. */
const mine = (st: Stats, ops: FolderOps): boolean => {
  const uid = ops.uid();
  return uid === undefined || st.uid === uid;
};

/** Set `mode` on the folder `seen` names, through a descriptor: only when the descriptor's fstat is
 *  that same folder (device and inode) and it belongs to this account. False when it is not. */
function setModeOf(path: string, seen: Stats, mode: number, ops: FolderOps): boolean {
  let fd: number;
  try { fd = ops.open(path); } catch { return false; }
  try {
    const st = ops.fstat(fd);
    if (!st.isDirectory() || st.dev !== seen.dev || st.ino !== seen.ino || !mine(st, ops)) return false;
    ops.fchmod(fd, mode);
    return true;
  } finally {
    ops.close(fd);
  }
}

/**
 * Make one folder at `mode` with its own mkdir. True when this call made it; false when another
 * process had made it first, which is then left as it is. A umask can only take bits away from
 * the mkdir's mode; when it took some, the mode is set again through a descriptor on the folder
 * this call made, and a folder swapped in meanwhile is refused.
 */
export function makeOneFolder(path: string, mode: number, ops: FolderOps = systemFolderOps): boolean {
  try {
    ops.mkdir(path, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  const seen = ops.lstat(path);
  if (!realFolder(seen) || !mine(seen, ops)) throw new Error(`${path} changed while it was being made`);
  if ((seen.mode & 0o7777) !== mode && !setModeOf(path, seen, mode, ops)) throw new Error(`${path} changed while it was being made`);
  return true;
}

/** Whether the folder the missing ones go in may hold them: a real folder of this account or the
 *  administrator, or a link of theirs to such a folder (a home or `~/.config` kept elsewhere). */
function trustedStart(at: string, st: Stats, ops: FolderOps): boolean {
  const ours = (entry: Stats): boolean => mine(entry, ops) || entry.uid === 0;
  if (!st.isSymbolicLink()) return st.isDirectory() && ours(st);
  if (!ours(st)) return false;
  const target = ops.stat(at);
  return target !== undefined && target.isDirectory() && ours(target);
}

/**
 * Make `folder` and every missing folder above it at `mode`, one mkdir each. The folder they go in
 * must be a real folder of this account or the administrator, or a link of theirs to one; each
 * folder on the way, made here or by another process first, must be a real folder of this
 * account, not a link, before anything is made in it. A folder that already exists keeps its
 * mode; a file in the way throws.
 */
export function makeOwnFolder(folder: string, mode: number = OWN_FOLDER_MODE, ops: FolderOps = systemFolderOps): void {
  const missing: string[] = [];
  let at = folder;
  let st = ops.lstat(at);
  while (st === undefined) {
    const up = dirname(at);
    if (up === at) throw new Error(`no folder above ${folder} exists`);
    missing.push(at);
    at = up;
    st = ops.lstat(at);
  }
  if (missing.length === 0) {
    if (!st.isDirectory() && !st.isSymbolicLink()) throw Object.assign(new Error(`${folder} exists and is not a folder`), { code: 'EEXIST' });
    return;
  }
  if (!trustedStart(at, st, ops)) throw new Error(`${at} is not a real folder of this account, so nothing is made in it`);
  for (const path of missing.reverse()) {
    makeOneFolder(path, mode, ops);
    const made = ops.lstat(path);
    if (!realFolder(made) || !mine(made, ops)) {
      throw new Error(`${path} is not a real folder of this account, so nothing is made in it`);
    }
  }
}

/**
 * Linux: one of TeamCLI's own folders found writable by its group, as a umask of 002 made it
 * before TeamCLI set its modes. When it is a real folder of this account, not writable by every
 * account, the bits in `remove` are taken away through a descriptor and the line that says so is
 * returned. Clearing the group bits also caps every entry of a POSIX access list, since with an
 * access list those bits are its mask (acl(5)), so the mode is then the whole truth. On macOS an
 * access list does not follow the mode bits, so nothing is ever changed there. Null when nothing
 * was changed, the path no longer leads to the folder it named included; the caller's own check
 * then decides.
 */
export function tightenOwnFolder(path: string, remove: number, ops: FolderOps = systemFolderOps): string | null {
  if (ops.platform !== 'linux') return null;
  const seen = ops.lstat(path);
  if (!realFolder(seen) || ops.uid() === undefined || !mine(seen, ops)) return null;
  if ((seen.mode & 0o002) !== 0 || (seen.mode & 0o020) === 0) return null;
  const mode = seen.mode & 0o7777 & ~remove;
  if (!setModeOf(path, seen, mode, ops)) return null;
  return `${path} was writable by its group (mode ${octalMode(seen.mode)}); TeamCLI set it to ${octalMode(mode)}, as it makes its own folders`;
}

/** macOS: why a folder's access list keeps it from being trusted, in words the person can act on;
 *  null when it carries none, and always null elsewhere (Linux caps its entries by the mode). */
export function accessListProblem(path: string, where: string, ops: FolderOps = systemFolderOps): string | null {
  if (ops.platform !== 'darwin') return null;
  const carries = ops.accessList(path);
  if (carries === false) return null;
  return carries === true
    ? `${path} carries an access list, which can let other accounts write in it whatever its mode; remove it: chmod -N ${where}`
    : `${path}: whether it carries an access list cannot be read, so it is not trusted; check it with ls -lde ${where}`;
}
