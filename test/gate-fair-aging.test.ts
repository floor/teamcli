// Covers WatchPassGate active-work classification (subtracting yieldSlice pause time)
// and interval-bounded aging so neither fast arrivals nor repeated nudged slow passes
// can starve a normal queued slow root.
import { describe, expect, test } from 'bun:test';
import { createHostedWatch, createWatchPassGate } from '../src/daemon/watch.ts';

describe('WatchPassGate pause-time subtraction for slow-root classification', () => {
  test('a root paused in yieldSlice past slowThresholdMs whose active work is below threshold stays fast', async () => {
    let clockMs = 1_000_000;
    const gate = createWatchPassGate({
      maxConcurrent: 2,
      slowThresholdMs: 5_000,
      now: () => new Date(clockMs),
    });

    // Two roots hold both slots; /r/moderate is unmeasured (starts fast) and /r/slow-anchor is slow.
    gate.request('/r/slow-anchor', 'normal', () => {});
    clockMs += 10_000;
    gate.release('/r/slow-anchor', 10_000);

    let anchorGranted = false;
    gate.request('/r/slow-anchor', 'normal', () => { anchorGranted = true; });
    expect(anchorGranted).toBe(true);

    let moderateGranted = false;
    gate.request('/r/moderate', 'normal', () => { moderateGranted = true; });
    expect(moderateGranted).toBe(true);

    // /r/moderate does 2 s of active work (< 5 s threshold), then a nudged fast root arrives
    // and /r/moderate yields at a slice boundary.
    clockMs += 2_000;
    let fastBorrowerGranted = false;
    gate.request('/r/fast-borrower', 'nudged', () => { fastBorrowerGranted = true; });
    expect(fastBorrowerGranted).toBe(false);

    const yieldPromise = gate.yieldSlice('/r/moderate');
    expect(gate.isPaused('/r/moderate')).toBe(true);
    expect(fastBorrowerGranted).toBe(true);

    // /r/moderate stays paused for 6 s (wall time now 8 s >= 5 s slowThresholdMs, but active work is still 2 s).
    clockMs += 6_000;
    gate.release('/r/fast-borrower', 6_000);
    await yieldPromise;
    expect(gate.isPaused('/r/moderate')).toBe(false);

    // /r/moderate finishes with 1 s more active work (total active = 3 s < 5 s; wall = 9 s >= 5 s).
    clockMs += 1_000;
    gate.release('/r/moderate', 9_000);

    // Now fill the second slot with another slow root and verify /r/moderate is STILL classified as fast
    // (enters fastQueue, NOT slowQueue).
    gate.request('/r/slow-other', 'normal', () => {});
    gate.release('/r/slow-other', 10_000);
    gate.request('/r/slow-other', 'normal', () => {});
    expect(gate.snapshot().active).toBe(2);

    let moderateNextGranted = false;
    const cancelModerate = gate.request('/r/moderate', 'normal', () => { moderateNextGranted = true; });
    expect(moderateNextGranted).toBe(false);
    expect(gate.snapshot().queuedFast).toBe(1);
    expect(gate.snapshot().queuedSlow).toBe(0);

    cancelModerate();
    gate.release('/r/slow-anchor', 10_000);
    gate.release('/r/slow-other', 10_000);
  });

  test('a root whose active work (excluding yieldSlice pause) reaches slowThresholdMs is still classified as slow', async () => {
    let clockMs = 2_000_000;
    const gate = createWatchPassGate({
      maxConcurrent: 2,
      slowThresholdMs: 5_000,
      now: () => new Date(clockMs),
    });

    gate.request('/r/heavy-1', 'normal', () => {});
    gate.request('/r/heavy-2', 'normal', () => {});

    // /r/heavy-1 does 3 s of active work, yields for 4 s, then does 3 s more active work (6 s active >= 5 s).
    clockMs += 3_000;
    gate.request('/r/fast-peer', 'nudged', () => {});
    const yieldPromise = gate.yieldSlice('/r/heavy-1');
    expect(gate.isPaused('/r/heavy-1')).toBe(true);
    clockMs += 4_000;
    gate.release('/r/fast-peer', 4_000);
    await yieldPromise;
    clockMs += 3_000;
    gate.release('/r/heavy-1', 10_000);

    // Fill the free slot so /r/heavy-1 queues on its next request: it MUST be in slowQueue.
    gate.request('/r/heavy-3', 'normal', () => {});
    const cancelHeavy1 = gate.request('/r/heavy-1', 'normal', () => {});
    expect(gate.snapshot().queuedSlow).toBe(1);
    expect(gate.snapshot().queuedFast).toBe(0);

    cancelHeavy1();
    gate.release('/r/heavy-2', 10_000);
    gate.release('/r/heavy-3', 10_000);
  });

  test('createHostedWatch does not misclassify a yielded pass whose active work is under slowThresholdMs', async () => {
    let clockMs = 3_000_000;
    const now = () => new Date(clockMs);
    const gate = createWatchPassGate({
      maxConcurrent: 2,
      slowThresholdMs: 5_000,
      now,
    });

    // Hold one slot with a slow anchor.
    gate.request('/r/anchor', 'normal', () => {});
    clockMs += 6_000;
    gate.release('/r/anchor', 6_000);
    gate.request('/r/anchor', 'normal', () => {});

    let releaseWork!: () => void;
    let reachedYield!: () => void;
    const atYield = new Promise<void>((r) => { reachedYield = r; });
    const watch = createHostedWatch({
      route: { root: '/r/yielded-fast', team: 'yielded-fast', session: 'yielded-fast', seats: ['worker-1'] },
      passGate: gate,
      now,
      run: async (loop) => {
        // 2 s active work before yield
        clockMs += 2_000;
        const fastCancel = gate.request('/r/urgent-fast', 'nudged', () => {});
        const y = loop.yieldSlice?.();
        reachedYield();
        await y;
        // 1 s active work after resume (3 s active total, 9 s wall)
        clockMs += 1_000;
        await new Promise<void>((r) => { releaseWork = r; });
        fastCancel();
        if (!loop.signal.aborted) {
          loop.cycled(now());
          await loop.wait(60_000, { between: true });
        }
        return 0;
      },
    });

    await atYield;
    expect(gate.isPaused('/r/yielded-fast')).toBe(true);
    clockMs += 6_000;
    gate.release('/r/urgent-fast', 1_000);
    await new Promise((r) => setTimeout(r, 10));
    releaseWork!();
    await new Promise((r) => setTimeout(r, 10));

    // Occupy the freed slot and queue /r/yielded-fast again: it must stay in fastQueue.
    gate.request('/r/filler', 'normal', () => {});
    const cancelCheck = gate.request('/r/yielded-fast', 'normal', () => {});
    expect(gate.snapshot().queuedFast).toBe(1);
    expect(gate.snapshot().queuedSlow).toBe(0);

    cancelCheck();
    gate.release('/r/anchor', 10_000);
    gate.release('/r/filler', 10_000);
    await watch.stop('done');
  });
});
