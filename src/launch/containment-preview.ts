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
const VALUE_OPTIONS = [
  '-p', '-i', '-m', '--prompt', '--prompt-interactive', '--model', '--config',
  '--settings', '--rules', '--rules-file', '--system-prompt', '--append-system-prompt',
  '--system-prompt-file', '--append-system-prompt-file', '--output-format', '--mcp-config',
  '--allow', '--deny', '--allowed-tools', '--allowedTools', '--disallowed-tools', '--disallowedTools',
  '--permission-mode', '--approval-mode', '--ask-for-approval', '--approval-policy', '--add-dir',
  '--include-directories',
];

/** What is literally declared on the option list before its positional delimiter. */
function optionsOf(cli: string, words: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!;
    if (word === '--') break;
    if (!word.startsWith('-')) continue;
    const eq = word.indexOf('=');
    const attached = cli === 'codex' ? /^-([as])([^=].*)$/.exec(word) : null;
    const flag = attached !== null ? `-${attached[1]}` : eq < 0 ? word : word.slice(0, eq);
    const key = cli === 'codex' && flag === '-a' ? '--ask-for-approval'
      : cli === 'codex' && flag === '-s' ? '--sandbox' : flag;
    const takesValue = VALUE_OPTIONS.includes(key) || (key === '-c' && cli === 'codex')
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

function modeOf(cli: string, opts: Map<string, string[]>): ExecutionMode {
  const flag = (name: string) => opts.get(name)?.includes('') === true;
  const value = (name: string, expected: string) => {
    const values = opts.get(name);
    return values !== undefined && values.length > 0 && values.every((one) => one === expected);
  };
  switch (cli) {
    case 'claude-code':
      if (flag('--dangerously-skip-permissions') || value('--permission-mode', 'bypassPermissions')) return 'bypass';
      return value('--permission-mode', 'dontAsk') ? 'restricted' : 'unknown';
    case 'codex':
      if (flag('--dangerously-bypass-approvals-and-sandbox') || flag('--yolo')) return 'bypass';
      if (!value('--ask-for-approval', 'never')) return 'unknown';
      if (value('--sandbox', 'danger-full-access')) return 'bypass';
      return value('--sandbox', 'read-only') || value('--sandbox', 'workspace-write') ? 'restricted' : 'unknown';
    case 'grok':
      if (flag('--always-approve')) return 'bypass';
      return value('--permission-mode', 'dontAsk') ? 'restricted' : 'unknown';
    case 'cursor':
      return flag('--force') && value('--sandbox', 'disabled') ? 'bypass' : 'unknown';
    case 'gemini':
      return flag('--yolo') || flag('-y') || value('--approval-mode', 'yolo') ? 'bypass' : 'unknown';
    case 'antigravity':
      return flag('--dangerously-skip-permissions') ? 'bypass' : 'unknown';
    case 'muse':
      return flag('--yolo') ? 'bypass' : 'unknown';
    case 'vibe':
      return flag('--auto-approve') ? 'bypass' : 'unknown';
    default:
      return 'unknown';
  }
}

function commandOf(line: string): string[] {
  const words = decodedWordsOf(line) ?? [];
  let at = 0;
  while (ASSIGNMENT.test(words[at] ?? '')) at++;
  if (basename(words[at] ?? '') === 'env') {
    at++;
    while (ASSIGNMENT.test(words[at] ?? '')) at++;
    if (words[at] === '--') at++;
  }
  if (words[at] === 'exec' || words[at] === 'command') at++;
  return words.slice(at);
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

function scriptCommand(invocation: ScriptInvocation, script: ScriptRead | null): string[] {
  if (script === null) return [];
  const lines = script.bytes.toString('utf8').split(/\r?\n/).map((line) => line.trim());
  const interpreter = lines[0]?.startsWith('#!') === true ? lines[0].slice(2) : '';
  const [first, second, third] = interpreter.trim().split(/\s+/);
  const program = basename(first ?? '') === 'env' ? second === '-S' ? third : second : first;
  if (!invocation.shell && !isShellName(basename(program ?? ''))) return [];
  const commands = lines.filter((line) => line !== '' && !line.startsWith('#'));
  const command = commands.length === 1 ? commands[0] : undefined;
  if (command === undefined || !command.startsWith('exec ')) return [];
  if (command === 'exec "$@"') return [...invocation.args];
  const forward = command.endsWith(' "$@"');
  const parsed = commandOf(forward ? command.slice(0, -5) : command);
  return forward && parsed.length > 0 ? [...parsed, ...invocation.args] : parsed;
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
}): LaunchContainment {
  const { cli, recipe, command, cwd, home } = input;
  const profile = profileFor(cli);
  const defaults = command === undefined && profile !== null ? unattendedOptions(profile, recipe).map(shellQuote).join(' ') : '';
  const preview = defaults === '' ? recipe : appendOnLaunchLine(recipe, defaults, profile!.binary).line;
  const words = commandOf(command ?? preview);
  const direct = profile !== null && basename(words[0] ?? '') === profile.binary;
  const invocation = direct ? null : scriptOf(words, cwd, home);
  const script = invocation === null ? null : readScript(invocation.path);
  const effective = invocation === null ? words : scriptCommand(invocation, script);
  const cliOptions = (one: readonly string[]) => optionsOf(cli,
    profile !== null && basename(one[0] ?? '') === profile.binary ? one.slice(1) : []);
  const opts = cliOptions(effective);
  const mode = modeOf(cli, opts);
  const original = commandOf(recipe);
  const oldInvocation = invocation === null ? null : scriptOf(original, cwd, home);
  const explicit = modeOf(cli, cliOptions(oldInvocation === null ? original : scriptCommand(oldInvocation, script)));
  const inScript = invocation !== null && modeOf(cli, cliOptions(scriptCommand({ ...invocation, args: [] }, script))) === mode;
  return {
    execution_mode: mode,
    mode_source: mode === 'unknown' ? 'unknown' : inScript ? 'script'
      : input.fromProfile === true || explicit !== mode ? 'profile' : 'line',
    declared_folders: declaredFolders(cli, opts),
    ...(invocation === null ? {} : { script: { path: invocation.path, sha256: script?.sha256 ?? null } }),
  };
}
