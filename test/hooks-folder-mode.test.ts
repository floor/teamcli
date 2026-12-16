// Hooks, seat-state, and generated Claude settings folder/file mode guarantees:
// created at explicit 0700/0600 regardless of umask; pre-existing account-owned
// too-open generated folders are atomically set aside and recreated clean at 0700
// with no chmod and no owner terminal step; symlinks, non-directories, and foreign
// owners refuse with the named cause. Synthetic temp directories only.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeStateFile } from '../src/file-write.ts';
import { cliHookSettingsPath, ensureCliHookFolder, installCliHooks, readCliHook } from '../src/launch/cli-hook.ts';
import { systemFolderOps, type FolderOps } from '../src/own-folder.ts';
import { applyConfinementToLaunch, claudeConfinementSettingsPath } from '../src/launch/confinement.ts';
import { managedPermissionsPath } from '../src/launch/managed-permissions.ts';
import { acquireLockAt } from '../src/launch/seat-lock.ts';

const SESSION = 'mode-check';
const CLAUDE = 'claude --model claude-opus-5-5';
const dirs: string[] = [];
const savedHooksHome = process.env.TEAM_HOOKS_HOME;

afterEach(() => {
  if (savedHooksHome === undefined) delete process.env.TEAM_HOOKS_HOME;
  else process.env.TEAM_HOOKS_HOME = savedHooksHome;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fresh(): { base: string; home: string; root: string; dir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hooks-folder-mode-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const dir = join(root, '.agents');
  mkdirSync(home, { mode: 0o755 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { base, home, root, dir };
}

function underUmask<T>(mask: number, run: () => T): T {
  const before = process.umask(mask);
  try { return run(); } finally { process.umask(before); }
}

const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

describe('hooks, seat-state, and generated Claude settings creation modes', () => {
  for (const mask of [0o002, 0o022]) {
    const label = mask.toString(8).padStart(3, '0');

    test(`fresh cliHooksHome with missing parent chain creates 0700 folders and 0600 files under umask ${label}`, () => {
      const { home, root, dir } = fresh();
      // Parent ~/.config/team does not exist yet on a fresh account.
      const hooksHome = join(home, '.config', 'team', 'hooks');
      process.env.TEAM_HOOKS_HOME = hooksHome;

      const landed = underUmask(mask, () => installCliHooks(
        dir,
        SESSION,
        [{ name: 'worker', cli: 'claude-code', launch: CLAUDE, fresh: true }],
        { project: SESSION, root, home },
        root,
        null,
      ));

      const settings = landed.worker;
      expect(settings).toBe(cliHookSettingsPath(dir, SESSION, 'worker')!);
      expect(modeOf(join(home, '.config', 'team'))).toBe(0o700);
      expect(modeOf(hooksHome)).toBe(0o700);
      expect(modeOf(dirname(settings!))).toBe(0o700);
      expect(modeOf(dirname(dirname(settings!)))).toBe(0o700);
      expect(modeOf(join(dir, 'seat-state'))).toBe(0o700);
      expect(modeOf(join(dir, 'seat-state', SESSION))).toBe(0o700);
      expect(modeOf(join(dir, 'seat-state', SESSION, 'worker'))).toBe(0o700);
      expect(modeOf(settings!)).toBe(0o600);
      expect(modeOf(managedPermissionsPath(settings!))).toBe(0o600);
    });

    test(`permissions lock files created by acquireLockAt have mode 0600 under umask ${label}`, () => {
      const { base } = fresh();
      const folder = join(base, 'hooks-lock-dir');
      mkdirSync(folder, { mode: 0o700 });
      const lockPath = join(folder, 'worker.json.permissions-lock');

      const lock = underUmask(mask, () => acquireLockAt(lockPath, folder));
      expect('release' in lock).toBe(true);
      try {
        expect(modeOf(lockPath)).toBe(0o600);
      } finally {
        if ('release' in lock) lock.release();
      }
    });
  }

  test('writeStateFile writes mode 0600 even under a restrictive umask that clears owner write bits', () => {
    const { base } = fresh();
    const folder = join(base, 'private-dir');
    mkdirSync(folder, { mode: 0o700 });
    const target = join(folder, 'record.json');

    underUmask(0o277, () => {
      writeStateFile(target, '{"ok":true}\n', { root: folder });
    });
    expect(modeOf(target)).toBe(0o600);
  });

  test('Claude confinement settings refuse symlinks and create 0700 parent and 0600 file under umask 002', () => {
    const { base, root } = fresh();
    const result = underUmask(0o002, () => applyConfinementToLaunch({
      cli: 'claude-code',
      command: CLAUDE,
      cwd: root,
      root,
      session: SESSION,
      seat: 'worker',
      writeFiles: true,
    }));
    expect(result.applied).toBe(true);
    const settingsPath = claudeConfinementSettingsPath(root, SESSION, 'worker');
    expect(modeOf(join(root, '.agents', 'confinement'))).toBe(0o700);
    expect(modeOf(dirname(settingsPath))).toBe(0o700);
    expect(modeOf(settingsPath)).toBe(0o600);

    // A symlink planted at the confinement settings path is never followed.
    const decoy = join(base, 'decoy.json');
    writeFileSync(decoy, '{"keep":true}\n', { mode: 0o600 });
    rmSync(settingsPath);
    symlinkSync(decoy, settingsPath);
    expect(() => applyConfinementToLaunch({
      cli: 'claude-code',
      command: CLAUDE,
      cwd: root,
      root,
      session: SESSION,
      seat: 'worker',
      writeFiles: true,
    })).toThrow();
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
  });

  test('claimLegacyState does not follow a symlink planted at seat-state/<session>', () => {
    const { base, dir } = fresh();
    mkdirSync(join(dir, 'seat-state'), { mode: 0o700 });
    writeFileSync(join(dir, 'seat-state', 'worker.json'), '{"state":"idle","since":"2026-12-16T19:00:00Z"}\n', { mode: 0o600 });
    const outside = join(base, 'outside');
    mkdirSync(outside, { mode: 0o700 });
    symlinkSync(outside, join(dir, 'seat-state', SESSION));

    const reading = readCliHook(dir, SESSION, 'worker');
    expect(reading).toEqual({ state: 'idle', since: '2026-12-16T19:00:00Z' });
    // Legacy claim must not create folders or move the file through the symlink.
    expect(existsSync(join(outside, 'worker'))).toBe(false);
    expect(existsSync(join(dir, 'seat-state', 'worker.json'))).toBe(true);
  });
});

describe('pre-existing too-open generated folders are set aside and recreated clean (no chmod)', () => {
  function utcStamp(ms: number): string {
    return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  }

  function recordModeChanges<T>(run: () => T): { value: T; calls: string[] } {
    const calls: string[] = [];
    const spies = (['chmod', 'chmodSync', 'fchmod', 'fchmodSync', 'lchmod', 'lchmodSync'] as const)
      .filter((name) => typeof (fs as Record<string, unknown>)[name] === 'function')
      .map((name) => ({ name, spy: spyOn(fs, name as 'chmodSync') }));
    try {
      const value = run();
      for (const { name, spy } of spies) {
        for (let i = 0; i < spy.mock.calls.length; i += 1) calls.push(name);
      }
      return { value, calls };
    } finally {
      for (const { spy } of spies) spy.mockRestore();
    }
  }

  test('a macOS 0755 hooks folder is set aside with no chmod and recreated clean at 0700', () => {
    const { base } = fresh();
    const hooksDir = join(base, 'hooks');
    mkdirSync(hooksDir, { mode: 0o700 });
    writeFileSync(join(hooksDir, 'untrusted.json'), '{"poison":true}\n', { mode: 0o644 });
    chmodSync(hooksDir, 0o755);

    const darwinOps: FolderOps = { ...systemFolderOps, platform: 'darwin' };
    const { value: res, calls } = recordModeChanges(() => ensureCliHookFolder(hooksDir, darwinOps, 'hooks folder'));
    expect(res.ok).toBe(true);
    expect(calls).toEqual([]);
    expect(modeOf(hooksDir)).toBe(0o700);
    // Fresh folder never reuses old contents.
    expect(existsSync(join(hooksDir, 'untrusted.json'))).toBe(false);

    const asides = readdirSync(base).filter((name) => name.startsWith('hooks.too-open-'));
    expect(asides.length).toBe(1);
    const asidePath = join(base, asides[0]!);
    expect(modeOf(asidePath)).toBe(0o755);
    expect(existsSync(join(asidePath, 'untrusted.json'))).toBe(true);
  });

  test('a Linux 0755 hooks folder and seat-state folder are set aside, logged, and launch succeeds with no folder chmod', () => {
    const { home, root, dir } = fresh();
    const hooksHome = join(home, '.config', 'team', 'hooks');
    mkdirSync(hooksHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(hooksHome, 'stale.json'), '{"old":true}\n', { mode: 0o644 });
    chmodSync(hooksHome, 0o755);
    const seatState = join(dir, 'seat-state');
    mkdirSync(seatState, { mode: 0o700 });
    chmodSync(seatState, 0o755);
    process.env.TEAM_HOOKS_HOME = hooksHome;

    // Also verify the linux ops seam directly on a 0755 folder with zero chmod/fchmod calls.
    const linuxOnlyDir = join(home, 'linux-hooks');
    mkdirSync(linuxOnlyDir, { mode: 0o700 });
    chmodSync(linuxOnlyDir, 0o755);
    const linuxOps: FolderOps = { ...systemFolderOps, platform: 'linux' };
    const { value: linuxRes, calls: linuxCalls } = recordModeChanges(() => ensureCliHookFolder(linuxOnlyDir, linuxOps, 'hooks folder'));
    expect(linuxRes.ok).toBe(true);
    expect(linuxCalls).toEqual([]);
    expect(modeOf(linuxOnlyDir)).toBe(0o700);

    const landed = installCliHooks(
      dir,
      SESSION,
      [{ name: 'worker', cli: 'claude-code', launch: CLAUDE, fresh: true }],
      { project: SESSION, root, home },
      root,
      null,
    );
    expect(landed.worker).toBe(cliHookSettingsPath(dir, SESSION, 'worker')!);
    expect(modeOf(hooksHome)).toBe(0o700);
    expect(modeOf(seatState)).toBe(0o700);
    expect(existsSync(join(hooksHome, 'stale.json'))).toBe(false);
    expect(modeOf(landed.worker!)).toBe(0o600);

    const hooksAsides = readdirSync(dirname(hooksHome)).filter((name) => name.startsWith('hooks.too-open-'));
    expect(hooksAsides.length).toBe(1);
    expect(modeOf(join(dirname(hooksHome), hooksAsides[0]!))).toBe(0o755);

    const seatStateAsides = readdirSync(dir).filter((name) => name.startsWith('seat-state.too-open-'));
    expect(seatStateAsides.length).toBe(1);
    expect(modeOf(join(dir, seatStateAsides[0]!))).toBe(0o755);

    const logText = readFileSync(join(dir, 'team.log'), 'utf8');
    expect(logText).toContain('0755');
    expect(logText).toContain(hooksAsides[0]!);
    expect(logText).toContain(seatStateAsides[0]!);
  });

  test('a symlinked folder is still refused with named cause and no shell command', () => {
    const { base, home, root, dir } = fresh();
    const target = join(base, 'elsewhere');
    mkdirSync(target, { mode: 0o755 });
    const hooksHome = join(home, '.config', 'team', 'hooks');
    mkdirSync(dirname(hooksHome), { recursive: true, mode: 0o700 });
    symlinkSync(target, hooksHome);
    process.env.TEAM_HOOKS_HOME = hooksHome;

    const refusals: Record<string, string> = {};
    const landed = installCliHooks(
      dir,
      SESSION,
      [{ name: 'worker', cli: 'claude-code', launch: CLAUDE, fresh: true }],
      { project: SESSION, root, home },
      root,
      null,
      undefined,
      refusals,
    );
    expect(landed).toEqual({});
    expect(lstatSync(hooksHome).isSymbolicLink()).toBe(true);
    expect(modeOf(target)).toBe(0o755);
    expect(refusals.worker).toContain(hooksHome);
    expect(refusals.worker).toContain('symbolic link');
    expect(refusals.worker).not.toContain('chmod');
  });

  test('a foreign owner is still refused through the ops seam with named cause and no shell command', () => {
    const { base } = fresh();
    const hooksDir = join(base, 'foreign-hooks');
    mkdirSync(hooksDir, { mode: 0o700 });
    chmodSync(hooksDir, 0o755);
    const actualUid = lstatSync(hooksDir).uid;
    const foreignOps: FolderOps = {
      ...systemFolderOps,
      uid: () => actualUid + 1,
    };

    const res = ensureCliHookFolder(hooksDir, foreignOps, 'hooks folder');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.why).toContain(hooksDir);
      expect(res.why).toContain('not owned by this user');
      expect(res.why).not.toContain('chmod');
    }
    expect(modeOf(hooksDir)).toBe(0o755);
    expect(readdirSync(base).filter((name) => name.startsWith('foreign-hooks.too-open-'))).toEqual([]);
  });

  test('an aside name collision is handled without overwriting existing aside entries', () => {
    const { base } = fresh();
    const hooksDir = join(base, 'hooks');
    mkdirSync(hooksDir, { mode: 0o700 });
    writeFileSync(join(hooksDir, 'orig.txt'), 'original-too-open\n', { mode: 0o644 });
    chmodSync(hooksDir, 0o755);

    // Pre-populate collisions across surrounding UTC seconds so the first candidate collides.
    const now = Date.now();
    const preExisting = new Set<string>();
    for (const deltaSec of [-1, 0, 1, 2]) {
      const name = `hooks.too-open-${utcStamp(now + deltaSec * 1000)}`;
      const collider = join(base, name);
      if (!existsSync(collider)) {
        mkdirSync(collider, { mode: 0o700 });
        writeFileSync(join(collider, 'sentinel.txt'), 'do-not-overwrite\n', { mode: 0o600 });
      }
      preExisting.add(name);
    }

    const res = ensureCliHookFolder(hooksDir, systemFolderOps, 'hooks folder');
    expect(res.ok).toBe(true);
    expect(modeOf(hooksDir)).toBe(0o700);
    expect(existsSync(join(hooksDir, 'orig.txt'))).toBe(false);

    // Every pre-existing collider keeps its sentinel intact.
    for (const name of preExisting) {
      expect(readFileSync(join(base, name, 'sentinel.txt'), 'utf8')).toBe('do-not-overwrite\n');
    }
    // A new suffixed aside directory holds the old 0755 folder.
    const added = readdirSync(base).filter((name) => name.startsWith('hooks.too-open-') && !preExisting.has(name));
    expect(added.length).toBe(1);
    expect(added[0]).toMatch(/^hooks\.too-open-\d{8}T\d{6}Z-\d+$/);
    expect(modeOf(join(base, added[0]!))).toBe(0o755);
    expect(readFileSync(join(base, added[0]!, 'orig.txt'), 'utf8')).toBe('original-too-open\n');
  });

  test('ensureCliHookFolder handles concurrent EEXIST and refuses dev/ino swap on O_NOFOLLOW fd', () => {
    const { base } = fresh();
    const racedDir = join(base, 'raced-hooks');
    const raceOps: FolderOps = {
      ...systemFolderOps,
      mkdir: (path, mode) => {
        mkdirSync(path, { mode });
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      },
    };
    expect(ensureCliHookFolder(racedDir, raceOps, 'hooks folder')).toEqual({ ok: true });
    expect(modeOf(racedDir)).toBe(0o700);

    const swappedDir = join(base, 'swapped-hooks');
    mkdirSync(swappedDir, { mode: 0o700 });
    chmodSync(swappedDir, 0o755);
    const swapOps: FolderOps = {
      ...systemFolderOps,
      fstat: (fd) => {
        const st = systemFolderOps.fstat(fd);
        return Object.assign(Object.create(Object.getPrototypeOf(st)) as typeof st, st, { ino: st.ino + 1 });
      },
    };
    const swapRes = ensureCliHookFolder(swappedDir, swapOps, 'hooks folder');
    expect(swapRes.ok).toBe(false);
    expect(readdirSync(base).filter((name) => name.startsWith('swapped-hooks.too-open-'))).toEqual([]);
  });
});
