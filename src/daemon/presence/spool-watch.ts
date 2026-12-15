import { lstatSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';

export type PresenceSpoolWatch = { close(): void };

/** Push only completed spool arrivals. Ignore our projection/log/ledger writes, so ingest
 * cannot feed itself. The caller retains its existing ingest timer as a lost-event backstop.
 * Watch the presence tree, not the whole state store: mail and history churn are unrelated. */
export function watchPresenceSpool(stateDir: string, arrive: () => void, unavailable: () => void): PresenceSpoolWatch | null {
  let watcher: FSWatcher | null = null;
  let closed = false;
  const folder = join(stateDir, 'presence');
  const attach = (): boolean => {
    try {
      if (!lstatSync(folder).isDirectory()) throw new Error('not a directory');
      const next = watch(folder, { recursive: true }, (_event, file) => {
        if (!closed && file !== null && /^[^/]+\/[^/]+\/spool\/[^/]+\.json$/.test(String(file))) arrive();
      });
      next.on('error', unavailable);
      next.unref();
      watcher?.close();
      watcher = next;
      arrive(); // Also consume any arrival between folder creation and attachment.
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  try {
    if (!attach()) {
      // A new route need not have presence yet. Watch just its parent entry until the first
      // hook creates it; never create a presence store merely because a daemon looked at it.
      watcher = watch(stateDir, (_event, file) => {
        if (!closed && String(file) === 'presence') {
          try { attach(); } catch { unavailable(); }
        }
      });
      watcher.on('error', unavailable);
      watcher.unref();
      attach(); // Close the parent-watch installation race.
    }
    return { close() { closed = true; watcher?.close(); } };
  } catch { watcher?.close(); unavailable(); return null; }
}
