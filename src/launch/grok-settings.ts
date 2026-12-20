import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, readSync, realpathSync, type Stats } from 'node:fs';
import { constants as systemConstants } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fchmodSync, openSync, writeSync } from '../host/guarded-fs.ts';
import { excludeLocally } from '../mcp/local-exclude.ts';
import { cliWordList } from '../profiles/profile.ts';
import { getRelativeDirOps, type RelativeDirOps } from '../send/drop-retention.ts';
import { GROK_OWN_GIT_ALLOW, GROK_GIT_PUSH_DENY } from '../settings/grok-local-git.ts';
import { ownStartFolderProblem, type OwnStartFolderInput } from '../worktree/place.ts';
import { commandGuardScriptPath } from './command-guard.ts';
import { seatProgramPath } from './seat-program.ts';
import { readShellWords } from './shell-words.ts';

/** Canonical seat-owned project settings file that sets Grok's permission manager prompt policy
 *  to Deny without prompting for unlisted tools. */
const LEGACY_DONT_ASK_SETTINGS = `${JSON.stringify({ permissions: { defaultMode: 'dontAsk' } }, null, 2)}\n`;
export const GROK_DONT_ASK_SETTINGS = `${JSON.stringify({ permissions: { defaultMode: 'dontAsk',
  allow: [...GROK_OWN_GIT_ALLOW], deny: [...GROK_GIT_PUSH_DENY] } }, null, 2)}\n`;

const SETTINGS_LIMIT = 4 * 1024;

const GROK_VALUE_OPTIONS = new Set([
  '--rules', '--model', '-m', '--sandbox', '--cwd', '--session-id', '-s', '--allow', '--deny',
  '--permission-mode', '--output-format', '--tools', '--disallowed-tools', '--allowedTools',
  '--disallowedTools', '-p', '--single', '--prompt-file', '--prompt-json',
  '--system-prompt-override', '--system-prompt', '--append-system-prompt',
  '--effort', '--reasoning-effort', '--max-turns', '--ref',
]);

const GROK_OPTIONAL_VALUE_OPTIONS = new Set(['--resume', '-r', '--worktree', '-w']);

/** Whether a Grok launch line requests `--permission-mode dontAsk` without any bypass flag or
 *  conflicting permission mode. */
export function grokLaunchUsesDontAsk(command: string): boolean {
  const words = cliWordList('grok', command);
  if (words === null) return false;
  let at = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at] ?? '')) at++;
  if (basename(words[at] ?? '') === 'env') {
    at++;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at] ?? '') || words[at] === '--') at++;
  }
  if (words[at] === 'exec' || words[at] === 'command') at++;
  if (basename(words[at] ?? '') === 'grok') at++;

  const modes: string[] = [];
  for (; at < words.length; at++) {
    const word = words[at]!;
    if (word === '--') break;
    if (word === '--always-approve' || word === '--yolo' || word === '--dangerously-skip-permissions') {
      return false;
    }
    if (word === '--permission-mode') {
      const val = words[++at];
      if (val === undefined) return false;
      modes.push(val);
      continue;
    }
    if (word.startsWith('--permission-mode=')) {
      modes.push(word.slice('--permission-mode='.length));
      continue;
    }
    if (GROK_VALUE_OPTIONS.has(word)) {
      at++;
      continue;
    }
    if (GROK_OPTIONAL_VALUE_OPTIONS.has(word)) {
      if (words[at + 1] !== undefined && !words[at + 1]!.startsWith('-')) at++;
      continue;
    }
  }
  return modes.length > 0 && modes.every((mode) => mode === 'dontAsk');
}

/** Whether a Grok launch line runs in bypass/always-approve mode (`--always-approve`, `--yolo`,
 *  `--dangerously-skip-permissions`, or `--permission-mode bypassPermissions`) without `dontAsk`. */
export function grokLaunchUsesBypass(command: string): boolean {
  const words = cliWordList('grok', command);
  if (words === null) return false;
  let at = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at] ?? '')) at++;
  if (basename(words[at] ?? '') === 'env') {
    at++;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at] ?? '') || words[at] === '--') at++;
  }
  if (words[at] === 'exec' || words[at] === 'command') at++;
  if (basename(words[at] ?? '') === 'grok') at++;

  let bypass = false;
  const modes: string[] = [];
  for (; at < words.length; at++) {
    const word = words[at]!;
    if (word === '--') break;
    if (word === '--always-approve' || word === '--yolo' || word === '--dangerously-skip-permissions') {
      bypass = true;
      continue;
    }
    if (word === '--permission-mode') {
      const val = words[++at];
      if (val === undefined) return false;
      modes.push(val);
      continue;
    }
    if (word.startsWith('--permission-mode=')) {
      modes.push(word.slice('--permission-mode='.length));
      continue;
    }
    if (GROK_VALUE_OPTIONS.has(word)) {
      at++;
      continue;
    }
    if (GROK_OPTIONAL_VALUE_OPTIONS.has(word)) {
      if (words[at + 1] !== undefined && !words[at + 1]!.startsWith('-')) at++;
      continue;
    }
  }
  if (modes.some((mode) => mode !== 'bypassPermissions')) return false;
  return bypass || modes.includes('bypassPermissions');
}

export function grokPushGuardSettings(hookCommand: string): string {
  return `${JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash|run_terminal_command',
          hooks: [{ type: 'command', command: hookCommand, onFailure: 'block' }],
        },
      ],
    },
  }, null, 2)}\n`;
}

function isGeneratedGrokPushGuardCommand(command: string): boolean {
  const parsed = readShellWords(command);
  if ('unreadable' in parsed || parsed.words.some((w) => w.expands)) return false;
  const words = parsed.words.map((w) => w.text);
  // Source checkout: <process.execPath> <commandGuardScriptPath> --project <p> --root <r> --home <h> --session <s> --seat <seat> --grok-push-guard
  // Installed build: /bin/sh <seatProgramPath(home)> command-guard --project <p> --root <r> --home <h> --session <s> --seat <seat> --grok-push-guard
  let flagsAt = -1;
  let installed = false;
  if (words.length === 13) {
    const script = commandGuardScriptPath();
    if (script === null || words[0] !== process.execPath || words[1] !== script) return false;
    flagsAt = 2;
  } else if (words.length === 14) {
    if (words[0] !== '/bin/sh' || words[2] !== 'command-guard') return false;
    installed = true;
    flagsAt = 3;
  } else {
    return false;
  }
  const expectedFlags = ['--project', '--root', '--home', '--session', '--seat'] as const;
  let homeArg = '';
  for (let i = 0; i < expectedFlags.length; i++) {
    if (words[flagsAt + i * 2] !== expectedFlags[i]) return false;
    const val = words[flagsAt + i * 2 + 1] ?? '';
    if (val === '') return false;
    if (expectedFlags[i] === '--home') homeArg = val;
  }
  if (installed && words[1] !== seatProgramPath(homeArg)) return false;
  return words[flagsAt + expectedFlags.length * 2] === '--grok-push-guard';
}

function isManagedGrokSettings(text: string, expectedSettings?: string): boolean {
  if (text === GROK_DONT_ASK_SETTINGS || text === LEGACY_DONT_ASK_SETTINGS) return true;
  if (expectedSettings !== undefined && text === expectedSettings) return true;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed as Record<string, unknown>);
    if (keys.length !== 1 || keys[0] !== 'hooks') return false;
    const hooks = (parsed as { hooks?: unknown }).hooks;
    if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
    const hookKeys = Object.keys(hooks as Record<string, unknown>);
    if (hookKeys.length !== 1 || hookKeys[0] !== 'PreToolUse') return false;
    const pre = (hooks as { PreToolUse?: unknown }).PreToolUse;
    if (!Array.isArray(pre) || pre.length !== 1) return false;
    const entry = pre[0] as Record<string, unknown>;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const entryKeys = Object.keys(entry);
    if (entryKeys.length !== 2 || entryKeys[0] !== 'matcher' || entryKeys[1] !== 'hooks') return false;
    const matcher = entry.matcher;
    if (matcher !== 'Bash|run_terminal_command' && matcher !== 'Bash') return false;
    if (!Array.isArray(entry.hooks) || entry.hooks.length !== 1) return false;
    const cmd = entry.hooks[0] as Record<string, unknown>;
    if (cmd === null || typeof cmd !== 'object' || Array.isArray(cmd)) return false;
    const cmdKeys = Object.keys(cmd);
    if (cmdKeys.length !== 3 || cmdKeys[0] !== 'type' || cmdKeys[1] !== 'command' || cmdKeys[2] !== 'onFailure') return false;
    if (cmd.type !== 'command' || typeof cmd.command !== 'string' || cmd.onFailure !== 'block') return false;
    if (!isGeneratedGrokPushGuardCommand(cmd.command)) return false;
    const canonical = `${JSON.stringify({
      hooks: { PreToolUse: [{ matcher, hooks: [{ type: 'command', command: cmd.command, onFailure: 'block' }] }] },
    }, null, 2)}\n`;
    return text === canonical;
  } catch {
    return false;
  }
}

function sameDirInode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && b.isDirectory();
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function ownedByCurrentUser(stat: Stats): boolean {
  return process.getuid === undefined || stat.uid === process.getuid();
}

function readSettingsAt(ops: RelativeDirOps, folderFd: number): { text: string; stat: Stats } | null {
  const read = ops.openat(folderFd, 'settings.json', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (read.fd < 0) {
    if (read.errno === systemConstants.errno.ENOENT) return null;
    throw new Error('the seat .claude/settings.json is a symlink or unreadable file');
  }
  try {
    const stat = fstatSync(read.fd);
    if (!stat.isFile() || stat.nlink !== 1 || !ownedByCurrentUser(stat) || (stat.mode & 0o077) !== 0 || stat.size > SETTINGS_LIMIT) {
      throw new Error('the seat .claude/settings.json is not a private owned regular file with one link');
    }
    const bytes = Buffer.alloc(SETTINGS_LIMIT + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(read.fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    if (length > SETTINGS_LIMIT || !sameFile(stat, fstatSync(read.fd))) {
      throw new Error('the seat .claude/settings.json changed or exceeded its bounded size while reading');
    }
    return { text: bytes.subarray(0, length).toString('utf8'), stat };
  } finally {
    closeSync(read.fd);
  }
}

export type GrokDontAskWrite =
  | { ok: true; path: string; check(): string | null }
  | { ok: false; why: string };

/** Write and verify `<seat start folder>/.claude/settings.json` with dontAsk inside the
 *  guarded own start folder. Only a caller that proved the seat sandbox enables local git.
 *  Never touches the owner's home `.claude`, refuses foreign or symlinked files, and returns a
 *  pre-launch `check()` that re-verifies the directory and file inodes and bytes before submit. */
export function writeGrokDontAskSettings(
  place: OwnStartFolderInput,
  supplied?: RelativeDirOps | null,
  options: { allowLocalGit?: boolean } = {},
): GrokDontAskWrite {
  // Project scope alone cannot contain git -C. Only a launch with the verified seat sandbox
  // may add this allow; opaque/custom launchers keep their earlier dontAsk-only settings.
  const settings = options.allowLocalGit === true ? GROK_DONT_ASK_SETTINGS : LEGACY_DONT_ASK_SETTINGS;
  return writeManagedGrokSettings(place, settings, supplied);
}

/** Write and verify `<seat start folder>/.claude/settings.json` with a PreToolUse Bash push-guard
 *  hook for bypass/always-approve Grok seats. Refuses foreign or symlinked files and returns a
 *  pre-launch `check()` that re-verifies the directory and file inodes and bytes before submit. */
export function writeGrokPushGuardSettings(
  place: OwnStartFolderInput,
  hookCommand: string,
  supplied?: RelativeDirOps | null,
): GrokDontAskWrite {
  return writeManagedGrokSettings(place, grokPushGuardSettings(hookCommand), supplied);
}

function writeManagedGrokSettings(
  place: OwnStartFolderInput,
  settings: string,
  supplied?: RelativeDirOps | null,
): GrokDontAskWrite {
  const problem = ownStartFolderProblem(place);
  if (problem !== null) return { ok: false, why: problem };
  const ops = supplied === undefined ? getRelativeDirOps() : supplied;
  if (ops === null) {
    return { ok: false, why: 'relative file operations are unavailable; run team on Bun or Node with --experimental-ffi' };
  }
  let rootFd: number | undefined;
  let folderFd: number | undefined;
  let tempFd: number | undefined;
  let temp: string | undefined;
  try {
    const start = realpathSync(resolve(place.root, place.cwd));
    const homeResolved = resolve(place.home);
    let homeReal = homeResolved;
    try { homeReal = realpathSync(homeResolved); } catch { /* synthetic home may not exist yet */ }
    if (start === homeResolved || start === homeReal
      || join(start, '.claude') === join(homeResolved, '.claude')
      || join(start, '.claude') === join(homeReal, '.claude')) {
      throw new Error('the seat start folder must never be the owner home directory');
    }

    rootFd = openSync(start, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const rootStat = fstatSync(rootFd);
    const guardStart = () => {
      const why = ownStartFolderProblem(place);
      if (why !== null || realpathSync(resolve(place.root, place.cwd)) !== start || !sameDirInode(rootStat, lstatSync(start))) {
        throw new Error(why ?? 'the seat start folder changed during settings placement');
      }
    };
    guardStart();

    let folder = ops.openat(rootFd, '.claude', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    if (folder.fd < 0 && folder.errno === systemConstants.errno.ENOENT) {
      const made = ops.mkdirat(rootFd, '.claude', 0o700);
      if (!made.ok && made.errno !== systemConstants.errno.EEXIST) {
        throw new Error('the seat .claude directory could not be created');
      }
      folder = ops.openat(rootFd, '.claude', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    }
    if (folder.fd < 0) throw new Error('the seat .claude directory is not a real owned directory');
    folderFd = folder.fd;
    const folderStat = fstatSync(folderFd);
    if (!folderStat.isDirectory() || !ownedByCurrentUser(folderStat) || (folderStat.mode & 0o077) !== 0) {
      throw new Error('the seat .claude directory is not a private owned directory');
    }

    const guardFolder = () => {
      guardStart();
      const now = ops.openat(rootFd!, '.claude', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (now.fd < 0) throw new Error('the seat .claude directory changed during settings placement');
      try {
        const st = fstatSync(now.fd);
        if (!sameDirInode(folderStat, st) || !ownedByCurrentUser(st) || (st.mode & 0o077) !== 0) {
          throw new Error('the seat .claude directory changed during settings placement');
        }
      } finally {
        closeSync(now.fd);
      }
    };
    guardFolder();

    const before = readSettingsAt(ops, folderFd);
    if (before !== null && !isManagedGrokSettings(before.text, settings)) {
      throw new Error('the seat .claude/settings.json is a foreign settings file; refusing to overwrite it');
    }

    if (before === null || before.text !== settings) {
      temp = `.settings.json.${randomBytes(12).toString('hex')}.tmp`;
      const opened = ops.openat(folderFd, temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      if (opened.fd < 0) throw new Error('the private seat settings temporary could not be opened');
      tempFd = opened.fd;
      fchmodSync(tempFd, 0o600);
      const bytes = Buffer.from(settings);
      let offset = 0;
      while (offset < bytes.length) {
        const count = writeSync(tempFd, bytes, offset, bytes.length - offset);
        if (count <= 0) throw new Error('writing the seat settings file made no progress');
        offset += count;
      }
      fsyncSync(tempFd);
      closeSync(tempFd);
      tempFd = undefined;

      guardFolder();
      const current = readSettingsAt(ops, folderFd);
      if ((before === null) !== (current === null)
        || (before !== null && current !== null && (!sameFile(before.stat, current.stat) || before.text !== current.text))) {
        throw new Error('the seat .claude/settings.json changed while the deny-by-default file was generated');
      }
      const moved = ops.renameatReplace(folderFd, temp, folderFd, 'settings.json');
      if (!moved.ok) throw new Error('the generated seat settings file could not be published');
      temp = undefined;
      guardFolder();
    }

    const published = readSettingsAt(ops, folderFd);
    if (published === null || published.text !== settings) {
      throw new Error('the published seat .claude/settings.json could not be verified');
    }
    const fileStat = published.stat;
    try { excludeLocally(start, ['.claude/settings.json']); } catch { /* non-git start folder */ }

    const check = (): string | null => {
      let checkRootFd: number | undefined;
      let checkFolderFd: number | undefined;
      try {
        const why = ownStartFolderProblem(place);
        if (why !== null) return `its deny-by-default settings folder is no longer valid: ${why}`;
        if (realpathSync(resolve(place.root, place.cwd)) !== start) {
          return 'its deny-by-default settings folder changed before launch';
        }
        checkRootFd = openSync(start, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        if (!sameDirInode(rootStat, fstatSync(checkRootFd))) {
          return 'its deny-by-default settings folder changed before launch';
        }
        const f = ops.openat(checkRootFd, '.claude', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        if (f.fd < 0) return 'its deny-by-default .claude directory changed before launch';
        checkFolderFd = f.fd;
        const fStat = fstatSync(checkFolderFd);
        if (!sameDirInode(folderStat, fStat) || !ownedByCurrentUser(fStat) || (fStat.mode & 0o077) !== 0) {
          return 'its deny-by-default .claude directory changed before launch';
        }
        const current = readSettingsAt(ops, checkFolderFd);
        if (current === null || !sameFile(fileStat, current.stat) || current.text !== settings) {
          return 'its deny-by-default settings file changed before launch';
        }
        return null;
      } catch (error) {
        return `its deny-by-default settings file could not be verified before launch: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        if (checkFolderFd !== undefined) closeSync(checkFolderFd);
        if (checkRootFd !== undefined) closeSync(checkRootFd);
      }
    };

    return { ok: true, path: join(start, '.claude', 'settings.json'), check };
  } catch (error) {
    return {
      ok: false,
      why: error instanceof Error ? error.message : 'the seat deny-by-default settings file could not be written',
    };
  } finally {
    if (tempFd !== undefined) closeSync(tempFd);
    if (temp !== undefined && folderFd !== undefined) ops.unlinkat(folderFd, temp);
    if (folderFd !== undefined) closeSync(folderFd);
    if (rootFd !== undefined) closeSync(rootFd);
  }
}
