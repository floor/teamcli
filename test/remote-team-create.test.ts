// The entity main orchestrator creates, staffs and starts a team on another machine over its
// admitted remote-main ssh route (`team init/add/up --machine <node>` ->
// `team remote-main team-init/team-add/team-up`).
// Synthetic fixtures only: injected RemoteMainRun and runners, no network or real credentials.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { realSources as realAddSources, runAdd } from '../src/commands/add.ts';
import { runInit } from '../src/commands/init.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { realSources as realUpSources, runUp } from '../src/commands/up.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { getTeam, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-11T18:30:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];
const LOCAL_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'login' },
  { pid: 1, name: 'launchd' },
];

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function makeGitRepo(dir: string, name: string): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, 'README.md'), `# ${name}\n`);
  execFileSync('git', ['add', 'README.md'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });
  return root;
}

function makeTeam(dir: string, home: string, project: string, seats: string[], entity = 'acme'): string {
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true });
  const seatLines = seats
    .map(
      (seat, i) =>
        `  - role: ${i === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    )
    .join('');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${project}\nentity: ${entity}\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\nseats:\n${seatLines}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[project] ??= emptySession());
    for (const seat of seats) sess.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project,
    entity,
    projectId: null,
    session: project,
    root,
    lobby,
    lobbies: { [project]: lobby },
    roster: seats.map((seat, i) => ({
      agent: `agt_${createHash('sha256').update(`${project}/${seat}`).digest('hex').slice(0, 12)}`,
      seat,
      role: i === 0 ? 'coordinator' : 'implementer',
      ...(i === 0 ? { leads: true } : {}),
    })),
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  return root;
}

function sshIo(cwd: string, chain: Process[] = SSH_CHAIN): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => chain,
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

async function setupServer() {
  const dir = tempDir('rtc-srv-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store: FakeStore = seatOwner(home);
  const words = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
  const asked = testIo(home, { kind: 'owner-no-tty' });
  const pendingStore = { ...store, available: () => false };
  expect(await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = testIo(home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], apply, { home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);
  const newRepo = makeGitRepo(dir, 'acme-site');
  const otherTeam = makeTeam(dir, home, 'other-team', ['orchestrator'], 'other-entity');
  return { dir, home, store, newRepo, otherTeam };
}

describe('remote team create (init, add, up)', () => {
  test.each([false, true])('remote --cli is refused locally without transport (json=%s)', async (json) => {
    const dir = tempDir('remote-cli-refusal-');
    const home = join(dir, 'home');
    mkdirSync(home);
    const root = makeTeam(dir, home, 'sample', ['main-agent'], 'sample');
    const policy = writePolicySet(home, { level: 'entity', target: 'sample', name: 'alarm-sources', value: 'peer=sample@peer' }, { now: NOW });
    if (!policy.ok) throw new Error(policy.why);
    let calls = 0;
    const io = testIo(root, { kind: 'seat', name: 'main-agent', pane: 'pane-main-agent', session: 'sample' });
    const code = await runAdd([
      'review-seat@target-team', ...(json ? ['--machine=peer', '--json'] : ['--machine', 'peer']),
      '--cli', 'claude-code', '--model', 'deepseek-flash', '--dry-run',
    ], io, {
      ...realAddSources, home, now: () => NOW,
      remoteRun() { calls++; return { ok: true, code: 0, stdout: 'unexpected transport', stderr: '' }; },
    });
    expect(code).toBe(2);
    const message = '--cli is not supported with --machine; use --like, --preset or --recipe for a remote add';
    if (json) expect(JSON.parse(io.out).error).toMatchObject({ id: 'add.invocation', message });
    else expect(io.err).toContain(message);
    expect(calls).toBe(0);
  });

  test('server remote-main team-init, team-add and team-up admit entity main only, create real team in entity+project, and refuse --for, owner flags and unadmitted callers', async () => {
    const srv = await setupServer();
    const added: Array<{ argv: string[]; cwd: string }> = [];
    const upped: Array<{ argv: string[]; cwd: string }> = [];
    const addRunner = async (argv: string[], io: { cwd: string }) => { added.push({ argv, cwd: io.cwd }); return 0; };
    const upRunner = async (argv: string[], io: { cwd: string }) => { upped.push({ argv, cwd: io.cwd }); return 0; };

    // 1. --for refused (exit 2) on all three verbs
    expect(await runRemoteMain(
      ['team-init', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--root', srv.newRepo],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    )).toBe(2);
    expect(await runRemoteMain(
      ['team-add', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'acme-site', '--seat', 'builder-1', '--preset', 'codex'],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, addRunner },
    )).toBe(2);
    expect(await runRemoteMain(
      ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'acme-site'],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
    )).toBe(1);

    // 2. Owner-only flags refused (exit 2) on server side
    for (const badFlag of [['--general', 'g.json'], ['--key', 'k.pem'], ['--abandon'], ['--fresh'], ['--file', 'x.yaml'], ['--session', 's'], ['--request'], ['--approval', 'oa_1']]) {
      expect(await runRemoteMain(
        ['team-init', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--root', srv.newRepo, ...badFlag],
        sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
      )).toBe(2);
    }

    // 3. Unadmitted callers refused (exit 1)
    expect(await runRemoteMain(
      ['team-init', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--root', srv.newRepo],
      sshIo(srv.home, LOCAL_CHAIN), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    )).toBe(1);
    expect(await runRemoteMain(
      ['team-init', '--entity', 'acme', '--as', 'other@acme', '--from-machine', MAC, '--root', srv.newRepo],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    )).toBe(1);
    expect(await runRemoteMain(
      ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'other-team'],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
    )).toBe(1);

    // 4. Admitted entity main runs real team-init with --project -> creates team in entity acme and joins project acme-web with no owner card
    const initIo = sshIo(srv.home);
    expect(await runRemoteMain(
      ['team-init', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--root', srv.newRepo, '--project', 'acme-web'],
      initIo, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    ), initIo.err).toBe(0);
    const created = getTeam(srv.home, teamIdOf(srv.newRepo));
    expect(created).not.toBeNull();
    expect(created?.entity).toBe('acme');
    expect(created?.projectId).toBe('acme-web');

    // 5. Admitted entity main runs team-add -> dispatches to addRunner on the new team root
    const addIo = sshIo(srv.home);
    expect(await runRemoteMain(
      ['team-add', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-site', '--seat', 'builder-1', '--preset', 'codex', '--role', 'builder'],
      addIo, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, addRunner },
    ), addIo.err).toBe(0);
    expect(added).toEqual([{ argv: ['builder-1', '--preset', 'codex', '--role', 'builder'], cwd: srv.newRepo }]);

    // 6. Admitted entity main runs team-up -> dispatches to upRunner on the new team root
    const upIo = sshIo(srv.home);
    expect(await runRemoteMain(
      ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-site'],
      upIo, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
    ), upIo.err).toBe(0);
    expect(upped).toEqual([{ argv: [], cwd: srv.newRepo }]);
  });

  test('Mac side `team init/add/up --machine` build exact ssh argvs for entity main and refuse owner flags, grand orchestrator and non-leads', async () => {
    const macDir = tempDir('rtc-mac-');
    const macHome = join(macDir, 'home');
    mkdirSync(macHome, { recursive: true });
    const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief']);
    const grandRoot = makeTeam(macDir, macHome, 'widgets', ['grand', 'helper']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const calls: Array<{ target: string; args: readonly string[] }> = [];
    const remoteRun = (target: string, args: readonly string[]) => {
      calls.push({ target, args });
      return { ok: true as const, code: 0, stdout: 'ok\n', stderr: '' };
    };

    const mainIo = () => testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });

    // Entity main: init, add, up
    const ioInit = mainIo();
    expect(await runInit(
      ['--machine', 'server', '--root', '/srv/repos/acme-site', '--project', 'acme-web'],
      ioInit, macHome, undefined, { loggedIn: () => true, now: () => NOW, remoteRun },
    ), ioInit.err).toBe(0);
    expect(calls[0]!.args).toEqual([
      'team-init', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC,
      '--root', '/srv/repos/acme-site', '--project', 'acme-web',
    ]);

    const ioAdd = mainIo();
    expect(await runAdd(
      ['builder-1@acme-site', '--machine', 'server', '--preset', 'codex', '--role', 'builder'],
      ioAdd, { ...realAddSources, home: macHome, now: () => NOW, remoteRun },
    ), ioAdd.err).toBe(0);
    expect(calls[1]!.args).toEqual([
      'team-add', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC,
      '--team', 'acme-site', '--seat', 'builder-1', '--preset', 'codex', '--role', 'builder',
    ]);

    const ioUp = mainIo();
    expect(await runUp(
      ['--machine', 'server', '--team', 'acme-site'],
      ioUp, { ...realUpSources, home: macHome, now: () => NOW, remoteRun },
    ), ioUp.err).toBe(0);
    expect(calls[2]!.args).toEqual([
      'team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC,
      '--team', 'acme-site',
    ]);

    // Owner-only flags refused (exit 2) on Mac side
    for (const bad of [['--general', 'g.json'], ['--key', 'k.pem'], ['--abandon'], ['--fresh'], ['--file', 'x.yaml'], ['--session', 's'], ['--request'], ['--approval', 'oa_1']]) {
      expect(await runInit(['--machine', 'server', '--root', '/srv/repos/acme-site', ...bad], mainIo(), macHome, undefined, { loggedIn: () => true, now: () => NOW, remoteRun })).toBe(2);
      expect(await runAdd(['builder-1@acme-site', '--machine', 'server', '--preset', 'codex', ...bad], mainIo(), { ...realAddSources, home: macHome, now: () => NOW, remoteRun })).toBe(2);
      expect(await runUp(['--machine', 'server', '--team', 'acme-site', ...bad], mainIo(), { ...realUpSources, home: macHome, now: () => NOW, remoteRun })).toBe(2);
    }

    // Grand orchestrator refused on init/add (exit 1); up forwards with --for grand@widgets (server checks teamInProject).
    const grandIo = () => testIo(grandRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'widgets' });
    expect(await runInit(['--machine', 'server', '--root', '/srv/repos/acme-site'], grandIo(), macHome, undefined, { loggedIn: () => true, now: () => NOW, remoteRun })).toBe(1);
    expect(await runAdd(['builder-1@acme-site', '--machine', 'server', '--preset', 'codex'], grandIo(), { ...realAddSources, home: macHome, now: () => NOW, remoteRun })).toBe(1);
    expect(await runUp(['--machine', 'server', '--team', 'acme-site'], grandIo(), { ...realUpSources, home: macHome, now: () => NOW, remoteRun })).toBe(0);
    expect(calls[3]!.args).toContain('--for');

    const helperIo = () => testIo(grandRoot, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'widgets' });
    expect(await runInit(['--machine', 'server', '--root', '/srv/repos/acme-site'], helperIo(), macHome, undefined, { loggedIn: () => true, now: () => NOW, remoteRun })).toBe(1);
    expect(await runAdd(['builder-1@acme-site', '--machine', 'server', '--preset', 'codex'], helperIo(), { ...realAddSources, home: macHome, now: () => NOW, remoteRun })).toBe(1);
    expect(await runUp(['--machine', 'server', '--team', 'acme-site'], helperIo(), { ...realUpSources, home: macHome, now: () => NOW, remoteRun })).toBe(1);
    expect(calls).toHaveLength(4);
  });
});
