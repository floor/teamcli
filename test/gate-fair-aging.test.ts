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

describe('WatchPassGate interval-bounded aging prevents starvation', () => {
  test('a normal slow root waiting one full default interval (120 s) cannot be bypassed again by nudged slow roots', () => {
    let clockMs = 10_000_000;
    const gate = createWatchPassGate({
      maxConcurrent: 2,
      slowThresholdMs: 5_000,
      now: () => new Date(clockMs),
    });

    // Classify all 5 roots as slow.
    for (const root of ['/r/slow-a', '/r/slow-b', '/r/slow-c', '/r/slow-d', '/r/slow-target']) {
      gate.request(root, 'normal', () => {});
      clockMs += 10_000;
      gate.release(root, 10_000);
    }

    // Hold both slots with slow-a and slow-b.
    gate.request('/r/slow-a', 'normal', () => {});
    gate.request('/r/slow-b', 'normal', () => {});

    // At t0, slow-target queues as 'normal' (default aging bound = defaultWatch().interval = 120 s).
    let targetGranted = false;
    gate.request('/r/slow-target', 'normal', () => { targetGranted = true; });
    expect(targetGranted).toBe(false);

    // Before 120 s, nudged slow roots may jump ahead of normal slow-target.
    clockMs += 30_000;
    let slowCGranted = false;
    gate.request('/r/slow-c', 'nudged', () => { slowCGranted = true; });
    gate.release('/r/slow-a', 30_000);
    expect(slowCGranted).toBe(true);
    expect(targetGranted).toBe(false);

    clockMs += 30_000;
    let slowDGranted = false;
    gate.request('/r/slow-d', 'nudged', () => { slowDGranted = true; });
    gate.release('/r/slow-b', 60_000);
    expect(slowDGranted).toBe(true);
    expect(targetGranted).toBe(false);

    clockMs += 30_000;
    let slowAGrantedAgain = false;
    gate.request('/r/slow-a', 'nudged', () => { slowAGrantedAgain = true; });
    gate.release('/r/slow-c', 60_000);
    expect(slowAGrantedAgain).toBe(true);
    expect(targetGranted).toBe(false);

    // At +120 s (one full default interval waited), slow-target is now aged:
    // even with a fresh nudged slow root waiting, slow-target MUST take the next slot.
    clockMs += 30_000;
    let slowBGrantedAgain = false;
    const cancelSlowB = gate.request('/r/slow-b', 'nudged', () => { slowBGrantedAgain = true; });
    gate.release('/r/slow-d', 60_000);
    expect(targetGranted).toBe(true);
    expect(slowBGrantedAgain).toBe(false);

    cancelSlowB();
    gate.release('/r/slow-a', 30_000);
    gate.release('/r/slow-target', 10_000);
  });

  test('an aged slow root takes a freed slot ahead of waiting fast arrivals without exceeding maxConcurrent, and resumes paused slow passes instead of letting fast borrowers loop forever', async () => {
    let clockMs = 20_000_000;
    const gate = createWatchPassGate({
      maxConcurrent: 2,
      slowThresholdMs: 5_000,
      now: () => new Date(clockMs),
    });

    for (const root of ['/r/slow-1', '/r/slow-2', '/r/slow-starved']) {
      gate.request(root, 'normal', () => {});
      clockMs += 10_000;
      gate.release(root, 10_000);
    }

    gate.request('/r/slow-1', 'normal', () => {});
    gate.request('/r/slow-2', 'normal', () => {});

    let starvedGranted = false;
    gate.request('/r/slow-starved', 'normal', () => { starvedGranted = true; });
    expect(starvedGranted).toBe(false);

    // Pause slow-1 via yieldSlice for a fast borrower, then advance past one full 120 s interval.
    let fastBorrow1Granted = false;
    gate.request('/r/fast-borrow-1', 'nudged', () => { fastBorrow1Granted = true; });
    const pauseSlow1 = gate.yieldSlice('/r/slow-1');
    expect(fastBorrow1Granted).toBe(true);
    expect(gate.isPaused('/r/slow-1')).toBe(true);

    clockMs += 120_000;

    // Queue another fast root before fast-borrow-1 finishes: slow-1 MUST resume (not let fast-next
    // borrow the 3rd slot indefinitely while an aged slow root is waiting for a slot to free).
    let fastNextGranted = false;
    const cancelFastNext = gate.request('/r/fast-next', 'normal', () => { fastNextGranted = true; });
    gate.release('/r/fast-borrow-1', 1_000);
    expect(gate.isPaused('/r/slow-1')).toBe(false);
    expect(fastNextGranted).toBe(false);
    await pauseSlow1;

    // Also queue a nudged fast root; when slow-1 finishes and drops active from 2 -> 1,
    // aged slow-starved MUST take the freed slot ahead of both fast-next and fast-urgent,
    // keeping activeSlow <= maxConcurrent (2).
    let fastUrgentGranted = false;
    const cancelFastUrgent = gate.request('/r/fast-urgent', 'nudged', () => { fastUrgentGranted = true; });
    gate.release('/r/slow-1', 10_000);

    expect(starvedGranted).toBe(true);
    expect(fastNextGranted).toBe(false);
    expect(fastUrgentGranted).toBe(false);
    expect(gate.snapshot().active).toBeLessThanOrEqual(2);
    expect(gate.snapshot().activeSlow).toBeLessThanOrEqual(2);

    cancelFastNext();
    cancelFastUrgent();
    gate.release('/r/slow-2', 10_000);
    gate.release('/r/slow-starved', 10_000);
  });

  test('createHostedWatch bounds gate aging by each watch ordinaryIntervalSeconds (30 s beats 120 s default)', async () => {
    let clockMs = 30_000_000;
    const now = () => new Date(clockMs);
    const gate = createWatchPassGate({
      maxConcurrent: 2,
      slowThresholdMs: 5_000,
      now,
    });

    // Pre-classify two anchor roots as slow.
    for (const root of ['/r/anchor-1', '/r/anchor-2', '/r/nudged-slow']) {
      gate.request(root, 'normal', () => {});
      clockMs += 10_000;
      gate.release(root, 10_000);
    }

    let passCount = 0;
    let pass2Started = false;
    let releasePass2!: () => void;
    const holdPass2 = new Promise<void>((r) => { releasePass2 = r; });
    const watch = createHostedWatch({
      route: { root: '/r/watch-30s', team: 'watch-30s', session: 'watch-30s', seats: ['worker-1'] },
      passGate: gate,
      now,
      run: async (loop) => {
        for (;;) {
          if (loop.signal.aborted) break;
          passCount += 1;
          if (passCount === 2) {
            pass2Started = true;
            await holdPass2;
          }
          loop.paced?.(30, 30);
          // Pass 1 takes 10 s active work so /r/watch-30s is classified as slow.
          clockMs += 10_000;
          loop.cycled(now());
          if (!(await loop.wait(30_000, { between: true }))) break;
        }
        return 0;
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(passCount).toBe(1);

    // Fill both gate slots with slow anchors before /r/watch-30s becomes due for pass 2.
    gate.request('/r/anchor-1', 'normal', () => {});
    gate.request('/r/anchor-2', 'normal', () => {});

    // Advance 30 s so between-pass wait expires and /r/watch-30s enters slowQueue.
    clockMs += 30_000;
    watch.tick(now());
    expect(watch.state().waitingAtGate).toBe(true);
    expect(pass2Started).toBe(false);

    // Wait 30 s in the gate (one full ordinaryIntervalSeconds = 30 s, well under 120 s default).
    clockMs += 30_000;
    let nudgedSlowGranted = false;
    const cancelNudged = gate.request('/r/nudged-slow', 'nudged', () => { nudgedSlowGranted = true; });
    let fastWaiterGranted = false;
    const cancelFast = gate.request('/r/fast-waiter', 'normal', () => { fastWaiterGranted = true; });

    gate.release('/r/anchor-1', 30_000);
    await new Promise((r) => setTimeout(r, 10));

    expect(pass2Started).toBe(true);
    expect(nudgedSlowGranted).toBe(false);
    expect(fastWaiterGranted).toBe(false);

    cancelNudged();
    cancelFast();
    releasePass2();
    gate.release('/r/anchor-2', 30_000);
    await watch.stop('done');
  });
});
