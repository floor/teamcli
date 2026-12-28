// Worker thread executing a blocking kernel `flock(2)` on behalf of `waitLock` in `src/flock.ts`.
// Because a Worker runs in the same process and shares its open file descriptor table, the locked
// fd it returns stays locked in the main process after the Worker terminates.
import { dlopen, FFIType, read, suffix } from 'bun:ffi';
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';

const LOCK_EX = 2;
const EINTR = 4;

interface LockRequest {
  file: string;
  pid: number;
  sab: SharedArrayBuffer;
}

type LockResponse =
  | { ok: true; fd: number }
  | { ok: false; aborted?: true; errno?: number; error?: string };

const darwin = process.platform === 'darwin';
const libc = darwin
  ? dlopen('/usr/lib/libSystem.B.dylib', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  }).symbols
  : dlopen(`libc.${suffix}.6`, {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  }).symbols;

function currentErrno(): number {
  const ptr = '__error' in libc ? libc.__error() : libc.__errno_location();
  return ptr ? read.i32(ptr, 0) : 0;
}

declare const self: Worker;

self.onmessage = (event: MessageEvent<LockRequest>): void => {
  const { file, pid, sab } = event.data;
  const cancelled = new Int32Array(sab);
  let fd: number | null = null;
  try {
    if (Atomics.load(cancelled, 0) !== 0) {
      self.postMessage({ ok: false, aborted: true } satisfies LockResponse);
      return;
    }
    fd = openSync(file, 'a+', 0o600);
    for (;;) {
      const rc = libc.flock(fd, LOCK_EX);
      if (rc === 0) break;
      const err = currentErrno();
      if (err === EINTR && Atomics.load(cancelled, 0) === 0) continue;
      closeSync(fd);
      fd = null;
      self.postMessage({ ok: false, errno: err } satisfies LockResponse);
      return;
    }
    if (Atomics.load(cancelled, 0) !== 0) {
      closeSync(fd);
      fd = null;
      self.postMessage({ ok: false, aborted: true } satisfies LockResponse);
      return;
    }
    ftruncateSync(fd, 0);
    writeSync(fd, `${pid}\n`);
    const acquired = fd;
    fd = null;
    self.postMessage({ ok: true, fd: acquired } satisfies LockResponse);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    self.postMessage({ ok: false, error: (error as Error).message } satisfies LockResponse);
  }
};
