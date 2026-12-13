// A dialog that stops a launch and only the owner may answer. The generic reading (`question`)
// does not tell a new owner what is on the screen once the pane is closed, so a dialog known by
// its exact words is named here, with the one step that gets past it. Nothing here sends a key.

import { plainText } from './plain.ts';
import { profileFor } from '../profiles/index.ts';

export type NamedDialog = { name: string; step: string };

/** A seat stopped at its CLI's sign-in screen, with the one step that gets past it. */
export function signInStop(cli: string, again = '`team up`'): NamedDialog {
  const profile = profileFor(cli);
  const label = cli === 'claude-code' ? 'Claude Code' : cli;
  const command = profile?.loginHint ?? profile?.binary ?? cli;
  return {
    name: `${label}'s sign-in screen (not signed in)`,
    step: `Only the owner can sign in; nothing was typed into it. In a terminal on this machine, as this account, run \`${command}\` and sign in, then run ${again} again.`,
  };
}

const BYPASS_TITLE = 'WARNING: Claude Code running in Bypass Permissions mode';

/** The launch dialog this screen shows, by its own title and answer rows; null for any other. */
export function namedLaunchDialog(cli: string, screen: string | null, again = '`team up`'): NamedDialog | null {
  if (cli !== 'claude-code' || screen === null) return null;
  const rows = plainText(screen).split('\n').map((row) => row.replace(/^[\s│❯>]+|[\s│]+$/g, ''));
  const mcp = rows.find((row) => /^New MCP server found in this project: [^\r\n]+$/.test(row));
  if (mcp && rows.includes('Use this MCP server')
    && rows.includes('Use this and all future MCP servers in this project')
    && rows.includes('Continue without using this MCP server')) {
    const server = mcp.slice('New MCP server found in this project: '.length).replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 100);
    return { name: `Claude Code's MCP server approval (${server})`,
      step: `Project MCP approval is still required; nothing was answered. Check the seat's MCP configuration, then run ${again} again.` };
  }
  if (!rows.includes(BYPASS_TITLE) || !rows.includes('No, exit') || !rows.includes('Yes, I accept')) return null;
  return {
    name: "Claude Code's Bypass Permissions warning",
    step: 'Only the owner can accept it, and TeamCLI never answers it. In a terminal on this machine, '
      + 'as this account, run `claude --dangerously-skip-permissions`, read the warning, choose '
      + `\`Yes, I accept\`, type \`/exit\`, then run ${again} again.`,
  };
}
