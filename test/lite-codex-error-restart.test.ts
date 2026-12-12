import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-12-12T08:30:00Z');
const dirs: string[] = [];
afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Codex pane showing an unrecognised error banner above an idle prompt (no standard status footer)
// so readScreen('codex', ...) classifies it as `unknown`.
const CODEX_ERROR_AT_IDLE_FRAME = [
  '■ Error: unexpected upstream stream error (502 Bad Gateway)',
  '  Reconnecting failed after 3 attempts.',
  '',
  '› ',
].join('\n');

const CODEX_IDLE_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/idle-hint.txt'), 'utf8');

const CODEX_UNSENT_DRAFT_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/unsent.txt'), 'utf8');

const SHELL_PROMPT = '~/worktrees/worker @main\n❯\n';

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

function makeCodexWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-codex-restart-')));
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
    lifecycle: 'running',
    roster: [
      { seat: 'lead', role: 'coordinator', leads: true, agent: 'agt_000000000001' },
      { seat: 'worker', role: 'builder', agent: workerAgent.id },
    ],
  });
  return { base, root, workerCwd, home };
}

function makeSources(
  w: ReturnType<typeof makeCodexWorld>,
  opts: {
    frame: string;
    status: 'idle' | 'working';
    signals: string[];
    typed: string[];
    keys: string[];
    onLaunch: (cmd: string) => void;
  },
): RestartSources {
  let ended = false;
  let relaunched = false;
  let activePane = 'pane-worker';
  let activeWorkspace = 'ws-worker';
  return {
    home: w.home,
    now: () => NOW,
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
    screen: (_s, _p, cli) => readScreen(cli, relaunched ? CODEX_IDLE_FRAME : opts.frame, { cwd: w.workerCwd, home: w.home }),
    screenText: () => (relaunched ? CODEX_IDLE_FRAME : opts.frame),
    status: () => (relaunched ? 'idle' : opts.status),
    foreground: () => (ended && !relaunched ? ['zsh'] : ['codex']),
    shellBack: () => ended && !relaunched,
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
      typeText: (_s, _p, t) => { opts.typed.push(t); return true; },
      sendKey: (_s, _p, k) => { opts.keys.push(k); return true; },
      pressEnter: () => { opts.keys.push('Enter'); return true; },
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
      paneText: () => (relaunched ? CODEX_IDLE_FRAME : SHELL_PROMPT),
      paneRun: (_s: string, pane: string, cmd: string) => { activePane = pane; opts.onLaunch(cmd); relaunched = true; return true; },
      createWorkspace: () => { activeWorkspace = 'ws-new'; activePane = 'pane-new'; return { workspace: 'ws-new', pane: 'pane-new' }; },
      closeWorkspace: () => true,
      renameAgent: () => ({ ok: true }),
      rename: () => ({ ok: true }),
      processInfo: () => ({ shell: 100, foreground: relaunched ? [200] : [100] }),
      paneCwd: () => w.workerCwd,
      registerInbox: () => ({ ok: true }),
      screen: () => readScreen('codex', relaunched ? CODEX_IDLE_FRAME : SHELL_PROMPT, { cwd: w.workerCwd, home: w.home }),
      status: () => (relaunched ? 'idle' : 'unknown'),
      foreground: () => (relaunched ? ['codex'] : ['zsh']),
      sleep: async () => {},
      now: () => NOW,
    } as unknown as Launch,
  };
}

describe('lite-mode restart relaunches Codex error at idle prompt without --abandon', () => {
  test('fixture frame classifies as unknown under codex profile', () => {
    expect(readScreen('codex', CODEX_ERROR_AT_IDLE_FRAME).kind).toBe('unknown');
  });

  test('lite ON: dry-run and real-path restart relaunch Codex error at idle prompt via SIGTERM without --abandon', async () => {
    const w = makeCodexWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let launchedCmd = '';

    const dryIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const dryCode = await runRestart(
      ['worker', '--dry-run'],
      dryIo,
      makeSources(w, { frame: CODEX_ERROR_AT_IDLE_FRAME, status: 'idle', signals, typed, keys, onLaunch: (c) => { launchedCmd = c; } }),
    );
    expect(dryCode, `${dryIo.out}\n${dryIo.err}`).toBe(0);
    expect(dryIo.out).toContain('lite mode will stop resting seat with unrecognised screen');
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);

    const realIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const realCode = await runRestart(
      ['worker'],
      realIo,
      makeSources(w, { frame: CODEX_ERROR_AT_IDLE_FRAME, status: 'idle', signals, typed, keys, onLaunch: (c) => { launchedCmd = c; } }),
    );
    expect(realCode, `${realIo.out}\n${realIo.err}`).toBe(0);
    expect(signals).toEqual(['200:SIGTERM']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
    expect(launchedCmd).toContain('codex');
  });

  test('lite ON: working seat with unrecognised screen still refuses', async () => {
    const w = makeCodexWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let launchedCmd = '';

    const io = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const code = await runRestart(
      ['worker', '--dry-run'],
      io,
      makeSources(w, { frame: CODEX_ERROR_AT_IDLE_FRAME, status: 'working', signals, typed, keys, onLaunch: (c) => { launchedCmd = c; } }),
    );
    expect(code).toBe(1);
    expect(io.err).toContain('does not recognise');
    expect(signals).toEqual([]);
    expect(launchedCmd).toBe('');
  });

  test('lite ON: unsent user draft is preserved (never treated as liteUnknownIdle)', async () => {
    const w = makeCodexWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];

    const io = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const code = await runRestart(
      ['worker', '--dry-run'],
      io,
      makeSources(w, { frame: CODEX_UNSENT_DRAFT_FRAME, status: 'idle', signals, typed, keys, onLaunch: () => {} }),
    );
    expect(io.out).not.toContain('lite mode will stop resting seat with unrecognised screen');
    if (code === 0) {
      expect(io.out).toContain('holds unsent text');
    } else {
      expect(io.err).toContain('unsent');
    }
  });

  test('lite OFF: same Codex unrecognised error frame still refuses and requires --abandon', async () => {
    const w = makeCodexWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let launchedCmd = '';

    const io = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const code = await runRestart(
      ['worker', '--dry-run'],
      io,
      makeSources(w, { frame: CODEX_ERROR_AT_IDLE_FRAME, status: 'idle', signals, typed, keys, onLaunch: (c) => { launchedCmd = c; } }),
    );
    expect(code).toBe(1);
    expect(io.err).toContain('does not recognise');
    expect(io.err).toContain('--abandon');
    expect(signals).toEqual([]);
    expect(launchedCmd).toBe('');
  });
});
