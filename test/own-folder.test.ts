// TeamCLI makes its own folders under `~/.config/team` at an explicit mode, whatever the umask, and
// tightens one of its own it finds writable by its group. The seat scratch check's use of both is
// in test/launch/seat-temp.test.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockedEntities } from '../src/entities.ts';
import { verifyLobby } from '../src/lobby/gate.ts';
import { makeOwnFolder, tightenOwnFolder } from '../src/own-folder.ts';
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

describe('tightening one of TeamCLI\'s own folders', () => {
  function folder(mode: number): string {
    const { home } = fresh();
    const path = join(home, '.config', 'team');
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, mode);
    return path;
  }

  test('a group-writable folder of this account loses the bits asked for, with one line', () => {
    const path = folder(0o775);
    expect(tightenOwnFolder(path, lstatSync(path), 0o020))
      .toBe(`${path} was writable by its group (mode 0775); TeamCLI set it to 0755, as it makes its own folders`);
    expect(modeOf(path)).toBe(0o755);
    const scratch = folder(0o770);
    expect(tightenOwnFolder(scratch, lstatSync(scratch), 0o077)).toContain('TeamCLI set it to 0700');
    expect(modeOf(scratch)).toBe(0o700);
  });

  test('a world-writable folder, another account\'s folder and one nobody else can write are left as they are', () => {
    for (const mode of [0o777, 0o757, 0o755, 0o700]) {
      const path = folder(mode);
      expect(tightenOwnFolder(path, lstatSync(path), 0o020)).toBeNull();
      expect(modeOf(path)).toBe(mode);
    }
    const path = folder(0o775);
    const st = lstatSync(path);
    const other = Object.assign(Object.create(Object.getPrototypeOf(st)) as typeof st, st, { uid: st.uid + 1 });
    expect(tightenOwnFolder(path, other, 0o020)).toBeNull();
    expect(modeOf(path)).toBe(0o775);
  });
});
