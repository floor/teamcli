// Slice 1 acceptance tests (1 & 4): TalkyAI carrier bridge, injective ADDR-1 mapping,
// receipt lifecycle (sent -> delivered -> read), capability gating, and fail-closed hub-down.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { runAck } from '../src/commands/ack.ts';
import { runDrops } from '../src/commands/drops.ts';
import { runReply } from '../src/commands/reply.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import type { Io } from '../src/io.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { registerSeatWithTalky } from '../src/send/talky-carrier.ts';
import {
  createTalkyCarrier,
  mintSeatToken,
  talkySeatAddress,
  toTalkyPart,
  tryTalkyCarrierSend,
} from '../src/send/talky-carrier.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];
const NOW = new Date('2026-12-10T12:00:00Z');
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSock(): { base: string; sock: string } {
  const base = mkdtempSync(join(tmpdir(), 'slice1-carrier-'));
  dirs.push(base);
  return { base, sock: join(base, 'hub.sock') };
}

describe('slice 1 TalkyAI carrier bridge', () => {
  test('toTalkyPart is strictly injective into ADDR-1 with reserved z- prefix', () => {
    const ADDR_PART = /^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/;
    // Ordinary ADDR-1 names not starting with z- pass through unchanged
    expect(toTalkyPart('orchestrator')).toBe('orchestrator');
    expect(toTalkyPart('reviewer-a')).toBe('reviewer-a');
    expect(toTalkyPart('acme-app')).toBe('acme-app');

    // Non-ADDR-1 names and z- names all map into z- with 16-hex suffix and never collide
    const inputs = ['foo_bar', 'foo.bar', 'foo-bar', 'Foo-Bar', 'z-foo-bar', '123seat', 'a--b', 'very-long-seat-name-exceeding-32-characters-easily'];
    const mapped = inputs.map(toTalkyPart);
    expect(new Set(mapped).size).toBe(inputs.length);
    for (const part of mapped) {
      expect(ADDR_PART.test(part)).toBe(true);
      expect(part.includes('--')).toBe(false);
    }
    expect(toTalkyPart('foo-bar').startsWith('z-')).toBe(false);
    expect(toTalkyPart('foo_bar').startsWith('z-')).toBe(true);
    expect(toTalkyPart('z-foo-bar').startsWith('z-')).toBe(true);
  });

  test('acceptance 1: two synthetic seats exchange send and reply with sent -> delivered -> read receipts', async () => {
    const { base, sock } = makeSock();
    const hub = startFakeTalkyHub(sock);
    hubs.push(hub);

    const carrier = createTalkyCarrier(sock);
    const caps = await carrier.checkCapabilities();
    expect(caps.ok).toBe(true);

    const leadAddr = talkySeatAddress('lead', 'acme');
    const workerAddr = talkySeatAddress('worker', 'acme');
    const leadTok = mintSeatToken(base, 'acme', 'lead');
    const workerTok = mintSeatToken(base, 'acme', 'worker');

    const j1 = await carrier.join({ seat: leadAddr, cli: 'claude-code', cwd: base, tokenHash: leadTok.tokenHash });
    const j2 = await carrier.join({ seat: workerAddr, cli: 'grok', cwd: base, tokenHash: workerTok.tokenHash });
    expect(j1.ok).toBe(true);
    expect(j2.ok).toBe(true);
    if (!j1.ok || !j2.ok) return;

    const sent = await carrier.send({
      from: leadAddr,
      epoch: j1.epoch,
      messageId: 'msg-1',
      to: workerAddr,
      text: 'Please run the unit tests.',
      bearerToken: leadTok.token,
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    expect(sent.proven).toBe('seat');

    // Unread sees msg-1 before ack
    const unread = await carrier.unread(workerAddr, j2.epoch);
    expect(unread.ok).toBe(true);
    if (unread.ok) expect(unread.messages.map((m) => m.messageId)).toEqual(['msg-1']);

    // Ack marks read
    const acked = await carrier.markReceipt(workerAddr, j2.epoch, ['msg-1'], 'read');
    expect(acked.ok).toBe(true);

    const recs = await carrier.receipts('msg-1');
    expect(recs.ok).toBe(true);
    if (recs.ok) {
      expect(recs.receipts[0]?.deliveredAt).not.toBeNull();
      expect(recs.receipts[0]?.readAt).not.toBeNull();
    }

    // Reply back to lead
    const reply = await carrier.send({
      from: workerAddr,
      epoch: j2.epoch,
      messageId: 'msg-2',
      to: leadAddr,
      text: 'All green.',
      replyTo: 'msg-1',
      bearerToken: workerTok.token,
    });
    expect(reply.ok).toBe(true);
    if (reply.ok) expect(reply.proven).toBe('seat');
  });

  test('acceptance 4: hub-down fails closed with talky hub unreachable; legacy hub keeps live route gated off', async () => {
    const { base, sock } = makeSock();

    // Legacy 0.0.1 hub without tokenAuth/secretGuard keeps live route gated off
    const legacyHub = startFakeTalkyHub(sock, { capabilities: { tokenAuth: false, secretGuard: false } });
    hubs.push(legacyHub);
    const gated = await tryTalkyCarrierSend({
      sockPath: sock,
      carrierRequired: false,
      from: 'lead@acme',
      epoch: 1,
      messageId: 'msg-legacy',
      to: 'worker@acme',
      text: 'hello',
      bearerToken: '0'.repeat(64),
    });
    expect(gated.kind).toBe('gated-off');
    legacyHub.close();
    hubs.pop();

    // Hub down with carrier active fails closed with talky hub unreachable (zero fallback)
    const down = await tryTalkyCarrierSend({
      sockPath: sock,
      carrierRequired: true,
      from: 'lead@acme',
      epoch: 1,
      messageId: 'msg-down',
      to: 'worker@acme',
      text: 'hello',
      bearerToken: '0'.repeat(64),
    });
    expect(down.kind).toBe('refused');
    if (down.kind === 'refused') {
      expect(down.why).toContain('talky hub unreachable');
    }
    expect(base).toBeTruthy();
  });

  test('commit 3: gated send, drops, reply, and ack route via TalkyAI 0.0.2 hub and fail closed when hub is down', async () => {
    const { base, sock } = makeSock();
    const hub = startFakeTalkyHub(sock);
    hubs.push(hub);

    const root = join(base, 'repo');
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(join(root, '.agents', 'team.yaml'), [
      'format: 1',
      'project: acme',
      'session: acme',
      'coordinator: lead',
      'operator: lead',
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - name: lead',
      '    role: coordinator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Claude',
      '    version: "1"',
      '    launch: claude',
      '  - name: worker',
      '    role: builder',
      '    cli: codex',
      '    vendor: synthetic',
      '    model: Codex',
      '    version: "1"',
      '    launch: codex',
      '',
    ].join('\n'));

    // The carrier now follows ordinary admission: prove the synthetic placement and standing.
    const loaded = loadTeamFile(root, { home: base });
    if (!loaded.ok) throw new Error(loaded.errors.map((error) => error.message).join('; '));
    writeApproval(storePath('acme', root, base),
      { approval: envelopeApprovalOf(loaded.team, root, NOW), file: readFileSync(join(root, '.agents', 'team.yaml'), 'utf8') },
      loaded.team.seats, base, NOW);
    upsertTeam(base, teamIdOf(root), { root, project: 'acme', session: 'acme', lifecycle: 'running',
      roster: [
        { agent: 'agt_000000000001', seat: 'lead', role: 'coordinator', leads: true },
        { agent: 'agt_000000000002', seat: 'worker', role: 'builder' },
      ] });
    updateState(join(root, '.agents'), (state) => {
      const session = (state.sessions.acme ??= emptySession());
      for (const seat of ['lead', 'worker']) session.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
    });

    const regLead = await registerSeatWithTalky({ sockPath: sock, root, session: 'acme', team: 'acme', seat: 'lead', cli: 'claude-code', cwd: root });
    const regWorker = await registerSeatWithTalky({ sockPath: sock, root, session: 'acme', team: 'acme', seat: 'worker', cli: 'codex', cwd: root });
    expect(regLead.kind).toBe('registered');
    expect(regWorker.kind).toBe('registered');
    if (regLead.kind !== 'registered' || regWorker.kind !== 'registered') return;

    const makeIo = (seat: string, tokenFile: string): Io & { out: string; err: string } => {
      const rec = {
        cwd: root,
        env: { HOME: base, TALKYAI_HOME: base, TALKYAI_CARRIER: '1', TALKY_TOKEN_FILE: tokenFile },
        stdinIsTTY: false,
        caller: { kind: 'seat' as const, name: seat, pane: `pane-${seat}`, session: 'acme' },
        out: '',
        err: '',
        stdout(s: string) { rec.out += s; },
        stderr(s: string) { rec.err += s; },
      };
      return rec;
    };

    // 1. team send worker "hello from lead"
    // SendHost.now is mandatory before the carrier route: ordinary admission runs first.
    const clock = { home: base, now: () => NOW };
    const sendHost: SendHost = {
      ...clock,
      agents: () => ['lead', 'worker'].map((name) => ({ name, pane: `pane-${name}` })),
      processInfo: () => null,
      socketsDir: join(base, 'sockets'),
      deliver: async () => { throw new Error('the carrier scene must not use a socket leg'); },
      native: {
        typeText: () => { throw new Error('the carrier scene must not type'); },
        pressEnter: () => { throw new Error('the carrier scene must not press a key'); },
        status: () => null,
        wait: async () => {},
      },
    };
    const sendIo = makeIo('lead', regLead.tokenPath);
    const sendCode = await runSend(['worker', 'hello', 'from', 'lead'], sendIo, sendHost);
    expect(sendCode, `${sendIo.out}\n${sendIo.err}`).toBe(0);
    expect(sendIo.out).toContain('delivered (talky');
    expect(sendIo.out).toContain('proven=seat');
    const sentMsg = hub.messages()[0]!;
    expect(sentMsg.text).toBe('hello from lead');
    expect(readFileSync(join(root, '.agents', 'team.log'), 'utf8')).toContain(sentMsg.messageId);

    // 2. team drops (worker sees unread message)
    const dropsIo = makeIo('worker', regWorker.tokenPath);
    const dropsCode = await runDrops([], dropsIo, { home: base });
    expect(dropsCode, `${dropsIo.out}\n${dropsIo.err}`).toBe(0);
    expect(dropsIo.out).toContain(sentMsg.messageId);
    expect(dropsIo.out).toContain('hello from lead');

    // 3. team reply <id> "ack from worker"
    const replyIo = makeIo('worker', regWorker.tokenPath);
    const replyCode = await runReply([sentMsg.messageId, 'ack', 'from', 'worker'], replyIo, { ...clock, send: sendHost });
    expect(replyCode, `${replyIo.out}\n${replyIo.err}`).toBe(0);
    expect(replyIo.out).toContain('replied (talky');
    const replyMsg = hub.messages()[1]!;
    expect(replyMsg.replyTo).toBe(sentMsg.messageId);

    // 4. team ack <replyId> (lead marks reply read)
    const ackIo = makeIo('lead', regLead.tokenPath);
    const ackCode = await runAck([replyMsg.messageId], ackIo, clock);
    expect(ackCode, `${ackIo.out}\n${ackIo.err}`).toBe(0);
    expect(ackIo.out).toContain(`${replyMsg.messageId}: read`);

    // 5. Hub down with TALKYAI_CARRIER=1 fails closed (exit 1, zero fallback)
    hub.close();
    hubs.pop();
    const downIo = makeIo('lead', regLead.tokenPath);
    const downCode = await runSend(['worker', 'after', 'hub', 'down'], downIo, sendHost);
    expect(downCode).toBe(1);
    expect(downIo.err).toContain('talky hub unreachable');
  });
});
