import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { syncChildTimeout } from '../child.ts';
import { hostedCommit } from '../host/request-scope.ts';

type Run = { code: number; stdout: string; stderr: string };

// The commit the new branch starts from: the base's upstream after a fetch, or the local base
// when the base has no upstream. A failed fetch creates nothing.
type StartPoint =
  | { ref: string; note?: string }
  | { error: string; id: 'worktree.base' | 'worktree.tracking' | 'worktree.fetch' };

/** The base as the dry run can read it. The live command fetches only after it commits to creating. */
export function readStartPoint(root: string, base: string): StartPoint {
  const local = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`]);
  if (local.code !== 0) {
    return { error: `workspace.base ${JSON.stringify(base)} is not a branch here; nothing was created`, id: 'worktree.base' };
  }
  const upstream = git(root, ['rev-parse', '--abbrev-ref', `${base}@{upstream}`]);
  if (upstream.code !== 0) {
    return { ref: base, note: `base ${base} has no upstream, so the worktree starts from the local branch` };
  }
  const remote = upstream.stdout.trim();
  const slash = remote.indexOf('/');
  if (slash <= 0) {
    return {
      error: `base ${base} tracks ${JSON.stringify(remote)}, which isn't a remote branch; nothing was created`,
      id: 'worktree.tracking',
    };
  }
  return { ref: remote };
}

export function startPoint(root: string, base: string): StartPoint {
  const start = readStartPoint(root, base);
  if ('error' in start || start.note !== undefined) return start;
  const remote = start.ref;
  const slash = remote.indexOf('/');
  const fetched = git(root, ['fetch', '--quiet', remote.slice(0, slash), remote.slice(slash + 1)]);
  if (fetched.code !== 0) {
    return {
      error: `couldn't fetch ${remote}: ${firstLine(fetched.stderr || fetched.stdout) || 'fetch failed'}. Nothing was created.`,
      id: 'worktree.fetch',
    };
  }
  return { ref: remote };
}

export function realSetup(cwd: string, command: string): number {
  hostedCommit('node:child_process.spawnSync');
  const result = spawnSync('sh', ['-c', command], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: syncChildTimeout(60_000),
  });
  return result.error ? 1 : (result.status ?? 1);
}

export function runSetup(
  cwd: string, commands: string[], setup: (cwd: string, command: string) => number,
): { ok: true } | { ok: false; at: number } {
  for (let i = 0; i < commands.length; i++) {
    const command = commands[i] as string;
    if (setup(cwd, command) !== 0) return { ok: false, at: i + 1 };
  }
  return { ok: true };
}

export function publishedBranch(root: string, branch: string): string | null {
  const listed = git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']);
  for (const ref of listed.stdout.split('\n')) {
    const slash = ref.indexOf('/');
    if (slash > 0 && ref.slice(slash + 1) === branch) return ref;
  }
  return null;
}

export function git(cwd: string, args: string[], env = process.env): Run {
  hostedCommit('node:child_process.spawnSync');
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: syncChildTimeout(30_000),
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  const stderr = (result.stderr ?? '') !== '' ? (result.stderr ?? '') : (result.error?.message ?? '');
  return { code: result.error ? 1 : (result.status ?? 1), stdout: result.stdout ?? '', stderr };
}

export function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? '';
}

/** Inspect the worktree without refreshing its index on disk or running a configured fsmonitor. */
export function worktreeStatus(path: string, options?: { nulTerminated?: boolean }): Run {
  return git(path, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=normal',
    ...(options?.nulTerminated ? ['-z'] : [])]);
}

/** Git's own registration and branch for a folder. A detached worktree has no branch. */
export function listedWorktree(root: string, absolute: string): { branch: string | null; locked: boolean } | null {
  const listed = git(root, ['worktree', 'list', '--porcelain', '-z']);
  if (listed.code !== 0) return null;
  const want = realPath(absolute);
  for (const block of listed.stdout.split('\0\0')) {
    const [head, ...rows] = block.split('\0');
    if (!head?.startsWith('worktree ') || realPath(head.slice('worktree '.length)) !== want) continue;
    const branch = rows.find((line) => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? null;
    return { branch, locked: rows.some((line) => line === 'locked' || line.startsWith('locked ')) };
  }
  return null;
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Read commits reachable from the supplied heads that no remote-tracking branch contains.
 *  When there are no remote-tracking refs, compare against the configured base. */
export function unpublishedCommits(
  root: string, worktree: string, heads: string[], base: string | null, firstOnly = false,
): { ok: true; commits: string[] } | { ok: false; why: string } {
  const remotes = git(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes']);
  if (remotes.code !== 0) return { ok: false, why: firstLine(remotes.stderr) };
  const args = [
    'rev-list', '--oneline', ...(firstOnly ? ['--max-count=1'] : []), ...heads,
    '--not', remotes.stdout.trim() ? '--remotes' : base ?? 'HEAD',
  ];
  const listed = git(worktree, args);
  if (listed.code !== 0) return { ok: false, why: firstLine(listed.stderr) };
  return { ok: true, commits: listed.stdout.split('\n').filter((line) => line !== '') };
}
