// What the system knows of one process: its parent, its start time, its terminal and its program.
// On macOS it comes from the kernel through bun:ffi, without a child process for each lookup; on
// Linux from /proc; `ps` answers when the kernel binding cannot.
//
// Ported from 0.5's process-kernel.ts. Only the program path and argv[0] are read: never the other
// arguments and never the environment, which can hold credentials.
import { spawnSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { dlopen, FFIType, ptr } from 'bun:ffi';

export interface ProcessFacts {
  pid: number;
  ppid: number;
  /** Opaque: equal for the same process, different when the pid was reused. */
  start: string;
  terminal: boolean;
  /** The program's path where the system gives it, and argv[0]. */
  names: string[];
}

// struct proc_bsdinfo (sys/proc_info.h), 136 bytes.
const PROC_PIDTBSDINFO = 3;
const INFO_SIZE = 136;
const PPID = 16;
const COMM = 48;
const TDEV = 108;
const START_SEC = 120;
const START_USEC = 128;
const NO_DEVICE = 0xffffffff;
const KERN_PROCARGS2 = [1, 49] as const; // CTL_KERN, KERN_PROCARGS2
const ARGS_BYTES = 1 << 20;

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The program path and argv[0] from one KERN_PROCARGS2 page: argc, path, padding, argv[0]. */
export function namesOfArgs(page: Uint8Array, length: number): string[] {
  const end = Math.min(length, page.length);
  if (end < 5) return [];
  const pathEnd = page.indexOf(0, 4);
  if (pathEnd < 0 || pathEnd >= end) return [];
  const names = [text(page.subarray(4, pathEnd))];
  let at = pathEnd;
  while (at < end && page[at] === 0) at += 1;
  const stop = page.indexOf(0, at);
  if (at < end && stop > at && stop < end) names.push(text(page.subarray(at, stop)));
  return names.filter((name) => name !== '');
}

type Reader = (pid: number) => ProcessFacts | null;

function darwinReader(): Reader {
  const lib = dlopen('/usr/lib/libSystem.B.dylib', {
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  });
  const info = new Uint8Array(INFO_SIZE);
  const view = new DataView(info.buffer);
  const page = new Uint8Array(ARGS_BYTES);
  const size = new BigUint64Array(1);
  return (pid) => {
    if (lib.symbols.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0n, ptr(info), INFO_SIZE) !== INFO_SIZE) return psReader(pid);
    const mib = new Int32Array([...KERN_PROCARGS2, pid]);
    size[0] = BigInt(page.length);
    const read = lib.symbols.sysctl(ptr(mib), 3, ptr(page), ptr(size), null, 0n) === 0;
    const comm = info.subarray(COMM, COMM + 16);
    const short = text(comm.subarray(0, Math.max(0, comm.indexOf(0))));
    return {
      pid,
      ppid: view.getUint32(PPID, true),
      start: `${view.getBigUint64(START_SEC, true)}.${view.getBigUint64(START_USEC, true)}`,
      terminal: view.getUint32(TDEV, true) !== NO_DEVICE,
      names: read ? namesOfArgs(page, Number(size[0])) : [short],
    };
  };
}

/** One /proc/<pid>/stat line. The name sits in parentheses and may hold spaces and parentheses. */
export function parseStat(line: string): { ppid: number; terminal: boolean; start: string; name: string } | null {
  const open = line.indexOf('(');
  const close = line.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const rest = line.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  const start = rest[19];
  if (!Number.isInteger(ppid) || start === undefined) return null;
  return { ppid, terminal: rest[4] !== '0', start, name: line.slice(open + 1, close) };
}

const linuxReader: Reader = (pid) => {
  try {
    const stat = parseStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    if (stat === null) return null;
    const names = [stat.name];
    try {
      names.push(readlinkSync(`/proc/${pid}/exe`));
      names.push(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0', 1)[0] ?? '');
    } catch { /* another user's process: its short name is enough */ }
    return { pid, ppid: stat.ppid, start: stat.start, terminal: stat.terminal, names: names.filter((n) => n !== '') };
  } catch {
    return null;
  }
};

/** `ps` for a process the kernel binding does not answer for, such as the root-owned `login`. */
const psReader: Reader = (pid) => {
  const out = spawnSync('/bin/ps', ['-o', 'ppid=,tty=,lstart=,comm=', '-p', String(pid)], {
    encoding: 'utf8', timeout: 2000, env: { LC_ALL: 'C', TZ: 'UTC' },
  });
  const match = /^\s*(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+?)\s*$/.exec(out.stdout ?? '');
  if (match === null) return null;
  return { pid, ppid: Number(match[1]), terminal: !match[2]!.startsWith('?'), start: `ps ${match[3]}`, names: [match[4]!] };
};

let reader: Reader | undefined;

export function processFacts(pid: number): ProcessFacts | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (reader === undefined) {
    if (process.platform === 'linux') reader = linuxReader;
    else {
      try {
        reader = darwinReader();
      } catch {
        reader = psReader;
      }
    }
  }
  return reader(pid);
}

/** Whether the process that started at `start` still runs under this pid. */
export function isSameProcess(pid: number, start: string): boolean {
  return processFacts(pid)?.start === start;
}

/** The process and its parents, nearest first. Null when the chain cannot be read to the top. */
export function ancestors(pid: number, read: Reader = processFacts): ProcessFacts[] | null {
  const chain: ProcessFacts[] = [];
  for (let at = pid; at > 1; ) {
    const facts = read(at);
    if (facts === null || chain.length >= 64) return null;
    chain.push(facts);
    at = facts.ppid;
  }
  return chain;
}

const AGENTS = new Set(['claude', 'codex', 'grok', 'agent-host', 'cursor-agent', 'agy', 'vibe', 'kimi', 'muse']);

/** Whether a process is an agent's CLI. Claude Code's own file is named by its version number. */
export function isAgent(facts: ProcessFacts): boolean {
  return facts.names.some((name) => AGENTS.has(basename(name).replace(/^-/, '')) || name.includes('/claude/versions/'));
}

/**
 * Finds a program on the PATH this process has now. `Bun.which` alone reads the PATH the process
 * started with, so a test that gives the process the PATH of its fakes would still find the real
 * CLIs: it ran their `--version`. Every program TeamCLI looks for is found here.
 */
export function which(command: string): string | null {
  return Bun.which(command, { PATH: process.env.PATH ?? '' });
}
