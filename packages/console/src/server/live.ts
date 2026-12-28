// Live changes are pushed over SSE, never polled.
// One child process per feed, shared by every browser tab; the child closes when
// its last follower leaves. A feed that drops backs off and resumes (events from
// their last id); log lines are deduplicated on reconnect by turn and position.
// Each feed's state is pushed so the page can mark it live, reconnecting or stopped.
import { parseEventLine, type Team1Event } from "./team1";

export type FeedState = "live" | "reconnecting" | "stopped";

export type FeedStatus = {
  feed: string;
  kind: "events" | "log";
  machine: string;
  state: FeedState;
  message: string;
  retryInMs?: number;
};

export type FeedSubscriber = {
  send: (event: string, data: unknown) => void;
};

export type FeedSpec = {
  key: string;
  kind: "events" | "log";
  machine: string;
  /** argv for team1, given the last event id seen (events feeds resume after it). */
  argv: (afterId: number | null) => string[];
  /** When set, the feed is not started and reports this as "stopped" (manual fallback). */
  disabledReason?: string;
};

export type Spawner = (argv: string[]) => {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: () => void;
};

export const BACKOFF_START_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
/** A child that ran at least this long resets the back-off. */
export const HEALTHY_RUN_MS = 30_000;
/** Fast failures in a row before a feed is marked stopped (e.g. refused by 1.0). */
export const MAX_FAST_FAILURES = 4;

export function backoffDelay(attempt: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** Math.max(0, attempt));
}

/**
 * One record of `log <seat>@<team> -f --json`, emitted locally or remotely:
 *   {type:"start", turn, team, seat, lab}
 *   {type:"work",  turn, team, seat, line}
 *   {type:"end",   turn, team, seat, outcome}
 * Only the turn, the kind and the outcome pass. lab, team, seat and the work line text stay on
 * the server: work lines are the seat's internal work, and the final answer is read from a
 * fresh snapshot when the turn ends.
 */
export type LiveLogRecord =
  | { kind: "start"; turn: number }
  | { kind: "work"; turn: number }
  | { kind: "end"; turn: number; outcome: string | null };

/** What a follower receives: work lines carry their position in the turn, not their text. */
export type LiveLogEvent =
  | { kind: "start"; turn: number }
  | { kind: "work"; turn: number; position: number }
  | { kind: "end"; turn: number; outcome: string | null };

function turnNumber(value: unknown): number | null {
  const turn = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof turn === "number" && Number.isSafeInteger(turn) && turn >= 0 ? turn : null;
}

export function parseLiveLogLine(text: string): LiveLogRecord | null {
  if (!text.trim()) return null;
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    return null;
  }
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const record = row as Record<string, unknown>;
  const turn = turnNumber(record.turn);
  if (turn === null) return null;
  if (record.type === "start") return { kind: "start", turn };
  if (record.type === "work") return { kind: "work", turn };
  if (record.type === "end") {
    const outcome = typeof record.outcome === "string" ? record.outcome.slice(0, 64) : null;
    return { kind: "end", turn, outcome };
  }
  return null;
}

/** Turns remembered per feed (oldest forgotten first). */
export const MAX_TRACKED_TURNS = 200;

/**
 * Drops records a restarted child replays. Each turn is announced once and ends once; its
 * work lines count by position, so a replayed line (a position already sent) is dropped and
 * a repeated identical line at a new position still passes.
 */
export class LogDedup {
  private readonly turns = new Map<number, { started: boolean; ended: boolean; sent: number; seen: number }>();

  /** Call when the child restarts: positions count again from the start of each turn. */
  restart() {
    for (const turn of this.turns.values()) turn.seen = 0;
  }

  accept(record: LiveLogRecord): LiveLogEvent | null {
    let turn = this.turns.get(record.turn);
    if (!turn) {
      turn = { started: false, ended: false, sent: 0, seen: 0 };
      this.turns.set(record.turn, turn);
      if (this.turns.size > MAX_TRACKED_TURNS) this.turns.delete(this.turns.keys().next().value!);
    }
    if (record.kind === "start") {
      if (turn.started) return null;
      turn.started = true;
      return { kind: "start", turn: record.turn };
    }
    if (record.kind === "work") {
      const position = turn.seen++;
      if (position < turn.sent) return null;
      turn.sent = position + 1;
      return { kind: "work", turn: record.turn, position };
    }
    if (turn.ended) return null;
    turn.ended = true;
    return { kind: "end", turn: record.turn, outcome: record.outcome };
  }
}

class Feed {
  readonly subscribers = new Set<FeedSubscriber>();
  private child: ReturnType<Spawner> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private lastId: number | null = null;
  private fastFailures = 0;
  private attempt = 0;
  private closed = false;
  private readonly dedup = new LogDedup();
  status: FeedStatus;

  constructor(readonly spec: FeedSpec, private readonly spawn: Spawner) {
    this.status = {
      feed: spec.key, kind: spec.kind, machine: spec.machine,
      state: spec.disabledReason ? "stopped" : "reconnecting",
      message: spec.disabledReason ?? "Connecting…",
    };
  }

  start() {
    if (this.spec.disabledReason) return;
    this.run();
  }

  private setStatus(state: FeedState, message: string, retryInMs?: number) {
    this.status = { feed: this.spec.key, kind: this.spec.kind, machine: this.spec.machine, state, message, ...(retryInMs ? { retryInMs } : {}) };
    for (const subscriber of this.subscribers) subscriber.send("feed", this.status);
  }

  private emit(event: string, data: unknown) {
    for (const subscriber of this.subscribers) subscriber.send(event, data);
  }

  private run() {
    if (this.closed) return;
    const startedAt = Date.now();
    let child: ReturnType<Spawner>;
    try {
      child = this.spawn(this.spec.argv(this.lastId));
    } catch (error) {
      this.scheduleRetry(startedAt, String(error));
      return;
    }
    this.child = child;
    this.dedup.restart();
    let stderr = "";
    let announced = false;
    const announce = () => {
      if (announced) return;
      announced = true;
      this.setStatus("live", "Live");
    };
    void (async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of child.stderr) stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-4096);
      } catch {}
    })();
    void (async () => {
      const decoder = new TextDecoder();
      let pending = "";
      const line = (text: string) => {
        announce();
        if (this.spec.kind === "events") {
          const row = parseEventLine(text);
          if (!row) return;
          if (typeof row.id === "number" && Number.isFinite(row.id)) {
            if (this.lastId !== null && row.id <= this.lastId) return;
            this.lastId = row.id;
          }
          const tagged: Team1Event = this.spec.machine === "local" ? row : { ...row, machine: this.spec.machine };
          this.emit("entry", tagged);
        } else {
          const record = parseLiveLogLine(text);
          const event = record && this.dedup.accept(record);
          if (event) this.emit("log", { feed: this.spec.key, event });
        }
      };
      // A child that starts cleanly counts as live once it has run a moment without exiting.
      const liveTimer = setTimeout(announce, 1_500);
      try {
        for await (const chunk of child.stdout) {
          pending += decoder.decode(chunk, { stream: true });
          let index: number;
          while ((index = pending.indexOf("\n")) !== -1) {
            line(pending.slice(0, index).replace(/\r$/, ""));
            pending = pending.slice(index + 1);
          }
          if (pending.length > 262144) throw new Error("team1 output line is too large");
        }
        clearTimeout(liveTimer);
        pending += decoder.decode();
        if (pending) line(pending);
        const code = await child.exited;
        this.child = null;
        this.scheduleRetry(startedAt, stderr.trim() || "team1 stream ended (exit " + code + ")");
      } catch (error) {
        clearTimeout(liveTimer);
        this.child = null;
        child.kill();
        this.scheduleRetry(startedAt, String(error));
      }
    })();
  }

  private scheduleRetry(startedAt: number, message: string) {
    if (this.closed) return;
    if (Date.now() - startedAt >= HEALTHY_RUN_MS) {
      this.attempt = 0;
      this.fastFailures = 0;
    } else {
      this.fastFailures++;
    }
    if (this.fastFailures >= MAX_FAST_FAILURES) {
      this.setStatus("stopped", message);
      return;
    }
    const delay = backoffDelay(this.attempt++);
    this.setStatus("reconnecting", message, delay);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.run();
    }, delay);
  }

  close() {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.child?.kill();
    this.child = null;
  }
}

export class LiveHub {
  private readonly feeds = new Map<string, Feed>();

  constructor(private readonly spawn: Spawner) {}

  /** Follows the given feeds; returns the unfollow function. */
  subscribe(subscriber: FeedSubscriber, specs: readonly FeedSpec[]): () => void {
    const joined: Feed[] = [];
    for (const spec of specs) {
      let feed = this.feeds.get(spec.key);
      const fresh = !feed;
      if (!feed) {
        feed = new Feed(spec, this.spawn);
        this.feeds.set(spec.key, feed);
      }
      feed.subscribers.add(subscriber);
      joined.push(feed);
      subscriber.send("feed", feed.status);
      if (fresh) feed.start();
    }
    return () => {
      for (const feed of joined) {
        feed.subscribers.delete(subscriber);
        if (feed.subscribers.size === 0) {
          feed.close();
          if (this.feeds.get(feed.spec.key) === feed) this.feeds.delete(feed.spec.key);
        }
      }
    };
  }

  /** Feeds with a running or retrying child (for tests and diagnostics). */
  activeFeeds(): string[] {
    return [...this.feeds.keys()];
  }

  /** Stops all active feed children immediately (used on graceful server shutdown). */
  closeAll(): void {
    for (const feed of this.feeds.values()) feed.close();
    this.feeds.clear();
  }
}
