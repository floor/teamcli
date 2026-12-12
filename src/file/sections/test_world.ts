import type { Section } from './section.ts';

/**
 * Whether this team is a declared test world (scratch or simulation team, not a real working team).
 * Off when omitted. Non-owner and additive — absent in every file written before it, so it
 * appears in no approval digest and existing approvals still match.
 */
export const testWorld: Section = {
  name: 'test_world',
  owner: false,
  after: [],
  validate(entry, ctx) {
    return entry === undefined ? null : (ctx.check.flag(entry, 'test_world') ?? null);
  },
  schema: {
    type: 'boolean',
    $comment: 'whether this team is a declared test world (scratch/simulation team); gates test-world-only options such as `team down --stop-unlaunched`',
  },
};
