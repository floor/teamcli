import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TeamFile } from '../file/types.ts';
import { homeProjectIdOf } from '../registry/projects.ts';
import { readPolicyChain } from '../policy/sources.ts';
import { resolveWorkSettings } from '../policy/work-settings.ts';
import { credentialGrantBoundaries } from './grok-sandbox-deny.ts';

export type LaunchDirectories = { readOnly: string[]; readWrite: string[] };
export type LaunchDirectoryRequest = LaunchDirectories & { home: string; settingsPath?: string };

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
  const reads = [...directories.readOnly, ...directories.readWrite].map((path) => `Read(${path}/**)`);
  const writes = directories.readWrite.flatMap((path) => [`Edit(${path}/**)`, `Write(${path}/**)`]);
  return { ...settings, permissions: {
    ...permissions,
    allow: [...new Set([...words(permissions.allow), ...reads, ...writes])],
    deny: [...new Set([...words(permissions.deny), ...directories.readOnly.map((path) => `Edit(${path}/**)`)])],
    ...(directories.readWrite.length === 0 ? {} : { additionalDirectories: [...new Set([...words(permissions.additionalDirectories), ...directories.readWrite])] }),
  } };
}
