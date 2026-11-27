// FLO-1665: the entity's main orchestrator on one machine reaches the entity's teams on another,
// and their answers come back. Two synthetic homes stand for the two machines: "the server" holds
// team `vlist` of entity `floor` and the owner-signed remote-main record; "the Mac" holds the
// entity's main team `floor`, lead `chief`, and names the server in `alarm-sources`. Every
// process ancestry, ssh call and owner signature is a fake: no network, no real key store, no
// pane. Paths are temporary folders only.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { ownerActionCard } from '../src/client/approval-card.ts';
import { readOwnerActionRecord } from '../src/client/owner-action.ts';
import { alarmPublicKeyPem } from '../src/alarms/outbox.ts';
import { runAlarms } from '../src/commands/alarms.ts';
import { plantRecord, recordDir } from '../src/commands/messages.ts';
import { runRemoteMain, runRemoteMainNow } from '../src/commands/remote-main.ts';
import { runReply } from '../src/commands/reply.ts';
import { runSend } from '../src/commands/send.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { admitRemoteMain } from '../src/remote-main/admit.ts';
import { sshAncestry } from '../src/remote-main/ancestry.ts';
import { ackMainMessages, waitingMainMessages } from '../src/remote-main/outbox.ts';
import { pulledMessageId, pullMainOutbox, REMOTE_PULL_RULE } from '../src/remote-main/pull.ts';
import { remoteMainPath, verifyRemoteMain } from '../src/remote-main/record.ts';
import { remoteMainSshArgv, remoteSendArgs, type RemoteMainRun } from '../src/remote-main/route.ts';
import { REMOTE_MAIN_FROM } from '../src/send/admit.ts';
import { readRecord } from '../src/send/record.ts';
import { emptySession, updateState } from '../src/state.ts';
import { fake } from './send-native-fixtures.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';
import { testIo, type TestIo } from './helpers.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';

const NOW = new Date('2026-11-27T10:00:00.000Z');
const MAC = defaultMachineName();
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

function base(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'remote-main-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One team of entity `floor` in its own folder under `dir`, registered in `home`, every seat
 *  standing on its own pane. The first seat leads. */
function team(dir: string, home: string, project: string, seats: string[]): string {
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity: 'floor' });
  mkdirSync(lobby, { recursive: true });
  const lines = seats.map((seat, at) => `  - role: ${at === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`).join('');
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1\nproject: ${project}\nentity: floor\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\ndelivery_order: [drop]\nseats:\n${lines}`);
  updateState(join(root, '.agents'), (state) => {
    const session = (state.sessions[project] ??= emptySession());
    for (const seat of seats) session.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project, entity: 'floor', session: project, root,
    roster: seats.map((seat, at) => ({ agent: `agt_${createHash('sha256').update(`${project}/${seat}`).digest('hex').slice(0, 12)}`, seat, role: at === 0 ? 'coordinator' : 'implementer', ...(at === 0 ? { leads: true } : {}) })),
    lifecycle: 'running', at: NOW.toISOString(),
  });
  return root;
}

type Server = { home: string; root: string; store: FakeStore };

/** The server: team `vlist` (lead `lead`, seat `helper`) of entity `floor`, and an owner seat. */
function server(): Server {
  const dir = base();
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store = seatOwner(home);
  const root = team(dir, home, 'vlist', ['lead', 'helper']);
  return { home, root, store };
}

/** The Mac: the entity's main team `floor`, lead `chief`, and the server in alarm-sources. */
function mac(): { home: string; root: string } {
  const dir = base();
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const root = team(dir, home, 'floor', ['chief']);
  const wrote = writePolicySet(home, { level: 'entity', target: 'floor', name: 'alarm-sources', value: 'hetzner=floor@hetzner' }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
  return { home, root };
}

const SSH_CHAIN: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 38, name: 'sshd' }, { pid: 1, name: 'systemd' }];
const SEAT_CHAIN: Process[] = [{ pid: 50, name: 'zsh' }, { pid: 49, name: 'claude' }, { pid: 48, name: 'herdr' }, { pid: 39, name: 'sshd' }];

/** A caller whose parents are `chain`: no seat, no pane, as an ssh session or a local shell is. */
function sshIo(cwd: string, chain: Process[] = SSH_CHAIN): TestIo {
  const io = testIo(cwd, { kind: 'unplaced', reason: "this machine's owner signs on another machine", pinned: true } as Caller);
  io.callerSources = (): CallerSources => ({ ancestors: () => chain, agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
  return io;
}

/** The owner's allow, as the two runs make it: the request, the owner's signature, the approval. */
async function allow(s: Server, seat = 'chief@floor'): Promise<string> {
  const words = ['allow', '--entity', 'floor', '--seat', seat, '--from-machine', MAC];
  const asked = testIo(s.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--request'], asked, { home: s.home, now: () => NOW, ownerSeatStore: s.store }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(id).not.toBe('');
  expect(existsSync(remoteMainPath(s.home, 'floor'))).toBe(false);
  expect(approveOwnerAction(s.home, id, 'oui', s.store, NOW)).toMatchObject({ ok: true });
  const ran = testIo(s.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], ran, { home: s.home, now: () => NOW, ownerSeatStore: s.store }), ran.err).toBe(0);
  return id;
}

describe('the owner-signed remote main orchestrator record', () => {
  test('written only through the owner answer, it verifies; its card names the claim', async () => {
    const s = server();
    const id = await allow(s);
    const record = readOwnerActionRecord(s.home, id);
    if (typeof record === 'string') throw new Error(record);
    expect(ownerActionCard(record.params).scope).toBe('Entity floor · reached over ssh');
    const verified = verifyRemoteMain(s.home, 'floor', s.store, NOW);
    expect(verified).toMatchObject({ ok: true, claim: { entity: 'floor', seat: 'chief', team: 'floor', fromMachine: MAC } });
    // A plain run, even by the owner's own process, writes nothing: the answer is the only way.
    const plain = testIo(s.home, { kind: 'owner' });
    expect(await runRemoteMain(['allow', '--entity', 'acme', '--seat', 'chief@floor', '--from-machine', MAC], plain, { home: s.home, now: () => NOW, ownerSeatStore: s.store })).toBe(1);
    expect(existsSync(remoteMainPath(s.home, 'acme'))).toBe(false);
  });

  test('a tampered record is refused: other words, an edited request, a broken answer', async () => {
    const s = server();
    await allow(s);
    const path = remoteMainPath(s.home, 'floor');
    const original = readFileSync(path, 'utf8');
    const doc = JSON.parse(original) as Record<string, any>;

    writeFileSync(path, JSON.stringify({ ...doc, seat: 'mallory' }));
    expect(verifyRemoteMain(s.home, 'floor', s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('other words than the record states') });

    const words = [...doc.request.params.words['team-remote-main']];
    words[2] = 'seat=mallory@floor';
    writeFileSync(path, JSON.stringify({ ...doc, seat: 'mallory', request: { ...doc.request, params: { ...doc.request.params, words: { 'team-remote-main': words } } } }));
    expect(verifyRemoteMain(s.home, 'floor', s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('do not match its hash') });

    const signature = String(doc.answer.signature);
    const flipped = `${signature.slice(0, -2)}${signature.endsWith('00') ? '11' : '00'}`;
    writeFileSync(path, JSON.stringify({ ...doc, answer: { ...doc.answer, signature: flipped } }));
    expect(verifyRemoteMain(s.home, 'floor', s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('does not verify') });

    writeFileSync(path, original);
    expect(verifyRemoteMain(s.home, 'floor', s.store, NOW).ok).toBe(true);
  });
});

describe('admission of the main orchestrator of another machine', () => {
  test('the ancestry: an sshd session with nothing of this machine between', () => {
    expect(sshAncestry(SSH_CHAIN)).toEqual({ ok: true, sshd: 39 });
    expect(sshAncestry([{ pid: 9, name: 'sshd-session' }])).toMatchObject({ ok: true });
    expect(sshAncestry(SEAT_CHAIN)).toMatchObject({ ok: false, why: expect.stringContaining('agent on this machine (claude)') });
    expect(sshAncestry([{ pid: 50, name: 'zsh' }, { pid: 48, name: 'herdr' }, { pid: 39, name: 'sshd' }])).toMatchObject({ ok: false, why: expect.stringContaining('terminal host') });
    expect(sshAncestry([{ pid: 50, name: 'zsh' }, { pid: 1, name: 'systemd' }])).toMatchObject({ ok: false, why: expect.stringContaining('no ssh session') });
    expect(sshAncestry(null).ok).toBe(false);
  });

  test('refused without an sshd ancestor, refused for another entity, admitted with both', async () => {
    const s = server();
    await allow(s);
    const ask = { entity: 'floor', as: { seat: 'chief', team: 'floor' }, fromMachine: MAC };
    expect(admitRemoteMain(sshIo(s.home, SEAT_CHAIN), s.home, ask, s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('not the entity') });
    expect(admitRemoteMain(sshIo(s.home, [{ pid: 50, name: 'bash' }, { pid: 1, name: 'launchd' }]), s.home, ask, s.store, NOW).ok).toBe(false);
    expect(admitRemoteMain(sshIo(s.home), s.home, { ...ask, entity: 'acme' }, s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('no remote main orchestrator is allowed for entity "acme"') });
    expect(admitRemoteMain(sshIo(s.home), s.home, { ...ask, as: { seat: 'mallory', team: 'floor' } }, s.store, NOW).ok).toBe(false);
    expect(admitRemoteMain(sshIo(s.home), s.home, { ...ask, fromMachine: 'elsewhere' }, s.store, NOW).ok).toBe(false);
    // A seat of this machine is refused whatever its ancestry says.
    const seat = testIo(s.home, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'vlist' });
    expect(admitRemoteMain(seat, s.home, ask, s.store, NOW).ok).toBe(false);
    expect(admitRemoteMain(sshIo(s.home), s.home, ask, s.store, NOW)).toMatchObject({ ok: true, claim: { seat: 'chief', team: 'floor' } });
  });

  test('the remote send runs the ordinary send: one signed record in the seat drop, from the main orchestrator', async () => {
    const s = server();
    await allow(s);
    const words = ['send', 'helper@vlist', 'please', 'look', '--entity', 'floor', '--as', 'chief@floor', '--from-machine', MAC];
    // Without the ssh session it is refused and writes nothing.
    const local = sshIo(s.home, SEAT_CHAIN);
    const host = fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 'sockets'), home: s.home, cleanup: () => {} });
    expect(await runRemoteMain(words, local, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host })).toBe(1);
    expect(local.err).toContain('not the entity');
    const drop = seatDropDir(s.root, 'vlist', 'helper');
    const ids = () => (existsSync(drop) ? readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name)) : []);
    expect(ids()).toEqual([]);
    // Another entity's team is not reached.
    const other = sshIo(s.home);
    expect(await runRemoteMain(['send', 'helper@vlist', 'x', '--entity', 'acme', '--as', 'chief@floor', '--from-machine', MAC], other, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host })).toBe(1);

    const io = sshIo(s.home);
    // The fake host has no live route to the seat, so the walk ends as a local send's does there:
    // the signed record kept in the seat's inbox, and the same line saying so.
    const code = await runRemoteMain(words, io, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host });
    expect(code).toBe(1);
    expect(io.err).toContain("not delivered: no live route; kept in helper's inbox");
    expect(ids()).toHaveLength(1);
    const read = readRecord(join(drop, ids()[0]!), ids()[0]!);
    if (!read.ok || read.record === null) throw new Error('no record');
    expect(read.record.payload.from).toBe(REMOTE_MAIN_FROM);
    expect(read.record.payload.from_id).toBeNull();
    expect(read.record.payload.body).toContain(`from chief@floor (${MAC}), the main orchestrator of entity floor`);
    expect(read.record.payload.body).toContain('please look');
    // A declared seat only, and never the owner.
    const ghost = sshIo(s.home);
    expect(await runRemoteMain(['send', 'ghost@vlist', 'x', '--entity', 'floor', '--as', 'chief@floor', '--from-machine', MAC], ghost, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host })).toBe(1);
  });
});

describe('the Mac side', () => {
  test('a send to a team of the other machine is one ssh call with the exact argv; nothing else is run', async () => {
    const m = mac();
    const calls: { target: string; args: readonly string[]; stdin: string }[] = [];
    const remoteRun: RemoteMainRun = (target, args, stdin) => {
      calls.push({ target, args, stdin });
      return { ok: true, code: 0, stdout: 'helper: delivered (drop)\n', stderr: '' };
    };
    const io = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'floor' });
    const host = fake({ root: m.root, dir: join(m.root, '.agents'), sockets: join(m.home, 'sockets'), home: m.home, cleanup: () => {} }, { remoteRun });
    const code = await runSend(['helper@vlist', 'please', "don't", 'wait', '--subject', 'the release'], io, host);
    expect(code, io.err).toBe(0);
    expect(calls).toHaveLength(1);
    const expected = ['send', 'helper@vlist', '--entity', 'floor', '--as', 'chief@floor', '--from-machine', MAC, '--stdin', '--subject', 'the release'];
    expect(calls[0]).toEqual({ target: 'floor@hetzner', args: expected, stdin: "please don't wait" });
    expect(remoteSendArgs({ entity: 'floor', seat: 'chief', team: 'floor', machine: MAC }, 'helper@vlist', { subject: 'the release', json: false })).toEqual(expected);
    expect(remoteMainSshArgv('floor@hetzner', expected)).toEqual([
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'floor@hetzner',
      `PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH" team remote-main send helper@vlist --entity floor --as chief@floor --from-machine ${MAC} --stdin --subject 'the release'`,
    ]);
    expect(io.out).toContain('helper: delivered (drop)');
    expect(io.err).toContain('through machine hetzner over ssh');

    // A failed ssh says so and is not tried again.
    const failing: RemoteMainRun = (target, args, stdin) => { calls.push({ target, args, stdin }); return { ok: false, sent: false, why: 'Connection refused' }; };
    const again = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'floor' });
    expect(await runSend(['helper@vlist', 'hi'], again, { ...host, remoteRun: failing })).toBe(1);
    expect(calls).toHaveLength(2);
    expect(again.err).toContain('Connection refused; nothing was sent');

    // A caller that is not the placed main orchestrator is not routed: the local refusal stands.
    const stranger = testIo(m.root, { kind: 'seat', name: 'ghost', pane: 'pane-ghost', session: 'floor' });
    expect(await runSend(['helper@vlist', 'hi'], stranger, host)).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe('the answer comes back', () => {
  test("a seat's reply on the server is queued, and the Mac's pull lands it once in the main orchestrator's drop", async () => {
    const s = server();
    const m = mac();
    await allow(s);
    // The message the main orchestrator sent, as the remote send wrote it.
    const asked = '0b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e';
    plantRecord(s.home, s.root, 'vlist', 'helper', asked, 'a question', { from: REMOTE_MAIN_FROM, rule: 'remote', at: NOW.toISOString() });
    const replyIo = testIo(s.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'vlist' });
    const replied = await runReply([asked, 'the', 'answer'], replyIo, { home: s.home, now: () => NOW, send: { ...fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 's'), home: s.home, cleanup: () => {} }), ownerSeatStore: s.store } });
    expect(replied, replyIo.err).toBe(0);
    expect(replyIo.out).toContain('main orchestrator outbox');
    const waiting = waitingMainMessages(s.home, 'floor');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.payload).toMatchObject({ seat: 'helper', project: 'vlist', body: 'the answer', in_reply_to: asked });

    // The ssh to the server: export and ack, admitted there as the main orchestrator would be.
    const calls: string[][] = [];
    const run: RemoteMainRun = (_target, args) => {
      calls.push([...args]);
      const io = sshIo(s.home);
      const done = runRemoteMainSync([...args], io, s);
      return { ok: true, code: done, stdout: io.out, stderr: io.err };
    };
    let pinned = null as string | null;
    const pin = { read: () => pinned, make: (key: string) => { pinned = key; return true; } };
    const first = pullMainOutbox({ home: m.home, node: 'hetzner', target: 'floor@hetzner', entity: 'floor', run, pin });
    expect(first).toMatchObject({ imported: 1, already: 0, acked: 1, error: null, allowed: true });
    expect(pinned).toBe(alarmPublicKeyPem(s.home));
    const drop = seatDropDir(m.root, 'floor', 'chief');
    const id = pulledMessageId('hetzner', waiting[0]!.payload.id);
    expect(readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name))).toEqual([id]);
    const read = readRecord(join(drop, id), id);
    if (!read.ok || read.record === null) throw new Error('no record');
    expect(read.record.payload).toMatchObject({ from: 'helper@vlist (hetzner)', rule: REMOTE_PULL_RULE, to: 'chief', in_reply_to: asked });
    expect(read.record.payload.body).toContain('the answer');

    // Nothing waits any more: a second pull takes nothing and writes nothing twice.
    expect(waitingMainMessages(s.home, 'floor')).toHaveLength(0);
    const second = pullMainOutbox({ home: m.home, node: 'hetzner', target: 'floor@hetzner', entity: 'floor', run, pin });
    expect(second).toMatchObject({ imported: 0, already: 0, acked: 0, error: null });
    expect(readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name))).toEqual([id]);
    expect(calls.map((one) => one[0])).toEqual(['export', 'ack', 'export']);

    // The Mac's answer to it goes back over ssh as one `remote-main reply`.
    const sent: { args: readonly string[]; stdin: string }[] = [];
    const answer: RemoteMainRun = (_t, args, stdin) => { sent.push({ args, stdin }); return { ok: true, code: 0, stdout: 'helper: delivered (drop)\n', stderr: '' }; };
    const chief = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'floor' });
    const macHost = fake({ root: m.root, dir: join(m.root, '.agents'), sockets: join(m.home, 's'), home: m.home, cleanup: () => {} }, { remoteRun: answer });
    expect(await runReply([id, 'thanks'], chief, { home: m.home, now: () => NOW, send: macHost }), chief.err).toBe(0);
    expect(sent).toEqual([{ args: ['reply', waiting[0]!.payload.id, '--entity', 'floor', '--as', 'chief@floor', '--from-machine', MAC, '--stdin'], stdin: 'thanks' }]);
  });

  test('the alarm pull carries the outbox: a machine with no record is quiet', async () => {
    const s = server();
    const m = mac();
    const run: RemoteMainRun = (_target, args) => {
      const io = sshIo(s.home);
      const done = runRemoteMainSync([...args], io, s);
      return { ok: true, code: done, stdout: io.out, stderr: io.err };
    };
    const out = testIo(m.root, { kind: 'owner' });
    const code = await runAlarms(['pull', '--json'], out, {
      home: m.home, now: () => NOW,
      remote: (_t, args) => (args[0] === 'export' ? { ok: true, stdout: JSON.stringify({ format: 1, public_key: alarmPublicKeyPem(s.home), alarms: [] }) } : { ok: false, why: 'unexpected' }),
      remoteMain: run,
    });
    expect(code, out.err).toBe(0);
    const doc = JSON.parse(out.out) as { machines: { node: string; main: Record<string, unknown>[] }[] };
    expect(doc.machines[0]!.main).toEqual([{ entity: 'floor', imported: 0, already: 0, acked: 0, refused: [], allowed: false, error: null }]);
    expect(recordDir(m.root, 'floor', 'chief')).toBeString();
  });
});

/** `team remote-main export|ack` on the server, run to its end in this turn. */
function runRemoteMainSync(argv: string[], io: TestIo, s: Server): number {
  const done = runRemoteMainNow(argv, io, { home: s.home, now: () => NOW, ownerSeatStore: s.store });
  if (typeof done !== 'number') throw new Error(`remote-main ${argv[0]} did not finish in this turn`);
  return done;
}
