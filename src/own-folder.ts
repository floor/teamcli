// TeamCLI's own folders under the account's `~/.config/team`: made at an explicit mode whatever
// the umask, and tightened when one is found writable by its group. A folder of another account,
// one outside TeamCLI's roots (`~/.config` itself is shared with other programs) and a folder
// every account can write are never changed here: their checks refuse them.
import { lstatSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { chmodSync, mkdirSync } from './host/guarded-fs.ts';

/** The mode TeamCLI makes its own folders with unless a caller needs another. */
export const OWN_FOLDER_MODE = 0o700;

/** A mode as `ls` and `chmod` write it, e.g. 0755. */
export const octalMode = (mode: number): string => `0${(mode & 0o777).toString(8).padStart(3, '0')}`;

/**
 * Make `folder` and every missing folder above it at exactly `mode`. A umask can only take bits
 * away from a mkdir's mode, and the mode is set again on each folder this call made, so the result
 * is `mode` under any umask. A folder that already exists keeps its mode; a file in the way throws
 * as mkdir does.
 */
export function makeOwnFolder(folder: string, mode: number = OWN_FOLDER_MODE): void {
  const missing: string[] = [];
  for (let at = folder; dirname(at) !== at && lstatSync(at, { throwIfNoEntry: false }) === undefined; at = dirname(at)) {
    missing.push(at);
  }
  mkdirSync(folder, { recursive: true, mode });
  const uid = process.getuid?.();
  for (const made of missing.reverse()) {
    const st = lstatSync(made, { throwIfNoEntry: false });
    if (st !== undefined && st.isDirectory() && (uid === undefined || st.uid === uid)) chmodSync(made, mode);
  }
}

/**
 * One of TeamCLI's own folders found writable by its group, as a umask of 002 made it before
 * TeamCLI set its modes: when it is a real folder of this account and not writable by every
 * account, the bits in `remove` are taken away and the line that says so is returned. Null when
 * nothing was changed; the caller's own check then decides.
 */
export function tightenOwnFolder(path: string, st: Stats, remove: number): string | null {
  const uid = process.getuid?.();
  if (!st.isDirectory() || uid === undefined || st.uid !== uid) return null;
  if ((st.mode & 0o002) !== 0 || (st.mode & 0o020) === 0) return null;
  const mode = st.mode & 0o7777 & ~remove;
  chmodSync(path, mode);
  return `${path} was writable by its group (mode ${octalMode(st.mode)}); TeamCLI set it to ${octalMode(mode)}, as it makes its own folders`;
}
