import { eventReadFailure, EventSourceChangedError, type EventReadFailure } from './read-error.ts';
import { dialogPayloadAllowed } from './dialog-payload.ts';
// Durable, sequence-numbered, Ed25519-signed event log (`events.jsonl`, `.1`, `.2`) inside
// `<home>/.config/team/<project>-<hash>/` (RFC 002 Amendment 01 §4.1, §4.2, §7).
//
// Every event is signed under `EVENT_DOMAIN` with the checkout's message key (`messageKeyOf`).
// The log mints monotonically increasing sequence numbers (`seq: 1, 2, ...`), writes atomically
// at mode 0600 without following symbolic links, and rotates at `MAX_EVENT_LOG_BYTES` keeping
// `EVENT_LOG_KEPT` files. A segment is retained for the event thresholds' window (30 days) and
// the team's log never holds more than `EVENT_LOG_TOTAL_BYTES` (100 MB); past either, the oldest
// sealed segment is dropped, whole and unrewritten; the pass writes one `.agents/team.log` line
// and appends one signed `team.event-log-dropped` record naming the dropped sequence range and
// whether the age window or a size bound dropped it, so a reader and a gap-resync see a declared
// hole rather than an unexplained one.
// When records between a subscriber's cursor and the oldest retained sequence are missing
// (`cursor + 1 < oldestSeq`), `readEventsFromCursor` answers `gap` with `oldest_seq` so the
// subscriber resyncs from the underlying records before following on; a window every retained
// drop record covers also carries `reason: 'retention'`.
import { closeSync, constants, existsSync, fstatSync, lstatSync, readSync, statSync } from 'node:fs';
import { chmodSync, fchmodSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { createHash, type KeyObject } from 'node:crypto';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { heldAt } from '../launch/rules-file.ts';
import { logLine } from '../log.ts';
import { ensureStoreLadder, readNoFollow } from '../send/history.ts';
import { acquireLock, LOCK_FILE, LockBusyError, withLock, writeAtomic } from '../state.ts';
import {
  messageKeyOf,
  messageKeyState,
  signDomain,
  verifyDomain,
  type Json,
} from '../store/keys.ts';
import { storePath, storesFolder } from '../store/store.ts';
import {
  DEFAULT_EVENT_RETENTION_SECONDS,
  EVENT_LOG_KEPT,
  EVENT_LOG_TOTAL_BYTES,
  isEventKind,
  type EventKind,
} from './kinds.ts';
import { eventLogSettingsFor } from './log-settings.ts';
import { PLAIN_INDEX_SUFFIX, PLAIN_MANIFEST_SUFFIX, copyVerifiedPlainIndex, movePlainIndexes, plainIndexMoveProof, plainIndexWriter, readPlainIndex, rememberPlainIndex } from './plain-index.ts';
import { advanceOwnedEventAppend, cachedLiveEventOffsets, eventOffsetsSteps, eventAt, offsetKey, scanEventRange, segmentEventOffsets, EventOffset, type OffsetIndex, type SealedOffsetSource, type SourceReadObserver } from './offsets.ts';
import {
  INDEX_SUFFIX,
  SEAL_DOMAIN,
  SEAL_FORMAT,
  SEAL_SUFFIX,
  buildSegmentIndex,
  indexPathOf,
  keyPrintOfKey,
  readSeal,
  sealDigestOf,
  sealPayloadOf,
  sealPathOf,
  sealSegment,
  type SealFields,
  type SegmentIndexEntry,
  type StoredSeal,
} from './seal.ts';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export const EVENT_DOMAIN = 'team.event.v1\n';
export const EVENT_LOG_FILE = 'events.jsonl';
/** One segment reaches this size before it rotates, in a root whose team file names no smaller
 *  policy word; a team's `bus.segment_mb` replaces it through `eventLogSettingsFor`. */
export const MAX_EVENT_LOG_BYTES = 100_000_000;
export { EVENT_LOG_KEPT, EVENT_LOG_TOTAL_BYTES } from './kinds.ts';

export type EventPayload = {
  v: 1;
  seq: number;
  ts: string;
  kind: EventKind;
  session: string;
  record_id: string;
  from?: string;
  to?: string;
  seat?: string;
  subject?: string;
  thread?: string;
  via?: string;
  reason?: string;
  prompt?: string;
  rule?: string;
  /** On `config.changed`: the key and the level the signed record was written at. */
  config_key?: string;
  config_level?: string;
  /** The value before and after, in words (an order as its legs). An unset carries the old value
   *  only; a change the reconcile pass appends carries the new one only, because the record holds
   *  no history. */
  config_old?: string;
  config_new?: string;
  /** Cycle transitions carry their real setter and the exact repository head. */
  entity?: string;
  project?: string;
  team_id?: string;
  integration_branch?: string;
  integration_head?: string;
  opened_by?: string;
  closed_by?: string;
  previous?: string;
  cycle?: string;
  role?: string;
  dialog_class?: string;
  scope_match?: string;
  target_path?: string | null;
  question_summary?: string;
  blocked_since?: string;
  attempt?: number;
  until?: string | null;
  /** On `presence.changed`: one applied, current-runtime-binding transition from a seat's
   *  presence log. The four presence words and the event that establishes them are carried
   *  exactly; `presence_seq` is the per-seat presence log's own sequence and `presence_event_id`
   *  is that log's record id, so the bus record's identity is reproducible on a replay. */
  presence_state?: string;
  presence_event?: string;
  presence_source?: string;
  presence_binding?: string;
  presence_event_id?: string;
  presence_observed_at?: string;
  presence_seq?: number;
  /** On `seat.status`: native advisory only, never permission to answer or dispatch. */
  status_binding?: string;
  status_seq?: number;
  status_source?: string;
  status_availability?: string;
  status_advisory?: string;
  status_continuity?: string;
  status_gate?: string;
  status_process_confirmation?: string;
  status_reason?: string;
  /** On a message step (`message.staged`, `webhook.posted`, `leg.tried`, `wake.retried`): the
   *  step's own machine word — the walk's (`delivered`, `refused`, `unreachable`, `held`,
   *  `timeout`) or the webhook post's (`posted`, `failed`, `unknown`) — never free text. A reader
   *  that does not know the word still prints it; nothing routes on it. */
  outcome?: string;
  /** On a message step: milliseconds the step itself took, measured by the writer. Zero is a real
   *  measurement (a refusal decided before anything was dialed), so it is kept apart from the
   *  sequence fields, which start at one. */
  ms?: number;
  /** On a typed wake's `leg.tried`: the two measurements the bound is read from, both counted
   *  from the moment the message was staged. `submit_ms` ends at the first read that showed the
   *  wake's line gone after Enter (the gated point); `working_ms` ends at the profile's working
   *  screen and is reported only. Either is absent when no read showed it. */
  submit_ms?: number;
  working_ms?: number;
  /** On a `config.changed` the reconcile pass appended for a signed record it found without one:
   *  `true`, so a reader can tell an event raised at write time from one raised after a crash. */
  reconciled?: string;
  /** On `team.event-log-dropped`: the oldest sequence retention has dropped (carried forward
   *  across declarations) and the newest sequence the declaring pass dropped. */
  dropped_oldest_seq?: number;
  dropped_newest_seq?: number;
};

export type SignedEventRecord = {
  payload: EventPayload;
  signature: string;
};

export type EventAppendInput = Omit<EventPayload, 'v' | 'seq'>;

export type EventAppendResult =
  | { ok: true; record: SignedEventRecord; duplicate: boolean; path: string }
  /** `busy` marks the one failure that is worth retrying: another process held the event lock
   *  for the whole wait, so the record was never looked at. */
  | { ok: false; reason: string; busy?: true };

export type EventReadResult =
  | {
      ok: true;
      events: SignedEventRecord[];
      unverified: number;
      /** The signatures this read checked. A read that extended a matching checkpoint checks only
       *  the records after its last verified sequence; a full read checks every record. */
      checked: number;
      /** Whether this read verified the whole retained log, because no checkpoint was kept for it
       *  or the checkpoint did not match the retained bytes (a trim, a rewrite, another key). */
      full: boolean;
      oldestSeq: number | null;
      newestSeq: number | null;
      path: string;
    }
  | EventReadFailure;

export type CursorReadResult =
  | {
      ok: true;
      kind: 'events';
      events: SignedEventRecord[];
      cursor: number;
      oldestSeq: number | null;
      newestSeq: number | null;
      checked: number;
      full: boolean;
      /** Lines read alongside the verified events whose signature did not verify. They are
       *  skipped, never returned, and this count is the reader's honest disclosure of them. */
      unverified: number;
    }
  | {
      ok: true;
      kind: 'gap';
      oldest_seq: number;
      newest_seq: number;
      /** Set when retained drop records cover the whole missing range: the hole is retention,
       *  not an unexplained loss. `dropped_oldest_seq`/`dropped_newest_seq` name that range. */
      reason?: 'retention';
      dropped_oldest_seq?: number;
      dropped_newest_seq?: number;
    }
  | EventReadFailure;

export function eventLogPath(project: string, root: string, home: string): string {
  return join(storePath(project, root, home), EVENT_LOG_FILE);
}

/** The bytes the retained set holds on disk: the live segment and every sealed slot inside the
 *  reader's bound, the same files `readEvents` walks. A slot that is not a regular file of this
 *  user's contributes nothing; the size is a stat, never a read, so a near-cap note costs one
 *  stat per retained slot and never touches a segment's bytes. */
export function retainedLogBytes(
  project: string,
  root: string,
  home: string,
  options: { kept?: number } = {},
): number {
  const kept = options.kept ?? eventLogSettingsFor(root, home).kept;
  const path = join(storePath(project, root, home), EVENT_LOG_FILE);
  let total = 0;
  for (let n = kept - 1; n >= 0; n--) {
    const at = n === 0 ? path : `${path}.${String(n)}`;
    if (heldAt(at).kind !== 'file') continue;
    total += sizeOfFile(at);
  }
  return total;
}

function ladderProblem(at: string): string | null {
  const held = heldAt(at);
  if (held.kind === 'missing') return null;
  if (held.kind === 'link') return 'a symbolic link was found and not followed';
  if (held.kind === 'fifo') return 'a FIFO was found and not followed';
  if (held.kind !== 'folder') return 'the state folder path is not a directory';
  if (process.getuid !== undefined && held.uid !== process.getuid()) return "another user's folder";
  return null;
}

function fileProblem(at: string): string | null {
  const held = heldAt(at);
  if (held.kind === 'missing') return null;
  if (held.kind === 'link') return 'a symbolic link was found and not followed';
  if (held.kind === 'fifo') return 'a FIFO was found and not followed';
  if (held.kind === 'folder') return 'the event log path is a directory';
  if (held.kind !== 'file') return 'the event log path is not a regular file';
  if (process.getuid !== undefined && held.uid !== process.getuid()) return "another user's file";
  return null;
}

/** Removes a dropped segment's sidecars with it: a seal whose segment is gone must not outlive it
 *  and be mistaken for the next segment's. */
function unlinkSidecars(segment: string): void {
  for (const suffix of [SEAL_SUFFIX, INDEX_SUFFIX, PLAIN_INDEX_SUFFIX, PLAIN_MANIFEST_SUFFIX]) {
    try {
      unlinkSync(`${segment}${suffix}`);
    } catch {
      // Missing is the ordinary case for a segment sealed by an older build.
    }
  }
}

/** What a rotation needs to re-sign a seal for the slot its segment just moved to. */
type SealSigner = { storeDir: string; key: KeyObject; keyPrint: string };

/** Whether a sealed segment still agrees with its own seal as far as the start check may look
 *  without reading sealed bytes: the file is there at the sealed size, and its index matches the
 *  signed triple — byte count, line count and SHA-256 digest. A re-sign is a sealing act, so it
 *  signs only a segment this check still holds for; a same-length in-place edit of the segment
 *  itself stays undetected until its bytes are next read, as the design states. */
function sealedSegmentAgrees(segmentPath: string, seal: StoredSeal): boolean {
  if (heldAt(segmentPath).kind !== 'file') return false;
  if (sizeOfFile(segmentPath) !== seal.bytes) return false;
  const text = readNoFollow(indexPathOf(segmentPath));
  if (text === null) return false;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length !== seal.index.bytes) return false;
  if (createHash('sha256').update(bytes).digest('hex') !== seal.index.digest) return false;
  return text.split('\n').length - 1 === seal.index.lines;
}

/** Carries one moved seal to its new slot. A seal names its segment, so a shifted segment needs
 *  its seal re-signed for the new name and for its predecessor's new `sealDigest`; `previous`
 *  undefined keeps the seal's own predecessor, a digest names the predecessor re-signed in this
 *  pass, and null moves the sidecar untouched — a predecessor that is present but unsealed
 *  blocks this seal and every later one, and the moved file fails its name check beside the new
 *  segment, which is what "unsealed" means. A seal whose segment no longer matches its own
 *  signed claim is never re-signed; it moves untouched for the same reason. Returns the seal's
 *  digest at the new slot, or null when it was not re-signed. */
function moveSeal(
  from: string,
  to: string,
  fromSlot: number,
  toSlot: number,
  signer: SealSigner | undefined,
  previous: string | null | undefined,
): string | null {
  const movedVerbatim = (): string | null => {
    if (existsSync(sealPathOf(from))) {
      renameSync(sealPathOf(from), sealPathOf(to));
      try {
        chmodSync(sealPathOf(to), 0o600);
      } catch {
        // The reader refuses a file it cannot hold; the move stands.
      }
    }
    return null;
  };
  if (signer === undefined || previous === null) return movedVerbatim();
  const seal = readSeal(
    from,
    `${EVENT_LOG_FILE}.${String(fromSlot)}`,
    signer.storeDir,
    signer.keyPrint,
    signer.key,
  );
  if (seal === null) return movedVerbatim();
  // The segment and its index already sit at the new slot when this runs; both are checked
  // against the seal's own signed claim before it is carried to a fresh signature.
  if (!sealedSegmentAgrees(to, seal)) return movedVerbatim();
  const fields: SealFields = {
    format: seal.format,
    keyPrint: seal.keyPrint,
    store: seal.store,
    segment: `${EVENT_LOG_FILE}.${String(toSlot)}`,
    firstSeq: seal.firstSeq,
    lastSeq: seal.lastSeq,
    lines: seal.lines,
    bytes: seal.bytes,
    digest: seal.digest,
    previous: previous === undefined ? seal.previous : previous,
    sealedAt: seal.sealedAt,
    index: seal.index,
  };
  const sealDigest = sealDigestOf(fields);
  const signature = signDomain(SEAL_DOMAIN, sealPayloadOf(fields), signer.key);
  writeAtomic(sealPathOf(to), `${JSON.stringify({ ...sealPayloadOf(fields), sealDigest, signature })}\n`);
  try {
    unlinkSync(sealPathOf(from));
  } catch {
    // The stale name beside the old slot fails its own name check; an orphan is not trusted.
  }
  return sealDigest;
}

/** The oldest slot is already unlinked, and a later step of that same rotation threw. */
class RotationRemovedError extends Error {
  constructor() {
    super('the event log could not be rotated');
    this.name = 'RotationRemovedError';
  }
}

function rotateEventLog(
  path: string,
  kept: number = EVENT_LOG_KEPT,
  signer?: SealSigner,
  plain = false,
): string | null {
  for (let n = 1; n < kept; n++) {
    const slot = `${path}.${String(n)}`;
    const problem = fileProblem(slot);
    if (problem !== null) return problem;
  }
  const oldest = `${path}.${String(kept - 1)}`;
  let removed = false;
  if (existsSync(oldest)) {
    unlinkSidecars(oldest);
    unlinkSync(oldest);
    removed = true;
  }
  try {
    return rotateSlots(path, kept, signer, plain);
  } catch (error) {
    if (removed) throw new RotationRemovedError();
    throw error;
  }
}

/** Shifts every younger slot up once the oldest has been removed. */
function rotateSlots(path: string, kept: number, signer: SealSigner | undefined, plain = false): string | null {
  // A moved seal names its predecessor at the new slot: the seal re-signed in the previous
  // iteration. The oldest retained slot's predecessor was just dropped, so its seal keeps the
  // predecessor it already names — a break a retained drop record declares.
  let predecessor: string | null | undefined = undefined;
  for (let n = kept - 2; n >= 1; n--) {
    const from = `${path}.${String(n)}`;
    const to = `${path}.${String(n + 1)}`;
    if (!existsSync(from)) {
      predecessor = undefined;
      continue;
    }
    const plainProof = plain ? plainIndexMoveProof(from, observeAppendRead) : null;
    renameSync(from, to);
    chmodSync(to, 0o600);
    // The index holds no name of its own; it travels with the segment untouched.
    if (existsSync(`${from}${INDEX_SUFFIX}`)) {
      renameSync(`${from}${INDEX_SUFFIX}`, `${to}${INDEX_SUFFIX}`);
      try {
        chmodSync(`${to}${INDEX_SUFFIX}`, 0o600);
      } catch {
        // The reader's triple check refuses a file it cannot read; the move stands.
      }
    }
    // Plain indexes bind the source inode/size/mtime and fingerprints, rather
    // than a signed slot name. They travel with the closed file under this lock.
    movePlainIndexes(from, to, plainProof, plain ? observeAppendRead : undefined);
    predecessor = moveSeal(from, to, n, n + 1, signer, predecessor);
  }
  if (existsSync(path)) {
    const plainProof = plain ? plainIndexMoveProof(path, observeAppendRead) : null;
    renameSync(path, `${path}.1`);
    chmodSync(`${path}.1`, 0o600);
    movePlainIndexes(path, `${path}.1`, plainProof, plain ? observeAppendRead : undefined);
  }
  return null;
}

/** A predecessor segment's seal digest, read before a rotation can move or drop it. */
function sealDigestOfSlot(
  path: string,
  slot: number,
  storeDir: string,
  home: string,
): { existed: boolean; sealDigest: string | null } {
  const segmentPath = `${path}.${String(slot)}`;
  if (heldAt(segmentPath).kind !== 'file') return { existed: false, sealDigest: null };
  const state = messageKeyState(home);
  if (state.kind !== 'key') return { existed: true, sealDigest: null };
  const seal = readSeal(
    segmentPath,
    `${EVENT_LOG_FILE}.${String(slot)}`,
    storeDir,
    keyPrintOfKey(state.key),
    state.key,
  );
  return { existed: true, sealDigest: seal?.sealDigest ?? null };
}

/** Seals the segment a rotation just closed, leaving it unsealed when the chain cannot carry it:
 *  a predecessor segment that carries no valid seal blocks this seal and every later one, and a
 *  drop with no sealed predecessor breaks the chain the same way. Best effort by construction —
 *  rotation never fails over a seal. */
function sealRotatedSegment(
  path: string,
  kept: number,
  storeDir: string,
  home: string,
  droppedPredecessor: { existed: boolean; sealDigest: string | null } | null,
): void {
  const state = messageKeyState(home);
  if (state.kind !== 'key') return;
  const keyPrint = keyPrintOfKey(state.key);
  let previous: string | null;
  if (kept > 2) {
    const predecessor = `${path}.2`;
    if (heldAt(predecessor).kind === 'file') {
      const seal = readSeal(predecessor, `${EVENT_LOG_FILE}.2`, storeDir, keyPrint, state.key);
      if (seal === null) return;
      previous = seal.sealDigest;
    } else {
      // No `.2` is the chain root only when nothing older survived the rotation; a surviving
      // segment below a hole means the chain is already broken.
      for (let n = 3; n < kept; n++) {
        if (heldAt(`${path}.${String(n)}`).kind === 'file') return;
      }
      previous = null;
    }
  } else {
    // The oldest slot this rotation dropped: its seal carries the chain across a declared drop.
    if (droppedPredecessor === null) return;
    if (droppedPredecessor.existed && droppedPredecessor.sealDigest === null) return;
    previous = droppedPredecessor.sealDigest;
  }
  sealSegment(`${path}.1`, `${EVENT_LOG_FILE}.1`, storeDir, keyPrint, state.key, previous);
}

/** Rotates the live file once, dropping the oldest slot and sealing the segment just closed. The
 *  dropped slot's verified range is captured before it is unlinked; a rotation problem is
 *  returned to the caller, a seal failure is not. */
function rotateLive(
  path: string,
  kept: number,
  storeDir: string,
  home: string,
  cause: 'age' | 'rotation',
  signedHistory = true,
): { dropped: DroppedSegment | null; problem: string | null } {
  if (!signedHistory) {
    // The 2026-12-16 OFF gate re-parsed 423 MB after rename invalidated old
    // signed slot names. Preserve their verified metadata BEFORE that rename,
    // and use an exact checked active catalog when one already exists.
    try { preservePlainRotation(path, kept, storeDir, home); } catch { /* Optional metadata; raw fallback remains. */ }
    const dropped = captureOldestSlot(path, kept, home, cause, false);
    try { return { dropped, problem: rotateEventLog(path, kept, undefined, true) }; }
    catch (error) {
      if (error instanceof RotationRemovedError) return { dropped, problem: error.message };
      throw error;
    }
  }
  const predecessor = kept === 2 ? sealDigestOfSlot(path, 1, storeDir, home) : null;
  const dropped = captureOldestSlot(path, kept, home, cause);
  const keyState = messageKeyState(home);
  const signer =
    keyState.kind === 'key'
      ? { storeDir, key: keyState.key, keyPrint: keyPrintOfKey(keyState.key) }
      : undefined;
  let problem: string | null;
  try {
    problem = rotateEventLog(path, kept, signer);
  } catch (error) {
    if (error instanceof RotationRemovedError) return { dropped, problem: error.message };
    throw error;
  }
  if (problem !== null) return { dropped: null, problem };
  try {
    sealRotatedSegment(path, kept, storeDir, home, predecessor);
  } catch {
    // The segment stays unsealed and is read and verified in full, as before seals existed.
  }
  return { dropped, problem: null };
}

/** Called under the existing event lock only. The signed verifier and format
 * remain unchanged; OFF copies their already checked index bytes, never signs
 * a replacement or infers proof from an unverified source. */
function preservePlainRotation(path: string, kept: number, store: string, home: string): void {
  if (!heldEventLocks.has(join(store, 'locks', 'events'))) return;
  const keyState = messageKeyState(home);
  if (keyState.kind === 'key') {
    let oldest = 0;
    for (let n = kept - 1; n >= 1; n--) if (heldAt(`${path}.${n}`).kind === 'file') { oldest = n; break; }
    let previous: string | null = null;
    for (let n = oldest; n >= 1; n--) {
      const segment = `${path}.${n}`;
      if (fileProblem(segment) !== null || heldAt(segment).kind !== 'file') break;
      const before = fileStamp(segment), indexBefore = fileStamp(indexPathOf(segment));
      const seal = readSeal(segment, `${EVENT_LOG_FILE}.${n}`, store, keyPrintOfKey(keyState.key), keyState.key);
      if (before === null || indexBefore === null || seal === null || before.size !== seal.bytes
        || (previous !== null && seal.previous !== previous)) break;
      const valid = drainSteps(verifiedIndexEntriesSteps(segment, seal, false));
      if (valid === null || !sameStamp(before, fileStamp(segment)) || !sameStamp(indexBefore, fileStamp(indexPathOf(segment)))) break;
      previous = seal.sealDigest;
      if (n < kept - 1 && readPlainIndex(segment, observeAppendRead)?.validated !== true) {
        copyVerifiedPlainIndex(segment, before, indexPathOf(segment), indexBefore, seal.index, observeAppendRead);
      }
    }
  }
  const live = cachedLiveEventOffsets(path);
  if (live === null) return;
  const writer = plainIndexWriter(path, live.stamp, observeAppendRead);
  try {
    for (const entry of live.entries()) writer.add({ ...entry.brief, offset: entry.offset,
      ...(entry.attempt === undefined ? {} : { attempt: entry.attempt }) }, entry.length);
    writer.finish();
  } finally { writer.abort(); }
}

/** The retention window a pass applies: the age a segment is kept after its last write, and the
 *  most the retained files together may hold. Both default to the shipping values. */
export type EventLogRetention = {
  maxTotalBytes?: number;
  retentionSeconds?: number;
};

function sizeOfFile(path: string): number {
  if (heldAt(path).kind !== 'file') return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** When the file was last written, or null when it is not a regular file this user owns. */
function writtenAtFile(path: string): number | null {
  if (heldAt(path).kind !== 'file') return null;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** One segment a pass dropped, with the verified sequence range it held (null when the segment
 *  held no verified record), the oldest sequence any drop record inside it had already declared,
 *  and the bounds that dropped it. */
type DroppedSegment = {
  name: string;
  bytes: number;
  oldestSeq: number | null;
  newestSeq: number | null;
  declaredOldest: number | null;
  bounds: ('age' | 'rotation' | 'total')[];
};

/** The verified sequence range of a signed log file, and the oldest sequence its drop records
 *  already declare. A segment is read this way before it is unlinked, so the drop can name the
 *  range it removes and carry forward a declaration it is about to remove. Null when the file
 *  cannot be read or holds no verified record. */
function verifiedRangeOf(
  path: string,
  home: string,
  signedHistory = true,
): { oldest: number; newest: number; declaredOldest: number | null } | null {
  if (!signedHistory) {
    try {
      return scanEventRange(path, parsePlainEventLine);
    } catch { return null; }
  }
  const keyState = messageKeyState(home);
  if (keyState.kind !== 'key') return null;
  const text = readNoFollow(path);
  if (text === null) return null;
  let oldest: number | null = null;
  let newest: number | null = null;
  let declaredOldest: number | null = null;
  for (const rawLine of text.split('\n')) {
    if (rawLine.trim() === '') continue;
    const parsed = parseSignedEventLine(rawLine);
    if (parsed === null) continue;
    if (!verifyDomain(EVENT_DOMAIN, parsed.payload as unknown as Json, parsed.signature, keyState.key)) {
      continue;
    }
    const seq = parsed.payload.seq;
    oldest = oldest === null ? seq : Math.min(oldest, seq);
    newest = newest === null ? seq : Math.max(newest, seq);
    const declared = parsed.payload.dropped_oldest_seq;
    if (parsed.payload.kind === 'team.event-log-dropped' && declared !== undefined) {
      declaredOldest = declaredOldest === null ? declared : Math.min(declaredOldest, declared);
    }
  }
  return oldest === null || newest === null ? null : { oldest, newest, declaredOldest };
}

/** The oldest sealed slot a rotation is about to unlink, captured before the rotation drops it. */
function captureOldestSlot(
  path: string,
  kept: number,
  home: string,
  cause: 'age' | 'rotation',
  signedHistory = true,
): DroppedSegment | null {
  const name = `${EVENT_LOG_FILE}.${String(kept - 1)}`;
  const slot = `${path}.${String(kept - 1)}`;
  if (heldAt(slot).kind !== 'file') return null;
  const range = verifiedRangeOf(slot, home, signedHistory);
  return {
    name,
    bytes: sizeOfFile(slot),
    oldestSeq: range?.oldest ?? null,
    newestSeq: range?.newest ?? null,
    declaredOldest: range?.declaredOldest ?? null,
    bounds: [cause],
  };
}

/** Seals the live file when its last write is older than the window: every record it holds was
 *  written before the window too, so the prune that follows may drop it as one segment. Returns
 *  the oldest sealed slot the rotation dropped, if any. */
function sealIdleLiveFile(
  path: string,
  home: string,
  kept: number,
  cutoffMs: number,
  storeDir: string,
  signedHistory = true,
): DroppedSegment | null {
  const writtenAt = writtenAtFile(path);
  if (writtenAt === null || writtenAt >= cutoffMs || sizeOfFile(path) === 0) return null;
  const rotated = rotateLive(path, kept, storeDir, home, 'age', signedHistory);
  if (rotated.problem !== null && rotated.dropped === null) throw new Error(rotated.problem);
  return rotated.dropped;
}

/** Drops the oldest sealed segment while the retained bytes are over the cap or the segment was
 *  last written before the window, oldest first. The live file is kept: it holds the newest
 *  records and the next append. A dropped file is unlinked whole and a surviving one is never
 *  rewritten, so every record still read is byte for byte the one that was verified. */
function pruneSealed(path: string, home: string, kept: number, options: EventLogRetention, signedHistory = true): DroppedSegment[] {
  const retentionSeconds = options.retentionSeconds ?? DEFAULT_EVENT_RETENTION_SECONDS;
  const maxTotal = options.maxTotalBytes ?? EVENT_LOG_TOTAL_BYTES;
  const cutoff = Date.now() - retentionSeconds * 1_000;
  const sealed: { name: string; path: string; size: number; writtenAt: number }[] = [];
  let total = sizeOfFile(path);
  for (let n = kept - 1; n >= 1; n--) {
    const candidate = `${path}.${String(n)}`;
    const writtenAt = writtenAtFile(candidate);
    if (writtenAt === null) continue;
    const size = sizeOfFile(candidate);
    sealed.push({ name: `${EVENT_LOG_FILE}.${String(n)}`, path: candidate, size, writtenAt });
    total += size;
  }
  const dropped: DroppedSegment[] = [];
  for (const segment of sealed) {
    const overCap = total > maxTotal;
    // Zero is the explicit keep-all word: no age bound, so the size cap alone drops.
    const tooOld = retentionSeconds > 0 && segment.writtenAt < cutoff;
    if (!overCap && !tooOld) break;
    const range = verifiedRangeOf(segment.path, home, signedHistory);
    try {
      unlinkSidecars(segment.path);
      unlinkSync(segment.path);
    } catch {
      break;
    }
    total -= segment.size;
    const bounds: DroppedSegment['bounds'] = [];
    if (overCap) bounds.push('total');
    if (tooOld) bounds.push('age');
    dropped.push({
      name: segment.name,
      bytes: segment.size,
      oldestSeq: range?.oldest ?? null,
      newestSeq: range?.newest ?? null,
      declaredOldest: range?.declaredOldest ?? null,
      bounds,
    });
  }
  return dropped;
}

/** Removes a seal or an index whose segment is gone. An older build prunes a segment without
 *  knowing the sidecars a newer build wrote beside it, so a downgrade can leave a seal pointing
 *  at nothing; the orphan is never read as evidence, and a missing segment is judged by the drop
 *  records that remain. Each removal is written once to the team log, and a sidecar that cannot
 *  be removed is left for the next sweep. Callers hold the append lock: a rotation moves a
 *  segment and its sidecars in separate steps, and a sweep between them would remove a live
 *  index. Best effort: the sweep never fails its caller. */
export function sweepOrphanedSidecars(
  project: string,
  root: string,
  home: string,
  options: { kept?: number } = {},
): string[] {
  const kept = options.kept ?? eventLogSettingsFor(root, home).kept;
  const path = eventLogPath(project, root, home);
  const segments: { segment: string; name: string }[] = [{ segment: path, name: EVENT_LOG_FILE }];
  for (let n = 1; n <= kept - 1; n++) {
    segments.push({ segment: `${path}.${String(n)}`, name: `${EVENT_LOG_FILE}.${String(n)}` });
  }
  const removed: string[] = [];
  for (const { segment, name } of segments) {
    if (heldAt(segment).kind !== 'missing') continue;
    for (const suffix of [SEAL_SUFFIX, INDEX_SUFFIX]) {
      const sidecar = `${segment}${suffix}`;
      if (heldAt(sidecar).kind !== 'file') continue;
      try {
        unlinkSync(sidecar);
      } catch {
        continue;
      }
      removed.push(`${name}${suffix}`);
      logLine(join(root, '.agents'), 'bus', 'event-log', `removed orphan ${name}${suffix}`);
    }
  }
  return removed;
}

/** One operational record per dropping pass. The `.agents/team.log` line names every segment the
 *  pass dropped; a signed `team.event-log-dropped` event appended to the live log names the
 *  dropped sequence range — its newest sequence is this pass's, its oldest carries forward the
 *  oldest sequence retention has dropped — and whether the age window or a size bound dropped it,
 *  so a reader, the reconcile pass and a gap-resync see a declared drop rather than an unexplained
 *  hole. The event is appended after the drop with no retention of its own, so it cannot recurse.
 *  Best effort: retention never fails the caller. */
function declareDrop(
  project: string,
  root: string,
  home: string,
  kept: number,
  options: EventLogRetention & { maxBytes?: number },
  drops: DroppedSegment[],
  session: string,
): void {
  if (drops.length === 0) return;
  const retentionSeconds = options.retentionSeconds ?? DEFAULT_EVENT_RETENTION_SECONDS;
  const maxTotal = options.maxTotalBytes ?? EVENT_LOG_TOTAL_BYTES;
  const maxBytes = options.maxBytes ?? MAX_EVENT_LOG_BYTES;
  const bytes = drops.reduce((sum, drop) => sum + drop.bytes, 0);
  const bounds: string[] = [];
  if (drops.some((drop) => drop.bounds.includes('rotation'))) bounds.push(`${String(maxBytes)} bytes`);
  if (drops.some((drop) => drop.bounds.includes('total'))) bounds.push(`${String(maxTotal)} bytes`);
  if (drops.some((drop) => drop.bounds.includes('age'))) bounds.push(`${String(retentionSeconds)}s old`);
  logLine(
    join(root, '.agents'),
    'bus',
    'event-log',
    `retention dropped ${drops.map((drop) => drop.name).join(', ')} (${String(bytes)} bytes; past ${bounds.join(' or ')})`,
  );

  const named = drops.filter(
    (drop): drop is DroppedSegment & { oldestSeq: number; newestSeq: number } =>
      drop.oldestSeq !== null && drop.newestSeq !== null,
  );
  const byAge = drops.some((drop) => drop.bounds.includes('age'));
  const bySize = drops.some((drop) => drop.bounds.includes('rotation') || drop.bounds.includes('total'));
  const reason = byAge && bySize ? 'age or size' : byAge ? 'age' : 'size';
  const indexed = streamAppendIndexOf(project, root, home, kept, 'all', eventLogSettingsFor(root, home).signedHistory);
  const retainedNewest = indexed.ok ? indexed.index.newestSeq : null;
  // The declared floor is the oldest sequence retention has dropped, carried forward from the
  // declaration records still retained and from those inside the segments this pass removes.
  // Without it, a size-capped log would drop each declaration with the segment that held it and
  // the older holes would look undeclared. A slot whose range cannot be read still gets a signed
  // drop: the range fields stay off it, so the hole is declared rather than only a team log line.
  let floor: number | null = null;
  const lower = (value: number | null): void => {
    if (value === null) return;
    floor = floor === null ? value : Math.min(floor, value);
  };
  for (const drop of drops) {
    lower(drop.oldestSeq);
    lower(drop.declaredOldest);
  }
  if (indexed.ok) {
    for (const record of indexed.index.duplicates.values()) {
      if (record.payload.kind !== 'team.event-log-dropped') continue;
      lower(record.payload.dropped_oldest_seq ?? null);
    }
  }
  const ranged = named.length > 0 && floor !== null;
  if (named.length > 0 && floor === null) return;
  const newest = ranged ? Math.max(...named.map((drop) => drop.newestSeq)) : null;
  const oldest = ranged ? floor : null;
  appendEvent(
    project,
    root,
    home,
    {
      ts: new Date().toISOString(),
      kind: 'team.event-log-dropped',
      session,
      record_id: ranged
        ? `retention:${String(oldest)}-${String(newest)}`
        : `retention:unreadable:${drops.map((drop) => drop.name).join(',')}`,
      reason,
      ...(ranged && oldest !== null && newest !== null
        ? { dropped_oldest_seq: oldest, dropped_newest_seq: newest }
        : {}),
    },
    {
      kept,
      deduplicate: true,
      retain: false,
      ...(ranged && newest !== null && retainedNewest === null ? { seqOverride: newest + 1 } : {}),
    },
  );
}

/** Applies the retention window without appending: an idle live file is sealed, then the oldest
 *  sealed segments are dropped while the log is over the cap or a segment is past the age window.
 *  The bus calls this at start, so a team that comes back after an idle month drops its old
 *  segments before its first event; the pass leaves one signed drop record naming what it
 *  dropped. Best effort: retention never fails the caller. */
export function pruneEventLog(
  project: string,
  root: string,
  home: string,
  options: EventLogRetention & { kept?: number; session?: string; lockWaitMs?: number } = {},
): void {
  try {
    const signedHistory = eventLogSettingsFor(root, home).signedHistory;
    // The team's words answer whatever the caller left out; a caller that names all three is
    // never sent through the policy store.
    const settings =
      options.kept === undefined || options.retentionSeconds === undefined
        ? eventLogSettingsFor(root, home)
        : null;
    const kept = options.kept ?? settings?.kept ?? EVENT_LOG_KEPT;
    const retentionSeconds =
      options.retentionSeconds ?? settings?.retentionSeconds ?? DEFAULT_EVENT_RETENTION_SECONDS;
    const retention: EventLogRetention = {
      ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
      retentionSeconds,
    };
    const storeDir = storePath(project, root, home);
    if (ensureStoreLadder(storeDir, home) !== null) return;
    // The whole pass holds the append lock: its rotation and drops move the retained files the
    // append scans, and its declaration precomputes a sequence override before appending. A
    // writer that slipped between those two steps could mint that same sequence.
    // A key already held answers busy immediately when the caller asked not to wait. Pausing
    // here holds the loop for the default, including the start path before the bus is serving.
    withEventLock(storeDir, () => {
      const path = eventLogPath(project, root, home);
      const drops: DroppedSegment[] = [];
      // Under keep-all there is no age to seal against; the live segment is bounded by its size.
      if (retentionSeconds > 0) {
        const sealed = sealIdleLiveFile(path, home, kept, Date.now() - retentionSeconds * 1_000, storeDir, signedHistory);
        if (sealed !== null) drops.push(sealed);
      }
      drops.push(...pruneSealed(path, home, kept, retention, signedHistory));
      // Sidecars whose segment a downgrade (or an older build's prune) removed stay behind in
      // slots retention never reaches; the sweep runs under this same lock so it cannot catch a
      // rotation between the segment rename and its sidecar moves.
      sweepOrphanedSidecars(project, root, home, { kept });
      declareDrop(project, root, home, kept, retention, drops, options.session ?? project);
    }, options.lockWaitMs);
  } catch (error) {
    // A busy key is the caller's to retry. Any other failure stays best-effort.
    if (error instanceof LockBusyError) throw error;
  }
}

const OPTIONAL_STRING_FIELDS = [
  'from',
  'to',
  'seat',
  'subject',
  'thread',
  'via',
  'reason',
  'prompt',
  'rule',
  'config_key',
  'config_level',
  'config_old',
  'config_new',
  'entity', 'project', 'team_id', 'integration_branch', 'integration_head',
  'opened_by', 'closed_by', 'previous', 'cycle',
  'role', 'dialog_class', 'scope_match', 'question_summary', 'blocked_since',
  'reconciled',
  'outcome',
  'presence_state',
  'presence_event',
  'presence_source',
  'presence_binding',
  'presence_event_id',
  'presence_observed_at',
  'status_binding', 'status_source', 'status_availability', 'status_advisory',
  'status_continuity', 'status_gate', 'status_process_confirmation', 'status_reason',
] as const;

const OPTIONAL_SEQUENCE_FIELDS = ['dropped_oldest_seq', 'dropped_newest_seq', 'presence_seq', 'status_seq', 'attempt'] as const;

/** Measured quantities carry a zero legitimately: an attempt refused before it dialed took no
 *  time. They are not sequences, and the one-based check above would refuse the honest value. */
const OPTIONAL_MEASURE_FIELDS = ['ms', 'submit_ms', 'working_ms'] as const;

/** The shape every event's `record_id` must have: a generated token — a UUID, a digest, or a
 *  colon-joined name — never free text. The append index searches a retained line for the id as a
 *  literal substring before parsing it (`findVerifiedRecord`), which is sound only while
 *  `JSON.stringify` leaves every character of the id unescaped: an id holding a quote or a
 *  backslash would spell differently in the serialized line, and the search could miss the very
 *  record the append is a duplicate of. Parse refuses an id outside this charset for that reason,
 *  so the lemma is enforced where a payload enters, not assumed where a line is searched. */
export const EVENT_RECORD_ID = /^[A-Za-z0-9:._-]{1,200}$/;

const ALLOWED_PAYLOAD_KEYS = new Set<string>([
  'v',
  'seq',
  'ts',
  'kind',
  'session',
  'record_id',
  'until',
  'target_path',
  ...OPTIONAL_STRING_FIELDS,
  ...OPTIONAL_SEQUENCE_FIELDS,
  ...OPTIONAL_MEASURE_FIELDS,
]);

export function parseEventPayload(value: unknown): EventPayload | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) return null;
  }
  if (obj.kind === 'seat.dialog-blocked' && !dialogPayloadAllowed(obj)) return null;
  if (obj.v !== 1) return null;
  if (typeof obj.seq !== 'number' || !Number.isInteger(obj.seq) || obj.seq < 1) return null;
  if (typeof obj.ts !== 'string' || obj.ts === '' || !Number.isFinite(Date.parse(obj.ts))) return null;
  if (!isEventKind(obj.kind)) return null;
  if (typeof obj.session !== 'string' || obj.session === '') return null;
  if (typeof obj.record_id !== 'string' || !EVENT_RECORD_ID.test(obj.record_id)) return null;

  const payload: EventPayload = {
    v: 1,
    seq: obj.seq,
    ts: obj.ts,
    kind: obj.kind,
    session: obj.session,
    record_id: obj.record_id,
  };
  for (const field of OPTIONAL_STRING_FIELDS) {
    if (field in obj && obj[field] !== undefined) {
      if (typeof obj[field] !== 'string' || obj[field] === '') return null;
      payload[field] = obj[field] as string;
    }
  }
  if ('target_path' in obj) {
    if (obj.target_path !== null && typeof obj.target_path !== 'string') return null;
    payload.target_path = obj.target_path as string | null;
  }
  if ('until' in obj) {
    if (obj.until !== null && (typeof obj.until !== 'string' || !Number.isFinite(Date.parse(obj.until)))) return null;
    payload.until = obj.until as string | null;
  }
  for (const field of OPTIONAL_SEQUENCE_FIELDS) {
    if (field in obj && obj[field] !== undefined) {
      const value = obj[field];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return null;
      payload[field] = value;
    }
  }
  for (const field of OPTIONAL_MEASURE_FIELDS) {
    if (field in obj && obj[field] !== undefined) {
      const value = obj[field];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
      payload[field] = value;
    }
  }
  return payload;
}

export function parseSignedEventLine(raw: string): SignedEventRecord | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !keys.every((k) => k === 'payload' || k === 'signature')) return null;
  if (typeof obj.signature !== 'string' || obj.signature === '') return null;
  const payload = parseEventPayload(obj.payload);
  if (payload === null) return null;
  return { payload, signature: obj.signature };
}

/** Plain history accepts both old signed wrappers and new unsigned wrappers.
 * This parser is never used to authenticate an arriving message. */
export function parsePlainEventLine(raw: string): SignedEventRecord | null {
  try {
    const obj: unknown = JSON.parse(raw);
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const row = obj as Record<string, unknown>;
    if (Object.keys(row).some(key => key !== 'payload' && key !== 'signature')) return null;
    const payload = parseEventPayload(row.payload);
    return payload === null ? null : { payload, signature: typeof row.signature === 'string' ? row.signature : '' };
  } catch { return null; }
}

function* streamOffsetsOf(project: string, root: string, home: string, kept: number, signedHistory = false, useSeals = true, onRead?: SourceReadObserver): Generator<void,
  { ok: true; index: OffsetIndex; path: string; parse: (line: string) => SignedEventRecord | null; checked: () => number } | EventReadFailure, void> {
  const store = storePath(project, root, home);
  for (const level of [dirname(storesFolder(home)), storesFolder(home), store]) {
    const problem = ladderProblem(level);
    if (problem !== null) return { ok: false, reason: problem };
  }
  const path = eventLogPath(project, root, home);
  const files = Array.from({ length: kept }, (_, at) => at === kept - 1 ? path : `${path}.${String(kept - 1 - at)}`);
  for (const file of files) {
    const problem = fileProblem(file);
    if (problem !== null) return { ok: false, reason: problem };
  }
  let checked = 0;
  const keyState = signedHistory ? messageKeyState(home) : null;
  const parse = signedHistory ? (line: string): SignedEventRecord | null => {
    const record = parseSignedEventLine(line);
    if (record === null) return null;
    checked++;
    return keyState?.kind === 'key' && verifyDomain(EVENT_DOMAIN, record.payload as unknown as Json, record.signature, keyState.key) ? record : null;
  } : parsePlainEventLine;
  const sealed = new Map<string, SealedOffsetSource>();
  // The 2026-12-16 stores retain seals made before history verification was
  // disabled. A verified seal/index is still a valid metadata shortcut under
  // OFF; it never enables payload signature checks or creates new seals.
  const sealStamp = useSeals ? closedSealStamp(project, root, home, kept, !signedHistory) : '';
  if (useSeals) {
    const summary = yield* sealSummarySteps(project, root, home, kept, signedHistory, true);
    if (!summary.ok) return summary;
    for (const segment of summary.segments) {
      if (segment.state !== 'sealed' || segment.seal === undefined) continue;
      const seal = segment.seal;
      const indexStamp = fileStamp(indexPathOf(segment.path));
      if (indexStamp === null) return { ok: false, reason: 'the sealed index changed before its read' };
      sealed.set(segment.path, { digest: seal.digest,
        entries: slot => sealedOffsetEntries(segment.path, seal, indexStamp, slot) });
    }
  }
  if (!signedHistory && useSeals) {
    for (const file of files.slice(0, -1)) {
      if (sealed.has(file)) continue;
      const plain = readPlainIndex(file, onRead);
      if (plain === null) continue;
      if (!plain.validated) {
        const valid = yield* verifiedIndexEntriesSteps(file, plain.manifest, false, plain.path);
        if (valid === null) continue;
        rememberPlainIndex(file, plain);
      }
      sealed.set(file, { digest: plain.manifest.index.digest,
        entries: slot => sealedOffsetEntries(file, plain.manifest, plain.stamp, slot, plain.path) });
    }
  }
  try {
    const index = yield* eventOffsetsSteps(files, parse,
      { scope: `${signedHistory ? 'signed' : 'plain'}:${keyPrintOf(home)}:${useSeals ? createHash('sha256').update(sealStamp).digest('hex') : 'raw'}`,
        verifyPrefix: signedHistory, ...(onRead === undefined ? {} : { onRead }), ...(sealed.size === 0 ? {} : { sealed }) });
    if (useSeals && sealStamp !== closedSealStamp(project, root, home, kept, !signedHistory)) {
      return eventReadFailure(new EventSourceChangedError(), 'the event log changed while checking its seals');
    }
    if (!signedHistory && useSeals && index.complete && index.unverified === 0) {
      yield* backfillPlainIndexesSteps(store, index, sealed, onRead);
    }
    return { ok: true, index, path, parse, checked: () => checked };
  }
  catch (error) { return eventReadFailure(error, 'the event log changed or could not be read'); }
}

/** OFF backfill uses the already parsed disk catalog, not a second payload
 * scan. Publication is serialized with append/rotation. A busy lock leaves the
 * source readable and defers only this optional optimization to the next pass. */
function* backfillPlainIndexesSteps(store: string, index: OffsetIndex, known: ReadonlyMap<string, SealedOffsetSource>, onRead?: SourceReadObserver): Generator<void, void, void> {
  if (!index.files.slice(0, -1).some(file => !known.has(file))) return;
  const lockDir = join(store, 'locks', 'events');
  let release: (() => void) | undefined, writer: ReturnType<typeof plainIndexWriter> | undefined;
  let rows = 0;
  const finish = () => { try { writer?.finish(); } finally { writer = undefined; if (release) { heldEventLocks.delete(lockDir); release(); release = undefined; } } };
  try {
    // Missing indexes need only their own spans. Iterating all entries before
    // skipping known files decoded history and retained its random-access pages
    // (2026-12-16 OFF daemon memory comparison).
    for (let file = 0; file < index.files.length - 1; file++) {
      const path = index.files[file]!;
      if (known.has(path)) continue;
      // Synchronous append may already hold this lock. A sliced read must
      // acquire its own hold and mark every yield so nested appends refuse.
      if (heldEventLocks.has(lockDir)) {
        if (eventLockYielding.has(lockDir)) return;
      } else {
        try { release = acquireLock(lockDir, { waitMs: 0 }); }
        catch (error) { if (error instanceof LockBusyError) return; throw error; }
        heldEventLocks.add(lockDir);
      }
      const expected = index.stamps[file];
      if (expected == null || !sameStamp(expected, fileStamp(path))) return;
      writer = plainIndexWriter(path, expected, onRead);
      for (const entry of segmentEventOffsets(index, file)) {
        writer.add({ ...entry.brief, offset: entry.offset, ...(entry.attempt === undefined ? {} : { attempt: entry.attempt }) }, entry.length);
        if (++rows % READ_EVENTS_SLICE_LINES === 0) yield* yieldEventLock(lockDir);
      }
      finish();
    }
  } finally {
    writer?.abort();
    if (release) { heldEventLocks.delete(lockDir); release(); }
  }
}

function* streamEventsSteps(project: string, root: string, home: string, kept: number,
  wanted: (entry: EventBrief) => boolean = () => true, signedHistory = false, after?: number, useSeals = true): Generator<void, EventReadResult, void> {
  const opened = yield* streamOffsetsOf(project, root, home, kept, signedHistory, useSeals);
  if (!opened.ok) return opened;
  const events: SignedEventRecord[] = [];
  let unverified = opened.index.unverified;
  let count = 0;
  let start = 0;
  const end = opened.index.entries.length;
  const oldestSeq = opened.index.entries.get(0)?.seq ?? null;
  const newestSeq = opened.index.entries.get(end - 1)?.seq ?? null;
  if (after !== undefined && opened.index.ordered) {
    let high = end;
    while (start < high) {
      const middle = Math.floor((start + high) / 2);
      if (opened.index.entries.get(middle)!.seq <= after) start = middle + 1; else high = middle;
    }
  }
  try {
    for (let at = start; at < end; at++) {
      const entry = opened.index.entries.get(at)!;
      if (wanted(entry)) {
        const record = eventAt(opened.index, entry, opened.parse);
        if (record === null) throw new Error('the event log changed while reading a record');
        events.push(record);
      }
      if (++count % READ_EVENTS_SLICE_LINES === 0) yield;
    }
  } catch (error) {
    if (error instanceof EventSourceChangedError) return eventReadFailure(error, 'the event log changed during read');
    // A selected original that disagrees with trusted metadata invalidates the
    // shortcut, never its signature check. Retry by verifying the retained bytes.
    if (useSeals) return yield* streamEventsSteps(project, root, home, kept, wanted, signedHistory, after, false);
    return { ok: false, reason: 'the event log changed or could not be read' };
  }
  return { ok: true, events, unverified, checked: opened.checked(), full: opened.index.full, path: opened.path,
    oldestSeq, newestSeq };
}

type StreamAppendResult = { ok: true; index: {
  duplicates: Map<string, SignedEventRecord>; newestSeq: number | null; path: string; files: (LogFileStamp | null)[]; source: OffsetIndex;
} } | EventReadFailure;
function streamAppendIndexOf(project: string, root: string, home: string, kept: number, wanted: WantedKey | 'all' | null, signedHistory = false, useSeals = true): StreamAppendResult {
  const opened = drainSteps(streamOffsetsOf(project, root, home, kept, signedHistory, useSeals, observeAppendRead));
  if (!opened.ok) return opened;
  const duplicates = new Map<string, SignedEventRecord>();
  const entries = wanted === 'all' ? opened.index.drops
    : wanted === null ? [] : opened.index.entries.matching(wanted.key);
  try {
    for (const entry of entries) {
      const record = eventAt(opened.index, entry, opened.parse, observeAppendRead);
      if (record === null) throw new Error('the event log changed while reading a duplicate');
      if ((!signedHistory || verifySignedEvent(record, home)) && !duplicates.has(offsetKey(record.payload))) duplicates.set(offsetKey(record.payload), record);
    }
  } catch {
    if (useSeals) return streamAppendIndexOf(project, root, home, kept, wanted, signedHistory, false);
    return { ok: false as const, reason: 'the event log changed while reading a duplicate' };
  }
  let newestSeq = opened.index.entries.at(-1)?.seq ?? null;
  // Enabling signatures after a plain period must not reset the sequence. A
  // legacy plain tail sets a counter floor only; it authenticates no event.
  const last = opened.index.entries.at(-1);
  const end = last === undefined ? 0 : last.offset + last.length + 1;
  if (signedHistory && (opened.index.stamps.at(-1)?.size ?? 0) > (last?.file === opened.index.files.length - 1 ? end : 0)) {
    const plain = drainSteps(streamOffsetsOf(project, root, home, kept, false, true, observeAppendRead));
    if (!plain.ok) return plain;
    const tail = plain.index.entries.at(-1);
    if (tail !== undefined && eventAt(plain.index, tail, parsePlainEventLine, observeAppendRead)?.signature === '') newestSeq = Math.max(newestSeq ?? 0, tail.seq);
  }
  return { ok: true as const, index: { duplicates, newestSeq,
    path: opened.path, files: opened.index.stamps, source: opened.index } };
}

type BriefLookup = { kind: string; record_id: string; session: string; attempt?: number };
type BriefFound = { ok: true; entry: EventBrief | null } | EventReadFailure;
export type EventBriefCatalog = {
  readonly path: string;
  readonly full: boolean;
  readonly checked: number;
  readonly oldestSeq: number | null;
  readonly newestSeq: number | null;
  readonly unverified: number;
  readonly unsealed: number;
  readonly sealedNewestSeq: number | null;
  entries(): Generator<EventBrief, void, void>;
  find(wanted: BriefLookup): BriefFound;
};

/** A pass takes one checked source snapshot. Membership probes use the disk
 * hash table and selected original records, without statting every retained
 * file or retaining every id on each query. A changed record still fails closed. */
export function* openEventBriefCatalogSteps(project: string, root: string, home: string,
  options: { kept?: number } = {},
): Generator<void, { ok: true; catalog: EventBriefCatalog } | EventReadFailure, void> {
  const settings = eventLogSettingsFor(root, home);
  const opened = yield* streamOffsetsOf(project, root, home, options.kept ?? settings.kept, settings.signedHistory);
  if (!opened.ok) return opened;
  const seals = yield* sealSummarySteps(project, root, home, options.kept ?? settings.kept, settings.signedHistory);
  if (!seals.ok) return seals;
  return { ok: true, catalog: {
    path: opened.path, full: opened.index.full,
    get checked() { return opened.checked(); },
    oldestSeq: opened.index.entries.at(0)?.seq ?? null,
    newestSeq: opened.index.entries.at(-1)?.seq ?? null,
    unverified: opened.index.unverified, ...seals.value,
    *entries() { yield* opened.index.entries.briefs(); },
    find(wanted) {
      try {
        for (const entry of opened.index.entries.matching(offsetKey(wanted))) {
          const record = eventAt(opened.index, entry, opened.parse);
          if (record === null) return { ok: false, reason: 'the event log changed while reading a record' };
          return { ok: true, entry: entry.brief };
        }
        return { ok: true, entry: null };
      } catch (error) { return eventReadFailure(error, 'the event log changed or could not be read'); }
    },
  } };
}

/** Synchronous callers drain the same checked catalog opening. */
export function openEventBriefCatalog(project: string, root: string, home: string,
  options: { kept?: number } = {},
): { ok: true; catalog: EventBriefCatalog } | EventReadFailure {
  return drainSteps(openEventBriefCatalogSteps(project, root, home, options));
}

/** One-off history membership. Repeated probes should share a pass catalog. */
export function findEventBrief(project: string, root: string, home: string,
  wanted: BriefLookup, options: { kept?: number } = {},
): BriefFound {
  const opened = openEventBriefCatalog(project, root, home, options);
  return opened.ok ? opened.catalog.find(wanted) : opened;
}

/** Streaming bootstrap for per-seat reductions, with no full retained array. */
export function* iterateEventBriefs(project: string, root: string, home: string,
  options: { kept?: number } = {},
): Generator<EventBrief, void, void> {
  const opened = openEventBriefCatalog(project, root, home, options);
  if (!opened.ok) throw new Error(opened.reason);
  yield* opened.catalog.entries();
}

export function verifySignedEvent(record: SignedEventRecord, home: string): boolean {
  const state = messageKeyState(home);
  if (state.kind !== 'key') return false;
  return verifyDomain(EVENT_DOMAIN, record.payload as unknown as Json, record.signature, state.key);
}

/** The retained lines one slice of a read parses, verifies or hashes before yielding, and the
 *  budget a sliced read may hold the loop before it gives a turn back. A slice stays in the tens
 *  of milliseconds on a retained log at the size cap. */
const READ_EVENTS_SLICE_LINES = 64;
const READ_EVENTS_SLICE_MS = 2;

function drainSteps<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

/** Drains a sliced read, giving the event loop a turn whenever a slice has used its budget. */
async function driveSteps<T>(steps: Generator<void, T, void>): Promise<T> {
  let since = performance.now();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (performance.now() - since < READ_EVENTS_SLICE_MS) continue;
    await new Promise<void>((done) => setImmediate(done));
    since = performance.now();
  }
}

/** One retained sealed slot as start verification found it. `sealed` means the seal verified,
 *  the segment's size matches the seal and the index matches the signed triple; anything else is
 *  `unsealed` (with the reason) or `missing`, and an untrusted slot breaks the chain of every
 *  newer seal. */
export type SealCheck = {
  name: string;
  slot: number;
  path: string;
  state: 'sealed' | 'unsealed' | 'missing';
  why?: 'no-seal' | 'bad-seal' | 'size' | 'index' | 'chain';
  seal?: StoredSeal;
  entries?: SegmentIndexEntry[];
};

export type SealCheckResult =
  | {
      ok: true;
      /** The retained slots present, oldest first, up to the newest sealed one. */
      segments: SealCheck[];
      /** The open segment, stat'd but never read here: it is the one segment a start reads. */
      open: { path: string; size: number } | null;
      /** One line per untrusted segment, for the `.agents/team.log` report. */
      problems: string[];
    }
  | EventReadFailure;

/** The companion index, read and checked against the seal's signed triple before any offset in
 *  it is trusted. Null when the file is missing, changed, or holds a line this build cannot
 *  spell — the segment is then unsealed for the read, exactly like a bad seal. */
function* verifiedIndexEntriesSteps(segmentPath: string, seal: Pick<StoredSeal, 'bytes' | 'index'>, collect: boolean, path = indexPathOf(segmentPath)):
  Generator<void, SegmentIndexEntry[] | null, void> {
  if (fileProblem(path) !== null) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile() || (process.getuid !== undefined && before.uid !== process.getuid())) return null;
    if (before.size !== seal.index.bytes) return null;
    // The catalog/migration path checks the same signed triple and row grammar without
    // retaining every row. Explicit verifyEventLogSeals callers still request their array.
    // 64 KiB matches the streamed offset reader; 64 rows matches its read slice.
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder('utf8');
    const digest = createHash('sha256');
    const entries: SegmentIndexEntry[] = [];
    let pending = '', bytes = 0, lines = 0, lastOffset = -1;
    const rowOf = (line: string): boolean => {
      if (line === '') return true;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return false; }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
      const row = parsed as Record<string, unknown>;
      if (typeof row['seq'] !== 'number' || !Number.isInteger(row['seq']) || row['seq'] < 1) return false;
      if (typeof row['offset'] !== 'number' || !Number.isInteger(row['offset']) || row['offset'] < 0) return false;
      if (typeof row['kind'] !== 'string' || typeof row['record_id'] !== 'string' || typeof row['session'] !== 'string') return false;
      if (row['kind'] === 'seat.dialog-blocked' && (!Number.isSafeInteger(row['attempt']) || (row['attempt'] as number) < 1)) return false;
      if (row['offset'] <= lastOffset || row['offset'] >= seal.bytes) return false;
      lastOffset = row['offset'];
      lines++;
      if (collect) entries.push(row as unknown as SegmentIndexEntry);
      return true;
    };
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      const text = count === 0 ? decoder.end() : decoder.write(chunk.subarray(0, count));
      // Hash decoded UTF-8 exactly as the former readNoFollow/Buffer.from check did.
      bytes += Buffer.byteLength(text);
      if (bytes > seal.index.bytes) return null;
      digest.update(text, 'utf8');
      pending += text;
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        if (!rowOf(pending.slice(0, newline))) return null;
        pending = pending.slice(newline + 1);
        if (lines > 0 && lines % READ_EVENTS_SLICE_LINES === 0) yield;
      }
      if (count === 0) break;
      yield;
    }
    if (pending !== '' && !rowOf(pending)) return null;
    const after = fstatSync(fd);
    if (!sameStamp(before, after) || !sameStamp(after, fileStamp(path))) return null;
    return bytes === seal.index.bytes && lines === seal.index.lines && digest.digest('hex') === seal.index.digest ? entries : null;
  } catch { return null; }
  finally { if (fd !== null) closeSync(fd); }
}

/** Replay a previously verified sidecar into the anonymous disk catalog, one
 * row at a time. Recheck its signed digest and descriptor/path stamps before the
 * catalog can be published. Never retain a sealed index array or payload buffer.
 * Compatibility contract: the sealed-source controls in bus-log-hydrate and
 * bus-log-cursor-seal require unrelated sealed source bytes to stay unread. */
function* sealedOffsetEntries(segmentPath: string, seal: Pick<StoredSeal, 'bytes' | 'index'>, expected: LogFileStamp, slot: number, path = indexPathOf(segmentPath)): Generator<EventOffset, void, void> {
  if (fileProblem(path) !== null) throw new Error('the sealed index is unsafe');
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd);
    if (!sameStamp(before, expected) || !before.isFile() || before.size !== seal.index.bytes
      || (process.getuid !== undefined && before.uid !== process.getuid())) throw new Error('the sealed index changed');
    const chunk = Buffer.allocUnsafe(64 * 1024), decoder = new StringDecoder('utf8'), digest = createHash('sha256');
    let pending = '', previous: SegmentIndexEntry | undefined, bytes = 0, lines = 0;
    const entry = (row: SegmentIndexEntry, end: number): EventOffset => {
      if (!Number.isSafeInteger(row.offset) || row.offset < 0 || end <= row.offset || end > seal.bytes) throw new Error('the sealed index has an invalid offset');
      return new EventOffset(briefOfEntry(row), slot, row.offset, end - row.offset - 1, row.attempt);
    };
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      const text = count === 0 ? decoder.end() : decoder.write(chunk.subarray(0, count));
      bytes += Buffer.byteLength(text); digest.update(text, 'utf8'); pending += text;
      if (bytes > seal.index.bytes) throw new Error('the sealed index grew');
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const raw = pending.slice(0, newline); pending = pending.slice(newline + 1);
        if (raw === '') continue;
        const row = JSON.parse(raw) as SegmentIndexEntry;
        if (previous !== undefined) yield entry(previous, row.offset);
        previous = row; lines++;
      }
      if (count === 0) break;
    }
    if (pending !== '' || previous === undefined || lines !== seal.index.lines || bytes !== seal.index.bytes
      || digest.digest('hex') !== seal.index.digest || !sameStamp(before, fstatSync(fd))
      || !sameStamp(before, fileStamp(path))) throw new Error('the sealed index changed during its read');
    yield entry(previous, seal.bytes);
  } finally { closeSync(fd); }
}

/**
 * Verifies the retained sealed set at start without reading one byte of a sealed segment: every
 * seal is read, checked for format, key print, store, segment name and signature, then chained
 * oldest to newest. A segment is trusted only when its seal verifies, its file is present at the
 * sealed byte count and its index matches the signed triple. A missing, unreadable or mismatched
 * seal or index, a changed size, or a predecessor that is not itself a trusted sealed segment
 * marks the slot unsealed; the caller reads it in full through the ordinary verified path. The
 * open segment is stat'd and named here, never read.
 */
export function verifyEventLogSeals(
  project: string, root: string, home: string, options: { kept?: number } = {},
): SealCheckResult {
  return drainSteps(verifyEventLogSealsSteps(project, root, home, options, true));
}

function* verifyEventLogSealsSteps(
  project: string, root: string, home: string, options: { kept?: number }, collect: boolean,
  readExistingSeals = false,
): Generator<void, SealCheckResult, void> {
  const kept = options.kept ?? eventLogSettingsFor(root, home).kept;
  const storeDir = storePath(project, root, home);
  const stateRoot = storesFolder(home);
  const configDir = dirname(stateRoot);
  for (const level of [configDir, stateRoot, storeDir]) {
    const problem = ladderProblem(level);
    if (problem !== null) return { ok: false, reason: problem };
  }

  const path = join(storeDir, EVENT_LOG_FILE);
  for (let n = kept - 1; n >= 1; n--) {
    const problem = fileProblem(`${path}.${String(n)}`);
    if (problem !== null) return { ok: false, reason: problem };
  }
  const openProblem = fileProblem(path);
  if (openProblem !== null) return { ok: false, reason: openProblem };

  if (!readExistingSeals && !eventLogSettingsFor(root, home).signedHistory) {
    const segments: SealCheck[] = [];
    for (let n = kept - 1; n >= 1; n--) {
      const segment = `${path}.${String(n)}`;
      if (heldAt(segment).kind === 'file') segments.push({ name: `${EVENT_LOG_FILE}.${String(n)}`,
        slot: n, path: segment, state: 'unsealed', why: 'no-seal' });
    }
    return { ok: true, segments, open: heldAt(path).kind === 'file' ? { path, size: sizeOfFile(path) } : null, problems: [] };
  }

  const keyState = messageKeyState(home);
  const key = keyState.kind === 'key' ? keyState.key : null;
  const keyPrint = keyPrintOf(home);

  // The oldest slot present is where the retained chain begins; slots above it were never
  // reached, so their absence is not a hole. A gap below it is.
  let oldestPresent = 0;
  for (let n = kept - 1; n >= 1; n--) {
    if (heldAt(`${path}.${String(n)}`).kind === 'file') {
      oldestPresent = n;
      break;
    }
  }

  const segments: SealCheck[] = [];
  const problems: string[] = [];
  // The slot processed just before: its seal digest and whether that seal is trusted.
  let predecessor: { digest: string; trusted: boolean } | null = null;
  for (let n = oldestPresent; n >= 1; n--) {
    const segmentPath = `${path}.${String(n)}`;
    const name = `${EVENT_LOG_FILE}.${String(n)}`;
    if (heldAt(segmentPath).kind !== 'file') {
      segments.push({ name, slot: n, path: segmentPath, state: 'missing' });
      problems.push(`${name}: segment file is missing`);
      predecessor = { digest: '', trusted: false };
      continue;
    }
    const seal = readSeal(segmentPath, name, storeDir, keyPrint, key);
    if (seal === null) {
      const why = existsSync(sealPathOf(segmentPath)) ? 'bad-seal' : 'no-seal';
      segments.push({ name, slot: n, path: segmentPath, state: 'unsealed', why });
      problems.push(`${name}: ${why === 'no-seal' ? 'seal file is missing' : 'seal does not verify'}`);
      predecessor = { digest: '', trusted: false };
      continue;
    }
    const size = sizeOfFile(segmentPath);
    if (size !== seal.bytes) {
      segments.push({ name, slot: n, path: segmentPath, state: 'unsealed', why: 'size' });
      problems.push(`${name}: size ${String(size)} differs from the sealed ${String(seal.bytes)}`);
      predecessor = { digest: seal.sealDigest, trusted: false };
      continue;
    }
    const entries = yield* verifiedIndexEntriesSteps(segmentPath, seal, collect);
    if (entries === null) {
      segments.push({ name, slot: n, path: segmentPath, state: 'unsealed', why: 'index' });
      problems.push(`${name}: index does not match its seal`);
      predecessor = { digest: seal.sealDigest, trusted: false };
      continue;
    }
    if (predecessor !== null && (!predecessor.trusted || seal.previous !== predecessor.digest)) {
      segments.push({ name, slot: n, path: segmentPath, state: 'unsealed', why: 'chain' });
      problems.push(`${name}: predecessor is not a trusted sealed segment`);
      predecessor = { digest: seal.sealDigest, trusted: false };
      continue;
    }
    segments.push({ name, slot: n, path: segmentPath, state: 'sealed', seal, ...(collect ? { entries } : {}) });
    predecessor = { digest: seal.sealDigest, trusted: true };
  }

  const open = heldAt(path).kind === 'file' ? { path, size: sizeOfFile(path) } : null;
  return { ok: true, segments, open, problems };
}

type SealSetCache = { stamp: string; value: SealCheckResult };

// Source: mirrors `sealSummaries` (below) and `MAX_INDEX_STORES = 64` in `src/bus/offsets.ts`.
const SEAL_SET_CHECKS_LIMIT = 64;
const sealSetChecks = new Map<string, SealSetCache>();

/** Test/diagnostic inspection: current number of cached seal-set entries. */
export function sealSetChecksSize(): number {
  return sealSetChecks.size;
}

function stampText(stamp: LogFileStamp | null): string {
  return stamp === null ? '-' : `${String(stamp.ino)}:${String(stamp.size)}:${String(stamp.mtimeMs)}:${String(stamp.ctimeMs)}`;
}

/** A stamp of every file the seal check reads or stats: each retained segment, its seal and its
 *  index, then the open segment. Any change to one of them makes the check run again, and nothing
 *  else does. */
function sealSetStamp(project: string, root: string, home: string, kept: number): string {
  const path = eventLogPath(project, root, home);
  const parts: string[] = [];
  for (let n = kept - 1; n >= 1; n--) {
    const segment = `${path}.${String(n)}`;
    parts.push(stampText(fileStamp(segment)));
    parts.push(stampText(fileStamp(sealPathOf(segment))));
    parts.push(stampText(fileStamp(indexPathOf(segment))));
  }
  parts.push(stampText(fileStamp(path)));
  return parts.join('|');
}

/**
 * `verifyEventLogSeals` for a caller that asks repeatedly over an unchanged set: the answer is
 * kept until a segment, a seal or an index changes. The check itself never reads a segment's
 * bytes, so its stamp is those files' own identity — rotation, a re-seal, a prune or a tampered
 * sidecar all move it.
 */
export function verifyEventLogSealsCached(
  project: string,
  root: string,
  home: string,
  options: { kept?: number } = {},
): SealCheckResult {
  const kept = options.kept ?? eventLogSettingsFor(root, home).kept;
  const cacheKey = `${storePath(project, root, home)}\u0000${String(kept)}\u0000${keyPrintOf(home)}`;
  const stamp = sealSetStamp(project, root, home, kept);
  const cached = sealSetChecks.get(cacheKey);
  if (cached !== undefined && cached.stamp === stamp) {
    sealSetChecks.delete(cacheKey);
    sealSetChecks.set(cacheKey, cached);
    return cached.value;
  }
  const value = verifyEventLogSeals(project, root, home, { kept });
  sealSetChecks.delete(cacheKey);
  while (sealSetChecks.size >= SEAL_SET_CHECKS_LIMIT) {
    const oldest = sealSetChecks.keys().next().value;
    if (oldest === undefined) break;
    sealSetChecks.delete(oldest);
  }
  sealSetChecks.set(cacheKey, { stamp, value });
  return value;
}

type SealSummary = { unsealed: number; sealedNewestSeq: number | null };
// Match the offset reader's 64-root bound. Cache only the collect=false slot
// descriptors and summary, never the explicit verifier's per-record entries arrays.
const sealSummaries = new Map<string, { stamp: string; value: SealSummary; segments: SealCheck[] }>();
function closedSealStamp(project: string, root: string, home: string, kept: number, includePlain = false): string {
  const path = eventLogPath(project, root, home);
  const stamps: string[] = [];
  for (let n = kept - 1; n >= 1; n--) {
    const segment = `${path}.${String(n)}`;
    for (const file of [segment, sealPathOf(segment), indexPathOf(segment)]) stamps.push(stampText(fileStamp(file)));
    if (includePlain) for (const suffix of [PLAIN_INDEX_SUFFIX, PLAIN_MANIFEST_SUFFIX]) stamps.push(stampText(fileStamp(`${segment}${suffix}`)));
  }
  return stamps.join('|');
}

/** Migration needs truthful seal metadata even though payload reads now use the
 * disk catalog. Stream sidecars, retain only two scalars, and yield on a cold set.
 * Appending to the open tail does not invalidate unchanged closed seals. */
function* sealSummarySteps(project: string, root: string, home: string, kept: number, signedHistory: boolean, readExistingSeals = false):
  Generator<void, { ok: true; value: SealSummary; segments: SealCheck[] } | EventReadFailure, void> {
  if (!signedHistory && !readExistingSeals) return { ok: true, value: { unsealed: 0, sealedNewestSeq: null }, segments: [] };
  const keyPrint = keyPrintOf(home);
  const cacheKey = `${storePath(project, root, home)}\u0000${String(kept)}\u0000${keyPrint}`;
  const stamp = closedSealStamp(project, root, home, kept);
  const cached = sealSummaries.get(cacheKey);
  if (cached?.stamp === stamp) return { ok: true, value: cached.value, segments: cached.segments };
  const checked = yield* verifyEventLogSealsSteps(project, root, home, { kept }, false, readExistingSeals);
  if (!checked.ok) return checked;
  if (keyPrint !== keyPrintOf(home)) {
    return { ok: false, reason: 'the event log changed while checking its seals' };
  }
  if (stamp !== closedSealStamp(project, root, home, kept)) {
    return eventReadFailure(new EventSourceChangedError(), 'the event log changed while checking its seals');
  }
  const unsealed = checked.segments.filter(segment => segment.state === 'unsealed').length;
  let sealedNewestSeq: number | null = null;
  if (checked.segments.length > 0 && checked.segments.every(segment => segment.state === 'sealed')) {
    for (const segment of checked.segments) sealedNewestSeq = segment.seal?.lastSeq ?? sealedNewestSeq;
  }
  const value = { unsealed, sealedNewestSeq };
  if (sealSummaries.size >= 64) sealSummaries.delete(sealSummaries.keys().next().value!);
  sealSummaries.set(cacheKey, { stamp, value, segments: checked.segments });
  return { ok: true, value, segments: checked.segments };
}

/** Whether every line of one closed segment parses as a signed event and verifies under the
 *  message key, sliced so a large segment never holds the event loop: the parse and signature
 *  check give a turn every `sliceLines` lines. A segment that is empty, has no trailing newline,
 *  or carries one line the key does not hold for is never sealed. */
function* segmentLinesVerifySteps(
  path: string,
  key: KeyObject,
  sliceLines: number,
  signal?: AbortSignal,
): Generator<void, boolean, void> {
  const text = readNoFollow(path);
  if (text === null || text.length === 0 || !text.endsWith('\n')) return false;
  const slice = Math.max(1, Math.floor(sliceLines));
  let lines = 0;
  let seen = 0;
  let position = 0;
  while (position < text.length) {
    const newline = text.indexOf('\n', position);
    const end = newline < 0 ? text.length : newline;
    const raw = text.slice(position, end);
    position = newline < 0 ? text.length : newline + 1;
    if (raw.trim() === '') continue;
    seen += 1;
    if (seen % slice === 0) yield;
    if (signal?.aborted === true) return false;
    const parsed = parseSignedEventLine(raw);
    if (parsed === null) return false;
    if (!verifyDomain(EVENT_DOMAIN, parsed.payload as unknown as Json, parsed.signature, key)) {
      return false;
    }
    lines += 1;
  }
  return lines > 0;
}

type PreparedOpenChunk = {
  bytes: Buffer;
  indexText: string;
  lines: number;
  firstSeq: number;
  lastSeq: number;
  declaredOldest: number | null;
  digest: string;
  index: { bytes: number; lines: number; digest: string };
  session: string;
};

/**
 * Seals the segments a store written before seals existed left behind, one segment at a time and
 * sliced, and splits an oversized open `events.jsonl` (`size >= segmentBytes`, written under an
 * older segment bound) into sealed `segmentBytes` segments: every candidate is read and verified in
 * full first, with a turn to the event loop every `sliceLines` lines, and the append lock is taken
 * only for the atomic commit itself. Each seal names the digest of the seal before it, so the chain
 * is complete oldest first. A segment that cannot be sealed — an unverifiable line, a file that
 * moved while it was read — stops the pass, so nothing newer is sealed onto a broken chain. A
 * segment whose seal exists but does not hold is never re-sealed, because signing it again would
 * launder exactly what the failed check refuses. Sealing is idempotent: a sealed segment is skipped
 * and its sidecars are never rewritten.
 */
export function* sealUnsealedSegmentsSteps(
  project: string,
  root: string,
  home: string,
  options: {
    kept?: number;
    segmentBytes?: number;
    retentionSeconds?: number;
    maxTotalBytes?: number;
    session?: string;
    signal?: AbortSignal;
    sliceLines?: number;
  } = {},
): Generator<void, string[], void> {
  if (!eventLogSettingsFor(root, home).signedHistory) return [];
  const settings =
    options.kept === undefined ? eventLogSettingsFor(root, home) : null;
  const kept = options.kept ?? settings!.kept;
  const storeDir = storePath(project, root, home);
  const sliceLines = options.sliceLines ?? READ_EVENTS_SLICE_LINES;
  const keyState = messageKeyState(home);
  if (keyState.kind !== 'key') return [];
  const keyPrint = keyPrintOf(home);
  const isAborted = (): boolean => options.signal?.aborted === true;
  const sealed: string[] = [];
  const checked = yield* verifyEventLogSealsSteps(project, root, home, { kept }, false);
  if (!checked.ok) return [];
  let previous: string | null = null;
  let chainOpen = true;
  for (const segment of checked.segments) {
    if (!chainOpen || isAborted()) break;
    if (segment.state === 'sealed') {
      if (segment.seal === undefined) {
        chainOpen = false;
        continue;
      }
      previous = segment.seal.sealDigest;
      continue;
    }
    if (segment.state !== 'unsealed' || segment.why !== 'no-seal') {
      chainOpen = false;
      continue;
    }
    // The verification runs without the lock; the lock below covers only the seal write, and a
    // segment whose bytes moved since it was verified is refused by the stamp check.
    const stamp = fileStamp(segment.path);
    if (stamp === null || !(yield* segmentLinesVerifySteps(segment.path, keyState.key, sliceLines, options.signal))) {
      chainOpen = false;
      continue;
    }
    const written: { seal: StoredSeal | null } = { seal: null };
    try {
      // A held key defers the whole migration. Swallowing the busy answer and continuing would
      // look like a finished attempt, and this process would never seal the segment.
      withEventLock(
        storeDir,
        () => {
          if (!sameStamp(stamp, fileStamp(segment.path))) return;
          written.seal = sealSegment(segment.path, segment.name, storeDir, keyPrint, keyState.key, previous);
        },
        0,
      );
    } catch (error) {
      if (error instanceof LockBusyError) throw error;
      chainOpen = false;
      continue;
    }
    if (written.seal === null) {
      // A file that moved since its verification keeps its slot unsealed and stops the chain; a
      // later pass reads and seals what then sits there.
      chainOpen = false;
      continue;
    }
    previous = written.seal.sealDigest;
    sealed.push(segment.name);
    logLine(join(root, '.agents'), 'bus', 'event-log', `sealed ${segment.name}`);
    yield;
  }

  // An open `events.jsonl` left over from a larger segment bound (`size >= segmentBytes`) is
  // verified and indexed in slices outside the event lock. The chunk bytes are written to pending
  // names while the lock is held, one segment per turn, and the live names change only in the
  // commit that follows: until that commit the open file is still the whole readable log. A
  // crash before the commit leaves that file and names a reader does not look at.
  const openCandidate = checked.open;
  if (
    chainOpen &&
    kept >= 2 &&
    !isAborted() &&
    openCandidate !== null &&
    (options.segmentBytes !== undefined || openCandidate.size >= 1_000_000)
  ) {
    const fullSettings =
      options.segmentBytes !== undefined && options.retentionSeconds !== undefined
        ? null
        : (settings ?? eventLogSettingsFor(root, home));
    const segmentBytes = options.segmentBytes ?? fullSettings!.segmentBytes;
    const retentionSeconds = options.retentionSeconds ?? fullSettings!.retentionSeconds;
    const retention: EventLogRetention = {
      ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
      retentionSeconds,
    };
    const openPath = openCandidate.path;
    const openStamp = fileStamp(openPath);
    const openBytes =
      segmentBytes > 0 && openCandidate.size >= segmentBytes ? yield* readBytesYielding(openPath) : null;
    const openStampAfter = fileStamp(openPath);
    if (
      openBytes !== null &&
      sameStamp(openStamp, openStampAfter) &&
      openBytes.length >= segmentBytes &&
      openBytes[openBytes.length - 1] === BYTE_NEWLINE
    ) {
      const slice = Math.max(1, Math.floor(sliceLines));
      const chunkRanges: {
        start: number;
        end: number;
        firstSeq: number;
        lastSeq: number;
        declaredOldest: number | null;
        session: string;
      }[] = [];
      let chunkStart = 0;
      let chunkEnd = 0;
      let firstSeq = 0;
      let lastSeq = 0;
      let declaredOldest: number | null = null;
      let chunkSession = options.session ?? project;
      let seen = 0;
      let position = 0;
      while (position < openBytes.length) {
        const newline = openBytes.indexOf(BYTE_NEWLINE, position);
        if (newline < 0) break;
        const nextPos = newline + 1;
        const raw = openBytes.toString('utf8', position, newline);
        if (raw.trim() === '') break;
        seen += 1;
        if (seen % slice === 0) yield;
        if (isAborted()) return sealed;
        const parsed = parseSignedEventLine(raw);
        if (
          parsed === null ||
          !verifyDomain(EVENT_DOMAIN, parsed.payload as unknown as Json, parsed.signature, keyState.key)
        ) {
          break;
        }
        if (chunkEnd > chunkStart && nextPos - chunkStart > segmentBytes) {
          chunkRanges.push({
            start: chunkStart,
            end: chunkEnd,
            firstSeq,
            lastSeq,
            declaredOldest,
            session: chunkSession,
          });
          chunkStart = position;
          chunkEnd = 0;
          declaredOldest = null;
        }
        if (chunkEnd <= chunkStart) {
          firstSeq = parsed.payload.seq;
        }
        chunkEnd = nextPos;
        lastSeq = parsed.payload.seq;
        chunkSession = parsed.payload.session;
        const declared = parsed.payload.dropped_oldest_seq;
        if (parsed.payload.kind === 'team.event-log-dropped' && declared !== undefined) {
          declaredOldest = declaredOldest === null ? declared : Math.min(declaredOldest, declared);
        }
        if (chunkEnd - chunkStart >= segmentBytes) {
          chunkRanges.push({
            start: chunkStart,
            end: chunkEnd,
            firstSeq,
            lastSeq,
            declaredOldest,
            session: chunkSession,
          });
          chunkStart = nextPos;
          chunkEnd = nextPos;
          declaredOldest = null;
        }
        position = nextPos;
      }

      if (chunkRanges.length > 0) {
        const preparedChunks: PreparedOpenChunk[] = [];
        let validChunks = true;
        for (const range of chunkRanges) {
          if (isAborted()) return sealed;
          const chunkBytes = openBytes.subarray(range.start, range.end);
          const built = buildSegmentIndex(chunkBytes);
          if (built === null) {
            validChunks = false;
            break;
          }
          const indexBytes = Buffer.from(built.text, 'utf8');
          preparedChunks.push({
            bytes: chunkBytes,
            indexText: built.text,
            lines: built.entries.length,
            firstSeq: range.firstSeq,
            lastSeq: range.lastSeq,
            declaredOldest: range.declaredOldest,
            digest: createHash('sha256').update(chunkBytes).digest('hex'),
            index: {
              bytes: indexBytes.length,
              lines: built.entries.length,
              digest: createHash('sha256').update(indexBytes).digest('hex'),
            },
            session: range.session,
          });
          yield;
        }

        if (validChunks && !isAborted()) {
          const splitOffset = chunkRanges[chunkRanges.length - 1]!.end;
          const splitSealed: string[] = [];
          const lockDir = join(storeDir, 'locks', 'events');
          let release: (() => void) | null = null;
          const pendingPaths: string[] = [];
          const published: string[] = [];
          let openReplaced = false;
          try {
            // The key stays held across the yields below. Another process sees the lock file.
            // Another turn in this process takes the busy answer, because the hold is marked
            // yielding for each turn the loop is free. The drop declaration runs later, on the
            // commit turn, which is not yielding, so it still appends under this hold.
            // A key already held is busy immediately. Waiting here would pause the loop for the
            // whole default, so the split waits for the next pass instead.
            release = acquireLock(lockDir, { waitMs: 0 });
            heldEventLocks.add(lockDir);
            const moved = !sameStamp(openStampAfter, fileStamp(openPath));
            const rechecked = moved ? null : drainSteps(verifyEventLogSealsSteps(project, root, home, { kept }, false));
            let currentPrev: string | null = null;
            let chainOpenForSplit = !moved && rechecked !== null && rechecked.ok;
            if (chainOpenForSplit && rechecked !== null && rechecked.ok) {
              for (const seg of rechecked.segments) {
                if (seg.state !== 'sealed' || seg.seal === undefined) {
                  chainOpenForSplit = false;
                  break;
                }
                currentPrev = seg.seal.sealDigest;
              }
            }
            if (chainOpenForSplit && currentPrev === previous) {
              const maxClosed = kept - 1;
              const totalChunks = preparedChunks.length;
              const drops: DroppedSegment[] = [];
              const openMtimeMs = Math.floor(statSync(openPath).mtimeMs);
              const signer: SealSigner = { storeDir, key: keyState.key, keyPrint };

              for (let i = 0; i < totalChunks; i++) {
                if (isAborted()) break;
                const chunk = preparedChunks[i]!;
                const slot = totalChunks - i;
                if (slot > maxClosed) continue;
                const pending = `${openPath}.pending-${String(slot)}`;
                writeAtomic(pending, chunk.bytes.toString('utf8'));
                writeAtomic(`${pending}${INDEX_SUFFIX}`, chunk.indexText);
                pendingPaths.push(pending);
                yield* yieldEventLock(lockDir);
              }

              if (!isAborted()) {
                let chainPredecessor: string | null | undefined = undefined;
                for (let n = maxClosed; n >= Math.max(1, maxClosed - totalChunks + 1); n--) {
                  const slotPath = `${openPath}.${String(n)}`;
                  if (heldAt(slotPath).kind !== 'file') continue;
                  const existingSeal = readSeal(
                    slotPath,
                    `${EVENT_LOG_FILE}.${String(n)}`,
                    storeDir,
                    keyPrint,
                    keyState.key,
                  );
                  const range = verifiedRangeOf(slotPath, home);
                  drops.push({
                    name: `${EVENT_LOG_FILE}.${String(n)}`,
                    bytes: sizeOfFile(slotPath),
                    oldestSeq: range?.oldest ?? null,
                    newestSeq: range?.newest ?? null,
                    declaredOldest: range?.declaredOldest ?? null,
                    bounds: ['rotation'],
                  });
                  chainPredecessor = existingSeal?.sealDigest ?? null;
                  unlinkSidecars(slotPath);
                  unlinkSync(slotPath);
                }

                for (let n = maxClosed - totalChunks; n >= 1; n--) {
                  const from = `${openPath}.${String(n)}`;
                  const to = `${openPath}.${String(n + totalChunks)}`;
                  if (!existsSync(from)) {
                    chainPredecessor = undefined;
                    continue;
                  }
                  renameSync(from, to);
                  chmodSync(to, 0o600);
                  if (existsSync(`${from}${INDEX_SUFFIX}`)) {
                    renameSync(`${from}${INDEX_SUFFIX}`, `${to}${INDEX_SUFFIX}`);
                    try {
                      chmodSync(`${to}${INDEX_SUFFIX}`, 0o600);
                    } catch {
                      // The reader's triple check refuses a file it cannot read; the move stands.
                    }
                  }
                  chainPredecessor = moveSeal(from, to, n, n + totalChunks, signer, chainPredecessor);
                }

                let pred: string | null = chainPredecessor === undefined ? previous : chainPredecessor;
                for (let i = 0; i < totalChunks; i++) {
                  const chunk = preparedChunks[i]!;
                  const slot = totalChunks - i;
                  const segmentName = `${EVENT_LOG_FILE}.${String(slot)}`;
                  const fields: SealFields = {
                    format: SEAL_FORMAT,
                    keyPrint,
                    store: storeDir,
                    segment: segmentName,
                    firstSeq: chunk.firstSeq,
                    lastSeq: chunk.lastSeq,
                    lines: chunk.lines,
                    bytes: chunk.bytes.length,
                    digest: chunk.digest,
                    previous: pred,
                    sealedAt: openMtimeMs,
                    index: chunk.index,
                  };
                  const sealDigest = sealDigestOf(fields);
                  pred = sealDigest;
                  if (slot > maxClosed) {
                    drops.push({
                      name: `${EVENT_LOG_FILE}.${String(maxClosed)}`,
                      bytes: chunk.bytes.length,
                      oldestSeq: chunk.firstSeq,
                      newestSeq: chunk.lastSeq,
                      declaredOldest: chunk.declaredOldest,
                      bounds: ['rotation'],
                    });
                    continue;
                  }
                  const slotPath = `${openPath}.${String(slot)}`;
                  const pending = `${openPath}.pending-${String(slot)}`;
                  const signature = signDomain(SEAL_DOMAIN, sealPayloadOf(fields), keyState.key);
                  renameSync(pending, slotPath);
                  chmodSync(slotPath, 0o600);
                  published.push(slotPath);
                  if (existsSync(`${pending}${INDEX_SUFFIX}`)) {
                    renameSync(`${pending}${INDEX_SUFFIX}`, indexPathOf(slotPath));
                    try {
                      chmodSync(indexPathOf(slotPath), 0o600);
                    } catch {
                      // The reader's triple check refuses a file it cannot read; the move stands.
                    }
                  }
                  writeAtomic(
                    sealPathOf(slotPath),
                    `${JSON.stringify({ ...sealPayloadOf(fields), sealDigest, signature })}\n`,
                  );
                  splitSealed.push(segmentName);
                }

                writeAtomic(openPath, openBytes.subarray(splitOffset).toString('utf8'));
                openReplaced = true;
                try {
                  drops.push(...pruneSealed(openPath, home, kept, retention));
                } catch {
                  // Retention never fails the split pass.
                }
                try {
                  declareDrop(
                    project,
                    root,
                    home,
                    kept,
                    { ...retention, maxBytes: segmentBytes },
                    drops,
                    options.session ?? preparedChunks[preparedChunks.length - 1]!.session,
                  );
                } catch {
                  // Retention never fails the split pass.
                }
              }
            }
          } catch (error) {
            // A write failure leaves the open log readable for the next pass. A busy key is
            // the caller's to retry; swallowing it would look like a finished attempt.
            if (error instanceof LockBusyError) throw error;
          } finally {
            if (!openReplaced) {
              for (const slotPath of published) {
                try { unlinkSync(slotPath); } catch { /* the next pass seals what remains */ }
                try { unlinkSync(indexPathOf(slotPath)); } catch { /* sidecar of a slot just removed */ }
                try { unlinkSync(sealPathOf(slotPath)); } catch { /* sidecar of a slot just removed */ }
              }
              for (const pending of pendingPaths) {
                try { unlinkSync(pending); } catch { /* already renamed, or never written */ }
                try { unlinkSync(`${pending}${INDEX_SUFFIX}`); } catch { /* already renamed */ }
              }
            }
            heldEventLocks.delete(lockDir);
            eventLockYielding.delete(lockDir);
            if (release !== null) release();
          }
          for (const name of splitSealed) {
            sealed.push(name);
            logLine(join(root, '.agents'), 'bus', 'event-log', `sealed ${name}`);
          }
        }
      }
    }
  }
  return sealed;
}

/** The blocking form of `sealUnsealedSegmentsSteps`: for a caller that can wait out the whole
 *  pass. The bus's own first read drives the sliced form so its loop keeps serving. */
export function sealUnsealedSegments(
  project: string,
  root: string,
  home: string,
  options: {
    kept?: number;
    segmentBytes?: number;
    retentionSeconds?: number;
    maxTotalBytes?: number;
    session?: string;
    signal?: AbortSignal;
    sliceLines?: number;
  } = {},
): string[] {
  return drainSteps(sealUnsealedSegmentsSteps(project, root, home, options));
}

/** What a hydrated record contributes to the reconcile and presence sets: the fields those passes
 *  ask of a verified record, without its signature or its byte offset. */
export type EventBrief = {
  seq: number;
  kind: string;
  record_id: string;
  session: string;
  seat?: string;
  ts?: string;
  from?: string;
  to?: string;
};

export type EventIndexReadResult =
  | {
      ok: true;
      entries: EventBrief[];
      /** Record signatures this read checked itself. A hydrated sealed segment contributes none;
       *  the lines of the open segment are checked one by one as before. */
      checked: number;
      full: boolean;
      path: string;
      oldestSeq: number | null;
      newestSeq: number | null;
      unverified: number;
      /** Present retained segments this read could not trust a seal for. The caller seals them
       *  once its verified read is done; zero on a fully sealed store. */
      unsealed: number;
      /** The newest sequence the sealed set vouches for, or null when a present segment is not
       *  sealed. A cursor at or above it can be answered from the open segment alone. */
      sealedNewestSeq: number | null;
    }
  | EventReadFailure;

function briefOfEntry(entry: SegmentIndexEntry): EventBrief {
  const brief: EventBrief = {
    seq: entry.seq,
    kind: entry.kind,
    record_id: entry.record_id,
    session: entry.session,
  };
  if (entry.seat !== undefined) brief.seat = entry.seat;
  if (entry.ts !== undefined) brief.ts = entry.ts;
  if (entry.from !== undefined) brief.from = entry.from;
  if (entry.to !== undefined) brief.to = entry.to;
  return brief;
}

function briefOfRecord(record: SignedEventRecord): EventBrief {
  const { payload } = record;
  const brief: EventBrief = {
    seq: payload.seq,
    kind: payload.kind,
    record_id: payload.record_id,
    session: payload.session,
  };
  if (payload.seat !== undefined) brief.seat = payload.seat;
  if (payload.ts !== undefined) brief.ts = payload.ts;
  if (payload.from !== undefined) brief.from = payload.from;
  if (payload.to !== undefined) brief.to = payload.to;
  return brief;
}

/** The caller-owned dedupe view from the disk catalog. Trusted sealed indexes
 * supply metadata without opening their segments; unsealed sources are verified
 * in slices. Neither path retains a full payload history. */
export function hydrateEventLog(
  project: string,
  root: string,
  home: string,
  options: { kept?: number } = {},
): EventIndexReadResult {
  return drainSteps(hydrateEventLogSteps(project, root, home, options));
}

export function* hydrateEventLogSteps(
  project: string, root: string, home: string, options: { kept?: number } = {},
): Generator<void, EventIndexReadResult, void> {
  const settings = eventLogSettingsFor(root, home);
  const opened = yield* streamOffsetsOf(project, root, home, options.kept ?? settings.kept, settings.signedHistory);
  if (!opened.ok) return opened;
  const seals = yield* sealSummarySteps(project, root, home, options.kept ?? settings.kept, settings.signedHistory);
  if (!seals.ok) return seals;
  // Sealed metadata is authenticated by the signed index triple and chain;
  // unsealed records were checked directly. No full payload cache is needed.
  return { ok: true, entries: opened.index.entries.map(entry => entry.brief),
    checked: opened.checked(), full: opened.index.full, path: opened.path,
    oldestSeq: opened.index.entries.get(0)?.seq ?? null, newestSeq: opened.index.entries.at(-1)?.seq ?? null,
    unverified: opened.index.unverified, ...seals.value };
}

/** Reads all retained event log files (`events.jsonl.2`, `.1`, `events.jsonl`) in sequence order,
 *  verifying each record's signature against the checkout's message key. Unverified or malformed
 *  lines are counted in `unverified` and never returned as events.
 *
 *  Readers retain offsets and brief metadata, never old payloads. Signed history
 *  checks its unchanged prefix in fixed chunks and verifies newly indexed records.
 *  The process keeps its checkpoint in memory; a process that has none reads the one written
 *  beside the log, signed under the message key, and only a read that verified every retained
 *  record writes that file. When the log has no checkpoint, the key changed, the signature does
 *  not verify, or the digest does not match the retained bytes, the whole log is verified
 *  (`full: true`) and the checkpoint is rebuilt. */
export function readEvents(
  project: string,
  root: string,
  home: string,
  options: { kept?: number } = {},
): EventReadResult {
  return drainSteps(readEventsSteps(project, root, home, options));
}

/** The same read, sliced: a read of a large retained log answers its caller without holding the
 *  event loop for the whole verification. */
export async function readEventsSliced(
  project: string,
  root: string,
  home: string,
  options: { kept?: number } = {},
): Promise<EventReadResult> {
  return driveSteps(readEventsSteps(project, root, home, options));
}

export function* readEventsSteps(
  project: string, root: string, home: string, options: { kept?: number } = {},
): Generator<void, EventReadResult, void> {
  const settings = eventLogSettingsFor(root, home);
  return yield* streamEventsSteps(project, root, home, options.kept ?? settings.kept, () => true, settings.signedHistory);
}

/** What a matching read may ask of one record before any sealed byte is read: the kind and the
 *  record id, the two fields a sealed segment's index carries and its seal signs. A predicate
 *  never sees a payload the reader has not verified. */
export type EventBriefFilter = (entry: { kind: string; record_id: string }) => boolean;

/** The retained records whose kind or record id satisfies `filter`, read through the sealed
 *  segments' signed indexes: for every matching index entry only that entry's own line is read
 *  and its signature verified, and the open segment is read whole, line by line, as every read
 *  does. Nothing is appended and nothing is written.
 *
 *  The index is trusted only where `verifyEventLogSealsCached` trusts its seal: a signed index
 *  triple, chained to the trusted segment before it. When no segment is sealed, a present
 *  segment is unsealed or missing, there is no key to check a candidate line with, or a candidate
 *  line no longer parses as the record the index named under the key's signature, the read falls
 *  back to the ordinary verified read of the whole retained log and filters it, so no answer
 *  rests on an index the seal does not vouch for. */
export function readEventsMatching(
  project: string,
  root: string,
  home: string,
  filter: EventBriefFilter,
  options: { kept?: number } = {},
): EventReadResult {
  return drainSteps(readEventsMatchingSteps(project, root, home, filter, options));
}

function* readEventsMatchingSteps(
  project: string, root: string, home: string, filter: EventBriefFilter, options: { kept?: number },
): Generator<void, EventReadResult, void> {
  const settings = eventLogSettingsFor(root, home);
  return yield* streamEventsSteps(project, root, home, options.kept ?? settings.kept, filter, settings.signedHistory);
}

function declaredDropCovers(events: SignedEventRecord[], from: number, to: number): boolean {
  const ranges: [number, number][] = [];
  for (const { payload } of events) {
    if (payload.kind !== 'team.event-log-dropped') continue;
    if (payload.dropped_oldest_seq === undefined || payload.dropped_newest_seq === undefined) continue;
    ranges.push([payload.dropped_oldest_seq, payload.dropped_newest_seq]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  let reach = from - 1;
  for (const [start, end] of ranges) {
    if (start > reach + 1) break;
    if (end > reach) reach = end;
    if (reach >= to) return true;
  }
  return false;
}

/** Reads events after `cursor` (`seq > cursor`). When the records between the cursor and the
 *  oldest retained event are missing (`cursor + 1 < oldestSeq`), returns `{ kind: 'gap' }` so the
 *  subscriber resyncs from the durable records before following on (Amendment 01 §4.2). When
 *  retained drop records declare that whole window, the gap carries `reason: 'retention'` and the
 *  dropped range; an undeclared hole carries neither. */
export function readEventsFromCursor(
  project: string,
  root: string,
  home: string,
  cursor: number,
  options: { kept?: number; filter?: EventBriefFilter } = {},
): CursorReadResult {
  return drainSteps(readEventsFromCursorSteps(project, root, home, cursor, options));
}

/** The same cursor read, sliced: a busy or cold large retained log never holds the event loop for
 *  the whole scan. */
export async function readEventsFromCursorSliced(
  project: string,
  root: string,
  home: string,
  cursor: number,
  options: { kept?: number; filter?: EventBriefFilter } = {},
): Promise<CursorReadResult> {
  return driveSteps(readEventsFromCursorSteps(project, root, home, cursor, options));
}

/** Matches `CHUNK` (64 KiB) in `src/bus/offsets.ts`: one tail read finds the newest line without
 *  scanning or caching retained history. */
const TAIL_READ_CHUNK_BYTES = 64 * 1024;

function readNewestSeqFromFile(
  file: string,
  parse: (line: string) => SignedEventRecord | null,
): { ok: true; seq: number | null } | EventReadFailure {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: true, seq: null };
    if (code === 'ELOOP') return { ok: false, reason: 'a symbolic link was found and not followed' };
    return { ok: false, reason: 'the event log could not be read' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'the event log path is not a regular file' };
    if (process.getuid !== undefined && st.uid !== process.getuid()) {
      return { ok: false, reason: "another user's file" };
    }
    if (st.size === 0) return { ok: true, seq: null };
    const buf = Buffer.allocUnsafe(Math.min(TAIL_READ_CHUNK_BYTES, st.size));
    let end = st.size;
    let carry: Buffer = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - buf.length);
      const want = end - start;
      let got = 0;
      while (got < want) {
        const n = readSync(fd, buf, got, want - got, start + got);
        if (n <= 0) break;
        got += n;
      }
      const chunk = carry.length === 0 ? buf.subarray(0, got) : Buffer.concat([buf.subarray(0, got), carry]);
      let lineEnd = chunk.length;
      for (;;) {
        const nl = lineEnd > 0 ? chunk.lastIndexOf(0x0a, lineEnd - 1) : -1;
        if (nl < 0) {
          if (start === 0) {
            if (lineEnd > 0) {
              const rec = parse(chunk.subarray(0, lineEnd).toString('utf8'));
              if (rec !== null) return { ok: true, seq: rec.payload.seq };
            }
            carry = Buffer.alloc(0);
          } else {
            carry = Buffer.from(chunk.subarray(0, lineEnd));
          }
          break;
        }
        if (lineEnd > nl + 1) {
          const rec = parse(chunk.subarray(nl + 1, lineEnd).toString('utf8'));
          if (rec !== null) return { ok: true, seq: rec.payload.seq };
        }
        lineEnd = nl;
      }
      end = start;
    }
    return { ok: true, seq: null };
  } catch {
    return { ok: false, reason: 'the event log could not be read' };
  } finally {
    try { closeSync(fd); } catch {}
  }
}

/** Returns only the newest valid sequence number across the retained log segments, reading from
 *  the tail newest-first without scanning history or allocating an offset index. Used when a live
 *  follower connects with `skipBacklog: true` and asks for no historical events. */
export function readNewestEventSeq(
  project: string,
  root: string,
  home: string,
  options: { kept?: number } = {},
): { ok: true; newestSeq: number } | EventReadFailure {
  const settings = eventLogSettingsFor(root, home);
  const kept = options.kept ?? settings.kept;
  const store = storePath(project, root, home);
  for (const level of [dirname(storesFolder(home)), storesFolder(home), store]) {
    const problem = ladderProblem(level);
    if (problem !== null) return { ok: false, reason: problem };
  }
  const path = eventLogPath(project, root, home);
  const files = Array.from({ length: kept }, (_, at) => at === 0 ? path : `${path}.${String(at)}`);
  for (const file of files) {
    const problem = fileProblem(file);
    if (problem !== null) return { ok: false, reason: problem };
  }
  const keyState = settings.signedHistory ? messageKeyState(home) : null;
  const parse = settings.signedHistory
    ? (line: string): SignedEventRecord | null => {
        const record = parseSignedEventLine(line);
        if (record === null) return null;
        return keyState?.kind === 'key' && verifyDomain(EVENT_DOMAIN, record.payload as unknown as Json, record.signature, keyState.key)
          ? record
          : null;
      }
    : parsePlainEventLine;
  for (const file of files) {
    const res = readNewestSeqFromFile(file, parse);
    if (!res.ok) return res;
    if (res.seq !== null) return { ok: true, newestSeq: res.seq };
  }
  return { ok: true, newestSeq: 0 };
}

/** The cursor answer built from the open segment's verified records: only records past the cursor
 *  are returned, and a cursor past every record stays where it is. `newestSeq` falls back to the
 *  sealed set's newest when the open file is empty. */
function tailCursorResult(
  records: SignedEventRecord[],
  hydrated: Extract<EventIndexReadResult, { ok: true }>,
  cursor: number,
  checked: number,
  unverified: number,
): CursorReadResult {
  const events = records.filter((record) => record.payload.seq > cursor);
  const newestSeq = records.length > 0
    ? records[records.length - 1]!.payload.seq
    : hydrated.sealedNewestSeq;
  const nextCursor = events.length > 0
    ? events[events.length - 1]!.payload.seq
    : (newestSeq !== null && newestSeq > cursor ? newestSeq : cursor);
  return {
    ok: true,
    kind: 'events',
    events,
    cursor: nextCursor,
    oldestSeq: hydrated.oldestSeq,
    newestSeq,
    checked,
    full: false,
    unverified,
  };
}

export function* readEventsFromCursorSteps(
  project: string, root: string, home: string, cursor: number, options: { kept?: number; filter?: EventBriefFilter } = {},
): Generator<void, CursorReadResult, void> {
  const settings = eventLogSettingsFor(root, home);
  const read = yield* streamEventsSteps(project, root, home, options.kept ?? settings.kept,
    entry => entry.seq > cursor && (options.filter === undefined || options.filter(entry) || entry.kind === 'team.event-log-dropped'), settings.signedHistory, cursor);
  if (!read.ok) return read;
  if (cursor > 0 && read.oldestSeq !== null && cursor + 1 < read.oldestSeq) {
    return { ok: true, kind: 'gap', oldest_seq: read.oldestSeq, newest_seq: read.newestSeq ?? read.oldestSeq,
      ...(declaredDropCovers(read.events, cursor + 1, read.oldestSeq - 1)
        ? { reason: 'retention' as const, dropped_oldest_seq: cursor + 1, dropped_newest_seq: read.oldestSeq - 1 } : {}) };
  }
  const { path: _path, ...result } = read;
  return { ...result, events: options.filter === undefined ? result.events : result.events.filter(record => options.filter!(record.payload)),
    kind: 'events', cursor: Math.max(cursor, read.newestSeq ?? cursor) };
}

/** One retained log file as the append index last saw it: identity, size and both change times, so
 *  an unchanged file is not read again and a file that only grew is read from where the index
 *  stopped. The inode change time is kept because a writer can put a file's size and modification
 *  time back after rewriting it in place; only the change time cannot be restored. */
type LogFileStamp = { ino: number; size: number; mtimeMs: number; ctimeMs: number };

/** Where one retained line starts: the index of its file in retained order and the byte offset of
 *  its first character. */
type LinePlace = { file: number; offset: number };

/** The places a record id was seen at: one line, or several when the id was written more than
 *  once (another kind or session may hold the same id; retention never rewrites a kept line). */
type IdPlaces = LinePlace | LinePlace[];

/** One append's dedupe key and the id a line would spell to hold it. */
type WantedKey = { key: string; recordId: string };

/** What an append asks the index for: one key (an ordinary append), every key (`declareDrop`
 *  carries the declared segment floor forward from all retained drop records), or nothing (an
 *  append that does not deduplicate and needs only the newest sequence). */
type IndexRequest = WantedKey | 'all' | null;

type SealedIndexBuffer = {
  seal: StoredSeal;
  indexBytes: Buffer;
};

type AppendIndex = {
  keyPrint: string;
  files: (LogFileStamp | null)[];
  /** The first verified record for each `(kind, record_id, session)` this process has searched
   *  the retained log for, in retained order. A key the map does not hold is absent from the
   *  retained log only when `covered` vouches for the search. */
  duplicates: Map<string, SignedEventRecord>;
  /** Keys whose presence or absence in the retained log this index has established. */
  covered: Set<string>;
  /** Every possible key is covered: the whole retained log was verified. */
  coveredAll: boolean;
  /** The candidate line places for each record id this index has searched (or for every record id
   *  when `idsComplete` is true). */
  ids: Map<string, IdPlaces>;
  idsComplete: boolean;
  coveredIds: Set<string>;
  sealedByFile: Map<number, SealedIndexBuffer>;
  named: Set<string>;
  /** Where the live file's complete lines end: the next tail read starts here, so a line a writer
   *  left half-written is read whole once it completes. */
  offset: number;
  newestSeq: number | null;
  path: string;
};


/** What the append index has read since this process started or the last reset: whole retained
 *  files and tails of them, the single lines a place lookup fetched, and the bytes all of those
 *  held. A key this index has not searched for costs one line after the one-pass id map is
 *  built, never a pass over the files. */
let appendIndexFileReads = 0;
let appendIndexLineReads = 0;
let appendIndexBytesRead = 0;

/** One accounting hook on the active offset scanner and selected original-line
 * reader. Legacy scan helpers below are not on appendEvent's path. Count prefix
 * hashes too: diagnostics must expose repeated IO rather than report it free. */
function observeAppendRead(kind: 'file' | 'line' | 'bytes', bytes: number): void {
  if (kind === 'file') appendIndexFileReads++;
  else if (kind === 'line') appendIndexLineReads++;
  else appendIndexBytesRead += bytes;
}

/** The append index's read counts. A diagnostic, and the witness a test reads to hold the index
 *  to one pass over the retained bytes: the bytes it read for a whole first pass stay near the
 *  size of the retained log instead of growing with every key the pass appends. */
export function appendIndexReads(): { files: number; lines: number; bytes: number } {
  return { files: appendIndexFileReads, lines: appendIndexLineReads, bytes: appendIndexBytesRead };
}

export function resetAppendIndexReads(): void {
  appendIndexFileReads = 0;
  appendIndexLineReads = 0;
  appendIndexBytesRead = 0;
}

/** The append locks this process holds, by lock directory. Append is synchronous, so a set is
 *  the whole reentrancy state: the nested drop declaration's append runs under the lock its
 *  caller already holds instead of waiting on itself. */
const heldEventLocks = new Set<string>();
/** Set while a holder has yielded the event loop and still holds the key. A nested append on
 *  that turn would write into the middle of a seal commit, so it answers busy. A nested call
 *  on the turn that is not yielding — the drop declaration — still runs under the hold. */
const eventLockYielding = new Set<string>();

/** Runs `work` under the store's event lock. A call made while this process already holds the
 *  lock and has not yielded — the drop declaration's append, from inside an append or from the
 *  prune pass — runs directly under the lock its caller holds. */
function withEventLock<T>(storeDir: string, work: () => T, lockWaitMs?: number): T {
  const lockDir = join(storeDir, 'locks', 'events');
  if (heldEventLocks.has(lockDir)) {
    if (eventLockYielding.has(lockDir)) throw new LockBusyError(join(lockDir, LOCK_FILE), process.pid);
    return work();
  }
  return withLock(
    lockDir,
    () => {
      heldEventLocks.add(lockDir);
      try {
        return work();
      } finally {
        heldEventLocks.delete(lockDir);
        eventLockYielding.delete(lockDir);
      }
    },
    lockWaitMs === undefined ? {} : { waitMs: lockWaitMs },
  );
}

/** Yields one turn while `lockDir` stays held. Other writers in this process answer busy for
 *  that turn; the key stays on disk, so another process cannot take it either. */
function* yieldEventLock(lockDir: string): Generator<void, void, void> {
  eventLockYielding.add(lockDir);
  try {
    yield;
  } finally {
    eventLockYielding.delete(lockDir);
  }
}

function eventKey(payload: Pick<EventPayload, 'kind' | 'record_id' | 'session' | 'attempt'>): string {
  const key = `${payload.kind}\u0000${payload.record_id}\u0000${payload.session}`;
  return payload.kind === 'seat.dialog-blocked' ? `${key}\u0000${payload.attempt}` : key;
}

function fileStamp(path: string): LogFileStamp | null {
  try {
    // Plain indexes are optional. The 2026-12-16 OFF gate's extra sidecar
    // probes allocated an Error/Exception for every normal missing path.
    // A non-throwing missing entry keeps the same null result; lstat still
    // refuses links, and unexpected read failures keep the refusal below.
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile()) return null;
    return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
  } catch {
    return null;
  }
}

function sameStamp(a: LogFileStamp | null, b: LogFileStamp | null): boolean {
  if (a === null || b === null) return a === b;
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** The message key the index was built under: a key change invalidates every verification. */
function keyPrintOf(home: string): string {
  const state = messageKeyState(home);
  if (state.kind !== 'key') return 'none';
  return keyPrintOfKey(state.key);
}

/** Reads the bytes after `from` without following a link. Null when the file cannot be read that
 *  way (the caller then reads it whole). */
function readTailNoFollow(path: string, from: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < from) return null;
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(8192);
    let position = from;
    while (position < stat.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - position), position);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      position += n;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Verifies the records in one stretch of the log, adding each to `into` when it is the first of
 *  its key, and returns them in order. Malformed and unverified lines are skipped, as in
 *  `readEvents`. Every key it verifies is added to `covered`. */
function verifyInto(
  text: string,
  keyState: ReturnType<typeof messageKeyState>,
  into: Map<string, SignedEventRecord>,
  covered?: Set<string>,
): SignedEventRecord[] {
  const out: SignedEventRecord[] = [];
  for (const rawLine of text.split('\n')) {
    if (rawLine.trim() === '') continue;
    const parsed = parseSignedEventLine(rawLine);
    if (parsed === null) continue;
    if (keyState.kind !== 'key' || !verifyDomain(EVENT_DOMAIN, parsed.payload as unknown as Json, parsed.signature, keyState.key)) {
      continue;
    }
    out.push(parsed);
    const key = eventKey(parsed.payload);
    if (!into.has(key)) into.set(key, parsed);
    covered?.add(key);
  }
  return out;
}

const BYTE_NEWLINE = 0x0a;

function addPlace(into: Map<string, IdPlaces>, recordId: string, place: LinePlace): void {
  const held = into.get(recordId);
  if (held === undefined) into.set(recordId, place);
  else if (Array.isArray(held)) held.push(place);
  else into.set(recordId, [held, place]);
}

/** Index every unsealed line once, keeping only candidate offsets, never the log's raw bytes.
 * A new presence id must not search the whole retained buffer again. Parsing also preserves
 * valid escaped JSON keys/ids; this index is not evidence: findIndexedRecord still reads,
 * checks the exact event key and verifies the signature of every candidate before use. */
function indexRecordIds(bytes: Buffer, file: number, base: number, into: Map<string, IdPlaces>): void {
  let lineStart = 0;
  while (lineStart < bytes.length) {
    const newline = bytes.indexOf(BYTE_NEWLINE, lineStart);
    const lineEnd = newline < 0 ? bytes.length : newline;
    try {
      const parsed: unknown = JSON.parse(bytes.toString('utf8', lineStart, lineEnd));
      const payload = (parsed as { payload?: { record_id?: unknown } } | null)?.payload;
      if (typeof payload?.record_id === 'string' && EVENT_RECORD_ID.test(payload.record_id))
        addPlace(into, payload.record_id, { file, offset: base + lineStart });
    } catch { /* An unreadable line cannot be a verified duplicate. */ }
    if (newline < 0) break;
    lineStart = newline + 1;
  }
}

/** Reads one whole retained file without following a link, yielding between chunks so a large
 *  open log does not hold the event loop for the read. Null when it cannot be read that way.
 *  The descriptor stays open across a yield and closes when the generator finishes or is closed. */
function* readBytesYielding(path: string): Generator<void, Buffer | null, void> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(256 * 1024);
    let position = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, position);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      position += n;
      yield;
    }
    return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Reads one whole retained file without following a link. Null when it cannot be read that way. */
function readBytesNoFollow(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size === 0) return Buffer.alloc(0);
    const bytes = Buffer.allocUnsafe(stat.size);
    let position = 0;
    while (position < stat.size) {
      const n = readSync(fd, bytes, position, stat.size - position, position);
      if (n <= 0) break;
      position += n;
    }
    const tail: Buffer[] = [];
    for (;;) {
      const extra = Buffer.allocUnsafe(64 * 1024);
      const n = readSync(fd, extra, 0, extra.length, position);
      if (n <= 0) break;
      tail.push(extra.subarray(0, n));
      position += n;
    }
    const base = position <= stat.size ? bytes.subarray(0, position) : bytes;
    return tail.length === 0 ? base : Buffer.concat([base, ...tail]);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The line that starts at `offset` in one retained file, without its newline, read without
 *  following a link. Null when the file no longer holds a line there. */
function readLineAt(path: string, offset: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= offset) return null;
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(8192);
    let position = offset;
    while (position < stat.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - position), position);
      if (n === 0) break;
      const newline = buf.subarray(0, n).indexOf(BYTE_NEWLINE);
      if (newline >= 0) {
        chunks.push(Buffer.from(buf.subarray(0, newline)));
        return Buffer.concat(chunks).toString('utf8');
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
      position += n;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The last line of one stretch that verifies, walked backwards from the end, so a file of any
 *  size costs one parse when its newest line is a record — the ordinary case. Null when the
 *  stretch holds no verified record, and the caller then looks at an older file exactly as a
 *  full scan would. */
function lastVerifiedLineOf(
  bytes: Buffer,
  keyState: ReturnType<typeof messageKeyState>,
): SignedEventRecord | null {
  if (keyState.kind !== 'key') return null;
  let end = bytes.length;
  while (end > 0) {
    while (end > 0 && (bytes[end - 1] === BYTE_NEWLINE || bytes[end - 1] === 0x0d)) end -= 1;
    if (end === 0) break;
    const start = bytes.lastIndexOf(BYTE_NEWLINE, end - 1) + 1;
    const raw = bytes.toString('utf8', start, end);
    if (raw.trim() !== '') {
      const parsed = parseSignedEventLine(raw);
      if (parsed !== null && verifyDomain(EVENT_DOMAIN, parsed.payload as unknown as Json, parsed.signature, keyState.key)) {
        return parsed;
      }
    }
    end = start;
  }
  return null;
}

/** The first retained record for `wanted`, read at the places the id map holds for its record id
 *  and checked exactly as a scan checks a line: parse, the same key, a verifying signature.
 *  Places are in retained order, so the first match is the one a full scan finds. */
function findIndexedRecord(
  index: AppendIndex,
  files: string[],
  wanted: WantedKey,
  keyState: ReturnType<typeof messageKeyState>,
): SignedEventRecord | null {
  if (keyState.kind !== 'key') return null;
  const held = index.ids.get(wanted.recordId);
  if (held === undefined) return null;
  const places = Array.isArray(held) ? held : [held];
  for (const place of places) {
    const path = files[place.file];
    if (path === undefined) continue;
    appendIndexLineReads += 1;
    const raw = readLineAt(path, place.offset);
    if (raw === null) continue;
    appendIndexBytesRead += Buffer.byteLength(raw, 'utf8');
    const parsed = parseSignedEventLine(raw);
    if (parsed === null) continue;
    if (eventKey(parsed.payload) !== wanted.key) continue;
    if (!verifyDomain(EVENT_DOMAIN, parsed.payload as unknown as Json, parsed.signature, keyState.key)) continue;
    return parsed;
  }
  return null;
}

/** Searches a SHA-256-verified `.index.jsonl` buffer for every occurrence of `wantedRecordId`,
 *  parsing each candidate line and recording its offset in `into` and its key in `named`. Returns
 *  false if a candidate line is malformed or names an out-of-range offset, so the caller can fall
 *  back to reading the segment whole. */
function indexWantedRecordIdInSealedIndex(
  indexBytes: Buffer,
  file: number,
  seal: StoredSeal,
  wantedRecordId: string,
  into: Map<string, IdPlaces>,
  named: Set<string>,
): boolean {
  if (wantedRecordId === '' || indexBytes.length === 0) return true;
  const idToken = Buffer.from(`"${wantedRecordId}"`, 'utf8');
  let searchFrom = 0;
  while (searchFrom < indexBytes.length) {
    const hit = indexBytes.indexOf(idToken, searchFrom);
    if (hit < 0) break;
    const lineStart = hit === 0 ? 0 : indexBytes.lastIndexOf(BYTE_NEWLINE, hit - 1) + 1;
    const newline = indexBytes.indexOf(BYTE_NEWLINE, hit + idToken.length);
    const lineEnd = newline < 0 ? indexBytes.length : newline;
    const raw = indexBytes.toString('utf8', lineStart, lineEnd);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const row = parsed as Record<string, unknown>;
    if (typeof row['seq'] !== 'number' || !Number.isInteger(row['seq']) || row['seq'] < 1) return false;
    if (
      typeof row['offset'] !== 'number' ||
      !Number.isInteger(row['offset']) ||
      row['offset'] < 0 ||
      row['offset'] >= seal.bytes
    ) {
      return false;
    }
    if (typeof row['kind'] !== 'string' || typeof row['record_id'] !== 'string' || typeof row['session'] !== 'string') {
      return false;
    }
    if (row['kind'] === 'seat.dialog-blocked' && (!Number.isSafeInteger(row['attempt']) || (row['attempt'] as number) < 1)) return false;
    if (row['record_id'] === wantedRecordId) {
      addPlace(into, row['record_id'], { file, offset: row['offset'] });
      named.add(eventKey(row as unknown as EventPayload));
    }
    searchFrom = lineEnd + 1;
  }
  return true;
}

/** Rebuild the whole retained id map from every file when a sealed index disagrees with its
 *  segment line. */
function rebuildFullAppendIndex(
  index: AppendIndex,
  files: string[],
  keyState: ReturnType<typeof messageKeyState>,
): boolean {
  index.ids.clear();
  index.duplicates.clear();
  index.covered.clear();
  index.coveredIds.clear();
  index.sealedByFile.clear();
  index.named.clear();
  index.idsComplete = true;
  index.newestSeq = null;
  index.offset = 0;
  const last = files.length - 1;
  for (const [at, candidate] of files.entries()) {
    if (heldAt(candidate).kind === 'missing') continue;
    appendIndexFileReads += 1;
    const bytes = readBytesNoFollow(candidate);
    if (bytes === null) return false;
    appendIndexBytesRead += bytes.length;
    indexRecordIds(bytes, at, 0, index.ids);
    const newest = lastVerifiedLineOf(bytes, keyState);
    if (newest !== null) index.newestSeq = newest.payload.seq;
    if (at === last) {
      const complete =
        bytes.length > 0 && bytes[bytes.length - 1] !== BYTE_NEWLINE
          ? bytes.lastIndexOf(BYTE_NEWLINE) + 1
          : bytes.length;
      index.offset = Math.max(0, complete);
    }
  }
  return true;
}

/** Appends one signed event to `<storeDir>/events.jsonl` at mode 0600, minting the next sequence
 *  number (`seq = newestSeq + 1`). When `deduplicate` is true (the default), if a verified event
 *  with the same `(kind, record_id, session)` (plus `attempt` for dialog episodes) is already present in the retained log, returns it
 *  with `duplicate: true` without writing a second record. */
/** The payload one append writes for an input at a sequence, validated: null when any field
 *  would make the record unreadable. Shared with `signEventRecord`, so an envelope signed for a
 *  POST carries exactly the fields an append would have written for the same input and sequence. */
function eventPayloadOf(input: EventAppendInput, seq: number): EventPayload | null {
  const candidate: EventPayload = {
    v: 1,
    seq,
    ts: input.ts,
    kind: input.kind,
    session: input.session,
    record_id: input.record_id,
  };
  if (input.target_path !== undefined) candidate.target_path = input.target_path;
  if (input.until !== undefined) candidate.until = input.until;
  for (const field of OPTIONAL_STRING_FIELDS) {
    if (input[field] !== undefined && input[field] !== '') {
      candidate[field] = input[field];
    }
  }
  for (const field of OPTIONAL_SEQUENCE_FIELDS) {
    if (input[field] !== undefined) {
      candidate[field] = input[field];
    }
  }
  for (const field of OPTIONAL_MEASURE_FIELDS) {
    if (input[field] !== undefined) {
      candidate[field] = input[field];
    }
  }
  return parseEventPayload(candidate);
}

/** Signs one event record without appending it: the envelope a send posts to a seat's webhook
 *  adapter, which needs the bus's body even when no bus is there to append the arrival. The
 *  record never enters the log — the bus stays the only appender — so its sequence is the
 *  caller's to name, and the caller names one that cannot be mistaken for a log position.
 *  Null when the payload or the message key is unusable. */
export function signEventRecord(
  input: EventAppendInput,
  seq: number,
  home: string,
): SignedEventRecord | null {
  const payload = eventPayloadOf(input, seq);
  if (payload === null) return null;
  try {
    return { payload, signature: signDomain(EVENT_DOMAIN, payload as unknown as Json, messageKeyOf(home)) };
  } catch {
    return null;
  }
}

export function appendEvent(
  project: string,
  root: string,
  home: string,
  input: EventAppendInput,
  options: {
    maxBytes?: number;
    kept?: number;
    deduplicate?: boolean;
    seqOverride?: number;
    maxTotalBytes?: number;
    retentionSeconds?: number;
    /** When false the append performs no retention of its own: the drop record written by a
     *  dropping pass uses this so declaring a drop cannot drop again. When `'cap'`, a sender step
     *  (`appendStep`) skips rotation, sealing, pruning, and drop declarations while the retained
     *  bytes stay below `maxTotalBytes` (`EVENT_LOG_TOTAL_BYTES`, 100 MB), and runs the full
     *  retaining path once the retained bytes reach that cap. */
    retain?: boolean | 'cap';
    /** How long the append waits for the event lock. Omitted, it waits the lock's own budget;
     *  0 tries once and answers `busy` instead of pausing, so a caller on an event loop can
     *  defer the record without freezing the loop. */
    lockWaitMs?: number;
  } = {},
): EventAppendResult {
  // Retention overrides never override the owner's history policy.
  const settingsNeeded =
    options.kept === undefined ||
    (options.retain !== false &&
      (options.maxBytes === undefined || options.retentionSeconds === undefined));
  const historySettings = eventLogSettingsFor(root, home);
  const signedHistory = historySettings.signedHistory;
  const settings = settingsNeeded ? historySettings : null;
  const maxBytes = options.maxBytes ?? settings?.segmentBytes ?? MAX_EVENT_LOG_BYTES;
  const kept = options.kept ?? settings?.kept ?? EVENT_LOG_KEPT;
  const retentionSeconds =
    options.retentionSeconds ?? settings?.retentionSeconds ?? DEFAULT_EVENT_RETENTION_SECONDS;
  const retention: EventLogRetention = {
    ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
    retentionSeconds,
  };
  const deduplicate = options.deduplicate ?? true;

  // Refused before the store is touched, with the reason a caller can act on. Parse holds the same
  // line, so a record this check admits is one every reader will admit too.
  if (typeof input.record_id !== 'string' || !EVENT_RECORD_ID.test(input.record_id)) {
    return {
      ok: false,
      reason: 'the record id is not a generated token: letters, digits, ":", ".", "_" and "-", 200 at most',
    };
  }

  if (heldAt(home).kind === 'missing') {
    mkdirSync(home, { recursive: true });
  }
  const storeDir = storePath(project, root, home);
  const ladderErr = ensureStoreLadder(storeDir, home);
  if (ladderErr !== null) return { ok: false, reason: ladderErr };

  // Allocation and the append it stamps are one critical section across processes: two writers
  // that scan the same newest sequence would otherwise mint it twice, and one of the two records
  // would then be invisible to every cursor reader. A call made from inside this lock (the drop
  // declaration) skips the wrapper below and runs the append under the lock its caller holds.
  // A holder that has yielded still owns the key; an append from another turn answers busy
  // instead of writing into that commit.
  const lockDir = join(storeDir, 'locks', 'events');
  if (!heldEventLocks.has(lockDir) || eventLockYielding.has(lockDir)) {
    try {
      return withEventLock(
        storeDir,
        () =>
          appendEvent(project, root, home, input, {
            ...options,
            maxBytes,
            kept,
            retentionSeconds,
          }),
        options.lockWaitMs,
      );
    } catch (error) {
      if (error instanceof LockBusyError) {
        return { ok: false, busy: true, reason: 'the event log is busy; the record was not written' };
      }
      throw error;
    }
  }

  const path = join(storeDir, EVENT_LOG_FILE);
  const retainMode = options.retain ?? true;
  const maxTotal = retention.maxTotalBytes ?? EVENT_LOG_TOTAL_BYTES;
  let retain = retainMode === true;
  const drops: DroppedSegment[] = [];
  /** Declares whatever this append rotated away, on every exit that does not reach the write's
   *  own declaration. Best effort: retention never fails the caller. */
  const declare = (): void => {
    if (drops.length === 0) return;
    const pending = drops.splice(0, drops.length);
    try {
      declareDrop(project, root, home, kept, { ...retention, maxBytes }, pending, input.session);
    } catch {
      // The caller's own result stands either way.
    }
  };

  // A live file already at or past the segment bound rotates before this append's index is
  // built: the index then reads the set it will keep answering for, instead of reading the live
  // file and re-reading it as the just-sealed segment on the next append. A file that still has
  // room is left to the write path below, which knows the exact line length. Below the total cap
  // (`maxTotal`), a sender (`retain: 'cap'`) or an unmigrated open file (`>= 2 * maxBytes`) leaves
  // rotation to the daemon's housekeeping; once retained bytes reach `maxTotal`, the append runs
  // the full retaining path so the cap holds even when the daemon is down.
  if (retainMode === true) {
    try {
      const current = heldAt(path);
      if (current.kind === 'file') {
        const size = statSync(path).size;
        const unmigratedBelowCap =
          maxBytes >= 1_000 &&
          size >= maxBytes * 2 &&
          retainedLogBytes(project, root, home, { kept }) < maxTotal;
        if (size > 0 && size >= maxBytes && !unmigratedBelowCap) {
          const rotated = rotateLive(path, kept, storeDir, home, 'rotation', signedHistory);
          if (rotated.dropped !== null) drops.push(rotated.dropped);
          if (rotated.problem !== null) {
            declare();
            return { ok: false, reason: rotated.problem };
          }
          // Leave the new live segment in place, empty. The index built below then reads the set
          // it will keep answering for; its next look reads only this file's appended bytes
          // instead of re-reading the segment the rotation just sealed.
          try {
            closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | NOFOLLOW, 0o600));
          } catch {
            // The write below creates the file when this cannot.
          }
        }
      }
    } catch {
      // Retention never fails an append. A slot this attempt already removed is still declared.
      declare();
    }
  }

  // The index answers for one key at a time: a fresh process reads each retained file once and
  // verifies only the lines that can hold the record it is about to append — plus the newest
  // line, for the sequence — instead of every record retention kept.
  const wanted: WantedKey | null = deduplicate ? { key: eventKey(input), recordId: input.record_id } : null;
  const indexed = streamAppendIndexOf(project, root, home, kept, wanted, signedHistory);
  if (!indexed.ok) {
    declare();
    return indexed;
  }

  if (deduplicate) {
    const found = indexed.index.duplicates.get(eventKey(input));
    if (found !== undefined) {
      declare();
      return { ok: true, record: found, duplicate: true, path: indexed.index.path };
    }
  }

  // If the current file rotated earlier and `newestSeq` is null, start at 1; otherwise strictly
  // increment from the highest sequence seen across the retained files.
  const nextSeq = options.seqOverride ?? ((indexed.index.newestSeq ?? 0) + 1);
  const validated = eventPayloadOf(input, nextSeq);
  if (validated === null) {
    declare();
    return { ok: false, reason: 'the event payload is invalid' };
  }

  let signature: string;
  try {
    signature = signedHistory ? signDomain(EVENT_DOMAIN, validated as unknown as Json, messageKeyOf(home)) : '';
  } catch {
    declare();
    return { ok: false, reason: 'the event could not be signed with the message key' };
  }

  const record: SignedEventRecord = { payload: validated, signature };
  const targetErr = fileProblem(path);
  if (targetErr !== null) {
    declare();
    return { ok: false, reason: targetErr };
  }

  const line = `${JSON.stringify(signedHistory ? record : { payload: record.payload })}\n`;
  const bytes = Buffer.from(line, 'utf8');

  try {
    if (retainMode !== false) {
      let totalRetainedBytes = 0;
      for (const stamp of indexed.index.files) {
        if (stamp !== null) totalRetainedBytes += stamp.size;
      }
      const atCap = totalRetainedBytes >= maxTotal || totalRetainedBytes + bytes.length > maxTotal;
      if (atCap) retain = true;
      const current = heldAt(path);
      const currentSize = current.kind === 'file' ? statSync(path).size : 0;
      const unmigratedBelowCap = maxBytes >= 1_000 && currentSize >= maxBytes * 2 && !atCap;
      if (retain && !unmigratedBelowCap) {
        // An idle live file is sealed first, so the append starts a new segment and the records the
        // old one holds are dropped by the prune below as one past-the-window segment.
        try {
          if (retentionSeconds > 0) {
            const sealed = sealIdleLiveFile(path, home, kept, Date.now() - retentionSeconds * 1_000, storeDir, signedHistory);
            if (sealed !== null) drops.push(sealed);
          }
        } catch {
          // Retention never fails an append: the write below carries on.
        }
        if (heldAt(path).kind === 'file') {
          const size = statSync(path).size;
          if (size > 0 && size + bytes.length > maxBytes) {
            const rotated = rotateLive(path, kept, storeDir, home, 'rotation', signedHistory);
            if (rotated.dropped !== null) drops.push(rotated.dropped);
            if (rotated.problem !== null) {
              declare();
              return { ok: false, reason: rotated.problem };
            }
          }
        }
      }
    }

    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        declare();
        return { ok: false, reason: 'the event log path is not a regular file' };
      }
      if ((stat.mode & 0o777) !== 0o600) {
        fchmodSync(fd, 0o600);
      }
      for (let wrote = 0; wrote < bytes.length; ) {
        wrote += writeSync(fd, bytes, wrote, bytes.length - wrote);
      }
      // The same event lock covers the checked snapshot, write and catalog
      // advance. A mismatched descriptor never updates trusted metadata: the
      // next reader verifies the changed source instead of guessing its origin.
      advanceOwnedEventAppend(indexed.index.source, record, bytes, stat, fstatSync(fd), signedHistory);
    } finally {
      closeSync(fd);
    }
    if (retain) {
      try {
        drops.push(...pruneSealed(path, home, kept, retention, signedHistory));
      } catch {
        // Retention never fails an append: the record is written either way.
      }
      declare();
    }
    return { ok: true, record, duplicate: false, path };
  } catch {
    declare();
    return { ok: false, reason: 'the event log could not be written' };
  }
}

/** Subscriber-side monotonic sequence filter (Amendment 01 §4.1): applies events in sequence
 *  order and drops any duplicate or reordered event whose `seq <= cursor`. */
export type SequenceTracker = {
  readonly cursor: number;
  accept(event: SignedEventRecord | EventPayload): boolean;
  reset(cursor: number): void;
};

export function createSequenceTracker(initialCursor = 0): SequenceTracker {
  let current = initialCursor;
  return {
    get cursor() {
      return current;
    },
    accept(event: SignedEventRecord | EventPayload): boolean {
      const seq = 'payload' in event ? event.payload.seq : event.seq;
      if (!Number.isInteger(seq) || seq <= current) return false;
      current = seq;
      return true;
    },
    reset(cursor: number): void {
      current = cursor;
    },
  };
}
