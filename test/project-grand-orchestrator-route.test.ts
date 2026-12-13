// A project's grand orchestrator on the source machine reaches any seat of any team of its own
// entity on another machine of the entity over the entity's admitted ssh route, and replies
// come back to that grand orchestrator (not only to the entity main).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runRemoteMain, runRemoteMainNow } from '../src/commands/remote-main.ts';
import { runReply } from '../src/commands/reply.ts';
import { runSend } from '../src/commands/send.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { pullMainOutbox, pulledMessageId } from '../src/remote-main/pull.ts';
import { writeRemoteTeams, type RemoteMainRun } from '../src/remote-main/route.ts';
import { readRecord } from '../src/send/record.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';
import { fake } from './send-native-fixtures.ts';

const NOW = new Date('2026-12-11T17:00:00.000Z');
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
  opts: { entity?: string; projectId?: string | null } = {},
): string {
  const entity = opts.entity ?? 'acme';
  const root = join(dir, name);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true });
  const lines = seats
    .map(
      (seat, at) =>
        `  - role: ${at === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    )
    .join('');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${name}\nentity: ${entity}\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${name}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\ndelivery_order: [drop]\nseats:\n${lines}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const session = (state.sessions[name] ??= emptySession());
    for (const seat of seats) session.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project: name,
    entity,
    projectId: opts.projectId ?? null,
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

function sshIo(cwd: string): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => SSH_CHAIN,
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

async function setupTwoMachines() {
  const serverDir = tempDir('pgo-srv-');
  const serverHome = join(serverDir, 'home');
  mkdirSync(serverHome, { recursive: true });
  const store: FakeStore = seatOwner(serverHome);
  // Server has two teams in project `widgets`, and one team in a different project `otherproj`.
  const optRoot = makeTeam(serverDir, serverHome, 'widgets-opt', ['lead', 'worker'], { projectId: 'widgets' });
  const otherRoot = makeTeam(serverDir, serverHome, 'other-team', ['other-lead', 'other-worker'], { projectId: 'otherproj' });

  // Owner signs remote-main allow for entity main `chief@acme` once — no per-project card.
  const words = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
  const asked = testIo(serverHome, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--request'], asked, { home: serverHome, now: () => NOW, ownerSeatStore: store }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  const approved = approveOwnerAction(serverHome, id, 'oui', store, NOW);
  if (!approved.ok && !approved.why.includes('already answered')) throw new Error(approved.why);
  const allowed = testIo(serverHome, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], allowed, { home: serverHome, now: () => NOW, ownerSeatStore: store }), allowed.err).toBe(0);

  const macDir = tempDir('pgo-mac-');
  const macHome = join(macDir, 'home');
  mkdirSync(macHome, { recursive: true });
  const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief']);
  const grandRoot = makeTeam(macDir, macHome, 'widgets', ['grand', 'helper']);
  const subRoot = makeTeam(macDir, macHome, 'widgets-sub', ['sublead'], { projectId: 'widgets' });
  const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
  writeRemoteTeams(macHome, 'server', 'acme', ['widgets-opt', 'other-team'], NOW.toISOString());

  const serverSendHost = fake(
    { root: optRoot, dir: join(optRoot, '.agents'), sockets: join(serverHome, 'sockets'), home: serverHome, cleanup: () => {} },
    { now: () => NOW },
  );

  // Bridge: runs server-side `team remote-main` synchronously/async in-process for test.
  const calls: Array<{ target: string; args: readonly string[]; stdin: string }> = [];
  const makeRemoteRun = (asyncResults: Promise<void>[]): RemoteMainRun => (target, args, stdin) => {
    calls.push({ target, args, stdin });
    const io = sshIo(serverHome);
    io.stdin = () => stdin;
    const out = runRemoteMainNow([...args], io, {
      home: serverHome,
      now: () => NOW,
      ownerSeatStore: store,
      sendHost: serverSendHost,
    });
    if (typeof out === 'number') {
      return { ok: true, code: out, stdout: io.out, stderr: io.err };
    }
    throw new Error('use async bridge for send/reply');
  };

  const runServer = async (args: readonly string[], stdin: string) => {
    const io = sshIo(serverHome);
    io.stdin = () => stdin;
    const code = await runRemoteMain([...args], io, {
      home: serverHome,
      now: () => NOW,
      ownerSeatStore: store,
      sendHost: serverSendHost,
    });
    return { code, stdout: io.out, stderr: io.err };
  };

  return {
    serverHome,
    optRoot,
    otherRoot,
    store,
    serverSendHost,
    macHome,
    mainRoot,
    grandRoot,
    subRoot,
    calls,
    makeRemoteRun,
    runServer,
  };
}

describe('project grand orchestrator cross-machine route (Design A)', () => {
  test('grand orchestrator send is routed with --for; server delivers across projects within the entity; reply returns to grand orchestrator', async () => {
    const w = await setupTwoMachines();

    // 1. Mac side: grand orchestrator `grand@widgets` sends to `worker@widgets-opt` -> routed over ssh with --for grand@widgets
    const captured: Array<{ target: string; args: readonly string[]; stdin: string }> = [];
    const macHost = fake(
      { root: w.grandRoot, dir: join(w.grandRoot, '.agents'), sockets: join(w.macHome, 'sockets'), home: w.macHome, cleanup: () => {} },
      {
        now: () => NOW,
        leadSigner: null,
        remoteRun: (target, args, stdin) => {
          captured.push({ target, args, stdin });
          return { ok: true, code: 0, stdout: 'sent\n', stderr: '' };
        },
      },
    );
    const grandIo = testIo(w.grandRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'widgets' });
    expect(await runSend(['worker@widgets-opt', 'build slice 1'], grandIo, macHost), grandIo.err).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.args).toContain('--as');
    expect(captured[0]!.args).toContain('chief@acme');
    expect(captured[0]!.args).toContain('--for');
    expect(captured[0]!.args).toContain('grand@widgets');

    // 2. Server side: executes that exact ssh command -> delivers to worker@widgets-opt
    const srvOk = await w.runServer(captured[0]!.args, captured[0]!.stdin);
    expect(srvOk.stderr + srvOk.stdout).toContain("kept in worker's inbox");
    const workerDrop = seatDropDir(w.optRoot, 'widgets-opt', 'worker');
    const files = readdirSync(workerDrop).filter((f) => !f.includes('.'));
    expect(files).toHaveLength(1);
    const delivered = readRecord(join(workerDrop, files[0]!), files[0]!);
    expect(delivered.ok && delivered.record !== null).toBe(true);
    const msgId = files[0]!;
    expect(delivered.ok && delivered.record?.payload.body).toContain('grand@widgets');

    // 3. The same origin reaches another project in the same entity, preserving attribution.
    const badArgs = captured[0]!.args.map((a) => (a === 'worker@widgets-opt' ? 'other-worker@other-team' : a));
    const admitted = await w.runServer([...badArgs, '--dry-run'], 'same entity');
    expect(admitted.code, admitted.stderr).toBe(0);
    const crossProject = await w.runServer(badArgs, 'same entity');
    // The fake host has no live recipient route; admission must still stage the real inbox copy.
    expect(crossProject.stderr + crossProject.stdout).toContain("kept in other-worker's inbox");
    const otherDrop = seatDropDir(w.otherRoot, 'other-team', 'other-worker');
    const otherFiles = readdirSync(otherDrop).filter((f) => !f.includes('.'));
    expect(otherFiles).toHaveLength(1);
    const other = readRecord(join(otherDrop, otherFiles[0]!), otherFiles[0]!);
    expect(other.ok && other.record?.payload.body).toContain('grand@widgets');

    // 4. Server seat replies -> queued in outbox addressed to grand@widgets (NOT chief@acme)
    const workerIo = testIo(w.optRoot, { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'widgets-opt' });
    const replyCode = await runReply([msgId, 'slice 1 done'], workerIo, {
      home: w.serverHome,
      now: () => NOW,
      send: { ...w.serverSendHost, ownerSeatStore: w.store },
    });
    expect(replyCode, workerIo.err + workerIo.out).toBe(0);
    expect(workerIo.out).toContain('grand@widgets');

    // 5. Mac pull delivers that reply to grand@widgets's mailbox, NOT chief@acme's
    let pinned: string | null = null;
    const pull = pullMainOutbox({
      home: w.macHome,
      node: 'server',
      target: 'acme@server',
      entity: 'acme',
      run: w.makeRemoteRun([]),
      pin: { read: () => pinned, make: (k) => { pinned = k; return true; } },
    });
    expect(pull.error).toBeNull();
    expect(pull.imported).toBe(1);
    expect(pull.acked).toBe(1);

    const grandDrop = seatDropDir(w.grandRoot, 'widgets', 'grand');
    const mainDrop = seatDropDir(w.mainRoot, 'acme', 'chief');
    const grandFiles = readdirSync(grandDrop).filter((f) => !f.includes('.'));
    const mainFiles = existsSync(mainDrop) ? readdirSync(mainDrop).filter((f) => !f.includes('.')) : [];
    expect(grandFiles).toHaveLength(1);
    expect(mainFiles).toHaveLength(0);
    const pulled = readRecord(join(grandDrop, grandFiles[0]!), grandFiles[0]!);
    expect(pulled.ok && pulled.record?.payload.body).toContain('slice 1 done');
  });

  test('non-lead seat and sub-team lead (team name != project) stay refused; entity main stays unchanged', async () => {
    const w = await setupTwoMachines();
    const captured: Array<{ args: readonly string[] }> = [];
    const mkHost = (root: string) =>
      fake(
        { root, dir: join(root, '.agents'), sockets: join(w.macHome, 'sockets'), home: w.macHome, cleanup: () => {} },
        {
          now: () => NOW,
          leadSigner: null,
          remoteRun: (_t, args) => {
            captured.push({ args });
            return { ok: true, code: 0, stdout: 'sent\n', stderr: '' };
          },
        },
      );

    // Non-lead seat on grand team -> refused
    const helperIo = testIo(w.grandRoot, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'widgets' });
    expect(await runSend(['lead@widgets-opt', 'hi'], helperIo, mkHost(w.grandRoot))).toBe(1);
    expect(captured).toHaveLength(0);

    // Lead of sub-team (`widgets-sub` in project `widgets`, name != project) -> refused
    const subIo = testIo(w.subRoot, { kind: 'seat', name: 'sublead', pane: 'pane-sublead', session: 'widgets-sub' });
    expect(await runSend(['lead@widgets-opt', 'hi'], subIo, mkHost(w.subRoot))).toBe(1);
    expect(captured).toHaveLength(0);

    // Entity main (`chief@acme`) -> unchanged (no --for)
    const mainIo = testIo(w.mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(await runSend(['lead@widgets-opt', 'from main'], mainIo, mkHost(w.mainRoot)), mainIo.err).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.args).not.toContain('--for');
    expect(captured[0]!.args).toContain('chief@acme');
  });
});


test('an authenticated origin cannot send to another entity', async () => {
  const w = await setupTwoMachines();
  const alien = makeTeam(dirname(w.optRoot), w.serverHome, 'alien-team', ['alien'], { entity: 'other', projectId: 'widgets' });
  const result = await w.runServer(['send', 'alien@alien-team', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--stdin'], 'refuse me');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('no team "alien-team" of entity acme');
  expect(existsSync(seatDropDir(alien, 'alien-team', 'alien'))).toBe(false);
});
test.each(['team-up', 'team-down'])('the %s lifecycle project gate is unchanged', async (verb) => {
  const w = await setupTwoMachines();
  const result = await w.runServer([verb, '--team', 'other-team', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets'], '');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('not in project widgets');
});
test.each(['entity', 'team', 'tampered team'] as const)('an explicit %s source crossing-policy closure refuses before SSH', async (scope) => {
  const level = scope === 'entity' ? 'entity' : 'team';
  const w = await setupTwoMachines();
  const target = level === 'entity' ? 'acme' : teamIdOf(w.grandRoot);
  const wrote = writePolicySet(w.macHome, { level, target, ...(level === 'team' ? { teamRoot: w.grandRoot } : {}), name: 'seats-cross-teams', value: 'off' }, { now: NOW });
  expect(wrote.ok).toBe(true);
  if (scope === 'tampered team') {
    const path = join(w.grandRoot, '.agents/team.yaml');
    const before = readFileSync(path, 'utf8');
    const after = before.replace(/signature: [^\n]+/, 'signature: invalid');
    expect(after).not.toBe(before);
    writeFileSync(path, after);
  }
  let calls = 0;
  const host = fake({ root: w.grandRoot, dir: join(w.grandRoot, '.agents'), sockets: join(w.macHome, 'sockets'), home: w.macHome, cleanup: () => {} }, {
    now: () => NOW, leadSigner: null,
    remoteRun: () => { calls++; return { ok: true, code: 0, stdout: 'sent\n', stderr: '' }; },
  });
  const io = testIo(w.grandRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'widgets' });
  expect(await runSend(['other-worker@other-team', 'refuse me'], io, host)).toBe(1);
  expect(calls).toBe(0);
  expect(io.err).toContain('seats-cross-teams');
});
