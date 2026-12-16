import { existsSync, lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { join, sep } from 'node:path';
import { STATE_FILE } from '../../state.ts';

export type PresenceSpoolWatch = { close(): void };

export type PresenceSpoolCallbacks = {
  /** Called on completed spool or status-spool arrivals, or first-seen subdir creation. */
  onSpool(): void;
  /** Called (debounced) when `<stateDir>/state.json` changes (binding/endpoint updates). */
  onState?(): void;
  /** Called (debounced) when `<stateDir>/send-history.jsonl` changes (held-frame look schedule). */
  onHistory?(): void;
};

const SPOOL_OR_STATUS_FILE = /^[^/]+\/[^/]+\/(?:spool|status-spool)\/[^/]+\.json$/;
const WATCH_DEBOUNCE_MS = 25;

/** Push completed presence spool and status-spool arrivals, plus non-recursive `state.json` and
 *  `send-history.jsonl` updates on `<stateDir>`. Ignores projection/log/ledger/marker writes so
 *  ingest cannot feed itself. Tracks first-seen session/seat/spool subdirectories to close the
 *  Linux recursive `inotify` mkdir race without self-retriggering on steady-state writes. */
export function watchPresenceSpool(
  stateDir: string,
  arriveOrCallbacks: (() => void) | PresenceSpoolCallbacks,
  unavailable: () => void,
): PresenceSpoolWatch | null {
  const callbacks: PresenceSpoolCallbacks = typeof arriveOrCallbacks === 'function'
    ? { onSpool: arriveOrCallbacks }
    : arriveOrCallbacks;
  let presenceWatcher: FSWatcher | null = null;
  let stateDirWatcher: FSWatcher | null = null;
  let stateTimer: ReturnType<typeof setTimeout> | null = null;
  let historyTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const knownDirs = new Set<string>();
  const folder = join(stateDir, 'presence');

  const scheduleDebounced = (
    current: ReturnType<typeof setTimeout> | null,
    set: (timer: ReturnType<typeof setTimeout> | null) => void,
    fn: (() => void) | undefined,
  ): void => {
    if (closed || fn === undefined) return;
    if (current !== null) clearTimeout(current);
    const timer = setTimeout(() => {
      set(null);
      if (!closed) fn();
    }, WATCH_DEBOUNCE_MS);
    timer.unref?.();
    set(timer);
  };

  const populateKnownDirs = (): void => {
    knownDirs.clear();
    try {
      for (const session of readdirSync(folder)) {
        const sessionPath = join(folder, session);
        try {
          if (!lstatSync(sessionPath).isDirectory()) continue;
        } catch { continue; }
        knownDirs.add(session);
        for (const seat of readdirSync(sessionPath)) {
          const seatPath = join(sessionPath, seat);
          try {
            if (!lstatSync(seatPath).isDirectory()) continue;
          } catch { continue; }
          knownDirs.add(`${session}/${seat}`);
          if (existsSync(join(seatPath, 'spool'))) knownDirs.add(`${session}/${seat}/spool`);
          if (existsSync(join(seatPath, 'status-spool'))) knownDirs.add(`${session}/${seat}/status-spool`);
        }
      }
    } catch { /* best-effort seed */ }
  };

  const handlePresenceEvent = (file: string | Buffer | null): void => {
    if (closed) return;
    if (file === null) {
      callbacks.onSpool();
      return;
    }
    const normalized = String(file).split(sep).join('/');
    if (SPOOL_OR_STATUS_FILE.test(normalized)) {
      if (existsSync(join(folder, normalized))) callbacks.onSpool();
      return;
    }
    // First-seen session, seat, spool, or status-spool directory creation closes the Linux
    // recursive inotify mkdir race without self-retriggering on projection/marker/log writes.
    const parts = normalized.split('/');
    if (parts.length === 1 || parts.length === 2 || (parts.length === 3 && (parts[2] === 'spool' || parts[2] === 'status-spool'))) {
      const full = join(folder, normalized);
      let isDir = false;
      try { isDir = lstatSync(full).isDirectory(); } catch { isDir = false; }
      if (!isDir) {
        knownDirs.delete(normalized);
        return;
      }
      if (knownDirs.has(normalized)) return;
      knownDirs.add(normalized);
      callbacks.onSpool();
    }
  };

  const attachPresence = (notifyOnAttach: boolean): boolean => {
    if (closed || presenceWatcher !== null) return presenceWatcher !== null;
    try {
      if (!lstatSync(folder).isDirectory()) throw new Error('not a directory');
      populateKnownDirs();
      const next = watch(folder, { recursive: true }, (_event, file) => handlePresenceEvent(file));
      next.on('error', () => {
        if (presenceWatcher !== next) return;
        presenceWatcher = null;
        try { next.close(); } catch { /* ignore */ }
        if (!closed && existsSync(folder)) unavailable();
      });
      next.unref();
      presenceWatcher = next;
      if (notifyOnAttach) callbacks.onSpool(); // Consume any arrival between folder creation and attachment.
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };

  try {
    const attached = attachPresence(true);
    // One non-recursive watcher on `<stateDir>` handles three narrow events:
    //   1. `presence` directory creation when it did not exist at start;
    //   2. `state.json` updates (binding/endpoint changes);
    //   3. `send-history.jsonl` updates (held-frame dialog checks).
    // Never recursive: mail folders and bus logs live under other subdirectories.
    stateDirWatcher = watch(stateDir, (_event, file) => {
      if (closed) return;
      const name = file === null ? null : String(file);
      if ((name === null || name === 'presence') && presenceWatcher === null) {
        try { attachPresence(true); } catch { unavailable(); }
      }
      if (name === null || name === STATE_FILE) {
        scheduleDebounced(stateTimer, (t) => { stateTimer = t; }, callbacks.onState);
      }
      if (name === null || name === 'send-history.jsonl') {
        scheduleDebounced(historyTimer, (t) => { historyTimer = t; }, callbacks.onHistory);
      }
    });
    stateDirWatcher.on('error', unavailable);
    stateDirWatcher.unref();
    if (!attached) attachPresence(true); // Close the parent-watch installation race.
    return {
      close() {
        closed = true;
        if (stateTimer !== null) { clearTimeout(stateTimer); stateTimer = null; }
        if (historyTimer !== null) { clearTimeout(historyTimer); historyTimer = null; }
        try { presenceWatcher?.close(); } catch { /* ignore */ }
        try { stateDirWatcher?.close(); } catch { /* ignore */ }
        presenceWatcher = null;
        stateDirWatcher = null;
        knownDirs.clear();
      },
    };
  } catch {
    try { (presenceWatcher as FSWatcher | null)?.close(); } catch { /* ignore */ }
    try { (stateDirWatcher as FSWatcher | null)?.close(); } catch { /* ignore */ }
    unavailable();
    return null;
  }
}
