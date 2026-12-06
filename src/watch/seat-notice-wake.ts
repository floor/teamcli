// The hosted watch's event wake for seat notices. A seat's presence record is replaced when its
// CLI reports a change (hooks, native frames). A change to anything but `working` starts the next
// pass now rather than at the end of the watch's interval. The pass still decides everything, and
// a CLI with no presence feed keeps the interval pass as its fallback.
import { closeSync, fstatSync, openSync, readFileSync, readSync, watch, type FSWatcher } from 'node:fs';
import { join, sep } from 'node:path';
import { presencePaths, presenceSessionDir } from '../daemon/presence/spool.ts';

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

/** How much of a seat's presence log is read to find its last turn. */
const TURN_TAIL_BYTES = 16 * 1024;

/**
 * The seat's last finished turn by its CLI's own events: the newest applied line is an idle whose
 * applied line before it, on the same binding, is a working one. A daemon restart writes an idle
 * with no turn before it, so a bare idle is not a turn. Null when the log shows none.
 */
export function lastFinishedTurn(stateDir: string, session: string, seat: string): { from: number; to: number } | null {
  const paths = presencePaths(stateDir, session, seat);
  if (paths === null) return null;
  let text: string;
  try {
    const fd = openSync(paths.log, 'r');
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, TURN_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  // The first row of a cut tail may be partial; JSON.parse drops it below.
  const applied: { state?: unknown; binding?: unknown; observedAt?: unknown }[] = [];
  for (const row of text.split('\n')) {
    try {
      const line = JSON.parse(row) as { applied?: unknown; state?: unknown; binding?: unknown; observedAt?: unknown };
      if (line.applied === true) applied.push(line);
    } catch {
      // A partial or empty row.
    }
  }
  const end = applied[applied.length - 1];
  const start = applied[applied.length - 2];
  if (end?.state !== 'idle' || start?.state !== 'working' || start.binding !== end.binding) return null;
  const from = Date.parse(String(start.observedAt));
  const to = Date.parse(String(end.observedAt));
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? { from, to } : null;
}

/** How often the terminal host's agent list is read for a seat that left work or vanished. */
export const NOTICE_PROBE_MS = 10_000;

export type ProbedSeat = { name: string; status: string };
export type ProbeMemory = { seats: Map<string, { status: string; workingFrom?: number }>; turns: Map<string, { from: number; to: number }> };

export function newProbeMemory(): ProbeMemory {
  return { seats: new Map(), turns: new Map() };
}

/**
 * One reading of the agent list against the last. True when a pass is worth running now: a seat
 * left work, vanished (its CLI exited), or turned blocked (a dialog). A turn seen here is kept for
 * a CLI with no presence feed, whose short turn no pass would otherwise see running. A first
 * reading only learns the list.
 */
export function noteProbe(memory: ProbeMemory, listed: readonly ProbedSeat[], nowMs: number): boolean {
  let wake = false;
  const here = new Set(listed.map((one) => one.name));
  for (const name of memory.seats.keys()) {
    if (here.has(name)) continue;
    memory.seats.delete(name);
    wake = true;
  }
  for (const { name, status } of listed) {
    const before = memory.seats.get(name);
    if (before === undefined) {
      memory.seats.set(name, { status, ...(status === 'working' ? { workingFrom: nowMs } : {}) });
      continue;
    }
    if (status === 'working') {
      memory.seats.set(name, { status, workingFrom: before.workingFrom ?? nowMs });
      continue;
    }
    if (before.workingFrom !== undefined) {
      memory.turns.set(name, { from: before.workingFrom, to: nowMs });
      wake = true;
    }
    if (status === 'blocked' && before.status !== 'blocked') wake = true;
    memory.seats.set(name, { status });
  }
  return wake;
}

const probes = new Map<string, ProbeMemory>();
const probeKey = (stateDir: string, session: string): string => `${stateDir}\0${session}`;

/** The seat's last turn as the agent list saw it, for a CLI with no presence feed. */
export function probedTurn(stateDir: string, session: string, seat: string): { from: number; to: number } | null {
  return probes.get(probeKey(stateDir, session))?.turns.get(seat) ?? null;
}

export function startSeatNoticeWake(input: {
  stateDir: string;
  session: string;
  nudge: () => void;
  now?: () => number;
  /** The terminal host's agent list; absent, only the presence feed wakes the pass. */
  probe?: () => Promise<readonly ProbedSeat[] | null>;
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
  const wakeNow = (): void => {
    const wait = last + NOTICE_WAKE_MIN_MS - now();
    if (wait <= 0) fire();
    else if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        fire();
      }, wait);
      timer.unref?.();
    }
  };
  const onName = (name: string): void => {
    if (!name.endsWith(`${sep}current.json`) || !presenceLeftWorking(join(folder, name))) return;
    wakeNow();
  };
  const opened = (input.watchFolder ?? realWatch)(folder, onName);
  let probeTimer: ReturnType<typeof setInterval> | null = null;
  const key = probeKey(input.stateDir, input.session);
  if (input.probe !== undefined) {
    const read = input.probe;
    const memory = newProbeMemory();
    probes.set(key, memory);
    let reading = false;
    probeTimer = setInterval(() => {
      if (reading) return;
      reading = true;
      void read()
        .then((listed) => { if (listed !== null && noteProbe(memory, listed, now())) wakeNow(); })
        .catch(() => { /* The next tick reads again; the pass is the fallback. */ })
        .finally(() => { reading = false; });
    }, NOTICE_PROBE_MS);
    probeTimer.unref?.();
  }
  return () => {
    if (timer !== null) clearTimeout(timer);
    if (probeTimer !== null) clearInterval(probeTimer);
    probes.delete(key);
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
