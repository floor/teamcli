type Report = { key: string; text: string; to: string };

/** A watch's delivery work runs after the cycle. One job can be active, and later cycles
 *  merge their reports into the next job while retaining the latest observations. */
export function hostedNoticeWork(onError: (error: unknown) => void) {
  type Deliver = (reports: readonly Report[], active: () => boolean) => Promise<void>;
  const reports = new Map<string, Report>();
  let next: Deliver | null = null;
  let scheduled = false;
  let stopped = false;
  const settledWaiters: (() => void)[] = [];

  function schedule(): void {
    if (scheduled || stopped || next === null) return;
    scheduled = true;
    setImmediate(() => void drain());
  }

  /** Resolves every `settled` caller once nothing is queued or running, or the work stopped. */
  function settle(): void {
    if (!stopped && (scheduled || next !== null)) return;
    for (const resolve of settledWaiters.splice(0)) resolve();
  }

  async function drain(): Promise<void> {
    const deliver = next;
    next = null;
    const batch = [...reports.values()];
    reports.clear();
    try {
      if (!stopped && deliver !== null) await deliver(batch, () => !stopped);
    } catch (error) {
      if (!stopped) onError(error);
    } finally {
      scheduled = false;
      schedule();
      settle();
    }
  }

  return {
    enqueue(rows: readonly Report[], deliver: Deliver): void {
      if (stopped) return;
      for (const report of rows) reports.set(`${report.key}\0${report.to}`, report);
      next = deliver;
      schedule();
    },
    /** Resolves when the queued and running jobs are done, or at once after a stop. A loop that
     *  ends without a stop awaits this, so its last cycle's notices are not dropped with it. */
    settled(): Promise<void> {
      if (stopped || (!scheduled && next === null)) return Promise.resolve();
      return new Promise<void>((resolve) => settledWaiters.push(resolve));
    },
    stop(): void {
      stopped = true;
      reports.clear();
      next = null;
      settle();
    },
  };
}
