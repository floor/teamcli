// Where TeamCLI keeps its files. Everything lives under one folder, ~/.team, so nothing is ever
// written into a project's repository. TEAM_HOME moves it, for tests and for a second install.
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { UserError } from './errors.ts';

export interface Paths {
  home: string;
  db: string;
  socket: string;
  pid: string;
  log: string;
  turns: string;
  worktrees: string;
  attachments: string;
  /** TEAM_MACHINE: this machine's name in the entity files, when its host name is not the one listed. */
  machine?: string;
}

export function paths(env: Record<string, string | undefined> = process.env): Paths {
  const user = env.HOME !== undefined && isAbsolute(env.HOME) ? env.HOME : homedir();
  const named = env.TEAM_HOME;
  const home = named !== undefined && isAbsolute(named) ? named : join(user, '.team');
  return {
    home,
    db: join(home, 'state.db'),
    socket: join(home, 'daemon.sock'),
    pid: join(home, 'daemon.pid'),
    log: join(home, 'daemon.log'),
    turns: join(home, 'turns'),
    worktrees: join(home, 'worktrees'),
    attachments: join(home, 'attachments'),
    ...(env.TEAM_MACHINE ? { machine: env.TEAM_MACHINE } : {}),
  };
}

/** A path from a settings file: `~` is the user's home, a relative path starts at `base`. */
export function expand(path: string, base: string, env: Record<string, string | undefined> = process.env): string {
  const user = env.HOME ?? homedir();
  if (path === '~') return user;
  if (path.startsWith('~/')) return join(user, path.slice(2));
  return resolve(base, path);
}

/** A second daemon joining the usual hub takes over the running team's addresses. */
export function checkHubIsolation(place: Paths, env: NodeJS.ProcessEnv = process.env): void {
  const home = env.HOME || homedir();
  const account = userInfo().homedir;
  if (resolve(place.home) === join(home, '.team') && resolve(home) === resolve(account)) return;

  const socket = (dir: string): string => {
    let file = join(dir, 'hub.sock');
    // A Unix socket itself cannot be passed to realpath on every platform.
    for (let links = 0; links < 40; links++) {
      const parent = dirname(file);
      const folder = existsSync(parent) ? realpathSync(parent) : resolve(parent);
      if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return join(folder, basename(file));
      file = resolve(folder, readlinkSync(file));
    }
    throw new UserError('too many links in the TalkyAI socket path');
  };
  const hub = env.TALKYAI_HOME || join(home, '.talkyai');
  if (!isAbsolute(hub) || socket(hub) === socket(join(account, '.talkyai')) ||
      (resolve(place.home) !== join(home, '.team') && socket(hub) === socket(join(home, '.talkyai')))) {
    throw new UserError('a separate TeamCLI home needs its own TalkyAI hub', 'set TALKYAI_HOME to a separate absolute directory');
  }
}
