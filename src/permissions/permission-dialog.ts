import type { PermissionPrompt } from '../profiles/permission-answer.ts';
export { readPermissionPrompt, type PermissionPrompt } from '../profiles/permission-answer.ts';
import type { TeamFile } from '../file/types.ts';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readTeams, teamIdOf } from '../registry/teams.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { projectIdOfTeam } from '../dev_mode.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { expandVaultRoot } from '../policy/work-settings.ts';
import { filledPath } from '../file/root-word.ts';
import { entityProjectsRoot, noDeclaredProjectScopes } from '../entities.ts';
import { placedGrantRoots } from '../grant.ts';
import { readState } from '../state.ts';

export type PermissionVerdict = { verdict: 'lead' | 'owner' | 'trust' | 'refuse'; reason: string };

/** Resolves existing links, including a not-yet-created file's existing parent. Broken links
 * and missing intermediate folders prove nothing. A spelling inside a root is not containment. */
function canonicalTarget(path: string): { path: string; isDir: boolean } {
  try {
    const target = realpathSync(path);
    const stat = lstatSync(target);
    if (stat.isDirectory()) return { path: target, isDir: true };
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('not one private file');
    return { path: target, isDir: false };
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = realpathSync(dirname(path));
    // lstat distinguishes a dangling final symlink from a genuinely absent leaf.
    try { lstatSync(path); throw new Error('unresolved link'); }
    catch (missing) { if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing; }
    return { path: join(parent, basename(path)), isDir: false };
  }
}

function isInsideBase(base: string, target: string, allowEqual: boolean): boolean {
  const rel = relative(base, target);
  if (rel === '') return allowEqual;
  return !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/** Canonical paths of recorded worktrees for this team session, skipping missing/unreadable entries. */
function canonicalWorktrees(root: string, session: string): string[] {
  const out: string[] = [];
  try {
    const worktrees = readState(join(root, '.agents')).sessions[session]?.worktrees ?? {};
    for (const wt of Object.values(worktrees)) {
      if (typeof wt.path !== 'string' || wt.path === '') continue;
      try {
        out.push(realpathSync(resolve(root, wt.path)));
      } catch {
        // Missing or removed worktree folder: ignore rather than fail closed for other roots.
      }
    }
  } catch {
    // State file absent or unreadable: no extra worktree roots.
  }
  return out;
}

/** Canonical path of the team's verified `vault-root` policy, or null when unset/unresolvable. */
function canonicalVaultRoot(
  policyValue: unknown,
  home: string,
  entity: string,
): string | null {
  if (typeof policyValue !== 'string' || policyValue.trim() === '') return null;
  const filled = filledPath(policyValue, home, entity);
  if (!filled.ok) return null;
  const expanded = expandVaultRoot(filled.path, home);
  try {
    return realpathSync(expanded);
  } catch {
    return null;
  }
}

export type PermissionDetails = { policy: PermissionVerdict; scope_match: 'project' | 'vault' | 'outside' | 'unknown'; target_path: string | null; ownerReserved: boolean };
export function permissionPolicy(input: Parameters<typeof permissionPolicyDetails>[0]): PermissionVerdict {
  return permissionPolicyDetails(input).policy;
}

/** Scope metadata comes from the same verified decision, never from parsing its reason text. */
export function permissionPolicyDetails(input: { home: string; root: string; team: TeamFile; cwd: string | null; prompt: PermissionPrompt; now?: Date }): PermissionDetails {
  const { prompt, team, home, root, cwd } = input;
  let targetPath: string | null = null;
  const result = (policy: PermissionVerdict, scope: PermissionDetails['scope_match'] = 'unknown', ownerReserved = false): PermissionDetails => ({ policy, scope_match: scope, target_path: ownerReserved ? null : targetPath, ownerReserved });
  if (prompt.kind === 'login' || /\b(login|log in|sign in|account|credential|password|api[ -]?key|oauth|subscription)\b/i.test(prompt.question)) {
    return result({ verdict: 'owner', reason: 'login, account, subscription and credential dialogs are always the owner’s; never answered here' }, 'unknown', true);
  }
  if (prompt.kind === 'trust') return result({ verdict: 'trust', reason: 'existing folder-trust rule and team answer <seat> trust apply' });
  const no = (reason: string, scope: PermissionDetails['scope_match'] = 'unknown', ownerReserved = false): PermissionDetails => result({ verdict: 'refuse', reason }, scope, ownerReserved);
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
    if (/(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|\.ssh|\.aws|credentials?|secrets?)(?:[/\\]|$)/i.test(target.path)) return no('credential material is reserved', 'unknown', true);
    targetPath = target.path;
    const contains = (base: string): boolean => isInsideBase(base, target.path, target.isDir);
    const declared = entityProjectsRoot(home, team.entity);
    if (!declared.ok) return no('the entity roots cannot be verified');
    const vaultRoot = canonicalVaultRoot(chain.policies['vault-root']?.value, home, team.entity);
    const canonicalRoot = realpathSync(root);
    const worktrees = canonicalWorktrees(root, team.session);
    const scopes = placedGrantRoots(home, team.entity);
    if (scopes.length > 0) {
      if (scopes.some(contains)) {
        return result({ verdict: 'lead', reason: 'one-time permission inside the declared entity roots; entity main answers (placed lead or coordinator may answer)' }, 'project');
      }
      if (vaultRoot !== null && contains(vaultRoot)) {
        return result({ verdict: 'lead', reason: 'one-time permission inside resolved vault-root; entity main answers (placed lead or coordinator may answer)' }, 'vault');
      }
      if (scopes.some((scope) => isInsideBase(scope, canonicalRoot, true)) && worktrees.some(contains)) {
        return result({ verdict: 'lead', reason: 'one-time permission inside team worktree; entity main answers (placed lead or coordinator may answer)' }, 'project');
      }
      return no('the action is outside the declared entity roots', 'outside');
    }
    if (declared.root !== null || !noDeclaredProjectScopes(home)) return no('the entity roots cannot be verified');
    if (vaultRoot !== null && contains(vaultRoot)) {
      return result({ verdict: 'lead', reason: 'one-time permission inside resolved vault-root; entity main answers (placed lead or coordinator may answer)' }, 'vault');
    }
    if (worktrees.some(contains)) {
      return result({ verdict: 'lead', reason: 'one-time permission inside team worktree; entity main answers (placed lead or coordinator may answer)' }, 'project');
    }
    for (const record of Object.values(records)) {
      if (record.entity !== team.entity) continue;
      const loaded = readTeamConfig(record.root, { home });
      if (!loaded.ok || loaded.team.entity !== team.entity) continue;
      const base = realpathSync(loaded.root);
      if (contains(base)) return result({ verdict: 'lead', reason: 'one-time file permission inside the entity; entity main answers (placed lead or coordinator may answer)' }, 'project');
    }
  } catch { return no('the entity or filesystem scope could not be verified'); }
  return no('the action is outside the entity', 'outside');
}
