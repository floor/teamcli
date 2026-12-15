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

/** What one awaited child takes: its own kill after `timeoutMs`, the loop's stop, and the
 *  environment it runs in (a check command gets PATH and HOME and nothing else). */
export type ChildOptions = { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv };

/** The timeout a read gets when its caller names none: the terminal host's own, as before. */
export const DEFAULT_CHILD_TIMEOUT_MS = 10_000;

/** One child, its stdout, or a rejection. Killed with SIGKILL at its deadline or at the stop. */
export function execText(file: string, args: readonly string[], options: ChildOptions = {}): Promise<string> {
  const run = () => new Promise<string>((resolve, reject) => {
    const child = execFile(file, [...args], {
      encoding: 'utf8',
      timeout: options.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.env === undefined ? {} : { env: options.env }),
    }, (error, stdout) => {
      if (error === null) {
        resolve(stdout);
        return;
      }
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
