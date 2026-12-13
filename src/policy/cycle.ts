// The team's build/milestone boundary. An unset, verified chain retains the release default;
// an unreadable, invalid or unverified chain always closes review and test dispatch to build.
import type { TeamFile } from '../file/types.ts';
import { byName, ofTeam, projectIdOf } from '../registry/projects.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';
import { loadAndResolvePolicyChain } from './sources.ts';
import type { CyclePhase } from './types.ts';

export type { CyclePhase } from './types.ts';

export function teamCyclePhase(home: string, root: string, now: Date, team: TeamFile | null): CyclePhase {
  try {
    if (team === null || !Number.isFinite(now.getTime())) return 'build';
    const id = teamIdOf(root);
    const projectId = ofTeam(home, id)?.id ?? getTeam(home, id)?.projectId
      ?? (team.inProject ? byName(home, team.inProject)?.id ?? projectIdOf(team.inProject) : projectIdOf(team.project));
    // The team supplies identity and legacy metadata, not a cached policy declaration.
    // Read the signed team source again so an unreadable or changed source closes the gate.
    const chain = loadAndResolvePolicyChain({
      home, entity: team.entity, projectId, teamRoot: root, team: { ...team, policies: undefined },
    }, { now, upToLevel: 'team' });
    if (!chain.ok) return 'build';
    const phase = chain.policies.cycle?.value;
    return phase === 'milestone' ? 'milestone' : 'build';
  } catch {
    return 'build';
  }
}
