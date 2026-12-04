import { readdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Difference, Live } from '../status/compare.ts';
import { git } from '../worktree/git.ts';

// The usual six-character suffix from mktemp's template. This is a diagnostic only.
const TEMP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.[A-Za-z0-9]{6}$/;

export function tempFolderDifferences(root: string, agents: Live['agents'], seatNames: ReadonlySet<string>): Difference[] {
  let candidates: string[];
  try {
    candidates = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && TEMP_NAME.test(entry.name))
      .map((entry) => entry.name).sort();
  } catch {
    return [];
  }
  if (candidates.length === 0) return [];
  // Ask Git which entire folders are untracked. An indexed file anywhere in the directory
  // excludes it, even when other files in it are untracked. Nothing on disk is changed.
  const untracked = git(root, ['--no-optional-locks', '-c', 'core.fsmonitor=false', '--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '--directory', '-z', '--', ...candidates]);
  if (untracked.code !== 0) return [];
  const paths = new Set(untracked.stdout.split('\0'));
  return candidates.filter((name) => paths.has(`${name}/`)).map((name) => {
    const folder = join(root, name);
    const users = new Set<string>();
    for (const agent of agents) {
      if (agent.name === null || !seatNames.has(agent.name) || agent.cwd === null || !isAbsolute(agent.cwd)) continue;
      const tail = relative(folder, agent.cwd);
      if (tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`))) users.add(agent.name);
    }
    const used = users.size === 0 ? '' : ` (in use by ${[...users].sort().join(', ')})`;
    return {
      what: `untracked temporary folder in the checkout: ${JSON.stringify(name)}${used}`,
      repair: 'move any needed scratch to the seat’s $TMPDIR, then clear the checkout copy',
    };
  });
}
