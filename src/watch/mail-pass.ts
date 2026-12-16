import { finishReadSteps } from '../file/read-steps.ts';
import { traceChildStep, measureChildStore } from '../diagnostics/child-steps.ts';
import { FALLBACK_STEP_CHUNK_ENTRIES } from '../send/fallback-events.ts';
// One watch pass's mail reads, taken once.
//
// A pass asks three readers the same question about the same folders: `mailboxWaiting` lists the
// unacked records and, for each seat with one, the seat's unread drops; `wakeUnreadDrops` lists
// every seat's unread drops; `reportUnreadDrops` lists them again. Each listing reads the folder
// and every waiting record, so a pass without a shared reading scans the same folders three times
// and reads each record two or three times over. A MailPass is made once per pass and handed to
// all three: the unacked list and each seat's unread list are computed once, and every record file
// is read once, through one cached verified read.
//
// Only the pass's own reading is kept. A record is write-once, so its verified payload stands for
// the pass. The wake's typing leg still reads names and receipts afresh under the seat's lock,
// before anything is typed; what it reuses is this pass's record reads, so only a record that
// landed after the scan is opened there. Nothing here narrows that look.
import { join } from 'node:path';
import type { KeyObject } from 'node:crypto';
import { listUnackedMessageSteps, type Candidate as MailCandidate, type UnackedMessage } from '../commands/messages.ts';
import { listUnread, listUnreadSteps, type InboxMessage } from '../mcp/inbox.ts';
import { isStampedPayload, recordFile, recordStampAt, verifiedRecordAt, type RecordPayload, type RecordReader } from '../send/record.ts';
import { messageSummaryOf } from '../settings/message-display.ts';
import { messageKeyState } from '../store/keys.ts';
import { seatMailDirIn } from '../queue/mail-tree.ts';
import { isLite } from '../lite.ts';
import {
  createTalkyCarrier,
  defaultTalkySocket,
  talkySeatAddress,
  writeSeatEpochFile,
} from '../send/talky-carrier.ts';
import {
  bearerTokenForSeat,
  seatEpochOf,
} from '../send/talky-route.ts';

/** What every reader of one pass names: the checkout's `.agents` directory, the checkout, the
 *  session whose drops are read, the home whose message key verifies them, and the team's resolved
 *  lead, when the caller loaded the team. A reader with no lead sees only the owner's clearances. */
export type MailPassInput = { dir: string; root: string; session: string; home: string; lead?: string; measure?: (source: 'drops' | 'messages', ms: number, count: number) => void };

const STARTUP_RECENT_MS = 5 * 60_000;
const STARTUP_BACKLOG_BATCH = 64;

function mailKey(seat: string, id: string): string {
  return `${seat}\0${id}`;
}

/** Schedule the old, receipt-bearing candidates across the first hosted passes. The receipt
 * name is only an ordering hint. Every candidate reaches the normal signed readers. */
export class MailStartupOrder {
  private first = true;
  private complete = false;
  private readonly examined = new Set<string>();
  private lastSeen = new Set<string>();
  private unread = new Set<string>();
  private selected: string[] = [];
  private remaining = 0;

  get active(): boolean {
    return !this.complete;
  }

  get pending(): boolean {
    return this.remaining > 0;
  }

  plan(candidates: readonly MailCandidate[], now: number): {
    selected: readonly MailCandidate[];
    deferred: Map<string, Set<string>>;
  } {
    const deferred = new Map<string, Set<string>>();
    if (this.complete) return { selected: candidates, deferred };
    const priority = new Set<string>();
    const older = new Map<string, number>();
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const key = mailKey(candidate.seat, candidate.id);
      seen.add(key);
      const at = candidate.mtimeMs ?? 0;
      if ((!this.first && !this.lastSeen.has(key)) || !candidate.receiptHint || at >= now - STARTUP_RECENT_MS || this.unread.has(key)) {
        priority.add(key);
      } else if (!this.examined.has(key)) {
        older.set(key, Math.max(at, older.get(key) ?? 0));
      }
    }
    this.lastSeen = seen;
    const waiting = [...older].filter(([key]) => !priority.has(key)).sort((a, b) => b[1] - a[1]);
    this.selected = this.first ? [] : waiting.slice(0, STARTUP_BACKLOG_BATCH).map(([key]) => key);
    this.remaining = waiting.length - this.selected.length;
    if (waiting.length === 0 && this.examined.size === 0) return { selected: candidates, deferred };
    const batch = new Set(this.selected);
    const selected = candidates.filter(({ seat, id }) => {
      const key = mailKey(seat, id);
      if (priority.has(key) || batch.has(key)) return true;
      const ids = deferred.get(seat);
      if (ids === undefined) deferred.set(seat, new Set([id]));
      else ids.add(id);
      return false;
    });
    return { selected, deferred };
  }

  finish(unread: ReadonlySet<string>): void {
    this.first = false;
    this.complete = !this.pending;
    if (this.complete) {
      this.lastSeen.clear();
      this.examined.clear();
      this.unread.clear();
      return;
    }
    for (const key of this.selected) this.examined.add(key);
    this.unread = new Set(unread);
  }
}

/** The stuck-episode marker beside a seat's drop folder. Dot-named, so no inbox scan takes it
 *  for mail; its presence is read from the folder listing, its contents only when it is there. */
export const STUCK_MARKER = '.stuck';

// Source: matches `UNACKED_STAMP_CACHE_LIMIT` / `INBOX_STAMP_CACHE_LIMIT` (4,096 entries) and
// the 2 MiB per-cache ceiling in `src/send/fallback-events.ts` (`MARKER_CACHE_BYTES_PER_ROOT`),
// preventing concurrent hosted watch passes in a shared chores child from holding unbounded maps.
const MAIL_PASS_RECORD_CACHE_LIMIT = 4096;
const MAIL_PASS_RECORD_CACHE_BYTES = 2 * 1024 * 1024;

/** Materializes a standalone string so a bounded summary never pins a multi-KB record body. */
function ownedPassText(text: string): string {
  return text.length === 0 ? '' : Buffer.from(text, 'utf16le').toString('utf16le');
}

/** Keeps signed metadata and only the bounded single-line wake summary (`MESSAGE_SUMMARY_MAX`)
 *  in per-pass memory; full bodies are never retained across a pass. */
function compactPassRecord(payload: RecordPayload): RecordPayload {
  return {
    kind: payload.kind,
    id: ownedPassText(payload.id),
    to: ownedPassText(payload.to),
    to_id: payload.to_id === null ? null : ownedPassText(payload.to_id),
    root: ownedPassText(payload.root),
    session: ownedPassText(payload.session),
    at: ownedPassText(payload.at),
    body: ownedPassText(messageSummaryOf(payload.body)),
    from: ownedPassText(payload.from),
    from_id: payload.from_id === null ? null : ownedPassText(payload.from_id),
    rule: ownedPassText(payload.rule),
    thread: ownedPassText(payload.thread),
    ...(payload.subject === undefined ? {} : { subject: ownedPassText(payload.subject) }),
    ...(payload.message_kind === undefined ? {} : { message_kind: payload.message_kind }),
    ...(payload.work === undefined ? {} : { work: ownedPassText(payload.work) }),
    ...(payload.in_reply_to === undefined ? {} : { in_reply_to: ownedPassText(payload.in_reply_to) }),
    ...(payload.remote_reply_to === undefined ? {} : { remote_reply_to: ownedPassText(payload.remote_reply_to) }),
    ...(payload.brief_sha256 === undefined ? {} : { brief_sha256: ownedPassText(payload.brief_sha256) }),
    ...(payload.incarnation === undefined ? {} : { incarnation: ownedPassText(payload.incarnation) }),
    ...(payload.from_client === undefined ? {} : { from_client: payload.from_client }),
    ...(payload.to_client === undefined ? {} : { to_client: payload.to_client }),
    ...(payload.lvl === undefined ? {} : { lvl: payload.lvl }),
  };
}

function estimatePassRecordBytes(key: string, payload: RecordPayload | null): number {
  let chars = key.length;
  if (payload !== null) {
    chars += payload.id.length + payload.to.length + (payload.to_id?.length ?? 0)
      + payload.root.length + payload.session.length + payload.at.length + payload.body.length
      + payload.from.length + (payload.from_id?.length ?? 0) + payload.rule.length + payload.thread.length
      + (payload.subject?.length ?? 0) + (payload.work?.length ?? 0) + (payload.in_reply_to?.length ?? 0)
      + (payload.remote_reply_to?.length ?? 0) + (payload.brief_sha256?.length ?? 0) + (payload.incarnation?.length ?? 0);
  }
  return chars * 2 + 256;
}

/** One pass's mail: each drop folder listed once, each record read once, shared by every reader
 *  the pass runs. */
export class MailPass {
  readonly input: MailPassInput;
  /** The message key read at the pass's start; null when this home has none, in which case no
   *  record can be verified and every reader answers as it does without a key. */
  private readonly key: KeyObject | null;
  private readonly records = new Map<string, { payload: RecordPayload | null; bytes: number }>();
  private recordBytes = 0;
  private readonly unreadBySeat = new Map<string, InboxMessage[]>();
  /** The raw folder listing each seat's unread was taken from, kept for the pass's readers. */
  private readonly listedBySeat = new Map<string, readonly string[]>();
  private unackedOnce: UnackedMessage[] | null = null;
  private deferred = new Map<string, Set<string>>();

  private readonly startup: { order: MailStartupOrder; now: number } | undefined;

  constructor(input: MailPassInput, startup?: { order: MailStartupOrder; now: number }) {
    this.input = input;
    this.startup = startup;
    const state = messageKeyState(input.home);
    this.key = state.kind === 'key' ? state.key : null;
  }

  /** The record's verified metadata (with `body` trimmed to the bounded wake summary), read the
   *  first time the pass asks for it and kept under the pass's entry and byte caps. */
  readonly recordAt: RecordReader = (path, id) => {
    const at = `${path}\u0000${id}`;
    const held = this.records.get(at);
    if (held !== undefined) return held.payload;
    const raw = this.key === null ? null : verifiedRecordAt(path, id, this.key);
    const payload = raw === null ? null : compactPassRecord(raw);
    const bytes = estimatePassRecordBytes(at, payload);
    if (bytes <= MAIL_PASS_RECORD_CACHE_BYTES) {
      while (
        this.records.size >= MAIL_PASS_RECORD_CACHE_LIMIT
        || this.recordBytes + bytes > MAIL_PASS_RECORD_CACHE_BYTES
      ) {
        const oldest = this.records.keys().next().value;
        if (oldest === undefined) break;
        this.recordBytes -= this.records.get(oldest)?.bytes ?? 0;
        this.records.delete(oldest);
      }
      this.records.set(at, { payload, bytes });
      this.recordBytes += bytes;
    }
    return payload;
  };

  /** Whether the record at `dropDir/id` is stamped (`recordStampAt`), answered from the verified
   *  payload this pass already holds when it read the record, so one pass opens a record once. A
   *  record the pass has not read, or could not verify, is read for its stamp as before. */
  readonly stampAt = (dropDir: string, id: string): boolean | 'unknown' => {
    const held = this.records.get(`${recordFile(dropDir, id)}\u0000${id}`)?.payload;
    if (held !== undefined && held !== null && held.id === id) return isStampedPayload(held);
    return recordStampAt(dropDir, id);
  };

  /** One seat's drop folder. */
  dropDir(seat: string): string {
    return seatMailDirIn(this.input.dir, this.input.session, seat);
  }

  /** Every message still waiting in `seat`'s own folder, listed once for the pass. */
  unread(seat: string): InboxMessage[] {
    return traceChildStep('snapshot drops unread', () => finishReadSteps(this.unreadSteps(seat)));
  }

  *unreadSteps(seat: string): Generator<void, InboxMessage[], void> {
    const held = this.unreadBySeat.get(seat);
    if (held !== undefined) return held;
    let names: readonly string[] | undefined;
    const listed = yield* listUnreadSteps(
      this.dropDir(seat),
      {
        to: seat,
        root: this.input.root,
        session: this.input.session,
        ...(this.input.lead === undefined ? {} : { lead: this.input.lead }),
      },
      this.input.home,
      this.recordAt,
      (listedNames) => {
        names = listedNames;
      },
      // The watch uses signed times and checks queue position separately at delivery.
      { queue: 'skip', includes: (id) => this.includes(seat, id) },
    );
    if (names !== undefined) this.listedBySeat.set(seat, names);
    this.unreadBySeat.set(seat, listed);
    return listed;
  }

  includes(seat: string, id: string): boolean {
    return this.deferred.get(seat)?.has(id) !== true;
  }

  partial(seat: string): boolean {
    return this.deferred.has(seat);
  }

  /** A delivery proof still reads current names and receipts for every candidate in this pass.
   * New names were never deferred, so a record arriving after the snapshot remains eligible. */
  freshUnread(dropDir: string, context: Parameters<typeof listUnread>[1]): InboxMessage[] {
    return listUnread(
      dropDir, context, this.input.home, this.recordAt, undefined,
      this.partial(context.to) ? { queue: 'skip', includes: (id) => this.includes(context.to, id) } : undefined,
    );
  }

  finishStartupPass(): void {
    if (this.startup === undefined) return;
    const unread = new Set<string>();
    for (const record of this.unackedOnce ?? []) unread.add(mailKey(record.to, record.id));
    for (const [seat, records] of this.unreadBySeat) {
      for (const record of records) unread.add(mailKey(seat, record.id));
    }
    this.startup.order.finish(unread);
  }

  /** The ids still waiting in `seat`'s folder, or undefined when the folder could not be listed
   *  (then nothing is known settled). */
  waitingIds(seat: string): ReadonlySet<string> | undefined {
    const unread = this.unread(seat);
    return !this.partial(seat) && this.listedBySeat.has(seat) ? new Set(unread.map((one) => one.id)) : undefined;
  }

  /** Whether this pass's listing of `seat`'s folder showed the stuck-episode marker. The folder
   *  is the one `unread` already lists: a marker the listing does not show is never opened, and
   *  a folder that could not be listed shows none. The caller reads the marker itself, once. */
  hasStuckMarker(seat: string): boolean {
    if (!this.unreadBySeat.has(seat)) this.unread(seat);
    return this.listedBySeat.get(seat)?.includes(STUCK_MARKER) ?? false;
  }

  /** Seed a seat's unread drops from an external carrier (e.g., TalkyAI) for this pass. */
  seedUnread(seat: string, messages: InboxMessage[]): void {
    this.unreadBySeat.set(seat, messages);
    this.listedBySeat.set(seat, messages.map((m) => m.id));
  }

  /** Seed the pass's unacked list from an external carrier (e.g., TalkyAI). */
  seedUnacked(messages: UnackedMessage[]): void {
    this.unackedOnce = messages.map((message) => ({
      ...message,
      body: ownedPassText(messageSummaryOf(message.body)),
    }));
  }

  /** Every record in the session's drops with no verifying read receipt, listed once for the
   *  pass. */
  unacked(): UnackedMessage[] {
    return traceChildStep('snapshot unacked', () => finishReadSteps(this.unackedSteps()));
  }

  *unackedSteps(): Generator<void, UnackedMessage[], void> {
    if (this.unackedOnce === null) {
      const startup = this.startup;
      let count = 0;
      this.unackedOnce = yield* listUnackedMessageSteps(
        this.input.root, this.input.session, this.input.home, this.recordAt, this.input.lead,
        (source, ms, items) => {
          this.input.measure?.(source, ms, items);
          count += items;
          // Reuse the fallback driver's existing chunk-entry cadence for diagnostic output.
          measureChildStore(`snapshot ${source}`, ms, items, items === 0 || count % FALLBACK_STEP_CHUNK_ENTRIES === 0);
        },
        startup === undefined ? undefined : (candidates) => {
          const plan = startup.order.plan(candidates, startup.now);
          this.deferred = plan.deferred;
          return plan.selected;
        },
      );
    }
    return this.unackedOnce;
  }
}

/**
 * Prefetches TalkyAI unread drops for every declared seat into a `MailPass` when `TALKYAI_CARRIER=1`.
 * Always seeds `mail` (empty on hub unreachable/incompatible) so the pass fails closed with zero
 * fallback to legacy drop folders.
 */
export async function prefetchTalkyUnread(
  mail: MailPass,
  input: {
    home: string;
    root: string;
    session: string;
    project: string;
    seats: readonly string[];
    env?: Record<string, string | undefined>;
  },
): Promise<{ ok: true; count: number } | { ok: false; reason: string }> {
  const env = input.env ?? process.env;
  const lite = isLite({ home: input.home, root: input.root, env });
  const sockPath = defaultTalkySocket(input.home, env);
  const carrier = createTalkyCarrier(sockPath, { lite });
  const health = await carrier.checkCapabilities();
  if (!health.ok) {
    for (const seat of input.seats) mail.seedUnread(seat, []);
    mail.seedUnacked([]);
    return { ok: false, reason: health.reason };
  }
  const liveEpochs = new Map<string, number>();
  const who = await carrier.who();
  if (who.ok) {
    for (const row of who.seats) liveEpochs.set(row.seat, row.epoch);
  }
  const allUnacked: UnackedMessage[] = [];
  for (const seat of input.seats) {
    const addr = talkySeatAddress(seat, input.project);
    const liveEpoch = liveEpochs.get(addr);
    if (liveEpoch !== undefined) {
      try { writeSeatEpochFile(input.root, input.session, seat, liveEpoch); } catch { /* best effort */ }
    }
    const epoch = liveEpoch ?? seatEpochOf(input.root, input.session, seat);
    const bearerToken = bearerTokenForSeat(input.root, input.session, seat, env);
    const res = await carrier.unread(addr, epoch, bearerToken);
    if (!res.ok) {
      mail.seedUnread(seat, []);
      continue;
    }
    const inbox: InboxMessage[] = [];
    for (const m of res.messages) {
      inbox.push({
        id: m.messageId,
        from: m.from,
        ts: m.sentAt,
        bytes: Buffer.byteLength(m.text, 'utf8'),
        sender_attribution: 'unverified_claim',
        seq: m.seq,
      });
      allUnacked.push({
        id: m.messageId,
        to: seat,
        at: m.sentAt,
        from: m.from,
        from_id: null,
        body: ownedPassText(messageSummaryOf(m.text)),
      });
    }
    mail.seedUnread(seat, inbox);
  }
  mail.seedUnacked(allUnacked);
  return { ok: true, count: allUnacked.length };
}
