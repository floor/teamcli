// Independent remote-admin boundary probes. All roots, owner keys and SSH ancestry are synthetic.
// Real pause/resume and dry-run remove/restart runners execute; terminal operations are fenced.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runPause } from '../src/commands/pause.ts';
import * as pauseModule from '../src/commands/pause.ts';
import * as resumeModule from '../src/commands/resume.ts';
import * as removeModule from '../src/commands/remove.ts';
import * as restartModule from '../src/commands/restart.ts';
import { runRemoteMain, type RemoteMainSources } from '../src/commands/remote-main.ts';
import { runResume } from '../src/commands/resume.ts';
import * as config from '../src/file/team-config.ts';
import { setCaptureExec, setHerdrRun } from '../src/herdr.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T12:45:00Z');
const MACHINE = defaultMachineName();
const VERBS = ['team-pause', 'team-resume', 'seat-remove', 'seat-restart'] as const;
type Verb = typeof VERBS[number];
const originalRead = config.readTeamConfig;
const roots: string[] = [];
let terminalReads = 0;

beforeEach(() => {
  terminalReads = 0;
  setHerdrRun(args => {
    terminalReads++;
    if (args.some(arg => ['send-keys', 'send-text', 'run', 'close', 'kill', 'start', 'signal', 'paste'].includes(arg))) {
      throw new Error('terminal mutation forbidden by independent test');
    }
    if (args[0] === 'session' && args[1] === 'list') return { sessions: [{ name: 'work', running: true }] };
    if (args[0] === 'agent' && args[1] === 'list') return { agents: [] };
    if (args[0] === 'workspace' && args[1] === 'list') return { workspaces: [] };
    throw new Error(`unmodelled terminal read: ${args.join(' ')}`);
  });
  setCaptureExec(() => { throw new Error('unmodelled terminal metadata request'); });
  spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    if (signal !== 0) throw new Error('process signal forbidden by independent test');
    return true;
  });
});
afterEach(() => {
  mock.restore();
  setHerdrRun(null);
  setCaptureExec(null);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function yaml(home: string, root: string, project: string, entity: string | null, worker = 'worker'): string {
  const validEntity = entity !== null && /^[A-Za-z0-9._-]+$/.test(entity) ? entity : 'acme';
  const lobby = resolveLobby(home, { entity: validEntity });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  return `format: 1
project: ${project}
${entity === null ? '' : `entity: ${entity}\n`}coordinator: lead
operator: lead
session: ${project}
lobby: ${lobby}
workspace:
  mode: shared
trust:
  - ${lobby}
  - ${root}
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude
  - name: ${worker}
    role: builder
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude
`;
}
function team(base: string, home: string, project: string, lead = 'lead') {
  const root = join(base, project);
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const file = join(dir, 'team.yaml');
  writeFileSync(file, yaml(home, root, project, 'acme').replace('coordinator: lead', `coordinator: ${lead}`).replace('operator: lead', `operator: ${lead}`).replace('  - name: lead\n', `  - name: ${lead}\n`));
  updateState(dir, state => {
    const session = state.sessions[project] = emptySession();
    session.seats[lead] = { stage: 'ready', pane: `synthetic-${project}-${lead}` };
    session.seats.worker = { stage: 'ready', pane: `synthetic-${project}-worker` };
  });
  upsertTeam(home, teamIdOf(root), { project, entity: 'acme', root, session: project, lifecycle: 'running', at: NOW.toISOString(), roster: [
    { agent: 'agt_000000000001', seat: lead, role: 'coordinator', leads: true }, { agent: 'agt_000000000002', seat: 'worker', role: 'builder' },
  ] });
  return { root, dir, file, project };
}
async function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'remote-admin-boundary-')));
  roots.push(base);
  const home = join(base, 'home');
  mkdirSync(home, { mode: 0o700 });
  const store = seatOwner(home);
  const allow = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MACHINE];
  const request = testIo(home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...allow, '--request'], request, { home, now: () => NOW, ownerSeatStore: { ...store, available: () => false } }), request.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(request.out)?.[1];
  expect(id).toBeDefined();
  expect(approveOwnerAction(home, id!, 'oui', store, NOW).ok).toBe(true);
  const record = testIo(home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...allow, '--approval', id!], record, { home, now: () => NOW, ownerSeatStore: store }), record.err).toBe(0);
  const target = team(base, home, 'work');
  return { base, home, store, target };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function remoteIo(home: string) {
  const io = testIo(home, { kind: 'unplaced', reason: 'synthetic SSH caller', pinned: true } as Caller);
  const chain: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 1, name: 'systemd' }];
  io.callerSources = () => ({ ancestors: () => chain, agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
  return io;
}
function args(verb: Verb): string[] {
  return [verb, '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MACHINE, '--team', 'work', '--seat', 'worker',
    ...(verb === 'seat-remove' || verb === 'seat-restart' ? ['--dry-run'] : [])];
}
function prepareResume(f: Fixture, verb: Verb) {
  if (verb === 'team-resume') updateState(f.target.dir, state => {
    state.seat_pauses = { worker: { by: 'owner', at: NOW.toISOString(), reason: 'original hold', stops: [{ seat: 'worker', stage: 'ready' }] } };
  });
}
const variants = [
  ['another entity', 'beta'], ['case title', 'Acme'], ['case upper', 'ACME'],
  ['NFC spelling', 'acmé'], ['NFD spelling', 'acme\u0301'], ['missing entity', null],
] as const;
for (const verb of VERBS) for (const [label, entity] of variants) {
  test(`${verb}: refuses loaded config with ${label}`, async () => {
    const f = await fixture();
    prepareResume(f, verb);
    writeFileSync(f.target.file, yaml(f.home, f.target.root, 'work', entity));
    const loaded = originalRead(f.target.root, { home: f.home });
    // Non-ASCII entity names are refused by the schema; valid case variants reach the binding.
    expect(loaded.ok).toBe(label !== 'NFC spelling' && label !== 'NFD spelling');
    const state = readState(f.target.dir);
    const text = readFileSync(f.target.file, 'utf8');
    const io = remoteIo(f.home);
    let ran = 0;
    const forbidden = async () => { ran++; return 0; };
    const sources: RemoteMainSources = { home: f.home, now: () => NOW, ownerSeatStore: f.store,
      pauseRunner: forbidden, resumeRunner: forbidden, removeRunner: forbidden, restartRunner: forbidden };
    terminalReads = 0;
    expect(await runRemoteMain(args(verb), io, sources), io.out + io.err).toBe(1);
    expect(io.err).toContain(label.startsWith('NF') ? 'configuration could not be read' : 'configuration belongs to entity');
    expect(ran).toBe(0);
    expect(terminalReads).toBe(0);
    expect(readState(f.target.dir)).toEqual(state);
    expect(readFileSync(f.target.file, 'utf8')).toBe(text);
  });
}

for (const verb of VERBS) {
  test(`${verb}: matching configuration reaches the real runner`, async () => {
    const f = await fixture();
    prepareResume(f, verb);
    const io = remoteIo(f.home);
    expect(await runRemoteMain(args(verb), io, { home: f.home, now: () => NOW, ownerSeatStore: f.store }), io.out + io.err).toBe(0);
  });
  test(`${verb}: file replacement after the check cannot replace the checked config`, async () => {
    const f = await fixture();
    prepareResume(f, verb);
    let checked: ReturnType<typeof originalRead> | undefined;
    let targetReads = 0;
    let replaced = false;
    spyOn(config, 'readTeamConfig').mockImplementation((root, options) => {
      const loaded = originalRead(root, options);
      if (root === f.target.root) { targetReads++; checked ??= loaded; }
      return loaded;
    });
    const replaceAtRunner = (team: unknown) => {
      expect(checked?.ok).toBe(true);
      if (!checked?.ok) throw new Error('runner reached before config was loaded');
      expect(team).toBe(checked.team);
      // This wrapper runs after admission + entity check, immediately before the real runner.
      writeFileSync(f.target.file, yaml(f.home, f.target.root, 'foreign-session', 'beta', 'foreign-worker'));
      replaced = true;
    };
    if (verb === 'team-pause') {
      const real = pauseModule.runPause;
      spyOn(pauseModule, 'runPause').mockImplementation((argv, io, sources) => {
        replaceAtRunner(sources?.boundTarget?.team); return real(argv, io, sources);
      });
    } else if (verb === 'team-resume') {
      const real = resumeModule.runResume;
      spyOn(resumeModule, 'runResume').mockImplementation((argv, io, sources) => {
        replaceAtRunner(sources?.boundTarget?.team); return real(argv, io, sources);
      });
    } else if (verb === 'seat-remove') {
      const real = removeModule.runRemove;
      spyOn(removeModule, 'runRemove').mockImplementation((argv, io, sources) => {
        replaceAtRunner(sources?.boundConfig?.team); return real(argv, io, sources);
      });
    } else {
      const real = restartModule.runRestart;
      spyOn(restartModule, 'runRestart').mockImplementation((argv, io, sources, internal) => {
        replaceAtRunner(sources?.boundConfig?.team); return real(argv, io, sources, internal);
      });
    }
    const io = remoteIo(f.home);
    const code = await runRemoteMain(args(verb), io, { home: f.home, now: () => NOW, ownerSeatStore: f.store });
    expect(replaced).toBe(true);
    expect(code, io.out + io.err).toBe(0);
    expect(targetReads).toBe(1);
    expect(readFileSync(f.target.file, 'utf8')).toContain('entity: beta');
    if (verb === 'team-pause') expect(readState(f.target.dir).seat_pauses?.worker?.by).toBe('owner');
    if (verb === 'team-resume') expect(readState(f.target.dir).seat_pauses?.worker).toBeUndefined();
    expect(io.out).not.toContain('foreign-worker');
    expect(io.out).not.toContain('foreign-session');
  });
}

test('entity coordinator can still pause and resume its team with own-team authority', async () => {
  const f = await fixture();
  const head = team(f.base, f.home, 'acme', 'chief');
  const policy = writePolicySet(f.home, { level: 'team', target: f.target.root, teamRoot: f.target.root, name: 'leads.authority', value: 'own-team' }, { now: NOW });
  expect(policy.ok).toBe(true);
  const caller: Caller = { kind: 'seat', name: 'chief', pane: 'synthetic-acme-chief', session: 'acme' };
  const pause = testIo(head.root, caller);
  expect(await runPause(['--team', 'work', '--reason', 'independent coordinator check'], pause, { home: f.home, now: () => NOW }), pause.err).toBe(0);
  expect(readState(f.target.dir).pause?.by).toBe('chief');
  const resume = testIo(head.root, caller);
  expect(await runResume(['--team', 'work'], resume, { home: f.home, now: () => NOW }), resume.err).toBe(0);
  expect(readState(f.target.dir).pause).toBeUndefined();
});
