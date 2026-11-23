// A dialog that stops a launch and only the owner may answer. The generic reading (`question`)
// does not tell a new owner what is on the screen once the pane is closed, so a dialog known by
// its exact words is named here, with the one step that gets past it. Nothing here sends a key.

export type NamedDialog = { name: string; step: string };

const BYPASS_TITLE = 'WARNING: Claude Code running in Bypass Permissions mode';

/** The launch dialog this screen shows, by its own title and answer rows; null for any other. */
export function namedLaunchDialog(cli: string, screen: string | null, again = '`team up`'): NamedDialog | null {
  if (cli !== 'claude-code' || screen === null) return null;
  const rows = screen.split('\n').map((row) => row.replace(/^[\s│❯>]+|[\s│]+$/g, ''));
  if (!rows.includes(BYPASS_TITLE) || !rows.includes('No, exit') || !rows.includes('Yes, I accept')) return null;
  return {
    name: "Claude Code's Bypass Permissions warning",
    step: 'Only the owner can accept it, and TeamCLI never answers it. In a terminal on this machine, '
      + 'as this account, run `claude --dangerously-skip-permissions`, read the warning, choose '
      + `\`Yes, I accept\`, type \`/exit\`, then run ${again} again.`,
  };
}
