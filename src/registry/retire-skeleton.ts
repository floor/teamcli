// Retire an untouched registry-backed init, without disturbing its checkout or queue floor.
import { withRecordedSession } from '../file/recorded-session.ts';
import { legacyDefaultSession } from '../file/sections/session.ts';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { clientGrantsFolder } from '../client/records.ts';
import { machineLocalFast, placedDevLead } from '../dev_mode.ts';
import { canonicalLanding } from '../file/landing.ts';
import { findRoot, TEAM_FILE } from '../file/load.ts';
import { validateTeamFile } from '../file/validate.ts';
import { isSameOrInside, readGrantRecords, teamDevPathAllowed } from '../grant.ts';
import { sessionState, type SessionState } from '../herdr.ts';
import type { Io } from '../io.ts';
import { acquireRunLock } from '../launch/run-lock.ts';
import { LEGACY_TREE, STAMPED_TREE } from '../queue/mail-tree.ts';
import { STATE_FILE } from '../state.ts';
import { storePath } from '../store/store.ts';
import { readAgentsComplete } from './agents.ts';
import { withTeamProjectsLocks } from './locks.ts';
import { archiveUnusedTeamConfig, isStagedRetirement, readStoredTeamConfig, removeArchivedTeamConfig, teamConfigDir } from './team-config-store.ts';
import { logLine } from '../log.ts';
import { forgetTeam, readTeams, teamIdOf, type TeamRecord } from './teams.ts';

type Retirement = { ok: true; project: string; root: string } | { ok: false; why: string };
const refuse = (why: string): Retirement => ({ ok: false, why });

function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function map(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function teamHasGrants(home: string, id: string, root: string, project: string, session: string): boolean {
  const names = [id, project, session];
  const scoped = (paths: unknown): boolean => Array.isArray(paths)
    && paths.some((path) => typeof path === 'string' && isAbsolute(path) && isSameOrInside(root, path));
  const address = (word: unknown): boolean => typeof word === 'string' && word.includes('@')
    && names.includes(word.slice(word.lastIndexOf('@') + 1));
  for (const { record } of readGrantRecords(home, { strict: true })) {
    const grant = map(record.grant);
    if (record.team === id || scoped(record.paths) || grant.grantee === id || scoped(grant.scope)
      || scoped([record.path]) || address(record.to) || address(record.from) || record.from === id) return true;
  }

  const folder = clientGrantsFolder(home);
  if (!isPresent(folder)) return false;
  if (!lstatSync(folder).isDirectory()) throw new Error('the client-grants store is not a real directory');
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const path = join(folder, name);
    if (!lstatSync(path).isFile()) throw new Error('a client grant is not a regular file');
    let envelope: unknown;
    try { envelope = JSON.parse(readFileSync(path, 'utf8')); }
    catch { throw new Error('a client grant record could not be read'); }
    const grant = map(map(envelope).grant);
    const up = map(grant.up ?? grant.team);
    const scope = map(grant.grant_scope);
    if (grant.team_id === id || up.root === root || up.team_id === id
      || (Array.isArray(scope.teams) && names.some((name) => (scope.teams as unknown[]).includes(name)))) return true;
  }
  return false;
}

function emptyDefinition(record: TeamRecord | undefined): boolean {
  return record === undefined || (record.lifecycle === 'defined' && record.roster.length === 0
    && record.projectId === null && (record.projects?.length ?? 0) === 0
    && record.bootstrap?.complete !== true && (record.previousNames?.length ?? 0) === 0
    && Object.keys(record.lobbies).every((session) => session === record.session)
    && record.settings === undefined && record.issueTracker === undefined);
}

/** The caller must be a placed lead under the same entity root constraints as fresh init.
 *  All retirement predicates are re-read under the launch and registry locks. */
export function retireUnusedSkeleton(
  home: string, id: string, io: Io, readSession: (name: string) => SessionState | null = sessionState,
): Retirement {
  try {
    if (machineLocalFast(home)?.on !== true) return refuse('retiring an unused skeleton requires the machine switch local-fast');
    if (canonicalLanding(teamConfigDir(home)) !== teamConfigDir(home)) return refuse('the stored definitions folder is not a real path');
    const stored = readStoredTeamConfig(home, id);
    if (stored === null || findRoot(io.cwd) !== stored.root || teamIdOf(stored.root) !== id) {
      return refuse('run this from the checkout of the stored skeleton, naming its team id');
    }
    const { root } = stored;
    const parsed = validateTeamFile(stored.text, { home, root });
    if (!parsed.ok) return refuse('the stored definition could not be verified as an unused skeleton');
    const team = withRecordedSession(parsed.team, stored.text, home, root);
    const proof = () => placedDevLead(io, home, (prior, entity) =>
      entity === team.entity && teamDevPathAllowed(home, entity, root, io.cwd, prior));
    const lead = proof();
    if (lead === null) return refuse('only a placed lead in the same entity and root scope may retire this skeleton');
    const dir = join(root, '.agents');
    if (canonicalLanding(dir) !== dir) return refuse('the skeleton state folder is not a real path');
    const lock = acquireRunLock(dir, team.session);
    if ('held' in lock) return refuse('another run holds the skeleton session lock');
    try {
      return withTeamProjectsLocks(home, () => {
        const held = readTeams(home, { strictRoster: true })[id];
        const definition = readStoredTeamConfig(home, id);
        if (definition === null || definition.text_sha256 !== stored.text_sha256 || definition.created_at !== stored.created_at) {
          return refuse('the stored definition changed before retirement');
        }
        if (machineLocalFast(home)?.on !== true || proof()?.agent !== lead.agent) {
          return refuse('the local-fast switch or placed lead changed before retirement');
        }
        if (held !== undefined && (held.root !== root || held.entity !== team.entity || held.session !== team.session || held.project !== team.project)) {
          return refuse('the registry and stored skeleton name different teams');
        }
        if (!emptyDefinition(held) || (held === undefined && !isStagedRetirement(home, definition))) {
          return refuse('the registry no longer proves a defined team with an empty roster');
        }
        if (definition.created_by !== 'init' || definition.edited_by !== 'init' || definition.imported_by !== undefined
          || typeof definition.created_at !== 'string' || definition.edited_at !== definition.created_at
          || team.seats.length !== 1 || team.seats[0]?.name !== 'orchestrator'
          || team.seats[0]?.version !== '0' || team.orchestrator !== 'orchestrator'
          || team.grant !== null || team.delegates !== null) {
          return refuse('the stored definition is not an untouched init skeleton');
        }
        if ([join(root, TEAM_FILE), join(dir, STATE_FILE), join(dir, 'messages'), join(dir, LEGACY_TREE), join(dir, STAMPED_TREE),
          storePath(team.project, root, home)].some(isPresent)) {
          return refuse('a team file, state, mail or project store already exists');
        }
        const agents = readAgentsComplete(home);
        if (agents === null || agents.some((agent) => agent.reach.team === id)) {
          return refuse('the agent registry has a seat for this team or could not be fully read');
        }
        const oldDefault = legacyDefaultSession(team.project, team.entity, team.inProject);
        if (readSession(team.session) !== 'absent'
          || (held === undefined && oldDefault !== team.session && readSession(oldDefault) !== 'absent')) {
          return refuse('the terminal host does not confirm the skeleton session is absent');
        }
        if (teamHasGrants(home, id, root, team.project, team.session)) return refuse('a grant names this team or its checkout');

        archiveUnusedTeamConfig(home, definition);
        if (held !== undefined) forgetTeam(home, id);
        removeArchivedTeamConfig(home, definition);
        logLine(dir, 'forget', lead.agent, 'retired an unused skeleton in local-fast');
        return { ok: true, project: team.project, root };
      });
    } finally {
      lock.release();
    }
  } catch (error) {
    return refuse(`could not retire the unused skeleton: ${error instanceof Error ? error.message : String(error)}`);
  }
}
