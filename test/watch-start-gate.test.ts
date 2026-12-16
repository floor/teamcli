// Covers hosted watches waiting fairly at the shared pass gate across the child/daemon
// boundary: waiting for a slot or paused at a cooperative slice yield is alive, never
// "still starting", while a real hang inside an active pass is still caught and faulted.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { serveChoresChild } from '../src/daemon/chores/child.ts';
import { readChildMessage, readWatchState, type ChoresChildMessage, type ChoresHostMessage } from '../src/daemon/chores/protocol.ts';
import type { ChoresChild, ChoresChildEvent } from '../src/daemon/chores/spawn.ts';
import type { ChoresWatch, ChoresWatchInput } from '../src/daemon/chores/watch.ts';
import { startMachineDaemon } from '../src/daemon/host.ts';
import { daemonLogPath } from '../src/daemon/paths.ts';
import { readDaemonState } from '../src/daemon/state.ts';
import { createStuckBook } from '../src/daemon/stuck-child.ts';
import { createHostedWatch, createWatchPassGate, type HostedWatch } from '../src/daemon/watch.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { watchCycleLimitMs, watchCycleStalled } from '../src/watch/cycle-health.ts';
import type { HostedLoop } from '../src/watch/hosted.ts';

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) {
    try { await close(); } catch { /* ignore */ }
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(base: string, name: string, home: string): string {
  const root = join(base, name);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], {
    cwd: root,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Synthetic',
      GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic',
      GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
    },
  });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
entity: synthetic
project: ${name}
session: ${name}
coordinator: seat-lead
operator: seat-lead
workspace:
  mode: shared
watch:
  interval: 30s
  watch_start_limit: 120s
  child_late_limit: 30
seats:
  - name: seat-lead
    role: coordinator
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    launch: claude
    delivery_order:
      - drop
`);
  const wrote = writePolicySet(home, {
    level: 'team',
    target: root,
    teamRoot: root,
    name: 'daemon.chores',
    value: 'shared',
  });
  if (!wrote.ok) throw new Error(`writePolicySet failed for ${name}`);
  return root;
}

async function until(check: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(label);
}

type RootBehavior = {
  /** Called once a pass slot is acquired. Resolves when the pass may complete. */
  runPass: (root: string, loop: HostedLoop, passNum: number) => Promise<void>;
  /** Wait ms between passes (defaults to 30_000). */
  betweenMs?: number;
};

function makePipeChild(
  config: { beatMs: number; routes: Parameters<typeof serveChoresChild>[0]['config']['routes']; home: string; maxConcurrent: number; slowThresholdMs: number },
  clock: { at: number },
  behavior: RootBehavior,
  faultedRoots: string[],
  startOrder: string[],
): ChoresChild {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let alive = true;
  const listeners = new Set<(event: ChoresChildEvent) => void>();
  const pendingEvents: ChoresChildEvent[] = [];
  const emitEvent = (event: ChoresChildEvent): void => {
    if (listeners.size === 0) {
      pendingEvents.push(event);
      return;
    }
    for (const listener of listeners) listener(event);
  };
  let resolveExited!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });

  const now = () => new Date(clock.at);
  let buf = '';
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      try {
        const raw = JSON.parse(line) as Record<string, unknown>;
        const parsed = readChildMessage(raw);
        if (parsed !== null) emitEvent({ kind: 'message', message: parsed });
      } catch { /* ignore */ }
    }
  });

  const watchFactory = (wInput: ChoresWatchInput): ChoresWatch => {
    const gate = createWatchPassGate({
      maxConcurrent: config.maxConcurrent,
      slowThresholdMs: config.slowThresholdMs,
      now,
    });
    const hosts = new Map<string, HostedWatch>();
    for (const route of wInput.routes) {
      if (route.watch === undefined) continue;
      let passNum = 0;
      const host = createHostedWatch({
        route: { root: route.root, team: route.team, session: route.session, seats: ['seat-lead'] },
        now,
        passGate: gate,
        deferPassAcquire: true,
        onBeat: () => wInput.pulse(route.root, now()),
        onStartupState: (st) => wInput.report(route.root, st),
        onCycle: (at) => wInput.cycle?.(route.root, at),
        run: async (loop) => {
          for (;;) {
            if (loop.signal.aborted) break;
            if (!(await loop.acquirePass?.())) break;
            passNum += 1;
            startOrder.push(`${route.team}#${passNum}`);
            await behavior.runPass(route.root, loop, passNum);
            if (loop.signal.aborted) break;
            loop.cycled(now());
            if (!(await loop.wait(behavior.betweenMs ?? 30_000, { between: true }))) break;
          }
          return 0;
        },
      });
      hosts.set(route.root, host);
      wInput.report(route.root, host.state());
    }
    return {
      beat(root, at) {
        const host = hosts.get(root);
        if (host === undefined) return;
        host.tick(at);
        wInput.report(root, host.state());
      },
      fault(root, why) {
        faultedRoots.push(`${root}:${why}`);
        const host = hosts.get(root);
        if (host === undefined) {
          wInput.faultResult(root, 'refused', 'no host');
          return;
        }
        const ok = host.fault(why, (recorded) => {
          wInput.report(root, host.state());
          wInput.faultResult(root, 'left', recorded);
        });
        if (!ok) wInput.faultResult(root, 'refused', 'not in flight');
      },
      async stop(why) {
        await Promise.all([...hosts.values()].map((h) => h.stop(why)));
      },
    };
  };

  const served = serveChoresChild({
    config: {
      version: 1,
      beatMs: config.beatMs,
      sliceMs: 50,
      since: now().toISOString(),
      routes: config.routes,
      home: config.home,
    },
    maxConcurrent: config.maxConcurrent,
    stdin,
    stdout,
    now,
    watchFactory,
    pass: async () => [],
  });
  void served.then(() => {
    alive = false;
    emitEvent({ kind: 'exit', code: 0, signal: null });
    resolveExited();
  });

  const endChild = (): void => {
    if (!alive) return;
    try { stdin.write(`${JSON.stringify({ type: 'stop', why: 'test stop' })}\n`); } catch { /* ignore */ }
    stdin.end();
  };

  return {
    pid: process.pid,
    get alive() { return alive; },
    subscribe(listener: (event: ChoresChildEvent) => void) {
      listeners.add(listener);
      for (const ev of pendingEvents.splice(0)) listener(ev);
      return () => { listeners.delete(listener); };
    },
    send(message: ChoresHostMessage) {
      if (!alive) return false;
      stdin.write(`${JSON.stringify(message)}\n`);
      if (message.type === 'tick') {
        emitEvent({
          kind: 'message',
          message: {
            type: 'heartbeat',
            at: now().toISOString(),
            rssBytes: 48 * 1024 * 1024,
            busy: null,
            markerCache: null,
            cpuMs: 1,
          },
        });
      }
      return true;
    },
    kill() {
      endChild();
    },
    exited,
  };
}

describe('hosted watch waiting fairly at the shared pass gate', () => {
  test('a starting watch waiting in a progressing shared pass gate past 120s is NOT falsely restarted and keeps its FIFO queue place', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'watch-start-gate-')));
    dirs.push(base);
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });

    // Six roots behind a 2-slot gate: slow-1..4 each take 70s, completing passes along the way
    // so the gate makes genuine progress while waiter and behind wait > 120s in the FIFO queue.
    const names = ['team-slow-1', 'team-slow-2', 'team-slow-3', 'team-slow-4', 'team-waiter', 'team-behind'];
    const roots = names.map((n) => makeRoot(base, n, home));
    const [slow1, slow2, slow3, slow4, waiter, behind] = roots as [string, string, string, string, string, string];
    const slowSet = new Set([slow1, slow2, slow3, slow4]);

    const clock = { at: Date.parse('2026-12-16T14:00:00.000Z') };
    const faultedRoots: string[] = [];
    const startOrder: string[] = [];
    const blockers = new Map<string, () => void>();
    const activeLoops = new Map<string, HostedLoop>();
    const completed = new Set<string>();

    const started = await startMachineDaemon({
      home,
      roots,
      startedBy: 'test',
      version: '0.5.26-test',
      now: () => new Date(clock.at),
      heartbeatMs: 25,
      restoreSweep: false,
      selfRestart: false,
      choresHosting: true,
      watchHosting: true,
      sendStart: async () => ({ kind: 'already-running', socketPath: join(home, 'send.sock'), pid: null }),
      initialBusStart: async () => ({ kind: 'busy' }),
      choresCpuTimeOf: () => null,
      choresFactory: ({ config }) => makePipeChild(
        { beatMs: 60_000, routes: config.routes, home, maxConcurrent: 2, slowThresholdMs: 5_000 },
        clock,
        {
          betweenMs: 600_000,
          runPass: async (root, loop) => {
            activeLoops.set(root, loop);
            if (slowSet.has(root)) {
              await new Promise<void>((resolve) => {
                blockers.set(root, resolve);
                loop.signal.addEventListener('abort', () => resolve(), { once: true });
              });
            }
            completed.add(root);
          },
        },
        faultedRoots,
        startOrder,
      ),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    closers.push(() => started.daemon.close());

    // Wave 1: slow1 and slow2 hold both gate slots for 70s, then complete pass 1.
    await until(() => blockers.has(slow1) && blockers.has(slow2), 'wave 1 slow roots never acquired gate slots');
    for (let step = 1; step <= 7; step += 1) {
      clock.at += 10_000;
      activeLoops.get(slow1)?.beat?.();
      activeLoops.get(slow2)?.beat?.();
      await new Promise((r) => setTimeout(r, 30));
    }
    blockers.get(slow1)?.();
    blockers.get(slow2)?.();

    // Wave 2: slow3 and slow4 take the freed slots and run another 70s (total 140s > 120s for waiter).
    await until(() => blockers.has(slow3) && blockers.has(slow4), 'wave 2 slow roots never acquired gate slots');
    for (let step = 1; step <= 7; step += 1) {
      clock.at += 10_000;
      activeLoops.get(slow3)?.beat?.();
      activeLoops.get(slow4)?.beat?.();
      await new Promise((r) => setTimeout(r, 30));
    }

    // Waiter has waited 140s (> 120s watch_start_limit) while the gate completed wave 1 at t=70s.
    // It must NOT have been faulted/restarted.
    expect(faultedRoots).toEqual([]);
    const logText = readFileSync(daemonLogPath(home), 'utf8');
    expect(logText).not.toContain('still starting for');

    // Release wave 2; waiter must take the freed slot AHEAD of behind (FIFO preserved).
    blockers.get(slow3)?.();
    blockers.get(slow4)?.();
    await until(() => completed.has(waiter) && completed.has(behind), 'queued roots never completed after slots opened');

    expect(startOrder.indexOf('team-waiter#1')).toBeGreaterThan(-1);
    expect(startOrder.indexOf('team-behind#1')).toBeGreaterThan(-1);
    expect(startOrder.indexOf('team-waiter#1')).toBeLessThan(startOrder.indexOf('team-behind#1'));

    // runPass completion precedes cycle publication. The roots writer is async,
    // so fence its saved row instead of reading the previous starting snapshot.
    await until(() => {
      const saved = readDaemonState(home);
      return saved.kind === 'ok' && saved.state.roots.find((r) => r.root === waiter)?.watch?.phase === 'running';
    }, 'completed waiter was not published as running');
    expect(faultedRoots).toEqual([]);
    const state = readDaemonState(home);
    expect(state.kind).toBe('ok');
    if (state.kind === 'ok') {
      const waiterRow = state.state.roots.find((r) => r.root === waiter)?.watch;
      expect(waiterRow?.phase).toBe('running');
      expect(waiterRow?.failures).toBe(0);
    }
  }, 20_000);

  test('a stalled gate (no pass completes anywhere for 120s) STILL faults the waiting watch', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'watch-gate-stalled-')));
    dirs.push(base);
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });

    const names = ['team-holder-1', 'team-holder-2', 'team-starved'];
    const roots = names.map((n) => makeRoot(base, n, home));
    const [holder1, holder2, starved] = roots as [string, string, string];

    const clock = { at: Date.parse('2026-12-16T14:00:00.000Z') };
    const faultedRoots: string[] = [];
    const startOrder: string[] = [];
    const blockers = new Map<string, () => void>();
    const activeLoops = new Map<string, HostedLoop>();

    const started = await startMachineDaemon({
      home,
      roots,
      startedBy: 'test',
      version: '0.5.26-test',
      now: () => new Date(clock.at),
      heartbeatMs: 25,
      restoreSweep: false,
      selfRestart: false,
      choresHosting: true,
      watchHosting: true,
      sendStart: async () => ({ kind: 'already-running', socketPath: join(home, 'send.sock'), pid: null }),
      initialBusStart: async () => ({ kind: 'busy' }),
      choresCpuTimeOf: () => null,
      choresFactory: ({ config }) => makePipeChild(
        { beatMs: 60_000, routes: config.routes, home, maxConcurrent: 2, slowThresholdMs: 5_000 },
        clock,
        {
          betweenMs: 600_000,
          runPass: async (root, loop) => {
            activeLoops.set(root, loop);
            if (root === holder1 || root === holder2) {
              await new Promise<void>((resolve) => {
                blockers.set(root, resolve);
                loop.signal.addEventListener('abort', () => resolve(), { once: true });
              });
            }
          },
        },
        faultedRoots,
        startOrder,
      ),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    closers.push(() => started.daemon.close());

    await until(() => blockers.has(holder1) && blockers.has(holder2), 'holders never acquired gate slots');

    // Holders pulse so they themselves aren't faulted, yet NO pass completes anywhere on the gate
    // for 130s (> 120s watch_start_limit). Starved waiter MUST be faulted because the gate stalled.
    for (let step = 1; step <= 13; step += 1) {
      clock.at += 10_000;
      activeLoops.get(holder1)?.beat?.();
      activeLoops.get(holder2)?.beat?.();
      await new Promise((r) => setTimeout(r, 35));
    }
    await until(
      () => faultedRoots.some((entry) => entry.startsWith(`${starved}:`) && entry.includes('still starting for')),
      'watch waiting on a stalled gate was never faulted',
    );
    blockers.get(holder1)?.();
    blockers.get(holder2)?.();
  }, 20_000);

  test('a real hang AFTER acquiring a gate slot IS caught and faulted at 120s', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'watch-start-hang-')));
    dirs.push(base);
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });

    const names = ['team-slow-1', 'team-slow-2', 'team-slow-3', 'team-slow-4', 'team-hanger'];
    const roots = names.map((n) => makeRoot(base, n, home));
    const [slow1, slow2, slow3, slow4, hanger] = roots as [string, string, string, string, string];
    const slowSet = new Set([slow1, slow2, slow3, slow4]);

    const clock = { at: Date.parse('2026-12-16T14:00:00.000Z') };
    const faultedRoots: string[] = [];
    const startOrder: string[] = [];
    const blockers = new Map<string, () => void>();
    const activeLoops = new Map<string, HostedLoop>();
    let hangerEntered = false;

    const started = await startMachineDaemon({
      home,
      roots,
      startedBy: 'test',
      version: '0.5.26-test',
      now: () => new Date(clock.at),
      heartbeatMs: 25,
      restoreSweep: false,
      selfRestart: false,
      choresHosting: true,
      watchHosting: true,
      sendStart: async () => ({ kind: 'already-running', socketPath: join(home, 'send.sock'), pid: null }),
      initialBusStart: async () => ({ kind: 'busy' }),
      choresCpuTimeOf: () => null,
      choresFactory: ({ config }) => makePipeChild(
        { beatMs: 60_000, routes: config.routes, home, maxConcurrent: 2, slowThresholdMs: 5_000 },
        clock,
        {
          betweenMs: 600_000,
          runPass: async (root, loop) => {
            activeLoops.set(root, loop);
            if (slowSet.has(root)) {
              await new Promise<void>((resolve) => {
                blockers.set(root, resolve);
                loop.signal.addEventListener('abort', () => resolve(), { once: true });
              });
              return;
            }
            if (root === hanger) {
              hangerEntered = true;
              // Real hang: never calls loop.beat(), never yields, waits until faulted/aborted.
              await loop.wait(600_000);
            }
          },
        },
        faultedRoots,
        startOrder,
      ),
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    closers.push(() => started.daemon.close());

    // Wave 1 completes at t=70s so the gate makes progress while hanger waits.
    await until(() => blockers.has(slow1) && blockers.has(slow2), 'wave 1 never started');
    for (let step = 1; step <= 7; step += 1) {
      clock.at += 10_000;
      activeLoops.get(slow1)?.beat?.();
      activeLoops.get(slow2)?.beat?.();
      await new Promise((r) => setTimeout(r, 30));
    }
    blockers.get(slow1)?.();
    blockers.get(slow2)?.();

    // Wave 2 runs 60s more (total 130s > 120s for hanger): hanger must NOT be faulted yet.
    await until(() => blockers.has(slow3) && blockers.has(slow4), 'wave 2 never started');
    for (let step = 1; step <= 6; step += 1) {
      clock.at += 10_000;
      activeLoops.get(slow3)?.beat?.();
      activeLoops.get(slow4)?.beat?.();
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(faultedRoots).toEqual([]);

    // Release slow3 so hanger acquires a slot and immediately hangs.
    blockers.get(slow3)?.();
    await until(() => hangerEntered, 'hanger never acquired a gate slot');

    // Wait 60s inside hanger's active pass: NOT faulted yet (full 120s budget from slot grant).
    for (let step = 1; step <= 6; step += 1) {
      clock.at += 10_000;
      activeLoops.get(slow4)?.beat?.();
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(faultedRoots.filter((entry) => entry.startsWith(`${hanger}:`))).toEqual([]);

    // Wait another 70s (total 130s hung in active pass, zero pulses): MUST now be faulted!
    for (let step = 1; step <= 7; step += 1) {
      clock.at += 10_000;
      activeLoops.get(slow4)?.beat?.();
      await new Promise((r) => setTimeout(r, 30));
    }
    await until(
      () => faultedRoots.some((entry) => entry.startsWith(`${hanger}:`) && entry.includes('still starting for')),
      'real hang after acquiring gate slot was never faulted',
    );
    blockers.get(slow4)?.();
  }, 25_000);

  test('a starting watch paused at yieldSlice reports waitingAtGate and preserves protocol validation', async () => {
    const clock = { at: Date.parse('2026-12-16T14:00:00.000Z') };
    const now = () => new Date(clock.at);
    const gate = createWatchPassGate({ maxConcurrent: 1, slowThresholdMs: 1_000, now });

    let releaseFast!: () => void;
    let triggerYield!: () => void;
    let slowPausedInYield = false;
    let slowResumed = false;

    const slowWatch = createHostedWatch({
      route: { root: '/r/slow', team: 'slow', session: 'slow', seats: ['s1'] },
      now,
      passGate: gate,
      run: async (loop) => {
        await new Promise<void>((resolve) => {
          triggerYield = resolve;
          loop.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        clock.at += 2_000; // Cross slowThresholdMs so yieldSlice yields to fast waiter
        slowPausedInYield = true;
        await loop.yieldSlice?.();
        slowResumed = true;
        loop.cycled(now());
        return 0;
      },
    });
    const fastWatch = createHostedWatch({
      route: { root: '/r/fast', team: 'fast', session: 'fast', seats: ['s1'] },
      now,
      passGate: gate,
      run: async (loop) => {
        await new Promise<void>((resolve) => {
          releaseFast = resolve;
          loop.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        loop.cycled(now());
        return 0;
      },
    });

    await until(() => typeof triggerYield === 'function' && gate.snapshot().queuedFast === 1, 'fast root did not queue behind slow root');
    triggerYield();
    await until(() => slowPausedInYield && typeof releaseFast === 'function', 'yieldSlice did not pause slow root for fast root');
    expect(slowWatch.state().waitingAtGate).toBe(true);
    expect(fastWatch.state().waitingAtGate).toBeUndefined();
    expect(readWatchState(slowWatch.state())?.waitingAtGate).toBe(true);

    clock.at += 50_000;
    expect(slowWatch.state().gateWaitMs).toBeGreaterThanOrEqual(50_000);
    expect(readWatchState(slowWatch.state())?.gateWaitMs).toBeGreaterThanOrEqual(50_000);
    expect(readWatchState({ ...slowWatch.state(), waitingAtGate: 'yes' as unknown as boolean })).toBeNull();
    expect(readWatchState({ ...slowWatch.state(), gateWaitMs: -5 })).toBeNull();

    releaseFast();
    await until(() => slowResumed, 'slowWatch did not resume after fastWatch finished');
    await Promise.all([slowWatch.stop('done'), fastWatch.stop('done')]);
  });

  test('a running watch waiting at a progressing gate past watchCycleLimitMs is not stalled, while a stalled gate or active hang IS caught', () => {
    const t0 = Date.parse('2026-12-16T14:00:00.000Z');
    const limit = watchCycleLimitMs({ intervalSeconds: 30, ordinaryIntervalSeconds: 30 });
    expect(limit).toBe(120_000);

    // Waiting at a progressing gate (last gate completion 20s ago): NOT stalled.
    const whileWaiting = {
      phase: 'running',
      lastCycleAt: new Date(t0).toISOString(),
      intervalSeconds: 30,
      ordinaryIntervalSeconds: 30,
      waitingAtGate: true,
      gateProgressAt: new Date(t0 + 160_000).toISOString(),
      gateWaitMs: 150_000,
    };
    expect(watchCycleStalled(whileWaiting, new Date(t0 + 180_000))).toBe(false);

    // Waiting at a STALLED gate (no gate completion for 130s >= 120s limit): STALLED!
    const whileStalledGate = {
      ...whileWaiting,
      gateProgressAt: new Date(t0 + 50_000).toISOString(),
    };
    expect(watchCycleStalled(whileStalledGate, new Date(t0 + 180_000))).toBe(true);

    // Immediately after acquiring the slot (waitingAtGate cleared, gateWaitMs = 150s, 31s non-gate time): NOT stalled.
    const justGranted = { ...whileWaiting, waitingAtGate: undefined, gateProgressAt: undefined };
    expect(watchCycleStalled(justGranted, new Date(t0 + 181_000))).toBe(false);

    // After hanging 90s MORE inside the active pass (non-gate time 121s >= 120s): STALLED!
    expect(watchCycleStalled(justGranted, new Date(t0 + 271_000))).toBe(true);

    const book = createStuckBook();
    expect(book.consider('/r/run', {
      nowMs: t0 + 180_000,
      watchPhase: 'running',
      watchProgressAtMs: null,
      watchLastCycleAtMs: t0,
      watchCycleLimitMs: limit,
      watchWaitingAtGate: true,
      watchGateProgressAtMs: t0 + 160_000,
      watchGateWaitMs: 150_000,
      cycles: 1,
      missed: 0,
      watchStartLimitMs: 120_000,
      childLateLimit: 30,
      child: 'watch',
    }).action).toBe('none');

    // Stalled gate on running watch -> MUST restart even with waitingAtGate: true.
    expect(book.consider('/r/run-stalled', {
      nowMs: t0 + 180_000,
      watchPhase: 'running',
      watchProgressAtMs: null,
      watchLastCycleAtMs: t0,
      watchCycleLimitMs: limit,
      watchWaitingAtGate: true,
      watchGateProgressAtMs: t0 + 50_000,
      watchGateWaitMs: 150_000,
      cycles: 1,
      missed: 0,
      watchStartLimitMs: 120_000,
      childLateLimit: 30,
      child: 'watch',
    }).action).toBe('restart');

    expect(book.consider('/r/run', {
      nowMs: t0 + 181_000,
      watchPhase: 'running',
      watchProgressAtMs: null,
      watchLastCycleAtMs: t0,
      watchCycleLimitMs: limit,
      watchWaitingAtGate: false,
      watchGateProgressAtMs: null,
      watchGateWaitMs: 150_000,
      cycles: 1,
      missed: 0,
      watchStartLimitMs: 120_000,
      childLateLimit: 30,
      child: 'watch',
    }).action).toBe('none');

    expect(book.consider('/r/run', {
      nowMs: t0 + 271_000,
      watchPhase: 'running',
      watchProgressAtMs: null,
      watchLastCycleAtMs: t0,
      watchCycleLimitMs: limit,
      watchWaitingAtGate: false,
      watchGateProgressAtMs: null,
      watchGateWaitMs: 150_000,
      cycles: 1,
      missed: 0,
      watchStartLimitMs: 120_000,
      childLateLimit: 30,
      child: 'watch',
    }).action).toBe('restart');
  });
});
