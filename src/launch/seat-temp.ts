import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { rm } from '../host/guarded-fs.ts';
import { makeOneFolder, octalMode, OWN_FOLDER_MODE, systemFolderOps, tightenOwnFolder, type FolderOps } from '../own-folder.ts';
import { shellQuote } from '../profiles/profile.ts';
import { readShellWords } from './shell-words.ts';

export const SCRATCH_RULE = 'Create scratch files only under `$TMPDIR`. Use `mktemp -d "$TMPDIR/name.XXXXXX"`. Never give `mktemp` a relative template.';

export type SeatTemp = { home: string; root: string; path: string };

function physical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function isSeatTempPath(home: string, path: string): boolean {
  return /^[a-f0-9]{20}$/.test(relative(join(physical(home), '.config', 'team', 'seat-tmp'), path));
}

export function seatTempOf(home: string, root: string, session: string, seat: string): SeatTemp {
  const account = physical(home);
  const checkout = physical(root);
  const key = createHash('sha256').update(JSON.stringify([checkout, session, seat])).digest('hex').slice(0, 20);
  return { home: account, root: checkout, path: join(account, '.config', 'team', 'seat-tmp', key) };
}

export function withSeatTemp(command: string, path: string): string {
  const value = `TMPDIR=${shellQuote(path)}`;
  // The launch's own leading assignment must not replace the per-seat value. Keep
  // the rest of the line byte for byte, including vendor assignments and their quoting.
  const replaced = [];
  for (const word of readShellWords(command).words) {
    const source = command.slice(word.start, word.end);
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(source)) break;
    if (source.startsWith('TMPDIR=')) replaced.push(word);
  }
  if (replaced.length === 0) return `${value} ${command}`;
  for (const word of replaced.reverse()) command = command.slice(0, word.start) + value + command.slice(word.end);
  return command;
}

function outsideGit(path: string): void {
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    if (lstatSync(join(ancestor, '.git'), { throwIfNoEntry: false }) !== undefined) {
      throw new Error('the seat temporary folder would be inside a Git checkout');
    }
    if (dirname(ancestor) === ancestor) return;
  }
}

/** Where a folder on the way to a seat's scratch sits: `~/.config`, which other programs share;
 *  `~/.config/team`, TeamCLI's own root; or one of the scratch folders below it. */
type Place = 'shared' | 'root' | 'scratch';

/** Why one folder on the way to a seat's scratch may not hold it, in words the person running
 *  the launch can act on: the folder, its mode and what to change; null when it may. None of them
 *  may be written by the group or by every account; the scratch folders are 0700. */
function folderProblem(path: string, st: Stats, uid: number | undefined, place: Place): string | null {
  const where = shellQuote(path);
  if (!st.isDirectory()) {
    return `${path} is ${st.isSymbolicLink() ? 'a symbolic link' : 'not a folder'}; make it a real folder of this account`;
  }
  if (uid !== undefined && st.uid !== uid) return `${path} belongs to uid ${st.uid}, not to this account (uid ${uid}); give it to this account`;
  const mode = octalMode(st.mode);
  if ((st.mode & 0o002) !== 0) return `${path} has mode ${mode}, so every account can write in it; remove that write: chmod go-w ${where}`;
  if ((st.mode & 0o020) !== 0) {
    return `${path} has mode ${mode}, so its group can write in it${place === 'shared' ? ', and other programs share it, so TeamCLI leaves it as it is' : ''}; remove the group write: chmod g-w ${where}`;
  }
  if (place === 'scratch' && (st.mode & 0o077) !== 0) return `${path} has mode ${mode}; it must be 0700: chmod 700 ${where}`;
  return null;
}

function inspect(temp: SeatTemp, create: boolean, tell: (line: string) => void, ops: FolderOps): boolean {
  const parts = relative(temp.home, temp.path).split(sep);
  const [config, team, store, key] = parts;
  if (parts.length !== 4 || config !== '.config' || team !== 'team' || store !== 'seat-tmp' || !/^[a-f0-9]{20}$/.test(key ?? '')) {
    throw new Error('the seat temporary folder does not name a seat in the account state');
  }
  const fromCheckout = relative(temp.root, temp.path);
  const inCheckout = fromCheckout === '' || (fromCheckout !== '..' && !fromCheckout.startsWith(`..${sep}`));
  if (create) {
    if (inCheckout) throw new Error('the seat temporary folder is inside its checkout');
    outsideGit(temp.home);
  }

  const uid = ops.uid();
  let path = temp.home;
  // Each folder is checked before anything is made or changed in the folder below it.
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    let st = ops.lstat(path);
    if (st === undefined && create) {
      // Its own mkdir at 0700, and no mode change after it: a folder another process made first
      // keeps its mode, and one made here that reads back wider is refused, never repaired.
      const made = makeOneFolder(path, OWN_FOLDER_MODE, ops);
      st = ops.lstat(path);
      if (st === undefined) throw new Error(`the seat temporary directory path changed: ${path}`);
      if (made && (st.mode & 0o7777 & ~OWN_FOLDER_MODE) !== 0) {
        throw new Error(`the seat temporary directory path is not private and owned: ${path} was made with mode 0700 but has mode ${octalMode(st.mode)}`);
      }
    }
    if (st === undefined) return false;
    const place: Place = index === 0 ? 'shared' : index === 1 ? 'root' : 'scratch';
    // On Linux, TeamCLI's own folder left writable by its group (a umask of 002 before TeamCLI
    // set its modes) is tightened and said; `~/.config` belongs to every program and is only
    // checked, and on macOS nothing is changed.
    if (place !== 'shared') {
      const tightened = tightenOwnFolder(path, place === 'root' ? 0o020 : 0o077, ops);
      if (tightened !== null) {
        tell(tightened);
        st = ops.lstat(path);
        if (st === undefined) throw new Error(`the seat temporary directory path changed: ${path}`);
      }
    }
    const problem = folderProblem(path, st, uid, place);
    if (problem !== null) throw new Error(`the seat temporary directory path is not private and owned: ${problem}`);
    if (create && lstatSync(join(path, '.git'), { throwIfNoEntry: false }) !== undefined) {
      throw new Error('the seat temporary folder would be inside a Git checkout');
    }
  }
  if (realpathSync(temp.path) !== temp.path) throw new Error('the seat temporary directory path changed');
  if (inCheckout) throw new Error('the seat temporary folder is inside its checkout');
  // A seat can create a repository in its scratch area. It is the scratch folder's
  // parents, not its contents, that must belong to no checkout before cleanup.
  if (!create) outsideGit(dirname(temp.path));
  return true;
}

/** Make a seat's narrowly scoped folder without following aliases below the account home. A
 *  line for each of TeamCLI's own folders it tightened on the way (Linux only) goes to `tell`. */
export function prepareSeatTemp(temp: SeatTemp, tell: (line: string) => void = () => {}, ops: FolderOps = systemFolderOps): string {
  inspect(temp, true, tell, ops);
  return temp.path;
}

/** Remove only the validated seat folder. Entries that are symbolic links are unlinked, not followed. */
export async function removeSeatTemp(temp: SeatTemp, tell: (line: string) => void = () => {}, ops: FolderOps = systemFolderOps): Promise<void> {
  if (!inspect(temp, false, tell, ops)) return;
  await new Promise<void>((resolve, reject) => {
    rm(temp.path, { recursive: true, force: true }, (error) => error === null ? resolve() : reject(error));
  });
}
