import { takeCopyNumber, wrapCopy } from '../queue/handover.ts';
import { SOCKET_OFF_ON_ACTIVE, socketSuppressed } from '../queue/floor.ts';
import { recordStampAt } from './record.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { exposeBody, exposurePointer } from '../queue/exposure.ts';
import { recordDeliveredBody, RUNTIME_WAKE_MAX } from './readable-wake.ts';
import { skipsAllTypedWakes } from './idle-by-design.ts';
import { typedWakeMaxFor } from './readable-wake.ts';
import { refuseTyping } from './no-pane-messaging.ts';
// The `team send` delivery daemon (`<storeDir>/send/daemon.sock` and `daemon.lock`).
//
// Owns the per-seat FIFO queue (`MAX_QUEUE_DEPTH = 32`), retries when a seat is mid-turn
// (`working`) or its per-seat lock (`seat-locks/<session>/<seat>`) is held by `up` or
// `answer`, checks process identity (`paneHoldsShell` and `seatProcessVerdict`) so a trigger
// is never typed into a bare shell, checks composer state (`readScreen`) so a trigger is never
// typed over a dialog screen and unsent text is copied and put back by the delivery, writes the
// durable copy through the relay package under `<storeDir>/drops/<session>/<seat>/<id>`, and
// appends `0600` JSONL records to `<storeDir>/messages.jsonl`.
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { chmodSync, fchmodSync, linkSync, mkdirSync, openSync, unlinkSync, writeFileSync, writeSync } from '../host/guarded-fs.ts';
import { dialing, socketRuntime } from '../runtime/bun-socket.ts';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { seatSocketDirs, socketOfProcesses } from './address.ts';
import { relayStage } from './relay-stage.ts';
import { createHostServer } from '../../packages/relay/host/server.js';
import { seatNickname } from '../file/sections/seats.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import {
  agentListAsync, agentStatus, agentStatusAsync, paneProcessesAsync, paneRead, paneReadAsync,
  type PaneProcesses,
} from '../herdr.ts';
import { findSeatAgent as findSeatAgentOf, isBareShellPane } from '../daemon/seat-live.ts';
import { acquireSeatLock, holderText } from '../launch/seat-lock.ts';
import { logLine } from '../log.ts';
import { claimBindingIn, receiptHeld } from '../mcp/inbox.ts';
import { profileFor } from '../profiles/index.ts';
import { teamIdOf } from '../registry/teams.ts';
import { messageSummaryOf, renderMessageDisplay } from '../settings/message-display.ts';
import { messageDisplayInForce } from '../settings/message-display-policy.ts';
import { readState, temporarySeatLike, type SessionState } from '../state.ts';

function temporarySeatOf(dir: string, team: TeamFile, seatName: string): Seat | undefined {
  const like = temporarySeatLike(dir, team.session, seatName);
  if (like === null) return undefined;
  const template = team.seats.find((one) => one.name === like);
  if (template === undefined) return undefined;
  return { ...template, name: seatName, stopped: false };
}
import { storePath } from '../store/store.ts';
import { classify, readScreen } from '../watch/screen.ts';
import { formatSeatBlocked, readSeatBlock } from '../watch/seat-block.ts';
import { nativeAllowsTyping, prefetchPresence, presenceSeatOf, presenceVerdict } from '../watch/presence.ts';
import { appendHistory, type HistoryEntry } from './history.ts';
import { bindPane, deliverTrigger, draftNote, TRIGGER_TAKEN_NOTE } from './deliver.ts';
import { heldWakeRefusal, limitContextOf, pastLimitOf } from '../quota/limit-reset.ts';
import { quotaSeat, accountQuotaHold, accountQuotaWords, quotaRefusalOf } from '../quota/account-hold.ts';
import { wakeRefusalOf, wakeRefusalText } from '../quota/wake-refusal.ts';
import { tokenUnavailable } from '../quota/token-fallback.ts';
import { quotaOutDetail, quotaOutOf } from './quota-out.ts';
import { dropMessage, TRIGGER_MAX, triggerLine, type NativePane } from './native.ts';
import { openReplyListener, readReply } from './reply.ts';
import { attributedBody, copySender, renderedIdentity } from './sender-claim.ts';
import { FRAME_LIMIT, SOCKET_SEND, sendFrame, type SendOutcome } from './uds.ts';
import { compactReaderLine, existingRecordIdsIn, frameFor, readerLine } from './frame.ts';
import { releaseWake, reserveWake, wakePath } from './wake-marker.ts';
import {
  declaredInboundOf, heldSocketPath, inboundStaleReason, readHeldSocket, socketEligible, socketHeldReason,
  socketSkipReason,
} from './inbound.ts';
import { seatMailDirIn } from '../queue/mail-tree.ts';

/** Maximum queued sends waiting per seat before new sends report queue full (`held`). */
export const MAX_QUEUE_DEPTH = 32;

/** Default bounded wait window (ms) when a seat is `working` or its `seat-lock` is held. */
export const DELIVER_WAIT_MS = 15_000;

/** Default poll cadence (ms) while waiting for a seat or its `seat-lock` to become free. */
export const POLL_READY_MS = 250;

const NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
/** The screen kinds a send never types into: the box is the dialog's, and a message waits. */
const DIALOG = new Set(['question', 'plan approval', 'confirmation', 'permission', 'trust', 'login', 'vendor notice', 'provider error', 'rate limit']);

/** A host read: awaited when the host returns a promise, read in place when it returns a value.
 *  The endpoint awaits every read, so a host whose reader answers off the loop never holds it. */
type Maybe<T> = T | Promise<T>;

export type DaemonHost = {
  agents(session: string): Maybe<{ name: string; pane: string }[] | null>;
  processInfo(session: string, pane: string): Maybe<PaneProcesses | null>;
  socketsDir: string;
  deliver(socketPath: string, frame: string): Promise<SendOutcome>;
  native: NativePane;
  /** The pane reads awaited, when the host has them: the endpoint prefers these, so a host whose
   *  reader is asynchronous (the real one) never blocks the loop while the terminal host answers.
   *  Absent, the synchronous `native` members are read where the endpoint reads them today. */
  nativeAsync?: {
    status(session: string, pane: string): Promise<string | null>;
    paneText?(session: string, pane: string): Promise<string | null>;
  };
  now(): Date;
  home: string;
  /** Optional override for the bounded wait window when a seat is `working` or locked. */
  deliverWaitMs?: number;
  /** Optional override for the readiness poll cadence. */
  pollReadyMs?: number;
};

/** The bound on one awaited host read: the same ten seconds the synchronous runner gives its
 *  child, enforced by the child's own kill instead of by holding the loop for the answer. */
const HOST_READ_TIMEOUT_MS = 10_000;
const HOST_READ = { timeoutMs: HOST_READ_TIMEOUT_MS };

export const realDaemonHost: DaemonHost = {
  agents: async (session) =>
    (await agentListAsync(session, HOST_READ))?.map((agent) => ({ name: agent.name ?? '', pane: agent.pane })) ?? null,
  processInfo: (session, pane) => paneProcessesAsync(pane, session, HOST_READ),
  // Read when a send looks, not at module load (the send host's per-request temp folder).
  get socketsDir() { return join(tmpdir(), 'cc-socks'); },
  // A fixture that assigns a folder replaces the reading with that plain value.
  set socketsDir(value: string) { Object.defineProperty(this, 'socketsDir', { value, writable: true, enumerable: true, configurable: true }); },
  deliver: (socketPath, frame) => sendFrame(socketPath, frame),
  native: {
    // No pane messaging: the send endpoint never types (src/send/no-pane-messaging.ts).
    typeText: refuseTyping,
    pressEnter: refuseTyping,
    status: (session, pane) => agentStatus(pane, session),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    paneText: (session, pane) => paneRead(pane, 40, session),
    // The queue's typed leg is the same delivery `team send` makes: a box holding its owner's
    // unsent text is cleared with the profile's measured keys and the text pasted back.
    sendKey: refuseTyping,
  },
  nativeAsync: {
    status: (session, pane) => agentStatusAsync(pane, session, HOST_READ),
    paneText: (session, pane) => paneReadAsync(pane, 40, session, HOST_READ),
  },
  now: () => new Date(),
  home: homedir(),
};

export type DaemonSendRequest = {
  v: 1;
  op: 'send';
  id?: string;
  session?: string;
  from: string;
  to: string;
  body: string;
  wait?: boolean;
  timeout_s?: number;
  /** The legs the caller's walk already tried and could not take the send, each `<leg>:
   *  <reason>`: the daemon writes the history line this send ends in, and the failures travel
   *  with it. Absent when the walk had none. */
  failed?: string[];
  /** The caller's walk holds a leg after the typed leg. A typed leg that finds no live agent
   *  typed nothing, so the daemon writes no history line for that ending and answers
   *  `fall_through`: the caller records the reason and carries the send to that leg. */
  fallthrough?: true;
  /** The address the caller wrote, when it was not the resolved seat's own name — a `@<nickname>`,
   *  a `<seat|nickname>@<team>`, `lead@<team>`, or an agent id — and the registry id it resolved
   *  to. The history line keeps both beside `to`, the seat. */
  spec?: string;
  resolved?: string;
  /** The sender's registry id, when the caller's record carries one: the wake's readable name is
   *  resolved from it, the same way a record read from disk is. */
  from_id?: string | null;
  /** The sender's one-line subject (`--subject`): a display field, never the summary. */
  subject?: string;
  /** The verified admission rule. The daemon does not read one out of the body. */
  rule?: string;
  /** The receiving team's `message-display` template as the caller read it; absent, the daemon
   *  resolves it from the chain, and a chain that cannot be read leaves the shipped template. */
  template?: string;
  /** The caller's typed-wake handoff: the one trigger line the caller would have typed into the
   *  receiving seat's composer. The daemon validates it against the receiving profile and the
   *  measured bound, stages its own durable copy, and hands the walk to its wake child. A daemon
   *  that runs no wake child refuses before staging anything and says `direct: true`: the caller
   *  then runs the typed walk in its own process. */
  typedWake?: { trigger: string };
};

export type DaemonRequest =
  | { v: 1; op: 'ping' }
  | { v: 1; op: 'shutdown' }
  | DaemonSendRequest;

export type DaemonSendResponse =
  | {
      v: 1;
      ok: true;
      id: string;
      seat: string;
      /** The daemon's word for a trigger the seat took; the CLI reports it to the sender as
       *  `sent (unconfirmed)`, because no signed read receipt has come back. */
      outcome: 'delivered';
      status: string;
      /** `taken` when the box cleared with no status or transcript evidence inside the window:
       *  the line left the composer, no receipt followed, and it is never typed again. */
      evidence?: 'taken';
      /** What became of unsent text the delivery moved out of the box, when it moved any. */
      draft?: string;
      drop_path: string;
    }
  | { v: 1; ok: true; id: string; seat: string; outcome: 'answered'; reply: string; reply_id: string | null }
  | {
      v: 1;
      ok: true;
      id: string;
      seat: string;
      /** The typed wake was handed to this daemon's wake child. The message body is staged in
       *  the daemon's store (`drop_path`), the child owns the screen walk and the seat lock, and
       *  this answer is an acceptance: the walk's own history line is the child's. */
      outcome: 'handed';
      status: 'typed wake';
      drop_path: string;
    }
  | {
      v: 1;
      ok: true;
      id: string;
      seat: string;
      /** The receiver was busy when the send reached the daemon: the signed copy is stored, the
       *  message holds one place in the seat's FIFO queue, and the daemon delivers it once the
       *  seat's lock clears. The sender is answered at once and does not wait for the turn. */
      outcome: 'queued';
      status: 'receiver busy';
      detail: string;
    }
  | {
      v: 1;
      ok: false;
      id: string | null;
      seat: string;
      outcome: 'held' | 'unreachable' | 'timeout' | 'refused';
      detail: string;
      drop_path?: string;
      /** The typed leg found no live agent and typed nothing; the caller's walk holds a leg
       *  behind it, which carries the send. No history line was written here: the leg that
       *  takes the send writes the one line. */
      fall_through?: true;
      /** This daemon runs no typed wake child, so a typed request was refused before anything
       *  was staged or typed. The caller keeps the walk in its own process. Present only on a
       *  refusal to a request that carried `typedWake`. */
      direct?: true;
    }
  | {
      v: 1;
      ok: false;
      id: string;
      seat: string;
      /** The trigger was typed and the seat never took it. `box` is what the input box held, not
       *  counting faint text, or null when it could not be read. */
      outcome: 'not-submitted';
      detail: string;
      box: string | null;
      tries: number;
      /** What became of unsent text the delivery moved out of the box, when it moved any. */
      draft?: string;
      drop_path: string;
    };

export type DaemonResponse =
  | { v: 1; ok: true; pong: true; pid: number }
  | { v: 1; ok: true; shutdown: true }
  | DaemonSendResponse;

/** `<storeDir>/send` directory path. */
export function daemonDir(project: string, root: string, home = homedir()): string {
  return join(storePath(project, root, home), 'send');
}

/** `<storeDir>/send/daemon.sock` Unix domain socket path. */
export function daemonSocketPath(project: string, root: string, home = homedir()): string {
  return join(daemonDir(project, root, home), 'daemon.sock');
}

/** `<storeDir>/send/daemon.lock` single-instance lock path. */
export function daemonLockPath(project: string, root: string, home = homedir()): string {
  return join(daemonDir(project, root, home), 'daemon.lock');
}

/** `<storeDir>/drops/<session>/<seat>` directory for `0600` drop files under the state folder. */
export function daemonDropDir(project: string, root: string, home: string, session: string, seat: string): string {
  return join(storePath(project, root, home), 'drops', session, seat);
}

function heldAt(path: string): 'missing' | 'directory' | 'file' | 'socket' | 'symlink' | 'other' {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return 'file';
    if (stat.isSocket()) return 'socket';
    return 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return 'other';
  }
}

function ensureLadder(home: string, store: string, subdirs: string[]): { ok: true; leaf: string } | { ok: false; reason: string } {
  const configDir = join(home, '.config');
  const teamDir = join(configDir, 'team');
  const ladder = [configDir, teamDir, store];
  let current = store;
  for (const part of subdirs) {
    current = join(current, part);
    ladder.push(current);
  }
  for (const folder of ladder) {
    const seen = heldAt(folder);
    if (seen !== 'missing' && seen !== 'directory') {
      return { ok: false, reason: `the state folder ladder contains a non-directory (${seen})` };
    }
  }
  try {
    mkdirSync(current, { recursive: true, mode: 0o700 });
    chmodSync(store, 0o700);
    let step = store;
    for (const part of subdirs) {
      step = join(step, part);
      chmodSync(step, 0o700);
    }
  } catch {
    return { ok: false, reason: 'the state folder could not be created' };
  }
  for (const folder of ladder) {
    if (heldAt(folder) !== 'directory') {
      return { ok: false, reason: 'the state folder ladder changed while opening' };
    }
  }
  return { ok: true, leaf: current };
}

export function isAlivePid(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readLockPid(lockPath: string): number {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) return parsed.pid;
    }
    const num = Number(raw.split(/\s+/)[0]);
    return Number.isInteger(num) && num > 0 ? num : NaN;
  } catch {
    return NaN;
  }
}

function writeLockFile(lockPath: string, pid: number): boolean {
  const seen = heldAt(lockPath);
  if (seen === 'symlink' || seen === 'directory' || seen === 'other') return false;
  const tmp = `${lockPath}.${pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, `${JSON.stringify({ pid })}\n`, undefined, 'utf8');
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, lockPath);
    return true;
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

function acquireDaemonLock(
  lockPath: string,
  pid: number,
  alive: (pid: number) => boolean,
): { ok: true; release(): void } | { ok: false; holderPid: number | null; reason?: string } {
  const seen = heldAt(lockPath);
  if (seen === 'symlink' || seen === 'directory' || seen === 'other') {
    return { ok: false, holderPid: null, reason: `daemon lock path is a ${seen}` };
  }
  if (writeLockFile(lockPath, pid)) {
    return {
      ok: true,
      release: () => {
        if (readLockPid(lockPath) === pid) {
          try {
            unlinkSync(lockPath);
          } catch {}
        }
      },
    };
  }
  const holder = readLockPid(lockPath);
  if (!Number.isNaN(holder) && !alive(holder)) {
    // Stale lock left by a dead process (ESRCH): remove and reclaim.
    try {
      if (readLockPid(lockPath) === holder) unlinkSync(lockPath);
    } catch {}
    if (writeLockFile(lockPath, pid)) {
      return {
        ok: true,
        release: () => {
          if (readLockPid(lockPath) === pid) {
            try {
              unlinkSync(lockPath);
            } catch {}
          }
        },
      };
    }
  }
  const currentHolder = readLockPid(lockPath);
  return { ok: false, holderPid: Number.isNaN(currentHolder) ? null : currentHolder };
}

/** Probes `<socketPath>` with `{ v: 1, op: 'ping' }`. Resolves `true` when a live daemon answers `pong`. */
export async function probeDaemonSocket(socketPath: string, timeoutMs = 400): Promise<boolean> {
  return (await probeDaemonSocketReading(socketPath, timeoutMs)) === 'answered';
}

/** The same probe, saying how it ended: answered; refused (no socket, a connection error, a
 *  close or a reply that is no pong: the endpoint said no); or timed out (no word at all within
 *  the bound, which an endpoint sharing a busy event loop cannot be blamed for on its own). */
export function probeDaemonSocketReading(socketPath: string, timeoutMs = 400): Promise<'answered' | 'refused' | 'timeout'> {
  return new Promise((resolve) => {
    if (heldAt(socketPath) !== 'socket') {
      resolve('refused');
      return;
    }
    let buffer = '';
    let settled = false;
    const finish = (how: 'answered' | 'refused' | 'timeout'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(how);
    };
    const Bun = socketRuntime();
    const { conn: socket, options, refused } = dialing(socketPath, {
      open: (conn) => conn.write(`${JSON.stringify({ v: 1, op: 'ping' })}\n`),
      text: (chunk) => {
        buffer += chunk;
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        try {
          const parsed = JSON.parse(buffer.slice(0, nl)) as { ok?: unknown; pong?: unknown };
          finish(parsed.ok === true && parsed.pong === true ? 'answered' : 'refused');
        } catch {
          finish('refused');
        }
      },
      close: () => finish('refused'),
    });
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    Bun.connect(options).catch(refused);
  });
}

/** Sends one `DaemonRequest` over `<socketPath>` and waits for the `DaemonResponse` line. */
export function requestDaemon(
  socketPath: string,
  request: DaemonRequest,
  timeoutMs = 30_000,
): Promise<DaemonResponse | null> {
  return new Promise((resolve) => {
    if (heldAt(socketPath) !== 'socket') {
      resolve(null);
      return;
    }
    hostedCommit('Bun.connect');
    let buffer = '';
    let settled = false;
    const finish = (response: DaemonResponse | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(response);
    };
    const Bun = socketRuntime();
    const { conn: socket, options, refused } = dialing(socketPath, {
      open: (conn) => conn.write(`${JSON.stringify(request)}\n`),
      text: (chunk) => {
        buffer += chunk;
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        try {
          const parsed = JSON.parse(buffer.slice(0, nl)) as DaemonResponse;
          finish(parsed);
        } catch {
          finish(null);
        }
      },
      close: () => finish(null),
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    Bun.connect(options).catch(refused);
  });
}

export type StartSendDaemonInput = {
  root: string;
  dir: string;
  team: TeamFile;
  host?: DaemonHost;
  socketPath?: string;
  lockPath?: string;
  pid?: number;
  alive?: (pid: number) => boolean;
  /** The actual folder holding the team file (today `.agents`), where the presence store lives.
   *  When unset the daemon resolves it from the loaded team path, so a custom layout is read as
   *  it is; a folder that cannot be resolved is held, never taken for an absent projection. */
  presenceStateDir?: string;
  /** The host's fresh per-seat native channel health. Unset leaves every native projection
   *  unproven, so this build never believes the store's last word on its own. */
  presenceChannelHealthy?: (seat: string) => boolean;
  /** This daemon's typed-wake child. Given one handoff, the child owns the screen walk and its
   *  outcome (its own history line and trace); the daemon answers `handed` at acceptance and
   *  never waits for the walk. Unset — a bare test daemon, an old build — a typed request is
   *  refused with `direct: true` before anything is staged, and the caller keeps the walk. */
  wake?: WakeSpawner;
};

/** One typed wake this daemon admitted: the validated line and the daemon's own staged copy.
 *  The child re-reads the pane live and locks the seat itself (src/send/typed-wake.ts); these
 *  values are what the daemon checked, not a promise about a screen. The shape is the child's
 *  token request minus its version word (`src/daemon/wake/token.ts`). */
export type WakeHandoff = {
  /** The message id the staged copy is held under; the child's history line keeps it. */
  id: string;
  seat: string;
  session: string;
  /** The receiving seat's CLI, whose profile declared the typed wake. */
  cli: string;
  /** The one trigger line: no control character, within `TRIGGER_MAX`. */
  line: string;
  /** The daemon's staged copy in `<storeDir>/drops/<session>/<seat>/<id>` (0600). */
  dropPath: string;
  /** The folder the seat's locks, records and log live in (the presence folder, today
   *  `.agents`): the same folder the caller's own walk would lock and log into. */
  dir: string;
  /** The receiving checkout's canonical root: where the child's history and trace are filed. */
  root: string;
  /** The receiving team's project store key. */
  project: string;
  /** The home the child's store and log resolve under. */
  home: string;
  /** The sender and the message the staged copy holds: what the child's history line keeps. */
  from: string;
  body: string;
  spec?: string;
  resolved?: string;
  from_team?: string;
  failed?: string[];
  /** When the copy was staged (epoch ms): the child's trace counts its two times from it. */
  stagedAt: number;
};

/** The daemon's wake child seam. It returns as soon as it has started (or immediately, for a
 *  test's recorder); the walk's outcome is written by the child, never answered here. */
export type WakeSpawner = (wake: WakeHandoff) => void;

/** Where the presence store actually lives, or why it could not be named. Unknown is a hold:
 *  it must never read as an absent projection licensed for the screen fallback. */
type PresenceState = { dir: string } | { why: string };

/** Resolves the presence folder from the team file the daemon was started for, not from a
 *  hardcoded `.agents`: a plain-folder team keeps its state beside its own file. */
function resolvePresenceStateDir(root: string, home: string): PresenceState {
  try {
    const loaded = readTeamConfigForMail(root, { home });
    if (!loaded.ok) return { why: loaded.errors[0]?.message ?? 'the team file could not be read' };
    return { dir: dirname(loaded.path) };
  } catch (error) {
    return { why: error instanceof Error ? error.message : String(error) };
  }
}

export type SendDaemonHandle = {
  socketPath: string;
  lockPath: string;
  close(): Promise<void>;
  /** The per-root send server's one dispatcher: the same function the socket server calls for
   *  op `send`. Admission, the owner/orchestrator rule, the per-seat queue and the typed
   *  behavior are unchanged; this exposes the existing closure, it does not translate requests. */
  deliver(request: DaemonSendRequest): Promise<DaemonSendResponse>;
};

export type StartSendDaemonResult =
  | { kind: 'serving'; handle: SendDaemonHandle }
  | { kind: 'already-running'; socketPath: string; pid: number | null }
  | { kind: 'locked'; holderPid: number | null }
  | { kind: 'bind-failed'; reason: string };

type QueuedItem = {
  request: DaemonSendRequest;
  resolve: (response: DaemonSendResponse) => void;
  /** The sender was answered `queued` at acceptance: this item waits for the seat to free
   *  instead of the bounded wait a caller still standing behind the request uses, and its late
   *  delivery answer is written to the history rather than returned to anyone. */
  queued?: true;
};

/**
 * Starts the per-project `team send` delivery daemon on `<storeDir>/send/daemon.sock` (`0600`)
 * under `<storeDir>/send/daemon.lock` (`0600`).
 */
export async function startSendDaemon(input: StartSendDaemonInput): Promise<StartSendDaemonResult> {
  const host = input.host ?? realDaemonHost;
  const pid = input.pid ?? process.pid;
  const alive = input.alive ?? isAlivePid;
  const presenceState: PresenceState = input.presenceStateDir === undefined
    ? resolvePresenceStateDir(input.root, host.home)
    : { dir: input.presenceStateDir };
  const store = storePath(input.team.project, input.root, host.home);
  const ladder = ensureLadder(host.home, store, ['send']);
  if (!ladder.ok) return { kind: 'bind-failed', reason: ladder.reason };

  const socketPath = input.socketPath ?? daemonSocketPath(input.team.project, input.root, host.home);
  const lockPath = input.lockPath ?? daemonLockPath(input.team.project, input.root, host.home);

  // If a live daemon is already answering on the socket, exit cleanly without unlinking it.
  if (await probeDaemonSocket(socketPath)) {
    const holder = readLockPid(lockPath);
    return { kind: 'already-running', socketPath, pid: Number.isNaN(holder) ? null : holder };
  }

  const lock = acquireDaemonLock(lockPath, pid, alive);
  if (!lock.ok) {
    if (lock.reason) return { kind: 'bind-failed', reason: lock.reason };
    if (await probeDaemonSocket(socketPath)) {
      return { kind: 'already-running', socketPath, pid: lock.holderPid };
    }
    return { kind: 'locked', holderPid: lock.holderPid };
  }

  // Re-probe under the lock so two concurrent starts never unlink a live socket.
  const socketSeen = heldAt(socketPath);
  if (socketSeen === 'symlink' || socketSeen === 'directory' || socketSeen === 'other' || socketSeen === 'file') {
    lock.release();
    return { kind: 'bind-failed', reason: `the daemon socket path holds a ${socketSeen}` };
  }
  if (socketSeen === 'socket') {
    if (await probeDaemonSocket(socketPath)) {
      lock.release();
      const holder = readLockPid(lockPath);
      return { kind: 'already-running', socketPath, pid: Number.isNaN(holder) ? null : holder };
    }
    try {
      unlinkSync(socketPath);
    } catch {
      lock.release();
      return { kind: 'bind-failed', reason: 'stale daemon socket could not be removed' };
    }
  }

  // Per-seat FIFO queues and active worker flags.
  const queues = new Map<string, QueuedItem[]>();
  const activeWorkers = new Map<string, Promise<void>>();
  // Read by a queued item's wait: a close stops waiting instead of holding the daemon open.
  let closed = false;

  /** Why this seat is busy right now, or null. A held seat lock, a running turn, or a worker
   *  already draining this seat's queue all mean the sender is answered `queued` at once: the
   *  message takes its place in the queue and the delivery follows when the seat is free. */
  const receiverBusyOf = async (seatName: string, cli: string): Promise<string | null> => {
    if (activeWorkers.has(seatName)) return 'a send to this seat is already being delivered';
    const lock = acquireSeatLock(input.dir, input.team.session, seatName);
    if ('release' in lock) {
      // The check must not hold what it only asked about. A stale lock is reclaimed by this
      // acquisition and released with it, which is the same takeover the delivery would make.
      lock.release();
    } else {
      return `another command holds the seat (${holderText(lock)})`;
    }
    const found = await findSeatAgent(host, input.team.session, seatName);
    if (!found.ok) return null; // the worker names the reason; a missing pane is not the queue's to judge
    const status = await hostStatus(host, input.team.session, found.pane);
    if (status === 'working') return 'the seat is working';
    const rawScreen = await hostPaneText(host, input.team.session, found.pane);
    if (rawScreen !== null && readScreen(cli, rawScreen).kind === 'working') return 'the seat is working';
    return null;
  };

  const drainSeat = async (seatName: string): Promise<void> => {
    const queue = queues.get(seatName);
    if (!queue) return;
    while (queue.length > 0) {
      const item = queue.shift()!;
      let settled = false;
      const resolveOnce = (res: DaemonSendResponse): void => {
        if (settled) return;
        settled = true;
        item.resolve(res);
      };
      try {
        const response = await executeQueuedSend(
          input.dir,
          input.root,
          input.team,
          host,
          item.request,
          alive,
          presenceState,
          input.presenceChannelHealthy,
          item.queued === true,
          () => closed,
          resolveOnce,
        );
        resolveOnce(response);
      } catch {
        resolveOnce({
          v: 1,
          ok: false,
          id: item.request.id ?? null,
          seat: seatName,
          outcome: 'unreachable',
          detail: 'delivery interrupted before completion; nothing further was pressed',
        });
      }
    }
    queues.delete(seatName);
    activeWorkers.delete(seatName);
  };

  const enqueueSend = async (request: DaemonSendRequest): Promise<DaemonSendResponse> => {
    const seatName = typeof request.to === 'string' ? request.to : '';
    if (request.session !== undefined && request.session !== input.team.session) {
      return Promise.resolve({
        v: 1,
        ok: false,
        id: null,
        seat: seatName,
        outcome: 'refused',
        detail: `${seatName}: session "${request.session}" does not belong to this project's session "${input.team.session}"; nothing was sent`,
      });
    }
    // The send's admission is the CLI's (`admitSend` over the registry's rules, run before this
    // dial): a builder replying to its lead, a reviewer to the orchestrator, a seat to another seat
    // its rules admit. This endpoint only refuses a sender that is no one of this team (0.5.9:
    // through 0.5.8 it refused every seat but the orchestrator, so with the daemon up no builder
    // or reviewer could send at all, whatever the rules admitted).
    const sender = typeof request.from === 'string' ? request.from : '';
    // The team this endpoint was started for may be older than the record: a seat added while
    // the daemon runs is not in it. When the sender or the recipient is not found, the team is
    // read again from its record once, and the fresh copy answers this request and the next.
    const knows = (team: TeamFile): boolean =>
      (sender === 'owner' || sender === team.orchestrator || team.seats.some((s) => s.name === sender))
      && team.seats.some((s) => s.name === seatName);
    // A recipient the copy holds as stopped may have been started since (`team add` clears the
    // mark in the record), and refusing it on the old copy would keep it unreachable until a
    // daemon restart (the Gemini tester, 2026-11-12): that copy is read again too.
    const staleStop = input.team.seats.some((s) => s.name === seatName && s.stopped === true);
    if (!knows(input.team) || staleStop) {
      try {
        const fresh = readTeamConfigForMail(input.root, { home: host.home });
        if (fresh.ok && fresh.team.session === input.team.session && fresh.team.project === input.team.project) {
          input.team = fresh.team;
        }
      } catch { /* keep the team the endpoint has */ }
    }
    if (sender !== 'owner' && sender !== input.team.orchestrator && !input.team.seats.some((s) => s.name === sender) && temporarySeatOf(input.dir, input.team, sender) === undefined) {
      return Promise.resolve({
        v: 1,
        ok: false,
        id: null,
        seat: seatName,
        outcome: 'refused',
        detail: `a sender that is not a seat of this team may not send (${String(request.from)}): only the owner or a declared seat sends through this endpoint`,
      });
    }
    const configured = input.team.seats.find((s) => s.name === seatName)
      ?? temporarySeatOf(input.dir, input.team, seatName);
    if (!configured) {
      const names = input.team.seats.map((s) => s.name);
      const seatList = names.length === 0 ? '(none)' : names.join(', ');
      return Promise.resolve({
        v: 1,
        ok: false,
        id: null,
        seat: seatName,
        outcome: 'refused',
        detail: `${seatName}: it is not a declared seat; the file's seats are ${seatList}`,
      });
    }
    // Defence in depth for a caller that reaches the daemon directly: the file's stopped seat
    // takes nothing, and no worker is started. The CLI refuses earlier, with the same words.
    if (configured.stopped === true) {
      return Promise.resolve({
        v: 1,
        ok: false,
        id: request.id ?? null,
        seat: seatName,
        outcome: 'refused',
        detail: `${seatName} is stopped`,
      });
    }
    // A human's pane takes no trigger, even from a caller that reaches the daemon directly:
    // the queue refuses it and no worker is started. The CLI's walk keeps its typing legs out
    // earlier, with the same words.
    if (configured.human === true) {
      return Promise.resolve({
        v: 1,
        ok: false,
        id: request.id ?? null,
        seat: seatName,
        outcome: 'refused',
        detail: `${seatName}: the pane is a human's, and nothing is typed into it`,
      });
    }
    // The typed wake is the one leg a daemon may run on a sender's behalf: its wake child owns
    // the screen walk and the seat lock. The line is validated here against the receiving
    // profile and the measured bound, and the daemon's own durable copy is staged BEFORE the
    // answer, so `handed` means a copy is in the store. A daemon that runs no wake child
    // refuses before staging anything and says `direct: true`: the caller then runs the walk in
    // its own process, exactly as it did before the handoff existed. This branch stands before
    // the queue and the busy check, so a typed request is never preempted by a queued send.
    if (request.typedWake !== undefined) {
      const typedId = request.id ?? null;
      const refuseTyped = (detail: string, direct?: true): DaemonSendResponse => ({
        v: 1,
        ok: false,
        id: typedId,
        seat: seatName,
        outcome: 'refused',
        detail,
        ...(direct === true ? { direct: true as const } : {}),
      });
      if (skipsAllTypedWakes(configured)) {
        return Promise.resolve(refuseTyped(`${seatName}: the seat is idle by design; only the daily digest applies, nothing was typed`));
      }
      if (request.wait === true) {
        return Promise.resolve(refuseTyped(`${seatName}: a typed wake cannot wait for a reply; nothing was typed here`));
      }
      const trigger = typeof request.typedWake.trigger === 'string' ? request.typedWake.trigger : null;
      if (trigger === null || trigger.trim().length === 0) {
        return Promise.resolve(refuseTyped(`${seatName}: the typed wake line is empty; nothing was typed`));
      }
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(trigger)) {
        return Promise.resolve(refuseTyped(`${seatName}: the typed wake line carries a control character; one line is typed, nothing else`));
      }
      // The seat's CLI's own measured limit (a profile's `typed_wake_max`; 200 when it names none).
      const typedMax = Math.max(TRIGGER_MAX, typedWakeMaxFor(configured.cli));
      if (Buffer.byteLength(trigger, 'utf8') > typedMax) {
        return Promise.resolve(refuseTyped(`${seatName}: the typed wake line is past the measured ${String(typedMax)} bytes; nothing was typed`));
      }
      if ((profileFor(configured.cli)?.typedWake ?? null) === null) {
        return Promise.resolve(refuseTyped(`${seatName} runs ${configured.cli}: its profile declares no typed wake; nothing was typed`));
      }
      const wakeChild = input.wake;
      if (wakeChild === undefined) {
        return Promise.resolve(refuseTyped(
          `${seatName}: this daemon runs no typed wake child, so the caller keeps the walk; nothing was staged or typed`,
          true,
        ));
      }
      // The child locks, reads and logs in the presence folder the caller's own walk uses; the
      // store's drop folder is not that folder. A daemon that cannot name it hands the walk back
      // before staging anything, so the caller runs it with the right folder.
      if ('why' in presenceState) {
        return Promise.resolve(refuseTyped(
          `${seatName}: this daemon cannot name the presence folder (${presenceState.why}), so the caller keeps the walk; nothing was staged or typed`,
          true,
        ));
      }
      const typedSession = input.team.session;
      const handoffId = request.id ?? randomUUID();
      const dropLadder = ensureLadder(host.home, store, ['drops', typedSession, seatName]);
      if (!dropLadder.ok) {
        return Promise.resolve(refuseTyped(`${seatName}: the drop file could not be written (${dropLadder.reason}); nothing was typed`));
      }
      hostedCommit('relay stage');
      return relayStage(
        { dir: dropLadder.leaf, name: handoffId },
        { id: handoffId, record: request.body },
        { now: host.now },
      ).then((staged): DaemonSendResponse => {
        if (staged.outcome === 'refused') {
          return refuseTyped(`${seatName}: the drop file could not be written; nothing was typed`);
        }
        const dropPath = join(dropLadder.leaf, handoffId);
        const marker = wakePath(dropLadder.leaf, handoffId);
        // The marker is the reservation: linked into place before the child exists, so a second
        // request for the same id is coalesced rather than typed twice. A marker already there
        // belongs to an earlier attempt whose effect is unknown (a child killed mid-walk leaves
        // `reserved`) and is never typed over; the watch's own retry in the project's drop
        // folder is still there to wake the seat.
        if (!reserveWake(marker, { id: handoffId, at: host.now().toISOString(), state: 'reserved' })) {
          logLine(input.dir, 'send', request.from, `${seatName}: a typed wake for this id is already under way; nothing new was typed (id ${handoffId})`, host.now());
          return {
            v: 1,
            ok: true,
            id: handoffId,
            seat: seatName,
            outcome: 'handed',
            status: 'typed wake',
            drop_path: dropPath,
          };
        }
        const handoff: WakeHandoff = {
          id: handoffId,
          seat: seatName,
          session: typedSession,
          cli: configured.cli,
          line: trigger,
          dropPath,
          dir: presenceState.dir,
          root: input.root,
          project: input.team.project,
          home: host.home,
          from: request.from,
          body: request.body,
          ...(request.spec === undefined ? {} : { spec: request.spec }),
          ...(request.resolved === undefined ? {} : { resolved: request.resolved }),
          from_team: teamIdOf(input.root),
          ...(request.failed === undefined || request.failed.length === 0 ? {} : { failed: [...request.failed] }),
          stagedAt: host.now().getTime(),
        };
        try {
          wakeChild(handoff);
        } catch {
          // The copy is stored and no child is running: the reservation goes back so the
          // message keeps its one wake, and the caller does not type either (its request was
          // answered), so the message waits for the drop leg behind the typed one.
          releaseWake(marker);
          return refuseTyped(`${seatName}: the typed wake child could not be asked; nothing was typed here`);
        }
        logLine(input.dir, 'send', request.from, `${seatName}: handed to the daemon for a typed wake (id ${handoffId})`, host.now());
        return {
          v: 1,
          ok: true,
          id: handoffId,
          seat: seatName,
          outcome: 'handed',
          status: 'typed wake',
          drop_path: dropPath,
        };
      });
    }
    // A compose seat (such as Jules) has no queued daemon leg and is driven through its CLI's
    // own screens by `team send` directly; refuse before any queue acceptance.
    if (profileFor(configured.cli)?.compose != null) {
      return Promise.resolve({
        v: 1,
        ok: false,
        id: null,
        seat: seatName,
        outcome: 'refused',
        detail: `${seatName} runs ${configured.cli}: its brief is typed through the CLI's own screens, which this daemon does not drive; nothing was sent`,
      });
    }
    let queue = queues.get(seatName);
    if (!queue) {
      queue = [];
      queues.set(seatName, queue);
    }
    if (queue.length >= MAX_QUEUE_DEPTH) {
      return Promise.resolve({
        v: 1,
        ok: false,
        id: request.id ?? null,
        seat: seatName,
        outcome: 'held',
        detail: `${seatName}: send queue is full (${String(MAX_QUEUE_DEPTH)} messages waiting)`,
      });
    }
    // A waited send asks the daemon for a reply, which a queued acceptance could not carry:
    // it keeps the worker's own path and its bounded wait.
    const busy = request.wait === true ? null : await receiverBusyOf(seatName, configured.cli);
    if (busy === null) {
      return new Promise<DaemonSendResponse>((resolve) => {
        queue.push({ request, resolve });
        if (!activeWorkers.has(seatName)) {
          const worker = drainSeat(seatName);
          activeWorkers.set(seatName, worker);
        }
      });
    }
    // The receiver is busy: stage the signed copy (create-or-match) in `<storeDir>/drops/<session>/<seat>/<id>`
    // BEFORE answering `queued`, so a conflicting holder at the id still refuses with the held
    // file untouched and `queued` means the durable copy is stored in the daemon's drop folder.
    const queuedId = request.id ?? randomUUID();
    const dropLadder = ensureLadder(host.home, store, ['drops', input.team.session, seatName]);
    if (!dropLadder.ok) {
      return Promise.resolve({
        v: 1,
        ok: false,
        id: null,
        seat: seatName,
        outcome: 'refused',
        detail: `${seatName}: the drop file could not be written (${dropLadder.reason}); nothing was typed`,
      });
    }
    hostedCommit('relay stage');
    return relayStage(
      { dir: dropLadder.leaf, name: queuedId },
      { id: queuedId, record: request.body },
      { now: host.now },
    ).then((staged): DaemonSendResponse => {
      if (staged.outcome === 'refused') {
        return {
          v: 1,
          ok: false,
          id: null,
          seat: seatName,
          outcome: 'refused',
          detail: `${seatName}: the drop file could not be written; nothing was typed`,
        };
      }
      const accepted: DaemonSendResponse = {
        v: 1,
        ok: true,
        id: queuedId,
        seat: seatName,
        outcome: 'queued',
        status: 'receiver busy',
        detail: `${seatName}: queued (receiver busy): ${busy}; the signed copy is stored and delivery follows when the seat is free`,
      };
      logLine(input.dir, 'send', request.from, `${seatName}: queued (receiver busy) (${busy}; id ${queuedId})`, host.now());
      queue.push({ request: { ...request, id: queuedId }, resolve: () => {}, queued: true });
      if (!activeWorkers.has(seatName)) {
        const worker = drainSeat(seatName);
        activeWorkers.set(seatName, worker);
      }
      return accepted;
    });
  };

  // One dispatcher for this root: the socket server's `send` branch and the returned handle
  // both call it, so a later machine route reaches exactly the behavior `team send` reaches.
  const deliver = enqueueSend;

  const closeHandle = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([...activeWorkers.values()]);
    // The framing host destroys its open connections and stops accepting; Node removes the
    // socket path this listener bound. The stale-path unlink stays this command's own, exactly
    // as the machine daemon keeps it beside the same host.
    await server.close();
    try {
      if (heldAt(socketPath) === 'socket') unlinkSync(socketPath);
    } catch {}
    lock.release();
  };

  const refusalLine = (detail: string): string =>
    `${JSON.stringify({ v: 1, ok: false, id: null, seat: '', outcome: 'refused', detail })}\n`;

  // The accept, frame and close mechanics are the relay package's framing host. This command
  // keeps its own protocol: the same `ping`, `shutdown` and `send` answers, the same refusal
  // bytes, the per-seat admission and queue, and the socket file's mode and cleanup.
  const server = createHostServer({
    socketPath,
    // This socket carried no measured request-frame limit before: the body it carries is
    // written to a drop file and never typed into a pane. The host requires a positive integer,
    // so the caller keeps that acceptance rather than imposing the machine protocol's limit on
    // a message body.
    frameLimit: Number.MAX_SAFE_INTEGER,
    onRequest: (input) => {
      const req = input as { op?: unknown } | null;
      const op = req !== null && typeof req === 'object' ? req.op : undefined;
      if (op === 'ping') return `${JSON.stringify({ v: 1, ok: true, pong: true, pid })}\n`;
      if (op === 'shutdown') {
        // The host writes this answer; the listener stops just behind it.
        setImmediate(() => {
          void closeHandle();
        });
        return `${JSON.stringify({ v: 1, ok: true, shutdown: true })}\n`;
      }
      if (op === 'send') {
        return deliver(input as DaemonSendRequest).then((res) => `${JSON.stringify(res)}\n`);
      }
      return refusalLine('invalid daemon request');
    },
    onRefused: (reason) =>
      refusalLine(reason === 'frame-limit' ? 'the daemon request is too large' : 'invalid daemon request'),
  });

  const listening = await server.listen();
  if (!listening.ok) {
    lock.release();
    return { kind: 'bind-failed', reason: listening.reason };
  }
  chmodSync(socketPath, 0o600);

  return {
    kind: 'serving',
    handle: {
      socketPath,
      lockPath,
      close: closeHandle,
      deliver,
    },
  };
}

/** Stops a running send daemon for `(project, root, home)` via `{ op: 'shutdown' }` and cleans stale lock/socket files. */
export async function stopSendDaemon(project: string, root: string, home = homedir()): Promise<boolean> {
  const socketPath = daemonSocketPath(project, root, home);
  const lockPath = daemonLockPath(project, root, home);
  const res = await requestDaemon(socketPath, { v: 1, op: 'shutdown' }, 1_000);
  if (res && 'shutdown' in res && res.shutdown === true) {
    return true;
  }
  const holder = readLockPid(lockPath);
  if (!Number.isNaN(holder) && !isAlivePid(holder)) {
    try {
      unlinkSync(lockPath);
    } catch {}
    try {
      if (heldAt(socketPath) === 'socket') unlinkSync(socketPath);
    } catch {}
  }
  return false;
}

function dialogKind(cli: string, screen: string | null): string | null {
  if (screen === null) return null;
  const block = readSeatBlock({ cli, screenText: screen });
  if (!block.blocked) return null;
  const kind = block.screen.kind;
  return DIALOG.has(kind) ? kind : block.reason;
}

/** The pane's agent status, awaited: a host that reads asynchronously names its own reader;
 *  otherwise the synchronous `native` member is read where the endpoint read it before. */
async function hostStatus(host: DaemonHost, session: string, pane: string): Promise<string | null> {
  if (host.nativeAsync !== undefined) return host.nativeAsync.status(session, pane);
  return host.native.status(session, pane);
}

/** The pane's text, awaited, with the same fallback. An absent reader stays null, as the
 *  optional `native.paneText` did. */
async function hostPaneText(host: DaemonHost, session: string, pane: string): Promise<string | null> {
  if (host.nativeAsync?.paneText !== undefined) return host.nativeAsync.paneText(session, pane);
  return host.native.paneText?.(session, pane) ?? null;
}

/** The seat's one pane through this daemon's host. The guard itself lives in
 *  `src/daemon/seat-live.ts`, shared with the wake child so both read the same words; the host
 *  may answer asynchronously, so its read is awaited once and the shared guard judges it. */
async function findSeatAgent(
  host: DaemonHost,
  session: string,
  seatName: string,
): Promise<{ ok: true; pane: string } | { ok: false; kind: 'unreachable' | 'refused'; reason: string }> {
  const agents = await host.agents(session);
  return findSeatAgentOf(() => agents, session, seatName);
}

/** The bare-shell guard lives in `src/daemon/seat-live.ts`, shared with the wake child. It is
 *  re-exported here because every existing caller imports it from the send daemon. */
export { isBareShellPane };

async function acquireSeatLockWithRetry(
  dir: string,
  session: string,
  seatName: string,
  waitMs: number,
  pollMs: number,
  sleep: (ms: number) => Promise<void>,
  alive: (pid: number) => boolean,
): Promise<{ ok: true; release(): void } | { ok: false; held: number; startedAt: number | null }> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    // Reclaim stale seat lock if holder PID is dead according to `alive`.
    const lock = acquireSeatLock(dir, session, seatName);
    if ('release' in lock) return { ok: true, release: lock.release };
    if (lock.held > 0 && !alive(lock.held)) {
      try {
        unlinkSync(join(dir, 'seat-locks', session, seatName));
      } catch {}
      const retried = acquireSeatLock(dir, session, seatName);
      if ('release' in retried) return { ok: true, release: retried.release };
    }
    if (Date.now() >= deadline) return { ok: false, held: lock.held, startedAt: lock.startedAt };
    await sleep(pollMs);
  }
}

/** The one proof this daemon takes before typing: the seat's own presence record, read at the
 *  last mile. Null means the proof allows the type; anything else is the hold's reason. A state
 *  folder that cannot be named, a state that cannot be read, an unproven projection and an
 *  unproven channel all hold: none of them is an absent projection licensed for the fallback. */
async function nativeHoldOf(
  session: string,
  seat: string,
  presenceState: PresenceState,
  channelHealthy: ((seat: string) => boolean) | undefined,
  now: Date,
): Promise<string | null> {
  if ('why' in presenceState) return `the presence state folder could not be resolved: ${presenceState.why}`;
  let sessionState: SessionState | undefined;
  try {
    sessionState = readState(presenceState.dir).sessions[session];
  } catch (error) {
    return `the seat state could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  const reads = await prefetchPresence({ stateDir: presenceState.dir, session, seatNames: [seat] });
  const read = reads.get(seat) ?? { kind: 'absent' as const, why: 'the daemon read no presence for this seat' };
  const verdict = presenceVerdict(read, presenceSeatOf(sessionState, seat, channelHealthy), { now, thresholdSeconds: 0 });
  if (nativeAllowsTyping(verdict)) return null;
  return verdict.idle ? null : `${verdict.reason}: ${verdict.why}`;
}

/** The display words a daemon-delivered message opens with: the template the caller read, or the
 *  receiving chain's; the caller's sender name, or the team file's nickname, or the seat name.
 *  The summary is the body's first content line, and the id never enters it. */
function displayOf(
  request: Pick<DaemonSendRequest, 'from' | 'from_id' | 'template' | 'subject'>,
  team: TeamFile,
  root: string,
  host: DaemonHost,
  body: string,
): { name: string; template: string; header: string } {
  const template = request.template
    ?? messageDisplayInForce({ home: host.home, root, team, now: host.now() });
  const declared = team.seats.find((seat) => seat.name === request.from);
  // The sender's one identity name, read by its registry id (src/comms/identity.ts); with no id,
  // the name the seat this daemon's own team declares goes by, else the seat name. No caller
  // hands a name in.
  const name = request.from_id !== undefined && request.from_id !== null
    ? renderedIdentity(request.from, { fromId: request.from_id, home: host.home }).name
    : (declared === undefined ? null : seatNickname(team.seats, declared)) ?? request.from;
  const header = renderMessageDisplay(template, {
    name,
    seat: request.from,
    team: team.project,
    ...(request.subject === undefined ? {} : { subject: request.subject }),
    summary: messageSummaryOf(body),
    age: '0s',
    id: '',
  });
  return { name, template, header };
}

async function executeQueuedSend(
  dir: string,
  root: string,
  team: TeamFile,
  host: DaemonHost,
  request: DaemonSendRequest,
  alive: (pid: number) => boolean,
  presenceState: PresenceState,
  presenceChannelHealthy: ((seat: string) => boolean) | undefined,
  /** The sender was answered `queued` at acceptance: wait for the seat with no deadline of the
   *  request's own, and stop waiting when the daemon closes (the drop stays on disk). */
  queued = false,
  stopping: () => boolean = () => false,
  onQueuedAtDelivery?: (response: DaemonSendResponse) => void,
): Promise<DaemonSendResponse> {
  const seatName = request.to;
  const from = request.from;
  // The log names the caller as it is: `owner`, or the seat that asked — never the seat's role.
  const who = from;
  const body = request.body;
  const msgId = request.id ?? randomUUID();
  // The address as written and the id it resolved to, when the caller wrote a form rather than
  // the seat's own name: every history line this send writes keeps them beside `to`. The
  // sender's team rides with them — the daemon serves the caller's own team, so the root it was
  // started under is where the sender stands.
  const sentAs: Pick<HistoryEntry, 'spec' | 'resolved' | 'from_team'> = {
    spec: request.spec,
    resolved: request.resolved,
    from_team: teamIdOf(root),
  };
  // Send to outcome is measured from here: the daemon's own handling, not the requester's wait.
  const startedAt = Date.now();
  const configured = team.seats.find((s) => s.name === seatName)
    ?? temporarySeatOf(dir, team, seatName);
  if (!configured) {
    const names = team.seats.map((s) => s.name);
    return {
      v: 1,
      ok: false,
      id: null,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: it is not a declared seat; the file's seats are ${names.length === 0 ? '(none)' : names.join(', ')}`,
    };
  }

  const waitMs = host.deliverWaitMs ?? DELIVER_WAIT_MS;
  const pollMs = host.pollReadyMs ?? POLL_READY_MS;

  // A compose seat's brief is typed through the CLI's own screens by its profile's module,
  // which this daemon does not drive; typing a drop-file trigger there would land in a
  // screen that reads no file. The typed leg in `team send` delivers these seats itself.
  if (profileFor(configured.cli)?.compose != null) {
    return {
      v: 1,
      ok: false,
      id: null,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName} runs ${configured.cli}: its brief is typed through the CLI's own screens, which this daemon does not drive; nothing was sent`,
    };
  }

  if (request.wait) {
    if (configured.cli !== 'claude-code') {
      return {
        v: 1,
        ok: false,
        id: null,
        seat: seatName,
        outcome: 'refused',
        detail: `${seatName} runs ${configured.cli}: this build confirms that a native CLI submitted and does not carry its reply; nothing was sent`,
      };
    }
    // The socket frame opens with the compact sender header, then the signed record's body; a
    // person-pane seat gets neither a reply line nor a read hint.
    return executeSocketSend(dir, root, who, from, team, seatName, body, msgId, request.timeout_s ?? 120, waitMs, pollMs, host, alive, sentAs, request.from_id ?? null, configured.human === true, request.rule ?? '');
  }

  const found = await findSeatAgent(host, team.session, seatName);
  if (!found.ok) {
    if (found.kind === 'refused') {
      return { v: 1, ok: false, id: null, seat: seatName, outcome: 'refused', detail: found.reason };
    }
    // Nothing was typed and no drop file was written here: the caller's walk has a leg behind
    // the typed one, and it records the reason and carries the send there. A typed leg with
    // nothing behind it is the walk's last leg, and its line is written below as before.
    if (request.fallthrough === true) {
      return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail: found.reason, fall_through: true };
    }
    appendHistory(team.project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'unreachable',
      ms: Date.now() - startedAt,
      failed: request.failed,
    });
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail: found.reason };
  }

  const pane = found.pane;
  const initialProcs = await host.processInfo(team.session, pane);
  if (isBareShellPane(dir, team.session, seatName, initialProcs)) {
    const detail = 'the seat is back at its shell; nothing was typed';
    appendHistory(team.project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'unreachable',
      ms: Date.now() - startedAt,
      failed: request.failed,
    });
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail };
  }

  // The quota preflight runs before the drop file is staged: a walled screen takes no drop and
  // no key, because a stored copy would only be retried into a dead turn. Only a positive read
  // refuses — an unreadable pane keeps the delivery-time caution below — and the host's
  // `working` word does not cancel a wall the screen proves. A limit line above a readable
  // prompt is not that wall when every window on the status row shows quota left. A missing
  // prompt, or any window with none left, keeps the wall. Nothing
  // is written on a wall that still holds: no history line, no pending record; the sender's
  // refusal is the caller's to make.
  const hasPaneText = host.nativeAsync?.paneText !== undefined || host.native.paneText !== undefined;
  const wallText = await hostPaneText(host, team.session, pane);
  const limits = limitContextOf(dir, team.session, seatName, host.now().getTime(), configured.vendor);
  const wallBlock = hasPaneText ? readSeatBlock({ cli: configured.cli, screenText: wallText, limits }) : null;
  const wall = quotaOutOf(configured.cli, wallText, limits);
  const marked = wall === null && !pastLimitOf(configured.cli, wallText, limits) ? tokenUnavailable(dir, seatName) : null;
  const scope = quotaSeat(root, team.session, configured);
  const account = accountQuotaHold(host.home, scope, limits.now);
  const recorded = quotaRefusalOf(host.home, scope, heldWakeRefusal(dir, team.session, seatName));
  const observed = wall?.reason === 'monthly usage limit' || wall?.reason === 'repeated HTTP 429'
    ? wakeRefusalOf(readScreen(configured.cli, wallText ?? undefined)) : null;
  const queuedRefusal = recorded ?? observed;
  if (account === undefined && queuedRefusal === null && (wall !== null || marked !== null)) {
    const detail = wall !== null
      ? (wallBlock?.blocked ? `${formatSeatBlocked(wallBlock)}; nothing was sent` : quotaOutDetail(configured, wall))
      : (marked ?? '');
    return {
      v: 1,
      ok: false,
      id: msgId,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: ${detail}`,
    };
  }

  // Write the 0600 drop file under the project state folder `<storeDir>/drops/<session>/<seat>/<id>`
  // (after checking the state folder ladder with lstat + O_NOFOLLOW).
  const store = storePath(team.project, root, host.home);
  const dropLadder = ensureLadder(host.home, store, ['drops', team.session, seatName]);
  if (!dropLadder.ok) {
    return {
      v: 1,
      ok: false,
      id: null,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: the drop file could not be written (${dropLadder.reason}); nothing was typed`,
    };
  }
  const stateDropDir = dropLadder.leaf;
  // This is the store's drop folder, not the project's `.agents/send-drops/<session>/<seat>`
  // that a running watch scans, so no pending record is written beside it and these lines
  // promise no retry. When the daemon is wired in, write the record where the watch reads.
  const candidateDropPath = join(stateDropDir, msgId);

  // The copy is the relay package's durable write: whole bytes, 0600 in a 0700 folder, published
  // by an exclusive link, so a holder already at the name is never replaced. The ladder above
  // stays this command's path policy; admission, history and the typed leg all stay here.
  hostedCommit('relay stage');
  const staged = await relayStage(
    { dir: stateDropDir, name: msgId },
    { id: msgId, record: body },
    { now: host.now },
  );
  if (staged.outcome === 'refused') {
    return {
      v: 1,
      ok: false,
      id: null,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: the drop file could not be written; nothing was typed`,
    };
  }
  const dropPath = staged.receipt.copy ?? candidateDropPath;

  const recordHeld = (detail: string, via?: 'typed'): DaemonSendResponse => {
    const entry: HistoryEntry = {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'held',
      ms: Date.now() - startedAt,
      failed: request.failed,
    };
    // The path is named only once the trigger had been typed, never for a refusal before it.
    if (via !== undefined) entry.via = via;
    appendHistory(team.project, root, host.home, entry);
    // No pending record: the store's drop folder is not where a watch reads, so the line says
    // what happened and promises no retry.
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'held', detail, drop_path: dropPath };
  };
  if (account !== undefined) return recordHeld(`${accountQuotaWords(account)}; message kept`);
  if (queuedRefusal !== null) {
    return recordHeld(`${seatName}: ${wakeRefusalText(queuedRefusal, recorded?.since ?? limits.now)}; message kept`);
  }
  if (wallBlock?.blocked) {
    return recordHeld(`${formatSeatBlocked(wallBlock)}; the drop file is at ${dropPath}`);
  }

  // The wake names the sender from the send's own record: the caller seat the daemon was asked
  // to deliver for, and the team it runs under. Nothing in the body decides the name. The drop is
  // already written, so a wake that cannot carry the name is refused as held with the drop kept
  // and named, never typed nameless. The team's `message-display` policy supplies the header; one
  // that cannot be read leaves the shipped template, never a hollow line.
  const display = displayOf(request, team, root, host, body);
  const trigger = triggerLine(candidateDropPath, {
    seat: from,
    team: team.project,
    template: display.template,
    name: display.name,
    body,
    ageMs: 0,
    ...(request.subject === undefined ? {} : { subject: request.subject }),
  });
  if (trigger === null) {
    return recordHeld(`${seatName}: the trigger would exceed ${String(TRIGGER_MAX)} characters; nothing was typed`);
  }

  const recordUnreachable = (detail: string, via?: 'typed'): DaemonSendResponse => {
    const entry: HistoryEntry = {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'unreachable',
      ms: Date.now() - startedAt,
      failed: request.failed,
    };
    // The path is named only once the trigger had been typed, never for a refusal before it.
    if (via !== undefined) entry.via = via;
    appendHistory(team.project, root, host.home, entry);
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail, drop_path: dropPath };
  };

  // Bounded wait loop: wait for `acquireSeatLock` and for the seat to finish any running turn (`working`).
  // A queued item was already answered at acceptance, so its wait ends only when the seat is
  // free or the daemon closes: a held line it could never show the sender would be a silent
  // failure, and the drop file is the durable copy either way. A non-queued item that reaches
  // delivery and finds the recipient seat lock held by another live command transitions to
  // `queued (receiver busy)` under the same `msgId`, answers the caller immediately without
  // claiming `delivered`, and continues waiting in the worker until the lock releases.
  let isQueued = queued;
  let deadline = isQueued ? Number.POSITIVE_INFINITY : Date.now() + waitMs;
  let lock: { release(): void } | null = null;

  try {
    for (;;) {
      if (isQueued && stopping()) {
        return recordHeld(`the daemon closed before the seat was free; the drop file is at ${dropPath}`);
      }
      // A queued item waits without its own deadline, so it asks for the seat in slices and
      // re-checks the close between them; a non-queued item checks the lock immediately (after
      // reclaiming any dead holder PID) and transitions to `queued` if a live command holds it.
      const acquired = await acquireSeatLockWithRetry(
        dir,
        team.session,
        seatName,
        isQueued ? Math.max(pollMs, 1_000) : 0,
        pollMs,
        (ms) => host.native.wait(ms),
        alive,
      );
      if (!acquired.ok) {
        if (stopping()) {
          return recordHeld(`the daemon closed before the seat was free; the drop file is at ${dropPath}`);
        }
        if (!isQueued) {
          isQueued = true;
          deadline = Number.POSITIVE_INFINITY;
          const busy = `another command holds the seat (${holderText(acquired)})`;
          logLine(dir, 'send', from, `${seatName}: queued (receiver busy) (${busy}; id ${msgId})`, host.now());
          onQueuedAtDelivery?.({
            v: 1,
            ok: true,
            id: msgId,
            seat: seatName,
            outcome: 'queued',
            status: 'receiver busy',
            detail: `${seatName}: queued (receiver busy): ${busy}; the signed copy is stored and delivery follows when the seat is free`,
          });
          await host.native.wait(pollMs);
        }
        continue;
      }
      lock = acquired;

      if (isBareShellPane(dir, team.session, seatName, await host.processInfo(team.session, pane))) {
        return recordUnreachable('the seat is back at its shell; nothing was typed');
      }

      const status = await hostStatus(host, team.session, pane);
      if (status === null) {
        return recordUnreachable(`the seat's status could not be read; the drop file is at ${dropPath}`);
      }

      const rawScreen = await hostPaneText(host, team.session, pane);
      if (rawScreen !== null || hasPaneText) {
        const block = readSeatBlock({ cli: configured.cli, screenText: rawScreen, limits });
        if (block.blocked) {
          return recordHeld(`${formatSeatBlocked(block)}; the drop file is at ${dropPath}`);
        }
        // Unsent text does not hold the drop here: the delivery below copies it beside the drop,
        // clears the box, delivers, and pastes the text back (or holds where this CLI has no
        // measured way into its box).
        if (status === 'working' || block.screen.kind === 'working') {
          lock.release();
          lock = null;
          if (Date.now() >= deadline) {
            return recordHeld(`the seat is working; the drop file is at ${dropPath}`);
          }
          await host.native.wait(pollMs);
          continue;
        }
      } else if (status === 'working') {
        lock.release();
        lock = null;
        if (Date.now() >= deadline) {
          return recordHeld(`the seat is working; the drop file is at ${dropPath}`);
        }
        await host.native.wait(pollMs);
        continue;
      }

      // The last mile is the one place this daemon types, so the native proof is read here:
      // this caller's own reading of the store, at decision time. An unnameable state folder,
      // an unproven record or a channel the host cannot vouch for holds; the screen's `idle`
      // word never overrides the runtime's own record.
      const nativeHold = await nativeHoldOf(team.session, seatName, presenceState, presenceChannelHealthy, host.now());
      if (nativeHold !== null) {
        lock.release();
        lock = null;
        if (Date.now() >= deadline) {
          return recordHeld(`the seat's native presence does not allow typing (${nativeHold}); the drop file is at ${dropPath}`);
        }
        await host.native.wait(pollMs);
        continue;
      }

      break;
    }

    const projectDropDir = seatMailDirIn(dir, team.session, seatName);
    const hasVerifiedReceipt = (): boolean => {
      const context = { to: seatName, root, session: team.session };
      const binding = claimBindingIn(root, team.session, seatName, msgId);
      return (
        receiptHeld(projectDropDir, msgId, context, host.home, binding)
        || receiptHeld(stateDropDir, msgId, context, host.home, binding)
      );
    };

    // If the receiving seat already read the staged record and wrote its verified `<msgId>.read.json`
    // receipt while holding the lock, do not type a duplicate trigger: record `delivered (read)`
    // once under the preserved `msgId`.
    if (hasVerifiedReceipt()) {
      logLine(
        dir,
        'send',
        who,
        `${seatName}: delivered (read) (drop ${String(body.length)} characters, typed, receipt)`,
        host.now(),
      );
      appendHistory(team.project, root, host.home, {
        ts: host.now().toISOString(),
        from,
        to: seatName,
        ...sentAs,
        body,
        id: msgId,
        outcome: 'delivered (read)',
        ms: Date.now() - startedAt,
        via: 'typed',
        failed: request.failed,
      });
      return {
        v: 1,
        ok: true,
        id: msgId,
        seat: seatName,
        outcome: 'delivered',
        status: 'idle',
        evidence: 'taken',
        drop_path: dropPath,
      };
    }

    // The last mile is the one `team send` itself takes: the box read with its styling, the line
    // typed, and a success only once the trigger has left the box and the seat is working. That
    // success is a trigger sent; the caller words it `sent (unconfirmed)` until a receipt comes.
    const result = await deliverTrigger(bindPane(host.native, team.session), pane, trigger, configured.cli, {
      receipt: hasVerifiedReceipt,
      dropPath,
    });
    const where = `the drop file is at ${dropPath}`;
    // The draft's receipt travels with every exit that moved an unsent text: the caller, the log
    // line and the history entry all say where the owner's text went.
    const draft = result.draft === undefined ? undefined : draftNote(result.draft);
    const withDraft = (text: string): string => (draft === undefined ? text : `${text}; ${draft}`);
    if (result.dialog !== undefined) return recordHeld(withDraft(`the screen reads ${result.dialog}; ${where}`), 'typed');
    if (result.outcome === 'held') return recordHeld(`${result.reason ?? 'the composer holds text'}; ${where}`, 'typed');
    if (result.outcome === 'unreachable') return recordUnreachable(withDraft(`${result.reason ?? 'the seat was not reached'}; ${where}`), 'typed');
    if (result.outcome === 'not-submitted') {
      appendHistory(team.project, root, host.home, {
        ts: host.now().toISOString(),
        from,
        to: seatName,
        ...sentAs,
        body,
        id: msgId,
        outcome: 'not-submitted',
        ...(draft === undefined ? {} : { note: draft }),
        ms: Date.now() - startedAt,
        via: 'typed',
        failed: request.failed,
      });
      // The trigger was typed and not taken: the drop is still the message, but nothing in
      // this folder is what a watch scans, so the line promises no retry.
      return {
        v: 1,
        ok: false,
        id: msgId,
        seat: seatName,
        outcome: 'not-submitted',
        detail: withDraft(`the seat did not take the trigger; ${where}`),
        box: result.box ?? null,
        tries: result.tries,
        ...(draft === undefined ? {} : { draft }),
        drop_path: dropPath,
      };
    }
    const submittedStatus = result.status ?? 'working';
    if (result.evidence === 'receipt' || (result.evidence === 'taken' && hasVerifiedReceipt())) {
      logLine(
        dir,
        'send',
        who,
        `${seatName}: delivered (read) (drop ${String(body.length)} characters, typed, receipt${draft === undefined ? '' : `; ${draft}`})`,
        host.now(),
      );
      appendHistory(team.project, root, host.home, {
        ts: host.now().toISOString(),
        from,
        to: seatName,
        ...sentAs,
        body,
        id: msgId,
        outcome: 'delivered (read)',
        ...(draft === undefined ? {} : { note: draft }),
        ms: Date.now() - startedAt,
        via: 'typed',
        failed: request.failed,
      });
      return {
        v: 1,
        ok: true,
        id: msgId,
        seat: seatName,
        outcome: 'delivered',
        status: submittedStatus,
        evidence: 'taken',
        ...(draft === undefined ? {} : { draft }),
        drop_path: dropPath,
      };
    }
    const taken = result.evidence === 'taken';
    // A trigger the seat took is a trigger sent, never a message read: no signed receipt has
    // come back. The note says so in every typed success, whatever evidence showed the take.
    const note = [TRIGGER_TAKEN_NOTE, draft].filter((one): one is string => one !== undefined).join('; ');

    logLine(
      dir,
      'send',
      who,
      `${seatName}: sent (unconfirmed) (drop ${String(body.length)} characters, typed, ${taken ? TRIGGER_TAKEN_NOTE : result.evidence === 'transcript' ? 'the transcript shows the drop read' : `herdr status ${submittedStatus}`}${draft === undefined ? '' : `; ${draft}`})`,
      host.now(),
    );
    appendHistory(team.project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'sent (unconfirmed)',
      note,
      ms: Date.now() - startedAt,
      via: 'typed',
      failed: request.failed,
    });
    return {
      v: 1,
      ok: true,
      id: msgId,
      seat: seatName,
      outcome: 'delivered',
      status: submittedStatus,
      ...(taken ? { evidence: 'taken' as const } : {}),
      ...(draft === undefined ? {} : { draft }),
      drop_path: dropPath,
    };
  } catch {
    return recordUnreachable(`delivery interrupted before completion; the drop file is at ${dropPath}`);
  } finally {
    lock?.release();
  }
}

async function executeSocketSend(
  dir: string,
  root: string,
  who: string,
  from: string,
  team: TeamFile,
  seatName: string,
  body: string,
  msgId: string,
  timeoutS: number,
  waitMs: number,
  pollMs: number,
  host: DaemonHost,
  alive: (pid: number) => boolean,
  /** The address as written, when it was a form: every history line carries it beside the seat. */
  sentAs: Pick<HistoryEntry, 'spec' | 'resolved' | 'from_team'>,
  /** The sender's registry id, when the request carries one: the header names the sender from
   *  it (src/comms/identity.ts), never from a name the caller hands in. */
  fromId: string | null = null,
  /** True for a person-pane seat: no reply line and no read hint. */
  personPane = false,
  /** The verified admission rule, when the caller has one. Empty leaves the header without a rule. */
  rule = '',
): Promise<DaemonSendResponse> {
  // While SOCKET_SEND is off, the daemon serves no waited send: the frame the reply would ride
  // is one this build does not write, and a caller asking for one anyway — an older CLI — is
  // refused here rather than dialed. Nothing is written, nothing is locked, and no history
  // line is appended: the daemon did not touch the seat.
  // A waited send rides the socket, so it is served only for a receiver whose launch declares
  // `crossSessionInbound: accept`: what the receiving CLI needs to take the frame is always
  // required. A seat this build launched (its generated settings file is on the line) is
  // authorized by that launch; an explicit team-file `hold` or `refuse` still opts out, and a
  // launch this build did not write still needs the team file's `inbound: accept`. A receiver
  // whose box held a frame keeps the socket out until its declaration is re-confirmed.
  const receiver = team.seats.find((seat) => seat.name === seatName);
  const inbound = declaredInboundOf({
    dir,
    root,
    session: team.session,
    seat: seatName,
    ...(receiver?.launch !== undefined ? { launch: receiver.launch } : {}),
  });
  // The Claude adapter §1: a waited send on an E7b-active root rides no socket; a stamped send
  // waits on its settlement in the caller instead (it never dials the daemon).
  if (socketSuppressed(root, host.home)) {
    return {
      v: 1,
      ok: false,
      id: msgId,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: the socket is ${SOCKET_OFF_ON_ACTIVE}; nothing was sent`,
    };
  }
  if (!SOCKET_SEND || !socketEligible(receiver?.inbound, inbound)) {
    const why = SOCKET_SEND ? socketSkipReason(receiver?.inbound, inbound) : 'this build does not carry it';
    return {
      v: 1,
      ok: false,
      id: msgId,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: --wait needs the native leg (team route + your own SendMessage), and ${why}; nothing was sent`,
    };
  }
  const heldStanding = socketHeldReason(readHeldSocket(heldSocketPath(dir, team.session, seatName)), inbound);
  if (heldStanding !== null) {
    return {
      v: 1,
      ok: false,
      id: msgId,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: ${heldStanding}; nothing was sent`,
    };
  }
  // Send to outcome is measured from here: the socket send and, for --wait, the reply's wait.
  const startedAt = Date.now();
  // The reader line names the record's own id: `team reply <id>` answers and marks it read,
  // `team ack <id>` marks it read with no answer, and either is the receiving seat's own signed
  // act (ADR D3). It addresses the record, so no sending team is needed for it. A person-pane
  // seat has no reader line at all: a person answers in their own client.
  // No caller attestation exists yet: the frame names the claim the daemon was asked to deliver
  // for and marks it attributed, so the receiving seat never reads the displayed name as proof.
  // The mark is its own line; the display header and the body follow in their usual order.
  const dropDir = seatMailDirIn(dir, team.session, seatName);
  const existingIds = existingRecordIdsIn(dropDir);
  const compact = receiver?.compactDelivery === true;
  let content = attributedBody(body, from, {
    home: host.home,
    root,
    fromId,
    ...(rule === '' ? {} : { rule }),
    at: host.now(),
    compact: false,
  });
  const reply = personPane
    ? null
    : compact
      ? compactReaderLine(msgId, existingIds)
      : readerLine(msgId, existingIds);
  const fits = Buffer.byteLength(content, 'utf8') <= RUNTIME_WAKE_MAX;
  // rfc-event-comms §3 (E6): the body rides only when this leg holds the message's exposure claim.
  const socketExposure = fits ? exposeBody({ dropDir, root, session: team.session, seat: seatName, msgId }, 'socket', host.home) : null;
  const pointerOnly = socketExposure?.kind === 'pointer';
  const bodyIncluded = fits && !pointerOnly;
  if (!fits) content = `${content.split('\n')[0]}\n\nBody too long for this wake; read it with: team drops --read.`;
  else if (pointerOnly) content = `${content.split('\n')[0]}\n\n${exposurePointer(msgId, null)}`;
  // E7b: a stamped record's copy carries its delivery number, taken durably before the frame.
  if (bodyIncluded && recordStampAt(dropDir, msgId) !== false) {
    const n = takeCopyNumber(dropDir, msgId, 'socket');
    if (n === null) {
      return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'refused', detail: `${seatName}: the delivery history could not be written; nothing was sent` };
    }
    content = wrapCopy(content, msgId, n, copySender(from, { home: host.home, root, fromId }));
  }
  // The reader line rides with the body too: a seat handed the whole body still needs the id
  // to answer it on its thread.
  const frame = frameFor(content, msgId, reply);
  if (frame.length > FRAME_LIMIT) {
    return {
      v: 1,
      ok: false,
      id: msgId,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: the message is too large for this channel: the frame is ${String(frame.length)} characters and the socket's measured limit is ${String(FRAME_LIMIT)}; nothing was sent`,
    };
  }

  const found = await findSeatAgent(host, team.session, seatName);
  if (!found.ok) {
    if (found.kind === 'refused') {
      return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'refused', detail: found.reason };
    }
    appendHistory(team.project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'unreachable',
      ms: Date.now() - startedAt,
    });
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail: found.reason };
  }

  const processes = await host.processInfo(team.session, found.pane);
  if (processes === null) {
    appendHistory(team.project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'unreachable',
      ms: Date.now() - startedAt,
    });
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail: "the pane's processes could not be read" };
  }
  const sockets = seatSocketDirs(host.home, root, team.session, seatName, host.socketsDir);
  const socketPath = socketOfProcesses(processes, sockets);
  if (socketPath === null) {
    const detail = `no cross-session socket was found for its pane's processes (looked in ${sockets.join(', ')})`;
    appendHistory(team.project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'unreachable',
      ms: Date.now() - startedAt,
    });
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail };
  }
  // A session started before its launcher's declaration was in force would hold the frame; the
  // socket's age answers whether the setting the file declares is the one the session runs with.
  const staleInbound = inboundStaleReason(inbound, socketPath);
  if (staleInbound !== null) {
    return {
      v: 1,
      ok: false,
      id: msgId,
      seat: seatName,
      outcome: 'refused',
      detail: `${seatName}: ${staleInbound}; nothing was sent`,
    };
  }

  const lock = await acquireSeatLockWithRetry(
    dir,
    team.session,
    seatName,
    waitMs,
    pollMs,
    (ms) => host.native.wait(ms),
    alive,
  );
  if (!lock.ok) {
    const detail = `another command holds the seat (${holderText(lock)})`;
    appendHistory(team.project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...sentAs,
      body,
      id: msgId,
      outcome: 'held',
      ms: Date.now() - startedAt,
    });
    return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'held', detail };
  }

  try {
    const opened = await openReplyListener(dirname(socketPath), process.pid);
    if (!opened.ok) {
      return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'refused', detail: `${seatName}: ${opened.reason}` };
    }
    const listener = opened.listener;
    try {
      // The Claude adapter §1, at the dial itself: the floor may have been activated while this
      // send waited for the seat lock or set up its reply listener.
      if (socketSuppressed(root, host.home)) {
        return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'refused', detail: `${seatName}: the socket is ${SOCKET_OFF_ON_ACTIVE}; nothing was sent` };
      }
      const taken = await host.deliver(socketPath, frame);
      if (!taken.ok) {
        appendHistory(team.project, root, host.home, {
          ts: host.now().toISOString(),
          from,
          to: seatName,
          ...sentAs,
          body,
          id: msgId,
          outcome: 'unreachable',
          ms: Date.now() - startedAt,
          via: 'socket',
        });
        return { v: 1, ok: false, id: msgId, seat: seatName, outcome: 'unreachable', detail: taken.reason };
      }
      if (bodyIncluded) {
        const delivered = { dropDir, id: msgId, root, session: team.session, seat: seatName, home: host.home, via: 'socket' };
        if (socketExposure?.kind === 'expose') socketExposure.settle('yes', (owner) => recordDeliveredBody({ ...delivered, owner }));
        else recordDeliveredBody(delivered);
      }
      logLine(dir, 'send', who, `${seatName}: sent on the socket (${String(frame.length)} characters)`, host.now());
      const outcome = await listener.wait(timeoutS * 1000);
      if (outcome.kind === 'answered') {
        const read = readReply(outcome.line);
        logLine(dir, 'send', who, `${seatName}: answered (reply ${String(read.reply.length)} characters)`, host.now());
        appendHistory(team.project, root, host.home, {
          ts: host.now().toISOString(),
          from,
          to: seatName,
          ...sentAs,
          body,
          id: msgId,
          outcome: 'answered',
          ms: Date.now() - startedAt,
          via: 'socket',
        });
        return { v: 1, ok: true, id: msgId, seat: seatName, outcome: 'answered', reply: read.reply, reply_id: read.msg_id };
      }
      logLine(dir, 'send', who, `${seatName}: timeout (sent, no reply within ${String(timeoutS)}s)`, host.now());
      appendHistory(team.project, root, host.home, {
        ts: host.now().toISOString(),
        from,
        to: seatName,
        ...sentAs,
        body,
        id: msgId,
        outcome: 'timeout',
        ms: Date.now() - startedAt,
        via: 'socket',
      });
      return {
        v: 1,
        ok: false,
        id: msgId,
        seat: seatName,
        outcome: 'timeout',
        detail: `sent, no reply within ${String(timeoutS)}s; a seat which does not accept messages from other sessions holds the frame until a person lets it through`,
      };
    } finally {
      listener.close();
    }
  } finally {
    lock.release();
  }
}
