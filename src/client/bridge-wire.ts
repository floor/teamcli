// The signed-inbox record a client bridge hands to its sink: the same framing, field order, domain
// and Ed25519 signature the remote front's inbox parses, so a client's reply can enter that inbox
// without a seat signing it. The front's parser lives in another repository; the byte layout is
// pinned here by a known-answer test.
//
// The nonce is derived, not drawn: the same reply always yields the same nonce, and the front's
// inbox keeps one row per nonce. A record posted again after a crash is therefore a no-op there.

import { createHash, createPrivateKey, sign } from 'node:crypto';

export const INBOX_HEADER = 'TeamCLI signed inbox v1';
export const INBOX_DOMAIN = 'TeamCLI:inbox:v1\0';
export const INBOX_MAX_BODY_BYTES = 4_096;
export const INBOX_MAX_RECORD_BYTES = 16_384;

const SIGNED_FIELDS = ['wire_version', 'key_id', 'seat_alias', 'kind', 'created_at', 'body', 'nonce'] as const;
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type UnsignedInboxRecord = {
  wire_version: 1;
  key_id: string;
  seat_alias: string;
  kind: 'info';
  created_at: string;
  body: string;
  nonce: string;
};

export type InboxRecord = UnsignedInboxRecord & { signature: string };

/** Whether `alias` is a name the inbox wire carries in `seat_alias`. */
export function inboxAliasOk(alias: string): boolean {
  return ALIAS.test(alias);
}

/** The canonical bytes the signature covers: the domain, then length-prefixed name/value pairs. */
export function inboxSigningBytes(record: UnsignedInboxRecord): Buffer {
  const parts: Buffer[] = [Buffer.from(INBOX_DOMAIN)];
  for (const name of SIGNED_FIELDS) {
    const field = Buffer.from(name);
    const value = Buffer.from(JSON.stringify(record[name]));
    const fieldLength = Buffer.alloc(4);
    const valueLength = Buffer.alloc(4);
    fieldLength.writeUInt32BE(field.length);
    valueLength.writeUInt32BE(value.length);
    parts.push(fieldLength, field, valueLength, value);
  }
  return Buffer.concat(parts);
}

/** The stable nonce of one item: 16 bytes of a digest over the client, the item's kind and its id. */
export function bridgeNonce(clientId: string, kind: 'reply' | 'ping', id: string): string {
  return createHash('sha256')
    .update(`team-client-bridge-v1\0${clientId}\0${kind}\0${id}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

/** `value` as the wire's millisecond UTC form, or `fallback` when it is not a time. */
export function canonicalInboxTime(value: string, fallback: Date): string {
  const parsed = Date.parse(value);
  return new Date(Number.isFinite(parsed) ? parsed : fallback.getTime()).toISOString();
}

/** The reply as the sink reads it, inside the wire's body limit: who wrote it and the start of what
 *  it says first (the line a chat shows), then the reply's id and time, then the whole text. A long
 *  reply is cut on a character boundary and says where the whole text stays. */
export function framedReplyBody(reply: { id: string; sent: string; body: string; firstLine?: string }): string {
  const named = `TeamCLI reply ${reply.id} at ${reply.sent}\n\n`;
  const framing = reply.firstLine === undefined || reply.firstLine === '' ? named : `${reply.firstLine}\n\n${named}`;
  const whole = `${framing}${reply.body}`;
  if (Buffer.byteLength(whole) <= INBOX_MAX_BODY_BYTES) return whole;
  const note = `\n[clipped: the whole reply stays in this client's inbox as ${reply.id}]\n`;
  const room = Math.max(0, INBOX_MAX_BODY_BYTES - Buffer.byteLength(framing) - Buffer.byteLength(note));
  const kept = Buffer.from(reply.body).subarray(0, room).toString('utf8').replace(/�+$/u, '');
  return `${framing}${kept}${note}`;
}

/** Signs one record with the client's own key and returns it with its wire text. */
export function signInboxRecord(
  input: { keyId: string; alias: string; createdAt: string; body: string; nonce: string },
  privatePem: string,
): { record: InboxRecord; text: string } {
  if (!KEY_ID.test(input.keyId)) throw new Error('the client key id is not an inbox key id');
  if (!ALIAS.test(input.alias)) throw new Error('the sink alias is not an inbox alias');
  if (input.body.trim().length === 0 || Buffer.byteLength(input.body) > INBOX_MAX_BODY_BYTES) {
    throw new Error('the inbox body is empty or over its limit');
  }
  const unsigned: UnsignedInboxRecord = {
    wire_version: 1,
    key_id: input.keyId,
    seat_alias: input.alias,
    kind: 'info',
    created_at: input.createdAt,
    body: input.body,
    nonce: input.nonce,
  };
  const signature = sign(null, inboxSigningBytes(unsigned), createPrivateKey(privatePem)).toString('base64url');
  const record: InboxRecord = { ...unsigned, signature };
  const text = `${INBOX_HEADER}\n${JSON.stringify(record)}`;
  if (Buffer.byteLength(text) > INBOX_MAX_RECORD_BYTES) throw new Error('the inbox record is over its limit');
  return { record, text };
}
