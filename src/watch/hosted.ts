// The contract between a watch host and the shared watch loop it runs. A hosted loop has no
// pane, no terminal and no timer of its own: the host owns the heartbeat tick and the
// cancellation signal, and the loop owns one serial pass. These types are internal: nothing a
// command line can spell selects a hosted watch.

import type { WatchSubstep } from '../daemon/heap-census.ts';

export type WatchWaitReason = 'cut-retry' | 'startup-backlog' | 'nudge' | 'ordinary';

/** What a hosted watch loop reads from its host. */
export type HostedLoop = {
  /** Aborted when the host stops; a loop that reads it between passes leaves promptly. */
  signal: AbortSignal;
  /** Resolves true at the first host tick at or after `ms` on the pass clock, and false when
   *  the host stopped — including for a wait registered after the stop. `between` marks the one
   *  wait a nudge may end: the loop's wait between two passes. Every other wait (a settle delay
   *  inside a pass, a sleep on the typing path) runs its full time whatever arrives. */
  wait(ms: number, options?: { between?: true; reason?: WatchWaitReason }): Promise<boolean>;
  /** One completed pass, at the pass's own clock. */
  cycled(at: Date): void;
  /** The resolved pace and ordinary interval; the host retains the longest pace until completion. */
  paced?(seconds: number, ordinarySeconds?: number): void;
  /** A live pane watch owns the session: leave at the next seam without touching anything. */
  standby(why: string): void;
  /** A synchronous seam a pass calls between seats. A due daemon beat lands here, so a pass
   *  that holds the event loop still renews the other hosted routes' authority; the calling
   *  route keeps its own renewal on the daemon's fixed beat. Absent, the pass never yields. */
  beat?(): void;
  /** Ends the loop's between-pass wait now, true, so its next pass starts at once: an event the
   *  pass must answer (a message for a seat no channel reaches) instead of the interval. A nudge
   *  that lands during a pass never touches that pass's own waits: it is carried to the next
   *  between-pass wait, which then ends at once. It never stands in for a stop, a standby or a
   *  fault. Absent, the loop keeps its interval. */
  nudge?(): void;
  /** Records the pass's current allowlisted substep for the opt-in heap census; null clears it. */
  step?(substep: WatchSubstep | null): void;
  /** Called at the start of a pass when `deferPassAcquire` is enabled so arrival watchers attach
   *  immediately at startup while pass work still enters the shared concurrency gate. */
  acquirePass?(): Promise<boolean>;
  /** Called at cooperative slice boundaries (`yieldBeat`) so a long slow pass can temporarily
   *  yield execution to a queued fast/quiet root without admitting another slow pass into memory. */
  yieldSlice?(): Promise<void>;
};

/**
 * The state a hosted watch exposes, for the daemon's record and its readers. `phase` and
 * `effects` are separate on purpose: a watch can be cycling while its outbound effects are
 * closed, and a reader must never print either as fully enforcing.
 */
export type HostedWatchState = {
  routeId: string;
  root: string;
  team: string;
  session: string;
  phase: 'starting' | 'running' | 'standby' | 'stopping' | 'stopped' | 'failed';
  /** When this run began. A replacement on the same host gets its own start time. */
  startedAt: string;
  /** The last completed pass's own clock; null until a pass completes, never guessed. */
  lastCycleAt: string | null;
  /** Longest reported wait since the last completion. Absent in older daemon records. */
  intervalSeconds?: number;
  /** Ordinary configured interval, used as the pass runtime margin; absent in older records. */
  ordinaryIntervalSeconds?: number;
  /** Eligibility time for the next between-pass wait, not a promise of a shared gate slot. */
  nextWaitAt?: string;
  /** The actual wait choice; independent of the longer pace/stall allowance. */
  nextWaitReason?: WatchWaitReason;
  lastCycleOutcome: 'pass' | 'failed' | null;
  cycles: number;
  failures: number;
  /** `blocked` until a verified admitted sender is injected; `open` when one is. */
  effects: 'blocked' | 'open';
  /**
   * Whether this route was started with a hosted watch on purpose. A reader may flag a
   * stopped or failed watch only when it is required; a host that exists at all is required,
   * and a route with no `watch` record was never started to carry one.
   */
  required: boolean;
  /** The standby reason, the failure, or the stop reason; null while cycling. */
  why: string | null;
  /** True while this watch is fairly queued in a shared pass gate or paused at a slice yield. */
  waitingAtGate?: boolean;
  /** ISO instant of the shared pass gate's last completed pass (or gate creation before the first),
   *  reported with `waitingAtGate: true` so waiting is alive only while the gate makes progress. */
  gateProgressAt?: string;
  /** Milliseconds spent waiting at the shared pass gate since `lastCycleAt` (reset on cycle). */
  gateWaitMs?: number;
};

/** An absent pair is an older record. A partial or malformed pair is not a known wait. */
export function readWatchWaitFields(entry: Record<string, unknown>): Pick<HostedWatchState, 'nextWaitAt' | 'nextWaitReason'> | null {
  if (entry.nextWaitAt === undefined && entry.nextWaitReason === undefined) return {};
  if (typeof entry.nextWaitAt !== 'string' || entry.nextWaitAt === '' || !Number.isFinite(Date.parse(entry.nextWaitAt))) return null;
  if (!['cut-retry', 'startup-backlog', 'nudge', 'ordinary'].includes(entry.nextWaitReason as string)) return null;
  return { nextWaitAt: entry.nextWaitAt, nextWaitReason: entry.nextWaitReason as WatchWaitReason };
}

/** The host half of one hosted watch. */
export type HostedWatchHandle = {
  state(): HostedWatchState;
  /** Releases the waits whose own due instant has passed. Never awaits a pass. */
  tick(now: Date): void;
  /** Aborts, resolves waits false, and awaits the loop's own exit. */
  stop(why: string): Promise<void>;
  /** Settles when the loop has left, however it left. */
  done: Promise<void>;
};
