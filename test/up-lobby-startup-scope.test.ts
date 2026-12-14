// Synthetic homes, launch plans and generated pairs only. No CLI or terminal pane runs.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runUp, type UpSources } from '../src/commands/up.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { defaultFs, recheckLobby, resolveLobby, verifyLobby } from '../src/lobby/gate.ts';
import { planChannelPair, publishChannelPair } from '../src/mcp/launch-config.ts';
import { shippedStartupReads } from '../src/profiles/index.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { gitEnv, testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const roots: string[] = [];
afterEach(() => discardFixtures(roots.splice(0)));
const NOW = new Date('2026-12-14T03:18:00Z');

function scene(cli = 'codex', channel = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'up-lobby-scope-')));
  roots.push(base);
  const home = join(base, 'home'), root = join(base, 'project');
  const lobby = resolveLobby(home, { entity: 'acme' });
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(lobby, 'reviewer'), { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial'], { cwd: root, env: gitEnv() });
  const worker = cli === 'codex'
    ? '    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    launch: codex'
    : `    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude${channel ? '' : '\n    channel: off'}`;
  const yaml = `format: 1
project: demo
entity: acme
session: demo
coordinator: lead
operator: lead
trust:
  - ${root}
  - ${lobby}
  - ${join(base, 'worktrees')}
workspace:
  mode: worktree
  path: ../worktrees/{repo}/{task}
  branch: "{kind}/{task}"
  base: main
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
    mode: shared
  - name: worker
    role: builder
${worker}
  - name: reviewer
    role: reviewer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
    stopped: true
`;
  writeFileSync(join(root, '.agents/team.yaml'), yaml);
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded));
  const standing = verifiedOf(loaded.team, yaml, root, NOW);
  const doctor: DoctorSources = { home, version: binary => binary === 'codex' ? '0.167.0' : '2.1.330',
    onPath: () => true, loggedIn: () => true, herdrVersion: () => '0.7.1', sessionRunning: () => false,
    now: () => NOW, env: { TEAMCLI_LITE: '0' } };
  const sources: UpSources = { home, sessionRunning: () => false, agents: () => [], workspaces: () => [],
    standing: () => standing, doctor, now: () => NOW, alive: () => false,
    sockets: join(base, 'sockets'), ownerSeatStore: seatOwner(home) };
  const options = { lobby, projectRoot: root, lite: false, reads: shippedStartupReads(),
    seatFolders: ['worker', 'reviewer'], launchingSeats: ['worker'],
    starts: [{ cli, cwd: channel ? join(lobby, 'worker') : lobby }] };
  return { home, root, lobby, sources, options };
}

function put(lobby: string, rel: string, contents = 'stale startup configuration'): void {
  const path = join(lobby, rel);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, contents, { mode: 0o600 });
}

async function up(s: ReturnType<typeof scene>, dry: boolean, json = true) {
  const io = testIo(s.root, { kind: 'owner' }); io.env = { TEAMCLI_LITE: '0' };
  const code = await runUp(['worker', ...(json ? ['--json'] : []), ...(dry ? ['--dry-run'] : [])], io, s.sources);
  return { code, text: io.out + io.err };
}

test('up of a root Codex seat ignores a stopped sibling current pair and other CLI root settings', async () => {
  const s = scene();
  const pair = planChannelPair({ home: s.home, root: s.root, cwd: join(s.lobby, 'reviewer'),
    seat: 'reviewer', session: 'demo', env: { TEAMCLI_LITE: '0' } }, true);
  const published = publishChannelPair(pair, () => {});
  if (!published.ok) throw new Error(published.reason);
  published.lease.release();
  const before = readFileSync(join(s.lobby, 'reviewer/.mcp.json'), 'utf8');
  put(s.lobby, '.grok/config.toml');
  put(s.lobby, '.mcp.json', '{"mcpServers":{"old":{"command":"old-runner"}}}');
  // Even this CLI's own names are irrelevant inside a sibling's start folder.
  put(s.lobby, 'reviewer/AGENTS.md');
  put(s.lobby, 'reviewer/.codex/config.toml');
  const result = await up(s, true);
  expect(result.code, result.text).toBe(0);
  expect(readFileSync(join(s.lobby, 'reviewer/.mcp.json'), 'utf8')).toBe(before);
});

test('a root Claude launch still refuses the root MCP file it would read', async () => {
  const s = scene('claude-code'); put(s.lobby, '.mcp.json', '{"mcpServers":{}}');
  for (const dry of [true, false]) {
    const result = await up(s, dry);
    expect(result.code).toBe(1);
    expect(result.text).toContain('.mcp.json is read at start by claude-code');
  }
});

test('one dry or live up lists both stale files the root Codex seat reads', async () => {
  const s = scene(); put(s.lobby, 'AGENTS.md'); put(s.lobby, '.codex/config.toml');
  for (const dry of [true, false]) {
    for (const json of [true, false]) {
      const result = await up(s, dry, json);
      expect(result.code).toBe(1);
      expect(result.text).toContain('AGENTS.md is read at start by codex');
      expect(result.text).toContain('.codex/config.toml is read at start by codex');
    }
  }
});

test('the last launch recheck keeps the same own-folder and CLI scope', () => {
  const s = scene(); const first = verifyLobby(s.home, s.options);
  if (!first.ok || !('path' in first)) throw new Error('clean fixture refused');
  put(s.lobby, 'reviewer/.mcp.json', 'foreign, but not a Codex startup read');
  expect(recheckLobby(s.home, first, s.options)).toBeNull();
  put(s.lobby, '.codex/config.toml');
  expect(recheckLobby(s.home, first, s.options)?.detail).toContain('.codex/config.toml');
});

test('a Claude own-folder launch refuses an old runner instead of admitting it', () => {
  const s = scene('claude-code', true);
  const cwd = join(s.lobby, 'worker'); mkdirSync(cwd, { mode: 0o700 });
  const pair = planChannelPair({ home: s.home, root: s.root, cwd, seat: 'worker',
    session: 'demo', env: { TEAMCLI_LITE: '0' } }, true);
  const published = publishChannelPair(pair, () => {});
  if (!published.ok) throw new Error(published.reason);
  published.lease.release();
  const path = join(cwd, '.mcp.json'), config = JSON.parse(readFileSync(path, 'utf8'));
  config.mcpServers['team-inbox'].command = join(s.home, '.bun/bin/bun');
  config.mcpServers['team-inbox'].args[0] = join(s.home, '.bun/install/global/node_modules/team/dist/cli.js');
  writeFileSync(path, JSON.stringify(config));
  const result = verifyLobby(s.home, s.options);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.text).toContain('worker/.mcp.json');
});

test('scoping reads does not relax link or ownership checks', () => {
  const s = scene(); put(s.lobby, 'reviewer/foreign.txt');
  const path = join(s.lobby, 'reviewer/foreign.txt');
  const fs = { ...defaultFs, lstat: (p: string) => {
    const st = defaultFs.lstat(p);
    return p === path ? { ...st, uid: st.uid + 1, isDirectory: () => false,
      isFile: () => true, isSymbolicLink: () => false } : st;
  } };
  expect(verifyLobby(s.home, { ...s.options, fs }).ok).toBe(false);
});

test('every file inside the starting Claude seat own rules directory is reported', () => {
  const s = scene('claude-code', true);
  put(s.lobby, 'reviewer/CLAUDE.md');
  expect(verifyLobby(s.home, s.options).ok).toBe(true);
  put(s.lobby, 'worker/.claude/rules/first.md');
  put(s.lobby, 'worker/.claude/rules/second.md');
  const result = verifyLobby(s.home, s.options);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.text).toContain('worker/.claude/rules/first.md');
    expect(result.text).toContain('worker/.claude/rules/second.md');
    expect(result.text).not.toContain('reviewer/CLAUDE.md');
  }
});

test('collection reports a link and other startup files without walking the link', () => {
  const s = scene(); put(s.lobby, 'AGENTS.md'); mkdirSync(join(s.lobby, '.codex'));
  let followed = false;
  const target = join(s.lobby, '.codex');
  const fs = { ...defaultFs,
    lstat: (p: string) => {
      const st = defaultFs.lstat(p);
      return p === target ? { ...st, isDirectory: () => false, isFile: () => false,
        isSymbolicLink: () => true } : st;
    },
    readdir: (p: string) => { if (p === target) { followed = true; throw new Error('must not follow'); } return defaultFs.readdir(p); },
  };
  const result = verifyLobby(s.home, { ...s.options, fs });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.text).toContain('is a symbolic link');
    expect(result.text).toContain('AGENTS.md is read at start by codex');
  }
  expect(followed).toBe(false);
});

test('an actual start outside the lobby cannot narrow away the startup gate', () => {
  const s = scene();
  expect(verifyLobby(s.home, { ...s.options, starts: [{ cli: 'codex', cwd: s.root }] }).ok).toBe(false);
});

test('multiple fresh starts combine only their own CLI and folder reads', () => {
  const s = scene(); put(s.lobby, 'AGENTS.md'); put(s.lobby, 'worker/CLAUDE.md');
  put(s.lobby, 'reviewer/CLAUDE.md'); put(s.lobby, '.grok/config.toml');
  const result = verifyLobby(s.home, { ...s.options,
    starts: [{ cli: 'codex', cwd: s.lobby }, { cli: 'claude-code', cwd: join(s.lobby, 'worker') }] });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.text).toContain('AGENTS.md is read at start by codex');
    expect(result.text).toContain('worker/CLAUDE.md is read at start by claude-code');
    expect(result.text).not.toContain('reviewer/CLAUDE.md');
    expect(result.text).not.toContain('.grok/config.toml');
  }
});
