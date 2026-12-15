// `team reply`: answers the sender of one message record, on its thread.
//
// Draft 3 §3.4: a reply is a message record like any other — written into the folder of the seat
// it answers, signed with the checkout's message key, carrying `thread` (its first message's id)
// and `in_reply_to` (the record it answers). It goes to the sender of the record it answers,
// never to a third seat, and admission judges the pair exactly as a send's, with the reply rule
// (draft 3 §7, `reply-on-open-thread`) asked last: a reply is admitted while its thread is open,
// even between seats no other rule pairs. A seat's answer to the entity's main orchestrator is
// the one reply that reach itself admits: bound to the record the orchestrator
// sent to this seat and to the thread that orchestrator opened, gated by the reach's own setting,
// and never a new thread of the seat's own.
//
// The folder is the one that seat's own reader scans. A seat name is shared by teams, so the name
// alone cannot place the reply: the registry id on the answered record does, and a sender of
// another team is answered into that team's tree, bound to that team's root and session.
//
// §3.5: a thread ends on `team reply --close` or when `thread-ttl` passes with no record; a reply
// on a closed thread opens a new one that cites it — its `in_reply_to` names the record it
// answers, and its `thread` is its own id. `--close` writes a signed sidecar beside the record it
// answers, `<id>.closed.json`, which every later reply reads first. `thread-cap` ends an exchange
// nobody closes.
//
// The record this command answers must be one this checkout's session holds for the caller: it is
// found by its id in the transport tree `<root>/.agents/send-drops/<session>/<seat>/<id>`, must
// verify against the message key, must name the caller as its recipient, and must sit in that
// recipient's folder. A message of an earlier build — `.agents/messages/<seat>/<id>.json` —
// carries no thread and is read, never answered.
//
// The record is written into the target's folder exactly as it always was, and then carried
// through the receiving seat's own cascade, as a send of it would be (`walkReplyDelivery`): its
// channel-class legs, its sender-posted webhook, the profile-gated typed wake, and the bus inbox
// under all three. The report names the leg that took the answer; `delivered (drop)` is claimed
// only after the written record passes the checks that seat's own readers make
// (`landsWhereRead`), and a write that cannot be confirmed says where it wrote and that the
// reader was not confirmed. The reply rules themselves — who may answer, the thread, and the
// read an answer marks — are decided before the walk and are untouched by it.
import { maybeRouteReplyViaTalky } from '../send/talky-route.ts';
import { withSignedIdentity } from '../comms/identity.ts';
import { hostedFallbackPoint } from '../host/request-scope.ts';
import { appendDeliverySync } from '../queue/append.ts';
import { queueLog } from '../queue/log.ts';
import { relayIfConfined } from '../send/confined-outbox.ts';
import { randomUUID, type KeyObject } from 'node:crypto';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { readArgs } from '../args.ts';
import { raiseRefusalEvent } from '../bus/refusals.ts';
import { ensureClientInbox, scanClientInbox, writeClientInboxFile } from '../client/inbox.ts';
import { resolveBundleSendTarget } from '../client/bundles.ts';
import { activeClientGrant, activeClientUpGrant, clientAdmission, readClientThreadGrant, resolveEntityCoordinator, withClientGrantLock } from '../client/records.ts';
import { generalGrantPath, opsCover, readGeneralGrant } from '../client/general-grant.ts';
import { callerOf, callerVerdict, describeCaller, detachedRefusal, judgeCallerIn, logTag, standingOf, walkCaller, type Caller } from '../caller.ts';
import { projectIdOfTeam } from '../dev_mode.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { temporarySeatLike } from '../state.ts';
import type { Command, Io } from '../io.ts';
import { acquireSeatLock, holderText } from '../launch/seat-lock.ts';
import { logLine } from '../log.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { contextLine, hasJsonFlag, refuse, writeJson } from '../output/index.ts';
import { eventThresholdsInForce, type EventThresholds } from '../policy/index.ts';
import { resolveOwnerReplyTo } from '../policy/owner-reply.ts';
import { findAgent, getAgent } from '../registry/agents.ts';
import { findTeam, teamIdOf } from '../registry/teams.ts';
import { sayThreshold } from '../settings/inherit.ts';
import { MAIN_ORCHESTRATOR_REPLY_RULE, REMOTE_MAIN_FROM, senderHeader } from '../send/admit.ts';
import { systemOwnerSeatKeyStore } from '../client/owner-seat.ts';
import { queueMainMessage } from '../remote-main/outbox.ts';
import { REMOTE_LEAD_RULE } from '../remote-main/lead-origin.ts';
import { localLeadSigner } from '../remote-main/lead-client.ts';
import { splitUnqualifiedSeatAddress as splitSeatAddress, verifyRemoteMain } from '../remote-main/record.ts';
import { readPulledOrigin, REMOTE_PULL_RULE } from '../remote-main/pull.ts';
import { placedEntityMain, placedProjectGrandOrchestrator, realRemoteMainRun, reportRemote } from '../remote-main/route.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';

function temporarySeatOf(dir: string, team: TeamFile, seatName: string, session = team.session): Seat | undefined {
  const like = temporarySeatLike(dir, session, seatName);
  if (like === null) return undefined;
  const template = team.seats.find((one) => one.name === like);
  if (template === undefined) return undefined;
  return { ...template, name: seatName, stopped: false };
}
import { namingFor } from '../send/names.ts';
import { appendHistory } from '../send/history.ts';
import { resolveTarget, type Target } from '../send/resolve.ts';
import {
  CLIENT_REPLY_RULE,
  closeFile,
  readClose,
  readRecord,
  recordFile,
  recordAuthOfSealed,
  recordNameOk,
  isRecordSidecarName,
  sealedOfRecord,
  signClose,
  signReceiptPayload,
  signRecord,
  verifyClose,
  verifyRecord,
  writeClose,
  writeReceipt,
  writeRecord,
  stampedPayload,
  type ClosePayload,
  type RecordPayload,
  type SignedRecord,
} from '../send/record.ts';
import { messageKeyOf, messageKeyState } from '../store/keys.ts';
import { publishRecordRead } from '../send/read-receipt.ts';
import { recordDir } from './messages.ts';
import { reportedConversationProblem, admissionOf, realHost as realSendHost, sealDropTree, senderIdOf, walkReplyDelivery, type SendHost } from './send.ts';
import { seatDropDir, seatListingDirs, sessionMailDir } from '../queue/mail-tree.ts';
import { liveRecordPath } from '../send/drop-folder.ts';

export const USAGE = `Usage: team reply <id> [<text>] [--close] [--json]
       team reply <id> --close

Replies to the sender of the message record <id>, or closes its thread.
A reply is a signed record in the sender's folder, on the same thread; it is
admitted while the thread is open. --close ends the thread, and a later reply
opens a new one that cites the closed thread's last record.

Exits 0 when the reply or the close is written, 1 when the reply is refused or no
record holds <id>, 2 when the invocation or the team file can't be read.
`;

export type ReplyHost = {
  /** Trusted inline entry used by the seat-bound MCP server, never parsed as CLI options. */
  inlineMessage?: string;
  home: string;
  now: () => Date;
  /** The id a reply record is written under; the real host mints a UUID, a test pins one. */
  newId?: () => string;
  /** The delivery host the answer's own walk reads its settings, panes and routes through. The
   *  real host binds the send's; a test hands the walk a fake, and an absent one leaves the
   *  answer the record alone, exactly as a reply was before the walk existed. */
  send?: SendHost;

};

export const realHost: ReplyHost = { home: homedir(), now: () => new Date(), send: realSendHost };

const reply: Command = (argv, io) => runReply(argv, io, realHost);
export default reply;

/** The name shape a seat folder, a record's id and a sidecar's id all share. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** One record this run answers: the folder it was found in, its path, and its envelope. */
export type Found = { seat: string; path: string; record: SignedRecord };

export type Lookup =
  | { kind: 'found'; found: Found }
  | { kind: 'none' }
  | { kind: 'legacy' }
  | { kind: 'refused'; why: string };

/** Whether a thread is open, and what ended it when it is not. */
type ThreadState = { open: boolean; reason: 'close' | 'ttl' | 'cap' | null };

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Two spellings of one folder: the real paths where both can be read, the strings otherwise. */
export function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** The live seat folder, or `archive/<YYYY-MM>` directly under it. A link that resolves outside
 *  that seat, or any other subfolder, is not this mailbox. */
function inOwnMailbox(seatDir: string, folder: string): boolean {
  // E7b revision 3: either of the seat's two folders (src/queue/mail-tree.ts) is its mailbox.
  return seatListingDirs(seatDir).some((dir) => inOneMailbox(dir, folder));
}

function inOneMailbox(seatDir: string, folder: string): boolean {
  let live: string;
  let held: string;
  try {
    live = realpathSync(seatDir);
    held = realpathSync(folder);
  } catch {
    return false;
  }
  if (held === live) return true;
  const tail = relative(live, held);
  const parts = tail.split(sep);
  return parts.length === 2 && parts[0] === 'archive' && /^\d{4}-\d{2}$/.test(parts[1] ?? '');
}

/**
 * Whether the record at `<folder>/<id>` is one the seat's own readers serve: the same checks
 * `team messages` and the seat's inbox server make before a record reaches the screen — the file
 * is named for the id, the payload is bound to this root and session, it is addressed to this
 * seat, and its signature verifies against the checkout's message key. A writer that says a
 * record was delivered asks this before it says so.
 */
export function landsWhereRead(home: string, folder: string, id: string, root: string, session: string, seat: string): boolean {
  let key: KeyObject;
  try {
    key = messageKeyOf(home);
  } catch {
    return false;
  }
  const read = readRecord(liveRecordPath(folder, id), id);
  if (!read.ok || read.record === null) return false;
  const payload = read.record.payload;
  if (payload.to !== seat) return false;
  if (!samePath(payload.root, root)) return false;
  if (payload.session !== session) return false;
  return verifyRecord(read.record, key);
}

/**
 * Every file in the session's transport tree that could be a record, in folder and name order:
 * `<root>/.agents/send-drops/<session>/<seat>/<id>`. The sidecars — a receipt's `<id>.<status>.json`
 * and a close's `<id>.closed.json` — and the watch's `work-<uuid>` nudges are not candidates, and
 * neither is a name a record's id cannot take. The file at a candidate's path may still be
 * anything; `readRecord` decides what it is.
 *
 * `seats` limits the folders read to those the thread can live in — a reply reads its own seat's
 * folder and the answered record's sender's, never every seat's tree. Omitted, every folder is
 * read, which is what a caller that does not know the pair asks for.
 */
function candidatesOf(root: string, session: string, seats?: readonly string[]): { seat: string; path: string }[] {
  const out: { seat: string; path: string }[] = [];
  // E7b revision 3: the session's two trees (src/queue/mail-tree.ts), legacy first.
  for (const tree of ['legacy', 'stamped'] as const) {
    const dir = sessionMailDir(root, session, tree);
    if (!isDir(dir)) continue;
    let names: string[];
    try {
      names = seats === undefined ? readdirSync(dir).sort() : [...new Set(seats)].filter((seat) => NAME.test(seat)).sort();
    } catch {
      if (tree === 'legacy') return [];
      continue;
    }
    for (const seat of names) {
      if (!NAME.test(seat)) continue;
      const seatDir = join(dir, seat);
      if (!isDir(seatDir)) continue;
      let entries: string[];
      try {
        entries = readdirSync(seatDir).sort();
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!NAME.test(name) || isRecordSidecarName(name) || name.startsWith('work-')) continue;
        const path = join(seatDir, name);
        if (isFile(path)) out.push({ seat, path });
      }
    }
  }
  return out;
}

/** Whether the store an earlier build wrote holds this id for any seat of the checkout. */
export function legacyHolds(root: string, id: string): boolean {
  const dir = join(root, '.agents', 'messages');
  if (!isDir(dir)) return false;
  let seats: string[];
  try {
    seats = readdirSync(dir);
  } catch {
    return false;
  }
  return seats.some((seat) => NAME.test(seat) && isFile(join(dir, seat, `${id}.json`)));
}

export const MIN_ID_PREFIX_LEN = 8;

/** The seat folders this session names: a listing of the session's own folder, one entry per
 *  seat, never a listing of the records in them. */
function seatNamesOf(root: string, session: string): string[] {
  // E7b revision 3: a seat with only a stamped folder is a seat of the session too.
  const seats = new Set<string>();
  for (const tree of ['legacy', 'stamped'] as const) {
    const dir = sessionMailDir(root, session, tree);
    if (!isDir(dir)) continue;
    try {
      for (const seat of readdirSync(dir)) if (NAME.test(seat) && isDir(join(dir, seat))) seats.add(seat);
    } catch {
      // A tree that cannot be listed names no seat.
    }
  }
  return [...seats].sort();
}

/** The candidate files named exactly `id` in this session's tree: what a lookup has to weigh,
 *  before any key is read. A name no record can take is not one of them. The lookup is one
 *  `stat` per seat folder — the session's folder lists its seats, not its records — so an id
 *  costs a couple of dozen file tests whatever the tree holds, never a walk of it. */
export function recordHits(root: string, session: string, id: string): { seat: string; path: string }[] {
  // A channel handoff marker is not a record. Naming it points at the signed record beside it,
  // which still has to verify; the marker itself is never read as one. Any other sidecar is
  // not a lookup.
  const emittedSuffix = '.channel-emitted';
  const emitted = id.endsWith(emittedSuffix);
  const looked = emitted ? id.slice(0, -emittedSuffix.length) : id;
  if (!NAME.test(looked) || looked.startsWith('work-')) return [];
  if (!emitted && isRecordSidecarName(id)) return [];
  if (emitted && !NAME.test(id)) return [];
  const hits: { seat: string; path: string }[] = [];
  for (const seat of seatNamesOf(root, session)) {
    const seatDir = seatDropDir(root, session, seat);
    const path = recordFile(seatDir, looked);
    if (emitted) {
      const marker = join(dirname(path), id);
      if (isFile(marker) && isFile(path)) hits.push({ seat, path });
      continue;
    }
    if (isFile(path)) hits.push({ seat, path });
  }
  if (emitted || hits.length > 0 || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(looked)) return hits;
  return candidatesOf(root, session).filter((candidate) => basename(candidate.path).startsWith(id));
}

/**
 * The record the id names, as this checkout's caller may answer it. A file at the id that is not
 * a record, or a record that does not verify, is refused: the id names a message this build
 * cannot trust. A record addressed to another seat, or one sitting outside its own addressee's
 * folder, is refused for the same reason `team messages` shows it as a difference — a copy is
 * not the message.
 */
export function findRecord(hits: { seat: string; path: string }[], root: string, session: string, id: string, me: string, key: KeyObject, liteAnyRecipient = false): Lookup {
  const verified: Found[] = [];
  for (const hit of hits) {
    const hitId = basename(hit.path);
    const read = readRecord(hit.path, hitId);
    if (!read.ok) return { kind: 'refused', why: `record ${hitId} cannot be read: ${read.reason}` };
    if (read.record === null) continue;
    if (!verifyRecord(read.record, key)) {
      // A signature that holds over a record this version cannot read is refused on its own
      // ground: it authenticated, and the refusal is the schema, not the key.
      const auth = recordAuthOfSealed(sealedOfRecord(read.record), key);
      if (auth.kind === 'unsupported') {
        return { kind: 'refused', why: `record ${hitId} is signed, and this version cannot read it: ${auth.reason}` };
      }
      return { kind: 'refused', why: `record ${hitId} does not verify against this message key` };
    }
    verified.push({ seat: hit.seat, path: hit.path, record: read.record });
  }
  if (verified.length === 0) return legacyHolds(root, id) ? { kind: 'legacy' } : { kind: 'none' };
  if (id.length < MIN_ID_PREFIX_LEN && verified.some((found) => found.record.payload.id !== id)) {
    return {
      kind: 'refused',
      why: `record prefix "${id}" is shorter than ${String(MIN_ID_PREFIX_LEN)} characters; pass at least ${String(MIN_ID_PREFIX_LEN)} characters`,
    };
  }
  const mine = liteAnyRecipient ? verified : verified.filter((found) => found.record.payload.to === me);
  if (mine.length === 0) {
    return { kind: 'refused', why: `record ${verified[0]?.record.payload.id ?? id} is addressed to ${verified[0]?.record.payload.to ?? 'nobody'}, not to ${me}` };
  }
  const seated = mine.filter((found) => inOwnMailbox(recordDir(root, session, liteAnyRecipient ? found.record.payload.to : me), dirname(found.path)));
  if (seated.length === 0) {
    return { kind: 'refused', why: `record ${mine[0]?.record.payload.id ?? id} is addressed to ${me}, and it waits in another seat's folder` };
  }
  if (seated.length > 1) {
    const ids = [...new Set(seated.map((found) => found.record.payload.id))].sort();
    if (ids.length > 1) {
      return { kind: 'refused', why: `record prefix "${id}" is ambiguous in ${me}'s mailbox (${ids.join(', ')}); pass a longer prefix` };
    }
    return { kind: 'refused', why: `two records hold the id ${id}` };
  }
  const found = seated[0] as Found;
  return { kind: 'found', found };
}

/**
 * Whether the thread is open, from the records on it and the closes beside them: an exchange
 * nobody closed, whose newest record is younger than the shipping `thread-ttl`, with fewer than
 * `thread-cap` records on it. A close outranks the clock, and the clock outranks the cap, so the
 * reason is the first fact that ended the thread. A record or close that does not verify changes
 * nothing, exactly as it changes no status.
 *
 * `seats` are the folders the thread's records can live in — the reply's own seat and the sender
 * it answers. A thread is a pairwise exchange, so reading those two folders is the whole thread,
 * and a reply on a large tree no longer reads every seat's records to find it.
 */
function threadStateOf(
  root: string,
  session: string,
  thread: string,
  key: KeyObject,
  now: Date,
  thresholds: Pick<EventThresholds, 'thread_ttl_seconds' | 'thread_cap'>,
  /** Records on the thread that live outside the seat folders — the verified replies in a
   *  client's inbox. The seat path passes none and reads exactly as before. */
  extra: readonly { at: string }[] = [],
  /** The seat folders the thread's records live in; omitted, every folder of the session. */
  seats?: readonly string[],
): ThreadState {
  let count = 0;
  let latest = 0;
  let closed = false;
  for (const candidate of candidatesOf(root, session, seats)) {
    const read = readRecord(candidate.path);
    if (!read.ok || read.record === null) continue;
    const payload = read.record.payload;
    if (payload.thread !== thread) continue;
    if (payload.session !== session || !samePath(payload.root, root)) continue;
    if (!verifyRecord(read.record, key)) continue;
    count += 1;
    const at = Date.parse(payload.at);
    if (Number.isFinite(at) && at > latest) latest = at;
    const readCloseSidecar = readClose(closeFile(dirname(candidate.path), payload.id), payload.id);
    if (!readCloseSidecar.ok || readCloseSidecar.close === null) continue;
    const close = readCloseSidecar.close;
    if (close.payload.thread !== thread) continue;
    if (close.payload.session !== session || !samePath(close.payload.root, root)) continue;
    if (verifyClose(close, key)) closed = true;
  }
  for (const record of extra) {
    count += 1;
    const at = Date.parse(record.at);
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  if (closed) return { open: false, reason: 'close' };
  if (latest > 0 && now.getTime() - latest >= thresholds.thread_ttl_seconds * 1_000) {
    return { open: false, reason: 'ttl' };
  }
  if (count >= thresholds.thread_cap) return { open: false, reason: 'cap' };
  return { open: true, reason: null };
}

/** Why a thread that is not open cannot be closed, in the thread's own terms. */
function closedWords(
  thread: string,
  reason: NonNullable<ThreadState['reason']>,
  thresholds: Pick<EventThresholds, 'thread_ttl_seconds' | 'thread_cap'>,
): string {
  if (reason === 'ttl') {
    return `the thread ${thread} ended: no record on it for ${sayThreshold(thresholds.thread_ttl_seconds)}`;
  }
  if (reason === 'cap') return `the thread ${thread} ended at its ${String(thresholds.thread_cap)}-record cap`;
  return `the thread ${thread} is already closed`;
}

/** One refusal, under `reply.refused`. Exit 1, always. */
function refused(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'reply', { id: 'reply.refused', message, repair: null });
  return 1; // exit: reply.refused
}

/** A refusal on a thread an external client opened: its own id, so a seat and a client thread
 *  never read as the same refusal. Exit 1, always. */
function clientRefused(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'reply', { id: 'reply.client-refused', message, repair: null });
  return 1; // exit: reply.client-refused
}

/** A team file this run cannot read: nothing is wrong with the pair, the run can't start.
 *  Exit 2, always. */
function configuration(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'reply', { id: 'reply.configuration', message, repair: null });
  return 2; // exit: reply.configuration
}

/** The invocation cannot be read. Exit 2, always. */
function usage(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'reply', { id: 'reply.usage', message, repair: null, usage: USAGE });
  return 2; // exit: reply.usage
}

/** The one written answer: the `team.reply` document under `--json`, the context line and the one
 *  line otherwise. `reply.replied` is this command's only written outcome, close and reply both:
 *  exit 0, always, from this one site. */
function written(io: Io, json: boolean, doc: Record<string, unknown>, line: string): number {
  if (json) writeJson(io, 'team.reply', doc);
  else io.stdout(line);
  return 0; // exit: reply.replied
}

/** The seats a file declares, in its own order, for a refusal naming them. */
function seatList(team: TeamFile): string {
  return team.seats.map((seat) => seat.name).join(', ');
}

/** Raises the owner's `security.refused` for a denied identity or admission: the rule, the
 *  caller's seat, the seat it addressed and the folder the call stood in — never the message. */
export function raiseSecurityRefusal(
  team: TeamFile,
  root: string,
  home: string,
  dir: string,
  caller: Caller,
  rule: 'placement' | 'admission',
  target: string | null,
  now: Date,
): void {
  raiseRefusalEvent({
    project: team.project,
    root,
    home,
    session: team.session,
    kind: 'security.refused',
    rule,
    object: {
      ...(target === null ? {} : { id: target }),
      ...(caller.kind === 'seat' ? { seat: caller.name } : caller.kind === 'owner' ? { seat: 'owner' } : {}),
      path: dir,
    },
    now,
  });
}

export async function runReply(argv: string[], io: Io, host: ReplyHost): Promise<number> {
  const talkyResult = await maybeRouteReplyViaTalky(argv, io, host.home);
  if (talkyResult !== null) return talkyResult;
  // A seat its sandbox confines cannot write the sender's drop: its outbox carries the reply.
  const relayed = await relayIfConfined('reply', argv, io);
  if (relayed !== null) return relayed;
  // Raw argv, before the parser: `--nope --json` must still answer with the structured document.
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, [], ['close', 'json']);
  if (args.error) return usage(io, json, args.error);
  const id = args.rest[0];
  const close = args.flags.has('close');
  if (id === undefined) return usage(io, json, '<id> is required');
  if (!recordNameOk(id)) return usage(io, json, `"${id}" is not a record id`);
  if (close && args.rest.length > 1) return usage(io, json, '--close takes no text');
  const text = host.inlineMessage ?? args.rest.slice(1).join(' ');
  if (!close && text.trim() === '') return usage(io, json, 'a reply text is required');

  // The walk decides the one detached refusal — the owner with no terminal. It places a caller
  // under herdr as `unplaced` without reading a session, so it must never decide who may reply:
  // the owner-or-seat admission is judged below, on the caller placed in the team's own session,
  // exactly as `team send` places it (src/commands/send.ts).
  const walked = walkCaller(io);
  const detached = detachedRefusal(walked, { who: 'the owner or a seat of this team', where: 'a terminal outside herdr or its own pane' });
  if (detached !== undefined) return refused(io, json, detached);

  const loaded = readTeamConfigForMail(io.cwd, { home: host.home });
  if (!loaded.ok) {
    const message = loaded.errors.map((problem) => (problem.line ? `line ${problem.line}: ${problem.message}` : problem.message)).join('; ');
    return configuration(io, json, message || 'the team file cannot be read');
  }
  const { team, root } = loaded;
  const dir = dirname(loaded.path);
  const session = team.session;
  const fileTeamId = teamIdOf(root);
  const judged = judgeCallerIn(io, dir, team);
  const who = logTag(judged.caller);
  const standing = standingOf(dir, judged.session, judged.caller);
  // Every check below judges the caller placed in the session judged — the file's own, or the
  // state session this caller stands in. `placeCaller` records the session it was asked about,
  // and `callerVerdict` and the admission's placement check both refuse a seat that carries
  // none: the same reading `team send` judges, so a seat replying from its own pane is that seat
  // and not "a caller of another session". A caller a test hands in is itself; its session is
  // the one the scenes pin.
  const placed = judged.caller;
  const liteReply = isLite({ home: host.home, root, env: io.env, team });
  if (liteReply) noteLiteOnce({ home: host.home, root, env: io.env, team }, io);
  const liteUnplaced = liteReply && placed.kind !== 'owner' && placed.kind !== 'seat';
  if (placed.kind !== 'owner' && placed.kind !== 'seat' && !liteReply) {
    return refused(io, json, `only the owner or a seat of this team replies; this call is ${describeCaller(placed)}`);
  }
  const me = placed.kind === 'seat' ? placed.name : 'owner';

  // The id is looked up before the key is read: a name nothing holds needs no key to say so, and
  // a machine that never sent or read a record still gets the honest refusal rather than a
  // message-key complaint about a lookup that had nothing to verify.
  const hits = recordHits(root, session, id);
  if (hits.length === 0) {
    if (legacyHolds(root, id)) {
      return refused(io, json, `the message ${id} was written by an earlier build and has no thread; it is read, not answered`);
    }
    if (id.length < MIN_ID_PREFIX_LEN) {
      return refused(io, json, `record prefix "${id}" is shorter than ${String(MIN_ID_PREFIX_LEN)} characters; pass at least ${String(MIN_ID_PREFIX_LEN)} characters`);
    }
    return refused(io, json, `no record named ${id} waits in this project's session "${session}"`);
  }

  const keyState = messageKeyState(host.home);
  if (keyState.kind !== 'key') return refused(io, json, 'no message key; nothing was written');
  const key = keyState.key;

  const lookup = findRecord(hits, root, session, id, me, key, liteUnplaced);
  if (lookup.kind === 'none') {
    return refused(io, json, `no record named ${id} waits in this project's session "${session}"`);
  }
  if (lookup.kind === 'legacy') {
    return refused(io, json, `the message ${id} was written by an earlier build and has no thread; it is read, not answered`);
  }
  if (lookup.kind === 'refused') return refused(io, json, lookup.why);
  const found = lookup.found;
  const answered = found.record.payload;

  // A record a client wrote is answered under the client thread's own id in every refusal; the
  // binding checks below are the first place the two paths differ, so they pick their id here.
  const clientThread = answered.from_client !== undefined;
  if (answered.session !== session) {
    const why = `record ${id} is bound to session "${answered.session}", not to "${session}"`;
    return clientThread ? clientRefused(io, json, why) : refused(io, json, why);
  }
  if (!samePath(answered.root, root)) {
    const why = `record ${id} is bound to another checkout`;
    return clientThread ? clientRefused(io, json, why) : refused(io, json, why);
  }

  // A message pulled from a team on another machine of the entity: the answer goes back
  // over ssh, as one `team remote-main reply` on that machine, which admits it by its own record.
  // Only the placed entity main orchestrator answers so; the record names where it came from.
  if (answered.rule === REMOTE_PULL_RULE && answered.from_id === null && !close) {
    hostedFallbackPoint('a reply to another machine of the entity runs over the caller\'s own ssh');
    const origin = readPulledOrigin(host.home, answered.id);
    const main = placedEntityMain(host.home, io) ?? placedProjectGrandOrchestrator(host.home, io);
    if (origin === null) return refused(io, json, `record ${id} came from another machine, and where it came from is not recorded here; nothing was sent`);
    const callerMatches = main !== null && main.entity === origin.entity && (
      main.origin !== undefined
        ? origin.toSeat === main.origin.seat && origin.toTeam === main.origin.team && main.origin.seat === me
        : origin.toSeat === undefined && main.seat === me
    );
    if (!callerMatches) {
      return refused(io, json, `record ${id} came from ${origin.seat}@${origin.project} on ${origin.node}; only the addressed orchestrator of entity ${origin.entity} answers it there; this call is ${describeCaller(placed)}; nothing was sent`);
    }
    const machines = resolveAlarmSources(host.home, origin.entity, host.now());
    const machine = machines.ok ? machines.nodes.find((one) => one.node === origin.node) : undefined;
    if (machine === undefined) return refused(io, json, `record ${id} came from machine ${origin.node}, which entity ${origin.entity} no longer lists in alarm-sources; nothing was sent`);
    const ran = (host.send?.remoteRun ?? realRemoteMainRun)(machine.target, [
      'reply', origin.id, '--entity', origin.entity, '--as', `${main.seat}@${main.team}`, '--from-machine', main.machine,
      ...(main.origin === undefined ? [] : ['--for', `${main.origin.seat}@${main.origin.team}`]),
      '--stdin', ...(json ? ['--json'] : []),
    ], text);
    return reportRemote(io, 'reply', origin.node, ran);
  }

  // A message the entity's main orchestrator of another machine sent here: the answer
  // cannot be written into a folder of this machine, so it is kept, signed, in the main
  // orchestrator outbox, which that orchestrator's machine pulls into its mailbox once. Only the
  // seat it was sent to answers it, standing on its own pane, and only while the owner-signed
  // record of this team's entity still verifies.
  if (answered.from === REMOTE_MAIN_FROM && answered.from_id === null && !close) {
    hostedFallbackPoint('a reply to the main orchestrator of another machine is kept in its outbox by the caller\'s own process');
    if (placed.kind !== 'seat' || callerVerdict(placed, me, standing).kind !== 'ok') {
      return refused(io, json, `only the seat this message was sent to answers it, from its own pane; this call is ${describeCaller(placed)}`);
    }
    const entity = team.entity ?? null;
    const record = entity === null ? null : verifyRemoteMain(host.home, entity, host.send?.ownerSeatStore ?? systemOwnerSeatKeyStore(), host.now());
    if (record === null || !record.ok) {
      return refused(io, json, `record ${id} came from the entity's main orchestrator of another machine, and ${record === null ? 'this team names no entity' : record.why}; nothing was written`);
    }
    const replyTarget = answered.remote_reply_to === undefined ? null : splitSeatAddress(answered.remote_reply_to);
    const queued = queueMainMessage(host.home, {
      entity: record.claim.entity, seat: me, project: team.project, body: text, inReplyTo: answered.id, at: host.now().toISOString(),
      ...(replyTarget === null ? {} : { toSeat: replyTarget.seat, toTeam: replyTarget.team }),
      ...(answered.subject === undefined ? {} : { subject: `re: ${answered.subject}` }),
    });
    if (!queued.ok) return refused(io, json, `${queued.why}; nothing was written`);
    const to = replyTarget === null ? `${record.claim.seat}@${record.claim.team}` : `${replyTarget.seat}@${replyTarget.team}`;
    return written(io, json, {
      format: 1, status: 'replied', delivery: 'queued', project: team.project, session, record: queued.id, thread: answered.thread, in_reply_to: answered.id,
      to, machine: record.claim.fromMachine, reply: text, at: host.now().toISOString(),
    }, `${contextLine(team.project, session)}\nreply queued for ${to} on ${record.claim.fromMachine} in the main orchestrator outbox (message ${queued.id}); that machine's alarm pull delivers it\n`);
  }

  // The thread's life and cap are the owner's event thresholds, read from the caller's own chain:
  // the seat placing this call may carry a shorter word than the team. A chain that will not
  // load is the configuration refusal (`reply.configuration`), never a guess at the defaults.
  const seatName = placed.kind === 'seat' ? placed.name : null;
  const seat = seatName === null ? null : (team.seats.find((entry) => entry.name === seatName) ?? null);
  const agentId = seatName === null ? null : (findAgent(host.home, { team: teamIdOf(root), seat: seatName })?.id ?? null);
  const thresholds = eventThresholdsInForce({
    home: host.home,
    entity: team.entity,
    projectId: projectIdOfTeam(host.home, team, root),
    root,
    team,
    agentId,
    seat,
    now: host.now(),
    upToLevel: seatName === null ? 'team' : 'seat',
  });
  if (!thresholds.ok) {
    return configuration(
      io,
      json,
      thresholds.refusals.map((refusal) => refusal.message).join('; ') || 'the event thresholds cannot be read',
    );
  }

  const state = threadStateOf(root, session, answered.thread, key, host.now(), thresholds.thresholds, [], [me, answered.from]);
  const at = host.now().toISOString();
  const startedAt = host.now().getTime();

  if (answered.rule === REMOTE_LEAD_RULE && answered.from_id === null && !close) {
    hostedFallbackPoint('a lead reply to another machine is queued by its host signer');
    if (placed.kind !== 'seat' || callerVerdict(placed, me, standing).kind !== 'ok' || me !== team.orchestrator) {
      return refused(io, json, 'only the placed lead who received this message can reply on the remote lead thread');
    }
    if (state.reason !== null) return refused(io, json, closedWords(answered.thread, state.reason, thresholds.thresholds));
    const signer = host.send?.leadSigner ?? localLeadSigner(host.home);
    if (signer === undefined) return refused(io, json, 'the host lead signer is unavailable');
    const queued = await signer({ kind: 'reply', id: answered.id, body: text });
    if (!queued.ok) return refused(io, json, queued.why);
    const dropDir = recordDir(root, session, me);
    try {
      publishRecordRead({ dropDir, id: answered.id, to: me, root, session, home: host.home, key, at, readBy: 'reply', lead: team.orchestrator });
      writeReceipt(dropDir, signReceiptPayload({ kind: 'receipt', status: 'replied', id: answered.id, to: me, root, session, at }, host.home), host.home);
    } catch { /* the durable queued reply stands even when a local annotation fails */ }
    const to = `${queued.to.seat}@${queued.to.team}`;
    return written(io, json, {
      format: 1, status: 'replied', delivery: 'queued', project: team.project, session, record: queued.id,
      thread: answered.thread, in_reply_to: answered.id, to, machine: queued.to.machine, reply: text, at,
    }, `${contextLine(team.project, session)}\nreply queued for ${to} on ${queued.to.machine} (message ${queued.id})\n`);
  }

  if (close) {
    // Closing is the addressee's own act on its own thread: the standing check every write into
    // a seat's folder asks, and nothing else — no admission, since no message is written.
    if (placed.kind === 'seat' && callerVerdict(placed, me, standing).kind !== 'ok') {
      raiseSecurityRefusal(team, root, host.home, dir, placed, 'placement', null, host.now());
      return refused(io, json, `seat ${me} is not this call on its own pane and session; this call is ${describeCaller(placed)}`);
    }
    if (state.reason !== null) {
      return refused(io, json, `${closedWords(answered.thread, state.reason, thresholds.thresholds)}; nothing was written`);
    }
    const closePayload: ClosePayload = { kind: 'thread-close', id: answered.id, thread: answered.thread, by: me, root, session, at };
    const lockSeat = me;
    const lock = acquireSeatLock(dir, session, lockSeat);
    if (!('release' in lock)) {
      return refused(io, json, `${lockSeat}: another command holds it (${holderText(lock)}); nothing was written`);
    }
    try {
      try {
        sealDropTree(dir, session, lockSeat);
      } catch {
        return refused(io, json, `${lockSeat}: the close could not be written; nothing was written`);
      }
      let signed;
      try {
        signed = signClose(closePayload, host.home);
      } catch {
        return refused(io, json, 'no message key; nothing was written');
      }
      const written = writeClose(recordDir(root, session, lockSeat), signed);
      if (!written.ok) return refused(io, json, `${lockSeat}: the close could not be written (${written.reason}); nothing was written`);
      // A file already at the close's name was not written by this call, and it did not verify:
      // `threadStateOf` reads a verified close, so the thread is still open. Say so instead of
      // printing a close this run did not make.
      if (written.existing === true) return refused(io, json, `${lockSeat}: another close already holds that name and does not verify; nothing was written`);
    } finally {
      lock.release();
    }
    const summary = `${answered.thread}: closed`;
    logLine(dir, 'reply', who, summary, host.now());
    return written(io, json, {
      format: 1,
      status: 'closed',
      action_summary: summary,
      project: team.project,
      session,
      record: null,
      thread: answered.thread,
      in_reply_to: answered.id,
      to: null,
      rule: null,
      reply: null,
      at,
    }, `${contextLine(team.project, session)}\n${summary}\n`);
  }

  // ---- a thread an external client opened ------------------------------------------------
  //
  // The answered record carries `from_client`: the pair is seat -> client, admitted by the
  // thread's originating grant itself. No seat admission rule is consulted, no other grant is
  // scanned for, and a later grant never reauthorizes an old thread. The writer is exactly the
  // recipient the origin grant binds — the one seat and agent a plain grant signs, or the seat
  // the team's registry places for a bundle grant whose signed op list carries `reply` — on an
  // open thread, under the grant lock; the reply lands in that client's own inbox and nowhere
  // else. A plain grant must carry send and messages (`--inbox`); a bundle must carry `reply`.
  // A seat cannot widen either into a conversation, and a client cannot either.
  if (answered.from_client !== undefined) {
    if (placed.kind !== 'seat') {
      return clientRefused(io, json, `a client thread is answered by its recipient seat, not by ${describeCaller(placed)}; nothing was written`);
    }
    if (placed.kind !== 'seat' || callerVerdict(placed, me, standing).kind !== 'ok') {
      raiseSecurityRefusal(team, root, host.home, dir, placed, 'placement', null, host.now());
      return clientRefused(io, json, `seat ${me} is not this call on its own pane and session; this call is ${describeCaller(placed)}`);
    }
    const origin = readClientThreadGrant(host.home, answered.from_client.grant_id, host.now());
    if (!origin.ok) {
      return clientRefused(io, json, `the thread's originating grant ${answered.from_client.grant_id} does not verify in the canonical store: ${origin.why}; nothing was written`);
    }
    if (origin.grant.clientId !== answered.from_client.client_id) {
      return clientRefused(io, json, `this thread names client "${answered.from_client.client_id}" and its grant names "${origin.grant.clientId}"; nothing was written`);
    }
    if (origin.kind !== 'general') {
      const admitted = clientAdmission(host.home, origin.grant.clientId, origin.grant.entity);
      if (!admitted.ok) return clientRefused(io, json, `${admitted.why}; nothing was written`);
    }
    if (origin.kind === 'grant') {
      if (!origin.grant.allowedOps.includes('send') || !origin.grant.allowedOps.includes('messages')) {
        return clientRefused(
          io,
          json,
          `the thread's grant ${origin.grant.grantId} is send-only; only a grant with send and messages opens a client thread a seat may answer. The owner issues a grant with --inbox, and the client starts a new thread; nothing was written`,
        );
      }
    } else if (origin.kind === 'general') {
      if (!opsCover(origin.grant.raw.ops, 'send')) {
        return clientRefused(
          io,
          json,
          `the thread's general grant ${origin.grant.grantId} does not cover send; nothing was written`,
        );
      }
    } else if (!origin.grant.ops.includes('reply')) {
      return clientRefused(
        io,
        json,
        `the thread's bundle grant ${origin.grant.grantId} carries ${origin.grant.ops.join(', ') || 'no op'}, not reply; only a bundle that carries reply admits an answer to the thread it opened. The owner signs a bundle that carries reply, and the client starts a new thread; nothing was written`,
      );
    }
    if (answered.thread !== answered.id) {
      return clientRefused(io, json, `record ${id} answers another record; a client thread is the client's own opening record, and only it is answered; nothing was written`);
    }
    if (answered.to_id === null) {
      return clientRefused(io, json, `record ${id} carries no to_id; the recipient the grant signs cannot be matched to it; nothing was written`);
    }
    // The recipient binding, read the way the origin grant signs it: a plain grant names one seat
    // and agent id; a bundle names a team and the seats its send may reach, and the registry
    // places the seat the record is addressed to. Read again under the grant lock before the
    // write, as every binding that steers a publication is.
    type OriginBinding = { teamId: string; teamRoot: string; session: string; recipientSeat: string; recipientId: string };
    const resolveOriginBinding = (): { ok: true; binding: OriginBinding } | { ok: false; why: string } => {
      if (origin.kind === 'grant') {
        const grant = origin.grant;
        const resolved = resolveEntityCoordinator(host.home, grant.entity, {
          seat: grant.recipientSeat,
          clientId: grant.clientId,
          teamId: grant.teamId,
          ...(grant.team !== undefined ? { team: grant.team } : {}),
        });
        if (!resolved.ok) return { ok: false, why: `the grant's recipient cannot be resolved: ${resolved.why}; nothing was written` };
        const coordinator = resolved.coordinator;
        if (coordinator.teamId !== grant.teamId || coordinator.recipientSeat !== grant.recipientSeat || coordinator.recipientId !== grant.recipientId) {
          return { ok: false, why: `the registry no longer names the team and recipient the grant ${grant.grantId} signs; a changed binding makes the thread unanswerable; nothing was written` };
        }
        return { ok: true, binding: { teamId: coordinator.teamId, teamRoot: coordinator.teamRoot, session: coordinator.session, recipientSeat: grant.recipientSeat, recipientId: grant.recipientId } };
      }
      if (origin.kind === 'general') {
        const teamId = teamIdOf(root);
        const regTeam = findTeam(host.home, teamId);
        if (regTeam === null) return { ok: false, why: `this team (${teamId}) is not registered; nothing was written` };
        const regAgent = findAgent(host.home, { team: teamId, seat: answered.to });
        if (regAgent === null || regAgent.id !== answered.to_id) {
          return { ok: false, why: `the registry no longer names recipient "${answered.to}" (${answered.to_id}) in team ${teamId}; nothing was written` };
        }
        return { ok: true, binding: { teamId, teamRoot: root, session, recipientSeat: answered.to, recipientId: answered.to_id } };
      }
      const grant = origin.grant;
      const resolved = resolveBundleSendTarget(host.home, grant, answered.to);
      if (!resolved.ok) return { ok: false, why: `the bundle grant's recipient cannot be resolved: ${resolved.why}; nothing was written` };
      return {
        ok: true,
        binding: { teamId: resolved.target.teamId, teamRoot: resolved.target.teamRoot, session: resolved.target.session, recipientSeat: resolved.target.recipientSeat, recipientId: resolved.target.recipientId },
      };
    };
    const bound = resolveOriginBinding();
    if (!bound.ok) return clientRefused(io, json, bound.why);
    const binding = bound.binding;
    if (!samePath(binding.teamRoot, root) || binding.session !== session) {
      return clientRefused(io, json, `the grant's recipient lives in another checkout or session than this record; a changed binding makes the thread unanswerable; nothing was written`);
    }
    if (answered.to !== binding.recipientSeat || answered.to_id !== binding.recipientId) {
      raiseSecurityRefusal(team, root, host.home, dir, placed, 'admission', `client:${origin.grant.clientId}`, host.now());
      return clientRefused(io, json, `record ${id} is addressed to "${answered.to}" (${answered.to_id}), not to the recipient the ${origin.kind === 'grant' ? 'grant signs' : 'bundle grant reaches'}, "${binding.recipientSeat}" (${binding.recipientId}); nothing was written`);
    }
    if (me !== binding.recipientSeat) {
      raiseSecurityRefusal(team, root, host.home, dir, placed, 'admission', `client:${origin.grant.clientId}`, host.now());
      return clientRefused(io, json, `seat ${me} is not the recipient of the client thread; only ${binding.recipientSeat} answers it; nothing was written`);
    }
    const agent = findAgent(host.home, { team: binding.teamId, seat: me });
    if (agent === null || agent.id !== binding.recipientId) {
      return clientRefused(io, json, `seat ${me} has no registered agent record in team ${binding.teamId} naming ${binding.recipientId}; a reply never claims an identity it does not have; nothing was written`);
    }
    // The thread's life counts the verified replies already in the client inbox too.
    const inbox = ensureClientInbox(root, session, origin.grant.clientId);
    if (!inbox.ok) return clientRefused(io, json, `the client inbox cannot be used: ${inbox.why}; nothing was written`);
    const scanned = scanClientInbox({ home: host.home, root, session, clientId: origin.grant.clientId, key });
    if (!scanned.ok) return clientRefused(io, json, `${scanned.why}; nothing was written`);
    const onThread = scanned.scan.shown.filter((reply) => reply.thread === answered.id).map((reply) => ({ at: reply.at }));
    const threadNow = threadStateOf(root, session, answered.id, key, host.now(), thresholds.thresholds, onThread, [me]);
    if (!threadNow.open) {
      return clientRefused(io, json, `${closedWords(answered.id, threadNow.reason ?? 'close', thresholds.thresholds)}; a client thread is answered only while it is open, never reopened; nothing was written`);
    }

    const replyId = host.newId?.() ?? randomUUID();
    const naming = namingFor({ home: host.home, root, viewerTeam: binding.teamId, seat: me, file: team });
    const body = `${senderHeader(agent, CLIENT_REPLY_RULE, naming)}\n${text}`;
    const payload: RecordPayload = {
      kind: 'message',
      id: replyId,
      to: `client:${origin.grant.clientId}`,
      to_id: null,
      root,
      session,
      at,
      body,
      from: me,
      from_id: binding.recipientId,
      rule: CLIENT_REPLY_RULE,
      thread: answered.id,
      in_reply_to: answered.id,
      to_client: { client_id: origin.grant.clientId, grant_id: origin.grant.grantId },
    };
    type Locked = { ok: true } | { ok: false; why: string };
    let locked: Locked;
    try {
      // Lock order is grant lock -> seat lock, the only direction any path takes.
      locked = withClientGrantLock(host.home, (): Locked => {
        const active = origin.kind === 'grant'
          ? activeClientGrant(host.home, { grant: origin.grant, signature: origin.signature }, host.now())
          : origin.kind === 'general'
            ? readGeneralGrant(host.home, generalGrantPath(host.home, origin.grant.grantId), host.now())
            : activeClientUpGrant(host.home, { grant: origin.grant, signature: origin.signature }, host.now());
        if (!active.ok) return { ok: false, why: `the originating grant ${origin.grant.grantId} is not active: ${active.why}; nothing was written` };
        const seatLock = acquireSeatLock(dir, session, me);
        if (!('release' in seatLock)) return { ok: false, why: `${me}: another command holds it (${holderText(seatLock)}); nothing was written` };
        try {
          sealDropTree(dir, session, me);
          // Both publication locks are held here. The thread facts and the registry binding were
          // read before the waits; a close, a TTL boundary, a cap or a rebinding that landed while
          // this call waited must be seen now, in the section that publishes, and must refuse.
          const freshInbox = ensureClientInbox(root, session, origin.grant.clientId);
          if (!freshInbox.ok) return { ok: false, why: `the client inbox cannot be used: ${freshInbox.why}; nothing was written` };
          const freshScan = scanClientInbox({ home: host.home, root, session, clientId: origin.grant.clientId, key });
          if (!freshScan.ok) return { ok: false, why: `${freshScan.why}; nothing was written` };
          const freshOnThread = freshScan.scan.shown
            .filter((reply) => reply.thread === answered.id)
            .map((reply) => ({ at: reply.at }));
          const freshState = threadStateOf(root, session, answered.id, key, host.now(), thresholds.thresholds, freshOnThread, [me]);
          if (!freshState.open) {
            return {
              ok: false,
              why: `${closedWords(answered.id, freshState.reason ?? 'close', thresholds.thresholds)}; a client thread is answered only while it is open, never reopened; nothing was written`,
            };
          }
          const freshResolved = resolveOriginBinding();
          if (!freshResolved.ok) return { ok: false, why: freshResolved.why };
          const freshBinding = freshResolved.binding;
          if (!samePath(freshBinding.teamRoot, root) || freshBinding.session !== session) {
            return {
              ok: false,
              why: `the grant's recipient lives in another checkout or session than this record; a changed binding makes the thread unanswerable; nothing was written`,
            };
          }
          // The record fixed its writer before the lock. A roster change that moved the seat to a
          // new agent id rewrites the binding without disagreeing with itself, so it is caught by
          // comparing against what the record already carries, not only the fresh pair.
          if (freshBinding.recipientSeat !== binding.recipientSeat || freshBinding.recipientId !== binding.recipientId) {
            return {
              ok: false,
              why: `the recipient changed while this call waited: "${binding.recipientSeat}" ${binding.recipientId} is now "${freshBinding.recipientSeat}" ${freshBinding.recipientId}; nothing was written; send the reply again`,
            };
          }
          const freshAgent = findAgent(host.home, { team: freshBinding.teamId, seat: me });
          if (freshAgent === null || freshAgent.id !== freshBinding.recipientId) {
            return {
              ok: false,
              why: `seat ${me} has no registered agent record in team ${freshBinding.teamId} naming ${freshBinding.recipientId}; a reply never claims an identity it does not have; nothing was written`,
            };
          }
          const conversation = reportedConversationProblem(freshAgent, placed.pane, host.send);
          if (conversation !== null) return { ok: false, why: `${conversation}; nothing was written` };
          const signed = signRecord(payload, host.home);
          const wrote = writeClientInboxFile(freshInbox.dir, replyId, `${JSON.stringify(signed, null, 2)}\n`);
          if (wrote === 'exists') return { ok: false, why: `client ${origin.grant.clientId}: a record already holds the id ${replyId}; nothing was written` };
          if (wrote !== 'written') return { ok: false, why: 'the record could not be written; nothing was written' };
          // The answered record moves to `replied`: a seat-side receipt beside the client's
          // opening record, as every reply's is. The `read` receipt goes first, under its own
          // name: answering is a read (ADR `message-path`, D3), and a receipt that cannot be
          // written is an annotation missing, not a reply lost, so it changes no exit.
          try {
            publishRecordRead({
              dropDir: recordDir(root, session, me),
              id: answered.id,
              to: me,
              root,
              session,
              home: host.home,
              key,
              at,
              readBy: 'reply',
              lead: team.orchestrator,
            });
          } catch {
            // The reply record below is the message; the missing read receipt is argued nowhere.
          }
          const receipt = signReceiptPayload({ kind: 'receipt', status: 'replied', id: answered.id, to: me, root, session, at }, host.home);
          writeReceipt(recordDir(root, session, me), receipt, host.home);
          return { ok: true };
        } catch {
          return { ok: false, why: 'the record could not be written; nothing was written' };
        } finally {
          seatLock.release();
        }
      });
    } catch (error) {
      return clientRefused(io, json, error instanceof Error ? `${error.message}; nothing was written` : 'the client grant lock could not be taken; nothing was written');
    }
    if (!locked.ok) return clientRefused(io, json, locked.why);
    // The record is in the client's inbox folder, and nothing here knows whether it went further:
    // only the client's bridge or its own read does. The words say so.
    const summary = `client:${origin.grant.clientId}: reply queued in its inbox; not confirmed delivered`;
    logLine(dir, 'reply', who, summary, host.now());
    return written(io, json, {
      format: 1,
      status: 'replied',
      delivery: 'queued',
      action_summary: summary,
      project: team.project,
      session,
      record: replyId,
      thread: answered.id,
      in_reply_to: answered.id,
      to: `client:${origin.grant.clientId}`,
      rule: CLIENT_REPLY_RULE,
      reply: text,
      at,
    }, `${contextLine(team.project, session)}\n${summary}\n`);
  }

  // The reply goes back to the sender of the record it answers, and lands where that sender's own
  // reader reads: the transport tree of the team the sender stands in, bound to that team's root
  // and session. A record the owner sent has no seat of this file to answer it: its reply goes to
  // the entity's declared `owner-reply-to` endpoint — the address the owner-origin frame names —
  // resolved through the registry, across teams.
  //
  // The record's `from` is a seat name, and two teams can name a seat alike, so the name alone
  // cannot say which tree the reply belongs in. The registry id the answered record carries does:
  // the sender agent's own team and seat are where a send to that seat writes, and where its
  // readers read. A seat sender the registry cannot place — no id on the record, an id the
  // registry does not hold, or a team that holds no live agent for the named seat — cannot be
  // replied to anywhere a reader looks, so nothing is written.
  let targetSeat: string;
  let endpoint: Target | null = null;
  let seatSender: Pick<Target, 'team' | 'agent'> | null = null;
  let senderFile: TeamFile | null = null;
  if (answered.from === 'owner') {
    const replyTo = resolveOwnerReplyTo(root, host.home, team.entity, host.now());
    if (!replyTo.ok) {
      return refused(io, json, `record ${id} was sent by the owner, and the owner's reply endpoint is ${replyTo.reason} (${replyTo.why}); nothing was written`);
    }
    const resolved = resolveTarget(host.home, replyTo.target, io);
    if ('error' in resolved) {
      return refused(io, json, `record ${id} was sent by the owner, and the owner's reply endpoint ${replyTo.target} cannot be resolved: ${resolved.error}; nothing was written`);
    }
    endpoint = resolved;
    targetSeat = resolved.agent.reach.seat;
  } else if (liteReply && (answered.from === 'terminal' || answered.from === 'unplaced') && answered.from_id === null) {
    targetSeat = 'terminal';
  } else {
    targetSeat = answered.from;
    if (answered.from_id !== null) {
      const carried = getAgent(host.home, answered.from_id);
      if (carried === null) {
        return refused(io, json, `record ${id} names the seat ${targetSeat} of the agent ${answered.from_id}, and the registry holds no record of it; where its reader reads cannot be known; nothing was written`);
      }
      // The id places the team; the seat names the folder. A relaunch keeps its id, but a seat
      // re-created after the record was written carries another one, so the seat's live holder is
      // asked for by the team the id names when the carried agent no longer holds it.
      const agent = carried.lifecycle === 'retired' || carried.reach.seat !== targetSeat
        ? findAgent(host.home, { team: carried.reach.team, seat: targetSeat })
        : carried;
      if (agent === null) {
        return refused(io, json, `record ${id} names the seat ${targetSeat} of the agent ${answered.from_id}, and the registry holds no live agent for that seat in its team; where its reader reads cannot be known; nothing was written`);
      }
      const senderTeam = findTeam(host.home, agent.reach.team);
      if (senderTeam === null) {
        return refused(io, json, `record ${id} names the agent ${answered.from_id}, and the registry holds no one team record for ${agent.reach.team}; where its reader reads cannot be known; nothing was written`);
      }
      // A sender in this checkout answers to this file's seats; a sender of another team or
      // session answers to its own file, which the reply reads before it writes. A seat removed
      // from the file its reader reads is not reached by a reply either.
      if (!samePath(senderTeam.root, root) || senderTeam.session !== session) {
        const loaded = readTeamConfigForMail(senderTeam.root, { home: host.home });
        if (!loaded.ok) {
          return refused(io, json, `record ${id} was sent from the seat ${targetSeat} of another team, and its team file cannot be read (${loaded.errors[0]?.message ?? 'no detail'}); nothing was written`);
        }
        if (!loaded.team.seats.some((seat) => seat.name === targetSeat)
          && temporarySeatOf(dirname(loaded.path), loaded.team, targetSeat, loaded.team.session) === undefined) {
          raiseSecurityRefusal(team, root, host.home, dir, placed, 'admission', targetSeat, host.now());
          return refused(io, json, `${targetSeat}: it is not a declared seat of the sender's team; that file's seats are ${seatList(loaded.team)}; nothing was written`);
        }
        // The sender's own reader scans the session the live file names, not the one the
        // registry snapshot happened to hold when the agent was registered: a file that moved
        // its session sends the reply to the new one. The root is the live read's own, the same
        // one that reader resolves from its folder, so an answer reported delivered is bound to
        // exactly the tree and session `team messages` there reads.
        senderFile = loaded.team;
        seatSender = { team: { ...senderTeam, root: loaded.root, session: loaded.team.session }, agent };
      } else if (!team.seats.some((seat) => seat.name === targetSeat)
        && temporarySeatOf(dir, team, targetSeat, session) === undefined) {
        raiseSecurityRefusal(team, root, host.home, dir, placed, 'admission', targetSeat, host.now());
        return refused(io, json, `${targetSeat}: it is not a declared seat; the file's seats are ${seatList(team)}; nothing was written`);
      }
    } else if (!team.seats.some((seat) => seat.name === targetSeat)
      && temporarySeatOf(dir, team, targetSeat, session) === undefined) {
      raiseSecurityRefusal(team, root, host.home, dir, placed, 'admission', targetSeat, host.now());
      return refused(io, json, `${targetSeat}: it is not a declared seat; the file's seats are ${seatList(team)}; nothing was written`);
    }
  }

  // ---- the answer to the entity's main orchestrator -------------------------------------------
  //
  // The main orchestrator's reach has a reply direction, and only one: a seat answers the entity's
  // main orchestrator on the thread that orchestrator opened, and nowhere else. The binding is
  // read from the verified records. The answered record's sender resolved to a seat of another
  // team whose live file names that seat its orchestrator, and that team's project is the
  // caller's own entity — the head team, the same place admission's `onMainCoordinator` reads.
  // The thread is that record's own: the thread's opening record must verify, be this seat's and
  // carry the same sender. A closed thread is refused too: a reply there would be a new thread
  // this seat opened, which is exactly what a seat may not do.
  const entity = team.entity;
  const senderIsMainOrchestrator =
    senderFile !== null && seatSender !== null && entity !== null
    && senderFile.project === entity
    && (senderFile.entity ?? seatSender.team.entity ?? null) === entity
    && senderFile.orchestrator === answered.from;

  // The ordinary rules first, exactly a send's and with no reply marker: a pair another rule
  // admits — two leads, an own-team pair, a grant — keeps its rule and its name, and only a
  // main-orchestrator answer no rule admits is handed the bound marker. Every other reply keeps
  // the generic open-thread rule, and the thread it is written onto is open by construction —
  // the answered thread while it is open, and otherwise the new one this reply opens and cites
  // (§3.5). A send never carries the context.
  let admission = admissionOf(
    placed, team, endpoint ?? seatSender, targetSeat, host.home, fileTeamId, () => host.now(), standing,
    senderIsMainOrchestrator ? undefined : 'open-thread', undefined, undefined, host.send,
  );
  if (!admission.ok && senderIsMainOrchestrator) {
    if (!state.open) {
      return refused(
        io,
        json,
        `${closedWords(answered.thread, state.reason ?? 'close', thresholds.thresholds)}; a seat answers the entity's main orchestrator only on the open thread that orchestrator opened, and never opens one; nothing was written`,
      );
    }
    const opening = answered.thread === answered.id
      ? answered
      : (() => {
          const lookup = findRecord(recordHits(root, session, answered.thread), root, session, answered.thread, me, key);
          return lookup.kind === 'found' ? lookup.found.record.payload : null;
        })();
    if (opening === null || opening.from !== answered.from || opening.from_id !== answered.from_id) {
      raiseSecurityRefusal(team, root, host.home, dir, placed, 'admission', targetSeat, host.now());
      return refused(
        io,
        json,
        `${answered.from}: the thread ${answered.thread} was not opened by the entity's main orchestrator; ${MAIN_ORCHESTRATOR_REPLY_RULE} is the reach's only reply, and a seat never opens a thread to the main orchestrator; nothing was written`,
      );
    }
    admission = admissionOf(
      placed, team, endpoint ?? seatSender, targetSeat, host.home, fileTeamId, () => host.now(), standing,
      'main-orchestrator-thread', undefined, undefined, host.send,
    );
  }
  if (!admission.ok) {
    raiseSecurityRefusal(team, root, host.home, dir, placed, 'admission', targetSeat, host.now());
    return refused(io, json, `refused: ${admission.why}`);
  }

  const replyId = host.newId?.() ?? randomUUID();
  const thread = state.open ? answered.thread : replyId;
  // The receiving side of this reply: the answered seat's own team, or the owner endpoint's seat
  // in its team. A seat sender's team is read from the record's agent id, never from the bare
  // name: the same name in another team is another seat. The headline reads that side's word on
  // how a sender reads — the same line a send would write into that seat's folder.
  const toRoot = endpoint !== null ? endpoint.team.root : seatSender !== null ? seatSender.team.root : root;
  const toSession = endpoint !== null ? endpoint.agent.reach.session : seatSender !== null ? seatSender.team.session : session;
  const toDir = endpoint !== null ? join(endpoint.team.root, '.agents') : seatSender !== null ? join(seatSender.team.root, '.agents') : dir;
  const toId = endpoint !== null ? endpoint.agent.id : seatSender !== null ? seatSender.agent.id : answered.from_id;
  const namingFile = endpoint !== null ? null : senderFile ?? team;
  const naming = namingFor({
    home: host.home,
    root: toRoot,
    viewerTeam: endpoint !== null ? endpoint.agent.reach.team : seatSender !== null ? teamIdOf(seatSender.team.root) : teamIdOf(root),
    seat: targetSeat,
    ...(namingFile === null ? {} : { file: namingFile }),
  });
  const body = `${senderHeader(admission.sender, admission.rule, naming)}\n${text}`;
  // E7b: the delivery era is decided once, here; this exact payload is signed and carried.
  const payload: RecordPayload = withSignedIdentity(stampedPayload({
    kind: 'message',
    id: replyId,
    to: targetSeat,
    to_id: toId,
    root: toRoot,
    session: toSession,
    at,
    body,
    from: me,
    from_id: senderIdOf(admission),
    rule: admission.rule,
    thread,
    in_reply_to: answered.id,
  }, host.home), host.home);

  let landed = false;
  // A held seat is a queue, not a refusal, exactly as a send's own drop and typed legs say it:
  // the record is a file, not a keystroke — its id names the file and the seal is idempotent —
  // so it is written without the lock, and the seat's watcher delivers the answer when the seat
  // is free. Only a live holder reaches this arm: a dead pid, or a live process the token's start
  // does not name, is stale and is taken over by `acquireSeatLock`.
  const lock = acquireSeatLock(toDir, toSession, targetSeat);
  try {
    try {
      sealDropTree(toDir, toSession, targetSeat);
    } catch {
      return refused(io, json, `${targetSeat}: the record could not be written; nothing was written`);
    }
    let signed: SignedRecord;
    try {
      signed = signRecord(payload, host.home);
    } catch {
      return refused(io, json, 'no message key; nothing was written');
    }
    const folder = recordDir(toRoot, toSession, targetSeat);
    // The receiver's queue (rfc-event-comms §1, E4, shadow) wraps the write; it never changes it.
    const { value: written } = appendDeliverySync({ dropDir: folder, record: signed }, () => {
      const result = writeRecord(folder, signed);
      return { ok: result.ok, value: result };
    }, { home: host.home, log: queueLog(folder) });
    if (!written.ok) return refused(io, json, `${targetSeat}: the record could not be written (${written.reason}); nothing was written`);
    // The word the report will use is decided here, by the reader's own checks: the record at the
    // path `team messages` and the seat's inbox server scan, its name the id, bound to that tree's
    // root and session, addressed to that seat, its signature verifying. Only a record that passes
    // them is called delivered; a write alone is not.
    landed = landsWhereRead(host.home, folder, replyId, toRoot, toSession, targetSeat);
    // The answered record moves to `replied` — a receipt the receiving side writes, beside the
    // message it answers. The `read` receipt goes first, under its own name: answering is a read
    // (ADR `message-path`, D3). The reply record is the message; a receipt that cannot be
    // written is an annotation missing, not a reply lost, so it changes no exit.
    try {
      publishRecordRead({
        dropDir: recordDir(root, session, me),
        id: answered.id,
        to: me,
        root,
        session,
        home: host.home,
        key,
        at,
        readBy: 'reply',
        lead: team.orchestrator,
      });
    } catch {
      // The reply record below is the message; the missing read receipt is argued nowhere.
    }
    const receipt = signReceiptPayload({ kind: 'receipt', status: 'replied', id: answered.id, to: me, root, session, at }, host.home);
    writeReceipt(recordDir(root, session, me), receipt, host.home);
  } finally {
    if ('release' in lock) lock.release();
  }
  // The history line belongs to the team the record was written into: the answer's own team, which
  // is the owner endpoint's team when the owner asked.
  const toProject = endpoint !== null ? endpoint.team.project : seatSender !== null ? seatSender.team.project : team.project;
  // The delivery half: the record written above is walked through the receiving side's own
  // cascade, exactly as a send of it would be — its channel-class legs, its sender-posted
  // webhook, the profile-gated typed wake, and the bus inbox under all three. The walk never
  // writes a second record (every leg's write finds this answer's copy at its id), and nothing
  // above is touched by it: who may reply, the thread and the read the answer marks stand as
  // they were. A host that binds no send host leaves the answer the record as it always was.
  const targetAgentReach = endpoint !== null
    ? endpoint.agent.reach
    : seatSender !== null
      ? seatSender.agent.reach
      : answered.from_id !== null
        ? getAgent(host.home, answered.from_id)?.reach ?? null
        : null;
  const localTargetRow = (namingFile ?? team).seats.find((seat) => seat.name === targetSeat)
    ?? temporarySeatOf(toDir, namingFile ?? team, targetSeat, toSession);
  const walk = host.send === undefined || targetSeat === 'terminal'
    ? null
    : await walkReplyDelivery({
        io,
        host: host.send,
        dir: toDir,
        root: toRoot,
        project: toProject,
        session: toSession,
        seat: targetSeat,
        cli: localTargetRow?.cli ?? 'claude-code',
        payload,
        naming,
        file: namingFile,
        sender: {
          teamId: fileTeamId,
          project: team.project,
        },
        address: targetAgentReach?.address ?? null,
        who,
      });
  // What this run can stand behind: the leg that took the answer, or the record where the
  // recipient's reader reads, or the write that succeeded without a confirmed reader.
  const summary = walk?.summary ?? (landed
    ? `${targetSeat}: delivered (drop)`
    : `${targetSeat}: wrote to ${recordDir(toRoot, toSession, targetSeat)}, and could not confirm the recipient's reader will read it`);
  logLine(dir, 'reply', who, summary, host.now());
  const walkedVia = walk?.summary == null ? 'drop' : walk.via;
  const walkedOutcome = walk?.endpointBlocked !== undefined
    ? 'queued, not woken'
    : walkedVia === 'socket'
      ? 'delivered'
      : walkedVia === 'channel'
        ? 'sent (channel)'
        : walkedVia === 'webhook'
          ? (walk?.unconfirmed === true ? 'sent (unconfirmed)' : 'delivered')
          : walkedVia === 'typed'
            ? 'delivered (typed wake)'
            : walkedVia === 'native' || walkedVia === 'headless-resume'
              ? (walk?.unconfirmed === true ? 'sent (unconfirmed)' : 'delivered (read)')
              : landed ? 'delivered' : 'sent (unconfirmed)';
  appendHistory(toProject, toRoot, host.home, {
    ts: at,
    from: me,
    to: targetSeat,
    // The team the replying seat stands in: a reader of this history resolves the sender the way
    // the record does, never by a local seat name it happens to share.
    from_team: teamIdOf(root),
    body,
    id: replyId,
    thread,
    in_reply_to: answered.id,
    outcome: walkedOutcome,
    ms: host.now().getTime() - startedAt,
    via: walkedVia,
    ...(walk !== null && walk.failures.length > 0 ? { failed: [...walk.failures] } : {}),
  });

  return written(io, json, {
    format: 1,
    status: 'replied',
    action_summary: summary,
    project: team.project,
    session,
    record: replyId,
    thread,
    in_reply_to: answered.id,
    to: targetSeat,
    rule: admission.rule,
    reply: text,
    at,
  }, `${contextLine(team.project, session)}\n${summary}\n`);
}
