// Readable proof that a pane is a bare shell at an empty prompt, for a close that has no CLI
// profile to read the screen with (the restore's labelled leftovers). The process reading says
// only the shell is in front; this says the shell holds no pending input.
//
// Only one shape is proof: the shell's primary prompt alone on the last line — the glyph and
// nothing after it but spaces — with the folder line the shell prints above it (a path from `~`
// or `/`, as the panes on this machine show: `~/Code/floor/md3.io main *1 ?1` then `❯`). A
// continuation prompt (`>`), a glyph closing typed text (`❯ echo #`, `❯ cat >`), no text, or any
// other shape is not proof, and the caller leaves the pane alone. The other accepted shapes are
// stock un-themed prompts: generic zsh (`server% `, `server# ` for root); bash as Debian and
// Ubuntu ship it (`\u@\h:\w\$ `): this user, this machine's short name and the pane's own folder,
// `~` for the home, then `$` (`#` for root), alone on the last line; and macOS stock zsh
// (`PS1="%n@%m %1~ %# "` from `/etc/zshrc:70-71`): this user, this machine's short name, the pane
// folder's last element (`~` for the home, `/` for root), then `%` (`#` for root), alone on the
// last line. Both folder-bearing stock shapes are proven only where the caller reads that folder.
// Typed text after any of them is not its shape.
import { homedir, hostname, userInfo } from 'node:os';
import type { PaneProcesses } from '../herdr.ts';
import { isShellProcessName, paneHoldsOnlyShell } from './identity.ts';
import { plainText } from './plain.ts';

/** The primary prompt glyphs. `>` is the shell's continuation prompt and is never one. */
const PRIMARY = new Set(['❯', '$', '%', '#']);

const AGENT_LINE_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'box-rule', pattern: /^[─━═]{10,}$/u },
  { label: 'box-corner', pattern: /[╭╮╰╯]/u },
  { label: 'mode-footer', pattern: /(?:bypass permissions|shift\+tab|always-approve|Run Everything|auto-approve)/iu },
  { label: 'done-stamp', pattern: /\bdone\s+\d{1,2}:\d{2}\s*(?:AM|PM)\b/iu },
  { label: 'model-banner', pattern: /\b(?:Claude\s+(?:Opus|Sonnet|Haiku)|GPT-\d|DeepSeek(?:[\s-](?:V\d|R\d|Chat|Reasoner|Coder))|Gemini\s+\w|Kimi\s+K\d|Grok\s+\d)\b/iu },
];

/** The exact stock macOS zsh prompt (`PS1="%n@%m %1~ %# "` from `/etc/zshrc:70-71`) expected for
 *  this user, this machine's short name, and the proven pane folder, or null when any input is
 *  missing or relative. */
function macStockZshPrompt(
  host: string,
  cwd: string | null,
  user: { name: string; home: string },
): string | null {
  const short = host.split('.')[0] ?? '';
  if (short === '' || cwd === null || !cwd.startsWith('/') || user.name === '') return null;
  const normCwd = cwd.length > 1 ? cwd.replace(/\/+$/u, '') || '/' : cwd;
  const normHome = user.home.length > 1 ? user.home.replace(/\/+$/u, '') || '/' : user.home;
  const tail = normCwd === normHome
    ? '~'
    : normCwd === '/'
      ? '/'
      : normCwd.slice(normCwd.lastIndexOf('/') + 1);
  return `${user.name}@${short} ${tail} ${user.name === 'root' ? '#' : '%'}`;
}

/** A plain shell folder header line (`~/...`, `/...`, or `user@host:~/...$`) with no agent
 *  status separator (`·`) — never an agent model banner. */
function isShellFolderLine(line: string): boolean {
  return !line.includes(' · ') && /^(?:~(?:\/|$)|\/|[^\s@]+@[^\s:]+:(?:~|\/))/u.test(line);
}

function matchLineMarker(line: string, exactStockPrompt = false): string | null {
  const folderLine = isShellFolderLine(line) || exactStockPrompt;
  for (const rule of AGENT_LINE_RULES) {
    if (rule.label === 'model-banner' && folderLine) continue;
    const m = line.match(rule.pattern);
    if (m !== null) {
      return rule.label === 'box-rule' || rule.label === 'box-corner'
        ? rule.label
        : `${rule.label}:${m[0]}`;
    }
  }
  return null;
}

/** Returns which live agent UI marker matched the visible bottom of a pane (one short label,
 *  never a pane dump), or null when none matched. */
export function matchedAgentMarker(
  text: string | null | undefined,
  host: string = hostname(),
  cwd: string | null = null,
  user: { name: string; home: string } = { name: userInfo().username, home: homedir() },
): string | null {
  if (typeof text !== 'string' || text === '') return null;
  const expectedMacPrompt = macStockZshPrompt(host, cwd, user);
  const lines = plainText(text).split('\n').map((line) => line.replace(/\s+$/u, '')).filter((line) => line.trim() !== '');
  for (const line of lines.slice(-8)) {
    const hit = matchLineMarker(line.trimStart(), expectedMacPrompt !== null && line === expectedMacPrompt);
    if (hit !== null) return hit;
  }
  return null;
}

/** Whether the visible bottom of a pane shows live agent UI markers (input box borders,
 *  model/mode footer, or a completed turn marker) rather than a bare interactive shell. */
export function screenShowsAgentMarker(
  text: string | null | undefined,
  host: string = hostname(),
  cwd: string | null = null,
  user: { name: string; home: string } = { name: userInfo().username, home: homedir() },
): boolean {
  return matchedAgentMarker(text, host, cwd, user) !== null;
}

/** When herdr's foreground process name proves the pane runs a shell (not an agent CLI),
 *  identify the bare shell by that process name rather than restricting to a fixed prompt glyph,
 *  while still refusing any typed command text after the prompt or any agent UI frame/footer. */
function hasProvenShellProcess(pane: PaneProcesses | null | undefined): boolean {
  return pane !== null && pane !== undefined
    && paneHoldsOnlyShell(pane)
    && pane.foregroundNames !== undefined
    && pane.foregroundNames.length > 0
    && pane.foregroundNames.every((name) => isShellProcessName(name));
}

export function bareShellEmptyPrompt(
  text: string | null | undefined,
  host: string = hostname(),
  cwd: string | null = null,
  user: { name: string; home: string } = { name: userInfo().username, home: homedir() },
  pane?: PaneProcesses | null,
): boolean {
  if (typeof text !== 'string' || text === '') return false;
  const lines = plainText(text).split('\n').map((line) => line.replace(/\s+$/u, '')).filter((line) => line.trim() !== '');
  const last = lines[lines.length - 1];
  if (last === undefined) return false;
  const short = host.split('.')[0] ?? '';
  if (short !== '' && (last === `${short}%` || last === `${short}#`)) return true;
  if (short !== '' && cwd !== null && cwd.startsWith('/') && user.name !== '') {
    const drawn = cwd === user.home ? '~' : cwd.startsWith(`${user.home}/`) ? `~${cwd.slice(user.home.length)}` : cwd;
    if (last === `${user.name}@${short}:${drawn}${user.name === 'root' ? '#' : '$'}`) return true;
  }
  const macPrompt = macStockZshPrompt(host, cwd, user);
  if (macPrompt !== null && last === macPrompt) return true;
  if (lines.length < 2) return false;
  // The prompt line is the glyph alone. The shell may draw it away from the line's start — on
  // 2026-11-28 a pane whose CLI TeamCLI had just ended by signal drew `❯` at the far right under
  // its folder line, after zsh's job notice and partial-line marker — so blanks before the glyph
  // are the terminal's, never typed text; anything after the glyph still is.
  const prompt = lines[lines.length - 1]!.replace(/^\s+/u, '');
  const folder = lines[lines.length - 2]!;
  if (matchLineMarker(folder) !== null) return false;
  if (PRIMARY.has(prompt) && /^(~|\/)/u.test(folder)) return true;
  // Foreground process name proves a shell (e.g. zsh/bash, never claude): accept any single
  // non-alphanumeric prompt glyph (e.g. ➜, λ, ❯) above a folder line when no agent frame/footer
  // is present and no command text was typed after the prompt.
  if (hasProvenShellProcess(pane) && matchedAgentMarker(text, host, cwd, user) === null && /^(~|\/)/u.test(folder)) {
    const glyphs = [...prompt];
    if (glyphs.length === 1 && !/[A-Za-z0-9>]/u.test(prompt)) return true;
  }
  return false;
}
