import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runRemove, type RemoveSources } from '../src/commands/remove.ts';
import type { RestartSources } from '../src/commands/restart.ts';
import { runSwap, type SwapCommandOptions } from '../src/commands/swap.ts';
import type { Launch } from '../src/commands/up.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { claudeBox, gitEnv, testIo } from './helpers.ts';

const QUESTION = readFileSync(new URL('./fixtures/claude-code/2.1.302/question.txt', import.meta.url), 'utf8');
const NOW = new Date('2026-12-13T23:50:00Z');
const SESSION = 'synthetic-parity';
const PANE = 'synthetic-worker-pane';
const SPACE = 'synthetic-worker-space';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDoctor(home: string, onPath: (bin: string) => boolean = () => true): DoctorSources {
  return {
    home,
    onPath,
    version: (bin) => (onPath(bin) ? (bin === 'codex' ? '0.120.0' : bin === 'grok' ? '0.9.0' : '2.1.302') : null),
    herdrVersion: () => '0.5.0',
    sessionRunning: () => true,
    loggedIn: () => true,
    now: () => NOW,
  };
}

function makeUpLaunch(): Launch {
  const never = () => { throw new Error('dry-run parity test must never mutate panes or send input'); };
  return {
    startServer: never,
    sessionState: () => 'running',
    sessionUp: never,
    createWorkspace: never,
    closeWorkspace: never,
    paneRun: never,
    typeText: never,
    sendKey: never,
    pressEnter: never,
    renameAgent: never,
    paneText: () => '',
    agentPanes: () => [PANE],
    workspacePanes: () => [PANE],
    foreground: () => ['claude'],
    agents: () => [],
    now: () => NOW,
    sleep: async () => {},
  };
}

function swapWorld(opts: {
  kind?: 'question' | 'working' | 'unsent' | 'unknown' | 'idle';
  agentsNull?: boolean;
  doctorOnPath?: (bin: string) => boolean;
  overLimit?: boolean;
  sameCli?: boolean;
} = {}) {
  const kind = opts.kind ?? 'question';
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dry-parity-swap-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const dir = join(root, '.agents');
  const wtRoot = join(base, 'worktrees');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  writeFileSync(join(root, 'README.md'), 'synthetic\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, env: gitEnv() });

  const file = join(dir, 'team.yaml');
  writeFileSync(file, `format: 1
project: synthetic-parity
entity: demo
session: ${SESSION}
coordinator: chief
operator: chief
trust:
  - ${root}
  - ${join(home, '.config/team/lobbies/demo')}
workspace:
  mode: shared
  base: main
seats:
  - name: chief
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`);
  const launchers = join(dir, 'launchers');
  mkdirSync(launchers, { recursive: true });
  writeFileSync(join(launchers, 'alt-claude.yaml'), `format: 1
name: alt-claude
kind: preset
harness: claude-code
args: [--model, claude-sonnet-4-6]
writable_folders: [{path: '{root}'}]
seat: {vendor: anthropic, model: Claude Sonnet, version: "4.6", display: Claude Sonnet 4.6}
`);
  upsertTeam(home, teamIdOf(root), { project: 'synthetic-parity', entity: 'demo', root, session: SESSION, lifecycle: 'running' });
  updateState(dir, (state) => {
    const sess = state.sessions[SESSION] = emptySession();
    sess.seats.chief = { stage: 'ready', pane: 'synthetic-chief-pane', workspace: 'synthetic-chief-space' };
    sess.seats.worker = {
      stage: 'ready',
      pane: PANE,
      workspace: SPACE,
      launched: { shell: 100, cli: [101] },
    };
  });

  const frame = kind === 'question'
    ? QUESTION
    : kind === 'unknown'
      ? 'synthetic unreadable frame'
      : claudeBox(kind === 'unsent' ? 'unfinished synthetic draft' : '');
  const status = kind === 'working' ? 'working' : 'idle';
  const doctor = makeDoctor(home, opts.doctorOnPath ?? (() => true));
  const upLaunch = makeUpLaunch();
  const sources: RestartSources = {
    home,
    now: () => NOW,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => opts.agentsNull
      ? null
      : [{ name: 'worker', agent: 'claude', pane: PANE, workspace: SPACE, status, cwd: root }],
    workspaces: () => [{ id: SPACE, label: 'worker' }],
    screen: () => readScreen('claude-code', frame),
    screenText: () => frame,
    status: () => status,
    foreground: () => ['claude'],
    processes: () => ({ shell: 100, foreground: [101] }),
    foregroundCwd: () => root,
    shellBack: () => false,
    alive: () => true,
    doctor,
    upLaunch,
    standing: () => ({ kind: 'none' }),
    machine: () => opts.overLimit
      ? { loadPerCore: 12, cpuIdle: 5, memoryFree: 5, diskFree: 50 * 1024 ** 3, pressure: 'critical' as const, swapUsed: 0, swapTotal: 16 * 1024 ** 3, swapFree: 16 * 1024 ** 3 }
      : { loadPerCore: 0.2, cpuIdle: 80, memoryFree: 60, diskFree: 50 * 1024 ** 3, pressure: 'normal' as const, swapUsed: 0, swapTotal: 16 * 1024 ** 3, swapFree: 16 * 1024 ** 3 },
  };
  const options: SwapCommandOptions = { home, now: NOW, sources };
  const run = async (dry: boolean, json = false, caller: Caller = { kind: 'owner' }) => {
    const io = testIo(root, caller);
    const code = await runSwap(['worker', 'alt-claude', ...(dry ? ['--dry-run'] : []), ...(json ? ['--json'] : [])], io, options);
    return { code, out: io.out, err: io.err };
  };
  return { base, home, root, dir, file, sources, options, run };
}

for (const json of [false, true]) {
  test(`swap: dry-run and live refuse the same blocked question dialog (${json ? 'JSON' : 'text'}) without effects`, async () => {
    const w = swapWorld({ kind: 'question' });
    const stateBefore = readState(w.dir);
    const fileBefore = readFileSync(w.file, 'utf8');
    const dry = await w.run(true, json);
    const live = await w.run(false, json);
    expect(dry.code).toBe(1);
    expect(live.code).toBe(1);
    if (json) {
      expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
      expect(JSON.parse(dry.out).error.id).toBe('swap.run-failed');
    } else {
      expect(dry.err).toBe(live.err);
      expect(dry.out).toBe('');
    }
    expect(readState(w.dir)).toEqual(stateBefore);
    expect(readFileSync(w.file, 'utf8')).toBe(fileBefore);
  });
}

for (const kind of ['working', 'unsent', 'unknown'] as const) {
  test(`swap: dry-run and live refuse the same ${kind} seat`, async () => {
    const w = swapWorld({ kind });
    const dry = await w.run(true, true);
    const live = await w.run(false, true);
    expect(dry.code).toBe(1);
    expect(live.code).toBe(1);
    expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
  });
}

test('swap: dry-run and live refuse identically when herdr agents cannot be read', async () => {
  const w = swapWorld({ agentsNull: true });
  const dry = await w.run(true, true);
  const live = await w.run(false, true);
  expect(dry.code).toBe(1);
  expect(live.code).toBe(1);
  expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
  expect(JSON.parse(dry.out).error.id).toBe('swap.herdr');
});

test('swap: dry-run and live refuse identically on missing CLI binary or machine launch limit', async () => {
  for (const cfg of [{ doctorOnPath: () => false }, { overLimit: true }]) {
    const w = swapWorld({ kind: 'idle', ...cfg });
    const dry = await w.run(true, true);
    const live = await w.run(false, true);
    expect(dry.code).toBe(1);
    expect(live.code).toBe(1);
    expect(JSON.parse(dry.out).error).toEqual(JSON.parse(live.out).error);
  }
});

test('swap: dry-run still plans cleanly for an idle, eligible seat with no effects', async () => {
  const w = swapWorld({ kind: 'idle' });
  const fileBefore = readFileSync(w.file, 'utf8');
  const dry = await w.run(true, true);
  expect(dry.code, dry.out + dry.err).toBe(0);
  expect(JSON.parse(dry.out).status).toBe('planned');
  expect(readFileSync(w.file, 'utf8')).toBe(fileBefore);
});

function addWorld(opts: { doctorOnPath?: (bin: string) => boolean; overLimit?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dry-parity-add-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const dir = join(root, '.agents');
  const wtRoot = join(base, 'worktrees');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, '.config/team'), { recursive: true });
  writeFileSync(join(home, '.config/team/entities.yaml'), `demo:\n  worktrees: ${wtRoot}\n`);
  mkdirSync(wtRoot, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  writeFileSync(join(root, 'README.md'), 'synthetic\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, env: gitEnv() });

  const file = join(dir, 'team.yaml');
  writeFileSync(file, `format: 1
project: synthetic-add
entity: demo
session: ${SESSION}
coordinator: chief
operator: chief
trust:
  - ${root}
  - ${join(home, '.config/team/lobbies/demo')}
  - ${wtRoot}
workspace:
  mode: worktree
  path: ../worktrees/{task}
  branch: '{kind}/{task}'
  base: main
seats:
  - name: chief
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`);
  upsertTeam(home, teamIdOf(root), { project: 'synthetic-add', entity: 'demo', root, session: SESSION, lifecycle: 'running' });
  updateState(dir, (state) => {
    const sess = state.sessions[SESSION] = emptySession();
    sess.seats.chief = { stage: 'ready', pane: 'synthetic-chief-pane', workspace: 'synthetic-chief-space' };
  });

  const sources: AddSources = {
    home,
    present: true,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [{ name: 'chief', agent: 'claude', pane: 'synthetic-chief-pane', workspace: 'synthetic-chief-space', status: 'idle', cwd: root }],
    workspaces: () => [{ id: 'synthetic-chief-space', label: 'chief' }],
    doctor: makeDoctor(home, opts.doctorOnPath ?? (() => true)),
    launch: makeUpLaunch(),
    standing: () => ({ kind: 'none' }),
    machine: () => opts.overLimit
      ? { loadPerCore: 12, cpuIdle: 5, memoryFree: 5, diskFree: 50 * 1024 ** 3, pressure: 'critical' as const, swapUsed: 0, swapTotal: 16 * 1024 ** 3, swapFree: 16 * 1024 ** 3 }
      : { loadPerCore: 0.2, cpuIdle: 80, memoryFree: 60, diskFree: 50 * 1024 ** 3, pressure: 'normal' as const, swapUsed: 0, swapTotal: 16 * 1024 ** 3, swapFree: 16 * 1024 ** 3 },
  };
  const run = async (dry: boolean, json = true) => {
    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(
      ['builder-2', '--preset', 'grok-build', ...(dry ? ['--dry-run'] : []), ...(json ? ['--json'] : [])],
      io,
      sources,
    );
    return { code, out: io.out, err: io.err };
  };
  return { base, home, root, dir, file, wtRoot, run };
}

test('add: preset worktree dry-run and live refuse identically when CLI binary is missing', async () => {
  const w = addWorld({ doctorOnPath: (bin) => bin !== 'grok' });
  const fileBefore = readFileSync(w.file, 'utf8');
  const dry = await w.run(true, true);
  const live = await w.run(false, true);
  expect(dry.code).toBe(1);
  expect(live.code).toBe(1);
  expect(JSON.parse(dry.out).error.id).toBe('add.doctor');
  expect(JSON.parse(live.out).error.id).toBe('add.doctor');
  expect(JSON.parse(dry.out).error.message).toBe(JSON.parse(live.out).error.message);
  expect(readFileSync(w.file, 'utf8')).toBe(fileBefore);
});

test('add: preset worktree dry-run and live refuse identically when machine launch limit is exceeded', async () => {
  const w = addWorld({ overLimit: true });
  const fileBefore = readFileSync(w.file, 'utf8');
  const dry = await w.run(true, true);
  const live = await w.run(false, true);
  expect(dry.code).toBe(1);
  expect(live.code).toBe(1);
  expect(JSON.parse(dry.out).error.id).toBe('add.machine');
  expect(JSON.parse(live.out).error.id).toBe('add.machine');
  expect(JSON.parse(dry.out).error.message).toBe(JSON.parse(live.out).error.message);
  expect(readFileSync(w.file, 'utf8')).toBe(fileBefore);
});

test('add: preset worktree dry-run still plans cleanly when eligible without creating worktree', async () => {
  const w = addWorld();
  const dry = await w.run(true, true);
  expect(dry.code, dry.out + dry.err).toBe(0);
  expect(JSON.parse(dry.out).status).toBe('planned');
  const plannedPath = JSON.parse(dry.out).worktree?.path as string;
  expect(existsSync(plannedPath)).toBe(false);
});

test('remove: dry-run and live already refuse the same blocked question dialog without effects', async () => {
  const w = swapWorld({ kind: 'question' });
  const removeSources: RemoveSources = {
    home: w.home,
    now: () => NOW,
    sessionRunning: () => true,
    agents: () => [{ name: 'worker', agent: 'claude', pane: PANE, workspace: SPACE, status: 'idle', cwd: w.root }],
    screen: () => readScreen('claude-code', QUESTION),
    screenText: () => QUESTION,
    status: () => 'idle',
    foreground: () => ['claude'],
    processes: () => ({ shell: 100, foreground: [101] }),
    foregroundCwd: () => w.root,
    shellBack: () => false,
    alive: () => true,
    standing: () => ({ kind: 'none' }),
  };
  const dryIo = testIo(w.root, { kind: 'owner' });
  const liveIo = testIo(w.root, { kind: 'owner' });
  const dryCode = await runRemove(['worker', '--dry-run', '--json'], dryIo, removeSources);
  const liveCode = await runRemove(['worker', '--json'], liveIo, removeSources);
  expect(dryCode).toBe(1);
  expect(liveCode).toBe(1);
  expect(JSON.parse(dryIo.out).error).toEqual(JSON.parse(liveIo.out).error);
  expect(JSON.parse(dryIo.out).error.id).toBe('remove.busy');
});
