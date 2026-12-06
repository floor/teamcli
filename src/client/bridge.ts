// `team client bridge`: the way back from a team to an external client, with no seat in the path.
//
// A seat's reply lands in the client's inbox folder and stops there: a folder wakes nobody. This job
// runs under the client's own grant and key, follows that inbox with the ordinary signed read, and
// hands each new reply to one configured sink (src/client/bridge-sink.ts).
//
// What it promises:
// - One post per reply. The state file records the reply about to go out before it goes, so a
//   restart knows what may have left. A sink that dedupes gets it again under the same nonce; on one
//   that cannot, the reply is held as `in doubt` and never posted a second time.
// - No flood on a first run. With no state it starts at the newest reply and posts nothing older,
//   unless `--from <id>` names where to continue.
// - No reply skipped by ordering. A reply's time is taken before its write lock, so one can land
//   just behind a newer one. Each read starts a little behind the cursor and skips what it has seen.
// - Logs carry ids and states. Never a body, a URL or a secret.
//
// It writes no read receipt: a sink accepting a message is not the client reading it.

import { closeSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readArgs, type Args } from '../args.ts';
import { mkdirSync, openSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import type { Io } from '../io.ts';
import { writeAtomic } from '../state.ts';
import { readBridgeSink, type BridgeSink, type SinkDeps, type SinkOutcome } from './bridge-sink.ts';
import { bridgeNonce, canonicalInboxTime, framedReplyBody, signInboxRecord } from './bridge-wire.ts';
import { clientInboxFolder, runClientMessages } from './inbox.ts';
import { clientPaneGuard } from './pane-guard.ts';
import { readClientGrantFile, readClientPrivateKey, resolveEntityCoordinator } from './records.ts';

const PAGE = 50;
const WINDOW_MAX = 256;
const DOUBTS_MAX = 100;
/** How far behind the newest reply each read starts: longer than a reply's wait for its locks. */
const OVERLAP_MS = 120_000;
const POLL_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;
/** The signed read runs at least this often even when the folder has not changed, so a revoked or
 *  expired grant is noticed. */
const FULL_READ_MS = 60_000;
const PING_RETRY_MS = 900_000;

/** One reply as the bridge reads it; `firstLine` is who wrote it and the start of what it says. */
export type BridgeRow = { id: string; sent: string; body: string; firstLine?: string };
export type BridgePage =
  | { ok: true; rows: BridgeRow[]; refused: string[] }
  | { ok: false; code: string; why: string };

type Mark = { id: string; at: string };

export type BridgeState = {
  format: 1;
  client: string;
  /** The last reply the sink accepted. */
  cursor: Mark | null;
  /** The replies already handled, oldest first: what a read behind the cursor skips. */
  window: Mark[];
  /** The reply being posted right now; set before the post, cleared after its outcome is saved. */
  pending: Mark | null;
  /** Replies the sink may or may not have received. They stay readable in the inbox. */
  doubts: string[];
  ping: { at: string; detail: string } | null;
  ping_failed_at: string | null;
  started_at: string;
};

export type BridgeContext = {
  clientId: string;
  keyId: string;
  privatePem: string;
  sink: BridgeSink;
  stateDir: string;
  read(since: string | null, limit: number): BridgePage;
  /** A cheap change marker for the inbox folder, or null when it cannot be read. */
  stamp(): number | null;
  now(): Date;
  log(line: string): void;
};

export type BridgeRunOptions = {
  from?: string;
  once?: boolean;
  ping?: boolean;
  sleep?: (ms: number) => Promise<void>;
  stopped?: () => boolean;
};

const statePath = (dir: string): string => join(dir, 'state.json');
const lockPath = (dir: string): string => join(dir, 'lock');

const byTime = (a: Mark, b: Mark): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function isMark(value: unknown): value is Mark {
  const mark = value as Mark | null;
  return typeof mark === 'object' && mark !== null && typeof mark.id === 'string' && typeof mark.at === 'string';
}

/** The saved state, null when none exists, or a refusal: a damaged state is never restarted from
 *  scratch, because that would either flood the client or skip what it has not had. */
export function readBridgeState(dir: string): { ok: true; state: BridgeState | null } | { ok: false; why: string } {
  let text: string;
  try {
    text = readFileSync(statePath(dir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, state: null };
    return { ok: false, why: `the bridge state "${statePath(dir)}" cannot be read` };
  }
  const damaged = { ok: false as const, why: `the bridge state "${statePath(dir)}" is damaged; it is left as it is, and the owner checks it` };
  let parsed: BridgeState;
  try {
    parsed = JSON.parse(text) as BridgeState;
  } catch {
    return damaged;
  }
  if (
    parsed === null || typeof parsed !== 'object' || parsed.format !== 1 || typeof parsed.client !== 'string' ||
    !(parsed.cursor === null || isMark(parsed.cursor)) || !(parsed.pending === null || isMark(parsed.pending)) ||
    !Array.isArray(parsed.window) || !parsed.window.every(isMark) ||
    !Array.isArray(parsed.doubts) || !parsed.doubts.every((id) => typeof id === 'string')
  ) {
    return damaged;
  }
  return { ok: true, state: parsed };
}

function saveState(dir: string, state: BridgeState): void {
  writeAtomic(statePath(dir), `${JSON.stringify(state, null, 2)}\n`);
}

function remember(state: BridgeState, mark: Mark): void {
  state.window = [...state.window.filter((entry) => entry.id !== mark.id), mark].sort(byTime).slice(-WINDOW_MAX);
}

/** Where a read starts: the newest handled reply at least the overlap older than the newest one, or
 *  the oldest still remembered. Null only while nothing has been handled. */
export function readFloor(window: readonly Mark[]): string | null {
  const newest = window[window.length - 1];
  if (newest === undefined) return null;
  const ms = Date.parse(newest.at);
  if (Number.isFinite(ms)) {
    const cutoff = new Date(ms - OVERLAP_MS).toISOString();
    for (let index = window.length - 1; index >= 0; index -= 1) {
      const entry = window[index] as Mark;
      if (entry.at <= cutoff) return entry.id;
    }
  }
  return (window[0] as Mark).id;
}

function logLine(context: BridgeContext, event: string, fields: Record<string, string | number> = {}): void {
  const tail = Object.entries(fields).map(([name, value]) => ` ${name}=${value}`).join('');
  context.log(`${context.now().toISOString()} client-bridge ${event} client=${context.clientId}${tail}\n`);
}

/** Every reply in the inbox as id and time, for the first run. Bodies are read and dropped. */
function allMarks(context: BridgeContext): { ok: true; marks: Mark[] } | { ok: false; code: string; why: string } {
  const marks: Mark[] = [];
  let since: string | null = null;
  for (;;) {
    const page = context.read(since, PAGE);
    if (!page.ok) return page;
    for (const row of page.rows) marks.push({ id: row.id, at: row.sent });
    const last = page.rows[page.rows.length - 1];
    if (last === undefined || page.rows.length < PAGE) return { ok: true, marks };
    since = last.id;
  }
}

/** The first run's state: the starting point is recorded and nothing is posted. */
function firstState(context: BridgeContext, from: string): { ok: true; state: BridgeState; skipped: number } | { ok: false; why: string } {
  const listed = allMarks(context);
  if (!listed.ok) return { ok: false, why: listed.why };
  const base: BridgeState = {
    format: 1,
    client: context.clientId,
    cursor: null,
    window: [],
    pending: null,
    doubts: [],
    ping: null,
    ping_failed_at: null,
    started_at: context.now().toISOString(),
  };
  if (from === 'latest') {
    const last = listed.marks[listed.marks.length - 1] ?? null;
    return { ok: true, state: { ...base, cursor: last, window: listed.marks.slice(-WINDOW_MAX) }, skipped: listed.marks.length };
  }
  const index = listed.marks.findIndex((mark) => mark.id === from);
  if (index >= 0) {
    const mark = listed.marks[index] as Mark;
    return { ok: true, state: { ...base, cursor: mark, window: listed.marks.slice(Math.max(0, index + 1 - WINDOW_MAX), index + 1) }, skipped: index + 1 };
  }
  // A reply already acknowledged is not listed, and can still be the place to continue from: the
  // read itself says whether the id is a verified reply of this inbox.
  const check = context.read(from, 1);
  if (!check.ok) return { ok: false, why: check.why };
  const mark = { id: from, at: '' };
  return { ok: true, state: { ...base, cursor: mark, window: [mark] }, skipped: 0 };
}

function pendingAfterRestart(context: BridgeContext, state: BridgeState): void {
  const pending = state.pending;
  if (pending === null) return;
  state.pending = null;
  if (context.sink.idempotent) {
    // Not remembered, so the pass posts it again; the far end keeps one row per nonce.
    logLine(context, 'resume', { id: pending.id, state: 'reposting-same-nonce' });
  } else {
    remember(state, pending);
    state.doubts = [...state.doubts.filter((id) => id !== pending.id), pending.id].slice(-DOUBTS_MAX);
    logLine(context, 'in-doubt', { id: pending.id, state: 'interrupted-during-post' });
  }
  saveState(context.stateDir, state);
}

async function postReply(context: BridgeContext, state: BridgeState, row: BridgeRow): Promise<SinkOutcome> {
  const mark = { id: row.id, at: row.sent };
  state.pending = mark;
  saveState(context.stateDir, state);
  const signed = signInboxRecord(
    {
      keyId: context.keyId,
      alias: context.sink.alias,
      createdAt: canonicalInboxTime(row.sent, context.now()),
      body: framedReplyBody(row),
      nonce: bridgeNonce(context.clientId, 'reply', row.id),
    },
    context.privatePem,
  );
  const outcome = await context.sink.post({ id: row.id, ...signed });
  state.pending = null;
  if (outcome.state === 'accepted') {
    remember(state, mark);
    if (state.cursor === null || byTime(state.cursor, mark) < 0) state.cursor = mark;
    state.doubts = state.doubts.filter((id) => id !== row.id);
    logLine(context, 'accepted', { id: row.id, sink: context.sink.kind, state: outcome.detail });
  } else if (outcome.state === 'unknown' && !context.sink.idempotent) {
    remember(state, mark);
    state.doubts = [...state.doubts.filter((id) => id !== row.id), row.id].slice(-DOUBTS_MAX);
    logLine(context, 'in-doubt', { id: row.id, sink: context.sink.kind, state: outcome.detail });
  } else {
    logLine(context, 'not-accepted', { id: row.id, sink: context.sink.kind, state: outcome.detail });
  }
  saveState(context.stateDir, state);
  return outcome;
}

type PassResult = { ok: true; posted: number } | { ok: false; kind: 'read' | 'sink'; code: string; why?: string };

/** One read of the inbox, posting what is new, oldest first. A sink that does not take a reply ends
 *  the pass with that reply still next, so the order holds. */
async function runPass(context: BridgeContext, state: BridgeState, noted: Set<string>): Promise<PassResult> {
  let since = readFloor(state.window);
  let posted = 0;
  for (;;) {
    const page = context.read(since, PAGE);
    if (!page.ok) return { ok: false, kind: 'read', code: page.code, why: page.why };
    for (const id of page.refused) {
      if (noted.has(id)) continue;
      noted.add(id);
      logLine(context, 'refused-record', { id });
    }
    const seen = new Set(state.window.map((entry) => entry.id));
    for (const row of page.rows) {
      if (seen.has(row.id)) continue;
      const outcome = await postReply(context, state, row);
      if (outcome.state === 'accepted') posted += 1;
      else if (outcome.state === 'rejected' || context.sink.idempotent) return { ok: false, kind: 'sink', code: outcome.detail };
    }
    const last = page.rows[page.rows.length - 1];
    if (last === undefined || page.rows.length < PAGE) return { ok: true, posted };
    since = last.id;
  }
}

/** The daily proof: a read just passed, so this exercises the key and the sink, and the state says
 *  when it last worked. The far end gets a line that says it needs no answer. */
async function maybePing(context: BridgeContext, state: BridgeState, force: boolean): Promise<boolean> {
  const hours = context.sink.pingHours;
  if (!force && hours === 0) return true;
  const now = context.now();
  if (!force) {
    const since = Date.parse(state.ping?.at ?? state.started_at);
    if (Number.isFinite(since) && now.getTime() - since < hours * 3_600_000) return true;
    const failed = state.ping_failed_at === null ? Number.NaN : Date.parse(state.ping_failed_at);
    if (Number.isFinite(failed) && now.getTime() - failed < PING_RETRY_MS) return true;
  }
  const at = now.toISOString();
  // Each ping has its own id: a nonce shared across a day would make the front drop the later ones
  // while this side read them as accepted.
  const id = `ping-${at}`;
  const signed = signInboxRecord(
    {
      keyId: context.keyId,
      alias: context.sink.alias,
      createdAt: at,
      body: `TeamCLI client bridge self-ping for ${context.clientId} at ${at}. A health check: it needs no answer.`,
      nonce: bridgeNonce(context.clientId, 'ping', id),
    },
    context.privatePem,
  );
  const outcome = await context.sink.post({ id, ...signed });
  if (outcome.state === 'accepted') {
    state.ping = { at, detail: outcome.detail };
    state.ping_failed_at = null;
    logLine(context, 'self-ping', { id, sink: context.sink.kind, state: outcome.detail });
  } else {
    state.ping_failed_at = at;
    logLine(context, 'self-ping-failed', { id, sink: context.sink.kind, state: outcome.detail });
  }
  saveState(context.stateDir, state);
  return outcome.state === 'accepted';
}

/** Runs the bridge: once, or until it is stopped. Exit 0 when the last pass worked, 1 otherwise. */
export async function runBridgeLoop(context: BridgeContext, options: BridgeRunOptions = {}): Promise<{ code: number; why?: string }> {
  const saved = readBridgeState(context.stateDir);
  if (!saved.ok) return { code: 1, why: saved.why };
  let state = saved.state;
  if (state !== null && state.client !== context.clientId) {
    return { code: 1, why: `the bridge state belongs to client "${state.client}", not "${context.clientId}"` };
  }
  if (state === null) {
    const first = firstState(context, options.from ?? 'latest');
    if (!first.ok) return { code: 1, why: first.why };
    state = first.state;
    saveState(context.stateDir, state);
    logLine(context, 'started', { cursor: state.cursor?.id ?? 'none', skipped: first.skipped });
  } else {
    // A service definition keeps its `--from` for every restart. The saved state wins, so the
    // option can never rewind a running bridge.
    if (options.from !== undefined) logLine(context, 'from-ignored', { state: 'already-started' });
    pendingAfterRestart(context, state);
    logLine(context, 'resumed', { cursor: state.cursor?.id ?? 'none' });
  }

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const stopped = options.stopped ?? (() => false);
  const noted = new Set<string>();
  let lastStamp: number | null = null;
  let lastFull = Number.NEGATIVE_INFINITY;
  let failures = 0;
  let lastProblem = '';
  let forcePing = options.ping === true;
  let code = 0;
  while (!stopped()) {
    const stamp = context.stamp();
    const nowMs = context.now().getTime();
    const due = failures > 0 || stamp === null || stamp !== lastStamp || nowMs - lastFull >= FULL_READ_MS;
    if (due) {
      const result = await runPass(context, state, noted);
      lastFull = nowMs;
      if (result.ok) {
        lastStamp = stamp;
        failures = 0;
        lastProblem = '';
        code = 0;
        const pinged = await maybePing(context, state, forcePing);
        // A ping asked for by name is the install's proof: its failure is the run's.
        if (forcePing && !pinged) code = 1;
        forcePing = false;
      } else {
        failures += 1;
        code = 1;
        const problem = `${result.kind}:${result.code}`;
        // One line per change of state, so a long outage does not fill the log.
        if (problem !== lastProblem) logLine(context, result.kind === 'read' ? 'read-refused' : 'sink-waiting', { state: result.code });
        lastProblem = problem;
        if (options.once) return { code, ...(result.why === undefined ? {} : { why: result.why }) };
      }
    }
    if (options.once) return { code };
    const delay = failures === 0 ? POLL_MS : Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS);
    await sleep(delay);
  }
  return { code };
}

// ---- the command ---------------------------------------------------------------------------

/** One signed read through the ordinary client path, as ids, times and bodies. */
function clientReader(grantFile: string, keyFile: string, io: Io, sources: { home: string; now(): Date }): BridgeContext['read'] {
  return (since, limit) => {
    let out = '';
    const quiet: Io = { ...io, stdout: (text) => { out += text; }, stderr: () => {} };
    const argv = ['--client', grantFile, '--key', keyFile, '--limit', String(limit), ...(since === null ? [] : ['--since', since]), '--json'];
    runClientMessages(readArgs(argv, ['client', 'key', 'since', 'ack', 'limit', 'request-id'], ['json', 'follow']), quiet, sources, true);
    type Doc = {
      rows?: { id: string; sent: string | null; status: string; body?: string; first_line?: string }[];
      error?: { code?: string; message?: string };
    };
    let doc: Doc;
    try {
      doc = JSON.parse(out) as Doc;
    } catch {
      return { ok: false, code: 'unreadable', why: 'the inbox read did not answer' };
    }
    if (doc.error !== undefined || doc.rows === undefined) {
      return { ok: false, code: doc.error?.code ?? 'unreadable', why: doc.error?.message ?? 'the inbox read did not answer' };
    }
    const rows: BridgeRow[] = [];
    const refused: string[] = [];
    for (const row of doc.rows) {
      if (row.status === 'shown' && typeof row.sent === 'string') {
        rows.push({ id: row.id, sent: row.sent, body: row.body ?? '', ...(typeof row.first_line === 'string' ? { firstLine: row.first_line } : {}) });
      }
      else if (row.status === 'refused') refused.push(row.id);
    }
    return { ok: true, rows, refused };
  };
}

/** The private state folder, created 0700 and never chmod'ed. */
function stateFolderProblem(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return `the bridge state folder "${dir}" is not a plain folder`;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return `the bridge state folder "${dir}" belongs to another user`;
    if ((stat.mode & 0o777) !== 0o700) return `the bridge state folder "${dir}" must be mode 700`;
    return null;
  } catch {
    return `the bridge state folder "${dir}" cannot be used`;
  }
}

/** One bridge per state folder. A lock whose process is gone is taken over. */
function takeLock(dir: string): { ok: true; release(): void } | { ok: false; why: string } {
  const path = lockPath(dir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return {
        ok: true,
        release() {
          try {
            if (readFileSync(path, 'utf8') === String(process.pid)) unlinkSync(path);
          } catch {
            // Already gone: nothing is held.
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, why: `the bridge lock "${path}" cannot be written` };
    }
    let holder = Number.NaN;
    try {
      holder = Number(readFileSync(path, 'utf8'));
    } catch {
      continue;
    }
    let alive = false;
    if (Number.isInteger(holder) && holder > 0) {
      try {
        process.kill(holder, 0);
        alive = true;
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    }
    if (alive) return { ok: false, why: `another bridge (process ${holder}) already runs on this state folder` };
    try {
      unlinkSync(path);
    } catch {
      // Another start took it over first; the next attempt says so.
    }
  }
  return { ok: false, why: `the bridge lock "${path}" could not be taken` };
}

function printStatus(args: Args, io: Io): number {
  const json = args.flags.has('json');
  const dir = resolve(io.cwd, args.values.state as string);
  const read = readBridgeState(dir);
  if (!read.ok) {
    io.stderr(`team client bridge: ${read.why}\n`);
    return 1; // exit: client.bridge.status-unreadable
  }
  const state = read.state;
  if (state === null) {
    if (json) io.stdout(`${JSON.stringify({ format: 1, status: 'not-started' })}\n`);
    else io.stdout('bridge: not started\n');
    return 0; // exit: client.bridge.not-started
  }
  const view = {
    format: 1,
    status: 'started',
    client: state.client,
    started_at: state.started_at,
    last_accepted: state.cursor,
    posting: state.pending?.id ?? null,
    in_doubt: state.doubts,
    last_self_ping: state.ping,
    self_ping_failed_at: state.ping_failed_at,
  };
  if (json) {
    io.stdout(`${JSON.stringify(view)}\n`);
  } else {
    io.stdout(
      `bridge: ${state.client}\n` +
      `last accepted by the sink: ${state.cursor === null ? 'none' : `${state.cursor.id} (${state.cursor.at || 'time not recorded'})`}\n` +
      `in doubt: ${state.doubts.length === 0 ? 'none' : state.doubts.join(', ')}\n` +
      `last self-ping: ${state.ping === null ? 'none yet' : `${state.ping.at} (${state.ping.detail})`}\n` +
      'accepted means the sink took it, not that the client has read it\n',
    );
  }
  return 0; // exit: client.bridge.status
}

export type BridgeCommandDeps = SinkDeps & { sleep?: (ms: number) => Promise<void>; stopped?: () => boolean; now?: () => Date };

/** `team client bridge`: the invocation, its refusals, and the run. */
export async function runClientBridge(args: Args, io: Io, home: string, deps: BridgeCommandDeps = {}): Promise<number> {
  const usage = (why: string): number => {
    io.stderr(`team client bridge: ${why}\n`);
    return 2; // exit: client.bridge.usage
  };
  const refused = (why: string): number => {
    io.stderr(`team client bridge: refused: ${why}\n`);
    return 1; // exit: client.bridge.refused
  };
  if (args.error !== undefined) return usage(args.error);
  if (args.rest.length > 1) return usage(`unexpected "${args.rest[1]}"`);
  if (args.values.state === undefined) return usage('--state <dir> is required');
  if (args.flags.has('status')) return printStatus(args, io);
  // The authority here is the client's own grant and key; a general grant does not stand in for them.
  if (io.general !== undefined) return refused('a bridge runs on a client grant and its key, never through a general grant');
  const grantFile = args.values.client;
  const keyArg = args.values.key;
  const sinkFile = args.values.sink;
  if (grantFile === undefined || keyArg === undefined || sinkFile === undefined) {
    return usage('--client <grant-file>, --key <key-file> and --sink <sink.json> are required');
  }
  // Judged before the grant or the key is opened: a seat never runs a client's key.
  const pane = clientPaneGuard(io);
  if (!pane.ok) return refused(pane.why);

  const grantPath = resolve(io.cwd, grantFile);
  const keyPath = resolve(io.cwd, keyArg);
  const now = deps.now ?? (() => new Date());
  const grant = readClientGrantFile(home, grantPath);
  if (!grant.ok) return refused(grant.why);
  if (!grant.grant.allowedOps.includes('messages')) {
    return refused(`the grant ${grant.grant.grantId} does not admit reading the inbox; the owner issues one with --inbox`);
  }
  const key = readClientPrivateKey(home, keyPath);
  if (!key.ok) return refused(key.why);
  if (key.publicKey !== grant.grant.publicKey) return refused(`the key file is not the key the grant ${grant.grant.grantId} names`);
  const sink = readBridgeSink(resolve(io.cwd, sinkFile), deps);
  if (!sink.ok) return refused(sink.why);

  const stateDir = resolve(io.cwd, args.values.state);
  const problem = stateFolderProblem(stateDir);
  if (problem !== null) return refused(problem);
  const lock = takeLock(stateDir);
  if (!lock.ok) return refused(lock.why);

  const bound = resolveEntityCoordinator(home, grant.grant.entity, {
    seat: grant.grant.recipientSeat,
    clientId: grant.grant.clientId,
    teamId: grant.grant.teamId,
    ...(grant.grant.team !== undefined ? { team: grant.grant.team } : {}),
  });
  const inbox = bound.ok ? clientInboxFolder(bound.coordinator.teamRoot, bound.coordinator.session, grant.grant.clientId) : null;
  const context: BridgeContext = {
    clientId: grant.grant.clientId,
    keyId: key.keyId,
    privatePem: key.privatePem,
    sink: sink.sink,
    stateDir,
    read: clientReader(grantPath, keyPath, io, { home, now }),
    stamp: () => {
      if (inbox === null) return null;
      try {
        return statSync(inbox).mtimeMs;
      } catch {
        return null;
      }
    },
    now,
    log: (line) => io.stdout(line),
  };

  let stop = false;
  let wake: (() => void) | null = null;
  const onSignal = (): void => {
    stop = true;
    wake?.();
  };
  const once = args.flags.has('once');
  if (!once) {
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    wake = () => {
      clearTimeout(timer);
      done();
    };
  }));
  try {
    const result = await runBridgeLoop(context, {
      once,
      ping: args.flags.has('ping'),
      sleep,
      stopped: () => stop || deps.stopped?.() === true,
      ...(args.values.from === undefined ? {} : { from: args.values.from }),
    });
    if (result.why !== undefined) io.stderr(`team client bridge: ${result.why}\n`);
    if (result.code !== 0) return 1; // exit: client.bridge.failed
    return 0; // exit: client.bridge.done
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    lock.release();
  }
}
