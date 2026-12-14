// A child heartbeat proves the process, never its watch's completed passes. Readers and
// recovery use the same clock and bound, including the pace the last pass actually chose.
import { defaultWatch } from '../file/sections/watch.ts';
import type { HostedWatchState } from './hosted.ts';

/** Older health readers can carry only the registration; no clock means no proved stall. */
export type WatchCycleReading = { phase: string; lastCycleAt?: string | null; startedAt?: string; intervalSeconds?: number };

/** Decision: tolerate two missed pass intervals; at the third, report and recover the watch.
 * This is a cycle deadline, not the existing startup or child-heartbeat deadline. */
export const WATCH_STALLED_INTERVALS = 3;

export function watchCycleLimitMs(watch: Pick<HostedWatchState, 'intervalSeconds'>): number {
  return (watch.intervalSeconds ?? defaultWatch().interval) * 1000 * WATCH_STALLED_INTERVALS;
}

/** Older records lack the paced interval and use the shipped watch default. A future or
 * unreadable instant never proves elapsed time and is not grounds for a restart. */
export function watchCycleStalled(watch: WatchCycleReading, now: Date): boolean {
  if (watch.phase !== 'running') return false;
  const last = Date.parse(watch.lastCycleAt ?? watch.startedAt ?? '');
  return Number.isFinite(last) && now.getTime() - last >= watchCycleLimitMs(watch);
}

export function watchStalledLine(watch: WatchCycleReading, now: Date): string {
  const elapsed = Math.floor((now.getTime() - Date.parse(watch.lastCycleAt ?? watch.startedAt ?? '')) / 1000);
  return `watch: stalled in the daemon; no completed pass for ${elapsed}s (${WATCH_STALLED_INTERVALS} intervals of ${watch.intervalSeconds ?? defaultWatch().interval}s); recovery is due`;
}
