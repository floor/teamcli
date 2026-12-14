import { afterEach, expect, test } from 'bun:test';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { verifiedOf } from '../src/approve/approval.ts';
import { blocksLaunch, doctorFindings, type DoctorSources } from '../src/commands/doctor.ts';
import { runUp, type UpSources } from '../src/commands/up.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { defaultFs, recheckLobby, resolveLobby, verifyLobby, type VerifyLobbyOptions } from '../src/lobby/gate.ts';
import { planChannelPair, publishChannelPair } from '../src/mcp/launch-config.ts';
import { shippedStartupReads } from '../src/profiles/index.ts';
import { gitEnv, testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scene(staleRunner = true) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lobby-channel-'))); roots.push(base);
  const home = join(base, 'home'), root = join(base, 'project');
  const lobby = resolveLobby(home, { entity: 'acme' });
  const owner = join(lobby, 'reviewer');
  mkdirSync(root, { mode: 0o700 }); mkdirSync(owner, { recursive: true, mode: 0o700 });
  const pair = planChannelPair({ home, root, cwd: owner, seat: 'reviewer', session: 'demo', env: { TEAMCLI_LITE: '0' } }, true);
  const pub = publishChannelPair(pair, () => {}); if (!pub.ok) throw new Error(pub.reason); pub.lease.release();
  const file = join(owner, '.mcp.json'), approval = join(owner, '.claude/settings.local.json');
  const mcp = JSON.parse(readFileSync(file, 'utf8'));
  if (staleRunner) {
    mcp.mcpServers['team-inbox'].command = join(home, '.bun/bin/bun');
    mcp.mcpServers['team-inbox'].args[0] = join(home, '.bun/install/global/node_modules/team/dist/cli.js');
  }
  const args = mcp.mcpServers['team-inbox'].args;
  if (args.length === 7) args.push('--epoch', 'run_111111111111');
  else args[8] = 'run_111111111111';
  writeFileSync(file, JSON.stringify(mcp), { mode: 0o600 }); chmodSync(file, 0o600);
  const notices: Array<{ seat: string; path: string; finding: string }> = [];
  const options: VerifyLobbyOptions = { lobby, projectRoot: root, lite: false, reads: shippedStartupReads(),
    seatFolders: ['worker', 'reviewer'], launchingSeats: ['worker'], onSkippedChannelPair: detail => { notices.push(detail); } };
  return { base, home, root, lobby, owner, file, approval, mcp, options, notices };
}

test.each([true, false])('an unlaunched declared pair with stale runner=%s and an old epoch is skipped with one note', staleRunner => {
  const s = scene(staleRunner), before = readFileSync(s.file, 'utf8'), approval = readFileSync(s.approval, 'utf8');
  const gate = verifyLobby(s.home, s.options);
  expect(gate.ok, gate.ok ? '' : gate.text).toBe(true);
  expect(s.notices).toHaveLength(1);
  expect(s.notices[0]).toMatchObject({ seat: 'reviewer', path: 'reviewer/.mcp.json' });
  expect(s.notices[0]!.finding).toContain(' is read at start by ');
  expect(readFileSync(s.file, 'utf8')).toBe(before);
  expect(readFileSync(s.approval, 'utf8')).toBe(approval);
  if (gate.ok && 'path' in gate) expect(recheckLobby(s.home, gate, s.options)).toBeNull();
});

test('a stale runner is still refused for the owning seat or without an explicit launch scope', () => {
  const s = scene();
  expect(verifyLobby(s.home, { ...s.options, launchingSeats: ['reviewer'] }).ok).toBe(false);
  expect(verifyLobby(s.home, { ...s.options, launchingSeats: undefined }).ok).toBe(false);
  expect(s.notices).toHaveLength(0);
});

test.each([false, true])('a pair with stale runner=%s belonging to another session and team is skipped for an unlaunched seat', stale => {
  const s = scene(stale), entry = s.mcp.mcpServers['team-inbox'];
  if (!stale) { entry.command = '/bin/sh'; entry.args[0] = join(s.home, '.config/team/seat-programs/runner.sh'); }
  entry.args[6] = 'another-session';
  entry.env.TEAMCLI_CHANNEL_SCOPE = JSON.stringify({ ...JSON.parse(entry.env.TEAMCLI_CHANNEL_SCOPE), session: 'another-session', team: '0123456789ab' });
  writeFileSync(s.file, JSON.stringify(s.mcp));
  expect(verifyLobby(s.home, s.options).ok).toBe(true);
  expect(s.notices).toHaveLength(1);
  expect(verifyLobby(s.home, { ...s.options, seatFolders: undefined }).ok).toBe(true);
  expect(verifyLobby(s.home, { ...s.options, launchingSeats: ['reviewer'] }).ok).toBe(false);
  writeFileSync(s.approval, '{}');
  expect(verifyLobby(s.home, s.options).ok).toBe(false);
});

test.each(['server', 'arg', 'seat', 'epoch', 'env', 'scope', 'runner', 'approval', 'duplicate'] as const)('a foreign %s does not get the stale-pair exception', what => {
  const s = scene(), entry = s.mcp.mcpServers['team-inbox'];
  if (what === 'server') s.mcp.mcpServers.extra = { command: '/bin/sh', args: [] };
  if (what === 'arg') entry.args.push('--other');
  if (what === 'seat') entry.args[4] = 'worker';
  if (what === 'epoch') entry.args[8] = 'invalid';
  if (what === 'env') entry.env.OTHER = 'value';
  if (what === 'scope') entry.env.TEAMCLI_CHANNEL_SCOPE = JSON.stringify({ ...JSON.parse(entry.env.TEAMCLI_CHANNEL_SCOPE), session: 'another-session' });
  if (what === 'runner') entry.args[0] = join(s.base, 'arbitrary/dist/cli.js');
  if (what === 'approval') writeFileSync(s.approval, '{"enabledMcpjsonServers":["team-inbox","extra"]}');
  writeFileSync(s.file, what === 'duplicate' ? '{"mcpServers":{},"mcpServers":{}}' : JSON.stringify(s.mcp));
  expect(verifyLobby(s.home, s.options).ok).toBe(false);
  expect(s.notices).toHaveLength(0);
});

test.each(['mcp symlink', 'mcp hardlink', 'approval symlink', 'approval hardlink'] as const)('%s is never skipped', what => {
  const s = scene(), target = what.startsWith('mcp') ? s.file : s.approval, alias = join(s.base, 'alias.json');
  if (what.endsWith('symlink')) { writeFileSync(alias, readFileSync(target)); rmSync(target); symlinkSync(alias, target); }
  else linkSync(target, alias);
  expect(verifyLobby(s.home, s.options).ok).toBe(false);
  expect(s.notices).toHaveLength(0);
});

test('skipping the pair does not hide another startup file in that seat folder', () => {
  const s = scene(); writeFileSync(join(s.owner, 'CLAUDE.md'), 'foreign instructions');
  expect(verifyLobby(s.home, s.options).ok).toBe(false);
});

test.each([
  ['/opt/homebrew/bin/node', '/opt/homebrew/lib/node_modules/team/dist/cli.js'],
  ['/usr/bin/node', '/usr/lib/node_modules/team/dist/cli.js'],
  ['/usr/local/lib/node_modules/team/node_modules/@oven/bun-linux-x64/bin/bun', '/usr/local/lib/node_modules/team/dist/cli.js'],
])('a historical installed runner %s is recognized without executing it', (command, entry) => {
  const s = scene(); s.mcp.mcpServers['team-inbox'].command = command; s.mcp.mcpServers['team-inbox'].args[0] = entry;
  writeFileSync(s.file, JSON.stringify(s.mcp));
  expect(verifyLobby(s.home, s.options).ok).toBe(true);
  expect(s.notices).toHaveLength(1);
});

test('foreign ownership and root MCP files retain their refusals', () => {
  const s = scene();
  const foreign = { ...defaultFs, lstat: (path: string) => {
    const stat = defaultFs.lstat(path);
    return path === s.file ? { ...stat, uid: stat.uid + 1,
      isDirectory: () => stat.isDirectory(), isFile: () => stat.isFile(), isSymbolicLink: () => stat.isSymbolicLink() } : stat;
  } };
  expect(verifyLobby(s.home, { ...s.options, fs: foreign }).ok).toBe(false);
  expect(s.notices).toHaveLength(0);
  writeFileSync(join(s.lobby, '.mcp.json'), JSON.stringify(s.mcp));
  expect(verifyLobby(s.home, s.options).ok).toBe(false);
});

test('a later swap to foreign server data is refused at the launch recheck', () => {
  const s = scene(), gate = verifyLobby(s.home, s.options); expect(gate.ok).toBe(true);
  s.mcp.mcpServers.extra = { command: '/bin/sh', args: [] }; writeFileSync(s.file, JSON.stringify(s.mcp));
  if (gate.ok && 'path' in gate) expect(recheckLobby(s.home, gate, s.options)).not.toBeNull();
});

test.each([false, true])('up of another CLI with other-session=%s ignores the sibling pair outside its startup reads', async otherSession => {
  const s = scene(!otherSession); const now = new Date('2026-12-13T18:24:00Z');
  if (otherSession) {
    const entry = s.mcp.mcpServers['team-inbox'];
    entry.command = '/bin/sh'; entry.args[0] = join(s.home, '.config/team/seat-programs/runner.sh'); entry.args[6] = 'floor';
    entry.env.TEAMCLI_CHANNEL_SCOPE = JSON.stringify({ ...JSON.parse(entry.env.TEAMCLI_CHANNEL_SCOPE), session: 'floor', team: '0123456789ab' });
    writeFileSync(s.file, JSON.stringify(s.mcp));
  }
  mkdirSync(join(s.root, '.agents'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: s.root, env: gitEnv() });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial'], { cwd: s.root, env: gitEnv() });
  const seats = ['lead', 'worker', 'reviewer'].map((name, i) => `  - name: ${name}\n    role: ${i === 0 ? 'coordinator' : 'implementer'}\n    cli: ${name === 'worker' ? 'antigravity' : 'claude-code'}\n    vendor: ${name === 'worker' ? 'google' : 'anthropic'}\n    model: ${name === 'worker' ? 'Gemini Neon' : 'Claude Opus'}\n    version: "${name === 'worker' ? '4' : '5.5'}"\n    launch: ${name === 'worker' ? 'agy --model gemini-4-neon' : 'claude --model claude-opus-5-5'}\n${i === 0 ? '    mode: shared\n' : ''}`).join('');
  const yaml = `format: 1\nproject: demo\nentity: acme\nsession: demo\ncoordinator: lead\noperator: lead\ntrust:\n  - ${s.root}\n  - ${s.lobby}\n  - ${join(s.base, 'worktrees')}\nworkspace:\n  mode: worktree\n  path: ../worktrees/{repo}/{task}\n  branch: "{kind}/{task}"\n  base: main\nseats:\n${seats}`;
  writeFileSync(join(s.root, '.agents/team.yaml'), yaml);
  const read = readTeamConfig(s.root, { home: s.home }); expect(read.ok, JSON.stringify(read)).toBe(true); if (!read.ok) return;
  const standing = verifiedOf(read.team, yaml, s.root, now);
  const doctor: DoctorSources = { home: s.home, version: binary => binary === 'agy' ? '1.4.2' : '2.1.330', onPath: () => true,
    loggedIn: () => true, herdrVersion: () => '0.7.1', sessionRunning: () => false, now: () => now, env: { TEAMCLI_LITE: '0' } };
  expect(doctorFindings(read.team, s.root, join(s.root, '.agents'), 'demo', doctor, [], standing)
    .some(finding => blocksLaunch(finding) && finding.text.includes('reviewer/.mcp.json'))).toBe(!otherSession);
  const sources: UpSources = { home: s.home, sessionRunning: () => false, agents: () => [], workspaces: () => [],
    standing: () => standing, doctor, now: () => now, alive: () => false, sockets: join(s.base, 'sockets'), ownerSeatStore: seatOwner(s.home) };
  const io = testIo(s.root, { kind: 'owner' }); io.env = { TEAMCLI_LITE: '0' };
  expect(await runUp(['worker', '--dry-run', '--json'], io, sources), io.out + io.err).toBe(0);
  // The actual Antigravity start does not read a sibling's MCP pair, so no exception is needed.
  expect(io.err).not.toContain('skipped the stored team-inbox pair for reviewer');
  expect(io.out).toContain('worker');
});
