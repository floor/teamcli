// Tests that under lite, a plain `team restart <seat>` starts fresh when the
// recorded conversation is missing on disk, reporting "fresh: conversation not
// resumable" without requiring `--fresh`, and that `directConversationLaunch`
// recognises carrier-prefixed Claude launch lines.
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { directConversationLaunch } from '../src/profiles/profile.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { setRoster, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { CLAUDE_IDLE, gitEnv, shortSocketBase, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T15:00:00Z');
const MISSING_CONV = '11111111-2222-3333-4444-555555555555';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(): { root: string; home: string; lobby: string; dir: string } {
  const base = realpathSync(mkdtempSync(join(shortSocketBase(), 'lite-restart-missing-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const dir = join(root, '.agents');

  mkdirSync(dir, { recursive: true });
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

  writeFileSync(
    join(dir, 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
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
      '  - name: s-claude',
      '    role: builder',
      '    channel: off',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '',
    ].join('\n'),
  );

  const id = teamIdOf(root);
  upsertTeam(home, id, {
    project: 'demo',
    session: 'demo',
    root,
    lobby,
    at: NOW.toISOString(),
  });
  const agent = registerAgent(home, {
    name: 's-claude',
    signing: { model: 'Claude Opus', version: '5.5', role: 'builder' },
    lab: 'anthropic',
    cli: 'claude-code',
    launcher: null,
    launch: 'claude',
    reach: { team: id, session: 'demo', seat: 's-claude', pane: 'pane-claude', agent_session: MISSING_CONV, address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'owner',
  });
  setRoster(home, id, [{ agent: agent.id, seat: 's-claude', role: 'builder' }]);

  updateState(dir, (state) => {
    const sess = (state.sessions.demo ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    sess.seats['s-claude'] = {
      id: agent.id,
      stage: 'ready',
      pane: 'pane-claude',
      workspace: 'ws-claude',
      pane_shell: 1111,
      pane_shell_start: 100,
      agent_session: MISSING_CONV,
      start_cwd: root,
    };
  });

  return { root, home, lobby, dir };
}

function makeSources(fixture: { root: string; home: string }): RestartSources {
  const agents = [
    { name: 'lead', agent: 'claude-code', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: fixture.root },
    { name: 's-claude', agent: 'claude-code', pane: 'pane-claude', workspace: 'ws-claude', status: 'idle', cwd: fixture.root },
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
      { id: 'ws-claude', label: 's-claude', panes: [{ id: 'pane-claude', shell: 1111, cwd: fixture.root }] },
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
    conversationExists: () => false,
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
      { id: 'ws-claude', label: 's-claude', panes: [{ id: 'pane-claude' }] },
    ],
    screenText: () => CLAUDE_IDLE,
    screen: () => ({ kind: 'idle' }),
    status: () => 'idle',
    foreground: () => ['claude'],
    foregroundCwd: () => fixture.root,
    processes: () => ({ shell: 1111, foreground: [2222] }),
    processStartOf: () => 100,
    readProcess: () => ({ pid: 2222, ppid: 1111, name: 'claude', argv: ['claude'] }),
    downLaunch,
    upLaunch,
    doctor,
  } as unknown as RestartSources;
}

describe('lite restart on missing recorded conversation', () => {
  test('directConversationLaunch admits carrier env prefix and refuses arbitrary env overrides', () => {
    expect(
      directConversationLaunch(
        'claude-code',
        `TALKYAI_CARRIER=1 TALKY_SEAT=s-claude@teamtest TALKY_TOKEN_FILE=/tmp/tok claude --resume ${MISSING_CONV}`,
      ),
    ).toBe(true);
    expect(
      directConversationLaunch(
        'claude-code',
        `CLAUDE_CONFIG_DIR=/tmp/alt claude --resume ${MISSING_CONV}`,
      ),
    ).toBe(false);
  });

  test('under lite, plain team restart s-claude --dry-run starts fresh on missing conversation without --fresh', async () => {
    const fixture = makeFixture();
    const sources = makeSources(fixture);
    const ownerCaller = { kind: 'owner', via: 'terminal' } as unknown as Caller;

    const liteIo = testIo(fixture.root, ownerCaller);
    liteIo.env = { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1' };
    const exit = await runRestart(['s-claude', '--dry-run'], liteIo, sources);
    expect(exit, `stdout:\n${liteIo.out}\nstderr:\n${liteIo.err}`).toBe(0);
    expect(liteIo.out).toContain('fresh: conversation not resumable');
    expect(liteIo.out).not.toContain(`--resume ${MISSING_CONV}`);
  });
});
