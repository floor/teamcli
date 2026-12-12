import type { Section } from './section.ts';

/**
 * Whether this team runs with TeamCLI 0.6 Lite (`lite: true`), switching off security-layer
 * enforcement points (grants, owner cards, approvals, trust, policy, signature verify refusals).
 * Off when omitted. Non-owner and additive so existing approvals remain valid.
 */
export const lite: Section = {
  name: 'lite',
  owner: false,
  after: [],
  validate(entry, ctx) {
    return entry === undefined ? null : (ctx.check.flag(entry, 'lite') ?? null);
  },
  schema: {
    type: 'boolean',
    $comment: 'whether this team runs in lite mode (security-layer enforcement points pass with reason "lite")',
  },
};
