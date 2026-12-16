// The entity main orchestrator refreshes a remote machine's daemon over its admitted
// remote-main ssh route (`team daemon refresh --machine <node>` -> `team remote-main daemon-refresh`).
// Synthetic fixtures only: injected RemoteMainRun and fake ServiceManager, no network or live service calls.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runDaemon } from '../src/commands/daemon.ts';
import { runProjects, realSources as realProjectSources } from '../src/commands/projects.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { daemonPlannedRestartPath } from '../src/daemon/paths.ts';
import { readPlannedDaemonRestart } from '../src/daemon/planned-restart.ts';
import type { ServiceManager, ServicePlan, ServiceProgram } from '../src/daemon/service.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { activate, checkActors, floorState, UNREADABLE_ACTORS_ROLLBACK_MS, type FloorActor } from '../src/queue/floor.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { remoteMainSshArgv } from '../src/remote-main/route.ts';
import { emptySession, updateState } from '../src/state.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-11T17:20:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];
const LOCAL_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 1, name: 'launchd' },
];

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTeam(dir: string, home: string, name: string, seats: string[], projectId: string | null = null): string {
  const root = join(dir, name);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity: 'acme' });
  mkdirSync(lobby, { recursive: true });
  const lines = seats
    .map(
      (seat, at) =>
        `  - role: ${at === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    )
    .join('');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${name}\nentity: acme\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${name}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\nseats:\n${lines}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const session = (state.sessions[name] ??= emptySession());
    for (const seat of seats) session.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project: name,
    entity: 'acme',
    projectId,
    session: name,
    root,
    roster: seats.map((seat, at) => ({
      agent: `agt_${createHash('sha256').update(`${name}/${seat}`).digest('hex').slice(0, 12)}`,
      seat,
      role: at === 0 ? 'coordinator' : 'implementer',
      ...(at === 0 ? { leads: true } : {}),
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

function fakeServiceManager(home: string): { service: ServiceManager; installs: ServiceProgram[] } {
  const installs: ServiceProgram[] = [];
  const unitPath = join(home, '.config', 'systemd', 'user', 'teamcli-daemon.service');
  const buildArgs = (program: ServiceProgram) => {
    const args = [program.execPath, program.entry, 'daemon', 'run', '--started-by', 'service-manager'];
    if (program.presence) args.push('--presence');
    if (program.watch) args.push('--watch');
    if (program.sendServer) args.push('--send-server');
    return args;
  };
  const service: ServiceManager = {
    kind: 'system-service-manager',
    unitPath: () => unitPath,
    job: () => ({ pid: 4242, program: '/usr/bin/node' }),
    plan(_homePath: string, program: ServiceProgram) {
      return { unitPath, program: buildArgs(program) };
    },
    unit() {
      return {
        path: unitPath,
        label: 'teamcli-daemon',
        ownerUid: 1000,
        mode: 0o600,
        programArguments: ['/usr/bin/node', '/old/team.js', 'daemon', 'run', '--started-by', 'service-manager', '--presence', '--watch'],
      };
    },
    install(_homePath: string, program: ServiceProgram) {
      installs.push(program);
      return { ok: true, unitPath, program: buildArgs(program) };
    },
    restart() {
      const ok = { ok: true as const, unitPath, program: [] as string[], undo: () => ok };
      return ok;
    },
    uninstall() {
      return { ok: true, unitPath, removed: true };
    },
  };
  return { service, installs };
}

async function setupServer() {
  const dir = tempDir('rdr-srv-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store: FakeStore = seatOwner(home);
  const words = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
  const asked = testIo(home, { kind: 'owner-no-tty' });
  const pendingStore = { ...store, available: () => false };
  expect(await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const allowed = testIo(home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], allowed, { home, now: () => NOW, ownerSeatStore: store }), allowed.err).toBe(0);
  return { dir, home, store };
}

describe('remote daemon refresh', () => {
  test('admitted entity main refreshes server daemon keeping unit opt-ins; --for and unadmitted callers refuse', async () => {
    const srv = await setupServer();
    const { service, installs } = fakeServiceManager(srv.home);
    const daemonSources = {
      home: srv.home,
      service,
      program: { execPath: '/usr/bin/node', entry: '/new/team.js' },
      now: () => NOW,
      version: '0.5.26',
      sleep: async () => {},
      health: async () => ({
        state: 'running' as const,
        pid: 4242,
        startedAt: NOW.toISOString(),
        version: '0.5.26',
        roots: [],
        probe: { state: 'answered' as const },
      } as unknown as Awaited<ReturnType<typeof import('../src/daemon/health.ts').daemonHealth>>),
    };

    // 1. Admitted entity main over ssh -> installs/refreshes keeping --presence and --watch
    const okIo = sshIo(srv.home);
    const code = await runRemoteMain(
      ['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC],
      okIo,
      { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, daemon: daemonSources },
    );
    expect(code, okIo.err + okIo.out).toBe(0);
    expect(installs).toHaveLength(1);
    expect(installs[0]!.presence).toBe(true);
    expect(installs[0]!.watch).toBe(true);
    expect(okIo.out).toContain('installed');

    // 1b. Target-machine daemon-refresh writes the planned-restart marker on the target home so
    //     all four active roots hosted there stay active across > 90 s unreadable state, clears
    //     the marker once answered, and writes nothing on --dry-run.
    messageKeyOf(srv.home);
    const daemonAtFloor: FloorActor = { kind: 'daemon', name: 'daemon', pid: 4242, build: '0.5.26', level: 3 };
    const hostedRoots = ['root-1', 'root-2', 'root-3', 'root-4'].map((name) => {
      const root = join(srv.dir, name);
      mkdirSync(root, { recursive: true });
      expect(activate(root, { home: srv.home, build: '0.5.26', actors: () => [daemonAtFloor] }).kind).toBe('activated');
      return root;
    });
    const t0 = NOW.getTime();
    let sawTargetMarker = false;
    const midStates: string[] = [];
    const origInstall = service.install.bind(service);
    service.install = (targetHome, program) => {
      const marker = readPlannedDaemonRestart(targetHome, t0 + 1_000);
      sawTargetMarker = marker !== null && marker.reason === 'install';
      for (const root of hostedRoots) checkActors(root, targetHome, null, t0);
      for (const root of hostedRoots) {
        midStates.push(checkActors(root, targetHome, null, t0 + UNREADABLE_ACTORS_ROLLBACK_MS + 20_000).kind);
      }
      return origInstall(targetHome, program);
    };
    const dryIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--dry-run'],
        dryIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, daemon: daemonSources },
      ),
      dryIo.err,
    ).toBe(0);
    expect(existsSync(daemonPlannedRestartPath(srv.home))).toBe(false);

    const refreshIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC],
        refreshIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, daemon: daemonSources },
      ),
      refreshIo.err,
    ).toBe(0);
    expect(sawTargetMarker).toBe(true);
    expect(midStates).toEqual(['active', 'active', 'active', 'active']);
    for (const root of hostedRoots) expect(floorState(root, srv.home).kind).toBe('active');
    expect(existsSync(daemonPlannedRestartPath(srv.home))).toBe(false);
    service.install = origInstall;
    installs.length = 1;

    // 2. --for origin (project grand orchestrator) is refused
    const forIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets'],
        forIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, daemon: daemonSources },
      ),
    ).toBe(2);
    expect(installs).toHaveLength(1);

    // 3. No sshd ancestry -> refused
    const noSshIo = sshIo(srv.home, LOCAL_CHAIN);
    expect(
      await runRemoteMain(
        ['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC],
        noSshIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, daemon: daemonSources },
      ),
    ).toBe(1);

    // 4. Wrong --as -> refused
    const wrongAsIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['daemon-refresh', '--entity', 'acme', '--as', 'other@acme', '--from-machine', MAC],
        wrongAsIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, daemon: daemonSources },
      ),
    ).toBe(1);

    // 5. Seat caller -> refused
    const seatIo = testIo(srv.home, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(
      await runRemoteMain(
        ['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC],
        seatIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, daemon: daemonSources },
      ),
    ).toBe(1);
    expect(installs).toHaveLength(1);
  });

  test('Mac side `team daemon refresh --machine <node>` builds exact ssh argv for entity main and refuses grand orchestrator and non-leads', async () => {
    const macDir = tempDir('rdr-mac-');
    const macHome = join(macDir, 'home');
    mkdirSync(macHome, { recursive: true });
    const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief']);
    const grandRoot = makeTeam(macDir, macHome, 'widgets', ['grand', 'helper']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const calls: Array<{ target: string; args: readonly string[] }> = [];
    const remoteRun = (target: string, args: readonly string[]) => {
      calls.push({ target, args });
      return { ok: true as const, code: 0, stdout: 'installed for /home/acme\n', stderr: '' };
    };

    // Entity main -> runs over ssh with exact daemon-refresh argv
    const mainIo = testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(
      await runDaemon(['refresh', '--machine', 'server'], mainIo, { home: macHome, now: () => NOW, remoteRun }),
      mainIo.err,
    ).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.target).toBe('acme@server');
    expect(calls[0]!.args).toEqual(['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC]);
    expect(remoteMainSshArgv(calls[0]!.target, calls[0]!.args)).toContain('acme@server');

    // Project grand orchestrator -> refused
    const grandIo = testIo(grandRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'widgets' });
    expect(
      await runDaemon(['refresh', '--machine', 'server'], grandIo, { home: macHome, now: () => NOW, remoteRun }),
    ).toBe(1);
    expect(calls).toHaveLength(1);

    // Non-lead seat -> refused
    const helperIo = testIo(grandRoot, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'widgets' });
    expect(
      await runDaemon(['refresh', '--machine', 'server'], helperIo, { home: macHome, now: () => NOW, remoteRun }),
    ).toBe(1);
    expect(calls).toHaveLength(1);
  });

  test('admitted entity main joins a server team to a project; --for send then passes teamInProject; unadmitted callers and --for on project-join refuse', async () => {
    const srv = await setupServer();
    // Register a server team that starts as its own project (projectId: null)
    makeTeam(srv.dir, srv.home, 'widgets-opt', ['lead']);

    // Before project-join: a --for send from grand@widgets is refused by teamInProject
    const preSendIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['send', 'lead@widgets-opt', 'hi', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets'],
        preSendIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
      ),
    ).toBe(1);
    expect(preSendIo.err).toContain('team widgets-opt is not in project widgets');

    // 1. --for on project-join -> refused (exit 2)
    const forIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['project-join', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'widgets-opt', '--project', 'widgets'],
        forIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
      ),
    ).toBe(2);

    // 2. No sshd ancestry -> refused (exit 1)
    const localIo = sshIo(srv.home, LOCAL_CHAIN);
    expect(
      await runRemoteMain(
        ['project-join', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--project', 'widgets'],
        localIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
      ),
    ).toBe(1);

    // 3. Wrong --as -> refused (exit 1)
    const wrongAsIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['project-join', '--entity', 'acme', '--as', 'other@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--project', 'widgets'],
        wrongAsIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
      ),
    ).toBe(1);

    // 4. Seat caller -> refused (exit 1)
    const seatIo = testIo(srv.home, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(
      await runRemoteMain(
        ['project-join', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--project', 'widgets'],
        seatIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
      ),
    ).toBe(1);

    // 5. Admitted entity main joins widgets-opt to project widgets -> exit 0
    const joinIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['project-join', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--project', 'widgets'],
        joinIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
      ),
      joinIo.err,
    ).toBe(0);
    expect(joinIo.out).toContain('widgets-opt');
    expect(joinIo.out).toContain('widgets');

    // 6. Now a --for send from grand@widgets passes teamInProject (no longer refused with "not in project")
    const postSendIo = sshIo(srv.home);
    await runRemoteMain(
      ['send', 'lead@widgets-opt', 'hi', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets'],
      postSendIo,
      { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    );
    expect(postSendIo.err).not.toContain('not in project');
  });

  test('Mac side `team projects join --machine <node> --team <t> --project <p>` builds exact ssh argv for entity main and refuses grand orchestrator and non-leads', async () => {
    const macDir = tempDir('rdr-proj-mac-');
    const macHome = join(macDir, 'home');
    mkdirSync(macHome, { recursive: true });
    const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief']);
    const grandRoot = makeTeam(macDir, macHome, 'widgets', ['grand', 'helper']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const calls: Array<{ target: string; args: readonly string[] }> = [];
    const remoteRun = (target: string, args: readonly string[]) => {
      calls.push({ target, args });
      return { ok: true as const, code: 0, stdout: 'team remote-main: team widgets-opt joined project widgets\n', stderr: '' };
    };
    const projSources = { ...realProjectSources, home: macHome, remoteRun };

    // Entity main -> runs over ssh with exact project-join argv
    const mainIo = testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(
      await runProjects(['join', '--machine', 'server', '--team', 'widgets-opt', '--project', 'widgets'], mainIo, projSources),
      mainIo.err,
    ).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.target).toBe('acme@server');
    expect(calls[0]!.args).toEqual([
      'project-join', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--project', 'widgets',
    ]);

    // Project grand orchestrator -> refused
    const grandIo = testIo(grandRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'widgets' });
    expect(
      await runProjects(['join', '--machine', 'server', '--team', 'widgets-opt', '--project', 'widgets'], grandIo, projSources),
    ).toBe(1);
    expect(calls).toHaveLength(1);

    // Non-lead seat -> refused
    const helperIo = testIo(grandRoot, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'widgets' });
    expect(
      await runProjects(['join', '--machine', 'server', '--team', 'widgets-opt', '--project', 'widgets'], helperIo, projSources),
    ).toBe(1);
    expect(calls).toHaveLength(1);
  });
});
