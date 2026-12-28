// Injectable clock and single-timer keyed deadline queue for the TeamCLI daemon.
// Arms at most one underlying timer for the earliest due deadline and holds zero timers when idle.

/** Maximum safe 32-bit signed timeout delay (~24.85 days) to avoid Node/Bun setTimeout overflow. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export type TimerHandle = unknown;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Entry {
  at: number;
  task: (now: number) => void;
}

export class DeadlineQueue {
  readonly #clock: Clock;
  readonly #onError: (error: unknown, key: string) => void;
  readonly #entries = new Map<string, Entry>();
  #timer: TimerHandle | null = null;
  #armedAt: number | null = null;
  #draining = false;
  #closed = false;

  constructor(clock: Clock = systemClock, onError: (error: unknown, key: string) => void = (error) => console.error(error)) {
    this.#clock = clock;
    this.#onError = onError;
  }

  /** Number of pending keyed deadlines. Zero when completely idle. */
  get size(): number {
    return this.#entries.size;
  }

  /** Number of underlying OS/clock timers currently armed (0 or 1). */
  get timerCount(): number {
    return this.#timer === null ? 0 : 1;
  }

  /** Timestamp of the earliest pending deadline, or null when empty. */
  get nextAt(): number | null {
    let earliest: number | null = null;
    for (const entry of this.#entries.values()) {
      if (earliest === null || entry.at < earliest) earliest = entry.at;
    }
    return earliest;
  }

  /** Sorted keys of currently armed deadlines (for inspection and tests). */
  keys(): string[] {
    return [...this.#entries.keys()].sort();
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  at(key: string): number | null {
    return this.#entries.get(key)?.at ?? null;
  }

  /** Schedules or replaces a keyed deadline at `at` (epoch ms). */
  set(key: string, at: number, task: (now: number) => void): void {
    if (this.#closed) return;
    if (!Number.isFinite(at)) {
      this.cancel(key);
      return;
    }
    this.#entries.set(key, { at, task });
    if (!this.#draining) this.#arm();
  }

  /** Cancels a keyed deadline if present. */
  cancel(key: string): boolean {
    const removed = this.#entries.delete(key);
    if (removed && !this.#draining) this.#arm();
    return removed;
  }

  /** Cancels every deadline whose key begins with `prefix`. */
  cancelPrefix(prefix: string): number {
    let removed = 0;
    for (const key of [...this.#entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.#entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0 && !this.#draining) this.#arm();
    return removed;
  }

  /** Cancels all pending deadlines without permanently closing the queue. */
  clear(): void {
    this.#entries.clear();
    this.#disarm();
  }

  /** Permanently stops the queue and releases its timer. */
  close(): void {
    this.#closed = true;
    this.#entries.clear();
    this.#disarm();
  }

  #disarm(): void {
    if (this.#timer !== null) {
      this.#clock.clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#armedAt = null;
  }

  #arm(): void {
    if (this.#closed) return;
    const earliest = this.nextAt;
    if (earliest === null) {
      this.#disarm();
      return;
    }
    const now = this.#clock.now();
    const rawDelay = Math.max(0, earliest - now);
    const delay = Math.min(rawDelay, MAX_TIMEOUT_MS);
    const targetAt = now + delay;
    if (this.#timer !== null && this.#armedAt === targetAt) return;
    this.#disarm();
    this.#armedAt = targetAt;
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null;
      this.#armedAt = null;
      this.#drain();
    }, delay);
  }

  #drain(): void {
    if (this.#closed) return;
    this.#draining = true;
    try {
      while (!this.#closed) {
        const now = this.#clock.now();
        let dueKey: string | null = null;
        let dueEntry: Entry | null = null;
        for (const [key, entry] of this.#entries) {
          if (entry.at <= now && (dueEntry === null || entry.at < dueEntry.at)) {
            dueKey = key;
            dueEntry = entry;
          }
        }
        if (dueKey === null || dueEntry === null) break;
        this.#entries.delete(dueKey);
        try {
          dueEntry.task(now);
        } catch (error) {
          this.#onError(error, dueKey);
        }
      }
    } finally {
      this.#draining = false;
      this.#arm();
    }
  }
}
