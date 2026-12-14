// The record a held send leaves beside its drop, and the bound on retrying it; and the native
// channel's pending half, the record a handoff leaves behind.
//
// `team send` writes the drop before it types the trigger. When the composer already holds a
// person's unsent text — or the seat never takes the trigger — the send exits `held` or
// `not-submitted` with the drop still on disk and its words never read, and until this record
// existed nothing ever tried again: four such drops sat unread in one orchestrator's pane while
// the owner's own draft held the composer. A marker `<id>.pending` beside the drop is the retry's
// record: the watch delivers it once the seat is free, gives up after a fixed number of typed
// tries or a fixed age, and says the drop's path so the message can be sent again.
//
// The marker is a convenience, never the message: the drop file is the message, and a marker that
// cannot be written or read costs a retry, not a byte of the body. A record an older build
// wrote on the retired mcp-inbox name carries `leg: 'mcp-inbox'`: its message waits in the
// seat's own inbox, and the record says which leg left it so a retry pass never mistakes it
// for a held typed send. The drop leg
// writes `leg: 'drop'`: its reader is the seat's own watcher, whose receipt promotes the record
// once the message is read. A profile with a typed wake is offered that queued drop once when
// the seat returns to idle, through the guarded wake, and `offered` says this idle stretch
// already did. The channel leg writes
// `leg: 'channel'`: the seat's own server pushed the message, and a marker with no receipt after
// the confirmation window is the watch's to redeliver exactly once (`redelivered` records that
// it did), never a typed retry's to repeat.
//
// A Claude Code seat's native leg is the sender's own cross-session SendMessage, which an
// external process cannot call. So `team send` resolves the recipient, judges the pair and
// writes a pending native record — the address and the whole body, under the caller's own project
// state — then prints them; the sender makes the call, and `team send --confirm <id>` reads the
// record back and writes the one history line. The record is what makes the two steps one
// decision: the confirm records the pair the handoff admitted, never a body or a recipient a later
// call could substitute. It lives beside `messages.jsonl` in the project's state folder, at mode
// 0600, one file per id, written whole by rename; a file that cannot be written refuses the
// handoff, so an unrecorded native send is never the easy path.
import { hostedCommit } from '../host/request-scope.ts';
import { readdirSync, readFileSync } from 'node:fs';
import { chmodSync, renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { dirname, join } from 'node:path';
import { heldAt } from '../launch/rules-file.ts';
import { storePath } from '../store/store.ts';
import { ensureStoreLadder, readNoFollow, createDir0700 } from './history.ts';
import { dropMessage } from './native.ts';
import { seatFolderOf } from './drop-folder.ts';
import { nativePendingDir, stampedListing } from '../queue/mail-tree.ts';
import { ensureFolder } from '../queue/durable.ts';

/** How many typed retries one held send is given, after the send's own attempt. */
export const PENDING_MAX_TRIES = 3;

/** How long after the held send a retry is still made, however free the seat was. */
export const PENDING_MAX_AGE_MS = 30 * 60_000;

/** The record kept beside a drop whose send was held or not submitted. */
export type PendingDrop = {
  id: string;
  /** The sender, as the send recorded it. */
  from: string;
  to: string;
  /** The drop's whole body, which is what a retry's own history line carries. */
  body: string;
  /** When the send was held, ISO; a retry's age is measured from it. */
  ts: string;
  /** Typed retries made since the send. */
  tries: number;
  /** The leg that left the record. Absent on a held or not-submitted typed send, which is the
   *  retry's own business; `mcp-inbox` on a message left in the seat's inbox, whose marker is
   *  followed by the inbox leg rather than typed by the retry pass; `drop` on a message the drop
   *  leg left, promoted by the seat's own receipt, and offered once through the guarded wake
   *  when the seat returns to idle; `channel` on a message the
   *  seat's channel server pushed, which the watch redelivers once if no receipt follows;
   *  `native` on a message enqueued to a seat's native runtime, promoted once its signed read
   *  receipt lands. */
  leg?: 'mcp-inbox' | 'drop' | 'channel' | 'native';
  /** Set on a channel marker the watch has already redelivered, with the reason it did. The value
   *  is what makes the redelivery one-shot: no pass redelivers a marker that carries it. */
  redelivered?: string;
  /** Set when this idle stretch already offered the queued drop through the guarded wake.
   *  Cleared when the seat leaves idle, so the next return to idle can offer once. */
  offered?: true;
  /** The thread the message belongs to; absent on a marker written before the thread spine. */
  thread?: string;
};

/** The marker's path: the drop's own name with `.pending` after it. */
export function pendingDropPath(dropDir: string, id: string): string {
  // E7b revision 3: a marker carries the body, so it sits in the seat folder of its record's tree.
  return join(seatFolderOf(dropDir, id), `${id}.pending`);
}

/** Writes the record whole, mode 0600 by rename of a temporary file in the drop's directory —
 *  the write shape and modes the drop itself gets (`dropMessage`). */
function writePendingDrop(dropDir: string, drop: PendingDrop): void {
  try {
    dropMessage(seatFolderOf(dropDir, drop.id), `${drop.id}.pending`, JSON.stringify(drop));
  } catch {
    // The drop is the message; this record only saves a retry.
  }
}

/** Records a held drop for a later retry. Best-effort and silent. */
export function markPending(dropDir: string, drop: Omit<PendingDrop, 'tries'>): void {
  writePendingDrop(dropDir, { ...drop, tries: 0 });
}

/** Writes a failed retry back, so the next pass knows how many tries are left. */
export function recordPendingTry(dropDir: string, drop: PendingDrop): void {
  hostedCommit('recordPendingTry');
  writePendingDrop(dropDir, { ...drop, tries: drop.tries + 1 });
}

/** Marks a channel marker as redelivered, with the reason: written before the redelivery is
 *  attempted, so a second pass — or a process that dies mid-attempt — can never redeliver again. */
export function markRedelivered(dropDir: string, drop: PendingDrop, reason: string): void {
  writePendingDrop(dropDir, { ...drop, redelivered: reason });
}

/** Records that this idle stretch already offered the queued drop, and counts the offer against
 *  the try limit. Written before the wake, so a second pass of the same stretch — or one that
 *  starts after a crash mid-wake — cannot offer again. */
export function markDropOffered(dropDir: string, drop: PendingDrop): void {
  writePendingDrop(dropDir, { ...drop, tries: drop.tries + 1, offered: true });
}

/** Clears the idle-stretch mark so the next return to idle can offer the queued drop once. */
export function clearDropOffered(dropDir: string, drop: PendingDrop): void {
  if (drop.offered !== true) return;
  const next: PendingDrop = { ...drop };
  delete next.offered;
  writePendingDrop(dropDir, next);
}

/** Forgets a drop: delivered, or given up on. */
export function clearPending(dropDir: string, id: string): void {
  try {
    unlinkSync(pendingDropPath(dropDir, id));
  } catch {
    // Already gone, or never written: nothing stands in the way of the next send.
  }
}

function readPendingDrops(seatDir: string): PendingDrop[] {
  let legacyNames: string[];
  try {
    legacyNames = readdirSync(seatDir);
  } catch {
    return [];
  }
  // E7b revision 3: the seat's stamped folder holds the markers of its stamped records.
  const stamped = stampedListing(seatDir);
  const folders = [{ folder: seatDir, names: legacyNames }, ...(stamped === null || stamped === 'unreadable' ? [] : [stamped])];
  const drops: PendingDrop[] = [];
  for (const { folder: dropDir, names } of folders) for (const name of names) {
    if (!name.endsWith('.pending')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dropDir, name), 'utf8')) as Partial<PendingDrop>;
      if (typeof parsed.id !== 'string' || typeof parsed.from !== 'string' || typeof parsed.to !== 'string'
        || typeof parsed.body !== 'string' || typeof parsed.ts !== 'string') continue;
      if (name !== `${parsed.id}.pending`) continue;
      // A leg this build does not know is not guessed at: a marker that names another kind of
      // delivery is skipped rather than retried as a typed send.
      if (parsed.leg !== undefined && parsed.leg !== 'mcp-inbox' && parsed.leg !== 'drop' && parsed.leg !== 'channel' && parsed.leg !== 'native') continue;
      drops.push({
        id: parsed.id,
        from: parsed.from,
        to: parsed.to,
        body: parsed.body,
        ts: parsed.ts,
        tries: typeof parsed.tries === 'number' && Number.isInteger(parsed.tries) && parsed.tries >= 0 ? parsed.tries : 0,
        ...(parsed.leg === 'mcp-inbox' || parsed.leg === 'drop' || parsed.leg === 'channel' || parsed.leg === 'native' ? { leg: parsed.leg } : {}),
        ...(typeof parsed.redelivered === 'string' && parsed.redelivered !== '' ? { redelivered: parsed.redelivered } : {}),
        ...(parsed.offered === true ? { offered: true as const } : {}),
        ...(typeof parsed.thread === 'string' && parsed.thread !== '' ? { thread: parsed.thread } : {}),
      });
    } catch {
      continue;
    }
  }
  return drops.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

/** The folder inside `<project state folder>/` that holds the pending native sends. */
export const PENDING_DIR = 'pending';

/** The id shape a handoff prints: a UUID, the name of its one file. */
export const PENDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How long an unconfirmed native handoff record is kept before the sweep deletes it: 24 hours.
 *  A record younger than (or at) 24 hours is never deleted by the sweep. */
export const PENDING_NATIVE_TTL_MS = 24 * 60 * 60 * 1000;

/** How long a native handoff waits for `team send --confirm` before `team watch` expires it and
 *  walks the remaining legs in the recipient seat's `delivery_order`: 10 minutes. */
export const PENDING_NATIVE_CONFIRM_WINDOW_MS = 10 * 60_000;

/** The legs that may stand behind `native` in a seat's `delivery_order`. */
export type PendingNativeFallbackLeg = 'mcp-inbox' | 'typed' | 'drop';

/** The short nonce a native handoff carries in its body (`nv-<8 hex>`): `--confirm` records
 *  `delivered` only when the recipient's transcript shows this token. */
export function nativeNonceOf(id: string): string {
  return `nv-${id.replace(/-/g, '').slice(0, 8)}`;
}

/** One handoff, exactly as the sender's own call will make it: the target's address and the
 *  body, and the pair's own record — the receiving project, team and rule the confirm writes
 *  the history line for. */
export type PendingNative = {
  v: 1;
  /** The id the handoff printed; the confirm names it, and the history line keeps it. */
  id: string;
  /** The short nonce carried in `body`; transcript evidence of this token proves `delivered`. */
  nonce: string;
  /** When the handoff printed it: the confirm's span is measured from here. */
  ts: string;
  /** The sender: the seat's name, or `owner`. */
  from: string;
  /** The sender's agent id, when the registry holds one. */
  from_id: string | null;
  /** The recipient: its seat, agent id, team, session, CLI and live pane. */
  to: string;
  to_id: string | null;
  team: string;
  session: string;
  cli: string;
  pane: string;
  /** The exact target printed: `uds:<socket path>`. */
  address: string;
  /** The rule that admitted the pair, as the handoff judged it. */
  rule: string;
  /** The receiving project and root: the store the history line goes to, across teams too. */
  project: string;
  root: string;
  /** The address as the caller wrote it (`@<nickname>`, `<seat>@<team>`, `lead@<team>`, or agent
   *  id) and the registry id it resolved to, when the caller wrote a form rather than the seat's
   *  own name. */
  spec?: string;
  resolved?: string;
  /** The legs of the recipient's `delivery_order` that stand after `native`, walked in order if
   *  this handoff is not confirmed within `PENDING_NATIVE_CONFIRM_WINDOW_MS`. */
  fallback?: readonly PendingNativeFallbackLeg[];
  /** The whole body the sender was told to send, sender header and nonce included. */
  body: string;
  /** The sender's own subject (`--subject`), when the send wrote one: a display field only. */
  subject?: string;
  /** The thread the message belongs to: the first message's id. Absent on a record written
   *  before the thread spine; such a record's thread is its own id. */
  thread?: string;
};

export type PendingRead = { ok: true; record: PendingNative | null } | { ok: false; reason: string };

export type PendingWrite = { ok: true; path: string } | { ok: false; reason: string };

/** `<project state folder>/pending`: under the project the handoff was run from, never the
 *  lobby and never the repository checkout. */
export function pendingDir(project: string, root: string, home: string): string {
  return join(storePath(project, root, home), PENDING_DIR);
}

/** The one file a pending id names. */
export function pendingPath(project: string, root: string, home: string, id: string): string {
  // E7b revision 3: a stamped send's handoff waits under the stamped tree (nativePendingDir).
  const stamped = join(nativePendingDir(root), `${id}.json`);
  if (heldAt(stamped).kind !== 'missing') return stamped;
  return join(pendingDir(project, root, home), `${id}.json`);
}

/** The folder's own guard: a real directory of this user's, at mode 0700. Missing is created;
 *  a link, a FIFO, another user's folder or a file in the way is a refusal. */
function folderProblem(at: string): string | null {
  const held = heldAt(at);
  if (held.kind === 'missing') return null;
  if (held.kind === 'link') return 'a symbolic link was found and not followed';
  if (held.kind === 'fifo') return 'a FIFO was found and not followed';
  if (held.kind !== 'folder') return 'the pending folder is not a directory';
  if (process.getuid !== undefined && held.uid !== process.getuid()) return "another user's folder";
  return null;
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const TAKEN_FILE = /^\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d+)\.taken$/;

/**
 * Sweeps `<project state folder>/pending`:
 * 1. Recovers `.${id}.${pid}.taken` files left behind by a process `<pid>` that is no longer
 *    alive (restoring to `${id}.json` when still within the 24h window, or unlinking if expired).
 * 2. Deletes any `${id}.json` pending record strictly older than 24 hours
 *    (`nowMs - Date.parse(record.ts) > PENDING_NATIVE_TTL_MS`). A record younger than 24h (or at
 *    the exact 24h boundary) is never deleted.
 */
export function sweepPendingNative(
  project: string,
  root: string,
  home: string,
  now: Date = new Date(),
  isPidAlive: (pid: number) => boolean = defaultPidAlive,
): void {
  const dir = pendingDir(project, root, home);
  if (folderProblem(dir) === null) sweepPendingDir(dir, now.getTime(), isPidAlive);
  const stamped = nativePendingDir(root);
  if (heldAt(stamped).kind === 'folder' && folderProblem(stamped) === null) sweepPendingDir(stamped, now.getTime(), isPidAlive);
}

function sweepPendingDir(
  dir: string,
  nowMs: number,
  isPidAlive: (pid: number) => boolean = defaultPidAlive,
): void {
  if (!Number.isFinite(nowMs)) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const takenMatch = TAKEN_FILE.exec(name);
    if (takenMatch !== null) {
      const id = takenMatch[1] as string;
      const pid = Number(takenMatch[2]);
      if (isPidAlive(pid)) continue;
      const takenPath = join(dir, name);
      if (heldAt(takenPath).kind !== 'file') continue;
      const text = readNoFollow(takenPath);
      let record: PendingNative | null = null;
      if (text !== null) {
        try {
          record = shapeOf(JSON.parse(text), id);
        } catch {
          record = null;
        }
      }
      const targetPath = join(dir, `${id}.json`);
      if (
        record !== null &&
        nowMs - Date.parse(record.ts) <= PENDING_NATIVE_TTL_MS &&
        heldAt(targetPath).kind === 'missing'
      ) {
        try {
          renameSync(takenPath, targetPath);
          continue;
        } catch {
          // fall through to best-effort unlink if rename failed
        }
      }
      try {
        unlinkSync(takenPath);
      } catch {
        // best-effort cleanup of dead-process taken file
      }
    }
  }
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!PENDING_ID.test(id)) continue;
    const filePath = join(dir, name);
    if (heldAt(filePath).kind !== 'file') continue;
    const text = readNoFollow(filePath);
    if (text === null) continue;
    let record: PendingNative | null = null;
    try {
      record = shapeOf(JSON.parse(text), id);
    } catch {
      continue;
    }
    if (record === null) continue;
    const recordedAt = Date.parse(record.ts);
    if (Number.isFinite(recordedAt) && nowMs - recordedAt > PENDING_NATIVE_TTL_MS) {
      try {
        unlinkSync(filePath);
      } catch {
        // best-effort cleanup of expired pending record
      }
    }
  }
}

/** Writes one pending record whole: the project ladder, then the pending folder at 0700, then a
 *  temporary file at 0600 renamed to the id's own name. An existing file at that path is never
 *  replaced — ids are never reused, so a file there is not this handoff's. */
export function writePending(project: string, root: string, home: string, record: PendingNative, stamped = false): PendingWrite {
  hostedCommit('writePending');
  let dir: string;
  if (stamped) {
    // E7b revision 3 (carrier 1): a stamped send's handoff carries a stamped body, so it is
    // written only under the stamped tree, which no older watch lists, reads or expires.
    dir = nativePendingDir(root);
    if (!ensureFolder(dir)) return { ok: false, reason: 'the stamped pending folder could not be made' };
    const problem = folderProblem(dir);
    if (problem !== null) return { ok: false, reason: problem };
  } else {
    const store = storePath(project, root, home);
    const ladder = ensureStoreLadder(store, home);
    if (ladder !== null) return { ok: false, reason: ladder };
    dir = pendingDir(project, root, home);
    const problem = folderProblem(dir);
    if (problem !== null) return { ok: false, reason: problem };
    // Two handoffs beginning in a brand-new home race the same `mkdir`: one wins, and the loser
    // accepts the winner's folder through the store ladder's own verified-EEXIST rule instead of
    // refusing a write its folder is ready for.
    if (heldAt(dir).kind === 'missing') {
      const made = createDir0700(dir, 'the pending folder');
      if (made !== null) return { ok: false, reason: made };
    }
  }
  sweepPendingDir(dir, Date.parse(record.ts));
  const path = join(dir, `${record.id}.json`);
  if (heldAt(pendingPath(project, root, home, record.id)).kind !== 'missing') return { ok: false, reason: 'a pending record already holds that id' };
  const temporary = join(dir, `.${record.id}.${String(process.pid)}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
    return { ok: true, path };
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // the write's own failure is the reason; a leftover temporary is not
    }
    return { ok: false, reason: 'the pending record could not be written' };
  }
}

/** The held drops in one seat's directory, oldest first; or one pending native record by id. */
export function readPending(dropDir: string): PendingDrop[];
export function readPending(project: string, root: string, home: string, id: string, now?: Date): PendingRead;
export function readPending(first: string, root?: string, home?: string, id?: string, now?: Date): PendingDrop[] | PendingRead {
  if (root === undefined || home === undefined || id === undefined) {
    return readPendingDrops(first);
  }
  return readPendingNative(first, root, home, id, now);
}

/** One record, or why it cannot be read. A missing file is `record: null` — the confirm's own
 *  refusal, not a fault; anything that is not the record this version writes is a fault named. */
function readPendingNative(project: string, root: string, home: string, id: string, now?: Date): PendingRead {
  if (!PENDING_ID.test(id)) return { ok: true, record: null };
  const dir = pendingDir(project, root, home);
  const problem = folderProblem(dir);
  if (problem !== null) return { ok: false, reason: problem };
  if (now !== undefined && heldAt(dir).kind === 'folder') {
    sweepPendingDir(dir, now.getTime());
  }
  const path = pendingPath(project, root, home, id);
  const held = heldAt(path);
  if (held.kind === 'missing') return { ok: true, record: null };
  if (held.kind === 'link') return { ok: false, reason: 'a symbolic link was found and not followed' };
  if (held.kind === 'fifo') return { ok: false, reason: 'a FIFO was found and not followed' };
  if (held.kind !== 'file') return { ok: false, reason: 'the pending record is not a regular file' };
  if (process.getuid !== undefined && held.uid !== process.getuid()) return { ok: false, reason: "another user's file" };
  const text = readNoFollow(path);
  if (text === null) return { ok: false, reason: 'the pending record could not be read' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'the pending record is not JSON' };
  }
  const record = shapeOf(parsed, id);
  if (record === null) return { ok: false, reason: 'the pending record is not one this version wrote' };
  return { ok: true, record };
}

/**
 * Takes one pending record for its confirm: an atomic rename to a private name, so of two
 * confirms racing on one id only one writes the history line. A file that is missing is named —
 * nothing can be recorded — and the guards match the read's.
 */
export function takePending(
  project: string,
  root: string,
  home: string,
  id: string,
): { ok: true; taken: string; stamped: boolean } | { ok: false; reason: string } {
  const path = pendingPath(project, root, home, id);
  const held = heldAt(path);
  if (held.kind === 'missing') return { ok: false, reason: 'no pending record holds that id; nothing was recorded' };
  if (held.kind === 'link') return { ok: false, reason: 'a symbolic link was found and not followed' };
  if (held.kind !== 'file') return { ok: false, reason: 'the pending record is not a regular file' };
  if (process.getuid !== undefined && held.uid !== process.getuid()) return { ok: false, reason: "another user's file" };
  const taken = join(dirname(path), `.${id}.${String(process.pid)}.taken`);
  try {
    renameSync(path, taken);
    // E7b revision 3: the era of a handoff is the folder it was taken from, carried explicitly to
    // every history line and record its completion writes; never looked up afterwards.
    return { ok: true, taken, stamped: dirname(path) === nativePendingDir(root) };
  } catch {
    return { ok: false, reason: 'the pending record could not be taken; nothing was recorded' };
  }
}

/** Drops a taken record once its history line is written. A leftover name is this user's own
 *  hidden file and is not a second delivery; it is left for the owner's own cleanup. */
export function dropTaken(taken: string): void {
  try {
    unlinkSync(taken);
  } catch {
    // the history line is written; the leftover names no pending send any more
  }
}

/** Puts a taken record back when its history line could not be written, so the sender can retry
 *  the confirm. A restore that fails leaves the taken file behind and the id unconfirmed. */
export function restoreTaken(taken: string, project: string, root: string, home: string, id: string): void {
  try {
    // Back where it was taken from: the project state's folder, or the stamped tree's.
    renameSync(taken, join(dirname(taken), `${id}.json`));
  } catch {
    // the refusal names the history write; this only best-effort restores the record
  }
}

/** Every pending native record currently held in `<project state folder>/pending`, oldest first. */
export function listPendingNative(project: string, root: string, home: string): PendingNative[] {
  // E7b revision 3: the project state's handoffs and the stamped tree's, as one list.
  const records: PendingNative[] = [];
  for (const dir of [pendingDir(project, root, home), nativePendingDir(root)]) {
  if (folderProblem(dir) !== null) continue;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    continue;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!PENDING_ID.test(id)) continue;
    const filePath = join(dir, name);
    const held = heldAt(filePath);
    if (held.kind !== 'file') continue;
    if (process.getuid !== undefined && held.uid !== process.getuid()) continue;
    const text = readNoFollow(filePath);
    if (text === null) continue;
    try {
      const record = shapeOf(JSON.parse(text), id);
      if (record !== null) records.push(record);
    } catch {
      continue;
    }
  }
  }
  return records.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

const FALLBACK_LEGS: ReadonlySet<string> = new Set<PendingNativeFallbackLeg>(['mcp-inbox', 'typed', 'drop']);

/** The record's shape, checked whole: an unknown version, a missing field or a wrongly-typed one
 *  is not a record this version wrote. The id inside must be the file's own name. */
function shapeOf(value: unknown, id: string): PendingNative | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const flat = value as Record<string, unknown>;
  if (flat.v !== 1) return null;
  if (flat.id !== id) return null;
  const fields = ['nonce', 'ts', 'from', 'to', 'team', 'session', 'cli', 'pane', 'address', 'rule', 'project', 'root', 'body'] as const;
  for (const field of fields) {
    if (typeof flat[field] !== 'string') return null;
  }
  if (flat.from_id !== null && typeof flat.from_id !== 'string') return null;
  if (flat.to_id !== null && typeof flat.to_id !== 'string') return null;
  if (flat.thread !== undefined && (typeof flat.thread !== 'string' || flat.thread === '')) return null;
  if (fields.some((field) => (flat[field] as string) === '')) return null;
  if (!Number.isFinite(Date.parse(flat.ts as string))) return null;
  let sentAs: { spec: string; resolved: string } | undefined;
  if (flat.spec !== undefined || flat.resolved !== undefined) {
    if (typeof flat.spec !== 'string' || flat.spec === '' || typeof flat.resolved !== 'string' || flat.resolved === '') {
      return null;
    }
    sentAs = { spec: flat.spec, resolved: flat.resolved };
  }
  let fallback: PendingNativeFallbackLeg[] | undefined;
  if (flat.fallback !== undefined) {
    if (
      !Array.isArray(flat.fallback) ||
      flat.fallback.some((leg) => typeof leg !== 'string' || !FALLBACK_LEGS.has(leg))
    ) {
      return null;
    }
    fallback = [...(flat.fallback as PendingNativeFallbackLeg[])];
  }
  return {
    v: 1,
    id,
    nonce: flat.nonce as string,
    ts: flat.ts as string,
    from: flat.from as string,
    from_id: flat.from_id as string | null,
    to: flat.to as string,
    to_id: flat.to_id as string | null,
    team: flat.team as string,
    session: flat.session as string,
    cli: flat.cli as string,
    pane: flat.pane as string,
    address: flat.address as string,
    rule: flat.rule as string,
    project: flat.project as string,
    root: flat.root as string,
    ...(sentAs ?? {}),
    ...(fallback !== undefined ? { fallback } : {}),
    ...(typeof flat.thread === 'string' ? { thread: flat.thread } : {}),
    body: flat.body as string,
  };
}
