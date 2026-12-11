// Acceptance tests for the unified seat-state and team-lifecycle event stream:
// 1. A synthetic trust dialog, a vendor limit, and an idle seat each emit exactly one event per episode.
// 2. A paused or stopped team emits zero seat events.
// 3. A turn end emits idle, never done; only an explicit task-completion record keyed by taskId emits done.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { createPublicKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TeamFile } from '../src/file/types.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import {
  ackStateEvents,
  createStateStreamEmitter,
  recordTaskCompletion,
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
});
