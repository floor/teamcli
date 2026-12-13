// Parent-symlink root probes on the author follow-up. Synthetic roots, owner keys and SSH ancestry only.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runRemoteMain, type RemoteMainSources } from '../src/commands/remote-main.ts';
import * as config from '../src/file/team-config.ts';
import { setCaptureExec, setHerdrRun } from '../src/herdr.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'remote-parent-symlink-')));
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
for (const verb of VERBS) for (const otherEntity of ['acme', 'beta']) {
  test(`${verb}: refuses real leaf directory reached through a symlinked parent to ${otherEntity}`, async () => {
    const f = await fixture();
    const parent = join(f.base, 'canonical-parent');
    mkdirSync(parent);
    const other = team(parent, f.home, 'other-team');
    writeFileSync(other.file, yaml(f.home, other.root, 'other-team', otherEntity));
    upsertTeam(f.home, teamIdOf(other.root), { entity: otherEntity });
    expect(originalRead(other.root, { home: f.home }).ok).toBe(true);

    const aliasParent = join(f.base, 'parent-alias');
    symlinkSync(parent, aliasParent, 'dir');
    const registryRoot = join(aliasParent, 'other-team');
    // The leaf-only lstat check cannot detect this redirect: only the parent is a symlink.
    expect(lstatSync(registryRoot).isDirectory()).toBe(true);
    expect(lstatSync(registryRoot).isSymbolicLink()).toBe(false);
    expect(lstatSync(aliasParent).isSymbolicLink()).toBe(true);
    expect(realpathSync(registryRoot)).toBe(other.root);
    const requestedId = teamIdOf(f.target.root);
    expect(teamIdOf(registryRoot)).not.toBe(requestedId);
    upsertTeam(f.home, requestedId, { root: registryRoot });

    const targetState = readState(f.target.dir);
    const otherState = readState(other.dir);
    const text = readFileSync(other.file, 'utf8');
    const io = remoteIo(f.home);
    let ran = 0;
    const forbidden = async () => { ran++; return 0; };
    terminalReads = 0;
    const code = await runRemoteMain(args(verb), io, { ...sources(f), upRunner: forbidden, downRunner: forbidden });
    expect(code, io.out + io.err).toBe(1);
    expect(io.err).toContain('root');
    expect(ran).toBe(0);
    expect(terminalReads).toBe(0);
    expect(readState(f.target.dir)).toEqual(targetState);
    expect(readState(other.dir)).toEqual(otherState);
    expect(readFileSync(other.file, 'utf8')).toBe(text);
  });
}
