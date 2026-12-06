// TeamCLI makes its own folders under `~/.config/team` at an explicit mode, whatever the umask, one
// mkdir each, and changes a mode only through a descriptor on the folder it checked. On Linux it
// tightens one of its own it finds writable by its group; on macOS it never does, and an access
// list is refused. The seat scratch check's use of all this is in test/launch/seat-temp.test.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockedEntities } from '../src/entities.ts';
import { verifyLobby } from '../src/lobby/gate.ts';
import { accessListFromLs, macAccessList } from '../src/mcp/private-group.ts';
import { accessListProblem, makeOneFolder, makeOwnFolder, systemFolderOps, tightenOwnFolder, type FolderOps } from '../src/own-folder.ts';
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

describe('folders TeamCLI makes under ~/.config/team', () => {
  for (const mask of [0o002, 0o022]) {
    const name = mask.toString(8).padStart(3, '0');

    test(`makeOwnFolder gives every folder it makes the explicit mode under umask ${name}`, () => {
      const { base, home } = fresh();
      // The umask is in force: a folder made without a mode takes it.
      underUmask(mask, () => mkdirSync(join(base, 'plain')));
      expect(modeOf(join(base, 'plain'))).toBe(0o777 & ~mask);
      const deep = join(home, '.config', 'team', 'made', 'below');
      underUmask(mask, () => makeOwnFolder(deep));
      for (const path of ['.config', '.config/team', '.config/team/made', '.config/team/made/below']) {
        expect(modeOf(join(home, path))).toBe(0o700);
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

  test('the mode is set again after the mkdir, so a narrower umask does not take bits the caller asked for', () => {
    const { home } = fresh();
    const readable = join(home, '.config', 'team', 'readable');
    underUmask(0o077, () => makeOwnFolder(readable, 0o755));
    expect(modeOf(readable)).toBe(0o755);
  });

  test('a folder that is already there keeps its mode', () => {
    const { home } = fresh();
    const there = join(home, '.config', 'team');
    mkdirSync(there, { recursive: true, mode: 0o700 });
    chmodSync(there, 0o775);
    makeOwnFolder(join(there, 'below'));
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

describe('making folders when another process is at work', () => {
  test('a folder another process made first (EEXIST) is used as it is: its mode is never changed', () => {
    const { home } = fresh();
    const team = join(home, '.config', 'team');
    const changed: number[] = [];
    const ops = opsWith({
      mkdir: (path, mode) => {
        if (path === team) {
          // The other process wins the name, with a mode of its own.
          mkdirSync(path, { mode: 0o750 });
          chmodSync(path, 0o750);
          throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
        }
        systemFolderOps.mkdir(path, mode);
      },
      fchmod: (fd, mode) => { changed.push(mode); systemFolderOps.fchmod(fd, mode); },
    });
    underUmask(0o077, () => makeOwnFolder(join(team, 'below'), 0o755, ops));
    expect(modeOf(team)).toBe(0o750);
    // Only the folders this call made had their mode set again (the umask took bits from 0755).
    expect(modeOf(join(home, '.config'))).toBe(0o755);
    expect(modeOf(join(team, 'below'))).toBe(0o755);
    expect(changed).toEqual([0o755, 0o755]);
    expect(makeOneFolder(team, 0o700, ops)).toBe(false);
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
          throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
        }
        systemFolderOps.mkdir(path, mode);
      },
    });
    expect(() => makeOwnFolder(join(racing, 'below'), 0o700, linkedIn)).toThrow(`${racing} is not a real folder of this account, so nothing is made in it`);
    expect(existsSync(join(base, 'below'))).toBe(false);

    // A concurrent creator of another account takes a name on the way: nothing goes in it.
    const team = join(config, 'team');
    const taken = opsWith({
      mkdir: (path, mode) => {
        if (path === team) {
          mkdirSync(path, { mode: 0o700 });
          throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
        }
        systemFolderOps.mkdir(path, mode);
      },
      lstat: (path) => {
        const st = systemFolderOps.lstat(path);
        return st !== undefined && path === team ? asOtherAccount(st) : st;
      },
    });
    expect(() => makeOwnFolder(join(team, 'below'), 0o700, taken)).toThrow(`${team} is not a real folder of this account, so nothing is made in it`);
    expect(existsSync(join(team, 'below'))).toBe(false);
  });

  test('a folder swapped in between the mkdir and the mode change is refused and left as it is', () => {
    const { base, home } = fresh();
    const made = join(home, 'made');
    const away = join(base, 'away');
    const ops = opsWith({
      open: (path) => {
        // Between the lstat and the open, the folder this call made is moved away and another put in.
        renameSync(path, away);
        mkdirSync(path, { mode: 0o700 });
        chmodSync(path, 0o770);
        return systemFolderOps.open(path);
      },
    });
    expect(() => underUmask(0o077, () => makeOneFolder(made, 0o755, ops))).toThrow(`${made} changed while it was being made`);
    expect(modeOf(made)).toBe(0o770);
    expect(modeOf(away)).toBe(0o700);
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

  test('on Linux a group-writable folder of this account loses the bits asked for, with one line', () => {
    const path = folder(0o775);
    expect(tightenOwnFolder(path, 0o020, linux))
      .toBe(`${path} was writable by its group (mode 0775); TeamCLI set it to 0755, as it makes its own folders`);
    expect(modeOf(path)).toBe(0o755);
    const scratch = folder(0o770);
    expect(tightenOwnFolder(scratch, 0o077, linux)).toContain('TeamCLI set it to 0700');
    expect(modeOf(scratch)).toBe(0o700);
  });

  test('on macOS nothing is ever tightened: an access list does not follow the mode', () => {
    const path = folder(0o775);
    expect(tightenOwnFolder(path, 0o020, opsWith({ platform: 'darwin' }))).toBeNull();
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

describe('access lists on macOS', () => {
  const darwin = (carries: boolean | null) => opsWith({ platform: 'darwin', accessList: () => carries });

  test('a folder that carries one, or whose list cannot be read, is not trusted', () => {
    expect(accessListProblem('/x/team', "'/x/team'", darwin(false))).toBeNull();
    expect(accessListProblem('/x/team', "'/x/team'", darwin(true)))
      .toBe("/x/team carries an access list, which can let other accounts write in it whatever its mode; remove it: chmod -N '/x/team'");
    expect(accessListProblem('/x/team', "'/x/team'", darwin(null)))
      .toBe("/x/team: whether it carries an access list cannot be read, so it is not trusted; check it with ls -lde '/x/team'");
    // On Linux the group bits cap every entry, so the mode alone decides.
    expect(accessListProblem('/x/team', "'/x/team'", opsWith({ platform: 'linux', accessList: () => null }))).toBeNull();
  });

  test('ls -lde is read for the + mark and for the entries -e prints', () => {
    expect(accessListFromLs('drwx------  3 ada  staff  96 Dec  6 12:00 /x\n')).toBe(false);
    expect(accessListFromLs('drwx------@ 3 ada  staff  96 Dec  6 12:00 /x\n')).toBe(false);
    expect(accessListFromLs('drwx------+ 3 ada  staff  96 Dec  6 12:00 /x\n 0: group:everyone deny delete\n')).toBe(true);
    // Extended attributes take the + place; the entries below still show the list.
    expect(accessListFromLs('drwx------@ 3 ada  staff  96 Dec  6 12:00 /x\n 0: user:grace allow add_file,add_subdirectory\n')).toBe(true);
    expect(accessListFromLs('')).toBeNull();
    expect(accessListFromLs('ls: /x: No such file or directory\n')).toBeNull();
    expect(accessListFromLs('-rw-r--r--  1 ada  staff  0 Dec  6 12:00 /x\n')).toBeNull();
  });

  test.if(process.platform === 'darwin')('the system reader finds none on a plain folder', () => {
    const { home } = fresh();
    expect(macAccessList(home)).toBe(false);
    expect(macAccessList(join(home, 'missing'))).toBeNull();
  });
});
