import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, readSync } from 'node:fs';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { openSync } from '../host/guarded-fs.ts';
import { profileFor, shellQuote, unattendedOptions } from '../profiles/profile.ts';
import { appendOnLaunchLine, decodedWordsOf, isShellName } from './cli-scope.ts';

export type ExecutionMode = 'bypass' | 'restricted' | 'unknown';
export type ModeSource = 'line' | 'script' | 'profile' | 'unknown';
export type LaunchContainment = {
  execution_mode: ExecutionMode;
  mode_source: ModeSource;
  declared_folders: string[];
  script?: { path: string; sha256: string | null };
};

const ASSIGNMENT = /^[A-Za-z_][A-Za-z_0-9]*=/;
const SCRIPT_PATH = /\.(?:sh|bash|zsh|py|js|mjs|ts)$/i;
const MAX_SCRIPT_BYTES = 256 * 1024;
const CONFIG_SELECTORS = [
  '--config-file', '--config-dir', '--settings-file', '--setting-sources', '--settings-sources',
  '--profile', '--permission-profile', '--policy', '--policy-file', '--policy-dir', '--admin-policy',
];
const VALUE_OPTIONS = [
  '-p', '-i', '-m', '--prompt', '--prompt-interactive', '--model', '--config',
  '--settings', '--rules', '--rules-file', '--system-prompt', '--append-system-prompt',
  '--system-prompt-file', '--append-system-prompt-file', '--output-format', '--mcp-config',
  '--allow', '--deny', '--allowed-tools', '--allowedTools', '--disallowed-tools', '--disallowedTools',
  '--permission-mode', '--approval-mode', '--ask-for-approval', '--approval-policy', '--add-dir',
  '--include-directories', '--enable', '--disable', '--mode', '--agent', '--agents', '--remote',
  '--agent-socket', '--permission-prompts', '--permission-prompt-tool', '--sandbox-network',
  ...CONFIG_SELECTORS,
];
const CODEX_OPTIONS: Readonly<Record<string, string>> = {
  '-a': '--ask-for-approval', '-s': '--sandbox', '-c': '--config', '-p': '--profile', '-P': '--permission-profile',
};
const CONFIG_ENV = /^(?:HOME|XDG_CONFIG_HOME|CODEX_HOME|CLAUDE_CONFIG_DIR|CURSOR_CONFIG_DIR|GROK_HOME|GROK_DEFAULT_PERMISSION_MODE|GROK_SANDBOX|MUSE_HOME|VIBE_HOME|GEMINI_(?:CLI_)?(?:HOME|SYSTEM_SETTINGS_PATH|SYSTEM_DEFAULTS_PATH|SANDBOX)|(?:AGY|ANTIGRAVITY)_(?:HOME|CONFIG_DIR|SETTINGS_PATH))=/;

/** What is literally declared on the option list before its positional delimiter. */
export function optionsOf(cli: string, words: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!;
    if (word === '--') break;
    if (!word.startsWith('-')) continue;
    const eq = word.indexOf('=');
    const attached = cli === 'codex' ? /^-([ascpP])([^=].*)$/.exec(word)
      : cli === 'muse' ? /^-(c)([^=].*)$/.exec(word) : null;
    const flag = attached !== null ? `-${attached[1]}` : eq < 0 ? word : word.slice(0, eq);
    const key = cli === 'codex' ? CODEX_OPTIONS[flag] ?? flag : cli === 'muse' && flag === '-c' ? '--config' : flag;
    const takesValue = VALUE_OPTIONS.includes(key)
      || (key === '--sandbox' && (cli === 'cursor' || cli === 'codex' || cli === 'grok'));
    const value = attached?.[2] ?? (eq >= 0 ? word.slice(eq + 1) : takesValue ? words[++at] ?? '' : '');
    const previous = found.get(key) ?? [];
    previous.push(value);
    if (cli === 'claude-code' && key === '--add-dir') {
      while (words[at + 1] !== undefined && !words[at + 1]!.startsWith('-')) {
        previous.push(words[++at]!);
      }
    }
    found.set(key, previous);
  }
  return found;
}

function neutralCodexFeature(key: string): boolean {
  const profile = profileFor('codex');
  return profile?.features.some((pin) => pin.split('=', 1)[0] === key) === true
    || key === 'multi_agent';
}

/** Codex splits override paths at dots and uses a literal string for an unquoted enum value. */
function codexModes(config: readonly string[]): { approval: string[]; sandbox: string[] } | null {
  const approval: string[] = [];
  const sandbox: string[] = [];
  for (const pair of config) {
    const match = /^([\w.@-]+)\s*=([\s\S]+)$/.exec(pair.trim());
    if (match === null) return null;
    const [, key, raw] = match;
    const value = raw!.trim();
    if (value === '') return null;
    if (key === 'approval_policy' || key === 'sandbox_mode') {
      const literal = /^(["']?)([a-z-]+)\1$/.exec(value)?.[2];
      if (literal === undefined) return null;
      (key === 'approval_policy' ? approval : sandbox).push(literal);
    } else if (key === 'model' || key === 'model_reasoning_effort' || key === 'developer_instructions'
      || key!.startsWith('mcp_servers.') || key!.startsWith('plugins.')) {
      continue;
    } else if (!key!.startsWith('features.') || !neutralCodexFeature(key!.slice('features.'.length))
      || (value !== 'true' && value !== 'false')) return null;
  }
  return { approval, sandbox };
}

/** The inline trust and inbox settings TeamCLI supplies do not select a permission mode. */
function neutralSettings(cli: string, text: string): boolean {
  if (cli !== 'claude-code' && cli !== 'antigravity') return false;
  try {
    const settings: unknown = JSON.parse(text);
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return false;
    const entries = Object.entries(settings);
    return entries.every(([key, value]) => (cli === 'claude-code' && key === 'crossSessionInbound'
      && (value === 'accept' || value === 'reject'))
      || (cli === 'antigravity' && key === 'trustedWorkspaces'
        && Array.isArray(value) && value.every((path: unknown) => typeof path === 'string' && isAbsolute(path))));
  } catch {
    return false;
  }
}

function codexMode(approval: string | undefined, sandbox: string | undefined): ExecutionMode {
  if (approval !== 'never') return 'unknown';
  if (sandbox === 'danger-full-access') return 'bypass';
  return sandbox === 'read-only' || sandbox === 'workspace-write' ? 'restricted' : 'unknown';
}

function modeOf(cli: string, opts: Map<string, string[]>, endpointConfig?: readonly string[]): ExecutionMode {
  const flag = (name: string) => opts.get(name)?.includes('') === true;
  const value = (name: string, expected: string) => {
    const values = opts.get(name);
    return values !== undefined && values.length > 0 && values.every((one) => one === expected);
  };
  if (CONFIG_SELECTORS.some((name) => opts.has(name))
    || (opts.get('--settings') ?? []).some((setting) => !neutralSettings(cli, setting))
    || (cli !== 'codex' && opts.has('--config'))) return 'unknown';
  switch (cli) {
    case 'claude-code':
      if (['--agent', '--agents', '--restricted', '--permission-prompts', '--permission-prompt-tool']
        .some((name) => opts.has(name))) return 'unknown';
      if (flag('--dangerously-skip-permissions') && opts.has('--permission-mode')
        && !value('--permission-mode', 'bypassPermissions')) return 'unknown';
      if (flag('--dangerously-skip-permissions') || value('--permission-mode', 'bypassPermissions')) return 'bypass';
      return value('--permission-mode', 'dontAsk') ? 'restricted' : 'unknown';
    case 'codex': {
      const config = codexModes(opts.get('--config') ?? []);
      if (config === null || opts.has('--approve-for-me') || (opts.has('--remote') && endpointConfig === undefined)
        || [...opts.get('--enable') ?? [], ...opts.get('--disable') ?? []].some((key) => !neutralCodexFeature(key))) return 'unknown';
      if (endpointConfig !== undefined) {
        const server = codexModes(optionsOf(cli, endpointConfig).get('--config') ?? []);
        return server === null ? 'unknown' : codexMode(server.approval.at(-1), server.sandbox.at(-1));
      }
      if (opts.has('--full-auto')) return 'unknown';
      const bypass = flag('--dangerously-bypass-approvals-and-sandbox') || flag('--yolo');
      const approval = new Set([...config.approval, ...opts.get('--ask-for-approval') ?? [], ...(bypass ? ['never'] : [])]);
      const sandbox = new Set([...config.sandbox, ...opts.get('--sandbox') ?? [], ...(bypass ? ['danger-full-access'] : [])]);
      // The local CLI and the managed endpoint can layer flags and config differently.
      // Without the exact endpoint config, conflicting readings are ambiguous.
      return approval.size === 1 && sandbox.size === 1 ? codexMode(approval.values().next().value, sandbox.values().next().value) : 'unknown';
    }
    case 'grok':
      if (opts.has('--agent') || opts.has('--agents') || opts.has('--sandbox')) return 'unknown';
      if ((flag('--always-approve') || flag('--yolo')) && opts.has('--permission-mode')
        && !value('--permission-mode', 'bypassPermissions')) return 'unknown';
      if (flag('--always-approve') || flag('--yolo') || value('--permission-mode', 'bypassPermissions')) return 'bypass';
      return value('--permission-mode', 'dontAsk') ? 'restricted' : 'unknown';
    case 'cursor':
      return (flag('--force') || flag('--yolo')) && value('--sandbox', 'disabled') ? 'bypass' : 'unknown';
    case 'gemini':
      if (['--sandbox', '-s', '--acp', '--experimental-acp'].some((name) => opts.has(name))) return 'unknown';
      return flag('--yolo') || flag('-y') || value('--approval-mode', 'yolo') ? 'bypass' : 'unknown';
    case 'antigravity':
      if (['--mode', '--agent', '--remote-agent', '--sandbox', '-s'].some((name) => opts.has(name))) return 'unknown';
      return flag('--dangerously-skip-permissions') ? 'bypass' : 'unknown';
    case 'muse':
      if (opts.has('--agents') || opts.has('--sandbox-network')) return 'unknown';
      return flag('--yolo') ? 'bypass' : 'unknown';
    case 'vibe':
      if (opts.has('--agent') || opts.has('--agent-socket') || opts.has('--smart-approve')) return 'unknown';
      if (opts.has('--approval-policy')) return value('--approval-policy', 'auto-approve') ? 'bypass' : 'unknown';
      return flag('--auto-approve') || flag('--yolo') ? 'bypass' : 'unknown';
    default:
      return 'unknown';
  }
}

type Command = { words: readonly string[]; opaqueConfig?: true };

function commandOf(line: string): Command {
  const words = decodedWordsOf(line) ?? [];
  let at = 0;
  while (ASSIGNMENT.test(words[at] ?? '')) at++;
  if (basename(words[at] ?? '') === 'env') {
    at++;
    while (ASSIGNMENT.test(words[at] ?? '')) at++;
    if (words[at] === '--') at++;
  }
  if (words[at] === 'exec' || words[at] === 'command') at++;
  return { words: words.slice(at), ...(words.slice(0, at).some((word) => CONFIG_ENV.test(word)) ? { opaqueConfig: true } : {}) };
}

type ScriptInvocation = { path: string; args: readonly string[]; shell: boolean };

function scriptOf(words: readonly string[], cwd: string | undefined, home: string): ScriptInvocation | null {
  const program = basename(words[0] ?? '');
  const shell = isShellName(program);
  const asArgument = shell || ['bun', 'node', 'python', 'python3', 'deno'].includes(program);
  let at = asArgument ? 1 : 0;
  if (shell) while (/^-[eflnux]+$/.test(words[at] ?? '')) at++;
  if (asArgument && words[at] === '--') at++;
  const word = words[at];
  if (word === undefined || word.startsWith('-') || (!asArgument && !word.includes('/'))
    || (!SCRIPT_PATH.test(word) && extname(word) !== '')) return null;
  const path = word.startsWith('~/') ? resolve(home, word.slice(2))
    : isAbsolute(word) ? word : cwd === undefined || word.startsWith('~') ? null : resolve(cwd, word);
  return path === null ? null : { path, args: words.slice(at + 1), shell };
}

type ScriptRead = { bytes: Buffer; sha256: string };

/** Read a bounded regular script once for both the digest and the classification. */
function readScript(path: string): ScriptRead | null {
  const knownExtension = SCRIPT_PATH.test(path);
  if (!isAbsolute(path) || (!knownExtension && extname(path) !== '')) return null;
  let fd: number | undefined;
  try {
    const held = lstatSync(path);
    if (!held.isFile() || held.nlink !== 1 || held.size > MAX_SCRIPT_BYTES) return null;
    if (!knownExtension && (held.mode & 0o111) === 0) return null;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile() || held.dev !== before.dev || held.ino !== before.ino || before.nlink !== 1 || before.size > MAX_SCRIPT_BYTES) return null;
    const bytes = Buffer.alloc(before.size);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, read);
      if (count === 0) return null;
      read += count;
    }
    const after = fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null;
    if (!knownExtension && bytes.subarray(0, 2).toString() !== '#!') return null;
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function launchScriptChecksum(path: string): string | null {
  return readScript(path)?.sha256 ?? null;
}

function scriptCommand(invocation: ScriptInvocation, script: ScriptRead | null): Command {
  if (script === null) return { words: [] };
  const lines = script.bytes.toString('utf8').split(/\r?\n/).map((line) => line.trim());
  const interpreter = lines[0]?.startsWith('#!') === true ? lines[0].slice(2) : '';
  const [first, second, third] = interpreter.trim().split(/\s+/);
  const program = basename(first ?? '') === 'env' ? second === '-S' ? third : second : first;
  if (!invocation.shell && !isShellName(basename(program ?? ''))) return { words: [] };
  const commands = lines.filter((line) => line !== '' && !line.startsWith('#'));
  const command = commands.length === 1 ? commands[0] : undefined;
  if (command === undefined || !command.startsWith('exec ')) return { words: [] };
  if (command === 'exec "$@"') return { words: invocation.args };
  const forward = command.endsWith(' "$@"');
  const parsed = commandOf(forward ? command.slice(0, -5) : command);
  return forward && parsed.words.length > 0 ? { ...parsed, words: [...parsed.words, ...invocation.args] } : parsed;
}

function declaredFolders(cli: string, opts: Map<string, string[]>): string[] {
  const values = cli === 'gemini' ? (opts.get('--include-directories') ?? []).flatMap((one) => one.split(','))
    : cli === 'codex' || cli === 'claude-code' ? opts.get('--add-dir') ?? [] : [];
  return [...new Set(values.filter((one) => one !== '' && !one.startsWith('-')))];
}

/** Preview a recipe using the same profile defaults as launch, or describe the final command
 * the launcher is about to submit. Only the derived fields are retained. */
export function launchContainment(input: {
  cli: string;
  recipe: string;
  command?: string;
  cwd?: string;
  home: string;
  fromProfile?: boolean;
  codexEndpoint?: { effective: readonly string[]; recipe: readonly string[] };
}): LaunchContainment {
  const { cli, recipe, command, cwd, home } = input;
  const profile = profileFor(cli);
  const defaults = command === undefined && profile !== null ? unattendedOptions(profile, recipe).map(shellQuote).join(' ') : '';
  const preview = defaults === '' ? recipe : appendOnLaunchLine(recipe, defaults, profile!.binary).line;
  const launch = commandOf(command ?? preview);
  const direct = profile !== null && basename(launch.words[0] ?? '') === profile.binary;
  const invocation = direct ? null : scriptOf(launch.words, cwd, home);
  const script = invocation === null ? null : readScript(invocation.path);
  const effective = invocation === null ? launch : scriptCommand(invocation, script);
  const cliOptions = ({ words }: Command) => optionsOf(cli,
    profile !== null && basename(words[0] ?? '') === profile.binary ? words.slice(1) : []);
  const opts = cliOptions(effective);
  const mode = launch.opaqueConfig === true || effective.opaqueConfig === true
    || profile === null || basename(effective.words[0] ?? '') !== profile.binary
    ? 'unknown' : modeOf(cli, opts, input.codexEndpoint?.effective);
  const original = commandOf(recipe);
  const oldInvocation = invocation === null ? null : scriptOf(original.words, cwd, home);
  const explicit = modeOf(cli, cliOptions(oldInvocation === null ? original : scriptCommand(oldInvocation, script)), input.codexEndpoint?.recipe);
  const inScript = invocation !== null && modeOf(cli, cliOptions(scriptCommand({ ...invocation, args: [] }, script))) === mode;
  return {
    execution_mode: mode,
    mode_source: mode === 'unknown' ? 'unknown' : inScript ? 'script'
      : input.fromProfile === true || explicit !== mode ? 'profile' : 'line',
    declared_folders: declaredFolders(cli, opts),
    ...(invocation === null ? {} : { script: { path: invocation.path, sha256: script?.sha256 ?? null } }),
  };
}
