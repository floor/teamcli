import { lstatSync } from 'node:fs';
import type { Seat, TeamFile } from '../file/types.ts';
import { rulesOf, type RulesOrigin } from './rules.ts';
import { rulesFileHash, rulesFilePath, writeRulesFile } from './rules-file.ts';

/** Refresh an existing delivery file after a record edit. The launch writer keeps its own
 * path, ownership and link guards; an edit neither types into a seat nor creates a delivery
 * file for a seat whose rules travel as a launch option. */
export function refreshSeatRules(team: TeamFile, seat: Seat, root: string, home: string, origin: RulesOrigin): string | null {
  const path = rulesFilePath(team.project, root, home, seat.name);
  if (path === null) return 'its rules file path cannot be built';
  try { lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return 'its rules file cannot be inspected';
  }
  const text = rulesOf(team, seat, root, undefined, origin, home);
  const wrote = writeRulesFile({ kind: 'none' }, seat.name, root, home, text, rulesFileHash(text), undefined, team.project);
  return wrote.ok ? null : `its rules file could not be refreshed (${wrote.why})`;
}
