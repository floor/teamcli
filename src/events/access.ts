// Who may see which line of the change feed. The rule is the one the reads already keep, asked per
// line: a client sees a team only while it holds a live, owner-signed grant for that team that
// carries `events`; a seat sees its own team; the owner sees the entity. The feed's files are one
// per entity, so another entity's change is not in what this run reads at all.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ClientUpGrantRecord } from '../client/records.ts';
import { activeClientUpGrant, clientGrantsFolder, readClientUpGrantFile } from '../client/records.ts';
import { upBindingProblem } from '../client/up-grant.ts';
import type { JournalLine } from './journal.ts';

export type FeedScope = {
  /** The whole entity: the owner's view. */
  entityWide: boolean;
  /** Otherwise the registry ids of the teams this reader may see. */
  teams: ReadonlySet<string>;
};

/**
 * Whether this reader may see this line. A line about one team needs that team. A line about no
 * team is either a stream line, an entity's usage hint with no figures in it, or an owner request
 * that names no team, and that last one is the owner's alone.
 */
export function lineVisible(line: Pick<JournalLine, 'kind' | 'tid' | 'team'>, scope: FeedScope): boolean {
  if (scope.entityWide) return true;
  if (line.tid !== null) return scope.teams.has(line.tid);
  return line.kind !== 'approval' && line.team === null;
}

function namesThisRight(path: string, presented: ClientUpGrantRecord): boolean {
  try {
    const grant = (JSON.parse(readFileSync(path, 'utf8')) as { client_grant?: { client_id?: unknown; public_key?: unknown; allowed_ops?: unknown } }).client_grant;
    return grant?.client_id === presented.clientId && grant.public_key === presented.publicKey
      && Array.isArray(grant.allowed_ops) && grant.allowed_ops.includes('events');
  } catch {
    return false;
  }
}

/** The teams one client may follow: each of its own grants, in the presented grant's entity and
 *  under the same key, that carries `events` and stands right now. */
export function clientFeedTeams(home: string, presented: ClientUpGrantRecord, now: Date): Set<string> {
  const teams = new Set<string>();
  const folder = clientGrantsFolder(home);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return teams;
  }
  for (const name of names) {
    if (!/^cg_[0-9a-f]{24}\.json$/.test(name)) continue;
    // Only this client's grants that name the right are worth a signature check: the folder holds
    // every client's grants, and this list is read again while lines flow.
    if (!namesThisRight(join(folder, name), presented)) continue;
    const read = readClientUpGrantFile(home, join(folder, name), 'events');
    if (!read.ok) continue;
    const grant = read.grant;
    if (grant.clientId !== presented.clientId || grant.entity !== presented.entity || grant.publicKey !== presented.publicKey) continue;
    if (!grant.ops.includes('events')) continue;
    if (!activeClientUpGrant(home, read, now).ok) continue;
    if (upBindingProblem(home, grant.entity, grant.up, 'events') !== null) continue;
    teams.add(grant.up.teamId);
  }
  return teams;
}
