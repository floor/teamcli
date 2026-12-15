import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { entityFolders } from '../entities.ts';
import type { FsReader } from '../lobby/gate.ts';
import { canonicalLanding } from './paths.ts';

/** Ordinary staffing uses the entity's configured worktrees folder (the same placement as
 * team add). A seat there does not acquire an owner-reserved outside-folder privilege merely
 * because its worktree is beside the checkout. Trust and genuinely outside folders keep their
 * existing rules; neither a boundary itself nor a symlink can enlarge this exception. */
export function insideEntityWorktrees(path: string, input: {
  root?: string;
  home?: string;
  entity: string | null;
  fs?: FsReader;
}): boolean {
  if (input.root === undefined || input.entity === null) return false;
  const home = input.home ?? homedir();
  const folders = entityFolders(home, input.entity);
  if (!folders.ok || folders.worktrees === null) return false;
  const boundary = resolve(folders.worktrees.replace(/^~(?=$|\/)/, home));
  const target = resolve(input.root, path);
  const root = resolve(input.root);
  // A malformed worktrees setting must not turn a project parent into a staffing grant.
  if (root === boundary || root.startsWith(`${boundary}${sep}`) || !target.startsWith(`${boundary}${sep}`)) return false;
  const base = canonicalLanding(boundary, input.fs);
  const seat = canonicalLanding(target, input.fs);
  if (base.error || base.symlink || seat.error || seat.symlink) return false;
  return seat.landing.startsWith(`${base.landing}${sep}`);
}
