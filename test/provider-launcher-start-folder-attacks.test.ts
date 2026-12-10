// Independent attacks on the start-folder invariant: a channel-fallback seat starts in its own
// existing <lobby>/<seat> folder, never $HOME and never the shared lobby root — including after
// restart and reload. Synthetic worlds under tmpdir only; no real CLI homes, no real lobbies.
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReload, type ReloadSources } from '../src/commands/reload.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { upPlan, type Step, type UpSeat } from '../src/launch/plan.ts';
import { verifyLaunchLobby, recheckLaunchLobby } from '../src/lobby/launch-gate.ts';
import type { LobbySeen } from '../src/lobby/gate.ts';
import { channelLobbyFolder } from '../src/mcp/launch-config.ts';
import { emptySession, updateState } from '../src/state.ts';
import { seatStart } from '../src/worktree/place.ts';
import { CLAUDE_IDLE, testIo } from './helpers.ts';

const SESSION = 'synthetic-session';
const LEGACY_DEEPSEEK = 'zsh ~/.config/team/floor/tools/as-account.sh zsh ~/.config/team/floor/tools/claude-deepseek.sh --dangerously-skip-permissions';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function syntheticWorld(opts?: { legacyTrust?: boolean; seatName?: string; lobbyMode?: number }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'start-folder-attack-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(home, '.config', 'team', 'entities', 'demo'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: opts?.lobbyMode ?? 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(home, '.config', 'team', 'entities', 'demo', 'accounts.yaml'),
    `format: 1\naccounts:\n  deepseek:\n    provider: deepseek\n    endpoint: https://api.deepseek.com/anthropic\n    keychain: deepseek-api-key\n    default_model: deepseek-flash\n    effort_default: high\n`,
    { mode: 0o600 },
  );
  const trust = opts?.legacyTrust
    ? 'trust:\n  - .\n  - ../worktrees\n'
    : `trust:\n  - ${root}\n  - ${lobby}\n  - ${base}/worktrees\n`;
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1
project: synthetic-project
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${lobby}
${trust}workspace:
  mode: worktree
  base: main
  path: ../worktrees/{task}
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --dangerously-skip-permissions
  - name: ${opts?.seatName ?? 'ds-legacy'}
    role: tester
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    cwd: .
    model_from: launcher
    launch: ${LEGACY_DEEPSEEK}
  - name: ds-legacy-2
    role: reviewer
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    cwd: .
    model_from: launcher
    launch: ${LEGACY_DEEPSEEK}
  - name: chan-off
    role: tester
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    channel: off
    launch: claude --dangerously-skip-permissions
`,
  );
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  return { home, root, lobby, team: loaded.team };
}

function makeUpSeat(seat: { name: string; cli: string; launch?: string }, cwd: string): UpSeat {
  return {
    name: seat.name,
    cli: seat.cli,
    launch: seat.launch ?? 'claude',
    cwd,
    lobby: true,
    label: seat.name,
    displayAgent: 'DeepSeek Flash 4.0',
    model: 'DeepSeek Flash',
    version: '4.0',
    rules: 'rules',
    repairLine: '',
    stopped: false,
  };
}

function createStepsOf(steps: readonly Step[]) {
  return steps.filter((step) => step.do?.do === 'create');
}

type CreateCall = { cwd: string; wasDirectory: boolean; mode?: number };

/** A recording host whose confirmLobby runs the real lobby recheck against a gate reading
 *  taken before the plan executed — the same wiring up/restart/reload use. */
function recordingHost(seen: LobbySeen | undefined, home: string, lobby: string) {
  const created: CreateCall[] = [];
  let paneN = 0;
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_session, cwd) => {
      let wasDirectory = false;
      let mode: number | undefined;
      try {
        const stat = statSync(cwd);
        wasDirectory = stat.isDirectory();
        mode = stat.mode & 0o777;
      } catch { /* missing */ }
      created.push({ cwd, wasDirectory, mode });
      paneN += 1;
      return { pane: `p${paneN}`, workspace: `w${paneN}` };
    },
    confirmLobby: () => (seen ? recheckLaunchLobby(home, seen, { lobby }) : null),
    paneRun: () => true,
    registerInbox: () => null,
    typeLine: () => false,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [],
    classify: () => 'idle',
    sleep: async () => {},
    now: () => 0,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: () => {},
    log: () => {},
  };
  return { host, created };
}

function gateSeen(home: string, lobby: string): LobbySeen {
  const gate = verifyLaunchLobby(home, { create: false, lobby });
  if (!gate.ok || !('path' in gate)) throw new Error('gate did not verify the synthetic lobby');
  return { path: gate.path, dev: gate.dev, ino: gate.ino, files: gate.files };
}

describe('placement attacks: names and trust forms', () => {
  test('a seat named ".." is refused by the team-file reader, so join(lobby, name) cannot escape', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'start-folder-name-')));
    dirs.push(base);
    const root = join(base, 'project');
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(
      join(root, '.agents', 'team.yaml'),
      `format: 1
project: synthetic-project
session: ${SESSION}
workspace:
  mode: worktree
  base: main
  path: ../worktrees/{task}
seats:
  - name: ..
    role: tester
    cli: claude-code
    vendor: anthropic
    model: M
    version: "1"
    cwd: .
    launch: claude
`,
    );
    const loaded = readTeamConfig(root, { home: join(base, 'home') });
    expect(loaded.ok).toBe(false);
  });

  test('channelLobbyFolder keeps a fallback seat inside the lobby for odd-but-legal names', () => {
    for (const name of ['a', 'a.b', 'a-b_c', '0']) {
      const folder = channelLobbyFolder('/lobby', { name, cli: 'claude-code' });
      expect(folder).toBe(`/lobby/${name}`);
      expect(folder.startsWith('/lobby/')).toBe(true);
    }
  });

  test('known limit: a legacy-trust fallback seat still lands in the shared derived lobby', () => {
    const w = syntheticWorld({ legacyTrust: true });
    const seat = w.team.seats.find((s) => s.name === 'ds-legacy')!;
    const start = seatStart(w.team, seat, w.root, w.home, undefined);
    expect('problem' in start).toBe(false);
    if ('problem' in start) return;
    // Documents current behavior: legacy trust never reaches channelStart, so the seat waits
    // in the shared derived .lobby folder. Not $HOME, but not its own folder either.
    expect(start.cwd).not.toBe(w.home);
    expect(start.cwd.endsWith('.lobby') || start.cwd === w.lobby).toBe(true);
  });

  test('known design: a channel-off seat waits in the shared lobby root', () => {
    const w = syntheticWorld();
    const seat = w.team.seats.find((s) => s.name === 'chan-off')!;
    const start = seatStart(w.team, seat, w.root, w.home, w.lobby);
    expect('problem' in start).toBe(false);
    if ('problem' in start) return;
    expect(start.cwd).toBe(w.lobby);
  });
});

describe('executePlan: the seat folder must be a real owned directory before createWorkspace', () => {
  function planForTwo(w: ReturnType<typeof syntheticWorld>) {
    const seatA = w.team.seats.find((s) => s.name === 'ds-legacy')!;
    const seatB = w.team.seats.find((s) => s.name === 'ds-legacy-2')!;
    const steps = upPlan({
      root: w.root,
      home: w.home,
      session: SESSION,
      sessionRunning: true,
      team: w.team,
      seats: [makeUpSeat(seatA, join(w.lobby, seatA.name)), makeUpSeat(seatB, join(w.lobby, seatB.name))],
      watchLabel: 'Watch',
      watchAlive: true,
      startWatch: false,
    });
    return { seatA, seatB, steps: createStepsOf(steps) };
  }

  test('happy path with the real confirmLobby wired: both fallback seats get their own 0700 folder', async () => {
    const w = syntheticWorld();
    const { seatA, seatB, steps } = planForTwo(w);
    const seen = gateSeen(w.home, w.lobby);
    const { host, created } = recordingHost(seen, w.home, w.lobby);
    await executePlan(steps, SESSION, host);
    expect(created).toEqual([
      { cwd: join(w.lobby, seatA.name), wasDirectory: true, mode: 0o700 },
      { cwd: join(w.lobby, seatB.name), wasDirectory: true, mode: 0o700 },
    ]);
    expect(created[0]!.cwd).not.toBe(created[1]!.cwd);
  });

  test('a symlink planted at <lobby>/<seat> after the gate is refused: no workspace is created', async () => {
    const w = syntheticWorld();
    const { seatA, seatB, steps } = planForTwo(w);
    const seen = gateSeen(w.home, w.lobby);
    // Attacker (same user, another seat) swaps the seat folder for a link at $HOME.
    symlinkSync(homedir(), join(w.lobby, seatA.name));
    const { host, created } = recordingHost(seen, w.home, w.lobby);
    await executePlan(steps, SESSION, host);
    expect(created.map((c) => c.cwd)).not.toContain(join(w.lobby, seatA.name));
    // The abort stops the whole create pass at the first lobby seat.
    expect(created).toHaveLength(0);
    void seatB;
  });

  test('a lobby replaced after the gate (new dev/ino) is refused: no workspace is created', async () => {
    const w = syntheticWorld();
    const { steps } = planForTwo(w);
    const seen = gateSeen(w.home, w.lobby);
    const aside = join(w.home, 'lobby-aside');
    renameSync(w.lobby, aside);
    mkdirSync(w.lobby, { mode: 0o700 });
    const { host, created } = recordingHost(seen, w.home, w.lobby);
    await executePlan(steps, SESSION, host);
    expect(created).toHaveLength(0);
  });

  test('INVARIANT: a regular file occupying <lobby>/<seat> must not reach createWorkspace as the cwd', async () => {
    const w = syntheticWorld();
    const { seatA, steps } = planForTwo(w);
    const seen = gateSeen(w.home, w.lobby);
    // A leftover file from the pre-fix days, when fallback seats shared the lobby root as cwd:
    // a seat writing a file named after another seat plants exactly this.
    writeFileSync(join(w.lobby, seatA.name), 'leftover output\n');
    const { host, created } = recordingHost(seen, w.home, w.lobby);
    await executePlan(steps, SESSION, host);
    // Safe behaviors: the seat is left out, or the path was replaced with a real 0700 directory.
    // The bug shape: createWorkspace is handed a non-directory cwd and the pane falls to $HOME.
    for (const call of created) {
      expect(call.wasDirectory).toBe(true);
    }
    expect(created.map((c) => c.cwd)).not.toContain(join(w.lobby, seatA.name));
  });

  test('documents current behavior: a pre-existing 0777 seat folder is kept, not refused or tightened', async () => {
    const w = syntheticWorld();
    const { seatA, steps } = planForTwo(w);
    const seen = gateSeen(w.home, w.lobby);
    const folderA = join(w.lobby, seatA.name);
    mkdirSync(folderA, { mode: 0o700 });
    chmodSync(folderA, 0o777);
    const { host, created } = recordingHost(seen, w.home, w.lobby);
    await executePlan(steps, SESSION, host);
    const callA = created.find((c) => c.cwd === folderA);
    // The lobby gate checks the lobby ROOT mode only; a loose seat subfolder passes through.
    expect(callA?.wasDirectory).toBe(true);
    expect(statSync(folderA).mode & 0o777).toBe(0o777);
  });
});

/** A launch fake that survives the close pass: the recorded pane-1/ws-1 holds the seat, its
 *  shell (1001) and CLI (1002) match the state record, and the screen reads idle. After the
 *  relaunch the seat answers on the new pane-2/ws-2. */
function fakeLaunch(w: ReturnType<typeof syntheticWorld>, counts: { created: string[]; closed: number }) {
  const now = new Date('2026-12-10T19:30:00Z');
  const seatFolder = join(w.lobby, 'ds-legacy');
  const onOld = { name: 'ds-legacy', agent: 'claude', pane: 'pane-1', workspace: 'ws-1', cwd: seatFolder, status: 'idle' };
  const onNew = { name: 'ds-legacy', agent: 'claude', pane: 'pane-2', workspace: 'ws-2', cwd: seatFolder, status: 'idle' };
  return {
    startServer: () => true,
    sessionUp: () => true,
    sessionState: () => null,
    createWorkspace: (_s: string, cwd: string) => {
      counts.created.push(cwd);
      return { pane: 'pane-2', workspace: 'ws-2' };
    },
    workspacePanes: (_s: string, workspace: string) => (workspace === 'ws-1' ? ['pane-1'] : ['pane-2']),
    processInfo: (_s: string, pane: string) =>
      (pane === 'pane-1' ? { shell: 1001, foreground: [1002] } : { shell: 2002, foreground: [] }),
    stopIo: (_s: string, _pane: string, _seat?: string) => ({
      // The pane holds only its own shell: the CLI is already gone, so the stop needs no signal.
      processes: () => ({ shell: 1001, foreground: [1001] }),
      startOf: () => 1,
      readProcess: () => null,
      namedHere: () => true,
      signal: () => true,
      panesOf: (workspace: string) => (workspace === 'ws-1' ? ['pane-1'] : ['pane-2']),
      shellText: () => `${seatFolder}\n❯`,
      shellCwd: () => seatFolder,
      sleep: async () => {},
      now: () => Date.now(),
    }),
    paneRun: () => true,
    typeText: () => false,
    sendKey: () => true,
    pressEnter: () => true,
    deleteSession: () => true,
    renameAgent: () => true,
    closeWorkspace: () => { counts.closed += 1; return true; },
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [],
    agents: () => [counts.created.length > 0 ? onNew : onOld],
    paneText: () => CLAUDE_IDLE,
    foreground: () => ['claude'],
    sleep: async () => {},
    now: () => now,
  };
}

function reloadSources(w: ReturnType<typeof syntheticWorld>, counts: { created: string[]; closed: number }): ReloadSources {
  const now = new Date('2026-12-10T19:30:00Z');
  return {
    home: w.home,
    now: () => now,
    standing: () => ({ kind: 'none' }),
    authCommand: () => ({ ok: true, status: 0, stdout: 'logged in', stderr: '' }),
    launch: fakeLaunch(w, counts) as ReloadSources['launch'],
  };
}

function seedReloadState(w: ReturnType<typeof syntheticWorld>) {
  const dir = join(w.root, '.agents');
  updateState(dir, (s) => {
    const sess = s.sessions[SESSION] ?? emptySession();
    sess.seats['ds-legacy'] = {
      stage: 'ready', pane: 'pane-1', workspace: 'ws-1',
      cli: 'claude-code',
      start_cwd: join(w.lobby, 'ds-legacy'),
      launched: { shell: 1001, cli: [1002] },
      model: 'Old Model', version: '1.0',
    };
    s.sessions[SESSION] = sess;
  });
}

describe('reload: a fallback seat keeps its own lobby folder', () => {
  test('happy path: reload creates the workspace in the existing <lobby>/<seat> folder', async () => {
    const w = syntheticWorld();
    seedReloadState(w);
    const counts = { created: [] as string[], closed: 0 };
    const io = testIo(w.root, { kind: 'owner' });
    const code = await runReload(['ds-legacy'], io, reloadSources(w, counts));
    expect(code, io.err + io.out).toBe(0);
    const expected = join(w.lobby, 'ds-legacy');
    expect(counts.created).toEqual([expected]);
    expect(statSync(expected).mode & 0o777).toBe(0o700);
    expect(counts.created[0]).not.toBe(w.lobby);
    expect(counts.created[0]).not.toBe(w.home);
  });

  test('a missing lobby is recreated and the seat still lands in <lobby>/<seat>, never $HOME', async () => {
    const w = syntheticWorld();
    seedReloadState(w);
    rmSync(w.lobby, { recursive: true, force: true });
    const counts = { created: [] as string[], closed: 0 };
    const io = testIo(w.root, { kind: 'owner' });
    const code = await runReload(['ds-legacy'], io, reloadSources(w, counts));
    expect(code, io.err + io.out).toBe(0);
    const expected = join(w.lobby, 'ds-legacy');
    expect(counts.created).toEqual([expected]);
    expect(statSync(w.lobby).mode & 0o777).toBe(0o700);
    expect(statSync(expected).mode & 0o777).toBe(0o700);
  });

  test('a symlink planted at <lobby>/<seat> makes reload refuse before closing anything', async () => {
    const w = syntheticWorld();
    seedReloadState(w);
    symlinkSync(homedir(), join(w.lobby, 'ds-legacy'));
    const counts = { created: [] as string[], closed: 0 };
    const io = testIo(w.root, { kind: 'owner' });
    const code = await runReload(['ds-legacy'], io, reloadSources(w, counts));
    expect(code, io.err + io.out).toBe(1);
    expect(counts.created).toHaveLength(0);
    expect(counts.closed).toBe(0);
    expect(io.err + io.out).toMatch(/lobby/i);
  });

  test('a regular file at <lobby>/<seat> must not reach createWorkspace as the cwd on reload', async () => {
    const w = syntheticWorld();
    seedReloadState(w);
    writeFileSync(join(w.lobby, 'ds-legacy'), 'leftover output\n');
    const counts = { created: [] as string[], closed: 0 };
    const io = testIo(w.root, { kind: 'owner' });
    const code = await runReload(['ds-legacy'], io, reloadSources(w, counts));
    const expected = join(w.lobby, 'ds-legacy');
    for (const cwd of counts.created) {
      let isDir = false;
      try { isDir = statSync(cwd).isDirectory(); } catch { /* missing */ }
      expect(isDir, `createWorkspace was handed a non-directory cwd ${cwd}`).toBe(true);
    }
    expect(counts.created).not.toContain(expected);
    void code;
  });
});

describe('restart: a fallback seat keeps its own lobby folder', () => {
  function restartSources(w: ReturnType<typeof syntheticWorld>, counts: { created: string[]; closed: number }): RestartSources {
    const now = new Date('2026-12-10T19:30:00Z');
    const launch = fakeLaunch(w, counts);
    return {
      home: w.home,
      now: () => now,
      standing: () => ({ kind: 'none' }),
      sessionRunning: () => true,
      sessionState: () => 'running',
      alive: () => true,
      status: () => 'idle',
      screen: () => ({ kind: 'idle' as const }),
      screenText: () => CLAUDE_IDLE,
      foreground: () => ['claude'],
      agents: () => [{ name: 'ds-legacy', agent: 'claude', pane: 'pane-1', workspace: 'ws-1', cwd: join(w.lobby, 'ds-legacy'), status: 'idle' }],
      workspaces: () => [{ id: 'ws-1', label: 'ds-legacy' }],
      doctor: {
        onPath: () => true,
        home: w.home,
        version: () => '2.0.0',
        loggedIn: () => true,
        herdrVersion: () => '0.5.0',
        sessionRunning: () => true,
        now: () => now,
      },
      launch: launch as RestartSources['launch'],
      upLaunch: launch as RestartSources['upLaunch'],
    };
  }

  test('happy path: a live restart creates the workspace in the existing <lobby>/<seat> folder', async () => {
    const w = syntheticWorld();
    const dir = join(w.root, '.agents');
    updateState(dir, (s) => {
      const sess = s.sessions[SESSION] ?? emptySession();
      sess.seats['ds-legacy'] = {
        stage: 'ready', pane: 'pane-1', workspace: 'ws-1',
        cli: 'claude-code',
        start_cwd: join(w.lobby, 'ds-legacy'),
        model: 'DeepSeek Flash', version: '4.0',
      };
      s.sessions[SESSION] = sess;
    });
    const counts = { created: [] as string[], closed: 0 };
    const io = testIo(w.root, { kind: 'owner' });
    const code = await runRestart(['ds-legacy'], io, restartSources(w, counts));
    expect(code, io.err + io.out).toBe(0);
    const expected = join(w.lobby, 'ds-legacy');
    expect(counts.created).toEqual([expected]);
    expect(statSync(expected).mode & 0o777).toBe(0o700);
    expect(counts.created[0]).not.toBe(w.lobby);
    expect(counts.created[0]).not.toBe(w.home);
  });

  test('a symlink planted at <lobby>/<seat> makes restart refuse before stopping anything', async () => {
    const w = syntheticWorld();
    const dir = join(w.root, '.agents');
    updateState(dir, (s) => {
      const sess = s.sessions[SESSION] ?? emptySession();
      sess.seats['ds-legacy'] = {
        stage: 'ready', pane: 'pane-1', workspace: 'ws-1',
        cli: 'claude-code',
        start_cwd: join(w.lobby, 'ds-legacy'),
        model: 'DeepSeek Flash', version: '4.0',
      };
      s.sessions[SESSION] = sess;
    });
    symlinkSync(homedir(), join(w.lobby, 'ds-legacy'));
    const counts = { created: [] as string[], closed: 0 };
    const io = testIo(w.root, { kind: 'owner' });
    const code = await runRestart(['ds-legacy'], io, restartSources(w, counts));
    expect(code, io.err + io.out).toBe(1);
    expect(counts.created).toHaveLength(0);
    expect(counts.closed).toBe(0);
    expect(io.err + io.out).toMatch(/lobby/i);
  });
});
