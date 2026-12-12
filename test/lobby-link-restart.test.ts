// Tests that the restart path itself (`runRestart`) admits TeamCLI's own
// `<lobby>/<seat>/.claude/settings.json -> <project>/.claude/settings.local.json`
// symlink under lite, including on a registry-backed team with no `.agents/team.yaml`
// on disk, while still refusing non-lite mode and any other symlink.
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { CANONICAL_RECORD_VERSION } from '../src/file/canonical-record.ts';
import { canonicalTeam } from '../src/file/team-config.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { verifyLobby } from '../src/lobby/gate.ts';
import { sha256, TEAM_CONFIG_RECORD_FORMAT, writeStoredTeamConfig } from '../src/registry/team-config-store.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { CLAUDE_IDLE, gitEnv, shortSocketBase, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T13:45:00Z');
const tempBases: string[] = [];
const prevSource = process.env.TEAM_CONFIG_SOURCE;

afterEach(() => {
  if (prevSource === undefined) delete process.env.TEAM_CONFIG_SOURCE;
  else process.env.TEAM_CONFIG_SOURCE = prevSource;
  for (const dir of tempBases.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRegistryTeamFixture(): {
  base: string;
  root: string;
  home: string;
  lobby: string;
  dir: string;
} {
  const base = realpathSync(mkdtempSync(join(shortSocketBase(), 'lobby-link-restart-')));
  tempBases.push(base);
  const root = join(base, 'teamtest');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const dir = join(root, '.agents');

  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(join(home, '.config'), 0o700);
  chmodSync(join(home, '.config', 'team'), 0o700);
  chmodSync(lobby, 0o700);

  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });

  // Project hook settings target that the lobby symlink points to
  writeFileSync(join(root, '.claude', 'settings.local.json'), '{"hooks":{}}\n');

  // Registry-backed team: NO `.agents/team.yaml` on disk!
  const yaml = [
    'format: 1',
    'project: teamtest',
    'session: teamtest',
    'coordinator: lead',
    'operator: lead',
    'trust:',
    '  - ~/.config/team/lobby',
    `  - ${root}`,
    'workspace:',
    '  mode: shared',
    'seats:',
    '  - name: lead',
    '    role: coordinator',
    '    leads: true',
    '    channel: off',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    '  - name: s-kimi',
    '    role: builder',
    '    channel: off',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Kimi',
    '    version: "3"',
    '    launch: claude',
    '',
  ].join('\n');

  const checked = validateTeamFile(yaml);
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  const id = teamIdOf(root);
  writeStoredTeamConfig(home, {
    format: TEAM_CONFIG_RECORD_FORMAT,
    id,
    root,
    text: yaml,
    text_sha256: sha256(yaml),
    record_version: CANONICAL_RECORD_VERSION,
    record_sha256: sha256(canonicalTeam(checked.team)),
    created_by: 'init',
    created_at: NOW.toISOString(),
  });

  // Seed recorded session state for s-kimi
  updateState(dir, (state) => {
    const sess = (state.sessions.teamtest ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    sess.seats['s-kimi'] = {
      stage: 'ready',
      pane: 'pane-kimi',
      workspace: 'ws-kimi',
      pane_shell: 1111,
      pane_shell_start: 100,
    };
  });

  // Place TeamCLI's own Claude settings symlink inside the lobby
  const seatClaudeDir = join(lobby, 's-kimi', '.claude');
  mkdirSync(seatClaudeDir, { recursive: true, mode: 0o700 });
  symlinkSync(join(root, '.claude', 'settings.local.json'), join(seatClaudeDir, 'settings.json'));

  return { base, root, home, lobby, dir };
}

function makeSources(fixture: { root: string; home: string }): RestartSources {
  const agents = [
    { name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: fixture.root },
    { name: 's-kimi', agent: 'claude-code', pane: 'pane-kimi', workspace: 'ws-kimi', status: 'idle', cwd: fixture.root },
  ];

  const downLaunch: DownLaunch = {
    typeText: () => true,
    sendKey: () => true,
    pressEnter: () => true,
    agentPanes: () => agents.map((a) => a.pane),
    closeWorkspace: () => true,
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    sleep: async () => {},
    now: () => NOW,
  };

  const upLaunch: Launch = {
    sessionState: () => 'running',
    createSession: () => true,
    createWorkspace: () => 'ws-new',
    closeWorkspace: () => true,
    listWorkspaces: () => [
      { id: 'ws-lead', label: 'lead', panes: [{ id: 'pane-lead', shell: 1000, cwd: fixture.root }] },
      { id: 'ws-kimi', label: 's-kimi', panes: [{ id: 'pane-kimi', shell: 1111, cwd: fixture.root }] },
    ],
    nameWorkspace: () => true,
    typeText: () => true,
    pressEnter: () => true,
    sendKey: () => true,
    readScreen: () => CLAUDE_IDLE,
    agentPanes: () => agents.map((a) => a.pane),
    processInfo: () => ({ shell: 1111, foreground: [2222] }),
    processStartOf: () => 100,
    readProcess: () => ({ pid: 2222, ppid: 1111, name: 'claude', argv: ['claude'] }),
    sleep: async () => {},
    now: () => NOW,
  } as unknown as Launch;

  const doctor: DoctorSources = {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => NOW,
    home: fixture.home,
  };

  const caller: Caller = { kind: 'owner', via: 'terminal' } as unknown as Caller;

  return {
    home: fixture.home,
    now: () => NOW,
    caller: () => caller,
    sessionState: () => 'running',
    sessionRunning: () => true,
    watchAlive: () => true,
    agents: () => agents,
    workspaces: () => [
      { id: 'ws-lead', label: 'lead', panes: [{ id: 'pane-lead' }] },
      { id: 'ws-kimi', label: 's-kimi', panes: [{ id: 'pane-kimi' }] },
    ],
    screenText: () => CLAUDE_IDLE,
    screen: () => ({ kind: 'idle' }),
    status: () => 'idle',
    foreground: () => [],
    foregroundCwd: () => fixture.root,
    processes: () => ({ shell: 1111, foreground: [2222] }),
    processStartOf: () => 100,
    readProcess: () => ({ pid: 2222, ppid: 1111, name: 'claude', argv: ['claude'] }),
    downLaunch,
    upLaunch,
    doctor,
  } as unknown as RestartSources;
}

describe('restart lobby gate admits own Claude settings.json symlink under lite', () => {
  test('runRestart --dry-run on a registry-backed team admits s-kimi/.claude/settings.json under lite, refuses non-lite and stray links', async () => {
    process.env.TEAM_CONFIG_SOURCE = 'registry';
    const fixture = makeRegistryTeamFixture();
    const sources = makeSources(fixture);
    const ownerCaller = { kind: 'owner', via: 'terminal' } as unknown as Caller;

    // 1. Under lite: runRestart passes the lobby gate (no symbolic link refusal)
    const liteIo = testIo(fixture.root, ownerCaller);
    liteIo.env = { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1' };
    const liteExit = await runRestart(['s-kimi', '--dry-run'], liteIo, sources);
    expect(liteIo.err, `stdout:\n${liteIo.out}\nstderr:\n${liteIo.err}`).not.toContain('is a symbolic link');
    expect(liteExit, `stdout:\n${liteIo.out}\nstderr:\n${liteIo.err}`).toBe(0);

    // 2. Under non-lite: runRestart still refuses the symlink
    const strictIo = testIo(fixture.root, ownerCaller);
    strictIo.env = { TEAMCLI_LITE: '0' };
    const strictExit = await runRestart(['s-kimi', '--dry-run'], strictIo, sources);
    expect(strictExit).toBe(1);
    expect(strictIo.err).toContain('is a symbolic link');

    // 3. verifyLobby without projectRoot also admits the registry-backed team link under lite
    const fallbackGate = verifyLobby(fixture.home, { lobby: fixture.lobby, lite: true });
    expect(fallbackGate.ok).toBe(true);

    // 4. Stray symlink in the lobby under lite: runRestart still refuses
    const strayTarget = join(fixture.base, 'stray.txt');
    writeFileSync(strayTarget, 'nope\n');
    symlinkSync(strayTarget, join(fixture.lobby, 's-kimi', 'stray-link'));
    const strayIo = testIo(fixture.root, ownerCaller);
    strayIo.env = { TEAMCLI_LITE: '1' };
    const strayExit = await runRestart(['s-kimi', '--dry-run'], strayIo, sources);
    expect(strayExit).toBe(1);
    expect(strayIo.err).toContain('stray-link is a symbolic link');
  });
});
