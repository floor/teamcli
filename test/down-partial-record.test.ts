// A partial `team down` leaves the record true: a team with anything still up stays running, the
// command names what is up and how to stop it, and only a complete stop records `stopped`.
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDown, seatsStillUp, stillUpLine, type DownLaunch, type DownSources } from '../src/commands/down.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import type { Step } from '../src/launch/plan.ts';
import { registerLaunch, type RegistryTeam } from '../src/registry/sync.ts';
import { getTeam, teamIdOf } from '../src/registry/teams.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { DOWN_OUTPUT_SCHEMA } from '../src/output/schema.ts';
import { assertMatchesOutputSchema } from './helpers/output.ts';
import { claudeBox, gitEnv, testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';

const NOW = new Date('2026-10-16T02:00:00Z');

const SEAT = (name: string, role: string, extra = ''): string => `  - role: ${role}
    name: ${name}
    label: ${name}
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
${extra}`;

function teamYaml(root: string): string {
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
${SEAT('lead', 'coordinator')}
${SEAT('worker', 'implementer')}`;
}

type Fixture = { root: string; home: string; file: string; dir: string };

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-down-partial-record-')));
  made.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  const file = join(dir, 'team.yaml');
  writeFileSync(file, teamYaml(root));
  return { root, home, file, dir };
}

function registryOf(fixture: Fixture, session?: string): RegistryTeam {
  const parsed = validateTeamFile(teamYaml(fixture.root), { home: fixture.home, root: fixture.root });
  if (!parsed.ok) throw new Error('fixture team does not validate');
  return { home: fixture.home, team: parsed.team, root: fixture.root, by: 'owner', ...(session ? { session } : {}) };
}

/** Both seats launched into `session`, as `up --session` would register them. */
function registerBoth(fixture: Fixture, session?: string): { lead: string; worker: string } {
  const input = registryOf(fixture, session);
  const seat = (name: string) => input.team.seats.find((item) => item.name === name)!;
  return {
    lead: (registerLaunch(input, seat('lead'), 'pane-lead') as { id: string }).id,
    worker: (registerLaunch(input, seat('worker'), 'pane-worker') as { id: string }).id,
  };
}

/** The state of a session whose two seats are ready, as `up` leaves it. */
function seedState(fixture: Fixture, session: string): void {
  updateState(fixture.dir, (state) => {
    const current = (state.sessions[session] ??= emptySession());
    current.launched_file = fixture.file;
    current.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'ws-lead' };
    current.seats.worker = { stage: 'ready', pane: 'pane-worker', workspace: 'ws-worker' };
  });
}

/** A running session of two idle seats; closing a workspace ends its seat. */
function downSources(fixture: Fixture): DownSources {
  const alive = new Set<string>(['lead', 'worker']);
  const shelled = new Set<string>();
  const boxes = new Map<string, string>();
  const listed = (): HerdrAgent[] => [...alive].map((name) => ({
    name, agent: 'claude-code', pane: `pane-${name}`, workspace: `ws-${name}`, status: 'idle', cwd: fixture.root,
  }));
  const launch: DownLaunch = {
    typeText: (_session, pane, text) => { boxes.set(pane, claudeBox(text)); return true; },
    sendKey: () => true,
    pressEnter: (_session, pane) => { shelled.add(pane); return true; },
    agentPanes: () => listed().map((agent) => agent.pane),
    closeWorkspace(_session, workspace) {
      alive.delete(workspace.replace('ws-', ''));
      return true;
    },
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    stopIo: stopIoFor(fixture.dir, { running: (pane) => !shelled.has(pane), end: (pane) => { shelled.add(pane); } }),
    sleep: async () => {},
    now: () => NOW,
  };
  return {
    home: fixture.home,
    sessionRunning: () => true,
    agents: () => listed(),
    alive: () => true,
    screen: () => ({ kind: 'idle' }),
    screenText: (_session, pane) => boxes.get(pane) ?? claudeBox(''),
    status: () => 'idle',
    foreground: (_session, pane) => (shelled.has(pane) ? ['zsh'] : ['claude']),
    now: () => NOW,
    sleep: async () => {},
    launch,
  };
}

const owner = { kind: 'owner' } as const;

/** The worker reads as busy on every look, so the run leaves it. */
function workerBusy(fixture: Fixture): DownSources {
  const sources = downSources(fixture);
  return {
    ...sources,
    screen: (session, pane, cli) => (pane === 'pane-worker' ? { kind: 'working' } : sources.screen(session, pane, cli)),
    status: (session, pane) => (pane === 'pane-worker' ? 'working' : sources.status(session, pane)),
    agents: (...args) => sources.agents(...args)?.map((agent) => (agent.name === 'worker' ? { ...agent, status: 'working' as const } : agent)) ?? null,
  };
}

describe('what a team down records', () => {
  test('a seat left working keeps the team running, and the command names it and the way out', async () => {
    const fixture = makeFixture();
    registerBoth(fixture, 'alternate');
    seedState(fixture, 'alternate');
    const io = testIo(fixture.root, owner);

    expect(await runDown(['--session', 'alternate'], io, workerBusy(fixture))).toBe(0);

    expect(getTeam(fixture.home, teamIdOf(fixture.root))?.lifecycle).toBe('running');
    expect(io.out).toContain('team acme: not stopped, it stays running. Still up: worker.');
    expect(io.out).toContain('team down --wait');
    expect(io.out).toContain('team down --abandon');
    expect(readState(fixture.dir).sessions.alternate?.seats.worker).toBeDefined();
    expect(readState(fixture.dir).sessions.alternate?.seats.lead).toBeUndefined();
  });

  test('the json document is partial and lists the seats still up', async () => {
    const fixture = makeFixture();
    registerBoth(fixture, 'alternate');
    seedState(fixture, 'alternate');
    const io = testIo(fixture.root, owner);

    expect(await runDown(['--session', 'alternate', '--json'], io, workerBusy(fixture))).toBe(0);

    const doc = assertMatchesOutputSchema<{ status: string; still_running?: string[]; action_summary: string }>(io.out, DOWN_OUTPUT_SCHEMA);
    expect(doc.status).toBe('partial');
    expect(doc.still_running).toEqual(['worker']);
    expect(doc.action_summary).toContain('Still up: worker.');
    expect(getTeam(fixture.home, teamIdOf(fixture.root))?.lifecycle).toBe('running');
  });

  test('a complete stop records stopped and says nothing is still up', async () => {
    const fixture = makeFixture();
    registerBoth(fixture, 'alternate');
    seedState(fixture, 'alternate');
    const io = testIo(fixture.root, owner);

    expect(await runDown(['--session', 'alternate', '--json'], io, downSources(fixture))).toBe(0);

    const doc = assertMatchesOutputSchema<{ status: string; still_running?: string[] }>(io.out, DOWN_OUTPUT_SCHEMA);
    expect(doc.status).toBe('stopped');
    expect(doc.still_running).toBeUndefined();
    expect(getTeam(fixture.home, teamIdOf(fixture.root))?.lifecycle).toBe('stopped');
  });

  test('a session the host would not stop keeps the team running', async () => {
    const fixture = makeFixture();
    registerBoth(fixture, 'alternate');
    seedState(fixture, 'alternate');
    const sources = downSources(fixture);
    const io = testIo(fixture.root, owner);

    const code = await runDown(['--session', 'alternate'], io, { ...sources, launch: { ...sources.launch, stopSession: () => false } as DownLaunch });

    expect(code).toBe(0);
    expect(getTeam(fixture.home, teamIdOf(fixture.root))?.lifecycle).toBe('running');
    expect(io.out).toContain('Its session is still up.');
  });
});

describe('a team with a person\'s pane', () => {
  const withHuman = (root: string): string => `${teamYaml(root)}  - role: implementer
    name: ada
    label: ada
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    human: true
`;

  /** The two agents stop as usual; the person's pane stays listed on every look. */
  function withPerson(fixture: Fixture): DownSources {
    const sources = downSources(fixture);
    const person: HerdrAgent = { name: 'ada', agent: 'claude-code', pane: 'pane-ada', workspace: 'ws-ada', status: 'idle', cwd: fixture.root };
    return {
      ...sources,
      agents: (...args) => [...(sources.agents(...args) ?? []), person],
      launch: { ...sources.launch!, agentPanes: (session) => [...(sources.launch!.agentPanes(session) ?? []), 'pane-ada'] },
    };
  }

  test('a complete stop records stopped, and the pane is said to be theirs', async () => {
    const fixture = makeFixture();
    writeFileSync(fixture.file, withHuman(fixture.root));
    registerBoth(fixture, 'alternate');
    seedState(fixture, 'alternate');
    const io = testIo(fixture.root, owner);

    expect(await runDown(['--session', 'alternate'], io, withPerson(fixture))).toBe(0);

    expect(getTeam(fixture.home, teamIdOf(fixture.root))?.lifecycle).toBe('stopped');
    expect(io.out).toContain("team acme: stopped. A person's pane (ada) stays up; it is theirs to close.");
    expect(io.out).not.toContain('not stopped, it stays running');
  });

  test('a seat still working keeps the team running, with the person\'s pane named too', async () => {
    const fixture = makeFixture();
    writeFileSync(fixture.file, withHuman(fixture.root));
    registerBoth(fixture, 'alternate');
    seedState(fixture, 'alternate');
    const busy = workerBusy(fixture);
    const person: HerdrAgent = { name: 'ada', agent: 'claude-code', pane: 'pane-ada', workspace: 'ws-ada', status: 'idle', cwd: fixture.root };
    const io = testIo(fixture.root, owner);

    expect(await runDown(['--session', 'alternate'], io, { ...busy, agents: (...args) => [...(busy.agents(...args) ?? []), person] })).toBe(0);

    expect(getTeam(fixture.home, teamIdOf(fixture.root))?.lifecycle).toBe('running');
    expect(io.out).toContain('not stopped, it stays running. Still up: worker, ada.');
    expect(io.out).toContain("A person's pane (ada) is theirs to close.");
  });
});

describe('the words and the reading of what is still up', () => {
  const seats = [{ name: 'lead' }, { name: 'worker' }, { name: 'human' }];
  const close = (seat: string): Step => ({ kind: 'run', argv: ['x'], do: { do: 'close', seat, workspace: `ws-${seat}` } });

  test('a seat the plan skipped, or whose record survived its stop, is still up', () => {
    const plan: Step[] = [close('lead'), close('worker'), { kind: 'skip', text: 'human: left running' }];
    expect(seatsStillUp(plan, seats, () => false)).toEqual(['human']);
    expect(seatsStillUp(plan, seats, (name) => name === 'worker')).toEqual(['worker', 'human']);
    expect(seatsStillUp([close('lead'), close('worker'), close('human')], seats, () => false)).toEqual([]);
  });

  test('the line names agents the team does not know, and a person\'s pane as theirs', () => {
    expect(stillUpLine('acme', [], [], 2)).toContain('Still up: 2 agents this team does not name.');
    const human = stillUpLine('acme', ['ada'], ['ada'], 0);
    expect(human).toContain("A person's pane (ada) is theirs to close.");
    expect(human).not.toContain('--abandon');
    expect(stillUpLine('acme', [], [], 0)).toContain('Run `team down` again.');
  });
});
