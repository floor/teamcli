// The few git commands TeamCLI runs itself: a seat's worktree, and what a swap hands over. It never
// forces anything: a worktree with changes stays where it is.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { UserError } from './errors.ts';

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    let out = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { out += data; });
    child.on('error', (error) => resolve({ ok: false, out: error.message }));
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim() }));
  });
}

export async function isRepository(folder: string): Promise<boolean> {
  return existsSync(folder) && (await git(folder, ['rev-parse', '--git-dir'])).ok;
}

/** The .git folder all worktrees of a repository share. */
export async function commonDir(folder: string): Promise<string | null> {
  const found = await git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return found.ok ? found.out : null;
}

/** Makes the worktree on its own branch. One that is already there is used as it is. */
export async function addWorktree(root: string, path: string, branch: string): Promise<void> {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const known = (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  const made = await git(root, ['worktree', 'add', ...(known ? [path, branch] : ['-b', branch, path])]);
  if (!made.ok) throw new UserError(`git could not make the worktree ${path}: ${made.out}`);
}

/** Removes the worktree unless it holds changes; its branch always stays. True when it is gone. */
export async function removeWorktree(root: string, path: string): Promise<boolean> {
  if (!existsSync(path)) return true;
  return (await git(root, ['worktree', 'remove', path])).ok;
}

const DIFF_MAX = 20_000;

/** The uncommitted work in a folder, as text for the next model. */
export async function uncommitted(folder: string): Promise<string> {
  if (!await isRepository(folder)) return '';
  const status = (await git(folder, ['status', '--short', '--branch'])).out;
  const diff = (await git(folder, ['diff', 'HEAD'])).out;
  const cut = diff.length > DIFF_MAX ? `${diff.slice(0, DIFF_MAX)}\n[cut: run git diff HEAD for the rest]` : diff;
  return `git status:\n${status}\n${cut === '' ? 'No uncommitted change to a tracked file.' : `git diff HEAD:\n${cut}`}`;
}
