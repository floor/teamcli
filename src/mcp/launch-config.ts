// A Claude channel's project config belongs to one seat and one claimed launch. No CLI home,
// shared lobby config or trust store is read or written here.
import { socketSuppressed } from '../queue/floor.ts';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import { mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync, symlinkSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { readTeamConfig } from '../file/team-config.ts';
import { isLegacyTrust } from '../file/paths.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import { isLite } from '../lite.ts';
import { legacyDefaultSession } from '../file/sections/session.ts';
import type { TeamFile } from '../file/types.ts';
import { SEAT_NAME } from '../file/sections/seats.ts';
import { shellWords } from '../launch/shell-words.ts';
import { currentBriefClaim } from '../launch/general-brief.ts';
import { isBriefEpoch } from '../launch/brief-id.ts';
import { verifyLobby } from '../lobby/gate.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { getTeam, teamIdOf } from '../registry/teams.ts';
import type { LaunchedIdentity } from '../launch/identity.ts';
import { readState, updateState } from '../state.ts';
import { readAgentsComplete } from '../registry/agents.ts';
import { readStoreSessions, sessionsPath } from '../sessions/registry.ts';
import { CHANNEL_FLAG, CHANNEL_SERVER } from './channel.ts';
import { ownBlockHookSettings } from '../launch/block-hooks.ts';
import { inboxServeArgs } from './register.ts';
import { installSeatProgram, seatRunner } from '../launch/seat-program.ts';
import { seatTokenPath, talkySeatAddress } from '../send/talky-carrier.ts';
import { isTalkyCarrierEnabled } from '../send/talky-route.ts';
import { namesRuntimeCopy } from '../daemon/runtime-entry.ts';
import { addJsonName, assertNoDuplicateJsonKeys, setJsonValue } from './json-text.ts';
import { ownersPrivateGroup, systemAccountRecords, type AccountRecords } from './private-group.ts';

type ChannelSeat = { name?: string; cli: string; cwd?: string; cwdDefaulted?: true; launch?: string; launcher?: string; channelOff?: boolean; human?: boolean; stopped?: boolean };

/** Every claude-code seat, unless its record says `channel: off` or the pane is a person's. */
export function claudeChannelSeat(seat: ChannelSeat): boolean {
  return seat.cli === 'claude-code' && seat.channelOff !== true && seat.human !== true && seat.stopped !== true;
}

/** Used at placement and again after the existing lobby gate canonicalizes its root.
 *  Every Claude seat — whether channel-on or channel-fallback — gets its own `<lobby>/<seat>`
 *  folder so fallback seats never share the lobby root or fall through to $HOME. */
export function channelLobbyFolder(lobby: string, seat: ChannelSeat & { name: string }): string {
  return claudeChannelSeat(seat) ? join(lobby, seat.name) : lobby;
}

export function samePlace(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** The owner's checkout already holds this seat's team-inbox pair: both project files name it,
 *  and the server entry is this seat's. Another seat's pair in that folder is not this one's. */
export function channelPairPresent(dir: string, seat: string): boolean {
  try {
    const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
    const server = mcp.mcpServers?.[CHANNEL_SERVER];
    if (server === null || typeof server !== 'object' || Array.isArray(server)) return false;
    const args = (server as { args?: unknown }).args;
    const named = Array.isArray(args) && args[args.indexOf('--seat') + 1] === seat;
    if (!named) return false;
    const settings = JSON.parse(readFileSync(join(dir, '.claude', 'settings.local.json'), 'utf8')) as {
      enabledMcpjsonServers?: unknown;
      enableAllProjectMcpServers?: unknown;
    };
    if (settings.enableAllProjectMcpServers === true) return true;
    return Array.isArray(settings.enabledMcpjsonServers) && settings.enabledMcpjsonServers.includes(CHANNEL_SERVER);
  } catch {
    return false;
  }
}

/** Whether the folder's team-inbox entry names a retained daemon runtime copy as its server: a
 *  pair a later install may break (the Claude adapter §5). */
export function channelPairNamesRuntimeCopy(dir: string): boolean {
  try {
    const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
    const server = mcp.mcpServers?.[CHANNEL_SERVER] as { command?: unknown; args?: unknown } | undefined;
    const words = [server?.command, ...(Array.isArray(server?.args) ? server.args : [])];
    return words.some((word) => typeof word === 'string' && namesRuntimeCopy(word));
  } catch {
    return false;
  }
}

/** Whether the folder's team-inbox entry names an `--epoch`: a pair an earlier build wrote. */
export function channelPairPinsEpoch(dir: string): boolean {
  try {
    const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
    const args = (mcp.mcpServers?.[CHANNEL_SERVER] as { args?: unknown } | undefined)?.args;
    return Array.isArray(args) && args.includes('--epoch');
  } catch {
    return false;
  }
}

export type ChannelStart = { cwd: string; lobby: boolean };

/** Read-only admission even when a wrapper or project fallback would omit the channel flag. */
export function foreignChannelPairProblem(cwd: string, seat: string): string | null {
  try {
    const doc = channelDocument(join(cwd, '.mcp.json'));
    if (doc.before !== undefined) assertNoDuplicateJsonKeys(doc.before);
    return foreignChannelEntryProblem(doc.value, cwd, seat);
  } catch (error) {
    return `the channel configuration in start folder ${cwd} cannot be verified (${error instanceof Error ? error.message : String(error)}); restore an owned regular channel file and retry`;
  }
}

function foreignChannelEntryProblem(value: ObjectMap, cwd: string, seat: string): string | null {
  const servers = value.mcpServers;
  if (servers === undefined) return null;
  if (!object(servers)) return `the channel configuration in start folder ${cwd} has invalid mcpServers; repair it before launching`;
  if (!Object.hasOwn(servers, CHANNEL_SERVER)) return null;
  const entry = servers[CHANNEL_SERVER];
  const args = object(entry) && Array.isArray(entry.args) ? entry.args : null;
  const names = args?.flatMap((word, i) => word === '--seat' ? [args[i + 1]] : []) ?? [];
  if (names.length !== 1 || typeof names[0] !== 'string' || !SEAT_NAME.test(names[0])) {
    return `the team-inbox channel in start folder ${cwd} does not name one verifiable seat; repair it before launching`;
  }
  if (names[0] === seat) return null;
  return `the start folder ${cwd} has a team-inbox channel for ${names[0]}; set this seat's cwd to its own trusted lobby folder or worktree and retry; nothing was launched`;
}

/**
 * Where a Claude seat reads its channel pair. An omitted cwd always means its private lobby
 * folder. An explicit project cwd stays for a lead, or when that seat's own pair is there;
 * an explicit worktree stays that worktree. Every other seat uses its private lobby folder.
 * Null when the seat is not a channel seat.
 */
export function channelStart(seat: ChannelSeat & { name: string; cwd: string }, root: string, lobby: string, keepProjectCwd = false): ChannelStart | null {
  if (!claudeChannelSeat(seat)) return null;
  const lobbyRoot = resolve(lobby);
  if (seat.cwdDefaulted === true) return { cwd: join(lobbyRoot, seat.name), lobby: true };
  const declared = isAbsolute(seat.cwd) ? resolve(seat.cwd) : resolve(root, seat.cwd);
  const checkout = resolve(root);
  if (samePlace(declared, channelLobbyFolder(lobbyRoot, seat))) return { cwd: join(lobbyRoot, seat.name), lobby: true };
  if (samePlace(declared, checkout) && (keepProjectCwd || channelPairPresent(checkout, seat.name))) return { cwd: checkout, lobby: false };
  if (seat.cwd === '.' || samePlace(declared, checkout) || samePlace(declared, lobbyRoot)) {
    return { cwd: join(lobbyRoot, seat.name), lobby: true };
  }
  return { cwd: declared, lobby: false };
}

/** Read-only counterpart of the final channel preparation's exact start-folder check.
 * Planning uses the declaration that will be written; preparation reloads it before writing. */
export function channelStartFolderProblem(seat: ChannelSeat & { name: string; cwd: string }, root: string, lobby: string, cwd: string, keepProjectCwd = false): string | null {
  const start = channelStart(seat, root, lobby, keepProjectCwd);
  if (start === null) return 'the registered seat does not declare a Claude channel launch';
  return samePlace(resolve(cwd), start.cwd) ? null
    : `the channel must start in its own folder ${start.cwd}, not ${resolve(cwd)}`;
}

const WRAPPER_MAX_BYTES = 16_384;
const CMD_BOUNDARY = String.raw`(?:^|[;&|]\s*|\b(?:then|do|else|elif)\s+|\(\s*)`;
const POSITIONAL_REWRITE = new RegExp(
  `${CMD_BOUNDARY}(?:shift(?:\\s|$|[;&|])|set\\s+(?:-[A-Za-z]+\\s+)*--(?:\\s|$|[;&|])|(?:(?:local|typeset|declare|export|readonly)\\s+(?:-[A-Za-z]+\\s+)*)*argv(?:\\[[^\\]]*\\])?\\+?=)`,
);
const PASSTHROUGH_FORBIDDEN: ReadonlyArray<{ pattern: RegExp; rule: string }> = [
  { pattern: POSITIONAL_REWRITE, rule: 'preamble: rewrites positional args' },
  { pattern: new RegExp(`${CMD_BOUNDARY}eval(?:\\s|$|[;&|])`), rule: 'preamble: forbidden eval' },
  { pattern: new RegExp(`${CMD_BOUNDARY}source(?:\\s|$|[;&|])`), rule: 'preamble: forbidden source' },
  { pattern: new RegExp(`${CMD_BOUNDARY}\\.(?:\\s|$)`), rule: 'preamble: forbidden dot-source' },
  { pattern: new RegExp(`${CMD_BOUNDARY}alias(?:\\s|$|[;&|])`), rule: 'preamble: forbidden alias' },
  { pattern: new RegExp(`${CMD_BOUNDARY}function(?:\\s|$|[;&|])`), rule: 'preamble: forbidden function' },
  { pattern: new RegExp(`${CMD_BOUNDARY}[A-Za-z_][A-Za-z0-9_.-]*\\s*\\(\\s*\\)`), rule: 'preamble: forbidden function definition' },
  { pattern: new RegExp(`${CMD_BOUNDARY}trap(?:\\s|$|[;&|])`), rule: 'preamble: forbidden trap' },
  { pattern: new RegExp(`${CMD_BOUNDARY}exec(?:\\s|$|[;&|])`), rule: 'preamble: earlier exec' },
];
const PREAMBLE_FORBIDDEN: ReadonlyArray<{ pattern: RegExp; rule: string }> = [
  ...PASSTHROUGH_FORBIDDEN,
  { pattern: new RegExp(`${CMD_BOUNDARY}setopt(?:\\s|$|[;&|])`), rule: 'preamble: forbidden setopt' },
  { pattern: new RegExp(`${CMD_BOUNDARY}unsetopt(?:\\s|$|[;&|])`), rule: 'preamble: forbidden unsetopt' },
  { pattern: new RegExp(`${CMD_BOUNDARY}(?:(?:local|typeset|declare|export|readonly)\\s+(?:-[A-Za-z]+\\s+)*)*args(?:\\[[^\\]]*\\])?\\+?=`), rule: 'preamble: forbidden args assignment' },
  { pattern: new RegExp(`${CMD_BOUNDARY}(?:(?:local|typeset|declare|export|readonly)\\s+(?:-[A-Za-z]+\\s+)*)*mcp_config(?:\\[[^\\]]*\\])?\\+?=`), rule: 'preamble: forbidden mcp_config assignment' },
];
const CONTRACT_V1_LOOP_START = `mcp_config='{"mcpServers":{}}'`;
const CONTRACT_V1_LOOP_CANONICAL = [
  CONTRACT_V1_LOOP_START,
  'args=()',
  'while (( $# > 0 )); do',
  'case "$1" in',
  `--append-system-prompt) rules+=$'\\n\\n'"$2"; shift 2 ;;`,
  `--append-system-prompt=*) rules+=$'\\n\\n'"\${1#*=}"; shift ;;`,
  '--mcp-config) mcp_config="$2"; shift 2 ;;',
  '--mcp-config=*) mcp_config="${1#*=}"; shift ;;',
  '*) args+=("$1"); shift ;;',
  'esac',
  'done',
].join('\n');
const CONTRACT_V1_FINAL_LINE =
  'exec claude "${own_flags[@]}" --strict-mcp-config --mcp-config "$mcp_config" --append-system-prompt "$rules" "${args[@]}"';
const CONTRACT_V1_MARKERS = /(?:^|\s)(?:while\b|args=\(\)|mcp_config=|--strict-mcp-config\b|"\$\{args\[@\]\}"|own_flags=)/;
const OWN_FLAGS_ASSIGN = new RegExp(
  `${CMD_BOUNDARY}(?:(?:local|typeset|declare|export|readonly)\\s+(?:-[A-Za-z]+\\s+)*)*own_flags(?:\\[[^\\]]*\\])?(\\+?=)`,
);
// The measured permission-default guard only reads the original words. Accept its literal
// append through the same flag checks; every other conditional assignment remains unproven.
const GUARDED_OWN_FLAGS_APPEND = /^\[\[\s+" \$\* "\s+==\s+\*" --permission-mode"\*\s+\|\|\s+" \$\* "\s+==\s+\*" --dangerously-skip-permissions "\*\s+\]\]\s+\|\|\s+(own_flags\+=\(.*\))$/;
const VENDOR_WRAPPERS = new Set(['claude-deepseek.sh', 'claude-glm.sh', 'claude-kimi.sh']);
const CLAUDE_VALUED_FLAGS = new Set([
  '--model', '--settings', '--setting-sources', '--append-system-prompt',
  '--system-prompt', '--effort', '--permission-mode', '--fallback-model', '--max-turns',
]);

function normalizeTemplateLine(line: string): string {
  return line.replace(/[ \t]+/g, ' ');
}

function normalizeContractV1Loop(loopLines: string[]): string {
  return loopLines
    .map(normalizeTemplateLine)
    .join('\n')
    .replace(/^(\*|--[a-z-]+(?:=\*)?)\)\n/gm, '$1) ')
    .replace(/\nshift\b/g, '; shift')
    .replace(/\n;;/g, ' ;;');
}

function ownFlagsLineFailure(line: string): string | null {
  const assignment = GUARDED_OWN_FLAGS_APPEND.exec(line)?.[1] ?? line;
  const match = /^own_flags\+?=\((.*)\)$/.exec(assignment);
  if (match === null) return 'preamble: invalid own_flags assignment';
  const inner = match[1]!.trim();
  if (inner.length === 0) return null;
  if (hasUnquotedShellOperator(inner)) return 'preamble: unquoted operator in own_flags';
  const words = shellWords(inner);
  if (words === null) return 'preamble: unparseable own_flags';
  for (const word of words) {
    if (word.expands) return 'preamble: non-literal word in own_flags';
    if (word.text === '--mcp-config' || word.text.startsWith('--mcp-config=')) {
      return 'preamble: own_flags forbids --mcp-config';
    }
    if (word.text === '--strict-mcp-config') {
      return 'preamble: own_flags forbids --strict-mcp-config';
    }
    if (word.text === '--append-system-prompt' || word.text.startsWith('--append-system-prompt=')) {
      return 'preamble: own_flags forbids --append-system-prompt';
    }
    if (word.text === CHANNEL_FLAG || word.text.startsWith(`${CHANNEL_FLAG}=`)) {
      return 'preamble: own_flags forbids --dangerously-load-development-channels';
    }
    if (word.text === '--') return 'preamble: own_flags forbids --';
  }
  return null;
}

function preambleLineFailure(line: string, kind: 'exec-args' | 'exec-claude' = 'exec-claude'): string | null {
  const list = kind === 'exec-args' ? PASSTHROUGH_FORBIDDEN : PREAMBLE_FORBIDDEN;
  for (const entry of list) {
    if (entry.pattern.test(line)) return entry.rule;
  }
  return null;
}

function hasUnquotedShellOperator(line: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '<' || ch === '>' || ch === '(' || ch === ')' || ch === '`') {
      return true;
    }
  }
  return false;
}

function resolveWrapperScript(raw: string, root: string, home?: string): string | null {
  if (raw.includes('\0')) return null;
  const baseHome = home ?? homedir();
  let expanded = raw;
  if (expanded.startsWith('~/')) expanded = join(baseHome, expanded.slice(2));
  else if (expanded.startsWith('$HOME/')) expanded = join(baseHome, expanded.slice(6));
  else if (expanded.startsWith('${HOME}/')) expanded = join(baseHome, expanded.slice(8));
  if (expanded.includes('$') || expanded.includes('`')) return null;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
}

/** Static passthrough proof for a legacy wrapper script without running it or exposing its body.
 *  Threat model: guards against accidents (a wrapper that silently drops the channel flag or the
 *  team's MCP config), not against an owner-written wrapper that means harm (e.g. a PATH change).
 *  Returns null when proven; otherwise returns a rule name only (never any script text or value). */
function wrapperPassthroughFailure(path: string, kind: 'exec-args' | 'exec-claude'): string | null {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    return 'missing or unreadable';
  }
  if (stat.isSymbolicLink()) return 'symlink';
  if (!stat.isFile()) return 'not a regular file';
  if (stat.size > WRAPPER_MAX_BYTES) return 'too large';
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    return 'unreadable';
  }
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (lines.length === 0) return 'empty script';
  const last = lines[lines.length - 1]!;

  if (kind === 'exec-claude' && lines.some((line) => CONTRACT_V1_MARKERS.test(line))) {
    if (normalizeTemplateLine(last) !== CONTRACT_V1_FINAL_LINE) {
      return 'final line: does not match contract-v1 exec template';
    }
    let templateStart = -1;
    for (let i = lines.length - 2; i >= 0; i -= 1) {
      if (normalizeTemplateLine(lines[i]!) === CONTRACT_V1_LOOP_START) {
        templateStart = i;
        break;
      }
    }
    if (templateStart < 0 || normalizeContractV1Loop(lines.slice(templateStart, lines.length - 1)) !== CONTRACT_V1_LOOP_CANONICAL) {
      return 'loop: does not match contract-v1 argument loop template';
    }
    let ownFlagsCount = 0;
    for (let i = 0; i < templateStart; i += 1) {
      const line = lines[i]!;
      const fail = preambleLineFailure(line);
      if (fail !== null) return fail;
      const ownFlagsWrite = OWN_FLAGS_ASSIGN.exec(line);
      if (ownFlagsWrite !== null) {
        // Exactly one initializer; every append still proves its literal words and flags.
        if (ownFlagsWrite[1] === '=') {
          ownFlagsCount += 1;
          if (ownFlagsCount > 1) return 'preamble: duplicate own_flags assignment';
        }
        const ownFail = ownFlagsLineFailure(line);
        if (ownFail !== null) return ownFail;
      }
    }
    if (ownFlagsCount === 0) return 'preamble: missing own_flags assignment';
    return null;
  }

  for (let i = 0; i < lines.length - 1; i += 1) {
    const fail = preambleLineFailure(lines[i]!, kind);
    if (fail !== null) return fail;
  }
  if (POSITIONAL_REWRITE.test(last)) return 'rewrites positional args';
  if (hasUnquotedShellOperator(last)) return 'unquoted operator';
  const words = shellWords(last);
  if (words === null || words.length < 2) {
    return words !== null && words.length === 1 && words[0]!.text !== 'exec'
      ? 'final line does not start with exec'
      : 'unparseable final line';
  }
  let at = 0;
  while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(last.slice(words[at]!.start))) at += 1;
  if (words[at]?.text !== 'exec') return 'final line does not start with exec';
  at += 1;
  const lastWord = words[words.length - 1]!;
  if (last.slice(lastWord.start, lastWord.end) !== '"$@"') return 'final line does not end in "$@"';
  if (at < words.length - 1 && !words[at]!.expands && words[at]!.text === 'env') {
    at += 1;
    while (at < words.length - 1) {
      const text = words[at]!.text;
      if (text === '--') {
        at += 1;
        break;
      }
      if (text === '-u' && at + 1 < words.length - 1) {
        at += 2;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text) && (kind !== 'exec-args' || !words[at]!.expands)) {
        at += 1;
        continue;
      }
      break;
    }
  }
  if (kind === 'exec-args') return at === words.length - 1 ? null : 'extra tokens before "$@"';
  if (at >= words.length - 1) return 'missing claude binary';
  const prog = words[at]!;
  if (prog.expands || (prog.text !== 'claude' && !prog.text.endsWith('/claude'))) return 'final exec target is not claude';
  for (let i = at + 1; i < words.length - 1; i += 1) {
    const word = words[i]!;
    if (word.text === '--') return 'delimiter "--" before "$@"';
    if (word.text === CHANNEL_FLAG || word.text.startsWith(`${CHANNEL_FLAG}=`)) return 'sets development-channels flag';
    if (word.expands) {
      const prev = words[i - 1];
      const doubleQuoted = last[word.start] === '"' && last[word.end - 1] === '"';
      if (!doubleQuoted) return 'unquoted expansion';
      if (prev === undefined || !CLAUDE_VALUED_FLAGS.has(prev.text)) {
        return prev !== undefined && /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(prev.text)
          ? `unknown flag ${prev.text}`
          : 'unallowlisted expansion';
      }
    }
  }
  return null;
}

function vendorWrapperName(word: string | undefined): string | null {
  if (word === undefined) return null;
  const name = word.split('/').pop() ?? '';
  return VENDOR_WRAPPERS.has(name) && word.endsWith(`/tools/${name}`) ? name : null;
}

function vendorWrapperRoute(seat: ChannelSeat, root: string, home?: string): { providerName: string; failure: string | null } | null {
  if (seat.launcher !== undefined || seat.launch === undefined) return null;
  const words = shellWords(seat.launch);
  if (words === null) return null;
  const launcher = words.findIndex(({ text }) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(text));
  const [shell, first, second, third] = words.slice(launcher).map(({ text }) => text);
  let account: string | undefined;
  let provider: string | undefined;
  if (shell === 'zsh' && first?.endsWith('/tools/as-account.sh') === true && second === 'zsh') {
    account = first;
    provider = third;
  } else if (shell === 'zsh') {
    provider = first;
  } else {
    return null;
  }
  const providerName = vendorWrapperName(provider);
  if (providerName === null || provider === undefined) return null;
  if (account !== undefined) {
    const accountPath = resolveWrapperScript(account, root, home);
    if (accountPath === null) return { providerName, failure: 'as-account.sh: unresolvable path' };
    const accountFail = wrapperPassthroughFailure(accountPath, 'exec-args');
    if (accountFail !== null) return { providerName, failure: `as-account.sh: ${accountFail}` };
  }
  const providerPath = resolveWrapperScript(provider, root, home);
  if (providerPath === null) return { providerName, failure: `${providerName}: unresolvable path` };
  const providerFail = wrapperPassthroughFailure(providerPath, 'exec-claude');
  if (providerFail !== null) return { providerName, failure: `${providerName}: ${providerFail}` };
  return { providerName, failure: null };
}

/** Proves an outer pass-through wrapper (Change 8: final exec "$@" or literal exec env ... "$@",
 *  setopt/unsetopt allowed, no eval/source/alias/function/name()/trap/earlier exec/positional rewrite).
 *  Returns null when proven; otherwise returns a rule name only (never any script text or value). */
export function proveOuterPassthroughWrapper(rawScript: string, root: string, home?: string): string | null {
  const resolved = resolveWrapperScript(rawScript, root, home);
  if (resolved === null) return 'unresolvable path';
  return wrapperPassthroughFailure(resolved, 'exec-args');
}

const ENV_KNOB_VALUE = /^"\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}$`"\\]+)\}"$/;

/**
 * Static proof for a grok provider wrapper (`[NAME=value ...] zsh|sh|bash <script>`):
 * - Preamble passes `PASSTHROUGH_FORBIDDEN` (no eval, source, dot-source, alias, function, name(),
 *   trap, earlier exec, or positional rewrites; allows set -eu, PATH+=, unset, plain assignments).
 * - Final line is `exec grok <words> "$@"` with `--model "${<MODELVAR>:-<literal>}"` and
 *   `--reasoning-effort "${<EFFORTVAR>:-<literal>}"`.
 * Returns the discovered env var names when proven, or a rule name only (never any script text).
 */
export function proveGrokProviderWrapper(
  rawScript: string,
  root: string,
  home?: string,
): { ok: true; modelVar: string; effortVar: string } | { ok: false; rule: string } {
  const resolved = resolveWrapperScript(rawScript, root, home);
  if (resolved === null) return { ok: false, rule: 'unresolvable path' };
  let stat: Stats;
  try {
    stat = lstatSync(resolved);
  } catch {
    return { ok: false, rule: 'missing or unreadable' };
  }
  if (stat.isSymbolicLink()) return { ok: false, rule: 'symlink' };
  if (!stat.isFile()) return { ok: false, rule: 'not a regular file' };
  if (stat.size > WRAPPER_MAX_BYTES) return { ok: false, rule: 'too large' };
  let content: string;
  try {
    content = readFileSync(resolved, 'utf8');
  } catch {
    return { ok: false, rule: 'unreadable' };
  }
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (lines.length === 0) return { ok: false, rule: 'empty script' };

  let inSingleQuote = false;
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]!;
    if (!inSingleQuote) {
      const fail = preambleLineFailure(line, 'exec-args');
      if (fail !== null) return { ok: false, rule: fail };
    }
    const quotes = (line.match(/'/g) ?? []).length;
    if (quotes % 2 === 1) inSingleQuote = !inSingleQuote;
  }
  if (inSingleQuote) return { ok: false, rule: 'preamble: unterminated single quote' };

  const last = lines[lines.length - 1]!;
  if (POSITIONAL_REWRITE.test(last)) return { ok: false, rule: 'final line: rewrites positional args' };
  if (hasUnquotedShellOperator(last)) return { ok: false, rule: 'final line: unquoted operator' };
  const words = shellWords(last);
  if (words === null || words.length < 3) return { ok: false, rule: 'final line: unparseable' };
  let at = 0;
  while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(last.slice(words[at]!.start))) at += 1;
  if (words[at]?.text !== 'exec') return { ok: false, rule: 'final line: does not start with exec' };
  const binary = words[at + 1]?.text;
  if (binary === undefined || binary.split('/').pop() !== 'grok') {
    return { ok: false, rule: 'final line: does not exec grok' };
  }
  const lastWord = words[words.length - 1]!;
  if (last.slice(lastWord.start, lastWord.end) !== '"$@"') {
    return { ok: false, rule: 'final line: does not end in "$@"' };
  }

  let modelVar: string | null = null;
  let effortVar: string | null = null;
  for (let i = at + 2; i < words.length - 1; i += 1) {
    const text = words[i]!.text;
    if (text === '--model') {
      if (modelVar !== null) return { ok: false, rule: 'final line: duplicate --model flag' };
      const val = words[i + 1];
      if (val === undefined || i + 1 >= words.length - 1) {
        return { ok: false, rule: 'final line: missing --model knob value' };
      }
      const rawVal = last.slice(val.start, val.end);
      const m = ENV_KNOB_VALUE.exec(rawVal);
      if (m === null) return { ok: false, rule: 'final line: --model must be "${VAR:-literal}"' };
      modelVar = m[1]!;
      i += 1;
      continue;
    }
    if (text === '--reasoning-effort' || text === '--effort') {
      if (effortVar !== null) return { ok: false, rule: 'final line: duplicate effort flag' };
      const val = words[i + 1];
      if (val === undefined || i + 1 >= words.length - 1) {
        return { ok: false, rule: `final line: missing ${text} knob value` };
      }
      const rawVal = last.slice(val.start, val.end);
      const m = ENV_KNOB_VALUE.exec(rawVal);
      if (m === null) return { ok: false, rule: `final line: ${text} must be "\${VAR:-literal}"` };
      effortVar = m[1]!;
      i += 1;
      continue;
    }
  }
  if (modelVar === null) return { ok: false, rule: 'final line: missing --model "${VAR:-literal}" knob' };
  if (effortVar === null) return { ok: false, rule: 'final line: missing --reasoning-effort "${VAR:-literal}" knob' };
  if (modelVar === effortVar) return { ok: false, rule: 'final line: --model and --reasoning-effort share one env var' };
  return { ok: true, modelVar, effortVar };
}

/** True when the seat launches through a vendor wrapper whose static contract proof passed. */
export function provenVendorWrapperRoute(seat: ChannelSeat, root: string, home?: string): boolean {
  const route = vendorWrapperRoute(seat, root, home);
  return route !== null && route.failure === null;
}

/** A default channel never changes an admitted legacy start or moves a lead out of its project.
 *  The launch says and logs this repair once, while retaining the stored launch recipe. */
export function channelLaunchFallback(
  team: Pick<TeamFile, 'trust' | 'orchestrator' | 'operator'>,
  seat: ChannelSeat & { name: string; cwd: string },
  root: string,
  /** The home the root's floor state is read under: on an E7b-active root no socket is dialed
   *  (the Claude adapter §1), so the warning names the pointer instead. Absent, the dark words. */
  home?: string,
  createsProjectPair = false,
): string | undefined {
  if (!claudeChannelSeat(seat)) return undefined;
  const fallback = home !== undefined && socketSuppressed(root, home)
    ? 'no proven channel: pointer wakes until the next `team restart`'
    : 'socket delivery remains available';
  const opaqueReason = vendorWrapperRoute(seat, root, home)?.failure ?? null;
  if (opaqueReason !== null) {
    return `its legacy provider wrapper does not prove that the Claude channel flag reaches Claude (${opaqueReason}). Launching without the channel; ${fallback}. Use the shipped Claude Code provider launcher to enable the channel.`;
  }
  const liteCreate = createsProjectPair || isLite({ home, root });
  if (!liteCreate && isLegacyTrust(team.trust)) {
    return `its channel needs the current trust form. Launching without the channel; ${fallback}. Move trust to the current absolute-path form, or set channel: off to silence this warning.`;
  }
  if (!liteCreate && seat.cwdDefaulted !== true && isLeadSeat(team, seat.name) && samePlace(resolve(root, seat.cwd), root) && !channelPairPresent(root, seat.name)) {
    return `its project folder has no channel pair for this seat. Launching without the channel; ${fallback}. Add the seat's channel pair in this folder, or move the lead's cwd to opt in.`;
  }
  return undefined;
}

export type FreshChannelFolder = {
  path: string;
  intact(): boolean;
  submitting(): void;
  rememberClosed(identity: LaunchedIdentity | undefined, pane: string): void;
};
type PreparedChannel =
  { ok: true; lease: ChannelConfigLease; freshFolder?: FreshChannelFolder } | { ok: false; reason: string; unpublished?: true };

export type ChannelLaunchScope = { root: string; home?: string; epoch?: string; bootstrapProject?: true; env?: Record<string, string | undefined> };
export type ChannelConfigLease = { check(): void; release(): void };
export type ObjectMap = Record<string, unknown>;
type Seen = Stats;
export class ConfigRefusal extends Error {}

function object(value: unknown): value is ObjectMap {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function same(a: Seen, b: Seen): boolean { return a.dev === b.dev && a.ino === b.ino; }
function absent(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
function present(path: string): Seen | null {
  try { return lstatSync(path); } catch (error) { if (absent(error)) return null; throw error; }
}
type FolderFacts = Pick<Stats, 'mode' | 'uid' | 'gid' | 'isDirectory' | 'isSymbolicLink'>;

/** A private folder is exactly 0700. Any other channel folder is the owner's, with no world
 *  write and no setuid, setgid or sticky bit; group write only for the owner's private group. */
export function channelFolderAllowed(path: string, stat: FolderFacts, owner: number | undefined, privateMode: boolean, records: AccountRecords = systemAccountRecords): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== owner) return false;
  const mode = stat.mode & 0o7777;
  if (privateMode) return mode === 0o700;
  if ((mode & 0o700) !== 0o700 || (mode & 0o7002) !== 0) return false;
  return (mode & 0o020) === 0 || ownersPrivateGroup(path, stat.gid, records);
}

export function channelDirectory(path: string, privateMode = true, records: AccountRecords = systemAccountRecords): Seen {
  const stat = lstatSync(path);
  if (!channelFolderAllowed(path, stat, process.getuid?.(), privateMode, records)) {
    throw new ConfigRefusal('the channel folder must be an owned real directory with safe permissions');
  }
  if (realpathSync(path) !== resolve(path)) throw new ConfigRefusal('the channel folder resolves through a symbolic link');
  return stat;
}

/** Exact pin matching `lobby/gate.ts:isOwnClaudeSettingsSymlink`: only accept `.claude/settings.json`
 *  as a symlink when TeamCLI planned it (lite), its target is absolute and equals
 *  `<projectRoot>/.claude/settings.local.json`, and the target itself is not a symlink. */
function isOwnSettingsSymlink(linkPath: string, projectRoot: string | undefined, allowed: boolean): boolean {
  if (!allowed || projectRoot === undefined) return false;
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return false;
    const target = readlinkSync(linkPath);
    if (!isAbsolute(target)) return false;
    if (resolve(target) !== join(resolve(projectRoot), '.claude', 'settings.local.json')) return false;
    return !lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function folderFingerprint(
  lobby: string,
  folder: string,
  team: string,
  session: string,
  seat: string,
  destination = folder,
  claudeLink?: { allowed: boolean; projectRoot: string },
): string | null {
  const parent = channelDirectory(lobby);
  const own = channelDirectory(folder);
  const settings = join(folder, '.claude');
  const approval = channelDirectory(settings);
  const settingsEntries = readdirSync(settings).sort();
  const settingsAllowed = settingsEntries.join(',') === 'settings.local.json'
    || (settingsEntries.join(',') === 'settings.json,settings.local.json'
      && isOwnSettingsSymlink(join(settings, 'settings.json'), claudeLink?.projectRoot, claudeLink?.allowed === true));
  if (readdirSync(folder).sort().join(',') !== '.claude,.mcp.json' || !settingsAllowed) return null;
  const facts = (stat: Stats) => [stat.dev, stat.ino, stat.birthtimeMs, stat.mode, stat.uid];
  const files = [join(folder, '.mcp.json'), join(settings, 'settings.local.json')].map((path) => {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024 || (stat.mode & 0o7777) !== 0o600) {
      throw new ConfigRefusal('the generated channel document changed');
    }
    const document = channelDocument(path);
    if (!document.unchanged()) throw new ConfigRefusal('the generated channel document changed');
    return [facts(stat), stat.ctimeMs, document.before];
  });
  return createHash('sha256').update(JSON.stringify([
    team, session, seat, destination, facts(parent), facts(own), facts(approval), files,
  ])).digest('hex');
}

function usablePid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1;
}

/** Check the closed pane's process IDs and kernel session, and use readable same-account cwd
 * observations to catch reuse of the folder by another launch. No command lines or environment. */
export function linuxLobbyUnused(folder: string, shell: number | undefined, processes: readonly number[]): boolean {
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || uid === undefined) return false;
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^[0-9]+$/.test(pid)) continue;
      const proc = `/proc/${pid}`;
      try {
        const status = readFileSync(join(proc, 'status'), 'utf8');
        if (/^State:\s+[ZX]\s/m.test(status)) continue;
        const id = Number(pid);
        if (id === shell || processes.includes(id)) return false;
        const sid = /^NSsid:[ \t]+(\d+)/m.exec(status);
        if (sid === null || Number(sid[1]) === shell) return false;
        const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
        if (ids === null) return false;
        if (!ids.slice(1).some((value) => Number(value) === uid)) continue;
        let cwd: string;
        try { cwd = readlinkSync(join(proc, 'cwd')); }
        catch (error) {
          // Other kernel sessions can contain non-dumpable account services. Their cwd
          // is not evidence about the closed pane's process.
          if ((error as NodeJS.ErrnoException).code === 'EACCES') continue;
          throw error;
        }
        if (cwd === folder || cwd.startsWith(`${folder}/`) || cwd === `${folder} (deleted)`) return false;
      } catch (error) {
        if (!absent(error) || present(proc) !== null) return false;
      }
    }
    return true;
  } catch { return false; }
}

/** Move an untouched failed-launch folder aside. Called within removal's run lock, only for a
 * placed lead's own seat. No existing folder can acquire proof from the remove path. */
export function retireClosedChannelFolder(input: {
  home: string; root: string; dir: string; team: TeamFile; session: string; seat: string;
}, unused = linuxLobbyUnused): string | null {
  const { home, root, dir, team, session, seat } = input;
  if (!SEAT_NAME.test(seat)) return null;
  try {
    const lobby = lobbyOf(home, root, team);
    const folder = join(lobby, seat);
    if (present(folder) === null) return null;
    const kept = 'its lobby folder was kept';
    const teamId = teamIdOf(root);
    const record = getTeam(home, teamId);
    const all = readState(dir).sessions;
    const proof = all[session]?.closed_lobby_folders?.[seat];
    if (typeof proof?.fingerprint !== 'string' || !usablePid(proof.shell) || !Array.isArray(proof.processes)
      || proof.processes.length === 0 || !proof.processes.every(usablePid) || record?.lobbies[session] !== lobby) return `${kept} (no fresh closed-launch proof)`;
    if (Object.values(all).some((state) => state.seats[seat] !== undefined || state.retained_start_cwd?.[seat] !== undefined
      || state.retained_seats?.[seat]?.last_active !== undefined)) return `${kept} (a prior seat binding exists)`;
    const agents = readAgentsComplete(home);
    const history = readStoreSessions(sessionsPath(team, root, home), home);
    if (agents === null || !history.ok || agents.some((agent) => agent.reach.team === teamId && agent.reach.seat === seat
      && (agent.reach.pane !== null || agent.reach.agent_session != null))
      || history.sessions.some((item) => item.team === team.project && item.seat === seat && item.id !== proof.attempt)) return `${kept} (its launch history is present or unreadable)`;
    const retireClaudeLink = { allowed: isLite({ home, root, team }), projectRoot: root };
    const expected = () => folderFingerprint(lobby, folder, teamId, session, seat, folder, retireClaudeLink) === proof.fingerprint;
    const stillUnused = () => unused(folder, proof.shell, proof.processes);
    if (!expected()) return `${kept} (it changed after the failed launch)`;
    if (!stillUnused()) return `${kept} (no proof that the folder is unused)`;
    const archive = join(lobby, `.retired-channel-${randomBytes(12).toString('hex')}`);
    mkdirSync(archive, { mode: 0o700 });
    try {
      channelDirectory(archive);
      if (!stillUnused() || !expected()) throw new ConfigRefusal('the folder changed before retirement');
      renameSync(folder, join(archive, seat));
    } catch (error) {
      try { rmdirSync(archive); } catch { /* leave anything added by another process */ }
      throw error;
    }
    return `retired its untouched lobby folder to ${join(archive, seat)}`;
  } catch { return 'its lobby folder was kept (retirement could not be proven safe)'; }
}

/** A snapshot of one owned project JSON file. Both snapshots are validated before publishing
 *  either member of the pair; their exact bytes and identities are then bound to the lease. */
export function channelDocument(path: string) {
  const previous = present(path);
  const bytes = (expected: Seen): string => {
    const now = lstatSync(path);
    const refused = (condition: string): never => { throw new ConfigRefusal(`the channel configuration ${path}: ${condition}`); };
    // Keep each ownership/identity guard. Name the first failed condition so a safe refusal
    // does not masquerade as an unexplained restart race, and identify which pair member failed.
    if (now.isSymbolicLink()) refused('is a symbolic link; replace the link with an owned, single-link regular file and retry');
    if (!now.isFile()) refused('is not a regular file; move it aside, restore an owned, single-link JSON file and retry');
    const uid = process.getuid?.();
    if (now.uid !== uid) refused(`owner uid ${now.uid} does not match this process uid ${uid ?? 'unavailable'}; have the owner correct the file ownership and retry`);
    if (now.nlink !== 1) refused(`has ${now.nlink} hard links; replace it with a single-link copy (cp -p to a new file, then mv) and retry\nhint: a local file: dependency installed by a package manager can hard-link this folder (look for node_modules/<name>/<file>)`);
    if (!same(now, expected)) refused('file identity changed since the snapshot (device or inode differs); let other writers finish and retry');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!same(fstatSync(fd), expected)) refused('file identity changed between lstat and open (device or inode differs); let other writers finish and retry');
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  };
  const before = previous === null ? undefined : bytes(previous);
  let parsed: unknown;
  try { parsed = before === undefined ? {} : JSON.parse(before); }
  catch { throw new ConfigRefusal('the channel configuration must hold valid JSON'); }
  if (!object(parsed)) throw new ConfigRefusal('the channel configuration must hold a JSON object');
  return { path, before, value: parsed,
    unchanged: (): boolean => previous === null ? present(path) === null : bytes(previous) === before,
    bind: (text: string): (() => boolean) => {
      const published = lstatSync(path);
      return () => bytes(published) === text;
    },
  };
}

/** Only the documented named approval is added. Existing data, other names and rejection
 *  lists stay intact; an explicit local rejection is a refusal, never something to erase. */
function approveChannel(settings: ObjectMap): ObjectMap {
  const names = (key: string): string[] => {
    const value = settings[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((name) => typeof name !== 'string')) {
      throw new ConfigRefusal('the local channel approval lists must be arrays of server names');
    }
    return value as string[];
  };
  const enabled = names('enabledMcpjsonServers');
  if (names('disabledMcpjsonServers').includes(CHANNEL_SERVER) || names('disabledMcpServers').includes(CHANNEL_SERVER)) {
    throw new ConfigRefusal('the local settings explicitly reject the channel server');
  }
  if (settings.enableAllProjectMcpServers !== undefined && typeof settings.enableAllProjectMcpServers !== 'boolean') {
    throw new ConfigRefusal('the existing project-server approval switch is malformed');
  }
  return enabled.includes(CHANNEL_SERVER) ? settings : { ...settings, enabledMcpjsonServers: [...enabled, CHANNEL_SERVER] };
}

const OWNER_ENV = 'TEAMCLI_CHANNEL_SCOPE';
const CARRIER_ENV_KEYS = ['TALKYAI_CARRIER', 'TALKY_SEAT', 'TALKY_TOKEN_FILE'] as const;
const OWNED_ENV_WITH_CARRIER = [OWNER_ENV, ...CARRIER_ENV_KEYS].sort().join(',');

/** Ownership lives inside the generated server entry, in its standard MCP env map. Other
 *  entries and top-level keys are never claimed. An edited or unmarked entry is a conflict. */
export function ownedEntry(
  value: unknown,
  owner: string,
  seat: string,
  session: string,
  options?: { carrierOn?: boolean },
): boolean {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'args,command,env'
    || typeof value.command !== 'string' || !isAbsolute(value.command) || !object(value.env)
    || value.env[OWNER_ENV] !== owner
    || !Array.isArray(value.args) || value.args.some((word) => typeof word !== 'string')) return false;
  const envKeys = Object.keys(value.env).sort().join(',');
  const envOk = envKeys === OWNER_ENV
    || (options?.carrierOn === true
      && envKeys === OWNED_ENV_WITH_CARRIER
      && value.env.TALKYAI_CARRIER === '1'
      && typeof value.env.TALKY_SEAT === 'string' && value.env.TALKY_SEAT !== ''
      && typeof value.env.TALKY_TOKEN_FILE === 'string' && value.env.TALKY_TOKEN_FILE !== '');
  if (!envOk) return false;
  const args = value.args as string[];
  return (args.length === 7 || args.length === 9) && isAbsolute(args[0]!) && args[1] === 'mcp' && args[2] === 'serve'
    && args[3] === '--seat' && args[4] === seat && args[5] === '--session' && args[6] === session
    && (args.length === 7 || (args[7] === '--epoch' && isBriefEpoch(args[8])));
}

export type ChannelDocument = ReturnType<typeof channelDocument>;
export type ChannelWrite = { doc: ChannelDocument; text: string | undefined };
export type ChannelPairPlan = {
  cwd: string;
  home?: string;
  privateFolder: boolean;
  folder: Seen;
  approvalFolder: Seen | null;
  documents: ChannelWrite[];
};
export type ChannelPairScope = {
  root: string; seat: string; session: string; cwd: string; epoch?: string; previousSession?: string;
  /** The account that owns the stable seat program. */
  home?: string;
  /** Caller environment for carrier/lite detection (defaults to process.env when omitted). */
  env?: Record<string, string | undefined>;
};

/** The stable CLI entry a checkout pair names (the Claude adapter §5): this run's own, unless it is
 *  a retained daemon runtime copy, which a later install may remove; then the installed program
 *  the copy was made from. Null when the copy names no installed program. */
/** Shared, read-only preflight for launch and setup. Admission and placement belong to callers. */
export function planChannelPair(input: ChannelPairScope, privateFolder = true): ChannelPairPlan {
  const folder = channelDirectory(input.cwd, privateFolder);
  const approvalDir = join(input.cwd, '.claude');
  const approvalFolder = present(approvalDir);
  if (approvalFolder !== null) channelDirectory(approvalDir, false);
  if (present(join(input.cwd, '.team-channel.lock')) !== null) {
    throw new ConfigRefusal('a leftover channel lock is in the seat folder; remove .team-channel.lock by hand and launch again');
  }
  const mcp = channelDocument(join(input.cwd, '.mcp.json'));
  if (mcp.before !== undefined) assertNoDuplicateJsonKeys(mcp.before);
  const foreign = foreignChannelEntryProblem(mcp.value, input.cwd, input.seat);
  if (foreign !== null) throw new ConfigRefusal(foreign);
  const servers = mcp.value.mcpServers === undefined ? {} : mcp.value.mcpServers;
  if (!object(servers)) throw new ConfigRefusal('the channel project config has invalid mcpServers');
  if (privateFolder && mcp.before !== undefined) {
    const extraTop = Object.keys(mcp.value).filter((k) => k !== 'mcpServers');
    if (extraTop.length > 0) throw new ConfigRefusal('the private seat channel config may only hold mcpServers');
    const extraServers = Object.keys(servers).filter((k) => k !== CHANNEL_SERVER);
    if (extraServers.length > 0) throw new ConfigRefusal('the private seat channel config may only declare the team-inbox server');
  }
  const carrierOn = isTalkyCarrierEnabled({ home: input.home, root: input.root, ...(input.env === undefined ? {} : { env: input.env }) });
  const ownerOf = (session: string) => JSON.stringify({ v: 1, team: teamIdOf(input.root), seat: input.seat, session });
  const owner = ownerOf(input.session);
  const channel = servers[CHANNEL_SERVER];
  const previous = input.previousSession;
  if (Object.hasOwn(servers, CHANNEL_SERVER) && !ownedEntry(channel, owner, input.seat, input.session, { carrierOn })
    && (previous === undefined || !ownedEntry(channel, ownerOf(previous), input.seat, previous, { carrierOn }))) {
    throw new ConfigRefusal('the channel server name is already owned by another configuration');
  }
  // A checkout pair outlives this run: it names the stable installed entry, never a retained
  // runtime copy (the Claude adapter §5). A lobby pair is written by each launch, as before.
  const runner = seatRunner(input.home);
  // A pair in a checkout folder (a project root or a worktree) outlives the launch that wrote
  // it, so it names no epoch: a pinned epoch there goes stale at the next relaunch and the
  // server it names refuses. The server binds the seat's current claim at its own start, and a
  // claim written after that start is never adopted. A lobby pair is written by each launch.
  const epoch = privateFolder ? input.epoch : undefined;
  const loadedForSeat = carrierOn
    ? readTeamConfig(input.root, { ...(input.home === undefined ? {} : { home: input.home }) })
    : null;
  const talkyTeam = loadedForSeat !== null && loadedForSeat.ok ? loadedForSeat.team.project : input.session;
  const entry = { command: runner.command,
    args: [runner.entry, ...inboxServeArgs(input.seat, input.session, undefined, epoch)],
    env: {
      [OWNER_ENV]: owner,
      ...(carrierOn ? {
        TALKYAI_CARRIER: '1',
        TALKY_SEAT: talkySeatAddress(input.seat, talkyTeam),
        TALKY_TOKEN_FILE: seatTokenPath(input.root, input.session, input.seat),
      } : {}),
    } };
  const approval = channelDocument(join(approvalDir, 'settings.local.json'));
  approveChannel(approval.value); // Validate rejection switches and both approval lists first.
  if (privateFolder && approval.before !== undefined) {
    const extraSettings = Object.keys(approval.value).filter((k) => k !== 'enabledMcpjsonServers' && k !== 'hooks');
    if (extraSettings.length > 0) throw new ConfigRefusal('the private seat local settings may only hold the inbox approval and generated block hooks');
    if (approval.value.hooks !== undefined && !ownBlockHookSettings(approval.value.hooks, input.seat, input.session, teamIdOf(input.root), input.home ?? homedir())) {
      throw new ConfigRefusal('the private seat local settings hold hooks other than the generated block hooks');
    }
    const enabled = Array.isArray(approval.value.enabledMcpjsonServers) ? approval.value.enabledMcpjsonServers : [];
    if (enabled.some((name) => name !== CHANNEL_SERVER)) {
      throw new ConfigRefusal('the private seat local settings may only approve the team-inbox server');
    }
  }
  return { cwd: input.cwd, ...(input.home === undefined ? {} : { home: input.home }), privateFolder, folder, approvalFolder, documents: [
    { doc: mcp, text: setJsonValue(mcp.before ?? '{}\n', ['mcpServers', CHANNEL_SERVER], JSON.stringify(entry)) },
    { doc: approval, text: addJsonName(approval.before ?? '{}\n', 'enabledMcpjsonServers', CHANNEL_SERVER) },
  ] };
}

/** The same inode-bound, exclusive pair publication for both entry points. */
export function publishChannelPair(plan: ChannelPairPlan, validate: () => void, extra: ChannelWrite[] = [], releaseGuard: () => void = () => {}, extraLast = false):
  { ok: true; lease: ChannelConfigLease } | { ok: false; reason: string } {
  let release: (() => void) | undefined;
  let cleanTemp: (() => void) | undefined;
  try {
    validate();
    if (!installSeatProgram(plan.home)) throw new ConfigRefusal('the stable seat program could not be installed');
    const { cwd: folder, privateFolder } = plan;
    const folderSeen = plan.folder;
    const approvalDir = join(folder, '.claude');
    let approvalSeen = plan.approvalFolder;
    const documents = extraLast ? [...plan.documents, ...extra] : [...extra, ...plan.documents];
    const matches: Array<() => boolean> = [];
    const folderMatches = () => {
      if (!same(channelDirectory(folder, privateFolder), folderSeen)) throw new ConfigRefusal('the channel folder changed');
      validate();
    };
    folderMatches();
    if (documents.some(({ doc }) => !doc.unchanged())) throw new ConfigRefusal('the channel configuration pair changed during preparation');
    const lock = join(folder, '.team-channel.lock');
    if (present(lock) !== null) throw new ConfigRefusal('a leftover channel lock is in the seat folder; remove .team-channel.lock by hand and launch again');
    mkdirSync(lock, { mode: 0o700 }); const lockSeen = channelDirectory(lock); let held = true;
    const check = () => {
      folderMatches();
      if (!held || !same(channelDirectory(lock), lockSeen)) throw new ConfigRefusal('the channel config claim changed');
      if (approvalSeen !== null && !same(channelDirectory(approvalDir, false), approvalSeen)) throw new ConfigRefusal('the channel approval folder changed before launch');
      if (matches.some((match) => !match())) throw new ConfigRefusal('the prepared channel config changed before launch');
    };
    release = () => {
      if (!held) return; held = false;
      try { releaseGuard(); if (same(channelDirectory(folder, privateFolder), folderSeen) && same(channelDirectory(lock), lockSeen)) rmdirSync(lock); } catch { /* retain an unproven lock */ }
    };
    if (approvalSeen === null && plan.documents.some(({ doc, text }) => dirname(doc.path) === approvalDir && text !== undefined)) {
      check();
      mkdirSync(approvalDir, { mode: 0o700 }); approvalSeen = channelDirectory(approvalDir, false);
    }
    for (let index = 0; index < documents.length; index++) {
      const { doc, text } = documents[index]!;
      const unchanged = () => documents.slice(index).every(({ doc: pending }) => pending.unchanged());
      check(); if (!unchanged()) throw new ConfigRefusal('the channel configuration pair changed during preparation');
      if (doc.before === text) {
        matches.push(text === undefined ? () => present(doc.path) === null : doc.bind(text)); continue;
      }
      if (text === undefined) {
        unlinkSync(doc.path); matches.push(() => present(doc.path) === null); continue;
      }
      const parent = dirname(doc.path); const parentSeen = parent === folder ? folderSeen : approvalSeen!;
      const temp = join(parent, `.team-channel.${randomBytes(12).toString('hex')}.tmp`);
      const fd = openSync(temp, 'wx', 0o600); const tempSeen = fstatSync(fd);
      cleanTemp = () => {
        const current = present(temp);
        if (held && current !== null && same(current, tempSeen)
          && same(channelDirectory(folder, privateFolder), folderSeen) && same(channelDirectory(lock), lockSeen)
          && same(channelDirectory(parent, parent === folder ? privateFolder : false), parentSeen)) unlinkSync(temp);
      };
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
      check(); if (!unchanged()) throw new ConfigRefusal('the channel configuration pair changed during preparation');
      renameSync(temp, doc.path); cleanTemp = undefined; matches.push(doc.bind(text));
    }
    check(); return { ok: true, lease: { check, release } };
  } catch (error) {
    try { cleanTemp?.(); } catch { /* leave anything whose ownership cannot be proven */ }
    release?.();
    return { ok: false, reason: error instanceof ConfigRefusal ? error.message : 'the channel config could not be safely read or written' };
  }
}

function ensurePreparedClaudeSettingsSymlink(folder: string, targetPath: string, root: string): boolean {
  const absRoot = resolve(root);
  const absLink = resolve(join(folder, '.claude', 'settings.json'));
  if (absLink === absRoot || absLink.startsWith(`${absRoot}${sep}`)) return false;
  try {
    const st = lstatSync(absLink);
    return st.isSymbolicLink() && readlinkSync(absLink) === targetPath;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  try {
    mkdirSync(dirname(absLink), { recursive: true, mode: 0o700 });
    symlinkSync(targetPath, absLink);
    return true;
  } catch {
    return false;
  }
}

/** Launch admission stays stricter than setup: a trusted registered lobby and current claim. */
export function prepareChannelConfig(
  input: ChannelLaunchScope & { seat: string; session: string; cwd: string; claudeSettingsTarget?: string },
  preparation?: { retry: boolean; unused?: (folder: string) => boolean },
): PreparedChannel {
  let unpublished = false;
  try {
    if (input.home === undefined || !isBriefEpoch(input.epoch) || !SEAT_NAME.test(input.seat)) throw new ConfigRefusal('channel launch requires its home and explicit claimed epoch');
    const home = input.home; const epoch = input.epoch;
    // The admitted launch already names its root. A file-backed add has no roster line until
    // its first launch, and another team's same seat/session must not select or shadow it.
    const root = realpathSync(input.root);
    const record = getTeam(home, teamIdOf(root));
    if (record === null || realpathSync(record.root) !== root) throw new ConfigRefusal('the channel seat has no unique registered team root');
    const loaded = readTeamConfig(root, { home });
    // The session admitted with the launch is either the file's own or one this team's record
    // was noted under (`up --session alt`, `restart --session alt`): the record's root was just
    // bound above, and the lobby check below binds the session to its registered lobby.
    if (!loaded.ok || (loaded.team.session !== input.session && record.session !== input.session)) throw new ConfigRefusal('the registered channel team cannot be read for this session');
    const declared = loaded.team.seats.find((seat) => seat.name === input.seat);
    if (declared === undefined || declared.stopped || declared.human || !claudeChannelSeat(declared)) throw new ConfigRefusal('the registered seat does not declare a Claude channel launch');
    const liteProject = isLite({ home, root: loaded.root, team: loaded.team, ...(input.env === undefined ? {} : { env: input.env }) });
    const lobby = lobbyOf(home, loaded.root, loaded.team);
    if (record.lobbies[input.session] !== lobby || (!liteProject && !loaded.team.trust?.some((path) => resolve(path.replace(/^~(?=$|\/)/, home)) === resolve(lobby)))) throw new ConfigRefusal('the channel lobby must already be registered and trusted by the team');
    const start = channelStart(declared, loaded.root, lobby, isLeadSeat(loaded.team, declared.name));
    if (start === null) throw new ConfigRefusal('the registered seat does not declare a Claude channel launch');
    const at = resolve(input.cwd);
    const folderProblem = channelStartFolderProblem(declared, loaded.root, lobby, at, isLeadSeat(loaded.team, declared.name));
    if (folderProblem !== null) throw new ConfigRefusal(folderProblem);
    const project = !start.lobby && samePlace(at, resolve(loaded.root));
    const prior = readState(dirname(loaded.path)).sessions[input.session]?.renamed_from;
    const { entity, inProject, project: teamName } = loaded.team;
    const previousSession = input.session === teamName && prior !== input.session
      && (prior === legacyDefaultSession(teamName, entity, inProject) || (entity !== null && prior === `${entity}-${teamName}`))
      ? prior : undefined;
    const scope = { ...input, root, epoch, ...(previousSession === undefined ? {} : { previousSession }) };
    if (input.bootstrapProject && !liteProject && (!project || record.bootstrap === undefined || record.bootstrap.complete === true
      || loaded.team.orchestrator !== declared.name || isLegacyTrust(loaded.team.trust))) {
      throw new ConfigRefusal('the project channel is outside the current team bootstrap');
    }
    if (project) {
      const canCreateProjectPair = input.bootstrapProject === true || liteProject;
      if (!canCreateProjectPair && !channelPairPresent(at, declared.name)) {
        const servers = channelDocument(join(at, '.mcp.json')).value.mcpServers;
        const owner = JSON.stringify({ v: 1, team: teamIdOf(input.root), seat: input.seat, session: input.session });
        if (!object(servers) || !ownedEntry(servers[CHANNEL_SERVER], owner, input.seat, input.session)) {
          throw new ConfigRefusal('the project folder has no channel pair for this seat');
        }
      }
      // A pair an earlier build wrote pins the epoch of the launch it was written for. It is
      // rewritten, owned entry only, to name none, so this and every later launch serves.
      // The launch's own claim must still be current through the rewrite and up to the spawn: a
      // pair rewritten for a launch a relaunch has replaced would be read by the wrong server.
      const stillCurrent = () => {
        const current = currentBriefClaim(readState(dirname(loaded.path)).sessions[input.session]?.briefs?.[input.seat]);
        if (current === null || current.epoch !== epoch) throw new ConfigRefusal('the channel launch epoch is no longer its current claim');
      };
      stillCurrent();
      return publishChannelPair(planChannelPair(scope, false), stillCurrent);
    }
    // A channel seat can start outside the lobby, so up/add/restart may have had
    // no lobby start to create it. This effectful preparation already proved its
    // registered root, lobby trust and start folder; verify the claim before the
    // existing guarded gate creates the lobby's owned directory chain.
    const claimed = currentBriefClaim(readState(dirname(loaded.path)).sessions[input.session]?.briefs?.[input.seat]);
    if (claimed === null || claimed.epoch !== epoch) throw new ConfigRefusal('the channel launch epoch is no longer its current claim');
    const gate = verifyLobby(home, { lobby, create: true, projectRoot: loaded.root, lite: liteProject, seatFolders: loaded.team.seats.map((s) => s.name), ...(input.env === undefined ? {} : { env: input.env }) });
    if (!gate.ok || !('path' in gate)) throw new ConfigRefusal('the registered channel lobby is unsafe or missing');
    const lobbySeen = channelDirectory(lobby);
    const claimMatches = () => {
      if (!same(channelDirectory(lobby), lobbySeen)) throw new ConfigRefusal('the channel lobby changed');
      const current = currentBriefClaim(readState(dirname(loaded.path)).sessions[input.session]?.briefs?.[input.seat]);
      if (current === null || current.epoch !== epoch) throw new ConfigRefusal('the channel launch epoch is no longer its current claim');
    };
    claimMatches();
    const privateFolder = start.lobby;
    const dir = dirname(loaded.path);
    const teamId = teamIdOf(loaded.root);
    const plannedClaudeLink = liteProject && input.claudeSettingsTarget !== undefined;
    const claudeLinkPin = { allowed: plannedClaudeLink, projectRoot: loaded.root };
    const fingerprint = (folder = at) => folderFingerprint(lobby, folder, teamId, input.session, input.seat, at, claudeLinkPin);
    if (privateFolder && preparation?.retry && present(at) !== null) {
      const state = readState(dir).sessions;
      const expected = state[input.session]?.prepared_lobby_folders?.[input.seat];
      if (typeof expected === 'string') {
        const unused = preparation.unused ?? ((folder: string) => linuxLobbyUnused(folder, undefined, []));
        const unbound = Object.values(state).every((session) => {
          const seat = session.seats[input.seat];
          return session.retained_start_cwd?.[input.seat] === undefined
            && (seat === undefined || (seat.stage === 'launched' && seat.pane === undefined
              && seat.workspace === undefined && seat.launched === undefined && seat.last_active === undefined));
        });
        const agents = readAgentsComplete(home);
        if (unbound && agents !== null && !agents.some((agent) => agent.reach.team === teamId
          && agent.reach.seat === input.seat && agent.reach.pane !== null)
          && fingerprint() === expected && unused(at)) {
          claimMatches();
          const archive = join(lobby, `.retired-channel-${randomBytes(12).toString('hex')}`);
          mkdirSync(archive, { mode: 0o700 });
          channelDirectory(archive);
          if (fingerprint() !== expected || !unused(at)) throw new ConfigRefusal('the prepared lobby folder changed before retry');
          renameSync(at, join(archive, input.seat));
        }
      }
    }

    let born: Seen | undefined;
    let pending: string | null = null;
    let prepared: PreparedChannel;
    if (privateFolder && preparation !== undefined && present(at) === null) {
      // Prepare off the launch path. Publish the exact folder proof before renaming the folder
      // into place, so an interrupted pair write never strands a partial folder at the seat path.
      unpublished = true;
      const staged = join(lobby, `.pending-channel-${randomBytes(12).toString('hex')}`);
      mkdirSync(staged, { mode: 0o700 });
      const stagedPair = publishChannelPair(planChannelPair({ ...scope, cwd: staged }, true), claimMatches);
      if (!stagedPair.ok) return { ...stagedPair, unpublished: true };
      stagedPair.lease.release();
      if (liteProject && input.claudeSettingsTarget !== undefined) {
        ensurePreparedClaudeSettingsSymlink(staged, input.claudeSettingsTarget, loaded.root);
      }
      const proved = fingerprint(staged);
      if (proved === null) throw new ConfigRefusal('the prepared lobby folder is not intact');
      pending = proved;
      updateState(dir, (state) => {
        claimMatches();
        const session = state.sessions[input.session]!;
        (session.prepared_lobby_folders ??= {})[input.seat] = proved;
      });
      claimMatches();
      if (present(at) !== null || fingerprint(staged) !== pending) throw new ConfigRefusal('the prepared lobby folder changed before publication');
      renameSync(staged, at);
      unpublished = false;
      born = channelDirectory(at);
      prepared = { ok: true, lease: {
        check() {
          claimMatches();
          if (fingerprint() !== pending) throw new ConfigRefusal('the prepared lobby folder changed before launch');
        },
        release() {},
      } };
    } else {
      if (privateFolder && preparation === undefined) {
        try { mkdirSync(input.cwd, { mode: 0o700 }); born = channelDirectory(input.cwd); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      prepared = publishChannelPair(planChannelPair(scope, privateFolder), claimMatches, [], () => {
        if (!same(channelDirectory(lobby), lobbySeen)) throw new ConfigRefusal('the channel lobby changed');
      });
      if (prepared.ok && liteProject && input.claudeSettingsTarget !== undefined) {
        ensurePreparedClaudeSettingsSymlink(at, input.claudeSettingsTarget, loaded.root);
      }
    }
    if (!prepared.ok || born === undefined) return prepared;
    const saved = born;
    const [projectConfig, localSettings] = (() => {
      try {
        return [channelDocument(join(at, '.mcp.json')), channelDocument(join(at, '.claude', 'settings.local.json'))] as const;
      } catch (error) {
        prepared.lease.release();
        throw error;
      }
    })();
    const intact = (): boolean => {
      try {
        claimMatches();
        if (!same(channelDirectory(at), saved)) return false;
        channelDirectory(join(at, '.claude'), false);
        const claudeEntries = readdirSync(join(at, '.claude')).sort();
        const claudeAllowed = claudeEntries.join('\0') === 'settings.local.json'
          || (claudeEntries.join('\0') === 'settings.json\0settings.local.json'
            && isOwnSettingsSymlink(join(at, '.claude', 'settings.json'), loaded.root, plannedClaudeLink));
        return readdirSync(at).sort().join('\0') === '.claude\0.mcp.json'
          && claudeAllowed
          && projectConfig.unchanged() && localSettings.unchanged();
      } catch { return false; }
    };
    let submitted = false;
    return { ...prepared, freshFolder: {
      path: at,
      intact,
      submitting() {
        if (pending === null || submitted) return;
        updateState(dir, (state) => {
          const folders = state.sessions[input.session]?.prepared_lobby_folders;
          if (folders?.[input.seat] !== pending) throw new ConfigRefusal('the prepared lobby folder proof changed');
          delete folders[input.seat];
        });
        submitted = true;
      },
      rememberClosed(identity, pane) {
        try {
          if (identity === undefined || !usablePid(identity.shell) || identity.cli.length === 0
            || !identity.cli.every(usablePid) || !intact()) return;
          const fingerprint = folderFingerprint(lobby, at, teamIdOf(loaded.root), input.session, input.seat, at, claudeLinkPin);
          if (fingerprint === null) return;
          const history = readStoreSessions(sessionsPath(loaded.team, loaded.root, home), home);
          if (!history.ok) return;
          const prior = history.sessions.filter((item) => item.team === loaded.team.project && item.seat === input.seat);
          const attempt = prior[0];
          if (prior.length > 1 || (attempt !== undefined && (
            attempt.pane !== pane || attempt.herdr_session !== input.session || attempt.ended !== undefined
            || !(Date.parse(attempt.ts) >= Math.floor(saved.birthtimeMs))
          ))) return;
          updateState(dirname(loaded.path), (state) => {
            const session = state.sessions[input.session];
            if (session === undefined || !intact()) return;
            (session.closed_lobby_folders ??= {})[input.seat] = {
              fingerprint, shell: identity.shell, processes: identity.cli,
              ...(attempt === undefined ? {} : { attempt: attempt.id }),
            };
          });
        } catch { /* missing retirement proof leaves the folder in place */ }
      },
    } };


  } catch (error) {
    return {
      ok: false, reason: error instanceof ConfigRefusal ? error.message : 'the channel config could not be safely read or written',
      ...(unpublished ? { unpublished: true } : {}),
    };
  }
}
