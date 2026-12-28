// flock(2), from the system's C library: the kernel lets one holder through, and frees the lock
// when the holder's process dies, however it dies. An SQLite lock was used before; of eight daemons
// started at once, it refused all eight in 2 rounds of 40 (vault, design/questions.md, 58).
import { dlopen, FFIType, suffix } from 'bun:ffi';
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';

const LOCK_EX = 2;
const LOCK_NB = 4;

let libc: { flock: (fd: number, operation: number) => number } | null = null;
function flock(fd: number, operation: number): number {
  libc ??= dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : `libc.${suffix}.6`, {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols;
  return libc.flock(fd, operation);
}

/**
 * Takes the lock on `file` without waiting, and writes this process's id in it. Returns the open
 * file, which holds the lock until it is closed or the process ends; null if another holds it.
 */
export function tryLock(file: string): number | null {
  const fd = openSync(file, 'a+', 0o600);
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    return null;
  }
  ftruncateSync(fd, 0);
  writeSync(fd, `${process.pid}\n`);
  return fd;
}

type LockWorkerResponse =
  | { ok: true; fd: number }
  | { ok: false; aborted?: true; errno?: number; error?: string };

/**
 * Waits for the exclusive kernel `flock(2)` on `file` inside a dedicated Worker thread so the
 * main event loop remains free to handle signals and AbortSignal cancellation without polling.
 * Returns the open fd on acquisition, or null if `signal` aborted before acquisition.
 */
export function waitLock(file: string, signal?: AbortSignal): Promise<number | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const sab = new SharedArrayBuffer(4);
  const cancelled = new Int32Array(sab);
  const worker = new Worker(new URL('./flock-worker.ts', import.meta.url));

  return new Promise<number | null>((resolve, reject) => {
    let settled = false;

    const cleanupSignal = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      Atomics.store(cancelled, 0, 1);
      // Do not keep the process alive waiting for a thread blocked inside kernel flock(2).
      (worker as Worker & { unref?: () => void }).unref?.();
      if (!settled) {
        settled = true;
        cleanupSignal();
        resolve(null);
      }
    };

    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent<LockWorkerResponse>) => {
      const reply = event.data;
      cleanupSignal();
      if (reply.ok) {
        if (settled || signal?.aborted || Atomics.load(cancelled, 0) !== 0) {
          try { closeSync(reply.fd); } catch { /* ignore */ }
          worker.terminate();
          if (!settled) {
            settled = true;
            resolve(null);
          }
          return;
        }
        settled = true;
        worker.terminate();
        resolve(reply.fd);
        return;
      }
      worker.terminate();
      if (settled) return;
      settled = true;
      if (reply.aborted || signal?.aborted) {
        resolve(null);
        return;
      }
      reject(new Error(reply.error ?? `flock failed with errno ${reply.errno ?? 'unknown'}`));
    };

    worker.onerror = (error) => {
      cleanupSignal();
      worker.terminate();
      if (settled) return;
      settled = true;
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      reject(new Error(error.message || 'lock worker failed'));
    };

    worker.postMessage({ file, pid: process.pid, sab });
  });
}
