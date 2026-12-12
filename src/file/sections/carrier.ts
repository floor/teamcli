import type { Section } from './section.ts';

/**
 * Optional messaging carrier selection (`carrier: talkyai` or `carrier: legacy`).
 * Non-owner and additive so existing approvals remain valid.
 */
export const carrier: Section = {
  name: 'carrier',
  owner: false,
  after: [],
  validate(entry, ctx) {
    return entry === undefined ? null : (ctx.check.oneOf(entry, 'carrier', ['talkyai', 'legacy']) ?? null);
  },
  schema: {
    type: 'string',
    enum: ['talkyai', 'legacy'],
    $comment: 'messaging carrier for this team ("talkyai" or "legacy")',
  },
};
