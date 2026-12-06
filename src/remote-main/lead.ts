import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { isEntityName } from '../file/sections/entity.ts';
import { signDomain, verifyDomain, type Json } from '../store/keys.ts';

const DOMAIN = 'team-lead-outbox-v1\n';
const ADDRESS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const MACHINE = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_SUBJECT_BYTES = 1024;
export const LEAD_EXCHANGE_BATCH = 8;

export type LeadAddress = { machine: string; team: string; seat: string };
export type LeadPlacement = LeadAddress & { entity: string };
export type LeadDraft = { id: string; at: string; to: LeadAddress; body: string; subject?: string; thread?: string; in_reply_to?: string };
export type LeadPayload = LeadDraft & { v: 1; kind: 'lead-message'; entity: string; machine: string; project: string; seat: string; thread: string };
export type LeadEnvelope = { payload: LeadPayload; signature: string; public_key: string };
export type LeadReceiver = { pin: string; entity: string; fromMachine: string; localMachine: string };

function publicDer(key: KeyObject): Buffer {
  const pub = key.type === 'public' ? key : createPublicKey(key);
  if (pub.asymmetricKeyType !== 'ed25519') throw new Error('an Ed25519 host key is required');
  return pub.export({ type: 'spki', format: 'der' });
}

export function leadKeyFingerprint(key: KeyObject): string {
  return createHash('sha256').update(publicDer(key)).digest('hex');
}

function name(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function address(value: unknown): value is LeadAddress {
  if (typeof value !== 'object' || value === null) return false;
  const to = value as Partial<LeadAddress>;
  return name(to.machine, MACHINE) && name(to.team, ADDRESS_NAME) && name(to.seat, ADDRESS_NAME);
}

function isLeadPayload(value: unknown): value is LeadPayload {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Partial<LeadPayload>;
  return p.v === 1 && p.kind === 'lead-message' && typeof p.entity === 'string' && isEntityName(p.entity)
    && name(p.machine, MACHINE) && name(p.project, ADDRESS_NAME) && name(p.seat, ADDRESS_NAME)
    && address(p.to) && p.machine !== p.to.machine && name(p.id, ID) && name(p.thread, ID)
    && (p.in_reply_to === undefined ? p.thread === p.id : name(p.in_reply_to, ID) && p.in_reply_to !== p.id)
    && typeof p.at === 'string' && p.at.length === 24 && Number.isFinite(Date.parse(p.at))
    && typeof p.body === 'string' && p.body.trim() !== '' && Buffer.byteLength(p.body) <= MAX_BODY_BYTES
    && (p.subject === undefined || (typeof p.subject === 'string' && Buffer.byteLength(p.subject) <= MAX_SUBJECT_BYTES));
}

/** The signing side supplies placement from its own live caller proof. The draft carries no
 * sender identity, and this function accepts no default or ordinary mailbox key. */
export function makeLeadEnvelope(key: KeyObject, placement: LeadPlacement | null, draft: LeadDraft): LeadEnvelope | null {
  if (placement === null || key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') return null;
  const payload: LeadPayload = {
    v: 1, kind: 'lead-message', entity: placement.entity, machine: placement.machine,
    project: placement.team, seat: placement.seat, id: draft.id, at: draft.at,
    to: { machine: draft.to.machine, team: draft.to.team, seat: draft.to.seat }, body: draft.body,
    thread: draft.thread ?? draft.id,
    ...(draft.in_reply_to === undefined ? {} : { in_reply_to: draft.in_reply_to }),
    ...(draft.subject === undefined ? {} : { subject: draft.subject }),
  };
  if (!isLeadPayload(payload)) return null;
  return { payload, signature: signDomain(DOMAIN, payload as unknown as Json, key), public_key: publicDer(key).toString('base64url') };
}

export function verifyLeadEnvelope(input: unknown, route: LeadReceiver): { ok: true; message: LeadEnvelope } | { ok: false; why: string } {
  if (typeof input !== 'object' || input === null) return { ok: false, why: 'the lead envelope is invalid' };
  const { payload, signature, public_key } = input as Partial<LeadEnvelope>;
  if (!isLeadPayload(payload) || !name(signature, /^[0-9a-f]{128}$/)
    || !name(public_key, /^[A-Za-z0-9_-]{59}$/)) {
    return { ok: false, why: 'the lead envelope is invalid' };
  }
  if (payload.entity !== route.entity || payload.machine !== route.fromMachine || payload.to.machine !== route.localMachine) {
    return { ok: false, why: 'the lead envelope is for another signed route' };
  }
  try {
    const key = createPublicKey({ key: Buffer.from(public_key, 'base64url'), format: 'der', type: 'spki' });
    if (leadKeyFingerprint(key) !== route.pin || !verifyDomain(DOMAIN, payload as unknown as Json, signature, key)) {
      return { ok: false, why: 'the lead envelope does not verify against the pinned host key' };
    }
    return { ok: true, message: { payload, signature, public_key } };
  } catch {
    return { ok: false, why: 'the lead envelope does not verify against the pinned host key' };
  }
}
