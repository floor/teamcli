// Rebind a seat whose pane was started again around its recorded conversation: a machine
// restart, or the terminal host's session stopped and started (by hand or by the daemon's boot
// restore) within one boot.
//
// `team up --rebind` proves a seat by the process `team` launched: the recorded CLI pid still in
// front of its pane. After any restart no recorded pid can be, so the plain proof refuses every
// restored seat. This proof replaces the pid rule, and only that rule, with three readings that
// together say the pane is the seat's own launch carried across the restart:
//
// 1. the pane is a later process generation than the record: the live shell started after the
//    recorded launch did (the recorded shell's start, else the newest recorded CLI start, read
//    with the same clock as the record), so the record cannot name a newer launch than the pane;
// 2. the pane holds the conversation the record names, exactly, and no other pane of the session
//    reports it: the live agent session equals the recorded one, so a different or a blank
//    conversation is never adopted;
// 3. the declared CLI is in front of the pane.
//
// Anything weaker is refused. The caller has already proven the pane's place (the live agent is
// uniquely placed on the recorded pane, named for this seat or unnamed) and re-reads it after.
import { launchedIdentity, seatProcessVerdict, type LaunchedIdentity } from './identity.ts';
import { reportedAgentIsCli, reportedLiveAgent } from './agent.ts';
import { CLI_PROCESSES, processNameMatches } from '../clis.ts';
import { profileFor } from '../profiles/index.ts';
import type { HerdrAgent, PaneProcesses } from '../herdr.ts';
import type { SeatState } from '../state.ts';
import type { ProcessParent } from '../process-parent-adapter.ts';

/** Clock granularity of a process start reading (one second) plus a small margin. */
export const BOOT_SKEW_MS = 2_000;

export type RebootRebindInput = {
  cli: string;
  /** The state's record: the launched identity, its shell's start, and its conversation. */
  launched: LaunchedIdentity | undefined;
  paneShellStart: number | undefined;
  recordedSession: string | undefined;
  /** The live readings. */
  processes: PaneProcesses | null;
  foreground: readonly string[] | null;
  liveSession: string | undefined;
  /** How many agents of the session report the live conversation (this pane's included). */
  sessionReports: number;
  /** A process's start instant, in the clock the record was written with. */
  startOf: (pid: number) => number | null;
  /** Pid, parent and birth, read together: proves that several foreground processes are one
   *  launch's tree. Absent: a foreground of more than one process is refused. */
  parentOf?: (pid: number) => ProcessParent | null;
};

export type RebootRebind =
  | { ok: true; launched: LaunchedIdentity; shell: number; shellStart: number; tree: ProcessParent[] }
  | { ok: false; why: string };

/** The instant the recorded launch began: its shell's start, else its newest CLI start. */
function recordedLaunchInstant(launched: LaunchedIdentity | undefined, paneShellStart: number | undefined): number | null {
  if (paneShellStart !== undefined) return paneShellStart;
  const starts = launched?.cli_start;
  if (starts === undefined || starts.length === 0 || !starts.every((one) => Number.isSafeInteger(one) && one > 0)) return null;
  return Math.max(...starts);
}

const ANCESTRY_DEPTH = 64;

/**
 * Whether the pane holds a later process generation than the record: no recorded CLI is in front
 * (`replaced`), or the recorded pids are in front but a birth read now positively differs from
 * the recorded one (reused pids). An unreadable birth is not a difference.
 */
export function restartedGeneration(
  launched: LaunchedIdentity | undefined,
  paneShellStart: number | undefined,
  processes: PaneProcesses | null,
  startOf: (pid: number) => number | null,
): boolean {
  const verdict = seatProcessVerdict(launched, processes);
  if (verdict === 'replaced') return true;
  if (verdict !== 'same' || launched === undefined || processes === null) return false;
  const differs = (pid: number, recorded: number | undefined): boolean => {
    if (recorded === undefined) return false;
    const now = startOf(pid);
    return now !== null && now !== recorded;
  };
  if (differs(processes.shell, paneShellStart)) return true;
  const starts = launched.cli_start;
  return starts !== undefined && launched.cli.some((pid, at) => processes.foreground.includes(pid) && differs(pid, starts[at]));
}

/**
 * The recorded generation positively in front: the recorded pids are (`same`), and every birth
 * the record holds reads again, equal: the shell's when the record has `pane_shell_start`, and
 * each recorded CLI pid in front when it has `cli_start`. An unreadable birth is not the same
 * generation. A record holding no births keeps the pid reading alone (records written before them).
 */
export function sameGeneration(
  launched: LaunchedIdentity | undefined,
  paneShellStart: number | undefined,
  processes: PaneProcesses | null,
  startOf: (pid: number) => number | null,
): boolean {
  if (launched === undefined || processes === null || seatProcessVerdict(launched, processes) !== 'same') return false;
  if (paneShellStart !== undefined && startOf(processes.shell) !== paneShellStart) return false;
  const starts = launched.cli_start;
  if (starts === undefined) return true;
  if (starts.length !== launched.cli.length) return false;
  return launched.cli.every((pid, at) => !processes.foreground.includes(pid) || startOf(pid) === starts[at]);
}

/** Several foreground processes must be one tree: exactly one is the shell's child, and every
 *  other descends from it within a bounded walk, each parent born no later than its child. The
 *  nodes read are returned, so the caller can read them again (pid, parent and birth) at the
 *  last check before its write. One process needs no tree; null is no tree. */
function oneLaunchTree(cli: readonly number[], shell: number, parentOf: ((pid: number) => ProcessParent | null) | undefined): ProcessParent[] | null {
  if (cli.length === 1) return [];
  if (parentOf === undefined) return null;
  const seen = new Map<number, ProcessParent>();
  const read = (pid: number): ProcessParent | null => {
    const known = seen.get(pid);
    if (known !== undefined) return known;
    const node = parentOf(pid);
    if (node === null || node.pid !== pid || !Number.isSafeInteger(node.ppid) || !Number.isSafeInteger(node.birth) || node.birth <= 0) return null;
    const kept = { pid: node.pid, ppid: node.ppid, birth: node.birth };
    seen.set(pid, kept);
    return kept;
  };
  for (const pid of cli) if (read(pid) === null) return null;
  const roots = cli.filter((pid) => read(pid)?.ppid === shell);
  if (roots.length !== 1) return null;
  const root = roots[0]!;
  for (const pid of cli) {
    if (pid === root) continue;
    let child = read(pid)!;
    let reached = false;
    for (let depth = 0; depth < ANCESTRY_DEPTH; depth++) {
      if (child.ppid <= 1 || child.ppid === shell) break;
      const parent = read(child.ppid);
      if (parent === null || parent.birth > child.birth) break;
      if (parent.pid === root) { reached = true; break; }
      child = parent;
    }
    if (!reached) return null;
  }
  return [...seen.values()];
}

/** The tree read again: every node still has its pid, parent and birth. */
export function launchTreeStands(tree: readonly ProcessParent[], parentOf: ((pid: number) => ProcessParent | null) | undefined): boolean {
  if (tree.length === 0) return true;
  if (parentOf === undefined) return false;
  return tree.every((node) => {
    const now = parentOf(node.pid);
    return now !== null && now.pid === node.pid && now.ppid === node.ppid && now.birth === node.birth;
  });
}

export function rebootRebindProof(input: RebootRebindInput): RebootRebind {
  const no = (why: string) => ({ ok: false as const, why });
  if (!restartedGeneration(input.launched, input.paneShellStart, input.processes, input.startOf)) {
    return no('the pane does not hold a later process generation than the recorded launch');
  }
  const recorded = input.recordedSession;
  if (recorded === undefined || recorded === '' || input.liveSession !== recorded) {
    return no('the pane does not hold the recorded launched CLI process, and its conversation is not the one the record names');
  }
  if (input.sessionReports !== 1) {
    return no('the pane does not hold the recorded launched CLI process, and its conversation is not reported by this pane alone');
  }
  const names = profileFor(input.cli)?.processNames ?? [];
  if (!reportedLiveAgent(input.foreground, names)) {
    return no(`the pane does not hold the recorded launched CLI process, and ${input.cli} is not in front of it`);
  }
  const launchedAt = recordedLaunchInstant(input.launched, input.paneShellStart);
  if (launchedAt === null) {
    return no('the pane does not hold the recorded launched CLI process, and the record has no start to date its launch');
  }
  const next = launchedIdentity(input.processes, input.startOf);
  if (next === null) return no('the pane does not hold the recorded launched CLI process, and its live process cannot be read');
  // Every process recorded carries its birth: a record without them would let the typed proof
  // trust pids alone.
  if (next.cli_start === undefined) return no('the pane does not hold the recorded launched CLI process, and a live process birth cannot be read');
  const tree = oneLaunchTree(next.cli, next.shell, input.parentOf);
  if (tree === null) {
    return no('the pane does not hold the recorded launched CLI process, and its foreground is not one launch\'s process tree');
  }
  const shellStart = input.startOf(next.shell);
  // The same shell (or a reused pid) started no later than the recorded launch is refused here.
  if (shellStart === null || shellStart < launchedAt + BOOT_SKEW_MS) {
    return no('the pane does not hold the recorded launched CLI process, and its live shell is not a later start than the recorded launch');
  }
  return { ok: true, launched: next, shell: next.shell, shellStart, tree };
}

/** What proves a launch from its record alone. */
export type LaunchRecord = { launched?: LaunchedIdentity; pane_shell?: number; pane_shell_start?: number };

export type OwnLaunchInput = {
  cli: string;
  recorded: LaunchRecord;
  processes: PaneProcesses | null;
  startOf: (pid: number) => number | null;
  /** A process's parent and command name. Arguments are never read. */
  readProcess: (pid: number) => { ppid: number; name: string } | null;
};

/** Interpreter names a CLI's own children run under: their name alone says no CLI. */
const INTERPRETERS = new Set(['node', 'bun', 'python', 'python3', 'ruby', 'deno']);
const OTHER_CLIS = CLI_PROCESSES.filter((name) => !INTERPRETERS.has(name));

/**
 * Whether the seat's own launch is in front of its pane: the one proof an unnamed pane is stopped,
 * rebound or read as the seat's by. The recorded shell and the recorded CLI itself — its anchor, or
 * the one recorded process under its CLI's names, never a helper or a wrapper's child — each read
 * now at its recorded birth, the CLI under that shell, and nothing else in front but its own,
 * none of it under any CLI's name: a recorded process at its birth on the CLI's branch, or its child. A
 * birth not recorded, not read or not equal, and any other process in front, prove nothing.
 */
export function ownLaunchInFront(input: OwnLaunchInput): boolean {
  const { recorded, processes, startOf, readProcess } = input;
  const launched = recorded.launched;
  const starts = launched?.cli_start;
  const names = profileFor(input.cli)?.processNames ?? [];
  if (launched === undefined || starts === undefined || starts.length !== launched.cli.length || recorded.pane_shell_start === undefined || processes === null || names.length === 0) return false;
  const shell = processes.shell;
  if (shell !== launched.shell || (recorded.pane_shell !== undefined && recorded.pane_shell !== shell)) return false;
  if (startOf(shell) !== recorded.pane_shell_start) return false;
  const front = processes.foreground.filter((pid) => pid !== shell);
  const bornAsRecorded = (pid: number): boolean => {
    const at = launched.cli.indexOf(pid);
    return at !== -1 && startOf(pid) === starts[at];
  };
  const named = (pid: number): boolean => {
    const node = readProcess(pid);
    return node !== null && processNameMatches(node.name, names);
  };
  const own = front.filter((pid) => bornAsRecorded(pid) && named(pid) && (launched.cli_anchor === undefined || pid === launched.cli_anchor));
  if (own.length !== 1) return false;
  const cli = own[0]!;
  /** The pids from `pid` up to the shell, or null where the walk does not reach it. */
  const branch = (pid: number): number[] | null => {
    const path: number[] = [];
    for (let at = pid, depth = 0; depth < ANCESTRY_DEPTH; depth++) {
      path.push(at);
      const node = readProcess(at);
      if (node === null || node.ppid <= 1) return null;
      if (node.ppid === shell) return path;
      at = node.ppid;
    }
    return null;
  };
  const above = branch(cli);
  if (above === null) return false;
  return front.every((pid) => {
    if (pid === cli) return true;
    const node = readProcess(pid);
    // Every one but the CLI itself, a recorded one too: any CLI's name makes the foreground mixed.
    if (node === null || processNameMatches(node.name, OTHER_CLIS) || (processNameMatches(node.name, names) && !INTERPRETERS.has(node.name))) return false;
    if (launched.cli.includes(pid)) return bornAsRecorded(pid) && (above.includes(pid) || branch(pid)?.includes(cli) === true);
    return branch(pid)?.includes(cli) === true;
  });
}

/**
 * The host's one entry on the seat's recorded pane, listed under no name, while its own launch is
 * proven in front of it (`ownLaunchInFront`): the seat, its name dropped by the host. Undefined
 * where any of it is not so: another CLI or workspace, the seat's name on another pane, or another
 * seat's record of this one.
 */
export function ownProcessEntry(input: OwnLaunchInput & {
  name: string;
  recorded: LaunchRecord & Pick<SeatState, 'pane' | 'workspace'>;
  agents: readonly HerdrAgent[];
  records: Readonly<Record<string, Pick<SeatState, 'pane'>>>;
}): HerdrAgent | undefined {
  const { name, recorded, agents } = input;
  if (recorded.pane === undefined || agents.some((one) => one.name === name)) return undefined;
  if (Object.entries(input.records).some(([other, held]) => other !== name && held.pane === recorded.pane)) return undefined;
  const on = agents.filter((one) => one.pane === recorded.pane);
  const entry = on[0];
  if (on.length !== 1 || entry === undefined || (entry.name !== null && entry.name !== '')) return undefined;
  if (recorded.workspace !== undefined && entry.workspace !== '' && entry.workspace !== recorded.workspace) return undefined;
  if (!reportedAgentIsCli(entry.agent, input.cli, profileFor(input.cli)?.processNames ?? [])) return undefined;
  return ownLaunchInFront(input) ? entry : undefined;
}
