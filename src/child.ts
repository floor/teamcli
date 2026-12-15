import { traceBeatWork } from './diagnostics/beat-work.ts';
// One child process, awaited and bounded: the process side of every async read in the watch.
// Each read gets a deadline of its own (the per-call limit, shortened by the pass's remaining
// budget) and the loop's stop signal, so a read can never outlive the pass it was taken for.
//
// Measured in this worktree (Bun 1.4.2, a scratch probe): `execFile` applies `killSignal` both
// when `timeout` fires and when `signal` aborts; the abort rejects with `code: 'ABORT_ERR'`, the
// timeout with `killed: true` and `signal: 'SIGKILL'`, and a child that traps SIGTERM is gone
// after either. A plain non-zero exit reports `code: <status>` and `killed: false`, which is how
// a refusal is told apart from a kill.
import { execFile } from 'node:child_process';
import { currentChildPool } from './child-pool.ts';

/** The children one owner has started and not yet seen exit. A watch keeps one across its
 *  passes, so a pass can tell whether reads an earlier pass started are still running. */
export type ChildLedger = {
  /** One child started; the returned call marks it ended (calling it again does nothing). */
  start(): () => void;
  /** How many started children have not ended. */
  running(): number;
};

export function childLedger(): ChildLedger {
  let running = 0;
  return {
    start() {
      running += 1;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        running -= 1;
      };
    },
    running: () => running,
  };
}

/** What one awaited child takes: its own kill after `timeoutMs`, the loop's stop, the
 *  environment it runs in (a check command gets PATH and HOME and nothing else), and the ledger
 *  its start and exit are counted in. */
export type ChildOptions = { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; cwd?: string; ledger?: ChildLedger; longPoll?: boolean };

/** The timeout a read gets when its caller names none: the terminal host's own, as before. */
export const DEFAULT_CHILD_TIMEOUT_MS = 10_000;

/** One child, its stdout, or a rejection. Killed with SIGKILL at its deadline or at the stop. */
export function execText(file: string, args: readonly string[], options: ChildOptions = {}): Promise<string> {
  const pool = currentChildPool();
  return pool === undefined ? execUnpooled(file, args, options)
    : pool.run({ ...options, timeoutMs: options.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS },
      bounded => execUnpooled(file, args, bounded));
}

function execUnpooled(file: string, args: readonly string[], options: ChildOptions): Promise<string> {
  const run = () => new Promise<string>((resolve, reject) => {
    // Counted from the start until the child has exited (or never started): the exit, not the
    // answer, is what ends it in the ledger.
    const ended = options.ledger?.start();
    const child = execFile(file, [...args], {
      encoding: 'utf8',
      timeout: options.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    }, (error, stdout, stderr) => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) ended?.();
      if (error === null) {
        resolve(stdout);
        return;
      }
      // Status-wait reads need the same exit text their parser previously received from spawn.
      // Keep it on the rejection rather than resolving an unfinished or failed read.
      Object.assign(error, { stdout, stderr });
      // An abort answers this callback as soon as the kill is sent, while the child is still a
      // zombie (measured, Bun 1.4.5: `ps` showed state Z at the callback, gone 50 ms later). The
      // read settles only once the child has exited and been reaped, so no caller moves on while
      // the process it started is still in the table. A deadline kill already answers after exit.
      if (wasAborted(error) && child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        child.once('exit', () => reject(error));
        child.kill('SIGKILL');
        return;
      }
      reject(error);
    });
    if (ended !== undefined) child.once('exit', ended);
  });
  return file === 'herdr' ? traceBeatWork('terminal-host read (wall)', run) : run();
}

/** A child whose deadline fired: killed with the signal above, whatever it traps. */
export function wasKilled(error: unknown): boolean {
  return (error as { killed?: unknown } | null)?.killed === true;
}

/** A child the loop's stop aborted. It is not a refusal, and a read is never retried past it. */
export function wasAborted(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ABORT_ERR';
}

/** The timeout a synchronous child gets: `defaultMs`, or a narrower `TEAM_SYNC_CHILD_TIMEOUT_MS`
 *  (floored at 50 ms and never above `defaultMs`) when a sleeping-stub test narrows the ceiling. */
export function syncChildTimeout(defaultMs: number): number {
  const raw = process.env.TEAM_SYNC_CHILD_TIMEOUT_MS;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return Math.min(defaultMs, Math.max(50, parsed));
  }
  return defaultMs;
}
