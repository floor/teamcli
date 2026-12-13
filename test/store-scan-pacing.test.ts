import { expect, test } from 'bun:test';
import { createScanPacer, STORE_SCAN_TURN_MS } from '../src/file/scan-pacing.ts';
import { sliceReadSteps } from '../src/file/read-steps.ts';

test('scan pacing charges CPU once across roots, spends nothing on IO waits and caps each pause', async () => {
  let usedCpu = 100;
  const waits: number[] = [];
  const pause = createScanPacer(() => usedCpu, async (ms) => { waits.push(ms); });
  usedCpu += 4;
  await pause();
  // Another root at the same seam has no new CPU to pay for.
  await pause();
  // A wall-clock IO wait without CPU use must not slow the next pass.
  await pause();
  usedCpu += 1_000;
  await pause();
  usedCpu += 9;
  await pause(3);
  expect(waits).toEqual([4, 0, 0, STORE_SCAN_TURN_MS, 3]);
});

test('several pending scan seams keep separate promises and all settle', async () => {
  let cpu = 0;
  const releases: Array<() => void> = [];
  const pause = createScanPacer(() => cpu++, () => new Promise((resolve) => releases.push(resolve)));
  const first = pause();
  const second = pause();
  expect(releases).toHaveLength(2);
  for (const release of releases) release();
  await Promise.all([first, second]);
});

test('aborting or rejecting a sliced scan closes its open iterator', async () => {
  for (const rejection of [false, true]) {
    let closed = false;
    let stopped = false;
    const scan = function* () {
      try { for (;;) yield; }
      finally { closed = true; }
    };
    const run = sliceReadSteps(scan(), async () => {
      stopped = true;
      if (rejection) throw new Error('host gone');
    }, () => stopped);
    if (rejection) await expect(run).rejects.toThrow('host gone');
    else expect(await run).toBeNull();
    expect(closed).toBe(true);
  }
});
