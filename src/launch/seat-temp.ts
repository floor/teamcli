import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { mkdirSync, rm } from '../host/guarded-fs.ts';
import { shellQuote } from '../profiles/profile.ts';
import { readShellWords } from './shell-words.ts';

export const SCRATCH_RULE = 'Create scratch files only under `$TMPDIR`. Use `mktemp -d "$TMPDIR/name.XXXXXX"` or, on macOS, `mktemp -d -t name`. Never give `mktemp` a relative template.';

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

function inspect(temp: SeatTemp, create: boolean): boolean {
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

  const uid = process.getuid?.();
  let path = temp.home;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    let st = lstatSync(path, { throwIfNoEntry: false });
    if (st === undefined && create) {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      st = lstatSync(path);
    }
    if (st === undefined) return false;
    const mask = index < 2 ? 0o022 : 0o077;
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & mask) !== 0) {
      throw new Error(`the seat temporary directory path is not private and owned: ${path}`);
    }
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

/** Make a seat's narrowly scoped folder without following aliases below the account home. */
export function prepareSeatTemp(temp: SeatTemp): string {
  inspect(temp, true);
  return temp.path;
}

/** Remove only the validated seat folder. Entries that are symbolic links are unlinked, not followed. */
export async function removeSeatTemp(temp: SeatTemp): Promise<void> {
  if (!inspect(temp, false)) return;
  await new Promise<void>((resolve, reject) => {
    rm(temp.path, { recursive: true, force: true }, (error) => error === null ? resolve() : reject(error));
  });
}
