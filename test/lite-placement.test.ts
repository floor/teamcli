import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runDrops } from '../src/commands/drops.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { channelLaunchFallback, channelPairPresent, prepareChannelConfig } from '../src/mcp/launch-config.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { seatCwdRefusal } from '../src/worktree/place.ts';
import { testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const dirs: string[] = [];
afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

describe('Item 1: lite seat cwd trust for same-repo worktrees under user home', () => {
  test('lite ON admits same-repo worktree under home, refuses lobby/project-root/other-repo/outside-home; lite OFF refuses', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-place-')));
    dirs.push(base);
    const home = join(base, 'home');
    const outsideBase = join(base, 'outside');
    const repo = join(home, 'teamtest');
    const wtUnderHome = join(home, 'teamtest-seats', 's-grok');
    const wtOutsideHome = join(outsideBase, 's-grok-out');
    const otherRepo = join(home, 'other-repo');
    const lobby = join(home, '.config', 'team', 'lobby');
    const wtInLobby = join(lobby, 's-grok-lobby');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, 'teamtest-seats'), { recursive: true });
    mkdirSync(outsideBase, { recursive: true });

    initRepo(repo);
    initRepo(otherRepo);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'wt-home', wtUnderHome], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'wt-out', wtOutsideHome], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'wt-lobby', wtInLobby], { stdio: 'ignore' });

    const liteEnv = { TEAMCLI_LITE: '1' };
    const offEnv = { TEAMCLI_LITE: '0' };

    // Lite OFF: refused
    expect(seatCwdRefusal({ name: 's-grok', cwd: wtUnderHome, cwdOutside: true }, undefined, repo, { home, env: offEnv }))
      .toContain('outside the project and matches no trust path');

    // Lite ON: same-repo worktree under same user home -> admitted
    expect(seatCwdRefusal({ name: 's-grok', cwd: wtUnderHome, cwdOutside: true }, undefined, repo, { home, env: liteEnv }))
      .toBeNull();

    // Lite ON: never-inside-lobby rule preserved
    expect(seatCwdRefusal({ name: 's-grok', cwd: wtInLobby, cwdOutside: true }, undefined, repo, { home, env: liteEnv, lobby }))
      .toContain('outside the project and matches no trust path');

    // Lite ON: protected-checkout guard (cwd = project root itself) preserved
    expect(seatCwdRefusal({ name: 's-grok', cwd: repo, cwdOutside: true }, undefined, repo, { home, env: liteEnv }))
      .toContain('outside the project and matches no trust path');

    // Lite ON: different repo under home -> refused
    expect(seatCwdRefusal({ name: 's-grok', cwd: otherRepo, cwdOutside: true }, undefined, repo, { home, env: liteEnv }))
      .toContain('outside the project and matches no trust path');

    // Lite ON: worktree outside user home -> refused
    expect(seatCwdRefusal({ name: 's-grok', cwd: wtOutsideHome, cwdOutside: true }, undefined, repo, { home, env: liteEnv }))
      .toContain('outside the project and matches no trust path');
  });
});

describe('Item 2: lite creates and proves Claude channel pair before launch', () => {
  test('lite ON skips without-channel fallback and prepareChannelConfig creates & proves the project pair', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-chan-')));
    dirs.push(base);
    const home = join(base, 'home');
    const lobby = join(home, '.config', 'team', 'lobby');
    const root = join(base, 'teamtest');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    initRepo(root);
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: teamtest
session: teamtest
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
`);
    const tid = teamIdOf(root);
    upsertTeam(home, tid, {
      root,
      project: 'teamtest',
      session: 'teamtest',
      lobby,
      lobbies: { teamtest: lobby },
      lifecycle: 'running',
      roster: [{ seat: 'lead', role: 'coordinator', leads: true, agent: 'agt_000000000001' }],
    });
    const epoch = 'run_0123456789ab';
    updateState(join(root, '.agents'), (s) => {
      const sess = (s.sessions.teamtest ??= emptySession());
      sess.briefs = {
        lead: {
          id: '01950000-0000-7000-8000-000000000001',
          at: '2026-12-12T09:00:00Z',
          incarnation: 'inc_0123456789ab',
          epoch,
          sha256: 'a'.repeat(64),
          superseded: [],
        },
      };
    });

    const team = { trust: [lobby, root], orchestrator: 'lead', operator: 'lead' };
    const seat = { name: 'lead', cli: 'claude-code', cwd: '.', launch: 'claude' };

    const prevLite = process.env.TEAMCLI_LITE;
    try {
      // Lite OFF: falls back to without-channel
      process.env.TEAMCLI_LITE = '0';
      expect(channelLaunchFallback(team, seat, root, home)).toContain('Launching without the channel');

      // Lite ON: no fallback, and prepareChannelConfig creates & proves the project channel pair
      process.env.TEAMCLI_LITE = '1';
      expect(channelLaunchFallback(team, seat, root, home)).toBeUndefined();
      expect(channelPairPresent(root, 'lead')).toBe(false);

      const prepared = prepareChannelConfig({
        root,
        home,
        cwd: root,
        session: 'teamtest',
        seat: 'lead',
        epoch,
      });
      expect(prepared.ok, JSON.stringify(prepared)).toBe(true);
      expect(existsSync(join(root, '.mcp.json'))).toBe(true);
      expect(existsSync(join(root, '.claude', 'settings.local.json'))).toBe(true);
      expect(channelPairPresent(root, 'lead')).toBe(true);
    } finally {
      if (prevLite === undefined) delete process.env.TEAMCLI_LITE;
      else process.env.TEAMCLI_LITE = prevLite;
    }
  });
});

describe('Item 3: lite admits team drops --read --seat <other seat>', () => {
  test('lite OFF refuses unplaced caller, lite ON admits read', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-drops-')));
    dirs.push(base);
    const home = join(base, 'home');
    const lobby = join(home, '.config', 'team', 'lobby');
    const root = join(base, 'teamtest');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    initRepo(root);
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: teamtest
session: teamtest
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
`);
    const caller: Caller = { kind: 'unplaced', reason: 'test' };

    const offIo = makeIo(root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runDrops(['--read', '--seat', 'worker'], offIo, { home });
    expect(offCode).toBe(1);
    expect(offIo.err).toContain('--read serves the seat itself, the owner, or a lead');

    const onIo = makeIo(root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runDrops(['--read', '--seat', 'worker'], onIo, { home });
    expect(onCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.err).not.toContain('--read serves the seat itself');
  });
});

describe('Item 4: lite restart recovers launched seat whose pane could not be classified', () => {
  const CODEX_IDLE_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/idle-hint.txt'), 'utf8');
  const CODEX_UNSENT_FRAME = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/unsent.txt'), 'utf8');
  const UNCLASSIFIED_FRAME = '■ Codex model switch error: retrying\n› \n';
  const SHELL_PROMPT = '~/worktrees/worker @main\n❯\n';
  const NOW = new Date('2026-12-12T09:05:00Z');

  function makeLaunchedWorld(opts?: { competingSeatPane?: boolean }) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-launched-')));
    dirs.push(base);
    const root = join(base, 'acme');
    const workerCwd = join(base, 'worktrees', 'worker');
    const home = join(base, 'home');
    const lobby = join(home, '.config', 'team', 'lobby');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(workerCwd, { recursive: true });
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    initRepo(root);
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
      sess.seats.lead = { stage: 'ready', pane: opts?.competingSeatPane ? 'pane-worker' : 'pane-lead', workspace: 'ws-lead' };
      // stage: 'launched' with launched: undefined (never reached ready)
      sess.seats.worker = {
        stage: 'launched',
        pane: 'pane-worker',
        workspace: 'ws-worker',
        start_cwd: workerCwd,
        pane_shell: 100,
        pane_shell_start: 1000,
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
      reach: { team: tid, seat: 'worker', session: 'acme', pane: 'pane-worker', address: null },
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

  function makeRestartSources(
    w: ReturnType<typeof makeLaunchedWorld>,
    opts: {
      frame: string;
      status: 'idle' | 'working' | 'unknown';
      shellPid?: number;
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
    const shell = opts.shellPid ?? 100;
    return {
      home: w.home,
      now: () => NOW,
      alive: () => false,
      sessionRunning: () => true,
      sessionState: () => 'running',
      workspaces: () => [{ id: activeWorkspace, label: 'worker' }, { id: 'ws-lead', label: 'lead' }],
      agents: () => (ended && !relaunched
        ? []
        : [{ name: 'worker', agent: 'codex', pane: activePane, workspace: activeWorkspace, status: relaunched ? 'idle' : opts.status, cwd: w.workerCwd }]),
      screen: (_s, _p, cli) => readScreen(cli, relaunched ? CODEX_IDLE_FRAME : opts.frame, { cwd: w.workerCwd, home: w.home }),
      screenText: () => (relaunched ? CODEX_IDLE_FRAME : opts.frame),
      status: () => (relaunched ? 'idle' : opts.status),
      foreground: () => (ended && !relaunched ? ['zsh'] : ['codex']),
      shellBack: () => ended && !relaunched,
      processes: () => ({ shell, foreground: ended && !relaunched ? [shell] : [200] }),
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
          processes: () => ({ shell, foreground: ended && !relaunched ? [shell] : [200] }),
        }, 'codex'),
        sleep: async () => {},
        now: () => NOW,
      } as DownLaunch,
      upLaunch: {
        sessionRunning: () => true,
        agents: () => (relaunched
          ? [{ name: 'worker', agent: 'codex', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.workerCwd }]
          : []),
        agentList: () => (relaunched
          ? [{ name: 'worker', agent: 'codex', pane: activePane, workspace: activeWorkspace, status: 'idle', cwd: w.workerCwd }]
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
        processInfo: () => ({ shell, foreground: ended && !relaunched ? [shell] : [200] }),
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

  test('lite ON stops launched unclassified seat via SIGTERM (no keys) and relaunches; lite OFF, working, unsent, and competing pane refuse', async () => {
    const w = makeLaunchedWorld();
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' };
    const signals: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let launchedCmd = '';

    // 1. Lite OFF: refuses with "could not be proven safe"
    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runRestart(
      ['worker', '--dry-run'],
      offIo,
      makeRestartSources(w, { frame: UNCLASSIFIED_FRAME, status: 'unknown', signals, typed, keys, onLaunch: (c) => { launchedCmd = c; } }),
    );
    expect(offCode).toBe(1);
    expect(offIo.err).toContain('could not be proven safe');

    // 2. Lite ON + working: still refuses
    const workIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const workCode = await runRestart(
      ['worker', '--dry-run'],
      workIo,
      makeRestartSources(w, { frame: UNCLASSIFIED_FRAME, status: 'working', signals, typed, keys, onLaunch: () => {} }),
    );
    expect(workCode).toBe(1);
    expect(workIo.err).toContain('working');

    // 3. Lite ON + unsent text: still refuses
    const unsentIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const unsentCode = await runRestart(
      ['worker', '--dry-run'],
      unsentIo,
      makeRestartSources(w, { frame: CODEX_UNSENT_FRAME, status: 'idle', signals, typed, keys, onLaunch: () => {} }),
    );
    expect(unsentCode).toBe(1);
    expect(unsentIo.err).toContain('unsent text');

    // 4. Lite ON + competing seat owns the pane: still refuses
    const wComp = makeLaunchedWorld({ competingSeatPane: true });
    const compIo = makeIo(wComp.root, caller, { TEAMCLI_LITE: '1' });
    const compCode = await runRestart(
      ['worker', '--dry-run'],
      compIo,
      makeRestartSources(wComp, { frame: UNCLASSIFIED_FRAME, status: 'unknown', signals, typed, keys, onLaunch: () => {} }),
    );
    expect(compCode).toBe(1);
    expect(compIo.err).toContain('could not be proven safe');

    // 5. Lite ON + real-path restart on recorded launched pane: SIGTERM, 0 keys, relaunches cleanly
    const realIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const realCode = await runRestart(
      ['worker'],
      realIo,
      makeRestartSources(w, { frame: UNCLASSIFIED_FRAME, status: 'unknown', signals, typed, keys, onLaunch: (c) => { launchedCmd = c; } }),
    );
    expect(realCode, `${realIo.out}\n${realIo.err}`).toBe(0);
    expect(signals).toEqual(['200:SIGTERM']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
    expect(launchedCmd).toContain('codex');
  });
});
