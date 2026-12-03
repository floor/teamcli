import { generateKeyPairSync } from 'node:crypto';
import { expect, test } from 'bun:test';
import { makeLeadEnvelope, verifyLeadEnvelope, leadKeyFingerprint } from '../src/remote-main/lead.ts';

test('a lead envelope comes from the authenticated placement and is bound to the peer and thread', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const placement = { entity: 'floor', machine: 'mac', team: 'review', seat: 'lead' };
  const to = { machine: 'server', team: 'build', seat: 'lead' };
  const pin = leadKeyFingerprint(publicKey);
  const message = {
    id: '00c346fc-1825-48a5-b687-d313346eec5d', body: 'review the result',
    at: '2026-12-03T10:00:00.000Z', to,
  };
  expect(makeLeadEnvelope(privateKey, null, message)).toBeNull();
  const signed = makeLeadEnvelope(privateKey, placement, message)!;
  expect(signed.payload).toMatchObject({
    ...message, entity: 'floor', machine: 'mac', project: 'review', seat: 'lead', thread: message.id,
  });
  const receiver = { pin, entity: 'floor', fromMachine: 'mac', localMachine: 'server' };
  expect(verifyLeadEnvelope(signed, receiver)).toEqual({ ok: true, message: signed });
  expect(verifyLeadEnvelope(signed, { ...receiver, pin: 'a'.repeat(64) }).ok).toBe(false);
  expect(verifyLeadEnvelope(signed, { ...receiver, localMachine: 'elsewhere' }).ok).toBe(false);
  expect(verifyLeadEnvelope(signed, { ...receiver, entity: 'other' }).ok).toBe(false);
  expect(verifyLeadEnvelope({ ...signed, payload: { ...signed.payload, to: { ...to, seat: 'helper' } } }, receiver).ok).toBe(false);
  expect(verifyLeadEnvelope({ ...signed, payload: { ...signed.payload, thread: 'some-other-thread' } }, receiver).ok).toBe(false);
});
