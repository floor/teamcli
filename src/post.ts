// Messages in and out. When TalkyAI's hub runs on this machine it carries and stores them: the
// daemon holds one TalkyAI seat for each `turns` seat, and one for TeamCLI itself in each team,
// `team@<team>`, and follows one event stream for all of them. A terminal seat holds its own
// TalkyAI seat, through its CLI's hooks. Without a hub, messages go straight into the queues of
// this machine's seats, and other machines are out of reach.
import { existsSync, watch } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname } from 'node:path';
import { RESERVED, type Config, type Team } from './config.ts';
import { DeadlineQueue, systemClock, type Clock } from './deadlines.ts';
import { UserError } from './errors.ts';
import { legacyAddress, legacyLabel } from './legacy-sender.ts';
import type { Seats } from './seats.ts';
import { shortId, type EventRow, type MessageRow, type SeatState, type Store } from './store.ts';
import { POLL_FALLBACK_ENV } from './stream.ts';
import { HubError, type Hub, type HubEvent, type Presence, type PresenceBinding, type Recipient } from './talky.ts';

/** Targeted presence renewal interval for active working seats when using legacy presence renewals. */
export const PRESENCE_LEASE_MS = 60_000;
/** Initial reconnect / rebind backoff after the hub or presence stream drops. */
export const RECONNECT_BASE_MS = 1_000;
/** Upper bound for hub reconnect / presence rebind backoff while unreachable. */
export const RECONNECT_MAX_MS = 30_000;
/** Explicit opt-in switch disabling connection-bound presence and forcing legacy 60 s working renewals. */
export const LEGACY_PRESENCE_FALLBACK_ENV = 'TEAM_LEGACY_PRESENCE';
const DAEMON_TICK_ENV = 'TEAM_DAEMON_TICK';
export const useLegacyPresenceFallback = (env: Record<string, string | undefined> = process.env): boolean =>
  env[LEGACY_PRESENCE_FALLBACK_ENV] === '1'
  || env[DAEMON_TICK_ENV] === '1'
  || env[POLL_FALLBACK_ENV] === '1';

const UNBIND_RETRY_DELAYS_MS = [15, 30, 60] as const;

export interface PostOptions {
  config: Config;
  store: Store;
  seats: Seats;
  hub: Hub | null;
  clock?: Clock;
  /** Targeted presence lease interval for active working seats in legacy presence mode (default 60_000 ms). */
  presenceLeaseMs?: number;
  /** Initial reconnect / rebind backoff on hub or bound-stream failure (default 1_000 ms). */
  reconnectBaseMs?: number;
  /** Maximum reconnect / rebind backoff on repeated failures (default 30_000 ms). */
  reconnectMaxMs?: number;
  /** Restore legacy minute-tick behavior (disable targeted lease timers and bound presence). */
  legacyTick?: boolean;
  /** Force legacy working-presence renewals even when the hub advertises connection-bound presence. */
  legacyPresence?: boolean;
  /** Receives TalkyAI `/v0/events` relevant to terminal seats (`ready`, `message`, `read`). */
  onHubEvent?: (event: HubEvent) => void;
}

/** What TeamCLI puts before a message's text, for the TeamCLI that receives it. It never reaches a turn. */
const FLAGS = /^\[team: ([a-z ]+)\]\n/;

const LEGACY = /^\[team: 0\.5 ([^\s\]]+)( now)?\]\n/;

export interface Outgoing {
  /** Owner is a display label. The reserved address is still the actual reply route. */
  ownerInbox?: boolean;
  legacy?: string;
  from: string;
  to: string;
  text: string;
  task?: boolean;
  now?: boolean;
  replyTo?: string | null;
  notice?: boolean;
}

export interface Sent {
  id: string;
  to: string;
  word: string;
}

const parts = (address: string): { seat: string; team: string } => {
  const [seat = '', team = ''] = address.split('@');
  return { seat, team };
};

function presenceOf(state: SeatState): Presence {
  if (state === 'idle') return 'idle';
  if (state === 'working' || state === 'starting') return 'working';
  return 'blocked'; // stopped, blocked, out of quota, failed: a message waits, and the sender sees why
}

interface ActiveBinding {
  readonly address: string;
  readonly epoch: number;
  readonly sessionId: string;
  readonly binding: PresenceBinding;
}

export class Post {
  readonly #config: Config;
  readonly #store: Store;
  readonly #seats: Seats;
  readonly #hub: Hub | null;
  readonly #clock: Clock;
  readonly #deadlines: DeadlineQueue;
  readonly #presenceLeaseMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #legacyTick: boolean;
  readonly #legacyPresence: boolean;
  readonly #onHubEvent: (event: HubEvent) => void;
  readonly #unsubStore: () => void;
  readonly #stop = new AbortController();
  readonly #bindings = new Map<string, ActiveBinding>();
  readonly #connecting = new Map<string, AbortController>();
  readonly #seatOps = new Map<string, Promise<void>>();
  readonly #rebindBackoff = new Map<string, number>();
  #boundSupported = false;
  #syncing: Promise<void> | null = null;
  #syncAgain = false;

  constructor(options: PostOptions) {
    this.#config = options.config;
    this.#store = options.store;
    this.#seats = options.seats;
    this.#hub = options.hub;
    this.#clock = options.clock ?? systemClock;
    this.#deadlines = new DeadlineQueue(this.#clock);
    this.#presenceLeaseMs = options.presenceLeaseMs ?? PRESENCE_LEASE_MS;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? RECONNECT_BASE_MS;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? RECONNECT_MAX_MS;
    this.#legacyTick = options.legacyTick === true;
    this.#legacyPresence = options.legacyPresence ?? useLegacyPresenceFallback();
    this.#onHubEvent = options.onHubEvent ?? ((event) => {
      if (typeof options.seats.onHubEvent === 'function') options.seats.onHubEvent(event);
    });
    if (this.#hub !== null) {
      options.seats.notify = (from, to, text) => {
        void this.send({ from: `${RESERVED}@${from.name}`, to, text, notice: true }).catch((error: Error) => console.error(error));
      };
    }
    this.#unsubStore = options.store.listen((event) => this.#follow(event));
  }

  /** True when TalkyAI carries the messages. */
  get carried(): boolean {
    return this.#hub !== null;
  }

  /** True when the hub currently advertises connection-bound presence and fallback is not forced. */
  get boundSupported(): boolean {
    return this.#useBoundMode();
  }

  /** Sorted addresses of held `turns` seats currently holding a confirmed bound presence stream. */
  get boundSeats(): string[] {
    return [...this.#bindings.keys()].sort();
  }

  /** Sorted keys of armed presence-lease or rebind deadlines (empty when idle or cleanly bound). */
  get pendingDeadlines(): string[] {
    return this.#deadlines.keys();
  }

  /** Number of underlying timers held for presence leases or rebind backoff (0 when idle or bound). */
  get timerCount(): number {
    return this.#deadlines.timerCount;
  }

  /** Joins every seat, detects hub capabilities, takes in what came while away, and follows the hub. */
  async open(): Promise<void> {
    if (this.#hub === null) return;
    await this.#refreshCapabilities();
    await this.sync();
    void this.#loop();
  }

  close(): void {
    this.#stop.abort();
    this.#unsubStore();
    this.#deadlines.close();
    for (const ctrl of this.#connecting.values()) ctrl.abort();
    this.#connecting.clear();
    for (const active of this.#bindings.values()) active.binding.close();
    this.#bindings.clear();
    this.#rebindBackoff.clear();
  }

  // Out

  /** Sends one message, and says what became of it: `started`, `queued`, `held: …` or `on the way to <machine>`. */
  async send(out: Outgoing): Promise<Sent> {
    const to = parts(out.to);
    if (to.seat === '' || to.team === '') throw new UserError(`"${out.to}" is not an address`, 'write <seat>@<team>');
    const entity = this.#config.entityOf(to.team);
    const local = this.#config.localTeams().find((team) => team.name === to.team);
    const seat = local?.seats[to.seat];
    if (to.seat !== RESERVED && local !== undefined && seat === undefined) {
      throw new UserError(`${to.team} has no seat "${to.seat}"`, `it has: ${Object.keys(local.seats).join(', ')}`);
    }
    const task = out.task === true && out.notice !== true;
    if (out.legacy && task) throw new UserError('a 0.5 seat cannot receive 1.0 task answers', 'use plain send, or --wait for a local turn');
    const senderLabel = out.legacy ? legacyLabel(out.legacy) : out.from;
    const replyTo = out.replyTo ?? null;
    // Capture the sending turn before any I/O. Only an accepted message answers its tasks.
    const source = parts(out.from);
    const turn = this.#seats.running(source.team, source.seat);
    const accepted = () => {
      if (turn !== null) this.#store.answered(turn.id, out.to, replyTo);
    };

    if (this.#hub === null) {
      if (local === undefined) {
        throw new UserError(`${to.team} runs on ${entity.teams[to.team]}, and only TalkyAI carries messages between machines`, 'start its hub: talky hub');
      }
      if (to.seat === RESERVED) {
        // A person's own messages wait here for `team inbox`, as they would in TalkyAI.
        const { id } = this.#store.enqueue({ team: local.name, seat: RESERVED, sender: senderLabel, text: out.text, kind: out.notice ? 'notice' : 'message', replyTo });
        accepted();
        this.#store.event('message', local.name, RESERVED, { message: id, word: 'for a person: team inbox' });
        return { id, to: out.to, word: 'for a person: team inbox' };
      }
      if (seat?.runner === 'terminal') throw new UserError(`${out.to} reads its messages through TalkyAI, whose hub is not running`);
      const { id } = this.#seats.receive(local, to.seat, { sender: senderLabel, text: out.text, kind: out.notice ? 'notice' : out.ownerInbox ? 'owner' : 'message', task, replyTo });
      accepted();
      return { id, to: out.to, word: await this.#arrived(local, to.seat, id, out.now === true) };
    }

    // `now` travels only to another machine: here, this daemon stops the turn itself, once.
    const flags = [];
    if (out.legacy) flags.push('0.5 ' + out.legacy);
    else if (task) flags.push('task');
    if (out.ownerInbox) flags.push('owner');
    if (out.now && local === undefined) flags.push('now');
    // Escape a literal header even when there are no flags of our own.
    if (!flags.length && (LEGACY.test(out.text) || FLAGS.test(out.text))) flags.push('literal');
    const id = Bun.randomUUIDv7();
    const sender = this.#hub.seats().includes(out.from) || await this.#hub.borrow(out.from) ? out.from : null;
    if (sender === null) throw new UserError(`${out.from} has not joined TalkyAI, so it cannot send`);
    const sent = await this.#hub.send(sender, {
      messageId: id, to: out.to, text: flags.length === 0 ? out.text : `[team: ${flags.join(' ')}]\n${out.text}`,
      kind: out.notice ? 'notice' : 'message', replyTo,
    });
    accepted();
    const recipient = sent.recipients.find((one) => one.seat === out.to);
    if (local === undefined) return { id, to: out.to, word: `on the way to ${entity.teams[to.team]}` };
    if (to.seat === RESERVED) return { id, to: out.to, word: 'for a person: team inbox' };
    if (seat?.runner === 'terminal') return { id, to: out.to, word: this.#terminalWord(recipient) };
    await this.#collect(out.to); // the stream would bring it too; this answers the sender sooner
    return { id, to: out.to, word: await this.#arrived(local, to.seat, id, out.now === true) };
  }

  /** The word for a message to a seat of this machine, once its turn has had the chance to begin. */
  async #arrived(team: Team, seat: string, id: string, now: boolean): Promise<string> {
    let note = '';
    if (now && this.#seats.running(team.name, seat) !== null && !await this.#seats.cut(team, seat)) {
      note = ' (--now is not proved on this CLI: it comes after the running turn)';
    }
    await this.#seats.settle(team.name, seat);
    return this.#seats.word(team.name, seat, id) + note;
  }

  #terminalWord(recipient: Recipient | undefined): string {
    if (recipient === undefined) return 'queued';
    if (recipient.push === 'notified') return 'started';
    if (recipient.state === 'blocked') return `held: a dialog is open${recipient.away ? `, ${recipient.away}` : ''}`;
    if (recipient.state === 'offline') return 'held: its terminal is closed';
    return 'queued';
  }

  // In

  /** The TalkyAI seats this daemon holds: TeamCLI's own in each team, and each `turns` seat. */
  #held(): Map<string, { team: Team; seat: string }> {
    const held = new Map<string, { team: Team; seat: string }>();
    for (const team of this.#config.localTeams()) {
      held.set(`${RESERVED}@${team.name}`, { team, seat: RESERVED });
      for (const seat of Object.values(team.seats)) if (seat.runner === 'turns') held.set(`${seat.name}@${team.name}`, { team, seat: seat.name });
    }
    return held;
  }

  /**
   * Reconciles held TalkyAI seats against current config (joining added seats, leaving removed
   * seats) and reasserts presence. Called on startup, config/roster changes, and hub reconnect
   * (plus every minute only in explicit opt-in fallback mode).
   */
  sync(): Promise<void> {
    if (this.#hub === null || this.#stop.signal.aborted) return Promise.resolve();
    if (this.#syncing !== null) {
      this.#syncAgain = true;
      return this.#syncing;
    }
    let finished = false;
    const run = (async () => {
      try {
        do {
          this.#syncAgain = false;
          await this.#syncOnce();
        } while (this.#syncAgain && !this.#stop.signal.aborted);
      } finally {
        finished = true;
        this.#syncing = null;
      }
    })();
    if (!finished) this.#syncing = run;
    return run;
  }

  async #syncOnce(): Promise<void> {
    const hub = this.#hub;
    if (hub === null || this.#stop.signal.aborted) return;
    const held = this.#held();
    for (const gone of hub.seats().filter((seat) => !held.has(seat))) {
      this.#deadlines.cancel(`lease:${gone}`);
      this.#releaseBinding(gone);
      await hub.leave(gone);
    }
    for (const [address, { team, seat }] of held) {
      if (this.#stop.signal.aborted) return;
      if (!hub.seats().includes(address)) {
        await hub.join(address, { pid: process.pid, cwd: team.root, machine: hostname() });
        await this.#collect(address);
      }
      if (seat !== RESERVED) await this.#presence(team.name, seat);
    }
  }

  async #loop(): Promise<void> {
    const hub = this.#hub!;
    let backoffMs = this.#reconnectBaseMs;
    let needSync = false;
    while (!this.#stop.signal.aborted) {
      try {
        for await (const event of hub.events(this.#stop.signal)) {
          if (this.#stop.signal.aborted) return;
          if (event.type === 'ready') {
            backoffMs = this.#reconnectBaseMs;
            const prevBound = this.#boundSupported;
            await this.#refreshCapabilities();
            if (needSync || prevBound !== this.#boundSupported || this.#needsPresenceResync()) {
              needSync = false;
              await this.sync().catch(() => {});
            }
            for (const address of this.#held().keys()) await this.#collect(address);
            this.#onHubEvent(event);
            continue;
          }
          if (event.type === 'message') {
            if (this.#held().has(event.seat)) await this.#collect(event.seat);
            else this.#onHubEvent(event);
            continue;
          }
          if (event.type === 'read') {
            this.#onHubEvent(event);
          }
        }
      } catch (error) {
        if (this.#stop.signal.aborted) return;
        if (!(error instanceof HubError) && (error as { code?: string }).code !== 'ECONNREFUSED') console.error(error);
      }
      if (this.#stop.signal.aborted) return;
      needSync = true;
      await this.#waitReconnect(backoffMs);
      if (this.#stop.signal.aborted) return;
      backoffMs = Math.min(this.#reconnectMaxMs, backoffMs * 2);
      try {
        await this.#refreshCapabilities();
        await this.sync(); // a hub that started again knows no presence of ours
        needSync = false;
      } catch {
        // Still unreachable; will re-sync on next attempt or `ready`.
      }
    }
  }

  /** Bounded abortable reconnect wait; wakes early if `hub.sock` appears in the hub directory. */
  async #waitReconnect(ms: number): Promise<void> {
    const hub = this.#hub;
    if (hub === null || this.#stop.signal.aborted) return;
    await new Promise<void>((resolveWait) => {
      let settled = false;
      let watcher: ReturnType<typeof watch> | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this.#stop.signal.removeEventListener('abort', done);
        this.#clock.clearTimeout(timer);
        if (watcher !== null) {
          try { watcher.close(); } catch { /* already closed */ }
          watcher = null;
        }
        resolveWait();
      };
      this.#stop.signal.addEventListener('abort', done, { once: true });
      const timer = this.#clock.setTimeout(done, ms);
      const sockDir = dirname(hub.socket);
      const sockName = basename(hub.socket);
      if (existsSync(sockDir)) {
        try {
          watcher = watch(sockDir, { persistent: false }, (_event, filename) => {
            if (filename === null || String(filename) === sockName) {
              if (existsSync(hub.socket)) done();
            }
          });
          watcher.on('error', () => {
            if (watcher !== null) {
              try { watcher.close(); } catch { /* ignore */ }
              watcher = null;
            }
          });
        } catch {
          watcher = null;
        }
      }
    });
  }

  /** Takes in the unread messages of one address. A message seen before is not taken twice. */
  async #collect(address: string): Promise<void> {
    const hub = this.#hub;
    const target = this.#held().get(address);
    if (hub === null || target === undefined) return;
    for (const message of await hub.unread(address)) {
      const known = this.#store.message(message.messageId);
      if (known !== null) {
        if (known.done === 1) await hub.read(address, [known.id]); // read before, its receipt lost
        continue;
      }
      // Only a TeamCLI transport can carry a 0.5 label. It cannot confer a native seat's identity.
      const legacy = message.from.startsWith(RESERVED + '@') ? LEGACY.exec(message.text) : null;
      const origin = legacy?.[1];
      const external = legacyAddress(origin);
      const flags = external ? [legacy?.[2]?.trim()] : FLAGS.exec(message.text)?.[1]?.split(' ') ?? [];
      const text = message.text.replace(external ? LEGACY : FLAGS, '');
      const owner = !external && message.from.startsWith(RESERVED + '@') && flags.includes('owner') && flags.includes('task');
      const fields = {
        id: message.messageId, sender: external ? legacyLabel(origin) : message.from, text, at: Date.parse(message.sentAt) || Date.now(),
        kind: message.kind === 'notice' ? 'notice' as const : owner ? 'owner' as const : 'message' as const, task: flags.includes('task'), replyTo: message.replyTo ?? null,
      };
      if (target.seat === RESERVED) {
        this.#store.enqueue({ ...fields, team: target.team.name, seat: RESERVED });
        this.#store.event('message', target.team.name, RESERVED, { message: fields.id, word: 'for a person: team inbox' });
        continue;
      }
      this.#seats.receive(target.team, target.seat, fields);
      if (flags.includes('now') && this.#seats.running(target.team.name, target.seat) !== null) await this.#seats.cut(target.team, target.seat);
    }
  }

  #useBoundMode(): boolean {
    return !this.#legacyTick
      && !this.#legacyPresence
      && this.#boundSupported
      && this.#hub !== null
      && typeof this.#hub.bindPresence === 'function';
  }

  async #refreshCapabilities(): Promise<void> {
    if (this.#hub === null || this.#stop.signal.aborted || this.#legacyTick || this.#legacyPresence) {
      this.#boundSupported = false;
      return;
    }
    if (typeof this.#hub.health === 'function') {
      try {
        const info = await this.#hub.health();
        // Keep the last known capability on transient unreachable errors (`info === null`) so
        // brief outages stay on bounded rebind backoff instead of arming phantom lease timers.
        if (info !== null) {
          this.#boundSupported = info.protocol === 0 && info.capabilities?.connection_bound_presence === true;
        }
      } catch {
        // Transient error: preserve last known capability.
      }
      return;
    }
    if (typeof this.#hub.supportsBoundPresence !== 'function') {
      this.#boundSupported = false;
      return;
    }
    try {
      this.#boundSupported = await this.#hub.supportsBoundPresence();
    } catch {
      this.#boundSupported = false;
    }
  }

  #needsPresenceResync(): boolean {
    if (this.#hub === null) return false;
    const useBound = this.#useBoundMode();
    for (const [address, { team, seat }] of this.#held()) {
      if (seat === RESERVED) continue;
      const row = this.#store.seat(team.name, seat);
      if (row === null) continue;
      if (presenceOf(row.state) === 'working') {
        if (useBound && !this.#bindings.has(address)) return true;
        if (!useBound && this.#bindings.has(address)) return true;
      } else if (this.#bindings.has(address)) {
        return true;
      }
    }
    return false;
  }

  #abortConnecting(address: string): void {
    const ctrl = this.#connecting.get(address);
    if (ctrl !== undefined) {
      this.#connecting.delete(address);
      ctrl.abort();
    }
  }

  #releaseBinding(address: string, preserveBackoff = false): void {
    this.#abortConnecting(address);
    this.#deadlines.cancel(`rebind:${address}`);
    if (!preserveBackoff) this.#rebindBackoff.delete(address);
    const active = this.#bindings.get(address);
    if (active !== undefined) {
      // Remove BEFORE closing so `binding.closed` recognizes an intentional close and never rebinds.
      this.#bindings.delete(address);
      active.binding.close();
    }
  }

  #withSeatLock(address: string, work: () => Promise<void>): Promise<void> {
    const prev = this.#seatOps.get(address) ?? Promise.resolve();
    const next = prev.then(work, work);
    const quiet = next.catch(() => {});
    this.#seatOps.set(address, quiet);
    void quiet.then(() => {
      if (this.#seatOps.get(address) === quiet) this.#seatOps.delete(address);
    });
    return next;
  }

  async #sleepAbortable(ms: number): Promise<void> {
    if (this.#stop.signal.aborted) return;
    await new Promise<void>((resolveWait) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        this.#stop.signal.removeEventListener('abort', finish);
        this.#clock.clearTimeout(timer);
        resolveWait();
      };
      this.#stop.signal.addEventListener('abort', finish, { once: true });
      const timer = this.#clock.setTimeout(finish, ms);
    });
  }

  async #rejoinSeat(teamName: string, seatName: string): Promise<boolean> {
    const hub = this.#hub;
    if (hub === null || this.#stop.signal.aborted) return false;
    const address = `${seatName}@${teamName}`;
    const target = this.#held().get(address);
    if (target === undefined || target.seat === RESERVED) return false;
    await hub.join(address, { pid: process.pid, cwd: target.team.root, machine: hostname() });
    return true;
  }

  async #presence(team: string, seat: string): Promise<void> {
    const address = `${seat}@${team}`;
    if (this.#stop.signal.aborted || this.#hub === null) return;
    const row = this.#store.seat(team, seat);
    // Cancel any in-flight bind immediately if the seat left `working` so `idle`/`stopped` never waits.
    if (row === null || presenceOf(row.state) !== 'working') {
      this.#abortConnecting(address);
    }
    return this.#withSeatLock(address, () => this.#applyPresence(team, seat));
  }

  async #applyPresence(team: string, seat: string): Promise<void> {
    const hub = this.#hub;
    const address = `${seat}@${team}`;
    if (this.#stop.signal.aborted || hub === null) return;
    const row = this.#store.seat(team, seat);
    if (seat === RESERVED || row === null || !this.#held().has(address) || !hub.seats().includes(address)) {
      this.#deadlines.cancel(`lease:${address}`);
      this.#releaseBinding(address);
      return;
    }

    const presence = presenceOf(row.state);
    const away = row.state === 'idle' || row.state === 'working' || row.state === 'starting'
      ? null
      : `${row.state}${row.reason ? `: ${row.reason}` : ''}`.split('\n')[0]!.slice(0, 300);

    // Non-working presence (`idle`, `blocked`): release any working-turn stream first, then publish.
    if (presence !== 'working') {
      this.#deadlines.cancel(`lease:${address}`);
      // Retry transient `stale_session` both when releasing a confirmed binding and when bound mode
      // is active (an in-flight `#openBinding` aborted moments earlier may still be draining EOF at the hub).
      const retryStale = this.#bindings.has(address) || this.#useBoundMode();
      this.#releaseBinding(address);
      await this.#postUnboundPresence(address, presence, retryStale);
      if (this.#stop.signal.aborted) return;
      await hub.away(address, away);
      return;
    }

    // Working presence when connection-bound mode is unavailable or explicitly disabled: legacy lease renewals.
    if (!this.#useBoundMode()) {
      this.#releaseBinding(address);
      this.#updateLease(team, seat, 'working');
      await hub.presence(address, 'working');
      if (this.#stop.signal.aborted) return;
      await hub.away(address, null);
      return;
    }

    // Connection-bound mode for working held `turns` seats:
    // Hold one dedicated Unix stream per working turn, require matching `session_id` on writes,
    // and never run 60 s renewal timers while a binding is confirmed.
    this.#deadlines.cancel(`rebind:${address}`);
    let active = this.#bindings.get(address);
    const currentEpoch = typeof hub.epochOf === 'function' ? hub.epochOf(address) : null;
    if (active !== undefined && currentEpoch !== null && active.epoch !== currentEpoch) {
      this.#releaseBinding(address);
      active = undefined;
    }

    let rejoinedOnce = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.#stop.signal.aborted) return;
      const latest = this.#store.seat(team, seat);
      if (latest === null || !this.#held().has(address) || presenceOf(latest.state) !== 'working') return;

      try {
        if (active === undefined) {
          active = await this.#openBinding(team, seat);
          if (active === undefined) return; // stopped or transitioned away from working while binding
        }
        // Confirmed binding: disable legacy renewal timer for this working seat.
        this.#deadlines.cancel(`lease:${address}`);
        await hub.presence(address, 'working', { sessionId: active.sessionId });
        if (this.#stop.signal.aborted) return;
        await hub.away(address, null);
        return;
      } catch (error) {
        if (this.#stop.signal.aborted || (error instanceof HubError && error.code === 'aborted')) return;
        this.#releaseBinding(address, true);
        active = undefined;

        if (this.#isUnsupportedBoundError(error)) {
          this.#rebindBackoff.delete(address);
          this.#boundSupported = false;
          const after = this.#store.seat(team, seat);
          if (after !== null && presenceOf(after.state) === 'working' && !this.#stop.signal.aborted) {
            this.#updateLease(team, seat, 'working');
            await hub.presence(address, 'working');
            if (!this.#stop.signal.aborted) await hub.away(address, null);
          }
          return;
        }

        const isEpochStale = error instanceof HubError
          && (error.code === 'stale_epoch' || error.code === 'unknown_address');
        if (isEpochStale && !rejoinedOnce && attempt < 2) {
          rejoinedOnce = true;
          const rejoined = await this.#rejoinSeat(team, seat).catch(() => false);
          if (!rejoined) {
            this.#scheduleRebind(team, seat);
            return;
          }
          continue;
        }
        if (error instanceof HubError && error.code === 'stale_session' && attempt < 2) {
          continue;
        }

        if (!(error instanceof HubError) && (error as { code?: string }).code !== 'ECONNREFUSED') console.error(error);
        const after = this.#store.seat(team, seat);
        if (after !== null && this.#held().has(address) && presenceOf(after.state) === 'working' && !this.#stop.signal.aborted) {
          this.#scheduleRebind(team, seat);
        }
        return;
      }
    }
  }

  async #openBinding(team: string, seat: string): Promise<ActiveBinding | undefined> {
    const hub = this.#hub!;
    const address = `${seat}@${team}`;
    const sessionId = crypto.randomUUID();
    const ctrl = new AbortController();
    const onStop = (): void => ctrl.abort();
    this.#stop.signal.addEventListener('abort', onStop, { once: true });
    this.#connecting.set(address, ctrl);

    let binding: PresenceBinding;
    try {
      binding = await hub.bindPresence(address, sessionId, ctrl.signal);
    } finally {
      this.#stop.signal.removeEventListener('abort', onStop);
      if (this.#connecting.get(address) === ctrl) this.#connecting.delete(address);
    }

    const latest = this.#store.seat(team, seat);
    if (
      this.#stop.signal.aborted
      || ctrl.signal.aborted
      || latest === null
      || !this.#held().has(address)
      || presenceOf(latest.state) !== 'working'
    ) {
      binding.close();
      return undefined;
    }

    const active: ActiveBinding = { address, epoch: binding.epoch, sessionId: binding.sessionId, binding };
    this.#bindings.set(address, active);
    this.#rebindBackoff.delete(address);
    this.#deadlines.cancel(`lease:${address}`);
    this.#deadlines.cancel(`rebind:${address}`);

    void binding.closed.then(() => {
      if (this.#stop.signal.aborted) return;
      // Stale-close guard: only react if this exact binding is still current.
      if (this.#bindings.get(address) !== active) return;
      this.#bindings.delete(address);
      const after = this.#store.seat(team, seat);
      if (after === null || !this.#held().has(address) || presenceOf(after.state) !== 'working') return;
      this.#scheduleRebind(team, seat);
    });

    return active;
  }

  async #postUnboundPresence(address: string, state: Presence, hadBinding: boolean): Promise<void> {
    const hub = this.#hub!;
    const delays = hadBinding ? UNBIND_RETRY_DELAYS_MS : [];
    for (let i = 0; ; i += 1) {
      if (this.#stop.signal.aborted) return;
      try {
        await hub.presence(address, state);
        return;
      } catch (error) {
        if (error instanceof HubError && error.code === 'stale_session' && i < delays.length) {
          // Wait briefly for the hub to process Unix socket EOF from our closed working stream.
          await this.#sleepAbortable(delays[i]!);
          continue;
        }
        throw error;
      }
    }
  }

  #isUnsupportedBoundError(error: unknown): boolean {
    if (!(error instanceof HubError)) return false;
    return error.code === 'unsupported'
      || error.code === 'not_found'
      || error.status === 501
      || (error.status === 404 && error.code === 'bad_request');
  }

  #scheduleRebind(team: string, seat: string): void {
    if (this.#stop.signal.aborted || this.#legacyTick || this.#legacyPresence || this.#hub === null) return;
    const address = `${seat}@${team}`;
    const key = `rebind:${address}`;
    if (this.#deadlines.has(key)) return;
    const delay = this.#rebindBackoff.get(address) ?? this.#reconnectBaseMs;
    this.#rebindBackoff.set(address, Math.min(this.#reconnectMaxMs, delay * 2));
    this.#deadlines.set(key, this.#clock.now() + delay, () => {
      void this.#rebindAttempt(team, seat);
    });
  }

  async #rebindAttempt(team: string, seat: string): Promise<void> {
    const address = `${seat}@${team}`;
    if (this.#stop.signal.aborted || this.#hub === null) return;
    const row = this.#store.seat(team, seat);
    if (row === null || !this.#held().has(address) || presenceOf(row.state) !== 'working') {
      this.#rebindBackoff.delete(address);
      return;
    }
    await this.#refreshCapabilities();
    try {
      await this.#presence(team, seat);
    } catch (error) {
      if (this.#stop.signal.aborted) return;
      if (!(error instanceof HubError) && (error as { code?: string }).code !== 'ECONNREFUSED') console.error(error);
      const latest = this.#store.seat(team, seat);
      if (latest !== null && this.#held().has(address) && presenceOf(latest.state) === 'working') {
        this.#scheduleRebind(team, seat);
      }
    }
  }

  /**
   * Legacy fallback renewal for TalkyAI hubs that lack connection-bound presence (or when
   * `TEAM_LEGACY_PRESENCE=1` is set): renews expiring `working` hook presence every 60 s ONLY for
   * working seats without a confirmed bound stream.
   */
  #updateLease(team: string, seat: string, presence: Presence): void {
    const address = `${seat}@${team}`;
    const key = `lease:${address}`;
    if (
      this.#legacyTick
      || this.#stop.signal.aborted
      || this.#hub === null
      || presence !== 'working'
      || this.#bindings.has(address)
    ) {
      this.#deadlines.cancel(key);
      return;
    }
    this.#deadlines.set(key, this.#clock.now() + this.#presenceLeaseMs, () => {
      void this.#renewLease(team, seat);
    });
  }

  async #renewLease(team: string, seat: string): Promise<void> {
    const address = `${seat}@${team}`;
    if (this.#stop.signal.aborted || this.#hub === null) return;
    if (!this.#held().has(address) || this.#bindings.has(address)) {
      this.#deadlines.cancel(`lease:${address}`);
      return;
    }
    const row = this.#store.seat(team, seat);
    if (row === null || presenceOf(row.state) !== 'working') {
      this.#deadlines.cancel(`lease:${address}`);
      return;
    }
    try {
      await this.#presence(team, seat);
    } catch (error) {
      if (this.#stop.signal.aborted) return;
      if (!(error instanceof HubError) && (error as { code?: string }).code !== 'ECONNREFUSED') console.error(error);
      // Keep the expiring lease armed while the seat stays working in legacy mode so renewal is never dropped.
      const latest = this.#store.seat(team, seat);
      if (latest !== null && presenceOf(latest.state) === 'working' && !this.#bindings.has(address)) {
        this.#updateLease(team, seat, 'working');
      }
    }
  }

  /** What the store records, and what TalkyAI must hear of it. */
  #follow(event: EventRow): void {
    const { team, seat } = event;
    if (team === null || seat === null) return;
    const later = (work: Promise<unknown>): void => void work.catch((error: Error) => console.error(error));
    if (event.type === 'seat.state' && this.#hub !== null) later(this.#presence(team, seat));
    if (event.type === 'message' && event.data.word === 'started' && this.#hub !== null) {
      later(this.#hub.read(`${seat}@${team}`, [String(event.data.message)]));
    }
    if (event.type === 'turn.ended' && event.data.outcome === 'done') this.#tasks(team, seat, Number(event.data.turn));
  }

  /** A task never ends in silence: its sender gets the turn's last text, marked as automatic. */
  #tasks(teamName: string, seat: string, turnId: number): void {
    const turn = this.#store.turn(turnId);
    const team = this.#config.localTeams().find((one) => one.name === teamName);
    if (turn === null || team === undefined) return;
    for (const task of this.#store.messagesOf(turnId).filter((message) => message.task === 1 && message.answered === 0)) {
      this.#store.answered(turnId, task.sender, task.id);
      const text = task.kind === 'owner'
        ? `${seat}@${teamName} replied to ${shortId(task.id)}\n\n${turn.text}`
        : `Automatic answer: ${seat}@${teamName} ended its turn on your task ${shortId(task.id)} without replying. Its last words:\n\n${turn.text}`;
      later(this.send({ from: `${RESERVED}@${teamName}`, to: task.sender, text, notice: true, replyTo: task.id }));
    }
    function later(work: Promise<unknown>): void {
      void work.catch((error: Error) => console.error(error));
    }
  }

  // A person's own messages: those to `team@<team>`

  /** The messages of a seat, or a person's when `seat` is TeamCLI's own; a person reading them marks them read. */
  async inbox(team: Team, seat: string, all: boolean): Promise<MessageRow[]> {
    const rows = this.#store.inbox(team.name, seat, all);
    if (seat === RESERVED) {
      const unread = rows.filter((row) => row.done === 0).map((row) => row.id);
      this.#store.markDone(unread);
      if (this.#hub !== null) await this.#hub.read(`${RESERVED}@${team.name}`, unread).catch(() => {});
    }
    return rows;
  }
}
