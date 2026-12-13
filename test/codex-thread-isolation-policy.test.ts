import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { codexThreadIsolationForSeat, resolveCodexThreadIsolationPolicy } from '../src/policy/codex-thread-isolation.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { ENFORCED_POLICY_NAMES, POLICY_CATALOGUE } from '../src/policy/types.ts';
import { entitiesPath } from '../src/entities.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { projectIdOf, upsertProject } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { gitEnv, testIo, type TestIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T17:45:00Z');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-iso-policy-')));
  dirs.push(base);
  const home = join(base, 'home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  const projectId = projectIdOf('work');
  upsertProject(home, projectId, { name: 'work', entity: 'acme', by: 'owner' });

  function team(name: string, entity = 'acme') {
    const root = join(base, name);
    mkdirSync(join(root, '.agents'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv(), stdio: 'pipe', encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), 'synthetic codex-thread-isolation fixture\n');
    git('add', 'README.md');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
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
${names.map((seat, index) => `  - name: ${seat}
    role: ${index === 0 ? 'coordinator' : index === 1 ? 'operator' : 'builder'}
    cli: ${seat === 'worker' ? 'codex' : 'claude-code'}
    vendor: ${seat === 'worker' ? 'openai' : 'anthropic'}
    model: ${seat === 'worker' ? 'GPT' : 'Claude'}
    version: "1"
    launch: ${seat === 'worker' ? 'codex' : 'claude'}
`).join('')}`);
    updateState(join(root, '.agents'), (state) => {
      const session = state.sessions[name] ??= emptySession();
      for (const seat of names) session.seats[seat] = { stage: 'ready', pane: `${name}-${seat}` };
    });
    const tid = teamIdOf(root);
    const registered = names.map((seat, index) => {
      const role = index === 0 ? 'coordinator' : index === 1 ? 'operator' : 'builder';
      const isCodex = seat === 'worker';
      const agent = registerAgent(home, {
        name: seat,
        signing: { model: isCodex ? 'GPT' : 'Claude', version: '1', role },
        lab: isCodex ? 'openai' : 'anthropic',
        cli: isCodex ? 'codex' : 'claude-code',
        launcher: null,
        launch: isCodex ? 'codex' : 'claude',
        reach: { team: tid, seat, session: name, pane: `${name}-${seat}`, address: null },
        mcp: [],
        skills: [],
        lifecycle: 'running',
        by: 'owner',
      });
      return {
        agent: agent.id,
        seat,
        role: index === 0 ? 'coordinator' : 'builder',
        ...(index === 0 ? { leads: true } : {}),
      };
    });
    upsertTeam(home, tid, {
      project: name,
      entity,
      root,
      session: name,
      lifecycle: 'running',
      ...(name === 'app' ? { projectId } : {}),
      roster: registered,
    });
    return root;
  }

  const head = team('acme');
  const root = team('app');
  const main: Caller = { kind: 'seat', name: 'chief', pane: 'acme-chief', session: 'acme' };
  const effective = (at = root, seat = 'worker') => {
    const loaded = readTeamConfig(at, { home });
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    return codexThreadIsolationForSeat({ home, root: at, team: loaded.team, seat, session: loaded.team.session, now: NOW });
  };
  return { base, home, head, root, team, main, effective, projectId };
}

test('codex-thread-isolation is an enforced policy, off by default, and tightens off -> on only', async () => {
  expect(ENFORCED_POLICY_NAMES).toContain('codex-thread-isolation');
  const spec = POLICY_CATALOGUE['codex-thread-isolation'];
  expect(spec.kind).toBe('enforced');
  expect(spec.defaultValue).toBe('off');
  expect(spec.needsOwner).toBe(true);
  expect(spec.levels).toEqual(['entity', 'project', 'team', 'seat']);

  const w = world();
  const opts = { home: w.home, now: NOW };
  expect(w.effective()).toBe('off');

  const owner = testIo(w.root, { kind: 'owner' });
  expect(await runPolicy(['set', 'team', 'codex-thread-isolation', 'on'], owner, opts), owner.err).toBe(0);
  expect(w.effective()).toBe('on');

  // A lower level (seat) cannot loosen team=on back to off.
  expect(await runPolicy(['set', 'seat', 'codex-thread-isolation', 'off', '--seat', 'worker'], owner, opts)).toBe(1);
  expect(w.effective()).toBe('on');

  // Unsetting team returns to default off, then seat can tighten to on.
  expect(await runPolicy(['unset', 'team', 'codex-thread-isolation'], owner, opts), owner.err).toBe(0);
  expect(w.effective()).toBe('off');
  expect(await runPolicy(['set', 'seat', 'codex-thread-isolation', 'on', '--seat', 'worker'], owner, opts), owner.err).toBe(0);
  expect(w.effective(w.root, 'worker')).toBe('on');
  expect(w.effective(w.root, 'op')).toBe('off');
});

test('unverifiable policy chain fails closed to off when no last verified value exists', () => {
  const w = world();
  const policyFile = entitiesPath(w.home);
  writeFileSync(policyFile, 'entities:\n  acme:\n    policies:\n      codex-thread-isolation:\n        value: on\n        signature: invalid-sig\n');
  const resolved = resolveCodexThreadIsolationPolicy({ home: w.home, root: w.root, seat: 'worker', now: NOW });
  expect(resolved.ok).toBe(false);
  expect(resolved.value).toBe('off');
  expect(codexThreadIsolationForSeat({ home: w.home, root: w.root, seat: 'worker', now: NOW })).toBe('off');
});

test('unverifiable policy chain fails closed to the seat last verified value (on stays on; later verified off stays off)', async () => {
  const w = world();
  const opts = { home: w.home, now: NOW };
  const owner = testIo(w.root, { kind: 'owner' });

  // 1. Verify worker=on (recorded as last verified value), while op remains off.
  expect(await runPolicy(['set', 'seat', 'codex-thread-isolation', 'on', '--seat', 'worker'], owner, opts), owner.err).toBe(0);
  expect(w.effective(w.root, 'worker')).toBe('on');
  expect(w.effective(w.root, 'op')).toBe('off');

  // 2. Corrupt entities.yaml: worker holds its last verified 'on', while op stays 'off'.
  const policyFile = entitiesPath(w.home);
  writeFileSync(policyFile, 'entities:\n  acme:\n    policies:\n      codex-thread-isolation:\n        value: off\n        signature: invalid-sig\n');
  const brokenWorker = resolveCodexThreadIsolationPolicy({ home: w.home, root: w.root, seat: 'worker', now: NOW });
  expect(brokenWorker.ok).toBe(false);
  expect(brokenWorker.value).toBe('on');
  expect(codexThreadIsolationForSeat({ home: w.home, root: w.root, seat: 'worker', now: NOW })).toBe('on');

  const brokenOp = resolveCodexThreadIsolationPolicy({ home: w.home, root: w.root, seat: 'op', now: NOW });
  expect(brokenOp.ok).toBe(false);
  expect(brokenOp.value).toBe('off');
  expect(codexThreadIsolationForSeat({ home: w.home, root: w.root, seat: 'op', now: NOW })).toBe('off');

  // 2b. Even if team.yaml itself is unreadable, worker still holds its last verified 'on'.
  const teamYamlPath = join(w.root, '.agents', 'team.yaml');
  const originalTeamYaml = readFileSync(teamYamlPath, 'utf8');
  writeFileSync(teamYamlPath, ':::not valid yaml[[[');
  expect(codexThreadIsolationForSeat({ home: w.home, root: w.root, seat: 'worker', now: NOW })).toBe('on');
  expect(codexThreadIsolationForSeat({ home: w.home, root: w.root, seat: 'op', now: NOW })).toBe('off');
  writeFileSync(teamYamlPath, originalTeamYaml);

  // 3. Remove broken entities.yaml, explicitly unset worker back to verified 'off', then corrupt again:
  //    worker's last verified value is now 'off', so the broken read must return 'off'.
  rmSync(policyFile, { force: true });
  expect(await runPolicy(['unset', 'seat', 'codex-thread-isolation', '--seat', 'worker'], owner, opts), owner.err).toBe(0);
  expect(w.effective(w.root, 'worker')).toBe('off');
  writeFileSync(policyFile, 'entities:\n  acme:\n    policies:\n      codex-thread-isolation:\n        value: on\n        signature: invalid-sig\n');
  const brokenAfterOff = resolveCodexThreadIsolationPolicy({ home: w.home, root: w.root, seat: 'worker', now: NOW });
  expect(brokenAfterOff.ok).toBe(false);
  expect(brokenAfterOff.value).toBe('off');
  expect(codexThreadIsolationForSeat({ home: w.home, root: w.root, seat: 'worker', now: NOW })).toBe('off');
});

test('placed entity main can switch codex-thread-isolation locally at entity, project, team, and seat levels', async () => {
  const w = world();
  const opts = { home: w.home, now: NOW };
  const main = testIo(w.root, w.main);

  expect(await runPolicy(['set', 'seat', 'codex-thread-isolation', 'on', '--seat', 'worker'], main, opts), main.err).toBe(0);
  expect(w.effective(w.root, 'worker')).toBe('on');
  expect(readFileSync(join(w.root, '.agents', 'team.log'), 'utf8')).toContain('setter: chief@acme, entity main orchestrator');

  expect(await runPolicy(['unset', 'seat', 'codex-thread-isolation', '--seat', 'worker'], main, opts), main.err).toBe(0);
  expect(w.effective(w.root, 'worker')).toBe('off');

  expect(await runPolicy(['set', 'team', 'codex-thread-isolation', 'on'], main, opts), main.err).toBe(0);
  expect(w.effective()).toBe('on');
  expect(await runPolicy(['set', 'team', 'codex-thread-isolation', 'off'], main, opts), main.err).toBe(0);
  expect(w.effective()).toBe('off');
});

test.each(['lead', 'op', 'worker', 'unplaced-chief'])('%s cannot set or unset codex-thread-isolation, even in dev mode', async (name) => {
  const w = world();
  const opts = { home: w.home, now: NOW };
  expect(writePolicySet(w.home, { level: 'entity', target: 'acme', name: 'dev-mode', value: 'on' }, { now: NOW }).ok).toBe(true);
  const caller: Caller = name === 'unplaced-chief'
    ? { ...w.main, kind: 'seat', pane: 'wrong-pane' }
    : { kind: 'seat', name, pane: `app-${name}`, session: 'app' };
  const io = testIo(w.root, caller);
  for (const args of [
    ['set', 'team', 'codex-thread-isolation', 'on'],
    ['unset', 'team', 'codex-thread-isolation'],
    ['set', 'seat', 'codex-thread-isolation', 'on', '--seat', 'worker'],
    ['set', 'team', 'codex-thread-isolation', 'on', '--dry-run'],
  ]) {
    expect(await runPolicy(args, io, opts), `${name} ${args.join(' ')}`).toBe(1);
  }
  expect(w.effective()).toBe('off');
});

test('client grants never switch codex-thread-isolation', async () => {
  const w = world();
  const io = testIo(w.root, { kind: 'owner' });
  io.general = { grant: 'test-grant', key: 'test-key', clientId: 'test-client', grantId: 'test-id' };
  expect(await runPolicy(['set', 'team', 'codex-thread-isolation', 'on'], io, { home: w.home, now: NOW })).toBe(1);
  expect(w.effective()).toBe('off');
});

const SSH: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 38, name: 'sshd' }, { pid: 1, name: 'systemd' }];
function ssh(root: string, chain = SSH): TestIo {
  const io = testIo(root, { kind: 'unplaced', reason: 'synthetic ssh caller', pinned: true });
  io.callerSources = () => ({ ancestors: () => chain, agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
  return io;
}

test('remote-main policy-set allows codex-thread-isolation for admitted entity main at team and seat levels', async () => {
  const w = world();
  const store = seatOwner(w.home);
  const opts = { home: w.home, now: () => NOW, ownerSeatStore: store };
  const claim = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', 'source'];
  const request = testIo(w.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...claim, '--request'], request, { ...opts, ownerSeatStore: { ...store, available: () => false } }), request.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(request.out)?.[1];
  expect(id).toBeDefined();
  expect(approveOwnerAction(w.home, id!, 'oui', store, NOW).ok).toBe(true);
  expect(await runRemoteMain([...claim, '--approval', id!], testIo(w.home, { kind: 'owner-no-tty' }), opts)).toBe(0);

  const seatArgs = ['policy-set', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', 'source', '--team', 'app', '--name', 'codex-thread-isolation', '--value', 'on', '--level', 'seat', '--seat', 'worker'];
  const seatIo = ssh(w.root);
  expect(await runRemoteMain(seatArgs, seatIo, opts), seatIo.err).toBe(0);
  expect(w.effective(w.root, 'worker')).toBe('on');
  expect(w.effective(w.root, 'op')).toBe('off');

  const teamArgs = ['policy-set', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', 'source', '--team', 'app', '--name', 'codex-thread-isolation', '--value', 'on', '--level', 'team'];
  const teamIo = ssh(w.root);
  expect(await runRemoteMain(teamArgs, teamIo, opts), teamIo.err).toBe(0);
  expect(w.effective(w.root, 'op')).toBe('on');
});
