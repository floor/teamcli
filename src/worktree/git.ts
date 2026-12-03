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
