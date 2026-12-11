// P1.4: Placed lead may run `--abandon` on its own team's non-owner, non-orchestrator seats
// when `leads.authority` is `own-team` (default). The orchestrator seat, human/owner panes,
// non-lead callers, `leads.authority: owner-asks`, and `team down --abandon` stay refused.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRemove, type RemoveSources } from '../src/commands/remove.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import { runDown, type DownSources } from '../src/commands/down.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { CLAUDE_IDLE, testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T18:45:00Z');
const SESSION = 'abandon-team';

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-abandon-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  keyOf(home);

  const file = join(root, '.agents', 'team.yaml');
  writeFileSync(
    file,
    `format: 1
project: ${SESSION}
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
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
  - name: owner-pane
    role: owner
    human: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
  - name: worker-2
    role: reviewer
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
`,
  );

  // Record placed panes for lead, owner-pane, worker, worker-2
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        [SESSION]: {
          worktrees: {},
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
            'owner-pane': { stage: 'ready', pane: 'pane-2', workspace: 'w2' },
            worker: { stage: 'ready', pane: 'pane-3', workspace: 'w3' },
            'worker-2': { stage: 'ready', pane: 'pane-4', workspace: 'w4' },
          },
        },
      },
    }, null, 2)}\n`,
  );

  return { home, root, file };
}

function makeRemoveSources(home: string) {
  const closed: string[] = [];
  const typed: string[] = [];
  const sources: RemoveSources = {
    home,
    now: () => NOW,
    sessionRunning: () => true,
    alive: () => true,
    status: () => null,
    agents: () => [
      { name: 'lead', agent: 'claude', cwd: '.', pane: 'pane-1', workspace: 'w1', status: 'idle' },
      { name: 'owner-pane', agent: 'claude', cwd: '.', pane: 'pane-2', workspace: 'w2', status: 'idle' },
      { name: 'worker', agent: 'claude', cwd: '.', pane: 'pane-3', workspace: 'w3', status: 'busy' },
      { name: 'worker-2', agent: 'claude', cwd: '.', pane: 'pane-4', workspace: 'w4', status: 'idle' },
    ],
    screen: () => ({ kind: 'working' }),
    screenText: () => '',
    foreground: () => ['claude'],
    launch: {
      typeText: (_s, _p, line) => { typed.push(line); return true; },
      sendKey: () => true,
      pressEnter: () => true,
      agentPanes: () => ['pane-3'],
      closeWorkspace: (_s, ws) => { closed.push(ws); return true; },
      stopSession: () => false,
      deleteSession: () => false,
      kill: () => false,
      sleep: async () => {},
      now: () => NOW,
    },
  };
  return { sources, closed, typed };
}

const leadCaller = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: SESSION };
const workerCaller = { kind: 'seat' as const, name: 'worker-2', pane: 'pane-4', session: SESSION };

describe('Lead --abandon on own team non-owner seats (P1.4)', () => {
  test('placed lead can abandon a stuck non-owner, non-orchestrator seat on its own team', async () => {
    const { home, root, file } = fixtureWorld();
    const { sources, closed } = makeRemoveSources(home);
    const io = testIo(root, leadCaller);

    const code = await runRemove(['worker', '--abandon'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(closed).toEqual(['w3']);
    expect(readFileSync(file, 'utf8')).not.toContain('name: worker\n');
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('admitted as lead');
  });

  test('placed lead is still refused abandoning the orchestrator seat, a human/owner pane, or when leads.authority is owner-asks', async () => {
    const { home, root, file } = fixtureWorld();
    const { sources, closed } = makeRemoveSources(home);
    const before = readFileSync(file, 'utf8');

    // Orchestrator stays owner-only
    const orchIo = testIo(root, leadCaller);
    expect(await runRemove(['lead', '--abandon'], orchIo, sources)).toBe(1);
    expect(orchIo.err).toContain('only the owner abandons a seat');

    // Human / owner pane stays owner-only
    const humanIo = testIo(root, leadCaller);
    expect(await runRemove(['owner-pane', '--abandon'], humanIo, sources)).toBe(1);
    expect(humanIo.err).toContain('only the owner abandons a seat');

    // Non-lead seat stays refused
    const nonLeadIo = testIo(root, workerCaller);
    expect(await runRemove(['worker', '--abandon'], nonLeadIo, sources)).toBe(1);

    // Explicit `leads.authority: owner-asks` refuses lead abandon
    expect(
      writePolicySet(home, {
        level: 'team',
        target: teamIdOf(root),
        teamRoot: root,
        name: 'leads.authority',
        value: 'owner-asks',
      }, { now: NOW }).ok,
    ).toBe(true);
    const asksIo = testIo(root, leadCaller);
    const beforeAsks = readFileSync(file, 'utf8');
    expect(await runRemove(['worker', '--abandon'], asksIo, sources)).toBe(1);
    expect(asksIo.err).toContain('only the owner abandons a seat');

    expect(closed).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(beforeAsks);
  });

  test('team down --abandon remains strictly owner-only for a placed lead', async () => {
    const { home, root } = fixtureWorld();
    const io = testIo(root, leadCaller);
    const downSources: DownSources = {
      home,
      now: () => NOW,
      sessionRunning: () => true,
      agents: () => [{ name: 'lead', agent: 'claude', cwd: '.', pane: 'pane-1', workspace: 'w1', status: 'idle' }],
      alive: () => true,
      screen: () => ({ kind: 'idle' }),
      screenText: () => '',
      status: () => null,
      foreground: () => ['claude'],
      launch: {
        typeText: () => true,
        sendKey: () => true,
        pressEnter: () => true,
        agentPanes: () => [],
        closeWorkspace: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => false,
        sleep: async () => {},
        now: () => NOW,
      },
    };
    const code = await runDown(['--abandon'], io, downSources);
    expect(code).toBe(1);
    expect(io.err).toContain('only the owner abandons a team');
  });

  test('restart --abandon admits placed lead on own worker under own-team and refuses orchestrator, human pane, non-lead, another team caller, and owner-asks', async () => {
    const { home, root } = fixtureWorld();
    const makeRestartSources = (): RestartSources => ({
      home,
      now: () => NOW,
      standing: () => ({ kind: 'none' }),
      sessionRunning: () => true,
      sessionState: () => 'running',
      alive: () => true,
      status: () => 'blocked',
      screen: () => ({ kind: 'permission' }),
      screenText: () => CLAUDE_IDLE,
      foreground: () => ['claude'],
      agents: () => [
        { name: 'lead', agent: 'claude', cwd: root, pane: 'pane-1', workspace: 'w1', status: 'idle' },
        { name: 'owner-pane', agent: 'claude', cwd: root, pane: 'pane-2', workspace: 'w2', status: 'idle' },
        { name: 'worker', agent: 'claude', cwd: root, pane: 'pane-3', workspace: 'w3', status: 'blocked' },
        { name: 'worker-2', agent: 'claude', cwd: root, pane: 'pane-4', workspace: 'w4', status: 'idle' },
      ],
      workspaces: () => [
        { id: 'w1', label: 'lead' },
        { id: 'w2', label: 'owner-pane' },
        { id: 'w3', label: 'worker' },
        { id: 'w4', label: 'worker-2' },
      ],
      doctor: {
        onPath: () => true,
        home,
        version: () => '2.0.0',
        loggedIn: () => true,
        herdrVersion: () => '0.5.0',
        sessionRunning: () => true,
        now: () => NOW,
      },
      upLaunch: {
        startServer: () => true,
        sessionUp: () => true,
        sessionState: () => 'running',
        createWorkspace: () => ({ pane: 'pane-9', workspace: 'w9' }),
        paneRun: () => true,
        renameAgent: () => true,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agentPanes: () => [],
        agents: () => [],
        paneText: () => CLAUDE_IDLE,
        foreground: () => ['claude'],
        sleep: async () => {},
        now: () => NOW,
      },
    });
    const sources = makeRestartSources();

    // Placed lead on own team worker succeeds (--dry-run) under own-team
    const okIo = testIo(root, leadCaller);
    expect(await runRestart(['worker', '--abandon', '--dry-run'], okIo, sources), `${okIo.out}\n${okIo.err}`).toBe(0);

    // Orchestrator stays refused
    const orchIo = testIo(root, leadCaller);
    expect(await runRestart(['lead', '--abandon', '--dry-run'], orchIo, sources)).toBe(1);

    // Human / owner pane stays refused
    const humanIo = testIo(root, leadCaller);
    expect(await runRestart(['owner-pane', '--abandon', '--dry-run'], humanIo, sources)).toBe(1);

    // Non-lead caller stays refused
    const nonLeadIo = testIo(root, workerCaller);
    expect(await runRestart(['worker', '--abandon', '--dry-run'], nonLeadIo, sources)).toBe(1);

    // Another team's lead (different session/pane) stays refused
    const otherTeamLead = { kind: 'seat' as const, name: 'lead', pane: 'other:p1', session: 'other-team' };
    const otherTeamIo = testIo(root, otherTeamLead);
    expect(await runRestart(['worker', '--abandon', '--dry-run'], otherTeamIo, sources)).toBe(1);

    // Explicit `leads.authority: owner-asks` refuses lead restart --abandon
    expect(
      writePolicySet(home, {
        level: 'team',
        target: teamIdOf(root),
        teamRoot: root,
        name: 'leads.authority',
        value: 'owner-asks',
      }, { now: NOW }).ok,
    ).toBe(true);
    const asksIo = testIo(root, leadCaller);
    expect(await runRestart(['worker', '--abandon', '--dry-run'], asksIo, sources)).toBe(1);
    expect(asksIo.err).toContain('owner-asks');
  });

  test('abandoning a distinct operator seat writes the abandon audit log line', async () => {
    const { home, root, file } = fixtureWorld();
    writeFileSync(file, readFileSync(file, 'utf8').replace('operator: lead', 'operator: worker'));
    const { sources, closed } = makeRemoveSources(home);
    const io = testIo(root, leadCaller);

    const code = await runRemove(['worker', '--keep', '--abandon'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(closed).toEqual(['w3']);
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('admitted as lead');
  });
});
