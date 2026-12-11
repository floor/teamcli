// The entity main orchestrator restarts a seat on another machine over its admitted
// remote-main ssh route (`team restart <seat>@<team> --machine <node>` -> `team remote-main seat-restart`).
// Synthetic fixtures only: injected RemoteMainRun and restart runner, no network or live panes.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { realSources as realRestartSources, runRestart } from '../src/commands/restart.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { writeRemoteTeams } from '../src/remote-main/route.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-11T17:50:00.000Z');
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

async function setupServer(): Promise<{ dir: string; home: string; store: FakeStore; teamRoot: string; otherRoot: string }> {
  const dir = tempDir('rsr-srv-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store: FakeStore = seatOwner(home);
  const words = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
  const asked = testIo(home, { kind: 'owner-no-tty' });
  const pendingStore = { ...store, available: () => false };
  expect(await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(id).not.toBe('');
  expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = testIo(home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], apply, { home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);
  const teamRoot = makeTeam(dir, home, 'widgets-opt', ['orchestrator'], 'acme');
  const otherRoot = makeTeam(dir, home, 'other-team', ['orchestrator'], 'other-entity');
  return { dir, home, store, teamRoot, otherRoot };
}

describe('remote seat restart', () => {
  test('admitted entity main restarts a server seat; --for, other-entity and unadmitted callers refuse', async () => {
    const srv = await setupServer();
    const restarted: Array<{ argv: string[]; cwd: string }> = [];
    const restartRunner = async (argv: string[], io: { cwd: string }) => {
      restarted.push({ argv, cwd: io.cwd });
      return 0;
    };

    // 1. Admitted entity main -> calls restartRunner with exact args and team root
    const okIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--seat', 'orchestrator', '--dry-run'],
        okIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, restartRunner },
      ),
      okIo.err,
    ).toBe(0);
    expect(restarted).toEqual([{ argv: ['orchestrator', '--dry-run'], cwd: srv.teamRoot }]);

    // 1b. --abandon is owner-only -> refused (exit 2), restartRunner not called
    const abandonIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--seat', 'orchestrator', '--abandon'],
        abandonIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, restartRunner },
      ),
    ).toBe(2);

    // 2. --for origin -> refused (exit 2)
    const forIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'widgets-opt', '--seat', 'orchestrator'],
        forIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, restartRunner },
      ),
    ).toBe(2);

    // 3. No sshd ancestry -> refused (exit 1)
    expect(
      await runRemoteMain(
        ['seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--seat', 'orchestrator'],
        sshIo(srv.home, LOCAL_CHAIN),
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, restartRunner },
      ),
    ).toBe(1);

    // 4. Wrong --as -> refused (exit 1)
    expect(
      await runRemoteMain(
        ['seat-restart', '--entity', 'acme', '--as', 'other@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--seat', 'orchestrator'],
        sshIo(srv.home),
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, restartRunner },
      ),
    ).toBe(1);

    // 5. Seat caller -> refused (exit 1)
    expect(
      await runRemoteMain(
        ['seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--seat', 'orchestrator'],
        testIo(srv.home, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' }),
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, restartRunner },
      ),
    ).toBe(1);

    // 6. Team of another entity -> refused (exit 1)
    expect(
      await runRemoteMain(
        ['seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'other-team', '--seat', 'orchestrator'],
        sshIo(srv.home),
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, restartRunner },
      ),
    ).toBe(1);

    expect(restarted).toHaveLength(1);
  });

  test('Mac side `team restart <seat>@<team> --machine <node>` builds exact ssh argv for entity main and refuses grand orchestrator and non-leads', async () => {
    const macDir = tempDir('rsr-mac-');
    const macHome = join(macDir, 'home');
    mkdirSync(macHome, { recursive: true });
    const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief']);
    const grandRoot = makeTeam(macDir, macHome, 'widgets', ['grand', 'helper']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const calls: Array<{ target: string; args: readonly string[] }> = [];
    const remoteRun = (target: string, args: readonly string[]) => {
      calls.push({ target, args });
      return { ok: true as const, code: 0, stdout: 'orchestrator: restarted\n', stderr: '' };
    };
    const restartSources = { ...realRestartSources, home: macHome, now: () => NOW, remoteRun };

    // Entity main -> runs over ssh with exact seat-restart argv
    const mainIo = testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(
      await runRestart(['orchestrator@widgets-opt', '--machine', 'server', '--dry-run'], mainIo, restartSources),
      mainIo.err,
    ).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.target).toBe('acme@server');
    expect(calls[0]!.args).toEqual([
      'seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt', '--seat', 'orchestrator', '--dry-run',
    ]);

    // --abandon is owner-only -> refused on Mac --machine path too (exit 2), ssh never called
    const abandonMacIo = testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(
      await runRestart(['orchestrator@widgets-opt', '--machine', 'server', '--abandon'], abandonMacIo, restartSources),
    ).toBe(2);
    expect(calls).toHaveLength(1);

    // Project grand orchestrator -> refused
    const grandIo = testIo(grandRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'widgets' });
    expect(
      await runRestart(['orchestrator@widgets-opt', '--machine', 'server'], grandIo, restartSources),
    ).toBe(1);
    expect(calls).toHaveLength(1);

    // Non-lead seat -> refused
    const helperIo = testIo(grandRoot, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'widgets' });
    expect(
      await runRestart(['orchestrator@widgets-opt', '--machine', 'server'], helperIo, restartSources),
    ).toBe(1);
    expect(calls).toHaveLength(1);
  });

  test('remote send with --dry-run forwards over ssh and returns server-side route and per-leg skip reasons', async () => {
    const srv = await setupServer();
    const macDir = tempDir('rsr-dry-mac-');
    const macHome = join(macDir, 'home');
    mkdirSync(macHome, { recursive: true });
    const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);
    writeRemoteTeams(macHome, 'server', 'acme', ['widgets-opt'], NOW.toISOString());

    const forwarded: Array<{ target: string; args: readonly string[]; stdin: string }> = [];
    const serverDryRunOut = { stdout: '', stderr: '', code: 0 };

    // 1. Server side `remote-main send ... --dry-run --json` runs server send dry-run and returns route + skip reasons
    const srvIo = sshIo(srv.home);
    srvIo.stdin = () => 'probe';
    const srvCode = await runRemoteMain(
      ['send', 'orchestrator@widgets-opt', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--stdin', '--dry-run', '--json'],
      srvIo,
      { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    );
    expect(srvCode, srvIo.err).toBe(0);
    const parsed = JSON.parse(srvIo.out) as {
      dry_run?: boolean;
      delivery?: Array<{ leg?: string; outcome?: string; reason?: string }>;
    };
    expect(parsed.dry_run).toBe(true);
    expect(Array.isArray(parsed.delivery)).toBe(true);
    expect(parsed.delivery!.length).toBeGreaterThan(0);
    expect(parsed.delivery!.some((entry) => typeof entry.reason === 'string' && entry.reason.length > 0)).toBe(true);
    serverDryRunOut.stdout = srvIo.out;
    serverDryRunOut.stderr = srvIo.err;
    serverDryRunOut.code = srvCode;

    // 2. Mac side `team send orchestrator@widgets-opt probe --dry-run --json` forwards `--dry-run` over ssh
    const macIo = testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    const macHost = {
      home: macHome,
      now: () => NOW,
      remoteRun: (target: string, args: readonly string[], stdin: string) => {
        forwarded.push({ target, args, stdin });
        return { ok: true as const, code: serverDryRunOut.code, stdout: serverDryRunOut.stdout, stderr: serverDryRunOut.stderr };
      },
    } as unknown as SendHost;
    const macCode = await runSend(['orchestrator@widgets-opt', 'probe', '--dry-run', '--json'], macIo, macHost);
    expect(macCode, macIo.err).toBe(0);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.args).toContain('--dry-run');
    expect(forwarded[0]!.args).toContain('--json');
    expect(JSON.parse(macIo.out)).toMatchObject({ dry_run: true });
  });
});
