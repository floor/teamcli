// TeamCLI's own folders under the account's `~/.config/team`: made at an explicit mode whatever
// the umask.
import { lstatSync } from 'node:fs';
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
