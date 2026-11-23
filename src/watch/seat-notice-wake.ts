// The hosted watch's event wake for seat notices. A seat's presence record is replaced when its
// CLI reports a change (hooks, native frames). A change to anything but `working` starts the next
// pass now rather than at the end of the watch's interval. The pass still decides everything, and
// a CLI with no presence feed keeps the interval pass as its fallback.
import { readFileSync, watch, type FSWatcher } from 'node:fs';
import { join, sep } from 'node:path';
import { presenceSessionDir } from '../daemon/presence/spool.ts';

/** At most one wake in this window, so a busy team does not turn into a tight loop of passes. */
export const NOTICE_WAKE_MIN_MS = 3_000;

/** Whether a changed presence file says the seat stopped working. Unreadable: no wake. */
export function presenceLeftWorking(path: string): boolean {
  try {
    const state = (JSON.parse(readFileSync(path, 'utf8')) as { state?: unknown }).state;
    return typeof state === 'string' && state !== 'working';
  } catch {
    return false;
  }
}

export function startSeatNoticeWake(input: {
  stateDir: string;
  session: string;
  nudge: () => void;
  now?: () => number;
  /** Test seam: the folder watch. */
  watchFolder?: (folder: string, onName: (name: string) => void) => { close(): void } | null;
}): () => void {
  const folder = presenceSessionDir(input.stateDir, input.session);
  if (folder === null) return () => {};
  const now = input.now ?? Date.now;
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = (): void => {
    last = now();
    input.nudge();
  };
  const onName = (name: string): void => {
    if (!name.endsWith(`${sep}current.json`) || !presenceLeftWorking(join(folder, name))) return;
    const wait = last + NOTICE_WAKE_MIN_MS - now();
    if (wait <= 0) {
      fire();
    } else if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        fire();
      }, wait);
      timer.unref?.();
    }
  };
  const opened = (input.watchFolder ?? realWatch)(folder, onName);
  return () => {
    if (timer !== null) clearTimeout(timer);
    opened?.close();
  };
}

function realWatch(folder: string, onName: (name: string) => void): { close(): void } | null {
  let watcher: FSWatcher;
  try {
    watcher = watch(folder, { recursive: true }, (_event, name) => {
      if (typeof name === 'string' && name !== '') onName(name);
    });
  } catch {
    return null;
  }
  watcher.on('error', () => {
    try { watcher.close(); } catch { /* already closed */ }
  });
  return { close: () => { try { watcher.close(); } catch { /* already closed */ } } };
}
