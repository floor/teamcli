import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendEvent } from '../bus/log.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import { byName, ofTeam, projectIdOf } from '../registry/projects.ts';
import { getTeam, readTeams, teamIdOf } from '../registry/teams.ts';
import { teamCyclePhase, type CyclePhase } from './cycle.ts';
import type { PolicyLevel } from './types.ts';

export type CycleSnapshot = { root: string; team: TeamFile; previous: CyclePhase };

/** Capture every local team whose effective phase this declaration can change. Served-project
 * memberships do not substitute for the actual policy chain's home project. */
export function captureCycleTeams(home: string, level: PolicyLevel, target: string, now: Date,
  current?: { root: string; team: TeamFile }): CycleSnapshot[] {
  const roots = new Set<string>(Object.values(readTeams(home)).map((row) => row.root));
  if (current) roots.add(current.root);
  const targets: CycleSnapshot[] = [];
  for (const root of roots) {
    if (level === 'team' && teamIdOf(root) !== target) continue;
    const loaded = readTeamConfig(root, { home });
    if (!loaded.ok) {
      // Unrelated teams do not turn one team's cycle switch into a machine-wide outage.
      const row = getTeam(home, teamIdOf(root));
      if (level === 'team' || (level === 'entity' && row?.entity === target)
        || (level === 'project' && row?.projectId === target)) throw new Error('an affected cycle team cannot be read');
      continue;
    }
    const team = loaded.team;
    if (level === 'entity' && team.entity !== target) continue;
    if (level === 'project') {
      const projectId = ofTeam(home, teamIdOf(root))?.id ?? getTeam(home, teamIdOf(root))?.projectId
        ?? (team.inProject ? byName(home, team.inProject)?.id ?? projectIdOf(team.inProject) : projectIdOf(team.project));
      if (projectId !== target) continue;
    }
    targets.push({ root: loaded.root, team, previous: teamCyclePhase(home, loaded.root, now, team) });
  }
  return targets;
}

/** Existing bus signing, monotonic sequence and deduplication apply to cycle events too. */
export function emitCycleTransitions(home: string, snapshots: CycleSnapshot[], now: Date, setter: string,
  until: string | null, change: string): void {
  for (const snapshot of snapshots) {
    const phase = teamCyclePhase(home, snapshot.root, now, snapshot.team);
    if (phase === snapshot.previous) continue;
    // Repository discovery must not be redirected by a caller's GIT_DIR/GIT_WORK_TREE.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const git = (args: string[]) => execFileSync('git', ['-C', snapshot.root, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    let head: string | undefined; let branch: string | undefined;
    try { head = git(['rev-parse', '--verify', 'HEAD']); branch = git(['rev-parse', '--abbrev-ref', 'HEAD']); }
    catch { /* An unborn repository has no integration head to claim. */ }
    const id = createHash('sha256').update(`${teamIdOf(snapshot.root)}\n${change}\n${snapshot.previous}\n${phase}`).digest('hex').slice(0, 24);
    const opened = phase === 'milestone';
    const result = appendEvent(snapshot.team.project, snapshot.root, home, {
      kind: opened ? 'cycle.milestone-opened' : 'cycle.milestone-closed',
      ts: now.toISOString(), session: snapshot.team.session, record_id: `ms-${now.toISOString().slice(0, 10).replaceAll('-', '')}-${id}`,
      ...(snapshot.team.entity === null ? {} : { entity: snapshot.team.entity }),
      project: snapshot.team.project, team_id: teamIdOf(snapshot.root),
      ...(head === undefined ? {} : { integration_head: head }),
      ...(branch === undefined ? {} : { integration_branch: branch }),
      ...(opened ? { opened_by: setter } : { closed_by: setter }),
      previous: snapshot.previous, cycle: phase, until,
    }, { deduplicate: true });
    if (!result.ok) throw new Error(`cycle policy was saved but its event was not appended: ${result.reason}`);
  }
}
