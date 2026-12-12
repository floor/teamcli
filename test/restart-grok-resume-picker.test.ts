import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { stateOfPane, type DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { signalProblem } from '../src/launch/stop-guard.ts';
import { getAgent, registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-12T07:10:00Z');
const DEAD_SESSION = '40067da3-41cd-456f-88ef-37734cb472db';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const GROK_RESUME_PICKER_TALL = [
  '  Resume session',
  `  No session found with ID: ${DEAD_SESSION}`,
  '  Pick a session to resume, or close the picker to keep working in this new session.',
  '  ╭──────────────────────────────────────────────────────╮',
  '  │ No sessions found for this directory                 │',
  '  ╰──────────────────────────────────────────────────────╯',
  '  ↑/↓ nav  Enter select  Esc close',
  ...Array.from({ length: 28 }, () => ''),
].join('\n');

const GROK_IDLE_FRAME = [
  '  ╭────────────────────────────────────────────╮',
  '  │ ❯                                          │',
  '  ╰────────────── Grok 4.7 (xhigh) ────────────╯',
].join('\n');

const GROK_UNKNOWN_FRAME = 'some completely unrecognised diagnostic output\nwith no composer or dialog\n';

function makeWorld(opts: { devMode: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'restart-grok-picker-')));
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
  const pinnedLaunch = `grok --model grok-4.7 -r ${DEAD_SESSION}`;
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
    role: tester
    cli: grok
    vendor: synthetic
    model: Grok
    version: "4.7"
    cwd: ../worktrees/worker
    launch: grok --model grok-4.7
`);
  if (opts.devMode) {
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    writeFileSync(join(home, '.config', 'team', 'dev-mode.json'), JSON.stringify({
      mode: 'local-fast',
      since: '2026-12-01T00:00:00Z',
      by: 'owner',
    }));
  }
  const tid = teamIdOf(root);
  const workerAgent = registerAgent(home, {
    name: 'worker',
    signing: { model: 'Grok', version: '4.7', role: 'tester' },
    lab: 'synthetic',
    cli: 'grok',
    launcher: null,
    launch: pinnedLaunch,
    mcp: [],
    skills: [],
    reach: { team: tid, seat: 'worker', session: 'acme', pane: 'pane-worker', address: null, agent_session: DEAD_SESSION },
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
      { seat: 'worker', role: 'tester', agent: workerAgent.id },
    ],
  });
  updateState(join(root, '.agents'), (s) => {
    const sess = (s.sessions.acme ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    sess.seats.worker = {
      id: workerAgent.id,
      stage: 'ready',
      pane: 'pane-worker',
      workspace: 'ws-worker',
      agent_session: DEAD_SESSION,
      start_cwd: workerCwd,
      launched: { shell: 100, cli: [200] },
    };
  });
  return { root, workerCwd, home, agentId: workerAgent.id };
}

describe('Grok "No session found" resume picker restart', () => {
  test('recognises Grok 2.0.15 resume picker even on a tall viewport; idle and unknown stay unchanged', () => {
    const picker = readScreen('grok', GROK_RESUME_PICKER_TALL);
    expect(picker.kind).toBe('resume picker');
    expect(stateOfPane('blocked', picker, {
      foreground: ['grok'],
      shellBack: false,
      processNames: ['grok'],
      cli: 'grok',
    })).toBe('blocked');
    expect(readScreen('grok', GROK_IDLE_FRAME).kind).toBe('idle');
    expect(readScreen('grok', GROK_UNKNOWN_FRAME).kind).toBe('unknown');
  });

  test('signalProblem admits SIGTERM for resume picker only when allowResumePicker is set', () => {
    const seat = { seat: 'worker', cli: 'grok', pane: 'pane-worker', workspace: 'ws-worker' };
    const baseReads = {
      agents: () => [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'blocked' as const, cwd: '/tmp' }],
      processes: () => ({ shell: 100, foreground: [200] }),
      screen: () => GROK_RESUME_PICKER_TALL,
      status: () => 'blocked' as const,
      foregroundCwd: () => '/tmp',
    };
    expect(signalProblem('SIGTERM', seat, { ...baseReads, allowResumePicker: true })).toBeNull();
    expect(signalProblem('SIGTERM', seat, baseReads)).toContain('no longer free');
    expect(signalProblem('SIGTERM', seat, {
      ...baseReads,
      agents: () => [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'working' as const, cwd: '/tmp' }],
      status: () => 'working' as const,
      allowResumePicker: true,
    })).toContain('no longer free');
    expect(signalProblem('SIGTERM', seat, {
      ...baseReads,
      screen: () => GROK_UNKNOWN_FRAME,
      allowResumePicker: true,
    })).toContain('no longer free');
  });

  test('dev mode ON: dry-run and real restart stop with SIGTERM (no keys), strip dead -r pin, and launch fresh without --abandon', async () => {
    const w = makeWorld({ devMode: true });
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let ended = false;
    let relaunched = false;
    const launchedLines: string[] = [];

    const sources: RestartSources = {
      home: w.home,
      now: () => NOW,
      alive: () => false,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: 'ws-worker', label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'blocked', cwd: w.workerCwd }],
      screen: (_s, _p, cli) => readScreen(cli, ended ? GROK_IDLE_FRAME : GROK_RESUME_PICKER_TALL),
      screenText: () => (ended ? GROK_IDLE_FRAME : GROK_RESUME_PICKER_TALL),
      status: () => (ended ? 'idle' : 'blocked'),
      foreground: () => (ended ? ['zsh'] : ['grok']),
      shellBack: () => ended,
      processes: () => ({ shell: 100, foreground: ended ? [100] : [200] }),
      standing: () => ({ kind: 'none' }),
      doctor: {
        home: w.home,
        now: () => NOW,
        which: () => '/usr/bin/fake-cli',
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
        agentPanes: () => (ended ? [] : ['pane-worker']),
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(w.root, '.agents'), {
          running: () => !ended,
          end: () => { ended = true; },
          signals,
        }, 'grok'),
        sleep: async () => {},
        now: () => NOW,
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agents: () => (relaunched ? [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'idle', cwd: w.workerCwd }] : []),
        agentList: () => (relaunched ? [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'idle', cwd: w.workerCwd }] : []),
        agentPanes: () => (relaunched ? ['pane-worker'] : []),
        workspaceList: () => [{ id: 'ws-worker', label: 'worker' }],
        workspacePanes: () => ['pane-worker'],
        paneText: () => (relaunched ? GROK_IDLE_FRAME : ended ? '~/Code/acme/worktrees/worker\n❯\n' : GROK_RESUME_PICKER_TALL),
        paneRun: (_s: string, _p: string, cmd: string) => { relaunched = true; launchedLines.push(cmd); return true; },
        createWorkspace: () => ({ workspace: 'ws-new', pane: 'pane-new' }),
        closeWorkspace: () => true,
        renameAgent: () => ({ ok: true }),
        rename: () => ({ ok: true }),
        reportMetadata: () => true,
        processInfo: () => ({ shell: 100, foreground: relaunched ? [201] : [100] }),
        foreground: () => (relaunched ? ['grok'] : ['zsh']),
        paneCwd: () => w.workerCwd,
        registerInbox: () => ({ ok: true }),
        sleep: async () => {},
        now: () => NOW,
      } as unknown as Launch,
    };

    // 1. Dry-run: exit 0 without --abandon, plans SIGTERM stop and fresh launch without dead -r pin
    const dryIo = testIo(w.root, caller);
    dryIo.env.TEAMCLI_DEV_MODE = '1';
    const dryCode = await runRestart(['worker', '--dry-run'], dryIo, sources);
    expect(dryCode, `${dryIo.out}\n${dryIo.err}`).toBe(0);
    expect(dryIo.out).toContain('would start a fresh conversation (fresh: conversation not resumable)');
    expect(dryIo.out).toContain('will cancel session-not-found resume picker (stopping CLI with SIGTERM, no keys sent)');
    expect(dryIo.out).not.toContain(`-r ${DEAD_SESSION}`);
    expect(signals).toEqual([]);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);

    // 2. Real run: stops with SIGTERM (zero keys typed), clears pinned -r from agent record, launches fresh
    const realIo = testIo(w.root, caller);
    realIo.env.TEAMCLI_DEV_MODE = '1';
    const realCode = await runRestart(['worker'], realIo, sources);
    expect(realCode, `${realIo.out}\n${realIo.err}`).toBe(0);
    expect(signals).toEqual(['200:SIGTERM']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
    expect(launchedLines).toHaveLength(1);
    expect(launchedLines[0]).not.toContain(`-r ${DEAD_SESSION}`);
    const updated = getAgent(w.home, w.agentId);
    expect(updated?.launch).not.toContain(`-r ${DEAD_SESSION}`);
  });

  test('dev mode OFF: refuses cleanly without --abandon and never stops the seat', async () => {
    const w = makeWorld({ devMode: false });
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const sources: RestartSources = {
      home: w.home,
      now: () => NOW,
      alive: () => false,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: 'ws-worker', label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => [{ name: 'worker', agent: 'grok', pane: 'pane-worker', workspace: 'ws-worker', status: 'blocked', cwd: w.workerCwd }],
      screen: (_s, _p, cli) => readScreen(cli, GROK_RESUME_PICKER_TALL),
      screenText: () => GROK_RESUME_PICKER_TALL,
      status: () => 'blocked',
      foreground: () => ['grok'],
      shellBack: () => false,
      processes: () => ({ shell: 100, foreground: [200] }),
      standing: () => ({ kind: 'none' }),
      doctor: {
        home: w.home,
        now: () => NOW,
        which: () => '/usr/bin/fake-cli',
        version: () => '2.0.15',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => true,
        sessionState: () => 'running',
        agents: () => [],
      } as never,
      launch: {
        typeText: () => true,
        sendKey: () => true,
        pressEnter: () => true,
        agentPanes: () => ['pane-worker'],
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(w.root, '.agents'), { running: () => true, end: () => {}, signals }, 'grok'),
        sleep: async () => {},
        now: () => NOW,
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agentList: () => [],
        workspaceList: () => [{ id: 'ws-worker', label: 'worker' }],
        workspacePanes: () => ['pane-worker'],
        paneText: () => GROK_RESUME_PICKER_TALL,
        paneRun: () => true,
        createWorkspace: () => ({ workspace: 'ws-new', pane: 'pane-new' }),
        closeWorkspace: () => true,
        renameAgent: () => ({ ok: true }),
        processInfo: () => ({ shell: 100, foreground: [200] }),
        sleep: async () => {},
        now: () => NOW,
      } as unknown as Launch,
    };

    const io = testIo(w.root, caller);
    const code = await runRestart(['worker'], io, sources);
    expect(code).toBe(1);
    expect(io.err).toContain('CLI reports no session found');
    expect(signals).toEqual([]);
    expect(getAgent(w.home, w.agentId)?.launch).toContain(`-r ${DEAD_SESSION}`);
  });
});
