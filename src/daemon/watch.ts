// The watch host: one per hosted route, driven by the machine daemon's existing heartbeat.
//
// The host adds no loop and no timer. It runs one serial pass of the shared watch loop at a
// time, releases that pass's wait exactly when the wait's own due instant has passed, and
// records what it saw so a reader can tell a watch that is cycling from one that is standing
// down or has failed. Nothing here types into a pane, writes a bus event or places an owner:
// the hosted source set closes every mutating source. Outbound effects are recorded as
// `blocked` until a verified admitted sender is injected, and the record says so.
//
// A run that leaves without the host asking is a fault, not an intention. The host counts it,
// says why in the record, and starts a fresh run on its next heartbeat tick. That beat is five
// seconds, half the ten-second sweep floor, so the next pass is always due within one in-force
// watch interval. A deliberate stop, a loop that stood down to a live pane watch, and a run a
// pulse closed are the host's own decisions: they are never counted and never restarted.
//
// `fault(why)` is the one diagnostic entry into that recovery path, and it is deliberately not a
// second recovery implementation: it ends the run currently in flight at the run's own seam, and
// the exit then takes the ordinary unexpected-exit path (counted once, restarted on the next
// beat). It never signals a process, never touches another route and never starts a run.

import { routeId, type HostedRoute } from './routes.ts';
import type { WatchSubstep } from './heap-census.ts';
import type { HostedLoop, HostedWatchHandle, HostedWatchState, WatchWaitReason } from '../watch/hosted.ts';
import { defaultWatch } from '../file/sections/watch.ts';

export type WatchPassGateOptions = {
  /** Maximum hosted watch passes running concurrently across routes (mirrors `maxConcurrent = 2`
   *  in `src/daemon/chores/child.ts`). */
  maxConcurrent?: number;
  /** Pass duration threshold above which a root is classified as slow (mirrors `beatMs = 5_000`
   *  in `src/daemon/chores/child.ts`). */
  slowThresholdMs?: number;
  /** Default starvation-aging bound when a request omits `maxWaitMs`. Defaults to one watch
   *  interval (`defaultWatch().interval * 1_000` = 120 s in `src/file/sections/watch.ts:97-99`),
   *  so no queued root is bypassed past one full ordinary watch interval. */
  defaultMaxWaitMs?: number;
  now?: () => Date;
};

export type WatchPassGate = {
  /** Requests one active-pass slot for `root`. Invokes `grant()` once a slot is held (possibly
   *  synchronously). Returns a cancel function that removes a still-queued request without firing `grant()`.
   *  `options.maxWaitMs` bounds how long this waiter may be passed over by fast or nudged arrivals
   *  before becoming starvation-protected (one ordinary watch interval by default). */
  request(
    root: string,
    priority: 'nudged' | 'normal',
    grant: () => void,
    options?: { maxWaitMs?: number },
  ): () => void;
  /** Promotes a still-queued normal request for `root` ahead of non-nudged peers in its class. */
  promote(root: string): void;
  /** Yields execution at a cooperative slice boundary when a fast/quiet root is waiting, loaning
   *  the execution turn only to `fastQueue` while keeping `slowQueue` bounded to `maxConcurrent`. */
  yieldSlice(root: string, signal?: AbortSignal): Promise<void>;
  /** Whether `root` holds a slot that is currently paused inside `yieldSlice`. */
  isPaused(root: string): boolean;
  /** Records a genuine completed pass on this gate so waiting roots prove gate progress. */
  noteCompletion(at?: Date): void;
  /** Epoch milliseconds of the gate's last completed pass (or gate creation before the first). */
  lastProgressAtMs(): number;
  /** Releases `root`'s active-pass slot (idempotent) and records the finished pass duration for slow classification. */
  release(root: string, durationMs?: number): void;
  /** Live counts for diagnostics and tests. */
  snapshot(): { active: number; activeSlow: number; paused: number; queuedFast: number; queuedSlow: number };
};

/**
 * Two-class non-starving fair FIFO concurrency gate for hosted watch passes in a shared chores child.
 *
 * - Caps concurrent in-memory passes from `slowQueue` + `fastQueue` to `maxConcurrent` (default 2,
 *   mirroring `src/daemon/chores/child.ts:490`) so 5-11 roots never pile up in memory together.
 * - Allows up to `maxConcurrent` (2) slow roots concurrently so a second slow root never waits
 *   behind a single multi-minute heavy pass.
 * - When all `maxConcurrent` slots are occupied by slow passes and a fast/quiet root arrives, the
 *   running slow passes yield at cooperative slice boundaries (`yieldSlice`), loaning one execution
 *   turn exclusively to `fastQueue` (never admitting a third slow root into memory) and resuming as
 *   soon as the fast pass finishes.
 */
export function createWatchPassGate(options: WatchPassGateOptions = {}): WatchPassGate {
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 2));
  const slowThresholdMs = Math.max(1, Math.floor(options.slowThresholdMs ?? 5_000));
  const defaultMaxWaitMs = Math.max(1, Math.floor(options.defaultMaxWaitMs ?? defaultWatch().interval * 1_000));
  const now = options.now ?? (() => new Date());

  type ActiveSlot = { startedAtMs: number; slow: boolean; paused: boolean; pausedAtMs: number | null; pausedTotalMs: number };
  type QueuedRequest = {
    root: string;
    priority: 'nudged' | 'normal';
    grant: () => void;
    cancelled: boolean;
    enqueuedAtMs: number;
    maxWaitMs: number;
  };
  type PausedWaiter = { root: string; resume: () => void; done: boolean };

  const isAged = (entry: QueuedRequest, nowMs: number): boolean =>
    !entry.cancelled && nowMs - entry.enqueuedAtMs >= entry.maxWaitMs;

  const oldestAgedIndex = (queue: QueuedRequest[], nowMs: number): number => {
    let bestIdx = -1;
    let bestAt = Number.POSITIVE_INFINITY;
    for (let i = 0; i < queue.length; i += 1) {
      const entry = queue[i]!;
      if (!isAged(entry, nowMs)) continue;
      if (entry.enqueuedAtMs < bestAt) {
        bestAt = entry.enqueuedAtMs;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const popNext = (queue: QueuedRequest[], nowMs: number): QueuedRequest | undefined => {
    const agedIdx = oldestAgedIndex(queue, nowMs);
    if (agedIdx !== -1) return queue.splice(agedIdx, 1)[0];
    return queue.shift();
  };

  const pausedMsOf = (slot: ActiveSlot, nowMs: number): number =>
    slot.pausedTotalMs + (slot.paused && slot.pausedAtMs !== null ? Math.max(0, nowMs - slot.pausedAtMs) : 0);

  const activeWorkMs = (slot: ActiveSlot, nowMs: number): number =>
    Math.max(0, nowMs - slot.startedAtMs - pausedMsOf(slot, nowMs));

  const endSlotPause = (slot: ActiveSlot, nowMs: number): void => {
    if (slot.paused && slot.pausedAtMs !== null) {
      slot.pausedTotalMs += Math.max(0, nowMs - slot.pausedAtMs);
    }
    slot.paused = false;
    slot.pausedAtMs = null;
  };

  const active = new Map<string, ActiveSlot>();
  const slowRoots = new Set<string>();
  const fastQueue: QueuedRequest[] = [];
  const slowQueue: QueuedRequest[] = [];
  const resumeQueue: PausedWaiter[] = [];
  let draining = false;
  const createdAtMs = now().getTime();
  let lastCompletionAtMs: number | null = null;

  const hasFastWaiting = (): boolean => fastQueue.some((entry) => !entry.cancelled);
  const hasNudgedFastWaiting = (): boolean =>
    fastQueue.some((entry) => !entry.cancelled && entry.priority === 'nudged');

  const countRunning = (): number => {
    let count = 0;
    for (const slot of active.values()) {
      if (!slot.paused) count += 1;
    }
    return count;
  };

  const countActiveSlow = (nowMs: number): number => {
    let count = 0;
    for (const slot of active.values()) {
      if (slot.slow || activeWorkMs(slot, nowMs) >= slowThresholdMs) count += 1;
    }
    return count;
  };

  const insertQueue = (queue: QueuedRequest[], entry: QueuedRequest): void => {
    // Drop any stale queued entry for the same root before inserting.
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]!.root === entry.root) {
        queue[i]!.cancelled = true;
        queue.splice(i, 1);
      }
    }
    if (entry.priority === 'nudged') {
      let at = 0;
      while (at < queue.length && queue[at]!.priority === 'nudged') at += 1;
      queue.splice(at, 0, entry);
      return;
    }
    queue.push(entry);
  };

  const drain = (): void => {
    if (draining) return;
    draining = true;
    try {
      for (;;) {
        let progressed = false;
        const nowMs = now().getTime();
        // 0a. Interval-bounded aging: once a queued slow root has waited one full ordinary
        //     interval (`maxWaitMs`), admit it on the next open slot ahead of un-aged fast or
        //     nudged arrivals, while strictly preserving the `active.size < maxConcurrent` memory cap.
        while (active.size < maxConcurrent && countRunning() < maxConcurrent) {
          const agedSlowIdx = oldestAgedIndex(slowQueue, nowMs);
          if (agedSlowIdx === -1) break;
          const agedFastIdx = oldestAgedIndex(fastQueue, nowMs);
          if (agedFastIdx !== -1 && fastQueue[agedFastIdx]!.enqueuedAtMs < slowQueue[agedSlowIdx]!.enqueuedAtMs) {
            break;
          }
          const entry = slowQueue.splice(agedSlowIdx, 1)[0]!;
          if (entry.cancelled || active.has(entry.root)) continue;
          active.set(entry.root, { startedAtMs: nowMs, slow: true, paused: false, pausedAtMs: null, pausedTotalMs: 0 });
          progressed = true;
          try {
            entry.grant();
          } catch {
            active.delete(entry.root);
          }
        }
        // 0b. When an aged slow root is waiting for a slot to free, resume paused slow passes
        //     ahead of letting un-aged fast arrivals borrow the 3rd slot indefinitely.
        while (
          countRunning() < maxConcurrent
          && resumeQueue.length > 0
          && oldestAgedIndex(slowQueue, nowMs) !== -1
          && oldestAgedIndex(fastQueue, nowMs) === -1
        ) {
          const waiter = resumeQueue.shift()!;
          if (waiter.done) continue;
          const slot = active.get(waiter.root);
          if (slot !== undefined) endSlotPause(slot, nowMs);
          waiter.done = true;
          progressed = true;
          waiter.resume();
        }
        // 1. Unmeasured and measured-fast roots both start in `fastQueue` (a heavy root costs at
        //    most one pass before demotion to `slowRoots`). At most one fast-class root may borrow
        //    a paused slot (`active.size < maxConcurrent + 1`) so cold start never cascades past
        //    maxConcurrent + 1 in memory while quiet roots preempt heavy passes immediately.
        while (countRunning() < maxConcurrent && fastQueue.length > 0) {
          if (active.size >= maxConcurrent + 1) break;
          const entry = popNext(fastQueue, nowMs);
          if (entry === undefined || entry.cancelled || active.has(entry.root)) continue;
          active.set(entry.root, { startedAtMs: nowMs, slow: false, paused: false, pausedAtMs: null, pausedTotalMs: 0 });
          progressed = true;
          try {
            entry.grant();
          } catch {
            active.delete(entry.root);
          }
        }
        // 2. Resume slow passes paused at slice boundaries once fastQueue is drained (or the
        //    single borrow slot is full and a running turn is free).
        while (countRunning() < maxConcurrent && resumeQueue.length > 0 && (!hasFastWaiting() || active.size >= maxConcurrent + 1)) {
          const waiter = resumeQueue.shift()!;
          if (waiter.done) continue;
          const slot = active.get(waiter.root);
          if (slot !== undefined) endSlotPause(slot, nowMs);
          waiter.done = true;
          progressed = true;
          waiter.resume();
        }
        // 3. Admit slow roots only while TOTAL in-memory active passes (running + paused) stay
        //    within maxConcurrent, so a third slow root never enters memory on a yielded slot.
        while (active.size < maxConcurrent && countRunning() < maxConcurrent && slowQueue.length > 0) {
          const entry = popNext(slowQueue, nowMs);
          if (entry === undefined || entry.cancelled || active.has(entry.root)) continue;
          active.set(entry.root, { startedAtMs: nowMs, slow: true, paused: false, pausedAtMs: null, pausedTotalMs: 0 });
          progressed = true;
          try {
            entry.grant();
          } catch {
            active.delete(entry.root);
          }
        }
        if (!progressed) break;
      }
    } finally {
      draining = false;
    }
  };

  const release = (root: string, durationMs?: number): void => {
    const held = active.get(root);
    if (held === undefined) return;
    active.delete(root);
    // Cancel any stale paused waiter for this root.
    for (let i = resumeQueue.length - 1; i >= 0; i -= 1) {
      if (resumeQueue[i]!.root === root) {
        const w = resumeQueue.splice(i, 1)[0]!;
        if (!w.done) {
          w.done = true;
          w.resume();
        }
      }
    }
    const nowMs = now().getTime();
    const pausedMs = pausedMsOf(held, nowMs);
    const elapsed = durationMs !== undefined
      ? Math.max(0, durationMs - pausedMs)
      : activeWorkMs(held, nowMs);
    if (elapsed >= slowThresholdMs) slowRoots.add(root);
    else slowRoots.delete(root);
    drain();
  };

  return {
    request(
      root: string,
      priority: 'nudged' | 'normal',
      grant: () => void,
      reqOptions?: { maxWaitMs?: number },
    ): () => void {
      if (active.has(root)) {
        grant();
        return () => {};
      }
      const queue = slowRoots.has(root) ? slowQueue : fastQueue;
      const maxWaitMs = reqOptions?.maxWaitMs !== undefined && Number.isFinite(reqOptions.maxWaitMs) && reqOptions.maxWaitMs > 0
        ? Math.floor(reqOptions.maxWaitMs)
        : defaultMaxWaitMs;
      const entry: QueuedRequest = {
        root,
        priority,
        grant,
        cancelled: false,
        enqueuedAtMs: now().getTime(),
        maxWaitMs,
      };
      insertQueue(queue, entry);
      drain();
      return () => {
        entry.cancelled = true;
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
      };
    },
    promote(root: string): void {
      for (const queue of [fastQueue, slowQueue]) {
        const idx = queue.findIndex((item) => !item.cancelled && item.root === root);
        if (idx === -1) continue;
        const entry = queue[idx]!;
        if (entry.priority === 'nudged') return;
        queue.splice(idx, 1);
        entry.priority = 'nudged';
        insertQueue(queue, entry);
        drain();
        return;
      }
    },
    yieldSlice(root: string, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted || active.size >= maxConcurrent + 1) return Promise.resolve();
      const slot = active.get(root);
      if (slot === undefined || slot.paused) return Promise.resolve();
      const nowMs = now().getTime();
      if (!slot.slow && activeWorkMs(slot, nowMs) >= slowThresholdMs) {
        slot.slow = true;
        slowRoots.add(root);
      }
      const slowAged = oldestAgedIndex(slowQueue, nowMs) !== -1;
      const shouldYield = slowAged
        ? oldestAgedIndex(fastQueue, nowMs) !== -1
        : hasNudgedFastWaiting() || (slot.slow && hasFastWaiting());
      if (!shouldYield) return Promise.resolve();
      slot.paused = true;
      slot.pausedAtMs = nowMs;
      return new Promise<void>((resolve) => {
        const waiter: PausedWaiter = { root, resume: resolve, done: false };
        const onAbort = (): void => {
          if (waiter.done) return;
          waiter.done = true;
          const idx = resumeQueue.indexOf(waiter);
          if (idx !== -1) resumeQueue.splice(idx, 1);
          const cur = active.get(root);
          if (cur !== undefined) endSlotPause(cur, now().getTime());
          resolve();
        };
        if (signal !== undefined) {
          signal.addEventListener('abort', onAbort, { once: true });
          const origResume = waiter.resume;
          waiter.resume = () => {
            signal.removeEventListener('abort', onAbort);
            origResume();
          };
        }
        resumeQueue.push(waiter);
        drain();
      });
    },
    isPaused(root: string): boolean {
      return active.get(root)?.paused === true;
    },
    noteCompletion(at?: Date): void {
      const ms = (at ?? now()).getTime();
      if (Number.isFinite(ms)) lastCompletionAtMs = lastCompletionAtMs === null ? ms : Math.max(lastCompletionAtMs, ms);
    },
    lastProgressAtMs(): number {
      return lastCompletionAtMs ?? createdAtMs;
    },
    release,
    snapshot() {
      const nowMs = now().getTime();
      let paused = 0;
      for (const slot of active.values()) {
        if (slot.paused) paused += 1;
      }
      return {
        active: active.size,
        activeSlow: countActiveSlow(nowMs),
        paused,
        queuedFast: fastQueue.filter((e) => !e.cancelled).length,
        queuedSlow: slowQueue.filter((e) => !e.cancelled).length,
      };
    },
  };
}

export type HostedWatchInput = {
  route: HostedRoute;
  /** Runs the shared watch loop under this host; resolves with the loop's own exit code. A
   *  fresh run is started on the next heartbeat tick whenever this one leaves unexpectedly. */
  run(loop: HostedLoop): Promise<number>;
  /** Whether a route may emit an effect now. A getter makes the recorded state truthful: a
   *  route that has not acquired its authority, or has lost it, reads `blocked`. Absent reads
   *  as blocked. */
  effects?: HostedEffects | (() => HostedEffects);
  /** Whether this route was started with a hosted watch on purpose. Defaults to true. */
  required?: boolean;
  /** Start standing down because a live pane watch already owns the session. */
  standby?: string;
  /** Runs on every daemon heartbeat tick, before any due waiter is settled. A route's own
   *  pulses ride the existing fixed interval; the host adds no timer and never shortens a wait.
   *  `false` closes effects: the host then settles every outstanding wait false at once. */
  onTick?: (at: Date) => boolean | void;
  /** Runs when a hosted pass yields at a seat seam and a daemon beat is due: the daemon's
   *  cross-route pulse, never this route's own. It must be synchronous and must not touch this
   *  route's state: the yielding pass can hold that state's lock. */
  onBeat?: () => void;
  /** Reports the actual start of each run and its transition to running. */
  onStartupState?: (state: HostedWatchState) => void;
  /** One read-only report per newly chosen pending wait; never on beats, release or cancellation. */
  onWaitState?: (state: HostedWatchState) => void;
  /** Runs when a hosted pass finishes one loop turn. */
  onCycle?: (at: Date) => void;
  /** Runs when a hosted pass begins active work (initial start or waking from a between-pass wait). */
  onPassStart?: (at: Date) => void;
  /** Runs when a hosted pass finishes or yields into a between-pass wait or exits. */
  onPassEnd?: (at: Date) => void;
  /** Runs when a hosted pass enters or leaves an allowlisted substep. */
  onSubstep?: (substep: WatchSubstep | null) => void;
  /** Optional shared concurrency gate bounding active passes across routes in a shared child. */
  passGate?: WatchPassGate;
  /** When true, `begin()` launches `run(loop)` immediately so startup arrival watchers attach at
   *  t=0, and the loop acquires its first pass slot via `loop.acquirePass()` at pass start. */
  deferPassAcquire?: boolean;
  now?: () => Date;
};

export type HostedWatch = HostedWatchHandle & {
  route: HostedRoute;
  /** When the current startup began or last reached a work seam, in epoch milliseconds. */
  startupProgressAt(): number | null;
  /**
   * Ends the run currently in flight as a requested diagnostic fault. The run's outstanding
   * host wait settles false and its next wait — if it reaches one — is answered false too, so
   * the run leaves by its own seam; the exit is then recorded exactly like an unexpected one:
   * `failures` + 1, phase `failed` with `why`, and one restart on the next heartbeat tick.
   * Returns false, changing nothing, when no run is in flight (a standby, a stopped host, a
   * pulse that failed terminally, or the gap between a fault and its restart). `left` is called
   * with the reason the record carries once that exit has been recorded; it never runs for a
   * deliberate stop, because stop owns that exit.
   *
   * `refused` is for a host that cannot answer synchronously — one whose run lives behind an
   * IPC hop. Such a host accepts the fault and may report a later refusal through it; a host
   * that can decide at once refuses by returning false and never calls it.
   */
  fault(why: string, left?: (recorded: string) => void, refused?: (why: string) => void): boolean;
};

/** What a hosted route may do outbound right now. */
export type HostedEffects = 'blocked' | 'open';

type Waiter = { due: number; between: boolean; resolve(ok: boolean): void };

export function createHostedWatch(input: HostedWatchInput): HostedWatch {
  const now = input.now ?? (() => new Date());
  const born = now();
  let startedAt = born.toISOString();
  let startupProgressAt = born.getTime();
  const effectsOf = (): HostedEffects =>
    (typeof input.effects === 'function' ? input.effects() : input.effects ?? 'blocked');
  const required = input.required ?? true;
  let phase: HostedWatchState['phase'] = input.standby === undefined ? 'starting' : 'standby';
  let why: string | null = input.standby ?? null;
  let lastCycleAt: string | null = null;
  let intervalSeconds = defaultWatch().interval;
  let ordinaryIntervalSeconds = defaultWatch().interval;
  let resetPace = true;
  let lastCycleOutcome: HostedWatchState['lastCycleOutcome'] = null;
  let cycles = 0;
  let failures = 0;
  // A deliberate stop was requested: authoritative, and nothing starts again.
  let stopped = false;
  // The current run is being ended by the host itself — its pulse closed effects, or its pulse
  // threw. Neither is an unexpected exit, so neither is restarted.
  let pulseClosed = false;
  let terminalFailure = false;
  // A run left without the host asking. Its replacement waits for the next heartbeat tick, so
  // a loop that leaves at once is restarted at the beat cadence, never in a busy loop.
  let restartPending = false;
  let inFlight = false;
  // A fault asked for by the daemon's own diagnostic. The reason is carried to the exit's
  // record; `armed` marks one that landed while the run was between waits, so its next wait is
  // answered false rather than sleeping past the request.
  let faultDiagnostic: { why: string; left?: (recorded: string) => void } | undefined;
  let faultArmed = false;
  let current: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let doneSettled = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const settleDone = (): void => {
    if (doneSettled) return;
    doneSettled = true;
    resolveDone();
  };
  const controller = new AbortController();
  const waiters = new Set<Waiter>();
  let nextWait: { nextWaitAt: string; nextWaitReason: WatchWaitReason } | null = null;
  const setNextWait = (due?: number, reason: WatchWaitReason = 'ordinary'): void => {
    const date = due === undefined ? null : new Date(due);
    const value = date === null || !Number.isFinite(date.getTime()) ? null
      : { nextWaitAt: date.toISOString(), nextWaitReason: reason };
    if (value?.nextWaitAt === nextWait?.nextWaitAt && value?.nextWaitReason === nextWait?.nextWaitReason) return;
    nextWait = value;
  };
  const reportChosenWait = (): void => {
    if (nextWait === null) return;
    try { input.onWaitState?.(state()); } catch { /* Reporting cannot change the scheduling decision. */ }
  };
  let cancelPendingGate: (() => void) | null = null;
  const cancelGate = (): void => {
    const cancel = cancelPendingGate;
    cancelPendingGate = null;
    cancel?.();
  };

  const settleWaiters = (ok: boolean): void => {
    setNextWait();
    if (!ok) cancelGate();
    for (const waiter of [...waiters]) {
      waiters.delete(waiter);
      waiter.resolve(ok);
    }
  };

  // A nudge that landed while the run was mid-pass: its next wait ends at once.
  let nudged = false;
  let passActive = false;
  let passStartedAtMs: number | null = null;
  let gateWaitStartedAtMs: number | null = null;
  let gateWaitAccumMs = 0;
  const beginGateWait = (): void => {
    if (gateWaitStartedAtMs === null) gateWaitStartedAtMs = now().getTime();
  };
  const finishGateWait = (): void => {
    if (gateWaitStartedAtMs === null) return;
    gateWaitAccumMs += Math.max(0, now().getTime() - gateWaitStartedAtMs);
    gateWaitStartedAtMs = null;
  };
  const isWaitingAtGate = (): boolean =>
    cancelPendingGate !== null || (passActive && input.passGate?.isPaused(input.route.root) === true);
  const currentGateWaitMs = (atMs: number): number =>
    gateWaitAccumMs + (gateWaitStartedAtMs === null ? 0 : Math.max(0, atMs - gateWaitStartedAtMs));
  const startPass = (at: Date): void => {
    if (passActive) return;
    setNextWait();
    finishGateWait();
    passActive = true;
    passStartedAtMs = at.getTime();
    if (phase === 'starting') {
      startupProgressAt = Math.max(startupProgressAt, passStartedAtMs);
      input.onStartupState?.(state());
    }
    input.onPassStart?.(at);
  };
  const endPass = (at: Date): void => {
    if (!passActive) return;
    finishGateWait();
    passActive = false;
    const durationMs = passStartedAtMs === null ? undefined : Math.max(0, at.getTime() - passStartedAtMs);
    passStartedAtMs = null;
    input.onSubstep?.(null);
    input.onPassEnd?.(at);
    input.passGate?.release(input.route.root, durationMs);
  };

  const grantOrQueue = (
    priority: 'nudged' | 'normal',
    onGranted: () => void,
    onAborted: () => void,
  ): void => {
    if (input.passGate === undefined) {
      onGranted();
      return;
    }
    cancelGate();
    let settled = false;
    const finishAbort = (): void => {
      if (settled) return;
      settled = true;
      finishGateWait();
      onAborted();
    };
    const cancelFromGate = input.passGate.request(input.route.root, priority, () => {
      if (settled) {
        input.passGate?.release(input.route.root, 0);
        return;
      }
      cancelPendingGate = null;
      finishGateWait();
      if (stopped || phase === 'standby' || terminalFailure || pulseClosed || faultArmed) {
        settled = true;
        input.passGate?.release(input.route.root, 0);
        if (faultArmed) faultArmed = false;
        onAborted();
        return;
      }
      settled = true;
      onGranted();
    }, { maxWaitMs: ordinaryIntervalSeconds * 1_000 });
    if (!settled) {
      beginGateWait();
      cancelPendingGate = () => {
        cancelFromGate();
        finishAbort();
      };
      if (phase === 'starting') input.onStartupState?.(state());
    }
  };
  const loop: HostedLoop = {
    signal: controller.signal,
    paced(seconds, ordinarySeconds) {
      if (ordinarySeconds !== undefined && Number.isFinite(ordinarySeconds) && ordinarySeconds > 0) ordinaryIntervalSeconds = ordinarySeconds;
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      // Source: the 2026-12-15 08:28Z restart incident. The next pass's ordinary
      // pace must not erase the longer wait served since the previous completion.
      // Only a completed pass starts a new allowance with its next reported wait.
      intervalSeconds = resetPace ? seconds : Math.max(intervalSeconds, seconds);
      resetPace = false;
    },
    wait(ms, options) {
      const between = options?.between === true;
      if (between) endPass(now());
      // A wait registered after the stop resolves false at once: a loop that slept through its
      // own cancellation never starts another pass.
      if (stopped) return Promise.resolve(false);
      // A fault that landed while the run was mid-pass is delivered at this seam: the run
      // leaves here instead of sleeping past the request.
      if (faultArmed) {
        faultArmed = false;
        return Promise.resolve(false);
      }
      // A nudge is answered only at the between-pass wait; a pass's own sleeps keep it pending.
      if (between && nudged) {
        nudged = false;
        setNextWait(now().getTime(), 'nudge');
        if (input.passGate === undefined) {
          startPass(now());
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          grantOrQueue('nudged', () => {
            startPass(now());
            resolve(true);
          }, () => resolve(false));
          reportChosenWait();
        });
      }
      return new Promise<boolean>((resolve) => {
        const due = now().getTime() + Math.max(0, ms);
        waiters.add({ due, between, resolve });
        if (between) {
          setNextWait(due, options?.reason);
          reportChosenWait();
        }
      });
    },
    cycled(at) {
      if (stopped || phase === 'standby' || terminalFailure) return;
      cycles += 1;
      lastCycleAt = at.toISOString();
      resetPace = true;
      gateWaitAccumMs = 0;
      gateWaitStartedAtMs = null;
      lastCycleOutcome = 'pass';
      // A completed pass answers the failure reason a restarted run was carrying.
      why = null;
      if (phase === 'starting') {
        phase = 'running';
        input.onStartupState?.(state());
      }
      input.passGate?.noteCompletion(at);
      endPass(at);
      input.onCycle?.(at);
    },
    nudge() {
      // Only a running loop is started early: a stop, a standby or a failed pulse owns its exit.
      if (stopped || phase === 'standby' || terminalFailure) return;
      // Only the between-pass wait ends early. A settle delay or a sleep inside a pass (a typed
      // wake's, a paste read back) runs its full time; the nudge waits for the pass's end.
      const between = [...waiters].filter((waiter) => waiter.between);
      if (between.length === 0) {
        if (cancelPendingGate !== null) {
          setNextWait(now().getTime(), 'nudge');
          input.passGate?.promote(input.route.root);
          return;
        }
        nudged = true;
        return;
      }
      for (const waiter of between) waiters.delete(waiter);
      setNextWait(now().getTime(), 'nudge');
      grantOrQueue('nudged', () => {
        startPass(now());
        for (const waiter of between) waiter.resolve(true);
      }, () => {
        for (const waiter of between) waiter.resolve(false);
      });
    },
    standby(reason) {
      if (stopped) return;
      phase = 'standby';
      why = reason;
      // The current pass has already decided to stand down; its wait is cancelled so it leaves
      // through its own end instead of running another pass.
      settleWaiters(false);
    },
    ...(input.onBeat === undefined
      ? {}
      : {
          beat() {
            // A stop owns the exit: nothing beats after it. Whether a beat is due, and which routes
            // still need one, is the daemon's decision, not this host's.
            if (stopped) return;
            if (phase === 'starting') startupProgressAt = Math.max(startupProgressAt, now().getTime());
            input.onBeat?.();
          },
        }),
    ...(input.onSubstep === undefined
      ? {}
      : {
          step(substep: WatchSubstep | null) {
            if (stopped || !passActive) return;
            input.onSubstep?.(substep);
          },
        }),
    ...(input.passGate === undefined
      ? {}
      : {
          acquirePass() {
            if (stopped || phase === 'standby' || terminalFailure || pulseClosed) return Promise.resolve(false);
            if (faultArmed) {
              faultArmed = false;
              return Promise.resolve(false);
            }
            if (passActive) return Promise.resolve(true);
            const priority = nudged ? 'nudged' : 'normal';
            nudged = false;
            return new Promise<boolean>((resolve) => {
              grantOrQueue(priority, () => {
                startPass(now());
                resolve(true);
              }, () => resolve(false));
            });
          },
          yieldSlice() {
            if (stopped || !passActive) return Promise.resolve();
            const wait = input.passGate!.yieldSlice(input.route.root, controller.signal);
            if (!input.passGate!.isPaused(input.route.root)) return wait;
            beginGateWait();
            if (phase === 'starting') input.onStartupState?.(state());
            return wait.finally(() => {
              finishGateWait();
              if (phase === 'starting' && passActive && !stopped) {
                startupProgressAt = Math.max(startupProgressAt, now().getTime());
                input.onStartupState?.(state());
              }
            });
          },
        }),
  };

  /**
   * One run left. Whoever ended it decides what the record says: a deliberate stop, a standby,
   * a pulse closure or a pulse failure is the host's own decision; anything else is a fault and
   * earns a counted failure and one restart on the next beat.
   */
  const recordExit = (code: number | undefined, error?: unknown): void => {
    endPass(now());
    inFlight = false;
    current = undefined;
    settleWaiters(false);
    // The fault request belongs to this exit, whichever end it turns out to be; a request the
    // run never reached (it stood down or was stopped first) leaves no claim behind.
    const diagnostic = faultDiagnostic;
    faultDiagnostic = undefined;
    faultArmed = false;
    if (stopped) return; // stop() owns the reason and settles `done`
    if (phase === 'standby') {
      settleDone();
      return;
    }
    if (terminalFailure) {
      settleDone();
      return;
    }
    if (pulseClosed) {
      // The host closed effects and ended this run itself: a stand-down it chose, so neither a
      // failed cycle nor an exit to recover from.
      pulseClosed = false;
      phase = 'stopped';
      why = code === undefined || code === 0
        ? 'the watch loop ended'
        : `the watch loop ended with code ${String(code)}`;
      settleDone();
      return;
    }
    failures += 1;
    lastCycleOutcome = 'failed';
    phase = 'failed';
    // A diagnostic fault asks for the ordinary fault path with its own reason: the reader sees
    // the injected reason, not whichever end the loop's own seam happened to take.
    why = diagnostic?.why ?? (error !== undefined
      ? (error instanceof Error ? error.message : 'the watch loop failed')
      : (code === 0 ? 'the watch loop ended' : `the watch loop ended with code ${String(code)}`));
    restartPending = true;
    if (diagnostic?.left !== undefined) {
      try {
        diagnostic.left(why);
      } catch {
        // The exit record stands whatever a reader of it could not write.
      }
    }
  };

  /**
   * Starts one run. Only ever called with no run in flight, so one hosted loop never doubles;
   * a fresh run reuses the same host handle and the same waits.
   */
  const begin = (at: Date): void => {
    if (stopped || phase === 'standby' || terminalFailure) return;
    restartPending = false;
    pulseClosed = false;
    inFlight = true;
    phase = 'starting';
    startedAt = at.toISOString();
    startupProgressAt = at.getTime();
    gateWaitAccumMs = 0;
    gateWaitStartedAtMs = null;
    resetPace = true;
    input.onStartupState?.(state());
    const launchRun = (withActivePass: boolean): void => {
      if (withActivePass) startPass(now());
      let result: Promise<number>;
      try {
        result = Promise.resolve(input.run(loop));
      } catch (error) {
        result = Promise.reject(error);
      }
      current = (async () => {
        try {
          recordExit(await result);
        } catch (error) {
          recordExit(undefined, error);
        }
      })();
    };
    if (input.deferPassAcquire === true && input.passGate !== undefined) {
      launchRun(false);
    } else {
      grantOrQueue('normal', () => launchRun(true), () => {
        recordExit(0);
      });
    }
  };

  if (input.standby === undefined) begin(born);
  else settleDone();

  const tick = (at: Date): void => {
    // While this daemon is closing there is no further beat to ride: the run's own cleanup
    // already ran, and a release it left pending stays honestly pending for explicit recovery.
    if (stopped) return;
    // The route's own pulse rides every beat, including after its run has ended, so cleanup a
    // route left pending can be retried while this daemon lives. It runs before any due waiter:
    // a pass starts only under authority renewed on this very beat.
    let live = true;
    try {
      live = input.onTick?.(at) !== false;
    } catch (error) {
      // A throwing pulse is not a line to log and keep acting past: effects close and the loop
      // drains. The failure stays in the host's state for the daemon's own status, and recovery
      // is explicit: a pulse that cannot be trusted is not restarted under.
      terminalFailure = true;
      restartPending = false;
      failures += 1;
      lastCycleOutcome = 'failed';
      phase = 'failed';
      why = error instanceof Error ? error.message : 'the watch tick failed';
      controller.abort();
      settleWaiters(false);
      settleDone();
      return;
    }
    if (!live) {
      // A pulse that closed effects is ending this run on purpose. Mark it only for a run that
      // exists; with none in flight the pending restart simply waits for a beat that renews
      // authority.
      if (inFlight) pulseClosed = true;
      settleWaiters(false);
      return;
    }
    // Recheck after the pulse: it may have stood this host down or failed it.
    if (phase === 'standby' || phase === 'stopped' || terminalFailure) {
      settleWaiters(false);
      return;
    }
    // One restart per beat, under the authority this very beat renewed. A replacement that
    // leaves again re-arms and waits for the next beat, so the repair cadence is the heartbeat,
    // never a hot spin.
    if (restartPending && !inFlight) {
      begin(now());
    }
    if (phase === 'starting' && isWaitingAtGate() && input.passGate !== undefined) {
      startupProgressAt = Math.max(startupProgressAt, Math.min(at.getTime(), input.passGate.lastProgressAtMs()));
    }
    const ms = at.getTime();
    for (const waiter of [...waiters]) {
      if (ms < waiter.due) continue;
      waiters.delete(waiter);
      if (!waiter.between) {
        waiter.resolve(true);
        continue;
      }
      grantOrQueue('normal', () => {
        startPass(now());
        waiter.resolve(true);
      }, () => waiter.resolve(false));
    }
  };

  function state(): HostedWatchState {
    const waitingAtGate = isWaitingAtGate();
    const gateWaitMs = Math.round(currentGateWaitMs(now().getTime()));
    const gateProgressAt = waitingAtGate && input.passGate !== undefined
      ? new Date(input.passGate.lastProgressAtMs()).toISOString()
      : undefined;
    return {
      routeId: routeId(input.route),
      root: input.route.root,
      team: input.route.team,
      session: input.route.session,
      phase,
      startedAt,
      lastCycleAt,
      intervalSeconds,
      ordinaryIntervalSeconds,
      ...(nextWait ?? {}),
      lastCycleOutcome,
      cycles,
      failures,
      effects: effectsOf(),
      required,
      why,
      ...(waitingAtGate ? { waitingAtGate: true } : {}),
      ...(gateProgressAt === undefined ? {} : { gateProgressAt }),
      ...(gateWaitMs > 0 ? { gateWaitMs } : {}),
    };
  }

  /**
   * The diagnostic entry: it ends the run in flight and nothing else. A standby, a stopped host
   * and a terminal pulse failure have no run to end, so they refuse instead of inventing one.
   */
  const fault = (why: string, left?: (recorded: string) => void): boolean => {
    // One fault owns the exit in flight: a second diagnostic asked before the first reached its
    // seam would replace the first writer's answer, so it is refused instead.
    if (stopped || phase === 'standby' || terminalFailure || !inFlight || faultDiagnostic !== undefined) return false;
    const reason = why.trim() === '' ? 'a hosted watch fault was requested' : why;
    faultDiagnostic = left === undefined ? { why: reason } : { why: reason, left };
    if (waiters.size > 0 || cancelPendingGate !== null) settleWaiters(false);
    else faultArmed = true;
    return true;
  };

  const stop = (reason: string): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise;
    stopped = true;
    restartPending = false;
    // A stop owns the exit: a diagnostic that has not been reached is dropped, never counted.
    faultDiagnostic = undefined;
    faultArmed = false;
    if (terminalFailure) {
      // A pulse that failed is the state; closing does not write over it.
      phase = 'failed';
    } else {
      why = reason;
      if (phase !== 'stopped' && phase !== 'standby') phase = 'stopping';
    }
    controller.abort();
    settleWaiters(false);
    stopPromise = (current ?? Promise.resolve()).then(() => {
      if (!terminalFailure) {
        phase = 'stopped';
        why = reason;
      }
      settleDone();
    });
    return stopPromise;
  };

  return {
    route: input.route,
    state,
    startupProgressAt: () => phase === 'starting' && faultDiagnostic === undefined ? startupProgressAt : null,
    tick,
    fault,
    stop,
    done,
  };
}

/**
 * The shared beat between hosted routes. The daemon's interval owns the beat; a hosted pass that
 * is holding the only event loop displaces the interval beats it spans, so the pass carries each
 * due beat to the routes it is starving. It never carries one to the route whose pass it is: that
 * pass can hold its own state's lock, and a busy renewal judged against a captured proof drains.
 * Nobody ticks after the daemon closed: every stopped watch refuses its own tick, and the pulse
 * is only reachable through a running pass's host.
 */
export type HostedBeatInput = {
  /** The daemon's heartbeat: a beat is due once this long has passed since the last one. A
   *  number fixes it as before; a function is read on every comparison, so the daemon that
   *  re-arms its timer on a policy word keeps the mid-pass pulse on the same beat. */
  intervalMs: number | (() => number);
  /** Every hosted watch this daemon runs. Read on every beat: routes are added while it runs. */
  watches: () => readonly HostedWatch[];
  /** The daemon's own log: one line per route whose tick threw. */
  log(text: string): void;
  now?: () => Date;
};

export type HostedBeat = {
  /** The daemon's interval beat: ticks every hosted watch once and marks the beat, always. */
  tick(): void;
  /** A hosted pass yields between seats: when a beat is due, ticks every hosted watch except
   *  `self`, whose own pass this is. Between beats this is a no-op, so an ordinary pass pays
   *  only a clock comparison. */
  midPass(self: HostedRoute): void;
};

export function createHostedBeat(input: HostedBeatInput): HostedBeat {
  const now = input.now ?? (() => new Date());
  const intervalMs = typeof input.intervalMs === 'function' ? input.intervalMs : () => input.intervalMs as number;
  let last = now().getTime();
  const pulse = (at: Date, except: HostedRoute | undefined): void => {
    for (const watch of input.watches()) {
      if (except !== undefined && watch.route.root === except.root) continue;
      try {
        watch.tick(at);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        input.log(`root ${watch.route.root}: the hosted watch tick failed: ${why}`);
      }
    }
  };
  return {
    tick(): void {
      const at = now();
      last = at.getTime();
      pulse(at, undefined);
    },
    midPass(self: HostedRoute): void {
      const at = now();
      if (at.getTime() - last < intervalMs()) return;
      last = at.getTime();
      pulse(at, self);
    },
  };
}
