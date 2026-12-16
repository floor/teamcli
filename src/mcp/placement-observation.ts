import { processCallerSources, type CallerSources } from '../caller.ts';
import { agentListAsync, foregroundArgv0, paneProcessInfoAsync, paneProcessesOf, paneRootPidOf, type HerdrAgent, type PaneProcesses } from '../herdr.ts';
import type { Io } from '../io.ts';
import { processStartOf } from '../launch/codex-endpoint.ts';

const TTL_MS = 2_000;
export const PLACEMENT_READ_TIMEOUT_MS = 1_500;

type Observation = { pane: string; agents: HerdrAgent[]; shell: number; processes: PaneProcesses | null; foreground: string[] | null; birth: number; observedAt: number };

type Reads = {
  agents: typeof agentListAsync;
  paneInfo: typeof paneProcessInfoAsync;
  birth: typeof processStartOf;
  now(): number;
};

const realReads: Reads = { agents: agentListAsync, paneInfo: paneProcessInfoAsync, birth: processStartOf, now: () => performance.now() };

/** Cache the terminal-host observations only. Every use still proves caller ancestry, the
 * pane and launch from current state, process births and the declaration. No stale observation
 * falls back to a synchronous host query. */
export function placementObservation(
  io: Io,
  session: string,
  paneOf: () => string | undefined,
  report?: (elapsed: number, ready: boolean, at: Date) => void,
  reads = realReads,
) {
  const controller = new AbortController();
  const options = { timeoutMs: PLACEMENT_READ_TIMEOUT_MS, signal: controller.signal };
  let observed: Observation | null = null;
  let flight: Promise<void> | null = null;
  const current = (): Observation | null => {
    if (observed === null || reads.now() - observed.observedAt >= TTL_MS || paneOf() !== observed.pane) return null;
    return observed;
  };

  const refresh = (): Promise<void> => {
    if (flight !== null) return flight;
    const pane = paneOf();
    if (pane === undefined || controller.signal.aborted) return Promise.resolve();
    const at = new Date();
    const started = reads.now();
    flight = Promise.all([reads.agents(session, options), reads.paneInfo(pane, session, options)]).then(([agents, info]) => {
      const shell = paneRootPidOf(info);
      const birth = shell === null ? null : reads.birth(shell);
      const ended = reads.now();
      observed = controller.signal.aborted || agents === null || shell === null || birth === null
        || pane !== paneOf() || ended - started >= TTL_MS
        ? null : { pane, agents, shell, processes: paneProcessesOf(info), foreground: foregroundArgv0(info), birth, observedAt: started };
    }).catch(() => {
      observed = null;
    }).finally(() => {
      flight = null;
      report?.(Math.round(reads.now() - started), observed !== null, at);
    });
    return flight;
  };

  const available = (): boolean => current() !== null;
  const prepare = (): Promise<void> => available() ? Promise.resolve() : refresh();
  const get = (): CallerSources | null => {
    const value = current();
    if (value === null) return null;
    if (reads.birth(value.shell) !== value.birth) {
      observed = null;
      return null;
    }
    if (current() === null) return null;
    return {
      ...processCallerSources(io, session),
      agents: () => value.agents,
      paneRootPid: (pane) => pane === value.pane ? value.shell : null,
      paneProcesses: (pane) => pane === value.pane ? value.processes : null,
      foreground: (pane) => pane === value.pane ? value.foreground : null,
      repairName: false,
    };
  };

  return { prepare, available, get, stop: () => { controller.abort(); observed = null; } };
}
