// Independent tester suite for remote-send entity boundary (07d1a88ac).
// Synthetic fixtures only: injected RemoteMainRun, fake owner-seat store, fake SSH ancestry.
// No live network, no real credentials, no edits to builder code.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { runSend } from '../src/commands/send.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { teamIdOf, upsertTeam, type TeamRecord } from '../src/registry/teams.ts';
import { queueMainMessage } from '../src/remote-main/outbox.ts';
import { remoteRouteOf, writeRemoteTeams, type RemoteMainRun } from '../src/remote-main/route.ts';
import { outsideLocalRegistry } from '../src/remote-main/send-hook.ts';
import { readRecord } from '../src/send/record.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';
import { fake } from './send-native-fixtures.ts';

const NOW = new Date('2026-12-13T12:00:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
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

function makeTeam(
  dir: string,
  home: string,
  name: string,
  seats: string[],
  opts: {
    entity?: string;
    yamlEntity?: string;
    projectId?: string | null;
    lifecycle?: TeamRecord['lifecycle'];
    previousNames?: TeamRecord['previousNames'];
  } = {},
): string {
  const entity = opts.entity ?? 'acme';
  const yamlEntity = opts.yamlEntity ?? entity;
  const root = join(dir, name);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity: yamlEntity });
  mkdirSync(lobby, { recursive: true });
  const seatYaml = seats
    .map(
      (seat, idx) =>
        `  - role: ${idx === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    )
    .join('');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${name}\nentity: ${yamlEntity}\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${name}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\ndelivery_order: [drop]\nseats:\n${seatYaml}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[name] ??= emptySession());
    for (const seat of seats) sess.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project: name,
    entity,
    projectId: opts.projectId ?? null,
    session: name,
    root,
    roster: seats.map((seat, idx) => ({
      agent: `agt_${createHash('sha256').update(`${name}/${seat}`).digest('hex').slice(0, 12)}`,
      seat,
      role: idx === 0 ? 'coordinator' : 'implementer',
      ...(idx === 0 ? { leads: true } : {}),
    })),
    lifecycle: opts.lifecycle ?? 'running',
    ...(opts.previousNames === undefined ? {} : { previousNames: opts.previousNames }),
    at: NOW.toISOString(),
  });
  return root;
}

function sshIo(cwd: string, stdin = ''): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.stdin = () => stdin;
  io.callerSources = (): CallerSources => ({
    ancestors: () => SSH_CHAIN,
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

async function setupWorld() {
  const srvDir = tempDir('rseb-srv-');
  const srvHome = join(srvDir, 'home');
  mkdirSync(srvHome, { recursive: true });
  const store: FakeStore = seatOwner(srvHome);

  // Server holds teams in entity `acme` across two projects (`alpha` and `beta`), plus a `rival` entity team.
  const alphaSrvRoot = makeTeam(srvDir, srvHome, 'alpha-srv', ['lead', 'worker'], { entity: 'acme', projectId: 'alpha' });
  const betaSrvRoot = makeTeam(srvDir, srvHome, 'beta-team', ['lead', 'worker'], { entity: 'acme', projectId: 'beta' });
  const rivalSrvRoot = makeTeam(srvDir, srvHome, 'rival-team', ['lead', 'worker'], { entity: 'rival', projectId: 'rival' });
  const mismatchSrvRoot = makeTeam(srvDir, srvHome, 'mismatch-team', ['lead', 'worker'], { entity: 'acme', yamlEntity: 'rival', projectId: 'beta' });

  const allowWords = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
  const reqIo = testIo(srvHome, { kind: 'owner-no-tty' });
  expect(
    await runRemoteMain([...allowWords, '--request'], reqIo, { home: srvHome, now: () => NOW, ownerSeatStore: { ...store, available: () => false } }),
    reqIo.err,
  ).toBe(0);
  const reqId = /owner-seat request (oa_[0-9a-f]{24})/.exec(reqIo.out)?.[1] ?? '';
  expect(approveOwnerAction(srvHome, reqId, 'oui', store, NOW)).toMatchObject({ ok: true });
  const applyIo = testIo(srvHome, { kind: 'owner-no-tty' });
  expect(
    await runRemoteMain([...allowWords, '--approval', reqId], applyIo, { home: srvHome, now: () => NOW, ownerSeatStore: store }),
    applyIo.err,
  ).toBe(0);

  // Source machine (Mac): entity main `chief@acme`, project grand `grand@alpha`, worker `helper@alpha`.
  const macDir = tempDir('rseb-mac-');
  const macHome = join(macDir, 'home');
  mkdirSync(macHome, { recursive: true });
  const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief'], { entity: 'acme' });
  const alphaRoot = makeTeam(macDir, macHome, 'alpha', ['grand', 'helper'], { entity: 'acme', projectId: 'alpha' });
  const policy = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'peer=acme@peer' }, { now: NOW });
  if (!policy.ok) throw new Error(policy.why);
  writeRemoteTeams(macHome, 'peer', 'acme', ['alpha-srv', 'beta-team'], NOW.toISOString());

  const srvSendHost = fake(
    { root: betaSrvRoot, dir: join(betaSrvRoot, '.agents'), sockets: join(srvHome, 'sockets'), home: srvHome, cleanup: () => {} },
    { now: () => NOW },
  );
  const macHost = (remoteRun: RemoteMainRun) => fake(
    { root: alphaRoot, dir: join(alphaRoot, '.agents'), sockets: join(macHome, 'sockets'), home: macHome, cleanup: () => {} },
    { now: () => NOW, leadSigner: null, remoteRun },
  );
  const runServer = async (args: readonly string[], stdin = '') => {
    const io = sshIo(srvHome, stdin);
    const code = await runRemoteMain([...args], io, { home: srvHome, now: () => NOW, ownerSeatStore: store, sendHost: srvSendHost });
    return { code, stdout: io.out, stderr: io.err };
  };

  const grandIo = () => testIo(alphaRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'alpha' });
  const helperIo = () => testIo(alphaRoot, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'alpha' });
  const mainIo = () => testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });

  return {
    srvDir, srvHome, store, alphaSrvRoot, betaSrvRoot, rivalSrvRoot, mismatchSrvRoot,
    macDir, macHome, mainRoot, alphaRoot, grandIo, helperIo, mainIo, macHost, runServer,
  };
}

describe('independent: remote-send entity boundary', () => {
  test('same-entity send to a team in another project is admitted and preserves true --for origin', async () => {
    const w = await setupWorld();
    const seen: Array<{ args: string[]; stdin: string }> = [];
    const io = w.grandIo();
    const code = await runSend(
      ['worker@beta-team', 'cross-project status check'],
      io,
      w.macHost((_target, args, stdin) => {
        seen.push({ args: [...args], stdin });
        return { ok: true, code: 0, stdout: 'sent\n', stderr: '' };
      }),
    );
    expect(code, io.err + io.out).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.args).toContain('--for');
    expect(seen[0]!.args).toContain('grand@alpha');

    // Execute the exact SSH command on the peer and verify true origin attribution.
    const dry = await w.runServer([...seen[0]!.args, '--dry-run'], seen[0]!.stdin);
    expect(dry.code, dry.stderr).toBe(0);
    const live = await w.runServer(seen[0]!.args, seen[0]!.stdin);
    expect(live.stderr + live.stdout).toContain("kept in worker's inbox");

    const dropDir = seatDropDir(w.betaSrvRoot, 'beta-team', 'worker');
    const files = existsSync(dropDir) ? readdirSync(dropDir).filter((f) => !f.includes('.')) : [];
    expect(files).toHaveLength(1);
    const staged = readRecord(join(dropDir, files[0]!), files[0]!);
    expect(staged.ok && staged.record !== null).toBe(true);
    expect(staged.ok && staged.record?.payload.body).toContain('grand@alpha');
    expect(staged.ok && staged.record?.payload.body).toContain('cross-project status check');
  });

  test('send to another entity is refused on peer, including registry/config entity mismatch', async () => {
    const w = await setupWorld();

    const rival = await w.runServer(
      ['send', 'worker@rival-team', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--stdin'],
      'should not land',
    );
    expect(rival.code).toBe(1);
    expect(existsSync(seatDropDir(w.rivalSrvRoot, 'rival-team', 'worker'))).toBe(false);

    const mismatch = await w.runServer(
      ['send', 'worker@mismatch-team', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--stdin'],
      'should not land on mismatch',
    );
    expect(mismatch.code).toBe(1);
    expect(existsSync(seatDropDir(w.mismatchSrvRoot, 'mismatch-team', 'worker'))).toBe(false);
  });

  test('seats-cross-teams closure (entity, team, and tampered signature) refuses before any SSH call', async () => {
    // 1. Entity-level closure
    {
      const w = await setupWorld();
      const closed = writePolicySet(w.macHome, { level: 'entity', target: 'acme', name: 'seats-cross-teams', value: 'off' }, { now: NOW });
      expect(closed.ok).toBe(true);
      let calls = 0;
      const io = w.grandIo();
      const code = await runSend(['worker@beta-team', 'blocked by entity'], io, w.macHost(() => {
        calls++; return { ok: true, code: 0, stdout: '', stderr: '' };
      }));
      expect(code).toBe(1);
      expect(calls).toBe(0);
      expect(io.err).toContain('seats-cross-teams');
    }

    // 2. Team-level closure
    {
      const w = await setupWorld();
      const closed = writePolicySet(w.macHome, { level: 'team', target: teamIdOf(w.alphaRoot), teamRoot: w.alphaRoot, name: 'seats-cross-teams', value: 'off' }, { now: NOW });
      expect(closed.ok).toBe(true);
      let calls = 0;
      const io = w.grandIo();
      const code = await runSend(['worker@beta-team', 'blocked by team'], io, w.macHost(() => {
        calls++; return { ok: true, code: 0, stdout: '', stderr: '' };
      }));
      expect(code).toBe(1);
      expect(calls).toBe(0);
      expect(io.err).toContain('seats-cross-teams');
    }

    // 3. Tampered/unverifiable policy signature fails closed before SSH
    {
      const w = await setupWorld();
      const written = writePolicySet(w.macHome, { level: 'team', target: teamIdOf(w.alphaRoot), teamRoot: w.alphaRoot, name: 'seats-cross-teams', value: 'on' }, { now: NOW });
      expect(written.ok).toBe(true);
      const teamYamlPath = join(w.alphaRoot, '.agents', 'team.yaml');
      const before = readFileSync(teamYamlPath, 'utf8');
      const after = before.replace(/signature: [^\n]+/, 'signature: tampered');
      expect(after).not.toBe(before);
      writeFileSync(teamYamlPath, after);
      let calls = 0;
      const io = w.grandIo();
      const code = await runSend(['worker@beta-team', 'blocked by tamper'], io, w.macHost(() => {
        calls++; return { ok: true, code: 0, stdout: '', stderr: '' };
      }));
      expect(code).toBe(1);
      expect(calls).toBe(0);
      expect(io.err).toContain('could not be verified');
    }
  });

  test('--for cannot impersonate another origin (non-lead blocked locally, malformed/--lead/wrong-addressee reply blocked on peer)', async () => {
    const w = await setupWorld();

    // Non-lead worker in alpha cannot get a remote route or forge --for
    expect(remoteRouteOf(w.macHome, w.helperIo(), 'worker@beta-team', NOW)).toBeNull();

    // Malformed --for refused (exit 2)
    for (const bad of ['nobody', '@alpha', 'grand@']) {
      const res = await w.runServer(
        ['send', 'worker@beta-team', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', bad, '--stdin'],
        'hi',
      );
      expect(res.code).toBe(2);
    }

    // --for combined with --lead refused (exit 2)
    {
      const res = await w.runServer(
        ['send', 'worker@beta-team', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--lead', '--for', 'grand@alpha', '--stdin'],
        'hi',
      );
      expect(res.code).toBe(2);
    }

    // Reply with --for cannot answer an outbox message addressed to another seat
    const queued = queueMainMessage(w.srvHome, {
      entity: 'acme',
      project: 'alpha-srv',
      seat: 'worker',
      toSeat: 'chief',
      toTeam: 'acme',
      body: 'status report for chief only',
      at: NOW.toISOString(),
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error(queued.why);
    const reply = await w.runServer(
      ['reply', queued.id, '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--stdin'],
      'forged reply',
    );
    expect(reply.code).toBe(1);
    expect(reply.stderr).toContain('was not addressed to grand@alpha');
  });

  test('lifecycle verbs (up, down, pause, remove, init, add, restart) keep their project/for refusals', async () => {
    const w = await setupWorld();
    let upCalls = 0;
    let downCalls = 0;
    const upRunner = async () => { upCalls++; return 0; };
    const downRunner = async () => { downCalls++; return 0; };

    // team-up across projects refused
    const upIo = sshIo(w.srvHome);
    expect(
      await runRemoteMain(
        ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-team'],
        upIo,
        { home: w.srvHome, now: () => NOW, ownerSeatStore: w.store, upRunner },
      ),
    ).toBe(1);
    expect(upIo.err).toContain('not in project alpha');
    expect(upCalls).toBe(0);

    // team-down across projects refused
    const downIo = sshIo(w.srvHome);
    expect(
      await runRemoteMain(
        ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-team'],
        downIo,
        { home: w.srvHome, now: () => NOW, ownerSeatStore: w.store, downRunner },
      ),
    ).toBe(1);
    expect(downIo.err).toContain('not in project alpha');
    expect(downCalls).toBe(0);

    // pause / remove / restart / init / add refuse --for
    for (const argv of [
      ['team-pause', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-team'],
      ['seat-remove', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-team', '--seat', 'worker'],
      ['seat-restart', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-team', '--seat', 'worker'],
      ['team-init', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--root', w.betaSrvRoot],
      ['team-add', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-team', '--seat', 'new-seat', '--preset', 'codex'],
    ]) {
      const io = sshIo(w.srvHome);
      expect(await runRemoteMain(argv, io, { home: w.srvHome, now: () => NOW, ownerSeatStore: w.store })).toBe(2);
    }
  });

  test('stopped/archived/defined local bindings do not shadow a live peer, while running local teams (current or previous name) win, and unreadable registry fails closed', async () => {
    // 1. Stopped, archived, and defined local bindings do NOT shadow peer
    for (const lifecycle of ['stopped', 'archived', 'defined'] as const) {
      const w = await setupWorld();
      makeTeam(w.macDir, w.macHome, 'beta-team', ['lead', 'worker'], { entity: 'acme', projectId: 'beta', lifecycle });
      expect(outsideLocalRegistry(w.macHome, 'worker@beta-team', NOW)).not.toBeNull();
      const route = remoteRouteOf(w.macHome, w.grandIo(), 'worker@beta-team', NOW);
      expect(route).not.toBeNull();
      expect(route && 'node' in route ? route.node : null).toBe('peer');
    }

    // 2. Stopped previous-name local binding does NOT shadow peer
    {
      const w = await setupWorld();
      makeTeam(w.macDir, w.macHome, 'beta-renamed', ['lead', 'worker'], {
        entity: 'acme',
        projectId: 'beta',
        lifecycle: 'stopped',
        previousNames: [{ name: 'beta-team', until: new Date(NOW.getTime() + 86_400_000).toISOString() }],
      });
      expect(outsideLocalRegistry(w.macHome, 'worker@beta-team', NOW)).not.toBeNull();
      const route = remoteRouteOf(w.macHome, w.grandIo(), 'worker@beta-team', NOW);
      expect(route && 'node' in route ? route.node : null).toBe('peer');
    }

    // 3. Running local team (current name) STILL wins and blocks remote fallback
    {
      const w = await setupWorld();
      makeTeam(w.macDir, w.macHome, 'beta-team', ['lead', 'worker'], { entity: 'acme', projectId: 'beta', lifecycle: 'running' });
      expect(outsideLocalRegistry(w.macHome, 'worker@beta-team', NOW)).toBeNull();
      expect(remoteRouteOf(w.macHome, w.grandIo(), 'worker@beta-team', NOW)).toBeNull();
    }

    // 4. Running local team (previous name) STILL wins and blocks remote fallback
    {
      const w = await setupWorld();
      makeTeam(w.macDir, w.macHome, 'beta-renamed', ['lead', 'worker'], {
        entity: 'acme',
        projectId: 'beta',
        lifecycle: 'running',
        previousNames: [{ name: 'beta-team', until: new Date(NOW.getTime() + 86_400_000).toISOString() }],
      });
      expect(outsideLocalRegistry(w.macHome, 'worker@beta-team', NOW)).toBeNull();
      expect(remoteRouteOf(w.macHome, w.grandIo(), 'worker@beta-team', NOW)).toBeNull();
    }

    // 5. Unreadable local registry fails closed (never falls back to peer)
    {
      const w = await setupWorld();
      const teamsYaml = join(w.macHome, '.config', 'team', 'teams.yaml');
      writeFileSync(teamsYaml, ':\n  - [unterminated');
      expect(outsideLocalRegistry(w.macHome, 'worker@beta-team', NOW)).toBeNull();
      expect(remoteRouteOf(w.macHome, w.grandIo(), 'worker@beta-team', NOW)).toBeNull();
    }
  });
});
