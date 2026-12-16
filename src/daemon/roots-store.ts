// Per-root hosting status rows live in their own bounded, epoch-checked companion file so the
// core liveness/activation record (`daemon.json`) stays fixed-size regardless of root count.
// Missing, corrupt, oversized, or predecessor-epoch data here affects only per-root status,
// never daemon liveness or queue floor actors.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readStateFile } from '../file-write.ts';
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { chmod, mkdir, rename, unlink, writeFile } from '../host/guarded-fs-promises.ts';
import { machineConfigDir } from './paths.ts';
import type { DaemonRootState, DaemonState } from './state.ts';

// Same 4 MiB bound as `daemon.stats.json`: holds thousands of hosted roots while remaining
// strictly bounded against runaway writes or reads.
export const DAEMON_ROOTS_BYTES = 4 * 1024 * 1024;
export const daemonRootsPath = (home: string): string => join(machineConfigDir(home), 'daemon.roots.json');

function stripRootStats(roots: readonly DaemonRootState[]): DaemonRootState[] {
  return roots.map((root) => {
    if (root.chores === undefined) return root;
    const { fallback: _fallback, fallbackError: _fallbackError, ...chores } = root.chores;
    return { ...root, chores };
  });
}

export function serializeDaemonRoots(state: DaemonState): string {
  return `${JSON.stringify({
    format: 1,
    pid: state.pid,
    since: state.since,
    roots: stripRootStats(state.roots),
  })}\n`;
}

/** Synchronous atomic companion write used by `writeDaemonState`. Fails softly past 4 MiB so
 *  the fixed-size core `daemon.json` never stops updating. */
export function writeDaemonRootsSync(home: string, state: DaemonState): void {
  const text = serializeDaemonRoots(state);
  if (Buffer.byteLength(text) > DAEMON_ROOTS_BYTES) return;
  const dir = machineConfigDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = daemonRootsPath(home);
  const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } catch {
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
}

export type DaemonRootsWriter = {
  write(state: DaemonState): Promise<void>;
  flush(): Promise<void>;
};

/** Serialized off-loop atomic writer for `daemon.roots.json`, mirroring `createFallbackStatsWriter`. */
export function createDaemonRootsWriter(home: string, log: (line: string) => void): DaemonRootsWriter {
  let pending: string | null = null;
  let writing: string | null = null;
  let last: string | null = null;
  let drain: Promise<void> | null = null;
  let error: string | null = null;
  const failed = (why: string): void => {
    if (why !== error) log(`daemon roots unavailable: ${why}`);
    error = why;
  };
  return {
    write(state: DaemonState): Promise<void> {
      const text = serializeDaemonRoots(state);
      if (Buffer.byteLength(text) > DAEMON_ROOTS_BYTES) {
        failed('the daemon roots record exceeds 4 MiB');
        return drain ?? Promise.resolve();
      }
      if (text === last || text === writing || text === pending) {
        return drain ?? Promise.resolve();
      }
      pending = text;
      if (drain === null) {
        drain = (async (): Promise<void> => {
          const dir = machineConfigDir(home);
          while (pending !== null) {
            const current = pending;
            pending = null;
            writing = current;
            const path = daemonRootsPath(home);
            const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
            try {
              await mkdir(dir, { recursive: true, mode: 0o700 });
              await chmod(dir, 0o700);
              await writeFile(temporary, current, { mode: 0o600, flag: 'wx' });
              await chmod(temporary, 0o600);
              await rename(temporary, path);
              await chmod(path, 0o600);
              last = current;
              error = null;
            } catch {
              failed('the daemon roots record could not be written');
            } finally {
              writing = null;
              await unlink(temporary).catch(() => {});
            }
          }
        })().finally(() => {
          drain = null;
        });
      }
      return drain;
    },
    async flush(): Promise<void> {
      while (drain !== null) await drain;
    },
  };
}

/** Reads `daemon.roots.json` only when bounded, regular (nofollow), and matching the live daemon's
 *  `(pid, since)` epoch. Any absence, corruption, oversize, or epoch mismatch returns null. */
export function readDaemonRoots(
  home: string,
  expectedPid: number,
  expectedSince: string,
  parseRoots: (raw: unknown) => DaemonRootState[] | null,
): DaemonRootState[] | null {
  try {
    const text = readStateFile(daemonRootsPath(home), DAEMON_ROOTS_BYTES, machineConfigDir(home));
    if (text === null) return null;
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.format !== 1 || raw.pid !== expectedPid || raw.since !== expectedSince) return null;
    if (!Array.isArray(raw.roots)) return null;
    return parseRoots(raw.roots);
  } catch {
    return null;
  }
}
