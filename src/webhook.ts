// The webhook: each event goes, in order, to every client that gave an address (design, section
// 12). New events deliver immediately to healthy clients; a failing client schedules its own
// persisted retry deadline with bounded exponential backoff, for as long as the event is kept.
// An event may arrive twice, and its id tells.
import type { Config } from './config.ts';
import { DeadlineQueue, systemClock, type Clock } from './deadlines.ts';
import type { ClientRow, EventRow, Store } from './store.ts';

const POST_MS = 10_000;
const BATCH = 200;
/** Initial retry backoff for a failing webhook receiver. */
export const WEBHOOK_RETRY_BASE_MS = 5_000;
/** Upper bound on per-client webhook retry backoff. */
export const WEBHOOK_RETRY_MAX_MS = 60_000;

export interface WebhooksOptions {
  store: Store;
  config: Config;
  clock?: Clock;
  /** Custom delivery function for deterministic offline tests. */
  post?: (client: ClientRow, event: PublicEvent) => Promise<string | null>;
  /** Initial retry delay for a failing client (default 5_000 ms). */
  baseRetryMs?: number;
  /** Maximum retry delay for a failing client (default 60_000 ms). */
  maxRetryMs?: number;
  /** Restore legacy minute-tick retry behavior (no internal per-client retry timers). */
  legacyTick?: boolean;
}

/** An event as programs read it, by the webhook or by `team events --json`. */
export interface PublicEvent {
  id: number;
  at: string;
  type: string;
  entity: string | null;
  team: string | null;
  seat: string | null;
  data: Record<string, unknown>;
}

export function publicEvent({ id, at, type, team, seat, data }: EventRow, config: Pick<Config, 'entityOf'>): PublicEvent {
  let entity: string | null = null;
  try {
    entity = team === null ? null : config.entityOf(team).name;
  } catch {} // a team that is gone
  return { id, at: new Date(at).toISOString(), type, entity, team, seat, data };
}

export class Webhooks {
  readonly #store: Store;
  readonly #config: Config;
  readonly #clock: Clock;
  readonly #deadlines: DeadlineQueue;
  readonly #post: (client: ClientRow, event: PublicEvent) => Promise<string | null>;
  readonly #baseRetryMs: number;
  readonly #maxRetryMs: number;
  readonly #legacyTick: boolean;
  readonly #unsubStore: () => void;
  readonly #unsubClients: () => void;
  /** One delivery at a time, so events go in order; a call meanwhile asks for one more round. */
  #running: Promise<void> | null = null;
  #again = false;
  /** A forced retry (`deliver(true)`) came during a delivery: retry all failing clients next round. */
  #retryAll = false;
  /** Specific failing clients whose individual retry deadline arrived. */
  readonly #dueClients = new Set<string>();
  #closed = false;

  constructor(parts: WebhooksOptions) {
    this.#store = parts.store;
    this.#config = parts.config;
    this.#clock = parts.clock ?? systemClock;
    this.#deadlines = new DeadlineQueue(this.#clock);
    this.#post = parts.post ?? post;
    this.#baseRetryMs = parts.baseRetryMs ?? WEBHOOK_RETRY_BASE_MS;
    this.#maxRetryMs = parts.maxRetryMs ?? WEBHOOK_RETRY_MAX_MS;
    this.#legacyTick = parts.legacyTick === true;
    // A new event goes out at once to the clients that are not failing.
    this.#unsubStore = parts.store.listen(() => void this.deliver(false));
    this.#unsubClients = parts.store.listenClients((kind, name) => {
      if (this.#closed) return;
      if (kind === 'remove') {
        this.#deadlines.cancel(`retry:${name}`);
        this.#dueClients.delete(name);
      } else {
        void this.deliver(false);
      }
    });
  }

  /** Sorted keys of armed per-client retry deadlines (empty when all clients are healthy). */
  get pendingDeadlines(): string[] {
    return this.#deadlines.keys();
  }

  /** Number of underlying timers held for webhook retries (0 when idle/healthy). */
  get timerCount(): number {
    return this.#deadlines.timerCount;
  }

  /** Wakes pending deliveries on startup and restores persisted retry deadlines for failing clients. */
  open(): void {
    if (this.#closed) return;
    if (!this.#legacyTick) {
      const retries = new Map(this.#store.webhookRetries().map((row) => [row.client, row]));
      const now = this.#clock.now();
      for (const client of this.#store.clients()) {
        if (client.url === null || client.failing === null) continue;
        const saved = retries.get(client.name);
        const attempts = saved?.attempts ?? 1;
        const nextAt = saved?.nextAt ?? ((client.failed ?? now) + this.#baseRetryMs);
        if (saved === undefined) this.#store.setWebhookRetry(client.name, attempts, nextAt);
        this.#armRetry(client.name, nextAt);
      }
    }
    void this.deliver(false);
  }

  close(): void {
    this.#closed = true;
    this.#unsubStore();
    this.#unsubClients();
    this.#dueClients.clear();
    this.#deadlines.close();
  }

  /** Sends what each client has not had. `retry`: forces retrying every failing client now. */
  deliver(retry: boolean): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (retry) this.#retryAll = true;
    return this.#kick();
  }

  #deliverDue(name: string): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#dueClients.add(name);
    return this.#kick();
  }

  #kick(): Promise<void> {
    if (this.#running !== null) {
      this.#again = true;
      return this.#running;
    }
    let finished = false;
    const run = (async () => {
      try {
        do {
          this.#again = false;
          const tryAllFailing = this.#retryAll;
          this.#retryAll = false;
          const due = new Set(this.#dueClients);
          this.#dueClients.clear();
          for (const client of this.#store.clients()) {
            if (this.#closed) return;
            if (client.url === null) continue;
            if (client.failing !== null && !tryAllFailing && !due.has(client.name)) continue;
            await this.#send(client);
          }
        } while ((this.#again || this.#retryAll || this.#dueClients.size > 0) && !this.#closed);
      } catch (error) {
        console.error(error);
      } finally {
        finished = true;
        this.#running = null;
      }
    })();
    if (!finished) this.#running = run;
    return run;
  }

  #armRetry(name: string, nextAt: number): void {
    if (this.#closed || this.#legacyTick) return;
    this.#deadlines.set(`retry:${name}`, nextAt, () => {
      void this.#deliverDue(name);
    });
  }

  async #send(client: ClientRow): Promise<void> {
    let sent = client.sent;
    let sawEvents = false;
    for (;;) {
      if (this.#closed) return;
      const events = this.#store.events({ after: sent, limit: BATCH });
      if (events.length === 0) {
        // If all previously failing events aged out past retention, clear stale failing state.
        if (!sawEvents && client.failing !== null) {
          this.#store.clientSent(client.name, sent, null);
          this.#deadlines.cancel(`retry:${client.name}`);
        }
        break;
      }
      sawEvents = true;
      for (const event of events) {
        if (this.#closed) return;
        // Its own teams' events, and those of no team, such as an account's usage.
        if (event.team === null || client.teams.includes(event.team)) {
          const failing = await this.#post(client, publicEvent(event, this.#config));
          if (failing !== null) {
            this.#store.clientSent(client.name, sent, failing);
            if (!this.#legacyTick) {
              const attempts = (this.#store.webhookRetry(client.name)?.attempts ?? 0) + 1;
              const delay = Math.min(this.#maxRetryMs, this.#baseRetryMs * (2 ** Math.min(attempts - 1, 10)));
              const nextAt = this.#clock.now() + delay;
              this.#store.setWebhookRetry(client.name, attempts, nextAt);
              this.#armRetry(client.name, nextAt);
            }
            return;
          }
        }
        sent = event.id;
        this.#store.clientSent(client.name, sent, null);
        this.#deadlines.cancel(`retry:${client.name}`);
      }
    }
  }
}

/** Posts one event; null when the receiver took it, else why not. */
async function post(client: ClientRow, event: PublicEvent): Promise<string | null> {
  try {
    // A redirect would carry the secret to another address: it fails instead.
    const response = await fetch(client.url!, {
      redirect: 'error',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-team-secret': client.secret, 'x-team-event': String(event.id) },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(POST_MS),
    });
    if (response.ok) return null;
    return `the event ${event.id} got HTTP ${response.status}`;
  } catch (error) {
    return `the event ${event.id} was not sent: ${(error as Error).message}`;
  }
}
