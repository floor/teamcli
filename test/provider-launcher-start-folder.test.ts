// Every lobby seat — whether channel-on or channel-fallback — gets its own existing
// `<lobby>/<seat>` folder created before workspace creation, never the shared lobby root
// and never a nonexistent folder that would make the terminal host fall back to $HOME.
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReload, type ReloadSources } from '../src/commands/reload.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { upPlan, type Step, type UpSeat } from '../src/launch/plan.ts';
import { channelLaunchFallback, channelLobbyFolder } from '../src/mcp/launch-config.ts';
import type { SecretStore } from '../src/secrets/store.ts';
import { emptySession, updateState } from '../src/state.ts';
import { seatStart } from '../src/worktree/place.ts';
import { CLAUDE_IDLE, testIo } from './helpers.ts';

const FLAG = '--dangerously-load-development-channels';
const SESSION = 'synthetic-session';
const LEGACY_DEEPSEEK = 'zsh ~/.config/team/floor/tools/as-account.sh zsh ~/.config/team/floor/tools/claude-deepseek.sh --dangerously-skip-permissions';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function syntheticWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'provider-start-folder-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(home, '.config', 'team', 'entities', 'demo'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  writeFileSync(
    join(home, '.config', 'team', 'entities', 'demo', 'accounts.yaml'),
    `format: 1\naccounts:\n  deepseek:\n    provider: deepseek\n    endpoint: https://api.deepseek.com/anthropic\n    keychain: deepseek-api-key\n    default_model: deepseek-flash\n    effort_default: high\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1
project: synthetic-project
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
  - ${base}/worktrees
workspace:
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
  - name: ds-legacy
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
  - name: ds-shipped
    role: tester
    cli: claude-code
    vendor: deepseek
    launcher: claude-code
    launch: claude
    model: DeepSeek Flash
    version: "4.0"
    cwd: .
`,
  );
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  return { home, root, lobby, team: loaded.team };
}

const fakeStore: SecretStore = {
  read: async () => ({ ok: true, value: 'synthetic-key' }),
  lookupCommand: (name) => ({ ok: true, command: `printf synthetic-${typeof name === 'string' ? name : name.keychain}` }),
};

function createStepOf(steps: readonly Step[], name: string) {
  for (const step of steps) {
    if (step.do?.do === 'create' && step.do.seat === name) return step.do;
  }
  throw new Error(`no create step for ${name}`);
}

function launchStepOf(steps: readonly Step[], name: string) {
  for (const step of steps) {
    if (step.do?.do === 'launch' && step.do.seat === name) return step.do;
  }
  throw new Error(`no launch step for ${name}`);
}

test('channel-fallback seats each get their own <lobby>/<seat> folder created before workspace creation', async () => {
  const w = syntheticWorld();
  const seatA = w.team.seats.find((s) => s.name === 'ds-legacy')!;
  const seatB = w.team.seats.find((s) => s.name === 'ds-legacy-2')!;
  expect(channelLaunchFallback(w.team, seatA, w.root, w.home)).toContain('shipped Claude Code provider launcher');
  expect(channelLaunchFallback(w.team, seatB, w.root, w.home)).toContain('shipped Claude Code provider launcher');

  const startA = seatStart(w.team, seatA, w.root, w.home, w.lobby);
  const startB = seatStart(w.team, seatB, w.root, w.home, w.lobby);
  expect('problem' in startA).toBe(false);
  expect('problem' in startB).toBe(false);
  if ('problem' in startA || 'problem' in startB) return;
  const folderA = join(w.lobby, seatA.name);
  const folderB = join(w.lobby, seatB.name);
  expect(startA.cwd).toBe(folderA);
  expect(startB.cwd).toBe(folderB);
  expect(startA.cwd).not.toBe(w.lobby);
  expect(startA.cwd).not.toBe(startB.cwd);
  expect(startA.lobby).toBe(true);
  expect(startB.lobby).toBe(true);

  expect(channelLobbyFolder(w.lobby, seatA)).toBe(folderA);
  expect(channelLobbyFolder(w.lobby, seatB)).toBe(folderB);

  const makeUpSeat = (seat: typeof seatA, cwd: string): UpSeat => ({
    name: seat.name,
    cli: seat.cli,
    launch: seat.launch,
    cwd,
    lobby: true,
    label: seat.name,
    displayAgent: 'DeepSeek Flash 4.0',
    model: seat.model,
    version: seat.version,
    rules: 'rules',
    repairLine: '',
    stopped: false,
  });
  const steps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: w.team,
    // Even if a caller passes the lobby root, upPlan places fallback seats in <lobby>/<seat>.
    seats: [makeUpSeat(seatA, folderA), makeUpSeat(seatB, w.lobby)],
    watchLabel: 'Watch',
    watchAlive: true,
    startWatch: false,
  });
  expect(createStepOf(steps, seatA.name).cwd).toBe(folderA);
  expect(createStepOf(steps, seatB.name).cwd).toBe(folderB);
  expect(launchStepOf(steps, seatA.name).channel).toBeUndefined();
  expect(launchStepOf(steps, seatB.name).channel).toBeUndefined();

  // Execute the plan: createWorkspace must see existing <lobby>/<seat> folders (0700).
  const observed: Array<{ cwd: string; existed: boolean }> = [];
  let paneN = 0;
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_session, cwd) => {
      observed.push({ cwd, existed: existsSync(cwd) });
      paneN += 1;
      return { pane: `p${paneN}`, workspace: `w${paneN}` };
    },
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
  const createSteps = steps.filter((step) => step.do?.do === 'create');
  await executePlan(createSteps, SESSION, host);
  expect(observed).toEqual([
    { cwd: folderA, existed: true },
    { cwd: folderB, existed: true },
  ]);
  expect(statSync(folderA).mode & 0o777).toBe(0o700);
  expect(statSync(folderB).mode & 0o777).toBe(0o700);
});

test('shipped claude-code provider launcher for deepseek keeps its own lobby subfolder and channel flag', () => {
  const w = syntheticWorld();
  const seat = w.team.seats.find((s) => s.name === 'ds-shipped')!;
  expect(channelLaunchFallback(w.team, seat, w.root, w.home)).toBeUndefined();

  const start = seatStart(w.team, seat, w.root, w.home, w.lobby);
  expect('problem' in start).toBe(false);
  if ('problem' in start) return;
  const expectedSubfolder = join(w.lobby, seat.name);
  expect(start.cwd).toBe(expectedSubfolder);
  expect(start.lobby).toBe(true);

  const canonicalCwd = channelLobbyFolder(w.lobby, seat);
  expect(canonicalCwd).toBe(expectedSubfolder);

  const upSeat: UpSeat = {
    name: seat.name,
    cli: seat.cli,
    launch: seat.launch,
    launcher: seat.launcher,
    vendor: seat.vendor,
    role: seat.role,
    cwd: canonicalCwd,
    lobby: true,
    label: seat.name,
    displayAgent: 'DeepSeek Flash 4.0',
    model: seat.model,
    version: seat.version,
    rules: 'rules',
    repairLine: '',
    stopped: false,
  };
  const steps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: w.team,
    seats: [upSeat],
    watchLabel: 'Watch',
    watchAlive: true,
    secretStore: fakeStore,
  });
  expect(createStepOf(steps, seat.name).cwd).toBe(expectedSubfolder);
  const launch = launchStepOf(steps, seat.name);
  expect(launch.channel).toBeDefined();
  expect(launch.command).toContain(FLAG);
  expect(launch.command).toContain('ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic');
});

test('restart verifies the lobby and refuses an unsafe lobby before stopping or creating a workspace', async () => {
  const w = syntheticWorld();
  const dir = join(w.root, '.agents');
  // World-writable lobby: restart must verify the lobby and refuse before touching anything.
  chmodSync(w.lobby, 0o777);

  const now = new Date('2026-12-10T19:30:00Z');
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

  let created = 0;
  let closed = 0;
  const io = testIo(w.root, { kind: 'owner' });
  const sources: RestartSources = {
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
    upLaunch: {
      startServer: () => true,
      sessionUp: () => true,
      sessionState: () => null,
      createWorkspace: () => { created += 1; return { pane: 'pane-2', workspace: 'ws-2' }; },
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace: () => { closed += 1; return true; },
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      agents: () => [],
      paneText: () => CLAUDE_IDLE,
      foreground: () => ['claude'],
      sleep: async () => {},
      now: () => now,
    },
  };
  const code = await runRestart(['ds-legacy', '--dry-run'], io, sources);
  expect(code, io.err + io.out).toBe(1);
  expect(created).toBe(0);
  expect(closed).toBe(0);
  expect(io.err + io.out).toMatch(/lobby/i);
});

test('reload places a fallback seat in its own verified <lobby>/<seat> folder and refuses an unsafe lobby', async () => {
  const w = syntheticWorld();
  const dir = join(w.root, '.agents');
  chmodSync(w.lobby, 0o777);

  const now = new Date('2026-12-10T19:30:00Z');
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

  let created = 0;
  let closed = 0;
  const io = testIo(w.root, { kind: 'owner' });
  const sources: ReloadSources = {
    home: w.home,
    now: () => now,
    standing: () => ({ kind: 'none' }),
    authCommand: () => ({ ok: true, status: 0, stdout: 'logged in', stderr: '' }),
    launch: {
      startServer: () => true,
      sessionUp: () => true,
      sessionState: () => null,
      createWorkspace: () => { created += 1; return { pane: 'pane-2', workspace: 'ws-2' }; },
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace: () => { closed += 1; return true; },
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      agents: () => [{ name: 'ds-legacy', agent: 'claude', pane: 'pane-1', workspace: 'ws-1', cwd: join(w.lobby, 'ds-legacy'), status: 'idle' }],
      paneText: () => CLAUDE_IDLE,
      foreground: () => ['claude'],
      sleep: async () => {},
      now: () => now,
    },
  };
  const code = await runReload(['ds-legacy'], io, sources);
  expect(code, io.err + io.out).toBe(1);
  expect(created).toBe(0);
  expect(closed).toBe(0);
  expect(io.err + io.out).toMatch(/lobby/i);
});

test('executePlan refuses when <lobby>/<seat> is swapped to a file during confirmLobby', async () => {
  const w = syntheticWorld();
  const seat = w.team.seats.find((s) => s.name === 'ds-legacy')!;
  const seatDir = join(w.lobby, seat.name);
  mkdirSync(seatDir, { mode: 0o700 });

  const steps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: w.team,
    seats: [{
      name: seat.name,
      cli: seat.cli,
      launch: seat.launch,
      cwd: seatDir,
      lobby: true,
      label: seat.name,
      displayAgent: 'DeepSeek Flash 4.0',
      model: seat.model,
      version: seat.version,
      rules: 'rules',
      repairLine: '',
      stopped: false,
    }],
    watchLabel: 'Watch',
    watchAlive: true,
    startWatch: false,
  });

  let created = 0;
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    confirmLobby: () => {
      // Simulate TOCTOU swap: replace the seat directory with a regular file during confirmLobby.
      rmSync(seatDir, { recursive: true, force: true });
      writeFileSync(seatDir, 'not a dir\n');
      return null;
    },
    createWorkspace: () => {
      created += 1;
      return { pane: 'p1', workspace: 'w1' };
    },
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
  const createSteps = steps.filter((step) => step.do?.do === 'create');
  const report = await executePlan(createSteps, SESSION, host);
  expect(created).toBe(0);
  expect(report.dropped).toContain(seat.name);
});

test('reload refuses before destructive steps when <lobby>/<seat> is swapped to a file after initial check', async () => {
  const w = syntheticWorld();
  const dir = join(w.root, '.agents');
  // Use an anthropic claude-code seat so relaunchLoginProblem runs authCommand between
  // the initial lobby check and the first destructive step (deliverBrief / installCliHooks).
  writeFileSync(
    join(dir, 'team.yaml'),
    `format: 1
project: synthetic-project
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${w.lobby}
trust:
  - ${w.root}
  - ${w.lobby}
workspace:
  mode: shared
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --dangerously-skip-permissions
  - name: worker-1
    role: reviewer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --dangerously-skip-permissions
`,
  );
  const seatDir = join(w.lobby, 'worker-1');
  mkdirSync(seatDir, { mode: 0o700 });

  const now = new Date('2026-12-10T19:30:00Z');
  updateState(dir, (s) => {
    const sess = s.sessions[SESSION] ?? emptySession();
    sess.seats['worker-1'] = {
      stage: 'ready', pane: 'pane-1', workspace: 'ws-1',
      cli: 'claude-code',
      start_cwd: seatDir,
      launched: { shell: 1001, cli: [1002] },
      model: 'Old Model', version: '1.0',
    };
    s.sessions[SESSION] = sess;
  });

  let created = 0;
  let closed = 0;
  let swapped = false;
  const io = testIo(w.root, { kind: 'owner' });
  const sources: ReloadSources = {
    home: w.home,
    now: () => now,
    standing: () => ({ kind: 'none' }),
    authCommand: () => {
      // Runs right after the top-of-function lobby check and before deliverBrief / installCliHooks.
      rmSync(seatDir, { recursive: true, force: true });
      writeFileSync(seatDir, 'swapped to file\n');
      swapped = true;
      return { ok: true, status: 0, stdout: 'logged in', stderr: '' };
    },
    launch: {
      startServer: () => true,
      sessionUp: () => true,
      sessionState: () => null,
      createWorkspace: () => { created += 1; return { pane: 'pane-2', workspace: 'ws-2' }; },
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace: () => { closed += 1; return true; },
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      agents: () => [{ name: 'worker-1', agent: 'claude', pane: 'pane-1', workspace: 'ws-1', cwd: seatDir, status: 'idle' }],
      paneText: () => CLAUDE_IDLE,
      foreground: () => ['claude'],
      sleep: async () => {},
      now: () => now,
    },
  };
  const code = await runReload(['worker-1'], io, sources);
  expect(swapped).toBe(true);
  expect(code, io.err + io.out).toBe(1);
  expect(created).toBe(0);
  expect(closed).toBe(0);
  expect(io.err + io.out).toContain('not a real directory');
});

test('restart refuses before run lock and stop when <lobby>/<seat> is swapped to a file after initial check', async () => {
  const w = syntheticWorld();
  const dir = join(w.root, '.agents');
  const seatDir = join(w.lobby, 'ds-legacy');
  mkdirSync(seatDir, { mode: 0o700 });

  const now = new Date('2026-12-10T19:30:00Z');
  updateState(dir, (s) => {
    const sess = s.sessions[SESSION] ?? emptySession();
    sess.seats['ds-legacy'] = {
      stage: 'ready', pane: 'pane-1', workspace: 'ws-1',
      cli: 'claude-code',
      start_cwd: seatDir,
      model: 'DeepSeek Flash', version: '4.0',
    };
    s.sessions[SESSION] = sess;
  });

  let created = 0;
  let closed = 0;
  const io = testIo(w.root, { kind: 'owner' });
  const sources: RestartSources = {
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
    agents: () => [{ name: 'ds-legacy', agent: 'claude', pane: 'pane-1', workspace: 'ws-1', cwd: seatDir, status: 'idle' }],
    workspaces: () => [{ id: 'ws-1', label: 'ds-legacy' }],
    doctor: {
      onPath: () => true,
      home: w.home,
      version: () => '2.0.0',
      loggedIn: () => true,
      herdrVersion: () => {
        // Runs after initial lobby check and before acquireRunLockWithin / stop.
        rmSync(seatDir, { recursive: true, force: true });
        writeFileSync(seatDir, 'swapped to file\n');
        return '0.5.0';
      },
      sessionRunning: () => true,
      now: () => now,
    },
    upLaunch: {
      startServer: () => true,
      sessionUp: () => true,
      sessionState: () => null,
      createWorkspace: () => { created += 1; return { pane: 'pane-2', workspace: 'ws-2' }; },
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace: () => { closed += 1; return true; },
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      agents: () => [],
      paneText: () => CLAUDE_IDLE,
      foreground: () => ['claude'],
      sleep: async () => {},
      now: () => now,
    },
  };
  const code = await runRestart(['ds-legacy'], io, sources);
  expect(code, io.err + io.out).toBe(1);
  expect(created).toBe(0);
  expect(closed).toBe(0);
  expect(io.err + io.out).toContain('not a real directory');
});
