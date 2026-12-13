import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEntityOrchestrator } from '../src/bus/seats.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
import { sendHostedBlockedEpisodes } from '../src/commands/watch.ts';
import type { TeamFile } from '../src/file/types.ts';
import { setHerdrRun, type HerdrAgent, type HerdrWorkspace, type PaneProcesses } from '../src/herdr.ts';
import { runRestoreSweepForRoute } from '../src/launch/restore-sweep.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { readState } from '../src/state.ts';
import type { Machine } from '../src/watch/machine.ts';
import { newMemory } from '../src/watch/pass.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T02:10:00.000Z');
const AMPLE: Machine = {
  loadPerCore: 0.3, memoryFree: 60, diskFree: 200e9, swapTotal: 10e9, swapFree: 9e9, swapUsed: 1e9,
};
const SEAT_LABEL = 'reviewer-1 · writer';
const dirs: string[] = [];

afterEach(() => {
  setHerdrRun(null);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Extra = {
  agent: HerdrAgent;
  procs: PaneProcesses;
  fg: string[];
  cwd?: string;
  wsLabel?: string;
  member?: boolean;
};

type World = {
  home: string;
  root: string;
  stateDir: string;
  workspaces: HerdrWorkspace[];
  launch: Launch;
  runs: { pane: string; command: string }[];
  closes: string[];
  renames: string[];
  types: string[];
  kills: number[];
};

function teamYaml(root: string): string {
  return `format: 1
project: harbor
entity: acme
coordinator: lead
operator: lead
session: harbor
workspace:
  mode: shared
trust:
  - ~/.config/team/lobbies/acme
  - ${root}
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: writer
    name: scribe
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: writer
    name: reviewer-1
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;
}

function makeWorld(extras: Extra[]): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'restore-unrecorded-ind-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const stateDir = join(root, '.agents');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(stateDir, 'team.yaml'), teamYaml(root));
  writeFileSync(join(stateDir, 'team.state.json'), JSON.stringify({
    format: 1,
    sessions: {
      harbor: {
        seats: {
          lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1', cli: 'claude-code', launched: { shell: 100, cli: [101] } },
          scribe: { stage: 'ready', pane: 'pane-2', workspace: 'w2', cli: 'claude-code', launched: { shell: 200, cli: [201] } },
        },
        worktrees: {},
      },
    },
  }));
  const runs: World['runs'] = [];
  const closes: string[] = [];
  const renames: string[] = [];
  const types: string[] = [];
  const kills: number[] = [];
  const workspaces: HerdrWorkspace[] = [
    { id: 'w1', label: 'lead · coordinator' },
    { id: 'w2', label: 'scribe · writer' },
  ];
  const panesByWs = new Map<string, string[]>([['w1', ['pane-1']], ['w2', ['pane-2']]]);
  const agents: HerdrAgent[] = [];
  const procsByPane = new Map<string, PaneProcesses>([
    ['pane-1', { shell: 1100, foreground: [1100], foregroundNames: ['zsh'] }],
    ['pane-2', { shell: 1200, foreground: [1200], foregroundNames: ['zsh'] }],
  ]);
  const fgByPane = new Map<string, string[]>([['pane-1', ['zsh']], ['pane-2', ['zsh']]]);
  const cwdByPane = new Map<string, string>([['pane-1', root], ['pane-2', root]]);
  extras.forEach((extra, index) => {
    const ws = extra.agent.workspace;
    workspaces.push({ id: ws, label: extra.wsLabel ?? `extra-${index}` });
    panesByWs.set(ws, extra.member === false ? [`${ws}:other`] : [extra.agent.pane]);
    agents.push(extra.agent);
    procsByPane.set(extra.agent.pane, extra.procs);
    fgByPane.set(extra.agent.pane, extra.fg);
    cwdByPane.set(extra.agent.pane, extra.cwd ?? root);
  });
  let clock = NOW.getTime();
  const launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => null,
    paneRun: (_session: string, pane: string, command: string) => {
      runs.push({ pane, command });
      return true;
    },
    renameAgent: (_session: string, pane: string) => {
      renames.push(pane);
      return true;
    },
    closeWorkspace: (_session: string, workspace: string) => {
      closes.push(workspace);
      return true;
    },
    agentPanes: () => agents.map((agent) => agent.pane),
    agents: () => [...agents],
    workspacePanes: (_session: string, ws: string) => panesByWs.get(ws) ?? null,
    paneCwd: (_session: string, pane: string) => cwdByPane.get(pane) ?? null,
    paneText: (_session: string, pane: string) => {
      if (fgByPane.get(pane)?.[0] === 'zsh') return `${cwdByPane.get(pane) ?? root}\n❯`;
      return 'idle\n';
    },
    foreground: (_session: string, pane: string) => fgByPane.get(pane) ?? null,
    processInfo: (_session: string, pane: string) => procsByPane.get(pane) ?? null,
    typeText: (_session: string, pane: string, text: string) => {
      types.push(`${pane}:${text}`);
      return false;
    },
    pressEnter: (_session: string, pane: string) => {
      types.push(`${pane}:enter`);
      return false;
    },
    kill: (pid: number) => {
      kills.push(pid);
      return false;
    },
    sleep: async (ms: number) => { clock += ms; },
    now: () => new Date(clock),
  } as Launch;
  setHerdrRun(() => { throw new Error('a live terminal host was called'); });
  return { home, root, stateDir, workspaces, launch, runs, closes, renames, types, kills };
}

function sourcesOf(world: World): UpSources {
  const doc: DoctorSources = {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => NOW,
    home: world.home,
  };
  return {
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => world.launch.agents('harbor'),
    workspaces: () => [...world.workspaces],
    doctor: doc,
    launch: world.launch,
    machine: () => AMPLE,
    home: world.home,
    now: () => NOW,
    alive: () => false,
  };
}

function claudeExtra(pane: string, workspace: string, name: string | null, session?: string): Extra {
  return {
    agent: { name, agent: 'claude', pane, workspace, status: 'idle', cwd: null, ...(session === undefined ? {} : { session }) },
    procs: { shell: 600, foreground: [600, 601], foregroundNames: ['zsh', 'claude'] },
    fg: ['claude'],
  };
}

async function restore(world: World) {
  const outcome = await runRestoreSweepForRoute({
    home: world.home,
    root: world.root,
    sources: sourcesOf(world),
    channelDeps: { ensure: async () => ({ ok: true as const, status: 'unchanged' as const }) } as never,
  });
  const seats = readState(world.stateDir).sessions.harbor?.seats ?? {};
  return { outcome, seats };
}

function leftAlone(world: World, panes: string[], workspaces: string[]): void {
  for (const pane of panes) {
    expect(world.runs.some((run) => run.pane === pane), `ran ${pane}`).toBe(false);
    expect(world.renames, `renamed ${pane}`).not.toContain(pane);
    expect(world.types.some((line) => line.startsWith(`${pane}:`)), `typed ${pane}`).toBe(false);
  }
  for (const workspace of workspaces) expect(world.closes, `closed ${workspace}`).not.toContain(workspace);
  expect(world.kills).toEqual([]);
}

function notAdopted(seats: Record<string, { pane?: string }>, panes: string[]): void {
  for (const pane of panes) {
    expect(Object.values(seats).some((seat) => seat.pane === pane), pane).toBe(false);
  }
}

test('an unrecorded agent at a bare shell is left untouched and the cleanup sweep does not close it', async () => {
  const world = makeWorld([{
    agent: { name: 'reviewer-1', agent: null, pane: 'pane-6', workspace: 'w6', status: 'idle', cwd: null },
    procs: { shell: 600, foreground: [600], foregroundNames: ['zsh'] },
    fg: ['zsh'],
    wsLabel: SEAT_LABEL,
  }]);
  const held = await restore(world);
  expect(held.outcome.kind, JSON.stringify(held.outcome)).toBe('ran');
  if (held.outcome.kind === 'ran') expect(held.outcome.summary.line).toContain('pane-6');
  leftAlone(world, ['pane-6'], ['w6']);
  notAdopted(held.seats, ['pane-6']);
});

test('an unrecorded agent running the wrong CLI is left untouched and the cleanup sweep does not close it', async () => {
  const world = makeWorld([{
    agent: { name: 'reviewer-1', agent: 'codex', pane: 'pane-6', workspace: 'w6', status: 'idle', cwd: null },
    procs: { shell: 700, foreground: [700, 701], foregroundNames: ['zsh', 'codex'] },
    fg: ['codex'],
    wsLabel: 'extra',
  }]);
  const held = await restore(world);
  expect(held.outcome.kind, JSON.stringify(held.outcome)).toBe('ran');
  leftAlone(world, ['pane-6'], ['w6']);
  notAdopted(held.seats, ['pane-6']);
});

test('an unrecorded agent in another team workspace is left untouched and the cleanup sweep does not close it', async () => {
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'restore-other-team-')));
  dirs.push(other);
  const extra = claudeExtra('pane-6', 'w6', 'reviewer-1');
  extra.member = false;
  extra.cwd = other;
  extra.wsLabel = 'foreign · writer';
  const world = makeWorld([extra]);
  const held = await restore(world);
  expect(held.outcome.kind, JSON.stringify(held.outcome)).toBe('ran');
  leftAlone(world, ['pane-6'], ['w6']);
  notAdopted(held.seats, ['pane-6']);
});

test('two candidates for one seat are both left untouched and the cleanup sweep closes neither', async () => {
  const first = claudeExtra('pane-6', 'w6', 'reviewer-1');
  const second = claudeExtra('pane-7', 'w7', 'reviewer-1');
  second.procs = { shell: 800, foreground: [800, 801], foregroundNames: ['zsh', 'claude'] };
  first.wsLabel = SEAT_LABEL;
  second.wsLabel = SEAT_LABEL;
  const world = makeWorld([first, second]);
  const held = await restore(world);
  expect(held.outcome.kind, JSON.stringify(held.outcome)).toBe('ran');
  leftAlone(world, ['pane-6', 'pane-7'], ['w6', 'w7']);
  notAdopted(held.seats, ['pane-6', 'pane-7']);
});

test('a registry record that names another seat does not adopt the pane, and the cleanup sweep does not close it', async () => {
  const extra = claudeExtra('pane-6', 'w6', 'reviewer-1', 'ses-other-seat');
  extra.wsLabel = SEAT_LABEL;
  const world = makeWorld([extra]);
  registerAgent(world.home, {
    name: 'scribe',
    signing: { model: 'Claude Opus', version: '5.5', role: 'writer' },
    lab: 'anthropic',
    cli: 'claude-code',
    launcher: null,
    launch: 'claude --model claude-opus-5-5',
    reach: {
      team: teamIdOf(world.root),
      seat: 'scribe',
      session: 'harbor',
      pane: 'pane-6',
      address: null,
      agent_session: 'ses-other-seat',
    },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'owner',
  });
  const held = await restore(world);
  expect(held.outcome.kind, JSON.stringify(held.outcome)).toBe('ran');
  leftAlone(world, ['pane-6'], ['w6']);
  notAdopted(held.seats, ['pane-6']);
  expect(held.seats.scribe?.pane).not.toBe('pane-6');
});

test('a pane whose label names a declared seat but runs a different CLI is left untouched and the cleanup sweep does not close it', async () => {
  const world = makeWorld([{
    agent: { name: null, agent: 'codex', pane: 'pane-6', workspace: 'w6', status: 'idle', cwd: null },
    procs: { shell: 900, foreground: [900, 901], foregroundNames: ['zsh', 'codex'] },
    fg: ['codex'],
    wsLabel: SEAT_LABEL,
  }]);
  const held = await restore(world);
  expect(held.outcome.kind, JSON.stringify(held.outcome)).toBe('ran');
  if (held.outcome.kind === 'ran') expect(held.outcome.summary.line).toContain('unrecorded left untouched');
  leftAlone(world, ['pane-6'], ['w6']);
  notAdopted(held.seats, ['pane-6']);
});

test('plain up on a running team with an unrecorded agent is still refused and touches nothing', async () => {
  const world = makeWorld([claudeExtra('pane-6', 'w6', 'reviewer-1')]);
  const io = testIo(world.root, { kind: 'owner' });
  const code = await runUp([], io, sourcesOf(world));
  expect(code, `${io.out}${io.err}`).toBe(1);
  expect(io.err).toContain('never touches a running team');
  leftAlone(world, ['pane-6'], ['w6']);
  expect(world.runs).toEqual([]);
  expect(world.closes).toEqual([]);
});

type Sent = { seat: string; id: string; root: string; body: string };

function placeTeam(home: string, root: string, project: string, entity: string, session: string, seat: string): void {
  mkdirSync(root, { recursive: true });
  upsertTeam(home, teamIdOf(root), {
    root,
    project,
    entity,
    session,
    lifecycle: 'running',
    roster: [{ seat, agent: `a-${seat}`, role: 'coordinator', leads: true }],
  });
}

async function watchPasses(input: {
  home: string;
  root: string;
  memory: ReturnType<typeof newMemory>;
  reports: { key: string; text: string; to: string }[];
  times: string[];
  excerpt?: () => string | null;
}): Promise<Sent[]> {
  const sent: Sent[] = [];
  const team = { project: 'harbor', orchestrator: 'lead', session: 'harbor', entity: 'acme' } as TeamFile;
  for (const ts of input.times) {
    await sendHostedBlockedEpisodes(
      input.home,
      input.root,
      team,
      'harbor',
      input.reports,
      ts,
      new Set(),
      input.memory,
      join(input.root, '.agents'),
      () => new Date(ts),
      input.excerpt ?? (() => null),
      () => true,
      {
        send: async (target, body, id) => {
          sent.push({ seat: target.seat, id, root: target.root, body });
          if (target.seat === 'lead') return { ok: false, text: 'no pane' };
          return { ok: true, text: 'delivered' };
        },
      },
    );
  }
  return sent;
}

function watchHome(): { home: string; root: string; entityRoot: string; decoyRoot: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'restore-watch-ind-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'harbor');
  const entityRoot = join(base, 'acme');
  const decoyRoot = join(base, 'beta');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  return { home, root, entityRoot, decoyRoot };
}

test('a lead down for 3 watch passes sends one coordinator message, and a new episode sends another', async () => {
  const scene = watchHome();
  placeTeam(scene.home, scene.root, 'harbor', 'acme', 'harbor', 'lead');
  placeTeam(scene.home, scene.entityRoot, 'acme', 'acme', 'acme', 'coord');
  placeTeam(scene.home, scene.decoyRoot, 'acme', 'beta', 'beta', 'outsider');
  const found = readEntityOrchestrator(scene.home, teamIdOf(scene.root));
  expect(found?.seat).toBe('coord');
  expect(found?.root).toBe(scene.entityRoot);
  const memory = newMemory();
  memory.slots['seat-cant-work'] = { scribe: { since: Date.parse('2026-12-13T02:00:00Z'), open: true } };
  const reports = [{ key: 'cant-work:scribe', text: 'scribe: not delivered: no pane', to: 'lead' }];
  const first = await watchPasses({
    home: scene.home,
    root: scene.root,
    memory,
    reports,
    times: ['2026-12-13T02:05:00.000Z', '2026-12-13T02:06:00.000Z', '2026-12-13T02:07:00.000Z'],
  });
  const coord = first.filter((item) => item.seat === 'coord');
  expect(coord).toHaveLength(1);
  expect(coord[0]?.body).toContain('cannot be reached');
  expect(first.filter((item) => item.seat === 'outsider')).toEqual([]);
  expect(first.filter((item) => item.seat === 'lead')).toHaveLength(3);
  const episodes = memory.slots['seat-cant-work'] as Record<string, { since?: number; open?: boolean }>;
  episodes.scribe = { since: Date.parse('2026-12-13T03:00:00Z'), open: true };
  const second = await watchPasses({
    home: scene.home,
    root: scene.root,
    memory,
    reports,
    times: ['2026-12-13T03:05:00.000Z'],
  });
  const again = [...first, ...second].filter((item) => item.seat === 'coord');
  expect(again).toHaveLength(2);
  expect(again[0]?.id).not.toBe(again[1]?.id);
  expect([...first, ...second].filter((item) => item.seat === 'outsider')).toEqual([]);
});

test('a prompt alert to a down lead is sent to the coordinator once, and a new prompt episode sends another', async () => {
  const scene = watchHome();
  placeTeam(scene.home, scene.root, 'harbor', 'acme', 'harbor', 'lead');
  placeTeam(scene.home, scene.entityRoot, 'acme', 'acme', 'acme', 'coord');
  placeTeam(scene.home, scene.decoyRoot, 'acme', 'beta', 'beta', 'outsider');
  const memory = newMemory();
  const ts = '2026-12-13T02:08:00.000Z';
  const first = await watchPasses({
    home: scene.home,
    root: scene.root,
    memory,
    reports: [{ key: 'permission:scribe', text: 'scribe is at a permission prompt', to: 'lead' }],
    times: [ts, ts, ts],
    excerpt: () => 'Allow this tool?',
  });
  expect(first.filter((item) => item.seat === 'coord')).toHaveLength(1);
  expect(first.filter((item) => item.seat === 'outsider')).toEqual([]);
  expect(first.some((item) => item.seat === 'coord' && item.body.includes('Allow this tool?'))).toBe(true);
  const second = await watchPasses({
    home: scene.home,
    root: scene.root,
    memory,
    reports: [{ key: 'permission:scribe', text: 'scribe is at a later permission prompt', to: 'lead' }],
    times: [ts],
    excerpt: () => 'Allow the next tool?',
  });
  const coord = [...first, ...second].filter((item) => item.seat === 'coord');
  expect(coord).toHaveLength(2);
  expect(coord[0]?.id).not.toBe(coord[1]?.id);
  expect([...first, ...second].filter((item) => item.seat === 'outsider')).toEqual([]);
});

test('when the coordinator is the lead itself, a down lead is not sent a second copy', async () => {
  const scene = watchHome();
  placeTeam(scene.home, scene.root, 'acme', 'acme', 'harbor', 'lead');
  const found = readEntityOrchestrator(scene.home, teamIdOf(scene.root));
  expect(found).toEqual({ seat: 'lead', team: teamIdOf(scene.root), root: scene.root, session: 'harbor' });
  const memory = newMemory();
  memory.slots['seat-cant-work'] = { scribe: { since: Date.parse('2026-12-13T02:00:00Z'), open: true } };
  const sent = await watchPasses({
    home: scene.home,
    root: scene.root,
    memory,
    reports: [{ key: 'cant-work:scribe', text: 'scribe: not delivered: no pane', to: 'lead' }],
    times: ['2026-12-13T02:05:00.000Z', '2026-12-13T02:06:00.000Z', '2026-12-13T02:07:00.000Z'],
  });
  expect(sent.map((item) => item.seat)).toEqual(['lead', 'lead', 'lead']);
});

test('a coordinator registered in another entity is never sent', async () => {
  const scene = watchHome();
  placeTeam(scene.home, scene.root, 'harbor', 'acme', 'harbor', 'lead');
  placeTeam(scene.home, scene.decoyRoot, 'acme', 'beta', 'beta', 'outsider');
  expect(readEntityOrchestrator(scene.home, teamIdOf(scene.root))).toBeNull();
  const memory = newMemory();
  memory.slots['seat-cant-work'] = { scribe: { since: Date.parse('2026-12-13T02:00:00Z'), open: true } };
  const sent = await watchPasses({
    home: scene.home,
    root: scene.root,
    memory,
    reports: [{ key: 'cant-work:scribe', text: 'scribe: not delivered: no pane', to: 'lead' }],
    times: ['2026-12-13T02:05:00.000Z', '2026-12-13T02:06:00.000Z', '2026-12-13T02:07:00.000Z'],
  });
  expect(sent.every((item) => item.seat === 'lead')).toBe(true);
  expect(sent.filter((item) => item.seat === 'outsider')).toEqual([]);
  expect(sent.some((item) => item.root === scene.decoyRoot)).toBe(false);
});
