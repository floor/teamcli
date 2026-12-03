// The session a team runs in, when the definition does not name one.
//
// An existing team whose definition omits the session keeps the registry binding until an
// admitted cold start moves it. An explicit session is the definition's own word. A named
// `--file` is read as written.

import { getTeam, teamIdOf, TeamsError } from '../registry/teams.ts';
import { parseYaml } from '../yaml.ts';
import type { TeamFile } from './types.ts';

/** Whether the definition writes a top-level `session:` key. A key that does not parse is not
 *  a declaration: the caller keeps the session the validator derived. */
export function textDeclaresSession(text: string): boolean {
  try {
    const node = parseYaml(text);
    return node.kind === 'map' && node.entries.some((entry) => entry.key === 'session');
  } catch {
    return false;
  }
}

/** The registry's team for this root, or null when the registry does not list it or cannot be
 *  read. A registry that cannot be read is not "unlisted": the caller treats it as unknown. */
export function listedTeam(home: string, root: string): { session: string } | null | undefined {
  try {
    const team = getTeam(home, teamIdOf(root));
    if (team === null) return null;
    return { session: team.session };
  } catch (error) {
    if (error instanceof TeamsError) return undefined;
    throw error;
  }
}

/** The session the registry records for this root, when it lists the team and the session is
 *  one a team may run in. */
export function recordedSession(home: string, root: string): string | null {
  const listed = listedTeam(home, root);
  if (listed === null || listed === undefined) return null;
  if (listed.session === '' || listed.session === 'default') return null;
  return listed.session;
}

/** The team with the registry's session, when the definition declares none and the registry
 *  records one. The recorded name takes precedence over the new default.
 *  The grant's session is the team's, so a grant that named the derived session moves with it. */
export function withRecordedSession(team: TeamFile, text: string, home: string, root: string): TeamFile {
  if (textDeclaresSession(text)) return team;
  return withSessionOf(team, text, recordedSession(home, root));
}

/** `withRecordedSession` with the registry's session already in hand: a caller that read the
 *  registry once (the client key's placement check) passes it, and nothing is looked up again. */
export function withSessionOf(team: TeamFile, text: string, recorded: string | null): TeamFile {
  if (textDeclaresSession(text)) return team;
  if (recorded === null || recorded === team.session) return team;
  const grant = team.grant !== null && team.grant.session === team.session
    ? { ...team.grant, session: recorded }
    : team.grant;
  return { ...team, session: recorded, grant };
}
