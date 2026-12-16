import { lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retireTeamFile } from '../../src/file/retire.ts';

let retirementHome: string | undefined;

/** Use the production trash adapter and runtime fallback (file/retire.ts), including
 * the suite's TEAM_NO_SYSTEM_TRASH setting. The fallback stays in a synthetic home
 * outside every retired fixture; parked fixtures remain recoverable there. */
export function retireFixtures(paths: readonly string[]): void {
  for (const path of paths) {
    try { lstatSync(path); } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw failure;
    }
    retirementHome ??= realpathSync(mkdtempSync(join(tmpdir(), 'fixture-retirement-')));
    retireTeamFile(path, { home: retirementHome });
  }
}
