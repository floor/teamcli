import { join } from 'node:path';
import type { Launch } from '../commands/up.ts';
import { workspaceLabel } from '../file/sections/seats.ts';
import { readTeamText } from '../file/team-text.ts';
import type { TeamFile } from '../file/types.ts';
import type { HerdrWorkspace } from '../herdr.ts';
import { seatProcessVerdict } from '../launch/identity.ts';
import { waitingProblem } from '../launch/pause.ts';
import { acquireSeatLock } from '../launch/seat-lock.ts';
import { withNamingLock } from '../registry/names.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';
import { readState } from '../state.ts';

export type ConfigLabelHost = Pick<Launch, 'agents' | 'processInfo' | 'processStartOf' | 'workspacePanes' | 'renameWorkspace'> & {
  workspaces(session: string): HerdrWorkspace[] | null;
};

/** A config name edit changes presentation, not a seat's identity. Relabel only a live
 * workspace still proved against the old declaration. A same-value repair pins the observed
 * title instead, but still requires the complete independent pane/process proof. Neither the
 * state nor the title alone admits an effect. Locks and fresh checks fence concurrent starts. */
export async function syncLiveLabels(input: {
  home: string; root: string; file: string; text: string; env: NodeJS.ProcessEnv;
  before: TeamFile; after: TeamFile; host?: ConfigLabelHost;
  /** Internal: an admitted same-value set may repair only this resolved technical seat. */
  repairSeat?: string;
}): Promise<string[]> {
  const { home, root, file, text, env, before, after } = input;
  const changes = after.seats.flatMap(seat => {
    const old = before.seats.find(item => item.name === seat.name);
    if (old === undefined) return [];
    const same = workspaceLabel(old) === workspaceLabel(seat);
    return same && input.repairSeat !== seat.name ? []
      : [{ seat: seat.name, old: workspaceLabel(old), next: workspaceLabel(seat), repair: same }];
  });
  if (changes.length === 0) return [];
  const sessions = new Set([before.session, getTeam(home, teamIdOf(root))?.session].filter((s): s is string => s !== undefined));
  const dir = join(root, '.agents'); const notes: string[] = [];
  let host = input.host;
  for (const change of changes) for (const session of sessions) {
    const initial = readState(dir).sessions[session]?.seats[change.seat];
    if (initial?.pane === undefined) continue; // An unlaunched seat has no live label to change.
    const left = (why: string) => `team config: ${change.seat}: workspace label was not changed (${why}); verify its recorded pane and process, then run team restart ${change.seat}\n`;
    if (initial.workspace === undefined || initial.launched === undefined) {
      notes.push(left('its recorded workspace or process identity is missing')); continue;
    }
    if (host === undefined) {
      const { realSources } = await import('../commands/up.ts');
      host = { ...realSources.launch!, workspaces: s => realSources.workspaces?.(s) ?? null };
    }
    const live = host;
    try {
      const note = withNamingLock(home, () => {
        const lock = acquireSeatLock(dir, session, change.seat);
        if ('held' in lock) return left('its seat is busy');
        try {
          if (readTeamText(file, { home, env }) !== text) return left('the configured name changed again');
          const held = readState(dir).sessions[session]?.seats[change.seat];
          if (held?.pane === undefined || held.workspace === undefined || held.launched === undefined) return left('its recorded identity changed');
          const { pane, workspace, launched } = held;
          const snapshot = JSON.stringify(held);
          const spaces = live.workspaces(session)?.filter(space => space.id === workspace);
          if (spaces?.length !== 1) return left('its workspace label cannot be read uniquely');
          if (spaces[0]!.label === change.next) return undefined;
          const oldLabel = change.repair ? spaces[0]!.label : change.old;
          const prove = (): string | null => {
            const problem = waitingProblem({
              agents: () => live.agents(session, true),
              workspaces: () => live.workspaces(session),
              process: () => live.processInfo?.(session, pane, true) ?? null,
              seats: () => readState(dir).sessions[session]?.seats ?? null,
              workspacePanes: id => live.workspacePanes?.(session, id) ?? null,
            }, { seat: change.seat, pane, workspace, label: oldLabel, launched, repairLine: `team restart ${change.seat}` });
            if (problem !== null) return problem.reason;
            const agents = live.agents(session, true);
            if (agents === null || agents.filter(a => a.pane === pane).length > 1
              || agents.some(a => a.name === change.seat && a.pane !== pane)) return 'its live seat binding is not unique';
            const panes = live.workspacePanes?.(session, workspace);
            if (panes?.length !== 1 || panes[0] !== pane) return 'its workspace does not exclusively hold its recorded pane';
            const processes = live.processInfo?.(session, pane, true);
            if (seatProcessVerdict(launched, processes) !== 'same') return 'its recorded process changed';
            if (held.pane_shell !== undefined || held.pane_shell_start !== undefined) {
              if (held.pane_shell !== launched.shell || held.pane_shell_start === undefined
                || live.processStartOf?.(launched.shell) !== held.pane_shell_start) return 'its recorded shell birth does not match';
            }
            if (launched.cli_start !== undefined && (launched.cli_start.length !== launched.cli.length
              || launched.cli.some((pid, at) => processes?.foreground.includes(pid) && live.processStartOf?.(pid) !== launched.cli_start![at]))) {
              return 'its recorded CLI birth does not match';
            }
            return JSON.stringify(readState(dir).sessions[session]?.seats[change.seat]) === snapshot ? null : 'its seat record changed';
          };
          // Re-read the live identity immediately before the effect; the first proof is
          // not a lease on a pane that can be replaced while its metadata is being read.
          let problem = prove();
          if (problem === null) problem = prove();
          if (problem !== null) return left(problem);
          if (readTeamText(file, { home, env }) !== text) return left('the configured name changed again');
          if (live.renameWorkspace?.(session, workspace, change.next) !== true) return left('the workspace rename failed');
          return `team config: ${change.seat}: workspace label updated to ${change.next}\n`;
        } finally { lock.release(); }
      });
      if (note !== undefined) notes.push(note);
    } catch { notes.push(left('its live identity could not be checked')); }
  }
  return notes;
}
