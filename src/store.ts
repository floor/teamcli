// The live state, in one SQLite file: seats, their waiting messages, their turns, and the events.
// It holds no settings: those are the YAML files of config.ts. Only the daemon writes here.
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { systemClock, type Clock } from './deadlines.ts';

export const EVENTS_RETENTION_MS = 30 * 86_400_000;
export const EPISODES_RETENTION_MS = 90 * 86_400_000;

export interface WebhookRetryRow {
  client: string;
  attempts: number;
  nextAt: number;
}

export type SeatState = 'stopped' | 'starting' | 'idle' | 'working' | 'blocked' | 'out of quota' | 'failed';
export type Outcome = 'done' | 'cut' | 'quota' | 'login' | 'model' | 'error';

export interface SeatRow {
  team: string;
  seat: string;
  state: SeatState;
  since: number;
  reason: string | null;
  /** The CLI's conversation id, once the CLI confirmed it. Null: the next turn starts a new one. */
  conversation: string | null;
  /** The hash of the brief that conversation was started with. */
  brief: string | null;
  /** Turns that broke in a row. */
  errors: number;
  /** A restart asked for while a turn runs: it happens when the turn ends. */
  pending: 'restart' | 'fresh' | null;
  /** What the last lab left behind, for the first turn on a new one. */
  handover: string | null;
  /** The hash of a changed brief already sent to the running conversation, as a message. */
  told: string | null;
}

export interface ConversationBinding {
  cli: string;
  /** Normalized launch path (preserving symlink/alias path). */
  cwd: string;
  /** Canonical realpath of the launch folder. */
  realpath: string;
}

export interface SeatConversationBinding extends ConversationBinding {
  conversation: string;
}

export interface TurnBinding extends ConversationBinding {
  resumed: boolean;
}

export interface ContextReading {
  used: number;
  limit: number;
  at: number;
}

export interface SeatContextRow extends ContextReading {
  conversation: string | null;
}

export interface TerminalHookRow {
  turn: number;
  proven: boolean;
  state: string | null;
  event: string | null;
  detail: string | null;
  seq: number;
  at: number;
}

export interface TurnRow {
  id: number;
  team: string;
  seat: string;
  pid: number | null;
  start: string | null;
  lab: string;
  cli: string;
  /** Who paid for it: a limit belongs to the account, not to the seat. */
  account: string;
  /** The hash of the brief this turn ran with. */
  brief: string;
  model: string | null;
  outcome: Outcome | null;
  tokens: number;
  text: string;
  began: number;
  /** When the CLI confirmed the turn. Null: it has not answered yet. */
  started: number | null;
  ended: number | null;
}

export interface MessageRow {
  /** TalkyAI's id when it came through TalkyAI, so a message fetched twice is stored once. */
  id: string;
  team: string;
  seat: string;
  sender: string;
  text: string;
  at: number;
  turn: number | null;
  /** `notice`: information that asks for no answer, such as an alarm. */
  kind: 'message' | 'notice' | 'owner';
  /** 1: the sender expects an answer, and gets the turn's last text if the seat sends none. */
  task: number;
  replyTo: string | null;
  /** 1 once a turn has answered it, or the seat has written to its sender. */
  done: number;
  answered: number;
}

export interface UsageRow {
  account: string;
  window: string;
  day: string;
  /** The share used, from 0 to 1. */
  used: number | null;
  resets: number | null;
  at: number;
  warned: number;
}

export interface LimitRow {
  account: string;
  since: number;
  resets: number | null;
  reason: string;
}

export interface EpisodeRow {
  id: number;
  team: string;
  seat: string;
  state: string;
  reason: string;
  opened: number;
  closed: number | null;
  /** The lab it was moved to by itself. An episode moves a seat once. */
  swap: string | null;
  /** 1 once the lead heard that the new lab failed as well. */
  stuck: number;
}

/** An outside program: the commands and teams it may use, and where its events go. */
export interface ClientRow {
  name: string;
  entity: string;
  /** The hash of its token. */
  token: string;
  url: string | null;
  /** Sent with each event, so the receiver knows it is from TeamCLI. */
  secret: string;
  allow: string[];
  teams: string[];
  /** The last event it received. */
  sent: number;
  failing: string | null;
  failed: number | null;
  at: number;
}

export interface EventRow {
  id: number;
  at: number;
  type: string;
  team: string | null;
  seat: string | null;
  data: Record<string, unknown>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS seats (
  team TEXT NOT NULL, seat TEXT NOT NULL, state TEXT NOT NULL, since INTEGER NOT NULL, reason TEXT,
  conversation TEXT, brief TEXT, errors INTEGER NOT NULL DEFAULT 0, pending TEXT, handover TEXT, told TEXT, PRIMARY KEY (team, seat)
) STRICT;
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, seat TEXT NOT NULL, pid INTEGER, start TEXT,
  mark TEXT NOT NULL, lab TEXT NOT NULL, cli TEXT NOT NULL, account TEXT NOT NULL, brief TEXT NOT NULL, model TEXT, outcome TEXT, tokens INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL DEFAULT '', began INTEGER NOT NULL, started INTEGER, ended INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS turns_seat ON turns (team, seat, id);
CREATE INDEX IF NOT EXISTS turns_open ON turns (ended) WHERE ended IS NULL;
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, team TEXT NOT NULL, seat TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL,
  at INTEGER NOT NULL, turn INTEGER, done INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'message',
  task INTEGER NOT NULL DEFAULT 0, reply_to TEXT, answered INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS messages_waiting ON messages (team, seat, at) WHERE done = 0;
CREATE TABLE IF NOT EXISTS usage (
  account TEXT NOT NULL, window TEXT NOT NULL, day TEXT NOT NULL, used REAL, resets INTEGER, at INTEGER NOT NULL,
  warned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account, window, day)
) STRICT;
-- A recipe proved for one version of its CLI and one model id (design, section 8).
CREATE TABLE IF NOT EXISTS clients (
  name TEXT PRIMARY KEY, entity TEXT NOT NULL, token TEXT NOT NULL UNIQUE, url TEXT, secret TEXT NOT NULL,
  allow TEXT NOT NULL, teams TEXT NOT NULL, sent INTEGER NOT NULL, failing TEXT, failed INTEGER, at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS proofs (
  entity TEXT NOT NULL, lab TEXT NOT NULL, cli TEXT NOT NULL, version TEXT NOT NULL, model TEXT NOT NULL,
  reported INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (entity, lab)
) STRICT;
CREATE TABLE IF NOT EXISTS limits (
  account TEXT PRIMARY KEY, since INTEGER NOT NULL, resets INTEGER, reason TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, team TEXT NOT NULL, seat TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL,
  opened INTEGER NOT NULL, closed INTEGER, swap TEXT, stuck INTEGER NOT NULL DEFAULT 0
) STRICT;
-- A silent turn is an episode of its own: it may come on top of a seat's trouble.
CREATE UNIQUE INDEX IF NOT EXISTS episodes_open ON episodes (team, seat, state = 'silent') WHERE closed IS NULL;
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, team TEXT, seat TEXT, data TEXT NOT NULL
) STRICT;
-- Additive side tables for durable turn conversation bindings (safe under format 1 rollback).
CREATE TABLE IF NOT EXISTS conversation_bindings (
  team TEXT NOT NULL, seat TEXT NOT NULL, conversation TEXT NOT NULL,
  cli TEXT NOT NULL, cwd TEXT NOT NULL, realpath TEXT NOT NULL,
  PRIMARY KEY (team, seat)
) STRICT;
CREATE TABLE IF NOT EXISTS turn_bindings (
  turn INTEGER PRIMARY KEY, cli TEXT NOT NULL, cwd TEXT NOT NULL, realpath TEXT NOT NULL,
  resumed INTEGER NOT NULL DEFAULT 0
) STRICT;
-- Additive side table for actual CLI-reported context occupancy (safe under format 1 rollback).
CREATE TABLE IF NOT EXISTS seat_context (
  team TEXT NOT NULL, seat TEXT NOT NULL, conversation TEXT,
  used INTEGER NOT NULL, limit_tokens INTEGER NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (team, seat)
) STRICT;
-- Additive retention indexes and webhook retry state (safe under format 1 rollback).
CREATE INDEX IF NOT EXISTS turns_ended ON turns (team, ended) WHERE ended IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_at ON events (at);
CREATE INDEX IF NOT EXISTS messages_done_noturn ON messages (at) WHERE turn IS NULL AND done = 1;
CREATE INDEX IF NOT EXISTS episodes_closed ON episodes (closed) WHERE closed IS NOT NULL;
CREATE TABLE IF NOT EXISTS webhook_retries (
  client TEXT PRIMARY KEY, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL
) STRICT;
-- Additive side table for authenticated launch-scoped terminal hook state (safe under format 1 rollback).
CREATE TABLE IF NOT EXISTS terminal_hooks (
  turn INTEGER PRIMARY KEY, proven INTEGER NOT NULL DEFAULT 0,
  state TEXT, event TEXT, detail TEXT, seq INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0
) STRICT;
`;

type RawEvent = Omit<EventRow, 'data'> & { data: string };

const VERSION = 1;
const TURN = 'id, team, seat, pid, start, lab, cli, account, brief, model, outcome, tokens, text, began, started, ended';
const MESSAGE = 'id, team, seat, sender, text, at, turn, kind, task, reply_to AS replyTo, done, answered';

/**
 * A message's short id: the last 8 characters. Its id is a UUIDv7, whose first characters are
 * a timestamp, the same for every message of the same minute; the end is random.
 */
export const shortId = (id: string): string => id.slice(-8);

export interface ProofRow {
  entity: string;
  lab: string;
  cli: string;
  version: string;
  model: string;
  /** 1: the CLI reported the model, and it matched. 0: it reports none, and only the made-up id was refused. */
  reported: number;
  at: number;
}

export const hash = (mark: string): string => new Bun.CryptoHasher('sha256').update(mark).digest('hex');

export class Store {
  readonly #db: Database;
  readonly #clock: Pick<Clock, 'now'>;
  readonly #listeners: ((event: EventRow) => void)[] = [];
  readonly #turnListeners: ((kind: 'begin' | 'end', turn: TurnRow) => void)[] = [];
  readonly #removalListeners: ((team: string, seat: string) => void)[] = [];
  readonly #clientListeners: ((kind: 'add' | 'remove', name: string) => void)[] = [];
  readonly #retentionListeners: ((earliestAt: number) => void)[] = [];
  #txDepth = 0;
  readonly #pendingEvents: EventRow[] = [];
  #pendingRetention: number | null = null;

  /** Calls `listener` with each committed event. Returns an unsubscribe function. */
  listen(listener: (event: EventRow) => void): () => void {
    this.#listeners.push(listener);
    return () => {
      const at = this.#listeners.indexOf(listener);
      if (at !== -1) this.#listeners.splice(at, 1);
    };
  }

  /** Calls `listener` when a turn begins or ends, after the transaction commits. */
  listenTurns(listener: (kind: 'begin' | 'end', turn: TurnRow) => void): () => void {
    this.#turnListeners.push(listener);
    return () => {
      const at = this.#turnListeners.indexOf(listener);
      if (at !== -1) this.#turnListeners.splice(at, 1);
    };
  }

  /** Calls `listener` when a seat (and its waiting messages) is removed, after commit. */
  listenSeatRemoved(listener: (team: string, seat: string) => void): () => void {
    this.#removalListeners.push(listener);
    return () => {
      const at = this.#removalListeners.indexOf(listener);
      if (at !== -1) this.#removalListeners.splice(at, 1);
    };
  }

  /** Calls `listener` when a webhook/API client is added or removed. */
  listenClients(listener: (kind: 'add' | 'remove', name: string) => void): () => void {
    this.#clientListeners.push(listener);
    return () => {
      const at = this.#clientListeners.indexOf(listener);
      if (at !== -1) this.#clientListeners.splice(at, 1);
    };
  }

  /** Calls `listener` with an upper bound on when a newly persisted prunable record expires. */
  listenRetention(listener: (expiresAt: number) => void): () => void {
    this.#retentionListeners.push(listener);
    return () => {
      const at = this.#retentionListeners.indexOf(listener);
      if (at !== -1) this.#retentionListeners.splice(at, 1);
    };
  }

  #notifyRetention(expiresAt: number): void {
    for (const listener of [...this.#retentionListeners]) listener(expiresAt);
  }

  /** Active subscription counts (for observability and leak checks). */
  get listenerCounts(): { events: number; turns: number; removals: number } {
    return {
      events: this.#listeners.length,
      turns: this.#turnListeners.length,
      removals: this.#removalListeners.length,
    };
  }

  constructor(file: string, options: { clock?: Pick<Clock, 'now'> } = {}) {
    this.#clock = options.clock ?? systemClock;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new Database(file, { create: true, strict: true });
    this.#db.run('PRAGMA journal_mode = WAL');
    this.#db.run('PRAGMA synchronous = FULL');
    const { user_version: found } = this.#db.query<{ user_version: number }, []>('PRAGMA user_version').get()!;
    if (found > VERSION) throw new Error(`${file} was written by a newer TeamCLI (format ${found}, this one reads ${VERSION})`);
    this.#db.run(SCHEMA);
    this.#db.run(`PRAGMA user_version = ${VERSION}`);
  }

  close(): void {
    this.#db.close();
  }

  /** Runs `work` whole or not at all; event listeners fire only after the outermost commit. */
  atomic<T>(work: () => T): T {
    const mark = this.#pendingEvents.length;
    const prevRetention = this.#pendingRetention;
    this.#txDepth += 1;
    let committed = false;
    try {
      const result = this.#db.transaction(work)();
      committed = true;
      return result;
    } finally {
      this.#txDepth -= 1;
      if (!committed) {
        this.#pendingEvents.length = mark;
        this.#pendingRetention = prevRetention;
      } else if (this.#txDepth === 0) {
        const batch = this.#pendingEvents.splice(0);
        const retention = this.#pendingRetention;
        this.#pendingRetention = null;
        for (const event of batch) {
          for (const listener of [...this.#listeners]) listener(event);
        }
        if (retention !== null) this.#notifyRetention(retention);
      }
    }
  }

  // Seats

  seat(team: string, seat: string): SeatRow | null {
    return this.#db.query<SeatRow, [string, string]>('SELECT * FROM seats WHERE team = ? AND seat = ?').get(team, seat);
  }

  addSeat(team: string, seat: string): SeatRow {
    this.#db.query('INSERT OR IGNORE INTO seats (team, seat, state, since) VALUES (?, ?, ?, ?)').run(team, seat, 'stopped', this.#clock.now());
    return this.seat(team, seat)!;
  }

  /** Forgets a seat and what waits for it. Its turns stay until they are too old. */
  removeSeat(team: string, seat: string): void {
    const now = this.#clock.now();
    this.atomic(() => {
      this.#db.query('DELETE FROM seats WHERE team = ? AND seat = ?').run(team, seat);
      this.#db.query('DELETE FROM conversation_bindings WHERE team = ? AND seat = ?').run(team, seat);
      this.#db.query('DELETE FROM seat_context WHERE team = ? AND seat = ?').run(team, seat);
      this.#db.query('DELETE FROM messages WHERE team = ? AND seat = ? AND done = 0').run(team, seat);
      this.#db.query('UPDATE episodes SET closed = ? WHERE team = ? AND seat = ? AND closed IS NULL').run(now, team, seat);
    });
    for (const listener of [...this.#removalListeners]) listener(team, seat);
    this.#notifyRetention(now + EPISODES_RETENTION_MS + 1);
  }

  /** `resets`: when the limit that stops it ends, for the event. */
  setState(team: string, seat: string, state: SeatState, reason: string | null = null, resets: number | null = null): void {
    const before = this.seat(team, seat);
    if (before === null || (before.state === state && before.reason === reason)) return;
    const since = before.state === state ? before.since : this.#clock.now();
    this.#db.query('UPDATE seats SET state = ?, since = ?, reason = ? WHERE team = ? AND seat = ?').run(state, since, reason, team, seat);
    this.event('seat.state', team, seat, {
      from: before.state, to: state, ...(reason ? { reason } : {}), ...(resets === null ? {} : { resetsAt: new Date(resets).toISOString() }),
    });
  }

  conversationBinding(team: string, seat: string): SeatConversationBinding | null {
    return this.#db.query<SeatConversationBinding, [string, string]>(
      'SELECT conversation, cli, cwd, realpath FROM conversation_bindings WHERE team = ? AND seat = ?').get(team, seat);
  }

  setConversation(
    team: string, seat: string, conversation: string | null, brief: string | null,
    binding: ConversationBinding | null = null,
  ): void {
    this.atomic(() => {
      const { changes } = this.#db.query('UPDATE seats SET conversation = ?, brief = ? WHERE team = ? AND seat = ?')
        .run(conversation, brief, team, seat);
      if (changes === 0) return;
      if (conversation === null) {
        this.#db.query('UPDATE seats SET told = NULL WHERE team = ? AND seat = ?').run(team, seat);
        this.#db.query('DELETE FROM seat_context WHERE team = ? AND seat = ?').run(team, seat);
      }
      if (conversation === null || binding === null) {
        this.#db.query('DELETE FROM conversation_bindings WHERE team = ? AND seat = ?').run(team, seat);
      } else {
        this.#db.query(`INSERT OR REPLACE INTO conversation_bindings (team, seat, conversation, cli, cwd, realpath)
          VALUES (?, ?, ?, ?, ?, ?)`).run(team, seat, conversation, binding.cli, binding.cwd, binding.realpath);
      }
    });
  }

  seatContext(team: string, seat: string): SeatContextRow | null {
    const row = this.#db.query<{ conversation: string | null; used: number; limit_tokens: number; at: number }, [string, string]>(
      'SELECT conversation, used, limit_tokens, at FROM seat_context WHERE team = ? AND seat = ?').get(team, seat);
    return row === null ? null : { conversation: row.conversation, used: row.used, limit: row.limit_tokens, at: row.at };
  }

  setSeatContext(team: string, seat: string, conversation: string | null, context: ContextReading | null): void {
    if (context === null) {
      this.#db.query('DELETE FROM seat_context WHERE team = ? AND seat = ?').run(team, seat);
      return;
    }
    this.#db.query(`INSERT OR REPLACE INTO seat_context (team, seat, conversation, used, limit_tokens, at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(team, seat, conversation, context.used, context.limit, context.at);
  }

  setErrors(team: string, seat: string, errors: number): void {
    this.#db.query('UPDATE seats SET errors = ? WHERE team = ? AND seat = ?').run(errors, team, seat);
  }

  setPending(team: string, seat: string, pending: SeatRow['pending']): void {
    this.#db.query('UPDATE seats SET pending = ? WHERE team = ? AND seat = ?').run(pending, team, seat);
  }

  setTold(team: string, seat: string, told: string | null): void {
    this.#db.query('UPDATE seats SET told = ? WHERE team = ? AND seat = ?').run(told, team, seat);
  }

  setHandover(team: string, seat: string, handover: string | null): void {
    this.#db.query('UPDATE seats SET handover = ? WHERE team = ? AND seat = ?').run(handover, team, seat);
  }

  // Messages

  /** Queues a message. False when that id is queued already. */
  enqueue(message: {
    id?: string; team: string; seat: string; sender: string; text: string; at?: number;
    kind?: MessageRow['kind']; task?: boolean; replyTo?: string | null;
  }): { id: string; fresh: boolean } {
    const id = message.id ?? Bun.randomUUIDv7();
    const { changes } = this.#db.query(`INSERT OR IGNORE INTO messages (id, team, seat, sender, text, at, kind, task, reply_to)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, message.team, message.seat, message.sender, message.text, message.at ?? this.#clock.now(),
      message.kind ?? 'message', message.task ? 1 : 0, message.replyTo ?? null);
    return { id, fresh: changes > 0 };
  }

  message(id: string): MessageRow | null {
    return this.#db.query<MessageRow, [string]>(`SELECT ${MESSAGE} FROM messages WHERE id = ?`).get(id);
  }

  /** The messages of a seat whose id starts with `prefix`: the short form people see. */
  /** The messages whose id is `part`, or ends with it, as their short id does. Two at most. */
  messagesLike(team: string, seat: string | null, part: string): MessageRow[] {
    const plain = part.replaceAll('%', '').replaceAll('_', '');
    if (plain.length < 4) return [];
    return this.#db.query<MessageRow, [string, string, string, string]>(
      `SELECT ${MESSAGE} FROM messages WHERE team = ? AND (? = '' OR seat = ?) AND id LIKE '%' || ? ORDER BY at LIMIT 2`)
      .all(team, seat ?? '', seat ?? '', plain);
  }

  /** A seat's messages, newest last: the waiting ones, and with `all` the answered ones too. */
  inbox(team: string, seat: string, all: boolean, limit = 50): MessageRow[] {
    return this.#db.query<MessageRow, [string, string, number, number]>(
      `SELECT * FROM (SELECT ${MESSAGE} FROM messages WHERE team = ? AND seat = ? AND (done = 0 OR ?) ORDER BY at DESC, rowid DESC LIMIT ?) ORDER BY at`)
      .all(team, seat, all ? 1 : 0, limit);
  }

  proof(entity: string, lab: string): ProofRow | null {
    return this.#db.query<ProofRow, [string, string]>('SELECT entity, lab, cli, version, model, reported, at FROM proofs WHERE entity = ? AND lab = ?')
      .get(entity, lab);
  }

  setProof(proof: Omit<ProofRow, 'at'>): void {
    this.#db.query('INSERT OR REPLACE INTO proofs (entity, lab, cli, version, model, reported, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(proof.entity, proof.lab, proof.cli, proof.version, proof.model, proof.reported, this.#clock.now());
  }

  clearProof(entity: string, lab: string): void {
    this.#db.query('DELETE FROM proofs WHERE entity = ? AND lab = ?').run(entity, lab);
  }

  /** Earliest `ended` timestamp among finished turns of `team`, or null when none exist. */
  oldestEndedTurn(team: string): number | null {
    return this.#db.query<{ at: number | null }, [string]>(
      'SELECT MIN(ended) AS at FROM turns WHERE team = ? AND ended IS NOT NULL').get(team)?.at ?? null;
  }

  /** Earliest expiry timestamp across events, turn-less done messages, and closed episodes. */
  nextRecordExpiry(): number | null {
    const oldestEvent = this.#db.query<{ at: number | null }, []>('SELECT MIN(at) AS at FROM events').get()?.at ?? null;
    const oldestDoneMessage = this.#db.query<{ at: number | null }, []>(
      'SELECT MIN(at) AS at FROM messages WHERE turn IS NULL AND done = 1').get()?.at ?? null;
    const oldestClosedEpisode = this.#db.query<{ at: number | null }, []>(
      'SELECT MIN(closed) AS at FROM episodes WHERE closed IS NOT NULL').get()?.at ?? null;
    const candidates: number[] = [];
    if (oldestEvent !== null) candidates.push(oldestEvent + EVENTS_RETENTION_MS + 1);
    if (oldestDoneMessage !== null) candidates.push(oldestDoneMessage + EVENTS_RETENTION_MS + 1);
    if (oldestClosedEpisode !== null) candidates.push(oldestClosedEpisode + EPISODES_RETENTION_MS + 1);
    return candidates.length === 0 ? null : Math.min(...candidates);
  }

  /**
   * Forgets a team's turns that ended before `before`, with the messages they answered. Returns
   * them, so their files go too.
   */
  /** `drop` removes a turn's files first: a turn whose files stay keeps its row, and goes at a later tick. */
  pruneTurns(team: string, before: number, drop: (turn: { id: number; team: string; seat: string }) => boolean = () => true): { id: number; team: string; seat: string }[] {
    const old = this.#db.query<{ id: number; team: string; seat: string }, [string, number]>(
      'SELECT id, team, seat FROM turns WHERE team = ? AND ended IS NOT NULL AND ended < ?').all(team, before).filter(drop);
    this.#db.transaction(() => {
      for (const { id } of old) {
        this.#db.query('DELETE FROM messages WHERE turn = ? AND done = 1').run(id);
        this.#db.query('DELETE FROM turn_bindings WHERE turn = ?').run(id);
        this.#db.query('DELETE FROM terminal_hooks WHERE turn = ?').run(id);
        this.#db.query('DELETE FROM turns WHERE id = ?').run(id);
      }
    })();
    return old;
  }

  addClient(client: Omit<ClientRow, 'sent' | 'failing' | 'failed' | 'at'>): void {
    const last = this.#db.query<{ id: number | null }, []>('SELECT max(id) AS id FROM events').get()!.id ?? 0;
    this.#db.query('INSERT INTO clients (name, entity, token, url, secret, allow, teams, sent, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(client.name, client.entity, client.token, client.url, client.secret, JSON.stringify(client.allow), JSON.stringify(client.teams), last, this.#clock.now());
    for (const listener of [...this.#clientListeners]) listener('add', client.name);
  }

  clients(): ClientRow[] {
    type Raw = Omit<ClientRow, 'allow' | 'teams'> & { allow: string; teams: string };
    return this.#db.query<Raw, []>('SELECT * FROM clients ORDER BY name').all()
      .map((row) => ({ ...row, allow: JSON.parse(row.allow) as string[], teams: JSON.parse(row.teams) as string[] }));
  }

  clientByToken(hash: string): ClientRow | null {
    return this.clients().find((client) => client.token === hash) ?? null;
  }

  removeClient(name: string): boolean {
    const removed = this.atomic(() => {
      this.#db.query('DELETE FROM webhook_retries WHERE client = ?').run(name);
      return this.#db.query('DELETE FROM clients WHERE name = ?').run(name).changes > 0;
    });
    if (removed) for (const listener of [...this.#clientListeners]) listener('remove', name);
    return removed;
  }

  /** Records a delivery: the last event sent, or why the last post failed. */
  clientSent(name: string, sent: number, failing: string | null = null): void {
    this.atomic(() => {
      this.#db.query('UPDATE clients SET sent = ?, failing = ?, failed = CASE WHEN ? IS NULL THEN NULL ELSE coalesce(failed, ?) END WHERE name = ?')
        .run(sent, failing, failing, this.#clock.now(), name);
      if (failing === null) this.#db.query('DELETE FROM webhook_retries WHERE client = ?').run(name);
    });
  }

  webhookRetry(client: string): WebhookRetryRow | null {
    const row = this.#db.query<{ client: string; attempts: number; next_at: number }, [string]>(
      'SELECT client, attempts, next_at FROM webhook_retries WHERE client = ?').get(client);
    return row === null ? null : { client: row.client, attempts: row.attempts, nextAt: row.next_at };
  }

  webhookRetries(): WebhookRetryRow[] {
    return this.#db.query<{ client: string; attempts: number; next_at: number }, []>(
      'SELECT client, attempts, next_at FROM webhook_retries ORDER BY next_at').all()
      .map((row) => ({ client: row.client, attempts: row.attempts, nextAt: row.next_at }));
  }

  setWebhookRetry(client: string, attempts: number, nextAt: number): void {
    this.#db.query('INSERT OR REPLACE INTO webhook_retries (client, attempts, next_at) VALUES (?, ?, ?)')
      .run(client, attempts, nextAt);
  }

  clearWebhookRetry(client: string): void {
    this.#db.query('DELETE FROM webhook_retries WHERE client = ?').run(client);
  }

  /** Events are kept 30 days, closed episodes 90 (design, section 6). */
  pruneRecords(now: number): void {
    this.#db.query('DELETE FROM events WHERE at < ?').run(now - EVENTS_RETENTION_MS);
    // Messages no turn took, as alarms and notices to a person: once read, they go with the events.
    this.#db.query('DELETE FROM messages WHERE turn IS NULL AND done = 1 AND at < ?').run(now - EVENTS_RETENTION_MS);
    this.#db.query('DELETE FROM episodes WHERE closed IS NOT NULL AND closed < ?').run(now - EPISODES_RETENTION_MS);
  }

  /** Marks messages as answered, as a person's own messages are once read. */
  markDone(ids: string[]): void {
    if (ids.length === 0) return;
    let earliest: number | null = null;
    for (const id of ids) {
      const row = this.#db.query<{ at: number; turn: number | null }, [string]>('SELECT at, turn FROM messages WHERE id = ?').get(id);
      this.#db.query('UPDATE messages SET done = 1 WHERE id = ?').run(id);
      if (row !== null && row.turn === null) {
        const exp = row.at + EVENTS_RETENTION_MS + 1;
        if (earliest === null || exp < earliest) earliest = exp;
      }
    }
    if (earliest !== null) this.#notifyRetention(earliest);
  }

  /** A seat wrote to `to`, or answered `replyTo`: the tasks of its running turn from there are answered. */
  answered(turn: number, to: string, replyTo: string | null): void {
    this.#db.query('UPDATE messages SET answered = 1 WHERE turn = ? AND task = 1 AND (sender = ? OR id = ?)').run(turn, to, replyTo ?? '');
  }

  /** Every message no finished turn has answered, oldest first. */
  waiting(team: string, seat: string): MessageRow[] {
    return this.#db.query<MessageRow, [string, string]>(
      `SELECT ${MESSAGE} FROM messages WHERE team = ? AND seat = ? AND done = 0 ORDER BY at, rowid`).all(team, seat);
  }

  messagesOf(turn: number): MessageRow[] {
    return this.#db.query<MessageRow, [number]>(`SELECT ${MESSAGE} FROM messages WHERE turn = ? ORDER BY at, rowid`).all(turn);
  }

  // Turns

  /** Records a turn before its process starts, so a crash repeats a message and never loses one. */
  beginTurn(turn: {
    team: string; seat: string; lab: string; cli: string; account: string; brief: string; mark: string; messages: string[];
    binding?: TurnBinding;
  }): TurnRow {
    const created = this.atomic(() => {
      const { lastInsertRowid } = this.#db.query('INSERT INTO turns (team, seat, mark, lab, cli, account, brief, began) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(turn.team, turn.seat, hash(turn.mark), turn.lab, turn.cli, turn.account, turn.brief, this.#clock.now());
      const id = Number(lastInsertRowid);
      if (turn.binding !== undefined) {
        this.#db.query('INSERT INTO turn_bindings (turn, cli, cwd, realpath, resumed) VALUES (?, ?, ?, ?, ?)')
          .run(id, turn.binding.cli, turn.binding.cwd, turn.binding.realpath, turn.binding.resumed ? 1 : 0);
      }
      for (const message of turn.messages) this.#db.query('UPDATE messages SET turn = ? WHERE id = ?').run(id, message);
      return this.turn(id)!;
    });
    for (const listener of [...this.#turnListeners]) listener('begin', created);
    return created;
  }

  turnBinding(turn: number): TurnBinding | null {
    const row = this.#db.query<{ cli: string; cwd: string; realpath: string; resumed: number }, [number]>(
      'SELECT cli, cwd, realpath, resumed FROM turn_bindings WHERE turn = ?').get(turn);
    return row === null ? null : { cli: row.cli, cwd: row.cwd, realpath: row.realpath, resumed: row.resumed === 1 };
  }

  terminalHook(turn: number): TerminalHookRow | null {
    const row = this.#db.query<{
      turn: number; proven: number; state: string | null; event: string | null; detail: string | null; seq: number; at: number;
    }, [number]>('SELECT turn, proven, state, event, detail, seq, at FROM terminal_hooks WHERE turn = ?').get(turn);
    return row === null ? null : { ...row, proven: row.proven === 1 };
  }

  setTerminalHook(row: TerminalHookRow): void {
    this.#db.query(`INSERT OR REPLACE INTO terminal_hooks (turn, proven, state, event, detail, seq, at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(row.turn, row.proven ? 1 : 0, row.state, row.event, row.detail, row.seq, row.at);
  }

  clearTerminalHook(turn: number): void {
    this.#db.query('DELETE FROM terminal_hooks WHERE turn = ?').run(turn);
  }

  turnProcess(id: number, pid: number, start: string): void {
    this.#db.query('UPDATE turns SET pid = ?, start = ? WHERE id = ?').run(pid, start, id);
  }

  turnStarted(id: number, model: string | null): void {
    this.#db.query('UPDATE turns SET started = ?, model = ? WHERE id = ? AND started IS NULL').run(this.#clock.now(), model, id);
  }

  /** Closes a turn. Its messages are answered only when `answered`; otherwise they wait again. */
  endTurn(id: number, end: { outcome: Outcome; text: string; tokens: number; answered: boolean; context?: ContextReading | null }): void {
    const closed = this.atomic(() => {
      this.#db.query('UPDATE turns SET outcome = ?, text = ?, tokens = ?, ended = ? WHERE id = ?')
        .run(end.outcome, end.text, end.tokens, this.#clock.now(), id);
      if (end.answered) this.#db.query('UPDATE messages SET done = 1 WHERE turn = ?').run(id);
      else this.#db.query('UPDATE messages SET turn = NULL WHERE turn = ?').run(id);
      const turn = this.turn(id)!;
      this.event('turn.ended', turn.team, turn.seat, {
        turn: id, outcome: end.outcome, model: turn.model, tokens: end.tokens, ms: turn.ended! - turn.began,
        context: end.context ?? null,
      });
      return turn;
    });
    for (const listener of [...this.#turnListeners]) listener('end', closed);
  }

  turn(id: number): TurnRow | null {
    return this.#db.query<TurnRow, [number]>(`SELECT ${TURN} FROM turns WHERE id = ?`).get(id);
  }

  openTurns(): TurnRow[] {
    return this.#db.query<TurnRow, []>(`SELECT ${TURN} FROM turns WHERE ended IS NULL ORDER BY id`).all();
  }

  turns(team: string, seat: string, limit: number): TurnRow[] {
    return this.#db.query<TurnRow, [string, string, number]>(
      `SELECT ${TURN} FROM turns WHERE team = ? AND seat = ? ORDER BY id DESC LIMIT ?`).all(team, seat, limit).reverse();
  }

  /** The running turn that carries this mark. The store keeps only the mark's hash. */
  turnByMark(mark: string): TurnRow | null {
    return this.#db.query<TurnRow, [string]>(`SELECT ${TURN} FROM turns WHERE mark = ? AND ended IS NULL`).get(hash(mark));
  }

  // Accounts

  /** The last reading of each window of an account. */
  usage(account: string): UsageRow[] {
    return this.#db.query<UsageRow, [string]>(
      'SELECT * FROM usage AS one WHERE account = ? AND at = (SELECT MAX(at) FROM usage WHERE account = one.account AND window = one.window)').all(account);
  }

  recordUsage(reading: { account: string; window: string; used: number | null; resets: number | null; warned: boolean }): void {
    const at = this.#clock.now();
    this.#db.query(`INSERT INTO usage (account, window, day, used, resets, at, warned) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account, window, day) DO UPDATE SET used = excluded.used, resets = excluded.resets, at = excluded.at, warned = excluded.warned`)
      .run(reading.account, reading.window, new Date(at).toISOString().slice(0, 10), reading.used, reading.resets, at, reading.warned ? 1 : 0);
  }

  /** The tokens each account used, day by day (UTC), in turns begun since `since`. */
  tokensByDay(since: number): { account: string; day: string; tokens: number }[] {
    return this.#db.query<{ account: string; day: string; tokens: number }, [number]>(
      `SELECT account, strftime('%Y-%m-%d', began / 1000, 'unixepoch') AS day, sum(tokens) AS tokens
       FROM turns WHERE began >= ? GROUP BY account, day ORDER BY account, day`).all(since);
  }

  limit(account: string): LimitRow | null {
    return this.#db.query<LimitRow, [string]>('SELECT * FROM limits WHERE account = ?').get(account);
  }

  limits(): LimitRow[] {
    return this.#db.query<LimitRow, []>('SELECT * FROM limits').all();
  }

  setLimit(account: string, resets: number | null, reason: string): void {
    this.#db.query('INSERT OR REPLACE INTO limits (account, since, resets, reason) VALUES (?, ?, ?, ?)').run(account, this.#clock.now(), resets, reason);
  }

  clearLimit(account: string): void {
    this.#db.query('DELETE FROM limits WHERE account = ?').run(account);
  }

  // Episodes: a seat in trouble, from the moment it stops working until it works again

  /** The open episode of a seat's trouble, or with `silent`, of its silent turn. */
  episode(team: string, seat: string, silent = false): EpisodeRow | null {
    return this.#db.query<EpisodeRow, [string, string, number]>(
      "SELECT * FROM episodes WHERE team = ? AND seat = ? AND closed IS NULL AND (state = 'silent') = ?").get(team, seat, silent ? 1 : 0);
  }

  openEpisode(team: string, seat: string, state: string, reason: string): EpisodeRow {
    this.#db.query('INSERT INTO episodes (team, seat, state, reason, opened) VALUES (?, ?, ?, ?, ?)').run(team, seat, state, reason, this.#clock.now());
    const episode = this.episode(team, seat, state === 'silent')!;
    this.event('alarm.opened', team, seat, { episode: episode.id, state, reason });
    return episode;
  }

  episodeMoved(id: number, lab: string): void {
    this.#db.query('UPDATE episodes SET swap = ? WHERE id = ?').run(lab, id);
  }

  episodeStuck(id: number): void {
    this.#db.query('UPDATE episodes SET stuck = 1 WHERE id = ?').run(id);
  }

  closeEpisode(team: string, seat: string, silent = false): void {
    const episode = this.episode(team, seat, silent);
    if (episode === null) return;
    const now = this.#clock.now();
    this.#db.query('UPDATE episodes SET closed = ? WHERE id = ?').run(now, episode.id);
    this.event('alarm.closed', team, seat, { episode: episode.id });
    this.#notifyRetention(now + EPISODES_RETENTION_MS + 1);
  }

  // Events

  /** Whether this very refusal of this seat was recorded before. */
  deniedBefore(team: string, seat: string, tool: string, input: string): boolean {
    return this.#db.query(`SELECT 1 FROM events WHERE type = 'seat.denied' AND team = ? AND seat = ?
      AND json_extract(data, '$.tool') = ? AND json_extract(data, '$.input') = ? LIMIT 1`).get(team, seat, tool, input) !== null;
  }

  event(type: string, team: string | null, seat: string | null, data: Record<string, unknown>): void {
    const at = this.#clock.now();
    const { lastInsertRowid } = this.#db.query('INSERT INTO events (at, type, team, seat, data) VALUES (?, ?, ?, ?, ?)')
      .run(at, type, team, seat, JSON.stringify(data));
    const event = { id: Number(lastInsertRowid), at, type, team, seat, data };
    const expiresAt = at + EVENTS_RETENTION_MS + 1;
    if (this.#txDepth > 0) {
      this.#pendingEvents.push(event);
      if (this.#pendingRetention === null || expiresAt < this.#pendingRetention) this.#pendingRetention = expiresAt;
    } else {
      for (const listener of [...this.#listeners]) listener(event);
      this.#notifyRetention(expiresAt);
    }
  }

  /**
   * Events in order: those after `after`, else the newest `limit`. A type takes in its subtypes:
   * `alarm` is `alarm.opened` and `alarm.closed`. Apply any team scope before taking the limit.
   */
  events(wanted: { after?: number; type?: string; limit?: number; teams?: readonly string[] } = {}): EventRow[] {
    const { after, type = '', limit = 1000, teams } = wanted;
    const where = "(? = '' OR type = ? OR type LIKE ? || '.%')"
      + (teams === undefined ? '' : ' AND team IN (SELECT value FROM json_each(?))');
    const filters = teams === undefined ? [type, type, type] : [type, type, type, JSON.stringify(teams)];
    const rows = after === undefined
      ? this.#db.query<RawEvent, (string | number)[]>(
        `SELECT * FROM (SELECT * FROM events WHERE ${where} ORDER BY id DESC LIMIT ?) ORDER BY id`).all(...filters, limit)
      : this.#db.query<RawEvent, (string | number)[]>(
        `SELECT * FROM events WHERE id > ? AND ${where} ORDER BY id LIMIT ?`).all(after, ...filters, limit);
    return rows.map((row) => ({ ...row, data: JSON.parse(row.data) as Record<string, unknown> }));
  }
}
