// Stopping a seat ends the CLI process TeamCLI launched. Nothing is typed into its pane.
//
// Typing the CLI's exit text failed for good under Codex's slash popup ("› /exit  exit Codex"):
// the Enter took the popup, the text stayed in the box, and the run left the seat "not back at
// its shell". From 2026-11-22 on, every stop of a GPT seat could leave `/exit` unsent there. A
// signal has no box to land in.
//
// The pid is verified as the seat's own CLI before any signal, and verified again before each one:
// - the pane's shell is the recorded shell (and, when the record has it, born at the recorded
//   instant);
// - with a launch record, the target is a recorded CLI pid still in front, at its recorded birth
//   when the record has one: the anchor the launch verified, or the one recorded pid whose process
//   name is one the CLI runs under;
// - with no record (a seat launched before records), or on a pane the caller already proved is
//   the seat (a relaunch of a seat the terminal host restored, whose record names the launch
//   before the restore; the pane must still be exactly the proven reading), the one foreground
//   process that is a direct child of the pane's shell under one of the CLI's process names — on
//   a pane the terminal host names for this seat, unless the caller's proof already stands for it;
// - never the pane's shell, never pid 1 or below, never this process.
// Anything else is refused with its reason, and nothing is signalled. There is no name-based kill.
//
// The stop is SIGTERM, then a wait for the pane to be back at its shell within the profile's exit
// time, then at most one SIGKILL to that same verified pid. A CLI keeps its conversation on disk as
// it goes, so a resume after a signal reads the same conversation as one after a typed exit.
import { readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { relative, resolve } from 'node:path';
import { agentList, evictHerdrAgentList, evictHerdrPaneProcessInfo, paneForegroundCwd, paneProcesses, paneRead, workspacePanes, type PaneProcesses } from '../herdr.ts';
import { processNameMatches } from '../clis.ts';
import { readWithPs } from '../caller.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { processStartOf } from './codex-endpoint.ts';
import { paneHoldsOnlyShell, type LaunchedIdentity } from './identity.ts';
import { linuxGrokProcesses, proveGrokProcess, type GrokIdentity, type GrokProcessReads } from './linux-grok.ts';

/** What the stop knows of the seat's launch: the state's own record. */
export type StopRecord = {
  launched?: LaunchedIdentity;
  pane_shell?: number;
  pane_shell_start?: number;
};

export type StopIo = {
  /** The pane's process identity now, or null when the terminal host cannot tell. */
  processes(): PaneProcesses | null;
  /** A process's start instant (epoch ms), or null when it is gone or unreadable. */
  startOf(pid: number): number | null;
  /** A process's parent and command name, or null. Names only: arguments are never read. */
  readProcess(pid: number): { ppid: number; name: string } | null;
  grokProcesses?: GrokProcessReads;
  /** The bundled Cursor executable in the kernel's process metadata, with no argv read. */
  cursorRuntime?(pid: number): string | null;
  /** Whether the terminal host names this seat on this pane, for a seat with no launch record. */
  namedHere(): boolean;
  /** Sends the signal. False when it could not be sent (the process is gone, or refused). */
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean;
  /** The pane's text now, for the close's shell prompt (src/launch/stop-guard.ts). Absent: no close. */
  shellText?(): string | null;
  /** The folder the pane's shell stands in, for a prompt that draws it. */
  shellCwd?(): string | null;
  /** The panes a workspace holds now, or null. Absent: no close. */
  panesOf?(workspace: string): string[] | null;
  sleep(ms: number): Promise<void>;
  now(): number;
};

type SignalTarget = { pid: number; start: number | null; shell: number; grok?: GrokIdentity; cursor?: { runtime: string; shellStart: number } };

export type StopTarget =
  | ({ kind: 'target' } & SignalTarget)
  | { kind: 'gone' }
  | { kind: 'refused'; why: string };

/** The one pid a stop may signal, read fresh. `proven` is a pane reading the caller already
 *  proved is this seat by other means — a relaunch's conversation or structure proof of a seat the
 *  terminal host restored, whose record still names the launch before the restore. With it the
 *  record's pids are not asked: the pane must still be exactly that reading (the same shell, the
 *  same foreground set), and the target is its one direct child of the shell under the CLI's
 *  process names, on a pane the terminal host names for this seat. */
export function stopTarget(record: StopRecord | undefined, processNames: readonly string[], io: StopIo, proven?: PaneProcesses | null): StopTarget {
  const refused = (why: string): StopTarget => ({ kind: 'refused', why });
  const pane = io.processes();
  if (pane === null) return refused('the pane process identity cannot be read');
  if (paneHoldsOnlyShell(pane)) return { kind: 'gone' };
  if (proven !== undefined && proven !== null) {
    const same = pane.shell === proven.shell && pane.foreground.length === proven.foreground.length
      && pane.foreground.every((pid) => proven.foreground.includes(pid));
    if (!same) return refused('the pane is no longer the reading its proof was made on');
    // The caller's proof (a conversation, or the restore's structure) stands for the seat here:
    // a pane the terminal host restored is often still unnamed until the relaunch renames it.
    return (record?.launched !== undefined && processNames.includes('cursor-agent') ? cursorTreeTarget(pane, io) : null)
      ?? treeTarget(pane, processNames, io, false);
  }
  const launched = record?.launched;
  const recordedShell = record?.pane_shell ?? launched?.shell;
  if (recordedShell !== undefined) {
    if (pane.shell !== recordedShell) return refused('the pane shell is not the recorded shell');
    if (record?.pane_shell_start !== undefined && io.startOf(pane.shell) !== record.pane_shell_start) {
      return refused('the pane shell was not born at the recorded instant');
    }
  }
  if (launched?.grok !== undefined && processNames.includes('grok')) {
    const grok = launched.grok;
    if (!grok || !Number.isSafeInteger(grok.pid) || grok.pid === process.pid || grok.pid <= 1 || io.grokProcesses === undefined
      || proveGrokProcess(pane, grok, io.grokProcesses, grok) === null) {
      return refused('the recorded Grok process is no longer proven through its foreground sandbox');
    }
    return { kind: 'target', pid: grok.pid, start: null, shell: pane.shell, grok };
  }
  const front = pane.foreground.filter((pid) => pid !== pane.shell && pid > 1 && pid !== process.pid);
  const named = (pid: number): boolean => {
    const node = io.readProcess(pid);
    return node !== null && processNameMatches(node.name, processNames);
  };
  if (launched !== undefined) {
    const starts = launched.cli_start;
    const born = (pid: number): number | null => {
      if (starts === undefined || starts.length !== launched.cli.length) return null;
      return starts[launched.cli.indexOf(pid)] ?? null;
    };
    const recorded = front.filter((pid) => launched.cli.includes(pid)).filter((pid) => {
      const start = born(pid);
      return start === null || io.startOf(pid) === start;
    });
    if (recorded.length === 0) return refused('no process the launch recorded is in front of the pane shell');
    const anchor = launched.cli_anchor;
    if (anchor !== undefined && recorded.includes(anchor) && io.readProcess(anchor)?.ppid === pane.shell) {
      return { kind: 'target', pid: anchor, start: born(anchor) ?? io.startOf(anchor), shell: pane.shell };
    }
    const cursor = record?.pane_shell_start !== undefined && starts?.length === launched.cli.length
      && processNames.includes('cursor-agent') ? cursorTreeTarget(pane, io) : null;
    if (cursor !== null && recorded.includes(cursor.pid)) return cursor;
    const cli = recorded.filter(named);
    if (cli.length !== 1) return refused(cli.length === 0 ? 'no recorded process runs under the CLI\'s process names' : 'more than one recorded process runs under the CLI\'s process names');
    const pid = cli[0]!;
    return { kind: 'target', pid, start: born(pid) ?? io.startOf(pid), shell: pane.shell };
  }
  // A recorded shell of a pane the record names ties the pane; the guard asks the host's name.
  return treeTarget(pane, processNames, io, recordedShell === undefined);
}

/** The pane's one foreground process that is a direct child of its shell under the CLI's process
 *  names, on a pane the terminal host names for this seat. */
function treeTarget(pane: PaneProcesses, processNames: readonly string[], io: StopIo, askName = true): StopTarget {
  const refused = (why: string): StopTarget => ({ kind: 'refused', why });
  if (askName && !io.namedHere()) return refused('the terminal host does not name this seat on this pane');
  const front = pane.foreground.filter((pid) => pid !== pane.shell && pid > 1 && pid !== process.pid);
  const cli = front.filter((pid) => {
    const node = io.readProcess(pid);
    return node !== null && node.ppid === pane.shell && processNameMatches(node.name, processNames);
  });
  if (cli.length !== 1) return refused(cli.length === 0 ? 'no process in front of the pane shell runs under the CLI\'s process names' : 'more than one process in front of the pane shell runs under the CLI\'s process names');
  const pid = cli[0]!;
  return { kind: 'target', pid, start: io.startOf(pid), shell: pane.shell };
}

/** Cursor's Linux launcher execs its bundled Node under the shell. Node may report its
 * thread name instead of the CLI name. This is used only after the caller proved the pane
 * or a launch record proved this exact process generation. A bare name never admits it. */
function cursorTreeTarget(pane: PaneProcesses, io: StopIo): Extract<StopTarget, { kind: 'target' }> | null {
  const front = pane.foreground.filter((pid) => pid !== pane.shell);
  const pid = front[0];
  if (front.length !== 1 || pid === undefined || pid <= 1 || pid === process.pid || io.readProcess(pid)?.ppid !== pane.shell) return null;
  const runtime = io.cursorRuntime?.(pid);
  const shellStart = io.startOf(pane.shell);
  const start = io.startOf(pid);
  if (!runtime || shellStart === null || start === null || start < shellStart) return null;
  return { kind: 'target', pid, start, shell: pane.shell, cursor: { runtime, shellStart } };
}

function linuxCursorRuntime(pid: number): string | null {
  try {
    const exe = readlinkSync(`/proc/${pid}/exe`);
    const bundled = relative(resolve(homedir(), '.local/share/cursor-agent/versions'), exe);
    return /^\d{4}\.\d{2}\.\d{2}-[a-z0-9]+\/node$/.test(bundled) ? exe : null;
  } catch {
    return null;
  }
}

/** The same pid, still the same process: in front of the same shell of the pane, at the same birth. */
function stillTarget(target: SignalTarget, io: StopIo): boolean {
  const pane = io.processes();
  if (target.grok !== undefined) {
    return io.grokProcesses !== undefined && proveGrokProcess(pane, target.grok, io.grokProcesses, target.grok) !== null;
  }
  if (pane === null || pane.shell !== target.shell || !pane.foreground.includes(target.pid)) return false;
  if (target.cursor !== undefined) {
    const fresh = cursorTreeTarget(pane, io);
    return fresh !== null && fresh.pid === target.pid && fresh.start === target.start
      && fresh.cursor?.runtime === target.cursor.runtime && fresh.cursor.shellStart === target.cursor.shellStart;
  }
  return target.start === null || io.startOf(target.pid) === target.start;
}

export type StopOutcome =
  | { ok: true; how: 'gone' | 'term' | 'kill'; pid?: number }
  | { ok: false; why: string };

const POLL_MS = 500;
/** The wait after the one SIGKILL: the kernel ends the process at once, the pane redraws its
 *  prompt a moment later. */
const KILL_WAIT_S = 5;

async function backAtShell(io: StopIo, seconds: number): Promise<boolean> {
  const deadline = io.now() + seconds * 1000;
  for (;;) {
    if (paneHoldsOnlyShell(io.processes())) return true;
    if (io.now() >= deadline) return false;
    const before = io.now();
    await io.sleep(POLL_MS);
    // A clock that does not move would never reach the deadline.
    if (io.now() <= before) return paneHoldsOnlyShell(io.processes());
  }
}

/** Ends the seat's CLI: SIGTERM, a wait of `seconds` for the shell, then one SIGKILL to the same
 *  verified pid and a short wait. Nothing is typed. A refusal signals nothing. `refusal` is the
 *  caller's own proof of the seat, asked right before each of the two signals: a reason it names
 *  ends the stop there. */
export async function stopSeatProcess(record: StopRecord | undefined, processNames: readonly string[], seconds: number, io: StopIo, proven?: PaneProcesses | null, refusal?: (signal: 'SIGTERM' | 'SIGKILL') => string | null): Promise<StopOutcome> {
  const target = stopTarget(record, processNames, io, proven);
  if (target.kind === 'gone') return { ok: true, how: 'gone' };
  if (target.kind === 'refused') return { ok: false, why: `${target.why}; nothing was signalled` };
  const before = refusal?.('SIGTERM') ?? null;
  if (before !== null) return { ok: false, why: `${before}; nothing was signalled` };
  if (!stillTarget(target, io)) return { ok: false, why: 'the CLI process changed before the signal; nothing was signalled' };
  if (!io.signal(target.pid, 'SIGTERM')) {
    if (await backAtShell(io, 1)) return { ok: true, how: 'term', pid: target.pid };
    return { ok: false, why: `the stop signal to pid ${target.pid} could not be sent` };
  }
  if (await backAtShell(io, seconds)) return { ok: true, how: 'term', pid: target.pid };
  // One escalation, to that same process only, and only while the caller's proof still stands.
  const still = refusal?.('SIGKILL') ?? null;
  if (still !== null) return { ok: false, why: `${still}; pid ${target.pid} got SIGTERM and no SIGKILL` };
  if (!stillTarget(target, io)) {
    if (await backAtShell(io, 1)) return { ok: true, how: 'term', pid: target.pid };
    return { ok: false, why: `pid ${target.pid} left, and the pane was not back at its shell in ${seconds} s` };
  }
  io.signal(target.pid, 'SIGKILL');
  if (await backAtShell(io, KILL_WAIT_S)) return { ok: true, how: 'kill', pid: target.pid };
  return { ok: false, why: `the pane was not back at its shell after SIGTERM and SIGKILL to pid ${target.pid}` };
}

/** The live readers and the signal, for a seat on `pane` of `session` (`default` is herdr's own).
 *  Each read is fresh: the stop never decides on a reading older than its own step. */
export function liveStopIo(session: string, pane: string, seat: string): StopIo {
  const aim = session === 'default' ? undefined : session;
  return {
    processes: () => {
      evictHerdrPaneProcessInfo(pane, aim);
      return paneProcesses(pane, aim);
    },
    startOf: processStartOf,
    ...(linuxGrokProcesses === undefined ? {} : { grokProcesses: linuxGrokProcesses }),
    ...(process.platform === 'linux' ? { cursorRuntime: linuxCursorRuntime } : {}),
    readProcess: readWithPs,
    namedHere: () => {
      evictHerdrAgentList(aim);
      return (agentList(aim) ?? []).some((agent) => agent.pane === pane && agent.name === seat);
    },
    shellText: () => paneRead(pane, 200, aim),
    shellCwd: () => paneForegroundCwd(pane, aim),
    panesOf: (workspace) => workspacePanes(workspace, aim),
    signal(pid, signal) {
      if (pid <= 1 || pid === process.pid) return false;
      try {
        hostedCommit('process.kill');
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}
