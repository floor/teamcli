// TeamCLI makes its own folders under `~/.config/team` with one mkdir each at the mode asked for,
// and never changes a mode after it: a umask only takes bits away, and a folder that reads back
// wider is refused. The one mode change is the Linux tightening of an existing group-writable
// folder of its own, through a descriptor on the folder it checked; on macOS nothing is tightened.
// The seat scratch check's use of all this is in test/launch/seat-temp.test.ts.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockedEntities } from '../src/entities.ts';
import { verifyLobby } from '../src/lobby/gate.ts';
import { makeOneFolder, makeOwnFolder, systemFolderOps, tightenOwnFolder, type FolderOps } from '../src/own-folder.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const bases: string[] = [];
afterEach(() => { for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true }); });
function fresh(): { base: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'own-folder-')));
  bases.push(base);
  const home = join(base, 'home');
  mkdirSync(home, { mode: 0o755 });
  return { base, home };
}
const modeOf = (path: string): number => lstatSync(path).mode & 0o777;
function underUmask<T>(mask: number, run: () => T): T {
  const before = process.umask(mask);
  try { return run(); } finally { process.umask(before); }
}
/** The mode changes of `node:fs` made while `run` runs, the descriptor ones included. */
function modeChanges(run: () => void): string[] {
  const calls: string[] = [];
  const spies = (['chmod', 'chmodSync', 'fchmod', 'fchmodSync', 'lchmod', 'lchmodSync'] as const)
    .filter((name) => typeof (fs as Record<string, unknown>)[name] === 'function')
    .map((name) => {
      const spy = spyOn(fs, name as 'chmodSync');
      return { name, spy };
    });
  try {
    run();
  } finally {
    for (const { name, spy } of spies) {
      for (let i = 0; i < spy.mock.calls.length; i += 1) calls.push(name);
      spy.mockRestore();
    }
  }
  return calls;
}

describe('folders TeamCLI makes under ~/.config/team', () => {
  for (const mask of [0o002, 0o022, 0o077]) {
    const name = mask.toString(8).padStart(3, '0');

    test(`under umask ${name} every folder made has at most the mode asked for, and no mode is changed`, () => {
      const { base, home } = fresh();
      // The umask is in force: a folder made without a mode takes it.
      underUmask(mask, () => mkdirSync(join(base, 'plain')));
      expect(modeOf(join(base, 'plain'))).toBe(0o777 & ~mask);
      for (const asked of [0o700, 0o755]) {
        const deep = join(home, `.config-${asked.toString(8)}`, 'team', 'made', 'below');
        expect(modeChanges(() => underUmask(mask, () => makeOwnFolder(deep, asked)))).toEqual([]);
        for (const path of ['', 'team', 'team/made', 'team/made/below']) {
          // The mkdir mode less the umask: never a bit more than asked, never group-writable.
          expect(modeOf(join(home, `.config-${asked.toString(8)}`, path))).toBe(asked & ~mask);
        }
      }
    });

    test(`the registry, the entity lock and the lobby make ~/.config/team 0700 under umask ${name}`, () => {
      for (const make of [
        (home: string) => upsertTeam(home, teamIdOf(join(home, 'repo')), { root: join(home, 'repo'), project: 'acme', session: 'acme' }),
        (home: string) => lockedEntities(home, () => null),
        (home: string) => {
          const made = verifyLobby(home, { create: true });
          if (!('path' in made)) throw new Error('the lobby was not made');
        },
      ]) {
        const { home } = fresh();
        underUmask(mask, () => make(home));
        expect([modeOf(join(home, '.config')), modeOf(join(home, '.config', 'team'))]).toEqual([0o700, 0o700]);
      }
      const { home } = fresh();
      underUmask(mask, () => verifyLobby(home, { create: true, lobby: join(home, '.config', 'team', 'lobbies', 'acme') }));
      expect([modeOf(join(home, '.config', 'team', 'lobbies')), modeOf(join(home, '.config', 'team', 'lobbies', 'acme'))]).toEqual([0o700, 0o700]);
    });
  }

  test('a folder that is already there keeps its mode', () => {
    const { home } = fresh();
    const there = join(home, '.config', 'team');
    mkdirSync(there, { recursive: true, mode: 0o700 });
    chmodSync(there, 0o775);
    expect(modeChanges(() => makeOwnFolder(join(there, 'below')))).toEqual([]);
    expect(modeOf(there)).toBe(0o775);
    expect(modeOf(join(there, 'below'))).toBe(0o700);
  });
});

/** The system's calls with some replaced: the platform, or one call that stages a race. */
const opsWith = (over: Partial<FolderOps>): FolderOps => ({ ...systemFolderOps, ...over });
const linux = opsWith({ platform: 'linux' });
/** A file status as another account would own it: the same entry with another uid. */
function asOtherAccount(st: Stats): Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(st)) as Stats, st, { uid: st.uid + 1 });
}
const taken = (): Error => Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });

describe('making folders when another process is at work', () => {
  test('a folder another process made first (EEXIST) is used as it is: its mode is never changed', () => {
    const { base, home } = fresh();
    const team = join(home, '.config', 'team');
    const winner = join(base, 'winner');
    mkdirSync(winner, { mode: 0o700 });
    chmodSync(winner, 0o750);
    const ops = opsWith({
      mkdir: (path, mode) => {
        if (path === team) {
          // The other process wins the name, with a mode of its own.
          renameSync(winner, path);
          throw taken();
        }
        systemFolderOps.mkdir(path, mode);
      },
    });
    expect(modeChanges(() => underUmask(0o077, () => makeOwnFolder(join(team, 'below'), 0o755, ops)))).toEqual([]);
    expect(modeOf(team)).toBe(0o750);
    // The folders this call made keep what the umask left of the mode asked for.
    expect(modeOf(join(home, '.config'))).toBe(0o700);
    expect(modeOf(join(team, 'below'))).toBe(0o700);
    // The system's own EEXIST says the same.
    expect(makeOneFolder(team, 0o700)).toBe(false);
    expect(modeOf(team)).toBe(0o750);
  });

  test('nothing is made in a folder of another account or through a link', () => {
    const { base, home } = fresh();
    const config = join(home, '.config');
    mkdirSync(config, { mode: 0o700 });
    const foreign = opsWith({ lstat: (path) => {
      const st = systemFolderOps.lstat(path);
      return st !== undefined && path === config ? asOtherAccount(st) : st;
    } });
    expect(() => makeOwnFolder(join(config, 'team'), 0o700, foreign)).toThrow(`${config} is not a real folder of this account, so nothing is made in it`);
    expect(existsSync(join(config, 'team'))).toBe(false);

    // A link of this account to a folder of this account (a `~/.config` kept elsewhere) is followed;
    // a link to another account's folder is not.
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    const linked = join(base, 'linked');
    mkdirSync(linked, { mode: 0o755 });
    symlinkSync(elsewhere, join(linked, '.config'));
    const toForeign = opsWith({ stat: (path) => {
      const st = systemFolderOps.stat(path);
      return st !== undefined && path === join(linked, '.config') ? asOtherAccount(st) : st;
    } });
    expect(() => makeOwnFolder(join(linked, '.config', 'team'), 0o700, toForeign)).toThrow(`${join(linked, '.config')} is not a real folder of this account, so nothing is made in it`);
    expect(existsSync(join(elsewhere, 'team'))).toBe(false);
    makeOwnFolder(join(linked, '.config', 'team'));
    expect(modeOf(join(elsewhere, 'team'))).toBe(0o700);
    // Below the folder they start in, a link is never followed: a link another process puts where a
    // folder is being made stops the walk, and nothing is made where it leads.
    const racing = join(elsewhere, 'team', 'racing');
    const linkedIn = opsWith({
      mkdir: (path, mode) => {
        if (path === racing) {
          symlinkSync(base, racing);
          throw taken();
        }
        systemFolderOps.mkdir(path, mode);
      },
    });
    expect(() => makeOwnFolder(join(racing, 'below'), 0o700, linkedIn)).toThrow(`${racing} is not a real folder of this account, so nothing is made in it`);
    expect(existsSync(join(base, 'below'))).toBe(false);

    // A concurrent creator of another account takes a name on the way: nothing goes in it.
    const team = join(config, 'team');
    const foreignWinner = opsWith({
      mkdir: (path, mode) => {
        if (path === team) {
          mkdirSync(path, { mode: 0o700 });
          throw taken();
        }
        systemFolderOps.mkdir(path, mode);
      },
      lstat: (path) => {
        const st = systemFolderOps.lstat(path);
        return st !== undefined && path === team ? asOtherAccount(st) : st;
      },
    });
    expect(() => makeOwnFolder(join(team, 'below'), 0o700, foreignWinner)).toThrow(`${team} is not a real folder of this account, so nothing is made in it`);
    expect(existsSync(join(team, 'below'))).toBe(false);
  });

  test('a folder swapped in right after the mkdir, before anything reads it, is refused and left as it is', () => {
    for (const swap of ['wider folder', 'link'] as const) {
      const { base, home } = fresh();
      const made = join(home, 'made');
      const away = join(base, 'away');
      const other = join(base, 'other');
      mkdirSync(other, { mode: 0o700 });
      chmodSync(other, 0o775);
      const ops = opsWith({
        mkdir: (path, mode) => {
          systemFolderOps.mkdir(path, mode);
          if (path !== made) return;
          // Between the mkdir and the first lookup, the folder this call made is moved away and
          // another entry, of this same account, put in its place.
          renameSync(path, away);
          if (swap === 'wider folder') renameSync(other, path);
          else symlinkSync(other, path);
        },
      });
      const expected = swap === 'wider folder'
        ? `${made} was made with mode 0700 but has mode 0775; it is not used`
        : `${made} is not a real folder of this account, so nothing is made in it`;
      expect(modeChanges(() => expect(() => makeOwnFolder(join(made, 'below'), 0o700, ops)).toThrow(expected))).toEqual([]);
      // Neither folder was changed, and nothing was made in either.
      expect(modeOf(away)).toBe(0o700);
      expect(modeOf(swap === 'wider folder' ? made : other)).toBe(0o775);
      expect(existsSync(join(made, 'below'))).toBe(false);
    }
  });

  test('a folder made here that reads back wider than asked is refused, never repaired', () => {
    const { home } = fresh();
    const made = join(home, '.config');
    // A file system that ignores the mkdir mode.
    const ops = opsWith({
      mkdir: (path, mode) => {
        systemFolderOps.mkdir(path, mode);
        chmodSync(path, 0o770);
      },
    });
    expect(() => makeOwnFolder(join(made, 'team'), 0o700, ops)).toThrow(`${made} was made with mode 0700 but has mode 0770; it is not used`);
    expect(modeOf(made)).toBe(0o770);
    expect(existsSync(join(made, 'team'))).toBe(false);
  });
});

describe('tightening one of TeamCLI\'s own folders', () => {
  function folder(mode: number): string {
    const { home } = fresh();
    const path = join(home, '.config', 'team');
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, mode);
    return path;
  }

  test('on Linux a group-writable folder of this account loses the bits asked for, through its descriptor, with one line', () => {
    const path = folder(0o775);
    const opened: number[] = [];
    const changed: Array<[number, number]> = [];
    const ops = opsWith({
      platform: 'linux',
      open: (at) => { const fd = systemFolderOps.open(at); opened.push(fd); return fd; },
      fchmod: (fd, mode) => { changed.push([fd, mode]); systemFolderOps.fchmod(fd, mode); },
    });
    let line = null as string | null;
    // The one mode change is the descriptor's: no chmod by path.
    expect(modeChanges(() => { line = tightenOwnFolder(path, 0o020, ops); })).toEqual(['fchmodSync']);
    expect(line).toBe(`${path} was writable by its group (mode 0775); TeamCLI set it to 0755, as it makes its own folders`);
    expect(changed).toEqual([[opened[0]!, 0o755]]);
    expect(modeOf(path)).toBe(0o755);
    const scratch = folder(0o770);
    expect(tightenOwnFolder(scratch, 0o077, linux)).toContain('TeamCLI set it to 0700');
    expect(modeOf(scratch)).toBe(0o700);
  });

  test('on macOS nothing is ever tightened: an access list does not follow the mode', () => {
    const path = folder(0o775);
    expect(modeChanges(() => expect(tightenOwnFolder(path, 0o020, opsWith({ platform: 'darwin' }))).toBeNull())).toEqual([]);
    expect(modeOf(path)).toBe(0o775);
  });

  test('a world-writable folder, another account\'s folder and one nobody else can write are left as they are', () => {
    for (const mode of [0o777, 0o757, 0o755, 0o700]) {
      const path = folder(mode);
      expect(tightenOwnFolder(path, 0o020, linux)).toBeNull();
      expect(modeOf(path)).toBe(mode);
    }
    const path = folder(0o775);
    const other = opsWith({ platform: 'linux', lstat: (at) => {
      const st = systemFolderOps.lstat(at);
      return st === undefined ? st : asOtherAccount(st);
    } });
    expect(tightenOwnFolder(path, 0o020, other)).toBeNull();
    expect(modeOf(path)).toBe(0o775);
  });

  test('a path swapped between its lstat and the open is refused, and neither folder changes', () => {
    for (const swap of ['folder', 'link'] as const) {
      const path = folder(0o775);
      const moved = `${path}.moved`;
      const other = `${path}.other`;
      const ops = opsWith({
        platform: 'linux',
        open: (at) => {
          renameSync(at, moved);
          mkdirSync(other, { mode: 0o700 });
          chmodSync(other, 0o775);
          if (swap === 'folder') renameSync(other, at);
          else symlinkSync(other, at);
          return systemFolderOps.open(at);
        },
      });
      expect(tightenOwnFolder(path, 0o020, ops)).toBeNull();
      expect(modeOf(moved)).toBe(0o775);
      expect(lstatSync(swap === 'folder' ? path : other).mode & 0o777).toBe(0o775);
      if (swap === 'link') expect(lstatSync(path).isSymbolicLink()).toBe(true);
    }
  });
});
