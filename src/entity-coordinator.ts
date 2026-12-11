// Entity coordinator cross-team admission (P1.7): proves the caller is placed on the
// entity's head team (`project === entity`) as its orchestrator via registry + live file +
// recorded pane, never by name alone. `up` is additionally bounded to owner-declared entity roots.
import { dirname } from 'node:path';
import { callerOf, callerVerdict, standingOf, type Caller } from './caller.ts';
import { readTeamConfig } from './file/team-config.ts';
import type { TeamFile } from './file/types.ts';
import { pathUnderGranted, placedGrantRoots } from './grant.ts';
import type { Io } from './io.ts';
import { leadsAuthorityOf } from './leads-authority.ts';
import { projectIdOf } from './registry/projects.ts';
import { readTeams, teamIdOf, type TeamRecord } from './registry/teams.ts';

type CoordCaller = Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>;

/** Returns the placed entity coordinator `Caller` when `io` stands on the entity's head team
 *  (`record.entity === entity && record.project === entity`) as its verified orchestrator.
 *  When `requireRegisteredTarget` is true (default), the target `root` must also be registered
 *  under `entity` (and not be the head team itself). */
export function entityCoordinatorForTeam(
  io: CoordCaller,
  options: { home: string; root: string; entity: string | null; requireRegisteredTarget?: boolean },
): Caller | null {
  if (options.entity === null || options.entity === '') return null;
  let records: ReturnType<typeof readTeams>;
  try {
    records = readTeams(options.home);
  } catch {
    return null;
  }
  const targetId = teamIdOf(options.root);
  if (options.requireRegisteredTarget !== false) {
    const target = records[targetId];
    if (target === undefined || target.entity !== options.entity) return null;
  }
  for (const [id, record] of Object.entries(records)) {
    if (id === targetId) continue;
    if (record.entity !== options.entity || record.project !== options.entity) continue;
    const placed = callerOf(io, record.session);
    if (placed.kind !== 'seat' || placed.session !== record.session) continue;
    let loaded: ReturnType<typeof readTeamConfig>;
    try {
      loaded = readTeamConfig(record.root, { home: options.home });
    } catch {
      continue;
    }
    if (!loaded.ok) continue;
    if (loaded.team.entity !== options.entity || placed.name !== loaded.team.orchestrator) continue;
    const at = standingOf(dirname(loaded.path), record.session, placed);
    if (callerVerdict(placed, placed.name, at).kind !== 'ok') continue;
    return placed;
  }
  return null;
}

/** True when `root` and `cwd` sit strictly inside an owner-declared root for `entity`. */
export function entityRootDeclared(home: string, entity: string, root: string, cwd: string): boolean {
  const scopes = placedGrantRoots(home, entity);
  return scopes.length > 0 && scopes.some((scope) => pathUnderGranted(scope, root, cwd, home));
}

/** Whether the entity coordinator may run `team up` at `root`/`cwd`: requires live coordinator
 *  placement, containment inside owner-declared entity roots, and `leads.authority !== 'owner-asks'`. */
export function entityCoordinatorUpAdmits(
  io: CoordCaller,
  options: { home: string; root: string; cwd: string; entity: string | null; now: Date; team?: TeamFile },
): boolean {
  if (options.entity === null || options.entity === '') return false;
  if (!entityRootDeclared(options.home, options.entity, options.root, options.cwd)) return false;
  if (leadsAuthorityOf(options.home, options.root, options.now, options.team) !== 'own-team') return false;
  return entityCoordinatorForTeam(io, {
    home: options.home,
    root: options.root,
    entity: options.entity,
    requireRegisteredTarget: false,
  }) !== null;
}

/** Whether `team` (from this machine's registry) belongs to `projectName`. */
export function teamInProject(team: TeamRecord, projectName: string): boolean {
  let id: string;
  try {
    id = projectIdOf(projectName);
  } catch {
    return false;
  }
  if (team.projectId === id) return true;
  if (team.projects?.includes(id) === true) return true;
  if (team.projectId === null) {
    try {
      return projectIdOf(team.project) === id;
    } catch {
      return false;
    }
  }
  return false;
}

/** Returns the placed project grand orchestrator `Caller` when `io` stands on a project's head team
 *  (`record.entity === entity && record.project !== entity` and `projectId === null || projectId === projectIdOf(project)`)
 *  as its verified orchestrator, AND the registered target team at `root` belongs to that project. */
export function projectGrandOrchestratorForTeam(
  io: CoordCaller,
  options: { home: string; root: string; entity: string | null },
): Caller | null {
  if (options.entity === null || options.entity === '') return null;
  let records: ReturnType<typeof readTeams>;
  try {
    records = readTeams(options.home);
  } catch {
    return null;
  }
  const targetId = teamIdOf(options.root);
  const target = records[targetId];
  if (target === undefined || target.entity !== options.entity) return null;
  for (const [id, record] of Object.entries(records)) {
    if (id === targetId) continue;
    if (record.entity !== options.entity || record.project === options.entity) continue;
    let ownProjectId: string;
    try {
      ownProjectId = projectIdOf(record.project);
    } catch {
      continue;
    }
    if (record.projectId !== null && record.projectId !== ownProjectId) continue;
    if (!teamInProject(target, record.project)) continue;
    const placed = callerOf(io, record.session);
    if (placed.kind !== 'seat' || placed.session !== record.session) continue;
    let loaded: ReturnType<typeof readTeamConfig>;
    try {
      loaded = readTeamConfig(record.root, { home: options.home });
    } catch {
      continue;
    }
    if (!loaded.ok) continue;
    if (loaded.team.entity !== options.entity || placed.name !== loaded.team.orchestrator) continue;
    const at = standingOf(dirname(loaded.path), record.session, placed);
    if (callerVerdict(placed, placed.name, at).kind !== 'ok') continue;
    return placed;
  }
  return null;
}
