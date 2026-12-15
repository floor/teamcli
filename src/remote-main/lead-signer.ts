import { randomUUID, type KeyObject } from 'node:crypto';
import { leadKeyFingerprint, makeLeadEnvelope, type LeadAddress, type LeadEnvelope, type LeadPlacement, type LeadReceiver } from './lead.ts';
import { readLeadOrigin } from './lead-origin.ts';
import { queueLeadMessage } from './outbox.ts';
import { splitSeatAddress } from './record.ts';

export type LeadSignerRequest =
  | { kind: 'send'; to: string; body: string; subject?: string }
  | { kind: 'reply'; id: string; body: string };
export type LeadSignerResult = { ok: true; id: string; to: LeadAddress } | { ok: false; why: string };
export type LeadSignerClient = (request: LeadSignerRequest) => Promise<LeadSignerResult>;
export type LeadSealResult = { ok: true; packet: LeadEnvelope; route: LeadReceiver } | { ok: false; why: string };
export type LeadSignerSetup = {
  home: string;
  key: KeyObject;
  incoming: LeadReceiver;
  outgoing: LeadReceiver;
  now: () => Date;
};

/** Source authority for one approved peer. Its caller is an isolated host service, which
 * supplies the placement resolved from its socket's kernel peer. Its API never accepts an
 * asserted sender, signing key, SSH address or reply thread from the seat. */
export function createLeadSeal(input: LeadSignerSetup) {
  const { home, key, incoming, outgoing, now } = input;
  if (key.type !== 'private' || leadKeyFingerprint(key) !== outgoing.pin
    || outgoing.entity !== incoming.entity || outgoing.fromMachine !== incoming.localMachine
    || incoming.fromMachine !== outgoing.localMachine) throw new Error('inconsistent signed lead route');
  return (placed: LeadPlacement | null, request: LeadSignerRequest): LeadSealResult => {
    if (placed === null || placed.entity !== outgoing.entity || placed.machine !== outgoing.fromMachine) {
      return { ok: false, why: 'only a placed lead of the signed entity can send across machines' };
    }
    let target: { seat: string; team: string };
    let subject: string | undefined;
    let thread: string | undefined;
    let reply: string | undefined;
    if (request.kind === 'send') {
      const parsed = splitSeatAddress(request.to);
      if (parsed === null) return { ok: false, why: 'a remote lead address is required' };
      if (parsed.node !== undefined && parsed.node !== outgoing.localMachine) {
        return { ok: false, why: `the signed lead route names machine ${outgoing.localMachine}, not ${parsed.node}` };
      }
      target = { seat: parsed.seat, team: parsed.team };
      subject = request.subject;
    } else {
      const origin = readLeadOrigin(home, request.id, incoming)?.payload;
      if (origin === undefined || origin.to.team !== placed.team || origin.to.seat !== placed.seat) {
        return { ok: false, why: 'no signed lead message for this seat holds that return address' };
      }
      target = { seat: origin.seat, team: origin.project };
      thread = origin.thread;
      reply = origin.id;
      subject = origin.subject === undefined ? undefined : `re: ${origin.subject}`;
    }
    const to = { ...target, machine: outgoing.localMachine };
    const packet = makeLeadEnvelope(key, placed, {
      id: randomUUID(), at: now().toISOString(), body: request.body, to,
      ...(subject === undefined ? {} : { subject }),
      ...(thread === undefined ? {} : { thread }),
      ...(reply === undefined ? {} : { in_reply_to: reply }),
    });
    if (packet === null) return { ok: false, why: 'the addressed lead message is invalid or too large' };
    return { ok: true, packet, route: outgoing };
  };
}

export function createLeadSigner(input: LeadSignerSetup) {
  const seal = createLeadSeal(input);
  return (placed: LeadPlacement | null, request: LeadSignerRequest): LeadSignerResult => {
    const signed = seal(placed, request);
    if (!signed.ok) return signed;
    const wrote = queueLeadMessage(input.home, signed.packet, signed.route);
    return wrote.ok ? { ...wrote, to: signed.packet.payload.to } : wrote;
  };
}
