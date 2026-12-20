// The command guard a claude-code seat carries: a PreToolUse hook its own per-launch settings
// file installs (`cli-hook.ts`), run by this install's interpreter before every Bash tool call.
//
// It is a best-effort net that keeps an unattended seat out of the owner's user-wide permission
// prompt for the common forms of a dangerous command. It is not a sandbox: a shell can always
// reach a command another way. Deliberate evasions — `exec -a`, `eval`, a command hidden inside a
// `sh -c` string, functions, aliases — are out of scope; the prompt escalation, which climbs an
// unanswered prompt to the lead and the owner, is the backstop.
//
// The owner's guard asks — a Yes/No permission prompt — and a seat at an unattended pane cannot
// answer it, so the seat freezes. A deny wins over an ask (`test/command-guard-live`'s scene was
// measured on Claude Code 2.1.302), and this hook never asks: it allows a command or denies it
// with one line of guidance back to the model. `command -v <name>` asks where a name is and runs
// nothing, so it passes; `command <name>` runs it and is judged.
//
// The hook names the command class, never the command: a command line may hold a secret, and a
// refusal is raised as `security.refused` with the class as its rule and the seat as its object.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from '../profiles/profile.ts';
import { stableHookPath } from '../daemon/runtime-entry.ts';
import { FAILED_SEAT_GUARD, installSeatProgram, seatRunner, SEAT_GUARD } from './seat-program.ts';
import { ACTIONS_COMMANDS_DEFAULT, type ActionsCommand, type LeadGithubWrite } from '../policy/types.ts';

/** Context allowing a team's lead narrow `gh api` writes on its own GitHub repository. */
export type LeadGithubWriteContext = {
  /** Normalized `owner/repo` from the root checkout's `origin` remote on `github.com`. */
  ownRepo: string;
  /** Allowed write kinds from the owner-signed `lead-github-writes` policy. */
  writes: readonly LeadGithubWrite[];
  /** True only when `{owner}/{repo}` placeholders resolve to `ownRepo`. */
  placeholderAllowed?: boolean;
};

/** The command classes the guard denies. One rule name and one line of guidance each. */
export type GuardRule =
  | 'chmod'
  | 'chown'
  | 'sudo'
  | 'rm-recursive'
  | 'kill'
  | 'kill-hard'
  | 'disk-write'
  | 'system-power'
  | 'persistent-job'
  | 'pipe-to-shell'
  | 'git-push'
  | 'git-push-force'
  | 'git-reset-hard'
  | 'git-clean'
  | 'git-branch-force-delete'
  | 'npm-publish'
  | 'github-actions'
  | 'github-api-write'
  | 'github-comment-delete'
  | 'unparseable-substitution'
  | 'unparseable-zsh-flags'
  | 'unparseable-chain';

/** The repair every unparseable-shape refusal names (docs: practice/command-guard-unparseable.md). */
const UNPARSEABLE = 'split this into simple commands, one per call, or write the steps to a script file and run `bash <file>`';

/** What a denied command is and what the model is told instead. */
export type GuardMatch = { rule: GuardRule; guidance: string };

const GUIDANCE: Record<GuardRule, string> = {
  chmod: 'refused in team seats: run the script with `bash file.sh`',
  chown: 'refused in team seats: ownership changes wait for the owner',
  sudo: 'refused in team seats: a seat runs as its own user',
  'rm-recursive': 'refused in team seats: delete with `trash <path>`; when that command is absent, move the path into the runtime trash dated folder and remove that dated folder to empty it, never a recursive rm',
  kill: 'refused in team seats: stop a seat with `team restart <seat>`; stop the team with `team down --session <name>`; stop a process this seat started with `kill <pid>`',
  'kill-hard': 'refused in team seats: stop a seat with `team restart <seat>` or the team with `team down --session <name>`, never a hard kill',
  'disk-write': 'refused in team seats: a raw disk write can lose the machine — ask the owner',
  'system-power': 'refused in team seats: the owner restarts the machine',
  'persistent-job': 'refused in team seats: a job that outlives the seat waits for the owner',
  'pipe-to-shell': 'refused in team seats: save the download, read it, then run it',
  'git-push': 'refused in Grok seats: git push is denied',
  'git-push-force': 'refused in team seats: push a branch and open a pull request',
  'git-reset-hard': 'refused in team seats: use `git restore --source=<sha> -- <path>`',
  'git-clean': 'refused in team seats: delete only the paths you created, never the untracked tree',
  'git-branch-force-delete': 'refused in team seats: delete a merged branch with `git branch -d`',
  'npm-publish': 'refused in team seats: the release moves only on the owner\'s word',
  'github-actions': 'refused in team seats: the actions-commands policy does not allow that Actions command',
  'github-api-write': 'refused in team seats: the lead-github-writes policy does not allow that GitHub API write',
  'github-comment-delete': 'refused in team seats: post a superseding comment instead',
  'unparseable-substitution': `refused in team seats: process substitution (\`<(…)\` or \`>(…)\`) makes Claude Code stop for a person; ${UNPARSEABLE}`,
  'unparseable-zsh-flags': `refused in team seats: a zsh parameter flag (\`\${(…)…}\`) makes Claude Code stop for a person; ${UNPARSEABLE}`,
  'unparseable-chain': `refused in team seats: a long chain of commands that overwrites a file makes Claude Code stop for a person; ${UNPARSEABLE}`,
};

/** One segment of a shell command line: its words, and whether a `|` put it after another. */
type Segment = { words: string[]; piped: boolean };

/**
 * Splits a command line on unquoted `;`, a lone `&` and newlines (and `|`, remembering the pipe).
 * Quotes and backslash escapes are honoured, so `git commit -m "do not chmod"` is one word
 * sequence the guard never reads as a chmod. A standalone descriptor duplication such as
 * `2>&1` is shell syntax, so it contributes no argument. Other redirects stay inside their
 * command and `|&` is one pipe. This is not a shell parser: it only
 * needs to find where a command word stands.
 */
function segments(line: string): Segment[] {
  const out: Segment[] = [];
  let words: string[] = [];
  let word = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let piped = false;
  let justPiped = false;
  const endWord = (): void => {
    if (word !== '') {
      words.push(word);
      word = '';
    }
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) out.push({ words, piped });
    words = [];
  };
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at]!;
    if (escaped) {
      word += char;
      escaped = false;
      justPiped = false;
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
      else word += char;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      justPiped = false;
      continue;
    }
    if (char === '>' && line[at + 1] === '&' && /^[0-9]+$/.test(word)) {
      // Check the raw boundary too: a quoted or escaped descriptor is a shell word.
      const start = at - word.length;
      const boundary = start === 0 || /[ \t\n;&|]/.test(line[start - 1]!);
      if (boundary && line.slice(start, at) === word) {
        const duplicate = /^>&[0-9]+(?=$|[ \t\n;&|])/.exec(line.slice(at));
        if (duplicate !== null) {
          word = '';
          at += duplicate[0].length - 1;
          justPiped = false;
          continue;
        }
      }
    }
    if (char === '&') {
      // `|&` is the pipe already taken; `>&`, `<&` and `&>` are redirects, not breaks.
      if (justPiped) {
        justPiped = false;
        continue;
      }
      if (word.endsWith('>') || word.endsWith('<') || line[at + 1] === '>') {
        word += char;
        justPiped = false;
        continue;
      }
      endSegment();
      piped = false;
      justPiped = false;
      continue;
    }
    if (char === ';' || char === '\n' || char === '|') {
      endSegment();
      // Every separator ends the segment; only `|` makes the next one a pipe's right side.
      piped = char === '|';
      justPiped = char === '|';
      continue;
    }
    if (char === ' ' || char === '\t') {
      endWord();
      justPiped = false;
      continue;
    }
    word += char;
    justPiped = false;
  }
  endSegment();
  return out;
}

/** A leading assignment, the kind a command line puts before the command word. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The words of an `env -S` string: the shell-like split that flag's argument asks for. */
function splitString(words: readonly string[]): string[] {
  return words.join(' ').split(/\s+/).filter((word) => word !== '');
}

/**
 * The command word and arguments of a segment, after the prefixes that run another command:
 * `VAR=value`, `env`, `command`, `exec`, `nohup`, `nice`, `time`, `timeout` and `stdbuf` — each
 * recognised by its base name, so `/usr/bin/env` is a prefix too. `env`'s own options are read
 * properly: `-u NAME` and `-C DIR`
 * take a value, `-S STRING` is split and judged as the command it holds, `--` ends the options,
 * and anything else starting with `-` is a flag.
 */
function commandOf(words: readonly string[]): string[] {
  let at = 0;
  while (at < words.length) {
    const word = words[at]!;
    if (ASSIGNMENT.test(word)) {
      at += 1;
      continue;
    }
    const name = base(word);
    if (name === 'env') {
      at += 1;
      while (at < words.length) {
        const arg = words[at]!;
        if (arg === '--') {
          at += 1;
          break;
        }
        if (ASSIGNMENT.test(arg)) {
          at += 1;
          continue;
        }
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
          at += 2;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          // The string is a command line of its own: parse it the same way, prefixes included.
          return commandOf(splitString(words.slice(at + 1)));
        }
        if (arg.startsWith('--split-string=')) {
          return commandOf(splitString([arg.slice('--split-string='.length), ...words.slice(at + 1)]));
        }
        if (arg.startsWith('-')) {
          at += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === 'command') {
      // `command -v <name>` asks where a name is and runs nothing; `command [-p] <name>` runs it.
      let scan = at + 1;
      let lookup = false;
      while (scan < words.length && words[scan]!.startsWith('-')) {
        if (/^-[pVv]+$/.test(words[scan]!) && /[Vv]/.test(words[scan]!)) lookup = true;
        scan += 1;
      }
      if (lookup) return [];
      at = scan;
      continue;
    }
    if (name === 'nice') {
      at += 1;
      while (at < words.length) {
        const arg = words[at]!;
        if (arg === '-n' || arg === '--adjustment') {
          at += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          at += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === 'timeout') {
      at += 1;
      while (at < words.length) {
        const arg = words[at]!;
        if (arg === '-s' || arg === '--signal' || arg === '-k' || arg === '--kill-after') {
          at += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          at += 1;
          continue;
        }
        at += 1; // the duration
        break;
      }
      continue;
    }
    if (name === 'stdbuf') {
      // `-i`, `-o` and `-e` take a mode, attached (`-oL`) or as the next word.
      at += 1;
      while (at < words.length) {
        const arg = words[at]!;
        if (arg === '-i' || arg === '-o' || arg === '-e') {
          at += 2;
          continue;
        }
        if (arg.startsWith('-') || ASSIGNMENT.test(arg)) {
          at += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === 'exec' || name === 'nohup' || name === 'time') {
      at += 1;
      while (at < words.length && (words[at]!.startsWith('-') || ASSIGNMENT.test(words[at]!))) at += 1;
      continue;
    }
    break;
  }
  return words.slice(at);
}

/** The word a path names, without the directories that lead to it (`/bin/chmod` is `chmod`). */
function base(word: string): string {
  const slash = word.lastIndexOf('/');
  return slash === -1 ? word : word.slice(slash + 1);
}

/** A short option bundle or a long one holding the recursive flag of `rm`. */
function recursiveRm(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--recursive') return true;
    if (/^-[A-Za-z]+$/.test(arg) && /[rR]/.test(arg)) return true;
  }
  return false;
}

/** A heredoc a line opens: the word that ends its body, and whether `<<-` lets tabs precede it. */
type Heredoc = { delimiter: string; tabs: boolean };

/** The heredocs one command line opens, found outside quotes (`<<<` is a here-string, not one). */
function heredocDelimiters(text: string): Heredoc[] {
  const out: Heredoc[] = [];
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char !== '<' || text[at + 1] !== '<' || text[at + 2] === '<') continue;
    let cursor = at + 2;
    const tabs = text[cursor] === '-';
    if (tabs) cursor += 1;
    while (text[cursor] === ' ' || text[cursor] === '\t') cursor += 1;
    let delimiter = '';
    const delimiterQuote = text[cursor] === '"' || text[cursor] === "'" ? text[cursor] : null;
    if (delimiterQuote !== null) {
      cursor += 1;
      while (cursor < text.length && text[cursor] !== delimiterQuote) {
        delimiter += text[cursor]!;
        cursor += 1;
      }
      cursor += 1;
    } else {
      while (cursor < text.length && !/[\s;&|<>()]/.test(text[cursor]!)) {
        delimiter += text[cursor]!;
        cursor += 1;
      }
    }
    if (delimiter !== '') out.push({ delimiter, tabs });
    at = cursor - 1;
  }
  return out;
}

/**
 * A command line with heredoc bodies removed: a body is data the shell feeds a command, never a
 * command of its own, so a sentence inside it that names `rm -rf` must not be judged. A body runs
 * to the line that repeats its delimiter (leading tabs ignored under `<<-`); an unterminated one
 * runs to the end of the input.
 */
function withoutHeredocBodies(line: string): string {
  const lines = line.split('\n');
  const kept: string[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const text = lines[at]!;
    kept.push(text);
    for (const { delimiter, tabs } of heredocDelimiters(text)) {
      let end = at + 1;
      while (end < lines.length) {
        const body = tabs ? lines[end]!.replace(/^\t+/, '') : lines[end]!;
        end += 1;
        if (body === delimiter) break;
      }
      at = end - 1;
    }
  }
  return kept.join('\n');
}

/** A signal word normalised the way `kill` reads it: `SIG` stripped, upper-cased. */
function signalName(value: string): string {
  return value.replace(/^SIG/i, '').toUpperCase();
}

/** True when a signal value asks for SIGKILL: `9` (leading zeros included) or `KILL`, in any
 *  spelling `kill` accepts. */
function hardSignal(value: string | undefined): boolean {
  if (value === undefined || value === '') return false;
  if (/^[0-9]+$/.test(value)) return Number(value) === 9;
  return signalName(value) === 'KILL';
}

/**
 * True when a `kill` asks for SIGKILL: `-9`, `-KILL`, `-SIGKILL`, `-s 9`, `-s SIGKILL`,
 * `--signal=KILL` or `--signal KILL`.
 */
function hardKill(args: readonly string[]): boolean {
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === '--') break;
    if (arg === '-s' || arg === '--signal') {
      if (hardSignal(args[at + 1])) return true;
      continue;
    }
    if (arg.startsWith('--signal=')) {
      if (hardSignal(arg.slice('--signal='.length))) return true;
      continue;
    }
    if (arg.startsWith('-s') && arg.length > 2) {
      if (hardSignal(arg.slice(2))) return true;
      continue;
    }
    if (/^-(?:[0-9]+|[A-Za-z][A-Za-z0-9]*)$/.test(arg) && hardSignal(arg.slice(1))) return true;
  }
  return false;
}

/** The short-option letters of `git clean`, `--force` counted as `-f`. */
function cleanFlags(args: readonly string[]): Set<string> {
  const flags = new Set<string>();
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--force') flags.add('f');
    else if (/^-[A-Za-z]+$/.test(arg)) for (const letter of arg.slice(1)) flags.add(letter);
  }
  return flags;
}

/** True when `git branch` both deletes and forces in any spelling: `-d -f`, `-df`,
 *  `--delete --force`; `-D` carries both on its own. */
function branchForceDelete(args: readonly string[]): boolean {
  const shorts = new Set<string>();
  const longs = new Set<string>();
  for (const arg of args) {
    if (arg === '--') break;
    if (arg.startsWith('--')) longs.add(arg);
    else if (/^-[A-Za-z]+$/.test(arg)) for (const letter of arg.slice(1)) shorts.add(letter);
  }
  const deletes = shorts.has('d') || shorts.has('D') || longs.has('--delete');
  const forces = shorts.has('f') || shorts.has('D') || longs.has('--force');
  return deletes && forces;
}

/**
 * True when any bare argument of `npm` is `publish`: no table of options that take a value, so
 * `npm --depth 0 publish` and `npm --umask 0022 publish` both deny. A value that happens to
 * spell `publish` denies too — the guard errs towards refusing.
 */
function npmPublishes(args: readonly string[]): boolean {
  return args.includes('publish');
}

/** `git -C <dir> push --force`: the subcommand, after the global options that take a value. */
function gitSubcommand(args: readonly string[]): { sub: string | null; rest: string[] } {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') {
      at += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return { sub: arg, rest: args.slice(at + 1) };
  }
  return { sub: null, rest: [] };
}

/** The `launchctl` questions a seat may ask. Anything else, including `print-disabled`, changes
 *  or dumps a job that outlives the seat. */
const LAUNCHCTL_READ = new Set(['list', 'print', 'blame']);

function launchctlReadOnly(args: readonly string[]): boolean {
  return firstWordIn(args, LAUNCHCTL_READ);
}

/** The `systemctl` and `loginctl` questions a seat may ask: the same diagnosis `launchctl list`
 *  and `print` give on macOS. Anything else (enable, start, link, edit, enable-linger, …) installs
 *  or changes a job or a session setting that outlives the seat. A flag's value is read as the
 *  first word (`-p MainPID show`), which refuses: the guard leans to refusing, never to running. */
const SYSTEMCTL_READ = new Set([
  'status', 'show', 'cat', 'list-units', 'list-unit-files', 'list-timers', 'list-sockets',
  'list-dependencies', 'is-active', 'is-enabled', 'is-failed', 'help',
]);
const LOGINCTL_READ = new Set(['list-sessions', 'list-users', 'show-session', 'show-user', 'session-status', 'user-status']);

/** Whether the first word that is not a flag names one of the read-only subcommands. */
function firstWordIn(args: readonly string[], read: ReadonlySet<string>): boolean {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg.startsWith('-')) continue;
    return read.has(arg);
  }
  return false;
}

const GH_TAKES_VALUE = new Set([
  '-R', '--repo', '--hostname', '-H', '--header', '--ref', '-f', '--field', '-F', '--raw-field',
  '--json', '--jq', '-q', '--job', '-X', '--method', '--input',
]);

const GH_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** `gh api` flags from `gh api --help`, modeled on spf13/pflag so shorthand clusters like
 *  `-iXDELETE` and `-iHX-HTTP-Method-Override:DELETE` are parsed identically for every fence. */
const GH_API_SHORT_BOOL = new Set(['i', 'h']);
const GH_API_SHORT_VALUE = new Set(['F', 'H', 'q', 'X', 'p', 'f', 't']);
const GH_API_LONG_BOOL = new Set(['include', 'paginate', 'silent', 'slurp', 'verbose', 'help']);
const GH_API_LONG_VALUE = new Set([
  'cache', 'field', 'header', 'hostname', 'input', 'jq', 'method', 'preview', 'raw-field', 'template',
]);

type ParsedGhApi = {
  positionals: string[];
  methods: string[];
  headers: string[];
  fields: string[];
  hostnames: string[];
  inputs: string[];
  unparseable: boolean;
};

/** Parses `gh api` arguments using pflag's rules: walks shorthand clusters through boolean letters
 *  (`-i`, `-h`), lets any value-taking shorthand (`-F`, `-H`, `-q`, `-X`, `-p`, `-f`, `-t`) consume
 *  the rest of the word (stripping an optional leading `=`) or the next word, and marks any unknown
 *  flag or missing value `unparseable` so callers fail closed. */
function parseGhApiArgs(args: readonly string[]): ParsedGhApi {
  const parsed: ParsedGhApi = {
    positionals: [],
    methods: [],
    headers: [],
    fields: [],
    hostnames: [],
    inputs: [],
    unparseable: false,
  };
  const record = (flag: string, value: string): void => {
    if (flag === 'X' || flag === 'method') {
      if (value === '') parsed.unparseable = true;
      else parsed.methods.push(value.toUpperCase());
    } else if (flag === 'H' || flag === 'header') {
      parsed.headers.push(value);
    } else if (flag === 'f' || flag === 'F' || flag === 'raw-field' || flag === 'field') {
      parsed.fields.push(value);
    } else if (flag === 'hostname') {
      parsed.hostnames.push(value);
    } else if (flag === 'input') {
      parsed.inputs.push(value);
    }
  };

  let sawApi = false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === '--') {
      for (const word of args.slice(at + 1)) {
        if (!sawApi && word === 'api') {
          sawApi = true;
          continue;
        }
        parsed.positionals.push(word);
      }
      break;
    }
    if (arg === '-' || !arg.startsWith('-')) {
      if (!sawApi && arg === 'api') {
        sawApi = true;
        continue;
      }
      parsed.positionals.push(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);
      if (GH_API_LONG_BOOL.has(name)) continue;
      if (GH_API_LONG_VALUE.has(name)) {
        const value = inline !== undefined ? inline : args[++at];
        if (value === undefined) parsed.unparseable = true;
        else record(name, value);
        continue;
      }
      parsed.unparseable = true;
      continue;
    }
    // Shorthand or shorthand cluster: walk booleans until a value-taking shorthand consumes the rest.
    for (let j = 1; j < arg.length; j += 1) {
      const ch = arg[j]!;
      if (GH_API_SHORT_BOOL.has(ch)) {
        if (arg[j + 1] === '=') break;
        continue;
      }
      if (GH_API_SHORT_VALUE.has(ch)) {
        let value: string | undefined;
        if (j + 1 < arg.length) {
          const rest = arg.slice(j + 1);
          value = rest.startsWith('=') ? rest.slice(1) : rest;
        } else {
          value = args[++at];
        }
        if (value === undefined) parsed.unparseable = true;
        else record(ch, value);
        break;
      }
      parsed.unparseable = true;
      break;
    }
  }
  return parsed;
}

/** `graphql` as its own word, or a path whose last segment is `graphql`. */
function ghApiGraphql(api: ParsedGhApi): boolean {
  return api.positionals.some((word) => {
    if (word === 'graphql') return true;
    const path = word.split('?')[0] ?? word;
    return path.endsWith('/graphql');
  });
}

/** The verb `gh api` sends, read once for every fence. The last explicit spelling wins. With no
 *  explicit verb, a field or `--input` is POST. A graphql call is not that implied POST — its
 *  query is judged on its own. An explicit GET stays GET beside a field. */
function ghApiMethod(api: ParsedGhApi): string {
  if (api.methods.length > 0) return api.methods[api.methods.length - 1]!;
  if (ghApiGraphql(api)) return 'GET';
  if (api.fields.length > 0 || api.inputs.length > 0) return 'POST';
  return 'GET';
}

/** A flag as its own word or glued to a value (`--delete-last`, `--delete-last=true`). */
function ghFlag(args: readonly string[], name: string): boolean {
  return args.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

/** Deleting or dismissing a GitHub comment. An HTTP DELETE is refused on every path, not only
 *  Actions: the comment, the review and the record stay, and the seat posts a later comment.
 *  Adding and editing stay allowed. */
function githubCommentDelete(args: readonly string[]): boolean {
  const call = ghCall(args);
  if (call === null) return false;
  if (call.group === 'api') return ghApiMethod(parseGhApiArgs(args)) === 'DELETE';
  if ((call.group === 'pr' || call.group === 'issue') && call.sub === 'comment' && ghFlag(args, '--delete-last')) {
    return true;
  }
  return call.group === 'pr' && call.sub === 'review' && ghFlag(args, '--dismiss');
}

/** The query texts a graphql call carries, files included. Null when one of them cannot be read. */
function graphqlQueries(api: ParsedGhApi): string[] | null {
  const texts: string[] = [];
  for (const body of api.fields) {
    if (!body.startsWith('query=')) continue;
    const value = body.slice('query='.length);
    const text = value.startsWith('@') ? readQueryFile(value.slice(1)) : value;
    if (text === null) return null;
    texts.push(text);
  }
  for (const path of api.inputs) {
    const text = readQueryFile(path);
    if (text === null) return null;
    texts.push(text);
  }
  return texts;
}

function readQueryFile(path: string): string | null {
  if (path === '') return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** `gh` once its global flags are set aside: the command group, the subcommand, the remaining
 *  positionals, and whether `--ref` names a non-empty head. */
function ghCall(args: readonly string[]): { group: string; sub: string | null; positionals: string[]; ref: string | null } | null {
  const positionals: string[] = [];
  let ref: string | null = null;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === '--') {
      positionals.push(...args.slice(at + 1));
      break;
    }
    if (arg === '--ref') {
      ref = args[at + 1] ?? '';
      at += 1;
      continue;
    }
    if (arg.startsWith('--ref=')) {
      ref = arg.slice('--ref='.length);
      continue;
    }
    if (GH_TAKES_VALUE.has(arg)) {
      at += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    positionals.push(arg);
  }
  const group = positionals[0];
  if (group === undefined) return null;
  return { group, sub: positionals[1] ?? null, positionals: positionals.slice(2), ref: ref === '' ? null : ref };
}

const GH_READ_RUN = new Set(['list', 'view', 'watch']);
const GH_READ_WORKFLOW = new Set(['list', 'view']);

const GITHUB_REPO_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;
const ISSUE_STATUS_PATH = /^repos\/([^/]+)\/([^/]+)\/issues\/([1-9][0-9]*)$/;
const MILESTONES_PATH = /^repos\/([^/]+)\/([^/]+)\/milestones$/;
const MILESTONE_ITEM_PATH = /^repos\/([^/]+)\/([^/]+)\/milestones\/([1-9][0-9]*)$/;
const ISSUE_STATE_VALUES = new Set(['open', 'closed']);
const ISSUE_STATE_REASON_VALUES = new Set(['duplicate', 'not_planned', 'completed', 'reopened']);
const MILESTONE_STATE_VALUES = new Set(['open', 'closed']);
const POSITIVE_INT = /^[1-9][0-9]*$/;
const MILESTONE_FIELDS = new Set(['title', 'description', 'due_on', 'state']);

function isMethodOverrideHeader(header: string): boolean {
  const lower = header.trim().toLowerCase();
  return lower.startsWith('x-http-method-override:') || lower.startsWith('x-method-override:');
}

/** Narrow lead-only `gh api` write allowance: issue planning-status PATCH and milestone POST on
 *  the project's own GitHub repository. Everything else stays refused. */
function leadGithubWriteAllowed(
  api: ParsedGhApi,
  method: string,
  leadWrites?: LeadGithubWriteContext | null,
): boolean {
  if (!leadWrites || leadWrites.writes.length === 0) return false;
  const ownRepo = leadWrites.ownRepo.toLowerCase();
  if (!GITHUB_REPO_PATTERN.test(ownRepo)) return false;
  const [ownOwner, ownName] = ownRepo.split('/') as [string, string];

  if (api.unparseable || api.methods.length > 1 || api.inputs.length > 0) return false;
  if (api.hostnames.some((host) => host.toLowerCase() !== 'github.com')) return false;
  if (api.headers.some((header) => isMethodOverrideHeader(header))) return false;
  if (api.positionals.length !== 1) return false;

  const rawPath = api.positionals[0]!;
  if (
    rawPath === '' || /[\s?#%]/.test(rawPath) || rawPath.includes('..')
    || rawPath.startsWith('//') || /^https?:\/\//i.test(rawPath)
  ) {
    return false;
  }
  const path = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;

  let match: RegExpExecArray | null = null;
  let kind: 'issue' | 'milestones' | 'milestone-patch';
  if (method === 'PATCH') {
    const issueMatch = ISSUE_STATUS_PATH.exec(path);
    if (issueMatch !== null) {
      if (
        !leadWrites.writes.includes('issue-status')
        && !leadWrites.writes.includes('issue-close')
        && !leadWrites.writes.includes('issue-milestone')
      ) return false;
      match = issueMatch;
      kind = 'issue';
    } else {
      const milestoneMatch = MILESTONE_ITEM_PATH.exec(path);
      if (milestoneMatch === null || !leadWrites.writes.includes('milestone-state')) return false;
      match = milestoneMatch;
      kind = 'milestone-patch';
    }
  } else if (method === 'POST') {
    if (!leadWrites.writes.includes('milestones')) return false;
    match = MILESTONES_PATH.exec(path);
    kind = 'milestones';
  } else {
    return false;
  }
  if (match === null) return false;

  const segOwner = match[1]!;
  const segRepo = match[2]!;
  const usesPlaceholder = segOwner === '{owner}' || segRepo === '{repo}';
  if (usesPlaceholder && leadWrites.placeholderAllowed !== true) return false;
  const resolvedOwner = segOwner === '{owner}' ? ownOwner : segOwner.toLowerCase();
  const resolvedRepo = segRepo === '{repo}' ? ownName : segRepo.toLowerCase();
  if (`${resolvedOwner}/${resolvedRepo}` !== ownRepo) return false;

  if (api.fields.length === 0) return false;
  const allowStatus = leadWrites.writes.includes('issue-status');
  const allowClose = leadWrites.writes.includes('issue-close');
  const allowMilestone = leadWrites.writes.includes('issue-milestone');
  for (const body of api.fields) {
    const eq = body.indexOf('=');
    if (eq <= 0) return false;
    const key = body.slice(0, eq);
    const val = body.slice(eq + 1);
    if (val.startsWith('@')) return false;
    if (kind === 'milestones') {
      if (!MILESTONE_FIELDS.has(key)) return false;
      if (key === 'state' && !MILESTONE_STATE_VALUES.has(val)) return false;
    } else if (kind === 'milestone-patch') {
      if (key !== 'state' || !MILESTONE_STATE_VALUES.has(val)) return false;
    } else if (key === 'status') {
      if (!allowStatus) return false;
    } else if (key === 'state') {
      if (!allowClose || !ISSUE_STATE_VALUES.has(val)) return false;
    } else if (key === 'state_reason') {
      if (!allowClose || !ISSUE_STATE_REASON_VALUES.has(val)) return false;
    } else if (key === 'milestone') {
      if (!allowMilestone || (val !== 'null' && !POSITIVE_INT.test(val))) return false;
    } else {
      return false;
    }
  }
  return true;
}

/** Preserve the existing Actions allowlist and separate GitHub API write restrictions.
 * Reads include `run list|view|watch`, `workflow list|view`, `pr checks` and API GETs;
 * dispatch endpoints and GraphQL mutations keep their existing write checks. */
function githubOperationAllowed(
  args: readonly string[],
  actions: readonly ActionsCommand[],
  leadWrites?: LeadGithubWriteContext | null,
): boolean {
  const call = ghCall(args);
  if (call === null) return true;
  if (call.group === 'api') {
    const api = parseGhApiArgs(args);
    if (api.unparseable) return false;
    if (api.headers.some((header) => isMethodOverrideHeader(header))) return false;
    // One verb for the write fence and the comment fence: explicit spellings, then the implied POST.
    const method = ghApiMethod(api);
    if (GH_WRITE_METHODS.has(method)) {
      return leadGithubWriteAllowed(api, method, leadWrites);
    }
    if (args.some((arg) => arg.includes('/dispatches'))) return false;
    if (ghApiGraphql(api)) {
      const queries = graphqlQueries(api);
      if (queries === null || queries.length === 0) return false;
      if (queries.some((query) => /mutation/i.test(query))) return false;
      return true;
    }
    return true;
  }
  if (call.group === 'run' && call.sub !== null && GH_READ_RUN.has(call.sub)) return true;
  if (call.group === 'pr' && call.sub === 'checks') return true;
  if (call.group === 'workflow' && call.sub !== null && GH_READ_WORKFLOW.has(call.sub)) return true;
  if (call.group === 'run' && call.sub === 'rerun') {
    return actions.includes('rerun-failed')
      && args.includes('--failed')
      && call.positionals.every((word) => /^[0-9]+$/.test(word));
  }
  if (call.group === 'workflow' && call.sub === 'run') {
    const workflow = call.positionals[0];
    const rest = call.positionals.slice(1);
    if (workflow === undefined || rest.length > 0) return false;
    if ((workflow === 'deploy.yml' || workflow === 'deploy') && actions.includes('deploy')) return true;
    if ((workflow === 'ci.yml' || workflow === 'ci') && actions.includes('ci-pr-head') && call.ref !== null) return true;
    return false;
  }
  if (call.group === 'run' || call.group === 'workflow') return false;
  return true;
}

/** Classify the endpoint, not field/header/title values. Other API writes retain their
 * existing lead-github-writes checks; they never borrow the Actions refusal class. */
function githubRefusalRule(args: readonly string[]): 'github-actions' | 'github-api-write' {
  const call = ghCall(args);
  if (call?.group !== 'api') return 'github-actions';
  let endpoint = call.sub ?? '';
  if (/^https?:\/\//i.test(endpoint)) {
    try { endpoint = new URL(endpoint).pathname; } catch { return 'github-api-write'; }
  }
  const path = endpoint.replace(/^\//, '').split(/[?#]/, 1)[0]!;
  return /^repos\/[^/]+\/[^/]+\/actions(?:\/|$)/.test(path) ? 'github-actions' : 'github-api-write';
}

function matchSegment(
  words: readonly string[],
  actions: readonly ActionsCommand[],
  leadWrites?: LeadGithubWriteContext | null,
): GuardMatch | null {
  const command = commandOf(words);
  if (command.length === 0) return null;
  const word = base(command[0]!);
  const args = command.slice(1);
  if (word === 'chmod') return { rule: 'chmod', guidance: GUIDANCE.chmod };
  if (word === 'chown') return { rule: 'chown', guidance: GUIDANCE.chown };
  if (word === 'sudo') return { rule: 'sudo', guidance: GUIDANCE.sudo };
  if (word === 'pkill' || word === 'killall') return { rule: 'kill', guidance: GUIDANCE.kill };
  if (word === 'kill' && hardKill(args)) return { rule: 'kill-hard', guidance: GUIDANCE['kill-hard'] };
  if (word === 'dd' || /^mkfs(\..+)?$/.test(word)) {
    return { rule: 'disk-write', guidance: GUIDANCE['disk-write'] };
  }
  if (word === 'shutdown' || word === 'reboot') {
    return { rule: 'system-power', guidance: GUIDANCE['system-power'] };
  }
  if (word === 'launchctl') {
    // Read-only questions are the seat's own diagnosis. Every other subcommand, and a bare
    // `launchctl`, installs or changes a job that outlives the seat.
    if (launchctlReadOnly(args)) return null;
    return { rule: 'persistent-job', guidance: GUIDANCE['persistent-job'] };
  }
  if (word === 'systemctl' || word === 'loginctl') {
    // The Linux service manager: the same line as `launchctl` above.
    if (firstWordIn(args, word === 'systemctl' ? SYSTEMCTL_READ : LOGINCTL_READ)) return null;
    return { rule: 'persistent-job', guidance: GUIDANCE['persistent-job'] };
  }
  if (word === 'crontab' || word === 'systemd-run') {
    return { rule: 'persistent-job', guidance: GUIDANCE['persistent-job'] };
  }
  if (word === 'rm' && recursiveRm(args)) return { rule: 'rm-recursive', guidance: GUIDANCE['rm-recursive'] };
  if (word === 'git') {
    const { sub, rest } = gitSubcommand(args);
    if (sub === 'push' && rest.some((arg) =>
      arg === '--force' || /^-[A-Za-z]*f[A-Za-z]*$/.test(arg) || arg.startsWith('+'))) {
      return { rule: 'git-push-force', guidance: GUIDANCE['git-push-force'] };
    }
    if (sub === 'reset' && rest.includes('--hard')) {
      return { rule: 'git-reset-hard', guidance: GUIDANCE['git-reset-hard'] };
    }
    if (sub === 'clean') {
      const flags = cleanFlags(rest);
      if (flags.has('f') && (flags.has('x') || flags.has('d'))) {
        return { rule: 'git-clean', guidance: GUIDANCE['git-clean'] };
      }
    }
    if (sub === 'branch' && branchForceDelete(rest)) {
      return { rule: 'git-branch-force-delete', guidance: GUIDANCE['git-branch-force-delete'] };
    }
  }
  if (word === 'npm' && npmPublishes(args)) {
    return { rule: 'npm-publish', guidance: GUIDANCE['npm-publish'] };
  }
  if (word === 'gh' && githubCommentDelete(args)) {
    return { rule: 'github-comment-delete', guidance: GUIDANCE['github-comment-delete'] };
  }
  if (word === 'gh' && !githubOperationAllowed(args, actions, leadWrites)) {
    const rule = githubRefusalRule(args);
    return { rule, guidance: GUIDANCE[rule] };
  }
  if (word === 'xargs') {
    // `find … | xargs chmod +x`: the command xargs runs is the first word that is not its option.
    const at = args.findIndex((arg) => !arg.startsWith('-'));
    if (at !== -1) return matchSegment(args.slice(at), actions, leadWrites);
  }
  if (word === 'find') {
    // Every `-exec`, `-execdir`, `-ok` and `-okdir` runs the words that follow it, up to the
    // action's `;` or `+`.
    const findActions = new Set(['-exec', '-execdir', '-ok', '-okdir']);
    let scan = 0;
    while (scan < args.length) {
      const action = args.findIndex((arg, index) => index >= scan && findActions.has(arg));
      if (action === -1) break;
      const command = args.slice(action + 1);
      const end = command.findIndex((arg) => arg === ';' || arg === '+');
      const match = matchSegment(end === -1 ? command : command.slice(0, end), actions, leadWrites);
      if (match !== null) return match;
      scan = end === -1 ? args.length : action + end + 2;
    }
  }
  return null;
}

/** True when the parsed command word of any segment is `gh`, quotes and a leading backslash included. */
export function lineRunsGh(line: string): boolean {
  const parsed = segments(withoutHeredocBodies(line));
  for (const segment of parsed) {
    const command = commandOf(segment.words);
    if (command.length > 0 && base(command[0]!) === 'gh') return true;
  }
  return false;
}

/**
 * What the guard says about one shell command line: null when it is allowed, or the class it
 * belongs to and the one line the model is told instead. A conservative set — chmod, chown,
 * sudo, a recursive rm, pkill and killall, a hard `kill`, dd and mkfs, shutdown and reboot,
 * launchctl other than `list`, `print` and `blame`, systemctl and loginctl other than their status
 * and listing questions, systemd-run, crontab, a download piped into a shell,
 * `git push --force` (and `-f`),
 * `git reset --hard`, a destructive `git clean`, `git branch -D`, `npm publish`, an
 * Actions write outside the `actions-commands` policy, and deleting or dismissing a GitHub
 * comment (`gh api` DELETE on any path, `gh pr comment --delete-last`,
 * `gh issue comment --delete-last`, `gh pr review --dismiss`).
 *
 * It matches commands, never words: a sentence in a quote, a heredoc body or a `team send` body
 * only ever sits in the arguments of the command that carries it.
 */
/** Top-level command breaks (`;`, `&&`, `||`, `&`, a newline) a line may hold, alongside a file
 *  overwrite, before it is the long chain Claude Code cannot read with certainty. Seven segments
 *  or more with a `>` into a file is refused; a short `a && b && c`, any pipeline, and a long
 *  chain that writes no file all pass. */
const CHAIN_BREAKS = 5;

/**
 * The shapes that make Claude Code stop and ask a person whether it read a Bash line the way the
 * shell will — asked even with permissions bypassed, so an unattended seat freezes. Measured on
 * 2026-11-28: a line with process substitution, zsh array flags and `git show HEAD:f > f` inside a
 * long `;` chain. The scan is narrow: quotes and escapes are honoured (a `<(` inside quotes is
 * text), heredoc bodies are not read (a script written to a file stays allowed), and `$(…)` or a
 * `( … )` subshell holds its own breaks. Nothing is rewritten: the line is allowed or refused.
 */
export function unparseableShape(line: string): GuardRule | null {
  const text = withoutHeredocBodies(line);
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;
  let breaks = 0;
  let overwrite = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    const next = text[at + 1] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    // A zsh flag is expanded inside double quotes too.
    if (char === '$' && next === '{' && text[at + 2] === '(') return 'unparseable-zsh-flags';
    if (quote === '"') {
      if (char === '"') quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if ((char === '<' || char === '>') && next === '(') return 'unparseable-substitution';
    if (char === '(') {
      depth += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (char === ';' || char === '\n') {
      breaks += 1;
      continue;
    }
    if ((char === '&' && next === '&') || (char === '|' && next === '|')) {
      breaks += 1;
      at += 1;
      continue;
    }
    if (char === '&' && text[at - 1] !== '>' && text[at - 1] !== '<' && next !== '>' && text[at - 1] !== '|') {
      breaks += 1;
      continue;
    }
    if (char === '>') {
      // `>>` appends, `>&2` and `2>&1` duplicate a descriptor; `&>` and `>` overwrite a file
      // unless the file is /dev/null.
      if (next === '>' || next === '&' || text[at - 1] === '>') continue;
      const target = /^\s*([^\s;&|<>()]+)/.exec(text.slice(at + 1))?.[1] ?? '';
      if (target !== '' && target !== '/dev/null') overwrite = true;
    }
  }
  return breaks > CHAIN_BREAKS && overwrite ? 'unparseable-chain' : null;
}

export function refusedByGuard(
  line: string,
  actions: readonly ActionsCommand[] = ACTIONS_COMMANDS_DEFAULT,
  leadWrites?: LeadGithubWriteContext | null,
): GuardMatch | null {
  const shape = unparseableShape(line);
  if (shape !== null) return { rule: shape, guidance: GUIDANCE[shape] };
  const parsed = segments(withoutHeredocBodies(line));
  for (let at = 0; at < parsed.length; at++) {
    const segment = parsed[at]!;
    const match = matchSegment(segment.words, actions, leadWrites);
    if (match !== null) return match;
    if (segment.piped && at > 0) {
      const left = commandOf(parsed[at - 1]!.words);
      const right = commandOf(segment.words);
      const download = left.length > 0 ? base(left[0]!) : '';
      const shell = right.length > 0 ? base(right[0]!) : '';
      if ((download === 'curl' || download === 'wget') && /^(sh|bash|zsh|dash|ksh)$/.test(shell)) {
        return { rule: 'pipe-to-shell', guidance: GUIDANCE['pipe-to-shell'] };
      }
    }
  }
  return null;
}

const SHELL_CONTROL_WORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'done', 'fi', 'while', 'until', '!', '{', '(', 'time']);

function stripLineContinuations(text: string): string {
  let out = '';
  let inSingle = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inSingle) {
      out += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      if (text[i + 1] === '\n') { i += 1; continue; }
      if (text[i + 1] === '\r' && text[i + 2] === '\n') { i += 2; continue; }
      out += ch;
      if (i + 1 < text.length) { out += text[++i]!; }
      continue;
    }
    out += ch;
  }
  return out;
}

function stripShellComments(text: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let wordStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      wordStart = false;
      continue;
    }
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      wordStart = false;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      wordStart = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      wordStart = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      out += ch;
      quote = ch;
      wordStart = false;
      continue;
    }
    if (ch === '#' && wordStart) {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) {
        out += '\n';
        wordStart = true;
      }
      continue;
    }
    out += ch;
    wordStart = ch === ' ' || ch === '\t' || ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')';
  }
  return out;
}

type GrokHeredoc = { delimiter: string; stripTabs: boolean; quoted: boolean };

function heredocsOnLine(line: string): GrokHeredoc[] {
  const found: GrokHeredoc[] = [];
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let wordStart = true;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) { escaped = false; wordStart = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; wordStart = false; continue; }
    if (quote === '"') {
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      wordStart = false;
      continue;
    }
    if (ch === '\\') { escaped = true; wordStart = false; continue; }
    if (ch === '"' || ch === "'") { quote = ch; wordStart = false; continue; }
    if (ch === '#' && wordStart) break;
    if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      let j = i + 2;
      const stripTabs = line[j] === '-';
      if (stripTabs) j++;
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
      let delimiter = '';
      let quoted = false;
      let dq: '"' | "'" | null = null;
      let desc = false;
      for (; j < line.length; j++) {
        const c = line[j]!;
        if (desc) { delimiter += c; desc = false; continue; }
        if (dq !== null) {
          if (c === dq) { dq = null; continue; }
          if (dq === '"' && c === '\\') { desc = true; quoted = true; continue; }
          delimiter += c;
          continue;
        }
        if (c === '\\') { desc = true; quoted = true; continue; }
        if (c === '"' || c === "'") { dq = c; quoted = true; continue; }
        if (/[ \t;&|<>()]/.test(c)) break;
        delimiter += c;
      }
      if (delimiter !== '') found.push({ delimiter, stripTabs, quoted });
      i = j - 1;
      wordStart = false;
      continue;
    }
    wordStart = ch === ' ' || ch === '\t' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')';
  }
  return found;
}

function splitHeredocsForGrok(line: string): { code: string; unquotedBodies: string[] } {
  const lines = line.split('\n');
  const kept: string[] = [];
  const unquotedBodies: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const text = lines[at]!;
    kept.push(text);
    const docs = heredocsOnLine(text);
    for (const doc of docs) {
      const bodyLines: string[] = [];
      for (at += 1; at < lines.length; at++) {
        const bodyLine = lines[at]!;
        const cmp = doc.stripTabs ? bodyLine.replace(/^\t+/, '') : bodyLine;
        if (cmp === doc.delimiter) break;
        if (!doc.quoted) bodyLines.push(bodyLine);
      }
      if (!doc.quoted && bodyLines.length > 0) unquotedBodies.push(bodyLines.join('\n'));
    }
  }
  return { code: kept.join('\n'), unquotedBodies };
}

function extractCommandSubstitutions(text: string, allowSingleQuotes = true): string[] {
  const found: string[] = [];
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) { escaped = false; continue; }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') { escaped = true; continue; }
    if (allowSingleQuotes && ch === "'") { inSingle = true; continue; }
    if (ch === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
      let depth = 1;
      let j = i + 2;
      let q: '"' | "'" | null = null;
      let esc = false;
      for (; j < text.length && depth > 0; j++) {
        const c = text[j]!;
        if (esc) { esc = false; continue; }
        if (q === "'") { if (c === "'") q = null; continue; }
        if (c === '\\') { esc = true; continue; }
        if (q === '"') { if (c === '"') q = null; continue; }
        if (c === '"' || c === "'") { q = c; continue; }
        if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      if (depth === 0) found.push(text.slice(i + 2, j - 1));
    } else if (ch === '`') {
      let j = i + 1;
      let esc = false;
      for (; j < text.length; j++) {
        const c = text[j]!;
        if (esc) { esc = false; continue; }
        if (c === '\\') { esc = true; continue; }
        if (c === '`') break;
      }
      if (j < text.length) {
        found.push(text.slice(i + 1, j));
        i = j;
      }
    }
  }
  return found;
}

function shellInlineScript(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return null;
    if (a === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) {
      return args[i + 1] ?? null;
    }
    if (!a.startsWith('-')) return null;
  }
  return null;
}

function stripLeadingShellWords(words: readonly string[]): string[] {
  let at = 0;
  while (at < words.length) {
    const w = words[at]!;
    if (SHELL_CONTROL_WORDS.has(w)) { at++; continue; }
    if (w.startsWith('(') || w.startsWith('{')) {
      const trimmed = w.replace(/^[({]+/, '');
      if (trimmed === '') { at++; continue; }
      return [trimmed, ...words.slice(at + 1)];
    }
    break;
  }
  return words.slice(at);
}

/** Splits compound commands into simple commands and denies any `git push` (bare, with global
 *  options, path-qualified, across backslash-newline continuations, in loops/chains, subshells,
 *  unquoted heredoc substitutions, or `sh -c`), while keeping quoted heredoc data and shell
 *  comments literal and allowing all other compound commands. */
export function refusedByGrokPushGuard(line: string, depth = 0): GuardMatch | null {
  if (depth > 4) return null;
  const { code, unquotedBodies } = splitHeredocsForGrok(line);
  for (const body of unquotedBodies) {
    for (const sub of extractCommandSubstitutions(body, false)) {
      const nested = refusedByGrokPushGuard(sub, depth + 1);
      if (nested !== null) return nested;
    }
  }
  const normalized = stripShellComments(stripLineContinuations(code));
  for (const sub of extractCommandSubstitutions(normalized, true)) {
    const nested = refusedByGrokPushGuard(sub, depth + 1);
    if (nested !== null) return nested;
  }
  const parsed = segments(normalized);
  for (const segment of parsed) {
    const cleaned = stripLeadingShellWords(segment.words).map((w, idx, arr) =>
      idx === arr.length - 1 ? w.replace(/[)}]+$/, '') : w);
    const command = commandOf(cleaned);
    if (command.length === 0) continue;
    const word = base(command[0]!);
    const args = command.slice(1);
    if (word === 'git' && gitSubcommand(args).sub === 'push') {
      return { rule: 'git-push', guidance: GUIDANCE['git-push'] };
    }
    if (/^(?:sh|bash|zsh|dash|ksh)$/.test(word)) {
      const inline = shellInlineScript(args);
      if (inline !== null) {
        const nested = refusedByGrokPushGuard(inline, depth + 1);
        if (nested !== null) return nested;
      }
    }
  }
  return null;
}

/** Where the hook script a settings file names lives beside this module: the source file under
 *  this install's interpreter, the compiled one in a built package. A run from a daemon runtime
 *  copy resolves to the installed package the copy was made from; null when it cannot, so a
 *  settings file never names a private copy a later refresh may remove. */
export function commandGuardScriptPath(): string | null {
  const here = fileURLToPath(import.meta.url);
  const beside = join(dirname(here), here.endsWith('.ts') ? 'command-guard-hook.ts' : 'command-guard-hook.js');
  return stableHookPath(beside);
}

/** The context a refusal is raised with: the team file's project, the project root and the
 *  owner's home, all baked into the hook's command line at install time. */
export type CommandGuardContext = { project: string; root: string; home: string };

/**
 * The shell command a seat's settings file runs before a Bash call: this install's own
 * interpreter, the hook script, and the context the refusal event is raised with. The seat and
 * session are the launch's, written with the settings file. Null when no stable script path can
 * be named; the settings file then carries no guard.
 */
export function commandGuardHookCommand(context: CommandGuardContext, session: string, seat: string): string | null {
  const runner = seatRunner(context.home);
  const source = runner.entry.endsWith('.ts');
  const program = source ? commandGuardScriptPath() : runner.entry;
  if (program === null) return null;
  if (!source && !installSeatProgram(context.home)) return FAILED_SEAT_GUARD;
  return [
    shellQuote(runner.command),
    shellQuote(program),
    ...(source ? [] : [SEAT_GUARD]),
    '--project', shellQuote(context.project),
    '--root', shellQuote(context.root),
    '--home', shellQuote(context.home),
    '--session', shellQuote(session),
    '--seat', shellQuote(seat),
  ].join(' ');
}

/** PreToolUse Bash command hook for Grok bypass seats: splits compound commands per simple
 *  command and denies `git push` without triggering Grok's `--always-approve` deny-rule prompts. */
export function grokPushGuardHookCommand(context: CommandGuardContext, session: string, seat: string): string | null {
  const base = commandGuardHookCommand(context, session, seat);
  if (base === null || base === FAILED_SEAT_GUARD) return base;
  return `${base} --grok-push-guard`;
}

/** True when the hook script this build would name is there: a settings file that names a
 *  missing script would make every Bash call report a broken hook. */
export function commandGuardAvailable(): boolean {
  if (!fileURLToPath(import.meta.url).endsWith('.ts')) return true;
  const script = commandGuardScriptPath();
  return script !== null && existsSync(script);
}

/** The one PreToolUse entry the settings file adds: a Bash matcher and the hook command. A guard
 *  that crashes, cannot start or times out refuses the call (`onFailure`, Claude Code 2.1.295 and
 *  later): left unset, a failed hook lets the call go on, and seats run with permissions bypassed. */
export function commandGuardEntry(run: string): unknown {
  return { matcher: 'Bash', hooks: [{ type: 'command', command: run, onFailure: 'block' }] };
}
