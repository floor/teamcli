import type { Section } from './section.ts';

/**
 * Whether this team writes per-CLI worktree confinement settings at launch (`confinement: true`),
 * replacing bypass/YOLO flags when lite mode is active. Off when omitted. Non-owner and additive.
 */
export const confinement: Section = {
  name: 'confinement',
  owner: false,
  after: [],
  validate(entry, ctx) {
    return entry === undefined ? null : (ctx.check.flag(entry, 'confinement') ?? null);
  },
  schema: {
    type: 'boolean',
    $comment: 'whether this team enables per-CLI worktree confinement settings at launch (active under lite mode)',
  },
};
