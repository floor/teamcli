// The files a new entity starts with. They are written once and belong to the person afterwards.

export const DEFAULT_RECIPES = `# One line per lab: the CLI that runs it, its model, and the account that pays.
# A key is only named here; it stays in the machine's secret store.
claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }
glm:
  cli: claude
  model: glm-5.3
  account: zai
  endpoint: https://api.z.ai/api/anthropic
  key: { store: ${process.platform === 'darwin' ? 'keychain' : 'sops'}, item: glm-api-key }
`;

const COMMON = `You hold a seat in a team of agents run by TeamCLI. Messages arrive as the input of your turn.
When your work is done, end your turn: the next message starts the next one. Never wait on a timer.

- \`team status\` shows the team. \`team send <seat> "<text>"\` writes to another seat.
- Show evidence, not claims: the command and its last line.
- A refused command is a limit. Do not reach the same result another way; tell your lead.
`;

const NEVER = `deny: ["git push --force*", "npm publish*", "sudo *"]\n`;

export const DEFAULT_ROLES: Record<string, Record<'role.yaml' | 'brief.md', string>> = {
  lead: {
    'role.yaml': `effort: high\nread: [root, vault, briefs]\nwrite: [briefs]\nrun: [git, gh, team]\n${NEVER}`,
    'brief.md': `# Lead\n\n${COMMON}\nYou run the team: give each seat one clear task at a time, read what it did, and decide what is next.\n`,
  },
  builder: {
    'role.yaml': `effort: high\nread: [root, vault, briefs]\nwrite: [worktree]\nrun: [git, gh, bun, team]\n${NEVER}`,
    'brief.md': `# Builder\n\n${COMMON}\nYou write code in your own worktree, with its tests, and tell your lead when it is done or blocked.\n`,
  },
  reviewer: {
    'role.yaml': `effort: high\nread: [root, vault, briefs]\nwrite: [review]\nrun: [git, team]\n${NEVER}`,
    'brief.md': `# Reviewer\n\n${COMMON}\nYou read the exact commit you were given and write one verdict in your review folder. You change nothing else.\n`,
  },
};
