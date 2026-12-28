// During migration the 0.5 CLI can identify its own placed seat. This is a label, never a
// 1.0 caller, grant, hub login or routable reply address.
import { spawnSync } from 'node:child_process';
import { NAME } from './config.ts';
import { which } from './process.ts';

export function legacyAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const [seat, project, more] = value.split('@');
  return more === undefined && NAME.test(seat ?? '') && NAME.test(project ?? '');
}

export const legacyLabel = (address: string): string => address + ' (0.5)';

/** Only the calling CLI has the pane and process ancestry. Listing never takes delivery.
 * undefined means no probe was needed, null means the pane could not be identified. */
export function placedSender(): string | null | undefined {
  if (!process.env.HERDR_PANE_ID || process.env.TEAM_TURN || process.env.TEAM_CLIENT) return undefined;
  const team = which('team');
  if (!team) return null;
  const listed = spawnSync(team, ['drops', '--json'], {
    encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (listed.status !== 0) return null;
  try {
    const row = JSON.parse(listed.stdout);
    if (row?.schema?.name !== 'team.drops' || row.schema.version !== 1 ||
        typeof row.seat !== 'string' || typeof row.project !== 'string') return null;
    const address = row.seat + '@' + row.project;
    return legacyAddress(address) ? address : null;
  } catch {
    return null;
  }
}
