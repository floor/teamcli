import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf, envelopeMatchesStanding } from '../src/approve/approval.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runConfig } from '../src/commands/config.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { runUp, type Launch, type UpSources } from '../src/commands/up.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { writeDevelopmentMode } from '../src/development_mode.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { getTeam, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { CLAUDE_IDLE, gitEnv, testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T21:15:00Z');
const PANE = 'synthetic-worker-pane'; const SPACE = 'synthetic-worker-space';
const BEFORE = 'SyntheticA · builder'; const AFTER = 'SyntheticB · builder';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function world(project = 'synthetic-target', protectedName?: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'config-nickname-up-'))); dirs.push(base);
  const home = join(base, 'home'); const root = join(base, project); const dir = join(root, '.agents');
  const lobby = join(home, '.config/team/lobby'); const file = join(dir, 'team.yaml');
  for (const at of [dir, lobby]) mkdirSync(at, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnv() });
  const text = `format: 1
project: ${project}
entity: demo
session: ${project}
coordinator: chief
operator: chief
lobby: ${lobby}
trust: [${root}, ${lobby}]
workspace:
  mode: shared
seats:
  - name: chief
${protectedName ? `    nickname: ${protectedName}\n    label: ${protectedName} · coordinator\n` : ''}    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    channel: off
    launch: claude --model claude-opus-5-5
  - name: worker
    role: builder
    nickname: SyntheticA
    label: ${BEFORE}
    cwd: .
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    channel: off
    launch: claude --model claude-opus-5-5
`;
  writeFileSync(file, text);
  const loaded = readTeamConfig(root, { home }); if (!loaded.ok) throw new Error(JSON.stringify(loaded));
  writeApproval(storePath(project, root, home), { approval: envelopeApprovalOf(loaded.team, root, NOW), file: text }, loaded.team.seats, home, NOW);
  updateState(dir, state => {
    const session = state.sessions[project] = emptySession();
    session.seats.chief = { stage: 'ready', pane: 'synthetic-chief-pane', workspace: 'synthetic-chief-space' };
    session.seats.worker = { stage: 'launched', pane: PANE, workspace: SPACE, start_cwd: root,
      launched: { shell: 100, cli: [200], cli_start: [2000] }, pane_shell: 100, pane_shell_start: 1000,
      waiting: { state: 'waiting-owner', classification: 'question' } };
  });
  upsertTeam(home, teamIdOf(root), { project, root, entity: 'demo', session: project, lobby, lifecycle: 'running',
    roster: [{ seat: 'chief', agent: 'agt_000000000001', role: 'coordinator', leads: true }, { seat: 'worker', agent: 'agt_000000000002', role: 'builder', nickname: 'SyntheticA' }] });
  let label = BEFORE; let clock = NOW.getTime(); let process = { shell: 100, foreground: [200] };
  let named = 'worker'; let panes = [PANE]; let shellBirth = 1000; let cliBirth = 2000;
  const renamed: string[] = []; let failRename = false;
  const agents = () => [{ name: named, pane: PANE, workspace: SPACE, agent: 'claude', cwd: root, status: 'idle' }];
  const workspaces = () => [{ id: SPACE, label }];
  const labelHost = {
    agents, workspaces, processInfo: () => process, processStartOf: (pid: number) => pid === 100 ? shellBirth : cliBirth,
    workspacePanes: () => panes,
    renameWorkspace: (_session: string, workspace: string, next: string) => {
      expect(workspace).toBe(SPACE); renamed.push(next); if (failRename) return false; label = next; return true;
    },
  };
  const unexpected = () => { throw new Error('a nickname change must not create, close or launch a pane'); };
  const launch: Launch = {
    sessionState: () => 'running', startServer: () => true, sessionUp: () => true,
    createWorkspace: unexpected, paneRun: unexpected, closeWorkspace: unexpected,
    renameAgent: () => true, agentPanes: () => panes, agents, workspacePanes: () => panes,
    paneText: () => CLAUDE_IDLE, typeText: () => true, pressEnter: () => true,
    foreground: () => ['claude'], agentStatus: () => 'idle', processInfo: () => process,
    processStartOf: labelHost.processStartOf, sleep: async ms => { clock += ms; }, now: () => new Date(clock),
    secretStore: null,
  };
  const upSources: UpSources = { home, sockets: join(base, 'no-sockets'), sessionRunning: () => true, sessionState: () => 'running',
    agents, workspaces, launch, now: () => new Date(clock), sleep: async ms => { clock += ms; },
    doctor: { version: () => '2.1.346', onPath: () => true, loggedIn: () => true, herdrVersion: () => '0.9.5', sessionRunning: () => true, now: () => NOW, home } };
  const configSources = { home, env: {}, now: () => NOW, agents, labelHost };
  return { home, root, dir, file, project, labelHost, upSources, configSources, renamed,
    label: () => label,
    fault: (kind: string) => {
      if (kind === 'label') label = 'SyntheticForeign · builder';
      if (kind === 'process') process = { shell: 100, foreground: [201] };
      if (kind === 'shell-birth') shellBirth++;
      if (kind === 'cli-birth') cliBirth++;
      if (kind === 'foreign-name') named = 'other';
      if (kind === 'extra-pane') panes = [PANE, 'synthetic-other-pane'];
      if (kind === 'rename-failure') failRename = true;
      if (kind === 'no-identity') updateState(dir, s => { delete s.sessions[project]!.seats.worker!.launched; });
      if (kind === 'duplicate-seat') updateState(dir, s => { s.sessions[project]!.seats.other = { stage: 'ready', pane: PANE, workspace: SPACE }; });
    } };
}

function storeB(w: ReturnType<typeof world>) {
  // Simulate the prior installed writer: config and roster changed, the live title did not.
  writeFileSync(w.file, readFileSync(w.file, 'utf8').replaceAll('SyntheticA', 'SyntheticB'));
  const record = getTeam(w.home, teamIdOf(w.root))!;
  upsertTeam(w.home, teamIdOf(w.root), { roster: record.roster.map(line => line.seat === 'worker' ? { ...line, nickname: 'SyntheticB' } : line) });
}

for (const pairedLabel of [false, true]) test(`a lead may rename its protected seat on a signed team, paired label=${pairedLabel}`, async () => {
  const w = world(undefined, pairedLabel ? 'FixtureChiefA' : undefined);
  const approvalPath = join(storePath(w.project, w.root, w.home), 'approval.json');
  const signedBytes = readFileSync(approvalPath, 'utf8');
  const caller = { kind: 'seat' as const, name: 'chief', pane: 'synthetic-chief-pane', session: w.project };
  const io = testIo(w.root, caller);
  expect(await runConfig(['set', 'seats.chief.nickname', 'FixtureChiefB'], io, w.configSources), io.out + io.err).toBe(0);
  expect(io.out + io.err).not.toContain('--request');
  expect(readFileSync(approvalPath, 'utf8')).toBe(signedBytes);
  const standing = approvalStanding(w.root, w.home), loaded = readTeamConfig(w.root, { home: w.home });
  expect(standing.kind).toBe('verified'); expect(loaded.ok).toBe(true);
  if (standing.kind !== 'verified' || !loaded.ok) return;
  expect(envelopeMatchesStanding(standing, loaded.team, w.home)).toBe(true);
  for (const [field, value] of [['model', 'Claude Sonnet'], ['effort', 'high'], ['role', 'reviewer']]) {
    const changed = { ...loaded.team, seats: loaded.team.seats.map(seat => seat.name === 'chief' ? { ...seat, [field!]: value } : seat) };
    expect(envelopeMatchesStanding(standing, changed, w.home), field).toBe(false);
  }
  const role = testIo(w.root, caller);
  expect(await runConfig(['set', 'seats.chief.role', 'reviewer'], role, w.configSources)).not.toBe(0);
});

for (const field of ['nickname', 'label']) test(`setting the stored ${field} B repairs the proved live title A without rewriting config`, async () => {
  const w = world(); storeB(w); const text = readFileSync(w.file, 'utf8'); const before = statSync(w.file);
  const state = readFileSync(join(w.dir, 'team.state.json'), 'utf8'); const io = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', `seats.worker.${field}`, field === 'nickname' ? 'SyntheticB' : AFTER, '--json'], io, w.configSources), io.out + io.err).toBe(0);
  expect(w.label()).toBe(AFTER); expect(w.renamed).toEqual([AFTER]);
  expect(JSON.parse(io.out).changed).toBe(false); expect(io.err).toContain('workspace label updated');
  expect(readFileSync(w.file, 'utf8')).toBe(text); expect(statSync(w.file).ino).toBe(before.ino); expect(statSync(w.file).mtimeMs).toBe(before.mtimeMs);
  expect(readFileSync(join(w.dir, 'team.state.json'), 'utf8')).toBe(state);
  const up = testIo(w.root, { kind: 'owner' });
  expect(await runUp(['worker'], up, w.upSources), up.out + up.err).toBe(0);
});

for (const fault of ['process', 'shell-birth', 'cli-birth', 'foreign-name', 'extra-pane', 'no-identity', 'duplicate-seat']) {
  test(`a same-value repair refuses an unproved workspace (${fault})`, async () => {
    const w = world(); storeB(w); w.fault(fault); const io = testIo(w.root, { kind: 'owner' });
    expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources)).toBe(0);
    expect(w.label()).toBe(BEFORE); expect(w.renamed).toEqual([]);
    expect(io.err).toContain('workspace label was not changed'); expect(io.err).toContain('team restart worker');
  });
}

test('local config nickname A to B relabels only the proved live workspace, then up resumes its waiting seat', async () => {
  const w = world(); const io = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources), io.out + io.err).toBe(0);
  expect(w.label()).toBe(AFTER);
  expect(w.renamed).toEqual([AFTER]);
  const up = testIo(w.root, { kind: 'owner' });
  expect(await runUp(['worker'], up, w.upSources), up.out + up.err).toBe(0);
  expect(up.out + up.err).not.toContain('its workspace is labelled');
  expect(readState(w.dir).sessions[w.project]?.seats.worker?.stage).toBe('ready');
});

for (const fault of ['label', 'process', 'shell-birth', 'cli-birth', 'foreign-name', 'extra-pane', 'no-identity', 'duplicate-seat']) {
  test(`config never relabels an unproved workspace (${fault}) and says what to do next`, async () => {
    const w = world(); w.fault(fault); const before = w.label(); const io = testIo(w.root, { kind: 'owner' });
    expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources), io.out + io.err).toBe(0);
    expect(w.label()).toBe(before); expect(w.renamed).toEqual([]);
    expect(io.err).toContain('workspace label was not changed'); expect(io.err).toContain('team restart worker');
  });
}

test('a remaining unproved up label mismatch still refuses and names the next step', async () => {
  const w = world(); w.fault('label'); const io = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources)).toBe(0);
  const up = testIo(w.root, { kind: 'owner' });
  expect(await runUp(['worker'], up, w.upSources), up.out + up.err).toBe(1);
  expect(up.out + up.err).toContain('its workspace is labelled');
  expect(up.out + up.err).toContain('team restart worker'); expect(w.renamed).toEqual([]);
});

for (const sameValue of [false, true]) test(`a process replaced between proofs never relabels ${sameValue ? 'a stored value' : 'a changed value'}`, async () => {
  const w = world(); if (sameValue) storeB(w); const original = w.labelHost.processInfo; let reads = 0;
  w.labelHost.processInfo = () => ++reads >= 3 ? { shell: 100, foreground: [201] } : original();
  const io = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources)).toBe(0);
  expect(w.label()).toBe(BEFORE); expect(w.renamed).toEqual([]);
  expect(io.err).toContain('workspace label was not changed');
});

for (const sameValue of [false, true]) test(`a concurrent config edit cannot be overwritten by ${sameValue ? 'a stored-value repair' : 'a label update'}`, async () => {
  const w = world(); if (sameValue) storeB(w); const original = w.labelHost.processInfo; let reads = 0;
  w.labelHost.processInfo = () => {
    if (++reads === 3) writeFileSync(w.file, readFileSync(w.file, 'utf8').replaceAll('SyntheticB', 'SyntheticC'));
    return original();
  };
  const io = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources)).toBe(0);
  expect(w.label()).toBe(BEFORE); expect(w.renamed).toEqual([]);
  expect(io.err).toContain('configured name changed again');
});

test('a failed live rename keeps the written config and names the next step', async () => {
  const w = world(); w.fault('rename-failure'); const io = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources)).toBe(0);
  expect(w.label()).toBe(BEFORE); expect(w.renamed).toEqual([AFTER]);
  expect(readFileSync(w.file, 'utf8')).toContain('SyntheticB');
  expect(io.err).toContain('workspace rename failed'); expect(io.err).toContain('team restart worker');
});

test('a placed lead label edit uses the same proof, and an unchanged edit has no second live effect', async () => {
  const w = world(); const caller = { kind: 'seat' as const, name: 'chief', pane: 'synthetic-chief-pane', session: w.project };
  for (let i = 0; i < 2; i++) {
    const io = testIo(w.root, caller);
    expect(await runConfig(['set', 'seats.worker.label', AFTER], io, w.configSources), io.out + io.err).toBe(0);
  }
  expect(w.label()).toBe(AFTER); expect(w.renamed).toEqual([AFTER]);
});

for (const sameValue of [false, true]) test(`a config preflight and filed request leave ${sameValue ? 'a stored value' : 'a changed value'} alone`, async () => {
  const w = world(); if (sameValue) storeB(w); const before = readFileSync(w.file, 'utf8');
  const preview = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], preview, { ...w.configSources, planOnly: true })).toBe(0);
  const store = seatOwner(w.home); const request = testIo(w.root, { kind: 'owner-no-tty' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB', '--request'], request, { ...w.configSources, ownerSeatStore: store, present: false }), request.out + request.err).toBe(0);
  expect(w.label()).toBe(BEFORE); expect(w.renamed).toEqual([]); expect(readFileSync(w.file, 'utf8')).toBe(before);
});

test('a title changed after the same-value snapshot is not overwritten', async () => {
  const w = world(); storeB(w); const original = w.labelHost.workspaces; let reads = 0;
  w.labelHost.workspaces = () => ++reads >= 2 ? [{ id: SPACE, label: 'SyntheticConcurrent · builder' }] : original();
  const io = testIo(w.root, { kind: 'owner' });
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB'], io, w.configSources)).toBe(0);
  expect(w.renamed).toEqual([]); expect(io.err).toContain('workspace label was not changed');
});

test('dev mode does not turn a same-value protected-seat label set into a live relabel permission', async () => {
  const w = world(); storeB(w);
  writeFileSync(w.file, readFileSync(w.file, 'utf8').replace('operator: chief', 'operator: worker'));
  expect(writeDevelopmentMode({ home: w.home, mode: 'local-fast', now: NOW, caller: 'synthetic-owner' }).ok).toBe(true);
  const io = testIo(w.root, { kind: 'seat', name: 'chief', pane: 'synthetic-chief-pane', session: w.project });
  expect(await runConfig(['set', 'seats.worker.label', AFTER], io, w.configSources), io.out + io.err).toBe(0);
  expect(w.label()).toBe(BEFORE); expect(w.renamed).toEqual([]);
  expect(io.err).toContain('protected seat needs the owner or its signed approval');
});

for (const sameValue of [false, true]) test(`remote config and up repair ${sameValue ? 'the stored value' : 'a changed value'} on the proved peer workspace`, async () => {
  const client = world('demo'); const peer = world(); const store = seatOwner(peer.home);
  if (sameValue) storeB(peer);
  expect(writePolicySet(client.home, { level: 'entity', target: 'demo', name: 'alarm-sources', value: 'server=account@server' }, { now: NOW }).ok).toBe(true);
  const allow = ['allow', '--entity', 'demo', '--seat', 'chief@demo', '--from-machine', defaultMachineName()];
  const ask = testIo(peer.root, { kind: 'owner-no-tty' });
  const options = { home: peer.home, now: () => NOW, ownerSeatStore: store };
  expect(await runRemoteMain([...allow, '--request'], ask, { ...options, ownerSeatStore: { ...store, available: () => false } }), ask.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(ask.out)?.[1] ?? '';
  expect(approveOwnerAction(peer.home, id, 'oui', store, NOW).ok).toBe(true);
  expect(await runRemoteMain([...allow, '--approval', id], testIo(peer.root, { kind: 'owner-no-tty' }), options)).toBe(0);
  const ssh = () => {
    const io = testIo(peer.root, { kind: 'unplaced', reason: 'synthetic SSH' });
    io.callerSources = () => ({ ancestors: () => [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 1, name: 'systemd' }], agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
    return io;
  };
  const caller = { kind: 'seat' as const, name: 'chief', pane: 'synthetic-chief-pane', session: 'demo' };
  let routed: readonly string[] = [];
  const remoteRun = (_target: string, argv: readonly string[]) => { routed = argv; return { ok: true as const, code: 0, stdout: '', stderr: '' }; };
  expect(await runConfig(['set', 'seats.worker.nickname', 'SyntheticB', '--machine', 'server', '--team', peer.project], testIo(client.root, caller), { ...client.configSources, remoteRun })).toBe(0);
  const applied = ssh();
  expect(await runRemoteMain([...routed], applied, { ...options, configRunner: (argv, io, sources) => runConfig(argv, io, { ...sources, labelHost: peer.labelHost }) }), applied.out + applied.err).toBe(0);
  expect(peer.label()).toBe(AFTER); expect(peer.renamed).toEqual([AFTER]); expect(client.label()).toBe(BEFORE);
  expect(await runUp(['worker', '--machine', 'server', '--team', peer.project], testIo(client.root, caller), { ...client.upSources, remoteRun })).toBe(0);
  const up = ssh();
  expect(await runRemoteMain([...routed], up, { ...options, upRunner: (argv, io) => runUp(argv, io, peer.upSources) }), up.out + up.err).toBe(0);
  expect(readState(peer.dir).sessions[peer.project]?.seats.worker?.stage).toBe('ready');
});
