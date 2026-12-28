// Hermetic Unix-socket tests for TeamCLI's connection-bound TalkyAI presence client.
// Uses a local Bun.serve Unix fake hub, deterministic FakeClock, and isolated TEAM_HOME +
// TALKYAI_HOME directories under TMPDIR with zero live hub or network actions.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Config } from '../src/config.ts';
import { DAEMON_TICK_FALLBACK_ENV, useDaemonTickFallback } from '../src/daemon.ts';
import type { Clock, TimerHandle } from '../src/deadlines.ts';
import { paths, type Paths } from '../src/paths.ts';
import { LEGACY_PRESENCE_FALLBACK_ENV, Post, PRESENCE_LEASE_MS, useLegacyPresenceFallback } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats, type TerminalControl } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { POLL_FALLBACK_ENV } from '../src/stream.ts';
import { Hub, HubError, type Presence } from '../src/talky.ts';
import { machine, proveLabs, until } from './sandbox.ts';

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

class FakeClock implements Clock {
  #now: number;
  #nextId = 1;
  readonly #timers = new Map<number, FakeTimer>();
  fired = 0;

  constructor(startMs = Date.now()) {
    this.#now = startMs;
  }

  now(): number {
    return this.#now;
  }

  get activeTimers(): number {
    return this.#timers.size;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.#nextId++;
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0);
    this.#timers.set(id, { id, at: this.#now + delay, fn });
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    this.#timers.delete(handle as number);
  }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      let next: FakeTimer | null = null;
      for (const timer of this.#timers.values()) {
        if (timer.at <= target && (next === null || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) {
          next = timer;
        }
      }
      if (next === null) break;
      this.#timers.delete(next.id);
      this.#now = Math.max(this.#now, next.at);
      this.fired += 1;
      next.fn();
      await flushIo();
    }
    this.#now = target;
    await flushIo();
  }
}

async function flushIo(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  await Bun.sleep(15);
}

interface SeatRecord {
  epoch: number;
  state: Presence | 'unknown';
  away: string | null;
  binding: {
    epoch: number;
    sessionId: string;
    close: () => void;
  } | null;
}

interface PresenceWrite {
  seat: string;
  epoch: number;
  state: Presence;
  sessionId: string | null;
  n: number;
  source: string;
  since: string;
  status: number;
  errorCode?: string;
}

interface StreamRequestLog {
  seat: string;
  epoch: number;
  sessionId: string;
  status: number;
  errorCode?: string;
}

class FakeBoundHub {
  readonly socket: string;
  #server: ReturnType<typeof Bun.serve> | null = null;
  #nextEpoch = 1;
  readonly seats = new Map<string, SeatRecord>();
  readonly eventControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  readonly presenceWrites: PresenceWrite[] = [];
  readonly streamRequests: StreamRequestLog[] = [];
  readonly eofClears: Array<{ seat: string; epoch: number; sessionId: string; cleared: boolean }> = [];
  readonly joins: Array<{ seat: string; epoch: number }> = [];

  /** Controls `capabilities.connection_bound_presence` on `GET /v0/health`. `'absent'` omits `capabilities`. */
  capability: true | false | 'absent' = true;
  /** When > 0, `GET /v0/presence/stream` fails with 503 for the next N attempts. */
  failNextStreamCount = 0;
  /** When > 0, `POST /v0/presence` returns 409 `stale_session` for the next N bound writes. */
  failNextBoundWriteCount = 0;
  /** When > 0, unbound `POST /v0/presence` returns 409 `stale_session` (simulating hub EOF processing lag). */
  failNextUnboundWriteCount = 0;
  /** Optional gate that holds `/v0/presence/stream` open BEFORE sending `{"type":"bound",...}`. */
  holdBindGate: { promise: Promise<void>; release: () => void; arrived: Promise<void>; markArrived: () => void } | null = null;

  constructor(talkyHome: string) {
    this.socket = join(talkyHome, 'hub.sock');
  }

  start(): void {
    if (this.#server !== null) return;
    const encoder = new TextEncoder();
    this.#server = Bun.serve({
      unix: this.socket,
      idleTimeout: 0,
      fetch: async (req: Request, server: Bun.Server<undefined>) => {
        server.timeout(req, 0);
        const url = new URL(req.url);

        if (req.method === 'GET' && url.pathname === '/v0/health') {
          if (this.capability === 'absent') return Response.json({ protocol: 0 });
          return Response.json({ protocol: 0, capabilities: { connection_bound_presence: this.capability } });
        }

        if (req.method === 'POST' && url.pathname === '/v0/join') {
          const body = await req.json() as { seat: string };
          const epoch = this.#nextEpoch++;
          const prev = this.seats.get(body.seat);
          prev?.binding?.close();
          this.seats.set(body.seat, { epoch, state: 'idle', away: null, binding: null });
          this.joins.push({ seat: body.seat, epoch });
          return Response.json({ epoch });
        }

        if (req.method === 'POST' && url.pathname === '/v0/leave') {
          const body = await req.json() as { seat: string };
          const rec = this.seats.get(body.seat);
          rec?.binding?.close();
          this.seats.delete(body.seat);
          return new Response(null, { status: 204 });
        }

        if (req.method === 'GET' && url.pathname === '/v0/who') {
          const seat = url.searchParams.get('seat') ?? '';
          const rec = this.seats.get(seat);
          return Response.json({
            seats: rec === undefined
              ? []
              : [{ seat, epoch: rec.epoch, state: rec.state, away: rec.away, bound: rec.binding !== null }],
          });
        }

        if (req.method === 'GET' && url.pathname === '/v0/unread') {
          const seat = url.searchParams.get('seat') ?? '';
          const epoch = Number(url.searchParams.get('epoch'));
          const rec = this.seats.get(seat);
          if (rec === undefined) return Response.json({ error: { code: 'unknown_address', message: 'unknown seat' } }, { status: 404 });
          if (rec.epoch !== epoch) return Response.json({ error: { code: 'stale_epoch', message: 'stale epoch' } }, { status: 409 });
          return Response.json({ messages: [] });
        }

        if (req.method === 'POST' && url.pathname === '/v0/receipt') {
          return new Response(null, { status: 204 });
        }

        if (req.method === 'POST' && url.pathname === '/v0/send') {
          const body = await req.json() as { messageId: string; seat: string; to: string; text: string; kind: 'message' | 'notice' };
          return Response.json({
            message: {
              messageId: body.messageId,
              seq: 1,
              kind: body.kind,
              from: body.seat,
              to: body.to,
              text: body.text,
              sentAt: new Date().toISOString(),
            },
            recipients: [],
          });
        }

        if (req.method === 'POST' && url.pathname === '/v0/away') {
          const body = await req.json() as { seat: string; epoch: number; reason: string | null };
          const rec = this.seats.get(body.seat);
          if (rec === undefined) return Response.json({ error: { code: 'unknown_address', message: 'unknown seat' } }, { status: 404 });
          if (rec.epoch !== body.epoch) return Response.json({ error: { code: 'stale_epoch', message: 'stale epoch' } }, { status: 409 });
          rec.away = body.reason;
          return new Response(null, { status: 204 });
        }

        if (req.method === 'GET' && url.pathname === '/v0/events') {
          let ctrl!: ReadableStreamDefaultController<Uint8Array>;
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              ctrl = controller;
              this.eventControllers.add(controller);
              controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'ready' })}\n`));
            },
            cancel: () => {
              this.eventControllers.delete(ctrl);
            },
          });
          return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
        }

        if (req.method === 'GET' && url.pathname === '/v0/presence/stream') {
          const seat = url.searchParams.get('seat') ?? '';
          const epoch = Number(url.searchParams.get('epoch'));
          const sessionId = url.searchParams.get('session_id') ?? '';

          if (this.capability !== true) {
            this.streamRequests.push({ seat, epoch, sessionId, status: 404, errorCode: 'not_found' });
            return Response.json({ error: { code: 'not_found', message: 'bound presence disabled' } }, { status: 404 });
          }
          if (this.failNextStreamCount > 0) {
            this.failNextStreamCount -= 1;
            this.streamRequests.push({ seat, epoch, sessionId, status: 503, errorCode: 'unavailable' });
            return Response.json({ error: { code: 'unavailable', message: 'transient outage' } }, { status: 503 });
          }
          const rec = this.seats.get(seat);
          if (rec === undefined) {
            this.streamRequests.push({ seat, epoch, sessionId, status: 404, errorCode: 'unknown_address' });
            return Response.json({ error: { code: 'unknown_address', message: 'seat not joined' } }, { status: 404 });
          }
          if (rec.epoch !== epoch) {
            this.streamRequests.push({ seat, epoch, sessionId, status: 409, errorCode: 'stale_epoch' });
            return Response.json({ error: { code: 'stale_epoch', message: 'epoch mismatch' } }, { status: 409 });
          }
          if (sessionId === '') {
            this.streamRequests.push({ seat, epoch, sessionId, status: 400, errorCode: 'bad_request' });
            return Response.json({ error: { code: 'bad_request', message: 'missing session_id' } }, { status: 400 });
          }

          if (this.holdBindGate !== null) {
            const gate = this.holdBindGate;
            gate.markArrived();
            await gate.promise;
            if (req.signal.aborted) {
              this.streamRequests.push({ seat, epoch, sessionId, status: 499, errorCode: 'aborted' });
              return new Response(null, { status: 499 });
            }
          }

          // Supersede any existing stream without letting its stale close clear this newer session.
          const previous = rec.binding;
          let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
          let closedByServer = false;
          const binding = {
            epoch,
            sessionId,
            close: () => {
              if (closedByServer) return;
              closedByServer = true;
              try { streamCtrl.close(); } catch { /* already closed */ }
            },
          };
          rec.binding = binding;
          previous?.close();

          this.streamRequests.push({ seat, epoch, sessionId, status: 200 });
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              streamCtrl = controller;
              controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'bound', seat, epoch, session_id: sessionId })}\n`));
            },
            cancel: () => {
              const latest = this.seats.get(seat);
              const matches = latest !== undefined && latest.binding === binding;
              if (matches) {
                latest.binding = null;
                if (latest.state === 'working') latest.state = 'unknown';
              }
              this.eofClears.push({ seat, epoch, sessionId, cleared: matches });
            },
          });
          return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
        }

        if (req.method === 'POST' && url.pathname === '/v0/presence') {
          const body = await req.json() as {
            seat: string; epoch: number; state: Presence; n: number; source: string; since: string; session_id?: string;
          };
          const rec = this.seats.get(body.seat);
          const baseLog: Omit<PresenceWrite, 'status' | 'errorCode'> = {
            seat: body.seat,
            epoch: body.epoch,
            state: body.state,
            sessionId: body.session_id ?? null,
            n: body.n,
            source: body.source,
            since: body.since,
          };
          if (rec === undefined) {
            this.presenceWrites.push({ ...baseLog, status: 404, errorCode: 'unknown_address' });
            return Response.json({ error: { code: 'unknown_address', message: 'unknown seat' } }, { status: 404 });
          }
          if (rec.epoch !== body.epoch) {
            this.presenceWrites.push({ ...baseLog, status: 409, errorCode: 'stale_epoch' });
            return Response.json({ error: { code: 'stale_epoch', message: 'stale epoch' } }, { status: 409 });
          }
          if (body.session_id !== undefined && this.failNextBoundWriteCount > 0) {
            this.failNextBoundWriteCount -= 1;
            this.presenceWrites.push({ ...baseLog, status: 409, errorCode: 'stale_session' });
            return Response.json({ error: { code: 'stale_session', message: 'injected stale session' } }, { status: 409 });
          }
          if (body.session_id === undefined && this.failNextUnboundWriteCount > 0) {
            this.failNextUnboundWriteCount -= 1;
            this.presenceWrites.push({ ...baseLog, status: 409, errorCode: 'stale_session' });
            return Response.json({ error: { code: 'stale_session', message: 'eof still draining' } }, { status: 409 });
          }
          if (rec.binding !== null && body.session_id !== rec.binding.sessionId) {
            this.presenceWrites.push({ ...baseLog, status: 409, errorCode: 'stale_session' });
            return Response.json({ error: { code: 'stale_session', message: 'session_id mismatch' } }, { status: 409 });
          }
          if (rec.binding === null && body.session_id !== undefined) {
            this.presenceWrites.push({ ...baseLog, status: 409, errorCode: 'stale_session' });
            return Response.json({ error: { code: 'stale_session', message: 'no active bound stream' } }, { status: 409 });
          }
          rec.state = body.state;
          this.presenceWrites.push({ ...baseLog, status: 204 });
          return new Response(null, { status: 204 });
        }

        return Response.json({ error: { code: 'not_found', message: `unknown route ${url.pathname}` } }, { status: 404 });
      },
    } as unknown as Parameters<typeof Bun.serve>[0]);
  }

  emitEvent(event: Record<string, unknown>): void {
    const chunk = new TextEncoder().encode(`${JSON.stringify(event)}\n`);
    for (const ctrl of this.eventControllers) {
      try { ctrl.enqueue(chunk); } catch { /* closed */ }
    }
  }

  dropEventStreams(): void {
    for (const ctrl of [...this.eventControllers]) {
      this.eventControllers.delete(ctrl);
      try { ctrl.close(); } catch { /* already closed */ }
    }
  }

  dropPresenceStream(seat: string): void {
    const rec = this.seats.get(seat);
    if (rec?.binding !== null && rec?.binding !== undefined) {
      const b = rec.binding;
      rec.binding = null;
      if (rec.state === 'working') rec.state = 'unknown';
      b.close();
    }
  }

  async restartClean(): Promise<void> {
    this.stop();
    this.seats.clear();
    this.start();
  }

  stop(): void {
    for (const rec of this.seats.values()) rec.binding?.close();
    this.dropEventStreams();
    if (this.#server !== null) {
      this.#server.stop(true);
      this.#server = null;
    }
    rmSync(this.socket, { force: true });
  }
}

const beforeEnv = { ...process.env };
const cleanupPaths: string[] = [];
const cleanupHubs: FakeBoundHub[] = [];

afterEach(() => {
  while (cleanupHubs.length > 0) cleanupHubs.pop()!.stop();
  for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
  Object.assign(process.env, beforeEnv);
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

function createHarness(options: {
  capability?: true | false | 'absent';
  legacyTick?: boolean;
  legacyPresence?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  presenceLeaseMs?: number;
  extraTurnsSeats?: string[];
  terminalSeat?: string;
} = {}) {
  const box = machine();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 't1bp-')));
  const teamHome = join(root, 'team');
  const talkyHome = join(root, 'talky');
  mkdirSync(teamHome, { recursive: true });
  mkdirSync(talkyHome, { recursive: true });
  const tmpRoot = realpathSync(tmpdir());
  expect(teamHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(talkyHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(teamHome).not.toBe(talkyHome);
  cleanupPaths.push(box.home, root);

  const env: Record<string, string> = { ...box.env, TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
  Object.assign(process.env, env);
  const place: Paths = paths(env);
  const clock = new FakeClock(1_800_000_000_000);
  const config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'acme', root: box.root, lab: 'claude' });
  const team = config.team('demo');
  for (const name of options.extraTurnsSeats ?? []) {
    config.addSeat(team, { name, role: 'builder', lab: 'claude' });
  }
  if (options.terminalSeat) {
    config.addSeat(team, { name: options.terminalSeat, role: 'builder', lab: 'claude' });
    config.setSeat(config.team('demo'), options.terminalSeat, 'runner', 'terminal');
  }

  const store = new Store(place.db, { clock });
  proveLabs(store, config, 'acme');
  const turns = new Turns(place.turns);
  const terminals: TerminalControl = {
    alive: () => false,
    launch: () => {},
    stop: () => {},
    see: async () => ({ alive: false, state: null, away: null, unread: 0 }),
  };
  const seats = new Seats({ config, store, turns, paths: place, terminals, clock });

  const fakeHub = new FakeBoundHub(talkyHome);
  fakeHub.capability = options.capability ?? true;
  fakeHub.start();
  cleanupHubs.push(fakeHub);

  const hub = new Hub(talkyHome);
  const post = new Post({
    config,
    store,
    seats,
    hub,
    clock,
    ...(options.legacyTick !== undefined ? { legacyTick: options.legacyTick } : {}),
    ...(options.legacyPresence !== undefined ? { legacyPresence: options.legacyPresence } : {}),
    ...(options.reconnectBaseMs !== undefined ? { reconnectBaseMs: options.reconnectBaseMs } : {}),
    ...(options.reconnectMaxMs !== undefined ? { reconnectMaxMs: options.reconnectMaxMs } : {}),
    ...(options.presenceLeaseMs !== undefined ? { presenceLeaseMs: options.presenceLeaseMs } : {}),
  });

  const close = () => {
    post.close();
    seats.close();
    turns.close();
    store.close();
    fakeHub.stop();
  };

  return { box, root, teamHome, talkyHome, place, clock, config, store, turns, seats, fakeHub, hub, post, close };
}

describe('connection-bound presence client', () => {
  test('detects capability on open and ready, holds one stream per working seat with zero renewals, and unbinds cleanly on idle', async () => {
    const h = createHarness({ capability: true });
    try {
      await h.seats.open();
      await h.post.open();
      await until('bound supported', () => h.post.boundSupported);

      // Idle/stopped seats hold zero streams and zero renewal timers.
      expect(h.post.boundSeats).toEqual([]);
      expect(h.post.pendingDeadlines).toEqual([]);
      expect(h.fakeHub.streamRequests).toEqual([]);
      const epochBefore = h.hub.epochOf('lead@demo');
      expect(typeof epochBefore).toBe('number');

      // Transition starting -> working: opens ONE bound stream (without advancing epoch),
      // sends session_id on POST /v0/presence, and arms ZERO renewal timers.
      h.store.setState('demo', 'lead', 'starting');
      await until('lead bound on starting', () => h.post.boundSeats.includes('lead@demo') && h.fakeHub.seats.get('lead@demo')?.state === 'working');
      const firstStream = h.fakeHub.streamRequests.filter((r) => r.seat === 'lead@demo' && r.status === 200);
      expect(firstStream).toHaveLength(1);
      expect(firstStream[0]!.epoch).toBe(epochBefore!);
      expect(h.hub.epochOf('lead@demo')).toBe(epochBefore);

      // Transition starting -> working reuses the SAME stream and session_id.
      h.store.setState('demo', 'lead', 'working');
      await until('second working write with same session_id', () =>
        h.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'working' && w.status === 204).length >= 2);
      expect(h.fakeHub.streamRequests.filter((r) => r.seat === 'lead@demo' && r.status === 200)).toHaveLength(1);
      const boundWrites = h.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'working' && w.status === 204);
      expect(boundWrites.every((w) => w.sessionId === firstStream[0]!.sessionId && w.source === 'hook' && w.epoch === epochBefore)).toBe(true);
      expect(h.post.pendingDeadlines).toEqual([]);
      expect(h.post.timerCount).toBe(0);

      // Advance 10 full minutes (> 10x legacy 60s lease): ZERO renewals while bound!
      const writesBeforeAdvance = h.fakeHub.presenceWrites.length;
      await h.clock.advance(10 * PRESENCE_LEASE_MS);
      expect(h.fakeHub.presenceWrites.length).toBe(writesBeforeAdvance);
      expect(h.post.pendingDeadlines).toEqual([]);
      expect(h.post.boundSeats).toEqual(['lead@demo']);

      // Simulate hub EOF lag on unbind (one transient 409 stale_session) before accepting unbound idle.
      h.fakeHub.failNextUnboundWriteCount = 1;
      h.store.setState('demo', 'lead', 'idle');
      await until('stream unbound on idle', () => h.post.boundSeats.length === 0 && h.fakeHub.eofClears.some((e) => e.seat === 'lead@demo'));
      await h.clock.advance(100);
      await until('idle presence written after unbind', () => h.fakeHub.seats.get('lead@demo')?.state === 'idle');
      const idleWrite = h.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'idle' && w.status === 204).at(-1);
      expect(idleWrite?.sessionId).toBeNull();
      expect(h.post.pendingDeadlines).toEqual([]);
    } finally {
      h.close();
    }
  });

  test('falls back to legacy 60s renewals when capability is absent and switches live on hub ready', async () => {
    const h = createHarness({ capability: 'absent' });
    try {
      await h.seats.open();
      await h.post.open();
      await flushIo();

      expect(h.post.boundSupported).toBe(false);
      h.store.setState('demo', 'lead', 'working');
      await until('legacy working write', () => h.fakeHub.seats.get('lead@demo')?.state === 'working');
      expect(h.fakeHub.streamRequests).toEqual([]);
      expect(h.post.boundSeats).toEqual([]);
      expect(h.post.pendingDeadlines).toEqual(['lease:lead@demo']);

      // Legacy 60s renewal fires while capability is absent.
      const beforeRenew = h.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'working').length;
      await h.clock.advance(PRESENCE_LEASE_MS);
      await until('legacy lease renewed', () =>
        h.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'working').length > beforeRenew);

      // Hub upgrades capability and emits ready -> client detects capability, opens bound stream, cancels lease timer!
      h.fakeHub.capability = true;
      h.fakeHub.emitEvent({ type: 'ready' });
      await until('upgraded to bound presence on ready', () => h.post.boundSupported && h.post.boundSeats.includes('lead@demo'));
      expect(h.post.pendingDeadlines).toEqual([]);

      // Zero renewals over 5 minutes once bound.
      const boundWritesBefore = h.fakeHub.presenceWrites.length;
      await h.clock.advance(5 * PRESENCE_LEASE_MS);
      expect(h.fakeHub.presenceWrites.length).toBe(boundWritesBefore);

      // Hub downgrades capability to false and emits ready -> client drops stream and restores 60s lease!
      h.fakeHub.capability = false;
      h.fakeHub.emitEvent({ type: 'ready' });
      await until('downgraded to legacy renewals on ready', () => !h.post.boundSupported && h.post.boundSeats.length === 0);
      expect(h.post.pendingDeadlines).toEqual(['lease:lead@demo']);
    } finally {
      h.close();
    }
  });

  test('holds 12 simultaneous working streams outside Bun fetch pool without starving RPC calls', async () => {
    const extras = Array.from({ length: 11 }, (_, i) => `worker${i + 1}`);
    const h = createHarness({ capability: true, extraTurnsSeats: extras });
    try {
      await h.seats.open();
      await h.post.open();
      await until('bound supported', () => h.post.boundSupported);

      const allSeats = ['lead', ...extras];
      for (const name of allSeats) h.store.setState('demo', name, 'working');
      await until('all 12 seats bound', () => h.post.boundSeats.length === 12, 10_000);
      expect(h.post.pendingDeadlines).toEqual([]);

      // While all 12 long-lived Unix streams remain open, run concurrent fetch RPC calls.
      const rpcResults = await Promise.all([
        h.hub.health(),
        h.hub.who('lead@demo'),
        h.hub.who('worker11@demo'),
        h.hub.unread('lead@demo'),
        h.hub.unread('worker5@demo'),
        h.hub.away('worker3@demo', null),
      ]);
      expect(rpcResults[0]?.capabilities?.connection_bound_presence).toBe(true);
      expect(rpcResults[1]).toMatchObject({ seat: 'lead@demo', state: 'working', bound: true });
      expect(rpcResults[2]).toMatchObject({ seat: 'worker11@demo', state: 'working', bound: true });
      expect(rpcResults[3]).toEqual([]);
      expect(rpcResults[4]).toEqual([]);
    } finally {
      h.close();
    }
  });

  test('rebinds with bounded backoff and fresh session_id on disconnect, stale_session, and hub restart; ignores stale closes', async () => {
    const h = createHarness({ capability: true, reconnectBaseMs: 1_000, reconnectMaxMs: 4_000 });
    try {
      await h.seats.open();
      await h.post.open();
      await until('bound supported', () => h.post.boundSupported);

      h.store.setState('demo', 'lead', 'working');
      await until('initial binding active', () => h.post.boundSeats.includes('lead@demo') && h.fakeHub.seats.get('lead@demo')?.state === 'working');
      const session1 = h.fakeHub.seats.get('lead@demo')!.binding!.sessionId;
      const epoch1 = h.fakeHub.seats.get('lead@demo')!.epoch;

      // 1) Unexpected server-side stream EOF while transient 503s occur -> bounded exponential backoff (1s, 2s, 4s capped).
      h.fakeHub.failNextStreamCount = 2;
      h.fakeHub.dropPresenceStream('lead@demo');
      await until('rebind deadline armed after EOF', () => h.post.pendingDeadlines.includes('rebind:lead@demo'));
      expect(h.post.boundSeats).toEqual([]);

      // Attempt 1 at 1s fails with 503 -> backs off to 2s.
      await h.clock.advance(999);
      expect(h.fakeHub.streamRequests.filter((r) => r.status === 503)).toHaveLength(0);
      await h.clock.advance(1);
      await until('first 503 recorded', () => h.fakeHub.streamRequests.filter((r) => r.status === 503).length === 1);
      expect(h.post.pendingDeadlines).toContain('rebind:lead@demo');

      // Attempt 2 at +2s fails with 503 -> backs off to 4s (capped).
      await h.clock.advance(1_999);
      expect(h.fakeHub.streamRequests.filter((r) => r.status === 503)).toHaveLength(1);
      await h.clock.advance(1);
      await until('second 503 recorded', () => h.fakeHub.streamRequests.filter((r) => r.status === 503).length === 2);

      // Attempt 3 at +4s succeeds with a BRAND-NEW session_id (never reuses session1!).
      await h.clock.advance(4_000);
      await until('rebound after backoff', () => h.post.boundSeats.includes('lead@demo') && h.fakeHub.seats.get('lead@demo')?.state === 'working');
      const session2 = h.fakeHub.seats.get('lead@demo')!.binding!.sessionId;
      expect(session2).not.toBe(session1);
      expect(h.post.pendingDeadlines).toEqual([]);

      // 2) Inject 409 stale_session on bound POST /v0/presence -> client discards old stream and rebinds fresh session_id.
      // Closing the superseded stream (session2) MUST NOT clear or disrupt session3.
      h.fakeHub.failNextBoundWriteCount = 1;
      await h.post.sync();
      await until('recovered from stale_session with new session_id', () => {
        const cur = h.fakeHub.seats.get('lead@demo')?.binding?.sessionId;
        return cur !== undefined && cur !== session2 && h.fakeHub.seats.get('lead@demo')?.state === 'working';
      });
      const session3 = h.fakeHub.seats.get('lead@demo')!.binding!.sessionId;
      expect(new Set([session1, session2, session3]).size).toBe(3);
      await flushIo();
      expect(h.post.boundSeats).toEqual(['lead@demo']);
      expect(h.fakeHub.seats.get('lead@demo')?.binding?.sessionId).toBe(session3);
      expect(h.fakeHub.seats.get('lead@demo')?.state).toBe('working');

      // 3) Full hub restart (wipes joins + drops streams) -> rejoins with NEW epoch and rebinds with NEW session_id,
      // never sending stale session3 on the new epoch.
      await h.fakeHub.restartClean();
      for (let step = 0; step < 20; step += 1) {
        const rec = h.fakeHub.seats.get('lead@demo');
        if (rec !== undefined && rec.epoch > epoch1 && rec.binding !== null && rec.state === 'working') break;
        await h.clock.advance(500);
      }
      await until('rejoined and rebound after hub restart', () => {
        const rec = h.fakeHub.seats.get('lead@demo');
        return rec !== undefined && rec.epoch > epoch1 && rec.binding !== null && rec.state === 'working';
      }, 5_000);
      const recAfterRestart = h.fakeHub.seats.get('lead@demo')!;
      expect(recAfterRestart.binding!.sessionId).not.toBe(session3);
      const writesOnNewEpoch = h.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.epoch === recAfterRestart.epoch);
      expect(writesOnNewEpoch.length).toBeGreaterThan(0);
      expect(writesOnNewEpoch.every((w) => w.sessionId === recAfterRestart.binding!.sessionId)).toBe(true);
      expect(h.post.pendingDeadlines).toEqual([]);
    } finally {
      h.close();
    }
  });

  test('aborts in-flight bind cleanly on working->idle and on post.close() with zero post-stop writes or leaked timers', async () => {
    const h = createHarness({ capability: true });
    try {
      await h.seats.open();
      await h.post.open();
      await until('bound supported', () => h.post.boundSupported);

      // Hold the stream handshake before `bound` is emitted.
      let releaseGate!: () => void;
      let markArrived!: () => void;
      h.fakeHub.holdBindGate = {
        promise: new Promise<void>((r) => { releaseGate = r; }),
        release: () => releaseGate(),
        arrived: new Promise<void>((r) => { markArrived = r; }),
        markArrived: () => markArrived(),
      };

      // 1) Seat starts working, then immediately transitions to idle before stream confirms bound.
      // Even if the hub returns a transient 409 stale_session while draining EOF from the aborted
      // bind socket, unbound idle retries and settles cleanly.
      h.fakeHub.failNextUnboundWriteCount = 1;
      h.store.setState('demo', 'lead', 'working');
      await h.fakeHub.holdBindGate.arrived;
      h.store.setState('demo', 'lead', 'idle');
      releaseGate();
      h.fakeHub.holdBindGate = null;

      await flushIo();
      await h.clock.advance(100);
      await until('idle settled after aborted connect', () => h.fakeHub.seats.get('lead@demo')?.state === 'idle');
      await flushIo();
      expect(h.post.boundSeats).toEqual([]);
      expect(h.post.pendingDeadlines).toEqual([]);
      expect(h.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'working')).toEqual([]);
      expect(h.fakeHub.presenceWrites.some((w) => w.seat === 'lead@demo' && w.state === 'idle' && w.errorCode === 'stale_session')).toBe(true);
      expect(h.fakeHub.presenceWrites.some((w) => w.seat === 'lead@demo' && w.state === 'idle' && w.status === 204)).toBe(true);

      // 2) Bind cleanly, then call post.close() -> EOF clears hub binding, zero timers, zero post-stop writes!
      h.store.setState('demo', 'lead', 'working');
      await until('lead bound before stop', () => h.post.boundSeats.includes('lead@demo') && h.fakeHub.seats.get('lead@demo')?.state === 'working');
      const writesAtStop = h.fakeHub.presenceWrites.length;

      h.post.close();
      await until('hub observed EOF after post.close()', () => h.fakeHub.seats.get('lead@demo')?.binding === null);
      expect(h.post.boundSeats).toEqual([]);
      expect(h.post.pendingDeadlines).toEqual([]);
      expect(h.post.timerCount).toBe(0);

      // Further state mutations or clock advances after close produce ZERO writes.
      h.store.setState('demo', 'lead', 'idle');
      await h.clock.advance(5 * PRESENCE_LEASE_MS);
      expect(h.fakeHub.presenceWrites.length).toBe(writesAtStop);
      h.seats.close();
      expect(h.clock.activeTimers).toBe(0);
    } finally {
      h.close();
    }
  });

  test('never binds terminal seats joined by their own hooks, and Hub.bindPresence rejects borrowed seats', async () => {
    const h = createHarness({ capability: true, terminalSeat: 'term' });
    try {
      await h.seats.open();
      await h.post.open();
      await until('bound supported', () => h.post.boundSupported);

      // Terminal seat joins TalkyAI directly via its own CLI hook (separate client).
      const terminalHookHub = new Hub(h.talkyHome);
      await terminalHookHub.join('term@demo', { pid: 99999, cwd: h.box.root, machine: 'local' });
      await terminalHookHub.presence('term@demo', 'working');

      // Even if the daemon borrows the terminal seat (e.g., to send) and observes state changes,
      // TeamCLI must NEVER bind `/v0/presence/stream` or post daemon presence for `term@demo`.
      expect(await h.hub.borrow('term@demo')).toBe(true);
      expect(h.hub.epochOf('term@demo')).toBeNull();
      await expect(h.hub.bindPresence('term@demo', crypto.randomUUID())).rejects.toThrow(HubError);

      h.store.setState('demo', 'term', 'working');
      await h.post.sync();
      await flushIo();

      expect(h.post.boundSeats).toEqual([]);
      expect(h.fakeHub.streamRequests.filter((r) => r.seat === 'term@demo')).toEqual([]);
      expect(h.fakeHub.presenceWrites.filter((w) => w.seat === 'term@demo')).toHaveLength(1); // only the terminal hook's own write
      expect(h.post.pendingDeadlines).toEqual([]);
    } finally {
      h.close();
    }
  });

  test('honors TEAM_LEGACY_PRESENCE=1, TEAM_DAEMON_TICK=1, and TEAM_POLL_FALLBACK=1 strictly', async () => {
    // Strict `=== '1'` semantics for env fallback switches.
    expect(useLegacyPresenceFallback({})).toBe(false);
    expect(useLegacyPresenceFallback({ [LEGACY_PRESENCE_FALLBACK_ENV]: '0' })).toBe(false);
    expect(useLegacyPresenceFallback({ [LEGACY_PRESENCE_FALLBACK_ENV]: 'true' })).toBe(false);
    expect(useLegacyPresenceFallback({ [LEGACY_PRESENCE_FALLBACK_ENV]: '1' })).toBe(true);
    expect(useLegacyPresenceFallback({ [DAEMON_TICK_FALLBACK_ENV]: '1' })).toBe(true);
    expect(useLegacyPresenceFallback({ [POLL_FALLBACK_ENV]: '1' })).toBe(true);
    // TEAM_LEGACY_PRESENCE=1 does NOT re-enable the minute-wide daemon scan.
    expect(useDaemonTickFallback({ [LEGACY_PRESENCE_FALLBACK_ENV]: '1' })).toBe(false);

    // 1) TEAM_LEGACY_PRESENCE=1 on a bound-capable hub: zero bound streams, uses targeted 60s lease renewals.
    const legacy = createHarness({ capability: true, legacyPresence: true });
    try {
      await legacy.seats.open();
      await legacy.post.open();
      await flushIo();
      expect(legacy.post.boundSupported).toBe(false);

      legacy.store.setState('demo', 'lead', 'working');
      await until('legacy presence working', () => legacy.fakeHub.seats.get('lead@demo')?.state === 'working');
      expect(legacy.fakeHub.streamRequests).toEqual([]);
      expect(legacy.post.boundSeats).toEqual([]);
      expect(legacy.post.pendingDeadlines).toEqual(['lease:lead@demo']);

      const countBefore = legacy.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'working').length;
      await legacy.clock.advance(PRESENCE_LEASE_MS);
      await until('legacy 60s renewal fired', () =>
        legacy.fakeHub.presenceWrites.filter((w) => w.seat === 'lead@demo' && w.state === 'working').length > countBefore);
    } finally {
      legacy.close();
    }

    // 2) TEAM_DAEMON_TICK=1 / TEAM_POLL_FALLBACK=1 (`legacyTick: true`): zero bound streams AND zero per-seat lease timers.
    const tick = createHarness({ capability: true, legacyTick: true });
    try {
      await tick.seats.open();
      await tick.post.open();
      await flushIo();
      expect(tick.post.boundSupported).toBe(false);

      tick.store.setState('demo', 'lead', 'working');
      await until('legacy tick working', () => tick.fakeHub.seats.get('lead@demo')?.state === 'working');
      expect(tick.fakeHub.streamRequests).toEqual([]);
      expect(tick.post.boundSeats).toEqual([]);
      expect(tick.post.pendingDeadlines).toEqual([]);
    } finally {
      tick.close();
    }
  });
});
