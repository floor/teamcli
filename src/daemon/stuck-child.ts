// One root's stuck child: a hosted watch that never leaves `starting` or stops completing passes,
// or a chores child that has missed more heartbeats than this root allows. It restarts only the child
// it started for that root. Three restarts in an hour is the cap; the next one is left for a
// person, and a child under the limit is never restarted.

export const STUCK_RESTARTS_PER_HOUR = 3;
export const STUCK_RESTART_WINDOW_MS = 60 * 60 * 1000;

export type StuckFacts = {
  nowMs: number;
  /** The phase the daemon last read for this root's watch. */
  watchPhase: string;
  /** When the current startup began or last made progress, if known. */
  watchProgressAtMs: number | null;
  cycles: number;
  /** Running-watch deadline, separate from startup progress and process heartbeats. */
  watchLastCycleAtMs?: number;
  watchCycleLimitMs?: number;
  /** True while the watch is fairly queued in a shared pass gate or paused at a slice yield. */
  watchWaitingAtGate?: boolean;
  /** Epoch milliseconds of the shared pass gate's last completed pass (alive only while fresh). */
  watchGateProgressAtMs?: number | null;
  /** Milliseconds spent waiting at the shared pass gate since `watchLastCycleAtMs`. */
  watchGateWaitMs?: number;
  /** Heartbeats this daemon has not heard from the chores child. A count at or under the
   *  limit stays up, including one that is briefly late. */
  missed: number;
  watchStartLimitMs: number;
  childLateLimit: number;
  /** Which child a restart would stop. */
  child: 'chores' | 'watch';
};

export type StuckDecision =
  | { action: 'none' }
  | { action: 'restart'; text: string }
  | { action: 'leave'; text: string };

type RootMemory = {
  at: number[];
  /** The cap's one lead message has already been sent for the restarts still inside the window. */
  left: boolean;
};

/**
 * Remembers each root's restarts. `consider` does not record one: the caller records it only
 * after the child was actually stopped, so a restart that could not be made is not counted and
 * is tried again on a later beat.
 */
export function createStuckBook(): {
  consider(root: string, facts: StuckFacts): StuckDecision;
  committed(root: string, nowMs: number): void;
} {
  const memory = new Map<string, RootMemory>();
  const of = (root: string): RootMemory => {
    const found = memory.get(root);
    if (found !== undefined) return found;
    const fresh: RootMemory = { at: [], left: false };
    memory.set(root, fresh);
    return fresh;
  };
  return {
    consider(root: string, facts: StuckFacts): StuckDecision {
      const reason = reasonOf(facts);
      if (reason === null) return { action: 'none' };
      const entry = of(root);
      entry.at = entry.at.filter((at) => facts.nowMs - at < STUCK_RESTART_WINDOW_MS);
      if (entry.at.length < STUCK_RESTARTS_PER_HOUR) {
        entry.left = false;
        return { action: 'restart', text: lineOf(facts.child, reason, 'stopped and started again') };
      }
      if (entry.left) return { action: 'none' };
      entry.left = true;
      return { action: 'leave', text: lineOf(facts.child, reason, 'left for a person') };
    },
    committed(root: string, nowMs: number): void {
      of(root).at.push(nowMs);
    },
  };
}

/** The clause that says why this root is due, or null when neither limit has been passed.
 *  A startup needs a progress clock before its silence can be judged.
 *  A heartbeat count at the limit is still under it: only more than the limit is late. */
function reasonOf(facts: StuckFacts): string | null {
  const parts: string[] = [];
  const gateWaitMs = typeof facts.watchGateWaitMs === 'number' && Number.isFinite(facts.watchGateWaitMs) && facts.watchGateWaitMs > 0
    ? facts.watchGateWaitMs
    : 0;
  const gateProgressMs = typeof facts.watchGateProgressAtMs === 'number' && Number.isFinite(facts.watchGateProgressAtMs)
    ? facts.watchGateProgressAtMs
    : null;
  const gateAliveFor = (limitMs: number): boolean =>
    facts.watchWaitingAtGate === true && gateProgressMs !== null && facts.nowMs - gateProgressMs < limitMs;
  if (facts.watchPhase === 'running'
    && facts.watchLastCycleAtMs !== undefined && facts.watchCycleLimitMs !== undefined
    && !gateAliveFor(facts.watchCycleLimitMs)) {
    const effectiveElapsed = facts.watchWaitingAtGate === true
      ? facts.nowMs - facts.watchLastCycleAtMs
      : facts.nowMs - facts.watchLastCycleAtMs - gateWaitMs;
    if (effectiveElapsed >= facts.watchCycleLimitMs) {
      parts.push(`no completed watch pass for ${Math.floor(effectiveElapsed / 1000)}s, limit ${Math.floor(facts.watchCycleLimitMs / 1000)}s, ${facts.cycles} cycles`);
    }
  }
  if (facts.watchPhase === 'starting' && !gateAliveFor(facts.watchStartLimitMs) && facts.watchProgressAtMs !== null) {
    const elapsed = facts.nowMs - facts.watchProgressAtMs;
    if (elapsed >= facts.watchStartLimitMs) {
      const secs = Math.floor(elapsed / 1000);
      const limit = Math.floor(facts.watchStartLimitMs / 1000);
      parts.push(`still starting for ${String(secs)}s, limit ${String(limit)}s, ${String(facts.cycles)} cycles`);
    }
  }
  if (facts.missed > facts.childLateLimit) {
    parts.push(`missed ${String(facts.missed)} heartbeats, limit ${String(facts.childLateLimit)}`);
  }
  return parts.length === 0 ? null : parts.join('; ');
}

function lineOf(child: StuckFacts['child'], reason: string, ending: string): string {
  const name = child === 'chores' ? 'chores child' : 'watch';
  return `${name}: ${reason}; ${ending}`;
}
