// The entity's main orchestrator on one machine reaches the entity's teams on another,
// and their answers come back. Two synthetic homes stand for the two machines: "the server" holds
// team `web` of entity `acme` and the owner-signed remote-main record; "the Mac" holds the
// entity's main team `acme`, lead `chief`, and names the server in `alarm-sources`. Every
// process ancestry, ssh call and owner signature is a fake: no network, no real key store, no
// pane. Paths are temporary folders only.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { answerCard, cardPrompt, ownerActionCard } from '../src/client/approval-card.ts';
import { readOwnerActionRecord } from '../src/client/owner-action.ts';
import { alarmPublicKeyPem } from '../src/alarms/outbox.ts';
import { runAlarms } from '../src/commands/alarms.ts';
import { runTeamCheck } from '../src/check/team.ts';
import { plantRecord, recordDir } from '../src/commands/messages.ts';
import { runRemoteMain, runRemoteMainNow } from '../src/commands/remote-main.ts';
import { runReply } from '../src/commands/reply.ts';
import { runRoute } from '../src/commands/route.ts';
import { runSend } from '../src/commands/send.ts';
import { armHostedGuard, disarmHostedGuard, HostedFallback, runAsHostedRequest } from '../src/host/request-scope.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { admitRemoteMain } from '../src/remote-main/admit.ts';
import { sshAncestry } from '../src/remote-main/ancestry.ts';
import { ackMainMessages, waitingLeadMessages, waitingMainMessages } from '../src/remote-main/outbox.ts';
import { createLeadSigner } from '../src/remote-main/lead-signer.ts';
import { exchangeLeadMessages, type LeadRemoteRun } from '../src/remote-main/lead-exchange.ts';
import { leadKeyFingerprint } from '../src/remote-main/lead.ts';
import { leadInboxId } from '../src/remote-main/lead-origin.ts';
import { pulledMessageId, pullMainOutbox, REMOTE_PULL_RULE } from '../src/remote-main/pull.ts';
import { remoteMainPath, verifyRemoteMain } from '../src/remote-main/record.ts';
import { remoteMainCommandLine, remoteMainSshArgv, remoteRouteOf, remoteSendArgs, writeRemoteTeams, type RemoteMainRun } from '../src/remote-main/route.ts';
import { outsideLocalRegistry } from '../src/remote-main/send-hook.ts';
import { REMOTE_MAIN_FROM } from '../src/send/admit.ts';
import { readRecord } from '../src/send/record.ts';
import { routesPath } from '../src/send/routes.ts';
import { emptySession, updateState } from '../src/state.ts';
import { fake } from './send-native-fixtures.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';
import { testIo, type TestIo } from './helpers.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { intoRegistry, underRegistry } from './helpers/registry-team.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { readTeamConfig } from '../src/file/team-config.ts';

const NOW = new Date('2026-11-27T10:00:00.000Z');
const MAC = defaultMachineName();
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

function base(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'remote-main-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One team of entity `acme` in its own folder under `dir`, registered in `home`, every seat
 *  standing on its own pane. The first seat leads. */
function team(dir: string, home: string, project: string, seats: string[]): string {
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity: 'acme' });
  mkdirSync(lobby, { recursive: true });
  const lines = seats.map((seat, at) => `  - role: ${at === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`).join('');
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1\nproject: ${project}\nentity: acme\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\ndelivery_order: [drop]\nseats:\n${lines}`);
  updateState(join(root, '.agents'), (state) => {
    const session = (state.sessions[project] ??= emptySession());
    for (const seat of seats) session.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project, entity: 'acme', session: project, root,
    roster: seats.map((seat, at) => ({ agent: `agt_${createHash('sha256').update(`${project}/${seat}`).digest('hex').slice(0, 12)}`, seat, role: at === 0 ? 'coordinator' : 'implementer', ...(at === 0 ? { leads: true } : {}) })),
    lifecycle: 'running', at: NOW.toISOString(),
  });
  return root;
}

type Server = { home: string; root: string; store: FakeStore };

/** The server: team `web` (lead `lead`, seat `helper`) of entity `acme`, and an owner seat. */
function server(): Server {
  const dir = base();
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store = seatOwner(home);
  const root = team(dir, home, 'web', ['lead', 'helper']);
  return { home, root, store };
}

/** The Mac: the entity's main team `acme`, lead `chief`, and the server in alarm-sources. */
function mac(): { home: string; root: string } {
  const dir = base();
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const root = team(dir, home, 'acme', ['chief']);
  const wrote = writePolicySet(home, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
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

/** The owner's allow, as the two runs make it: the request, the owner's signature, the approval.
 *  Pass an unavailable store on `--request` so local Touch ID presentation leaves the card
 *  pending for the explicit `approveOwnerAction` step below. */
async function allow(s: Server, seat = 'chief@acme', extra: string[] = []): Promise<string> {
  const words = ['allow', '--entity', 'acme', '--seat', seat, '--from-machine', MAC, ...extra];
  const asked = testIo(s.home, { kind: 'owner-no-tty' });
  const pendingStore = { ...s.store, available: () => false };
  expect(await runRemoteMain([...words, '--request'], asked, { home: s.home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(id).not.toBe('');
  expect(existsSync(remoteMainPath(s.home, 'acme'))).toBe(false);
  expect(approveOwnerAction(s.home, id, 'oui', s.store, NOW)).toMatchObject({ ok: true });
  const ran = testIo(s.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], ran, { home: s.home, now: () => NOW, ownerSeatStore: s.store }), ran.err).toBe(0);
  return id;
}

describe('a known cross-machine team with no host lead signer', () => {
  function pair() {
    const m = mac();
    const root = team(join(m.root, '..'), m.home, 'widgets-sub', ['lead', 'helper']);
    upsertTeam(m.home, teamIdOf(root), { projectId: 'widgets', at: NOW.toISOString() });
    writeRemoteTeams(m.home, 'server', 'acme', ['widgets-conformance'], NOW.toISOString());
    return { ...m, root };
  }

  test('send names the missing route only for a placed lead and a known remote team', async () => {
    const { root, home } = pair();
    const missing = 'cross-machine lead route not configured';
    const host = fake({ root, dir: join(root, '.agents'), sockets: join(home, 'sockets'), home, cleanup: () => {} }, {
      leadSigner: null,
      remoteRun() { throw new Error('an unconfigured lead route must not use legacy SSH'); },
    });
    const lead = testIo(root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'widgets-sub' });
    expect(await runSend(['orchestrator@widgets-conformance', 'PR coordination'], lead, host)).toBe(1);
    expect(lead.err).toContain(missing);

    const unknown = testIo(root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'widgets-sub' });
    expect(await runSend(['orchestrator@widgets-typo', 'PR coordination'], unknown, host)).toBe(1);
    expect(unknown.err).toContain('no team registry record matches');
    const helper = testIo(root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'widgets-sub' });
    expect(await runSend(['orchestrator@widgets-conformance', 'PR coordination'], helper, host)).toBe(1);
    expect(helper.err).not.toContain(missing);
    expect(waitingLeadMessages(home, { entity: 'acme', pin: 'a'.repeat(64), fromMachine: MAC, localMachine: 'server' })).toEqual([]);
  });

  test('check reports the parked route as a note for the team lead', () => {
    const { root, home } = pair();
    const check = (configured: boolean) => {
      const io = testIo(root, { kind: 'owner' });
      runTeamCheck({ file: '.agents/team.yaml', json: true }, io, {
        home, live: () => ({ running: false, agents: [], workspaces: [], screens: {} }),
        branch: () => 'main', now: () => NOW,
        standing: () => ({ kind: 'none' }), leadSignerAvailable: () => configured,
      });
      const doc = JSON.parse(io.out);
      expect(doc.error, io.out).toBeUndefined();
      return doc;
    };
    expect(check(false).notes).toContain('cross-machine lead route not configured');
    expect(check(true).notes).not.toContain('cross-machine lead route not configured');
    team(join(root, '..'), home, 'widgets-conformance', ['orchestrator']);
    expect(check(false).notes).not.toContain('cross-machine lead route not configured');
  });
});

describe('the owner-signed remote main orchestrator record', () => {
  test('a seat account cannot use the signer key command to create its own lead key', async () => {
    const s = server();
    const path = join(s.home, 'signer.pem');
    const io = testIo(s.home, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'web' });
    expect(await runRemoteMain(['signer-key', '--source-uid', String(process.getuid?.() ?? 1), '--private-key', path], io)).toBe(1);
    expect(io.out).toBe('');
    expect(existsSync(path)).toBe(false);
  });

  test('the owner card binds both lead-transport key fingerprints without changing legacy grants', async () => {
    const s = server();
    const sender = 'a'.repeat(64);
    const local = 'b'.repeat(64);
    const id = await allow(s, 'chief@acme', ['--lead-key', sender, '--local-lead-key', local]);
    const record = readOwnerActionRecord(s.home, id);
    if (typeof record === 'string') throw new Error(record);
    const card = ownerActionCard({
      ...record.params, team: 'floor', account: 'floor',
      machine: { ...record.params.machine, name: 'hetzner', id: 'test-machine' } as NonNullable<typeof record.params.machine>,
    });
    expect(card.title).toBe('Allow cross-machine lead messages');
    expect(card.scope).toBe('Entity floor · floor@hetzner');
    expect(card.change).toContain(sender);
    expect(card.change).toContain(local);
    const prompt = cardPrompt(answerCard(card, 'once'));
    expect(prompt).toContain('placed leads');
    expect(prompt).toContain(sender.slice(0, 12));
    expect(prompt).toContain(local.slice(0, 12));
    expect(prompt.length).toBeLessThanOrEqual(210);
    expect(verifyRemoteMain(s.home, 'acme', s.store, NOW)).toMatchObject({
      ok: true, claim: { leadKeys: { from: sender, local } },
    });
    const path = remoteMainPath(s.home, 'acme');
    const held = JSON.parse(readFileSync(path, 'utf8'));
    held.lead_keys.from = 'c'.repeat(64);
    writeFileSync(path, JSON.stringify(held));
    expect(verifyRemoteMain(s.home, 'acme', s.store, NOW)).toMatchObject({
      ok: false, why: expect.stringContaining('other words'),
    });
  });

  test('written only through the owner answer, it verifies; its card names the claim', async () => {
    const s = server();
    const id = await allow(s);
    const record = readOwnerActionRecord(s.home, id);
    if (typeof record === 'string') throw new Error(record);
    expect(ownerActionCard(record.params).scope).toBe('Entity acme · reached over ssh');
    const verified = verifyRemoteMain(s.home, 'acme', s.store, NOW);
    expect(verified).toMatchObject({ ok: true, claim: { entity: 'acme', seat: 'chief', team: 'acme', fromMachine: MAC } });
    // A plain run, even by the owner's own process, writes nothing: the answer is the only way.
    const plain = testIo(s.home, { kind: 'owner' });
    expect(await runRemoteMain(['allow', '--entity', 'other', '--seat', 'chief@acme', '--from-machine', MAC], plain, { home: s.home, now: () => NOW, ownerSeatStore: s.store })).toBe(1);
    expect(existsSync(remoteMainPath(s.home, 'other'))).toBe(false);
  });

  test('a tampered record is refused: other words, an edited request, a broken answer', async () => {
    const s = server();
    await allow(s);
    const path = remoteMainPath(s.home, 'acme');
    const original = readFileSync(path, 'utf8');
    const doc = JSON.parse(original) as Record<string, any>;

    writeFileSync(path, JSON.stringify({ ...doc, seat: 'mallory' }));
    expect(verifyRemoteMain(s.home, 'acme', s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('other words than the record states') });

    const words = [...doc.request.params.words['team-remote-main']];
    words[2] = 'seat=mallory@acme';
    writeFileSync(path, JSON.stringify({ ...doc, seat: 'mallory', request: { ...doc.request, params: { ...doc.request.params, words: { 'team-remote-main': words } } } }));
    expect(verifyRemoteMain(s.home, 'acme', s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('do not match its hash') });

    const signature = String(doc.answer.signature);
    const flipped = `${signature.slice(0, -2)}${signature.endsWith('00') ? '11' : '00'}`;
    writeFileSync(path, JSON.stringify({ ...doc, answer: { ...doc.answer, signature: flipped } }));
    expect(verifyRemoteMain(s.home, 'acme', s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('does not verify') });

    writeFileSync(path, original);
    expect(verifyRemoteMain(s.home, 'acme', s.store, NOW).ok).toBe(true);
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
    const ask = { entity: 'acme', as: { seat: 'chief', team: 'acme' }, fromMachine: MAC };
    expect(admitRemoteMain(sshIo(s.home, SEAT_CHAIN), s.home, ask, s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('not the entity') });
    expect(admitRemoteMain(sshIo(s.home, [{ pid: 50, name: 'bash' }, { pid: 1, name: 'launchd' }]), s.home, ask, s.store, NOW).ok).toBe(false);
    expect(admitRemoteMain(sshIo(s.home), s.home, { ...ask, entity: 'other' }, s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('no remote main orchestrator is allowed for entity "other"') });
    expect(admitRemoteMain(sshIo(s.home), s.home, { ...ask, as: { seat: 'mallory', team: 'acme' } }, s.store, NOW).ok).toBe(false);
    expect(admitRemoteMain(sshIo(s.home), s.home, { ...ask, fromMachine: 'elsewhere' }, s.store, NOW).ok).toBe(false);
    // A seat of this machine is refused whatever its ancestry says.
    const seat = testIo(s.home, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'web' });
    expect(admitRemoteMain(seat, s.home, ask, s.store, NOW).ok).toBe(false);
    expect(admitRemoteMain(sshIo(s.home), s.home, ask, s.store, NOW)).toMatchObject({ ok: true, claim: { seat: 'chief', team: 'acme' } });
  });

  test('the remote send runs the ordinary send: one signed record in the seat drop, from the main orchestrator', async () => {
    const s = server();
    await allow(s);
    const words = ['send', 'helper@web', 'please', 'look', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC];
    // Without the ssh session it is refused and writes nothing.
    const local = sshIo(s.home, SEAT_CHAIN);
    const host = fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 'sockets'), home: s.home, cleanup: () => {} });
    expect(await runRemoteMain(words, local, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host })).toBe(1);
    expect(local.err).toContain('not the entity');
    const drop = seatDropDir(s.root, 'web', 'helper');
    const ids = () => (existsSync(drop) ? readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name)) : []);
    expect(ids()).toEqual([]);
    // Another entity's team is not reached.
    const other = sshIo(s.home);
    expect(await runRemoteMain(['send', 'helper@web', 'x', '--entity', 'other', '--as', 'chief@acme', '--from-machine', MAC], other, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host })).toBe(1);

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
    expect(read.record.payload.body).toContain(`from chief@acme (${MAC}), the main orchestrator of entity acme`);
    expect(read.record.payload.body).toContain('please look');
    // A declared seat only, and never the owner.
    const ghost = sshIo(s.home);
    expect(await runRemoteMain(['send', 'ghost@web', 'x', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC], ghost, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host })).toBe(1);
  });
});

test('SSH import by team id keeps a signed message when the stored workspace landing is invalid', async () => {
  const s = server();
  await allow(s);
  const file = join(s.root, '.agents', 'team.yaml');
  const bad = readFileSync(file, 'utf8').replace('  mode: shared', '  mode: shared\n  path: .agents/worktrees/{task}');
  intoRegistry(s.root, s.home);
  expect(writeTeamText(file, bad, { home: s.home, source: 'registry' }).ok).toBe(true);
  await underRegistry(async () => {
    expect(readTeamConfig(s.root, { home: s.home })).toMatchObject({
      ok: false, errors: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('puts worktrees inside') })]),
    });
    const main = { entity: 'acme', seat: 'chief', team: 'acme', machine: MAC };
    const io = sshIo(s.home);
    io.stdin = () => 'workspace recovery from the Mac';
    io.env.TEAMCLI_SEND_HOST = '0';
    const host = fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 'sockets'), home: s.home, cleanup: () => {} });
    const args = remoteSendArgs(main, `lead@${teamIdOf(s.root)}`, { json: false });
    await runRemoteMain(args, io, { home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host });
    expect(io.err, io.out).toContain("kept in lead's inbox");
    const drop = seatDropDir(s.root, 'web', 'lead');
    const ids = readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name));
    expect(ids).toHaveLength(1);
    expect(readRecord(join(drop, ids[0]!), ids[0]!)).toMatchObject({
      ok: true, record: { payload: { from: REMOTE_MAIN_FROM, body: expect.stringContaining('workspace recovery from the Mac') } },
    });
  });
});

describe('the Mac side', () => {
  test('the SSH command prefers the maintained Node installation and keeps Bun as a fallback', () => {
    const home = base();
    const node = join(home, '.local', 'node', 'bin');
    const bun = join(home, '.bun', 'bin');
    for (const [folder, build] of [[node, 'current'], [bun, 'stale']] as const) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'team'), `#!/bin/sh\nprintf '%s\\n' '${build}' "$@"\n`, { mode: 0o700 });
    }
    const command = remoteMainCommandLine(['send', 'lead@web']);
    const run = () => execFileSync('/bin/sh', ['-c', command], { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    expect(run()).toBe('current\nremote-main\nsend\nlead@web\n');
    rmSync(join(node, 'team'));
    expect(run()).toBe('stale\nremote-main\nsend\nlead@web\n');
  });

  test('a send to a team of the other machine is one ssh call with the exact argv; nothing else is run', async () => {
    const m = mac();
    const calls: { target: string; args: readonly string[]; stdin: string }[] = [];
    const remoteRun: RemoteMainRun = (target, args, stdin) => {
      calls.push({ target, args, stdin });
      return { ok: true, code: 0, stdout: 'helper: delivered (drop)\n', stderr: '' };
    };
    const io = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    const host = fake({ root: m.root, dir: join(m.root, '.agents'), sockets: join(m.home, 'sockets'), home: m.home, cleanup: () => {} }, { remoteRun });
    const code = await runSend(['helper@web', 'please', "don't", 'wait', '--subject', 'the release'], io, host);
    expect(code, io.err).toBe(0);
    expect(calls).toHaveLength(1);
    const expected = ['send', 'helper@web', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--stdin', '--subject', 'the release'];
    expect(calls[0]).toEqual({ target: 'acme@server', args: expected, stdin: "please don't wait" });
    expect(remoteSendArgs({ entity: 'acme', seat: 'chief', team: 'acme', machine: MAC }, 'helper@web', { subject: 'the release', json: false })).toEqual(expected);
    expect(remoteMainSshArgv('acme@server', expected)).toEqual([
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'acme@server',
      `PATH="$HOME/.local/node/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH" team remote-main send helper@web --entity acme --as chief@acme --from-machine ${MAC} --stdin --subject 'the release'`,
    ]);
    expect(io.out).toContain('helper: delivered (drop)');
    expect(io.err).toContain('through machine server over ssh');

    // A failed ssh says so and is not tried again.
    const failing: RemoteMainRun = (target, args, stdin) => { calls.push({ target, args, stdin }); return { ok: false, sent: false, why: 'Connection refused' }; };
    const again = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(await runSend(['helper@web', 'hi'], again, { ...host, remoteRun: failing })).toBe(1);
    expect(calls).toHaveLength(2);
    expect(again.err).toContain('Connection refused; nothing was sent');

    // A caller that is not the placed main orchestrator is not routed: the local refusal stands.
    const stranger = testIo(m.root, { kind: 'seat', name: 'ghost', pane: 'pane-ghost', session: 'acme' });
    expect(await runSend(['helper@web', 'hi'], stranger, host)).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe('the answer comes back', () => {
  test('a server lead resolves, sends and delivers to its entity orchestrator through the signed outbox', async () => {
    const s = server();
    const m = mac();
    const lead: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'web' };
    const host = fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 's'), home: s.home, cleanup: () => {} }, {
      ownerSeatStore: s.store,
      remoteRun() { throw new Error('the server sender needs no SSH call'); },
      agents() { throw new Error('the recipient has no local pane'); },
    });
    const address = 'orchestrator@acme';
    const route = () => testIo(s.root, lead);
    const missing = route();
    expect(await runRoute([address], missing, host)).toBe(1);
    expect(missing.err).toContain('no remote main orchestrator is allowed');
    const missingSend = route();
    expect(await runSend([address, 'review overdue'], missingSend, host)).toBe(1);
    expect(missingSend.err).toContain('no remote main orchestrator is allowed');
    expect(waitingMainMessages(s.home, 'acme')).toEqual([]);

    await allow(s);
    const helper = testIo(s.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'web' });
    expect(await runRoute([address], helper, host)).toBe(1);
    expect(helper.err).toContain("a team's lead writes to it");
    const unplaced = testIo(s.root, { ...lead, pane: 'other-pane' });
    expect(await runRoute([address], unplaced, host)).toBe(1);
    expect(unplaced.err).toContain('only a placed team lead');

    const audit = routesPath('web', s.root, s.home);
    const preview = route();
    expect(await runRoute([address, '--dry-run', '--json'], preview, host), preview.err).toBe(0);
    expect(JSON.parse(preview.out)).toMatchObject({
      schema: { name: 'team.route', version: 1 }, dry_run: true,
      seat: 'chief', recipient_team: 'acme', machine: MAC, transport: 'main-outbox',
      address: null, native: false,
    });
    expect(existsSync(audit)).toBe(false);
    const live = route();
    expect(await runRoute([address], live, host), live.err).toBe(0);
    expect(live.out).toContain(`chief@acme on machine ${MAC}`);
    expect(JSON.parse(readFileSync(audit, 'utf8'))).toMatchObject({ to: 'chief', team: 'acme', machine: MAC, transport: 'main-outbox' });
    expect(waitingMainMessages(s.home, 'acme')).toEqual([]);

    const sent = route();
    expect(await runSend([address, 'review overdue'], sent, host), sent.err).toBe(0);
    expect(sent.out).toContain('queued');
    const waiting = waitingMainMessages(s.home, 'acme');
    expect(waiting).toHaveLength(1);
    const run: RemoteMainRun = (_target, args) => {
      const io = sshIo(s.home);
      return { ok: true, code: runRemoteMainSync([...args], io, s), stdout: io.out, stderr: io.err };
    };
    const pulled = pullMainOutbox({
      home: m.home, node: 'server', target: 'acme@server', entity: 'acme', run,
      pin: { read: () => alarmPublicKeyPem(s.home), make: () => false },
    });
    expect(pulled).toMatchObject({ imported: 1, acked: 1, error: null });
    const id = pulledMessageId('server', waiting[0]!.payload.id);
    expect(readRecord(join(seatDropDir(m.root, 'acme', 'chief'), id), id)).toMatchObject({
      ok: true, record: { payload: { from: 'lead@web (server)', to: 'chief', body: expect.stringContaining('review overdue') } },
    });
    expect(waitingMainMessages(s.home, 'acme')).toEqual([]);
  });

  test('a placed server lead can queue for a named Mac team lead while the Mac is down', async () => {
    const s = server();
    const m = mac();
    const review = team(base(), m.home, 'review', ['review-lead', 'review-helper']);
    intoRegistry(review, m.home);
    intoRegistry(s.root, s.home);
    const macKey = generateKeyPairSync('ed25519').privateKey;
    const serverKey = generateKeyPairSync('ed25519').privateKey;
    const macPin = leadKeyFingerprint(macKey);
    const serverPin = leadKeyFingerprint(serverKey);
    await allow(s, 'chief@acme', ['--lead-key', macPin, '--local-lead-key', serverPin]);
    const towardMac = { entity: 'acme', pin: serverPin, fromMachine: 'server', localMachine: MAC };
    const towardServer = { entity: 'acme', pin: macPin, fromMachine: MAC, localMachine: 'server' };
    const serverSigner = createLeadSigner({ home: s.home, key: serverKey, incoming: towardServer, outgoing: towardMac, now: () => NOW });
    const macSigner = createLeadSigner({ home: m.home, key: macKey, incoming: towardMac, outgoing: towardServer, now: () => NOW });
    const host = { ...fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 's'), home: s.home, cleanup: () => {} }), ownerSeatStore: s.store,
      leadSigner: async (req: Parameters<typeof serverSigner>[1]) => serverSigner({ entity: 'acme', machine: 'server', team: 'web', seat: 'lead' }, req) };
    const macHost = { ...fake({ root: review, dir: join(review, '.agents'), sockets: join(m.home, 's'), home: m.home, cleanup: () => {} }),
      leadSigner: async (req: Parameters<typeof macSigner>[1]) => macSigner({ entity: 'acme', machine: MAC, team: 'review', seat: 'review-lead' }, req) };
    const member = testIo(s.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'web' });
    expect(await runSend(['review-lead@review', 'check the result'], member, host)).toBe(1);
    expect(waitingLeadMessages(s.home, towardMac)).toEqual([]);
    const lead = testIo(s.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'web' });
    expect(await runSend(['review-lead@review', 'check the result'], lead, host), lead.err).toBe(0);
    expect(lead.out).toContain('queued');
    const waiting = waitingLeadMessages(s.home, towardMac);
    expect(waiting).toMatchObject([{
      payload: { entity: 'acme', seat: 'lead', project: 'web', body: 'check the result', to: { machine: MAC, team: 'review', seat: 'review-lead' } },
    }]);
    const link = { ownerRoute: { entity: 'acme', machine: MAC, seat: 'chief', team: 'acme' },
      peerMachine: 'server', target: 'acme@server', localPin: macPin, peerPin: serverPin };
    const toMac = testIo(review, { kind: 'seat', name: 'review-lead', pane: 'pane-review-lead', session: 'review' });
    const run: LeadRemoteRun = async (_target, args, stdin) => {
      const io = sshIo(s.home);
      io.stdin = () => stdin;
      const code = await runRemoteMain([...args], io, { machine: 'server', home: s.home, now: () => NOW, ownerSeatStore: s.store, sendHost: host });
      return { ok: true, code, stdout: io.out, stderr: io.err };
    };
    const failed = await exchangeLeadMessages({
      link, io: toMac, host: macHost, run: () => ({ ok: false, sent: false, why: 'offline' }),
    });
    expect(failed.error).toContain('could not be read');
    expect(waitingLeadMessages(s.home, towardMac)).toEqual(waiting);
    const lostAck: LeadRemoteRun = (target, args, stdin) => args[0] === 'ack'
      ? { ok: false, sent: 'unknown', why: 'connection ended before the acknowledgement' } : run(target, args, stdin);
    expect(await exchangeLeadMessages({ link, io: toMac, host: macHost, run: lostAck })).toEqual({
      pushed: 0, pulled: 1, error: 'the peer could not acknowledge the imported lead messages',
    });
    expect(waitingLeadMessages(s.home, towardMac)).toEqual(waiting);
    expect(await exchangeLeadMessages({ link, io: toMac, host: macHost, run })).toEqual({ pushed: 0, pulled: 0, error: null });
    expect(waitingLeadMessages(s.home, towardMac)).toEqual([]);
    const incoming = waiting[0]!.payload;
    const id = leadInboxId('server', incoming.id);
    const reply = await runReply([id, 'checked'], toMac, { home: m.home, now: () => NOW, send: macHost });
    expect(reply, toMac.err).toBe(0);
    expect(waitingLeadMessages(m.home, towardServer)).toMatchObject([{
      payload: { thread: incoming.thread, in_reply_to: incoming.id, to: { machine: 'server', team: 'web', seat: 'lead' } },
    }]);
    expect(await exchangeLeadMessages({ link, io: toMac, host: macHost, run })).toEqual({ pushed: 1, pulled: 0, error: null });
    expect(await exchangeLeadMessages({ link, io: toMac, host: macHost, run })).toEqual({ pushed: 0, pulled: 0, error: null });
  });

  test('a placed lead’s plain send hands back before the audit, then queues once in the caller', async () => {
    const s = server();
    await allow(s);
    const caller: Caller = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'web' };
    const argv = ['orchestrator@acme', 'a new message', '--subject', 'the subject'];
    const host = { ...fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 's'), home: s.home, cleanup: () => {} }), ownerSeatStore: s.store };
    const log = join(s.root, '.agents', 'team.log');
    const audit = () => existsSync(log) ? readFileSync(log, 'utf8') : '';
    const before = audit();
    armHostedGuard(() => null);
    let guard: ReturnType<typeof disarmHostedGuard>;
    try {
      await expect(runAsHostedRequest({ peerPid: 4242, startPid: 4241, currentParent: () => 4241 },
        () => runSend(argv, testIo(s.root, caller), host))).rejects.toBeInstanceOf(HostedFallback);
    } finally {
      guard = disarmHostedGuard();
    }
    expect(guard.first).toBeNull();
    expect(audit()).toBe(before);
    expect(waitingMainMessages(s.home, 'acme')).toEqual([]);

    const io = testIo(s.root, caller);
    expect(await runSend(argv, io, host), io.err).toBe(0);
    expect(io.out).toContain('main orchestrator outbox');
    expect(audit().slice(before.length).match(/admitted as lead/g)).toHaveLength(1);
    const queued = waitingMainMessages(s.home, 'acme');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.payload).toMatchObject({ entity: 'acme', seat: 'lead', project: 'web', body: 'a new message', subject: 'the subject' });

    const member = testIo(s.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'web' });
    expect(await runSend(argv, member, host)).toBe(1);
    expect(member.err).toContain("a team's lead writes to it");
    expect(waitingMainMessages(s.home, 'acme')).toEqual(queued);
  });

  test("a seat's reply on the server is queued, and the Mac's pull lands it once in the main orchestrator's drop", async () => {
    const s = server();
    const m = mac();
    await allow(s);
    // The message the main orchestrator sent, as the remote send wrote it.
    const asked = '0b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e';
    plantRecord(s.home, s.root, 'web', 'helper', asked, 'a question', { from: REMOTE_MAIN_FROM, rule: 'remote', at: NOW.toISOString() });
    const replyIo = testIo(s.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'web' });
    const replied = await runReply([asked, 'the', 'answer'], replyIo, { home: s.home, now: () => NOW, send: { ...fake({ root: s.root, dir: join(s.root, '.agents'), sockets: join(s.home, 's'), home: s.home, cleanup: () => {} }), ownerSeatStore: s.store } });
    expect(replied, replyIo.err).toBe(0);
    expect(replyIo.out).toContain('main orchestrator outbox');
    const waiting = waitingMainMessages(s.home, 'acme');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.payload).toMatchObject({ seat: 'helper', project: 'web', body: 'the answer', in_reply_to: asked });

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
    const first = pullMainOutbox({ home: m.home, node: 'server', target: 'acme@server', entity: 'acme', run, pin });
    expect(first).toMatchObject({ imported: 1, already: 0, acked: 1, error: null, allowed: true });
    expect(pinned).toBe(alarmPublicKeyPem(s.home));
    const drop = seatDropDir(m.root, 'acme', 'chief');
    const id = pulledMessageId('server', waiting[0]!.payload.id);
    expect(readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name))).toEqual([id]);
    const read = readRecord(join(drop, id), id);
    if (!read.ok || read.record === null) throw new Error('no record');
    expect(read.record.payload).toMatchObject({ from: 'helper@web (server)', rule: REMOTE_PULL_RULE, to: 'chief', in_reply_to: asked });
    expect(read.record.payload.body).toContain('the answer');

    // Nothing waits any more: a second pull takes nothing and writes nothing twice.
    expect(waitingMainMessages(s.home, 'acme')).toHaveLength(0);
    const second = pullMainOutbox({ home: m.home, node: 'server', target: 'acme@server', entity: 'acme', run, pin });
    expect(second).toMatchObject({ imported: 0, already: 0, acked: 0, error: null });
    expect(readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name))).toEqual([id]);
    expect(calls.map((one) => one[0])).toEqual(['export', 'ack', 'export']);

    // The Mac's answer to it goes back over ssh as one `remote-main reply`.
    const sent: { args: readonly string[]; stdin: string }[] = [];
    const answer: RemoteMainRun = (_t, args, stdin) => { sent.push({ args, stdin }); return { ok: true, code: 0, stdout: 'helper: delivered (drop)\n', stderr: '' }; };
    const chief = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    const macHost = fake({ root: m.root, dir: join(m.root, '.agents'), sockets: join(m.home, 's'), home: m.home, cleanup: () => {} }, { remoteRun: answer });
    expect(await runReply([id, 'thanks'], chief, { home: m.home, now: () => NOW, send: macHost }), chief.err).toBe(0);
    expect(sent).toEqual([{ args: ['reply', waiting[0]!.payload.id, '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--stdin'], stdin: 'thanks' }]);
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
    expect(doc.machines[0]!.main).toEqual([{ entity: 'acme', imported: 0, already: 0, acked: 0, refused: [], allowed: false, error: null }]);
    expect(recordDir(m.root, 'acme', 'chief')).toBeString();
  });
});

/** `team remote-main export|ack` on the server, run to its end in this turn. */
function runRemoteMainSync(argv: string[], io: TestIo, s: Server): number {
  const done = runRemoteMainNow(argv, io, { home: s.home, now: () => NOW, ownerSeatStore: s.store });
  if (typeof done !== 'number') throw new Error(`remote-main ${argv[0]} did not finish in this turn`);
  return done;
}


test.each(['current', 'previous'] as const)('a stale %s local team binding does not shadow a live peer', async (nameKind) => {
  const m = mac();
  const root = team(dirname(m.root), m.home, nameKind === 'current' ? 'web' : 'old-web', ['old-lead']);
  upsertTeam(m.home, teamIdOf(root), { lifecycle: 'stopped', ...(nameKind === 'previous' ? { previousNames: [{ name: 'web', until: '2099-01-01T00:00:00Z' }] } : {}) });
  writeRemoteTeams(m.home, 'server', 'acme', ['web'], NOW.toISOString());
  const io = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
  expect(outsideLocalRegistry(m.home, 'helper@web', NOW)).not.toBeNull();
  expect(remoteRouteOf(m.home, io, 'helper@web', NOW)).toMatchObject({ node: 'server', target: 'acme@server' });
  const calls: string[] = [];
  const host = fake({ root: m.root, dir: join(m.root, '.agents'), sockets: join(m.home, 'sockets'), home: m.home, cleanup: () => {} }, {
    now: () => NOW, leadSigner: null,
    remoteRun: (target) => { calls.push(target); return { ok: true, code: 0, stdout: 'delivered\n', stderr: '' }; },
  });
  expect(await runSend(['helper@web', 'use the live peer'], io, host), io.err).toBe(0);
  expect(calls).toEqual(['acme@server']);
  expect(io.err).toContain('through machine server over ssh');
});
test.each(['current', 'previous'] as const)('a registered running %s local team keeps its local route', (nameKind) => {
  const m = mac();
  const root = team(dirname(m.root), m.home, nameKind === 'current' ? 'web' : 'old-web', ['lead']);
  if (nameKind === 'previous') upsertTeam(m.home, teamIdOf(root), { previousNames: [{ name: 'web', until: '2099-01-01T00:00:00Z' }] });
  writeRemoteTeams(m.home, 'server', 'acme', ['web'], NOW.toISOString());
  const io = testIo(m.root, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
  expect(outsideLocalRegistry(m.home, 'helper@web', NOW)).toBeNull();
  expect(remoteRouteOf(m.home, io, 'helper@web', NOW)).toBeNull();
});
