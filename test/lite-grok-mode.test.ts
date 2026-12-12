import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { shippedLauncher } from '../src/launchers/shipped.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { launchCommandOrRefusal, profileFor, unattendedOptions } from '../src/profiles/profile.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-12T09:52:00Z');
const dirs: string[] = [];
const prevLite = process.env.TEAMCLI_LITE;
afterEach(() => {
  resetLiteLogForTests();
  if (prevLite === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = prevLite;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const GROK_PERMISSION_FRAME = [
  '  sandbox:team-seat-acme-worker ~/C/acme/worker                                 70k / 256k │ [Dashboard]',
  '     ◆ Running command',
  '  ┃  ›  Run command',
  '  ┃  2 (●) Yes, proceed',
  '  ┃  3 (○) No, reject (type to add feedback)',
  '  ┃  4 (○) Never allow: cmd',
  '  2/4:select  │  Tab:next option  │  ←:scope  │  Ctrl+c:cancel  │  Esc:scrollback                [unified]',
].join('\n');

const GROK_IDLE_FRAME = [
  '  ╭────────────────────────────────────────────╮',
  '  │ ❯                                          │',
  '  ╰────────────── Grok 4.7 (xhigh) ────────────╯',
].join('\n');

const SHELL_PROMPT = '~/worktrees/worker @main\n❯\n';

describe('lite mode launches Grok in non-bypass dontAsk mode with allow list and restarts blocked permission dialogs into it', () => {
  test('unattendedOptions, launchCommandOrRefusal, and shippedLauncher use --permission-mode dontAsk + allow list under lite (never --always-approve)', () => {
    const grok = profileFor('grok')!;

    process.env.TEAMCLI_LITE = '0';
    const offOpts = unattendedOptions(grok, 'grok -m grok-4.7');
    expect(offOpts).toContain('--permission-mode');
    expect(offOpts).toContain('auto');
    expect(offOpts).not.toContain('--always-approve');

    const offShipped = shippedLauncher('grok-build', { role: 'tester', version: '4.7' })!;
    expect(offShipped.argv).toContain('--permission-mode');
    expect(offShipped.argv).toContain('dontAsk');

    process.env.TEAMCLI_LITE = '1';
    const onOpts = unattendedOptions(grok, 'grok -m grok-4.7');
    expect(onOpts).toContain('--permission-mode');
    expect(onOpts).toContain('dontAsk');
    expect(onOpts).toContain('--allow');
    expect(onOpts).toContain('Bash(team *)');
    expect(onOpts).not.toContain('--always-approve');

    const built = launchCommandOrRefusal(grok, 'grok -m grok-4.7 --permission-mode auto', '');
    expect('command' in built).toBe(true);
    if ('command' in built) {
      expect(built.command).toContain('--permission-mode dontAsk');
      expect(built.command).toContain('--allow Read');
      expect(built.command).toContain("'Bash(team *)'");
      expect(built.command).not.toContain('--always-approve');
      expect(built.command).not.toContain('--permission-mode auto');
    }

    const onShippedBuilder = shippedLauncher('grok-build', { role: 'builder', version: '4.7' })!;
    expect(onShippedBuilder.argv).toContain('--permission-mode');
    expect(onShippedBuilder.argv).toContain('dontAsk');
    expect(onShippedBuilder.argv).toContain('--allow');
    expect(onShippedBuilder.argv).not.toContain('--always-approve');

    const onShippedTester = shippedLauncher('grok-build', { role: 'tester', version: '4.7' })!;
    expect(onShippedTester.argv).toContain('dontAsk');
    expect(onShippedTester.argv).not.toContain('--always-approve');
  });

  test('real-path restart of Grok at permission dialog under lite stops via SIGTERM (0 keys) and relaunches in dontAsk + allow list', async () => {
    process.env.TEAMCLI_LITE = '1';
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-grok-restart-')));
    dirs.push(base);
    const root = join(base, 'acme');
    const workerCwd = join(base, 'worktrees', 'worker');
    const home = join(base, 'home');
    const lobby = join(home, '.config', 'team', 'lobby');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(workerCwd, { recursive: true });
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
  - ${workerCwd}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: grok
    vendor: synthetic
    model: Grok
    version: "4.7"
    cwd: ../worktrees/worker
    launch: grok -m grok-4.7 --permission-mode auto
`);
    updateState(join(root, '.agents'), (s) => {
      const sess = (s.sessions.acme ??= emptySession());
      sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
      sess.seats.worker = {
        stage: 'ready',
        pane: 'pane-worker',
        workspace: 'ws-worker',
        start_cwd: workerCwd,
        agent_session: '11111111-2222-4333-8444-555555555555',
        launched: { shell: 100, cli: [200] },
      };
    });
    const tid = teamIdOf(root);
    const workerAgent = registerAgent(home, {
      name: 'worker',
      signing: { model: 'Grok', version: '4.7', role: 'builder' },
      lab: 'synthetic',
      cli: 'grok',
      launcher: null,
      launch: 'grok -m grok-4.7 --permission-mode auto',
      mcp: [],
      skills: [],
      reach: { team: tid, seat: 'worker', session: 'acme', pane: 'pane-worker', address: null, agent_session: '11111111-2222-4333-8444-555555555555' },
      lifecycle: 'running',
      by: 'test',
    });
    upsertTeam(home, tid, {
      root,
      project: 'acme',
      session: 'acme',
      lobby,
      lifecycle: 'running',
      roster: [
        { seat: 'lead', role: 'coordinator', leads: true, agent: 'agt_000000000001' },
        { seat: 'worker', role: 'builder', agent: workerAgent.id },
      ],
    });

    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let ended = false;
    let relaunched = false;
    let activePane = 'pane-worker';
    let activeWorkspace = 'ws-worker';
    let launchedCmd = '';

    const sources: RestartSources = {
      home,
      now: () => NOW,
      alive: () => false,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: activeWorkspace, label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => (ended && !relaunched
        ? []
        : [{ name: 'worker', agent: 'grok', pane: activePane, workspace: activeWorkspace, status: relaunched ? 'idle' : 'blocked', cwd: workerCwd, session: '11111111-2222-4333-8444-555555555555' }]),
      screen: (_s, _p, cli) => readScreen(cli, relaunched ? GROK_IDLE_FRAME : GROK_PERMISSION_FRAME),
      screenText: () => (relaunched ? GROK_IDLE_FRAME : GROK_PERMISSION_FRAME),
      status: () => (relaunched ? 'idle' : 'blocked'),
      foreground: () => (ended && !relaunched ? ['zsh'] : ['grok']),
      shellBack: () => ended && !relaunched,
      processes: () => ({ shell: 100, foreground: ended && !relaunched ? [100] : [200] }),
      standing: () => ({ kind: 'none' }),
      doctor: {
        home,
        now: () => NOW,
        which: () => '/usr/bin/fake-grok',
        version: () => '2.0.15',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => true,
        sessionState: () => 'running',
        agents: () => [],
      } as never,
      launch: {
        typeText: (_s, _p, t) => { typed.push(t); return true; },
        sendKey: (_s, _p, k) => { keys.push(k); return true; },
        pressEnter: () => { keys.push('Enter'); return true; },
        agentPanes: () => (ended && !relaunched ? [] : ['pane-worker']),
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(root, '.agents'), {
          running: () => !ended,
          end: () => { ended = true; },
          signals,
        }, 'grok'),
        sleep: async () => {},
        now: () => NOW,
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agents: () => (relaunched
          ? [{ name: 'worker', agent: 'grok', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: workerCwd, session: '11111111-2222-4333-8444-555555555555' }]
          : []),
        agentList: () => (relaunched
          ? [{ name: 'worker', agent: 'grok', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: workerCwd, session: '11111111-2222-4333-8444-555555555555' }]
          : []),
        agentPanes: () => (relaunched ? [activePane] : []),
        workspaceList: () => [{ id: activeWorkspace, label: 'worker' }],
        workspacePanes: () => [activePane],
        paneText: () => (relaunched ? GROK_IDLE_FRAME : SHELL_PROMPT),
        paneRun: (_s: string, pane: string, cmd: string) => { activePane = pane; launchedCmd = cmd; relaunched = true; return true; },
        createWorkspace: () => { activeWorkspace = 'ws-new'; activePane = 'pane-new'; return { workspace: 'ws-new', pane: 'pane-new' }; },
        closeWorkspace: () => true,
        renameAgent: () => ({ ok: true }),
        rename: () => ({ ok: true }),
        processInfo: () => ({ shell: 100, foreground: relaunched ? [200] : [100] }),
        paneCwd: () => workerCwd,
        registerInbox: () => ({ ok: true }),
        screen: () => readScreen('grok', relaunched ? GROK_IDLE_FRAME : SHELL_PROMPT),
        status: () => (relaunched ? 'idle' : 'unknown'),
        foreground: () => (relaunched ? ['grok'] : ['zsh']),
        sleep: async () => {},
        now: () => NOW,
      } as unknown as Launch,
    };

    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const io = testIo(root, caller);
    io.env = { ...io.env, TEAMCLI_LITE: '1' };
    const code = await runRestart(['worker'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(signals).toEqual(['200:SIGTERM']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
    expect(launchedCmd).toContain('--permission-mode dontAsk');
    expect(launchedCmd).toContain('--allow Read');
    expect(launchedCmd).not.toContain('--always-approve');
    expect(launchedCmd).not.toContain('--permission-mode auto');
  });
});
