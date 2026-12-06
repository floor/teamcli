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
  while (!stopped()) {
    const until = performance.now() + 20;
    for (let count = 0; count < 32; count++) {
      const next = steps.next();
      if (next.done) return next.value;
      if (performance.now() >= until) break;
    }
    await yieldTurn();
  }
  return null;
}
