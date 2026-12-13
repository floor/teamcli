import { paceStoreScan, STORE_SCAN_TURN_MS } from './scan-pacing.ts';

/** Drain a file scan for callers that need a synchronous result. */
export function finishReadSteps<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

/** Yield between file reads. An aborted scan never returns a partial result. */
export async function sliceReadSteps<T>(
  steps: Generator<void, T, void>,
  yieldTurn: () => Promise<void>,
  stopped: () => boolean,
): Promise<T | null> {
  try {
    while (!stopped()) {
      const until = performance.now() + STORE_SCAN_TURN_MS;
      for (let count = 0; count < 32; count++) {
        const next = steps.next();
        if (next.done) return next.value;
        if (performance.now() >= until) break;
      }
      await yieldTurn();
      if (!stopped()) await paceStoreScan();
    }
    return null;
  } finally {
    // A cold directory snapshot owns an open directory between yields. Aborting a scan or
    // rejecting its host yield must close that reader, rather than waiting for collection.
    steps.return(undefined as never);
  }
}
