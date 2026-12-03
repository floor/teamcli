// The dev-mode gates matrix. TEAMCLI_DEV_MODE=1 turns a command's caller gate into a warning
// (a log line beside it, on every command the list names) and the run continues past it; unset,
// every gate refuses as always. The owner gates are not caller gates: `grant`, `delegate`,
// `revoke`, `approve`, `policy`, `check --repair`, `remove`/`down --abandon`, `broker`, `tempo`
// and the daemon's three verbs stay the owner's, except that the owner's dev-mode widening
// admits one placed orchestrator while dev mode is on. The table scene at the
// end pins every lift the widening makes — plus the installer designation the task host admits —
// and every guard it never lifts: the client pane guard, the load guard, the swap gate and the
// public actions. Every file, caller and pane below is synthetic.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { runApprove, type ApproveSources } from '../src/approve/command.ts';
import { clientPaneGuard } from '../src/client/pane-guard.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runDelegate } from '../src/commands/delegate.ts';
import { runDown, type DownLaunch, type DownSources } from '../src/commands/down.ts';
import { runGrant } from '../src/commands/grant.ts';
import { runInit } from '../src/commands/init.ts';
import { pr } from '../src/commands/pr.ts';
import { runRegister, type RegisterSources } from '../src/commands/register.ts';
import { runRemove, type RemoveSources } from '../src/commands/remove.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import { runRevoke } from '../src/commands/revoke.ts';
import { runSwap } from '../src/commands/swap.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
import { runReload, type ReloadSources } from '../src/commands/reload.ts';
import { devModeCallerGate, devModeOwnerLift, devModeOwnerLiftAtCwd, resolveDevMode, DEV_MODE_COMMANDS } from '../src/dev_mode.ts';
import { ownerSeatStep } from '../src/client/owner-action-step.ts';
import { actionRequestsFolder } from '../src/client/team-create.ts';
import { runForget } from '../src/commands/forget.ts';
import { getTeam, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { loadTeamFile } from '../src/file/load.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { readAgents } from '../src/registry/agents.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { readState } from '../src/state.ts';
import { installSlice } from '../src/tasks/slice-handler.ts';
import type { Machine } from '../src/watch/machine.ts';
import type { Screen } from '../src/watch/screen.ts';
import { config } from './check/fixtures.ts';
import { claudeBox, CLAUDE_IDLE, gitEnv, testIo, recordRenames } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const IDLE = CLAUDE_IDLE;
const NOW = new Date('2026-10-15T12:00:00Z');
const UNPLACED = { kind: 'unplaced' as const, reason: 'it runs under herdr' };

test('the dev-mode scope is one list: exactly these ten commands', () => {
  // The one place the scope is written (`src/policy/types.ts`, re-exported by `src/dev_mode.ts`).
  // A command added here is a caller gate dev mode folds; a command left off stays owner-only in
  // every mode. `peek` is the one lift that only reads.
  expect([...DEV_MODE_COMMANDS]).toEqual(['up', 'down', 'remove', 'register', 'add', 'restart', 'init', 'reload', 'rename', 'peek']);
});

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function file(root: string): string {
  return `format: 1
project: acme
coordinator: lead
operator: lead
trust:
  - ~/.config/team/lobby
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;
}

function repo(builder: (root: string) => string = file): { root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-dev-matrix-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, '.agents', 'team.yaml'), builder(root));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  return { root, home };
}

/** A repository with no team file and a home of its own beside it: `init`'s starting point. */
function emptyRepo(): { root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-dev-matrix-init-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  return { root, home };
}

/** A repository whose state places `lead` on pane1 and `worker` on pane2, in session "acme". */
function placedRepo(builder: (root: string) => string = file): { root: string; home: string } {
  const { root, home } = repo(builder);
  writeFileSync(join(root, '.agents', 'team.state.json'), `${JSON.stringify({
    format: 1,
    sessions: {
      acme: {
        seats: { lead: { stage: 'ready', pane: 'pane1' }, worker: { stage: 'ready', pane: 'pane2' } },
        worktrees: {},
      },
    },
  }, null, 2)}\n`);
  return { root, home };
}

const PLACED_LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane1', session: 'acme' };
const PLACED_WORKER = { kind: 'seat' as const, name: 'worker', pane: 'pane2', session: 'acme' };

function approve(home: string, root: string): void {
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((error) => error.message).join('; '));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: readFileSync(join(root, '.agents', 'team.yaml'), 'utf8') },
    loaded.team.seats,
    home,
    NOW,
  );
}

function doctor(home: string): DoctorSources {
  return {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => false,
    now: () => NOW,
    home,
  };
}

/** The launch world `team up` mounts into: every pane it makes is idle and named. */
function upWorld(): { launch: Launch; runs: { pane: string; command: string }[] } {
  const panes: string[] = [];
  const runs: { pane: string; command: string }[] = [];
  let n = 0;
  const launch: Launch = {
    sessionState: () => 'absent',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace() {
      n += 1;
      const pane = `w${n}:p1`;
      panes.push(pane);
      return { pane, workspace: `w${n}` };
    },
    paneRun(_session, pane, command) {
      runs.push({ pane, command });
      return true;
    },
    renameAgent: () => true,
    closeWorkspace: () => true,
    agentPanes: () => panes,
    agents: () => [],
    paneText: () => IDLE,
    foreground: () => ['claude'],
    sleep: async () => {},
    now: () => NOW,
  };

  recordRenames(launch);
  return { launch, runs };
}

function upSources(home: string, launch: Launch): UpSources {
  return {
    sessionRunning: () => false,
    sessionState: () => 'absent',
    agents: () => [],
    home,
    doctor: doctor(home),
    launch,
    now: () => NOW,
  };
}

function downSources(home: string, stopped: { n: number }): DownSources {
  return {
    sessionRunning: () => true,
    agents: () => [],
    alive: () => false,
    screen: () => ({ kind: 'idle' }),
    screenText: () => '',
    status: () => 'idle',
    foreground: () => [],
    now: () => NOW,
    sleep: async () => {},
    home,
    launch: {
      typeText: () => true,
      sendKey: () => true,
      pressEnter: () => true,
      agentPanes: () => [],
      closeWorkspace: () => true,
      stopSession: () => {
        stopped.n += 1;
        return true;
      },
      deleteSession: () => true,
      kill: () => true,
      sleep: async () => {},
      now: () => NOW,
    },
  };
}

/** `add`'s sources. `live` is the session the run reads once the gate is behind it; every scene
 *  stops at or before that read, so the launch, the agents and the workspaces never matter. */
function addSources(home: string, live: 'running' | 'stopped' | null): AddSources {
  return {
    home,
    sessionState: () => live,
    agents: () => [],
    workspaces: () => [],
    doctor: doctor(home),
    now: () => NOW,
    launch: upWorld().launch,
  };
}

/** `restart`'s sources: the stop world's shape plus restart's own launch, session read and
 *  doctor. `live` is the herdr answer past the gate; the scenes stop at or before it. */
function restartSources(home: string, live: 'running' | 'stopped' | null): RestartSources {
  return {
    home,
    sessionRunning: () => true,
    agents: () => [],
    alive: () => true,
    screen: () => ({ kind: 'idle' }),
    screenText: () => '',
    status: () => 'idle',
    foreground: () => [],
    now: () => NOW,
    sleep: async () => {},
    launch: {
      typeText: () => true,
      sendKey: () => true,
      pressEnter: () => true,
      agentPanes: () => [],
      closeWorkspace: () => true,
      stopSession: () => false,
      deleteSession: () => false,
      kill: () => false,
      sleep: async () => {},
      now: () => NOW,
    },
    sessionState: () => live,
    workspaces: () => [],
    upLaunch: upWorld().launch,
    doctor: doctor(home),
  };
}

/** `register` past its gate: the session runs and herdr places no agent of the seat's name. */
function registerSources(home: string): RegisterSources {
  return {
    home,
    sessionState: () => 'running',
    agents: () => [],
    processInfo: () => null,
    paneText: () => null,
    now: () => NOW,
  };
}

// --- up ---------------------------------------------------------------------------------------
// The caller gate is the placement line: `up` is the owner's, run from a terminal outside herdr.

test('up: unset, the caller gate refuses; set, it is a warning and the mount continues', async () => {
  const refused = repo();
  const refusedWorld = upWorld();
  const refusedIo = testIo(refused.root, UNPLACED);
  const refusedCode = await runUp([], refusedIo, upSources(refused.home, refusedWorld.launch));
  expect(refusedCode).toBe(1);
  expect(refusedIo.err).toBe('deny\n');
  expect(refusedIo.out).toBe('');
  expect(refusedWorld.runs).toEqual([]);

  const mounted = repo();
  const mountedWorld = upWorld();
  const mountedIo = testIo(mounted.root, UNPLACED);
  mountedIo.env = { TEAMCLI_DEV_MODE: '1' };
  const mountedCode = await runUp([], mountedIo, upSources(mounted.home, mountedWorld.launch));
  expect(mountedCode).toBe(0);
  expect(mountedIo.err).toContain('team up: warning:');
  expect(mountedIo.err).toContain('only the owner or `leads` starts the team; this call is unplaced (it runs under herdr)');
  expect(mountedIo.err).not.toContain('team up: only the owner or `leads` starts the team');
  expect(mountedWorld.runs.map((run) => run.command).join('\n')).toContain('claude --model claude-opus-5-5');
  expect(readState(join(mounted.root, '.agents')).sessions.acme?.seats.lead?.stage).toBe('ready');
  // The audit line the fold owes, beside the warning it printed.
  const upLog = readFileSync(join(mounted.root, '.agents', 'team.log'), 'utf8');
  expect(upLog).toContain(`${NOW.toISOString()} up [unplaced (it runs under herdr)] warning: `);
  expect(upLog).toContain('only the owner or `leads` starts the team; this call is unplaced (it runs under herdr)');
  expect(existsSync(join(refused.root, '.agents', 'team.log'))).toBe(false);
});

// --- down -------------------------------------------------------------------------------------

test('down: unset, the caller gate refuses; set, it is a warning and the stop continues', async () => {
  const placement = 'only the owner or `leads` stops the team; this call is unplaced (it runs under herdr)';
  const refused = repo();
  approve(refused.home, refused.root);
  const refusedStopped = { n: 0 };
  const refusedIo = testIo(refused.root, UNPLACED);
  const refusedCode = await runDown([], refusedIo, downSources(refused.home, refusedStopped));
  expect(refusedCode).toBe(1);
  expect(refusedIo.err).toContain(`team down: ${placement}\n`);
  expect(refusedStopped.n).toBe(0);

  const stoppedRepo = repo();
  approve(stoppedRepo.home, stoppedRepo.root);
  const didStop = { n: 0 };
  const stoppedIo = testIo(stoppedRepo.root, UNPLACED);
  stoppedIo.env = { TEAMCLI_DEV_MODE: '1' };
  const stoppedCode = await runDown([], stoppedIo, downSources(stoppedRepo.home, didStop));
  expect(stoppedCode).toBe(0);
  expect(stoppedIo.err).toContain('team down: warning:');
  expect(stoppedIo.err).toContain(placement);
  expect(stoppedIo.err).not.toContain(`team down: ${placement}`);
  expect(didStop.n).toBe(1);
  // The fold is on record, and the run that refused at the gate wrote nothing.
  expect(readFileSync(join(stoppedRepo.root, '.agents', 'team.log'), 'utf8'))
    .toContain(`${NOW.toISOString()} down [unplaced (it runs under herdr)] warning: ${placement}`);
  expect(existsSync(join(refused.root, '.agents', 'team.log'))).toBe(false);
});

// --- remove -----------------------------------------------------------------------------------
// `remove`'s dev-mode gate is the caller rule (owner or `leads`): under the mode it warns, logs
// and the removal goes on. The owner-only `--abandon` is not that gate and stays a refusal in
// every mode, as every other refusal does.

const REMOVE_FILE = `format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
  base: main
seats:
  - role: implementer
    name: worker
    label: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: coordinator
    name: lead
    label: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;

const REMOVE_DELEGATES = `delegates:
  - pane: main/w1:p1
    commands: [add, remove]
`;

const pilot = { kind: 'seat' as const, name: 'pilot', pane: 'w1:p1', session: 'main' };
const passed = { kind: 'passed' as const, pane: 'main/w1:p1' };

function removeWorld(home: string, screen: Screen = { kind: 'idle' }, status = 'idle'): {
  sources: RemoveSources;
  typed: string[];
  keys: string[];
  closed: string[];
  agents: HerdrAgent[];
  running: boolean[];
} {
  const typed: string[] = [];
  const keys: string[] = [];
  const closed: string[] = [];
  let sent = false;
  let box: string | undefined = claudeBox('');
  const agents: HerdrAgent[] = [];
  const running: boolean[] = [];
  let clock = 0;
  const launch: DownLaunch = {
    typeText: (_session, _pane, text) => { typed.push(text); box = claudeBox(text); return true; },
    sendKey: (_session, _pane, key) => { keys.push(key); box = claudeBox(''); return true; },
    pressEnter: () => { sent = true; return true; },
    agentPanes: () => agents.map((agent) => agent.pane),
    closeWorkspace: (_session, workspace) => { closed.push(workspace); return true; },
    stopSession: () => false,
    deleteSession: () => false,
    kill: () => false,
    stopIo: stopIoFor(() => join(home, 'no-team-record'), { running: (pane) => running[0] === true || (!sent && running[0] !== false), end: (pane) => { sent = true; running[0] = false; } }),
    sleep: async (ms) => { clock += ms; },
    now: () => new Date(clock),
  };
  const sources: RemoveSources = {
    home,
    sessionRunning: () => true,
    agents: () => agents,
    alive: () => false,
    screen: () => screen,
    screenText: () => box,
    status: () => status,
    now: () => new Date(clock),
    sleep: async (ms) => { clock += ms; },
    launch,
    foreground: () => (running[0] === true ? ['claude'] : sent || running[0] === false ? [] : ['claude']),
  };
  return { sources, typed, keys, closed, agents, running };
}

test('remove --abandon: the owner-only gate refuses with the mode unset and with it set', async () => {
  const line = 'only the owner abandons a seat, from a terminal outside herdr';
  const { root, home } = repo(() => REMOVE_FILE + REMOVE_DELEGATES);
  approve(home, root);

  const refused = removeWorld(home);
  refused.agents.push({ name: 'worker', agent: 'claude', pane: 'w3:p1', workspace: 'w3', status: 'idle', cwd: null });
  const refusedIo = testIo(root, pilot);
  const refusedCode = await runRemove(['worker', '--abandon'], refusedIo, { ...refused.sources, delegateGate: () => passed });
  expect(refusedCode).toBe(1);
  expect(refusedIo.err).toBe(`team remove: ${line}\n`);
  expect(refused.closed).toEqual([]);
  expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);

  // The mode is on and the delegate admits the caller, so no other gate folds: the abandon
  // refusal is the whole answer, and no dev-mode audit line is owed.
  const dev = removeWorld(home);
  dev.agents.push({ name: 'worker', agent: 'claude', pane: 'w3:p1', workspace: 'w3', status: 'idle', cwd: null });
  const devIo = testIo(root, pilot);
  devIo.env = { ...devIo.env, TEAMCLI_DEV_MODE: '1' };
  const devCode = await runRemove(['worker', '--abandon'], devIo, { ...dev.sources, delegateGate: () => passed });
  expect(devCode).toBe(1);
  expect(devIo.err).toBe(`team remove: ${line}\n`);
  expect(devIo.err).not.toContain('dev mode continues');
  expect(dev.closed).toEqual([]);
  expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);
});

test('remove: the caller gate refuses unset and is a logged warning under dev mode', async () => {
  const line = 'only the owner or `leads` removes a seat; this call is unplaced (it runs under herdr)';
  const { root, home } = repo(() => REMOVE_FILE);
  approve(home, root);

  const refused = removeWorld(home);
  refused.agents.push({ name: 'worker', agent: 'claude', pane: 'w3:p1', workspace: 'w3', status: 'idle', cwd: null });
  const refusedIo = testIo(root, UNPLACED);
  expect(await runRemove(['worker'], refusedIo, refused.sources)).toBe(1);
  expect(refusedIo.err).toBe(`team remove: ${line}\n`);
  expect(refused.closed).toEqual([]);
  expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);

  const wentOn = removeWorld(home);
  wentOn.agents.push({ name: 'worker', agent: 'claude', pane: 'w3:p1', workspace: 'w3', status: 'idle', cwd: null });
  const wentIo = testIo(root, UNPLACED);
  wentIo.env = { ...wentIo.env, TEAMCLI_DEV_MODE: '1' };
  expect(await runRemove(['worker'], wentIo, wentOn.sources)).toBe(0);
  expect(wentIo.err).toContain(`team remove: warning: ${line}; dev mode continues\n`);
  expect(wentOn.closed).toContain('w3');
  expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8'))
    .toContain(` remove [unplaced (it runs under herdr)] warning: ${line}; dev mode continues\n`);
});

// --- add --------------------------------------------------------------------------------------
// `add`'s caller gate is dev mode's owner lift: it admits only the target team's own lead (or
// the same entity's main orchestrator), so a caller the walk cannot place keeps the refusal in
// every mode. The variable alone never opens this gate, and no warning or audit line is owed.

const ADD_LINE = 'only the owner or a standing grant (delegate) runs this, from a terminal outside herdr; this call is unplaced (it runs under herdr)';
const RESTART_LINE = 'only the owner or `leads` restarts a seat; this call is unplaced (it runs under herdr)';
const INIT_LINE = 'only the owner runs this, from a terminal outside herdr; this call is unplaced (it runs under herdr)';

test('add: the unplaced caller is refused in every mode, `1` included', async () => {
  const refused = repo();
  const refusedIo = testIo(refused.root, UNPLACED);
  expect(await runAdd(['worker'], refusedIo, addSources(refused.home, 'stopped'))).toBe(1);
  expect(refusedIo.err).toBe(`team add: ${ADD_LINE}\n`);
  expect(refusedIo.out).toBe('');
  expect(existsSync(join(refused.root, '.agents', 'team.log'))).toBe(false);

  const truthy = repo();
  const truthyIo = testIo(truthy.root, UNPLACED);
  truthyIo.env = { ...truthyIo.env, TEAMCLI_DEV_MODE: 'true' };
  expect(await runAdd(['worker'], truthyIo, addSources(truthy.home, 'stopped'))).toBe(1);
  expect(truthyIo.err).toBe(`team add: ${ADD_LINE}\n`);

  const readOn = repo();
  const readIo = testIo(readOn.root, UNPLACED);
  readIo.env = { ...readIo.env, TEAMCLI_DEV_MODE: '1' };
  // The lift asks who is calling: an unplaced walk proves no lead, so the gate stays where it
  // stood and the session read behind it is never reached.
  expect(await runAdd(['worker'], readIo, addSources(readOn.home, 'stopped'))).toBe(1);
  expect(readIo.err).toBe(`team add: ${ADD_LINE}\n`);
  expect(readIo.out).toBe('');
  expect(existsSync(join(readOn.root, '.agents', 'team.log'))).toBe(false);
});

// --- restart ----------------------------------------------------------------------------------
// Past the gate under dev mode the restart reads herdr next: with no answer it refuses there,
// which only a run that moved past the gate can say.

test('restart: unset, the caller gate refuses; set, it warns, logs and the run reads on', async () => {
  const refused = repo();
  approve(refused.home, refused.root);
  const refusedIo = testIo(refused.root, UNPLACED);
  expect(await runRestart(['lead'], refusedIo, restartSources(refused.home, null))).toBe(1);
  expect(refusedIo.err).toBe(`team restart: ${RESTART_LINE}\n`);
  expect(refusedIo.out).toBe('');
  expect(existsSync(join(refused.root, '.agents', 'team.log'))).toBe(false);

  const readOn = repo();
  approve(readOn.home, readOn.root);
  const readIo = testIo(readOn.root, UNPLACED);
  readIo.env = { ...readIo.env, TEAMCLI_DEV_MODE: '1' };
  expect(await runRestart(['lead'], readIo, restartSources(readOn.home, null))).toBe(1);
  expect(readIo.err).toBe(`team restart: warning: ${RESTART_LINE}; dev mode continues\nteam restart: herdr doesn't answer\n`);
  expect(readIo.out).toBe('');
  expect(readFileSync(join(readOn.root, '.agents', 'team.log'), 'utf8'))
    .toBe(`${NOW.toISOString()} restart [unplaced (it runs under herdr)] warning: ${RESTART_LINE}; dev mode continues\n`);
});

// --- init -------------------------------------------------------------------------------------
// Under dev mode the gate warns and `init` writes the team file it was there to write; unset,
// nothing is written at all.

test('init: unset, the caller gate refuses and nothing is written; set, it warns, logs and writes', async () => {
  const refused = emptyRepo();
  const refusedIo = testIo(refused.root, UNPLACED);
  expect(await runInit([], refusedIo, refused.home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
  expect(refusedIo.err).toBe(`team init: ${INIT_LINE}\n`);
  expect(existsSync(join(refused.root, '.agents'))).toBe(false);

  const wrote = emptyRepo();
  const wroteIo = testIo(wrote.root, UNPLACED);
  wroteIo.env = { ...wroteIo.env, TEAMCLI_DEV_MODE: '1' };
  expect(await runInit([], wroteIo, wrote.home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(0);
  expect(wroteIo.err).toBe(`team init: warning: ${INIT_LINE}; dev mode continues\n`);
  expect(existsSync(join(wrote.root, '.agents', 'team.yaml'))).toBe(true);
  expect(readFileSync(join(wrote.root, '.agents', 'team.log'), 'utf8'))
    .toContain(`${NOW.toISOString()} init [unplaced (it runs under herdr)] warning: ${INIT_LINE}; dev mode continues\n`);
});

// --- register ---------------------------------------------------------------------------------
// Past the gate under dev mode the run reads the file and herdr next: the session is running,
// herdr places no agent of the name, and that refusal — which dev mode never lifts — is the line
// that shows the run moved past the gate. The folded gate is on record all the same: the audit
// line is written where the gate is used, before the later refusal ends the run.

const REGISTER_LINE = 'only the owner or a seat of this team registers a running seat; this call is unplaced (it runs under herdr)';

test('register: unset, the caller gate refuses; set, it warns and the run reads on', async () => {
  const refused = repo();
  const refusedIo = testIo(refused.root, UNPLACED);
  expect(await runRegister(['lead'], refusedIo, registerSources(refused.home))).toBe(1);
  expect(refusedIo.err).toBe(`team register: ${REGISTER_LINE}\n`);
  expect(refusedIo.out).toBe('');
  expect(existsSync(join(refused.root, '.agents', 'team.log'))).toBe(false);

  const truthy = repo();
  const truthyIo = testIo(truthy.root, UNPLACED);
  truthyIo.env = { ...truthyIo.env, TEAMCLI_DEV_MODE: 'true' };
  expect(await runRegister(['lead'], truthyIo, registerSources(truthy.home))).toBe(1);
  expect(truthyIo.err).toBe(`team register: ${REGISTER_LINE}\n`);

  const readOn = repo();
  const readIo = testIo(readOn.root, UNPLACED);
  readIo.env = { ...readIo.env, TEAMCLI_DEV_MODE: '1' };
  expect(await runRegister(['lead'], readIo, registerSources(readOn.home))).toBe(1);
  expect(readIo.err).toBe(
    `team register: warning: ${REGISTER_LINE}; dev mode continues\n`
    + 'team register: no agent named lead is running in session "acme"; nothing was registered\n',
  );
  expect(readIo.out).toBe('');
  expect(readFileSync(join(readOn.root, '.agents', 'team.log'), 'utf8'))
    .toContain(`warning: ${REGISTER_LINE}; dev mode continues\n`);
});

// --- the owner-only edits ---------------------------------------------------------------------
// Grant is reserved for the owner. Dev mode does not admit a placed lead: the run refuses,
// writes nothing, and says so as `grant.refused`. A development check in this file still
// lifts (the caller-gate scenes above, and the owner-lift table for a gate that is not reserved).

describe('the owner-only edits: grant stays the owner\'s, and an unplaced caller is refused', () => {
  test('grant: a placed lead is refused under dev mode, and the record is unchanged', async () => {
    const { root, home } = placedRepo();
    const teamFile = join(root, '.agents', 'team.yaml');
    const before = readFileSync(teamFile, 'utf8');
    const line = 'only the owner runs this, from a terminal outside herdr; this call is lead';
    const io = testIo(root, PLACED_LEAD);
    io.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runGrant(['lead', '--scope', 'up', '--json'], io, { home })).toBe(1);
    expect(io.out).toContain('grant.refused');
    expect(io.out).toContain(line);
    expect(io.out).not.toContain('dev mode continues');
    expect(io.err).toBe('');
    expect(readFileSync(teamFile, 'utf8')).toBe(before);
    expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);
  });

  test('grant refuses an unplaced caller with the mode unset and with it set', async () => {
    const { root, home } = repo();
    const off = testIo(root, UNPLACED);
    expect(await runGrant(['lead', '--scope', 'up'], off, { home })).toBe(1);
    expect(off.err).toBe('team grant: only the owner runs this, from a terminal outside herdr; this call is unplaced (it runs under herdr)\n');

    const on = testIo(root, UNPLACED);
    on.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runGrant(['lead', '--scope', 'up'], on, { home })).toBe(1);
    expect(on.err).toBe(off.err);

    // The standing form is the same gate, and `dialogs.trust` is no exception: the mode never
    // turns the owner's setting on for an agent.
    const setting = testIo(root, UNPLACED);
    setting.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runGrant(['@team', '--capabilities', 'dialogs.trust'], setting, { home })).toBe(1);
    expect(setting.err).toBe(off.err);
  });

  test('delegate refuses an unplaced caller with the mode unset and with it set', async () => {
    const { root, home } = repo();
    const off = testIo(root, UNPLACED);
    expect(await runDelegate(['main/w9:p1', '--commands', 'up'], off, { home })).toBe(1);
    expect(off.err).toBe('team delegate: only the owner runs this, from a terminal outside herdr; this call is unplaced (it runs under herdr)\n');

    const on = testIo(root, UNPLACED);
    on.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runDelegate(['main/w9:p1', '--commands', 'up'], on, { home })).toBe(1);
    expect(on.err).toBe(off.err);
  });

  test('revoke refuses an unplaced caller with the mode unset and with it set', async () => {
    const { root, home } = repo();
    const off = testIo(root, UNPLACED);
    expect(await runRevoke(['grant'], off, { home })).toBe(1);
    expect(off.err).toBe('team revoke: only the owner runs this, from a terminal outside herdr; this call is unplaced (it runs under herdr)\n');

    const on = testIo(root, UNPLACED);
    on.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runRevoke(['grant'], on, { home })).toBe(1);
    expect(on.err).toBe(off.err);
  });

  test('approve refuses an unplaced caller with the mode unset and with it set', async () => {
    const { root, home } = repo();
    const sources = (): ApproveSources => ({ ask: async () => null, waiting: () => 'empty', now: () => NOW, home });
    const off = testIo(root, UNPLACED);
    expect(await runApprove([], off, sources())).toBe(1);
    // The load's own warning line may precede it; the refusal is the gate's sentence, and the
    // mode changes nothing about it.
    expect(off.err).toContain('team approve: only the owner approves a team file, from a terminal outside herdr; this call is unplaced (it runs under herdr)\n');
    expect(off.err).not.toContain('warning: only the owner');

    const on = testIo(root, UNPLACED);
    on.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runApprove([], on, sources())).toBe(1);
    expect(on.err).toBe(off.err);
  });
});

// --- the policy, and the variable it retires --------------------------------------------------
// Once a `dev-mode` value is set anywhere in the caller's chain, it governs: `on` lifts the
// caller gate with the level that set it, `off` refuses as unset does, and `TEAMCLI_DEV_MODE=1`
// is ignored — said once per command, in the log. The value is a signed team-level entry here.

function setDevMode(
  home: string,
  root: string,
  value: 'on' | 'off',
  options: { expiry?: string; now?: Date } = {},
): void {
  const written = writePolicySet(
    home,
    {
      level: 'team',
      target: root,
      teamRoot: root,
      name: 'dev-mode',
      value,
      ...(options.expiry !== undefined ? { expiry: options.expiry } : {}),
    },
    { now: options.now ?? NOW },
  );
  if (!written.ok) throw new Error(written.why);
}

test('a governing off refuses the gate and the variable is ignored once, in the log', async () => {
  const { root, home } = repo();
  setDevMode(home, root, 'off');
  const world = upWorld();
  const io = testIo(root, UNPLACED);
  io.env = { TEAMCLI_DEV_MODE: '1' };
  expect(await runUp([], io, upSources(home, world.launch))).toBe(1);
  expect(io.err).toBe('deny\n');
  expect(world.runs).toEqual([]);
  // One line, and the gate never folded: the policy's `off` is the whole answer.
  expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8')).toBe(
    `${NOW.toISOString()} up [unplaced (it runs under herdr)] dev-mode: TEAMCLI_DEV_MODE=1 ignored because dev-mode policy is off\n`,
  );
});

test('a governing on lifts the gate alone: the warning and the log carry the level that set it', async () => {
  const { root, home } = repo();
  // The policy is written before the approval, so the file the owner approves is the file the
  // run reads: a record signed over the earlier text would not stand for this one.
  setDevMode(home, root, 'on');
  approve(home, root);
  const didStop = { n: 0 };
  const io = testIo(root, UNPLACED);
  // The variable is set as well, and the policy wins: nothing is ignored, so nothing says so.
  io.env = { TEAMCLI_DEV_MODE: '1' };
  const placement = 'only the owner or `leads` stops the team; this call is unplaced (it runs under herdr)';
  expect(await runDown([], io, downSources(home, didStop))).toBe(0);
  expect(io.err).toBe(`team down: warning: ${placement} (dev-mode on at team level)\n`);
  expect(didStop.n).toBe(1);
  const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
  expect(log).toBe(
    `${NOW.toISOString()} down [unplaced (it runs under herdr)] warning: ${placement} (dev-mode on at team level)\n`,
  );
  expect(log).not.toContain('ignored because dev-mode policy is off');
});

test('reload: the grant gate folds (the caller gate), and the run goes on past it', async () => {
  const { root, home } = repo();
  approve(home, root);
  const sources: ReloadSources = { home, now: () => NOW, launch: upWorld().launch };
  const line = 'the file grants nothing';

  const refused = testIo(root, UNPLACED);
  expect(await runReload(['lead'], refused, sources)).toBe(1);
  expect(refused.err).toBe(`team reload: ${line}\n`);

  const folded = testIo(root, UNPLACED);
  folded.env = { TEAMCLI_DEV_MODE: '1' };
  expect(await runReload(['lead'], folded, sources)).toBe(1);
  // The warning is the gate moved aside; the line after it is the run having moved with it.
  expect(folded.err).toBe(
    `team reload: warning: ${line}; dev mode continues\n`
    + 'team reload: lead has no ready pane to close\n',
  );
  expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8')).toBe(
    `${NOW.toISOString()} reload [unplaced (it runs under herdr)] warning: ${line}; dev mode continues\n`,
  );
});

test('reload: the owner\'s --file stays a refusal in every mode, after the fold is said', async () => {
  const { root, home } = repo();
  approve(home, root);
  const sources: ReloadSources = { home, now: () => NOW, launch: upWorld().launch };
  const io = testIo(root, UNPLACED);
  io.env = { TEAMCLI_DEV_MODE: '1' };
  expect(await runReload(['lead', '--file', 'other.yaml'], io, sources)).toBe(1);
  expect(io.err).toBe(
    'team reload: warning: the file grants nothing; dev mode continues\n'
    + "team reload: --file is the owner's; the granted seat cannot use it\n",
  );
  // The refusal lands before the file is read, so the run owes no audit line of its own.
  expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);
});

test('an expired dev-mode declaration still governs: the gate reads off and the variable stays ignored', () => {
  // The migration trigger is a dev-mode value SET anywhere in the chain; an expired value is
  // unset at its own level (the effective policy falls back to the default `off`), but the
  // declaration is still what retires the variable. Pinned here so the reading is a decision,
  // not an accident of `resolvePolicyChain`.
  const { root, home } = repo();
  setDevMode(home, root, 'on', { now: new Date('2026-10-15T12:00:00Z'), expiry: '2026-10-16T12:00:00Z' });
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((error) => error.message).join('; '));
  const after = new Date('2026-10-17T12:00:00Z');
  const run = resolveDevMode('up', { env: { TEAMCLI_DEV_MODE: '1' } }, { home, team: loaded.team, root, now: after });
  expect(run.on).toBe(false);
  expect(run.governed).toBe(true);
  expect(run.ignored).toBe(true);
  // And the run knows what quieted the gate, so the refusal can say it.
  expect(run.expired).toEqual({ at: '2026-10-16T12:00:00Z', level: 'team' });
});

test('after an expiry the gated refusal names it, and the command logs it once', async () => {
  const { root, home } = repo();
  // Signed the day before, expired at noon, read the next day: the declaration still retires
  // the variable (the reading above), and the gate it used to lift refuses again — naming when
  // and where it went quiet, so the caller learns why the mode stopped covering them.
  setDevMode(home, root, 'on', { now: new Date('2026-10-15T12:00:00Z'), expiry: '2026-10-16T12:00:00Z' });
  approve(home, root);
  const after = new Date('2026-10-17T12:00:00Z');
  const placement = 'only the owner or `leads` stops the team; this call is unplaced (it runs under herdr)';
  const didStop = { n: 0 };
  const io = testIo(root, UNPLACED);
  io.env = { TEAMCLI_DEV_MODE: '1' };
  const sources: DownSources = { ...downSources(home, didStop), now: () => after };
  expect(await runDown([], io, sources)).toBe(1);
  expect(io.err).toBe(
    `team down: ${placement}; dev-mode expired at 2026-10-16T12:00:00Z for team; it is off since\n`,
  );
  expect(didStop.n).toBe(0);
  const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
  expect(log).toBe(
    `${after.toISOString()} down [unplaced (it runs under herdr)] dev-mode: TEAMCLI_DEV_MODE=1 ignored because dev-mode policy is off\n`
    + `${after.toISOString()} down [unplaced (it runs under herdr)] dev-mode: expired at 2026-10-16T12:00:00Z for team; it is off since\n`,
  );
});

test('after an expiry the bare `deny` is followed by the expiry note', async () => {
  const { root, home } = repo();
  setDevMode(home, root, 'on', { now: new Date('2026-10-15T12:00:00Z'), expiry: '2026-10-16T12:00:00Z' });
  const world = upWorld();
  const io = testIo(root, UNPLACED);
  const sources: UpSources = { ...upSources(home, world.launch), now: () => new Date('2026-10-17T12:00:00Z') };
  expect(await runUp([], io, sources)).toBe(1);
  // The page promises a real run the one word and nothing else on its line: the expiry is a
  // stderr line of its own after it, never appended to `deny`.
  expect(io.err).toBe('deny\nnote: dev-mode expired at 2026-10-16T12:00:00Z for team; it is off since\n');
  expect(world.runs).toEqual([]);
});

// --- the place a run stands in ----------------------------------------------------------------
// The chain a command reads is the caller's place, before the file that place will hold exists
// (init resolves its entity from the declared roots), and before a refusal returns: the
// configuration lines a run owed are evidence, not something a later return may swallow.

test('init: an entity dev-mode off governs the place and retires the variable, before any team file', async () => {
  const { root, home } = emptyRepo();
  // The owner declared the entity's root: `init` resolves the entity from the place it runs in,
  // and the entity's off governs there although no team file names the entity yet.
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme-corp:\n  roots:\n    - ${root}\n`);
  const written = writePolicySet(home, { level: 'entity', target: 'acme-corp', name: 'dev-mode', value: 'off' }, { now: NOW });
  if (!written.ok) throw new Error(written.why);
  const io = testIo(root, UNPLACED);
  io.env = { ...io.env, TEAMCLI_DEV_MODE: '1' };
  expect(await runInit([], io, home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
  expect(io.err).toBe(`team init: ${INIT_LINE}\n`);
  expect(existsSync(join(root, '.agents', 'team.yaml'))).toBe(false);
  // The configuration line is written before the gate returns: the variable was ignored because
  // the entity's off governs this place.
  expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8')).toBe(
    `${NOW.toISOString()} init [unplaced (it runs under herdr)] dev-mode: TEAMCLI_DEV_MODE=1 ignored because dev-mode policy is off\n`,
  );
});

test('init: a declared parent root holds the place — the entity off refuses, the entity on lifts', async () => {
  const refused = emptyRepo();
  const refusedBase = dirname(refused.root);
  // The owner declared the folder holding the repo, not the repo itself: the root holds the
  // place the run is in, as it holds the teams a record covers.
  mkdirSync(join(refused.home, '.config', 'team'), { recursive: true });
  writeFileSync(join(refused.home, '.config', 'team', 'entities.yaml'), `acme-corp:\n  roots:\n    - ${refusedBase}\n`);
  const off = writePolicySet(refused.home, { level: 'entity', target: 'acme-corp', name: 'dev-mode', value: 'off' }, { now: NOW });
  if (!off.ok) throw new Error(off.why);
  const refusedIo = testIo(refused.root, UNPLACED);
  refusedIo.env = { ...refusedIo.env, TEAMCLI_DEV_MODE: '1' };
  expect(await runInit([], refusedIo, refused.home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(1);
  expect(refusedIo.err).toBe(`team init: ${INIT_LINE}\n`);
  expect(existsSync(join(refused.root, '.agents', 'team.yaml'))).toBe(false);
  expect(readFileSync(join(refused.root, '.agents', 'team.log'), 'utf8')).toBe(
    `${NOW.toISOString()} init [unplaced (it runs under herdr)] dev-mode: TEAMCLI_DEV_MODE=1 ignored because dev-mode policy is off\n`,
  );

  const lifted = emptyRepo();
  const liftedBase = dirname(lifted.root);
  mkdirSync(join(lifted.home, '.config', 'team'), { recursive: true });
  writeFileSync(join(lifted.home, '.config', 'team', 'entities.yaml'), `acme-corp:\n  roots:\n    - ${liftedBase}\n`);
  const on = writePolicySet(lifted.home, { level: 'entity', target: 'acme-corp', name: 'dev-mode', value: 'on' }, { now: NOW });
  if (!on.ok) throw new Error(on.why);
  const liftedIo = testIo(lifted.root, UNPLACED);
  expect(await runInit([], liftedIo, lifted.home, undefined, { loggedIn: () => true, now: () => NOW })).toBe(0);
  expect(liftedIo.err).toBe(`team init: warning: ${INIT_LINE}; dev mode continues (dev-mode on at entity level)\n`);
  expect(existsSync(join(lifted.root, '.agents', 'team.yaml'))).toBe(true);
});

test('reload: a refused call logs the ignored variable before the gate returns', async () => {
  const { root, home } = repo();
  // The policy is written before the approval, so the signed file is the file the run reads.
  setDevMode(home, root, 'off');
  approve(home, root);
  const sources: ReloadSources = { home, now: () => NOW, launch: upWorld().launch };
  const io = testIo(root, UNPLACED);
  io.env = { ...io.env, TEAMCLI_DEV_MODE: '1' };
  expect(await runReload(['lead'], io, sources)).toBe(1);
  expect(io.err).toBe('team reload: the file grants nothing\n');
  // The grant gate refuses after the configuration line is on disk: a refused call keeps it.
  expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8')).toBe(
    `${NOW.toISOString()} reload [unplaced (it runs under herdr)] dev-mode: TEAMCLI_DEV_MODE=1 ignored because dev-mode policy is off\n`,
  );
});

test('up: a refused aim logs the expiry and answers with the bare word, then the note', async () => {
  const { root, home } = repo();
  setDevMode(home, root, 'on', { now: new Date('2026-10-15T12:00:00Z'), expiry: '2026-10-16T12:00:00Z' });
  const after = new Date('2026-10-17T12:00:00Z');
  const world = upWorld();
  const io = testIo(root, UNPLACED);
  io.env = { ...io.env, TEAMCLI_DEV_MODE: '1' };
  const sources: UpSources = { ...upSources(home, world.launch), now: () => after };
  expect(await runUp(['--session', 'other'], io, sources)).toBe(1);
  expect(io.err).toBe('deny\nnote: dev-mode expired at 2026-10-16T12:00:00Z for team; it is off since\n');
  expect(world.runs).toEqual([]);
  // The aimed branch returns before the main log: it writes the lines where it read them.
  expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8')).toBe(
    `${after.toISOString()} up [unplaced (it runs under herdr)] dev-mode: TEAMCLI_DEV_MODE=1 ignored because dev-mode policy is off\n`
    + `${after.toISOString()} up [unplaced (it runs under herdr)] dev-mode: expired at 2026-10-16T12:00:00Z for team; it is off since\n`,
  );
});

test("up: an owner's run under a governing on owes no warning and no dev mark", async () => {
  const { root, home } = repo();
  setDevMode(home, root, 'on');
  approve(home, root);
  const world = upWorld();
  const io = testIo(root, { kind: 'owner' });
  expect(await runUp([], io, upSources(home, world.launch))).toBe(0);
  expect(world.runs.length).toBeGreaterThan(0);
  // Nothing folded: no empty warning carrying the level, and the registry record is the owner's
  // — an agent's admission is what the mark means, and none happened.
  expect(io.err).not.toContain('warning:');
  expect(io.err).not.toContain('dev-mode on at');
  const agents = readAgents(home);
  expect(agents.length).toBeGreaterThan(0);
  expect(agents.every((agent) => agent.provenance.dev_mode !== true)).toBe(true);
});

// --- the widening's table ---------------------------------------------------------------------
// One row per lift the dev-mode widening makes, and one per guard it never lifts. The caller lifts are
// the one list read at the top of this file. The owner lifts are one admission,
// `devModeOwnerLift`: reached at the cwd by `devModeOwnerLiftAtCwd`, and after the file is read
// by `devModeOwnerLift` directly. The installer row is the task host's own admission of an
// unapproved designation. The never-lifted rows are the two machine guards (the client pane
// guard and the load guard), the swap gate and a public action, and each answers alike in every
// mode.

/** A file whose `installer:` is `worker` and whose task source is a local file. */
const INSTALLER_FILE = (root: string): string => `format: 1
project: acme
session: acme
coordinator: lead
operator: lead
trust:
  - ~/.config/team/lobby
  - ${root}
workspace:
  mode: shared
installer: worker
tasks:
  source: file
  path: .agents/tasks.yaml
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;

/** The owner gates reached before any file read: every one asks `devModeOwnerLiftAtCwd`. */
const OWNER_AT_CWD = [
  { command: 'grant', refusal: 'only the owner runs this, from a terminal outside herdr; this call is lead' },
  { command: 'delegate', refusal: 'only the owner runs this, from a terminal outside herdr; this call is lead' },
  { command: 'revoke', refusal: 'only the owner runs this, from a terminal outside herdr; this call is lead' },
  { command: 'policy', refusal: 'only the owner runs this, from a terminal outside herdr; this call is lead' },
  { command: 'broker', refusal: 'only the owner runs `broker`, from a terminal outside herdr; this call is lead' },
  { command: 'tempo', refusal: 'only the owner runs tempo, from a terminal outside herdr; this call is lead' },
  { command: 'daemon', refusal: 'only the owner, a general grant naming daemon, or a lead in development mode installs, restarts or removes the machine daemon; this call is lead' },
  { command: 'down', refusal: 'only the owner abandons a team, from a terminal outside herdr' },
];

/** The owner gates that already hold the loaded file: each asks `devModeOwnerLift`. */
const OWNER_AFTER_LOAD = [
  { command: 'check', refusal: "--repair is the owner's" },
  { command: 'remove', refusal: 'only the owner abandons a seat, from a terminal outside herdr' },
];

test('every caller lift folds under the variable and refuses without it', () => {
  const { root, home } = repo();
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((error) => error.message).join('; '));
  const context = { home, team: loaded.team, root, now: NOW };
  for (const command of DEV_MODE_COMMANDS) {
    const off = testIo(root);
    const refused = resolveDevMode(command, off, context);
    expect(refused.on).toBe(false);
    expect(devModeCallerGate(refused, `the ${command} gate`)).toBeNull();

    const on = testIo(root);
    on.env = { TEAMCLI_DEV_MODE: '1' };
    const folded = resolveDevMode(command, on, context);
    expect(folded.on).toBe(true);
    expect(folded.by).toBe('env');
    expect(devModeCallerGate(folded, `the ${command} gate`))
      .toBe(`warning: the ${command} gate; dev mode continues`);
  }
});

test('every owner lift admits the placed orchestrator, and logs the role it proved', () => {
  const { root, home } = placedRepo();
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((error) => error.message).join('; '));
  const warned: { command: string; warning: string }[] = [];
  for (const row of OWNER_AT_CWD) {
    const io = testIo(root, PLACED_LEAD);
    io.env = { TEAMCLI_DEV_MODE: '1' };
    const lift = devModeOwnerLiftAtCwd(io, { command: row.command, refusal: row.refusal, home, now: NOW });
    expect(lift).not.toBeNull();
    if (lift === null || lift.warning === null) throw new Error(`${row.command}: the lift spoke no warning`);
    expect(lift.lifted).toBe(true);
    expect(lift.role).toBe('lead');
    expect(lift.warning).toBe(`warning: ${row.refusal}; dev mode continues`);
    warned.push({ command: row.command, warning: lift.warning });
  }
  for (const row of OWNER_AFTER_LOAD) {
    const io = testIo(root, PLACED_LEAD);
    io.env = { TEAMCLI_DEV_MODE: '1' };
    const lift = devModeOwnerLift(io, {
      command: row.command,
      refusal: row.refusal,
      home,
      team: loaded.team,
      root,
      dir: join(root, '.agents'),
      now: NOW,
    });
    if (lift.warning === null) throw new Error(`${row.command}: the lift spoke no warning`);
    expect(lift.lifted).toBe(true);
    expect(lift.role).toBe('lead');
    expect(lift.warning).toBe(`warning: ${row.refusal}; dev mode continues`);
    warned.push({ command: row.command, warning: lift.warning });
  }
  expect(warned).toHaveLength(OWNER_AT_CWD.length + OWNER_AFTER_LOAD.length);
  const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
  for (const row of warned) {
    expect(log).toContain(`${NOW.toISOString()} ${row.command} [lead] ${row.warning}; admitted as lead\n`);
  }
});

test('the owner lift admits nobody else: the mode off, another seat, a pane, the owner, an unplaced walk', () => {
  const { root, home } = placedRepo();
  const line = 'only the owner runs this, from a terminal outside herdr; this call is lead';
  // Unset, the same placed orchestrator is refused.
  const off = testIo(root, PLACED_LEAD);
  const refused = devModeOwnerLiftAtCwd(off, { command: 'grant', refusal: line, home, now: NOW });
  expect(refused?.lifted).toBe(false);
  // On, a placed seat that is not the team's lead is no admission.
  const other = testIo(root, PLACED_WORKER);
  other.env = { TEAMCLI_DEV_MODE: '1' };
  expect(devModeOwnerLiftAtCwd(other, { command: 'grant', refusal: line, home, now: NOW })?.lifted).toBe(false);
  // A pane caller and an unplaced walk are never considered, and the owner is not this path's.
  for (const caller of [{ kind: 'pane' as const, pane: 'pane3' }, UNPLACED, { kind: 'owner' as const }]) {
    const io = testIo(root, caller);
    io.env = { TEAMCLI_DEV_MODE: '1' };
    const lift = devModeOwnerLiftAtCwd(io, { command: 'grant', refusal: line, home, now: NOW });
    if (caller.kind === 'unplaced') expect(lift?.lifted).toBe(false);
    else expect(lift).toBeNull();
  }
  expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);
});

test('the installer designation: unapproved, only the dev-mode admission lets the placed installer record it', () => {
  const { root, home } = placedRepo(INSTALLER_FILE);
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((error) => error.message).join('; '));
  const unapproved = 'the installer designation is not the approved one: only the owner records an install until the owner approves the file';
  const input = { caller: PLACED_WORKER, described: 'seat worker', task: 'q1', commit: 'abcdef1', version: '0.5.10', now: NOW.getTime() };

  const refused = installSlice(loaded.team, root, home, input);
  expect(refused.ok).toBe(false);
  if (!refused.ok) {
    expect(refused.refusal.id).toBe('queue.installer');
    expect(refused.refusal.message).toBe(unapproved);
  }
  expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);

  const admitted = installSlice(loaded.team, root, home, { ...input, env: { TEAMCLI_DEV_MODE: '1' } });
  expect(admitted.ok).toBe(true);
  if (admitted.ok) {
    expect(admitted.status).toBe('recorded');
    expect(admitted.event.installedBy).toBe('worker');
  }
  expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8'))
    .toContain(`queue install [worker] warning: ${unapproved}; dev mode continues; admitted as installer\n`);
});

test('the client pane guard is a machine guard: refused under dev mode, with no dev clause', () => {
  const { root } = placedRepo();
  const io = testIo(root, PLACED_LEAD);
  io.env = { TEAMCLI_DEV_MODE: '1' };
  const verdict = clientPaneGuard(io);
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.why).toContain('a client key is not used from inside a team pane');
    expect(verdict.why).not.toContain('dev mode');
  }
});

test('the load guard stops a dev-admitted mount, and nothing is launched', async () => {
  const { root, home } = placedRepo();
  approve(home, root);
  const hot: Machine = { loadPerCore: 9, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 };
  const world = upWorld();
  const io = testIo(root, UNPLACED);
  io.env = { TEAMCLI_DEV_MODE: '1' };
  expect(await runUp([], io, { ...upSources(home, world.launch), machine: () => hot })).toBe(1);
  // The caller gate folded — the run moved past it — and the machine guard stopped the mount.
  expect(io.err).toContain('dev mode continues');
  expect(io.err).toContain('the load is 9.0 per core, above 3');
  expect(world.runs).toEqual([]);
});

test('the swap gate answers alike in every mode, and writes no dev line', async () => {
  const { root, home } = placedRepo();
  const off = testIo(root, UNPLACED);
  const offCode = await runSwap(['queue', 'lead', '--to', 'codex:gpt sol'], off, { home, now: () => NOW });
  const on = testIo(root, UNPLACED);
  on.env = { TEAMCLI_DEV_MODE: '1' };
  const onCode = await runSwap(['queue', 'lead', '--to', 'codex:gpt sol'], on, { home, now: () => NOW });
  expect(offCode).toBe(1);
  expect(onCode).toBe(offCode);
  expect(on.out).toBe(off.out);
  expect(on.err).toBe(off.err);
  expect(off.err).toStartWith('team swap: ');
  expect(existsSync(join(root, '.agents', 'team.log'))).toBe(false);
});

test('the public action reads alike in every mode', async () => {
  const { root } = placedRepo();
  writeFileSync(join(root, 'body.md'), 'Bump the retry window.\n\nSee WEB-1234.\n');
  const load = () => ({ ok: true as const, config: config(), warnings: [] });
  const off = testIo(root);
  const offCode = await pr(['check', 'body.md'], off, load);
  const on = testIo(root);
  on.env = { TEAMCLI_DEV_MODE: '1' };
  const onCode = await pr(['check', 'body.md'], on, load);
  expect(offCode).toBe(1);
  expect(onCode).toBe(offCode);
  expect(off.out).toContain('the pull request body refused');
  expect(on.out).toBe(off.out);
  expect(on.err).toBe(off.err);
});

// --- dev mode sends the owner no card for what it already admits --------------------------------

describe('dev mode and owner cards', () => {
  const cards = (home: string): number => (existsSync(actionRequestsFolder(home)) ? readdirSync(actionRequestsFolder(home)).filter((name) => /^oa_[0-9a-f]{24}\.json$/.test(name)).length : 0);
  const registered = (home: string, root: string): string => {
    const id = teamIdOf(root);
    upsertTeam(home, id, { project: 'acme', session: 'acme', root, roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }], lifecycle: 'running' });
    return id;
  };

  test('--request from a caller dev mode admits records no card and says to run it directly', () => {
    const { root, home } = placedRepo();
    const io = testIo(root, PLACED_LEAD);
    io.env = { TEAMCLI_DEV_MODE: '1' };
    const step = ownerSeatStep('config', 'team-config', ['set', 'project', 'x', '--request'], { request: true, approval: undefined, dry: false, json: false, devGate: 'record' }, io, { home, root, now: () => NOW }, [root]);
    expect(step.kind).toBe('refused');
    expect(io.err).toContain('dev mode admits this call: run it without --request');
    expect(cards(home)).toBe(0);
  });

  test('an owner-reserved gate, dev mode off, or a plain seat still records the card', () => {
    for (const [caller, dev, gate] of [[PLACED_LEAD, '1', 'trust'], [PLACED_LEAD, undefined, 'record'], [PLACED_WORKER, '1', 'record']] as const) {
      const { root, home } = placedRepo();
      const io = testIo(root, caller);
      io.env = dev === undefined ? {} : { TEAMCLI_DEV_MODE: dev };
      const step = ownerSeatStep('config', 'team-config', ['set', 'project', 'x', '--request'], { request: true, approval: undefined, dry: false, json: false, devGate: gate }, io, { home, root, now: () => NOW }, [root]);
      expect(step.kind).toBe('requested');
      expect(cards(home)).toBe(1);
    }
  });

  test('forget: a placed lead forgets its own team under dev mode, with the warning; refused with it off', async () => {
    const off = placedRepo();
    const offId = registered(off.home, off.root);
    const refused = testIo(off.root, PLACED_LEAD);
    expect(await runForget([offId], refused, { home: off.home, now: () => NOW })).toBe(1);
    expect(getTeam(off.home, offId)).not.toBeNull();

    const on = placedRepo();
    const onId = registered(on.home, on.root);
    const io = testIo(on.root, PLACED_LEAD);
    io.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runForget([onId], io, { home: on.home, now: () => NOW }), io.err).toBe(0);
    expect(io.err).toContain('dev mode continues');
    expect(getTeam(on.home, onId)).toBeNull();
    expect(readFileSync(join(on.root, '.agents', 'team.log'), 'utf8')).toContain('admitted as lead');
  });

  test('forget --request under dev mode records no card; a plain seat is still refused', async () => {
    const { root, home } = placedRepo();
    const id = registered(home, root);
    const io = testIo(root, PLACED_LEAD);
    io.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runForget([id, '--request'], io, { home, now: () => NOW })).not.toBe(0);
    expect(io.err + io.out).toContain('dev mode admits this call: run it without --request');
    expect(cards(home)).toBe(0);
    const worker = testIo(root, PLACED_WORKER);
    worker.env = { TEAMCLI_DEV_MODE: '1' };
    expect(await runForget([id], worker, { home, now: () => NOW })).toBe(1);
    expect(getTeam(home, id)).not.toBeNull();
  });
});
