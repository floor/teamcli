// Independent remote up/down boundary probes. All roots, owner keys and SSH ancestry are synthetic.
// Real up/down dry-run consumers execute; terminal operations are fenced.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import * as upModule from '../src/commands/up.ts';
import * as downModule from '../src/commands/down.ts';
import { runRemoteMain, type RemoteMainSources } from '../src/commands/remote-main.ts';
import * as config from '../src/file/team-config.ts';
import { setCaptureExec, setHerdrRun } from '../src/herdr.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { projectIdOf } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T12:45:00Z');
const MACHINE = defaultMachineName();
const VERBS = ['team-up', 'team-down'] as const;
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'remote-up-down-boundary-')));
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
  return [verb, '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MACHINE, '--team', 'work', '--dry-run'];
}
function sources(f: Fixture): RemoteMainSources {
  return { home: f.home, now: () => NOW, ownerSeatStore: f.store };
}
const variants = [
  ['another entity', 'beta'], ['case title', 'Acme'], ['case upper', 'ACME'],
  ['NFC spelling', 'acmé'], ['NFD spelling', 'acme\u0301'], ['missing entity', null],
] as const;
for (const verb of VERBS) for (const [label, entity] of variants) {
  test(`${verb}: refuses loaded config with ${label}`, async () => {
    const f = await fixture();
    writeFileSync(f.target.file, yaml(f.home, f.target.root, 'work', entity));
    expect(originalRead(f.target.root, { home: f.home }).ok).toBe(!label.startsWith('NF'));
    const before = readState(f.target.dir);
    const text = readFileSync(f.target.file, 'utf8');
    const io = remoteIo(f.home);
    let ran = 0;
    const forbidden = async () => { ran++; return 0; };
    terminalReads = 0;
    expect(await runRemoteMain(args(verb), io, { ...sources(f), upRunner: forbidden, downRunner: forbidden }), io.out + io.err).toBe(1);
    expect(ran).toBe(0);
    expect(terminalReads).toBe(0);
    expect(readState(f.target.dir)).toEqual(before);
    expect(readFileSync(f.target.file, 'utf8')).toBe(text);
  });
}
for (const verb of VERBS) for (const otherEntity of ['beta', 'acme']) {
  test(`${verb}: refuses registry root symlink to another ${otherEntity} team`, async () => {
    const f = await fixture();
    const other = team(f.base, f.home, 'other-team');
    writeFileSync(other.file, yaml(f.home, other.root, 'other-team', otherEntity));
    upsertTeam(f.home, teamIdOf(other.root), { entity: otherEntity });
    const link = join(f.base, 'redirected-root');
    symlinkSync(other.root, link, 'dir');
    upsertTeam(f.home, teamIdOf(f.target.root), { root: link });
    const before = readState(other.dir);
    const io = remoteIo(f.home);
    let ran = 0;
    const forbidden = async () => { ran++; return 0; };
    const code = await runRemoteMain(args(verb), io, { ...sources(f), upRunner: forbidden, downRunner: forbidden });
    expect(ran, JSON.stringify({ code, ran, otherEntity, alias: 'redirected-root', target: 'other-team' })).toBe(0);
    expect(code, io.out + io.err).toBe(1);
    expect(readState(other.dir)).toEqual(before);
  });
}
const projects = [
  { name: 'explicit foreign in_project rejects stale registry ID', loaded: 'work', inProject: 'elsewhere', registry: 'widgets', origin: 'widgets', allowed: false },
  { name: 'implicit own project rejects stale registry ID', loaded: 'work', inProject: null, registry: 'widgets', origin: 'widgets', allowed: false },
  { name: 'implicit loaded project accepts despite stale registry ID', loaded: 'widgets', inProject: null, registry: 'elsewhere', origin: 'widgets', allowed: true },
  { name: 'explicit matching in_project overrides stale registry ID', loaded: 'work', inProject: 'widgets', registry: 'elsewhere', origin: 'widgets', allowed: true },
] as const;
for (const verb of VERBS) for (const sample of projects) {
  test(`${verb}: --for ${sample.name}`, async () => {
    const f = await fixture();
    const text = yaml(f.home, f.target.root, sample.loaded, 'acme')
      .replace(`project: ${sample.loaded}\n`, `project: ${sample.loaded}\n${sample.inProject === null ? '' : `in_project: ${sample.inProject}\n`}`);
    writeFileSync(f.target.file, text);
    const loaded = originalRead(f.target.root, { home: f.home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error('invalid project fixture');
    expect(loaded.team.project).toBe(sample.loaded);
    expect(loaded.team.inProject).toBe(sample.inProject);
    // Use the canonical project ID, as the real registry writer does, not its display name.
    upsertTeam(f.home, teamIdOf(f.target.root), { projectId: projectIdOf(sample.registry) });
    let ran = 0;
    const run = async () => { ran++; return 0; };
    const io = remoteIo(f.home);
    const code = await runRemoteMain([...args(verb), '--for', `grand@${sample.origin}`], io, { ...sources(f), upRunner: run, downRunner: run });
    expect(ran, JSON.stringify({ code, ran, loadedProject: sample.loaded, inProject: sample.inProject, staleProject: sample.registry, origin: sample.origin })).toBe(sample.allowed ? 1 : 0);
    expect(code, io.out + io.err).toBe(sample.allowed ? 0 : 1);
  });
}
for (const verb of VERBS) {
  test(`${verb}: matching config reaches the real dry-run consumer`, async () => {
    const f = await fixture();
    const io = remoteIo(f.home);
    expect(await runRemoteMain(args(verb), io, sources(f)), io.out + io.err).toBe(0);
  });
  test(`${verb}: real consumer keeps the checked snapshot after file replacement`, async () => {
    const f = await fixture();
    let checked: ReturnType<typeof originalRead> | undefined;
    let replaced = false;
    spyOn(config, 'readTeamConfig').mockImplementation((root, options) => {
      const loaded = originalRead(root, options);
      if (root === f.target.root) checked ??= loaded;
      return loaded;
    });
    const replaceAtRunner = (team: unknown) => {
      expect(checked?.ok).toBe(true);
      if (!checked?.ok) throw new Error('consumer reached without loaded config');
      expect(team).toBe(checked.team);
      writeFileSync(f.target.file, yaml(f.home, f.target.root, 'foreign-session', 'beta', 'foreign-worker'));
      replaced = true;
    };
    if (verb === 'team-up') {
      const real = upModule.runUp;
      spyOn(upModule, 'runUp').mockImplementation((argv, io, src, internal) => {
        replaceAtRunner(src.boundConfig?.team); return real(argv, io, src, internal);
      });
    } else {
      const real = downModule.runDown;
      spyOn(downModule, 'runDown').mockImplementation((argv, io, src) => {
        replaceAtRunner(src.boundConfig?.team); return real(argv, io, src);
      });
    }
    const io = remoteIo(f.home);
    const code = await runRemoteMain(args(verb), io, sources(f));
    expect(replaced).toBe(true);
    expect(code, io.out + io.err).toBe(0);
    expect(readFileSync(f.target.file, 'utf8')).toContain('entity: beta');
    expect(io.out + io.err).not.toContain('foreign-session');
    expect(io.out + io.err).not.toContain('foreign-worker');
  });
}
