// Acceptance tests for the unified seat-state and team-lifecycle event stream:
// 1. A synthetic trust dialog, a vendor limit, and an idle seat each emit exactly one event per episode.
// 2. A paused or stopped team emits zero seat events.
// 3. A turn end emits idle, never done; only an explicit task-completion record keyed by taskId emits done.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TeamFile } from '../src/file/types.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import {
  ackStateEvents,
  createStateStreamEmitter,
  pruneAckedStateEvents,
  recordTaskCompletion,
  STATE_OUTBOX_MAX_ACKED_FILES,
  STATE_OUTBOX_RETENTION_DAYS,
  stateOutboxDedupePath,
  stateOutboxDir,
  verifyStateEvent,
  waitingStateEvents,
} from '../src/watch/state-stream.ts';
import { createSeatStatusEngine, type StatusSource } from '../src/watch/status-events.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture() {
  const base = mkdtempSync(join(tmpdir(), 'state-stream-'));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  messageKeyOf(home);

  const team: TeamFile = {
    format: 1,
    project: 'acme',
    inProject: null,
    projectLead: false,
    entity: 'acme-ent',
    lobby: join(base, 'lobby'),
    session: 'acme',
    orchestrator: 'lead',
    operator: 'lead',
    workspace: { base: 'main' },
    watch: { interval: 10, idleFirst: 60, idleRepeat: 300, teamIdle: 600 },
    seats: [
      {
        name: 'lead',
        label: 'lead',
        role: 'orchestrator',
        cli: 'claude-code',
        vendor: 'anthropic',
        model: 'Claude Opus',
        version: '5.5',
        display: 'Claude Opus 5.5',
        cwd: '.',
        mode: 'shared',
        parked: false,
        stopped: false,
        launch: 'claude',
        declared: 'lead',
        count: 1,
        instance: 1,
        line: 1,
      },
      {
        name: 'worker',
        label: 'worker',
        role: 'implementer',
        cli: 'grok',
        vendor: 'xai',
        model: 'Grok',
        version: '4.7',
        display: 'Grok 4.7',
        cwd: '.',
        mode: 'shared',
        parked: false,
        stopped: false,
        launch: 'grok',
        declared: 'worker',
        count: 1,
        instance: 1,
        line: 2,
      },
    ],
    rules: [],
    policies: {},
    policySettings: {},
  } as unknown as TeamFile;

  const source: StatusSource = {
    waitStatus: async () => ({ outcome: 'timeout', at: Date.now() }),
    promptReading: () => ({ kind: 'trust', text: 'Do you trust this folder?' }),
  };

  return { base, home, root, team, source };
}

describe('unified seat-state and team-lifecycle event stream', () => {
  test('trust dialog, vendor limit, and idle seat each emit exactly one signed event per episode', () => {
    const { home, root, team } = makeFixture();
    let promptKind: 'trust' | 'rate limit' = 'trust';
    const source: StatusSource = {
      waitStatus: async () => ({ outcome: 'timeout', at: Date.now() }),
      promptReading: () => promptKind === 'trust'
        ? { kind: 'trust', text: 'Do you trust the files in this folder?' }
        : { kind: 'rate limit', text: 'Usage limit reached for this account' },
    };

    const t0 = Date.parse('2026-12-11T22:00:00.000Z');
    const engine = createSeatStatusEngine({
      team,
      session: 'acme',
      root,
      home,
      source,
      now: () => t0,
      sessionLive: () => true,
    });

    // Mark lifecycle up once
    engine.tickSync(t0);

    // 1. Trust dialog repeated twice -> exactly one blocked(trust) event
    engine.observeSync('worker', 'blocked', t0 + 1_000);
    engine.observeSync('worker', 'blocked', t0 + 2_000);

    // 2. Vendor limit (rate limit) repeated twice -> exactly one blocked(rate limit) event
    promptKind = 'rate limit';
    engine.observeBlockingReport('worker', 'rate limit', 'Usage limit reached', t0 + 3_000);
    engine.observeBlockingReport('worker', 'rate limit', 'Usage limit reached', t0 + 4_000);

    // 3. Idle seat repeated twice -> exactly one idle event
    engine.observeSync('worker', 'idle', t0 + 5_000);
    engine.observeSync('worker', 'idle', t0 + 6_000);

    const events = waitingStateEvents(home);
    const pub = createPublicKey(messageKeyOf(home));
    for (const evt of events) {
      expect(verifyStateEvent(evt, pub)).toBe(true);
    }

    const lifecycle = events.filter((e) => e.payload.kind === 'team.lifecycle.changed');
    expect(lifecycle).toHaveLength(1);
    expect(lifecycle[0]!.payload.state).toBe('up');

    const seatEvents = events.filter((e) => e.payload.kind === 'seat.state.changed');
    expect(seatEvents.map((e) => ({
      seat: e.payload.kind === 'seat.state.changed' ? e.payload.seat : '',
      state: e.payload.state,
      reason: e.payload.kind === 'seat.state.changed' ? e.payload.reason : undefined,
    }))).toEqual([
      { seat: 'worker', state: 'blocked', reason: 'trust' },
      { seat: 'worker', state: 'blocked', reason: 'rate limit' },
      { seat: 'worker', state: 'idle', reason: undefined },
    ]);

    expect(ackStateEvents(home, events.map((e) => e.payload.id), new Date(t0 + 7_000))).toBe(events.length);
    expect(waitingStateEvents(home)).toHaveLength(0);
  });

  test('paused or stopped team emits zero seat events', () => {
    const { home, root, team, source } = makeFixture();
    const t0 = Date.parse('2026-12-11T22:05:00.000Z');
    let live = true;

    const engine = createSeatStatusEngine({
      team,
      session: 'acme',
      root,
      home,
      source,
      now: () => t0,
      sessionLive: () => live,
    });

    // Paused team: write pause record in .agents/team.state.json
    writeFileSync(join(root, '.agents', 'team.state.json'), JSON.stringify({
      format: 1,
      sessions: {},
      pause: { at: new Date(t0).toISOString(), by: 'owner', reason: 'maintenance', stops: [] },
    }));
    engine.tickSync(t0);
    engine.observeSync('worker', 'blocked', t0 + 1_000);
    engine.observeSync('worker', 'idle', t0 + 2_000);
    engine.observeBlockingReport('worker', 'trust', 'Do you trust this folder?', t0 + 3_000);

    // Stopped team: clear pause, session not live
    writeFileSync(join(root, '.agents', 'team.state.json'), JSON.stringify({
      format: 1,
      sessions: {},
    }));
    live = false;
    engine.tickSync(t0 + 4_000);
    engine.observeSync('worker', 'blocked', t0 + 5_000);
    engine.observeSync('worker', 'idle', t0 + 6_000);

    const events = waitingStateEvents(home);
    const seatEvents = events.filter((e) => e.payload.kind === 'seat.state.changed');
    expect(seatEvents).toHaveLength(0);

    const lifecycle = events.filter((e) => e.payload.kind === 'team.lifecycle.changed');
    expect(lifecycle.map((e) => e.payload.state)).toEqual(['paused', 'stopped']);
  });

  test('a turn end emits idle, never done; only an explicit task-completion record keyed by taskId emits done', () => {
    const { home, root, team, source } = makeFixture();
    const t0 = Date.parse('2026-12-11T22:10:00.000Z');

    const engine = createSeatStatusEngine({
      team,
      session: 'acme',
      root,
      home,
      source,
      now: () => t0,
      sessionLive: () => true,
    });

    engine.tickSync(t0);
    engine.observeSync('worker', 'working', t0 + 1_000);
    // Herdr turn end ('done') must emit 'idle', NEVER 'done'
    engine.observeSync('worker', 'done', t0 + 2_000);

    let seatEvents = waitingStateEvents(home).filter((e) => e.payload.kind === 'seat.state.changed');
    expect(seatEvents.map((e) => e.payload.state)).toEqual(['working', 'idle']);

    // Explicit completion record keyed by taskId emits 'done' exactly once
    const rec = recordTaskCompletion(root, {
      taskId: 'task-42',
      seat: 'worker',
      at: new Date(t0 + 3_000).toISOString(),
    });
    expect(rec.status).toBe('created');
    engine.tickSync(t0 + 3_000);
    engine.tickSync(t0 + 4_000);

    seatEvents = waitingStateEvents(home).filter((e) => e.payload.kind === 'seat.state.changed');
    expect(seatEvents.map((e) => ({
      state: e.payload.state,
      taskId: e.payload.kind === 'seat.state.changed' ? e.payload.taskId : undefined,
    }))).toEqual([
      { state: 'working', taskId: undefined },
      { state: 'idle', taskId: undefined },
      { state: 'done', taskId: 'task-42' },
    ]);
  });

  test('emitter directly enforces down lifecycle suppression and rejects duplicate taskId', () => {
    const { home, root } = makeFixture();
    const t0 = Date.parse('2026-12-11T22:15:00.000Z');
    const emitter = createStateStreamEmitter({
      home,
      root,
      team: 'acme',
      session: 'acme',
    });

    emitter.observeLifecycle('down', t0);
    expect(emitter.observeSeat('worker', { state: 'idle' }, t0 + 1_000)).toBeNull();
    emitter.observeLifecycle('up', t0 + 2_000);
    expect(emitter.observeSeat('worker', { state: 'working' }, t0 + 3_000)).not.toBeNull();

    const r1 = recordTaskCompletion(root, { taskId: 'task-99', seat: 'worker', at: new Date(t0 + 4_000).toISOString() });
    const r2 = recordTaskCompletion(root, { taskId: 'task-99', seat: 'worker', at: new Date(t0 + 5_000).toISOString() });
    expect(r1.status).toBe('created');
    expect(r2.status).toBe('exists');

    // Invalid taskId is refused
    const bad = recordTaskCompletion(root, { taskId: '../escape', seat: 'worker', at: new Date(t0 + 6_000).toISOString() });
    expect(bad.status).toBe('failed');
  });

  test('persisted dedupe survives emitter restarts and concurrent watchers on (team, seat, state, reason)', () => {
    const { home, root } = makeFixture();
    const t0 = Date.parse('2026-12-12T02:24:00.000Z');

    const emitter1 = createStateStreamEmitter({ home, root, team: 'acme', session: 'acme' });
    expect(emitter1.observeLifecycle('up', t0)).not.toBeNull();
    expect(emitter1.observeSeat('worker', { state: 'idle' }, t0 + 1_000)).not.toBeNull();
    expect(existsSync(stateOutboxDedupePath(home))).toBe(true);

    // Simulated restart or concurrent child watcher: fresh emitter instance sees persisted state
    const emitter2 = createStateStreamEmitter({ home, root, team: 'acme', session: 'acme' });
    expect(emitter2.observeLifecycle('up', t0 + 2_000)).toBeNull();
    expect(emitter2.observeSeat('worker', { state: 'idle' }, t0 + 3_000)).toBeNull();

    // State transition working -> emitted once; concurrent emitter1 observing working -> deduped
    expect(emitter2.observeSeat('worker', { state: 'working' }, t0 + 4_000)).not.toBeNull();
    expect(emitter1.observeSeat('worker', { state: 'working' }, t0 + 5_000)).toBeNull();

    // Blocked reason change emits; same (state, reason) across restart is deduped
    expect(emitter1.observeSeat('worker', { state: 'blocked', reason: 'trust' }, t0 + 6_000)).not.toBeNull();
    const emitter3 = createStateStreamEmitter({ home, root, team: 'acme', session: 'acme' });
    expect(emitter3.observeSeat('worker', { state: 'blocked', reason: 'trust' }, t0 + 7_000)).toBeNull();
    expect(emitter3.observeSeat('worker', { state: 'blocked', reason: 'rate limit' }, t0 + 8_000)).not.toBeNull();
    expect(emitter2.observeSeat('worker', { state: 'blocked', reason: 'rate limit' }, t0 + 9_000)).toBeNull();

    // Same seat name on a different team is tracked independently
    const otherTeam = createStateStreamEmitter({ home, root, team: 'beta', session: 'beta' });
    expect(otherTeam.observeLifecycle('up', t0 + 10_000)).not.toBeNull();
    expect(otherTeam.observeSeat('worker', { state: 'blocked', reason: 'rate limit' }, t0 + 11_000)).not.toBeNull();

    const events = waitingStateEvents(home);
    const acmeSeats = events.filter((e) => e.payload.kind === 'seat.state.changed' && e.payload.team === 'acme');
    expect(acmeSeats.map((e) => [e.payload.state, e.payload.kind === 'seat.state.changed' ? e.payload.reason : undefined])).toEqual([
      ['idle', undefined],
      ['working', undefined],
      ['blocked', 'trust'],
      ['blocked', 'rate limit'],
    ]);
  });

  test('retention cap prunes acked events older than N days or beyond M files, never unacked events', () => {
    expect(STATE_OUTBOX_RETENTION_DAYS).toBe(7);
    expect(STATE_OUTBOX_MAX_ACKED_FILES).toBe(500);

    const { home, root } = makeFixture();
    const dayMs = 86_400_000;
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const emitter = createStateStreamEmitter({ home, root, team: 'acme', session: 'acme' });

    // Emit 6 distinct seat transitions across days, plus 1 old unacked event
    const states: Array<{ state: 'working' | 'idle' }> = [
      { state: 'working' },
      { state: 'idle' },
      { state: 'working' },
      { state: 'idle' },
      { state: 'working' },
      { state: 'idle' },
    ];
    const emittedIds: string[] = [];
    for (let i = 0; i < states.length; i += 1) {
      const ev = emitter.observeSeat('worker', states[i]!, t0 + i * dayMs);
      expect(ev).not.toBeNull();
      emittedIds.push(ev!.payload.id);
    }

    // Leave emittedIds[0] UNACKED (oldest, > 10 days old at tNow) — must NEVER be pruned!
    // Ack emittedIds[1] at day 1 (older than 7 days at day 12)
    // Ack emittedIds[2..5] at days 8..11 (within 7 days at day 12, 4 acked files)
    const dir = stateOutboxDir(home);
    expect(ackStateEvents(home, [emittedIds[1]!], new Date(t0 + 1 * dayMs))).toBe(1);
    expect(ackStateEvents(home, [emittedIds[2]!], new Date(t0 + 8 * dayMs))).toBe(1);
    expect(ackStateEvents(home, [emittedIds[3]!], new Date(t0 + 9 * dayMs))).toBe(1);
    expect(ackStateEvents(home, [emittedIds[4]!], new Date(t0 + 10 * dayMs))).toBe(1);
    expect(ackStateEvents(home, [emittedIds[5]!], new Date(t0 + 11 * dayMs))).toBe(1);

    // Acking at day 9 (> 7 days after day 1) automatically pruned emittedIds[1] by age
    expect(existsSync(join(dir, `${emittedIds[1]!}.json`))).toBe(false);
    expect(existsSync(join(dir, `${emittedIds[1]!}.acked`))).toBe(false);

    // At day 12 with maxAgeDays=7, maxAcked=2:
    // - emittedIds[0] (unacked, 12 days old) MUST survive
    // - emittedIds[2], emittedIds[3] pruned by maxAcked=2 (oldest of remaining 4)
    // - emittedIds[4], emittedIds[5] kept (newest 2 acked)
    const pruned = pruneAckedStateEvents(home, new Date(t0 + 12 * dayMs), { maxAgeDays: 7, maxAcked: 2 });
    expect(pruned).toBe(2);

    const remainingJson = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length));
    expect(remainingJson).toContain(emittedIds[0]!);
    expect(remainingJson).not.toContain(emittedIds[1]!);
    expect(remainingJson).not.toContain(emittedIds[2]!);
    expect(remainingJson).not.toContain(emittedIds[3]!);
    expect(remainingJson).toContain(emittedIds[4]!);
    expect(remainingJson).toContain(emittedIds[5]!);
    expect(waitingStateEvents(home).map((e) => e.payload.id)).toEqual([emittedIds[0]!]);
  });
});
