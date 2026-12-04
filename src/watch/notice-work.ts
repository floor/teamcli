type Report = { key: string; text: string; to: string };

/** A watch's delivery work runs after the cycle. One job can be active, and later cycles
 *  merge their reports into the next job while retaining the latest observations. */
export function hostedNoticeWork(onError: (error: unknown) => void) {
  type Deliver = (reports: readonly Report[], active: () => boolean) => Promise<void>;
  const reports = new Map<string, Report>();
  let next: Deliver | null = null;
  let scheduled = false;
  let stopped = false;

  function schedule(): void {
    if (scheduled || stopped || next === null) return;
    scheduled = true;
    setImmediate(() => void drain());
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
    }
  }

  return {
    enqueue(rows: readonly Report[], deliver: Deliver): void {
      if (stopped) return;
      for (const report of rows) reports.set(`${report.key}\0${report.to}`, report);
      next = deliver;
      schedule();
    },
    stop(): void {
      stopped = true;
      reports.clear();
      next = null;
    },
  };
}
