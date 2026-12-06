import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import type { PaneProcesses } from '../herdr.ts';
import { parentOfProcStat, type ProcessParent } from '../process-parent-adapter.ts';
import { execProcessToolSync } from '../process-tools-adapter.ts';
import { plainPaneText } from './plain.ts';

type LinuxProcess = ProcessParent & { name: string; group: number; session: number; foreground: number };

export type GrokProcessReads = {
  ticks(): number | null;
  process(pid: number): LinuxProcess | null;
  children(pid: number): number[] | null;
  cwd(pid: number): string | null;
  realpath(cwd: string): string | null;
};

export type GrokSubmission = { shell: number; shellBirth: number; after: number; cwd: string; sandbox: string; session?: string };
export type GrokIdentity = GrokSubmission & { group: number; groupBirth: number; pid: number; birth: number };

function read<T>(get: () => T): T | null {
  try { return get(); } catch { return null; }
}

let ticksPerSecond: number | null = null;

/** Linux kernel metadata only. The foreground group and start ticks come from the same stat
 *  row as the name and parent. There is no cmdline, environ or executable argument reader. */
export const linuxGrokProcesses: GrokProcessReads | undefined = process.platform !== 'linux' ? undefined : {
  ticks: () => read(() => {
    ticksPerSecond ??= Number(execProcessToolSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 1_000 }).trim());
    const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    const ticks = Math.floor(uptime * ticksPerSecond);
    return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : null;
  }),
  process: (pid) => read(() => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const base = parentOfProcStat(raw, pid);
    if (base === null) return null;
    const end = raw.lastIndexOf(')');
    const fields = raw.slice(end + 1).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') return null;
    return { ...base, name: raw.slice(raw.indexOf('(') + 1, end), group: Number(fields[2]), session: Number(fields[3]), foreground: Number(fields[5]) };
  }),
  children: (pid) => read(() => {
    const list = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
    return list === '' ? [] : list.split(/\s+/).map(Number);
  }),
  cwd: (pid) => read(() => readlinkSync(`/proc/${pid}/cwd`)),
  realpath: (cwd) => read(() => realpathSync(cwd)),
};

export function grokSubmission(shell: number, cwd: string, sandbox: string, session: string | undefined, io: GrokProcessReads): GrokSubmission | null {
  const node = io.process(shell);
  const path = io.realpath(cwd);
  const after = io.ticks();
  if (node === null || node.session !== shell || node.group !== node.foreground || path === null || after === null || after < node.birth) return null;
  return { shell, shellBirth: node.birth, after, cwd: path, sandbox, ...(session === undefined ? {} : { session }) };
}

/** The status markers can corroborate this launch, and a different value vetoes it. A launch
 *  can be proven on a frame where Grok did not print either marker. */
export function grokLaunchFrame(frame: string, launch: GrokSubmission, requireSandbox = false): boolean {
  const text = plainPaneText(frame);
  const sandboxes = [...text.matchAll(/\bsandbox:\s*([^\s│┃·]+)/giu)];
  const expectedSession = typeof launch.session === 'string' ? launch.session.toLowerCase() : undefined;
  const sessions = [...text.matchAll(/\bsession(?:\s+id)?\s*:\s*([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\b/giu)];
  return (!requireSandbox || sandboxes.length > 0) && sandboxes.every((match) => match[1] === launch.sandbox)
    && sessions.every((match) => match[1]!.toLowerCase() === expectedSession);
}

const MAX_DEPTH = 12;
const MAX_PROCESSES = 64;

function sameProcess(a: LinuxProcess, b: LinuxProcess | null): boolean {
  return b !== null && a.pid === b.pid && a.ppid === b.ppid && a.birth === b.birth && a.name === b.name
    && a.session === b.session && a.group === b.group && a.foreground === b.foreground;
}

function grokName(name: string): boolean {
  return name === 'grok' || name.startsWith('grok-');
}

/** Bind the live foreground group to the pinned pane shell, then prove its Grok descendant.
 *  At stop time walk back from the recorded PID instead of accepting another Grok from the group. */
export function proveGrokProcess(pane: PaneProcesses | null, launch: GrokSubmission, io: GrokProcessReads, recorded?: GrokIdentity): GrokIdentity | null {
  return proveGrokAt(pane, launch, io, (pid) => io.cwd(pid) === launch.cwd, recorded);
}

/** A command already placed in this Grok's ancestry may not be able to read its parent's
 *  cwd through procfs from inside bubblewrap. For the seat-owned outbox, corroborate an
 *  unreadable parent cwd with the command's canonical cwd inside the recorded seat directory.
 *  An actual parent cwd mismatch still vetoes the proof. The wake and stop paths use the
 *  direct cwd proof above. */
export function proveGrokOutboxProcess(recorded: GrokIdentity, io: GrokProcessReads, cwd: string): boolean {
  const cwdMatches = (pid: number): boolean => {
    const parentCwd = io.cwd(pid);
    if (parentCwd !== null) return parentCwd === recorded.cwd;
    const commandCwd = io.realpath(cwd);
    if (commandCwd === null) return false;
    const inside = relative(recorded.cwd, commandCwd);
    return inside !== '..' && !inside.startsWith('../') && !isAbsolute(inside);
  };
  const pane = { shell: recorded.shell, foreground: [recorded.group] };
  return proveGrokAt(pane, recorded, io, cwdMatches, recorded) !== null;
}

function proveGrokAt(
  pane: PaneProcesses | null, launch: GrokSubmission, io: GrokProcessReads,
  cwdMatches: (pid: number) => boolean, recorded?: GrokIdentity,
): GrokIdentity | null {
  if (pane === null || pane.shell !== launch.shell || pane.foreground.includes(pane.shell)) return null;
  const shell = io.process(launch.shell);
  if (shell === null || shell.birth !== launch.shellBirth || shell.session !== shell.pid || shell.foreground <= 1) return null;
  const group = io.process(shell.foreground);
  if (group === null || !pane.foreground.includes(group.pid) || group.ppid !== shell.pid || group.group !== group.pid
    || group.session !== shell.session || group.birth < launch.after || group.birth <= shell.birth
    || (recorded !== undefined && (group.pid !== recorded.group || group.birth !== recorded.groupBirth))) return null;

  const inGroup = (node: LinuxProcess) => node.group === group.pid && node.session === shell.session;
  const candidate = (pid: number): GrokIdentity | null => {
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    const cli = io.process(pid);
    if (cli === null || !grokName(cli.name) || cli.birth <= launch.after || !inGroup(cli) || !cwdMatches(pid)
      || (recorded !== undefined && cli.birth !== recorded.birth)) return null;
    const path = [cli];
    let wrapped = false;
    let node = cli;
    while (node.pid !== group.pid && path.length <= MAX_DEPTH) {
      const parent = io.process(node.ppid);
      if (parent === null || !inGroup(parent) || parent.birth > node.birth || path.some((one) => one.pid === parent.pid)) return null;
      wrapped ||= parent.name === 'bwrap';
      path.push(parent);
      node = parent;
    }
    if (!wrapped || !sameProcess(group, node) || path.some((one) => !sameProcess(one, io.process(one.pid)))
      || !sameProcess(shell, io.process(shell.pid)) || !cwdMatches(pid)) return null;
    return { ...launch, group: group.pid, groupBirth: group.birth, pid, birth: cli.birth };
  };
  if (recorded !== undefined) return candidate(recorded.pid);

  const pending = [{ pid: group.pid, depth: 0 }];
  const seen = new Set<number>();
  let found: GrokIdentity | null = null;
  for (const { pid, depth } of pending) {
    if (seen.has(pid) || !Number.isSafeInteger(pid) || pid <= 1) continue;
    if (seen.size >= MAX_PROCESSES || depth > MAX_DEPTH) return null;
    seen.add(pid);
    const node = io.process(pid);
    if (node === null || !inGroup(node)) continue;
    if (grokName(node.name)) {
      const proof = candidate(pid);
      if (proof !== null) {
        if (found !== null) return null;
        found = proof;
        continue;
      }
    }
    const children = io.children(pid);
    if (children === null) return null;
    if (pending.length + children.length > MAX_PROCESSES) return null;
    pending.push(...children.map((child) => ({ pid: child, depth: depth + 1 })));
  }
  return found === null ? null : candidate(found.pid);
}
