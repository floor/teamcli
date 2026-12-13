import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { upsertTeam, teamIdOf } from '../src/registry/teams.ts';
import { deliverLeadMessage } from '../src/remote-main/lead-delivery.ts';
import { leadKeyFingerprint, makeLeadEnvelope } from '../src/remote-main/lead.ts';
import { queueMainMessage, signMainMessage } from '../src/remote-main/outbox.ts';
import { writePulledMessage, pulledMessageId } from '../src/remote-main/pull.ts';
import { leadInboxId, leadOriginPath } from '../src/remote-main/lead-origin.ts';
import { fake } from './send-native-fixtures.ts';
import { seatOwner } from './helpers/owner-seat.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T17:00:00Z');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }); });
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cycle-kind-remote-'))); roots.push(base);
  const home = join(base, 'home'); const root = join(base, 'app'); mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home); execFileSync('git', ['init', '-q', root], { env: gitEnv() });
  const lobby = join(home, '.config', 'team', 'lobby'); mkdirSync(lobby, { recursive: true });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: app
entity: floor
session: app
coordinator: lead
operator: lead
workspace:
  mode: shared
lobby: ${lobby}
trust: [${root}, ${lobby}]
delivery_order: [drop]
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude
    human: true
  - name: helper
    role: implementer
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude
    human: true
`);
  upsertTeam(home, teamIdOf(root), { project: 'app', session: 'app', root, entity: 'floor', lifecycle: 'running', roster: [
    { seat: 'lead', agent: 'agt_000000000001', role: 'coordinator', leads: true },
    { seat: 'helper', agent: 'agt_000000000002', role: 'implementer' },
  ] });
  const loaded = loadTeamFile(root, { home }); if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const phase = (value: 'build' | 'milestone') => {
    const result = writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'cycle', value }, { now: NOW });
    if (!result.ok) throw new Error(result.why);
  };
  phase('build');
  const host = fake({ root, dir: join(root, '.agents'), home, sockets: join(home, 's'), cleanup: () => {} }, { now: () => NOW });
  return { home, root, phase, host, log: () => readFileSync(join(root, '.agents', 'team.log'), 'utf8') };
}

test('a signed lead import checks work kind before storing an origin or inbox record', async () => {
  const w = world(); const key = generateKeyPairSync('ed25519').privateKey;
  const route = { entity: 'floor', pin: leadKeyFingerprint(key), fromMachine: 'peer', localMachine: 'here' };
  for (const kind of ['review', 'test', 'build', 'merge']) {
    const id = randomUUID(); const packet = makeLeadEnvelope(key, { entity: 'floor', machine: 'peer', team: 'source', seat: 'chief' }, {
      id, at: NOW.toISOString(), to: { machine: 'here', team: 'app', seat: 'lead' }, body: `Work-Kind: ${kind}\n\nWork.`,
    })!;
    const result = await deliverLeadMessage({ packet, route, io: testIo(w.root, { kind: 'owner' }), host: w.host });
    expect(result.ok, JSON.stringify(result)).toBe(kind === 'build' || kind === 'merge');
    if (!result.ok) { expect(result.why).toContain(`work kind=${kind}`); expect(w.log()).toContain('chief@source'); }
    expect(existsSync(join(seatDropDir(w.root, 'app', 'lead'), leadInboxId('peer', id)))).toBe(result.ok);
    expect(existsSync(leadOriginPath(w.home, leadInboxId('peer', id)))).toBe(result.ok);
  }
  w.phase('milestone');
  const packet = makeLeadEnvelope(key, { entity: 'floor', machine: 'peer', team: 'source', seat: 'chief' }, {
    id: randomUUID(), at: NOW.toISOString(), to: { machine: 'here', team: 'app', seat: 'lead' }, body: 'Work-Kind: review\n\nReview.',
  })!;
  expect((await deliverLeadMessage({ packet, route, io: testIo(w.root, { kind: 'owner' }), host: w.host })).ok).toBe(true);

});

test('the main outbox pull checks the original body before wrapping or writing it', () => {
  const w = world();
  for (const kind of ['review', 'test', 'build', 'merge']) {
    const id = randomUUID(); const message = signMainMessage(w.home, { v: 1, kind: 'main-message', id, entity: 'floor',
      seat: 'chief', project: 'source', machine: 'peer', at: NOW.toISOString(), body: `Work-Kind: ${kind}\n\nWork.` });
    const result = writePulledMessage({ home: w.home, node: 'peer', main: { root: w.root, session: 'app', seat: 'lead' }, message });
    expect(result.ok, JSON.stringify(result)).toBe(kind === 'build' || kind === 'merge');
    if (!result.ok) expect(result.reason).toContain(`work kind=${kind}`);
    expect(existsSync(join(seatDropDir(w.root, 'app', 'lead'), pulledMessageId('peer', id)))).toBe(result.ok);
  }
  w.phase('milestone');
  const message = signMainMessage(w.home, { v: 1, kind: 'main-message', id: randomUUID(), entity: 'floor',
    seat: 'chief', project: 'source', machine: 'peer', at: NOW.toISOString(), body: 'Work-Kind: test\n\nTest.' });
  expect(writePulledMessage({ home: w.home, node: 'peer', main: { root: w.root, session: 'app', seat: 'lead' }, message }).ok).toBe(true);

});

test('the actual SSH remote-main send and reply preserve the work header and kind refusal', async () => {
  const w = world(); const store = seatOwner(w.home);
  const sources = { home: w.home, now: () => NOW, ownerSeatStore: store, sendHost: w.host };
  const allow = ['allow', '--entity', 'floor', '--seat', 'synthetic-chief@synthetic-origin', '--from-machine', 'peer'];
  const requested = testIo(w.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...allow, '--request'], requested, { ...sources, ownerSeatStore: { ...store, available: () => false } }), requested.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(requested.out)![1]!;
  expect(approveOwnerAction(w.home, id, 'oui', store, NOW).ok).toBe(true);
  const approved = testIo(w.home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...allow, '--approval', id], approved, sources), approved.err).toBe(0);
  const ssh = (body: string) => {
    const io = testIo(w.root, { kind: 'unplaced', reason: 'synthetic SSH', pinned: true } as Caller);
    io.stdin = () => body;
    io.callerSources = (): CallerSources => ({ ancestors: () => [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }], agents: () => null, paneRootPid: () => null, env: {}, stdinIsTTY: false });
    return io;
  };
  const who = ['--entity', 'floor', '--as', 'synthetic-chief@synthetic-origin', '--from-machine', 'peer', '--stdin'];
  const queued = queueMainMessage(w.home, { entity: 'floor', seat: 'helper', project: 'app', body: 'original', at: NOW.toISOString() });
  if (!queued.ok) throw new Error(queued.why);
  for (const verb of ['send', 'reply']) for (const kind of ['build', 'merge', 'review', 'test']) {
    const io = ssh(`Work-Kind: ${kind}\n\nWork.`);
    const code = await runRemoteMain([verb, verb === 'send' ? 'helper@app' : queued.id, ...who, ...(verb === 'send' ? ['--dry-run'] : [])], io, sources);
    expect(code, io.err).toBe(kind === 'build' || kind === 'merge' ? 0 : 1);
    if (kind === 'review' || kind === 'test') expect(io.err).toContain(`work kind=${kind}`);
  }
});
