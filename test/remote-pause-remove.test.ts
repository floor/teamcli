// The entity main orchestrator pauses, resumes, and removes seats on another machine over its
// admitted remote-main ssh route (`team pause|resume|remove --machine <node>` ->
// `team remote-main team-pause|team-resume|seat-remove`).
// Synthetic fixtures only: injected RemoteMainRun and runners, no network or live panes.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runPause } from '../src/commands/pause.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { realSources as realRemoveSources, runRemove } from '../src/commands/remove.ts';
import { runResume } from '../src/commands/resume.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T06:45:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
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

function makeTeam(dir: string, home: string, project: string, seats: string[], entity = 'acme', operator?: string): string {
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true });
  const op = operator ?? seats[0]!;
  const seatLines = seats
    .map(
      (seat, i) =>
        `  - role: ${i === 0 ? 'coordinator' : seat === op ? 'operator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    )
    .join('');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${project}\nentity: ${entity}\ncoordinator: ${seats[0]}\noperator: ${op}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\nseats:\n${seatLines}`,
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
      role: i === 0 ? 'coordinator' : seat === op ? 'operator' : 'implementer',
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

async function setupServer(allowRecord = true): Promise<{
  dir: string;
  home: string;
  store: FakeStore;
  teamRoot: string;
  otherRoot: string;
}> {
  const dir = tempDir('rpr-srv-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store: FakeStore = seatOwner(home);
  if (allowRecord) {
    const words = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
    const asked = testIo(home, { kind: 'owner-no-tty' });
    const pendingStore = { ...store, available: () => false };
    expect(await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
    const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
    expect(id).not.toBe('');
    expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
    const recorded = testIo(home, { kind: 'owner-no-tty' });
    expect(await runRemoteMain([...words, '--approval', id], recorded, { home, now: () => NOW, ownerSeatStore: store }), recorded.err).toBe(0);
  }
  const teamRoot = makeTeam(dir, home, 'acme-sub', ['lead', 'op', 'builder-1'], 'acme', 'op');
  const otherRoot = makeTeam(dir, home, 'other-sub', ['lead', 'builder-1'], 'beta');
  return { dir, home, store, teamRoot, otherRoot };
}

function setupLocal(): {
  dir: string;
  home: string;
  headRoot: string;
  subRoot: string;
  mainCaller: Caller;
  ordinaryLeadCaller: Caller;
} {
  const dir = tempDir('rpr-mac-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const headRoot = makeTeam(dir, home, 'acme', ['chief', 'helper'], 'acme');
  const subRoot = makeTeam(dir, home, 'acme-local', ['sublead', 'worker'], 'acme');
  const written = writePolicySet(
    home,
    {
      level: 'entity',
      target: 'acme',
      name: 'alarm-sources',
      value: 'peer1=floor@peer1.example',
    },
    { now: NOW },
  );
  if (!written.ok) throw new Error(written.why);
  return {
    dir,
    home,
    headRoot,
    subRoot,
    mainCaller: { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' },
    ordinaryLeadCaller: { kind: 'seat', name: 'sublead', pane: 'pane-sublead', session: 'acme-local' },
  };
}

describe('remote pause, resume, and remove with --machine', () => {
  test('coordinator --machine pause, resume and remove are admitted with the remote-main record', async () => {
    const srv = await setupServer(true);
    const mac = setupLocal();

    const forwarded: Array<{ target: string; args: string[] }> = [];
    const removedCalls: Array<{ argv: string[]; cwd: string }> = [];

    const remoteRun = (target: string, args: readonly string[], _stdin: string) => {
      forwarded.push({ target, args: [...args] });
      return { ok: true as const, code: 0, stdout: 'remote ok\n', stderr: '' };
    };

    // 1. Local forwarding: pause --machine
    const pauseIo = testIo(mac.headRoot, mac.mainCaller);
    const pauseCode = await runPause(
      ['--team', 'acme-sub', '--machine', 'peer1', '--reason', 'maintenance'],
      pauseIo,
      { home: mac.home, now: () => NOW, remoteRun },
    );
    expect(pauseCode, `${pauseIo.out}\n${pauseIo.err}`).toBe(0);
    expect(forwarded[0]).toEqual({
      target: 'floor@peer1.example',
      args: ['team-pause', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-sub', '--reason', 'maintenance'],
    });

    // 2. Peer-side execution of forwarded team-pause
    const srvPauseIo = sshIo(srv.home);
    const srvPauseCode = await runRemoteMain(forwarded[0]!.args, srvPauseIo, {
      home: srv.home,
      now: () => NOW,
      ownerSeatStore: srv.store,
    });
    expect(srvPauseCode, `${srvPauseIo.out}\n${srvPauseIo.err}`).toBe(0);
    expect(readState(join(srv.teamRoot, '.agents')).pause?.reason).toBe('maintenance');

    // 3. Local forwarding: resume --machine
    const resumeIo = testIo(mac.headRoot, mac.mainCaller);
    const resumeCode = await runResume(
      ['--team', 'acme-sub', '--machine', 'peer1'],
      resumeIo,
      { home: mac.home, now: () => NOW, remoteRun },
    );
    expect(resumeCode, `${resumeIo.out}\n${resumeIo.err}`).toBe(0);
    expect(forwarded[1]).toEqual({
      target: 'floor@peer1.example',
      args: ['team-resume', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-sub'],
    });

    // 4. Peer-side execution of forwarded team-resume
    const srvResumeIo = sshIo(srv.home);
    const srvResumeCode = await runRemoteMain(forwarded[1]!.args, srvResumeIo, {
      home: srv.home,
      now: () => NOW,
      ownerSeatStore: srv.store,
    });
    expect(srvResumeCode, `${srvResumeIo.out}\n${srvResumeIo.err}`).toBe(0);
    expect(readState(join(srv.teamRoot, '.agents')).pause).toBeUndefined();

    // 5. Local forwarding: remove --machine
    const removeIo = testIo(mac.headRoot, mac.mainCaller);
    const removeCode = await runRemove(
      ['builder-1@acme-sub', '--machine', 'peer1', '--dry-run'],
      removeIo,
      { ...realRemoveSources, home: mac.home, now: () => NOW, remoteRun },
    );
    expect(removeCode, `${removeIo.out}\n${removeIo.err}`).toBe(0);
    expect(forwarded[2]).toEqual({
      target: 'floor@peer1.example',
      args: ['seat-remove', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-sub', '--seat', 'builder-1', '--dry-run'],
    });

    // 6. Peer-side execution of forwarded seat-remove
    const srvRemoveIo = sshIo(srv.home);
    const srvRemoveCode = await runRemoteMain(forwarded[2]!.args, srvRemoveIo, {
      home: srv.home,
      now: () => NOW,
      ownerSeatStore: srv.store,
      removeRunner: async (argv, io) => {
        removedCalls.push({ argv, cwd: io.cwd });
        return 0;
      },
    });
    expect(srvRemoveCode, `${srvRemoveIo.out}\n${srvRemoveIo.err}`).toBe(0);
    expect(removedCalls).toEqual([{ argv: ['builder-1', '--dry-run'], cwd: srv.teamRoot }]);
  });

  test('peer refuses team-pause, team-resume and seat-remove without the remote-main record', async () => {
    const srv = await setupServer(false);
    const base = ['--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-sub'];

    expect(await runRemoteMain(['team-pause', ...base], sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store })).toBe(1);
    expect(readState(join(srv.teamRoot, '.agents')).pause).toBeUndefined();

    expect(await runRemoteMain(['team-resume', ...base], sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store })).toBe(1);

    let removeCalled = false;
    expect(await runRemoteMain(['seat-remove', ...base, '--seat', 'builder-1'], sshIo(srv.home), {
      home: srv.home,
      now: () => NOW,
      ownerSeatStore: srv.store,
      removeRunner: async () => { removeCalled = true; return 0; },
    })).toBe(1);
    expect(removeCalled).toBe(false);
  });

  test('ordinary lead --machine pause, resume and remove are refused (waits on signer)', async () => {
    const mac = setupLocal();
    let forwarded = 0;
    const remoteRun = () => {
      forwarded += 1;
      return { ok: true as const, code: 0, stdout: '', stderr: '' };
    };

    const pIo = testIo(mac.subRoot, mac.ordinaryLeadCaller);
    expect(await runPause(['--team', 'acme-sub', '--machine', 'peer1'], pIo, { home: mac.home, now: () => NOW, remoteRun })).toBe(1);

    const rIo = testIo(mac.subRoot, mac.ordinaryLeadCaller);
    expect(await runResume(['--team', 'acme-sub', '--machine', 'peer1'], rIo, { home: mac.home, now: () => NOW, remoteRun })).toBe(1);

    const rmIo = testIo(mac.subRoot, mac.ordinaryLeadCaller);
    expect(await runRemove(['builder-1@acme-sub', '--machine', 'peer1'], rmIo, { ...realRemoveSources, home: mac.home, now: () => NOW, remoteRun })).toBe(1);

    expect(forwarded).toBe(0);
  });

  test('--abandon and --keep remotely are refused, and orchestrator/operator seats stay refused on peer seat-remove', async () => {
    const srv = await setupServer(true);
    const mac = setupLocal();
    let forwarded = 0;
    const remoteRun = () => {
      forwarded += 1;
      return { ok: true as const, code: 0, stdout: '', stderr: '' };
    };

    const abandonIo = testIo(mac.headRoot, mac.mainCaller);
    expect(await runRemove(['builder-1@acme-sub', '--machine', 'peer1', '--abandon'], abandonIo, { ...realRemoveSources, home: mac.home, now: () => NOW, remoteRun })).toBe(2);
    expect(abandonIo.err).toContain('--abandon');

    const keepIo = testIo(mac.headRoot, mac.mainCaller);
    expect(await runRemove(['builder-1@acme-sub', '--machine', 'peer1', '--keep'], keepIo, { ...realRemoveSources, home: mac.home, now: () => NOW, remoteRun })).toBe(2);
    expect(keepIo.err).toContain('--keep');
    expect(forwarded).toBe(0);

    // Far-side refuses --abandon / --keep flags directly as well
    const base = ['--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-sub'];
    expect(await runRemoteMain(['seat-remove', ...base, '--seat', 'builder-1', '--abandon'], sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store })).toBe(2);
    expect(await runRemoteMain(['seat-remove', ...base, '--seat', 'builder-1', '--keep'], sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store })).toBe(2);

    // Far-side refuses orchestrator ('lead') and operator ('op') seats
    let removeCalled = false;
    const runner = async () => { removeCalled = true; return 0; };
    const orchIo = sshIo(srv.home);
    expect(await runRemoteMain(['seat-remove', ...base, '--seat', 'lead'], orchIo, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, removeRunner: runner })).toBe(1);
    expect(orchIo.err).toContain('orchestrator');

    const opIo = sshIo(srv.home);
    expect(await runRemoteMain(['seat-remove', ...base, '--seat', 'op'], opIo, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, removeRunner: runner })).toBe(1);
    expect(opIo.err).toContain('operator');
    expect(removeCalled).toBe(false);
  });

  test('peer refuses team-pause, team-resume and seat-remove when target config entity disagrees with admitted entity', async () => {
    const srv = await setupServer(true);
    // Keep the routing registry entry under entity 'acme', but rewrite the live team.yaml
    // as a valid file-source configuration of entity 'beta' with beta's valid lobby.
    const betaLobby = resolveLobby(srv.home, { entity: 'beta' });
    mkdirSync(betaLobby, { recursive: true });
    writeFileSync(
      join(srv.teamRoot, '.agents', 'team.yaml'),
      `format: 1\nproject: acme-sub\nentity: beta\ncoordinator: lead\noperator: op\nsession: acme-sub\nworkspace:\n  mode: shared\ntrust:\n  - ${betaLobby}\n  - ${srv.teamRoot}\ndelivery_order: [drop]\nseats:\n` +
        `  - role: coordinator\n    name: lead\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n` +
        `  - role: operator\n    name: op\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n` +
        `  - role: implementer\n    name: builder-1\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    );

    const base = ['--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-sub'];
    let runnerCalls = 0;

    // 1. team-pause refused, no pause state written, no runner called.
    const pauseIo = sshIo(srv.home);
    expect(
      await runRemoteMain(['team-pause', ...base, '--reason', 'should-not-write'], pauseIo, {
        home: srv.home,
        now: () => NOW,
        ownerSeatStore: srv.store,
      }),
    ).toBe(1);
    expect(pauseIo.err).toContain('beta');
    expect(readState(join(srv.teamRoot, '.agents')).pause).toBeUndefined();

    const pauseSpyIo = sshIo(srv.home);
    expect(
      await runRemoteMain(['team-pause', ...base], pauseSpyIo, {
        home: srv.home,
        now: () => NOW,
        ownerSeatStore: srv.store,
        pauseRunner: async () => { runnerCalls += 1; return 0; },
      }),
    ).toBe(1);

    // 2. team-resume refused, existing pause state untouched, no runner called.
    updateState(join(srv.teamRoot, '.agents'), (state) => {
      state.pause = { by: 'owner', at: NOW.toISOString(), reason: 'keep', stops: [] };
    });
    const resumeIo = sshIo(srv.home);
    expect(
      await runRemoteMain(['team-resume', ...base], resumeIo, {
        home: srv.home,
        now: () => NOW,
        ownerSeatStore: srv.store,
      }),
    ).toBe(1);
    expect(resumeIo.err).toContain('beta');
    expect(readState(join(srv.teamRoot, '.agents')).pause?.reason).toBe('keep');

    const resumeSpyIo = sshIo(srv.home);
    expect(
      await runRemoteMain(['team-resume', ...base], resumeSpyIo, {
        home: srv.home,
        now: () => NOW,
        ownerSeatStore: srv.store,
        resumeRunner: async () => { runnerCalls += 1; return 0; },
      }),
    ).toBe(1);

    // 3. seat-remove refused, no runner called.
    const removeIo = sshIo(srv.home);
    expect(
      await runRemoteMain(['seat-remove', ...base, '--seat', 'builder-1', '--dry-run'], removeIo, {
        home: srv.home,
        now: () => NOW,
        ownerSeatStore: srv.store,
        removeRunner: async () => { runnerCalls += 1; return 0; },
      }),
    ).toBe(1);
    expect(removeIo.err).toContain('beta');
    expect(runnerCalls).toBe(0);
  });

  test('peer refuses seat-restart when target config entity disagrees with admitted entity', async () => {
    const srv = await setupServer(true);
    const betaLobby = resolveLobby(srv.home, { entity: 'beta' });
    mkdirSync(betaLobby, { recursive: true });
    writeFileSync(
      join(srv.teamRoot, '.agents', 'team.yaml'),
      `format: 1\nproject: acme-sub\nentity: beta\ncoordinator: lead\noperator: op\nsession: acme-sub\nworkspace:\n  mode: shared\ntrust:\n  - ${betaLobby}\n  - ${srv.teamRoot}\ndelivery_order: [drop]\nseats:\n` +
        `  - role: coordinator\n    name: lead\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n` +
        `  - role: operator\n    name: op\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n` +
        `  - role: implementer\n    name: builder-1\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    );

    const base = ['--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-sub'];
    let restartCalls = 0;
    const restartIo = sshIo(srv.home);
    expect(
      await runRemoteMain(['seat-restart', ...base, '--seat', 'builder-1', '--dry-run'], restartIo, {
        home: srv.home,
        now: () => NOW,
        ownerSeatStore: srv.store,
        restartRunner: async () => { restartCalls += 1; return 0; },
      }),
    ).toBe(1);
    expect(restartIo.err).toContain('beta');
    expect(restartCalls).toBe(0);
  });
});
