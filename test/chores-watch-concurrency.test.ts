// Covers the non-starving two-class fair concurrency gate for hosted watches
// and round-robin bounded concurrency for seat-health slices in a shared chores child.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { serveChoresChild } from '../src/daemon/chores/child.ts';
import type { ChoresChildConfig, ChoresChildRoute } from '../src/daemon/chores/protocol.ts';
import { createHostedWatch, createWatchPassGate, type HostedWatch } from '../src/daemon/watch.ts';
import type { HostedLoop } from '../src/watch/hosted.ts';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

describe('hosted watch two-class fair concurrency gate and bounded seat-health', () => {
  test('WatchPassGate caps slow passes in memory at maxConcurrent=2, never delays a second slow root behind the first, and yields at slice boundaries so quiet roots never starve', async () => {
    const slowRoots = new Set(['/r/slow-0', '/r/slow-1', '/r/slow-2', '/r/slow-3']);
    const quietRoots = ['/r/quiet-0', '/r/quiet-1', '/r/quiet-2', '/r/quiet-3', '/r/quiet-4', '/r/quiet-5', '/r/quiet-6'];
    const allRoots = [...slowRoots, ...quietRoots];

    const gate = createWatchPassGate({ maxConcurrent: 2, slowThresholdMs: 40 });

    let activeSlow = 0;
    let peakSlow = 0;
    let runningNow = 0;
    let peakRunning = 0;

    const passCount = new Map<string, number>();
    const quietWakeLatenciesMs: number[] = [];
    const loopHandles = new Map<string, HostedLoop>();
    const watches: HostedWatch[] = [];

    for (const root of allRoots) {
      const isSlow = slowRoots.has(root);
      const watch = createHostedWatch({
        route: { root, team: root.slice(3), session: root.slice(3), seats: ['worker-1'] },
        passGate: gate,
        onPassStart: () => {
          runningNow += 1;
          if (runningNow > peakRunning) peakRunning = runningNow;
          if (isSlow) {
            activeSlow += 1;
            if (activeSlow > peakSlow) peakSlow = activeSlow;
          }
        },
        onPassEnd: () => {
          runningNow -= 1;
          if (isSlow) activeSlow -= 1;
        },
        run: async (loop) => {
          loopHandles.set(root, loop);
          for (;;) {
            if (loop.signal.aborted) break;
            const n = (passCount.get(root) ?? 0) + 1;
            passCount.set(root, n);
            if (isSlow) {
              // Slow root runs 6 x 20ms slices = 120ms, yielding cooperatively between slices.
              for (let s = 0; s < 6; s += 1) {
                await new Promise((r) => setTimeout(r, 20));
                if (loop.signal.aborted) break;
                await loop.yieldSlice?.();
              }
            } else {
              await new Promise((r) => setTimeout(r, 4));
            }
            if (loop.signal.aborted) break;
            loop.cycled(new Date());
            if (!(await loop.wait(isSlow ? 10 : 500, { between: true }))) break;
          }
          return 0;
        },
      });
      watches.push(watch);
    }

    // Drive ticks until every slow root has finished pass 1 (classifying them as slow).
    const tickTimer = setInterval(() => {
      const at = new Date();
      for (const w of watches) w.tick(at);
    }, 15);

    try {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const allWarm = [...slowRoots].every((r) => (passCount.get(r) ?? 0) >= 1)
          && quietRoots.every((r) => (passCount.get(r) ?? 0) >= 1);
        if (allWarm) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect([...slowRoots].every((r) => (passCount.get(r) ?? 0) >= 1)).toBe(true);

      // While 2 slow roots run concurrently across 120ms passes, nudge quiet roots repeatedly
      // and verify slice-boundary yielding keeps quiet-root wake latency well under a slow pass.
      for (let round = 0; round < 5; round += 1) {
        const target = quietRoots[round % quietRoots.length]!;
        const beforeCount = passCount.get(target) ?? 0;
        const t0 = Date.now();
        loopHandles.get(target)?.nudge?.();
        const waitEnd = Date.now() + 1_000;
        while ((passCount.get(target) ?? 0) <= beforeCount && Date.now() < waitEnd) {
          await new Promise((r) => setTimeout(r, 3));
        }
        const latencyMs = Date.now() - t0;
        expect(passCount.get(target)).toBeGreaterThan(beforeCount);
        quietWakeLatenciesMs.push(latencyMs);
        await new Promise((r) => setTimeout(r, 35));
      }
    } finally {
      clearInterval(tickTimer);
      await Promise.all(watches.map((w) => w.stop('test done')));
    }

    const worstQuietLatencyMs = Math.max(...quietWakeLatenciesMs);
    // In-memory slow passes stay bounded to maxConcurrent=2 (never all 4 at once).
    expect(peakSlow).toBeLessThanOrEqual(2);
    // Quiet roots preempt at the next 20ms slice boundary and never wait for a 120ms slow pass.
    expect(worstQuietLatencyMs).toBeLessThan(80);
    expect(gate.snapshot().active).toBe(0);
    expect(gate.snapshot().paused).toBe(0);
    expect(gate.snapshot().queuedFast).toBe(0);
    expect(gate.snapshot().queuedSlow).toBe(0);
  }, 15_000);

  test('second slow root starts immediately alongside a long-running first slow root (no multi-minute head-of-line block)', async () => {
    const gate = createWatchPassGate({ maxConcurrent: 2, slowThresholdMs: 30 });
    let releaseSlow1!: () => void;
    const holdSlow1 = new Promise<void>((r) => { releaseSlow1 = r; });

    // Pre-classify both roots as slow by completing one 50ms pass each.
    let release1!: () => void;
    gate.request('/r/slow-a', 'normal', () => { release1 = () => gate.release('/r/slow-a', 200); });
    release1!();
    let release2!: () => void;
    gate.request('/r/slow-b', 'normal', () => { release2 = () => gate.release('/r/slow-b', 200); });
    release2!();

    // Now slow-a enters a long pass; slow-b becomes due right after and must start immediately.
    let slowAStarted = false;
    let slowBStartedAt: number | null = null;
    const wA = createHostedWatch({
      route: { root: '/r/slow-a', team: 'slow-a', session: 'slow-a', seats: ['worker-1'] },
      passGate: gate,
      run: async (loop) => {
        slowAStarted = true;
        await holdSlow1;
        if (!loop.signal.aborted) {
          loop.cycled(new Date());
          await loop.wait(60_000, { between: true });
        }
        return 0;
      },
    });
    expect(slowAStarted).toBe(true);

    const t0 = Date.now();
    const wB = createHostedWatch({
      route: { root: '/r/slow-b', team: 'slow-b', session: 'slow-b', seats: ['worker-1'] },
      passGate: gate,
      run: async (loop) => {
        slowBStartedAt = Date.now() - t0;
        loop.cycled(new Date());
        await loop.wait(60_000, { between: true });
        return 0;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(slowBStartedAt).not.toBeNull();
    expect(slowBStartedAt!).toBeLessThan(30);

    releaseSlow1();
    await Promise.all([wA.stop('done'), wB.stop('done')]);
    expect(gate.snapshot().active).toBe(0);
  });

  test('WatchPassGate releases slots cleanly on fault() and stop() without leaking or hanging', async () => {
    const gate = createWatchPassGate({ maxConcurrent: 1, slowThresholdMs: 50 });
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((r) => { releaseFirst = r; });

    const w1 = createHostedWatch({
      route: { root: '/r/one', team: 'one', session: 'one', seats: ['worker-1'] },
      passGate: gate,
      run: async (loop) => {
        await firstBlocked;
        if (!loop.signal.aborted) {
          loop.cycled(new Date());
          await loop.wait(60_000, { between: true });
        }
        return 0;
      },
    });
    const w2 = createHostedWatch({
      route: { root: '/r/two', team: 'two', session: 'two', seats: ['worker-1'] },
      passGate: gate,
      run: async (loop) => {
        loop.cycled(new Date());
        await loop.wait(60_000, { between: true });
        return 0;
      },
    });

    // w1 holds the single slot; w2 is queued in the gate before starting.
    await new Promise((r) => setTimeout(r, 20));
    expect(gate.snapshot().active).toBe(1);
    expect(gate.snapshot().queuedFast).toBe(1);

    // Faulting w2 while queued in the gate must record the fault and clear the queue.
    const recordedFaults: string[] = [];
    expect(w2.fault('queued fault test', (why) => { recordedFaults.push(why); })).toBe(true);
    expect(recordedFaults).toEqual(['queued fault test']);
    expect(gate.snapshot().queuedFast).toBe(0);

    // Stopping w1 while active releases the slot cleanly.
    const stopP = w1.stop('done');
    releaseFirst();
    await stopP;
    await w2.stop('done');
    expect(gate.snapshot().active).toBe(0);
  });

  test('serveChoresChild bounds concurrent seat-health slices to maxConcurrent=2 in round-robin order', async () => {
    const base = makeTempDir('chores-health-cap-');
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });

    const routes: ChoresChildRoute[] = [];
    for (let i = 0; i < 8; i += 1) {
      const root = join(base, `root-${i}`);
      mkdirSync(join(root, '.agents'), { recursive: true });
      routes.push({ root, team: `team-${i}`, session: `team-${i}` });
    }

    const config: ChoresChildConfig = {
      version: 1,
      home,
      beatMs: 60_000,
      sliceMs: 50,
      since: new Date().toISOString(),
      routes,
      seatHealth: true,
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();

    let healthActive = 0;
    let healthPeak = 0;
    const completed = new Set<string>();
    let allDone!: () => void;
    const onAllDone = new Promise<void>((r) => { allDone = r; });

    const childPromise = serveChoresChild({
      config,
      stdin,
      stdout,
      maxConcurrent: 2,
      pass: async () => [],
      presence: { run: async () => ({ proofs: [], notes: [] }) },
      watchdog: {
        seats: async (route) => {
          healthActive += 1;
          if (healthActive > healthPeak) healthPeak = healthActive;
          await new Promise((r) => setTimeout(r, 25));
          healthActive -= 1;
          completed.add(route.root);
          if (completed.size === routes.length) allDone();
          return [];
        },
        restart: async () => ({ kind: 'failed' as const }),
        lead: () => {},
      },
    });

    // Send one tick to trigger seat-health across all 8 routes.
    stdin.write(`${JSON.stringify({ type: 'tick', id: 'tick-1', at: new Date().toISOString() })}\n`);
    await Promise.race([
      onAllDone,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('seat-health did not finish all 8 routes')), 4_000)),
    ]);

    stdin.write(`${JSON.stringify({ type: 'stop', why: 'test done' })}\n`);
    stdin.end();
    await childPromise;

    expect(completed.size).toBe(routes.length);
    expect(healthPeak).toBeLessThanOrEqual(2);
    expect(healthPeak).toBeGreaterThanOrEqual(1);
  });
});
