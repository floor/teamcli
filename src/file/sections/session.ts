import { projectIdOf } from '../../registry/projects.ts';
import { sessionNameRefusal } from '../../session-names.ts';
import type { Section, Ctx } from './section.ts';
import { valueOf } from './section.ts';

/** The historical default, kept only to recognize a registered session at cutover. */
export function legacyDefaultSession(project: string, entity: string | null, inProject: string | null): string {
  if (inProject === null) return entity ? `${entity}-${project}` : project;
  const home = projectIdOf(inProject);
  const base = entity ? `${entity}-${home}` : home;
  return projectIdOf(project) === home ? base : `${base}-${project}`;
}

export const session: Section = {
  name: 'session',
  owner: true,
  after: ['project'],
  validate(entry, ctx) {
    const project = valueOf<string>(ctx, 'project');
    const derived = project;
    const explicit = ctx.check.text(entry, 'session');
    const session = explicit ?? derived;
    if (session === 'default') {
      ctx.check.fail(
        ctx.top.get('session')?.line ?? ctx.top.get('project')?.line ?? 1,
        'session can\'t be "default", herdr\'s own session: give the team a session of its own',
      );
    }
    // The same door for a name every object inherits: a session lookup keyed by it would read the
    // inherited object (or nothing), never a record of the team's own. The sentence is the one a
    // command line's `--session` gets too (src/session-names.ts).
    const refusal = sessionNameRefusal(session);
    if (refusal !== null) {
      ctx.check.fail(ctx.top.get('session')?.line ?? ctx.top.get('project')?.line ?? 1, refusal);
    }
    // An explicit session off the default is kept — it is the file's own word — and named once:
    // a session that drifts from its entity and project is how a stale session of a name the
    // team no longer uses gets reused by mistake.
    if (explicit !== undefined && derived !== '' && explicit !== derived) {
      ctx.check.warnings.push({
        line: entry?.line ?? ctx.top.get('session')?.line ?? 1,
        message: `session "${explicit}" is not the default "${derived}" for this team: kept as written; a drifted name is how a stale session gets reused`,
      });
    }
    return session;
  },
  schema: {
    type: 'string',
    not: { enum: ['default', '__proto__', 'constructor', 'prototype'] },
    $comment:
      'the session key, or the team name when the key is omitted',
  },
};
