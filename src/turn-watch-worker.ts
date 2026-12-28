// Multiplexed kernel event worker for `Turns` (runner.ts):
// - Darwin (macOS): one `kqueue(2)` watching `EVFILT_VNODE` (instant file append notifications),
//   `EVFILT_PROC` (`NOTE_EXIT` for adopted processes), and `EVFILT_READ` (wake pipe).
// - Linux: `pidfd_open(2)` + `poll(2)` for adopted process exit notifications multiplexed with
//   the wake pipe (Linux file appends use native inotify via `node:fs` `watch` on the main thread).
import { dlopen, FFIType, ptr, read, suffix } from 'bun:ffi';
import { closeSync, openSync, readSync } from 'node:fs';

// POSIX fcntl constants (identical on Darwin and Linux).
const F_SETFD = 2;
const FD_CLOEXEC = 1;
const ESRCH = 3;
const EINTR = 4;

// Darwin kqueue constants.
const EVFILT_READ = -1;
const EVFILT_VNODE = -4;
const EVFILT_PROC = -5;
const EV_ADD = 0x0001;
const EV_DELETE = 0x0002;
const EV_ONESHOT = 0x0010;
const EV_CLEAR = 0x0020;
const NOTE_WRITE = 0x0002;
const NOTE_EXTEND = 0x0004;
const NOTE_ATTRIB = 0x0008;
const NOTE_DELETE = 0x0001;
const NOTE_RENAME = 0x0020;
const NOTE_VNODE_ALL = NOTE_DELETE | NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_RENAME;
const NOTE_EXIT = 0x80000000;
const KEVENT_SIZE = 32;

// Linux pidfd_open + poll constants.
const SYS_PIDFD_OPEN = 434;
const POLLIN = 0x0001;
const POLLHUP = 0x0010;
const POLLERR = 0x0008;
const POLLNVAL = 0x0020;

type WorkerRequest =
  | { op: 'init'; wakeRead: number }
  | { op: 'add'; id: number; file?: string; pid?: number }
  | { op: 'remove'; id: number }
  | { op: 'shutdown' };

type WorkerResponse =
  | { type: 'ready'; id: number; fileOk: boolean; exitOk: boolean; exited: boolean }
  | { type: 'change'; id: number }
  | { type: 'exit'; id: number }
  | { type: 'fatal'; error: string };

declare const self: Worker;

const darwin = process.platform === 'darwin';
const linux = process.platform === 'linux';

const wakeDrain = new Uint8Array(64);

function makeKevent(ident: number, filter: number, flags: number, fflags: number, udata: number): Uint8Array {
  const buf = new Uint8Array(KEVENT_SIZE);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, BigInt(ident), true);
  view.setInt16(8, filter, true);
  view.setUint16(10, flags, true);
  view.setUint32(12, fflags, true);
  view.setBigUint64(24, BigInt(udata), true);
  return buf;
}

if (darwin) {
  const libc = dlopen('/usr/lib/libSystem.B.dylib', {
    kqueue: { args: [], returns: FFIType.i32 },
    kevent: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  }).symbols;

  const currentErrno = (): number => {
    const p = libc.__error();
    return p ? read.i32(p, 0) : 0;
  };

  let kq = -1;
  let wakeFd = -1;
  let shutdown = false;
  let scheduled = false;
  const entries = new Map<number, { fd?: number; pid?: number }>();
  const outBuf = new Uint8Array(KEVENT_SIZE * 16);
  const outView = new DataView(outBuf.buffer);

  const schedule = (): void => {
    if (scheduled || shutdown || entries.size === 0 || kq < 0) return;
    scheduled = true;
    setTimeout(step, 0);
  };

  const step = (): void => {
    scheduled = false;
    if (shutdown || entries.size === 0 || kq < 0) return;
    const count = libc.kevent(kq, null, 0, ptr(outBuf), 16, null);
    if (count > 0) {
      for (let i = 0; i < count; i += 1) {
        const base = i * KEVENT_SIZE;
        const ident = Number(outView.getBigUint64(base, true));
        const filter = outView.getInt16(base + 8, true);
        const udata = Number(outView.getBigUint64(base + 24, true));
        if (filter === EVFILT_READ && ident === wakeFd) {
          try { readSync(wakeFd, wakeDrain, 0, wakeDrain.length, null); } catch { /* ignore */ }
        } else if (filter === EVFILT_VNODE) {
          if (entries.has(udata)) self.postMessage({ type: 'change', id: udata } satisfies WorkerResponse);
        } else if (filter === EVFILT_PROC) {
          const entry = entries.get(udata);
          if (entry !== undefined) {
            entry.pid = undefined;
            if (entry.fd === undefined) entries.delete(udata);
            self.postMessage({ type: 'exit', id: udata } satisfies WorkerResponse);
          }
        }
      }
    } else if (count < 0 && currentErrno() !== EINTR) {
      self.postMessage({ type: 'fatal', error: `kevent failed with errno ${currentErrno()}` } satisfies WorkerResponse);
      return;
    }
    schedule();
  };

  self.onmessage = (event: MessageEvent<WorkerRequest>): void => {
    const msg = event.data;
    if (msg.op === 'init') {
      wakeFd = msg.wakeRead;
      kq = libc.kqueue();
      if (kq < 0) {
        self.postMessage({ type: 'fatal', error: `kqueue failed with errno ${currentErrno()}` } satisfies WorkerResponse);
        return;
      }
      libc.fcntl(kq, F_SETFD, FD_CLOEXEC);
      const wakeEv = makeKevent(wakeFd, EVFILT_READ, EV_ADD | EV_CLEAR, 0, 0);
      if (libc.kevent(kq, ptr(wakeEv), 1, null, 0, null) !== 0) {
        self.postMessage({ type: 'fatal', error: `kevent wake registration failed with errno ${currentErrno()}` } satisfies WorkerResponse);
      }
      return;
    }
    if (msg.op === 'shutdown') {
      shutdown = true;
      for (const entry of entries.values()) {
        if (entry.fd !== undefined) { try { closeSync(entry.fd); } catch { /* ignore */ } }
      }
      entries.clear();
      if (kq >= 0) { libc.close(kq); kq = -1; }
      if (wakeFd >= 0) { libc.close(wakeFd); wakeFd = -1; }
      return;
    }
    if (msg.op === 'add') {
      let fd: number | undefined;
      let fileOk = msg.file === undefined;
      let pid: number | undefined;
      let exitOk = msg.pid === undefined;
      let exited = false;

      if (msg.file !== undefined && kq >= 0) {
        try {
          fd = openSync(msg.file, 'r');
          const ev = makeKevent(fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, NOTE_VNODE_ALL, msg.id);
          if (libc.kevent(kq, ptr(ev), 1, null, 0, null) === 0) {
            fileOk = true;
          } else {
            closeSync(fd);
            fd = undefined;
          }
        } catch {
          if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
          fd = undefined;
        }
      }

      if (msg.pid !== undefined && kq >= 0) {
        const ev = makeKevent(msg.pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, msg.id);
        if (libc.kevent(kq, ptr(ev), 1, null, 0, null) === 0) {
          pid = msg.pid;
          exitOk = true;
        } else if (currentErrno() === ESRCH) {
          exited = true;
          exitOk = true;
        }
      }

      if (fd !== undefined || pid !== undefined) entries.set(msg.id, { fd, pid });
      self.postMessage({ type: 'ready', id: msg.id, fileOk, exitOk, exited } satisfies WorkerResponse);
      schedule();
      return;
    }
    if (msg.op === 'remove') {
      const entry = entries.get(msg.id);
      if (entry !== undefined) {
        entries.delete(msg.id);
        if (entry.fd !== undefined) {
          // Closing the fd automatically removes its EVFILT_VNODE filter from kq.
          try { closeSync(entry.fd); } catch { /* ignore */ }
        }
        if (entry.pid !== undefined && kq >= 0) {
          const ev = makeKevent(entry.pid, EVFILT_PROC, EV_DELETE, 0, msg.id);
          libc.kevent(kq, ptr(ev), 1, null, 0, null);
        }
      }
    }
  };
} else if (linux) {
  const libc = dlopen(`libc.${suffix}.6`, {
    syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
    poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  }).symbols;

  const currentErrno = (): number => {
    const p = libc.__errno_location();
    return p ? read.i32(p, 0) : 0;
  };

  let wakeFd = -1;
  let shutdown = false;
  let scheduled = false;
  const entries = new Map<number, { pidfd: number }>();

  const schedule = (): void => {
    if (scheduled || shutdown || entries.size === 0 || wakeFd < 0) return;
    scheduled = true;
    setTimeout(step, 0);
  };

  const step = (): void => {
    scheduled = false;
    if (shutdown || entries.size === 0 || wakeFd < 0) return;
    const ids = [...entries.keys()];
    const total = 1 + ids.length;
    // struct pollfd { int fd; short events; short revents; } = 8 bytes
    const buf = new Uint8Array(total * 8);
    const view = new DataView(buf.buffer);
    view.setInt32(0, wakeFd, true);
    view.setInt16(4, POLLIN, true);
    for (let i = 0; i < ids.length; i += 1) {
      const base = (i + 1) * 8;
      view.setInt32(base, entries.get(ids[i]!)!.pidfd, true);
      view.setInt16(base + 4, POLLIN, true);
    }
    const rc = libc.poll(ptr(buf), BigInt(total), -1);
    if (rc > 0) {
      if ((view.getInt16(6, true) & POLLIN) !== 0) {
        try { readSync(wakeFd, wakeDrain, 0, wakeDrain.length, null); } catch { /* ignore */ }
      }
      for (let i = 0; i < ids.length; i += 1) {
        const revents = view.getInt16((i + 1) * 8 + 6, true);
        if ((revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) !== 0) {
          const id = ids[i]!;
          const entry = entries.get(id);
          if (entry !== undefined) {
            entries.delete(id);
            libc.close(entry.pidfd);
            self.postMessage({ type: 'exit', id } satisfies WorkerResponse);
          }
        }
      }
    } else if (rc < 0 && currentErrno() !== EINTR) {
      self.postMessage({ type: 'fatal', error: `poll failed with errno ${currentErrno()}` } satisfies WorkerResponse);
      return;
    }
    schedule();
  };

  self.onmessage = (event: MessageEvent<WorkerRequest>): void => {
    const msg = event.data;
    if (msg.op === 'init') {
      wakeFd = msg.wakeRead;
      return;
    }
    if (msg.op === 'shutdown') {
      shutdown = true;
      for (const entry of entries.values()) libc.close(entry.pidfd);
      entries.clear();
      if (wakeFd >= 0) { libc.close(wakeFd); wakeFd = -1; }
      return;
    }
    if (msg.op === 'add') {
      let exitOk = msg.pid === undefined;
      let exited = false;
      if (msg.pid !== undefined) {
        const pidfd = Number(libc.syscall(BigInt(SYS_PIDFD_OPEN), BigInt(msg.pid), 0n));
        if (pidfd >= 0) {
          libc.fcntl(pidfd, F_SETFD, FD_CLOEXEC);
          entries.set(msg.id, { pidfd });
          exitOk = true;
        } else if (currentErrno() === ESRCH) {
          exited = true;
          exitOk = true;
        }
      }
      self.postMessage({ type: 'ready', id: msg.id, fileOk: msg.file === undefined, exitOk, exited } satisfies WorkerResponse);
      schedule();
      return;
    }
    if (msg.op === 'remove') {
      const entry = entries.get(msg.id);
      if (entry !== undefined) {
        entries.delete(msg.id);
        libc.close(entry.pidfd);
      }
    }
  };
} else {
  self.onmessage = (event: MessageEvent<WorkerRequest>): void => {
    const msg = event.data;
    if (msg.op === 'add') {
      self.postMessage({
        type: 'ready',
        id: msg.id,
        fileOk: msg.file === undefined,
        exitOk: msg.pid === undefined,
        exited: false,
      } satisfies WorkerResponse);
    }
  };
}
