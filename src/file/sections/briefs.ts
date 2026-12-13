import type { Section } from './section.ts';

/**
 * Optional team-declared briefs folder (`briefs: "{root}/briefs"`).
 * Owner-reserved: the owner sets it; a lead asks with `--request`. Containment inside
 * the entity root (realpath, never root itself, never a credential alias, git dir or seat
 * worktree) is enforced in `validate.ts` and again at launch via `resolveBriefsDir`.
 */
export const briefs: Section = {
  name: 'briefs',
  owner: true,
  after: [],
  validate(entry, ctx) {
    if (entry === undefined) return null;
    const raw = ctx.check.text(entry, 'briefs');
    if (raw === undefined) return null;
    if (/[\x00-\x1f\x7f`]/.test(raw)) {
      ctx.check.fail(entry.value.line, 'briefs must not contain control characters or backticks');
      return raw;
    }
    return raw;
  },
  schema: {
    type: 'string',
    minLength: 1,
    $comment: "optional path to the team's declared briefs folder ({root} and {worktrees} allowed), strictly inside the entity root; owner-reserved: the owner sets it, a lead asks with --request; added to the lead's allowed write roots at launch",
  },
};
