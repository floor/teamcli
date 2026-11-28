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
  return (session, pane, seat) => {
    const record = () => recordOf(dir, session, seat);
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
