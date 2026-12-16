import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDown, type DownLaunch, type DownSources } from '../src/commands/down.ts';
import { readState, updateState, emptySession } from '../src/state.ts';
import { getTeam, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { claudeBox, testIo } from './helpers.ts';
import { stopIoFor } from './helpers/stop-io.ts';
import { readScreen } from '../src/watch/screen.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { realSources as realUpSources } from '../src/commands/up.ts';
import { runSelfRestarts, selfRestartPath } from '../src/launch/self-restart.ts';
import { planTeamRebootRestore } from '../src/daemon/restore/reboot-restore.ts';
import { runRemove } from '../src/commands/remove.ts';
import { runApprove } from '../src/approve/command.ts';
import type { Caller } from '../src/caller.ts';

const bases: string[] = [];
afterEach(() => { for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true }); });
const NOW = new Date('2026-12-13T16:00:00Z');

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'down-seat-'))); bases.push(base);
  const root = join(base, 'repo'); const home = join(base, 'home'); const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true }); mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const text = `format: 1
project: acme
session: acme-dev
coordinator: chief
operator: chief
workspace:
  mode: shared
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
`;
  const file = join(dir, 'team.yaml'); writeFileSync(file, text);
  upsertTeam(home, teamIdOf(root), { project: 'acme', root, session: 'acme-dev', lifecycle: 'running' });
  updateState(dir, (state) => {
    const current = state.sessions['acme-dev'] = emptySession();
    for (const [i, name] of ['chief', 'worker'].entries()) current.seats[name] = {
      stage: 'ready', pane: `pane-${name}`, workspace: `ws-${name}`, agent_session: `conversation-${name}`,
      launched: { shell: 100 + i * 10, cli: [101 + i * 10] },
    };
    current.watch = { pane: 'watch-pane', workspace: 'watch-space', heartbeat: NOW.toISOString() };
    current.bus = { pane: 'bus-pane', workspace: 'bus-space', started: NOW.toISOString() };
  });
  const ended = new Set<string>(); const closed: string[] = []; const signals: string[] = [];
  let sessionStops = 0;
  let draft = '';
  const launch: DownLaunch = {
    typeText: () => { throw new Error('stop never types'); }, sendKey: () => { throw new Error('stop never types'); }, pressEnter: () => false,
    agentPanes: () => ['pane-chief', 'pane-worker'].filter((pane) => !ended.has(pane)),
    closeWorkspace: (_session, workspace) => { closed.push(workspace); return true; },
    stopSession: () => { sessionStops++; return true; }, deleteSession: () => { throw new Error('seat stop must not delete its session'); }, kill: () => { throw new Error('must not stop watch'); },
    stopIo: stopIoFor(dir, { running: (pane) => !ended.has(pane), end: (pane) => { ended.add(pane); }, signals }),
    now: () => NOW, sleep: async () => {},
  };
  const sources: DownSources = {
    home, now: () => NOW, sessionRunning: () => true, alive: () => false, launch,
    agents: () => ['chief', 'worker'].filter((name) => !ended.has(`pane-${name}`)).map((name) => ({ name, agent: 'claude', pane: `pane-${name}`, workspace: `ws-${name}`, status: 'idle', cwd: root })),
    screen: () => readScreen('claude-code', claudeBox(draft)), screenText: () => claudeBox(draft),
    status: () => 'idle', foreground: (_session, pane) => ended.has(pane) ? ['zsh'] : ['claude'],
    processes: (_session, pane) => { const i = pane === 'pane-chief' ? 0 : 1; return { shell: 100 + i * 10, foreground: ended.has(pane) ? [100 + i * 10] : [101 + i * 10] }; },
  };
  const run = async (args: string[], caller: Caller = { kind: 'owner' }) => {
    const io = testIo(root, caller); const code = await runDown(args, io, sources); return { code, out: io.out, err: io.err };
  };
  return { root, home, dir, file, text, run, sources, closed, signals, setDraft: (value: string) => { draft = value; }, sessionStops: () => sessionStops };
}

test('one-seat stop closes only its workspace, retains the team and marks only its own stop', async () => {
  const w = world(); const before = readState(w.dir).sessions['acme-dev']!;
  const result = await w.run(['worker', '--json']);
  expect(result.code).toBe(0);
  expect(w.closed).toEqual(['ws-worker']); expect(w.sessionStops()).toBe(0);
  expect(readFileSync(w.file, 'utf8')).toBe(w.text);
  const current = readState(w.dir).sessions['acme-dev']!;
  expect(current.seats.chief).toEqual(before.seats.chief);
  expect(current.seats.worker).toBeUndefined();
  expect(current.stopped_seats?.worker?.at).toBe(NOW.toISOString());
  expect(current.stopped_seats?.chief).toBeUndefined();
  expect(current.watch).toEqual(before.watch); expect(current.bus).toEqual(before.bus);
  expect(getTeam(w.home, teamIdOf(w.root))?.lifecycle).toBe('running');
  expect(JSON.parse(result.out)).toMatchObject({ schema: { name: 'team.down', version: 1 }, status: 'stopped', seats: ['worker'] });
});

test('a scoped dry run and unknown seat leave every record and pane untouched', async () => {
  const w = world(); const before = readState(w.dir);
  expect((await w.run(['--seat', 'worker', '--dry-run'])).code).toBe(0);
  expect((await w.run(['missing'])).code).toBe(1);
  expect(w.closed).toEqual([]); expect(w.signals).toEqual([]);
  expect(readState(w.dir)).toEqual(before);
});

test('a real draft still prevents a one-seat stop', async () => {
  const w = world(); w.setDraft('my unfinished message');
  expect((await w.run(['worker'])).code).toBe(1);
  expect(w.closed).toEqual([]); expect(w.signals).toEqual([]);
});

test('an unrelated seat cannot stop another seat; direct self-stop names the queue', async () => {
  const w = world();
  expect((await w.run(['chief'], { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme-dev' })).code).toBe(1);
  const self = await w.run(['worker'], { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme-dev' });
  expect(self.code).toBe(1); expect(self.err).toContain('--self'); expect(w.closed).toEqual([]);
});

test('a signed own-seat stop queues first and dispatches stop without ever dispatching restart', async () => {
  const w = world(); const caller: Caller = { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme-dev' };
  const queued = await w.run(['worker', '--self', '--json'], caller);
  expect(queued.code).toBe(0); expect(w.closed).toEqual([]);
  const path = selfRestartPath(w.dir, 'acme-dev', 'worker');
  expect(JSON.parse(readFileSync(path, 'utf8')).action).toBe('stop');
  const loaded = readTeamConfig(w.root, { home: w.home }); if (!loaded.ok) throw new Error('fixture must load');
  let restarts = 0; let stops = 0;
  const lines = await runSelfRestarts({
    home: w.home, root: w.root, dir: w.dir, team: loaded.team, caller: { kind: 'owner' },
    sources: { ...realUpSources, home: w.home, now: () => NOW, agents: w.sources.agents,
      launch: { ...realUpSources.launch!, paneText: () => claudeBox('') } },
    deps: { restart: async () => { restarts++; return 0; }, notify: () => true,
      stop: async (argv, io, request) => { stops++; return runDown(argv, io, w.sources, { selfRequest: request }); } },
  });
  expect(stops).toBe(1); expect(restarts).toBe(0); expect(lines).toContain('worker: stopped itself');
  expect(w.closed).toEqual(['ws-worker']); expect(w.sessionStops()).toBe(0);
});

test('changing the action invalidates the signed self request', async () => {
  const w = world();
  expect((await w.run(['worker', '--self'], { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme-dev' })).code).toBe(0);
  const path = selfRestartPath(w.dir, 'acme-dev', 'worker'); const request = JSON.parse(readFileSync(path, 'utf8'));
  delete request.action; writeFileSync(path, JSON.stringify(request));
  const loaded = readTeamConfig(w.root, { home: w.home }); if (!loaded.ok) throw new Error('fixture must load');
  let acts = 0;
  await runSelfRestarts({ home: w.home, root: w.root, dir: w.dir, team: loaded.team, caller: { kind: 'owner' }, sources: { ...realUpSources, home: w.home },
    deps: { restart: async () => { acts++; return 0; }, stop: async () => { acts++; return 0; }, notify: () => true } });
  expect(acts).toBe(0); expect(w.closed).toEqual([]);
});

test('a stopped seat is skipped by reboot restoration while its team remains running', async () => {
  const w = world(); expect((await w.run(['worker'])).code).toBe(0);
  const plan = planTeamRebootRestore({ root: w.root, team: 'acme', session: 'acme-dev', liveSeats: ['chief', 'worker'] }, {
    home: w.home, now: () => NOW, io: testIo(w.root, { kind: 'owner' }), agents: () => [], processes: () => null,
  });
  expect(plan.seats.find((row) => row.seat === 'worker')).toMatchObject({ kind: 'skipped', reason: 'explicitly stopped with team down' });
});

test('self-stop defers if a draft appears at the guarded stop, then runs once after it clears', async () => {
  const w = world();
  expect((await w.run(['worker', '--self'], { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme-dev' })).code).toBe(0);
  const loaded = readTeamConfig(w.root, { home: w.home }); if (!loaded.ok) throw new Error('fixture must load');
  const perform = () => runSelfRestarts({ home: w.home, root: w.root, dir: w.dir, team: loaded.team, caller: { kind: 'owner' },
    sources: { ...realUpSources, home: w.home, now: () => NOW, agents: w.sources.agents, launch: { ...realUpSources.launch!, paneText: () => claudeBox('') } },
    deps: { restart: async () => { throw new Error('must never restart'); }, stop: (argv, io, request) => runDown(argv, io, w.sources, { selfRequest: request }), notify: () => true } });
  w.setDraft('a new user draft'); await perform(); expect(w.closed).toEqual([]);
  w.setDraft(''); await perform(); expect(w.closed).toEqual(['ws-worker']);
  await perform(); expect(w.closed).toEqual(['ws-worker']);
});

test('remove --keep stops a proven unnamed CLI before marking its declaration stopped', async () => {
  const w = world(); const owner: Caller = { kind: 'owner' };
  expect(await runApprove(['--file', w.file], testIo(w.root, owner), { home: w.home, now: () => NOW, ask: async () => '5', waiting: () => 'empty' })).toBe(0);
  const agents = w.sources.agents;
  w.sources.agents = (session) => agents(session)!.map((agent) => agent.name === 'worker' ? { ...agent, name: null } : agent);
  const io = testIo(w.root, owner);
  expect(await runRemove(['worker', '--keep', '--file', w.file], io, w.sources), io.err).toBe(0);
  expect(w.closed).toEqual(['ws-worker']); expect(w.signals).toHaveLength(1);
  expect(readState(w.dir).sessions['acme-dev']?.seats.worker).toBeUndefined();
  expect(readFileSync(w.file, 'utf8')).toContain('stopped: true');
});

test('remove --keep refuses an unnamed process that is not the recorded CLI', async () => {
  const w = world(); const owner: Caller = { kind: 'owner' };
  expect(await runApprove(['--file', w.file], testIo(w.root, owner), { home: w.home, now: () => NOW, ask: async () => '5', waiting: () => 'empty' })).toBe(0);
  const agents = w.sources.agents;
  w.sources.agents = (session) => agents(session)!.map((agent) => agent.name === 'worker' ? { ...agent, name: null } : agent);
  w.sources.processes = () => ({ shell: 110, foreground: [999] });
  const io = testIo(w.root, owner);
  expect(await runRemove(['worker', '--keep', '--file', w.file], io, w.sources)).toBe(1);
  expect(w.closed).toEqual([]); expect(w.signals).toEqual([]);
  expect(readFileSync(w.file, 'utf8')).toBe(w.text);
});

for (const dry of [true, false]) test(`named down accepts recognized idle before host settles (${dry ? 'dry' : 'live'})`, async () => {
  const w = world(); const agents = w.sources.agents;
  w.sources.agents = session => agents(session)?.map(agent => ({ ...agent, status: 'unknown' })) ?? null;
  w.sources.status = () => 'unknown';
  const result = await w.run(['worker', ...(dry ? ['--dry-run'] : [])]);
  expect(result.code, result.out + result.err).toBe(0);
  expect(w.signals.length).toBe(dry ? 0 : 1);
  expect(w.closed).toEqual(dry ? [] : ['ws-worker']);
});
