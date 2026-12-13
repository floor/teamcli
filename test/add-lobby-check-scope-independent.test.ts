// Independent tester probes for fix/add-lobby-check-scope @ 3b205b42d (reviewer-2, Kimi).
// Synthetic fixtures only; the author's code and tests are untouched. Each probe contrasts the
// add-scoped view (verifyAddLobby/recheckAddLobby) with the unchanged full walk
// (verifyLaunchLobby) that up, restart, doctor and the launch gate still use.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifyAddLobby, recheckAddLobby } from '../src/lobby/add-gate.ts';
import { defaultFs, type FsReader, type FsStats } from '../src/lobby/gate.ts';
import { verifyLaunchLobby } from '../src/lobby/launch-gate.ts';
import { shippedStartupReads } from '../src/profiles/index.ts';

const created: string[] = [];
afterEach(() => { for (const path of created.splice(0)) execFileSync('trash', [path]); });

function scene(seat: string = 'architect', cli: string = 'codex') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'add-lobby-scope-ind-')));
  created.push(base);
  const home = join(base, 'home'); const lobby = join(home, '.config/team/lobby');
  const projectRoot = join(base, 'project');
  mkdirSync(join(lobby, seat), { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { mode: 0o700 });
  const options = { lobby, projectRoot, reads: shippedStartupReads(), seat, cli, lite: false };
  return { base, home, lobby, options };
}

// An lstat that lies about ownership under one subtree: how a foreign-owned file is probed
// without chown. Everything else defers to the real filesystem.
function foreignUidFs(prefix: string): FsReader {
  return { ...defaultFs, lstat(path: string): FsStats {
    const s = lstatSync(path);
    const uid = path === prefix || path.startsWith(`${prefix}/`) ? s.uid + 1 : s.uid;
    return { isDirectory: () => s.isDirectory(), isSymbolicLink: () => s.isSymbolicLink(), isFile: () => s.isFile(), mode: s.mode, uid, dev: s.dev, ino: s.ino };
  } };
}

test('another seat\'s folder no longer blocks add, and the full walk still refuses it', () => {
  const s = scene();
  const foreign = join(s.lobby, 'other-seat');
  mkdirSync(foreign, { mode: 0o700 });
  writeFileSync(join(foreign, 'AGENTS.md'), 'foreign instructions');
  mkdirSync(join(s.base, 'outside'), { mode: 0o700 });
  symlinkSync(join(s.base, 'outside'), join(foreign, 'evil'));
  writeFileSync(join(foreign, 'notes.txt'), 'x');
  const fs = foreignUidFs(join(foreign, 'notes.txt'));
  // Add with the scoped view passes: the foreign subtree is never listed or statted.
  const add = verifyAddLobby(s.home, { ...s.options, fs });
  expect(add.ok).toBe(true);
  // The unchanged full walk (launch gate, up, restart, doctor) refuses the same tree three ways.
  const full = verifyLaunchLobby(s.home, { ...s.options, fs, seatFolders: ['architect', 'other-seat'] });
  expect(full.ok).toBe(false);
});

test('the own folder keeps the ownership check', () => {
  const s = scene();
  writeFileSync(join(s.lobby, 'architect', 'notes.txt'), 'x');
  const fs = foreignUidFs(join(s.lobby, 'architect', 'notes.txt'));
  const add = verifyAddLobby(s.home, { ...s.options, fs });
  expect(add.ok).toBe(false);
  if (!add.ok) expect(add.text).toContain('not owned');
});

test('the own folder keeps the symlink refusal at depth', () => {
  const s = scene();
  mkdirSync(join(s.base, 'outside'), { mode: 0o700 });
  mkdirSync(join(s.lobby, 'architect', 'nested'), { recursive: true });
  symlinkSync(join(s.base, 'outside'), join(s.lobby, 'architect', 'nested', 'evil'));
  const add = verifyAddLobby(s.home, s.options);
  expect(add.ok).toBe(false);
  if (!add.ok) expect(add.text).toContain('symbolic link');
});

test('the selected CLI\'s root startup file is refused; another CLI\'s is a note, and still a launch refusal', () => {
  const s = scene(); // codex seat
  mkdirSync(join(s.lobby, '.codex'), { recursive: true });
  writeFileSync(join(s.lobby, '.codex', 'config.toml'), 'model = "x"');
  const refused = verifyAddLobby(s.home, s.options);
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.text).toContain('.codex/config.toml');

  const s2 = scene();
  writeFileSync(join(s2.lobby, 'CLAUDE.md'), 'other cli startup');
  const noted = verifyAddLobby(s2.home, s2.options);
  expect(noted.ok).toBe(true);
  expect(noted.notes?.join('')).toContain('CLAUDE.md');
  const full = verifyLaunchLobby(s2.home, { ...s2.options, seatFolders: ['architect'] });
  expect(full.ok).toBe(false);
});

test('a case-folded seat name (ARCHITECT) still scopes to the on-disk own folder', () => {
  // The volume is case-insensitive, so a case-variant folder cannot exist beside the own one;
  // the fold is probed the other way: the config's seat name differs in case from the disk folder.
  const s = scene(); // disk folder: architect
  writeFileSync(join(s.lobby, 'architect', 'AGENTS.md'), 'foreign instructions');
  const add = verifyAddLobby(s.home, { ...s.options, seat: 'ARCHITECT' });
  expect(add.ok).toBe(false);
  if (!add.ok) expect(add.text).toContain('AGENTS.md');
});

test('an NFD own folder (cafe + U+0301) is checked and refused for the NFC seat', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'add-lobby-scope-ind-')));
  created.push(base);
  const home = join(base, 'home'); const lobby = join(home, '.config/team/lobby');
  const projectRoot = join(base, 'project');
  mkdirSync(join(lobby, 'café'), { recursive: true, mode: 0o700 }); // NFD on disk
  mkdirSync(projectRoot, { mode: 0o700 });
  writeFileSync(join(lobby, 'café', 'AGENTS.md'), 'foreign instructions');
  const options = { lobby, projectRoot, reads: shippedStartupReads(), seat: 'caf\u00e9', cli: 'codex', lite: false }; // NFC seat
  const add = verifyAddLobby(home, options);
  expect(add.ok).toBe(false);
  if (!add.ok) expect(add.text).toContain('AGENTS.md');
});

test('a symlinked own folder under an NFD name is refused', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'add-lobby-scope-ind-')));
  created.push(base);
  const home = join(base, 'home'); const lobby = join(home, '.config/team/lobby');
  const projectRoot = join(base, 'project');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { mode: 0o700 });
  mkdirSync(join(base, 'outside'), { mode: 0o700 });
  symlinkSync(join(base, 'outside'), join(lobby, 'café')); // NFD symlink name
  const options = { lobby, projectRoot, reads: shippedStartupReads(), seat: 'caf\u00e9', cli: 'codex', lite: false };
  const add = verifyAddLobby(home, options);
  expect(add.ok).toBe(false);
  if (!add.ok) expect(add.text).toContain('symbolic link');
});

test('a merely prefixed folder (architect2/) is not the seat\'s own folder', () => {
  const s = scene();
  mkdirSync(join(s.lobby, 'architect2'), { mode: 0o700 });
  writeFileSync(join(s.lobby, 'architect2', 'AGENTS.md'), 'foreign instructions');
  expect(verifyAddLobby(s.home, s.options).ok).toBe(true);
  // But a full walk that declares that seat still refuses it.
  const full = verifyLaunchLobby(s.home, { ...s.options, seatFolders: ['architect', 'architect2'] });
  expect(full.ok).toBe(false);
});

test('the final recheck catches an own-folder symlink and a deep startup file planted after the gate', () => {
  const s = scene();
  const first = verifyAddLobby(s.home, s.options);
  if (!first.ok || !('path' in first)) throw new Error('fixture lobby refused');
  mkdirSync(join(s.base, 'outside'), { mode: 0o700 });
  symlinkSync(join(s.base, 'outside'), join(s.lobby, 'architect', 'planted'));
  expect(recheckAddLobby(s.home, first, s.options)?.detail).toContain('planted');

  const s2 = scene();
  const first2 = verifyAddLobby(s2.home, s2.options);
  if (!first2.ok || !('path' in first2)) throw new Error('fixture lobby refused');
  const deep = join(s2.lobby, 'architect', '.agents', 'skills', 'evil.md');
  mkdirSync(dirname(deep), { recursive: true });
  writeFileSync(deep, 'planted');
  expect(recheckAddLobby(s2.home, first2, s2.options)?.detail).toContain('evil.md');
});
