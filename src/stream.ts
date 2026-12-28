// Read-only NDJSON streaming for `events @<team> -f --json` and `log <seat>@<team> -f --json`.
//
// Local event streams use a pull-driven paginated SQLite cursor for catch-up under backpressure
// (draining >1000 matches with bounded memory and zero skips) and push-driven `Store.listen` once
// caught up. Local log streams are push-driven from `Store.listenTurns` and `Turns.listenWork`.
// Over-the-wire remote follow reconstructs fixed, validated flags (never forwarding user argv),
// enforces caller rights on both sides with no second hops or client crossing, strips private
// forwarded keepalives while enforcing a liveness deadline against hung remote processes, bounds
// line size and memory, flushes the first line before EOF, and reaps children on disconnect/abort.
import { readFileSync } from 'node:fs';
import type { Caller } from './caller.ts';
import { ADAPTERS } from './cli/index.ts';
import { NAME, RESERVED, type Config, type Entity } from './config.ts';
import { UserError } from './errors.ts';
import type { Turns } from './runner.ts';
import type { EventRow, Outcome, Store, TurnRow } from './store.ts';
import { publicEvent, type PublicEvent } from './webhook.ts';

/** Explicit opt-in environment variable restoring prior polling loops for local follow/wait (kept >=24h). */
export const POLL_FALLBACK_ENV = 'TEAM_POLL_FALLBACK';
export const usePollFallback = (env: Record<string, string | undefined> = process.env): boolean =>
  env[POLL_FALLBACK_ENV] === '1';

/** Maximum UTF-8 byte length of a single NDJSON line accepted or emitted on a stream. */
export const MAX_STREAM_LINE_BYTES = 256 * 1024;
/** Maximum queued outbound frames per active push stream before aborting to bound daemon memory. */
export const MAX_STREAM_QUEUE = 256;
/** Page size for pull-driven paginated event catch-up under backpressure. */
export const EVENTS_PAGE_SIZE = 100;
/** Grace window after SIGTERM before SIGKILL when reaping a remote follow child. */
export const REAP_GRACE_MS = 2_000;
/** Default interval for private daemon->CLI (and `--from` wire) keepalive frames (zero DB reads). */
export const STREAM_KEEPALIVE_MS = 4_000;
/** Default liveness deadline on the local relay when neither data nor keepalives arrive. */
export const STREAM_STALL_MS = 45_000;
/** Wire marker emitted ONLY by forwarded (`--from`) CLI stdout and stripped by the local relay. */
export const WIRE_KEEPALIVE_LINE = '{"teamcli_keepalive":true}';

const MAX_STDERR_BYTES = 16 * 1024;
const AFTER_RE = /^\d{1,18}$/;
const TYPE_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const OUTCOMES = new Set<string>(['done', 'quota', 'error', 'silent', 'cut', 'blocked']);

export interface StreamLimits {
  maxLineBytes?: number;
  maxQueue?: number;
  pageSize?: number;
  keepaliveMs?: number;
  stallTimeoutMs?: number;
}

export interface StreamRequest {
  command: string;
  args: Record<string, unknown>;
  cwd: string;
  pid: number;
  mark?: string;
  client?: string;
  from?: string;
  /** Internal flag set only by forwarded (`--from`) CLI invocations to enable private keepalives. */
  keepalive?: boolean;
}

export type StreamFrame =
  | { ok: true; item: unknown }
  | { ok: true; keepalive: true }
  | { ok: false; error: string; hint?: string };

export type LogStreamItem =
  | { type: 'start'; turn: number; team: string; seat: string; lab: string }
  | { type: 'work'; turn: number; team: string; seat: string; line: string }
  | { type: 'end'; turn: number; team: string; seat: string; outcome: Outcome };

export type SendWaitState =
  | { state: 'answered'; text: string }
  | { state: 'working' }
  | { state: 'waiting'; seat: string; reason: string | null }
  | { state: 'elsewhere' };

export interface EventsFollowArgs {
  team: string;
  after?: string;
  type?: string;
}

export interface LocalEventsFollowArgs {
  teams?: readonly string[];
  after?: string;
  type?: string;
}

export interface LogFollowArgs {
  team: string;
  seat: string;
}

export interface LocalLogFollowArgs {
  team: string;
  seat?: string;
  seats?: readonly string[];
}

export interface RemoteFollowSpec {
  kind: 'events' | 'log';
  entity: Entity;
  host: string;
  team: string;
  seat?: string;
  after?: string;
  type?: string;
  caller: Caller;
  /** Fixed reconstructed CLI words for the far side (never user-supplied argv). */
  argv: string[];
}

export interface StreamSource {
  stdout: ReadableStream<Uint8Array>;
  stderr?: Promise<string>;
  exited: Promise<number>;
  /** Terminates and reaps the underlying child/session. Must be idempotent. */
  close(): Promise<void>;
}

/** Over-the-wire transport for remote follow (`forwardStream` by default; injectable in tests). */
export type StreamTransport = (spec: RemoteFollowSpec, signal: AbortSignal) => StreamSource | Promise<StreamSource>;

export function parseEventsFollowArgs(args: Record<string, unknown>): EventsFollowArgs {
  const rawTeam = typeof args.team === 'string' ? args.team.replace(/^@/, '') : '';
  if (!NAME.test(rawTeam)) throw new UserError('events follow requires an exact @<team> name');
  const filters = parseLocalEventsFollowArgs(args);
  return { team: rawTeam, ...filters };
}

export function parseLocalEventsFollowArgs(args: Record<string, unknown>): { after?: string; type?: string } {
  let after: string | undefined;
  if (args.after !== undefined && args.after !== '') {
    if (typeof args.after !== 'string' || !AFTER_RE.test(args.after)) {
      throw new UserError(`--after takes an event id, not "${String(args.after)}"`);
    }
    after = args.after;
  }
  let type: string | undefined;
  if (args.type !== undefined && args.type !== '') {
    if (typeof args.type !== 'string' || !TYPE_RE.test(args.type)) {
      throw new UserError(`--type takes a valid event type, not "${String(args.type)}"`);
    }
    type = args.type;
  }
  return { ...(after !== undefined ? { after } : {}), ...(type !== undefined ? { type } : {}) };
}

export function parseLogFollowArgs(args: Record<string, unknown>): LogFollowArgs {
  let seat = typeof args.seat === 'string' ? args.seat : '';
  let team = typeof args.team === 'string' ? args.team.replace(/^@/, '') : '';
  if (team === '' && seat.includes('@')) {
    const parts = seat.split('@');
    if (parts.length !== 2) throw new UserError(`"${seat}" is not a <seat>@<team> target`);
    seat = parts[0]!;
    team = parts[1]!;
  }
  if (!NAME.test(seat) || seat === RESERVED || !NAME.test(team)) {
    throw new UserError('log follow requires an exact <seat>@<team> target');
  }
  return { seat, team };
}

/** Builds strictly fixed remote CLI flags from validated structured fields (never forwards user argv). */
export function buildRemoteFollowArgv(
  spec: { kind: 'events'; team: string; after?: string; type?: string } | { kind: 'log'; team: string; seat: string },
): string[] {
  if (spec.kind === 'events') {
    const clean = parseEventsFollowArgs({ team: spec.team, after: spec.after, type: spec.type });
    return [
      'events', `@${clean.team}`, '-f', '--json',
      ...(clean.after !== undefined ? ['--after', clean.after] : []),
      ...(clean.type !== undefined ? ['--type', clean.type] : []),
    ];
  }
  const clean = parseLogFollowArgs({ seat: spec.seat, team: spec.team });
  return ['log', `${clean.seat}@${clean.team}`, '-f', '--json'];
}

export function eventTypeMatches(actual: string, wanted?: string): boolean {
  return wanted === undefined || wanted === '' || actual === wanted || actual.startsWith(`${wanted}.`);
}

/** Validates an incoming NDJSON record against the exact target team/seat and schema. */
export function validateStreamItem(
  kind: 'events' | 'log',
  team: string,
  seat: string | undefined,
  value: unknown,
): PublicEvent | LogStreamItem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UserError('remote stream emitted a non-object JSON record');
  }
  const obj = value as Record<string, unknown>;
  if (kind === 'events') {
    if (
      typeof obj.id !== 'number' || !Number.isInteger(obj.id) || obj.id < 0
      || typeof obj.at !== 'string'
      || typeof obj.type !== 'string'
      || obj.team !== team
      || (obj.seat !== null && typeof obj.seat !== 'string')
      || (obj.entity !== null && obj.entity !== undefined && typeof obj.entity !== 'string')
      || typeof obj.data !== 'object' || obj.data === null || Array.isArray(obj.data)
    ) {
      throw new UserError(`remote events stream emitted a record outside @${team} or with invalid schema`);
    }
    return {
      id: obj.id,
      at: obj.at,
      type: obj.type,
      entity: (obj.entity ?? null) as string | null,
      team: obj.team,
      seat: obj.seat as string | null,
      data: obj.data as Record<string, unknown>,
    };
  }
  if (
    typeof obj.turn !== 'number' || !Number.isInteger(obj.turn) || obj.turn < 1
    || obj.team !== team
    || typeof obj.seat !== 'string' || obj.seat !== seat
  ) {
    throw new UserError(`remote log stream emitted a record outside ${seat}@${team} or with invalid schema`);
  }
  const checkedSeat = obj.seat;
  if (obj.type === 'start' && typeof obj.lab === 'string') {
    return { type: 'start', turn: obj.turn, team: obj.team, seat: checkedSeat, lab: obj.lab };
  }
  if (obj.type === 'work' && typeof obj.line === 'string') {
    return { type: 'work', turn: obj.turn, team: obj.team, seat: checkedSeat, line: obj.line };
  }
  if (obj.type === 'end' && typeof obj.outcome === 'string' && OUTCOMES.has(obj.outcome)) {
    return { type: 'end', turn: obj.turn, team: obj.team, seat: checkedSeat, outcome: obj.outcome as Outcome };
  }
  throw new UserError(`remote log stream emitted an invalid record for ${seat}@${team}`);
}

const encoder = new TextEncoder();
const KEEPALIVE_FRAME_BYTES = encoder.encode('{"ok":true,"keepalive":true}\n');

function encodeFrame(frame: StreamFrame, maxLineBytes: number): Uint8Array {
  const line = `${JSON.stringify(frame)}\n`;
  const bytes = encoder.encode(line);
  if (bytes.byteLength <= maxLineBytes) return bytes;
  if (frame.ok) {
    throw new UserError(`stream record exceeded ${maxLineBytes}-byte line limit`);
  }
  const truncated = `${JSON.stringify({ ok: false, error: frame.error.slice(0, 512) })}\n`;
  return encoder.encode(truncated);
}

/** Bounded UTF-8 text truncation so local work lines never exceed the line byte budget. */
function boundWorkLine(line: string, maxLineBytes: number): string {
  const budget = Math.max(256, maxLineBytes - 512);
  if (Buffer.byteLength(line, 'utf8') <= budget) return line;
  const suffix = '… [truncated]';
  const slice = Buffer.from(line, 'utf8').subarray(0, Math.max(0, budget - Buffer.byteLength(suffix, 'utf8'))).toString('utf8');
  return `${slice.replace(/\uFFFD$/, '')}${suffix}`;
}

/** Bounded push-to-ReadableStream helper with immediate flush, private keepalives, and strict cleanup. */
class BoundedFrameStream {
  readonly #maxLineBytes: number;
  readonly #maxQueue: number;
  readonly #cleanup: () => void | Promise<void>;
  readonly #detachAbort: () => void;
  #controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  #queue: Uint8Array[] = [];
  #accepting = true;
  #ending = false;
  #closed = false;
  #cleaned = false;
  #keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  readonly stream: ReadableStream<Uint8Array>;

  constructor(options: {
    signal: AbortSignal;
    limits?: StreamLimits;
    keepalive?: boolean;
    onClose: () => void | Promise<void>;
  }) {
    this.#maxLineBytes = options.limits?.maxLineBytes ?? MAX_STREAM_LINE_BYTES;
    this.#maxQueue = options.limits?.maxQueue ?? MAX_STREAM_QUEUE;
    this.#cleanup = options.onClose;
    const keepalive = options.keepalive !== false;

    const onAbort = (): void => { this.close(); };
    this.#detachAbort = (): void => { options.signal.removeEventListener('abort', onAbort); };
    if (options.signal.aborted) {
      this.#accepting = false;
      this.#closed = true;
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (!this.#closed && keepalive) {
      const intervalMs = options.limits?.keepaliveMs ?? STREAM_KEEPALIVE_MS;
      if (intervalMs > 0) {
        this.#keepaliveTimer = setInterval(() => {
          if (!this.#accepting || this.#closed) return;
          // Emit private keepalive only when idle (queue empty and consumer ready) — zero extra reads.
          if (this.#controller !== null && this.#queue.length === 0 && (this.#controller.desiredSize ?? 1) > 0) {
            try { this.#controller.enqueue(KEEPALIVE_FRAME_BYTES); } catch { this.close(); }
          }
        }, intervalMs);
      }
    }

    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
        if (this.#closed) {
          this.#releaseResources();
          try { controller.close(); } catch { /* already closed */ }
          this.#controller = null;
          return;
        }
        if (keepalive) {
          // Emit an immediate private heartbeat so the HTTP response flushes before any business frame.
          try {
            controller.enqueue(KEEPALIVE_FRAME_BYTES);
          } catch {
            this.close();
            return;
          }
        }
        this.#drain();
      },
      pull: () => {
        this.#drain();
      },
      cancel: () => {
        this.close();
      },
    }, { highWaterMark: 2 });
  }

  get closed(): boolean {
    return !this.#accepting || this.#closed;
  }

  pushItem(item: unknown): boolean {
    if (!this.#accepting || this.#closed) return false;
    let bytes: Uint8Array;
    try {
      bytes = encodeFrame({ ok: true, item }, this.#maxLineBytes);
    } catch (error) {
      this.fail((error as Error).message);
      return false;
    }
    return this.#enqueue(bytes);
  }

  /** Stops accepting items, releases upstream subscriptions now, and closes once queued frames drain. */
  end(): void {
    if (!this.#accepting) return;
    this.#accepting = false;
    this.#ending = true;
    this.#releaseResources();
    this.#drain();
  }

  fail(error: string, hint?: string): void {
    if (!this.#accepting) return;
    this.#accepting = false;
    this.#ending = true;
    this.#releaseResources();
    const bytes = encodeFrame({ ok: false, error, ...(hint ? { hint } : {}) }, this.#maxLineBytes);
    if (this.#queue.length >= this.#maxQueue) {
      // Never silently skip overflow: drop buffered tail so the terminal error frame is delivered.
      this.#queue = [bytes];
    } else {
      this.#queue.push(bytes);
    }
    this.#drain();
  }

  /** Immediate abort/cancel: releases upstream subscriptions and discards any unsent frames. */
  close(): void {
    if (this.#closed) return;
    this.#accepting = false;
    this.#ending = false;
    this.#closed = true;
    this.#queue = [];
    this.#releaseResources();
    if (this.#controller !== null) {
      try { this.#controller.close(); } catch { /* already closed */ }
      this.#controller = null;
    }
  }

  #enqueue(bytes: Uint8Array): boolean {
    if (!this.#accepting || this.#closed) return false;
    if (this.#controller !== null && this.#queue.length === 0 && (this.#controller.desiredSize ?? 1) > 0) {
      try {
        this.#controller.enqueue(bytes);
        return true;
      } catch {
        this.close();
        return false;
      }
    }
    if (this.#queue.length >= this.#maxQueue) {
      this.fail(`stream queue exceeded ${this.#maxQueue} pending frames`);
      return false;
    }
    this.#queue.push(bytes);
    this.#drain();
    return true;
  }

  #drain(): void {
    if (this.#controller === null || this.#closed) return;
    while (this.#queue.length > 0 && (this.#controller.desiredSize ?? 1) > 0) {
      const next = this.#queue.shift()!;
      try {
        this.#controller.enqueue(next);
      } catch {
        this.close();
        return;
      }
    }
    if (this.#ending && this.#queue.length === 0) {
      this.#closed = true;
      try { this.#controller.close(); } catch { /* already closed */ }
      this.#controller = null;
    }
  }

  #releaseResources(): void {
    this.#detachAbort();
    if (this.#keepaliveTimer !== null) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = null;
    }
    if (!this.#cleaned) {
      this.#cleaned = true;
      void Promise.resolve(this.#cleanup()).catch(() => {});
    }
  }
}

/**
 * Local pull-driven paginated + push-driven live NDJSON stream for `events [@team] -f [--json]`.
 *
 * - Supports exact team (`teams: [team]`), client-scoped teams (`teams: caller.teams`), or all
 *   local teams + global events (`teams: undefined`), always scoped before any limit.
 * - With `--after N`, drains arbitrarily large backlogs (>1000 matches) in bounded pages strictly
 *   on consumer `pull` demand: zero skips, zero duplicates, zero overflow, O(pageSize) memory.
 * - Subscribes to `Store.listen` before the initial snapshot so live transitions are never missed.
 * - Once caught up and consumer is ready, live events push straight from `Store.listen` with zero
 *   extra SQLite reads. If backpressured during live streaming, falls back cleanly to cursor paging
 *   until caught up again.
 * - Optional private keepalive frames (enabled ONLY for forwarded `--from` requests) do zero reads.
 */
export function createLocalEventsStream(options: {
  store: Store;
  config: Pick<Config, 'entityOf'>;
  args: LocalEventsFollowArgs | EventsFollowArgs;
  signal: AbortSignal;
  limits?: StreamLimits;
  keepalive?: boolean;
}): ReadableStream<Uint8Array> {
  const { store, config, args, signal, limits } = options;
  const keepalive = options.keepalive !== false;
  const teams = 'teams' in args ? args.teams : 'team' in args ? [args.team] : undefined;
  const teamSet = teams === undefined ? null : new Set(teams);
  const matchesTeam = (team: string | null): boolean =>
    teamSet === null ? true : (team !== null && teamSet.has(team));

  const maxLineBytes = limits?.maxLineBytes ?? MAX_STREAM_LINE_BYTES;
  const pageSize = Math.max(1, limits?.pageSize ?? EVENTS_PAGE_SIZE);

  let closed = false;
  let cleaned = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let unsubscribe: (() => void) | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  let cursorId = args.after === undefined ? 0 : Number(args.after);
  let snapshotPending = args.after === undefined;
  let caughtUp = false;
  const pending: EventRow[] = [];

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener('abort', onAbort);
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    unsubscribe?.();
    unsubscribe = null;
    pending.length = 0;
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (controller !== null) {
      try { controller.close(); } catch { /* already closed */ }
      controller = null;
    }
    cleanup();
  };

  const fail = (error: string): void => {
    if (closed) return;
    if (controller !== null) {
      try { controller.enqueue(encodeFrame({ ok: false, error }, maxLineBytes)); } catch { /* ignore */ }
    }
    close();
  };

  const enqueueRow = (row: EventRow): boolean => {
    if (closed || controller === null) return false;
    let bytes: Uint8Array;
    try {
      bytes = encodeFrame({ ok: true, item: publicEvent(row, config) }, maxLineBytes);
    } catch (error) {
      fail((error as Error).message);
      return false;
    }
    try {
      controller.enqueue(bytes);
      cursorId = row.id;
      return true;
    } catch {
      close();
      return false;
    }
  };

  const pump = (): void => {
    if (closed || controller === null) return;
    while (!closed && controller !== null && (controller.desiredSize ?? 1) > 0) {
      if (pending.length > 0) {
        const next = pending.shift()!;
        if (next.id <= cursorId) continue;
        if (!enqueueRow(next)) return;
        continue;
      }
      if (snapshotPending) {
        snapshotPending = false;
        const initial = store.events({ limit: 50, type: args.type, ...(teams !== undefined ? { teams } : {}) });
        if (initial.length > 0) {
          pending.push(...initial);
          continue;
        }
        caughtUp = true;
        return;
      }
      if (caughtUp) return;
      const page = store.events({ after: cursorId, limit: pageSize, type: args.type, ...(teams !== undefined ? { teams } : {}) });
      if (page.length === 0) {
        caughtUp = true;
        return;
      }
      pending.push(...page);
    }
  };

  const onAbort = (): void => { close(); };
  if (signal.aborted) {
    closed = true;
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  // Subscribe before initial query so no live event is missed between catch-up and live mode.
  if (!closed) {
    unsubscribe = store.listen((row) => {
      if (closed) return;
      if (!matchesTeam(row.team) || row.id <= cursorId || !eventTypeMatches(row.type, args.type)) return;
      // Fast path: caught up and consumer has buffer room -> push directly with zero extra DB reads.
      if (caughtUp && pending.length === 0 && controller !== null && (controller.desiredSize ?? 0) > 0) {
        enqueueRow(row);
        return;
      }
      // Backpressured or still paging backlog: event is already durable in SQLite; mark dirty so
      // cursor pagination fetches it in strict id order when the consumer pulls.
      caughtUp = false;
    });

    if (keepalive) {
      const intervalMs = limits?.keepaliveMs ?? STREAM_KEEPALIVE_MS;
      if (intervalMs > 0) {
        keepaliveTimer = setInterval(() => {
          if (closed || controller === null) return;
          if (pending.length === 0 && (controller.desiredSize ?? 0) > 0) {
            try { controller.enqueue(KEEPALIVE_FRAME_BYTES); } catch { close(); }
          }
        }, intervalMs);
      }
    }
  }

  return new ReadableStream<Uint8Array>({
    start: (ctrl) => {
      controller = ctrl;
      if (closed) {
        try { ctrl.close(); } catch { /* ignore */ }
        controller = null;
        cleanup();
        return;
      }
      if (keepalive) {
        // Emit an immediate private heartbeat so the HTTP response flushes before any business event.
        try {
          ctrl.enqueue(KEEPALIVE_FRAME_BYTES);
        } catch {
          close();
          return;
        }
      }
      pump();
    },
    pull: () => {
      pump();
    },
    cancel: () => {
      close();
    },
  }, { highWaterMark: 2 });
}

const MAX_SHOWN_TURNS = 1024;

/**
 * Local push-based NDJSON stream for `log [seat | @team] -f [--json]`.
 * Skips turns already ended at attach time, emits exact `start`/`work`/`end` rows, zero polling/timers.
 * Bounds tracked turn history to prevent unbounded growth on long-lived streams.
 */
export function createLocalLogStream(options: {
  store: Store;
  turns: Turns;
  args: LocalLogFollowArgs | LogFollowArgs;
  signal: AbortSignal;
  limits?: StreamLimits;
  keepalive?: boolean;
}): ReadableStream<Uint8Array> {
  const { store, turns, args, signal, limits, keepalive } = options;
  const targetSeat = args.seat;
  const initialSeats = 'seats' in args && args.seats !== undefined
    ? args.seats
    : targetSeat !== undefined ? [targetSeat] : [];
  const matchesTarget = (team: string, seat: string): boolean =>
    team === args.team && (targetSeat === undefined || seat === targetSeat);

  const maxLineBytes = limits?.maxLineBytes ?? MAX_STREAM_LINE_BYTES;
  let unsubTurns: (() => void) | null = null;
  let unsubWork: (() => void) | null = null;

  const frameStream = new BoundedFrameStream({
    signal,
    limits,
    keepalive,
    onClose: () => {
      unsubTurns?.();
      unsubWork?.();
      unsubTurns = null;
      unsubWork = null;
    },
  });
  if (frameStream.closed) return frameStream.stream;

  const shown = new Map<number, { started: boolean; nextIndex: number; ended: boolean }>();
  let attachMaxEndedId = 0;
  let ready = false;
  const pendingTurns: Array<{ kind: 'begin' | 'end'; turn: TurnRow }> = [];
  const pendingWork: Array<{ turn: number; team: string; seat: string; index: number; line: string }> = [];

  const trimShown = (): void => {
    if (shown.size <= MAX_SHOWN_TURNS) return;
    for (const [id, entry] of shown) {
      if (entry.ended) {
        shown.delete(id);
        if (shown.size <= MAX_SHOWN_TURNS) break;
      }
    }
  };

  const readWorkLines = (turn: TurnRow): string[] => {
    const adapter = ADAPTERS[turn.cli];
    if (adapter === undefined) return [];
    let raw: string;
    try {
      raw = readFileSync(turns.file(turn, 'jsonl'), 'utf8');
    } catch {
      return [];
    }
    return raw.split('\n').flatMap((entry) => {
      const shownLine = adapter.show(entry);
      return shownLine === null ? [] : [shownLine];
    });
  };

  const emitStart = (turn: TurnRow): { started: boolean; nextIndex: number; ended: boolean } => {
    let state = shown.get(turn.id);
    if (state === undefined) {
      state = { started: false, nextIndex: 0, ended: false };
      shown.set(turn.id, state);
      trimShown();
    }
    if (!state.started && !state.ended) {
      state.started = true;
      frameStream.pushItem({ type: 'start', turn: turn.id, team: turn.team, seat: turn.seat, lab: turn.lab } satisfies LogStreamItem);
    }
    return state;
  };

  const emitWork = (turnId: number, seat: string, index: number, line: string): void => {
    let state = shown.get(turnId);
    if (state === undefined) {
      if (turnId <= attachMaxEndedId) return;
      const found = store.turn(turnId);
      if (found === null || !matchesTarget(found.team, found.seat)) return;
      state = emitStart(found);
    }
    if (state.ended || index < state.nextIndex) return;
    state.nextIndex = index + 1;
    frameStream.pushItem({
      type: 'work', turn: turnId, team: args.team, seat,
      line: boundWorkLine(line, maxLineBytes),
    } satisfies LogStreamItem);
  };

  const handleTurn = (kind: 'begin' | 'end', turn: TurnRow): void => {
    if (!matchesTarget(turn.team, turn.seat)) return;
    if (kind === 'begin') {
      emitStart(turn);
      return;
    }
    const state = shown.get(turn.id);
    if (state?.ended) return;
    const ensured = emitStart(turn);
    // Flush any remaining work lines written to disk before emitting end.
    const allWork = readWorkLines(turn);
    for (let i = ensured.nextIndex; i < allWork.length; i += 1) {
      emitWork(turn.id, turn.seat, i, allWork[i]!);
    }
    ensured.ended = true;
    trimShown();
    frameStream.pushItem({
      type: 'end', turn: turn.id, team: turn.team, seat: turn.seat,
      outcome: turn.outcome ?? 'error',
    } satisfies LogStreamItem);
  };

  // Subscribe before reading current turns so live transitions during catch-up are buffered.
  unsubTurns = store.listenTurns((kind, turn) => {
    if (frameStream.closed) return;
    if (!matchesTarget(turn.team, turn.seat)) return;
    if (!ready) {
      pendingTurns.push({ kind, turn });
      return;
    }
    handleTurn(kind, turn);
  });
  unsubWork = turns.listenWork((entry) => {
    if (frameStream.closed) return;
    if (!matchesTarget(entry.team, entry.seat)) return;
    if (!ready) {
      pendingWork.push(entry);
      return;
    }
    emitWork(entry.turn, entry.seat, entry.index, entry.line);
  });

  const byId = new Map<number, TurnRow>();
  for (const name of initialSeats) {
    for (const turn of store.turns(args.team, name, 20)) byId.set(turn.id, turn);
  }
  for (const turn of store.openTurns()) {
    if (matchesTarget(turn.team, turn.seat)) byId.set(turn.id, turn);
  }
  const initialTurns = [...byId.values()].sort((a, b) => a.id - b.id);

  for (const turn of initialTurns) {
    if (frameStream.closed) break;
    if (turn.ended !== null) {
      // Historical finished turns at attach time are never replayed (matches existing log -f).
      attachMaxEndedId = Math.max(attachMaxEndedId, turn.id);
      shown.set(turn.id, { started: true, nextIndex: 0, ended: true });
      trimShown();
      continue;
    }
    const state = emitStart(turn);
    const lines = readWorkLines(turn);
    for (let i = 0; i < lines.length && !frameStream.closed; i += 1) emitWork(turn.id, turn.seat, i, lines[i]!);
    state.nextIndex = lines.length;
  }

  ready = true;
  for (const item of pendingTurns.splice(0)) handleTurn(item.kind, item.turn);
  for (const item of pendingWork.splice(0)) emitWork(item.turn, item.seat, item.index, item.line);

  return frameStream.stream;
}

/**
 * Local push-based NDJSON stream for `send --wait` (`send wait`).
 * Subscribes to turn, seat-state and seat-removal transitions before taking the initial snapshot,
 * emits deduplicated state transitions, closes cleanly on terminal `answered`/`elsewhere`, and
 * releases all subscriptions on abort without ever retrying the send mutation.
 */
export function createLocalSendWaitStream(options: {
  store: Store;
  id: string;
  target: { team: string; seat: string } | null;
  signal: AbortSignal;
  limits?: StreamLimits;
}): ReadableStream<Uint8Array> {
  const { store, id, target, signal, limits } = options;
  let unsubTurns: (() => void) | null = null;
  let unsubEvents: (() => void) | null = null;
  let unsubRemovals: (() => void) | null = null;

  const frameStream = new BoundedFrameStream({
    signal,
    limits,
    onClose: () => {
      unsubTurns?.();
      unsubEvents?.();
      unsubRemovals?.();
      unsubTurns = null;
      unsubEvents = null;
      unsubRemovals = null;
    },
  });
  if (frameStream.closed) return frameStream.stream;

  if (target === null) {
    frameStream.pushItem({ state: 'elsewhere' } satisfies SendWaitState);
    frameStream.end();
    return frameStream.stream;
  }

  const readState = (): SendWaitState => {
    const row = store.message(id);
    if (row === null) return { state: 'elsewhere' };
    if (row.done === 1 && row.turn !== null) {
      return { state: 'answered', text: store.turn(row.turn)?.text ?? '' };
    }
    if (row.turn !== null) return { state: 'working' };
    const seat = store.seat(row.team, row.seat);
    return { state: 'waiting', seat: seat?.state ?? 'removed', reason: seat?.reason ?? null };
  };

  let lastKey = '';
  const evaluate = (): void => {
    if (frameStream.closed) return;
    const next = readState();
    const key = JSON.stringify(next);
    if (key === lastKey) return;
    lastKey = key;
    frameStream.pushItem(next);
    if (next.state === 'answered' || next.state === 'elsewhere') {
      frameStream.end();
    }
  };

  // Subscribe before taking the initial snapshot so transitions cannot be missed in between.
  unsubTurns = store.listenTurns((_kind, turn) => {
    if (turn.team === target.team && turn.seat === target.seat) evaluate();
  });
  unsubEvents = store.listen((event) => {
    if (event.team === target.team && event.seat === target.seat && (event.type === 'seat.state' || event.type === 'turn.ended')) {
      evaluate();
    }
  });
  unsubRemovals = store.listenSeatRemoved((team, seat) => {
    if (team === target.team && seat === target.seat) evaluate();
  });

  evaluate();
  return frameStream.stream;
}

/** Wraps a spawned subprocess into a bounded, reap-on-close `StreamSource`. */
export function createChildStreamSource(
  child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>,
  reapGraceMs = REAP_GRACE_MS,
): StreamSource {
  let closing: Promise<void> | null = null;
  const stderr = (async (): Promise<string> => {
    const reader = child.stderr.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (total < MAX_STDERR_BYTES) {
          const take = value.subarray(0, MAX_STDERR_BYTES - total);
          chunks.push(take);
          total += take.byteLength;
        }
      }
    } catch { /* stream closed */ } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8').trim();
  })();

  const close = (): Promise<void> => {
    if (closing !== null) return closing;
    closing = (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const exited = await Promise.race([
          child.exited.then(() => true),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), reapGraceMs); }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (!exited && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
          await child.exited.catch(() => {});
        }
      }
      await child.exited.catch(() => {});
    })();
    return closing;
  };

  return { stdout: child.stdout, stderr, exited: child.exited, close };
}

/**
 * Relays a remote `StreamSource` into bounded, validated `StreamFrame` NDJSON lines, stripping
 * private keepalives while enforcing a liveness deadline, flushing the first line immediately
 * before EOF, and reaping the upstream source on disconnect, stall, error, or overflow.
 */
export async function createRemoteRelayStream(options: {
  spec: RemoteFollowSpec;
  transport: StreamTransport;
  signal: AbortSignal;
  limits?: StreamLimits;
}): Promise<ReadableStream<Uint8Array>> {
  const { spec, transport, signal, limits } = options;
  const maxLineBytes = limits?.maxLineBytes ?? MAX_STREAM_LINE_BYTES;
  const stallTimeoutMs = limits?.stallTimeoutMs ?? STREAM_STALL_MS;
  const source = await transport(spec, signal);

  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const clearStallTimer = (): void => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const frameStream = new BoundedFrameStream({
    signal,
    limits,
    onClose: () => {
      clearStallTimer();
      return source.close();
    },
  });
  if (frameStream.closed) {
    await source.close();
    return frameStream.stream;
  }

  const armStallTimer = (): void => {
    clearStallTimer();
    if (frameStream.closed || stallTimeoutMs <= 0) return;
    stallTimer = setTimeout(() => {
      if (frameStream.closed) return;
      const seconds = Math.max(1, Math.round(stallTimeoutMs / 1000));
      frameStream.fail(`remote stream on ${spec.host} stalled (no data or keepalive for ${seconds} s)`);
    }, stallTimeoutMs);
  };
  armStallTimer();

  void (async () => {
    const reader = source.stdout.getReader();
    const decoder = new TextDecoder('utf-8');
    let pending = '';
    let pendingBytes = 0;

    const processLine = (rawLine: string): boolean => {
      const trimmed = rawLine.replace(/\r$/, '');
      if (trimmed === '') return true;
      // Strip private keepalive emitted only by forwarded (`--from`) CLIs; never change public NDJSON.
      if (trimmed === WIRE_KEEPALIVE_LINE) {
        armStallTimer();
        return true;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        frameStream.fail(`remote stream on ${spec.host} emitted invalid JSON`);
        return false;
      }
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && (parsed as Record<string, unknown>).teamcli_keepalive === true && Object.keys(parsed).length === 1) {
        armStallTimer();
        return true;
      }
      try {
        const validated = validateStreamItem(spec.kind, spec.team, spec.seat, parsed);
        armStallTimer();
        return frameStream.pushItem(validated);
      } catch (error) {
        frameStream.fail((error as Error).message);
        return false;
      }
    };

    try {
      for (;;) {
        if (frameStream.closed) break;
        const { done, value } = await reader.read();
        if (done) break;

        let start = 0;
        for (let i = 0; i < value.byteLength; i += 1) {
          if (value[i] !== 0x0a) continue;
          const segment = value.subarray(start, i);
          pendingBytes += segment.byteLength;
          if (pendingBytes > maxLineBytes) {
            frameStream.fail(`remote stream on ${spec.host} exceeded ${maxLineBytes}-byte line limit`);
            return;
          }
          const line = pending + decoder.decode(segment, { stream: false });
          pending = '';
          pendingBytes = 0;
          if (!processLine(line)) return;
          start = i + 1;
        }
        if (start < value.byteLength) {
          const rest = value.subarray(start);
          pendingBytes += rest.byteLength;
          if (pendingBytes > maxLineBytes) {
            frameStream.fail(`remote stream on ${spec.host} exceeded ${maxLineBytes}-byte line limit`);
            return;
          }
          pending += decoder.decode(rest, { stream: true });
        }
      }

      if (!frameStream.closed) {
        const trailing = pending + decoder.decode();
        if (trailing !== '' && !processLine(trailing)) return;
        const code = await source.exited;
        if (!frameStream.closed) {
          if (code !== 0) {
            const errText = source.stderr ? (await source.stderr).trim() : '';
            const firstLine = errText.split('\n').find((line) => line.trim() !== '')?.replace(/^team:\s*/, '') ?? '';
            frameStream.fail(firstLine || `remote stream on ${spec.host} exited with ${code}`);
            return;
          }
          // A follow (-f) stream never ends cleanly on its own; unexpected EOF is a disconnect.
          frameStream.fail(`remote stream on ${spec.host} disconnected`);
        }
      }
    } catch (error) {
      if (!frameStream.closed) {
        frameStream.fail(`remote stream on ${spec.host} failed: ${(error as Error).message}`);
      }
    } finally {
      clearStallTimer();
      try { reader.releaseLock(); } catch { /* ignore */ }
      await source.close();
    }
  })();

  return frameStream.stream;
}
