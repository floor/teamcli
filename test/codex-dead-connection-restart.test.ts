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
import {
  endpointSocketOf,
  ensureCodexEndpoint,
  stopRecordedCodexEndpoint,
  stopSeatCodexEndpoint,
} from '../src/launch/codex-endpoint.ts';
import type { CodexEndpointRecord } from '../src/daemon/presence/endpoint-record.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { boxUnderDeadConnection, readScreen } from '../src/watch/screen.ts';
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
  registerAgent(home, {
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
      typeText: (_s: string, _p: string, text: string) => { opts.typed.push(text); return true; },
      sendKey: (_s: string, _p: string, key: string) => { opts.keys.push(key); return true; },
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
    const agent = { pane: 'pane-worker', workspace: 'ws-worker', name: 'worker', agent: 'codex', status: 'idle', cwd: '/work' };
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

describe('codex dead-connection restart — part 2 (stale recorded endpoint cleanup)', () => {
  const BINDING = 'prs_deadbeef0001';
  const OLD_BINDING = 'prs_deadbeef0000';
  const STARTED_AT = '2026-12-13T04:00:00.000Z';

  function makeEndpointDir(createRuntimeRoot = false) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-ep-stale-')));
    dirs.push(base);
    const stateDir = join(base, '.agents');
    mkdirSync(stateDir, { recursive: true });
    const rtParent = mkdtempSync('/tmp/tc-ep-');
    dirs.push(rtParent);
    const runtimeRoot = join(rtParent, 'r');
    if (createRuntimeRoot) mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    return { base, stateDir, runtimeRoot };
  }

  test('stopSeatCodexEndpoint clears a recorded endpoint when the runtime socket directory and process are gone', () => {
    const { stateDir, runtimeRoot } = makeEndpointDir();
    // runtimeRoot intentionally does NOT exist on disk (e.g. /tmp cleared after reboot).
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind).toBe('ok');
    if (sock.kind !== 'ok') return;
    const record: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 999991, started_at: STARTED_AT };
    updateState(stateDir, (s) => {
      const sess = (s.sessions.acme ??= emptySession());
      sess.seats.worker = { stage: 'ready', presence_binding: BINDING, codex_endpoint: record };
    });

    const signalled: number[] = [];
    const stopped = stopSeatCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker' },
      {
        runtimeRoot,
        alive: () => false,
        terminate: (pid) => { signalled.push(pid); },
      },
    );
    expect(stopped).toEqual({ stopped: true });
    expect(signalled).toEqual([]);
    expect(readState(stateDir).sessions.acme?.seats.worker?.codex_endpoint).toBeUndefined();
  });

  test('stopSeatCodexEndpoint clears a stale-binding endpoint record whose socket and process are already gone', () => {
    const { stateDir, runtimeRoot } = makeEndpointDir();
    mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const oldSock = endpointSocketOf(stateDir, 'acme', 'worker', OLD_BINDING, runtimeRoot);
    expect(oldSock.kind).toBe('ok');
    if (oldSock.kind !== 'ok') return;
    const staleRecord: CodexEndpointRecord = { url: oldSock.url, binding: OLD_BINDING, pid: 999992, started_at: STARTED_AT };
    updateState(stateDir, (s) => {
      const sess = (s.sessions.acme ??= emptySession());
      sess.seats.worker = { stage: 'ready', presence_binding: BINDING, codex_endpoint: staleRecord };
    });

    const signalled: number[] = [];
    const stopped = stopSeatCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker' },
      {
        runtimeRoot,
        alive: () => false,
        isSocket: () => false,
        terminate: (pid) => { signalled.push(pid); },
      },
    );
    expect(stopped).toEqual({ stopped: true });
    expect(signalled).toEqual([]);
    expect(readState(stateDir).sessions.acme?.seats.worker?.codex_endpoint).toBeUndefined();
  });

  test('stopRecordedCodexEndpoint never signals an unproven live pid even when the socket is gone', () => {
    const { stateDir, runtimeRoot } = makeEndpointDir();
    mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind).toBe('ok');
    if (sock.kind !== 'ok') return;
    const record: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 999993, started_at: STARTED_AT };

    const signalled: number[] = [];
    const res = stopRecordedCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker', record },
      {
        runtimeRoot,
        alive: () => true,
        commandOf: () => 'zsh',
        startOf: () => Date.parse(STARTED_AT),
        isSocket: () => false,
        terminate: (pid) => { signalled.push(pid); },
      },
    );
    expect(res.stopped).toBe(false);
    expect(signalled).toEqual([]);
  });

  test('after clearing a dead recorded endpoint, ensureCodexEndpoint starts a fresh app-server', async () => {
    const { stateDir, runtimeRoot } = makeEndpointDir();
    // runtimeRoot does not exist yet; old endpoint pid is dead.
    const sock = endpointSocketOf(stateDir, 'acme', 'worker', BINDING, runtimeRoot);
    expect(sock.kind).toBe('ok');
    if (sock.kind !== 'ok') return;
    const stale: CodexEndpointRecord = { url: sock.url, binding: BINDING, pid: 999994, started_at: STARTED_AT };
    updateState(stateDir, (s) => {
      const sess = (s.sessions.acme ??= emptySession());
      sess.seats.worker = { stage: 'ready', presence_binding: BINDING, codex_endpoint: stale };
    });

    const cleared = stopSeatCodexEndpoint(
      { dir: stateDir, session: 'acme', seat: 'worker' },
      { runtimeRoot, alive: () => false },
    );
    expect(cleared).toEqual({ stopped: true });
    expect(readState(stateDir).sessions.acme?.seats.worker?.codex_endpoint).toBeUndefined();

    let spawnedUrl = '';
    const liveSockets = new Set<string>();
    const started = await ensureCodexEndpoint({
      dir: stateDir,
      session: 'acme',
      seat: 'worker',
      deps: {
        runtimeRoot,
        alive: (pid) => pid === 4242,
        commandOf: (pid) => (pid === 4242 ? `codex app-server --listen ${sock.url}` : null),
        startOf: () => Date.parse(STARTED_AT),
        isSocket: (p) => liveSockets.has(p),
        spawn: ({ url }) => {
          spawnedUrl = url;
          writeFileSync(sock.path, '');
          liveSockets.add(sock.path);
          return { pid: 4242, startedAt: STARTED_AT };
        },
        sleep: async () => {},
      },
    });
    expect(started.kind).toBe('up');
    if (started.kind === 'up') {
      expect(started.started).toBe(true);
      expect(started.url).toBe(sock.url);
    }
    expect(spawnedUrl).toBe(sock.url);
    expect(readState(stateDir).sessions.acme?.seats.worker?.codex_endpoint?.pid).toBe(4242);
  });
});

describe('codex dead-connection restart — part 3 (shell exit reporting and app-server stop)', () => {
  test('when relaunched Codex CLI drops back to the shell, restart reports "the CLI exited to the shell" and stops the app-server this launch started', async () => {
    const w = makeCodexWorld();
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    const stoppedEndpoints: Array<{ dir: string; session: string; seat: string; expectedUrl?: string }> = [];
    const fakeUrl = 'unix:///tmp/fake-codex-ep.sock';
    let clock = NOW.getTime();
    let ended = false;
    let launchedCmd = '';

    const sources: RestartSources = {
      now: () => new Date(clock),
      home: w.home,
      alive: () => false,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: 'ws-worker', label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => (ended
        ? []
        : [{
            name: 'worker',
            agent: 'codex',
            pane: 'pane-worker',
            workspace: 'ws-worker',
            status: 'idle',
            cwd: w.workerCwd,
            session: '11111111-2222-4333-8444-555555555555',
          }]),
      screen: (_s, _p, cli) => readScreen(cli, ended ? SHELL_PROMPT : RECONNECT_FAILED_FRAME, { cwd: w.workerCwd, home: w.home }),
      screenText: () => (ended ? SHELL_PROMPT : RECONNECT_FAILED_FRAME),
      status: () => 'idle',
      foregroundCwd: () => w.workerCwd,
      foreground: () => (ended ? ['zsh'] : ['codex']),
      shellBack: () => ended,
      processes: () => ({ shell: 100, foreground: ended ? [100] : [200] }),
      standing: () => ({ kind: 'none' }),
      doctor: {
        home: w.home,
        now: () => new Date(clock),
        which: () => '/usr/bin/fake-codex',
        version: () => 'codex-cli 0.167.0',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => true,
        sessionState: () => 'running',
        agents: () => [],
      } as never,
      launch: {
        typeText: (_s: string, _p: string, text: string) => { typed.push(text); return true; },
        sendKey: (_s: string, _p: string, key: string) => { keys.push(key); return true; },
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
        }, 'codex'),
        sleep: async () => { clock += 5000; },
        now: () => new Date(clock),
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agents: () => [],
        agentList: () => [],
        agentPanes: () => [],
        workspaceList: () => [{ id: 'ws-worker', label: 'worker' }],
        workspacePanes: () => ['pane-worker'],
        paneText: () => (launchedCmd ? `~/worktrees/worker @main\n❯ ${launchedCmd}\n\n${SHELL_PROMPT}` : SHELL_PROMPT),
        paneRun: (_s: string, _pane: string, cmd: string) => { launchedCmd = cmd; return true; },
        createWorkspace: () => ({ workspace: 'ws-new', pane: 'pane-new' }),
        closeWorkspace: () => true,
        renameAgent: () => ({ ok: true }),
        rename: () => ({ ok: true }),
        processInfo: () => ({ shell: 100, foreground: [100] }),
        paneCwd: () => w.workerCwd,
        foregroundCwd: () => w.workerCwd,
        registerInbox: () => ({ ok: true }),
        screen: () => readScreen('codex', SHELL_PROMPT, { cwd: w.workerCwd, home: w.home }),
        status: () => 'unknown',
        foreground: () => ['zsh'],
        shellBack: () => true,
        codexEndpoint: {
          managed: async () => ({ kind: 'up' as const, url: fakeUrl, started: true }),
          stop: (ep: { dir: string; session: string; seat: string; expectedUrl?: string }) => {
            stoppedEndpoints.push(ep);
            return { stopped: true };
          },
          preflight: () => null,
        },
        sleep: async () => { clock += 5000; },
        now: () => clock,
      } as unknown as Launch,
    };

    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const code = await runRestart(['worker'], io, sources);

    expect(code).not.toBe(0);
    expect(launchedCmd).toContain('--remote');
    expect(`${io.out}\n${io.err}`).toContain('the CLI exited to the shell');
    expect(stoppedEndpoints).toEqual([
      { dir: join(w.root, '.agents'), session: 'acme', seat: 'worker', expectedUrl: fakeUrl },
    ]);
  });

  test('when relaunched Codex CLI drops back to the shell after reusing an endpoint, restart reports "the CLI exited to the shell" without stopping the reused endpoint', async () => {
    const w = makeCodexWorld();
    const signals: string[] = [];
    const stoppedEndpoints: Array<{ dir: string; session: string; seat: string; expectedUrl?: string }> = [];
    const fakeUrl = 'unix:///tmp/fake-reused-ep.sock';
    let clock = NOW.getTime();
    let ended = false;
    let launchedCmd = '';

    const sources: RestartSources = {
      now: () => new Date(clock),
      home: w.home,
      alive: () => false,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: 'ws-worker', label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => (ended
        ? []
        : [{
            name: 'worker',
            agent: 'codex',
            pane: 'pane-worker',
            workspace: 'ws-worker',
            status: 'idle',
            cwd: w.workerCwd,
            session: '11111111-2222-4333-8444-555555555555',
          }]),
      screen: (_s, _p, cli) => readScreen(cli, ended ? SHELL_PROMPT : RECONNECT_FAILED_FRAME, { cwd: w.workerCwd, home: w.home }),
      screenText: () => (ended ? SHELL_PROMPT : RECONNECT_FAILED_FRAME),
      status: () => 'idle',
      foregroundCwd: () => w.workerCwd,
      foreground: () => (ended ? ['zsh'] : ['codex']),
      shellBack: () => ended,
      processes: () => ({ shell: 100, foreground: ended ? [100] : [200] }),
      standing: () => ({ kind: 'none' }),
      doctor: {
        home: w.home,
        now: () => new Date(clock),
        which: () => '/usr/bin/fake-codex',
        version: () => 'codex-cli 0.167.0',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => true,
        sessionState: () => 'running',
        agents: () => [],
      } as never,
      launch: {
        typeText: () => false,
        sendKey: () => false,
        pressEnter: () => false,
        agentPanes: () => (ended ? [] : ['pane-worker']),
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        stopIo: stopIoFor(join(w.root, '.agents'), {
          running: () => !ended,
          end: () => { ended = true; },
          signals,
        }, 'codex'),
        sleep: async () => { clock += 5000; },
        now: () => new Date(clock),
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agents: () => [],
        agentList: () => [],
        agentPanes: () => [],
        workspaceList: () => [{ id: 'ws-worker', label: 'worker' }],
        workspacePanes: () => ['pane-worker'],
        paneText: () => (launchedCmd ? `~/worktrees/worker @main\n❯ ${launchedCmd}\n\n${SHELL_PROMPT}` : SHELL_PROMPT),
        paneRun: (_s: string, _pane: string, cmd: string) => { launchedCmd = cmd; return true; },
        createWorkspace: () => ({ workspace: 'ws-new', pane: 'pane-new' }),
        closeWorkspace: () => true,
        renameAgent: () => ({ ok: true }),
        rename: () => ({ ok: true }),
        processInfo: () => ({ shell: 100, foreground: [100] }),
        paneCwd: () => w.workerCwd,
        foregroundCwd: () => w.workerCwd,
        registerInbox: () => ({ ok: true }),
        screen: () => readScreen('codex', SHELL_PROMPT, { cwd: w.workerCwd, home: w.home }),
        status: () => 'unknown',
        foreground: () => ['zsh'],
        shellBack: () => true,
        codexEndpoint: {
          managed: async () => ({ kind: 'up' as const, url: fakeUrl, started: false }),
          stop: (ep: { dir: string; session: string; seat: string; expectedUrl?: string }) => {
            stoppedEndpoints.push(ep);
            return { stopped: true };
          },
          preflight: () => null,
        },
        sleep: async () => { clock += 5000; },
        now: () => clock,
      } as unknown as Launch,
    };

    const io = makeIo(w.root, { kind: 'owner' }, { HOME: w.home });
    const code = await runRestart(['worker'], io, sources);

    expect(code).not.toBe(0);
    expect(`${io.out}\n${io.err}`).toContain('the CLI exited to the shell');
    expect(stoppedEndpoints).toEqual([]);
  });
});

describe('dead-connection draft safety: styling and quit footer', () => {
  const seat = { seat: 'worker', cli: 'codex', pane: 'pane-worker', workspace: 'ws-worker' };
  const agent = { pane: 'pane-worker', workspace: 'ws-worker', name: 'worker', agent: 'codex', status: 'idle', cwd: '/work' };
  const readsFor = (frame: string, savedDraft?: string) => ({
    agents: () => [agent],
    status: () => 'idle',
    screen: () => frame,
    foregroundCwd: () => '/work',
    allowDeadConnection: true as const,
    ...(savedDraft === undefined ? {} : {
      savedDraft: (f: string) => {
        const b = boxUnderDeadConnection('codex', f);
        return b.kind === 'unsent' && b.text === savedDraft;
      },
    }),
  });

  test('non-dim placeholder-text draft is treated as unsent and refused without savedDraft, while dim placeholder and plain real capture stay idle', () => {
    const nonDimDraftFrame = RECONNECT_FAILED_FRAME.replace(
      '› Ask Codex to do anything',
      '\x1b[0m› Ask Codex to do anything\x1b[0m',
    );
    expect(boxUnderDeadConnection('codex', nonDimDraftFrame)).toEqual({
      kind: 'unsent',
      text: 'Ask Codex to do anything',
    });

    expect(signalProblem('SIGTERM', seat, readsFor(nonDimDraftFrame))).not.toBeNull();
    expect(signalProblem('SIGKILL', seat, readsFor(nonDimDraftFrame))).not.toBeNull();

    // Genuinely dim placeholder is idle and admitted.
    const dimPlaceholderFrame = RECONNECT_FAILED_FRAME.replace(
      '› Ask Codex to do anything',
      '\x1b[0m› \x1b[2mAsk Codex to do anything\x1b[0m',
    );
    expect(boxUnderDeadConnection('codex', dimPlaceholderFrame)).toEqual({ kind: 'idle' });
    expect(signalProblem('SIGTERM', seat, readsFor(dimPlaceholderFrame))).toBeNull();

    // Real unstyled capture remains idle and admitted.
    expect(boxUnderDeadConnection('codex', RECONNECT_FAILED_FRAME)).toEqual({ kind: 'idle' });
    expect(signalProblem('SIGTERM', seat, readsFor(RECONNECT_FAILED_FRAME))).toBeNull();
  });

  test('missing or unrecognised quit footer with two-row draft is refused and never truncates the draft', () => {
    const missingFooterTwoRow =
      '■ Automatic reconnect timed out while connecting to the server.\n\n› first draft row\n  SECOND DRAFT ROW\n';
    expect(boxUnderDeadConnection('codex', missingFooterTwoRow)).toEqual({ kind: 'unknown' });
    expect(signalProblem('SIGTERM', seat, readsFor(missingFooterTwoRow, 'first draft row'))).not.toBeNull();

    const replacedFooterFrame = RECONNECT_FAILED_FRAME.replace(
      '› Ask Codex to do anything\n\n  ^c quit',
      '› first draft row\n  SECOND DRAFT ROW',
    );
    expect(boxUnderDeadConnection('codex', replacedFooterFrame)).toEqual({ kind: 'unknown' });
    expect(signalProblem('SIGTERM', seat, readsFor(replacedFooterFrame, 'first draft row'))).not.toBeNull();
  });
});
