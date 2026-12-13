import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { readEvents } from '../src/bus/log.ts';
import { isPrivilegedKind } from '../src/bus/kinds.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { teamCyclePhase } from '../src/policy/cycle.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { projectIdOf, upsertProject } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { gitEnv, testIo, type TestIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T16:00:00Z');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cycle-authority-'))); dirs.push(base);
  const home = join(base, 'home'); mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  const projectId = projectIdOf('work');
  upsertProject(home, projectId, { name: 'work', entity: 'acme', by: 'owner' });
  function team(name: string, entity = 'acme') {
    const root = join(base, name); mkdirSync(join(root, '.agents'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv(), stdio: 'pipe', encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'synthetic cycle fixture\n');
    git('add', 'README.md'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
    const lead = name === entity ? 'chief' : 'lead';
    const names = [lead, 'op', 'worker'];
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: ${name}
entity: ${entity}
${name === 'app' ? 'in_project: work\n' : ''}coordinator: ${lead}
operator: op
session: ${name}
workspace:
  mode: shared
seats:
${names.map((seat, index) => `  - name: ${seat}\n    role: ${index === 0 ? 'coordinator' : index === 1 ? 'operator' : 'builder'}\n    cli: claude-code\n    vendor: anthropic\n    model: Claude\n    version: "1"\n    launch: claude\n`).join('')}`);
    updateState(join(root, '.agents'), state => {
      const session = state.sessions[name] ??= emptySession();
      for (const seat of names) session.seats[seat] = { stage: 'ready', pane: `${name}-${seat}` };
    });
    upsertTeam(home, teamIdOf(root), { project: name, entity, root, session: name, lifecycle: 'running',
      ...(name === 'app' ? { projectId } : {}),
      roster: names.map((seat, index) => ({ agent: `agt_${createHash('sha256').update(name + seat).digest('hex').slice(0, 12)}`,
        seat, role: index === 0 ? 'coordinator' : 'builder', ...(index === 0 ? { leads: true } : {}) })) });
    return root;
  }
  const head = team('acme'); const root = team('app');
  const main: Caller = { kind: 'seat', name: 'chief', pane: 'acme-chief', session: 'acme' };
  const phase = (at = root) => { const loaded = readTeamConfig(at, { home }); if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors)); return teamCyclePhase(home, at, NOW, loaded.team); };
  const events = (at = root) => { const loaded = readTeamConfig(at, { home }); if (!loaded.ok) throw new Error('fixture'); const read = readEvents(loaded.team.project, at, home); if (!read.ok) throw new Error(read.reason); expect(read.unverified).toBe(0); return read.events.map(event => event.payload).filter(event => event.kind.startsWith('cycle.')); };
  return { base, home, head, root, team, main, phase, events, projectId };
}

test('owner and placed entity main switch cycle, with real setter logs and one signed event per effective transition', async () => {
  const w = world(); const opts = { home: w.home, now: NOW };
  const owner = testIo(w.root, { kind: 'owner' });
  expect(await runPolicy(['set', 'team', 'cycle', 'build'], owner, opts), owner.err).toBe(0);
  expect(await runPolicy(['set', 'team', 'cycle', 'build'], owner, opts), owner.err).toBe(0);
  expect(w.events()).toHaveLength(1);
  const main = testIo(w.root, w.main);
  expect(await runPolicy(['set', 'team', 'cycle', 'milestone'], main, opts), main.err).toBe(0);
  expect(w.phase()).toBe('milestone');
  const events = w.events(); expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ kind: 'cycle.milestone-opened', entity: 'acme', project: 'app', team_id: teamIdOf(w.root),
    integration_branch: 'main', opened_by: 'chief@acme', previous: 'build', cycle: 'milestone', until: null });
  expect(events[1]!.integration_head).toMatch(/^[a-f0-9]{40}$/);
  expect(readFileSync(join(w.root, '.agents', 'team.log'), 'utf8')).toContain('setter: chief@acme, entity main orchestrator');
  expect(await runPolicy(['set', 'team', 'cycle', 'build'], main, opts), main.err).toBe(0);
  expect(await runPolicy(['unset', 'team', 'cycle'], main, opts), main.err).toBe(0);
  expect(w.events()).toHaveLength(4);
  expect(isPrivilegedKind('cycle.milestone-opened')).toBe(true);
});

test.each(['lead', 'op', 'worker', 'unplaced-chief'])('%s cannot set or unset cycle, including dry-run and dev mode', async name => {
  const w = world(); const opts = { home: w.home, now: NOW };
  expect(writePolicySet(w.home, { level: 'entity', target: 'acme', name: 'dev-mode', value: 'on' }, { now: NOW }).ok).toBe(true);
  const caller: Caller = name === 'unplaced-chief' ? { ...w.main, kind: 'seat', pane: 'wrong-pane' }
    : { kind: 'seat', name, pane: `app-${name}`, session: 'app' };
  const io = testIo(w.root, caller); const before = readFileSync(join(w.root, '.agents', 'team.yaml'), 'utf8');
  for (const args of [['set', 'team', 'cycle', 'build'], ['unset', 'team', 'cycle'], ['set', 'team', 'cycle', 'milestone', '--dry-run']]) {
    expect(await runPolicy(args, io, opts), io.err).toBe(1);
  }
  expect(readFileSync(join(w.root, '.agents', 'team.yaml'), 'utf8')).toBe(before);
});

test('client grants cannot switch cycle even with an owner-shaped caller', async () => {
  const w = world(); const io = testIo(w.root, { kind: 'owner' });
  io.general = { grant: 'test-grant', key: 'test-key', clientId: 'test-client', grantId: 'test-id' };
  expect(await runPolicy(['set', 'team', 'cycle', 'build'], io, { home: w.home, now: NOW })).toBe(1);
  expect(w.phase()).toBe('milestone');
});

test('entity main cannot cross entities or set unrelated owner-only keys', async () => {
  const w = world(); const other = w.team('foreign', 'other'); const opts = { home: w.home, now: NOW };
  expect(await runPolicy(['set', 'team', 'cycle', 'build'], testIo(other, w.main), opts)).toBe(1);
  expect(await runPolicy(['set', 'entity', 'cycle', 'build', '--entity', 'other'], testIo(w.root, w.main), opts)).toBe(1);
  expect(await runPolicy(['set', 'entity', 'coordinator-lead-management', 'off'], testIo(w.root, w.main), opts)).toBe(1);
});

test('entity/project declarations affect their teams, and a lower build ceiling stays closed', async () => {
  const w = world(); const opts = { home: w.home, now: NOW }; const io = testIo(w.root, w.main);
  expect(await runPolicy(['set', 'entity', 'cycle', 'build'], io, opts), io.err).toBe(0);
  expect(w.phase(w.head)).toBe('build'); expect(w.phase()).toBe('build');
  expect(await runPolicy(['set', 'team', 'cycle', 'milestone'], io, opts), io.err).toBe(1);
  expect(await runPolicy(['set', 'team', 'cycle', 'build'], io, opts), io.err).toBe(0);
  expect(await runPolicy(['set', 'entity', 'cycle', 'milestone'], io, opts), io.err).toBe(0);
  expect(w.phase(w.head)).toBe('milestone'); expect(w.phase()).toBe('build');
  expect(w.events()).toHaveLength(1); expect(w.events(w.head)).toHaveLength(2);
  expect(await runPolicy(['set', 'project', 'cycle', 'build'], io, opts), io.err).toBe(0);
});

const SSH: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 38, name: 'sshd' }, { pid: 1, name: 'systemd' }];
function ssh(root: string, chain = SSH): TestIo {
  const io = testIo(root, { kind: 'unplaced', reason: 'synthetic ssh caller', pinned: true });
  io.callerSources = () => ({ ancestors: () => chain, agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
  return io;
}
test('remote policy-set reuses SSH ancestry and the signed entity-main record, allowlists only cycle and keeps attribution', async () => {
  const w = world(); const store = seatOwner(w.home); const opts = { home: w.home, now: () => NOW, ownerSeatStore: store };
  const args = ['policy-set', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', 'source', '--team', 'app', '--name', 'cycle', '--value', 'build'];
  expect(await runRemoteMain(args, ssh(w.root), opts)).toBe(1);
  const claim = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', 'source'];
  const request = testIo(w.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...claim, '--request'], request, { ...opts, ownerSeatStore: { ...store, available: () => false } }), request.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(request.out)?.[1]; expect(id).toBeDefined();
  expect(approveOwnerAction(w.home, id!, 'oui', store, NOW).ok).toBe(true);
  const owner = testIo(w.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...claim, '--approval', id!], owner, opts), owner.err).toBe(0);
  const io = ssh(w.root);
  expect(await runRemoteMain(args, io, opts), io.err).toBe(0); expect(w.phase()).toBe('build');
  expect(readFileSync(join(w.root, '.agents', 'team.log'), 'utf8')).toContain('chief@acme, entity main orchestrator on source');
  expect(w.events()[0]).toMatchObject({ closed_by: 'chief@acme', cycle: 'build' });
  expect(await runRemoteMain(args, ssh(w.root, [{ pid: 40, name: 'zsh' }, { pid: 1, name: 'launchd' }]), opts)).toBe(1);
  expect(await runRemoteMain(args.map(word => word === 'cycle' ? 'owner-signers' : word), ssh(w.root), opts)).toBe(2);
  expect(await runRemoteMain([...args, '--for', 'lead@app'], ssh(w.root), opts)).toBe(2);
  expect(await runRemoteMain(args, testIo(w.root, w.main), opts)).toBe(1);
  const client = ssh(w.root); client.general = { grant: 'test-grant', key: 'test-key', clientId: 'test-client', grantId: 'test-id' };
  expect(await runRemoteMain(args, client, opts)).toBe(1);
  const project = ssh(w.root);
  expect(await runRemoteMain([...args, '--level', 'project'], project, opts), project.err).toBe(0);
  const entity = ssh(w.root);
  expect(await runRemoteMain([...args, '--level', 'entity'], entity, opts), entity.err).toBe(0);
  expect(w.phase(w.head)).toBe('build');
  expect(await runRemoteMain(args.map(word => word === 'build' ? 'milestone' : word), ssh(w.root), opts)).toBe(1);
  w.team('foreign', 'other');
  expect(await runRemoteMain(args.map(word => word === 'app' ? 'foreign' : word), ssh(w.root), opts)).toBe(1);
  const file = join(w.root, '.agents', 'team.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('entity: acme', 'entity: other'));
  expect(await runRemoteMain(args, ssh(w.root), opts)).toBe(1);
});
