import { hostedCommit } from '../host/request-scope.ts';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, readFileSync } from 'node:fs';
import { fchmodSync, linkSync, openSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { makeOwnFolder } from '../own-folder.ts';
import { join } from 'node:path';
import { processStartOf } from '../watch/pane.ts';

/**
 * One exclusive lock per session and seat, so `answer` and the launch that resumes the
 * same seat cannot both act. The lock is `<state dir>/seat-locks/<session>/<seat>`, and
 * it holds an owner token, `<pid> <nonce> <startedAtMs>`: the taker's pid, a nonce, and
 * the instant its process started, in epoch milliseconds. The start is omitted only when
 * it cannot be read, and a token written before locks recorded it has just the first two.
 *
 * Acquisition is one atomic step whose content is already complete: the token is written
 * into a private temp file, then `link`ed onto the lock path. `link` either creates the
 * name or fails with `EEXIST`, so any process that can see the lock path reads the whole
 * token — there is no instant at which the lock exists and is empty, which is the window
 * the open-then-write lock had (a second taker read the empty file as pid 0, renamed it
 * away and took a fresh one, and the first taker then wrote into its unlinked inode and
 * proceeded). A lock whose token cannot be read or parsed is **held**: it is never renamed
 * or removed, so a corrupt lock refuses callers instead of admitting two.
 *
 * A live pid is not proof of ownership: after a reboot the OS hands the same numbers to
 * unrelated processes. A token that records its writer's start is held only while the
 * process at its pid started when the token says, and is stale when that process started
 * at any other time. A token that records no start has nothing to compare, so a live pid
 * at it keeps it held and only a dead pid shows it is not its writer's: such a token was
 * written before locks recorded a start. Every token written now records one, because the
 * taker's own start is taken from the process itself and never from a process-table read,
 * so writing a token cannot fail to record it; the boot after that build is judged by the
 * start rule alone. A live pid whose start cannot be read is held: it cannot be shown to
 * be another process.
 *
 * A stale lock is taken over by the taker that wins a second, exclusive `link` on
 * `<path>.steal`. The claim serialises the takeover's read-check-unlink-publish sequence:
 * without it, two takers can both read the stale token, the faster one removes it and
 * publishes, and the slower one then removes the fresh lock (its re-read is not atomic
 * with its unlink) and publishes its own, leaving two holders. Only the claim's holder may
 * remove the lock path, and only when the token still reads exactly the same as when it
 * was judged stale; if another taker published in the meantime, the claim holder leaves
 * that lock alone and is refused. A claim left by a crashed taker is judged by the same
 * rule and dropped by the next taker. Release compares the whole token, so it can only
 * remove a lock this process published.
 *
 * The steps are injectable so a test can stop a taker between any two of them and run
 * another taker in that instant, deterministically.
 */
export function seatLockPath(dir: string, session: string, seat: string): string {
  return join(dir, 'seat-locks', session, seat);
}

export type LockSteps = {
  /** Creates the session's lock folder. */
  prepare(folder: string): void;
  /** Writes `token` in full to a private temp path beside `target` and returns that path. */
  stage(target: string, token: string): string;
  /** Publishes `from` at `to` in one step; throws `EEXIST` when `to` exists. */
  publish(from: string, to: string): void;
  /** The text at `path`, or null when it is absent or cannot be read. */
  read(path: string): string | null;
  /** Whether `path` exists, even when it cannot be read. */
  exists(path: string): boolean;
  /** Best-effort removal. */
  drop(path: string): void;
  /** Whether a pid names a live process; `EPERM` counts as live. */
  alive(pid: number): boolean;
  /** The instant the process at `pid` started, in epoch milliseconds, as the process table
   *  records it; null when it can't be read. Never asked for the taker's own pid: that start
   *  is a fact of this process, which `ownStart` gives. */
  startOf(pid: number): number | null;
  /** The taker's own start instant, in epoch milliseconds, from the process itself: always
   *  known, because it never depends on a process-table read that could fail. */
  ownStart(): number;
  pid(): number;
  nonce(): string;
  /** The current time in milliseconds. */
  now(): number;
  /** Blocks this thread for about `ms` milliseconds. */
  sleep(ms: number): void;
};

export const lockSteps: LockSteps = {
  prepare: (folder) => {
    makeOwnFolder(folder);
  },
  stage: (target, token) => {
    const path = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      fchmodSync(fd, 0o600);
      const buffer = Buffer.from(`${token}\n`, 'utf8');
      for (let wrote = 0; wrote < buffer.length;) {
        wrote += writeSync(fd, buffer, wrote, buffer.length - wrote);
      }
    } finally {
      closeSync(fd);
    }
    return path;
  },
  publish: (from, to) => {
    linkSync(from, to);
  },
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  exists: (path) => {
    try {
      accessSync(path);
      return true;
    } catch {
      return false;
    }
  },
  drop: (path) => {
    try {
      unlinkSync(path);
    } catch {
      // Already gone, or never there.
    }
  },
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  startOf: (pid) => processStartOf(pid),
  // The runtime fixed this instant before any of this code ran: the origin of the process's own
  // monotonic clock, in epoch milliseconds. It is not read from the process table, so it cannot
  // fail; `Date.now() - process.uptime()` names the same instant but its wall-clock half moves
  // if the clock steps, while the time origin is fixed once.
  ownStart: () => Math.round(performance.timeOrigin),
  pid: () => process.pid,
  nonce: () => randomBytes(6).toString('hex'),
  now: () => Date.now(),
  sleep: (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

/** How far a live process's start may sit from the instant a token records. The start line is
 *  read at one-second resolution, so two readings of one process can be a rounding apart. */
const START_TOLERANCE_MS = 2_000;

type Owner = { pid: number; token: string; startedAt: number | null };

/** The owner a lock's text names, or null for anything that is not one complete token. A token
 *  from before starts were recorded has no third field, and its start reads as null. */
function parseToken(text: string | null): Owner | null {
  if (text === null) return null;
  const token = text.trim();
  const match = /^([1-9]\d*) ([0-9a-f]+)(?: (\d+))?$/.exec(token);
  if (!match) return null;
  return { pid: Number(match[1]), token, startedAt: match[3] === undefined ? null : Number(match[3]) };
}

/**
 * Whether a token still names the process that wrote it. `stillHeld` decides a lock's take-over
 * and a claim's, by the rule in the module comment: a dead pid is stale; a recorded start must
 * match the live process's; a start-less token stays held while its pid is alive; and a fact that
 * cannot be read leaves the lock held, never taken for a stale one.
 */
function stillHeld(owner: Owner, steps: LockSteps): boolean {
  if (!steps.alive(owner.pid)) return false;
  if (owner.startedAt === null) return true;
  // A token naming this very process is judged by the start this process knows of itself: the
  // table has nothing to say about it that its own fact does not say better.
  const live = owner.pid === steps.pid() ? steps.ownStart() : steps.startOf(owner.pid);
  return live === null || Math.abs(live - owner.startedAt) <= START_TOLERANCE_MS;
}

/** The lock's live-holder arm: whose it is, and the start the token records. */
export type LockHolder = { held: number; startedAt: number | null };

export type SeatLock = { release(): void } | LockHolder;

/** How long a taker is willing to wait for a live holder, and how long each wait step is. */
export type LockBudget = {
  /** 0, the default, refuses at the first sight of a live holder. */
  waitMs?: number;
  pollMs?: number;
};

/**
 * Takes the lock, or reports the live holder it found: the pid and the start the token records,
 * or pid -1 for a lock that cannot be read or parsed (held, never taken over).
 *
 * With a budget, a live holder is polled until the deadline and the taker publishes its
 * already-staged token again after each sleep, so the wait adds no window before the
 * lock's one atomic step. A budget of 0 — every caller but reply's target seat — keeps
 * the old behaviour: one refusal, no sleep. An unreadable lock is held at once whatever
 * the budget, because waiting cannot make a corrupt lock legible.
 */
export function acquireSeatLock(
  dir: string,
  session: string,
  seat: string,
  overrides?: Partial<LockSteps>,
  budget: LockBudget = {},
): SeatLock {
  // Taking the lock creates folders, stages a token and may clear a stale lock: an effect.
  hostedCommit('seat lock');
  return acquireLockAt(seatLockPath(dir, session, seat), join(dir, 'seat-locks', session), overrides, budget);
}

/**
 * The same lock at any path: the seat lock above, and the receiver's queue lock
 * (src/queue/append.ts). `folder` is created first; the token, the stale-holder rule and the
 * takeover are the seat lock's own, unchanged.
 */
export function acquireLockAt(
  path: string,
  folder: string,
  overrides?: Partial<LockSteps>,
  budget: LockBudget = {},
): SeatLock {
  hostedCommit('file lock');
  const steps: LockSteps = { ...lockSteps, ...overrides };
  const claimPath = `${path}.steal`;
  steps.prepare(folder);
  const pid = steps.pid();
  const startedAt = Math.round(steps.ownStart());
  const token = `${pid} ${steps.nonce()} ${String(startedAt)}`;
  const mine = steps.stage(path, token);
  const waitMs = budget.waitMs ?? 0;
  const pollMs = Math.max(1, budget.pollMs ?? 25);
  const deadline = steps.now() + waitMs;

  const done = (): SeatLock => ({
    release: () => {
      if (parseToken(steps.read(path))?.token === token) steps.drop(path);
      steps.drop(mine);
    },
  });
  const held = (holderPid = -1, holderStart: number | null = null): SeatLock => {
    steps.drop(mine);
    return { held: holderPid, startedAt: holderStart };
  };

  let races = 0;
  for (;;) {
    try {
      steps.publish(mine, path);
      steps.drop(mine);
      return done();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const text = steps.read(path);
    if (text === null) {
      // Unreadable is held, never stale; gone means the name is free again.
      if (steps.exists(path)) return held();
      if (++races >= 8) return held();
      continue;
    }
    const owner = parseToken(text);
    if (!owner) return held();
    if (stillHeld(owner, steps)) {
      if (waitMs <= 0) return held(owner.pid, owner.startedAt);
      const at = steps.now();
      if (at >= deadline) return held(owner.pid, owner.startedAt);
      steps.sleep(Math.min(pollMs, deadline - at));
      continue;
    }
    if (!claim(claimPath, token, steps)) return held();
    try {
      const current = steps.read(path);
      if (current === null ? steps.exists(path) : current.trim() !== owner.token) {
        // The lock changed under the claim: someone else owns it now. Leave it.
        return held();
      }
      steps.drop(path);
      try {
        steps.publish(mine, path);
        steps.drop(mine);
        return done();
      } catch {
        // Another taker published in the free window; it owns the lock.
        return held();
      }
    } finally {
      steps.drop(claimPath);
    }
  }
}

/**
 * Whether a lock is held right now, read without taking it: its holder, or null when no live
 * holder keeps it. A caller that must not wait on a lock — the send fast path, deciding whether
 * to walk the socket or the typed path — asks this rather than asking whether the lock's file
 * exists: a file a dead or replaced process left behind holds nothing.
 */
export function seatLockHolder(dir: string, session: string, seat: string, overrides?: Partial<LockSteps>): LockHolder | null {
  const steps: LockSteps = { ...lockSteps, ...overrides };
  const path = seatLockPath(dir, session, seat);
  const text = steps.read(path);
  if (text === null) return steps.exists(path) ? { held: -1, startedAt: null } : null;
  const owner = parseToken(text);
  if (!owner) return { held: -1, startedAt: null };
  return stillHeld(owner, steps) ? { held: owner.pid, startedAt: owner.startedAt } : null;
}

/**
 * How a refusal names a lock's holder: the pid and, when the token records one, its start time —
 * the two facts that tell a live holder from a pid the OS has handed to another process. A token
 * written before starts were recorded names its pid and says the start is missing, so a reader
 * can tell it apart from a live holder whose start is recorded. An unreadable lock names neither.
 */
export function holderText(lock: LockHolder): string {
  if (lock.held === -1) return 'an unreadable lock';
  return lock.startedAt === null
    ? `pid ${String(lock.held)}, no start time recorded`
    : `pid ${String(lock.held)}, started ${new Date(lock.startedAt).toISOString()}`;
}

/** Wins the right to take over one stale lock, or loses to a taker that already has it. */
function claim(claimPath: string, token: string, steps: LockSteps): boolean {
  const text = steps.read(claimPath);
  if (text !== null) {
    const owner = parseToken(text);
    if (owner && stillHeld(owner, steps)) return false;
    steps.drop(claimPath);
  } else if (steps.exists(claimPath)) {
    steps.drop(claimPath);
  }
  const mine = steps.stage(claimPath, token);
  try {
    steps.publish(mine, claimPath);
    return true;
  } catch {
    return false;
  } finally {
    steps.drop(mine);
  }
}
