// Machine-scoped marker for planned daemon restarts (`team daemon restart` and `team daemon
// install`). Written atomically before the service manager stops/reloads the daemon and cleared
// once the restarted daemon answers its health probe (or fails to start). The activation floor
// check honours this marker only within its bounded window so a slow planned restart does not
// roll active queue roots back to dark, while unplanned crashes, expired markers and non-daemon
// legacy actors still trip rollback.
import { closeSync, constants, fstatSync, readFileSync, unlinkSync } from 'node:fs';
import { chmodSync, mkdirSync, openSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { daemonPlannedRestartPath, machineConfigDir } from './paths.ts';

/**
 * Maximum grace window honoured by the floor check for one planned daemon restart: 3 minutes.
 *
 * Source: `COLD_START_WAIT_MS` in `src/commands/daemon.ts` (~87.75 s for multi-checkout cold
 * starts under load) plus `UNREADABLE_ACTORS_ROLLBACK_MS` in `src/queue/floor.ts` (90 s, two
 * 60 s floor passes) = 177.75 s -> 180 s. Readers always clamp `until` to `at + this bound`.
 */
export const PLANNED_RESTART_GRACE_MS = 180_000;

/** Maximum allowed forward clock skew on `at` before a marker is rejected as malformed. */
const MAX_FUTURE_SKEW_MS = 60_000;

export type PlannedRestartReason = 'restart' | 'install';

export type PlannedDaemonRestart = {
  v: 1;
  at: string;
  until: string;
  reason: PlannedRestartReason;
  pid: number;
};

/** Writes the bounded planned-restart marker atomically (mode 0600). Best-effort: never throws. */
export function writePlannedDaemonRestart(
  home: string,
  reason: PlannedRestartReason,
  now: Date = new Date(),
): void {
  try {
    const dir = machineConfigDir(home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const target = daemonPlannedRestartPath(home);
    const tmp = `${target}.${String(process.pid)}.${String(now.getTime())}.tmp`;
    const record: PlannedDaemonRestart = {
      v: 1,
      at: now.toISOString(),
      until: new Date(now.getTime() + PLANNED_RESTART_GRACE_MS).toISOString(),
      reason,
      pid: process.pid,
    };
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch {
    // Best-effort: a marker write fault must never prevent a planned restart or install.
  }
}

/** Removes the planned-restart marker if present. Best-effort: ignores ENOENT and faults. */
export function clearPlannedDaemonRestart(home: string): void {
  try {
    unlinkSync(daemonPlannedRestartPath(home));
  } catch {
    // Already absent or unreadable.
  }
}

/**
 * Reads an active planned-restart marker for `home` at `nowMs`, or null if absent, unreadable,
 * malformed, owned by another user, future-skewed, or expired. `until` is always clamped to
 * `at + PLANNED_RESTART_GRACE_MS` so a forged or stale file can never hold the floor open.
 */
export function readPlannedDaemonRestart(
  home: string,
  nowMs: number = Date.now(),
): PlannedDaemonRestart | null {
  const path = daemonPlannedRestartPath(home);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return null;
    if (process.getuid && stat.uid !== process.getuid()) return null;
    const raw = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.v !== 1) return null;
    if (raw.reason !== 'restart' && raw.reason !== 'install') return null;
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    if (typeof raw.at !== 'string' || typeof raw.until !== 'string') return null;
    const atMs = Date.parse(raw.at);
    const untilMs = Date.parse(raw.until);
    if (!Number.isFinite(atMs) || !Number.isFinite(untilMs)) return null;
    if (atMs > nowMs + MAX_FUTURE_SKEW_MS) return null;
    const effectiveUntil = Math.min(untilMs, atMs + PLANNED_RESTART_GRACE_MS);
    if (nowMs >= effectiveUntil) return null;
    return {
      v: 1,
      at: raw.at,
      until: raw.until,
      reason: raw.reason,
      pid: raw.pid,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Whether a bounded planned daemon restart grace window is currently active for `home`. */
export function plannedRestartGraceActive(home: string, nowMs: number = Date.now()): boolean {
  return readPlannedDaemonRestart(home, nowMs) !== null;
}
