import { fchmodSync, openSync, writeSync } from '../host/guarded-fs.ts';
// Per-CLI worktree confinement launch writer (active only under lite + confinement switch).
// Replaces bypass/YOLO flags with vendor-native non-bypass confinement for Codex, Claude (plus
// DeepSeek/Kimi wrappers), Grok, agy, cursor-agent, and vibe (paired with the OS sandbox layer).
import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { OWN_FOLDER_MODE, makeOwnFolder } from '../own-folder.ts';
import { isLite, type LiteContext } from '../lite.ts';
import { shellQuote } from '../profiles/profile.ts';
import { setsSettings } from './cli-hook.ts';

export type ConfinementContext = LiteContext & {
  team?: (LiteContext['team'] & { confinement?: boolean }) | null;
};

function readConfinementFromFile(path: string): boolean | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, 'utf8');
    const m = raw.match(/^\s*confinement\s*:\s*(true|false)\s*(?:#.*)?$/m);
    if (m?.[1] === 'true') return true;
    if (m?.[1] === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether per-CLI worktree confinement is active.
 * Always OFF when lite mode is OFF (lite-off is unchanged).
 * Precedence under lite: env TEAMCLI_CONFINEMENT (1/true or 0/false) > team.yaml confinement > default OFF.
 */
export function isConfinementEnabled(ctx: ConfinementContext = {}): boolean {
  if (!isLite(ctx)) return false;
  const env = ctx.env ?? process.env;
  const rawEnv = env.TEAMCLI_CONFINEMENT?.trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true') return true;
  if (rawEnv === '0' || rawEnv === 'false') return false;
  if (ctx.team?.confinement === true) return true;
  if (ctx.team?.confinement === false) return false;
  if (ctx.root) {
    const fileFlag = readConfinementFromFile(join(ctx.root, '.agents', 'team.yaml'));
    if (fileFlag !== null) return fileFlag;
  }
  return false;
}

export type ConfinementRoots = {
  worktree: string;
  gitCommonDir: string | null;
  writableRoots: string[];
};

/** Resolves the seat's worktree, its git common directory (for linked-worktree git commits),
 *  and any validated extra writable roots (such as a lead's declared briefs folder). */
export function resolveConfinementRoots(
  cwd: string,
  gitCommonDirOverride?: string | null,
  extraWritableRoots?: readonly string[],
): ConfinementRoots {
  const worktree = resolve(cwd);
  let gitCommonDir: string | null = null;
  if (gitCommonDirOverride !== undefined) {
    gitCommonDir = gitCommonDirOverride === null ? null : resolve(worktree, gitCommonDirOverride);
  } else {
    try {
      const out = execFileSync('git', ['-C', worktree, 'rev-parse', '--git-common-dir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }).trim();
      if (out !== '') {
        gitCommonDir = isAbsolute(out) ? resolve(out) : resolve(worktree, out);
      }
    } catch {
      gitCommonDir = null;
    }
  }
  const writableRoots: string[] = [worktree];
  const pushUnique = (dir: string): void => {
    const abs = resolve(dir);
    if (!writableRoots.includes(abs)) writableRoots.push(abs);
  };
  if (gitCommonDir !== null && gitCommonDir !== worktree) pushUnique(gitCommonDir);
  for (const extra of extraWritableRoots ?? []) pushUnique(extra);
  return { worktree, gitCommonDir, writableRoots };
}

function safeSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, '-');
}

export function claudeConfinementSettingsPath(root: string, session: string, seat: string): string {
  return join(root, '.agents', 'confinement', safeSegment(session), `${safeSegment(seat)}.claude-settings.json`);
}

export function grokConfinementSandboxPath(root: string, session: string, seat: string): string {
  return join(root, '.agents', 'confinement', safeSegment(session), `${safeSegment(seat)}.grok-sandbox.toml`);
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function writeMode0600(path: string, content: string): void {
  const parent = dirname(path);
  makeOwnFolder(parent, OWN_FOLDER_MODE);
  const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new Error(`${parent} is not a real folder`);
  }
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o600);
  try {
    const buffer = Buffer.from(content, 'utf8');
    for (let wrote = 0; wrote < buffer.length;) {
      wrote += writeSync(fd, buffer, wrote, buffer.length - wrote);
    }
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

/** Single source of truth for the Claude Code `team` Bash allow rule shared by confinement and lite. */
export const CLAUDE_TEAM_ALLOW = ['Bash(team *)'] as const;

/** Builds the per-seat Claude Code confinement settings JSON (dontAsk + allow/deny). */
export function buildClaudeConfinementSettings(roots: ConfinementRoots): Record<string, unknown> {
  const allow: string[] = [];
  for (const dir of roots.writableRoots) {
    allow.push(`Read(${dir}/**)`, `Edit(${dir}/**)`, `Write(${dir}/**)`);
  }
  allow.push(
    'Bash(git *)',
    ...CLAUDE_TEAM_ALLOW,
    'Bash(bun *)',
    'Bash(npm *)',
    'Bash(node *)',
    'Bash(tsc *)',
  );
  const deny = [
    'Read(~/.ssh/**)',
    'Read(~/.aws/**)',
    'Read(~/.gnupg/**)',
    'Read(~/.claude/**)',
    'Read(~/.codex/**)',
    'Read(~/.cursor/**)',
    'Read(~/.gemini/**)',
    'Read(~/.grok/**)',
    'Read(~/.config/vibe/**)',
    'Write(~/.ssh/**)',
    'Write(~/.aws/**)',
    'Write(~/.gnupg/**)',
    'Write(~/.claude/**)',
    'Write(~/.codex/**)',
    'Write(~/.cursor/**)',
    'Write(~/.gemini/**)',
    'Write(~/.grok/**)',
    'Write(~/.config/vibe/**)',
  ];
  const additionalDirectories = roots.writableRoots.filter((dir) => dir !== roots.worktree);
  return {
    permissions: {
      defaultMode: 'dontAsk',
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      allow,
      deny,
    },
  };
}

/** Builds the per-seat Grok sandbox profile TOML (`read_write` = [worktree, gitCommonDir], network on). */
export function buildGrokConfinementSandbox(roots: ConfinementRoots): string {
  const quoted = roots.writableRoots.map((dir) => JSON.stringify(dir)).join(', ');
  return [
    '# Generated per-seat Grok worktree confinement profile.',
    `read_write = [${quoted}]`,
    'network = true',
    '',
  ].join('\n');
}

function stripFlagNoArg(command: string, flag: string): string {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return command.replace(new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'g'), ' ').replace(/\s+/g, ' ').trim();
}

function stripFlagWithArg(command: string, flag: string): string {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return command
    .replace(new RegExp(`(?:^|\\s)${escaped}(?:=\\S+|\\s+(?:'[^']*'|"[^"]*"|\\S+))`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripCodexConfinementConflicts(command: string): string {
  let out = command;
  for (const flag of ['--dangerously-bypass-approvals-and-sandbox', '--yolo', '--full-auto']) {
    out = stripFlagNoArg(out, flag);
  }
  for (const flag of ['-s', '--sandbox', '-a', '--ask-for-approval']) {
    out = stripFlagWithArg(out, flag);
  }
  // Strip any pre-existing sandbox_mode / approval_policy / sandbox_workspace_write -c overrides
  out = out
    .replace(/(?:^|\s)-c\s+(?:'(?:sandbox_mode|approval_policy|sandbox_workspace_write\.[^']*)'|"(?:sandbox_mode|approval_policy|sandbox_workspace_write\.[^"]*)"|(?:sandbox_mode|approval_policy|sandbox_workspace_write\.\S+))/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

export type ConfinementResult = {
  command: string;
  applied: boolean;
  writableRoots: string[];
  settingsPath?: string;
  sandboxProfile?: string;
};

/**
 * Rewrites a seat launch command with vendor-native worktree confinement for supported CLIs
 * (Codex, Claude/DeepSeek/Kimi, Grok). Leaves agy, cursor, and vibe untouched.
 */
export function applyConfinementToLaunch(input: {
  cli: string;
  command: string;
  cwd: string;
  root: string;
  session: string;
  seat: string;
  writeFiles?: boolean;
  gitCommonDir?: string | null;
  extraWritableRoots?: readonly string[];
}): ConfinementResult {
  const roots = resolveConfinementRoots(input.cwd, input.gitCommonDir, input.extraWritableRoots);
  const addDirs = roots.writableRoots
    .filter((dir) => dir !== roots.worktree)
    .map((dir) => ` --add-dir ${shellQuote(dir)}`)
    .join('');

  if (input.cli === 'codex') {
    const base = stripCodexConfinementConflicts(input.command);
    const rootsJson = JSON.stringify(roots.writableRoots);
    const flags = [
      '-s workspace-write',
      '-a never',
      ...(addDirs === '' ? [] : [addDirs.trim()]),
      `-c ${shellQuote(`sandbox_workspace_write.writable_roots=${rootsJson}`)}`,
      `-c ${shellQuote('sandbox_workspace_write.network_access=true')}`,
      `-c ${shellQuote('sandbox_workspace_write.exclude_tmpdir_env_var=true')}`,
      `-c ${shellQuote('sandbox_workspace_write.exclude_slash_tmp=true')}`,
    ].join(' ');
    return {
      command: `${base} ${flags}`.trim(),
      applied: true,
      writableRoots: roots.writableRoots,
    };
  }

  if (input.cli === 'claude-code' || input.cli === 'deepseek' || input.cli === 'kimi') {
    let base = stripFlagNoArg(input.command, '--dangerously-skip-permissions');
    base = stripFlagWithArg(base, '--permission-mode');
    const settingsPath = claudeConfinementSettingsPath(input.root, input.session, input.seat);
    if (input.writeFiles === true) {
      writeMode0600(settingsPath, `${JSON.stringify(buildClaudeConfinementSettings(roots), null, 2)}\n`);
    }
    const settingsFlag = setsSettings(base) ? '' : ` --settings ${shellQuote(settingsPath)}`;
    return {
      command: `${base} --permission-mode dontAsk${addDirs}${settingsFlag}`.trim(),
      applied: true,
      writableRoots: roots.writableRoots,
      settingsPath,
    };
  }

  if (input.cli === 'grok') {
    let base = stripFlagNoArg(input.command, '--always-approve');
    base = stripFlagWithArg(base, '--permission-mode');
    const sandboxProfile = grokConfinementSandboxPath(input.root, input.session, input.seat);
    if (input.writeFiles === true) {
      writeMode0600(sandboxProfile, buildGrokConfinementSandbox(roots));
    }
    const hasSandbox = /(?:^|\s)--sandbox(?:\s|=|$)/.test(base);
    const sandboxFlag = hasSandbox ? '' : ` --sandbox ${shellQuote(sandboxProfile)}`;
    return {
      command: `${base} --permission-mode dontAsk${addDirs}${sandboxFlag}`.trim(),
      applied: true,
      writableRoots: roots.writableRoots,
      sandboxProfile,
    };
  }

  if (input.cli === 'agy') {
    let base = input.command;
    for (const flag of ['--yolo', '--force', '--dangerously-skip-permissions', '--always-approve']) {
      base = stripFlagNoArg(base, flag);
    }
    base = stripFlagWithArg(base, '--mode');
    const hasSandbox = /(?:^|\s)--sandbox(?:\s|=|$)/.test(base);
    const sandboxFlag = hasSandbox ? '' : ' --sandbox';
    return {
      command: `${base}${sandboxFlag} --mode accept-edits${addDirs}`.trim(),
      applied: true,
      writableRoots: roots.writableRoots,
    };
  }

  if (input.cli === 'cursor') {
    let base = input.command;
    for (const flag of ['--force', '-f', '--yolo', '--dangerously-skip-permissions', '--always-approve']) {
      base = stripFlagNoArg(base, flag);
    }
    base = stripFlagWithArg(base, '--sandbox');
    return {
      command: `${base} --sandbox enabled${addDirs}`.trim(),
      applied: true,
      writableRoots: roots.writableRoots,
    };
  }

  if (input.cli === 'vibe') {
    let base = input.command;
    for (const flag of ['--yolo', '--force', '--always-approve', '--dangerously-skip-permissions']) {
      base = stripFlagNoArg(base, flag);
    }
    // Strip auto-approve (bypass) and replace with non-bypass smart-approve if stripped.
    const hadAutoApprove = /(?:^|\s)--approval-policy(?:\s+|=)auto-approve(?=\s|$)/.test(base);
    if (hadAutoApprove) {
      base = stripFlagWithArg(base, '--approval-policy');
      base = `${base} --approval-policy smart-approve`.trim();
    }
    const envPrefix = /\bVIBE_OUTSIDE_WORKDIR=/.test(base) ? '' : 'VIBE_OUTSIDE_WORKDIR=deny ';
    return {
      command: `${envPrefix}${base}${addDirs}`.trim(),
      applied: true,
      writableRoots: roots.writableRoots,
    };
  }

  return {
    command: input.command,
    applied: false,
    writableRoots: roots.writableRoots,
  };
}
