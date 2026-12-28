// The commands of TeamCLI 0.5, and what to run instead (design, section 7). An old name prints its
// new form and does nothing else. The table goes when the last team has moved.

const NOW: Record<string, string[]> = {
  'team init': ['start', 'setup', 'register'],
  'team config': ['settings', 'policy', 'tempo', 'projects'],
  'team role': ['brief', 'launchers'],
  'team doctor': ['check', 'proc', 'agents'],
  'team up': ['resume'],
  'team down': ['pause', 'hold'],
  'team remove': ['forget'],
  'team restart': ['reload'],
  'team swap': ['fallback'],
  'team open': ['peek'],
  'team status': ['seats', 'seat', 'sessions', 'list', 'waits', 'ping', 'order'],
  'team log': ['trace', 'checkpoint', 'done'],
  'team events': ['alarms', 'watch'],
  'team send': ['route'],
  'team reply': ['answer'],
  'team inbox': ['drops', 'messages', 'show', 'feed', 'ack', 'ask-show'],
  'team lock': ['unlock'],
  'team client': ['mcp'],
  'team daemon': ['bus'],
  'team add --worktree, and team remove': ['worktree'],
};

const GONE: Record<string, string[]> = {
  'Gone: by default every caller runs every command, and each seat works inside its own CLI\'s permissions (security.callers).': ['owner-seat', 'delegate', 'revoke', 'batch', 'envelope', 'remote-main', 'development-mode', 'approvals', 'raise', 'grant'],
  'Gone: the tracker and outside workflows do this.': ['next', 'plan', 'queue', 'queues', 'issues', 'broker', 'workflow', 'wait'],
  'Gone: a seat runs git and gh itself; its brief carries the signature line.': ['git', 'gh', 'pr', 'commits', 'signature', 'release'],
  'Gone: bun scripts/import-0.5.ts reads a 0.5 team and writes the 1.0 files.': ['import', 'migrate'],
  'It comes in 1.1. Until then: team remove <seat>, then team add <new name>.': ['rename', 'names'],
  'Gone: the entity folder can be a git repository.': ['analyse', 'archive'],
};

/** What to say for a 0.5 command name, or null when it is none. */
export function oldName(name: string): string | null {
  for (const [instead, names] of Object.entries(NOW)) if (names.includes(name)) return `"team ${name}" is now: ${instead}`;
  for (const [why, names] of Object.entries(GONE)) if (names.includes(name)) return `"team ${name}" is not in 1.0. ${why}`;
  return null;
}
