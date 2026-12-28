// The permission rules Claude Code and Grok share: `Tool(pattern)`.
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Folders that hold credentials or a CLI's own sessions. No role opens them. */
export const CLOSED = [
  '~/.ssh', '~/.aws', '~/.gnupg', '~/.config/gcloud', '~/.config/sops', '~/.codex', '~/.cursor', '~/.gemini', '~/.grok', '~/.vibe',
  // A seat reaches GitHub with its own key (design, section 7), never with the shared login.
  '~/.config/gh', '~/.gitconfig', '~/.git-credentials', '~/.config/git', '~/.netrc', '~/.npmrc', '~/.claude.json', '~/Library/Keychains',
  // Claude Code runs its own shell setup from ~/.claude, so only its private parts are closed.
  '~/.claude/projects', '~/.claude/.credentials.json',
];
export const CLOSED_COMMANDS = ['security *', '/usr/bin/security *', 'sops *'];

/**
 * The closed folders as absolute paths. A rule with `~` held in a real turn too (2026-12-18), but
 * one form for every CLI leaves nothing to how each expands it.
 */
export const closedPaths = (home = process.env.HOME ?? homedir()): string[] => CLOSED.map((path) => join(home, path.slice(2)));

/** A path rule: two slashes mean "from the root of the disk", one would mean "from the settings". */
export const under = (tool: string, folder: string): string => `${tool}(/${folder}/**)`;

/** `git` allows every git command; a word with a space is taken as it is written. */
export const commandRules = (words: string[]): string[] => words.map((word) => `Bash(${word.includes(' ') ? word : `${word} *`})`);

/**
 * What no role runs, even when its list allows the command: the classes 0.5's guard refused, as
 * patterns of the CLI. A role never needs to run jobs at login, change rights or power, or end
 * another program by force, so those commands are closed whole. Where a command has a safe use
 * (`rm`, `kill`, `git`, `npm`), only its harmful forms are.
 */
export const BASE_DENY = [
  'sudo *', 'chmod *', 'chown *', 'pkill *', 'killall *', 'dd *', 'mkfs*', 'shutdown*', 'reboot*', 'halt*',
  'launchctl*', 'crontab*', 'systemctl*', 'systemd-run*', 'loginctl*',
  'rm -r*', 'rm -R*', 'rm -fr*', 'rm -fR*', 'rm --recursive*', 'rm * -r*', 'rm * -R*', 'rm * --recursive*',
  'kill -9*', 'kill -09*', 'kill -KILL*', 'kill -SIGKILL*', 'kill -s 9*', 'kill -s 09*', 'kill -s KILL*', 'kill -s SIGKILL*', 'kill --signal*KILL*',
  'sh', 'bash', 'zsh', 'sh -s*', 'bash -s*', 'zsh -s*', ...['sh', 'bash', 'zsh'].flatMap((shell) =>
    [shell, '/bin/' + shell, '/usr/bin/' + shell].flatMap((name) => [name + ' -c*', name + ' -lc*', name + ' -ic*'])),
  'find * -exec*', 'find * -execdir*', 'find * -ok*', 'find * -okdir*', 'find * -delete*',
  'git push --force*', 'git push -f', 'git push -f *', 'git push * --force*', 'git push * -f', 'git push * -f *', 'git push * +*',
  'git reset --hard*', 'git reset * --hard*',
  'git clean -fd*', 'git clean -fx*', 'git clean -df*', 'git clean -xf*', 'git clean -dxf*', 'git clean -xdf*', 'git clean -f -d*', 'git clean -f -x*',
  'git branch -D*', 'git branch * -D*', 'git branch -d -f*', 'git branch -df*', 'git branch -fd*', 'git branch --delete --force*', 'git branch -d --force*',
  'npm publish*', 'npm * publish', 'npm * publish *',
];

export const deniedPaths = (): string[] => [
  ...closedPaths().flatMap((path) => [`Read(/${path})`, `Read(/${path}/**)`, `Edit(/${path})`, `Edit(/${path}/**)`]),
  'Read(//**/.env)', 'Edit(//**/.env)',
  ...[...CLOSED_COMMANDS, ...BASE_DENY].map((pattern) => `Bash(${pattern})`),
];
