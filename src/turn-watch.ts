// Event-driven file append and adopted-process exit watcher for `Turns` (src/runner.ts).
//
// - Darwin (macOS): one lazy multiplexed `kqueue(2)` Worker watches both `EVFILT_VNODE` (instant
//   file append notifications; macOS FSEvents/`fs.watch` coalesces for ~500-1000ms) and
//   `EVFILT_PROC` (`NOTE_EXIT` for adopted processes).
// - Linux: native `inotify` (`node:fs` `watch`) for file appends + lazy `pidfd_open(2)`/`poll(2)`
//   Worker for adopted process exit notifications.
// - If kernel notifications are unavailable or fail, reports `{ fileOk: false }` / `{ exitOk: false }`
//   or `onError` so `Turns` activates explicit degraded fallback cleanly.
import { dlopen, FFIType, ptr, suffix } from 'bun:ffi';
import { closeSync, watch as fsWatch, writeSync, type FSWatcher } from 'node:fs';

const F_SETFD = 2;
const FD_CLOEXEC = 1;
const WAKE_BYTE = new Uint8Array([1]);

export interface TurnWatchStatus {
  fileOk: boolean;
  exitOk: boolean;
  exited: boolean;
}

export interface TurnWatchRequest {
  file?: string;
  pid?: number;
  onChange?: () => void;
  onExit?: () => void;
  onReady?: (status: TurnWatchStatus) => void;
  onError?: (reason: string) => void;
}

export interface TurnWatchHandle {
  close(): void;
}

export interface TurnWatcher {
  watch(request: TurnWatchRequest): TurnWatchHandle;
  close(): void;
}

type WorkerResponse =
  | { type: 'ready'; id: number; fileOk: boolean; exitOk: boolean; exited: boolean }
  | { type: 'change'; id: number }
  | { type: 'exit'; id: number }
  | { type: 'fatal'; error: string };

interface PipeSymbols {
  pipe: (fds: ReturnType<typeof ptr>) => number;
  fcntl: (fd: number, cmd: number, arg: number) => number;
  close: (fd: number) => number;
}

let pipeLib: PipeSymbols | null | undefined;

function createCloexecPipe(): [readFd: number, writeFd: number] | null {
  try {
    if (pipeLib === undefined) {
      pipeLib = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : `libc.${suffix}.6`, {
        pipe: { args: [FFIType.ptr], returns: FFIType.i32 },
        fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        close: { args: [FFIType.i32], returns: FFIType.i32 },
      }).symbols;
    }
    if (pipeLib === null) return null;
    const fds = new Int32Array(2);
    if (pipeLib.pipe(ptr(fds)) !== 0) return null;
    const [readFd, writeFd] = [fds[0]!, fds[1]!];
    // Prevent spawned turn children from inheriting the watcher wake pipe.
    pipeLib.fcntl(readFd, F_SETFD, FD_CLOEXEC);
    pipeLib.fcntl(writeFd, F_SETFD, FD_CLOEXEC);
    return [readFd, writeFd];
  } catch {
    pipeLib = null;
    return null;
  }
}

class SystemTurnWatcher implements TurnWatcher {
  readonly #platform = process.platform;
  #worker: Worker | null = null;
  #wakeWrite: number | null = null;
  #workerFailed = false;
  #nextId = 1;
  readonly #active = new Map<number, {
    request: TurnWatchRequest;
    closed: boolean;
    linuxFileWatch?: FSWatcher;
    linuxFileOk: boolean;
    usesWorker: boolean;
  }>();

  #ensureWorker(): boolean {
    if (this.#worker !== null) return true;
    if (this.#workerFailed || (this.#platform !== 'darwin' && this.#platform !== 'linux')) return false;
    const pipe = createCloexecPipe();
    if (pipe === null) {
      this.#workerFailed = true;
      return false;
    }
    const [wakeRead, wakeWrite] = pipe;
    try {
      const worker = new Worker(new URL('./turn-watch-worker.ts', import.meta.url));
      (worker as Worker & { unref?: () => void }).unref?.();
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        if (msg.type === 'fatal') {
          this.#failAllWorkerEntries(msg.error);
          return;
        }
        const entry = this.#active.get(msg.id);
        if (entry === undefined || entry.closed) return;
        if (msg.type === 'ready') {
          const fileOk = this.#platform === 'linux' ? entry.linuxFileOk : msg.fileOk;
          entry.request.onReady?.({ fileOk, exitOk: msg.exitOk, exited: msg.exited });
          if (msg.exited && !entry.closed) entry.request.onExit?.();
        } else if (msg.type === 'change') {
          entry.request.onChange?.();
        } else if (msg.type === 'exit') {
          entry.request.onExit?.();
        }
      };
      worker.onerror = (error) => {
        this.#failAllWorkerEntries(error.message || 'turn watch worker failed');
      };
      this.#worker = worker;
      this.#wakeWrite = wakeWrite;
      worker.postMessage({ op: 'init', wakeRead });
      return true;
    } catch {
      try { closeSync(wakeRead); } catch { /* ignore */ }
      try { closeSync(wakeWrite); } catch { /* ignore */ }
      this.#workerFailed = true;
      return false;
    }
  }

  #wake(): void {
    if (this.#wakeWrite === null) return;
    try { writeSync(this.#wakeWrite, WAKE_BYTE); } catch { /* ignore */ }
  }

  #failAllWorkerEntries(reason: string): void {
    this.#workerFailed = true;
    if (this.#wakeWrite !== null) {
      try { closeSync(this.#wakeWrite); } catch { /* ignore */ }
      this.#wakeWrite = null;
    }
    if (this.#worker !== null) {
      try { this.#worker.terminate(); } catch { /* ignore */ }
      this.#worker = null;
    }
    for (const entry of [...this.#active.values()]) {
      if (entry.usesWorker && !entry.closed) entry.request.onError?.(reason);
    }
  }

  watch(request: TurnWatchRequest): TurnWatchHandle {
    const id = this.#nextId++;
    const needWorker = this.#platform === 'darwin'
      ? (request.file !== undefined || request.pid !== undefined)
      : this.#platform === 'linux' && request.pid !== undefined;

    let linuxFileWatch: FSWatcher | undefined;
    let linuxFileOk = request.file === undefined;

    if (this.#platform === 'linux' && request.file !== undefined) {
      try {
        linuxFileWatch = fsWatch(request.file, { persistent: false }, () => {
          const current = this.#active.get(id);
          if (current !== undefined && !current.closed) current.request.onChange?.();
        });
        linuxFileWatch.on('error', (error) => {
          const current = this.#active.get(id);
          if (current !== undefined && !current.closed) current.request.onError?.(error.message);
        });
        linuxFileOk = true;
      } catch {
        linuxFileOk = false;
      }
    }

    const entry = {
      request,
      closed: false,
      linuxFileWatch,
      linuxFileOk,
      usesWorker: false,
    };
    this.#active.set(id, entry);

    if (needWorker) {
      if (this.#ensureWorker()) {
        entry.usesWorker = true;
        this.#worker!.postMessage({
          op: 'add',
          id,
          ...(this.#platform === 'darwin' && request.file !== undefined ? { file: request.file } : {}),
          ...(request.pid !== undefined ? { pid: request.pid } : {}),
        });
        this.#wake();
      } else {
        queueMicrotask(() => {
          if (!entry.closed) {
            request.onReady?.({
              fileOk: this.#platform === 'linux' ? linuxFileOk : request.file === undefined,
              exitOk: request.pid === undefined,
              exited: false,
            });
          }
        });
      }
    } else {
      queueMicrotask(() => {
        if (!entry.closed) {
          request.onReady?.({
            fileOk: this.#platform === 'linux' ? linuxFileOk : request.file === undefined,
            exitOk: request.pid === undefined,
            exited: false,
          });
        }
      });
    }

    return {
      close: () => {
        if (entry.closed) return;
        entry.closed = true;
        this.#active.delete(id);
        if (entry.linuxFileWatch !== undefined) {
          try { entry.linuxFileWatch.close(); } catch { /* ignore */ }
          entry.linuxFileWatch = undefined;
        }
        if (entry.usesWorker && this.#worker !== null) {
          this.#worker.postMessage({ op: 'remove', id });
          this.#wake();
        }
      },
    };
  }

  close(): void {
    for (const entry of [...this.#active.values()]) {
      entry.closed = true;
      if (entry.linuxFileWatch !== undefined) {
        try { entry.linuxFileWatch.close(); } catch { /* ignore */ }
      }
    }
    this.#active.clear();
    if (this.#worker !== null) {
      try { this.#worker.postMessage({ op: 'shutdown' }); } catch { /* ignore */ }
      this.#wake();
      try { this.#worker.terminate(); } catch { /* ignore */ }
      this.#worker = null;
    }
    if (this.#wakeWrite !== null) {
      try { closeSync(this.#wakeWrite); } catch { /* ignore */ }
      this.#wakeWrite = null;
    }
  }
}

export function createSystemTurnWatcher(): TurnWatcher {
  return new SystemTurnWatcher();
}
