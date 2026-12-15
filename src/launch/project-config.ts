// The existing project-config exclusion guard, shared by inbox and observational hook writers.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { mkdirSync } from '../host/guarded-fs.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { syncChildTimeout } from '../child.ts';
import { hostedCommit } from '../host/request-scope.ts';

/**
 * Why the seat's folder may not take a config file, or null when it may. A folder outside a
 * repository is the seat's own; one inside a work tree must have the file ignored, which is
 * also how a tracked file reads — git never ignores one.
 */
export function ignoreProblem(folder: string, target: string): string | null {
  const inside = runGit(folder, ['rev-parse', '--is-inside-work-tree']);
  // No repository here — or no git to ask: the folder is the seat's own and holds no
  // tracked file to protect. A repository with no work tree is neither.
  if (inside === null || inside.code !== 0) return null;
  if (inside.stdout.trim() !== 'true') return 'its folder is inside a git repository with no work tree';
  if (isIgnored(folder, target)) return null;
  // A tracked file is never ignored. Do not pretend, and do not append it to exclude.
  const tracked = runGit(folder, ['ls-files', '--error-unmatch', '--', target]);
  if (tracked !== null && tracked.code === 0) return `its project tracks ${target}`;
  if (!excludeTarget(folder, target)) return `its project does not ignore ${target}`;
  if (isIgnored(folder, target)) return null;
  return `its project does not ignore ${target}`;
}

function isIgnored(folder: string, target: string): boolean {
  const ignored = runGit(folder, ['check-ignore', '-q', '--', target]);
  return ignored !== null && ignored.code === 0;
}

/** Appends `target` to the common git dir's info/exclude, the same place `team init` writes,
 *  anchored at the seat folder's own path in the work tree. A pattern with a slash in it is
 *  read from the top of the work tree, so the bare `.grok/config.toml` ignored only the top
 *  folder's file and a seat folder nested below it stayed un-ignored (17 Nov reboot simulation). */
export function excludeLineFor(prefix: string, target: string): string {
  const inside = prefix.trim().replace(/^\/+/, '');
  return `/${inside === '' || inside.endsWith('/') ? inside : `${inside}/`}${target}`;
}

function excludeTarget(folder: string, target: string): boolean {
  const common = runGit(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common === null || common.code !== 0) return false;
  const prefix = runGit(folder, ['rev-parse', '--show-prefix']);
  if (prefix === null || prefix.code !== 0) return false;
  const line = excludeLineFor(prefix.stdout, target);
  const root = common.stdout.trim();
  const path = join(root, 'info', 'exclude');
  try {
    mkdirSync(dirname(path), { recursive: true });
    const current = readStateFile(path, undefined, root) ?? '';
    if (current.split('\n').some((have) => have.trim() === line)) return true;
    writeStateFile(path, `${current}${current !== '' && !current.endsWith('\n') ? '\n' : ''}${line}\n`, { root });
    return true;
  } catch {
    return false;
  }
}

function runGit(folder: string, args: readonly string[]): { code: number; stdout: string } | null {
  hostedCommit('node:child_process.spawnSync');
  const result = spawnSync('git', [...args], {
    cwd: folder,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: syncChildTimeout(10_000),
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error || result.status === null) return null;
  return { code: result.status, stdout: result.stdout ?? '' };
}

