// A scripted seat process for the stop (src/launch/stop-signal.ts): the pane holds the seat's
// recorded shell and, while the scripted CLI runs, its recorded CLI pid. The pids and births are
// the record's own, so the stop's proof reads the pane the test's launch recorded; a seat with no
// record gets a shell (10) and a CLI (11). A signal ends the scripted CLI unless the test says it
// ignores that signal. Nothing here touches a real process.
import { readState } from '../../src/state.ts';
import type { StopIo, StopRecord } from '../../src/launch/stop-signal.ts';
import type { PaneProcesses } from '../../src/herdr.ts';
import { profileFor } from '../../src/profiles/index.ts';

export type FakeCli = {
  /** Whether the CLI still runs on this pane. */
  running(pane: string): boolean;
  /** The CLI on this pane ended. */
  end(pane: string): void;
  /** Signals the scripted CLI does not die of. */
  ignores?: readonly ('SIGTERM' | 'SIGKILL')[];
  /** The CLI's process name; default: the record's seat CLI profile's first process name. */
  name?: string;
  /** The pane's text once the CLI is gone; default: an empty shell prompt. */
  prompt?: string;
  /** The panes of the seat's workspace; default: the pane alone. */
  panes?: string[] | null;
  /** Every signal sent, as `pid:SIGNAL`. */
  signals?: string[];
  /** The pane's process reading as the test's own launch reports it while the CLI runs (a seat the
   *  host restored runs pids its record does not name). Absent: the record's own pids. */
  processes?: (pane: string, session: string) => PaneProcesses | null | undefined;
};

function recordOf(dir: string | (() => string), session: string, seat: string): StopRecord | undefined {
  try {
    return readState(typeof dir === 'string' ? dir : dir()).sessions[session]?.seats[seat];
  } catch {
    return undefined;
  }
}

/** The `stopIo` a fake DownLaunch or UpLaunch carries. `dir` is the team folder whose state the
 *  stop reads its record from; `cli` scripts the pane. */
export function stopIoFor(dir: string | (() => string), cli: FakeCli, cliName = 'claude-code'): (session: string, pane: string, seat: string) => StopIo {
  // The process outlives its record: a stop that drops the record leaves the same shell.
  const kept = new Map<string, StopRecord>();
  return (session, pane, seat) => {
    const record = () => {
      const now = recordOf(dir, session, seat);
      if (now !== undefined) kept.set(`${session}/${pane}/${seat}`, now);
      return now ?? kept.get(`${session}/${pane}/${seat}`);
    };
    const own = () => cli.processes?.(pane, session) ?? null;
    const shellOf = () => own()?.shell ?? record()?.pane_shell ?? record()?.launched?.shell ?? 10;
    const cliPids = () => {
      const reading = own();
      if (reading) return reading.foreground.filter((pid) => pid !== reading.shell);
      return record()?.launched?.cli ?? [11];
    };
    const name = cli.name ?? profileFor(cliName)?.processNames[0]?.replace(/\*$/, '') ?? 'claude';
    let at = 0;
    return {
      processes: () => {
        if (!cli.running(pane)) return { shell: shellOf(), foreground: [shellOf()] };
        // The test's own reading, exactly as its launch reports it; else the record's pids.
        return own() ?? { shell: shellOf(), foreground: [shellOf(), ...cliPids()] };
      },
      startOf: (pid) => {
        const held = record();
        if (pid === shellOf()) return held?.pane_shell_start ?? 1;
        const index = cliPids().indexOf(pid);
        return held?.launched?.cli_start?.[index] ?? 1;
      },
      readProcess: (pid) => (pid === shellOf() ? { ppid: 1, name: 'zsh' } : { ppid: shellOf(), name }),
      namedHere: () => true,
      // Once its CLI is gone the pane is its shell at an empty prompt, alone in its workspace.
      shellText: () => (cli.running(pane) ? '' : cli.prompt ?? '~/acme\n❯ '),
      panesOf: () => (cli.panes === undefined ? [pane] : cli.panes),
      signal(pid, signal) {
        cli.signals?.push(`${pid}:${signal}`);
        if (!(cli.ignores ?? []).includes(signal)) cli.end(pane);
        return true;
      },
      sleep: async (ms) => { at += ms; },
      now: () => at,
    };
  };
}

/** The `stopIo` of a pane whose CLI has already left: its shell alone, at an empty prompt. */
export function exitedStopIo(dir: string | (() => string)): (session: string, pane: string, seat: string) => StopIo {
  return stopIoFor(dir, { running: () => false, end: () => {} });
}
