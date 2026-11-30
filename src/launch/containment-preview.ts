import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, readSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { openSync } from '../host/guarded-fs.ts';
import { profileFor, unattendedOptions } from '../profiles/profile.ts';
import { decodedWordsOf, isShellName } from './cli-scope.ts';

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
  '-p', '-i', '-m', '-c', '--prompt', '--prompt-interactive', '--model', '--config',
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
    const takesValue = VALUE_OPTIONS.includes(key) || (key === '--sandbox' && (cli === 'cursor' || cli === 'codex' || cli === 'grok'));
    const value = attached?.[2] ?? (eq >= 0 ? word.slice(eq + 1) : takesValue ? words[++at] ?? '' : '');
    const previous = found.get(key) ?? [];
    found.set(key, [...previous, value]);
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

function scriptOf(words: readonly string[], cwd: string | undefined, home: string): string | null {
  const program = basename(words[0] ?? '');
  const asArgument = isShellName(program) || ['bun', 'node', 'python', 'python3', 'deno'].includes(program);
  const word = asArgument ? words[1] : words[0];
  if (word === undefined || !SCRIPT_PATH.test(word) || (!asArgument && !word.includes('/'))) return null;
  if (word.startsWith('~/')) return resolve(home, word.slice(2));
  if (isAbsolute(word)) return word;
  return cwd === undefined || word.startsWith('~') ? null : resolve(cwd, word);
}

type ScriptRead = { bytes: Buffer; sha256: string };

/** Read a bounded regular script once for both the digest and the classification. */
function readScript(path: string): ScriptRead | null {
  if (!isAbsolute(path) || !SCRIPT_PATH.test(path)) return null;
  let fd: number | undefined;
  try {
    const held = lstatSync(path);
    if (!held.isFile() || held.nlink !== 1 || held.size > MAX_SCRIPT_BYTES) return null;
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

function scriptCommand(path: string, script: ScriptRead | null): string[] {
  if (script === null || !/\.(?:sh|bash|zsh)$/i.test(path)) return [];
  const lines = script.bytes.toString('utf8').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return lines.length === 1 && lines[0]!.startsWith('exec ') ? commandOf(lines[0]!) : [];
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
  const words = commandOf(command ?? recipe);
  const direct = profile !== null && basename(words[0] ?? '') === profile.binary;
  const path = direct ? null : scriptOf(words, cwd, home);
  const script = path === null ? null : readScript(path);
  const effective = direct ? words.slice(1) : path === null ? [] : scriptCommand(path, script);
  const valid = direct || (profile !== null && basename(effective[0] ?? '') === profile.binary);
  const opts = optionsOf(cli, !valid ? [] : !direct ? effective.slice(1)
    : command === undefined ? [...unattendedOptions(profile!, recipe), ...effective] : effective);
  const mode = modeOf(cli, opts);
  const explicit = modeOf(cli, optionsOf(cli, commandOf(recipe).slice(1)));
  return {
    execution_mode: mode,
    mode_source: mode === 'unknown' ? 'unknown' : !direct ? 'script'
      : input.fromProfile === true || explicit !== mode ? 'profile' : 'line',
    declared_folders: declaredFolders(cli, opts),
    ...(path === null ? {} : { script: { path, sha256: script?.sha256 ?? null } }),
  };
}
