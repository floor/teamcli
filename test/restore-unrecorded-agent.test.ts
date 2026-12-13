import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
import { setHerdrRun, type HerdrAgent, type HerdrWorkspace, type PaneProcesses } from '../src/herdr.ts';
import { runRestoreSweepForRoute } from '../src/launch/restore-sweep.ts';
import { readState } from '../src/state.ts';
import type { Machine } from '../src/watch/machine.ts';
import { CLAUDE_IDLE, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T01:30:00Z');
const AMPLE: Machine = {
  loadPerCore: 0.3, memoryFree: 60, diskFree: 200e9, swapTotal: 10e9, swapFree: 9e9, swapUsed: 1e9,
};

let base: string;
let root: string;
let home: string;
let stateDir: string;
let teamFile: string;

function teamYaml(reviewerCli = 'claude-code'): string {
  const reviewerLaunch = reviewerCli === 'codex'
    ? 'codex -m gpt-6.1-sol --no-alt-screen'
    : 'claude --model claude-opus-5-5';
  const reviewerVendor = reviewerCli === 'codex' ? 'openai' : 'anthropic';
  const reviewerModel = reviewerCli === 'codex' ? 'GPT Sol' : 'Claude Opus';
  const reviewerVersion = reviewerCli === 'codex' ? '6.1' : '5.5';
  return `format: 1
project: market
entity: acme
coordinator: lead
operator: lead
session: market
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
    name: writer-1
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: reviewer
    name: reviewer-1
    cli: ${reviewerCli}
    vendor: ${reviewerVendor}
    model: ${reviewerModel}
    version: "${reviewerVersion}"
    launch: ${reviewerLaunch}
`;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'team-restore-unrecorded-')));
  root = join(base, 'repo');
  home = join(base, 'home');
  stateDir = join(root, '.agents');
  teamFile = join(stateDir, 'team.yaml');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(teamFile, teamYaml());
  // State records lead (w1:p1) and writer-1 (w2:p1) from before reboot, omitting reviewer-1.
  writeFileSync(
    join(stateDir, 'team.state.json'),
    JSON.stringify({
      format: 1,
      sessions: {
        market: {
          seats: {
            lead: { stage: 'ready', pane: 'w1:p1', workspace: 'w1', cli: 'claude-code', launched: { shell: 100, cli: [101] } },
            'writer-1': { stage: 'ready', pane: 'w2:p1', workspace: 'w2', cli: 'claude-code', launched: { shell: 200, cli: [201] } },
          },
          worktrees: {},
        },
      },
    }),
  );
});

afterEach(() => {
  setHerdrRun(null);
  rmSync(base, { recursive: true, force: true });
});

type FakeWorld = {
  launch: Launch;
  creates: string[];
  runs: { pane: string; command: string }[];
  closes: string[];
  workspaces: HerdrWorkspace[];
  panesByWs: Map<string, string[]>;
  agents: HerdrAgent[];
  procsByPane: Map<string, PaneProcesses>;
  fgByPane: Map<string, string[]>;
  cwdByPane: Map<string, string>;
};

function makeWorld(unrecorded: {
  agent: HerdrAgent;
  procs: PaneProcesses;
  fg: string[];
  cwd?: string;
  wsLabel?: string;
}): FakeWorld {
  let clock = NOW.getTime();
  let nextWs = 10;
  const workspaces: HerdrWorkspace[] = [
    { id: 'w1', label: 'lead' },
    { id: 'w2', label: 'writer-1' },
    { id: unrecorded.agent.workspace, label: unrecorded.wsLabel ?? 'extra' },
  ];
  const panesByWs = new Map<string, string[]>([
    ['w1', ['w1:p1']],
    ['w2', ['w2:p1']],
    [unrecorded.agent.workspace, [unrecorded.agent.pane]],
  ]);
  // After reboot: w1:p1 and w2:p1 are bare zsh shells (no CLI); only the unrecorded agent runs.
  const agents: HerdrAgent[] = [unrecorded.agent];
  const procsByPane = new Map<string, PaneProcesses>([
    ['w1:p1', { shell: 1100, foreground: [1100], foregroundNames: ['zsh'] }],
    ['w2:p1', { shell: 1200, foreground: [1200], foregroundNames: ['zsh'] }],
    [unrecorded.agent.pane, unrecorded.procs],
  ]);
  const fgByPane = new Map<string, string[]>([
    ['w1:p1', ['zsh']],
    ['w2:p1', ['zsh']],
    [unrecorded.agent.pane, unrecorded.fg],
  ]);
  const cwdByPane = new Map<string, string>([
    ['w1:p1', root],
    ['w2:p1', root],
    ...(unrecorded.cwd === undefined ? [] : [[unrecorded.agent.pane, unrecorded.cwd] as const]),
  ]);
  const world: FakeWorld = {
    launch: {} as Launch,
    creates: [],
    runs: [],
    closes: [],
    workspaces,
    panesByWs,
    agents,
    procsByPane,
    fgByPane,
    cwdByPane,
  };
  let nextPid = 2000;
  world.launch = {
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace(_session, cwd, label) {
      const ws = `w${nextWs++}`;
      const pane = `${ws}:p1`;
      world.creates.push(label);
      world.workspaces.push({ id: ws, label });
      world.panesByWs.set(ws, [pane]);
      world.procsByPane.set(pane, { shell: nextPid++, foreground: [nextPid - 1] });
      world.fgByPane.set(pane, ['zsh']);
      world.cwdByPane.set(pane, cwd);
      return { pane, workspace: ws };
    },
    paneRun(_session, pane, command) {
      world.runs.push({ pane, command });
      const sh = world.procsByPane.get(pane)?.shell ?? nextPid++;
      const cliPid = nextPid++;
      world.procsByPane.set(pane, { shell: sh, foreground: [sh, cliPid] });
      world.fgByPane.set(pane, ['claude']);
      const ws = pane.split(':')[0]!;
      if (!world.agents.some((a) => a.pane === pane)) {
        world.agents.push({ name: null, agent: 'claude', pane, workspace: ws, status: 'idle', cwd: null });
      }
      return true;
    },
    renameAgent(_session, pane, name) {
      const found = world.agents.find((a) => a.pane === pane);
      if (found) found.name = name;
      return true;
    },
    closeWorkspace(_session, workspace) {
      world.closes.push(workspace);
      return true;
    },
    agentPanes: () => world.agents.map((a) => a.pane),
    agents: () => [...world.agents],
    workspacePanes: (_session, ws) => world.panesByWs.get(ws) ?? null,
    paneCwd: (_session, pane) => world.cwdByPane.get(pane) ?? null,
    paneText: (_session, pane) => (world.fgByPane.get(pane)?.[0] === 'zsh' ? `${world.cwdByPane.get(pane) ?? root}\n❯` : CLAUDE_IDLE),
    foreground: (_session, pane) => world.fgByPane.get(pane) ?? null,
    processInfo: (_session, pane) => world.procsByPane.get(pane) ?? null,
    sleep: async (ms) => { clock += ms; },
    now: () => new Date(clock),
  };
  return world;
}

function makeSources(world: FakeWorld): UpSources {
  const doc: DoctorSources = {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now: () => NOW,
    home,
  };
  return {
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => [...world.agents],
    workspaces: () => [...world.workspaces],
    doctor: doc,
    launch: world.launch,
    machine: () => AMPLE,
    home,
    now: () => NOW,
  };
}

describe('boot restore with an unrecorded running agent', () => {
  test('unproven unrecorded agent does not block restore of other seats; it is named and left untouched', async () => {
    const world = makeWorld({
      agent: { name: null, agent: 'claude', pane: 'w6:p1', workspace: 'w6', status: 'idle', cwd: null },
      procs: { shell: 600, foreground: [600, 601] },
      fg: ['claude'],
      wsLabel: 'reviewer-1',
    });

    const outcome = await runRestoreSweepForRoute({
      home,
      root,
      session: 'market',
      sources: makeSources(world),
      channelDeps: {
        ensure: async () => ({ ok: true as const, status: 'unchanged' as const }),
      } as never,
    });

    expect(outcome.kind, JSON.stringify(outcome)).toBe('ran');
    if (outcome.kind !== 'ran') return;
    // The other declared seats were restored (lead and writer-1 relaunched; reviewer-1 launched).
    expect(world.runs.length, outcome.summary.line).toBeGreaterThanOrEqual(2);
    // The unrecorded agent at w6:p1 was NEVER killed and NEVER typed into.
    expect(world.closes).not.toContain('w6');
    expect(world.runs.some((r) => r.pane === 'w6:p1')).toBe(false);
    // And it is named in the restore result summary.
    expect(outcome.summary.line).toContain('w6:p1');
    // And state does NOT adopt w6:p1.
    const state = readState(stateDir).sessions.market?.seats ?? {};
    expect(Object.values(state).some((s) => s.pane === 'w6:p1')).toBe(false);
  });

  test('proven unrecorded agent matching a declared seat (pane, process, CLI) is adopted without relaunching or touching it', async () => {
    const world = makeWorld({
      agent: { name: 'reviewer-1', agent: 'claude', pane: 'w6:p1', workspace: 'w6', status: 'idle', cwd: null },
      procs: { shell: 600, foreground: [600, 601] },
      fg: ['claude'],
      wsLabel: 'reviewer-1',
    });

    const outcome = await runRestoreSweepForRoute({
      home,
      root,
      session: 'market',
      sources: makeSources(world),
      channelDeps: {
        ensure: async () => ({ ok: true as const, status: 'unchanged' as const }),
      } as never,
    });

    expect(outcome.kind, JSON.stringify(outcome)).toBe('ran');
    if (outcome.kind !== 'ran') return;
    // w6:p1 was never killed and never typed into.
    expect(world.closes).not.toContain('w6');
    expect(world.runs.some((r) => r.pane === 'w6:p1')).toBe(false);
    // reviewer-1 was adopted in place in team.state.json at w6:p1!
    const state = readState(stateDir).sessions.market?.seats ?? {};
    expect(state['reviewer-1']).toMatchObject({ stage: 'ready', pane: 'w6:p1', workspace: 'w6' });
    // lead and writer-1 were restored.
    expect(state.lead?.stage).toBe('ready');
    expect(state['writer-1']?.stage).toBe('ready');
  });

  test('unrecorded agent whose CLI does not match the declared seat is NOT adopted and is left untouched', async () => {
    writeFileSync(teamFile, teamYaml('codex'));
    const world = makeWorld({
      agent: { name: 'reviewer-1', agent: 'claude', pane: 'w6:p1', workspace: 'w6', status: 'idle', cwd: null },
      procs: { shell: 600, foreground: [600, 601] },
      fg: ['claude'],
      wsLabel: 'reviewer-1',
    });

    const outcome = await runRestoreSweepForRoute({
      home,
      root,
      session: 'market',
      sources: makeSources(world),
      channelDeps: {
        ensure: async () => ({ ok: true as const, status: 'unchanged' as const }),
      } as never,
    });

    expect(outcome.kind, JSON.stringify(outcome)).toBe('ran');
    if (outcome.kind !== 'ran') return;
    expect(world.closes).not.toContain('w6');
    expect(world.runs.some((r) => r.pane === 'w6:p1')).toBe(false);
    expect(outcome.summary.line).toContain('w6:p1');
    const state = readState(stateDir).sessions.market?.seats ?? {};
    expect(state['reviewer-1']?.pane).not.toBe('w6:p1');
  });

  test('normal team up (non-restore) still refuses on an unrecorded running agent', async () => {
    const world = makeWorld({
      agent: { name: null, agent: 'claude', pane: 'w6:p1', workspace: 'w6', status: 'idle', cwd: null },
      procs: { shell: 600, foreground: [600, 601] },
      fg: ['claude'],
    });
    const io = testIo(root, { kind: 'owner' });
    const code = await runUp([], io, makeSources(world));
    expect(code).toBe(1);
    expect(io.err).toContain("this file's state doesn't record: `up` never touches a running team");
  });
});
