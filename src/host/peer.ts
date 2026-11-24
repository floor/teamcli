// What the kernel says about the client on the other end of the send host's socket
// (rfc-bus-send-server §2.3). Nothing here trusts a word the client wrote.
//
// macOS, through `bun:ffi`:
//   - `getsockopt(SOL_LOCAL, LOCAL_PEERCRED)`: the peer's effective uid;
//   - `getsockopt(SOL_LOCAL, LOCAL_PEERPID)`: the peer's pid;
//   - `proc_pidinfo(PROC_PIDTBSDINFO)`: its parent, uid and start time;
//   - `proc_pidinfo(PROC_PIDVNODEPATHINFO)`: its current directory;
//   - `sandbox_check(pid, NULL, 0)`: whether a Seatbelt profile confines it.
// Linux, through `bun:ffi` for the socket and `/proc` for the process:
//   - `getsockopt(SOL_SOCKET, SO_PEERCRED)`: the peer's pid and uid;
//   - `/proc/<pid>/stat`: its parent and start time (clock ticks since boot);
//   - `/proc/<pid>/status`: its uids (a process whose real and effective uids differ is not read);
//   - `/proc/<pid>/cwd`: its current directory;
//   - `/proc/<pid>/ns/*` and the status's `Seccomp`: confined when it runs in other namespaces
//     than this host, or under a seccomp filter this host does not run under.
// Never the peer's arguments or environment. Every read that cannot be made answers null (or
// "confined" for the sandbox check), and the host then hands the line back to the client.
import { readFileSync, readlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parentOfProcStat } from '../process-parent-adapter.ts';

export type PeerCredentials = { uid: number; pid: number };
export type PeerProcess = { ppid: number; uid: number; startSec: bigint; startUsec: bigint };

export type PeerReader = {
  credentials(fd: number): PeerCredentials | null;
  process(pid: number): PeerProcess | null;
  cwd(pid: number): string | null;
  confined(pid: number): boolean;
};

const SOL_LOCAL = 0;
const LOCAL_PEERCRED = 1;
const LOCAL_PEERPID = 2;
// struct xucred: cr_version (u32), cr_uid (u32), cr_ngroups (i16), cr_groups[16] (u32) = 76 bytes.
const XUCRED_SIZE = 76;
const XUCRED_UID_OFFSET = 4;
// struct proc_bsdinfo, 136 bytes: pbi_ppid at 16, pbi_uid at 20, pbi_start_tvsec at 120,
// pbi_start_tvusec at 128.
const PROC_PIDTBSDINFO = 3;
const BSDINFO_SIZE = 136;
// struct proc_vnodepathinfo: two vnode_info_path (152-byte vnode_info + 1024-byte path); the
// current directory's path is the first, at 152.
const PROC_PIDVNODEPATHINFO = 9;
const VNODEPATHINFO_SIZE = 2352;
const CDIR_PATH_OFFSET = 152;
const MAXPATHLEN = 1024;

let bound: PeerReader | null | undefined;
let override: PeerReader | null | undefined;

function bind(): PeerReader | null {
  if (process.versions.bun === undefined) return null;
  if (process.platform === 'linux') {
    const sys = linuxSystem();
    return sys === null ? null : linuxPeerReader(sys);
  }
  if (process.platform !== 'darwin') return null;
  try {
    const req = createRequire(import.meta.url);
    const ffi = req('bun:ffi') as {
      dlopen: (library: string, symbols: Record<string, { args: unknown[]; returns: unknown }>) => { symbols: Record<string, (...args: unknown[]) => number> };
      FFIType: Record<string, unknown>;
      ptr: (view: ArrayBufferView) => unknown;
    };
    const T = ffi.FFIType;
    const lib = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
      getsockopt: { args: [T.i32, T.i32, T.i32, T.ptr, T.ptr], returns: T.i32 },
      proc_pidinfo: { args: [T.i32, T.i32, T.u64, T.ptr, T.i32], returns: T.i32 },
      sandbox_check: { args: [T.i32, T.ptr, T.i32], returns: T.i32 },
    });
    const getsockopt = lib.symbols.getsockopt!;
    const proc_pidinfo = lib.symbols.proc_pidinfo!;
    const sandbox_check = lib.symbols.sandbox_check!;
    return {
      credentials(fd) {
        const cred = new Uint8Array(XUCRED_SIZE);
        const credLen = new Uint32Array([XUCRED_SIZE]);
        if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, ffi.ptr(cred), ffi.ptr(credLen)) !== 0) return null;
        const pid = new Int32Array(1);
        const pidLen = new Uint32Array([4]);
        if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, ffi.ptr(pid), ffi.ptr(pidLen)) !== 0) return null;
        const uid = new DataView(cred.buffer).getUint32(XUCRED_UID_OFFSET, true);
        return pid[0]! > 1 ? { uid, pid: pid[0]! } : null;
      },
      process(pid) {
        const info = new Uint8Array(BSDINFO_SIZE);
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ffi.ptr(info), BSDINFO_SIZE) !== BSDINFO_SIZE) return null;
        const view = new DataView(info.buffer);
        return {
          ppid: view.getUint32(16, true),
          uid: view.getUint32(20, true),
          startSec: view.getBigUint64(120, true),
          startUsec: view.getBigUint64(128, true),
        };
      },
      cwd(pid) {
        const info = new Uint8Array(VNODEPATHINFO_SIZE);
        if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, ffi.ptr(info), VNODEPATHINFO_SIZE) !== VNODEPATHINFO_SIZE) return null;
        const path = info.subarray(CDIR_PATH_OFFSET, CDIR_PATH_OFFSET + MAXPATHLEN);
        const end = path.indexOf(0);
        if (end <= 0) return null;
        return new TextDecoder('utf-8', { fatal: true }).decode(path.subarray(0, end));
      },
      confined(pid) {
        try {
          return sandbox_check(pid, null, 0) !== 0;
        } catch {
          return true;
        }
      },
    };
  } catch {
    return null;
  }
}

/** What the Linux reader asks of the system: the socket option, and plain reads under `/proc`.
 *  Each answers null for a read that cannot be made. */
export type LinuxSystem = {
  /** `getsockopt(fd, SOL_SOCKET, SO_PEERCRED)`: the 12-byte `struct ucred`, or null. */
  peerCred(fd: number): Uint8Array | null;
  readText(path: string): string | null;
  readLink(path: string): string | null;
};

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
// struct ucred: pid (i32), uid (u32), gid (u32).
const UCRED_SIZE = 12;
const NAMESPACES = ['user', 'mnt', 'pid', 'net', 'ipc', 'uts'] as const;

/** The system the Linux reader runs on: libc's `getsockopt` through `bun:ffi`, `/proc` through
 *  the file system. Null when libc cannot be bound. */
function linuxSystem(): LinuxSystem | null {
  try {
    const req = createRequire(import.meta.url);
    const ffi = req('bun:ffi') as {
      dlopen: (library: string, symbols: Record<string, { args: unknown[]; returns: unknown }>) => { symbols: Record<string, (...args: unknown[]) => number> };
      FFIType: Record<string, unknown>;
      ptr: (view: ArrayBufferView) => unknown;
    };
    const T = ffi.FFIType;
    const lib = ffi.dlopen('libc.so.6', { getsockopt: { args: [T.i32, T.i32, T.i32, T.ptr, T.ptr], returns: T.i32 } });
    const getsockopt = lib.symbols.getsockopt!;
    return {
      peerCred(fd) {
        const cred = new Uint8Array(UCRED_SIZE);
        const len = new Uint32Array([UCRED_SIZE]);
        if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ffi.ptr(cred), ffi.ptr(len)) !== 0 || len[0] !== UCRED_SIZE) return null;
        return cred;
      },
      readText(path) {
        try { return readFileSync(path, 'utf8'); } catch { return null; }
      },
      readLink(path) {
        try { return readlinkSync(path); } catch { return null; }
      },
    };
  } catch {
    return null;
  }
}

/** The Linux reader over `sys`. A process start is its start time in clock ticks since boot, kept
 *  in `startSec` (`startUsec` is 0): the host only ever compares a process with itself. */
export function linuxPeerReader(sys: LinuxSystem): PeerReader {
  const field = (status: string, name: string): string | null => {
    const line = status.split('\n').find((one) => one.startsWith(`${name}:`));
    return line === undefined ? null : line.slice(name.length + 1).trim();
  };
  return {
    credentials(fd) {
      const cred = sys.peerCred(fd);
      if (cred === null || cred.length !== UCRED_SIZE) return null;
      const view = new DataView(cred.buffer, cred.byteOffset, cred.byteLength);
      const pid = view.getInt32(0, true);
      const uid = view.getUint32(4, true);
      return pid > 1 ? { uid, pid } : null;
    },
    process(pid) {
      if (!Number.isInteger(pid) || pid <= 1) return null;
      const stat = sys.readText(`/proc/${String(pid)}/stat`);
      const status = sys.readText(`/proc/${String(pid)}/status`);
      if (stat === null || status === null) return null;
      // The same parse the process-parent adapter uses: fields 4 and 22, after the command name.
      const parent = parentOfProcStat(stat, pid);
      if (parent === null) return null;
      const uids = field(status, 'Uid')?.split(/\s+/).map(Number) ?? [];
      const [real, effective] = uids;
      if (real === undefined || effective === undefined || !Number.isInteger(real) || real !== effective) return null;
      return { ppid: parent.ppid, uid: effective, startSec: BigInt(parent.birth), startUsec: 0n };
    },
    cwd(pid) {
      const path = sys.readLink(`/proc/${String(pid)}/cwd`);
      if (path === null || !path.startsWith('/') || path.endsWith(' (deleted)')) return null;
      return path;
    },
    confined(pid) {
      for (const space of NAMESPACES) {
        const theirs = sys.readLink(`/proc/${String(pid)}/ns/${space}`);
        const ours = sys.readLink(`/proc/self/ns/${space}`);
        if (theirs === null || ours === null || theirs !== ours) return true;
      }
      const theirs = sys.readText(`/proc/${String(pid)}/status`);
      const ours = sys.readText('/proc/self/status');
      if (theirs === null || ours === null) return true;
      const filter = (status: string): string | null => field(status, 'Seccomp');
      const client = filter(theirs);
      const host = filter(ours);
      if (client === null || host === null) return true;
      return client !== '0' && client !== host;
    },
  };
}

/** The kernel reader, or null where it cannot be bound (not macOS or Linux under Bun). */
export function peerReader(): PeerReader | null {
  if (override !== undefined) return override;
  if (bound === undefined) bound = bind();
  return bound;
}

/** Tests only: a reader that stands in for the kernel, `null` for none, `undefined` restores. */
export function setPeerReaderForTests(reader: PeerReader | null | undefined): void {
  override = reader;
}
