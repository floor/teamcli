// Seat-only worktree staging diff and commit through the daemon.
import { readFileSync } from 'node:fs';
import { UserError } from '../errors.ts';
import type { WorktreeCommitResult, WorktreeDiffResult } from '../worktree-commit.ts';
import type { Command } from './command.ts';

function readMessageFile(file: string): string {
  try {
    return file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8');
  } catch (error) {
    throw new UserError(`cannot read commit message file "${file}": ${(error as Error).message}`);
  }
}

export const commit: Command = {
  usage: 'commit --head <sha> --branch <branch> (--diff | -m <message> | -F <file>) [--worktree <name>] [--] <path>...',
  summary: 'Stages and inspects or commits worktree files through the daemon (seat worktree only)',
  options: {
    head: { type: 'string' },
    branch: { type: 'string' },
    worktree: { type: 'string' },
    diff: { type: 'boolean' },
    message: { type: 'string', short: 'm' },
    file: { type: 'string', short: 'F' },
  },
  words: [1, Infinity],
  async run({ words, options, call, print }) {
    const head = typeof options.head === 'string' ? options.head : '';
    const branch = typeof options.branch === 'string' ? options.branch : '';
    if (head === '') throw new UserError('commit requires --head <40-char-sha>', `team ${commit.usage}`);
    if (branch === '') throw new UserError('commit requires --branch <assigned-branch>', `team ${commit.usage}`);
    const worktree = typeof options.worktree === 'string' && options.worktree !== '' ? options.worktree : undefined;
    const isDiff = options.diff === true;
    const hasMessage = typeof options.message === 'string';
    const hasFile = typeof options.file === 'string';

    if (isDiff) {
      if (hasMessage || hasFile) throw new UserError('--diff cannot be combined with -m or -F');
      const result = await call('commit diff', {
        head, branch, ...(worktree ? { worktree } : {}), paths: words,
      }) as WorktreeDiffResult;
      const text = result.diff === '' ? '(no staged changes)' : result.diff.trimEnd();
      print(result, text);
      return;
    }

    if (hasMessage && hasFile) throw new UserError('use either -m <message> or -F <file>, not both');
    if (!hasMessage && !hasFile) throw new UserError('commit needs --diff, -m <message>, or -F <file>', `team ${commit.usage}`);
    const message = hasFile ? readMessageFile(options.file as string) : options.message as string;
    const result = await call('commit', {
      head, branch, ...(worktree ? { worktree } : {}), message, paths: words,
    }) as WorktreeCommitResult;
    const subject = result.message.split('\n', 1)[0] ?? '';
    const count = result.files.length;
    print(result, `[${result.branch} ${result.sha.slice(0, 7)}] ${subject}\n ${count} file${count === 1 ? '' : 's'} changed`);
  },
};
