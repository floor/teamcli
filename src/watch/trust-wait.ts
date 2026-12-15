import { workspaceLabel } from '../file/sections/seats.ts';
import type { TeamFile } from '../file/types.ts';
import { paneHoldsShell } from '../launch/identity.ts';
import { waitingProblem } from '../launch/pause.ts';
import { waitIsOver } from '../launch/waiting-state.ts';
import { acquireSeatLock } from '../launch/seat-lock.ts';
import { updateState, type SeatState } from '../state.ts';
import type { Live } from '../status/compare.ts';
import { readScreen } from './screen.ts';

/** Reconcile only the trust waits captured before this pass's fresh screen/process reads.
 * No pane effect, trust decision, ready-stage promotion or native-presence override is made. */
export function clearResolvedTrustWaits(input: {
  dir: string; session: string; team: TeamFile; live: Live;
  before: Readonly<Record<string, SeatState>>;
}): string[] {
  const { dir, session, team, live, before } = input;
  if (!live.running) return [];
  const candidates = team.seats.filter(seat => !seat.human && !seat.stopped && before[seat.name]?.waiting?.state === 'waiting-owner'
    && before[seat.name]?.waiting?.classification === 'trust');
  const cleared: string[] = [];
  for (const seat of candidates) {
    const prior = before[seat.name]!, pane = prior.pane;
    if (!pane || !prior.launched || !prior.workspace) continue;
    const frame = live.screens[pane], processes = live.processes?.[pane];
    // Missing reads, a shell, a different dialog and a draft prove no resolved trust wait.
    if (!frame || !processes || paneHoldsShell(processes) || !waitIsOver(prior.waiting, readScreen(seat.cli, frame).kind)) continue;
    const lock = acquireSeatLock(dir, session, seat.name);
    if ('held' in lock) continue;
    try {
      const changed = updateState(dir, state => {
        const records = state.sessions[session]?.seats, current = records?.[seat.name];
        // A restart, rebind, answer or new wait that changed any recorded field wins.
        if (!records || !current || JSON.stringify(current) !== JSON.stringify(prior)) return false;
        if (waitingProblem({ agents: () => live.agents, process: () => processes, workspaces: () => live.workspaces, seats: () => records }, {
          seat: seat.name, pane, workspace: prior.workspace, launched: prior.launched,
          label: workspaceLabel(seat), repairLine: `team up ${seat.name}`,
        }) !== null) return false;
        const agent = live.agents.find(one => one.pane === pane);
        if (agent?.session && current.agent_session && agent.session !== current.agent_session) return false;
        delete current.waiting;
        return true;
      }, { writeWhen: value => value });
      if (changed) cleared.push(seat.name);
    } finally { lock.release(); }
  }
  return cleared;
}
