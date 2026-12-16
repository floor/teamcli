// Hooks, seat-state, and generated Claude settings folder/file mode guarantees:
// created at explicit 0700/0600 regardless of umask, following src/own-folder.ts
// (Linux-only fd-verified tightening for legacy group-writable 0775/0770; macOS,
// 0755, 0777, and symlinks always refuse). Synthetic temp directories only.
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync,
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

describe('existing hooks/seat-state folder mode policy (own-folder.ts rule)', () => {
  test('on Linux, an existing group-writable (0775) hooks or seat-state folder is tightened to 0700; on macOS it is refused', () => {
    const { home, root, dir } = fresh();
    const hooksHome = join(home, '.config', 'team', 'hooks');
    mkdirSync(hooksHome, { recursive: true, mode: 0o700 });
    chmodSync(hooksHome, 0o775);
    const seatState = join(dir, 'seat-state');
    mkdirSync(seatState, { mode: 0o700 });
    chmodSync(seatState, 0o775);
    process.env.TEAM_HOOKS_HOME = hooksHome;

    const landed = installCliHooks(
      dir,
      SESSION,
      [{ name: 'worker', cli: 'claude-code', launch: CLAUDE, fresh: true }],
      { project: SESSION, root, home },
      root,
      null,
    );

    if (process.platform === 'linux') {
      expect(landed.worker).toBe(cliHookSettingsPath(dir, SESSION, 'worker')!);
      expect(modeOf(hooksHome)).toBe(0o700);
      expect(modeOf(seatState)).toBe(0o700);
    } else {
      expect(landed).toEqual({});
      expect(modeOf(hooksHome)).toBe(0o775);
      expect(modeOf(seatState)).toBe(0o775);
    }
  });

  test('0755 and 0777 existing hooks folders are refused without mode changes', () => {
    for (const mode of [0o755, 0o777]) {
      const { home, root, dir } = fresh();
      const hooksHome = join(home, '.config', 'team', 'hooks');
      mkdirSync(hooksHome, { recursive: true, mode: 0o700 });
      chmodSync(hooksHome, mode);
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
      expect(landed, mode.toString(8)).toEqual({});
      expect(modeOf(hooksHome)).toBe(mode);
      expect(refusals.worker).toContain(hooksHome);
      expect(refusals.worker).toContain(`0${mode.toString(8)}`);
      expect(refusals.worker).toContain('chmod 700');
      expect(refusals.worker).toContain('account owner');
    }
  });

  test('ensureCliHookFolder tightens 0775 on linux, refuses 0775 on darwin with repair step, and handles concurrent EEXIST', () => {
    const { base } = fresh();
    const linuxDir = join(base, 'linux-hooks');
    mkdirSync(linuxDir, { mode: 0o700 });
    chmodSync(linuxDir, 0o775);
    const linuxOps: FolderOps = { ...systemFolderOps, platform: 'linux' };
    const linuxRes = ensureCliHookFolder(linuxDir, linuxOps, 'hooks folder');
    expect(linuxRes.ok).toBe(true);
    if (linuxRes.ok) expect(linuxRes.tightened).toContain('0775');
    expect(modeOf(linuxDir)).toBe(0o700);

    const darwinDir = join(base, 'darwin-hooks');
    mkdirSync(darwinDir, { mode: 0o700 });
    chmodSync(darwinDir, 0o775);
    const darwinOps: FolderOps = { ...systemFolderOps, platform: 'darwin' };
    const darwinRes = ensureCliHookFolder(darwinDir, darwinOps, 'hooks folder');
    expect(darwinRes.ok).toBe(false);
    if (!darwinRes.ok) {
      expect(darwinRes.why).toContain(darwinDir);
      expect(darwinRes.why).toContain('mode is 0775, expected 0700');
      expect(darwinRes.why).toContain('the account owner');
      expect(darwinRes.why).toContain('chmod 700');
      expect(darwinRes.why).toContain('chmod -N');
      expect(darwinRes.why).toContain('retry the restart');
    }
    expect(modeOf(darwinDir)).toBe(0o775);

    const racedDir = join(base, 'raced-hooks');
    const raceOps: FolderOps = {
      ...systemFolderOps,
      mkdir: (path, mode) => {
        // Another process creates the folder at 0700 right before our mkdir runs.
        mkdirSync(path, { mode });
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      },
    };
    expect(ensureCliHookFolder(racedDir, raceOps, 'hooks folder')).toEqual({ ok: true });
    expect(modeOf(racedDir)).toBe(0o700);
  });
});
