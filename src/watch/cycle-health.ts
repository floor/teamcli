// A child heartbeat proves the process, never its watch's completed passes. Readers and
// recovery use the same clock and bound, including the pace the last pass actually chose.
import { defaultWatch } from '../file/sections/watch.ts';
import type { HostedWatchState } from './hosted.ts';

/** Older health readers can carry only the registration; no clock means no proved stall. */
export type WatchCycleReading = {
  phase: string;
  lastCycleAt?: string | null;
  startedAt?: string;
  intervalSeconds?: number;
  ordinaryIntervalSeconds?: number;
  waitingAtGate?: boolean;
  gateWaitMs?: number;
};

/** Decision: retain three wait intervals, plus the pass runtime margin below.
 * This is a cycle deadline, not the existing startup or child-heartbeat deadline. */
export const WATCH_STALLED_INTERVALS = 3;

export function watchCycleLimitMs(watch: Pick<HostedWatchState, 'intervalSeconds' | 'ordinaryIntervalSeconds'>): number {
  // Source: the 2026-12-15 08:28Z restart incident. Elapsed time includes the
  // served wait AND the next pass. Its runtime is not bounded by the read budget:
  // retain three wait intervals and add one ordinary interval for the pass itself.
  const wait = watch.intervalSeconds ?? defaultWatch().interval;
  const ordinary = watch.ordinaryIntervalSeconds ?? defaultWatch().interval;
  return (wait * WATCH_STALLED_INTERVALS + ordinary) * 1000;
}

/** Older records lack the paced interval and use the shipped watch default. A future or
 * unreadable instant never proves elapsed time and is not grounds for a restart. */
export function watchCycleStalled(watch: WatchCycleReading, now: Date): boolean {
  if (watch.phase !== 'running') return false;
  if (watch.waitingAtGate === true) return false;
  const last = Date.parse(watch.lastCycleAt ?? watch.startedAt ?? '');
  const gateWait = typeof watch.gateWaitMs === 'number' && Number.isFinite(watch.gateWaitMs) && watch.gateWaitMs > 0
    ? watch.gateWaitMs
    : 0;
  return Number.isFinite(last) && now.getTime() - last - gateWait >= watchCycleLimitMs(watch);
}

export function watchStalledLine(watch: WatchCycleReading, now: Date): string {
  const elapsed = Math.floor((now.getTime() - Date.parse(watch.lastCycleAt ?? watch.startedAt ?? '')) / 1000);
  return `watch: stalled in the daemon; no completed pass for ${elapsed}s (${WATCH_STALLED_INTERVALS} intervals of ${watch.intervalSeconds ?? defaultWatch().interval}s plus ${watch.ordinaryIntervalSeconds ?? defaultWatch().interval}s pass allowance); recovery is due`;
}
