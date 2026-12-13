import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { stateOf, type DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { signalProblem } from '../src/launch/stop-guard.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-13T05:00:00Z');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const RECONNECT_FAILED_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/reconnect-failed.txt'), 'utf8');
const RECONNECT_FAILED_WITH_DRAFT = RECONNECT_FAILED_FRAME.replace(
  '› Ask Codex to do anything',
  '› keep this unsent note for later',
);
const CODEX_IDLE_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/idle-hint.txt'), 'utf8');
const CODEX_UNSENT_DRAFT_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/unsent.txt'), 'utf8');
const SHELL_PROMPT = '~/worktrees/worker @main\n❯\n';

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

function makeCodexWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-dead-conn-')));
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
    cli: codex
    vendor: synthetic
    model: GPT Sol
    version: "6.1"
    cwd: ../worktrees/worker
    launch: codex -m gpt-6.1-sol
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
    signing: { model: 'GPT Sol', version: '6.1', role: 'builder' },
    lab: 'synthetic',
    cli: 'codex',
    launcher: null,
    launch: 'codex -m gpt-6.1-sol',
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
    seats: [
      { seat: 'lead', role: 'coordinator', leads: true, agent: null },
      { seat: 'worker', role: 'builder', leads: false, agent: workerAgent.id },
    ],
  });
  return { base, root, workerCwd, home, lobby };
}

function makeSources(
  w: ReturnType<typeof makeCodexWorld>,
  opts: {
    frame: string;
    status: string;
    signals: string[];
    typed: string[];
    keys: string[];
    onLaunch: (cmd: string) => void;
    pasted?: string[];
  },
): RestartSources {
  let ended = false;
  let relaunched = false;
  let activePane = 'pane-worker';
  let activeWorkspace = 'ws-worker';

  const currentFrame = () => {
    if (relaunched) {
      if (opts.pasted && opts.pasted.length > 0) {
        const plain = opts.pasted[opts.pasted.length - 1]!.replace(/\x1b\[20[01]~/g, '');
        return CODEX_IDLE_FRAME.replace('› Ask Codex to do anything', `› ${plain}`);
      }
      return CODEX_IDLE_FRAME;
    }
    return ended ? SHELL_PROMPT : opts.frame;
  };

  return {
    now: () => NOW,
    home: w.home,
    alive: () => false,
    sessionRunning: () => true,
    sessionState: () => 'running',
    workspaces: () => [{ id: activeWorkspace, label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
    agents: () => (ended && !relaunched
      ? []
      : [{
          name: 'worker',
          agent: 'codex',
          pane: activePane,
          workspace: activeWorkspace,
          status: relaunched ? 'idle' : opts.status,
          cwd: w.workerCwd,
          session: '11111111-2222-4333-8444-555555555555',
        }]),
    screen: (_s, _p, cli) => readScreen(cli, currentFrame(), { cwd: w.workerCwd, home: w.home }),
    screenText: () => currentFrame(),
    status: () => (relaunched ? 'idle' : opts.status),
    foregroundCwd: () => w.workerCwd,
    foreground: () => (ended && !relaunched ? ['zsh'] : ['codex']),
    shellBack: () => (ended && !relaunched),
    processes: () => ({ shell: 100, foreground: ended && !relaunched ? [100] : [200] }),
    standing: () => ({ kind: 'none' }),
    doctor: {
      home: w.home,
      now: () => NOW,
      which: () => '/usr/bin/fake-codex',
      version: () => 'codex-cli 0.167.0',
      loggedIn: () => true,
      herdrVersion: () => '0.9.5',
      sessionRunning: () => true,
      sessionState: () => 'running',
      agents: () => [],
    } as never,
    launch: {
      typeLine: (_s: string, _p: string, text: string) => { opts.typed.push(text); return true; },
      sendKey: (_s: string, _p: string, key: string) => { opts.keys.push(key); return true; },
      agentPanes: () => (ended && !relaunched ? [] : ['pane-worker']),
      closeWorkspace: () => true,
      stopSession: () => true,
      deleteSession: () => true,
      kill: () => true,
      stopIo: stopIoFor(join(w.root, '.agents'), {
        running: () => !ended,
        end: () => { ended = true; },
        signals: opts.signals,
      }, 'codex'),
      sleep: async () => {},
      now: () => NOW,
    } as DownLaunch,
    upLaunch: {
      sessionRunning: () => true,
      agents: () => (relaunched
        ? [{ name: 'worker', agent: 'codex', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.workerCwd, session: '11111111-2222-4333-8444-555555555555' }]
        : []),
      agentList: () => (relaunched
        ? [{ name: 'worker', agent: 'codex', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.workerCwd, session: '11111111-2222-4333-8444-555555555555' }]
        : []),
      agentPanes: () => (relaunched ? [activePane] : []),
      workspaceList: () => [{ id: activeWorkspace, label: 'worker' }],
      workspacePanes: () => [activePane],
      paneText: () => currentFrame(),
      paneRun: (_s: string, pane: string, cmd: string) => { activePane = pane; opts.onLaunch(cmd); relaunched = true; return true; },
      agentStatus: () => (relaunched ? 'idle' : opts.status),
      typeText: (_s: string, _p: string, text: string) => { opts.pasted?.push(text); return true; },
      createWorkspace: () => { activeWorkspace = 'ws-new'; activePane = 'pane-new'; return { workspace: 'ws-new', pane: 'pane-new' }; },
      closeWorkspace: () => true,
      renameAgent: () => ({ ok: true }),
      rename: () => ({ ok: true }),
      processInfo: () => ({ shell: 100, foreground: relaunched ? [200] : [100] }),
      paneCwd: () => w.workerCwd,
      registerInbox: () => ({ ok: true }),
      screen: () => readScreen('codex', currentFrame(), { cwd: w.workerCwd, home: w.home }),
      status: () => (relaunched ? 'idle' : 'unknown'),
      foreground: () => (relaunched ? ['codex'] : ['zsh']),
      sleep: async () => {},
      now: () => NOW,
    } as unknown as Launch,
  };
}

describe('codex dead-connection restart — part 1 (stop guard and stateOf)', () => {
  test('stateOf does not classify a dead-connection screen as free', () => {
    const screen = readScreen('codex', RECONNECT_FAILED_FRAME);
    expect(screen.kind).toBe('dead connection');
    expect(stateOf('idle', screen, 'codex')).toBe('blocked');
    expect(stateOf('done', screen, 'codex')).toBe('blocked');
  });

  test('signalProblem refuses dead connection by default, admits it only with allowDeadConnection, and never loosens other screens', () => {
    const seat = { seat: 'worker', cli: 'codex', pane: 'pane-worker', workspace: 'ws-worker' };
    const agent = { pane: 'pane-worker', workspace: 'ws-worker', name: 'worker', status: 'idle', cwd: '/work' };
    const baseReads = {
      agents: () => [agent],
      screen: () => RECONNECT_FAILED_FRAME,
      status: () => 'idle',
      foregroundCwd: () => '/work',
    };

    // Without allowDeadConnection, dead connection is refused.
    expect(signalProblem('SIGTERM', seat, baseReads)).toContain('dead connection');

    // With allowDeadConnection, exact dead-connection frame with empty composer is admitted.
    expect(signalProblem('SIGTERM', seat, { ...baseReads, allowDeadConnection: true })).toBeNull();
    expect(signalProblem('SIGTERM', seat, {
      ...baseReads,
      agents: () => [{ ...agent, status: 'blocked' }],
      status: () => 'blocked',
      allowDeadConnection: true,
    })).toBeNull();

    // Still refused when working.
    expect(signalProblem('SIGTERM', seat, {
      ...baseReads,
      agents: () => [{ ...agent, status: 'working' }],
      status: () => 'working',
      allowDeadConnection: true,
    })).toContain('working');

    // Dead connection with unsent user text in composer is refused unless savedDraft matches.
    expect(signalProblem('SIGTERM', seat, {
      ...baseReads,
      screen: () => RECONNECT_FAILED_WITH_DRAFT,
      allowDeadConnection: true,
    })).toContain('unsent');
    expect(signalProblem('SIGTERM', seat, {
      ...baseReads,
      screen: () => RECONNECT_FAILED_WITH_DRAFT,
      allowDeadConnection: true,
      savedDraft: () => true,
    })).toBeNull();
    expect(signalProblem('SIGKILL', seat, {
      ...baseReads,
      screen: () => RECONNECT_FAILED_WITH_DRAFT,
      allowDeadConnection: true,
      savedDraft: () => true,
    })).toContain('unsent');

    // Any other screen with text in the box is still refused even with allowDeadConnection.
    expect(signalProblem('SIGTERM', seat, {
      ...baseReads,
      screen: () => CODEX_UNSENT_DRAFT_FRAME,
      allowDeadConnection: true,
    })).toContain('unsent');
  });

  test('explicit team restart stops a Codex seat showing dead_connection via SIGTERM without --abandon', async () => {
    const w = makeCodexWorld();
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let launchedCmd = '';

    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const code = await runRestart(
      ['worker'],
      io,
      makeSources(w, { frame: RECONNECT_FAILED_FRAME, status: 'idle', signals, typed, keys, onLaunch: (c) => { launchedCmd = c; } }),
    );

    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(signals).toEqual(['200:SIGTERM']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
    expect(launchedCmd).toContain('codex');
  });

  test('explicit team restart copies a composer draft on a dead-connection screen before signalling', async () => {
    const w = makeCodexWorld();
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    const pasted: string[] = [];
    let launchedCmd = '';

    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const code = await runRestart(
      ['worker'],
      io,
      makeSources(w, { frame: RECONNECT_FAILED_WITH_DRAFT, status: 'idle', signals, typed, keys, pasted, onLaunch: (c) => { launchedCmd = c; } }),
    );

    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(signals).toEqual(['200:SIGTERM']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
    expect(pasted.length).toBe(1);
    expect(pasted[0]).toContain('keep this unsent note for later');
    expect(launchedCmd).toContain('codex');
  });
});
