// Browser owner-page fallback: a mac-keystore-only owner can approve ordinary cards via
// POST /api/touch-id/answer with existing page authentication and shown-hash binding.
import { afterAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createOwnerActionRequest, heldOwnerActionAnswer, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { registerOwnerSeat, type OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { OWNER_PAGE_HTML, serveOwnerPage } from '../src/security/owner-page.ts';
import { keyOf } from '../src/store/keys.ts';
import { fixtureBase } from './helpers.ts';

const base = realpathSync(fixtureBase('.owner-page-touch-id-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const rawPoint = (key: KeyObject) => {
  const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
  return `04${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}`;
};

function fakeStore(): { store: OwnerSeatKeyStore; signCalls: number } {
  const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
  const state = { signCalls: 0 };
  const store: OwnerSeatKeyStore = {
    name: 'fake-credential-store',
    available: () => true,
    create: (label) => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      keys.set(label, pair);
      return { ok: true, publicKey: rawPoint(pair.publicKey) };
    },
    publicKey: (label) => (keys.has(label) ? { ok: true, publicKey: rawPoint(keys.get(label)!.publicKey) } : { ok: false, why: 'no key' }),
    sign: (label, message) => {
      state.signCalls += 1;
      const pair = keys.get(label);
      if (pair === undefined) return { ok: false, why: 'no key' };
      return { ok: true, signature: cryptoSign('sha256', message, { key: pair.privateKey, dsaEncoding: 'der' }).toString('hex') };
    },
    pinSet: () => ({ ok: true }),
    pinGet: () => ({ ok: false, why: 'no pin' }),
  };
  return {
    store,
    get signCalls() { return state.signCalls; },
  };
}

describe('owner page mac-keystore Touch ID fallback', () => {
  test('POST /api/touch-id/answer approves an ordinary oa_ card with shown-hash binding and requires page token', async () => {
    const home = join(base, 'home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    keyOf(home);
    const fake = fakeStore();
    const now = new Date();
    expect(registerOwnerSeat(home, { team: 'alpha', signer: 'mac' }, fake.store, now).ok).toBe(true);
    expect(writePolicySet(home, { level: 'entity', target: 'alpha', name: 'owner-signers', value: ['mac'] }, { now }).ok).toBe(true);

    const made = createOwnerActionRequest(home, {
      actions: ['team-general-grant'],
      root: home,
      team: 'alpha',
      head: null,
      args: { 'team-general-grant': ['general-grant', '--to', 'ops'] },
      requestedBy: 'test',
    }, now);
    if (!made.ok) throw new Error(made.why);
    const id = made.record.request_id;
    const shown = made.record.params_sha256;

    const page = await serveOwnerPage({ home, store: fake.store, port: 0, now: () => now });
    try {
      const origin = `http://localhost:${page.port}`;
      const headers = { 'content-type': 'application/json' };

      // Unauthenticated request is refused
      const unauth = await fetch(`${origin}/api/touch-id/answer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, word: 'oui', shown }),
      });
      expect(unauth.status).toBe(403);

      // Mismatched shown hash is refused with 409 and signs nothing
      const stale = await fetch(`${origin}/api/touch-id/answer?t=${page.token}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, word: 'oui', shown: '0'.repeat(64) }),
      });
      expect(stale.status).toBe(409);
      expect(fake.signCalls).toBe(0);

      // Matching shown hash signs once and records a verified answer
      const ok = await fetch(`${origin}/api/touch-id/answer?t=${page.token}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, word: 'oui', shown }),
      });
      expect(ok.status).toBe(200);
      expect(fake.signCalls).toBe(1);
      const record = readOwnerActionRecord(home, id);
      if (typeof record === 'string') throw new Error(record);
      expect(heldOwnerActionAnswer(home, record, fake.store, now)).not.toBeNull();

      // Page HTML routes ordinary cards through /api/touch-id/answer when mac-keystore is present
      expect(OWNER_PAGE_HTML).toContain('/api/touch-id/answer');
      expect(OWNER_PAGE_HTML).toContain('if (!hasPasskey && !hasTouchId) continue;');
    } finally {
      page.server.close();
    }
  });
});
