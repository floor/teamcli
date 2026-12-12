// Slice 1 acceptance tests (1 & 4): TalkyAI carrier bridge, injective ADDR-1 mapping,
// receipt lifecycle (sent -> delivered -> read), capability gating, and fail-closed hub-down.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    expect(toTalkyPart('reviewer-cursor')).toBe('reviewer-cursor');
    expect(toTalkyPart('teamcli')).toBe('teamcli');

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
});
