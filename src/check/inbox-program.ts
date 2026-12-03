import { statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { CHANNEL_SERVER } from '../mcp/channel.ts';
import { cliWordList, profileFor } from '../profiles/profile.ts';
import { readStateFile } from '../file-write.ts';
import { parseToml } from '../launch/toml.ts';

type Program = { command: unknown; args: unknown };
type McpDocument = { mcp_servers?: Record<string, Program>; mcpServers?: Record<string, Program> };

function codexProgram(line: string | undefined): Program | null {
  const words = line === undefined ? null : cliWordList('codex', line);
  if (words === null) return null;
  const delimiter = words.indexOf('--');
  const options = delimiter < 0 ? words : words.slice(0, delimiter);
  const read = (key: string) => {
    const prefix = `mcp_servers.team_inbox.${key}=`;
    const word = options.findLast((word, i) => word.startsWith(prefix) && (options[i - 1] === '-c' || options[i - 1] === '--config'));
    return word === undefined ? null : JSON.parse(word.slice(prefix.length));
  };
  return { command: read('command'), args: read('args') };
}

function projectProgram(cli: string, cwd: string, home: string): Program | null {
  // Read only a project entry visible from the seat's own starting folder. User-level
  // vendor MCP stores can contain independent servers and are never opened here.
  const fromHome = relative(home, cwd);
  if (fromHome === '' || fromHome.split('/').some((part) => ['.claude', '.codex', '.cursor', '.gemini', '.grok'].includes(part))) return null;
  const block = profileFor(cli)?.mcpInbox;
  const file = cli === 'claude-code' ? '.mcp.json' : block?.file ?? block?.target;
  if (file == null) return null;
  const text = readStateFile(join(cwd, file), 256 * 1024, cwd);
  if (text === null) return null;
  const toml = file.endsWith('.toml');
  const value = (toml ? parseToml(text) : JSON.parse(text)) as McpDocument | null;
  return (toml ? value?.mcp_servers : value?.mcpServers)?.[CHANNEL_SERVER] ?? null;
}

/** Report just the interpreter and entry of a TeamCLI inbox, never its other arguments or env. */
export function missingInboxFiles(input: {
  cli: string; seat: string; home: string; cwd?: string | undefined; launch?: string | undefined; registered?: Program | undefined;
}): string[] {
  try {
    const program = input.cli === 'codex' ? codexProgram(input.launch) : input.registered
      ?? (input.cwd === undefined || !isAbsolute(input.cwd) ? null : projectProgram(input.cli, input.cwd, input.home));
    if (program === null || !Array.isArray(program.args)) return [];
    const args = program.args;
    const seat = args.indexOf('--seat', 3);
    if (args[1] !== 'mcp' || args[2] !== 'serve' || seat < 0 || args[seat + 1] !== input.seat) return [];
    return [...new Set([program.command, args[0]])].filter((path): path is string => {
      if (typeof path !== 'string' || !isAbsolute(path)) return false;
      try { return !statSync(path).isFile(); } catch { return true; }
    });
  } catch {
    return [];
  }
}
