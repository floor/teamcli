// Source: the hosted mailbox scanner's existing sliceReadSteps turn budget is 20 ms.
export const STORE_SCAN_TURN_MS = 20;

/** Decision: return one millisecond of idle time for each millisecond of process CPU spent
 * since the previous scan seam, capped by the existing turn budget. This is shared by the
 * child's roots, so concurrent scans do not each charge the same CPU. Waiting on the terminal
 * host spends no process CPU and earns no extra delay. Cadences and due instants do not change.
 * This is cooperative pacing, not a hard CPU quota: other child jobs can run during the pause. */
export function createScanPacer(
  cpu: () => number = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; },
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => {
    if (ms > 0) setTimeout(resolve, ms);
    else setImmediate(resolve);
  }),
): (budgetMs?: number) => Promise<void> {
  let previous = cpu();
  return (budgetMs = STORE_SCAN_TURN_MS) => {
    const current = cpu();
    const spent = Math.max(0, current - previous);
    previous = current;
    return wait(Math.min(spent, budgetMs, STORE_SCAN_TURN_MS));
  };
}

export const paceStoreScan = createScanPacer();
