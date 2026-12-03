import { dirname } from 'node:path';
import { listUnacked } from '../commands/messages.ts';
import { renameTeamIdentity } from '../file/lines.ts';
import { textDeclaresSession } from '../file/recorded-session.ts';
import { legacyDefaultSession } from '../file/sections/session.ts';
import { readTeamText, writeTeamText } from '../file/team-text.ts';
import type { TeamFile } from '../file/types.ts';
import type { SessionState as HostState } from '../herdr.ts';
import { getAgent, updateAgent } from '../registry/agents.ts';
import { readTeams, teamIdOf, upsertTeam, withTeamsLock } from '../registry/teams.ts';
import { sessionNameRefusal } from '../session-names.ts';
import { renameTeamSessions } from '../sessions/registry.ts';
import { emptySession, readState, updateState, type SessionState } from '../state.ts';
import { storePath } from '../store/store.ts';
import { acquireRunLock, runLockText } from './run-lock.ts';

/** Explicit custom sessions stay explicit. Historical defaults are eligible even when they
 * were written out, as the vlist definition does. */
export function oldTeamSession(team: Pick<TeamFile, 'project' | 'session' | 'entity' | 'inProject'>): boolean {
  const { project, session, entity, inProject } = team;
  return session !== project && project !== 'default' && sessionNameRefusal(project) === null
    && (session === legacyDefaultSession(project, entity, inProject) || (entity !== null && session === `${entity}-${project}`));
}

export function coldSessionHold(home: string, root: string, team: TeamFile): string | null {
  if (team.grant !== null) return `the definition has a grant scoped to session ${team.session}`;
  if (listUnacked(root, team.session, home, team.orchestrator).length > 0) return `session ${team.session} still has unread mail`;
  return null;
}

type Move = {
  home: string;
  root: string;
  path: string;
  text: string;
  team: TeamFile;
  state(name: string): HostState | null;
  deleteSession?(name: string): boolean | Promise<boolean>;
};

function coldState(old: SessionState | undefined, from: string): SessionState {
  const kept = emptySession();
  kept.renamed_from = from;
  if (old === undefined) return kept;
  kept.worktrees = old.worktrees;
  kept.retained_seats = { ...old.retained_seats };
  if (old.retained_start_cwd !== undefined) kept.retained_start_cwd = old.retained_start_cwd;
  if (old.swapping !== undefined) kept.swapping = old.swapping;
  for (const [name, seat] of Object.entries(old.seats)) {
    if (seat.id === undefined || seat.temporary) continue;
    kept.retained_seats[name] = {
      id: seat.id,
      ...(seat.last_active === undefined ? {} : { last_active: seat.last_active }),
      ...(seat.agent_session === undefined ? {} : { agent_session: seat.agent_session }),
    };
  }
  return kept;
}

/** Called with the old session's run lock held. The target lock keeps starts away until every
 * runtime record is moved. State records the source before the registry switches, so retries
 * can distinguish this move from pre-existing state in the target name. */
export async function moveColdTeamSession(input: Move): Promise<string | null> {
  const { home, root, path, text, team, state } = input;
  const from = team.session;
  const to = team.project;
  const dir = dirname(path);
  const targetLock = acquireRunLock(dir, to);
  if ('held' in targetLock) return runLockText(targetLock.held, to, dir, targetLock.startedAt);
  try {
    const id = teamIdOf(root);
    const explicit = textDeclaresSession(text);
    const problem = () => {
      const teams = readTeams(home);
      const own = teams[id];
      const disk = readState(dir).sessions;
      if (own === undefined || own.root !== root || own.project !== to || own.entity !== team.entity
        || (own.session !== from && !(own.session === to && disk[to]?.renamed_from === from))) {
        return 'the registered team session changed while planning';
      }
      if (readTeamText(path, { home }) !== text) return 'the definition changed while planning';
      if (Object.entries(teams).some(([key, other]) => key !== id
        && (other.session === to || other.project === to || Object.hasOwn(other.lobbies, to)))) {
        return `another team already holds session ${to}`;
      }
      if (state(to) !== 'absent') return `herdr does not prove session ${to} is unused`;
      if (disk[to] !== undefined && disk[to].renamed_from !== from) return `the state already holds session ${to}`;
      const old = state(from);
      if (old !== 'absent' && old !== 'stopped') return `herdr does not prove session ${from} is stopped`;
      if (old === 'stopped' && disk[from] === undefined && disk[to]?.renamed_from !== from) return `the state does not own the stopped session ${from}`;
      if (explicit && own.bootstrap !== undefined && own.bootstrap.complete !== true) {
        return 'the explicit session is still part of the unfinished bootstrap';
      }
      return coldSessionHold(home, root, team);
    };
    const before = problem();
    if (before !== null) return before;
    if (state(from) === 'stopped' && !(await input.deleteSession?.(from))) return `herdr did not clear the stopped session ${from}`;
    return withTeamsLock(home, () => {
      const after = problem();
      if (after !== null) return after;
      const own = readTeams(home)[id]!;
      updateState(dir, (stored) => {
        stored.sessions[to] ??= coldState(stored.sessions[from], from);
        delete stored.sessions[from];
      });
      renameTeamSessions(storePath(to, root, home), to, to, from, to, { strict: true });
      for (const member of own.roster) {
        const agent = getAgent(home, member.agent);
        if (agent?.reach.team !== id || agent.reach.session !== from) continue;
        updateAgent(home, member.agent, {
          ...(agent.lifecycle === 'running' ? { lifecycle: 'stopped' as const } : {}),
          reach: { ...agent.reach, session: to, pane: null },
        });
      }
      const lobbies = { ...own.lobbies };
      const lobby = lobbies[from] ?? own.lobby;
      delete lobbies[from];
      if (lobby !== '') lobbies[to] = lobby;
      if (own.session !== to) upsertTeam(home, id, { session: to, lobbies, lifecycle: 'stopped' });
      if (explicit) {
        const updated = writeTeamText(path, renameTeamIdentity(text, { project: to, session: to }), { home, command: 'up' });
        if (!updated.ok) return 'the explicit session name could not be updated';
      }
      return null;
    });
  } catch {
    return 'its session records could not be read or updated';
  } finally {
    targetLock.release();
  }
}
