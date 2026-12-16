// `team drops`: what is waiting in the calling seat's own drop folder.
//
// A drop is a message file another seat's `team send` wrote under
// `.agents/send-drops/<session>/<seat>/`, and the file is the message: nothing in this build
// deletes one. The receiving seat reads what is there with `team drops`, and a Claude Code
// Monitor reads each file as it lands with `team drops --follow`. A send of this version writes
// a signed record (`src/send/record.ts`) whose payload names the sender; a file a previous build
// wrote is still a drop, and its first line names the sender. A `<id>.read.json` receipt beside
// it — the sidecar the seat's inbox server writes when it hands the drop over, the same name the
// record spine gives a read receipt — means the drop was read, and it is not listed.
//
// `team drops --read` is the same folder, served to the launch's turn-start hook: the launch
// names the seat and session, the newest waiting records are verified through the inbox's own
// read (`readMessage`), their bodies are printed, and only then is the signed receipt written.
// A file an earlier
// build wrote is plain text no key can verify: it is skipped and counted, never served, and the
// signed records around it are read as usual. A waiting message whose receipt name is uncertain
// is named on stderr, one line per message, whether or not another body was served. The read
// admits the seat itself, placed on the pane the state records for it — the turn-start hook runs
// a shell inside the seat's own pane, so the pids place it as that seat — the owner, and a lead
// (the orchestrator or the operator) on its own recorded pane. Only the seat itself receipts:
// the owner and a lead peek, shown the body with nothing written, so the message still waits for
// its seat, and the peek is logged with the reader, the seat and the ids. Any other caller is
// refused before a record is read, so nothing is receipted for it.
import { relayIfConfined } from '../send/confined-outbox.ts';
import { type KeyObject } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readArgs } from '../args.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { raiseRefusalEvent } from '../bus/refusals.ts';
import {
  anotherPaneRefusal,
  callerVerdict,
  describeCaller,
  judgeCallerOf,
  logTag,
  mayChangeTeamVerdict,
  noPaneRefusal,
  standingOf,
  type Caller,
  type CallerVerdict,
} from '../caller.ts';
import { NOT_A_REPO, withoutFileOffer } from '../file/load.ts';
import type { TeamFile } from '../file/types.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import type { Command, Io } from '../io.ts';
import { isBriefEpoch } from '../launch/brief-id.ts';
import { briefBindingOf, currentBriefClaim, GENERAL_BRIEF_FROM, GENERAL_BRIEF_RULE } from '../launch/general-brief.ts';
import { heldAt } from '../launch/rules-file.ts';
import { logLine } from '../log.ts';
import { maybeRouteDropsViaTalky } from '../send/talky-route.ts';
import { currentClaimIn, listUnread, peekMessage, readMessage, type BriefRead } from '../mcp/inbox.ts';
import { teamIdOf } from '../registry/teams.ts';
import { attributeSenderClaim, senderReading, type SenderAttribution } from '../send/sender-claim.ts';
import { readState } from '../state.ts';
import {
  contextLine,
  hasJsonFlag,
  pluralCount,
  renderTable,
  ttyStyle,
  writeJson,
  writeJsonError,
} from '../output/index.ts';
import { listArchivedUnread, runInboxRetention, seatDropFolders } from '../send/inbox-retention.ts';
import { legacySeatFolders, listLegacyArchivedUnread } from '../send/legacy-inbox-retention.ts';
import { namingFor, senderDisplayName, type SenderNaming } from '../send/names.ts';
import { alreadyReadSentence, fileStatStamp, isRecordSidecarName, isReadOrCleared, keyPrintForCache, recordNameOk, recordStampAt, settledReadOf, signedRecordOf, type RecordPayload, type StatusContext, verifyRecord } from '../send/record.ts';
import { messageKeyState } from '../store/keys.ts';
import { LEGACY_TREE, seatMailDirIn, seatMailParts, stampedListing } from '../queue/mail-tree.ts';
import { rereadDue } from '../queue/handover.ts';
import { channelEmitted } from '../mcp/channel.ts';
import { seatFolderOf } from '../send/drop-folder.ts';

export const USAGE = `Usage: team drops [--follow] [--json]
       team drops --read --seat <seat> [--session <session>] [--epoch <run_id>] [--id <id>] [--due]
       team drops archive [--dry-run] [--json]
       team drops archive --unread [--seat <seat>] [--json]

Lists the drop files waiting in the calling seat's own drop folder,
.agents/send-drops/<session>/<seat>: one row each, with the sender the message
record names — or, in a file an earlier build wrote, its first line — and the
file's absolute path. A drop that has an <id>.read.json receipt beside it
is read, and is not listed.

Options:
  --follow   print one line per drop file that appears while it runs,
             \`from <sender> — <path>\`, each line as it lands; Ctrl-C stops it
             with exit 0. Drops already on disk when it starts are not printed.
  --json     one team.drops document ({format, project, session, seat, drops, counts});
             it and --follow can't be used together
  --read     hand the seat's waiting messages to a turn: each record is
             verified with the message key, its body is printed, and its signed
             <id>.read.json receipt is written after that hand-over. At most ten bodies are
             read a run, newest first. A plain-text file an earlier build wrote
             is not a signed record: it is skipped and counted, never served,
             and the records around it are still read. A signed record an
             earlier build wrote under an \`unread-<uuid>\` runtime-report name is
             served and receipted like any other record. The seat and session are
             the launch's, as with \`team mcp serve\`: --seat is required and
             --session, when given, must be the team file's. A record the
             launch wrote is served only as the seat's current general brief;
             an earlier delivery is skipped, never shown. The launch's
             turn-start hook runs this inside the seat's own pane, so its
             caller is placed as that seat; the owner and a lead may read any
             seat's drops as a peek: the body is shown, no receipt is written,
             nothing is marked read, and the peek is logged with the reader,
             the seat and the ids. Every other caller is refused before a
             record is read, so nothing is receipted for it.
  --seat     the seat whose folder --read serves
  --session  the launch's session, which must be the team file's own
  --epoch    the runtime epoch the launch started this reader under; when
             given, only a brief delivered under that epoch is served
  --due      with --read, a stamped message already delivered is handed over
             again only once its re-send step is due (60 s after its newest
             copy, doubling, capped at 30 minutes); the turn-start hook reads
             this way, so a run of prompts does not number a copy each time
  archive    move settled mail into send-drops/<session>/<seat>/archive/<YYYY-MM>/
             and mark unread drops delivered before the seat's channel started
             as read. An acknowledged message moves at once. A read message
             moves once its receipt is older than 2 days. Unread mail stays,
             and nothing is deleted. --dry-run lists what would move and what
             it would mark read, and writes nothing. Without it, the moves and
             the marks are done and one audit line is written. The owner, the
             orchestrator or the operator archives every seat; a seat archives
             only its own folder.
             The daemon runs the same moves once a day, off-peak (03:00-06:00
             machine time), at most 256 a pass and not while the load per core
             is above 3; it does not mark anything read. It also moves mail
             still unread 14 days after it was sent, to a seat that is stopped
             or retired, into archive/<YYYY-MM>/unread/, and tells the lead in
             one line. A running seat's unread mail is never moved.
  --unread   with archive, list the messages moved unread: one line each, the
             seat, the month and the id. --read --seat <seat> --id <id> still
             reads one. The owner and a lead list every seat folder, including
             a retired seat's; a seat lists its own. --seat narrows the list.
  --dry-run  with archive, list the moves and the marks and write nothing
  --id       read this one id. An id a receipt already settled prints
             \`<id>: already read at <time> (<reader>)\` and no body. The time
             is kept only when it is an ISO instant; the reader is a known
             word or one of this team's seats, never owner, lead or
             orchestrator, otherwise \`unknown\`. With nothing unread,
             the read says \`no unread drops\` and the newest such line. A
             file whose name is not a message id is not served.

Exits 0 when the folder is read, 1 when the caller may not read it (the
listing needs a placed seat of this team; --read needs the seat itself, the
owner, or a lead — the last two peek, and write nothing), the team file
can't be read, or the drop folder can't be read or a waiting message cannot
be read, 2 when the invocation can't be read or this folder is neither a
checkout nor a team root.
`;

/** One waiting drop: its file name (the send's id), the sender the message record names (or, in
 *  a file an earlier build wrote, its first line), when the file landed, and its absolute path.
 *  `from` is null when there is no sender to read: the file is still a drop, and its sender is
 *  simply unknown. */
export type DropRow = {
  id: string;
  from: string | null;
  /** The sender's registry id when the drop is a signed record; the table resolves it to the
   *  project's readable name. A raw drop has no id, and its first line is already a headline. */
  from_id: string | null;
  /** How the sender is known: `unverified_claim` on the shared checkout key, `launch-brief` when
   *  the launch's own seat brief is bound to the seat's current claim, or `none` (a raw drop's
   *  first line, or a file no key could vouch for). */
  sender_attribution: SenderAttribution;
  received: string;
  path: string;
};

export type DropsSources = {
  home: string;
  /**
   * Called between `--follow` polls. Returns `true` to perform another read pass,
   * or `false` to stop following and exit 0.
   */
  poll?: (tick: number) => Promise<boolean>;
};

/** How long a `--follow` waits with no file event before it reads the folder again anyway: the
 *  fallback that catches an event the platform dropped, or a folder that did not exist yet. */
export const FOLLOW_FALLBACK_MS = 1500;

/** The seams the wait takes in tests: the folder watch and the fallback timer. */
export type FollowWaiters = {
  watch?: (dir: string, options: { persistent: boolean }) => FSWatcher;
  setTimer?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

/**
 * The wait between `--follow` reads: a file event in the drop folder, or the slow fallback timer,
 * whichever comes first; SIGINT or SIGTERM stop the follow. The folder may not exist yet — the
 * first drop creates it — so a folder that cannot be watched leans on the fallback, which brings
 * the next pass and another try. An idle follow costs one watch and one timer, never a spinning
 * read loop.
 */
export function defaultPoll(dropDir: string, waiters: FollowWaiters = {}): Promise<boolean> {
  const watchDir = waiters.watch ?? watch;
  const setTimer = waiters.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = waiters.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  return new Promise((resolvePoll) => {
    let settled = false;
    let watcher: FSWatcher | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (again: boolean): void => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      if (watcher !== null) watcher.close();
      if (timer !== null) clearTimer(timer);
      resolvePoll(again);
    };
    const stop = (): void => settle(false);
    const wake = (): void => settle(true);
    try {
      watcher = watchDir(dropDir, { persistent: false });
      watcher.on('change', wake);
      watcher.on('rename', wake);
      watcher.on('error', wake);
    } catch {
      // The folder is not there yet; the fallback timer brings the next pass, which tries again.
      watcher = null;
    }
    timer = setTimer(wake, FOLLOW_FALLBACK_MS);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

export const realSources: DropsSources = { home: homedir() };

/** How many bodies one `--read` hands over. The newest are read first: a bounded batch keeps a
 *  turn from carrying an unbounded folder, and the newest mail is the mail the turn is for.
 *  Whatever is left waits for the next turn, and the read says how many. A plain-text drop an
 *  earlier build wrote, a record that is otherwise malformed, or an earlier delivery of the
 *  general seat brief is not a body and does not use one of the five. */
export const DROP_READ_BATCH = 5;

/** Whether every step down to the seat's drop folder is a real folder of this user's. A step
 *  that is missing is no fault — no send has written yet, and the read is empty; anything else
 *  at a step (a link, a file) refuses the read rather than reading through it. `team brief
 *  prune` guards its own folder with the same steps. */
export function dropFolderReadable(dir: string, session: string, seat: string): boolean {
  const ours = (held: { uid: number }): boolean => process.getuid === undefined || held.uid === process.getuid();
  const agents = heldAt(dir);
  if (agents.kind !== 'folder' || !ours(agents)) return false;
  // E7b revision 3: both of the seat's folders (src/queue/mail-tree.ts) are held to the same rule.
  for (const tree of ['legacy', 'stamped'] as const) {
    let at = dir;
    for (const part of seatMailParts(session, seat, tree).slice(1)) {
      at = join(at, part);
      const held = heldAt(at);
      if (held.kind === 'missing') break;
      if (held.kind !== 'folder' || !ours(held)) return false;
    }
  }
  return true;
}

/** The messages an older requester's relayed read may carry: those whose record is not stamped
 *  (an unreadable record counts as stamped, so it is left out too). */
export function withoutStamped<T extends { id: string }>(dropDir: string, messages: readonly T[]): T[] {
  return messages.filter((message) => recordStampAt(dropDir, message.id) === false);
}

/** The one line an older requester's relayed read gets in place of stamped mail. */
export function stampedLeftOut(count: number): string {
  return `${String(count)} stamped message${count === 1 ? '' : 's'}: run the installed team drops`;
}

export const drops: Command = (argv, io) => runDrops(argv, io, realSources);
export default drops;

const ADMITTED = ' — admitted by: ';

/**
 * The sender a drop's first line names, in the forms `team send` writes (`senderHeader`):
 * `the owner`, `the file's seat <name> (no registry record yet)`, or the sender's readable name —
 * the project's `sender_name` word decides it, and the registry id stays in the record — each
 * followed by ` — admitted by: <rule>`. A drop an older build wrote can still name the agent as
 * `<agent id> (<name>, <seat>@<team>)`, and that form is read too. A line in no known form is
 * read as whatever stands between `from ` and the admission, and an empty one is null.
 */
export function senderOf(header: string): string | null {
  if (!header.startsWith('from ')) return null;
  const cut = header.indexOf(ADMITTED);
  const lead = (cut === -1 ? header : header.slice(0, cut)).slice('from '.length).trim();
  if (lead === 'the owner') return 'the owner';
  const fileSeat = /^the file's seat (\S+) \(no registry record yet\)$/.exec(lead);
  if (fileSeat) return fileSeat[1] ?? null;
  const registered = /^\S+ \((.+), [^,()]+@[^()]+\)$/.exec(lead);
  if (registered) return registered[1] ?? null;
  return lead === '' ? null : lead;
}

/** The file's text as JSON, or undefined when it is not JSON at all (an older raw drop). */
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Whether the file at `path` is a drop an earlier build wrote: plain text, not JSON at all. This
 * version can never serve one — it is unsigned, and nothing in it can be verified — so `--read`
 * skips it and counts it, and the signed records around it are still read. Only a regular file of
 * this user's is read: a link, a FIFO or another user's file is not classified here and keeps the
 * refusal the record reader gave it.
 */
function legacyDropAt(path: string): boolean {
  const held = heldAt(path);
  if (held.kind !== 'file' || (process.getuid !== undefined && held.uid !== process.getuid())) return false;
  try {
    return parsedJson(readFileSync(path, 'utf8')) === undefined;
  } catch {
    return false;
  }
}

/** The record id a `--id` word names in this seat's folders: the word itself when it is a whole
 *  id or names no unique record, else the one record name (never a sidecar) that starts with a
 *  prefix of at least 8 characters. An ambiguous prefix is left as given, so the read refuses it. */
export function resolveDropId(dropDir: string, word: string): string {
  if (word.length < 8 || DROP_RECORD_NAME.test(word)) return word;
  // Every folder must list: a tree that cannot be read could hold a second match, so the word is
  // left as given (the read then refuses it) rather than resolved against half the folders.
  const folders: { folder: string; names: readonly string[] }[] = [];
  try {
    folders.push({ folder: dropDir, names: readdirSync(dropDir) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return word;
  }
  const stamped = stampedListing(dropDir);
  if (stamped === 'unreadable') return word;
  if (stamped !== null) folders.push({ folder: stamped.folder, names: stamped.names });
  // Only a regular file with a record's own name is a candidate, as the inbox reader counts them:
  // a sidecar, a folder, a link or any other entry never makes or breaks a match.
  const matches = new Set<string>();
  for (const { folder, names } of folders) {
    for (const name of names) {
      if (!name.startsWith(word) || !DROP_RECORD_NAME.test(name) || isRecordSidecarName(name)) continue;
      try {
        if (!lstatSync(join(folder, name)).isFile()) continue;
      } catch {
        return word;
      }
      matches.add(name);
    }
  }
  return matches.size === 1 ? [...matches][0]! : word;
}

/** A record's own file name: a lowercase UUID, or the `unread-<uuid>` an earlier build wrote. */
const DROP_RECORD_NAME = /^(?:unread-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type DropListing = { kind: 'ok'; rows: DropRow[] } | { kind: 'unreadable'; reason: string };

/**
 * The unread drops in one seat's folder, oldest first. A name with a dot in it is a sidecar
 * (`<id>.pending`, `<id>.taken`, `<id>.<hex>.tmp`, `<id>.read.json`), never a drop; a symlink or a
 * directory whose name is plain is not a drop either. A drop is read only when the receipt beside
 * it is the signed status receipt the inbox and `team messages` write and the receipt module
 * verifies — a file at that name that was not signed by the message key leaves the drop waiting.
 * Without a key and context nothing can be proven, so every drop is listed. A folder that does not
 * exist is an empty one: no send has written here yet. With a context, a listing omits a delivery
 * of the general seat brief that cannot be served: the current claim's superseded ids are skipped
 * by name, and a launch record whose digest or incarnation is not the claim's is not shown — an
 * earlier brief is not waiting mail. A receipt at the current claim's own id counts only when it
 * binds that claim, so a read of another delivery never hides the delivery the claim names.
 */
// Source: matches the existing 4,096-entry cache bound at ~512 B per body-free metadata entry
// and the 2 MiB per-cache memory ceiling in `src/send/fallback-events.ts` (`MARKER_CACHE_BYTES_PER_ROOT`).
const DROP_INSPECT_CACHE_LIMIT = 4096;
const DROP_INSPECT_CACHE_BYTES = 2 * 1024 * 1024;
type DropSenderClaim = Pick<RecordPayload, 'from' | 'rule' | 'id'> & Partial<Pick<RecordPayload, 'incarnation' | 'brief_sha256'>>;
const dropInspectCache = new Map<
  string,
  {
    stamp: string;
    keyPrint: string;
    from: string | null;
    fromId: string | null;
    launch: { sha256: string | undefined; incarnation: string | undefined } | null;
    claim: DropSenderClaim | null;
    bytes: number;
  }
>();
let dropInspectCacheBytes = 0;

/** Materializes a standalone string so a short cached field never pins a multi-KB drop file. */
function ownedDropText(text: string): string {
  return text.length === 0 ? '' : Buffer.from(text, 'utf16le').toString('utf16le');
}

function estimateDropInspectBytes(
  path: string,
  stamp: string,
  keyPrint: string,
  from: string | null,
  fromId: string | null,
  launch: { sha256: string | undefined; incarnation: string | undefined } | null,
  claim: DropSenderClaim | null,
): number {
  const chars = path.length + stamp.length + keyPrint.length
    + (from?.length ?? 0) + (fromId?.length ?? 0)
    + (launch?.sha256?.length ?? 0) + (launch?.incarnation?.length ?? 0)
    + (claim === null ? 0 : claim.from.length + claim.rule.length + claim.id.length
      + (claim.incarnation?.length ?? 0) + (claim.brief_sha256?.length ?? 0));
  return chars * 2 + 256;
}

export function listDrops(dropDir: string, key?: KeyObject, context?: StatusContext): DropListing {
  let names: string[];
  try {
    names = readdirSync(dropDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'ok', rows: [] };
    return { kind: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  const rows: DropRow[] = [];
  // The claim this listing serves under. Without a context there is none, and every drop is
  // listed — the same "nothing can be proven" rule the receipt read follows above.
  const claim = context === undefined ? null : currentClaimIn(context.root, context.session, context.to);
  const superseded = new Set(claim?.superseded ?? []);
  const keyPrint = key === undefined ? 'none' : keyPrintForCache(key);
  // E7b revision 3: the seat's stamped folder is read with it (src/queue/mail-tree.ts).
  const stamped = stampedListing(dropDir);
  if (stamped === 'unreadable') return { kind: 'unreadable', reason: 'the seat\'s stamped folder cannot be listed' };
  const seatFolders = [{ folder: dropDir, names: names }, ...(stamped === null ? [] : [stamped])];
  for (const { folder: dropDir, names: names } of seatFolders) {
    const nameSet = new Set(names);
    for (const name of names) {
      if (name.includes('.')) continue;
      if (superseded.has(name)) continue;
      const path = join(dropDir, name);
      let stat;
      try {
        stat = lstatSync(path);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      // A verified read receipt means the drop was handed over: it is read, and this reading is
      // done with it. The receipt is the signed `<id>.read.json` the inbox and `team messages` write;
      // a file there that the message key did not sign proves nothing and leaves the drop waiting.
      // At the current claim's id the receipt must bind that claim too: a read of an earlier
      // delivery does not count for this one.
      const binding = claim !== null && name === claim.id ? briefBindingOf(claim) : undefined;
      const hasReceiptFile = nameSet.has(`${name}.read.json`) || nameSet.has(`${name}.replied.json`);
      if (key !== undefined && context !== undefined && hasReceiptFile && isReadOrCleared(dropDir, name, context, key, binding)) continue;
      const stamp = fileStatStamp(path);
      let from: string | null = null;
      let fromId: string | null = null;
      let senderAttribution: SenderAttribution = 'none';
      let launch: { sha256: string | undefined; incarnation: string | undefined } | null = null;
      const cached = stamp !== null && keyPrint !== '' ? dropInspectCache.get(path) : undefined;
      if (cached !== undefined && cached.stamp === stamp && cached.keyPrint === keyPrint) {
        from = cached.from;
        fromId = cached.fromId;
        launch = cached.launch;
        senderAttribution = key !== undefined && cached.claim !== null
          ? attributeSenderClaim(cached.claim, { briefClaim: claim })
          : 'none';
      } else {
        try {
          const text = readFileSync(path, 'utf8');
          const record = signedRecordOf(parsedJson(text));
          let verifiedClaim: DropSenderClaim | null = null;
          if (record !== null) {
            // The record names its sender in the payload. The key that verified it is the message
            // key; when the folder is read with no key at all, the payload is still what is shown —
            // a record that fails the key it was checked with leaves the sender unknown.
            if (key === undefined || verifyRecord(record, key)) {
              const p = record.payload;
              from = ownedDropText(p.from);
              fromId = p.from_id === null ? null : ownedDropText(p.from_id);
              verifiedClaim = {
                from,
                rule: ownedDropText(p.rule),
                id: ownedDropText(p.id),
                ...(p.incarnation === undefined ? {} : { incarnation: ownedDropText(p.incarnation) }),
                ...(p.brief_sha256 === undefined ? {} : { brief_sha256: ownedDropText(p.brief_sha256) }),
              };
              // Only a record this key verified can be attributed, and only the seat's current
              // general seat brief rests on more than the shared key. A read with no key can show
              // the payload but cannot attribute it.
              senderAttribution = key === undefined
                ? 'none'
                : attributeSenderClaim(verifiedClaim, { briefClaim: claim });
              if (p.from === GENERAL_BRIEF_FROM && p.rule === GENERAL_BRIEF_RULE) {
                launch = {
                  sha256: verifiedClaim.brief_sha256,
                  incarnation: verifiedClaim.incarnation,
                };
              }
            }
          } else {
            const rawFrom = senderOf(text.split('\n', 1)[0] ?? '');
            from = rawFrom === null ? null : ownedDropText(rawFrom);
          }
          if (stamp !== null && keyPrint !== '') {
            const prev = dropInspectCache.get(path);
            if (prev !== undefined) {
              dropInspectCacheBytes -= prev.bytes;
              dropInspectCache.delete(path);
            }
            const bytes = estimateDropInspectBytes(path, stamp, keyPrint, from, fromId, launch, verifiedClaim);
            if (bytes <= DROP_INSPECT_CACHE_BYTES) {
              while (
                dropInspectCache.size >= DROP_INSPECT_CACHE_LIMIT
                || dropInspectCacheBytes + bytes > DROP_INSPECT_CACHE_BYTES
              ) {
                const oldest = dropInspectCache.keys().next().value;
                if (oldest === undefined) break;
                dropInspectCacheBytes -= dropInspectCache.get(oldest)?.bytes ?? 0;
                dropInspectCache.delete(oldest);
              }
              dropInspectCache.set(path, { stamp, keyPrint, from, fromId, launch, claim: verifiedClaim, bytes });
              dropInspectCacheBytes += bytes;
            }
          }
        } catch {
          // The file is still a drop; its sender is unknown.
        }
      }
      // A launch record the current claim does not name cannot be served: it is an earlier
      // delivery, or an old build's record carrying none of the fields a claim binds.
      if (key !== undefined && context !== undefined && launch !== null
        && (claim === null || launch.sha256 !== claim.sha256 || launch.incarnation !== claim.incarnation)) {
        continue;
      }
      rows.push({ id: name, from, from_id: fromId, sender_attribution: senderAttribution, received: stat.mtime.toISOString(), path });
    }
  }
  return {
    kind: 'ok',
    rows: rows.sort((a, b) => a.received.localeCompare(b.received) || a.id.localeCompare(b.id)),
  };
}

/** The row's sender as the project's `sender_name` asks for. A record's `from` is the seat, and
 *  its registry id lets the name resolve; a raw drop's first line is already a headline. A
 *  shared-key record reads as an unverified claim; a name no key vouches for is unattributed. */
function readableFrom(row: DropRow, naming: SenderNaming): string | null {
  if (row.from === null) return null;
  const name = senderDisplayName({ seat: row.from, id: row.from_id }, naming);
  return `${name} ${senderReading(row.sender_attribution)}`;
}

/** `from <sender> — <path>`, the one line `--follow` prints per new drop. */
function followLine(row: DropRow, naming: SenderNaming): string {
  return `from ${readableFrom(row, naming) ?? 'unknown'} — ${row.path}\n`;
}

/** The folder was read: the listing printed, or the turn's records were handed over. One exit,
 *  `drops.ok`, whether the caller was a placed seat or the launch's own read. */
function readOk(): number {
  // exit: drops.ok
  return 0;
}

/** Who may read a seat's drops with `--read`: the seat itself, on the pane the state records for
 *  it — the turn-start hook runs a shell inside the seat's own pane process tree, so the pids
 *  place it as that seat — the owner, or a lead (the orchestrator or the operator) on its own
 *  recorded pane. The name alone proves nothing: every seat answer is judged against the state's
 *  recorded pane, exactly as the listing's is. Only the seat itself is served as a read that
 *  receipts; the owner and a lead peek, and nothing is written. */
function readVerdict(
  caller: Caller,
  team: Pick<TeamFile, 'orchestrator' | 'operator'>,
  dir: string,
  session: string,
  seat: string,
): CallerVerdict {
  if (caller.kind === 'owner') return { kind: 'ok' };
  if (caller.kind !== 'seat') return { kind: 'refused' };
  const at = standingOf(dir, session, caller);
  return caller.name === seat ? callerVerdict(caller, seat, at) : mayChangeTeamVerdict(caller, team, at);
}

/** The refusal every caller that is not a placed seat of this team gets, and a read that served
 *  nothing: one line per message it names, so several uncertain records each keep their own. */
function refuse(io: Io, json: boolean, ...messages: string[]): number {
  if (json) writeJsonError(io, 'drops.refused', messages.join('\n'), null);
  else for (const message of messages) io.stderr(`team drops: ${message}\n`);
  // exit: drops.refused
  return 1;
}

/** Receipts already in this folder, newest first. A name with a dot is a sidecar, not a message. */
function settledFacts(dropDir: string, context: StatusContext, home: string): { id: string; at: string; readBy: string | undefined }[] {
  const key = messageKeyState(home);
  if (key.kind !== 'key') return [];
  let names: string[];
  try {
    names = readdirSync(dropDir);
  } catch {
    return [];
  }
  const facts: { id: string; at: string; readBy: string | undefined }[] = [];
  // E7b revision 3: the seat's stamped folder is read with it (src/queue/mail-tree.ts).
  const stamped = stampedListing(dropDir);
  if (stamped === 'unreadable') return [];
  const seatFolders = [{ folder: dropDir, names: names }, ...(stamped === null ? [] : [stamped])];
  for (const { folder: dropDir, names: names } of seatFolders) {
    for (const name of names) {
      if (name.includes('.') || !recordNameOk(name)) continue;
      const settled = settledReadOf(dropDir, name, context, key.key);
      if (settled === null) continue;
      facts.push({ id: name, at: settled.at, readBy: settled.readBy });
    }
  }
  return facts.sort((a, b) => (Date.parse(b.at) - Date.parse(a.at)) || a.id.localeCompare(b.id));
}

/**
 * Reads the caller's own drop folder: the caller must be a seat of this team on the pane the
 * state records for it, and the folder is the one its messages land in. `--json` prints the
 * listing as one document; `--follow` prints each file that appears while it runs, and never
 * the ones already there, so a Monitor starts quiet.
 */
async function runArchive(
  args: { error?: string; rest: readonly string[]; flags: ReadonlySet<string>; values: { seat?: string; session?: string; epoch?: string; id?: string } },
  io: Io,
  sources: DropsSources,
  json: boolean,
): Promise<number> {
  const listing = args.flags.has('unread');
  const extra = args.rest.length > 1
    || args.flags.has('follow')
    || args.flags.has('read')
    || (listing && args.flags.has('dry-run'))
    || (!listing && args.values.seat !== undefined)
    || args.values.session !== undefined
    || args.values.epoch !== undefined
    || args.values.id !== undefined;
  if (args.error || extra) {
    const problem = args.error ?? (args.rest.length > 1 ? `unexpected "${args.rest[1] ?? ''}"` : 'archive takes no other options');
    if (json) writeJsonError(io, 'drops.invocation', problem, null);
    else io.stderr(`team drops: ${problem}\n${USAGE}`);
    // exit: drops.archive.invocation
    return 2;
  }
  const loaded = readTeamConfigForMail(io.cwd, { home: sources.home });
  if (!loaded.ok) {
    const message = loaded.errors[0]?.message ?? "the team file can't be read";
    if (message.startsWith(NOT_A_REPO)) {
      const shown = withoutFileOffer(message);
      if (json) writeJsonError(io, 'drops.not-a-repo', shown, null);
      else io.stderr(`team drops: ${shown}\n`);
      // exit: drops.archive.not-a-repo
      return 2;
    }
    if (json) writeJsonError(io, 'drops.file', message, null);
    else io.stderr(`team drops: ${message}\n`);
    // exit: drops.archive.file
    return 1;
  }
  const dir = dirname(loaded.path);
  const session = loaded.team.session;
  const { caller, shown } = judgeCallerOf(io, session);
  const names = loaded.team.seats.map((seat) => seat.name);
  const standing = standingOf(dir, session, caller);
  const liteArchive = isLite({ home: sources.home, root: loaded.root, env: io.env, team: loaded.team });
  if (liteArchive) noteLiteOnce({ home: sources.home, root: loaded.root, env: io.env, team: loaded.team }, io);
  const lead = caller.kind === 'owner' || liteArchive || (caller.kind === 'seat' && mayChangeTeamVerdict(caller, loaded.team, standing).kind === 'ok');
  const own = caller.kind === 'seat' && names.includes(caller.name) && callerVerdict(caller, caller.name, standing).kind === 'ok';
  if (!lead && !own) {
    refuse(io, json, `archive is the owner, a lead, or the seat itself; this call is ${describeCaller(shown)}`);
    // exit: drops.archive.refused
    return 1;
  }
  const seats = lead ? names : [caller.kind === 'seat' ? caller.name : ''];
  if (listing) return listUnreadArchive(io, json, loaded.root, session, lead ? null : seats[0] ?? '', args.values.seat);
  const key = messageKeyState(sources.home);
  if (key.kind !== 'key') {
    const why = key.kind === 'unreadable' ? key.why : 'no message key; nothing was archived';
    refuse(io, json, why);
    // exit: drops.archive.key
    return 1;
  }
  const dryRun = args.flags.has('dry-run');
  const now = new Date();
  const report = runInboxRetention(loaded.root, { now, home: sources.home, dryRun, seats, session: loaded.team.session });
  if (report.refused !== null) {
    if (!json) {
      const verbWord = dryRun ? 'would move' : 'moved';
      const markWord = dryRun ? 'would mark read' : 'marked read';
      for (const id of report.move) io.stdout(`${verbWord} ${id}\n`);
      for (const id of report.markRead) io.stdout(`${markWord} ${id}\n`);
      for (const id of report.partial) io.stdout(`partial ${id}\n`);
    }
    const why = report.partial.length === 0 ? report.refused : `${report.refused}; partial ${report.partial.join(' ')}`;
    refuse(io, json, why);
    // exit: drops.archive.migration
    return 1;
  }
  if (json) {
    writeJson(io, 'team.drops.archive', {
      format: 1 as const,
      dry_run: dryRun,
      move: report.move,
      mark_read: report.markRead,
      partial: report.partial,
      ...(report.busy === undefined ? {} : { busy: report.busy }),
      ...(report.daemon === undefined ? {} : { messages_store: { by: 'daemon', daemon_running: report.daemon.running, due: report.daemon.due, stay: report.daemon.stay } }),
    });
  } else {
    const verbWord = dryRun ? 'would move' : 'moved';
    const markWord = dryRun ? 'would mark read' : 'marked read';
    for (const id of report.move) io.stdout(`${verbWord} ${id}\n`);
    for (const id of report.markRead) io.stdout(`${markWord} ${id}\n`);
    for (const id of report.partial) io.stdout(`partial ${id}\n`);
    for (const seat of report.busy ?? []) io.stdout(`busy ${seat}: another archive is working this mailbox; run again later\n`);
    if (report.daemon !== undefined) {
      for (const id of report.daemon.due) io.stdout(`daemon will move ${id}\n`);
      io.stdout(
        `older messages store: ${String(report.daemon.due.length)} due, ${String(report.daemon.stay)} stay; the daemon's nightly pass (03:00-06:00) moves them${report.daemon.running ? '' : '; no daemon running: start it with team daemon start'}\n`,
      );
    }
  }
  // exit: drops.archive.ok
  return 0;
}

/** `team drops archive --unread`: the messages moved while unread, from the folder names alone.
 *  `own` is the one seat a seat caller may list; null lists every seat folder under the root. */
function listUnreadArchive(io: Io, json: boolean, root: string, session: string, own: string | null, wanted: string | undefined): number {
  if (own !== null && wanted !== undefined && wanted !== own) {
    refuse(io, json, `a seat lists only its own archive; ${wanted} is not this seat`);
    // exit: drops.archive.unread-refused
    return 1;
  }
  const rows: Array<{ store: typeof LEGACY_TREE | 'messages'; session: string; seat: string; month: string; id: string; path: string }> = [];
  for (const folder of seatDropFolders(root)) {
    if (own !== null && folder.seat !== own) continue;
    if (wanted !== undefined && folder.seat !== wanted) continue;
    for (const item of listArchivedUnread(folder.dropDir)) {
      rows.push({ store: LEGACY_TREE, session: folder.session, seat: folder.seat, month: item.month, id: item.id, path: item.path });
    }
  }
  // The older `.agents/messages/<seat>` store: its archive holds only this session's records.
  for (const folder of legacySeatFolders(root)) {
    if (own !== null && folder.seat !== own) continue;
    if (wanted !== undefined && folder.seat !== wanted) continue;
    for (const item of listLegacyArchivedUnread(root, folder.seat)) {
      rows.push({ store: 'messages', session, seat: folder.seat, month: item.month, id: item.id, path: item.path });
    }
  }
  if (json) {
    writeJson(io, 'team.drops.archive.unread', { format: 1 as const, unread: rows });
  } else if (rows.length === 0) {
    io.stdout('no messages were moved unread\n');
  } else {
    for (const row of rows) io.stdout(`${row.seat} ${row.month} ${row.id}\n`);
  }
  // exit: drops.archive.unread-ok
  return 0;
}

export async function runDrops(argv: string[], io: Io, sources: DropsSources = realSources): Promise<number> {
  const talkyResult = await maybeRouteDropsViaTalky(argv, io, sources.home);
  if (talkyResult !== null) return talkyResult;
  const args = readArgs(argv, ['seat', 'session', 'epoch', 'id'], ['follow', 'json', 'read', 'dry-run', 'unread', 'due']);
  // `--read` writes the read receipts beside the records: a seat its sandbox confines hands it to
  // its watch, which reads for it as that seat (rfc-event-comms E5, src/send/confined-outbox.ts).
  if (args.flags.has('read') && args.error === undefined) {
    const relayed = await relayIfConfined('drops', argv, io);
    if (relayed !== null) return relayed;
  }
  const verb = args.rest[0];
  if (verb === 'archive') return runArchive(args, io, sources, hasJsonFlag(argv) || args.flags.has('json'));
  // Raw argv, before the parser: `--nope --json` and `--json=1` must still answer with the
  // structured error document, and the parser errors before its flag set sees them.
  const json = hasJsonFlag(argv);
  const follow = args.flags.has('follow');
  const read = args.flags.has('read');
  const due = args.flags.has('due');
  // A launch option names a seat without the reading that serves one: no `--read` uses it, so it
  // is an invocation error rather than a silent no-op. Under lite, `--seat <name>` is also
  // admitted on the plain listing so a terminal can list its own `terminal` drop folder.
  const liteArgSeat = !read && args.values.seat !== undefined && isLite({ home: sources.home, root: io.cwd, env: io.env });
  const stray = !read && args.values.seat !== undefined && !liteArgSeat
    ? 'seat'
    : !read && args.values.session !== undefined
      ? 'session'
      : !read && args.values.epoch !== undefined
        ? 'epoch'
        : !read && args.values.id !== undefined ? 'id'
          : !read && due ? 'due' : null;
  const epoch = args.values.epoch;
  const badEpoch = read && epoch !== undefined && !isBriefEpoch(epoch);
  if (args.flags.has('dry-run') || args.flags.has('unread') || args.error || args.rest.length || (follow && json) || (read && (follow || json || args.values.seat === undefined)) || stray !== null || badEpoch) {
    const problem = args.error
      ?? (args.flags.has('dry-run') ? 'unknown option --dry-run'
        : args.flags.has('unread') ? 'unknown option --unread'
        : args.rest.length ? `unexpected "${args.rest[0] ?? ''}"`
        : stray !== null ? `unknown option --${stray}`
          : badEpoch ? `--epoch ${JSON.stringify(epoch)} is not a runtime epoch`
            : read
              ? (follow ? '--read and --follow cannot be used together'
                : json ? '--read and --json cannot be used together'
                  : '--read needs --seat <seat>')
              : "--follow and --json can't be used together");
    if (json) {
      writeJsonError(io, 'drops.invocation', problem, null);
    } else {
      io.stderr(`team drops: ${problem}\n${USAGE}`);
    }
    // exit: drops.invocation
    return 2;
  }
  // The folder is resolved the way every command resolves it: the checkout git names, or, in a
  // folder that is not a repository, the plain team root this folder holds (`.agents/team.yaml`
  // beside it). A folder that is neither is the no-repository refusal — `team drops` takes no
  // `--file`, so the shared sentence must not offer one — and any other unreadable file keeps its
  // own exit.
  const loaded = readTeamConfigForMail(io.cwd, { home: sources.home });
  if (!loaded.ok) {
    const message = loaded.errors[0]?.message ?? "the team file can't be read";
    if (message.startsWith(NOT_A_REPO)) {
      const shown = withoutFileOffer(message);
      if (json) {
        writeJsonError(io, 'drops.not-a-repo', shown, null);
      } else {
        io.stderr(`team drops: ${shown}\n`);
      }
      // exit: drops.not-a-repo
      return 2;
    }
    if (json) {
      writeJsonError(io, 'drops.file', message, null);
    } else {
      io.stderr(`team drops: ${message}\n`);
    }
    // exit: drops.file
    return 1;
  }
  const dir = dirname(loaded.path);
  const session = loaded.team.session;
  if (read) {
    // A launch's own invocation, as `team mcp serve` is: the seat and session are the launch
    // line's, never a tool argument's, and the read serves exactly one folder. The caller is
    // placed like the listing's: the turn-start hook runs inside the seat's own pane, so the
    // pids name that seat; the owner and a lead may peek at any seat's drops, writing nothing.
    // Every other caller is refused here, before a record is read, so nothing is receipted for
    // it — and the owner hears the refusal as the rule and the seat it concerned.
    const readSession = args.values.session ?? session;
    if (readSession !== session) {
      return refuse(io, json, `the team's session is ${JSON.stringify(session)}, not ${JSON.stringify(readSession)}`);
    }
    const seatName = args.values.seat as string;
    const seatNames = loaded.team.seats.map((one) => one.name);
    const liteRead = isLite({ home: sources.home, root: loaded.root, env: io.env, team: loaded.team });
    if (!seatNames.includes(seatName) && !(liteRead && seatName === 'terminal')) {
      return refuse(io, json, `the team file declares no seat ${JSON.stringify(seatName)}`);
    }
    const { caller, shown } = judgeCallerOf(io, readSession);
    // The seat itself is served as a read: its receipt is the proof the message reached it. The
    // owner and a lead are served as a peek: the body, no receipt, so a lead's look can never
    // hide mail from the seat that must answer it.
    const peek = !(caller.kind === 'seat' && caller.name === seatName);
    if (liteRead) noteLiteOnce({ home: sources.home, root: loaded.root, env: io.env, team: loaded.team }, io);
    const verdict = liteRead ? { kind: 'ok' as const } : readVerdict(caller, loaded.team, dir, readSession, seatName);
    if (verdict.kind !== 'ok') {
      raiseRefusalEvent({
        project: loaded.team.project,
        root: loaded.root,
        home: sources.home,
        session: readSession,
        kind: 'security.refused',
        rule: 'placement',
        object: { seat: seatName },
      });
      if (verdict.kind === 'no-pane') return refuse(io, json, noPaneRefusal(verdict.name));
      if (verdict.kind === 'another-pane') return refuse(io, json, anotherPaneRefusal(verdict.name, verdict.recordedPane));
      return refuse(io, json, `--read serves the seat itself, the owner, or a lead; this call is ${describeCaller(shown)}`);
    }
    if (!dropFolderReadable(dir, readSession, seatName)) {
      return refuse(io, json, 'the drop folder is not a real folder: a link or a file stands in its path');
    }
    const dropDir = seatMailDirIn(dir, readSession, seatName);
    const context: StatusContext = { to: seatName, root: loaded.root, session: readSession, lead: loaded.team.orchestrator };
    // The launch's own brief is served under the claim the seat's state holds now. A reader the
    // launch started under an epoch serves only a brief delivered under that same runtime; a
    // manual read has none and binds the claim it serves.
    const claimOf = () => {
      try {
        return currentBriefClaim(readState(dir).sessions[readSession]?.briefs?.[seatName]);
      } catch {
        return null;
      }
    };
    const brief: BriefRead = { claim: claimOf, ...(epoch === undefined ? {} : { epoch }) };
    // A short id, as the reader line and the event pointer print it, names the one record in this
    // seat's folders that starts with it; a record's sidecars (`<id>.wake-try`, …) are never one.
    const asked = args.values.id === undefined ? undefined : resolveDropId(dropDir, args.values.id);
    if (asked !== undefined) {
      // E7b revision 3 (carrier 4): an older requester's relayed read never carries a stamped body.
      if (io.legacyRelay === true && recordStampAt(dropDir, asked) !== false) {
        io.stdout(`${stampedLeftOut(1)}\n`);
        return readOk();
      }
      const target = { dropDir, root: loaded.root, seat: seatName, session: readSession, lead: loaded.team.orchestrator };
      const key = messageKeyState(sources.home);
      const settled = key.kind === 'key' ? settledReadOf(dropDir, asked, context, key.key) : null;
      if (peek && settled !== null) {
        io.stdout(`${alreadyReadSentence(asked, settled.at, settled.readBy, seatNames)}\n`);
        return readOk();
      }
      const got = peek
        ? peekMessage(target, asked, sources.home, seatNames, brief)
        // The receipt follows the hand-over, as the batch read's does: a stdout that throws (a
        // relayed read whose output could not be saved) leaves the message unread.
        : readMessage(target, asked, sources.home, brief, undefined, { receipt: 'after', ...(io.handoverOwner === undefined ? {} : { owner: io.handoverOwner }) });
      if (!got.ok && got.served === 'already-served') {
        io.stdout(`${settled === null ? got.reason : alreadyReadSentence(asked, settled.at, settled.readBy, seatNames)}\n`);
        return readOk();
      }
      if (got.ok) {
        try {
          if (!peek) io.handedIds?.([asked]);
          io.stdout(`${got.body}\n`);
          if (got.seal !== undefined && !got.seal()) {
            io.stderr(`team drops: ${asked}: the read receipt could not be written after the body was handed over\n`);
          }
        } finally {
          // A hand-over that throws leaves the message unread and its claim released.
          got.release?.();
        }
        if (peek) logLine(dir, 'peek', logTag(shown), `${seatName}: ${asked}`);
        return readOk();
      }
      if (got.refusal !== undefined) {
        raiseRefusalEvent({
          project: loaded.team.project,
          root: loaded.root,
          home: sources.home,
          session: readSession,
          kind: 'record.invalid',
          rule: got.refusal.rule,
          object: { id: got.refusal.id, seat: got.refusal.seat, path: got.refusal.path },
        });
      }
      return refuse(io, json, got.reason);
    }
    const settled = settledFacts(dropDir, context, sources.home);
    // Only a name the inbox lists is served. A file whose name is not a message id stays on the
    // folder listing and is not handed over here.
    const listed = listUnread(dropDir, context, sources.home, undefined, undefined, { legacy: 'include' });
    // E7b revision 3 (carrier 4): an older requester's relayed read leaves stamped mail out and
    // says, in one line with no body, how many it left.
    const waiting = io.legacyRelay === true ? withoutStamped(dropDir, listed) : listed;
    if (waiting.length < listed.length) io.stdout(`${stampedLeftOut(listed.length - waiting.length)}\n`);
    const bodies: string[] = [];
    const seals: Array<() => boolean> = [];
    // Each deferred read holds the id's exclusive claim until its seal, or until this run gives up.
    const releases: Array<() => void> = [];
    // The ids a peek showed: a peek writes no receipt, so the log line below is its only trace.
    const peeked: string[] = [];
    let superseded = 0;
    let legacy = 0;
    // A refused record: the owner hears its rule and object through the event below, and the turn
    // hears it only when nothing at all was served.
    let refusal: string | null = null;
    // A message whose record verified but whose receipt name is uncertain — an occupied read or
    // replied name, a receipt an earlier key signed. That raises no record event, so the turn is
    // told here, one entry per message: the inbox's own reason, which names the message, and never
    // its content, whether or not another body was served.
    const receiptRefusals: string[] = [];
    // Newest first: the turn reads what has just landed, and the tail of a backlog waits for the
    // next turn. A file that is not a signed record never uses one of the five: a plain-text drop
    // an earlier build wrote is counted and skipped, and the signed records around it are read.
    const newestFirst = [...waiting].reverse();
    // The messages this run never reached: the rest of the backlog, counted below.
    let reached = 0;
    // The ids whose bodies this run hands over, named to a relay before the one stdout write.
    const handedIds: string[] = [];
    for (const message of newestFirst) {
      if (bodies.length >= DROP_READ_BATCH) break;
      reached += 1;
      if (message.legacy === true) {
        // A drop an earlier build wrote, as the inbox classified it: never served, counted.
        legacy += 1;
        continue;
      }
      // The hook's read (`--due`): a stamped message already delivered waits for its ladder
      // step, so a run of prompts does not hand it over, and number a copy, at every prompt.
      if (due && !peek) {
        const folder = seatFolderOf(dropDir, message.id);
        if (recordStampAt(folder, message.id) === true && !rereadDue(folder, message.id, Date.now(), channelEmitted(folder, message.id))) {
          continue;
        }
      }
      const target = { dropDir, root: loaded.root, seat: seatName, session: readSession, lead: loaded.team.orchestrator };
      const got = peek
        ? peekMessage(target, message.id, sources.home, seatNames, brief)
        : readMessage(target, message.id, sources.home, brief, undefined, { receipt: 'after', ...(io.handoverOwner === undefined ? {} : { owner: io.handoverOwner }) });
      if (got.ok) {
        bodies.push(got.body);
        if (!peek) handedIds.push(message.id);
        if (got.seal !== undefined) seals.push(got.seal);
        if (got.release !== undefined) releases.push(got.release);
        if (peek) peeked.push(message.id);
      } else if (got.served !== undefined) {
        // Another reader won the receipt name and served this message: there is no body for this
        // run. It is not a refusal and does not use one of the ten; the message has left the
        // unread list.
      } else if (got.superseded === true) {
        // An earlier delivery of the general seat brief: not a body, not a refusal, and it does
        // not use one of the ten this run hands over.
        superseded += 1;
      } else if (got.refusal !== undefined && got.refusal.rule === 'shape' && legacyDropAt(got.refusal.path)) {
        // A drop an earlier build wrote is plain text no key can verify. Refusing the turn over
        // old mail would wedge the hook, and serving it would accept an unsigned body: it is
        // skipped, counted, and reported once below — never shown, never receipted.
        legacy += 1;
      } else {
        if (got.refusal !== undefined) {
          // The owner hears the rule and the object — the record's id, its seat and its path —
          // and never the record's content.
          raiseRefusalEvent({
            project: loaded.team.project,
            root: loaded.root,
            home: sources.home,
            session: readSession,
            kind: 'record.invalid',
            rule: got.refusal.rule,
            object: { id: got.refusal.id, seat: got.refusal.seat, path: got.refusal.path },
          });
          refusal ??= got.reason;
        } else {
          receiptRefusals.push(got.reason);
        }
      }
    }
    // The rest of a backlog is a count, never more bodies: the turn hears how many older messages
    // still wait and where they are listed, and reads them when it chooses.
    const older = newestFirst.slice(reached).filter((one) => one.legacy !== true).length;
    if (bodies.length > 0) {
      const tail = older > 0
        ? `\n\n${String(older)} older unread message(s) wait in this inbox; inbox_check or team drops --read lists them`
        : '';
      try {
        io.handedIds?.(handedIds);
        io.stdout(`${bodies.join('\n\n')}${tail}\n`);
      } catch (error) {
        for (const release of releases) release();
        throw error;
      }
    }
    // The receipt follows the hand-over. A stdout that throws never reaches here, so the message
    // stays unread. A seal that loses the name, or cannot be flushed, is said with the other
    // receipt refusals; the body was already handed over.
    for (const seal of seals) {
      if (!seal()) receiptRefusals.push('the read receipt could not be written after the body was handed over');
    }
    for (const release of releases) release();
    if (peeked.length > 0) {
      // The peek's one trace: who looked, whose mail, and the ids shown — names only, never a
      // body. A read needs none: its signed receipt is the record of what was served.
      logLine(dir, 'peek', logTag(shown), `${seatName}: ${peeked.join(' ')}`);
    }
    if (legacy > 0) {
      // Old drops are reported by count: a file no key can verify is never served, and its
      // content never reaches the turn.
      io.stderr(`team drops: ${String(legacy)} drop(s) are not signed records and are not served\n`);
    }
    // A run that served the turn still names every message it could not take, once each and in
    // the inbox's own words. A run that served nothing says them through the refusal exit below,
    // so a lone refusal keeps exactly the line the read always gave and none is said twice.
    if (bodies.length > 0) for (const reason of receiptRefusals) io.stderr(`team drops: ${reason}\n`);
    if (bodies.length === 0 && (receiptRefusals.length > 0 || refusal !== null)) {
      // Nothing was served: the folder's own refusal exit, with one line per message — every
      // receipt-name uncertainty, and a record refusal that is not one beside them.
      return refuse(io, json, ...receiptRefusals, ...(refusal === null ? [] : [refusal]));
    }
    if (bodies.length === 0 && superseded > 0) {
      // Nothing this run can serve: every waiting launch record is an earlier delivery. The read
      // is done with them, and a turn that ran the hook should not look like one with mail.
      io.stderr(`team drops: ${String(superseded)} drop(s) carry an earlier general seat brief and are not served\n`);
    }
    if (bodies.length === 0 && superseded === 0 && legacy === 0 && receiptRefusals.length === 0 && refusal === null) {
      // Nothing for this turn. The notice stays off stdout: the turn-start hook forwards stdout
      // into the turn, and an empty folder must not become chatter there. One newest settled
      // read is named, never every settled id, and never a body.
      const lines = ['no unread drops'];
      const newest = settled[0];
      if (newest !== undefined) lines.push(alreadyReadSentence(newest.id, newest.at, newest.readBy, seatNames));
      io.stderr(`${lines.join('\n')}\n`);
    }
    return readOk();
  }
  const { caller, shown } = judgeCallerOf(io, session);
  const liteList = isLite({ home: sources.home, root: loaded.root, env: io.env, team: loaded.team });
  let seat: string;
  if (liteList && args.values.seat !== undefined) {
    noteLiteOnce({ home: sources.home, root: loaded.root, env: io.env, team: loaded.team }, io);
    const requested = args.values.seat;
    if (!loaded.team.seats.some((s) => s.name === requested) && requested !== 'terminal') {
      return refuse(io, json, `the team file declares no seat ${JSON.stringify(requested)}`);
    }
    seat = requested;
  } else {
    const named = caller.kind === 'seat' && loaded.team.seats.some((seat) => seat.name === caller.name) ? caller : null;
    if (named === null) {
      return refuse(io, json, `only a seat of this team reads its own drops; this call is ${describeCaller(shown)}`);
    }
    const verdict = callerVerdict(named, named.name, standingOf(dir, session, named));
    if (verdict.kind === 'no-pane') return refuse(io, json, noPaneRefusal(verdict.name));
    if (verdict.kind === 'another-pane') return refuse(io, json, anotherPaneRefusal(verdict.name, verdict.recordedPane));
    if (verdict.kind !== 'ok') {
      return refuse(io, json, `only a seat of this team reads its own drops; this call is ${describeCaller(shown)}`);
    }
    seat = named.name;
  }
  const dropDir = seatMailDirIn(dir, session, seat);
  const keyState = messageKeyState(sources.home);
  const key = keyState.kind === 'key' ? keyState.key : undefined;
  const context: StatusContext = { to: seat, root: loaded.root, session, lead: loaded.team.orchestrator };
  // The FROM column and `--follow`'s line carry the project's readable sender name; `--json`
  // keeps each row's own `from`.
  const naming = namingFor({ home: sources.home, root: loaded.root, viewerTeam: teamIdOf(loaded.root), seat, file: loaded.team });
  const first = listDrops(dropDir, key, context);
  let unreadable: string | null = first.kind === 'unreadable' ? first.reason : null;
  const rows = first.kind === 'ok' ? first.rows : [];
  if (follow) {
    const poll = sources.poll ?? (() => defaultPoll(dropDir));
    // The drops already there are waiting, not new: a Monitor starts quiet and prints only what
    // lands while it runs.
    const seen = new Set(rows.map((row) => row.id));
    let tick = 0;
    while (await poll(tick++)) {
      const next = listDrops(dropDir, key, context);
      if (next.kind === 'unreadable') {
        unreadable = next.reason;
        break;
      }
      for (const row of next.rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        io.stdout(followLine(row, naming));
      }
    }
  }
  if (unreadable !== null) {
    const message = `the drop folder can't be read: ${unreadable}`;
    if (json) {
      writeJsonError(io, 'drops.unreadable', message, null);
    } else {
      io.stderr(`team drops: ${message}\n`);
    }
    // exit: drops.unreadable
    return 1;
  }
  if (!follow) {
    if (json) {
      writeJson(io, 'team.drops', {
        format: 1 as const,
        project: loaded.team.project,
        session,
        seat,
        drops: rows.map((row) => ({
          from: row.from,
          sender_attribution: row.sender_attribution,
          received: row.received,
          path: row.path,
        })),
        counts: { drops: rows.length },
      });
    } else {
      const lines = [
        contextLine(loaded.team.project, session),
        ...renderTable({
          headers: ['FROM', 'PATH'],
          rows: rows.map((row) => [readableFrom(row, naming) ?? 'unknown', row.path]),
          indent: '  ',
          style: ttyStyle(io),
        }),
        '',
        pluralCount(rows.length, 'drop'),
      ];
      io.stdout(`${lines.join('\n')}\n`);
    }
  }
  return readOk();
}
