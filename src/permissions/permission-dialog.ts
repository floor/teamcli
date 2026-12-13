import type { PermissionPrompt } from '../profiles/permission-answer.ts';
export { readPermissionPrompt, type PermissionPrompt } from '../profiles/permission-answer.ts';
import type { TeamFile } from '../file/types.ts';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readTeams, teamIdOf } from '../registry/teams.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { projectIdOfTeam } from '../dev_mode.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { entityProjectsRoot, noDeclaredProjectScopes } from '../entities.ts';
import { placedGrantRoots } from '../grant.ts';

export type PermissionVerdict = { verdict: 'lead' | 'owner' | 'trust' | 'refuse'; reason: string };

/** Resolves existing links, including a not-yet-created file's existing parent. Broken links
 * and missing intermediate folders prove nothing. A spelling inside a root is not containment. */
function canonicalTarget(path: string): string {
  try {
    const target = realpathSync(path);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('not one private file');
    return target;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = realpathSync(dirname(path));
    // lstat distinguishes a dangling final symlink from a genuinely absent leaf.
    try { lstatSync(path); throw new Error('unresolved link'); }
    catch (missing) { if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing; }
    return join(parent, basename(path));
  }
}

export function permissionPolicy(input: { home: string; root: string; team: TeamFile; cwd: string | null; prompt: PermissionPrompt; now?: Date }): PermissionVerdict {
  const { prompt, team, home, root, cwd } = input;
  if (prompt.kind === 'login' || /\b(login|log in|sign in|account|credential|password|api[ -]?key|oauth)\b/i.test(prompt.question)) {
    return { verdict: 'owner', reason: 'login, account and credential dialogs are always the owner’s; never answered here' };
  }
  if (prompt.kind === 'trust') return { verdict: 'trust', reason: 'existing folder-trust rule and team answer <seat> trust apply' };
  const no = (reason: string): PermissionVerdict => ({ verdict: 'refuse', reason });
  if (!prompt.complete || !prompt.target || !cwd || !isAbsolute(cwd)) return no('the complete action and its scope cannot be verified');
  if (!team.entity) return no('the target has no verifiable entity');
  try {
    const records = readTeams(home);
    const record = records[teamIdOf(root)];
    if (record?.entity !== team.entity) return no('the target entity is not registered');
    const projectId = record.projectId ?? projectIdOfTeam(home, team, root);
    if (projectId === null) return no('the target project cannot be verified');
    const chain = loadAndResolvePolicyChain({ home, entity: team.entity, projectId, teamRoot: root, team }, { now: input.now ?? new Date() });
    if (!chain.ok || chain.policies['leads.authority']?.value === 'owner-asks') return no('the policy chain does not admit the lead');
    const target = canonicalTarget(prompt.target.startsWith('~/') ? resolve(home, prompt.target.slice(2)) : resolve(cwd, prompt.target));
    if (/(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|\.ssh|\.aws|credentials?|secrets?)(?:[/\\]|$)/i.test(target)) return no('credential material is reserved');
    const contains = (base: string): boolean => {
      const rel = relative(base, target);
      return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
    };
    const declared = entityProjectsRoot(home, team.entity);
    if (!declared.ok) return no('the entity roots cannot be verified');
    const scopes = placedGrantRoots(home, team.entity);
    if (scopes.length > 0) return scopes.some(contains)
      ? { verdict: 'lead', reason: 'one-time permission inside the declared entity roots; placed lead or coordinator may answer' }
      : no('the action is outside the declared entity roots');
    if (declared.root !== null || !noDeclaredProjectScopes(home)) return no('the entity roots cannot be verified');
    for (const record of Object.values(records)) {
      if (record.entity !== team.entity) continue;
      const loaded = readTeamConfig(record.root, { home });
      if (!loaded.ok || loaded.team.entity !== team.entity) continue;
      const base = realpathSync(loaded.root);
      if (contains(base)) return { verdict: 'lead', reason: 'one-time file permission inside the entity; placed lead or coordinator may answer' };
    }
  } catch { return no('the entity or filesystem scope could not be verified'); }
  return no('the action is outside the entity');
}
