import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifyAddLobby, recheckAddLobby } from '../src/lobby/add-gate.ts';
import { defaultFs } from '../src/lobby/gate.ts';
import { verifyLaunchLobby } from '../src/lobby/launch-gate.ts';
import { shippedStartupReads } from '../src/profiles/index.ts';

const created: string[] = [];
afterEach(() => { for (const path of created.splice(0)) execFileSync('trash', [path]); });
function scene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'add-lobby-scope-')));
  created.push(base);
  const home = join(base, 'home'); const lobby = join(home, '.config/team/lobby');
  const projectRoot = join(base, 'project');
  mkdirSync(join(lobby, 'architect'), { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { mode: 0o700 });
  const options = { lobby, projectRoot, reads: shippedStartupReads(), seat: 'architect', cli: 'codex', lite: false };
  return { base, home, lobby, options };
}
test('add never stats or opens another seat subtree', () => {
  const s = scene(); const foreign = join(s.lobby, 'unrelated-seat');
  mkdirSync(foreign, { mode: 0o700 });
  writeFileSync(join(foreign, '.mcp.json'), 'foreign');
  const fs = { ...defaultFs,
    lstat(path: string) { if (path === foreign || path.startsWith(`${foreign}/`)) throw new Error('foreign stat'); return defaultFs.lstat(path); },
    readdir(path: string) { if (path === foreign || path.startsWith(`${foreign}/`)) throw new Error('foreign read'); return defaultFs.readdir(path); },
  };
  expect(verifyAddLobby(s.home, { ...s.options, fs }).ok).toBe(true);
});
test('an irrelevant CLI root symlink is a note for add and remains a launch refusal', () => {
  const s = scene(); const outside = join(s.base, 'other-cli');
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, join(s.lobby, '.grok'));
  const add = verifyAddLobby(s.home, s.options);
  expect(add.ok).toBe(true);
  expect(add.notes?.join('')).toContain('.grok');
  const launch = verifyLaunchLobby(s.home, { ...s.options, seatFolders: ['architect'] });
  expect(launch.ok).toBe(false);
});
test.each(['AGENTS.md', '.agents/skills/injected.md', 'nested/AGENTS.md'])(
  'the new seat keeps its full startup refusal: %s', (rel) => {
    const s = scene(); const path = join(s.lobby, 'architect', rel);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'foreign instructions');
    const result = verifyAddLobby(s.home, s.options);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.text).toContain(rel);
  });
test('the last recheck ignores new unrelated entries and refuses a new own startup file', () => {
  const s = scene(); const first = verifyAddLobby(s.home, s.options);
  if (!first.ok || !('path' in first)) throw new Error('fixture lobby refused');
  mkdirSync(join(s.lobby, 'another-seat'), { mode: 0o700 });
  writeFileSync(join(s.lobby, 'another-seat/.mcp.json'), 'foreign');
  expect(recheckAddLobby(s.home, first, s.options)).toBeNull();
  writeFileSync(join(s.lobby, 'architect/AGENTS.md'), 'foreign');
  expect(recheckAddLobby(s.home, first, s.options)?.detail).toContain('architect/AGENTS.md');
});
test('selected root startup reads and the lobby ancestor chain remain checked', () => {
  const s = scene();
  writeFileSync(join(s.lobby, 'AGENTS.md'), 'startup');
  expect(verifyAddLobby(s.home, s.options).ok).toBe(false);
  const link = join(s.home, '.config/team/linked-lobby');
  symlinkSync(s.lobby, link);
  expect(verifyAddLobby(s.home, { ...s.options, lobby: link }).ok).toBe(false);
});
