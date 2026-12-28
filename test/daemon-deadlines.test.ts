// Deterministic fake-clock and isolated TEAM_HOME + TALKYAI_HOME tests for replacing the
// daemon's minute-wide polling scan with mutation events and per-item deadlines.
import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Api } from '../src/api.ts';
import type { CliAdapter, Launch } from '../src/cli/adapter.ts';
import { claude } from '../src/cli/claude.ts';
import { vibe } from '../src/cli/vibe.ts';
import { Config } from '../src/config.ts';
import { ConfigWatcher, type DirectoryWatchHandle, type WatchListener } from '../src/config-watch.ts';
import { DAEMON_TICK_FALLBACK_ENV, startDaemonScheduler, TICK_MS, useDaemonTickFallback } from '../src/daemon.ts';
import { DeadlineQueue, MAX_TIMEOUT_MS, type Clock, type TimerHandle } from '../src/deadlines.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post, PRESENCE_LEASE_MS, RECONNECT_BASE_MS, RECONNECT_MAX_MS } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { RETRY_MS, Seats, SILENT_MS, TERMINAL_PENDING_PROBE_MS, TERMINAL_PROBE_MS, type TerminalControl } from '../src/seats.ts';
import { EPISODES_RETENTION_MS, EVENTS_RETENTION_MS, Store } from '../src/store.ts';
import { POLL_FALLBACK_ENV } from '../src/stream.ts';
import type { Hub, HubEvent, Presence } from '../src/talky.ts';
import { JOIN_MS, type Launched, type Seen } from '../src/terminal.ts';
import { Webhooks, WEBHOOK_RETRY_BASE_MS, WEBHOOK_RETRY_MAX_MS, type PublicEvent } from '../src/webhook.ts';
import { machine, proveLabs, until } from './sandbox.ts';

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

/** Deterministic fake clock that fires scheduled timers strictly in chronological order. */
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

  /** Advances time by `ms`, executing every due timer in timestamp order and flushing microtasks. */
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
      await flushMicrotasks();
    }
    this.#now = target;
    await flushMicrotasks();
  }

  /** Jumps wall time forward without running timers (e.g. simulating offline downtime before restart). */
  jumpOffline(ms: number): void {
    this.#now += ms;
  }
}

async function flushMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const beforeEnv = { ...process.env };
const cleanupPaths: string[] = [];

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
  Object.assign(process.env, beforeEnv);
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

function isolatedSandbox() {
  const box = machine();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 't1dd-')));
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
  const place: Paths = paths(env);
  return { box, root, teamHome, talkyHome, env, place };
}

function fakeTerminals(initial: Seen = { alive: false, state: null, away: null, unread: 0 }) {
  const seen = { ...initial };
  const launches: Launched[] = [];
  let stops = 0;
  let seeCalls = 0;
  const control: TerminalControl = {
    alive: () => seen.alive,
    launch: (_team, _seat, launch) => {
      launches.push(launch);
      seen.alive = true;
    },
    stop: () => {
      if (seen.alive) stops += 1;
      seen.alive = false;
    },
    see: async () => {
      seeCalls += 1;
      return { ...seen };
    },
  };
  return { control, seen, launches, get stops() { return stops; }, get seeCalls() { return seeCalls; } };
}

class MockHub {
  readonly socket: string;
  readonly #joined = new Map<string, Record<string, unknown>>();
  readonly joinedHistory: string[] = [];
  readonly leftHistory: string[] = [];
  readonly presences: Array<{ seat: string; state: Presence }> = [];
  readonly aways: Array<{ seat: string; reason: string | null }> = [];
  streamConnections = 0;
  failStreams = 0;
  readonly #waiters: Array<{ push: (ev: HubEvent) => void; fail: (err: Error) => void; end: () => void }> = [];

  constructor(talkyHome: string) {
    this.socket = join(talkyHome, 'hub.sock');
  }

  seats(): string[] {
    return [...this.#joined.keys()];
  }

  async join(seat: string, info: Record<string, unknown>): Promise<void> {
    this.#joined.set(seat, info);
    this.joinedHistory.push(seat);
  }

  async leave(seat: string): Promise<void> {
    this.#joined.delete(seat);
    this.leftHistory.push(seat);
  }

  async unread(): Promise<never[]> {
    return [];
  }

  async read(): Promise<void> {}

  async presence(seat: string, state: Presence): Promise<void> {
    this.presences.push({ seat, state });
  }

  async away(seat: string, reason: string | null): Promise<void> {
    this.aways.push({ seat, reason });
  }

  async *events(signal: AbortSignal): AsyncGenerator<HubEvent> {
    this.streamConnections += 1;
    if (this.failStreams > 0) {
      this.failStreams -= 1;
      const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw err;
    }
    const queue: Array<HubEvent | Error | 'eof'> = [{ type: 'ready' }];
    let notify: (() => void) | null = null;
    const wake = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };
    const ctrl = {
      push: (ev: HubEvent) => { queue.push(ev); wake(); },
      fail: (err: Error) => { queue.push(err); wake(); },
      end: () => { queue.push('eof'); wake(); },
    };
    this.#waiters.push(ctrl);
    const onAbort = () => wake();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (!signal.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { notify = resolve; });
          continue;
        }
        const next = queue.shift()!;
        if (next === 'eof') return;
        if (next instanceof Error) throw next;
        yield next;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      const idx = this.#waiters.indexOf(ctrl);
      if (idx !== -1) this.#waiters.splice(idx, 1);
    }
  }

  emit(event: HubEvent): void {
    this.#waiters.at(-1)?.push(event);
  }

  disconnect(error?: Error): void {
    const active = this.#waiters.at(-1);
    if (error) active?.fail(error);
    else active?.end();
  }

  asHub(): Hub {
    return this as unknown as Hub;
  }
}

describe('DeadlineQueue and zero idle scans', () => {
  test('arms at most one timer, handles >24.85d delays without overflow, and holds zero timers when empty', async () => {
    const clock = new FakeClock(1_800_000_000_000);
    const queue = new DeadlineQueue(clock);
    const fired: string[] = [];

    expect(queue.size).toBe(0);
    expect(queue.timerCount).toBe(0);
    expect(clock.activeTimers).toBe(0);

    // Schedule 90-day deadline (> MAX_TIMEOUT_MS) and a 5s deadline.
    const ninetyDays = 90 * 86_400_000;
    queue.set('far', clock.now() + ninetyDays, () => fired.push('far'));
    queue.set('near', clock.now() + 5_000, () => fired.push('near'));
    expect(queue.timerCount).toBe(1);
    expect(clock.activeTimers).toBe(1);

    await clock.advance(4_999);
    expect(fired).toEqual([]);
    await clock.advance(1);
    expect(fired).toEqual(['near']);
    expect(queue.size).toBe(1);
    expect(queue.timerCount).toBe(1);

    // Advance in chunks past MAX_TIMEOUT_MS: 'far' must NOT fire early.
    await clock.advance(MAX_TIMEOUT_MS);
    expect(fired).toEqual(['near']);
    await clock.advance(ninetyDays - 5_000 - MAX_TIMEOUT_MS - 1);
    expect(fired).toEqual(['near']);
    await clock.advance(1);
    expect(fired).toEqual(['near', 'far']);
    expect(queue.size).toBe(0);
    expect(queue.timerCount).toBe(0);
    expect(clock.activeTimers).toBe(0);
    queue.close();
  });

  test('idle daemon performs zero interval scans, zero hub presence calls, and zero terminal probes over 30 minutes', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);
    const turns = new Turns(sb.place.turns);
    const term = fakeTerminals();
    const seats = new Seats({ config, store, turns, paths: sb.place, terminals: term.control, clock });
    const hub = new MockHub(sb.talkyHome);
    const post = new Post({ config, store, seats, hub: hub.asHub(), clock });
    const posted: PublicEvent[] = [];
    const webhooks = new Webhooks({
      store, config, clock,
      post: async (_c, ev) => { posted.push(ev); return null; },
    });
    const scheduler = startDaemonScheduler({
      home: sb.place.home, seats, post, webhooks, legacyTick: false, clock,
      watchDir: () => Object.assign(new EventEmitter(), { close: () => {} }) as unknown as DirectoryWatchHandle,
    });

    try {
      await seats.open();
      await post.open();
      await flushMicrotasks();

      const presenceAfterOpen = hub.presences.length;
      const seeAfterOpen = term.seeCalls;
      expect(seats.pendingDeadlines).toEqual([]);
      expect(post.pendingDeadlines).toEqual([]);
      expect(webhooks.pendingDeadlines).toEqual([]);
      expect(clock.activeTimers).toBe(0);

      // Advance 30 full minutes on an idle daemon -> zero wakeups!
      await clock.advance(30 * 60_000);
      expect(clock.fired).toBe(0);
      expect(hub.presences.length).toBe(presenceAfterOpen);
      expect(term.seeCalls).toBe(seeAfterOpen);
      expect(posted).toEqual([]);
    } finally {
      scheduler.close();
      webhooks.close();
      post.close();
      seats.close();
      turns.close();
      store.close();
    }
  });
});

describe('turn silence and output activity (including adapter.whole)', () => {
  test('resets single silence deadline on append activity, closes silence alarm on resumed output, and cancels on exit', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);

    // Create an adopted long-running synthetic turn driven by our fake watcher + fake clock.
    let onChangeCb: (() => void) | undefined;
    let onExitCb: (() => void) | undefined;
    let alive = true;
    const turns = new Turns(sb.place.turns, undefined, {
      isSameProcess: () => alive,
      watcher: {
        watch: (req) => {
          onChangeCb = req.onChange;
          onExitCb = req.onExit;
          queueMicrotask(() => req.onReady?.({ fileOk: true, exitOk: true, exited: false }));
          return { close: () => {} };
        },
        close: () => {},
      },
    });
    const seats = new Seats({ config, store, turns, paths: sb.place, clock });

    try {
      store.addSeat('demo', 'lead');
      store.setState('demo', 'lead', 'working');
      const turn = store.beginTurn({
        team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'anthropic', brief: 'b', mark: 'm-sil', messages: [],
      });
      store.turnProcess(turn.id, 424200, 's-sil');
      mkdirSync(join(sb.place.turns, 'demo', 'lead'), { recursive: true });
      const jsonl = turns.file(turn, 'jsonl');
      writeFileSync(jsonl, `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c-sil', model: 'claude-opus-5-5' })}\n`);

      await seats.open();
      await flushMicrotasks();
      expect(seats.pendingDeadlines).toContain('silence:lead@demo');

      // Advance 19 minutes -> still within 20m turn.silent.
      await clock.advance(19 * 60_000);
      expect(store.episode('demo', 'lead', true)).toBeNull();

      // Append a non-visible JSONL activity record -> resets silence deadline by another 20 minutes!
      appendFileSync(jsonl, `${JSON.stringify({ type: 'ping' })}\n`);
      onChangeCb?.();
      await flushMicrotasks();

      // Advance 19 more minutes (38m since turn start, 19m since activity) -> still no alarm!
      await clock.advance(19 * 60_000);
      expect(store.episode('demo', 'lead', true)).toBeNull();

      // Advance 1 more minute (20m since last activity) -> silence alarm opens automatically!
      await clock.advance(60_000);
      expect(store.episode('demo', 'lead', true)?.reason).toMatch(/has printed nothing for 20 minutes/);
      expect(seats.pendingDeadlines).not.toContain('silence:lead@demo');

      // New output arrives -> immediately closes silence alarm and arms a fresh 20m deadline!
      appendFileSync(jsonl, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'back alive' }] } })}\n`);
      onChangeCb?.();
      await flushMicrotasks();
      expect(store.episode('demo', 'lead', true)).toBeNull();
      expect(seats.pendingDeadlines).toContain('silence:lead@demo');

      // Turn finishes -> silence deadline is cancelled completely.
      appendFileSync(jsonl, `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1 } })}\n`);
      alive = false;
      onExitCb?.();
      await until('turn ended', () => store.turn(turn.id)?.ended !== null);
      expect(seats.pendingDeadlines).not.toContain('silence:lead@demo');
    } finally {
      seats.close();
      turns.close();
      store.close();
    }
  });

  test('gives adapter.whole (vibe) turns 3x turn.silent before raising a silence alarm', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    writeFileSync(join(sb.place.home, 'cedar/recipes.yaml'), [
      'claude:  { cli: claude, model: claude-opus-5-5, account: anthropic }',
      'mistral: { cli: vibe, model: devstral-3, account: mistral }',
    ].join('\n') + '\n');
    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);

    let onExitCb: (() => void) | undefined;
    let alive = true;
    const turns = new Turns(sb.place.turns, undefined, {
      isSameProcess: () => alive,
      watcher: {
        watch: (req) => {
          onExitCb = req.onExit;
          queueMicrotask(() => req.onReady?.({ fileOk: true, exitOk: true, exited: false }));
          return { close: () => {} };
        },
        close: () => {},
      },
    });
    const seats = new Seats({ config, store, turns, paths: sb.place, clock });

    try {
      await seats.add(config.team('demo'), { name: 'v', role: 'builder', lab: 'mistral' });
      seats.close();
      // Re-open adopting an active vibe turn!
      const seats2 = new Seats({ config, store, turns, paths: sb.place, clock });
      try {
        store.setState('demo', 'v', 'working');
        const turn = store.beginTurn({
          team: 'demo', seat: 'v', lab: 'mistral', cli: 'vibe', account: 'mistral', brief: 'b', mark: 'm-vibe', messages: [],
        });
        store.turnProcess(turn.id, 424201, 's-vibe');
        mkdirSync(join(sb.place.turns, 'demo', 'v'), { recursive: true });
        const jsonl = turns.file(turn, 'jsonl');
        writeFileSync(jsonl, '');

        await seats2.open();
        await flushMicrotasks();
        expect(seats2.pendingDeadlines).toContain('silence:v@demo');

        // At 1x (20m) and 2.95x (59m) -> NO alarm for adapter.whole!
        await clock.advance(SILENT_MS);
        expect(store.episode('demo', 'v', true)).toBeNull();
        await clock.advance(SILENT_MS * 2 - 60_000);
        expect(store.episode('demo', 'v', true)).toBeNull();

        // At 3x (60m) -> silence alarm fires automatically with whole-answer note!
        await clock.advance(60_000);
        const ep = store.episode('demo', 'v', true);
        expect(ep).not.toBeNull();
        expect(ep!.reason).toContain('vibe prints only when it ends');

        // Turn exits with whole JSON -> alarm closes and silence deadline is gone.
        writeFileSync(jsonl, JSON.stringify([{ role: 'assistant', content: 'all at once', sessionId: 'v1' }]));
        alive = false;
        onExitCb?.();
        await until('vibe turn ended', () => store.turn(turn.id)?.ended !== null);
        expect(store.episode('demo', 'v', true)).toBeNull();
        expect(seats2.pendingDeadlines).not.toContain('silence:v@demo');
      } finally {
        seats2.close();
      }
    } finally {
      turns.close();
      store.close();
    }
  });
});

describe('quota limits, unknown-reset retry, ready queue capacity, and recipe/policy reconciliation', () => {
  test('wakes seats at exact known reset deadline and retries unknown-reset limits after 1h automatically', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    writeFileSync(join(sb.place.home, 'cedar/recipes.yaml'), [
      'boss:   { cli: claude, model: claude-opus-5-5, account: other }',
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic }',
      'gpt:    { cli: codex, model: gpt-6, account: openai }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'lab', 'boss');
    config.setPolicy(config.team('demo'), 'team', null, 'labs', []); // keep seats on their own labs so quota resets are tested directly
    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);
    const turns = new Turns(sb.place.turns);
    const seats = new Seats({ config, store, turns, paths: sb.place, clock });

    try {
      await seats.open();
      await seats.down(config.team('demo'), 'lead', false);
      await seats.add(config.team('demo'), { name: 'a', role: 'builder', lab: 'claude' });
      await seats.add(config.team('demo'), { name: 'b', role: 'builder', lab: 'gpt' });

      // 1) Unknown reset on anthropic -> retries automatically at exactly RETRY_MS (1h).
      seats.send(config.team('demo'), 'a', 'owner', 'limit');
      await until('a out of quota', () => store.seat('demo', 'a')?.state === 'out of quota');
      expect(seats.pendingDeadlines).toContain('limits');
      expect(store.turns('demo', 'a', 10)).toHaveLength(1);

      await clock.advance(RETRY_MS - 1_000);
      expect(store.turns('demo', 'a', 10)).toHaveLength(1);
      await clock.advance(1_000);
      await until('a retried at 1h', () => store.turns('demo', 'a', 10).length >= 2);
      await until('a still out of quota on repeat limit', () => store.seat('demo', 'a')?.state === 'out of quota');
      expect(store.events({ after: 0, type: 'alarm.opened' }).filter((e) => e.seat === 'a')).toHaveLength(1);

      // 2) Known reset on openai -> wakes at exact reset timestamp and finishes queued message.
      const resetAt = clock.now() + 90 * 60_000;
      store.setLimit('openai', resetAt, 'five hour limit');
      seats.reconcileConfig();
      store.setState('demo', 'b', 'out of quota', 'until reset', resetAt);
      store.openEpisode('demo', 'b', 'out of quota', 'until reset');
      seats.send(config.team('demo'), 'b', 'owner', 'after reset');
      // Refresh limit deadline now that openai limit is persisted.
      await seats.restart(config.team('demo'), 'a', { fresh: false, now: true }); // clears anthropic; keeps openai armed!
      await until('a retried again', () => store.turns('demo', 'a', 10).length >= 3);

      await clock.advance(90 * 60_000 - 1_000);
      expect(store.seat('demo', 'b')?.state).toBe('out of quota');
      await clock.advance(1_000);
      await until('b answered after reset', () => store.turns('demo', 'b', 10).some((t) => t.outcome === 'done'));
      expect(store.episode('demo', 'b')).toBeNull();
    } finally {
      seats.close();
      for (const turn of store.openTurns()) if (turn.pid !== null) try { process.kill(-turn.pid, 'SIGKILL'); } catch {}
      turns.close();
      store.close();
    }
  }, 15_000);

  test('drains ready queue on turn completion and turns.max increase, and swaps out-of-quota seat when fallback lab becomes available', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    writeFileSync(join(sb.place.home, 'cedar/recipes.yaml'), [
      'boss:   { cli: claude, model: claude-opus-5-5, account: other }',
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic }',
      'gpt:    { cli: codex, model: gpt-6, account: openai }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'lab', 'boss');
    config.setPolicy(config.team('demo'), 'team', null, 'labs', []); // keep seats on their own labs so quota resets are tested directly
    config.setPolicy(config.team('demo'), 'entity', null, 'turns.max', 1);
    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);
    const turns = new Turns(sb.place.turns);
    const seats = new Seats({ config, store, turns, paths: sb.place, clock });
    const post = new Post({ config, store, seats, hub: null, clock });
    const api = new Api({ config, store, seats, turns, post, paths: sb.place, stop: () => {} });

    try {
      await seats.open();
      await seats.down(config.team('demo'), 'lead', false);
      await seats.add(config.team('demo'), { name: 'a', role: 'builder', lab: 'claude' });
      await seats.add(config.team('demo'), { name: 'b', role: 'builder', lab: 'gpt' });

      // With turns.max = 1, b queues behind a without polling.
      seats.send(config.team('demo'), 'a', 'owner', 'sleep 600');
      await until('a running', () => seats.running('demo', 'a') !== null);
      seats.send(config.team('demo'), 'b', 'owner', 'queued-for-capacity');
      expect(seats.running('demo', 'b')).toBeNull();
      expect(seats.readyQueueSize).toBe(1);

      // Raising turns.max via API config set immediately drains ready queue without waiting for a's turn!
      const raised = await api.answer({
        command: 'config set', args: { seat: '@demo', key: 'turns.max', value: '2', level: 'entity' },
        cwd: sb.box.root, pid: process.pid,
      });
      expect(raised.ok).toBe(true);
      await until('b launched immediately on turns.max raise', () => store.turns('demo', 'b', 5).some((t) => t.outcome === 'done'));
      await until('a finished', () => store.turns('demo', 'a', 5).some((t) => t.outcome === 'done'));
      expect(seats.readyQueueSize).toBe(0);

      // Seat a hits quota with no fallback lab listed -> stays out of quota.
      seats.send(config.team('demo'), 'a', 'owner', 'limit');
      await until('a out of quota', () => store.seat('demo', 'a')?.state === 'out of quota');
      expect(config.team('demo').seats.a!.lab).toBe('claude');

      // Adding gpt to policy labs via API config set immediately reconsiders and swaps a -> gpt!
      const labsSet = await api.answer({
        command: 'config set', args: { seat: '@demo', key: 'labs', value: 'claude, gpt' },
        cwd: sb.box.root, pid: process.pid,
      });
      expect(labsSet.ok).toBe(true);
      await until('a swapped to gpt and completed message', () => store.turns('demo', 'a', 10).some((t) => t.lab === 'gpt' && t.outcome === 'done'));
    } finally {
      post.close();
      seats.close();
      for (const turn of store.openTurns()) if (turn.pid !== null) try { process.kill(-turn.pid, 'SIGKILL'); } catch {}
      turns.close();
      store.close();
    }
  }, 15_000);
});

describe('indexed retention scheduling and offline expiry recovery', () => {
  test('prunes turns, events, done notices, and closed episodes on exact earliest expiry and resumes after restart', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(1_800_000_000_000);
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    config.setPolicy(config.team('demo'), 'team', null, 'keep.turns', '2d');
    const store = new Store(sb.place.db, { clock });
    const turns = new Turns(sb.place.turns);
    const seats = new Seats({ config, store, turns, paths: sb.place, clock });

    const day = 86_400_000;
    try {
      await seats.open();

      // Create an ended turn with its 4 files on disk (keep.turns = 2d).
      const msg = store.enqueue({ team: 'demo', seat: 'lead', sender: 'owner', text: 'prune me' });
      const t = store.beginTurn({
        team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'anthropic', brief: 'b', mark: 'mk-ret', messages: [msg.id],
      });
      mkdirSync(join(sb.place.turns, 'demo', 'lead'), { recursive: true });
      for (const kind of ['in', 'jsonl', 'err', 'pid'] as const) writeFileSync(turns.file(t, kind), 'x');
      store.endTurn(t.id, { outcome: 'done', text: 'ok', tokens: 1, answered: true });

      // Create a turn-less done owner notice (30d) and a closed episode (90d).
      const notice = store.enqueue({ team: 'demo', seat: 'team', sender: 'team@demo', text: 'old notice', kind: 'notice' });
      store.markDone([notice.id]);
      store.openEpisode('demo', 'lead', 'failed', 'old failure');
      store.closeEpisode('demo', 'lead');

      // Recompute retention so keep.turns (2d) is definitely armed as earliest expiry.
      seats.reconcileConfig();
      expect(seats.pendingDeadlines).toContain('retention');

      // Just before 2d -> turn and files still exist.
      await clock.advance(2 * day);
      expect(store.turn(t.id)).not.toBeNull();
      expect(existsSync(turns.file(t, 'jsonl'))).toBe(true);

      // 1ms past 2d -> turn + files pruned automatically, events/notice/episode still kept!
      await clock.advance(1);
      expect(store.turn(t.id)).toBeNull();
      expect(store.message(msg.id)).toBeNull();
      expect(existsSync(turns.file(t, 'jsonl'))).toBe(false);
      expect(store.message(notice.id)).not.toBeNull();
      expect(store.events({ after: 0 }).length).toBeGreaterThan(0);
      expect(seats.pendingDeadlines).toContain('retention');

      // Advance to 30d + 1 -> events and done notice pruned automatically!
      await clock.advance(EVENTS_RETENTION_MS - 2 * day);
      expect(store.message(notice.id)).toBeNull();
      expect(store.events({ after: 0 })).toEqual([]);
      // Closed episode (90d) still keeps one retention deadline armed.
      expect(seats.pendingDeadlines).toContain('retention');

      // Advance to 90d + 1 -> closed episode pruned and ZERO retention deadlines remain!
      await clock.advance(EPISODES_RETENTION_MS - EVENTS_RETENTION_MS);
      expect(seats.pendingDeadlines).not.toContain('retention');
      expect(seats.timerCount).toBe(0);
    } finally {
      seats.close();
      turns.close();
      store.close();
    }

    // Restart recovery: a turn expires while the daemon is offline -> pruned immediately on open().
    const store2 = new Store(sb.place.db, { clock });
    const turns2 = new Turns(sb.place.turns);
    const t2 = store2.beginTurn({
      team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'anthropic', brief: 'b', mark: 'mk-off', messages: [],
    });
    mkdirSync(join(sb.place.turns, 'demo', 'lead'), { recursive: true });
    writeFileSync(turns2.file(t2, 'jsonl'), 'offline');
    store2.endTurn(t2.id, { outcome: 'done', text: 'ok', tokens: 1, answered: true });
    store2.close();

    clock.jumpOffline(3 * day);
    const store3 = new Store(sb.place.db, { clock });
    const seats3 = new Seats({ config: new Config(sb.place), store: store3, turns: turns2, paths: sb.place, clock });
    try {
      await seats3.open();
      expect(store3.turn(t2.id)).toBeNull();
      expect(existsSync(turns2.file(t2, 'jsonl'))).toBe(false);
    } finally {
      seats3.close();
      turns2.close();
      store3.close();
    }
  });
});

describe('ConfigWatcher atomic replacement, overflow rescan, and degraded error recovery', () => {
  test('ignores runtime SQLite, temp, and hidden filenames deterministically while accepting YAML updates', async () => {
    const sb = isolatedSandbox();
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    const clock = new FakeClock(Date.now());
    const handles = new Map<string, { emitter: EventEmitter; listener: WatchListener }>();
    const reasons: string[] = [];

    const watcher = new ConfigWatcher({
      home: sb.place.home,
      clock,
      debounceMs: 30,
      onChange: (reason) => reasons.push(reason),
      watchDir: (dir, listener) => {
        const emitter = new EventEmitter();
        handles.set(dir, { emitter, listener });
        return {
          on: (ev: string, cb: (...args: unknown[]) => void) => emitter.on(ev, cb),
          close: () => {},
        } as unknown as DirectoryWatchHandle;
      },
    });

    try {
      watcher.open();
      const homeHandle = handles.get(sb.place.home)!;
      const entityHandle = handles.get(join(sb.place.home, 'cedar'))!;
      const teamsHandle = handles.get(join(sb.place.home, 'cedar', 'teams'))!;

      // Runtime files, temp files, hidden files, and runtime directories must never schedule reconciliation.
      homeHandle.listener('change', 'state.db-wal');
      homeHandle.listener('rename', 'state.db-shm');
      homeHandle.listener('rename', 'turns');
      homeHandle.listener('rename', 'locks');
      homeHandle.listener('rename', '.hidden');
      entityHandle.listener('change', 'entity.yaml.123.tmp');
      entityHandle.listener('rename', '.entity.yaml.swp');
      teamsHandle.listener('rename', 'demo.yaml.999.tmp');
      teamsHandle.listener('change', '.demo.yaml.swp');
      teamsHandle.listener('change', '');
      expect(watcher.pendingTimers).toBe(0);
      await clock.advance(100);
      expect(reasons).toEqual([]);

      // Atomic replacement of demo.yaml triggers a single debounced 'change'.
      teamsHandle.listener('rename', 'demo.yaml.atomic.tmp');
      teamsHandle.listener('rename', 'demo.yaml');
      await clock.advance(29);
      expect(reasons).toEqual([]);
      await clock.advance(1);
      expect(reasons).toEqual(['change']);
      expect(watcher.pendingTimers).toBe(0);
    } finally {
      watcher.close();
    }
  });

  test('reacts to real atomic YAML replacement while ignoring SQLite WAL and .tmp files', async () => {
    const sb = isolatedSandbox();
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    const reasons: string[] = [];
    const rawByDir = new Map<string, string[]>();
    const watcher = new ConfigWatcher({
      home: sb.place.home,
      debounceMs: 30,
      onChange: (reason) => reasons.push(reason),
      watchDir: (dir, listener) => {
        const seen: string[] = [];
        rawByDir.set(dir, seen);
        return watch(dir, { persistent: false }, (event, filename) => {
          if (filename !== null) seen.push(filename);
          listener(event, filename);
        });
      },
    });
    try {
      watcher.open();
      expect(watcher.degraded).toBe(false);
      const teamsDir = join(sb.place.home, 'cedar', 'teams');
      expect(watcher.watchedDirs).toContain(teamsDir);

      // Fence every real OS watcher so macOS FSEvents startup is active and any delayed
      // pre-open createTeam() events have flushed and settled before assertions begin.
      const watchedDirs = watcher.watchedDirs;
      const fence = '.watch-ready.tmp';
      let attempt = 0;
      await until('OS config watchers fenced', () => {
        const missing = watchedDirs.filter((dir) => !rawByDir.get(dir)?.includes(fence));
        if (missing.length === 0) return true;
        attempt += 1;
        for (const dir of missing) writeFileSync(join(dir, fence), String(attempt));
        return false;
      }, 5_000);
      await Bun.sleep(40);
      await until('pre-open watcher debounce settled', () => watcher.pendingTimers === 0, 5_000);
      reasons.length = 0;
      for (const seen of rawByDir.values()) seen.length = 0;

      // Writing daemon runtime files in TEAM_HOME must NOT trigger config reconciliation.
      writeFileSync(join(sb.place.home, 'state.db-wal'), 'runtime-wal');
      writeFileSync(join(teamsDir, 'demo.yaml.999.tmp'), 'partial');
      await until(
        'ignored runtime files observed by OS watcher',
        () => rawByDir.get(sb.place.home)?.includes('state.db-wal') && rawByDir.get(teamsDir)?.includes('demo.yaml.999.tmp'),
        5_000,
      );
      await Bun.sleep(80);
      expect(watcher.pendingTimers).toBe(0);
      expect(reasons).toEqual([]);

      // Atomic rename replacement of demo.yaml MUST trigger reconciliation.
      const teamYaml = join(teamsDir, 'demo.yaml');
      const tmpYaml = `${teamYaml}.atomic.tmp`;
      writeFileSync(tmpYaml, `${readFileSync(teamYaml, 'utf8')}# touched\n`);
      renameSync(tmpYaml, teamYaml);
      await until('config change detected', () => reasons.length >= 1, 5_000);
      expect(reasons[0]).toBe('change');
    } finally {
      watcher.close();
    }
  });

  test('rescans once on watcher overflow and enters/recovers degraded mode on watcher error without silently dropping watches', async () => {
    const sb = isolatedSandbox();
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    const clock = new FakeClock(Date.now());
    const handles = new Map<string, { emitter: EventEmitter; listener: WatchListener; closed: boolean }>();
    let failAttachForDir: string | null = null;
    const errors: string[] = [];
    const reasons: string[] = [];

    const watcher = new ConfigWatcher({
      home: sb.place.home,
      clock,
      debounceMs: 50,
      degradedBaseMs: 1_000,
      degradedMaxMs: 8_000,
      onError: (_err, dir) => errors.push(dir),
      onChange: (reason) => reasons.push(reason),
      watchDir: (dir, listener) => {
        if (failAttachForDir === dir) throw new Error('EMFILE');
        const emitter = new EventEmitter();
        const entry = { emitter, listener, closed: false };
        handles.set(dir, entry);
        return {
          on: (ev: string, cb: (...args: unknown[]) => void) => emitter.on(ev, cb),
          close: () => { entry.closed = true; },
        } as unknown as DirectoryWatchHandle;
      },
    });

    try {
      watcher.open();
      expect(watcher.degraded).toBe(false);
      expect(watcher.pendingTimers).toBe(0);

      // 1) OS overflow (filename === null) -> single debounced rescan!
      const teamsDir = join(sb.place.home, 'cedar', 'teams');
      handles.get(teamsDir)!.listener('rename', null);
      handles.get(teamsDir)!.listener('rename', null);
      await clock.advance(50);
      expect(reasons).toEqual(['rescan']);
      expect(watcher.pendingTimers).toBe(0);

      // 2) Watcher emits error while re-attach keeps failing -> degraded mode retries with bounded backoff!
      failAttachForDir = teamsDir;
      handles.get(teamsDir)!.emitter.emit('error', new Error('ENOSPC'));
      await clock.advance(50);
      expect(watcher.degraded).toBe(true);
      expect(errors).toContain(teamsDir);
      expect(reasons).toEqual(['rescan', 'rescan']);

      // Retry at 1s -> still failing -> rescans and backs off to 2s.
      await clock.advance(1_000);
      expect(watcher.degraded).toBe(true);
      expect(reasons).toEqual(['rescan', 'rescan', 'rescan']);

      // Allow re-attach to succeed -> next degraded tick recovers cleanly and stops timers!
      failAttachForDir = null;
      await clock.advance(2_000);
      expect(watcher.degraded).toBe(false);
      expect(watcher.pendingTimers).toBe(0);
      expect(watcher.watchedDirs).toContain(teamsDir);
    } finally {
      watcher.close();
    }
  });
});

describe('Post targeted working-seat presence leases and hub reconnect backoff', () => {
  test('renews presence ONLY for working seats, holds zero timers when idle, and reconnects with bounded backoff', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    const store = new Store(sb.place.db, { clock });
    const turns = new Turns(sb.place.turns);
    const seats = new Seats({ config, store, turns, paths: sb.place, clock });
    const hub = new MockHub(sb.talkyHome);
    const hubEvents: HubEvent[] = [];
    const post = new Post({
      config, store, seats, hub: hub.asHub(), clock,
      onHubEvent: (ev) => hubEvents.push(ev),
    });

    try {
      await seats.open();
      await post.open();
      await flushMicrotasks();

      // Seat is stopped/idle -> ZERO presence leases armed!
      store.setState('demo', 'lead', 'idle');
      await flushMicrotasks();
      expect(post.pendingDeadlines).toEqual([]);
      expect(post.timerCount).toBe(0);
      const countWhileIdle = hub.presences.length;
      await clock.advance(5 * PRESENCE_LEASE_MS);
      expect(hub.presences.length).toBe(countWhileIdle);

      // Seat enters working -> sends working presence and renews ONLY while working!
      store.setState('demo', 'lead', 'working');
      await flushMicrotasks();
      expect(post.pendingDeadlines).toEqual(['lease:lead@demo']);
      expect(hub.presences.at(-1)).toEqual({ seat: 'lead@demo', state: 'working' });
      const beforeRenew = hub.presences.length;

      await clock.advance(PRESENCE_LEASE_MS - 1);
      expect(hub.presences.length).toBe(beforeRenew);
      await clock.advance(1);
      expect(hub.presences.length).toBe(beforeRenew + 1);
      expect(hub.presences.at(-1)).toEqual({ seat: 'lead@demo', state: 'working' });

      // Seat returns to idle -> sends idle and immediately cancels the working lease timer!
      store.setState('demo', 'lead', 'idle');
      await flushMicrotasks();
      expect(post.pendingDeadlines).toEqual([]);
      expect(post.timerCount).toBe(0);
      const afterIdle = hub.presences.length;
      await clock.advance(3 * PRESENCE_LEASE_MS);
      expect(hub.presences.length).toBe(afterIdle);

      // Hub stream disconnects and fails twice -> backs off 1s, 2s, then reconnects on 4s and resets!
      const connsBefore = hub.streamConnections;
      const readyBefore = hubEvents.filter((e) => e.type === 'ready').length;
      hub.failStreams = 2;
      hub.disconnect(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
      await flushMicrotasks();

      // First retry after RECONNECT_BASE_MS (1s) -> fails (#1)
      await clock.advance(RECONNECT_BASE_MS - 1);
      expect(hub.streamConnections).toBe(connsBefore);
      await clock.advance(1);
      expect(hub.streamConnections).toBe(connsBefore + 1);

      // Second retry after 2x (2s) -> fails (#2)
      await clock.advance(RECONNECT_BASE_MS * 2 - 1);
      expect(hub.streamConnections).toBe(connsBefore + 1);
      await clock.advance(1);
      expect(hub.streamConnections).toBe(connsBefore + 2);

      // Third retry after 4x (4s) -> succeeds, syncs presence, and forwards ready!
      await clock.advance(RECONNECT_BASE_MS * 4 - 1);
      expect(hub.streamConnections).toBe(connsBefore + 2);
      await clock.advance(1);
      expect(hub.streamConnections).toBe(connsBefore + 3);
      expect(hubEvents.filter((e) => e.type === 'ready').length).toBe(readyBefore + 1);
      expect(RECONNECT_MAX_MS).toBeGreaterThanOrEqual(RECONNECT_BASE_MS * 4);
    } finally {
      post.close();
      seats.close();
      turns.close();
      store.close();
    }
  });
});

describe('terminal seat deadlines, hub message/read events, and safe-idle pending restart', () => {
  test('enforces 60s join deadline, immediate hub message/read unread deadlines, and automatic safe-idle pending restart', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    writeFileSync(join(sb.place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');

    const store = new Store(sb.place.db, { clock });
    proveLabs(store, config);
    const turns = new Turns(sb.place.turns);
    const term = fakeTerminals();
    const seats = new Seats({ config, store, turns, paths: sb.place, terminals: term.control, clock });
    const hub = new MockHub(sb.talkyHome);
    const post = new Post({ config, store, seats, hub: hub.asHub(), clock });

    try {
      await seats.open();
      await post.open();
      await flushMicrotasks();

      // Stopped terminal holds ZERO deadlines and makes ZERO see() calls.
      expect(seats.pendingDeadlines).toEqual([]);
      expect(term.seeCalls).toBe(0);
      await clock.advance(10 * 60_000);
      expect(term.seeCalls).toBe(0);

      // 1) Launch terminal that never joins -> fails automatically at exact JOIN_MS (60s) and clears deadlines.
      seats.up(config.team('demo'));
      expect(seats.pendingDeadlines).toContain('term-join:lead@demo');
      await clock.advance(JOIN_MS - 1);
      expect(store.seat('demo', 'lead')?.state).toBe('starting');
      await clock.advance(1);
      expect(store.seat('demo', 'lead')?.state).toBe('failed');
      expect(store.seat('demo', 'lead')?.reason).toContain('has not joined TalkyAI a minute after launch');
      expect(seats.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]);

      // 2) Restart terminal and let it join cleanly.
      await seats.restart(config.team('demo'), 'lead', { fresh: false, now: true });
      const convId = term.launches.at(-1)!.conversation.id;
      term.seen.state = 'idle';
      hub.emit({ type: 'ready' });
      await flushMicrotasks();
      expect(store.seat('demo', 'lead')?.state).toBe('idle');
      expect(seats.pendingDeadlines).not.toContain('term-join:lead@demo');

      // 3) Hub pushes message -> arms term-unread immediately; hub pushes read(0) -> cancels it with no alarm!
      term.seen.unread = 1;
      hub.emit({ type: 'message', seat: 'lead@demo', messageId: 'm1', from: 'team@demo', kind: 'message' });
      await flushMicrotasks();
      expect(seats.pendingDeadlines).toContain('term-unread:lead@demo');

      await clock.advance(SILENT_MS - 60_000);
      expect(store.episode('demo', 'lead', true)).toBeNull();
      term.seen.unread = 0;
      hub.emit({ type: 'read', seat: 'lead@demo', unread: 0 });
      await flushMicrotasks();
      expect(seats.pendingDeadlines).not.toContain('term-unread:lead@demo');
      await clock.advance(2 * 60_000);
      expect(store.episode('demo', 'lead', true)).toBeNull();

      // 4) Another message stays unread for full turn.silent -> unread deadline fires alarm automatically!
      term.seen.unread = 1;
      hub.emit({ type: 'message', seat: 'lead@demo', messageId: 'm2', from: 'team@demo', kind: 'message' });
      await flushMicrotasks();
      await clock.advance(SILENT_MS);
      expect(store.episode('demo', 'lead', true)?.reason).toContain('1 message unread for 20 minutes');
      term.seen.unread = 0;
      hub.emit({ type: 'read', seat: 'lead@demo', unread: 0 });
      await flushMicrotasks();
      expect(store.episode('demo', 'lead', true)).toBeNull();

      // 5) Pending terminal model restart while working -> applies automatically at safe idle via shorter targeted probe!
      term.seen.state = 'working';
      const changed = await seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium');
      expect(changed).toMatchObject({ apply: 'restart-resume', restarts: true, pending: true });
      expect(store.seat('demo', 'lead')?.pending).toBe('restart');
      const launchesBefore = term.launches.length;

      // Still working after one pending probe -> stays deferred.
      await clock.advance(TERMINAL_PENDING_PROBE_MS);
      expect(term.launches.length).toBe(launchesBefore);
      expect(store.seat('demo', 'lead')?.pending).toBe('restart');

      // Terminal finishes work and becomes idle -> next pending probe applies restart-resume automatically!
      term.seen.state = 'idle';
      await clock.advance(TERMINAL_PENDING_PROBE_MS);
      expect(term.launches.length).toBe(launchesBefore + 1);
      expect(term.launches.at(-1)).toMatchObject({
        model: 'claude-sonnet-5-5',
        effort: 'medium',
        conversation: { id: convId, resume: true },
      });
      expect(store.seat('demo', 'lead')?.pending).toBeNull();

      // 6) Terminal session closes -> targeted probe detects closure and cancels all terminal deadlines!
      term.seen.state = 'idle';
      await clock.advance(TERMINAL_PROBE_MS);
      term.seen.alive = false;
      term.seen.state = null;
      await clock.advance(TERMINAL_PROBE_MS);
      expect(store.seat('demo', 'lead')?.state).toBe('failed');
      expect(seats.pendingDeadlines.filter((k) => k.startsWith('term-'))).toEqual([]);
    } finally {
      post.close();
      seats.close();
      turns.close();
      store.close();
    }
  });
});

describe('ordered webhooks with startup/registration wake and persisted bounded backoff', () => {
  test('isolates failing clients, persists exponential retry deadlines across restart, and wakes on startup/registration', async () => {
    const sb = isolatedSandbox();
    Object.assign(process.env, sb.env);
    const clock = new FakeClock(Date.now());
    const config = new Config(sb.place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: sb.box.root, lab: 'claude' });
    const store = new Store(sb.place.db, { clock });

    const delivered: Record<string, number[]> = { alpha: [], beta: [] };
    let betaDown = true;
    let betaAttempts = 0;

    const poster = async (client: { name: string }, ev: PublicEvent): Promise<string | null> => {
      if (client.name === 'beta') {
        betaAttempts += 1;
        if (betaDown) return `event ${ev.id} got HTTP 503`;
      }
      (delivered[client.name] ??= []).push(ev.id);
      return null;
    };

    const hooks1 = new Webhooks({ store, config, clock, post: poster });
    try {
      hooks1.open();
      store.addClient({ name: 'alpha', entity: 'cedar', token: 't-a', url: 'http://127.0.0.1:1/a', secret: 'sa', allow: [], teams: ['demo'] });
      store.addClient({ name: 'beta', entity: 'cedar', token: 't-b', url: 'http://127.0.0.1:1/b', secret: 'sb', allow: [], teams: ['demo'] });

      // Event 1: alpha succeeds immediately, beta fails and persists attempt 1 (5s backoff).
      store.event('alarm.opened', 'demo', 'lead', { n: 1 });
      await flushMicrotasks();
      const ev1 = store.events({ after: 0 }).at(-1)!.id;
      expect(delivered.alpha).toEqual([ev1]);
      expect(delivered.beta).toEqual([]);
      expect(betaAttempts).toBe(1);
      expect(hooks1.pendingDeadlines).toEqual(['retry:beta']);
      expect(store.webhookRetry('beta')).toEqual({
        client: 'beta', attempts: 1, nextAt: clock.now() + WEBHOOK_RETRY_BASE_MS,
      });

      // Event 2: alpha delivers immediately in order; beta is NOT retried before its deadline!
      store.event('alarm.closed', 'demo', 'lead', { n: 2 });
      await flushMicrotasks();
      const ev2 = store.events({ after: 0 }).at(-1)!.id;
      expect(delivered.alpha).toEqual([ev1, ev2]);
      expect(betaAttempts).toBe(1);

      // First backoff (5s) fires -> still down -> persists attempt 2 (10s backoff).
      await clock.advance(WEBHOOK_RETRY_BASE_MS);
      expect(betaAttempts).toBe(2);
      expect(store.webhookRetry('beta')).toEqual({
        client: 'beta', attempts: 2, nextAt: clock.now() + WEBHOOK_RETRY_BASE_MS * 2,
      });

      // Simulate daemon restart while beta has a persisted 10s retry deadline!
      hooks1.close();
      const hooks2 = new Webhooks({ store, config, clock, post: poster });
      try {
        hooks2.open();
        await flushMicrotasks();
        expect(hooks2.pendingDeadlines).toEqual(['retry:beta']);
        expect(betaAttempts).toBe(2); // did not fire early on open!

        // Bring beta back up and advance remaining 10s -> receives ev1 and ev2 in strict order!
        betaDown = false;
        await clock.advance(WEBHOOK_RETRY_BASE_MS * 2 - 1);
        expect(delivered.beta).toEqual([]);
        await clock.advance(1);
        expect(delivered.beta).toEqual([ev1, ev2]);
        expect(store.webhookRetry('beta')).toBeNull();
        expect(store.clients().find((c) => c.name === 'beta')).toMatchObject({ failing: null, failed: null, sent: ev2 });
        expect(hooks2.pendingDeadlines).toEqual([]);
        expect(hooks2.timerCount).toBe(0);
        expect(WEBHOOK_RETRY_MAX_MS).toBeGreaterThanOrEqual(WEBHOOK_RETRY_BASE_MS * 2);

        // Removing a failing client immediately cancels its retry timer.
        betaDown = true;
        store.event('seat.state', 'demo', 'lead', { to: 'idle' });
        await flushMicrotasks();
        expect(hooks2.pendingDeadlines).toEqual(['retry:beta']);
        store.removeClient('beta');
        expect(hooks2.pendingDeadlines).toEqual([]);
        expect(hooks2.timerCount).toBe(0);
      } finally {
        hooks2.close();
      }

      // Healthy client with events recorded while daemon was stopped wakes immediately on open().
      store.event('seat.state', 'demo', 'lead', { to: 'working' });
      const offlineEv = store.events({ after: 0 }).at(-1)!.id;
      const hooks3 = new Webhooks({ store, config, clock, post: poster });
      try {
        hooks3.open();
        await flushMicrotasks();
        expect(delivered.alpha).toContain(offlineEv);
        expect(hooks3.pendingDeadlines).toEqual([]);
        expect(hooks3.timerCount).toBe(0);
      } finally {
        hooks3.close();
      }
    } finally {
      hooks1.close();
      store.close();
    }
  });
});

describe('explicit opt-in legacy minute-tick fallback (TEAM_DAEMON_TICK=1 / TEAM_POLL_FALLBACK=1)', () => {
  test('activates strictly on TEAM_DAEMON_TICK=1 or TEAM_POLL_FALLBACK=1 and runs 60s ticks only when opted in', async () => {
    expect(useDaemonTickFallback({})).toBe(false);
    expect(useDaemonTickFallback({ [DAEMON_TICK_FALLBACK_ENV]: '0' })).toBe(false);
    expect(useDaemonTickFallback({ [DAEMON_TICK_FALLBACK_ENV]: 'true' })).toBe(false);
    expect(useDaemonTickFallback({ [POLL_FALLBACK_ENV]: '0' })).toBe(false);
    expect(useDaemonTickFallback({ [DAEMON_TICK_FALLBACK_ENV]: '1' })).toBe(true);
    expect(useDaemonTickFallback({ [POLL_FALLBACK_ENV]: '1' })).toBe(true);

    const sb = isolatedSandbox();
    const clock = new FakeClock(Date.now());
    let ticks = 0;
    let syncs = 0;
    let retries = 0;
    const fakeSeats = { tick: () => { ticks += 1; }, reconcileConfig: () => {} } as unknown as Seats;
    const fakePost = { sync: async () => { syncs += 1; } } as unknown as Post;
    const fakeWebhooks = { open: () => {}, deliver: async (retry: boolean) => { if (retry) retries += 1; } } as unknown as Webhooks;

    const legacy = startDaemonScheduler({
      home: sb.place.home,
      seats: fakeSeats,
      post: fakePost,
      webhooks: fakeWebhooks,
      legacyTick: true,
      clock,
    });
    try {
      expect(legacy.legacyTick).toBe(true);
      expect(legacy.configWatcher).toBeNull();
      await clock.advance(TICK_MS - 1);
      expect([ticks, syncs, retries]).toEqual([0, 0, 0]);
      await clock.advance(1);
      expect([ticks, syncs, retries]).toEqual([1, 1, 1]);
      await clock.advance(TICK_MS * 2);
      expect([ticks, syncs, retries]).toEqual([3, 3, 3]);
    } finally {
      legacy.close();
    }
    expect(clock.activeTimers).toBe(0);
    await clock.advance(TICK_MS * 2);
    expect([ticks, syncs, retries]).toEqual([3, 3, 3]);
  });
});

// Keep imported adapter types referenced for strict TS check if needed.
void (claude as CliAdapter);
void (vibe as CliAdapter);
void (undefined as Launch | undefined);
