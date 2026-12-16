// Orphaned seat panes (src/launch/orphan-panes.ts): a workspace `team` made for a seat — the
// seat's own title, every pane in the seat's own folder — that no seat record names any more.
// A failed launch, or an earlier build's retry, leaves one behind with its CLI still running.
//
// The scene: one seat, its recorded pane alive, plus two older workspaces with the seat's title
// whose panes sit in its folder and no record names. Beside them, panes that must never be
// touched: one in another folder under the seat's title, one in the seat's folder in a workspace
// `team` did not title, and one named for the human seat. `team check` lists the two orphans;
// `team up` and `team restart` of the seat close exactly those two before the launch.
//
// Every pane, screen, process and folder here is synthetic; no terminal host, CLI or process
// signal is ever invoked.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { realCheckSources, runTeamCheck } from '../src/check/team.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { setCaptureExec, setHerdrRun, setPaneExec, type HerdrAgent, type PaneProcesses } from '../src/herdr.ts';
import { reproveOrphan, seatOrphanReading, seatOrphans, type OrphanReads } from '../src/launch/orphan-panes.ts';
import { lobbyOf } from '../src/lobby/recorded.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { CLAUDE_IDLE, claudeBox, gitEnv, testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-11-28T09:00:00.000Z');
const SESSION = 'orphan-scene';
const LEAD = 'lead';
const SEAT = 'worker';
const ORPHANS = ['ws-orphan-1', 'ws-orphan-2'];
const KEPT = ['ws-elsewhere', 'ws-scratch', 'ws-human'];
const SONNET_IDLE = CLAUDE_IDLE.replaceAll('Opus 5.5', 'Sonnet 5.5');

let base: string;
let root: string;
let dir: string;
let home: string;
let lobby: string;
let folder: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitEnv(),
  });
}

function teamYaml(): string {
  return `format: 1
project: orphan-check
coordinator: ${LEAD}
operator: ${LEAD}
session: ${SESSION}
trust:
  - ${lobby}
  - ${root}
  - ${folder}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: ${LEAD}
    label: ${LEAD}
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
    human: true
  - role: implementer
    name: ${SEAT}
    label: ${SEAT}
    cwd: ../seat-${SEAT}
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
`;
}

beforeEach(() => {
  setCaptureExec(null);
  setHerdrRun(null);
  setPaneExec(null);
  base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-orphans-')));
  root = join(base, 'repo');
  dir = join(root, '.agents');
  home = join(base, 'home');
  lobby = join(home, '.config', 'team', 'lobby');
  folder = join(base, `seat-${SEAT}`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(root, 'elsewhere'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), 'synthetic\n');
  git(root, 'add', 'README.md');
  git(root, 'commit', '-q', '-m', 'initial');
  const text = teamYaml();
  const file = join(dir, 'team.yaml');
  writeFileSync(file, text);
  const loaded = loadTeamFile(root, { file, home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: text },
    loaded.team.seats,
    home,
    NOW,
  );
  updateState(dir, (state) => {
    const session = (state.sessions[SESSION] ??= emptySession());
    session.seats[LEAD] = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    session.seats[SEAT] = {
      stage: 'ready',
      pane: 'pane-old',
      workspace: 'ws-old',
      launched: { shell: 110, cli: [210] },
      model: 'Claude Sonnet',
      version: '5.5',
      launch_line: 'claude --model claude-sonnet-5-5',
    };
    session.watch = { pane: 'inert-watch-pane', workspace: 'inert-watch-space', heartbeat: NOW.toISOString() };
  });
});

afterEach(() => {
  setCaptureExec(null);
  setHerdrRun(null);
  setPaneExec(null);
  discardFixtures([base], { roots: [tmpdir()] });
});

type ScenePane = {
  workspace: string;
  name: string | null;
  cwd: string;
  process: PaneProcesses;
  screen: string;
  status: string;
  /** False: herdr lists no agent in the pane (a shell whose CLI exited), so no agent row carries
   *  its cwd and only the pane's own start folder says where it stands. */
  agent?: false;
  /** The program in front, as herdr reports it: herdr's agent word and the foreground name. */
  program?: string;
};

/**
 * After a host restore (seen 2026-11-28): the seat's record lost its pane, and the seat itself
 * still runs, idle, in its own folder under its own title — unnamed, claimed by no record. It is
 * the seat, never an orphan. Beside it, the real leftovers: a bare shell in the seat's folder, a
 * CLI in the team root (a shared place), and another program in the seat's folder.
 */
function lostRecordScene(): Scene {
  const workspaces = new Map<string, string>([
    ['ws-lead', LEAD],
    ['ws-live', SEAT],
    ['ws-shell', SEAT],
    ['ws-shared', SEAT],
    ['ws-other', SEAT],
  ]);
  const panes = new Map<string, ScenePane>([
    ['pane-lead', { workspace: 'ws-lead', name: LEAD, cwd: root, process: { shell: 100, foreground: [200] }, screen: SONNET_IDLE, status: 'idle' }],
    ['pane-live', { workspace: 'ws-live', name: null, cwd: folder, process: { shell: 110, foreground: [210] }, screen: SONNET_IDLE, status: 'idle' }],
    ['pane-shell', { workspace: 'ws-shell', name: null, cwd: folder, process: { shell: 120, foreground: [120] }, screen: SHELL_PROMPT, status: 'unknown', agent: false }],
    ['pane-shared', { workspace: 'ws-shared', name: null, cwd: root, process: { shell: 130, foreground: [230] }, screen: SONNET_IDLE, status: 'idle' }],
    ['pane-other', { workspace: 'ws-other', name: null, cwd: folder, process: { shell: 140, foreground: [240] }, screen: '', status: 'unknown', agent: false, program: 'python3' }],
  ]);
  return { workspaces, panes };
}

/** The seat's record keeps no pane: what a host restore can leave. */
function dropRecordedPane(): void {
  updateState(dir, (state) => {
    const held = state.sessions[SESSION]!.seats[SEAT]!;
    delete held.pane;
    delete held.workspace;
  });
}

type Scene = { workspaces: Map<string, string>; panes: Map<string, ScenePane> };

const SHELL_PROMPT = '~/Code/project\n\u276f\n';

/**
 * After a host restart (seen 2026-11-28): the seat's restored workspaces under its title, each a
 * bare shell at its prompt whose CLI exited, started in the team's own places — the team's lobby,
 * the seat's lobby folder, the team root — and claimed by no record. Beside them: a bare shell in
 * a workspace no seat titled (a person may have opened it), one under the seat's title in a folder
 * that is no place of the team's, and one under the seat's title with text typed at its prompt.
 */
function rebootScene(teamLobby: string): Scene {
  const shell = (pid: number): PaneProcesses => ({ shell: pid, foreground: [pid] });
  const bare = (workspace: string, cwd: string, pid: number, screen = SHELL_PROMPT): ScenePane =>
    ({ workspace, name: null, cwd, process: shell(pid), screen, status: 'unknown', agent: false });
  const workspaces = new Map<string, string>([
    ['ws-lead', LEAD],
    ['ws-old', SEAT],
    ['ws-lobby', SEAT],
    ['ws-seat-lobby', SEAT],
    ['ws-root', SEAT],
    ['ws-person', 'zsh'],
    ['ws-foreign', SEAT],
    ['ws-typed', SEAT],
  ]);
  const panes = new Map<string, ScenePane>([
    ['pane-lead', { workspace: 'ws-lead', name: LEAD, cwd: root, process: { shell: 100, foreground: [200] }, screen: SONNET_IDLE, status: 'idle' }],
    ['pane-old', { workspace: 'ws-old', name: SEAT, cwd: folder, process: { shell: 110, foreground: [210] }, screen: SONNET_IDLE, status: 'idle' }],
    ['pane-lobby', bare('ws-lobby', teamLobby, 301)],
    ['pane-seat-lobby', bare('ws-seat-lobby', join(teamLobby, SEAT), 302)],
    ['pane-root', bare('ws-root', root, 303)],
    ['pane-person', bare('ws-person', root, 304)],
    ['pane-foreign', bare('ws-foreign', join(base, 'somewhere-else'), 305)],
    ['pane-typed', bare('ws-typed', root, 306, '~/Code/project\n\u276f git status\n')],
  ]);
  return { workspaces, panes };
}

/** The scene's terminal host: workspaces with their titles, and every pane in them. */
/** `others` names the panes beside the recorded one: herdr refuses a second agent of one name,
 *  so a scene that runs through a command reading names one by one leaves them unnamed. */
function scene(others: string | null = SEAT): { workspaces: Map<string, string>; panes: Map<string, ScenePane> } {
  const cli = (shell: number, pid: number): PaneProcesses => ({ shell, foreground: [pid] });
  const workspaces = new Map<string, string>([
    ['ws-lead', LEAD],
    ['ws-old', SEAT],
    ['ws-orphan-1', SEAT],
    ['ws-orphan-2', SEAT],
    // The seat's title, another folder.
    ['ws-elsewhere', SEAT],
    // The seat's folder, a workspace `team` did not title.
    ['ws-scratch', 'scratch'],
    // The seat's title and folder, a pane named for the human seat.
    ['ws-human', SEAT],
  ]);
  const panes = new Map<string, ScenePane>([
    ['pane-lead', { workspace: 'ws-lead', name: LEAD, cwd: root, process: cli(100, 200), screen: SONNET_IDLE, status: 'idle' }],
    ['pane-old', { workspace: 'ws-old', name: SEAT, cwd: folder, process: cli(110, 210), screen: SONNET_IDLE, status: 'idle' }],
    ['pane-orphan-1', { workspace: 'ws-orphan-1', name: null, cwd: folder, process: cli(120, 220), screen: SONNET_IDLE, status: 'idle' }],
    ['pane-orphan-2', { workspace: 'ws-orphan-2', name: null, cwd: folder, process: cli(130, 230), screen: SONNET_IDLE, status: 'idle' }],
    ['pane-elsewhere', { workspace: 'ws-elsewhere', name: others, cwd: join(root, 'elsewhere'), process: cli(140, 240), screen: SONNET_IDLE, status: 'idle' }],
    ['pane-scratch', { workspace: 'ws-scratch', name: others, cwd: folder, process: cli(150, 250), screen: SONNET_IDLE, status: 'idle' }],
    ['pane-human', { workspace: 'ws-human', name: LEAD, cwd: folder, process: cli(160, 260), screen: SONNET_IDLE, status: 'idle' }],
  ]);
  return { workspaces, panes };
}

function agentsOf(panes: Map<string, ScenePane>): HerdrAgent[] {
  return [...panes.entries()].filter(([, p]) => p.agent !== false).map(([pane, p]) => ({
    name: p.name,
    agent: p.program ?? 'claude',
    pane,
    workspace: p.workspace,
    status: p.status,
    cwd: p.cwd,
  }));
}

const doctorOf = (): DoctorSources => ({
  version: () => '2.1.303',
  onPath: () => true,
  loggedIn: () => true,
  herdrVersion: () => '0.7.1',
  sessionRunning: () => true,
  now: () => NOW,
  home,
});

describe('the orphan reading', () => {
  const reads = (world = scene(null)): OrphanReads => ({
    processes: (pane) => world.panes.get(pane)?.process ?? null,
    foreground: (pane) => {
      const p = world.panes.get(pane);
      if (p === undefined) return null;
      return p.process.foreground.map((pid) => (pid === p.process.shell ? 'zsh' : p.program ?? 'claude'));
    },
    workspaces: [...world.workspaces.entries()].map(([id, label]) => ({ id, label })),
    agents: agentsOf(world.panes),
    workspacePanes: (workspace) => [...world.panes.entries()].filter(([, p]) => p.workspace === workspace).map(([id]) => id),
  });
  const declared = [{ name: LEAD, label: LEAD, human: true }, { name: SEAT, label: SEAT }];
  const named = () => ({ panes: new Set(['pane-lead', 'pane-old']), workspaces: new Set(['ws-lead', 'ws-old']) });

  test('names exactly the two workspaces made for the seat that no record names', () => {
    const found = seatOrphans({ seats: [{ name: SEAT, label: SEAT, folders: [folder] }], declared, named: named(), reads: reads() });
    expect(found).toEqual([
      { seat: SEAT, workspace: 'ws-orphan-1', label: SEAT, panes: ['pane-orphan-1'], folder },
      { seat: SEAT, workspace: 'ws-orphan-2', label: SEAT, panes: ['pane-orphan-2'], folder },
    ]);
  });

  test('a title two seats share, a human title, an unread host, the caller pane and a folder inside the seat folder name nothing', () => {
    const seats = [{ name: SEAT, label: SEAT, folders: [folder] }];
    expect(seatOrphans({ seats, declared: [...declared, { name: 'twin', label: SEAT }], named: named(), reads: reads() })).toEqual([]);
    expect(seatOrphans({ seats, declared: [{ name: SEAT, label: SEAT, human: true }], named: named(), reads: reads() })).toEqual([]);
    expect(seatOrphans({ seats, declared, named: named(), reads: { ...reads(), workspaces: null } })).toEqual([]);
    expect(seatOrphans({ seats, declared, named: named(), reads: { ...reads(), agents: null } })).toEqual([]);
    expect(seatOrphans({ seats, declared, named: named(), keep: new Set(['pane-orphan-1']), reads: reads() }).map((o) => o.workspace)).toEqual(['ws-orphan-2']);
    const world = scene(null);
    world.panes.get('pane-orphan-1')!.cwd = join(folder, 'sub');
    world.panes.get('pane-orphan-2')!.cwd = join(folder, 'sub');
    expect(seatOrphans({ seats, declared, named: named(), reads: reads(world) })).toEqual([]);
  });

  test('a pane the host names for the seat, another seat or a human is never an orphan', () => {
    const seats = [{ name: SEAT, label: SEAT, folders: [folder] }];
    for (const name of [SEAT, LEAD, 'someone']) {
      const world = scene(null);
      world.panes.get('pane-orphan-1')!.name = name;
      expect(seatOrphans({ seats, declared, named: named(), reads: reads(world) }).map((o) => o.workspace)).toEqual(['ws-orphan-2']);
    }
  });

  test("a bare shell with no agent row is read by its pane's start folder, and only in the team's places", () => {
    const teamLobby = join(base, 'lobby');
    const world = rebootScene(teamLobby);
    const shellReads = (cwd?: boolean): OrphanReads => ({
      ...reads(world),
      ...(cwd === false ? {} : { paneCwd: (pane: string) => world.panes.get(pane)?.cwd ?? null }),
    });
    const seats = [{ name: SEAT, label: SEAT, folders: [folder] }];
    const places = [root, teamLobby, join(teamLobby, SEAT)];
    expect(seatOrphans({ seats, declared, named: named(), places, reads: shellReads() }).map((o) => o.workspace))
      .toEqual(['ws-lobby', 'ws-seat-lobby', 'ws-root', 'ws-typed']);
    // No start-folder reading: nothing proves where those shells stand.
    expect(seatOrphans({ seats, declared, named: named(), places, reads: shellReads(false) })).toEqual([]);
    // Without the team's places, only the seat's own folder counts.
    expect(seatOrphans({ seats, declared, named: named(), reads: shellReads() })).toEqual([]);
  });

  test("the seat's own pane, lost from its record, is the seat and never an orphan", () => {
    const world = lostRecordScene();
    const seat = { name: SEAT, label: SEAT, folders: [folder], cli: 'claude-code', processNames: ['claude'], recorded: {} };
    const reading = seatOrphanReading({
      seats: [seat], declared, named: { panes: new Set(['pane-lead']), workspaces: new Set(['ws-lead']) },
      places: [root], reads: { ...reads(world), paneCwd: (pane) => world.panes.get(pane)?.cwd ?? null },
    });
    expect(reading.seatPanes).toEqual([{ seat: SEAT, pane: 'pane-live', workspace: 'ws-live', label: SEAT, folder, alone: true }]);
    expect(reading.orphans.map((o) => o.workspace)).toEqual(['ws-shell', 'ws-shared', 'ws-other']);
    // While the record names a live pane, the same CLI is a leftover beside it.
    const recorded = seatOrphanReading({
      seats: [{ ...seat, recorded: { pane: 'pane-lead' } }], declared, named: { panes: new Set(['pane-lead']), workspaces: new Set(['ws-lead']) },
      places: [root], reads: { ...reads(world), paneCwd: (pane) => world.panes.get(pane)?.cwd ?? null },
    });
    expect(recorded.seatPanes).toEqual([]);
    expect(recorded.orphans.map((o) => o.workspace)).toContain('ws-live');
    // Two such panes: either could be the seat, and neither is closed.
    world.workspaces.set('ws-live-2', SEAT);
    world.panes.set('pane-live-2', { ...world.panes.get('pane-live')!, workspace: 'ws-live-2' });
    const two = seatOrphanReading({
      seats: [seat], declared, named: { panes: new Set(['pane-lead']), workspaces: new Set(['ws-lead']) },
      places: [root], reads: { ...reads(world), paneCwd: (pane) => world.panes.get(pane)?.cwd ?? null },
    });
    expect(two.seatPanes.map((one) => [one.pane, one.alone])).toEqual([['pane-live', false], ['pane-live-2', false]]);
    expect(two.orphans.map((o) => o.workspace)).toEqual(['ws-shell', 'ws-shared', 'ws-other']);
  });

  test('a workspace holding one pane that is not an orphan is not offered', () => {
    const world = scene(null);
    world.panes.set('pane-orphan-1b', { ...world.panes.get('pane-orphan-1')!, cwd: root });
    const found = seatOrphans({ seats: [{ name: SEAT, label: SEAT, folders: [folder] }], declared, named: named(), reads: reads(world) });
    expect(found.map((o) => o.workspace)).toEqual(['ws-orphan-2']);
  });

  test('the close re-proves the orphan from fresh readings', () => {
    const orphan = { seat: SEAT, workspace: 'ws-orphan-1', label: SEAT, panes: ['pane-orphan-1'], folder };
    expect(reproveOrphan(orphan, reads(), {})).toBeNull();
    expect(reproveOrphan(orphan, reads(), { [SEAT]: { pane: 'pane-orphan-1', workspace: 'ws-orphan-1' } })).toBe('is named by a seat record now');
    expect(reproveOrphan(orphan, reads(), null)).toBe('the seat records could not be read');
    const renamed = scene(null);
    renamed.panes.get('pane-orphan-1')!.name = 'someone';
    expect(reproveOrphan(orphan, reads(renamed), {})).toBe("holds a pane (pane-orphan-1) not proven to be this seat's orphan");
    const grown = scene(null);
    grown.panes.set('pane-new-split', { ...grown.panes.get('pane-orphan-1')! });
    expect(reproveOrphan(orphan, reads(grown), {})).toBe('holds other panes now');
    const retitled = scene(null);
    retitled.workspaces.set('ws-orphan-1', 'other');
    expect(reproveOrphan(orphan, reads(retitled), {})).toBe('carries another title now');
  });
});

/** One `team check` run over a scene's terminal host; every close it would make is traced. */
function checkOn(world: Scene): { out: string; lines: string[]; closed: string[] } {
  const closed: string[] = [];
  setHerdrRun((args) => {
    if (args[0] === 'session' && args[1] === 'list') {
      return { sessions: [{ name: SESSION, running: true, session_dir: null, socket_path: null }] };
    }
    if (args[0] === 'workspace' && args[1] === 'list') {
      return { workspaces: [...world.workspaces.entries()].map(([id, label]) => ({ workspace_id: id, label })) };
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        agents: agentsOf(world.panes).map((a) => ({
          name: a.name, agent: a.agent, pane_id: a.pane, workspace_id: a.workspace, agent_status: a.status, cwd: a.cwd,
        })),
      };
    }
    if (args[0] === 'pane' && args[1] === 'list' && args[2] === '--workspace') {
      const ws = args[3] ?? '';
      return { panes: [...world.panes.entries()].filter(([, p]) => p.workspace === ws).map(([id, p]) => ({ pane_id: id, workspace_id: p.workspace })) };
    }
    if (args[0] === 'pane' && args[1] === 'get') {
      const p = world.panes.get(args[2] ?? '');
      return p === undefined ? null : { pane: { pane_id: args[2], cwd: p.cwd } };
    }
    if (args[0] === 'pane' && args[1] === 'process-info' && args[2] === '--pane') {
      const p = world.panes.get(args[3] ?? '');
      if (p === undefined) return null;
      return { process_info: { shell_pid: p.process.shell, foreground_processes: p.process.foreground.map((pid) => ({ pid, argv0: pid === p.process.shell ? 'zsh' : p.program ?? 'claude' })) } };
    }
    if (args[0] === 'workspace' && args[1] === 'close') {
      closed.push(args[2] ?? '');
      return { closed: true };
    }
    return null;
  });
  setCaptureExec((args) => {
    if (args.includes('close')) closed.push(args[args.indexOf('close') + 1] ?? '');
    return JSON.stringify({ result: {} });
  });
  setPaneExec(() => SONNET_IDLE);
  const io = testIo(root, { kind: 'owner' });
  runTeamCheck({ file: '.agents/team.yaml' }, io, {
    ...realCheckSources,
    branch: () => 'main',
    standing: (at) => approvalStanding(at, home),
    now: () => NOW,
    home,
    alive: () => true,
    pendingGreen: () => [],
    orphans: undefined,
    closeOrphans: undefined,
  });
  return { out: io.out, lines: io.out.split('\n').filter((line) => line.includes('orphaned pane')), closed };
}

describe('team check lists the orphans, read-only', () => {
  test('two orphan lines, each with its pane, workspace and folder, and how they are cleared', () => {
    const { out, lines, closed } = checkOn(scene(null));
    expect(lines).toEqual([
      `difference: ${SEAT}: orphaned pane pane-orphan-1 in workspace ws-orphan-1 (${SEAT}), started in ${folder}; no seat record names it`,
      `difference: ${SEAT}: orphaned pane pane-orphan-2 in workspace ws-orphan-2 (${SEAT}), started in ${folder}; no seat record names it`,
    ]);
    expect(out).toContain(`  repair: team up ${SEAT} or team restart ${SEAT} closes it before the launch`);
    for (const kept of ['pane-old', 'pane-elsewhere', 'pane-scratch', 'pane-human']) expect(lines.join('\n')).not.toContain(kept);
    expect(closed).toEqual([]);
  });

  test("after a host restart: the seat-titled bare shells in the team's places, each once", () => {
    const teamLobby = lobbyOf(home, root, { project: 'orphan-check', session: SESSION });
    const { out, lines, closed } = checkOn(rebootScene(teamLobby));
    // The check prints a folder under the home as `~/...`.
    const shown = (path: string): string => (path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
    expect(lines).toEqual([
      `difference: ${SEAT}: orphaned pane pane-lobby in workspace ws-lobby (${SEAT}), started in ${shown(teamLobby)}; no seat record names it`,
      `difference: ${SEAT}: orphaned pane pane-seat-lobby in workspace ws-seat-lobby (${SEAT}), started in ${shown(join(teamLobby, SEAT))}; no seat record names it`,
      `difference: ${SEAT}: orphaned pane pane-root in workspace ws-root (${SEAT}), started in ${root}; no seat record names it`,
      `difference: ${SEAT}: orphaned pane pane-typed in workspace ws-typed (${SEAT}), started in ${root}; no seat record names it`,
    ]);
    // Named once, as an orphan: not again as an unrecorded workspace of shells.
    for (const ws of ['ws-lobby', 'ws-seat-lobby', 'ws-root', 'ws-typed']) expect(out).not.toContain(`unrecorded workspace ${ws} `);
    // A workspace no seat titled is the owner's to look at, never an orphan.
    expect(out).toContain('unrecorded workspace ws-person (zsh) holds only shells');
    expect(lines.join('\n')).not.toContain('pane-person');
    expect(lines.join('\n')).not.toContain('pane-foreign');
    expect(closed).toEqual([]);
  });
});

/** The `team up` world: the scene's host behind the launch surface, every close traced. */
function upWorld(world: Scene = scene()): { sources: UpSources; closed: string[]; events: string[]; renamed(pane: string, name: string): void } {
  const { workspaces, panes } = world;
  const closed: string[] = [];
  const events: string[] = [];
  const agents = (): HerdrAgent[] => agentsOf(panes);
  const launch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace(_session, cwd, label) {
      events.push(`create:${label}`);
      workspaces.set('ws-new', label);
      panes.set('pane-new', { workspace: 'ws-new', name: null, cwd, process: { shell: 500, foreground: [500] }, screen: '', status: 'idle' });
      return { pane: 'pane-new', workspace: 'ws-new' };
    },
    paneRun(_session, pane) {
      const target = panes.get(pane);
      if (!target) return false;
      target.screen = SONNET_IDLE;
      target.process = { shell: target.process.shell, foreground: [901] };
      return true;
    },
    typeText: () => true,
    pressEnter: () => true,
    sendKey: () => true,
    renameWorkspace: () => true,
    reportDisplayAgent: () => true,
    renameAgent(_session, pane, name) {
      const target = panes.get(pane);
      if (target) target.name = name;
      return target !== undefined;
    },
    closeWorkspace(_session, workspace) {
      events.push(`close:${workspace}`);
      closed.push(workspace);
      workspaces.delete(workspace);
      for (const [id, p] of panes) if (p.workspace === workspace) panes.delete(id);
      return true;
    },
    agentPanes: () => [...panes.keys()],
    agents,
    workspacePanes: (_session, workspace) => [...panes.entries()].filter(([, p]) => p.workspace === workspace).map(([id]) => id),
    paneCwd: (_session, pane) => panes.get(pane)?.cwd ?? null,
    paneText: (_session, pane) => panes.get(pane)?.screen ?? null,
    agentStatus: (_session, pane) => panes.get(pane)?.status ?? null,
    foreground: (_session, pane) => {
      const p = panes.get(pane);
      if (p === undefined) return null;
      return p.process.foreground.map((pid) => (pid === p.process.shell ? 'zsh' : p.program ?? 'claude'));
    },
    shellBack: (_session, pane) => {
      const p = panes.get(pane);
      return p === undefined ? null : p.process.foreground.every((pid) => pid === p.process.shell);
    },
    processInfo: (_session, pane) => panes.get(pane)?.process ?? null,
    processStartOf: () => null,
    sleep: async () => {},
    now: () => NOW,
  };
  const sources: UpSources = {
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents,
    workspaces: () => [...workspaces.entries()].map(([id, label]) => ({ id, label })),
    home,
    doctor: doctorOf(),
    launch,
    now: () => NOW,
    sleep: async () => {},
  };
  const renamed = (pane: string, name: string): void => {
    const target = panes.get(pane);
    if (target) target.name = name;
  };
  return { sources, closed, events, renamed };
}

describe('team up closes the seat orphans before its launch', () => {
  test('a dry run plans the two closes and makes none', async () => {
    const world = upWorld();
    const io = testIo(root, { kind: 'owner' });
    await runUp(['--dry-run'], io, world.sources);
    for (const workspace of ORPHANS) expect(io.out).toContain(`workspace close ${workspace}`);
    for (const workspace of [...KEPT, 'ws-old']) expect(io.out).not.toContain(`workspace close ${workspace}`);
    expect(world.closed).toEqual([]);
  });

  test('the live run closes exactly the two orphans and leaves every other pane', async () => {
    const world = upWorld();
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, world.sources);
    const said = `${io.out}${io.err}`;
    expect(said).not.toContain("this file's state doesn't record");
    expect(world.closed).toEqual(ORPHANS);
    for (const workspace of ORPHANS) expect(said).toContain(`${SEAT}: its orphaned workspace ${workspace} was closed`);
    const log = readState(dir).sessions[SESSION]?.seats[SEAT];
    expect(log?.pane).toBe('pane-old');
    expect(log?.workspace).toBe('ws-old');
  });

  test.each(['load', 'budget'] as const)('a named cold up refused by %s leaves its orphaned workspaces untouched', async (gate) => {
    const sceneWorld = scene(null);
    for (const [pane, entry] of sceneWorld.panes) {
      if (pane === 'pane-lead') continue;
      if (!ORPHANS.includes(entry.workspace)) {
        sceneWorld.panes.delete(pane);
        sceneWorld.workspaces.delete(entry.workspace);
      } else {
        entry.process.foreground = [entry.process.shell];
        entry.screen = '~/synthetic\n❯ ';
        entry.agent = false;
      }
    }
    updateState(dir, state => { delete state.sessions[SESSION]!.seats[SEAT]; });
    const before = readState(dir).sessions[SESSION]?.seats;
    const world = upWorld(sceneWorld);
    let readings = 0;
    world.sources.machine = () => ({ loadPerCore: gate === 'load' && readings++ > 0 ? 3.5 : 0.1,
      memoryFree: 62, diskFree: 120e9, swapTotal: 8e9, swapFree: 4e9, swapUsed: 4e9 });
    if (gate === 'budget') world.sources.seatBudget = () => ({ kind: 'refuse', why: 'synthetic budget refusal' });
    const io = testIo(root, { kind: 'owner' });
    expect(await runUp([SEAT], io, world.sources), io.out + io.err).toBe(1);
    expect(io.out + io.err).toContain(gate === 'load' ? 'load' : 'synthetic budget refusal');
    expect(world.closed).toEqual([]);
    expect(world.events).toEqual([]);
    expect(readState(dir).sessions[SESSION]?.seats).toEqual(before);
  });

  test('an orphan that changed since the plan is left, with why', async () => {
    const world = upWorld();
    const io = testIo(root, { kind: 'owner' });
    // The first close happens; by the second, the host names that pane for another seat.
    const close = world.sources.launch!.closeWorkspace;
    world.sources.launch!.closeWorkspace = (session, workspace) => {
      const done = close(session, workspace);
      const second = world.sources.agents(session)?.find((agent) => agent.pane === 'pane-orphan-2');
      if (second !== undefined) world.renamed('pane-orphan-2', 'someone');
      return done;
    };
    await runUp([], io, world.sources);
    expect(world.closed).toEqual(['ws-orphan-1']);
    expect(`${io.out}${io.err}`).toContain(`${SEAT}: its orphaned workspace ws-orphan-2 was left as it is: holds a pane (pane-orphan-2) not proven to be this seat's orphan`);
  });
});

describe("a seat whose record lost its pane", () => {
  test("team check names the seat's own pane for the re-attach, and the leftovers as orphans", () => {
    dropRecordedPane();
    const { out, lines, closed } = checkOn(lostRecordScene());
    expect(out).toContain(`difference: ${SEAT}: pane pane-live in workspace ws-live (${SEAT}) is the seat's pane, not recorded: it runs the seat's CLI in ${folder} while the seat's record names no live pane; never closed as an orphan`);
    expect(out).toContain(`  repair: team register ${SEAT} --pane pane-live re-attaches it`);
    expect(lines.map((line) => /orphaned pane (\S+)/.exec(line)?.[1])).toEqual(['pane-shell', 'pane-shared', 'pane-other']);
    expect(closed).toEqual([]);
  });

  test('team up never closes it', async () => {
    dropRecordedPane();
    const world = upWorld(lostRecordScene());
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, world.sources);
    expect(world.closed).not.toContain('ws-live');
  });

  test('team restart never closes it', async () => {
    dropRecordedPane();
    const world = restartWorld(lostRecordScene());
    const io = testIo(root, { kind: 'owner' });
    await runRestart([SEAT], io, world.sources);
    expect(world.closed).not.toContain('ws-live');
    expect(`${io.out}${io.err}`).not.toContain('its orphaned workspace ws-live');
  });
});

describe('team up after a host restart', () => {
  test("closes the seat-titled bare shells at an empty prompt in the team's places, and nothing else", async () => {
    const teamLobby = lobbyOf(home, root, { project: 'orphan-check', session: SESSION });
    const world = upWorld(rebootScene(teamLobby));
    const io = testIo(root, { kind: 'owner' });
    await runUp([], io, world.sources);
    const said = `${io.out}${io.err}`;
    expect(world.closed).toEqual(['ws-lobby', 'ws-seat-lobby', 'ws-root']);
    expect(said).toContain(`${SEAT}: its orphaned workspace ws-typed was left as it is: holds a pane (pane-typed) not proven to be an empty shell prompt`);
    for (const ws of ['ws-person', 'ws-foreign', 'ws-old', 'ws-lead']) expect(world.closed).not.toContain(ws);
  });
});

/** The `team restart` world: the restart lifecycle's own fakes, over the scene's host. */
function restartWorld(world: Scene = scene(null)): { sources: RestartSources; closed: string[]; events: string[] } {
  const { workspaces, panes } = world;
  const closed: string[] = [];
  const events: string[] = [];
  let shelled = false;
  let boxedText = claudeBox('');
  let created = 0;
  const agents = (): HerdrAgent[] => agentsOf(panes);
  const closeWorkspace = (_session: string, workspace: string): boolean => {
    events.push(`close:${workspace}`);
    closed.push(workspace);
    workspaces.delete(workspace);
    for (const [id, p] of panes) if (p.workspace === workspace) panes.delete(id);
    return true;
  };
  const downLaunch: DownLaunch = {
    typeText(_session, _pane, text) {
      boxedText = claudeBox(text);
      return true;
    },
    sendKey: () => true,
    pressEnter() {
      shelled = true;
      return true;
    },
    agentPanes: () => [...panes.keys()],
    closeWorkspace,
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    stopIo: stopIoFor(dir, { running: (pane) => !(pane === 'pane-old' && shelled), end: (pane) => { if (pane === 'pane-old') shelled = true; } }),
    sleep: async () => {},
    now: () => NOW,
  };
  const upLaunch: Launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace(_session, cwd, label) {
      created += 1;
      events.push(`create:${label}`);
      const pane = `pane-new-${created}`;
      const workspace = `ws-new-${created}`;
      workspaces.set(workspace, label);
      panes.set(pane, { workspace, name: null, cwd, process: { shell: 500, foreground: [500] }, screen: SONNET_IDLE, status: 'idle' });
      return { pane, workspace };
    },
    paneRun(_session, pane) {
      const slot = panes.get(pane);
      if (slot) slot.process = { shell: slot.process.shell, foreground: [901] };
      return slot !== undefined;
    },
    renameAgent(_session, pane, name) {
      const slot = panes.get(pane);
      if (slot) slot.name = name;
      return true;
    },
    closeWorkspace,
    agentPanes: () => [...panes.keys()],
    agents,
    workspacePanes: (_session, workspace) => [...panes.entries()].filter(([, p]) => p.workspace === workspace).map(([id]) => id),
    paneCwd: (_session, pane) => panes.get(pane)?.cwd ?? null,
    paneText: (_session, pane) => panes.get(pane)?.screen ?? SONNET_IDLE,
    typeText: () => true,
    pressEnter: () => true,
    agentStatus: () => 'idle',
    foreground: () => ['claude'],
    processInfo: (_session, pane) => panes.get(pane)?.process ?? null,
    sleep: async () => {},
    now: () => NOW,
  };
  const sources: RestartSources = {
    home,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents,
    workspaces: () => [...workspaces.entries()].map(([id, label]) => ({ id, label })),
    alive: () => true,
    screen: () => ({ kind: 'idle' }),
    screenText: () => boxedText,
    status: () => 'idle',
    foreground: (_session, pane) => (pane === 'pane-old' && shelled ? ['zsh'] : ['claude']),
    now: () => NOW,
    sleep: async () => {},
    launch: downLaunch,
    upLaunch,
    doctor: doctorOf(),
  };
  return { sources, closed, events };
}

describe('team restart closes the seat orphans before its launch', () => {
  test('closes exactly the two orphans before the new workspace, and none of the kept panes', async () => {
    const world = restartWorld();
    const io = testIo(root, { kind: 'owner' });
    await runRestart([SEAT], io, world.sources);
    const said = `${io.out}${io.err}`;
    for (const workspace of ORPHANS) expect(world.closed).toContain(workspace);
    for (const workspace of KEPT) expect(world.closed).not.toContain(workspace);
    // Its own recorded workspace is the restart's ordinary stop, never an orphan close.
    expect(said).not.toContain('its orphaned workspace ws-old');
    for (const workspace of ORPHANS) expect(said).toContain(`${SEAT}: its orphaned workspace ${workspace} was closed`);
    const created = world.events.findIndex((event) => event.startsWith('create:'));
    if (created >= 0) {
      for (const workspace of ORPHANS) expect(world.events.indexOf(`close:${workspace}`)).toBeLessThan(created);
    }
  });
});

for (const callerSession of ['other-session', SESSION, undefined]) {
  for (const dry of [true, false]) {
    test(`up orphan keep scope: ${callerSession ?? 'unknown session'}, ${dry ? 'dry' : 'live'}`, async () => {
      const world = upWorld();
      const io = testIo(root, { kind: 'owner' });
      io.env.HERDR_PANE_ID = 'pane-orphan-1';
      if (callerSession !== undefined) io.env.HERDR_SESSION = callerSession;
      await runUp(dry ? ['--dry-run'] : [], io, world.sources);
      const kept = callerSession !== 'other-session';
      if (dry) {
        expect(io.out.includes('workspace close ws-orphan-1')).toBe(!kept);
        expect(world.closed).toEqual([]);
      } else {
        expect(world.closed.includes('ws-orphan-1'), io.out + io.err).toBe(!kept);
      }
      if (dry) expect(io.out).toContain('workspace close ws-orphan-2');
      else expect(world.closed).toContain('ws-orphan-2');
    });
  }
}
