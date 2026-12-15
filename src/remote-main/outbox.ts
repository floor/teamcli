// The main orchestrator outbox: messages a seat on this machine writes to the entity's
// main orchestrator when that orchestrator runs on another machine — a reply to a message it sent
// here, or a team lead's own send to it. Beside the alarm outbox and kept the same way: one record
// per id, signed with this machine's message key (the key the pulling machine already pins for the
// alarms), never deleted, marked when taken. The machine that hosts the orchestrator pulls it with
// the alarm pull (`team alarms pull`, over `team remote-main export`) and acknowledges what it
// wrote into the orchestrator's mailbox, so each message is delivered there once.
import { randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { machineConfigDir } from '../daemon/paths.ts';
import { createExclusive } from '../queue/durable.ts';
import { messageKeyOf, signDomain, verifyDomain, type Json } from '../store/keys.ts';
import { verifyLeadEnvelope, type LeadEnvelope, type LeadReceiver } from './lead.ts';

/** The signing domain: never a message record, an alarm, a receipt or an approval. */
export const MAIN_OUTBOX_DOMAIN = 'team-main-outbox-v1\n';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const MAX_BODY = 64 * 1024;

export type MainMessagePayload = {
  v: 1;
  kind: 'main-message';
  id: string;
  /** The entity whose main orchestrator the message is for. */
  entity: string;
  /** Who wrote it here: the seat and its team's name. */
  seat: string;
  project: string;
  body: string;
  subject?: string;
  /** The record of the orchestrator's this answers, on a reply. */
  in_reply_to?: string;
  /** Optional destination `<seat>` and `<team>` on the source machine when replying to a
   *  project grand orchestrator instead of the entity's main orchestrator. */
  to_seat?: string;
  to_team?: string;
  at: string;
  machine: string;
};

export type SignedMainMessage = { payload: MainMessagePayload; signature: string };

export function mainOutboxDir(home: string): string {
  return join(machineConfigDir(home), 'main-outbox');
}

/** Addressed lead traffic shares the durable outbox. Only a host-signed envelope can enter
 * this path, and the legacy scanner never exports it to an older main-orchestrator pull. */
export function queueLeadMessage(home: string, input: unknown, route: LeadReceiver): { ok: true; id: string } | { ok: false; why: string } {
  const verified = verifyLeadEnvelope(input, route);
  if (!verified.ok) return verified;
  const { message } = verified;
  const id = message.payload.id;
  const made = createExclusive(join(mainOutboxDir(home), `${id}.json`), `${JSON.stringify(message)}\n`);
  if (made === 'created') return { ok: true, id };
  if (made === 'exists' && readLeadMessage(home, id, route)?.signature === message.signature) return { ok: true, id };
  return { ok: false, why: 'the lead envelope could not be stored under its id' };
}

function readLeadMessage(home: string, id: string, route: LeadReceiver): LeadEnvelope | null {
  if (!ID.test(id)) return null;
  try {
    const disk = JSON.parse(readFileSync(join(mainOutboxDir(home), `${id}.json`), 'utf8')) as unknown;
    const verified = verifyLeadEnvelope(disk, route);
    return verified.ok && verified.message.payload.id === id ? verified.message : null;
  } catch {
    return null;
  }
}

export function waitingLeadMessages(home: string, route: LeadReceiver): LeadEnvelope[] {
  const dir = mainOutboxDir(home);
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const messages = names.flatMap((name) => {
    if (!name.endsWith('.json')) return [];
    const id = name.slice(0, -'.json'.length);
    if (existsSync(join(dir, `${id}.acked`))) return [];
    const message = readLeadMessage(home, id, route);
    return message === null ? [] : [message];
  });
  return messages.sort((a, b) => a.payload.at.localeCompare(b.payload.at) || a.payload.id.localeCompare(b.payload.id));
}

export function ackLeadMessages(home: string, route: LeadReceiver, ids: readonly string[], now: Date): number {
  const dir = mainOutboxDir(home);
  let marked = 0;
  for (const id of ids) {
    if (readLeadMessage(home, id, route) === null) continue;
    if (createExclusive(join(dir, `${id}.acked`), `${now.toISOString()}\n`) === 'created') marked += 1;
  }
  return marked;
}

export function signMainMessage(home: string, payload: MainMessagePayload): SignedMainMessage {
  return { payload, signature: signDomain(MAIN_OUTBOX_DOMAIN, payload as unknown as Json, messageKeyOf(home)) };
}

export function verifyMainMessage(message: SignedMainMessage, publicKey: KeyObject): boolean {
  return verifyDomain(MAIN_OUTBOX_DOMAIN, message.payload as unknown as Json, message.signature, publicKey);
}

export function isSignedMainMessage(value: unknown): value is SignedMainMessage {
  if (value === null || typeof value !== 'object') return false;
  const { payload, signature } = value as { payload?: Record<string, unknown>; signature?: unknown };
  if (typeof signature !== 'string' || payload === undefined || payload === null || typeof payload !== 'object') return false;
  return payload.v === 1 && payload.kind === 'main-message' && typeof payload.id === 'string' && ID.test(payload.id)
    && ['entity', 'seat', 'project', 'body', 'at', 'machine'].every((field) => typeof payload[field] === 'string')
    && (payload.subject === undefined || typeof payload.subject === 'string')
    && (payload.in_reply_to === undefined || typeof payload.in_reply_to === 'string')
    && (payload.to_seat === undefined || typeof payload.to_seat === 'string')
    && (payload.to_team === undefined || typeof payload.to_team === 'string')
    && ((payload.to_seat === undefined) === (payload.to_team === undefined));
}

/** Keeps one message for the entity's main orchestrator, signed. The id is minted here. */
export function queueMainMessage(home: string, input: { entity: string; seat: string; project: string; body: string; subject?: string; inReplyTo?: string; toSeat?: string; toTeam?: string; at: string; id?: string; machine?: string }): { ok: true; id: string } | { ok: false; why: string } {
  if (input.body.length > MAX_BODY) return { ok: false, why: `the message is longer than ${String(MAX_BODY)} characters` };
  const id = input.id ?? randomUUID();
  if (!ID.test(id)) return { ok: false, why: `"${id}" is not a message id` };
  const payload: MainMessagePayload = {
    v: 1, kind: 'main-message', id, entity: input.entity, seat: input.seat, project: input.project, body: input.body,
    ...(input.subject === undefined ? {} : { subject: input.subject }),
    ...(input.inReplyTo === undefined ? {} : { in_reply_to: input.inReplyTo }),
    ...(input.toSeat === undefined || input.toTeam === undefined ? {} : { to_seat: input.toSeat, to_team: input.toTeam }),
    at: input.at, machine: input.machine ?? hostname(),
  };
  let signed: SignedMainMessage;
  try {
    signed = signMainMessage(home, payload);
  } catch {
    return { ok: false, why: "this machine's message key cannot sign" };
  }
  const made = createExclusive(join(mainOutboxDir(home), `${id}.json`), `${JSON.stringify(signed)}\n`);
  if (made === 'created') return { ok: true, id };
  return { ok: false, why: made === 'exists' ? `message ${id} is already queued` : 'the message could not be written' };
}

/** The messages for `entity` not yet acknowledged, oldest first. An unreadable record is left out. */
export function waitingMainMessages(home: string, entity: string, ids?: readonly string[]): SignedMainMessage[] {
  const dir = mainOutboxDir(home);
  let names: string[];
  try {
    names = ids === undefined ? readdirSync(dir) : ids.filter(id => ID.test(id)).map(id => `${id}.json`);
  } catch {
    return [];
  }
  const out: SignedMainMessage[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const id = name.slice(0, -'.json'.length);
    if (existsSync(join(dir, `${id}.acked`))) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown;
      if (isSignedMainMessage(parsed) && parsed.payload.id === id && parsed.payload.entity === entity) out.push(parsed);
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => (a.payload.at < b.payload.at ? -1 : a.payload.at > b.payload.at ? 1 : 0));
}

/** Marks these ids of `entity` taken. Returns how many were waiting and are now marked. */
export function ackMainMessages(home: string, entity: string, ids: readonly string[], now: Date): number {
  const dir = mainOutboxDir(home);
  let marked = 0;
  for (const id of ids) {
    if (!ID.test(id)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8'));
    } catch {
      continue;
    }
    if (!isSignedMainMessage(parsed) || parsed.payload.entity !== entity) continue;
    if (createExclusive(join(dir, `${id}.acked`), `${now.toISOString()}\n`) === 'created') marked += 1;
  }
  return marked;
}
