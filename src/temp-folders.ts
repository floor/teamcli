// Compare the daemon's temporary folder with a legacy seat's for `team doctor`.
// Current launches give each seat a separate TeamCLI scratch folder. Socket discovery
// checks that seat's own folder in addition to the legacy locations.
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isSeatTempPath } from './launch/seat-temp.ts';

/** The folder the session sockets sit in, under a temp folder. */
export const SOCKETS_FOLDER = 'cc-socks';

/** The variables a runtime reads its temp folder from, in the order it reads them. */
export const TEMP_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'] as const;

/** The temp folder a process with this environment answers: the first of `TEMP_VARIABLES` that is
 *  set and not empty, its trailing separator dropped, else `/tmp` — the rule the runtimes the CLIs
 *  run on follow outside Windows. */
export function tempDirOf(env: Readonly<Record<string, string | undefined>>): string {
  for (const name of TEMP_VARIABLES) {
    const value = env[name];
    if (value !== undefined && value !== '') return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
  }
  return '/tmp';
}

/** The fallback for a pane launched without a per-seat temporary folder. */
export function paneTempDir(): string {
  return tempDirOf({});
}

/** Whether two paths name one folder once links are resolved; a folder that cannot be resolved
 *  is compared as written. */
export function sameTempFolder(a: string, b: string): boolean {
  const settled = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return settled(a) === settled(b);
}

/** The daemon's side of the row: no live daemon, a live one whose record names no folder (a
 *  build older than the row), or the folder it recorded at its start. */
export type DaemonTempDir = { kind: 'none' } | { kind: 'unrecorded' } | { kind: 'recorded'; dir: string };

/** One doctor row. */
export type TempFolderRow = { level: 'ok' | 'warn' | 'note'; text: string };

/**
 * The row for the daemon's recorded folder against the seats'. `measured` is this process's own
 * folder when it runs in a seat's pane; absent, the seats' folder is `paneTempDir()`. Null when
 * no daemon runs: there is nothing to compare.
 */
export function tempFolderRow(input: {
  daemon: DaemonTempDir;
  measured?: string;
  home?: string;
  same?: (a: string, b: string) => boolean;
}): TempFolderRow | null {
  if (input.daemon.kind === 'none') return null;
  if (input.daemon.kind === 'unrecorded') {
    return {
      level: 'note',
      text: 'the running daemon records no temp folder (a build older than this check), so it is not compared with the seats\'; `team daemon restart` records it',
    };
  }
  const daemon = input.daemon.dir;
  const seats = input.measured ?? paneTempDir();
  if (input.measured !== undefined && input.home !== undefined
    && isSeatTempPath(input.home, seats)) {
    return { level: 'ok', text: `this seat keeps temporary files in its own folder (${seats})` };
  }
  const where = input.measured === undefined ? 'the folder a pane started by `team up` gets' : 'read in this pane';
  if ((input.same ?? sameTempFolder)(daemon, seats)) {
    return { level: 'ok', text: `the daemon and the seats keep their temporary files in one folder (${seats})` };
  }
  return {
    level: 'warn',
    text:
      `the daemon's temp folder (${daemon}) is not the seats' (${seats}, ${where}): the daemon looks for a Claude Code ` +
      `legacy seat's session socket in ${join(daemon, SOCKETS_FOLDER)}, so a send it carries reaches such a seat by a later ` +
      'leg; give the daemon and the terminal host\'s server the same temp folder',
  };
}
