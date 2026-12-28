// Some clients keep a command runner in the first directory of a conversation,
// even when their next process starts in a different one. Exercise real Git there.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function worktreeProof(conversationFile: string): string {
  const marker = conversationFile + '.cwd';
  if (!existsSync(marker)) writeFileSync(marker, process.cwd());
  const cwd = readFileSync(marker, 'utf8');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  return JSON.stringify({
    cwd, file: readFileSync(join(cwd, 'AGENTS.md'), 'utf8').trim(),
    head: git('rev-parse', '--verify', 'HEAD', '--'),
    diff: git('--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD~1', 'HEAD', '--', 'AGENTS.md'),
  });
}
