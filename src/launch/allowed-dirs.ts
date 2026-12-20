import { lstatSync, realpathSync, statSync } from 'node:fs';
import { claudeAbsoluteRule } from './seat-permissions.ts';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TeamFile } from '../file/types.ts';
import { homeProjectIdOf } from '../registry/projects.ts';
import { readPolicyChain } from '../policy/sources.ts';
import { resolveWorkSettings } from '../policy/work-settings.ts';
import { credentialGrantBoundaries } from './grok-sandbox-deny.ts';
import { appendOnLaunchLine } from './cli-scope.ts';
import { shellQuote } from '../profiles/profile.ts';
import { parseToml } from './toml.ts';
import { filledPath } from '../file/root-word.ts';
import { resolveBriefsDir } from '../file/briefs.ts';
import { git } from '../worktree/git.ts';
import { ensureStateDirectory } from '../file-write.ts';
import { cliHookStatePath } from './cli-hook.ts';

export type LaunchDirectories = { readOnly: string[]; readWrite: string[] };
export type LaunchDirectoryRequest = LaunchDirectories & { home: string; settingsBinding?: { root: string; session: string; seat: string }; settingsPath?: string; settingsRefusal?: string; notes?: string[]; seatStateDir?: string; worktreeContainers?: readonly string[] };

/** The existing confined-caller proof and mail relay use this one writable leaf. Never grant
 * its session folder or team-state parent: their sandbox refusal is part of that proof. */
export function prepareSeatMailDirectory(dir: string, session: string, seat: string): string {
  const state = cliHookStatePath(dir, session, seat);
  if (state === null) throw new Error('the seat-state path cannot be proved');
  const own = dirname(state);
  ensureStateDirectory(dir, dirname(dir));
  ensureStateDirectory(own, dir);
  return own;
}

function within(path: string, root: string): boolean {
  const tail = relative(root, path);
  return tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`));
}

function physical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** The resolved policy value, not the declaration's unexpanded words. Existence is checked
 * again at execution, after the normal seat-temp preparation and before any native grant. */
export function vaultLaunchDirectories(home: string, root: string, team: TeamFile): LaunchDirectories {
  const projectId = homeProjectIdOf(home, root, team);
  const work = resolveWorkSettings(readPolicyChain({ home, teamRoot: root, team, projectId }), {}, { home });
  return { readOnly: work.vaultRoot.value === null ? [] : [work.vaultRoot.value], readWrite: [] };
}

/** Role grants come from the loaded entity configuration, never a seat name or a guessed
 * integration branch. Existence and credential boundaries are rechecked before launch. */
export function operatorLaunchDirectories(home: string, root: string, team: TeamFile, seatName: string): { readWrite: string[]; notes: string[]; worktreeContainers: string[] } {
  const readWrite: string[] = [], notes: string[] = [], worktreeContainers: string[] = [];
  const seat = team.seats.find((entry) => entry.name === seatName);
  const isOperator = seat?.role === 'operator';
  const assignedWorktrees = !isOperator && seat?.access === 'write' && seat.worktrees !== undefined && seat.worktrees.length > 0
    ? seat.worktrees : null;
  if (!isOperator && assignedWorktrees === null) return { readWrite, notes, worktreeContainers };
  const worktrees = filledPath('{worktrees}', home, team.entity ?? null);
  if (!isOperator) {
    if (!worktrees.ok) {
      notes.push(`assigned worktrees folder was not resolved: ${worktrees.why}`);
      return { readWrite, notes, worktreeContainers };
    }
    const worktreesBaseReal = physical(worktrees.path);
    const rootCommonRes = git(root, ['rev-parse', '--git-common-dir']);
    const rootCommonReal = rootCommonRes.code === 0 && rootCommonRes.stdout.trim() !== ''
      ? physical(resolve(root, rootCommonRes.stdout.trim())) : null;
    let briefsReal: string | null = null;
    if (team.briefs !== undefined) {
      const briefs = resolveBriefsDir({ raw: team.briefs, home, entity: team.entity, root, project: team.project,
        ...(team.workspace === undefined ? {} : { workspaceMode: team.workspace.mode, workspacePath: team.workspace.path }),
        seats: team.seats, mode: 'launch',
      });
      if (briefs.kind === 'ok') briefsReal = physical(briefs.path);
    }
    for (const name of assignedWorktrees!) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        notes.push(`assigned worktree "${name}" is not a single folder name; skipped`);
        continue;
      }
      const candidate = join(worktrees.path, name);
      let stat;
      try {
        stat = lstatSync(candidate);
      } catch {
        notes.push(`assigned worktree "${name}" does not exist under {worktrees}; skipped`);
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        notes.push(`assigned worktree "${name}" is not a real directory; skipped`);
        continue;
      }
      const candidateReal = physical(candidate);
      if (candidateReal === worktreesBaseReal || !within(candidateReal, worktreesBaseReal)) {
        notes.push(`assigned worktree "${name}" resolves outside {worktrees}; skipped`);
        continue;
      }
      if (briefsReal !== null && (within(candidateReal, briefsReal) || within(briefsReal, candidateReal))) {
        notes.push(`assigned worktree "${name}" overlaps team briefs; skipped`);
        continue;
      }
      if (rootCommonReal !== null) {
        const candCommon = git(candidateReal, ['rev-parse', '--git-common-dir']);
        if (candCommon.code === 0 && candCommon.stdout.trim() !== '' && physical(resolve(candidateReal, candCommon.stdout.trim())) === rootCommonReal) {
          notes.push(`assigned worktree "${name}" belongs to the team root repository; skipped`);
          continue;
        }
      }
      if (!readWrite.includes(candidateReal)) readWrite.push(candidateReal);
    }
    return { readWrite, notes, worktreeContainers };
  }
  if (worktrees.ok) {
    readWrite.push(worktrees.path);
    worktreeContainers.push(worktrees.path);
  } else notes.push(`operator worktrees folder was not resolved: ${worktrees.why}`);
  const common = git(root, ['rev-parse', '--git-common-dir']);
  if (common.code === 0 && common.stdout.trim() !== '') readWrite.push(resolve(root, common.stdout.trim()));
  else notes.push('operator Git common directory was not resolved; no Git root was added');
  if (team.briefs === undefined) {
    notes.push('operator team.briefs is not declared; no additional heavy-run lock folder was granted');
  } else {
    const briefs = resolveBriefsDir({ raw: team.briefs, home, entity: team.entity, root, project: team.project,
      ...(team.workspace === undefined ? {} : { workspaceMode: team.workspace.mode, workspacePath: team.workspace.path }),
      seats: team.seats, mode: 'launch',
    });
    if (briefs.kind === 'ok') readWrite.push(briefs.path);
    else if (briefs.kind === 'missing') notes.push(briefs.note);
    else if (briefs.kind === 'refused') notes.push(`operator briefs folder was not granted: ${briefs.why}`);
  }
  return { readWrite, notes, worktreeContainers };
}

export function existingLaunchDirectories(home: string, requested: LaunchDirectories, ownTemp?: string):
  { ok: true; directories: LaunchDirectories } | { ok: false; why: string } {
  const protectedPaths = credentialGrantBoundaries(physical(home)).flatMap((path) => [resolve(path), physical(path)]);
  const scratch = join(physical(home), '.config', 'team', 'seat-tmp');
  const directories: LaunchDirectories = { readOnly: [], readWrite: [] };
  for (const kind of ['readOnly', 'readWrite'] as const) {
    for (const word of requested[kind]) {
      let path: string;
      try {
        path = realpathSync(word);
        if (!statSync(path).isDirectory()) return { ok: false, why: 'a launch directory is not a folder' };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return { ok: false, why: 'a launch directory cannot be verified' };
      }
      if (protectedPaths.some((secret) => within(path, secret) || within(secret, path))) {
        return { ok: false, why: 'a launch directory overlaps a credential or owner-private path' };
      }
      if (within(path, scratch) && (ownTemp === undefined || !within(path, physical(ownTemp)))) {
        return { ok: false, why: 'a launch directory would grant shared or another seat’s scratch storage' };
      }
      if (!directories[kind].includes(path)) directories[kind].push(path);
    }
  }
  if (directories.readOnly.some((read) => directories.readWrite.some((write) => within(read, write) || within(write, read)))) {
    return { ok: false, why: 'a read-only vault overlaps a requested writable directory' };
  }
  return { ok: true, directories };
}

const map = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const words = (value: unknown): string[] => Array.isArray(value) ? value.filter((word): word is string => typeof word === 'string') : [];

/** Claude's native scoped Read/Edit permissions. Edit covers file-writing tools; a vault
 * never becomes an additional writable directory. Existing hooks, routes and denials stand. */
export function claudeDirectorySettings(settings: Record<string, unknown>, directories: LaunchDirectories): Record<string, unknown> {
  const permissions = map(settings.permissions);
  const reads = [...directories.readOnly, ...directories.readWrite].map((path) => claudeAbsoluteRule('Read', path));
  const writes = directories.readWrite.map((path) => claudeAbsoluteRule('Edit', path));
  const sandbox = map(settings.sandbox), filesystem = map(sandbox.filesystem);
  return { ...settings,
    ...(directories.readWrite.length === 0 ? {} : { sandbox: { ...sandbox, filesystem: {
      ...filesystem, allowWrite: [...new Set([...words(filesystem.allowWrite), ...directories.readWrite])],
    } } }),
    permissions: {
    ...permissions,
    allow: [...new Set([...words(permissions.allow), ...reads, ...writes])],
    deny: [...new Set([...words(permissions.deny), ...directories.readOnly.map((path) => claudeAbsoluteRule('Edit', path))])],
    ...(directories.readWrite.length === 0 ? {} : { additionalDirectories: [...new Set([...words(permissions.additionalDirectories), ...directories.readWrite])] }),
  } };
}

/** Use the verified Codex native workspace-write setting. Keep its explicit sandbox/approval
 * mode and all other config words; the endpoint receives the same resulting overrides. */
export function codexDirectoryCommand(command: string, extra: readonly string[], config: readonly string[]):
  { ok: true; command: string } | { ok: false; why: string } {
  if (extra.length === 0) return { ok: true, command };
  let held: string[] = [];
  try {
    for (let at = 0; at < config.length; at++) {
      if (config[at] !== '-c') continue;
      const word = config[++at] ?? '', eq = word.indexOf('=');
      const key = word.slice(0, eq).trim();
      if (key !== 'sandbox_workspace_write.writable_roots' && key !== 'sandbox_workspace_write') continue;
      const parsed = parseToml(`value=${word.slice(eq + 1)}`).value;
      const value = key === 'sandbox_workspace_write' ? map(parsed).writable_roots : parsed;
      if (value === undefined && key === 'sandbox_workspace_write') continue;
      if (!Array.isArray(value) || value.some((path) => typeof path !== 'string')) {
        return { ok: false, why: 'the existing Codex writable roots are not a path list' };
      }
      held = value as string[];
    }
  } catch { return { ok: false, why: 'the existing Codex writable-root config cannot be parsed' }; }
  const roots = [...new Set([...held, ...extra])];
  const placed = appendOnLaunchLine(command, `-c ${shellQuote(`sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`)}`, 'codex');
  return placed.uncertain ? { ok: false, why: 'the Codex launch cannot place its native directory override' } : { ok: true, command: placed.line };
}
