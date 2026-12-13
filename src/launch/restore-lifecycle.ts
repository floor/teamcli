// Endpoint hosting is independent of lifecycle; automatic seat restoration is not.
import { realpathSync } from 'node:fs';
import { readTeams } from '../registry/teams.ts';
import { currentRunMemo } from '../run-memo.ts';
import type { TeamFile } from '../file/types.ts';

/** Automatic restore requires a matching running registry row. Any matching inactive row
 * blocks restoration, including when another row or declared session still says running. */
export function restoreLifecycleProblem(home: string, root: string, team: Pick<TeamFile, 'project' | 'testWorld'>): string | null {
  if (team.testWorld === true) return 'the team is test_world: true; automatic restore is disabled';
  try {
    const canonical = realpathSync(root);
    // A pass rechecks under the session run lock; an earlier configuration read must not
    // memoize a lifecycle from before a concurrent stop completed.
    const memo = currentRunMemo();
    memo?.teamsTolerant.delete(home);
    memo?.teamsStrict.delete(home);
    let running = false;
    for (const record of Object.values(readTeams(home))) {
      if (record.project !== team.project) continue;
      let folder: string;
      try { folder = realpathSync(record.root || record.lobby); }
      catch { continue; }
      if (folder !== canonical) continue;
      if (record.lifecycle === 'running') { running = true; continue; }
      return `the registry team is ${record.lifecycle}; automatic restore is disabled`;
    }
    return running ? null : 'no matching running registry team; automatic restore is disabled';
  } catch {
    return 'the registry lifecycle cannot be verified; automatic restore is disabled';
  }
}
