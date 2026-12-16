// Optional diagnostic data never belongs in the daemon's liveness/activation record.
// The 2026-12-16 incident added ~26 KiB per root and exceeded installed readers' 64 KiB cap.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readStateFile } from '../file-write.ts';
import { rename, unlink, writeFile } from '../host/guarded-fs-promises.ts';
import { readFallbackStats } from '../diagnostics/fallback-stats.ts';
import { machineConfigDir } from './paths.ts';
import type { DaemonState } from './state.ts';
import type { DaemonHealth } from './health.ts';

// Same bound as the existing private-state reader. This file is read only by explicit daemon
// status, never by floor, queues, activation or ordinary health. Exceeding it loses stats only.
export const DAEMON_STATS_BYTES = 4 * 1024 * 1024;
export const daemonStatsPath = (home: string): string => join(machineConfigDir(home), 'daemon.stats.json');

export function createFallbackStatsWriter(home: string, log: (line: string) => void) {
  let pending: string | null = null, last: string | null = null, drain: Promise<void> | null = null;
  let error: string | null = null;
  const failed = (why: string) => { if (why !== error) log(`daemon stats unavailable: ${why}`); error = why; };
  return (state: DaemonState): void => {
    const text = JSON.stringify({ format: 1, pid: state.pid, since: state.since,
      roots: state.roots.map(root => ({ root: root.root, fallback: root.chores?.fallback ?? null })) }) + '\n';
    if (Buffer.byteLength(text) > DAEMON_STATS_BYTES) { failed('the diagnostic record exceeds 4 MiB'); return; }
    if (text === last || text === pending) return;
    pending = text;
    if (drain !== null) return;
    drain = (async () => {
      while (pending !== null) {
        const current = pending; pending = null;
        const temporary = `${daemonStatsPath(home)}.${randomBytes(8).toString('hex')}.tmp`;
        try {
          await writeFile(temporary, current, { mode: 0o600, flag: 'wx' });
          await rename(temporary, daemonStatsPath(home)); last = current; error = null;
        } catch { failed('the diagnostic record could not be written'); }
        finally { await unlink(temporary).catch(() => {}); }
      }
    })().finally(() => { drain = null; });
  };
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
