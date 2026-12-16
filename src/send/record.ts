import { closeWakeDeliveryAfterRead } from './wake-delivery-close.ts';
import { verifiedWakeRead } from './wake-read.ts';
import { fallbackParse } from '../diagnostics/fallback-stats.ts';
import { fallbackLstatSync as lstatSync } from '../diagnostics/fallback-stats.ts';
import { fallbackSync } from '../diagnostics/fallback-stats.ts';
// The signed message record: the one file a send writes for a message, and the receipts beside
// it that give the message its status.
//
// Draft 3 (§3.1): one signed record per message, written whole into the recipient's folder,
// carrying both registry ids and the admitting rule on it. The id is the record's name; a second
// record of one id is dropped by the receiver. The transport tree stays
// `<root>/.agents/send-drops/<session>/<seat>` and the file at `<id>` is the record — the raw drop
// body it replaced is gone. The signature is the checkout's message key, over `MESSAGE_DOMAIN`
// and the canonical payload, so a record rewritten without the key is refused. Every process on
// this machine runs as the owner-user: the signature is evidence of who wrote a record, not a
// wall against the process that runs it.
//
// Status is derived, never edited (§3.3). Each status is a receipt record beside the message,
// signed with `RECEIPT_DOMAIN` and written only by the receiving side; `statusOf` reads them in
// the one order the status moves — `held`, `delivered`, `read`, `replied` — and a late receipt
// changes nothing. The attempt outcomes (`not-submitted`, `timeout`, `unreachable`, `refused`)
// are outcomes, never statuses, and are not read here.
//
// A thread's close is a third file, beside the record it answers: `<id>.closed.json`, written by
// `team reply --close` and signed with `RECEIPT_DOMAIN` like a receipt, since it is derived state
// beside a message. It is not a message and carries no body: it names the record, the thread and
// the side that closed it, and `team reply` reads it before a reply is admitted.
import { hostedCommit } from '../host/request-scope.ts';
import { type KeyObject } from 'node:crypto';
import { realpathSync, statSync  } from 'node:fs';
import { dirname, join } from 'node:path';
import { isBriefEpoch, isBriefIncarnation, type BriefBinding } from '../launch/brief-id.ts';
import { heldAt } from '../launch/rules-file.ts';
import { messageKeyOf, messageKeyState, MESSAGE_DOMAIN, RECEIPT_DOMAIN, signDomain, verifyDomain, type Json } from '../store/keys.ts';
import { version } from '../version.ts';
import { isSignedMainMessage, type SignedMainMessage } from '../remote-main/outbox.ts';
import { folderOfDrop, seatFolderOf } from './drop-folder.ts';
import { readNoFollow, type MessageStatus } from './history.ts';
import { dropMessage } from './native.ts';
import { floorState } from '../queue/floor.ts';
import { EXPOSURES } from '../queue/handover.ts';
import { ensureFolder } from '../queue/durable.ts';
import { NO_STAMPED_FOLDER, noteStampedId, recordFolderFor } from '../queue/mail-tree.ts';

/** The `kind` a message record's payload carries. A receipt carries `receipt`, a thread's close
 *  `thread-close`. */
export const RECORD_KIND = 'message';

/** The delivered body's digest, as a brief's record and receipt carry it. */
const BRIEF_SHA256 = /^[0-9a-f]{64}$/;

/** The `kind` a thread's close carries. A close is not a message and never carries a body. */
export const CLOSE_KIND = 'thread-close';

/** The rule line a seat's reply onto a client thread carries: evidence text, not authority. */
export const CLIENT_REPLY_RULE = 'a reply on a client thread, to the client that opened it';

/**
 * The kinds a message can carry (`team send --kind`), each in the sender's own words. A `task` or
 * a `question` expects an answer, so a record of either kind with no verifying `replied` receipt
 * is a wait (`team waits`). The rest name what they are and wait on nothing.
 */
export const MESSAGE_KINDS = ['task', 'question', 'answer', 'result', 'ready', 'blocked'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** The kinds that wait on an answer: `team waits` lists a record of one of these, with no
 *  verifying reply beside it, until the addressee answers. */
export const WAITING_KINDS: readonly MessageKind[] = ['task', 'question'];

export function isMessageKind(value: string): value is MessageKind {
  return (MESSAGE_KINDS as readonly string[]).includes(value);
}

/**
 * One message record's signed payload. The two registry ids are `null` only where the registry
 * holds none — the owner, or a seat the store has no record for yet; the rule that admitted the
 * pair is always named.
 */
export type RecordPayload = {
  kind: typeof RECORD_KIND;
  /** The record's name, minted by the sender and never reused. */
  id: string;
  /** The recipient seat's name, and the registry id it resolved to, when it has one. */
  to: string;
  to_id: string | null;
  /** The receiving checkout and team session the record is bound to. */
  root: string;
  session: string;
  /** When the sender wrote it, ISO. */
  at: string;
  /** The whole message, sender header included — what every transport carries and every history line keeps. */
  body: string;
  /** The sender: a seat's name, or `owner`. */
  from: string;
  from_id: string | null;
  /** The rule that admitted the pair, as the send judged it. */
  rule: string;
  /** The first message's id; a first message is its own thread's id. */
  thread: string;
  /** The sender's own subject (`--subject`), when the send wrote one: a display field only, and
   *  never the summary — that is the body's first content line. */
  subject?: string;
  /** What the message is for (`--kind`), when the send named one: a task or a question expects
   *  an answer, and its record is what `team waits` lists until the addressee replies. Absent on
   *  a record written before the field, which reads as no kind at all. */
  message_kind?: MessageKind;
  /** The work item the message is about (`--work`), in the sender's own words: an issue key, a
   *  branch, a task id. Display only; shown beside a wait. */
  work?: string;
  /** The id of the record this one answers, on a reply only. */
  in_reply_to?: string;
  /** On a cross-machine send from a project grand orchestrator over the entity's ssh route,
   *  the `<seat>@<team>` on the source machine that replies go back to. */
  remote_reply_to?: string;
  /** Original peer signature retained by an admitted alarm pull. The outer record signs the
   * recipient binding and content hash; channel admission also verifies the pinned peer key. */
  remote_import?: { node: string; message: SignedMainMessage; body_sha256: string };
  /** A general seat brief's delivery: the delivered body's sha256 and the lifetime it belongs
   *  to. Ordinary messages carry neither; a brief's record carries both. */
  brief_sha256?: string;
  incarnation?: string;
  /** The external client principal that wrote the record, when one did: its client id and the
   *  grant id that admitted it. A record from a seat or the owner carries none. */
  from_client?: { client_id: string; grant_id: string };
  /** The external client principal a record is written to, on a reply onto a client thread: the
   *  immutable client id and the grant that opened the thread. A record carries `from_client` or
   *  `to_client`, never both. */
  to_client?: { client_id: string; grant_id: string };
  /** The delivery level (rfc-event-comms E7b): 3 on a record signed while its root
   *  was not proven dark. A stamped record is under the at-least-once contract for its whole life:
   *  it is settled only by its recipient's acknowledgement, a reply or a lead's clearance, never by
   *  a writer-side read. Absent: the legacy contract. A build that predates the field refuses the
   *  record as unsupported, so no older carrier ever presents a stamped body. */
  lvl?: 3;
  /** The sender's identity as signed at send time (the Claude adapter §4.2): its name, address
   *  and model, each one line. Only a stamped record carries it — stamped records live in the
   *  `send-stamped` tree, which no build before the stamp lists — so a rollback build never meets
   *  it. A record without it is named from its verified `from` and `from_id`. */
  from_identity?: { name: string; address?: string; model?: string };
};

export type SignedRecord = {
  payload: RecordPayload;
  signature: string;
  /** The payload exactly as parsed, when the record came from a file or a signer. A record a
   *  caller built by hand carries none, and its projection is the payload the signature covers. */
  raw?: RawPayload;
  /** The signed field names this version does not read, when the record came from a file. */
  unknown?: readonly string[];
};

/** The delivery level a stamped record carries (rfc-event-comms E7b). */
export const DELIVERY_LEVEL = 3 as const;

/**
 * The payload as it is signed: stamped `lvl: 3` unless its root is proven dark (E7b decision 3).
 * A root whose floor cannot be read, or that is active or fenced, stamps: an activated team never
 * loses the guarantee to an unreadable floor. A record to an external client is not stamped (a
 * client settles through its own grant), and a payload that already carries the stamp keeps it.
 */
export function stampedPayload(payload: RecordPayload, home: string): RecordPayload {
  // A general seat brief keeps its own epoch-bound lifecycle (served once per launch at the turn
  // start, never acknowledged with `team ack`), so it is never stamped either.
  if (payload.lvl === DELIVERY_LEVEL) {
    noteStampedId(payload.id);
    return payload;
  }
  if (payload.to_client !== undefined || payload.brief_sha256 !== undefined) return payload;
  let dark: boolean;
  try {
    dark = floorState(payload.root, home).kind === 'dark';
  } catch {
    dark = false;
  }
  if (dark) return payload;
  // E7b revision 3: the era rides with the id in this process, so its history lines stay
  // body-free even if the floor rolls back to dark before they are written.
  noteStampedId(payload.id);
  return { ...payload, lvl: DELIVERY_LEVEL };
}

/**
 * The payload stamped at the delivery level because its era is already decided by its origin: a
 * handoff taken from the stamped tree keeps its stamp (E7b revision 3), and a channel probe is
 * always a stamped record. The stamp is still set here, in the one module that signs.
 */
export function withDeliveryStamp(payload: RecordPayload): RecordPayload {
  return { ...payload, lvl: DELIVERY_LEVEL };
}

/** Whether a payload is under the at-least-once contract. */
export function isStampedPayload(payload: { lvl?: unknown }): boolean {
  return payload.lvl === DELIVERY_LEVEL;
}

const stampCache = new Map<string, { stamp: string; value: boolean }>();

/**
 * Whether the record at `dropDir/id` is stamped, read from its file (the envelope's payload field;
 * the signature is checked by every reader that serves the body, and a stripped stamp breaks it).
 * `false` for a readable file without the stamp (a legacy text drop included), or no record at all;
 * `'unknown'` for a record that cannot be read now, which every settlement check treats as stamped.
 */
export function recordStampAt(dropDir: string, id: string): boolean | 'unknown' {
  if (!recordNameOk(id)) return false;
  const path = recordFile(dropDir, id);
  const stamp = fileStatStamp(path);
  if (stamp === null) {
    try {
      lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    }
    return 'unknown';
  }
  const cached = stampCache.get(path);
  if (cached !== undefined && cached.stamp === stamp) return cached.value;
  const text = readNoFollow(path);
  if (text === null) return 'unknown';
  // A readable file that is not a signed envelope (a legacy text drop) is not stamped: only a
  // record this build signs can carry the stamp. Only a file that cannot be read is unknown.
  let value: boolean;
  try {
    const parsed = fallbackParse(text) as { payload?: { lvl?: unknown } } | null;
    value = parsed !== null && typeof parsed === 'object' && parsed.payload?.lvl === DELIVERY_LEVEL;
  } catch {
    value = false;
  }
  if (stampCache.size > 4096) stampCache.clear();
  stampCache.set(path, { stamp, value });
  return value;
}

/** The `read_by` a writer-side read of a stamped record carried before one read wrote one receipt
 *  (E7b): a copy was handed over and nobody had confirmed it. It never settles the message; only
 *  the recipient's ack, a reply or a lead's clearance does. This build writes no copy receipt (the
 *  copy number is the copy's trace) and still reads one an earlier build left. */
export const COPY_READ_BY = 'copy';

/** The `read_by` on the `delivered` receipt a carrier writes (a socket frame, a runtime queue, a
 *  typed wake, a channel push): transport acceptance, never evidence that the seat saw the body.
 *  No reader settles or sweeps a message read on it. */
export const CARRIER_DELIVERED_BY = 'carrier';

/** Whether a `read_by` names a carrier's hand-over: `carrier`, or `carrier:<leg>` with the leg
 *  that took the body (socket, channel, native, typed, headless-resume). */
export function isCarrierDeliveredBy(readBy: string | undefined): boolean {
  return readBy === CARRIER_DELIVERED_BY || (readBy?.startsWith(`${CARRIER_DELIVERED_BY}:`) ?? false);
}

/** The leg a carrier's `read_by` names, or null when it names none. */
export function carrierLegOf(readBy: string | undefined): string | null {
  return readBy !== undefined && readBy.startsWith(`${CARRIER_DELIVERED_BY}:`) ? readBy.slice(CARRIER_DELIVERED_BY.length + 1) : null;
}

/** The acknowledgement note beside the record (`<id>.ack.json`, `read_by: ack`): written only when
 *  the read name is already held — by another reader's read, for `team ack` (retention moves
 *  acknowledged mail at once), or by a copy receipt an earlier build wrote, for a stamped record's
 *  confirmation (E7b). An ack whose read name is free is the read receipt itself. */
export function ackedFile(dropDir: string, id: string): string {
  return join(folderOfDrop(dropDir, id), `${id}.ack.json`);
}

/** The clearance note beside a stamped record whose copy receipt already stood (the Claude adapter
 *  §3): the lead's or the owner's clearance, kept with its actor, while the ack note keeps the
 *  `ack` word every level-3 reader settles by. A `.json` sidecar: no listing reads it as mail. */
export function clearedFile(dropDir: string, id: string): string {
  return join(folderOfDrop(dropDir, id), `${id}.cleared.json`);
}

/** The `read_by` words that confirm: the recipient's own ack, its channel ack tool, a reply (the
 *  reply op and answered-by-send), and a lead's clearance. */
export function isConfirmedReadBy(readBy: string | undefined): boolean {
  // `answered-by-send` (an unrelated outbound send to the same sender) is not record-bound, so it
  // never settles a stamped record; it stays a settlement for legacy mail only.
  return readBy === 'ack' || readBy === 'channel' || readBy === 'reply' || isLeadAckReadBy(readBy);
}

/**
 * The strict settlement of a record already known to be stamped (E7b R4.3), for the paths that
 * have the record in hand: the retry scheduler, retention and the retirement notices. Only a
 * positively confirming receipt counts: a verifying `replied`, a verifying `read` whose `read_by`
 * confirms, or the acknowledgement note. A read with no reader word, any other word, or one that
 * cannot be read, settles nothing. (`isRead`, the hot listing predicate, reads no record body; it
 * trusts a read with no reader word because only an older build writes one, and an older build
 * cannot read a stamped record.)
 */
/** Whether the record has a delivery history (`.exposures/<id>`), by one lstat. Only stamped copies
 *  are numbered there. An lstat that fails other than ENOENT counts as a history (strict rule). */
function hasDeliveryHistory(dropDir: string, id: string): boolean {
  try {
    return lstatSync(join(seatFolderOf(dropDir, id), EXPOSURES, id)).isDirectory();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export function stampedSettled(dropDir: string, id: string, context: StatusContext, key: KeyObject): boolean {
  if (receiptHolds(receiptFile(dropDir, id, 'replied'), id, 'replied', context, key)) return true;
  const read = readVerifiedReceipt(receiptFile(dropDir, id, 'read'), id, 'read', context, key);
  const word = read?.payload.read_by;
  // The recipient's own confirmations; a clearance counts only with its authority proved (the
  // owner, or the lead the caller bound in `context.lead`), exactly as `leadAckReceiptAt` asks.
  if (read !== null && (word === 'ack' || word === 'channel' || word === 'reply')) return true;
  if (read !== null && isLeadAckReadBy(word) && leadAckReceiptAt(dropDir, id, context, key) !== null) return true;
  const note = readVerifiedReceipt(ackedFile(dropDir, id), id, 'read', context, key);
  if (note === null) return false;
  if (note.payload.read_by === 'ack') return true;
  return clearedBy(note.payload.read_by, context) !== null;
}

/** The clearing actor a lead-ack word names, when its authority holds for this context: the owner,
 *  or the lead the caller bound. Null otherwise. */
function clearedBy(readBy: string | undefined, context: StatusContext): string | null {
  const by = leadAckActorOf(readBy);
  if (by === null) return null;
  return by === 'owner' || (context.lead !== undefined && by === context.lead) ? by : null;
}

/**
 * How a stamped record was settled, for the sender's report (the Claude adapter §3): `answered`
 * (a reply), `acked` (the recipient's ack, by `team ack` or the channel's ack tool), or `cleared`
 * by the owner or the lead the context binds. Null while it is not settled. The same rule as
 * `stampedSettled`, read for what it says.
 */
export function stampedSettlement(dropDir: string, id: string, context: StatusContext, key: KeyObject): { kind: 'answered' } | { kind: 'acked' } | { kind: 'cleared'; by: string } | null {
  if (receiptHolds(receiptFile(dropDir, id, 'replied'), id, 'replied', context, key)) return { kind: 'answered' };
  const read = readVerifiedReceipt(receiptFile(dropDir, id, 'read'), id, 'read', context, key);
  const word = read?.payload.read_by;
  if (read !== null && word === 'reply') return { kind: 'answered' };
  if (read !== null && (word === 'ack' || word === 'channel')) return { kind: 'acked' };
  if (read !== null && isLeadAckReadBy(word)) {
    const cleared = leadAckReceiptAt(dropDir, id, context, key);
    if (cleared !== null) return { kind: 'cleared', by: cleared.by };
  }
  const note = readVerifiedReceipt(ackedFile(dropDir, id), id, 'read', context, key);
  if (note === null) return null;
  const cleared = leadAckReceiptAt(dropDir, id, context, key);
  if (cleared !== null) return { kind: 'cleared', by: cleared.by };
  if (note.payload.read_by === 'ack') return { kind: 'acked' };
  const by = clearedBy(note.payload.read_by, context);
  return by === null ? null : { kind: 'cleared', by };
}

const copyCache = new Map<string, { stamp: string; copy: boolean }>();

/** Whether the verifying read receipt at `path` is an unconfirmed copy's (`read_by: copy`).
 *  Cached by the file's stat stamp, so a hot listing reads each receipt once. */
function copyReceipt(path: string, id: string, context: StatusContext, key: KeyObject, brief?: BriefBinding): boolean {
  const stamp = fileStatStamp(path);
  const cached = stamp === null ? undefined : copyCache.get(path);
  if (cached !== undefined && cached.stamp === stamp) return cached.copy;
  const receipt = readVerifiedReceipt(path, id, 'read', context, key, brief);
  // A receipt that verified a moment ago and cannot be classified now is treated as a copy: an
  // unknown never settles a message (fail toward delivery), and it is not remembered.
  if (receipt === null) return true;
  const copy = receipt.payload.read_by === COPY_READ_BY;
  if (stamp !== null) {
    if (copyCache.size > 4096) copyCache.clear();
    copyCache.set(path, { stamp, copy });
  }
  return copy;
}

/** The statuses a receipt can record. `sent` is the absence of a receipt, never written. */
export type ReceiptStatus = Exclude<MessageStatus, 'sent'>;

/** The statuses in the one order they move; a later receipt is the one that stands. */
export const RECEIPT_STATUSES: readonly ReceiptStatus[] = ['held', 'delivered', 'read', 'replied'];

/**
 * The process that signed a receipt, as the writer's own signed assertion. `version` is the
 * build's version string, `pid` the process that signed, and `epoch` the runtime epoch that
 * process was started under, when it had one — never the key generation or a key epoch. It is
 * evidence of which process wrote the receipt, not a new per-process cryptographic identity.
 */
export type ReceiptWriter = {
  version: string;
  pid: number;
  epoch?: string;
};

export type ReceiptPayload = {
  kind: 'receipt';
  status: ReceiptStatus;
  id: string;
  to: string;
  root: string;
  session: string;
  at: string;
  /** A brief read's binding: the claim it was served under. An ordinary message's receipt has
   *  none. The epoch is the one field the receipt comparison makes, so a receipt written by a
   *  process started under another epoch does not count for the current claim. */
  brief_sha256?: string;
  incarnation?: string;
  brief_epoch?: string;
  /** Diagnostics the read copied from the seat's record, when it had them. */
  brief_seat_handle?: string;
  brief_pane_root_pid?: number;
  /** The reader that took the read, when the receipt was written through a client other than a
   *  bare `team drops --read`: the channel tool names `channel`. A receipt an earlier build
   *  wrote may name `socket delivery`; it still verifies and still counts. Signed with the rest
   *  of the payload, so a receipt that names another reader than the one written does not
   *  verify. */
  read_by?: string;
  /** Signed writer provenance: the build, process and runtime epoch that signed this receipt.
   *  Absent on a receipt a previous build wrote, which still verifies and counts. */
  writer?: ReceiptWriter;
};

export type SignedReceipt = {
  payload: ReceiptPayload;
  signature: string;
  raw?: RawPayload;
  unknown?: readonly string[];
};

/**
 * One thread's close: the record it answers (`id`), the thread it ends, and the side that closed
 * it. A close is a claim `team reply` reads before admitting a reply, so it is signed like a
 * receipt — the two sides here differ from a receipt's: `to` is the folder the close sits in and
 * `root`/`session` bind it to one checkout, exactly as a record's do.
 */
export type ClosePayload = {
  kind: typeof CLOSE_KIND;
  /** The id of the record this close answers; the close is written beside it. */
  id: string;
  /** The thread's id — the first record's id. */
  thread: string;
  /** The side that closed it: a seat's name, or `owner`. */
  by: string;
  root: string;
  session: string;
  at: string;
};

export type SignedClose = {
  payload: ClosePayload;
  signature: string;
  raw?: RawPayload;
  unknown?: readonly string[];
};

/** The payload a signed file carried, exactly as parsed. The signature covers these bytes; the
 *  projection into this version's fields runs only after that check holds. */
export type RawPayload = { [key: string]: Json };

/** A signed envelope as the file wrote it: the raw payload and the signature over it. */
export type Sealed = { payload: RawPayload; signature: string };

/** The signed fields this version reads on a message record. A signed field outside this set is
 *  authenticated with the rest and then refused as unsupported: this version cannot know whether
 *  the field narrows or widens what the record means, so it never acts on the record. */
const RECORD_FIELDS: readonly string[] = [
  'kind', 'id', 'to', 'to_id', 'root', 'session', 'at', 'body', 'from', 'from_id', 'rule',
  'thread', 'subject', 'message_kind', 'work', 'in_reply_to', 'remote_reply_to', 'brief_sha256', 'incarnation',
  'from_client', 'to_client', 'lvl', 'from_identity', 'remote_import',
];

/** The signed fields this version reads on a receipt. The last is the writer's signed
 *  provenance; a receipt a previous build wrote carries none and still verifies. */
const RECEIPT_FIELDS: readonly string[] = [
  'kind', 'status', 'id', 'to', 'root', 'session', 'at', 'brief_sha256', 'incarnation',
  'brief_epoch', 'brief_seat_handle', 'brief_pane_root_pid', 'read_by', 'writer',
];

/** The signed fields this version reads on a thread's close. */
const CLOSE_FIELDS: readonly string[] = ['kind', 'id', 'thread', 'by', 'root', 'session', 'at'];

/** The signed field names outside this version's set, sorted; empty when every field is read. */
function unreadFields(payload: RawPayload, known: readonly string[]): string[] {
  return Object.keys(payload).filter((key) => !known.includes(key)).sort();
}

/**
 * The envelope a signed file wrote: `{payload, signature}` and nothing else. Nothing is
 * projected or interpreted here; this is only the shape the signature is checked against. A key
 * beside the two is outside the signature, so nothing on this machine vouches for it and the
 * file is refused whole.
 */
export function sealedOf(value: unknown): Sealed | null {
  if (!isRecordValue(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !('payload' in value) || !('signature' in value)) return null;
  if (!nonEmpty(value.signature)) return null;
  if (!isRecordValue(value.payload)) return null;
  return { payload: value.payload as RawPayload, signature: value.signature };
}

export function sealedRecordOf(value: unknown): Sealed | null {
  return sealedOf(value);
}

export function sealedReceiptOf(value: unknown): Sealed | null {
  return sealedOf(value);
}

export function sealedCloseOf(value: unknown): Sealed | null {
  return sealedOf(value);
}

/** The sealed form of a projected record: the payload it was parsed from. A record a caller
 *  built by hand has no separate raw payload, and its projection is what the signature covers. */
export function sealedOfRecord(record: SignedRecord): Sealed {
  return { payload: record.raw ?? (record.payload as unknown as RawPayload), signature: record.signature };
}

export function sealedOfReceipt(receipt: SignedReceipt): Sealed {
  return { payload: receipt.raw ?? (receipt.payload as unknown as RawPayload), signature: receipt.signature };
}

export function sealedOfClose(close: SignedClose): Sealed {
  return { payload: close.raw ?? (close.payload as unknown as RawPayload), signature: close.signature };
}

/**
 * Whether the signature covers this exact payload: the domain tag, then the canonical encoding
 * of the payload as parsed. A payload the canonical encoding cannot represent — a fractional or
 * out-of-range number — is not one any signature covers, so this is false and never a throw.
 */
export function signatureCovers(domain: string, sealed: Sealed, key: KeyObject): boolean {
  try {
    return verifyDomain(domain, sealed.payload as unknown as Json, sealed.signature, key);
  } catch {
    return false;
  }
}

export function verifySealedRecord(sealed: Sealed, key: KeyObject): boolean {
  return signatureCovers(MESSAGE_DOMAIN, sealed, key);
}

export function verifySealedReceipt(sealed: Sealed, key: KeyObject): boolean {
  return signatureCovers(RECEIPT_DOMAIN, sealed, key);
}

export function verifySealedClose(sealed: Sealed, key: KeyObject): boolean {
  return signatureCovers(RECEIPT_DOMAIN, sealed, key);
}

/**
 * What one signed file is once its signature has been checked over the raw payload. `ok` means
 * every signed field is one this version reads and the known schema holds. `shape` is not a
 * `{payload, signature}` envelope. `tampered` is an envelope whose signature does not cover the
 * payload as parsed: a field was inserted, altered or removed after signing. `unsupported` is a
 * signed file this version cannot act on — a known field fails its schema, or a signed field is
 * one this version does not read — and it is refused on its own ground, never as a signature
 * failure.
 */
export type Auth<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'shape' }
  | { kind: 'tampered' }
  | { kind: 'unsupported'; reason: string };

export type RecordAuth = Auth<SignedRecord>;
export type ReceiptAuth = Auth<SignedReceipt>;
export type CloseAuth = Auth<SignedClose>;

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** A file name's own bound: one directory entry, not a path. */
const RECORD_NAME_MAX = 255;

const RECORD_SIDECAR_SUFFIXES = ['.pending', '.taken', '.read', '.wake', '.woken', '.reported', '.json', '.new', '.channel-emitted', '.channel-abort'];

/** A message id as a record's own file name: a UUID, or the `unread-<uuid>` an earlier build wrote. */
export const RECORD_STEM = /^(?:unread-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Watcher, receipt and private publication sidecars are never message candidates: a name with a
 *  known sidecar suffix, or any `<record id>.<anything>` — a record's own name never has a dot, so
 *  every file beside it that starts with its id and a dot (`.wake-try`, `.lead-episode`,
 *  `.fallback.json`, a sidecar a later build adds) is the record's, never another record. */
export function isRecordSidecarName(name: string): boolean {
  if (RECORD_SIDECAR_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  const dot = name.indexOf('.');
  return dot > 0 && RECORD_STEM.test(name.slice(0, dot));
}

/** An id that can name one file in a folder: no separator, no traversal, no control character,
 *  and no name longer than one directory entry. */
export function recordNameOk(id: string): boolean {
  if (id === '' || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) return false;
  if (Buffer.byteLength(id) > RECORD_NAME_MAX) return false;
  for (const char of id) {
    const code = char.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

export type RecordProjection = { payload: RecordPayload; unknown: string[] };

/**
 * Projects a raw message-record payload into this version's fields, or null when a known field
 * is not the shape this version writes. `thread` and the admitting rule are required: every
 * record carries them. Unknown signed fields do not fail the projection: they are returned as
 * `unknown`, and the caller decides — after the signature over the raw payload has been checked
 * — that it cannot act on a record carrying them. A known field with a value this version does
 * not know is the one exception: a message kind from a newer writer is dropped, so the record
 * reads as a plain message instead of freezing every older reader out of it.
 */
export function projectRecord(value: unknown): RecordProjection | null {
  if (!isRecordValue(value)) return null;
  if (value.kind !== RECORD_KIND) return null;
  for (const field of ['id', 'to', 'root', 'session', 'at', 'body', 'from', 'rule', 'thread'] as const) {
    if (!nonEmpty(value[field])) return null;
  }
  if (!recordNameOk(value.id as string)) return null;
  if (!Number.isFinite(Date.parse(value.at as string))) return null;
  for (const field of ['from_id', 'to_id'] as const) {
    if (value[field] !== null && !nonEmpty(value[field])) return null;
  }
  if (value.from_id === undefined || value.to_id === undefined) return null;
  if (value.in_reply_to !== undefined && !nonEmpty(value.in_reply_to)) return null;
  if (value.remote_reply_to !== undefined && !nonEmpty(value.remote_reply_to)) return null;
  if (value.subject !== undefined && !nonEmpty(value.subject)) return null;
  if (value.message_kind !== undefined && typeof value.message_kind !== 'string') return null;
  if (value.work !== undefined && !nonEmpty(value.work)) return null;
  if (value.lvl !== undefined && value.lvl !== DELIVERY_LEVEL) return null;
  // A brief's record carries both binding fields or neither: a record with only one is not one
  // this version wrote, and an ordinary message carries neither.
  const brief = value.brief_sha256 !== undefined || value.incarnation !== undefined;
  if (brief) {
    if (typeof value.brief_sha256 !== 'string' || !BRIEF_SHA256.test(value.brief_sha256)) return null;
    if (!isBriefIncarnation(value.incarnation)) return null;
  }
  const payload: RecordPayload = {
    kind: RECORD_KIND,
    id: value.id as string,
    to: value.to as string,
    to_id: value.to_id as string | null,
    root: value.root as string,
    session: value.session as string,
    at: value.at as string,
    body: value.body as string,
    from: value.from as string,
    from_id: value.from_id as string | null,
    rule: value.rule as string,
    thread: value.thread as string,
  };
  if (value.in_reply_to !== undefined) payload.in_reply_to = value.in_reply_to as string;
  if (value.remote_reply_to !== undefined) payload.remote_reply_to = value.remote_reply_to as string;
  if (value.remote_import !== undefined) {
    if (value.remote_import === null || typeof value.remote_import !== 'object' || Array.isArray(value.remote_import)) return null;
    const proof = value.remote_import as Record<string, unknown>;
    if (typeof proof.node !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(proof.node)
      || typeof proof.body_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(proof.body_sha256)
      || !isSignedMainMessage(proof.message)) return null;
    payload.remote_import = { node: proof.node, message: proof.message, body_sha256: proof.body_sha256 };
  }
  if (value.subject !== undefined) payload.subject = value.subject as string;
  // A known field carrying a value this version does not know is read as the plain message it
  // is: the kind is dropped, never interpreted, so a newer writer's kind cannot make an older
  // reader refuse the record. An unknown field NAME stays unsupported, as RECORD_FIELDS says.
  if (value.message_kind !== undefined && isMessageKind(value.message_kind)) payload.message_kind = value.message_kind;
  if (value.work !== undefined) payload.work = value.work as string;
  if (value.lvl === DELIVERY_LEVEL) payload.lvl = DELIVERY_LEVEL;
  // A record is one side of a client exchange, never both: the writer and the addressee are
  // different principals, and a payload claiming both is not one this version writes. The two
  // maps have exactly the same strict shape.
  if (value.from_client !== undefined && value.to_client !== undefined) return null;
  if (brief) {
    payload.brief_sha256 = value.brief_sha256 as string;
    payload.incarnation = value.incarnation as string;
  }
  if (value.from_client !== undefined) {
    const fromClient = clientMapOf(value.from_client);
    if (fromClient === null) return null;
    // The only principal shape a client record has: the client address and no agent id. A
    // payload with `from: owner` or a non-null `from_id` beside `from_client` is not one this
    // version writes, and is refused whole rather than read as a client record.
    if (payload.from !== `client:${fromClient.client_id}` || payload.from_id !== null) return null;
    payload.from_client = fromClient;
  }
  if (value.from_identity !== undefined) {
    // Signed only into a stamped record: an unstamped record carrying it is not one this writes.
    if (payload.lvl !== DELIVERY_LEVEL) return null;
    const identity = identityMapOf(value.from_identity);
    if (identity === null) return null;
    payload.from_identity = identity;
  }
  if (value.to_client !== undefined) {
    const toClient = clientMapOf(value.to_client);
    if (toClient === null) return null;
    // A reply onto a client thread is always addressed to the client address with no seat id.
    if (payload.to !== `client:${toClient.client_id}` || payload.to_id !== null) return null;
    payload.to_client = toClient;
  }
  return { payload, unknown: unreadFields(value as unknown as RawPayload, RECORD_FIELDS) };
}

/** The payload a message record carries, or null when the value is not one this version writes. */
export function recordPayloadOf(value: unknown): RecordPayload | null {
  return projectRecord(value)?.payload ?? null;
}

/** The `from_identity` map a stamped record carries: a non-empty one-line `name`, and optional
 *  one-line `address` and `model`, each at most 64 characters; null for any other shape. */
function identityMapOf(value: unknown): { name: string; address?: string; model?: string } | null {
  if (!isRecordValue(value)) return null;
  if (Object.keys(value).some((key) => key !== 'name' && key !== 'address' && key !== 'model')) return null;
  const field = (text: unknown): boolean => typeof text === 'string' && text !== '' && Array.from(text).length <= 64
    && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029·]/.test(text);
  if (!field(value.name)) return null;
  if (value.address !== undefined && !field(value.address)) return null;
  if (value.model !== undefined && !field(value.model)) return null;
  return {
    name: value.name as string,
    ...(value.address === undefined ? {} : { address: value.address as string }),
    ...(value.model === undefined ? {} : { model: value.model as string }),
  };
}

/** The `{client_id, grant_id}` map a client record carries, or null when it is not exactly one. */
function clientMapOf(value: unknown): { client_id: string; grant_id: string } | null {
  if (!isRecordValue(value)) return null;
  if (typeof value.client_id !== 'string' || !nonEmpty(value.client_id)) return null;
  if (typeof value.grant_id !== 'string' || !nonEmpty(value.grant_id)) return null;
  if (Object.keys(value).some((key) => key !== 'client_id' && key !== 'grant_id')) return null;
  return { client_id: value.client_id, grant_id: value.grant_id };
}

/**
 * The whole signed envelope, projected once its fields are this version's: the raw payload and
 * any signed field names this version does not read are carried on the record. The signature is
 * not checked here — `recordAuthOf` is the check that covers the raw payload.
 */
export function signedRecordOf(value: unknown): SignedRecord | null {
  const sealed = sealedOf(value);
  if (sealed === null) return null;
  return signedRecordFromSealed(sealed);
}

/**
 * A signed value with its raw payload kept beside it. `raw` and `unknown` are the verifier's own
 * copy of the bytes the signature covers: they are non-enumerable, so writing the value to a
 * file writes the `{payload, signature}` envelope alone — exactly the envelope every earlier
 * writer wrote — while verification still judges the raw payload as parsed.
 */
function withRaw<T extends { payload: unknown; signature: string }>(
  value: T,
  raw: RawPayload,
  unknown: readonly string[],
): T & { raw: RawPayload; unknown: readonly string[] } {
  Object.defineProperty(value, 'raw', { value: raw, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(value, 'unknown', { value: unknown, enumerable: false, writable: true, configurable: true });
  return value as T & { raw: RawPayload; unknown: readonly string[] };
}

function signedRecordFromSealed(sealed: Sealed): SignedRecord | null {
  const projected = projectRecord(sealed.payload);
  if (projected === null) return null;
  return withRaw({ payload: projected.payload, signature: sealed.signature }, sealed.payload, projected.unknown);
}

export type ReceiptProjection = { payload: ReceiptPayload; unknown: string[] };

/**
 * Projects a raw receipt payload into this version's fields, or null when a known field is not
 * the shape this version writes. Unknown signed fields are returned as `unknown`, not refused
 * here: a receipt is an authority claim, so a caller refuses one carrying them only after the
 * signature over the raw payload has been checked.
 */
export function projectReceipt(value: unknown): ReceiptProjection | null {
  if (!isRecordValue(value)) return null;
  if (value.kind !== 'receipt') return null;
  if (typeof value.status !== 'string' || !RECEIPT_STATUSES.includes(value.status as ReceiptStatus)) return null;
  for (const field of ['id', 'to', 'root', 'session', 'at'] as const) {
    if (!nonEmpty(value[field])) return null;
  }
  if (!Number.isFinite(Date.parse(value.at as string))) return null;
  // A brief read's binding is all three fields or none: the receipt the inbox writes for a brief
  // carries them, and no ordinary receipt does.
  const hasBrief = value.brief_sha256 !== undefined || value.incarnation !== undefined || value.brief_epoch !== undefined;
  if (hasBrief) {
    if (typeof value.brief_sha256 !== 'string' || !BRIEF_SHA256.test(value.brief_sha256)) return null;
    if (!isBriefIncarnation(value.incarnation)) return null;
    if (!isBriefEpoch(value.brief_epoch)) return null;
  }
  if (value.brief_seat_handle !== undefined && !nonEmpty(value.brief_seat_handle)) return null;
  if (value.brief_pane_root_pid !== undefined
    && (typeof value.brief_pane_root_pid !== 'number' || !Number.isInteger(value.brief_pane_root_pid) || value.brief_pane_root_pid <= 0)) {
    return null;
  }
  // The reader that took the read, when a client named itself (the channel tool's `channel`; an
  // earlier build's socket delivery). The field is signed with the payload, so it is carried into
  // the reconstructed payload — a receipt whose `read_by` was dropped or rewritten stops
  // verifying.
  if (value.read_by !== undefined && !nonEmpty(value.read_by)) return null;
  const payload: ReceiptPayload = {
    kind: 'receipt',
    status: value.status as ReceiptStatus,
    id: value.id as string,
    to: value.to as string,
    root: value.root as string,
    session: value.session as string,
    at: value.at as string,
  };
  if (hasBrief) {
    payload.brief_sha256 = value.brief_sha256 as string;
    payload.incarnation = value.incarnation as string;
    payload.brief_epoch = value.brief_epoch as string;
  }
  if (value.brief_seat_handle !== undefined) payload.brief_seat_handle = value.brief_seat_handle as string;
  if (value.brief_pane_root_pid !== undefined) payload.brief_pane_root_pid = value.brief_pane_root_pid as number;
  if (value.read_by !== undefined) payload.read_by = value.read_by as string;
  // The signed writer provenance: the build, process and runtime epoch that signed the receipt.
  // A receipt a previous build wrote carries none, and is still one this version reads.
  if (value.writer !== undefined) {
    const writer = writerOf(value.writer);
    if (writer === null) return null;
    payload.writer = writer;
  }
  return { payload, unknown: unreadFields(value as unknown as RawPayload, RECEIPT_FIELDS) };
}

/** The `{version, pid, epoch?}` map a receipt's writer provenance carries, or null when it is
 *  not exactly that map. `epoch` is a runtime epoch, never a key generation. */
function writerOf(value: unknown): ReceiptWriter | null {
  if (!isRecordValue(value)) return null;
  if (Object.keys(value).some((key) => key !== 'version' && key !== 'pid' && key !== 'epoch')) return null;
  if (!nonEmpty(value.version)) return null;
  if (typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0) return null;
  if (value.epoch !== undefined && !isBriefEpoch(value.epoch)) return null;
  return { version: value.version, pid: value.pid, ...(value.epoch === undefined ? {} : { epoch: value.epoch }) };
}

/** The receipt payload, or null when the value is not one this version writes. */
export function receiptPayloadOf(value: unknown): ReceiptPayload | null {
  return projectReceipt(value)?.payload ?? null;
}

export function signedReceiptOf(value: unknown): SignedReceipt | null {
  const sealed = sealedOf(value);
  if (sealed === null) return null;
  return signedReceiptFromSealed(sealed);
}

function signedReceiptFromSealed(sealed: Sealed): SignedReceipt | null {
  const projected = projectReceipt(sealed.payload);
  if (projected === null) return null;
  return withRaw({ payload: projected.payload, signature: sealed.signature }, sealed.payload, projected.unknown);
}

export type CloseProjection = { payload: ClosePayload; unknown: string[] };

/** Projects a raw close payload into this version's fields, or null when a known field is not
 *  the shape this version writes. Unknown signed fields ride along as `unknown`. */
export function projectClose(value: unknown): CloseProjection | null {
  if (!isRecordValue(value)) return null;
  if (value.kind !== CLOSE_KIND) return null;
  for (const field of ['id', 'thread', 'by', 'root', 'session', 'at'] as const) {
    if (!nonEmpty(value[field])) return null;
  }
  if (!recordNameOk(value.id as string) || !recordNameOk(value.thread as string)) return null;
  if (!Number.isFinite(Date.parse(value.at as string))) return null;
  const payload: ClosePayload = {
    kind: CLOSE_KIND,
    id: value.id as string,
    thread: value.thread as string,
    by: value.by as string,
    root: value.root as string,
    session: value.session as string,
    at: value.at as string,
  };
  return { payload, unknown: unreadFields(value as unknown as RawPayload, CLOSE_FIELDS) };
}

/** The close payload, or null when the value is not one this version writes. */
export function closePayloadOf(value: unknown): ClosePayload | null {
  return projectClose(value)?.payload ?? null;
}

export function signedCloseOf(value: unknown): SignedClose | null {
  const sealed = sealedOf(value);
  if (sealed === null) return null;
  return signedCloseFromSealed(sealed);
}

function signedCloseFromSealed(sealed: Sealed): SignedClose | null {
  const projected = projectClose(sealed.payload);
  if (projected === null) return null;
  return withRaw({ payload: projected.payload, signature: sealed.signature }, sealed.payload, projected.unknown);
}

/** The record's path: the live folder `team send` writes to, or the archive month that
 *  already holds this id. A missing id names the live folder. */
export function recordFile(dropDir: string, id: string): string {
  return join(folderOfDrop(dropDir, id), id);
}

/** A receipt's path beside its message: `<id>.<status>.json`, in the folder that holds the record. */
export function receiptFile(dropDir: string, id: string, status: ReceiptStatus): string {
  return join(folderOfDrop(dropDir, id), `${id}.${status}.json`);
}

/** A close's path beside the record it answers: `<id>.closed.json`, in the folder that holds the record. */
export function closeFile(dropDir: string, id: string): string {
  return join(folderOfDrop(dropDir, id), `${id}.closed.json`);
}

/** Signs a payload with the checkout's message key. The key is created on the first sign. */
export function signRecord(payload: RecordPayload, home: string, options: { stamp?: false } = {}): SignedRecord {
  // E7b: signing never decides the delivery era. The sender decides it once, when it builds the
  // payload (`stampedPayload`), and this signs exactly that payload, so the canonical record and
  // every leg that carries it agree. `stamp: false` is kept for the no-store path's clarity.
  void options;
  const key = messageKeyOf(home);
  const raw = payload as unknown as RawPayload;
  return withRaw({ payload, signature: signDomain(MESSAGE_DOMAIN, raw as unknown as Json, key) }, raw, []);
}

/** The exact text a staged record holds: pretty-printed JSON and one newline. This is what
 *  `stageSendRecord` writes, and what a `messaging.store: none` frame carries in place of the
 *  stored copy — the receiver verifies the same bytes either way. */
export function recordTextOf(signed: SignedRecord): string {
  return `${JSON.stringify(signed, null, 2)}\n`;
}

/**
 * A signed record carried inside a frame instead of the receiver's folder
 * (`messaging.store: none`). The frame is the only copy, so a reader verifies exactly what it
 * would have read from the drop folder: the bytes under the frame's `record` field, parsed as
 * one signed record and checked against the home's message key. A frame with no carried record,
 * a field that is not JSON text, and a record whose bytes were changed after signing are all
 * refusals with their own sentence — the last one is what the tampered-frame scene pins.
 */
export function carriedRecordOf(
  frame: string,
  home: string,
): { ok: true; record: SignedRecord } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = fallbackParse(frame);
  } catch {
    return { ok: false, reason: 'the frame is not a JSON frame' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'the frame is not a JSON object' };
  }
  const carried = (parsed as { record?: unknown }).record;
  if (typeof carried !== 'string' || carried === '') {
    return { ok: false, reason: 'the frame carries no signed record' };
  }
  let value: unknown;
  try {
    value = fallbackParse(carried);
  } catch {
    return { ok: false, reason: 'the carried record is not JSON text' };
  }
  const auth = recordAuthOf(value, messageKeyOf(home));
  if (auth.kind === 'ok') return { ok: true, record: auth.value };
  if (auth.kind === 'tampered') return { ok: false, reason: "the carried record does not verify with this home's key" };
  if (auth.kind === 'unsupported') return { ok: false, reason: `the carried record is not one this version reads: ${auth.reason}` };
  return { ok: false, reason: 'the carried record is not a signed record' };
}

/**
 * The use gate for a record: true only when the signature covers the payload as parsed and
 * every signed field is one this version reads. A record carrying signed fields this version
 * does not read is false here — it is authenticated, and refused rather than acted on.
 */
export function verifyRecord(record: SignedRecord, key: KeyObject): boolean {
  const raw = record.raw ?? (record.payload as unknown as RawPayload);
  if (!signatureCovers(MESSAGE_DOMAIN, { payload: raw, signature: record.signature }, key)) return false;
  return unreadFields(raw, RECORD_FIELDS).length === 0;
}

/**
 * Signs a receipt with the checkout's message key, adding the signed writer provenance: this
 * build's version and this process's id, and the runtime epoch the process was started under
 * when the caller has one (`options.epoch`). The provenance is part of the signed payload; the
 * signer is the writer, so a writer already on `payload` is replaced.
 */
export function signReceiptPayload(payload: ReceiptPayload, home: string, options?: { epoch?: string }): SignedReceipt {
  const key = messageKeyOf(home);
  const epoch = options?.epoch;
  if (epoch !== undefined && !isBriefEpoch(epoch)) {
    throw new Error(`${JSON.stringify(epoch)} is not a runtime epoch; a receipt names the epoch its writer ran under`);
  }
  const writer: ReceiptWriter = { version: version(), pid: process.pid, ...(epoch === undefined ? {} : { epoch }) };
  const signed: ReceiptPayload = { ...payload, writer };
  const raw = signed as unknown as RawPayload;
  return withRaw({ payload: signed, signature: signDomain(RECEIPT_DOMAIN, raw as unknown as Json, key) }, raw, []);
}

/** The use gate for a receipt: signature over the raw payload and no signed field this version
 *  does not read. A legacy receipt, which carries no `writer`, is read exactly as before. */
export function verifyReceipt(receipt: SignedReceipt, key: KeyObject): boolean {
  const raw = receipt.raw ?? (receipt.payload as unknown as RawPayload);
  if (!signatureCovers(RECEIPT_DOMAIN, { payload: raw, signature: receipt.signature }, key)) return false;
  return unreadFields(raw, RECEIPT_FIELDS).length === 0;
}

/** Signs a close with the checkout's message key, under the receipt domain: a close is derived
 *  state beside a message, not a message. */
export function signClose(payload: ClosePayload, home: string): SignedClose {
  const key = messageKeyOf(home);
  const raw = payload as unknown as RawPayload;
  return withRaw({ payload, signature: signDomain(RECEIPT_DOMAIN, raw as unknown as Json, key) }, raw, []);
}

export function verifyClose(close: SignedClose, key: KeyObject): boolean {
  const raw = close.raw ?? (close.payload as unknown as RawPayload);
  if (!signatureCovers(RECEIPT_DOMAIN, { payload: raw, signature: close.signature }, key)) return false;
  return unreadFields(raw, CLOSE_FIELDS).length === 0;
}

/**
 * A record authenticated over its raw payload and only then projected: `ok` only when every
 * signed field is one this version reads. An unsupported file is refused on its own ground,
 * never as a signature failure.
 */
export function recordAuthOf(value: unknown, key: KeyObject): RecordAuth {
  const sealed = sealedRecordOf(value);
  if (sealed === null) return { kind: 'shape' };
  return recordAuthOfSealed(sealed, key);
}

export function recordAuthOfSealed(sealed: Sealed, key: KeyObject): RecordAuth {
  if (!verifySealedRecord(sealed, key)) return { kind: 'tampered' };
  const projected = projectRecord(sealed.payload);
  if (projected === null) return { kind: 'unsupported', reason: 'the signed record is not one this version writes' };
  if (projected.unknown.length > 0) {
    return { kind: 'unsupported', reason: `the signed record carries fields this version does not read: ${projected.unknown.join(', ')}` };
  }
  return { kind: 'ok', value: withRaw({ payload: projected.payload, signature: sealed.signature }, sealed.payload, projected.unknown) };
}

/** A receipt authenticated over its raw payload and projected, in that order; a receipt carrying
 *  a signed field this version does not read is unsupported and does not count. */
export function receiptAuthOf(value: unknown, key: KeyObject): ReceiptAuth {
  const sealed = sealedReceiptOf(value);
  if (sealed === null) return { kind: 'shape' };
  return receiptAuthOfSealed(sealed, key);
}

export function receiptAuthOfSealed(sealed: Sealed, key: KeyObject): ReceiptAuth {
  if (!verifySealedReceipt(sealed, key)) return { kind: 'tampered' };
  const projected = projectReceipt(sealed.payload);
  if (projected === null) return { kind: 'unsupported', reason: 'the signed receipt is not one this version writes' };
  if (projected.unknown.length > 0) {
    return { kind: 'unsupported', reason: `the signed receipt carries fields this version does not read: ${projected.unknown.join(', ')}` };
  }
  return { kind: 'ok', value: withRaw({ payload: projected.payload, signature: sealed.signature }, sealed.payload, projected.unknown) };
}

/** A close authenticated over its raw payload and projected, in that order. */
export function closeAuthOf(value: unknown, key: KeyObject): CloseAuth {
  const sealed = sealedCloseOf(value);
  if (sealed === null) return { kind: 'shape' };
  return closeAuthOfSealed(sealed, key);
}

export function closeAuthOfSealed(sealed: Sealed, key: KeyObject): CloseAuth {
  if (!verifySealedClose(sealed, key)) return { kind: 'tampered' };
  const projected = projectClose(sealed.payload);
  if (projected === null) return { kind: 'unsupported', reason: 'the signed close is not one this version writes' };
  if (projected.unknown.length > 0) {
    return { kind: 'unsupported', reason: `the signed close carries fields this version does not read: ${projected.unknown.join(', ')}` };
  }
  return { kind: 'ok', value: withRaw({ payload: projected.payload, signature: sealed.signature }, sealed.payload, projected.unknown) };
}

export type RecordWrite = { ok: true; path: string; existing?: true } | { ok: false; reason: string };

/**
 * Writes the record whole — a temporary file at mode 0600 in the record's own folder, renamed
 * onto the id's name — and never replaces a file already at that name: an id names one record,
 * and a second write is the receiver's duplicate to drop, not the sender's to overwrite.
 */
export function writeRecord(dropDir: string, record: SignedRecord): RecordWrite {
  hostedCommit('writeRecord');
  const id = record.payload.id;
  if (!recordNameOk(id)) return { ok: false, reason: 'the record id cannot be a file name' };
  const path = recordFile(dropDir, id);
  if (heldAt(path).kind !== 'missing') return { ok: false, reason: 'a record already holds that id' };
  // E7b revision 3: the record's era names its container; a stamped record is written only into
  // the seat's stamped folder (src/queue/mail-tree.ts), which no older reader lists or opens.
  const stamped = isStampedPayload(record.payload);
  const folder = recordFolderFor(dropDir, stamped);
  if (folder === null) return { ok: false, reason: NO_STAMPED_FOLDER };
  // E7b: a stamped record's era evidence (its delivery-history folder) stands, durably, before the
  // record can be seen, so no receipt can ever stand on it without the strict rule applying.
  if (stamped && !ensureFolder(join(folder, EXPOSURES, id))) {
    return { ok: false, reason: 'the delivery history folder could not be made durable' };
  }
  try {
    dropMessage(folder, id, `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    return { ok: false, reason: 'the record could not be written' };
  }
  return { ok: true, path: join(folder, id) };
}

/**
 * Writes the record unless its id already names a record in this folder; a record already there
 * is the message the id names and is left untouched. Any other file at that name is a refusal:
 * the id would name two different things.
 */
export function ensureRecord(dropDir: string, record: SignedRecord): RecordWrite {
  const path = recordFile(dropDir, record.payload.id);
  const held = heldAt(path);
  if (held.kind === 'missing') return writeRecord(dropDir, record);
  if (held.kind !== 'file') return { ok: false, reason: 'a file that is not a record already holds that id' };
  const text = readNoFollow(path);
  if (text === null) return { ok: false, reason: 'a file that is not a record already holds that id' };
  let parsed: unknown;
  try {
    parsed = fallbackParse(text);
  } catch {
    return { ok: false, reason: 'a file that is not a record already holds that id' };
  }
  const found = signedRecordOf(parsed);
  if (found === null || found.payload.id !== record.payload.id) {
    return { ok: false, reason: 'a file that is not a record already holds that id' };
  }
  return { ok: true, path, existing: true };
}

export type RecordRead = { ok: true; record: SignedRecord | null } | { ok: false; reason: string };

/** One record's envelope read: the file as parsed, before any projection. */
export type SealedRead = { ok: true; sealed: Sealed | null } | { ok: false; reason: string };

/**
 * Writes the record whole, replacing a regular file already at its name. This is the writer for
 * a record whose name is derived from its content (the general seat brief): a file there that is
 * not that record would otherwise keep the seat from ever receiving it. A name held by a link, a
 * folder or a FIFO is refused and never replaced — writing there would either follow it or take a
 * name this key does not own.
 */
/** The folder a record's sidecar is written into: beside a record in the stamped tree, so its
 *  settlement sits in the same tree (E7b revision 3); otherwise the caller's folder, as before. */
function besideRecord(dropDir: string, id: string, sidecarPath: string): string {
  return seatFolderOf(dropDir, id) === dropDir ? dropDir : dirname(sidecarPath);
}

export function writeRecordOver(dropDir: string, record: SignedRecord): RecordWrite {
  hostedCommit('writeRecordOver');
  const id = record.payload.id;
  if (!recordNameOk(id)) return { ok: false, reason: 'the record id cannot be a file name' };
  const path = recordFile(dropDir, id);
  const held = heldAt(path);
  if (held.kind === 'link') return { ok: false, reason: 'a symbolic link was found and not followed' };
  if (held.kind === 'fifo') return { ok: false, reason: 'a FIFO was found and not followed' };
  if (held.kind === 'folder') return { ok: false, reason: 'the record path is a folder' };
  if (held.kind === 'other') return { ok: false, reason: 'the record path is not a regular file' };
  // E7b revision 3: an existing record is replaced where it stands; a new one goes to the folder
  // of its own era (src/queue/mail-tree.ts).
  const folder = held.kind === 'file' ? dirname(path) : recordFolderFor(dropDir, isStampedPayload(record.payload));
  if (folder === null) return { ok: false, reason: NO_STAMPED_FOLDER };
  try {
    dropMessage(folder, id, `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    return { ok: false, reason: 'the record could not be written' };
  }
  return { ok: true, path: join(folder, id) };
}

/**
 * Whether the record at `path` is the one `expected` names: every field but `at` is the same —
 * `at` is the record's own time, so a re-run at a later clock leaves a delivered record as it
 * is — the checkout folders resolve to one, and this checkout's message key signed it. A link,
 * a folder or another user's file is not a record and never verifies. `body: false` leaves the
 * body out of the comparison: a seat the launch replaced receives the brief with a handover
 * sentence the reader of the claim cannot know, so the delivered body is pinned by the claim's
 * id instead — the id hashes exactly the text that was written. `to_id: false` leaves the
 * registry's id out: a record delivered before the seat's agent was registered is still that
 * seat's brief after the launch registers it, and the signature is what proves who wrote it.
 */
export function recordHolds(path: string, expected: RecordPayload, home: string, options?: { body?: false; to_id?: false }): boolean {
  const key = messageKeyState(home);
  if (key.kind !== 'key') return false;
  const read = readSealedRecord(path);
  if (!read.ok || read.sealed === null) return false;
  // The raw payload is authenticated before any field is read from it: a record carrying signed
  // fields this version does not read is refused whole, never compared on its known fields.
  const auth = recordAuthOfSealed(read.sealed, key.key);
  if (auth.kind !== 'ok') return false;
  const held = auth.value.payload;
  const fields = ['kind', 'id', 'to', 'to_id', 'session', 'body', 'from', 'from_id', 'rule', 'thread', 'message_kind', 'work', 'in_reply_to', 'brief_sha256', 'incarnation'] as const;
  for (const field of fields) {
    if (field === 'body' && options?.body === false) continue;
    if (field === 'to_id' && options?.to_id === false) continue;
    if (held[field] !== expected[field]) return false;
  }
  if (JSON.stringify(held.from_client) !== JSON.stringify(expected.from_client)) return false;
  if (JSON.stringify(held.to_client) !== JSON.stringify(expected.to_client)) return false;
  if (JSON.stringify(held.remote_import) !== JSON.stringify(expected.remote_import)) return false;
  if (!sameFolder(held.root, expected.root)) return false;
  return true;
}

/** One record's envelope by path, before any projection: a missing file is `sealed: null`. The
 *  fs checks are `readRecord`'s; a file that is not a `{payload, signature}` envelope is a
 *  refusal, since nothing about it can be authenticated. */
export function readSealedRecord(path: string): SealedRead {
  const held = heldAt(path);
  if (held.kind === 'missing') return { ok: true, sealed: null };
  if (held.kind === 'link') return { ok: false, reason: 'a symbolic link was found and not followed' };
  if (held.kind === 'fifo') return { ok: false, reason: 'a FIFO was found and not followed' };
  if (held.kind !== 'file') return { ok: false, reason: 'the record is not a regular file' };
  if (process.getuid !== undefined && held.uid !== process.getuid()) return { ok: false, reason: "another user's file" };
  const text = readNoFollow(path);
  if (text === null) return { ok: false, reason: 'the record could not be read' };
  let parsed: unknown;
  try {
    parsed = fallbackParse(text);
  } catch {
    return { ok: false, reason: 'the record is not JSON' };
  }
  const sealed = sealedRecordOf(parsed);
  if (sealed === null) return { ok: false, reason: 'the record is not a signed record' };
  return { ok: true, sealed };
}

/** One record by path, or why it cannot be read. A missing file is `record: null`. */
export function readRecord(path: string, expectedId?: string): RecordRead {
  const read = readSealedRecord(path);
  if (!read.ok) return read;
  if (read.sealed === null) return { ok: true, record: null };
  const record = signedRecordFromSealed(read.sealed);
  if (record === null) return { ok: false, reason: 'the record is not one this version wrote' };
  if (expectedId !== undefined && record.payload.id !== expectedId) {
    return { ok: false, reason: `the record's id is ${record.payload.id}, not ${expectedId}` };
  }
  return { ok: true, record };
}

export type StatusContext = { to: string; root: string; session: string; lead?: string };

/** One record's verified payload by path and id, or null when the file is missing, is not a
 *  record this version writes, or does not verify with the reading key. A caller that reads the
 *  same folders more than once in one pass hands its own reader in, so a record is read once. */
export type RecordReader = (path: string, id: string) => RecordPayload | null;

/** The payload of a record this key signed, from one read: the file checks, the envelope, the
 *  projection and the signature all happen here, and nothing is returned unless every one holds. */
export function verifiedRecordAt(path: string, id: string, key: KeyObject): RecordPayload | null {
  const looked = readRecord(path, id);
  if (!looked.ok || looked.record === null || !verifyRecord(looked.record, key)) return null;
  return looked.record.payload;
}

/** Whether two folder paths name one folder once links are resolved; a path that cannot be
 *  resolved is compared as written. A receipt and the message it belongs to are written by
 *  different commands, so their `root` strings need not be spelled the same way. The same rule
 *  binds a delivery record to the checkout it was delivered for. */
export function sameFolder(left: string, right: string): boolean {
  const real = (at: string): string => {
    try {
      return realpathSync(at);
    } catch {
      return at;
    }
  };
  return real(left) === real(right);
}

export type CloseRead = { ok: true; close: SignedClose | null } | { ok: false; reason: string };

/** One close by path, or why it cannot be read. A missing file is `close: null`; the checks are
 *  `readRecord`'s, since a close is a JSON envelope signed by the message key. */
export function readClose(path: string, expectedId?: string): CloseRead {
  const held = heldAt(path);
  if (held.kind === 'missing') return { ok: true, close: null };
  if (held.kind === 'link') return { ok: false, reason: 'a symbolic link was found and not followed' };
  if (held.kind === 'fifo') return { ok: false, reason: 'a FIFO was found and not followed' };
  if (held.kind !== 'file') return { ok: false, reason: 'the close is not a regular file' };
  if (process.getuid !== undefined && held.uid !== process.getuid()) return { ok: false, reason: "another user's file" };
  const text = readNoFollow(path);
  if (text === null) return { ok: false, reason: 'the close could not be read' };
  let parsed: unknown;
  try {
    parsed = fallbackParse(text);
  } catch {
    return { ok: false, reason: 'the close is not JSON' };
  }
  const close = signedCloseOf(parsed);
  if (close === null) return { ok: false, reason: 'the close is not one this version wrote' };
  if (expectedId !== undefined && close.payload.id !== expectedId) {
    return { ok: false, reason: `the close's id is ${close.payload.id}, not ${expectedId}` };
  }
  return { ok: true, close };
}

/** The directory a path names, as device and inode, following links; null when it cannot be
 *  read. For folders this is exactly `sameFolder`'s test: two paths resolve to the same canonical
 *  folder when, and only when, they name the same directory. One stat is a fraction of a resolve. */
function folderIdentity(at: string): string | null {
  try {
    const stat = statSync(at);
    return `${String(stat.dev)}:${String(stat.ino)}`;
  } catch {
    return null;
  }
}

const RECEIPT_STAMP_CACHE_LIMIT = 8192;
const receiptStampCache = new Map<string, { stamp: string; scope: string; payloadRoot: string }>();
const keyPrintMemo = new WeakMap<KeyObject, string>();

/** Stable fingerprint of a key's public half for in-memory stamp caches. */
export function keyPrintForCache(key: KeyObject): string {
  const hit = keyPrintMemo.get(key);
  if (hit !== undefined) return hit;
  let print = '';
  try {
    const jwk = key.export({ format: 'jwk' }) as { x?: string };
    print = typeof jwk.x === 'string' ? jwk.x : '';
  } catch {
    print = '';
  }
  keyPrintMemo.set(key, print);
  return print;
}

/** Stat stamp (`ino:size:mtimeMs:ctimeMs`) of a regular file owned by this user, or null when
 *  missing, not a regular file, foreign-owned, or backed by a partial test stub without stat numbers. */
export function fileStatStamp(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return null;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return null;
    if (
      typeof stat.ino !== 'number' ||
      typeof stat.size !== 'number' ||
      typeof stat.mtimeMs !== 'number' ||
      typeof stat.ctimeMs !== 'number'
    ) {
      return null;
    }
    return `${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ctimeMs)}`;
  } catch {
    return null;
  }
}

/**
 * Whether the receipt at `path` is this message's `status` receipt: the id, seat, checkout and
 * session on it match, and the message key signed it. A receipt for another message or checkout
 * is not counted, and an unreadable one changes nothing. For a brief's read, `brief` names the
 * claim it must have been served under: the incarnation and delivered body's digest must be the
 * claim's, and so must the runtime epoch — the one field a brief receipt is compared on, so a
 * receipt written by a process started under the old claim does not count for the new one.
 */
export function receiptHolds(
  path: string,
  id: string,
  status: ReceiptStatus,
  context: StatusContext,
  key: KeyObject,
  brief?: BriefBinding,
): boolean {
  const held = heldAt(path);
  if (held.kind !== 'file') return false;
  if (process.getuid !== undefined && held.uid !== process.getuid()) return false;
  const stamp = fileStatStamp(path);
  const keyPrint = stamp !== null ? keyPrintForCache(key) : '';
  // The checkout scopes a cached yes by the directory it names now, never by a remembered name:
  // a hit also needs the receipt's own signed root to name that same directory now, which is the
  // fresh `sameFolder` test below. A checkout that cannot be read caches nothing.
  const rootIdentity = folderIdentity(context.root);
  const briefScope = brief === undefined ? '' : `${brief.incarnation}\0${brief.sha256}\0${brief.epoch}`;
  const scope = `${keyPrint}\0${id}\0${status}\0${context.to}\0${context.session}\0${rootIdentity ?? ''}\0${briefScope}`;
  if (stamp !== null && keyPrint !== '') {
    const cached = receiptStampCache.get(path);
    if (cached !== undefined && rootIdentity !== null && cached.stamp === stamp && cached.scope === scope
      && folderIdentity(cached.payloadRoot) === rootIdentity) {
      return true;
    }
  }
  const text = readNoFollow(path);
  if (text === null) return false;
  let parsed: unknown;
  try {
    parsed = fallbackParse(text);
  } catch {
    return false;
  }
  const auth = receiptAuthOf(parsed, key);
  if (auth.kind !== 'ok') return false;
  const payload = auth.value.payload;
  if (payload.id !== id || payload.status !== status) return false;
  if (payload.to !== context.to || payload.session !== context.session) return false;
  if (!sameFolder(payload.root, context.root)) return false;
  // A lead's sweep writes a `read` receipt for a stopped seat's mail, but it is not the seat's
  // own read: the address never saw the body, and nothing may report `delivered (read)` for it.
  // `leadAckReceiptAt` is the predicate that sees the same file as a clearance instead.
  if (status === 'read' && isLeadAckReadBy(payload.read_by)) return false;
  if (brief !== undefined) {
    if (payload.incarnation !== brief.incarnation) return false;
    if (payload.brief_sha256 !== brief.sha256) return false;
    if (payload.brief_epoch !== brief.epoch) return false;
  }
  if (stamp !== null && keyPrint !== '') {
    if (receiptStampCache.size >= RECEIPT_STAMP_CACHE_LIMIT) receiptStampCache.clear();
    if (rootIdentity !== null) receiptStampCache.set(path, { stamp, scope, payloadRoot: payload.root });
  }
  return true;
}

/**
 * The message's status, derived from the receipts beside it and moving forward only: the highest
 * receipt that verifies stands, and no file present is `sent`. A status is never edited onto the
 * record itself. `brief` narrows a brief's receipt to the claim it was served under.
 */
export function statusOf(dropDir: string, id: string, context: StatusContext, key: KeyObject, brief?: BriefBinding): MessageStatus {
  let status: MessageStatus = 'sent';
  for (const candidate of RECEIPT_STATUSES) {
    if (receiptHolds(receiptFile(dropDir, id, candidate), id, candidate, context, key, brief)) status = candidate;
  }
  return status;
}

/**
 * Whether a message has been read: a signed `read` or `replied` receipt verifies for it. Statuses
 * move forward only, so a reply counts as the read that came before it. This is the one answer the
 * inbox, `team drops` and the watch give — a file at a receipt's name that the message key did not
 * sign, or one that names another message, seat, checkout or session, proves nothing. Only the
 * two names that answer are looked at: the other receipts cannot make a message read, and a
 * reader that asks only this question does not stat them.
 */
export function isRead(dropDir: string, id: string, context: StatusContext, key: KeyObject, brief?: BriefBinding): boolean {
  // E7b: a record that has a delivery history was handed out as a stamped copy, so the strict rule
  // decides (only the recipient's confirmation settles it). The history folder is looked at, never
  // read, and no record body is read: the hot listing stays body-free.
  if (brief === undefined && hasDeliveryHistory(dropDir, id)) return stampedSettled(dropDir, id, context, key);
  // An unconfirmed copy's read (`read_by: copy`) settles nothing; the acknowledgement note does.
  const readName = receiptFile(dropDir, id, 'read');
  if (receiptHolds(readName, id, 'read', context, key, brief)) {
    if (!copyReceipt(readName, id, context, key, brief)) return true;
    const note = ackedFile(dropDir, id);
    if (heldAt(note).kind === 'file') {
      const acked = readVerifiedReceipt(note, id, 'read', context, key, brief);
      if (acked !== null && acked.payload.read_by === 'ack') return true;
    }
    return receiptHolds(receiptFile(dropDir, id, 'replied'), id, 'replied', context, key, brief);
  }
  const note = ackedFile(dropDir, id);
  if (heldAt(note).kind === 'file') {
    const acked = readVerifiedReceipt(note, id, 'read', context, key, brief);
    if (acked !== null && acked.payload.read_by === 'ack') return true;
  }
  return receiptHolds(receiptFile(dropDir, id, 'replied'), id, 'replied', context, key, brief);
}

/**
 * The signed prefix on the `read_by` of the receipt `team ack --seat <seat> --older-than <dur>`
 * writes: a lead or the owner clearing a stopped or retired seat's stale mail. The actor after the
 * prefix is `owner` or the lead seat's name, as the caller was judged.
 */
export const LEAD_ACK_PREFIX = 'lead-ack:';

/** Whether a receipt's `read_by` names a lead's clearance rather than a reader's own read. */
export function isLeadAckReadBy(readBy: string | undefined): boolean {
  return typeof readBy === 'string' && readBy.startsWith(LEAD_ACK_PREFIX) && readBy.length > LEAD_ACK_PREFIX.length;
}

/** Who cleared the message, when the receipt is a lead's: `owner` or the lead seat's name. */
export function leadAckActorOf(readBy: string | undefined): string | null {
  return isLeadAckReadBy(readBy) ? (readBy as string).slice(LEAD_ACK_PREFIX.length) : null;
}

/**
 * The signed receipt at `path` when it verifies for this message, status and context, with the
 * same checks `receiptHolds` makes — id, status, addressee, checkout and session, and the claim
 * binding when one is given — but read for what it says rather than reduced to a yes. A lead-ack
 * receipt is not excluded here: this is how its payload is read back.
 */
export function readVerifiedReceipt(
  path: string,
  id: string,
  status: ReceiptStatus,
  context: StatusContext,
  key: KeyObject,
  brief?: BriefBinding,
): SignedReceipt | null {
  return fallbackSync('receipts', () => readVerifiedReceiptInner(path, id, status, context, key, brief));
}
function readVerifiedReceiptInner(
  path: string,
  id: string,
  status: ReceiptStatus,
  context: StatusContext,
  key: KeyObject,
  brief?: BriefBinding,
): SignedReceipt | null {
  if (heldAt(path).kind !== 'file') return null;
  const text = readNoFollow(path);
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = fallbackParse(text);
  } catch {
    return null;
  }
  const auth = receiptAuthOf(parsed, key);
  if (auth.kind !== 'ok') return null;
  const payload = auth.value.payload;
  if (payload.id !== id || payload.status !== status) return null;
  if (payload.to !== context.to || payload.session !== context.session) return null;
  if (!sameFolder(payload.root, context.root)) return null;
  if (brief !== undefined) {
    if (payload.incarnation !== brief.incarnation) return null;
    if (payload.brief_sha256 !== brief.sha256) return null;
    if (payload.brief_epoch !== brief.epoch) return null;
  }
  return auth.value;
}

/** The team file's seat name (`SEAT_NAME`), at most 64 characters. A longer or looser word is not shown. */
const SHOWN_SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Words this build writes on `read_by` that are not themselves seat names. */
const KNOWN_READER = new Set(['ack', 'answered-by-send', 'carrier', 'channel', 'copy', 'reply']);

/** Role words a receipt must not print. The shared message key can sign any of them, and none is
 *  a claim that the owner, the lead, or the orchestrator read the message. */
const UNNAMED_READER = new Set(['owner', 'lead', 'orchestrator']);

/** How many characters of an id the sentence keeps. The rest is marked cut, as a reported reason is. */
const SHOWN_ID_CAP = 200;

/** One ISO-8601 UTC instant: a real calendar date, a clock time to the second, an optional
 *  fraction, and `Z`. `Date.parse` reads prose and rolls February 30 forward, so a time that is
 *  not this shape is left out of the sentence rather than printed. */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function isoInstantOk(text: string): boolean {
  const match = ISO_INSTANT.exec(text);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] === undefined ? 0 : Number(match[7].padEnd(3, '0'));
  const at = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const back = new Date(at);
  return back.getUTCFullYear() === year && back.getUTCMonth() === month - 1 && back.getUTCDate() === day
    && back.getUTCHours() === hour && back.getUTCMinutes() === minute && back.getUTCSeconds() === second;
}

/** A name the sentence may print as a seat: it is on this team's list, it fits the seat-name
 *  rule, and it is not a role word. */
function namedSeat(name: string, seats: ReadonlySet<string>): boolean {
  return !UNNAMED_READER.has(name) && SHOWN_SEAT.test(name) && seats.has(name);
}

/** The reader the sentence may name. A bare seat is named only when this team lists it. A known
 *  word stays. A `lead-ack:<seat>` clearance keeps its documented form, including `lead-ack:owner`,
 *  when the actor fits the seat-name rule: that word is the clearance, and the shared key cannot
 *  tell a forged owner clearance from the real one. Anything else, including a bare `owner`,
 *  `lead` or `orchestrator`, is `unknown`. */
function shownReader(readBy: string | undefined, seats: ReadonlySet<string>): string {
  if (readBy === undefined || readBy === '') return 'read';
  if (KNOWN_READER.has(readBy)) return readBy;
  if (readBy.startsWith(LEAD_ACK_PREFIX)) {
    const actor = readBy.slice(LEAD_ACK_PREFIX.length);
    return SHOWN_SEAT.test(actor) ? readBy : 'unknown';
  }
  return namedSeat(readBy, seats) ? readBy : 'unknown';
}

/** DEL, C1, the Unicode line and paragraph separators, and the bidi controls. The same set a
 *  reported reason escapes inside its quotes. */
function hiddenCode(code: number): boolean {
  if (code === 0x7f) return true;
  if (code >= 0x80 && code <= 0x9f) return true;
  if (code === 0x2028 || code === 0x2029) return true;
  if (code === 0x61c || code === 0x200e || code === 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  return false;
}

function escapeCode(code: number): string {
  const hex = code.toString(16);
  return code <= 0xffff ? `\\u${hex.padStart(4, '0')}` : `\\u{${hex}}`;
}

/** The id as one token: quotes and backslashes are escaped, and a control, line separator, bidi
 *  control or format character is a `\\u` escape. A long id is cut at {@link SHOWN_ID_CAP} code
 *  points, with ` [cut]` after the kept text. A clean message id is unchanged. */
function shownId(id: string): string {
  const points = Array.from(id);
  const cut = points.length > SHOWN_ID_CAP;
  const kept = (cut ? points.slice(0, SHOWN_ID_CAP) : points).join('');
  let out = '';
  for (const char of kept) {
    const code = char.codePointAt(0)!;
    if (char === '"' || char === '\\') {
      out += `\\${char}`;
      continue;
    }
    if (code <= 0x1f || hiddenCode(code) || /\p{Cf}/u.test(char)) {
      out += escapeCode(code);
      continue;
    }
    out += char;
  }
  return cut ? `${out} [cut]` : out;
}

/** The line a later read says for an id a receipt already settled. The time is printed only when
 *  it is an ISO instant. The reader is a known word or one of `seats`; a receipt that names no
 *  reader says `read`, and any other word says `unknown`. */
export function alreadyReadSentence(id: string, at: string, readBy: string | undefined, seats: readonly string[]): string {
  const when = isoInstantOk(at) ? ` at ${at}` : '';
  return `${shownId(id)}: already read${when} (${shownReader(readBy, new Set(seats))})`;
}

/** The verifying read or replied receipt beside this id, when one settles it. A lead clearance
 *  is included: its `read_by` is the word the sentence prints. */
export function settledReadOf(
  dropDir: string,
  id: string,
  context: StatusContext,
  key: KeyObject,
  brief?: BriefBinding,
): { at: string; readBy: string | undefined } | null {
  const read = readVerifiedReceipt(receiptFile(dropDir, id, 'read'), id, 'read', context, key, brief);
  if (read !== null) return { at: read.payload.at, readBy: read.payload.read_by };
  const replied = readVerifiedReceipt(receiptFile(dropDir, id, 'replied'), id, 'replied', context, key, brief);
  if (replied !== null) return { at: replied.payload.at, readBy: replied.payload.read_by };
  return null;
}

/**
 * The clearance a lead's sweep left beside this message, or null: the signed `read` receipt at
 * the message's own receipt name, verifying for this message and inbox, whose `read_by` names
 * `lead-ack:<actor>`. This is not the seat's read — `isRead` and `statusOf` never count it — but
 * it settles the message: the unread listings skip it and the watch stops retrying it.
 *
 * The signature proves the receipt came from this checkout, never which seat wrote it: the
 * message key is per home, shared by every seat that serves the checkout. A clearance therefore
 * settles only when its actor is the owner, or the seat this call site resolved as the team's
 * lead (`context.lead`, the team file's `coordinator`). A context with no lead — a reader that
 * did not load the team — settles no seat-named clearance at all, so a receipt any seat can sign
 * cannot clear mail in the lead's name alone. The residual is the owner's name itself: a forged
 * `lead-ack:owner` is indistinguishable under the shared key, and closing that needs per-seat
 * keys or daemon-issued receipts.
 */
export function leadAckReceiptAt(
  dropDir: string,
  id: string,
  context: StatusContext,
  key: KeyObject,
): { by: string; at: string; payload: ReceiptPayload } | null {
  // The one clearance lookup, in both places a clearance is kept: the read receipt itself, and
  // the clearance note written when a copy's receipt already held the read name.
  for (const path of [receiptFile(dropDir, id, 'read'), clearedFile(dropDir, id)]) {
    const verified = readVerifiedReceipt(path, id, 'read', context, key);
    if (verified === null) continue;
    // The clearance note counts only beside the committed ack note it was written with: the same
    // time, and the `ack` word. A note alone is an intent that never committed.
    if (path !== receiptFile(dropDir, id, 'read')) {
      const ack = readVerifiedReceipt(ackedFile(dropDir, id), id, 'read', context, key);
      if (ack === null || ack.payload.read_by !== 'ack' || ack.payload.at !== verified.payload.at) continue;
    }
    const by = leadAckActorOf(verified.payload.read_by);
    if (by === null) continue;
    if (by !== 'owner' && (context.lead === undefined || by !== context.lead)) continue;
    return { by, at: verified.payload.at, payload: verified.payload };
  }
  return null;
}

/**
 * Whether this message is settled for the seat: the seat read it, or a lead cleared it. Only the
 * ordinary unread questions ask this — what still waits, what the watch should retry. A brief's
 * read passes `brief`, and a lead-ack never counts for one: the launch's own delivery is read
 * only by the seat it was written for.
 */
export function isReadOrCleared(
  dropDir: string,
  id: string,
  context: StatusContext,
  key: KeyObject,
  brief?: BriefBinding,
): boolean {
  return isRead(dropDir, id, context, key, brief)
    || (brief === undefined && leadAckReceiptAt(dropDir, id, context, key) !== null);
}

/**
 * Writes one status receipt beside its message. Receipts are write-once: a signed receipt that
 * verifies for this message and its context — id, status, seat, checkout and session, the same
 * test `receiptHolds` makes — is left as the read that happened first, and is never rewritten.
 * A regular file at the name that does not verify for this message proves nothing — unsigned,
 * unreadable, another message's, another seat's, session's or checkout's — so the signed receipt
 * replaces it; otherwise a planted or stale file could keep the status at `sent` forever. A name
 * held by a link, a folder or a FIFO is refused and never replaced: writing there would either
 * follow it or take a name this key does not own, and the inbox refuses the same path before it
 * calls here. Every status has its own name, so a later writer can never overwrite a receipt with
 * a lower status: a second reader of a message that was already read, or answered, adds nothing
 * and the derived status never moves backward. `brief` is passed only for a brief's read: the
 * receipt then counts only when it was written under the same claim, and a regular file at the
 * name that verifies for the message but not for this claim is refused rather than replaced —
 * the name is occupied by a read of another delivery, and only the rollout's recovery may move
 * past it.
 */
export function writeReceipt(dropDir: string, receipt: SignedReceipt, home: string, brief?: BriefBinding): RecordWrite {
  hostedCommit('writeReceipt');
  const id = receipt.payload.id;
  const status = receipt.payload.status;
  if (!recordNameOk(id)) return { ok: false, reason: 'the receipt id cannot be a file name' };
  const path = receiptFile(dropDir, id, status);
  const held = heldAt(path);
  if (held.kind !== 'missing' && held.kind !== 'file') {
    return { ok: false, reason: 'the receipt path is held by something that is not a file' };
  }
  const closeRead = (): void => {
    if ((status === 'read' || status === 'replied') && verifiedWakeRead({ home, root: receipt.payload.root,
      session: receipt.payload.session, seat: receipt.payload.to, id }, dropDir)) {
      closeWakeDeliveryAfterRead(receipt.payload.root, receipt.payload.session, receipt.payload.to, id);
    }
  };
  if (receivedAt(path, receipt, home, brief)) { closeRead(); return { ok: true, path, existing: true }; }
  if (brief !== undefined && held.kind === 'file') {
    return { ok: false, reason: 'the read receipt name is held by a file that does not verify for this brief' };
  }
  try {
    dropMessage(besideRecord(dropDir, id, path), `${id}.${status}.json`, `${JSON.stringify(receipt, null, 2)}\n`);
  } catch {
    return { ok: false, reason: 'the receipt could not be written' };
  }
  closeRead();
  return { ok: true, path };
}

/** Whether the file at a receipt's name already is the receipt about to be written: it verifies
 *  with this checkout's message key for this message, status, seat, checkout and session — and,
 *  for a brief, for this claim. A link is not a file and never verifies; a regular file naming
 *  anything else proves nothing for this receipt and is replaced, except where a brief's claim
 *  makes the name occupied. */
function receivedAt(path: string, receipt: SignedReceipt, home: string, brief?: BriefBinding): boolean {
  const key = messageKeyState(home);
  if (key.kind !== 'key') return false;
  const { id, status, to, root, session } = receipt.payload;
  return receiptHolds(path, id, status, { to, root, session }, key.key, brief);
}

/**
 * Writes a thread's close beside the record it answers. Also write-once: a close already at the
 * path is left untouched, and a second close is not a new fact — the first side that closed the
 * thread is the one that stands.
 */
export function writeClose(dropDir: string, close: SignedClose): RecordWrite {
  hostedCommit('writeClose');
  const id = close.payload.id;
  if (!recordNameOk(id)) return { ok: false, reason: 'the close id cannot be a file name' };
  const path = closeFile(dropDir, id);
  if (heldAt(path).kind !== 'missing') return { ok: true, path, existing: true };
  try {
    dropMessage(besideRecord(dropDir, id, path), `${id}.closed.json`, `${JSON.stringify(close, null, 2)}\n`);
  } catch {
    return { ok: false, reason: 'the close could not be written' };
  }
  return { ok: true, path };
}
