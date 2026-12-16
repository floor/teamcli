// Optional diagnostic data never belongs in the daemon's liveness/activation record.
// The 2026-12-16 incident added ~26 KiB per root and exceeded installed readers' 64 KiB cap.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readStateFile } from '../file-write.ts';
import { rename, unlink, writeFile } from '../host/guarded-fs-promises.ts';
import { readFallbackStats } from '../diagnostics/fallback-stats.ts';
import { machineConfigDir } from './paths.ts';
import type { DaemonChoresState, DaemonState } from './state.ts';
import type { DaemonHealth } from './health.ts';

// Same bound as the existing private-state reader. This file is read only by explicit daemon
// status, never by floor, queues, activation or ordinary health. Exceeding it loses stats only.
export const DAEMON_STATS_BYTES = 4 * 1024 * 1024;
export const daemonStatsPath = (home: string): string => join(machineConfigDir(home), 'daemon.stats.json');

type StatsSnapshot = { format: 1; pid: number; since: string;
  roots: Array<{ root: string; fallback: NonNullable<DaemonChoresState['fallback']> | null }> };
type StatsGeneration = { snapshot: StatsSnapshot; text: string };
export type FallbackStatsWriter = ((state: DaemonState) => void) & { flush(): Promise<void> };

function unchanged(snapshot: StatsSnapshot, state: DaemonState): boolean {
  return snapshot.pid === state.pid && snapshot.since === state.since && snapshot.roots.length === state.roots.length
    && snapshot.roots.every((row, i) => row.root === state.roots[i]!.root
      && row.fallback === (state.roots[i]!.chores?.fallback ?? null));
}

export function createFallbackStatsWriter(home: string, log: (line: string) => void): FallbackStatsWriter {
  let desired: StatsGeneration | null = null, inFlight: StatsGeneration | null = null;
  let committed: StatsGeneration | null = null, failedGeneration: StatsGeneration | null = null;
  let drain: Promise<void> | null = null;
  let error: string | null = null;
  const failed = (why: string) => { if (why !== error) log(`daemon stats unavailable: ${why}`); error = why; };
  const startDrain = (): void => {
    if (drain !== null || inFlight !== null || desired === null || desired === committed || desired === failedGeneration) return;
    drain = (async () => {
      while (desired !== null && desired !== committed && desired !== failedGeneration) {
        const current = desired;
        // Compare with committed text only after the previous write has settled. Otherwise
        // committed A -> writing B -> desired A could discard A and leave B installed.
        if (current.text === committed?.text) { committed = current; continue; }
        inFlight = current;
        const temporary = `${daemonStatsPath(home)}.${randomBytes(8).toString('hex')}.tmp`;
        try {
          await writeFile(temporary, current.text, { mode: 0o600, flag: 'wx' });
          await rename(temporary, daemonStatsPath(home)); committed = current; error = null; failedGeneration = null;
        } catch { failedGeneration = current; failed('the diagnostic record could not be written'); }
        finally { await unlink(temporary).catch(() => {}); inFlight = null; }
      }
    })().finally(() => {
      drain = null;
      // A call may arrive after the loop's final synchronous comparison but before this
      // continuation. Drain its newer generation too; a failed generation waits for a retry.
      startDrain();
    });
  };
  const write = (state: DaemonState): void => {
    // The supervisor replaces each validated fallback pair on a child stats/pass frame; it
    // never mutates one in place. Its outer status rows are rebuilt every beat. Compare only
    // the serialized identities before projecting/stringifying the otherwise unchanged data.
    if (desired === null || !unchanged(desired.snapshot, state)) {
      const snapshot: StatsSnapshot = { format: 1, pid: state.pid, since: state.since,
        roots: state.roots.map(root => ({ root: root.root, fallback: root.chores?.fallback ?? null })) };
      const text = JSON.stringify(snapshot) + '\n';
      if (Buffer.byteLength(text) > DAEMON_STATS_BYTES) { failed('the diagnostic record exceeds 4 MiB'); return; }
      desired = { snapshot, text };
    }
    failedGeneration = null; // An unchanged call after a failed install must still retry it.
    startDrain();
  };
  return Object.assign(write, { async flush(): Promise<void> {
    while (drain !== null) await drain;
  } });
}

/** A diagnostic can decorate an already proven live epoch, never prove one itself. Unknown
 * fields are ignored; missing, oversized, malformed or predecessor data affects only stats. */
export function withFallbackStats(home: string, health: DaemonHealth): DaemonHealth {
  let rows: Map<string, unknown> | null = null;
  try {
    const text = readStateFile(daemonStatsPath(home), DAEMON_STATS_BYTES, machineConfigDir(home));
    const raw = text === null ? null : JSON.parse(text);
    if (raw?.format === 1 && raw.pid === health.pid && raw.since === health.since && Array.isArray(raw.roots)) {
      rows = new Map(raw.roots.filter((row: unknown) => row !== null && typeof row === 'object'
        && typeof (row as { root?: unknown }).root === 'string').map((row: { root: string; fallback?: unknown }) => [row.root, row.fallback]));
    }
  } catch { /* Optional display data; health and actors remain untouched. */ }
  return { ...health, roots: health.roots.map(root => {
    if (root.chores === undefined) return root;
    const raw = rows?.get(root.root) as { last?: unknown; slowest?: unknown } | undefined;
    const last = readFallbackStats(raw?.last), slowest = readFallbackStats(raw?.slowest);
    return { ...root, chores: { ...root.chores, ...(last !== null && slowest !== null
      ? { fallback: { last, slowest }, fallbackError: null }
      : { fallback: null, fallbackError: 'stats unavailable' }) } };
  }) };
}
