// Narrow daemon-side stage/diff and commit operations for a worktree seat.
//
// Keeps shared Git metadata read-only to sandboxed builders while letting an authenticated seat
// inspect a staged diff or commit explicit worktree files onto its own assigned branch. Every
// request is bound to an active running turn, its seat, its assigned worktree, its assigned seat
// branch, and an explicit expected HEAD SHA — even when `security.callers` is off.
import { spawn } from 'node:child_process';
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Caller } from './caller.ts';
import { checkCommitBranch, type Config, type Role, type SeatConfig, type Team } from './config.ts';
import { UserError } from './errors.ts';
import type { Paths } from './paths.ts';
import { matches } from './roles.ts';
import type { Store, TurnRow } from './store.ts';

const SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA = '0'.repeat(40);
const MAX_PATHS = 5_000;
const GIT_TIMEOUT_MS = 30_000;

/**
 * Fixed Git configuration overrides applied on every plumbing invocation so repository-local
 * `.git/config` or `.gitattributes` can never run hooks, filters, fsmonitor, textconv, external
 * diffs, GPG signing, or credential helpers.
 */
const SAFE_GIT_FLAGS: readonly string[] = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.useBuiltinFSMonitor=false',
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.eol=lf',
  '-c', 'core.symlinks=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.splitIndex=false',
  '-c', 'core.sparseCheckout=false',
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'core.quotepath=false',
  '-c', 'core.pager=cat',
  '-c', 'diff.external=',
  '-c', 'credential.helper=',
  '-c', 'commit.gpgsign=false',
  '-c', 'gpg.program=/bin/false',
];

export interface StagedFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'T';
  mode: string | null;
}

export interface WorktreeDiffResult {
  team: string;
  seat: string;
  worktree: string;
  branch: string;
  ref: string;
  head: string;
  files: StagedFile[];
  diff: string;
}

export interface WorktreeCommitResult {
  team: string;
  seat: string;
  worktree: string;
  branch: string;
  ref: string;
  parent: string;
  sha: string;
  files: StagedFile[];
  message: string;
  trailer: string;
}

export interface WorktreeOperationRequest {
  caller: Caller;
  mark?: string;
  client?: string;
  from?: string;
  cwd: string;
  head: unknown;
  branch: unknown;
  worktree?: unknown;
  paths: unknown;
  message?: unknown;
}

export interface CommitTestHooks {
  /** Internal hook for hermetic race/policy tests only; never exposed on the socket RPC. */
  beforeUpdateRef?: () => Promise<void> | void;
  /** Internal hook for hermetic post-CAS failure reporting tests only; never exposed on the socket RPC. */
  beforeIndexPublish?: (committedSha: string) => Promise<void> | void;
}

interface VerifiedWorktree {
  turn: TurnRow;
  team: Team;
  seat: SeatConfig;
  role: Role;
  worktreeName: string;
  worktreePath: string;
  commonGitDir: string;
  ownGitDir: string;
  branch: string;
  ref: string;
  expectedHead: string;
  author: { name: string; email: string };
  trailer: string;
}

interface PreparedFile {
  path: string;
  kind: 'file' | 'delete';
  mode?: '100644' | '100755';
  content?: Buffer;
}

interface RawDiffEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: 'A' | 'M' | 'D' | 'T';
  path: string;
}

interface GitResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

function runGit(args: string[], env: Record<string, string>, input?: string | Buffer): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    const child = spawn('git', [...SAFE_GIT_FLAGS, ...args], {
      env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    if (input !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => { /* child exited early */ });
      child.stdin.end(input);
    }
    child.on('error', (error) => {
      resolvePromise({ ok: false, code: null, stdout: Buffer.concat(out).toString('utf8'), stderr: error.message });
    });
    child.on('close', (code) => {
      resolvePromise({
        ok: code === 0,
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8').trim(),
      });
    });
  });
}

function gitBaseEnv(options: {
  emptyHome: string;
  tmpDir: string;
  ownGitDir: string;
  commonGitDir: string;
  indexFile: string;
  objectDir?: string;
  alternateObjectDir?: string;
  author?: { name: string; email: string };
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: options.emptyHome,
    XDG_CONFIG_HOME: options.emptyHome,
    TMPDIR: options.tmpDir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '0',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_PAGER: 'cat',
    GIT_DIR: options.ownGitDir,
    GIT_COMMON_DIR: options.commonGitDir,
    GIT_INDEX_FILE: options.indexFile,
  };
  if (options.objectDir !== undefined) env.GIT_OBJECT_DIRECTORY = options.objectDir;
  if (options.alternateObjectDir !== undefined) env.GIT_ALTERNATE_OBJECT_DIRECTORIES = options.alternateObjectDir;
  if (options.author !== undefined) {
    env.GIT_AUTHOR_NAME = options.author.name;
    env.GIT_AUTHOR_EMAIL = options.author.email;
    env.GIT_COMMITTER_NAME = options.author.name;
    env.GIT_COMMITTER_EMAIL = options.author.email;
  }
  return env;
}

/** Canonical `Agent` trailer for the authenticated seat and turn. */
export function formatAgentTrailer(model: string, role: string): string {
  const cleanModel = model.trim();
  const cleanRole = role.trim();
  if (cleanModel === '' || cleanRole === '' || /[\x00-\x1f\x7f]/.test(cleanModel) || /[\x00-\x1f\x7f]/.test(cleanRole)) {
    throw new UserError('refused: authenticated seat model or role cannot form a valid Agent trailer');
  }
  return `Agent: ${cleanModel} · ${cleanRole}`;
}

const TRAILER_LINE_RE = /^[A-Za-z][A-Za-z0-9-]*: .+$/;
const AGENT_LINE_RE = /^\s*agent\s*:/i;

/**
 * Validates a commit message and enforces that its final trailer-only paragraph carries the
 * authenticated seat's exact `Agent` trailer. Rejects spoofed, conflicting, or misplaced `Agent:`
 * trailers anywhere in the message.
 */
export function enforceAgentTrailer(rawMessage: string, expectedTrailer: string): string {
  if (typeof rawMessage !== 'string') throw new UserError('commit needs a message');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawMessage)) {
    throw new UserError('refused: commit message cannot contain control characters');
  }
  const normalized = rawMessage.replace(/\r\n?/g, '\n').trimEnd();
  if (normalized.trim() === '') throw new UserError('commit message cannot be empty');
  const firstLine = normalized.split('\n', 1)[0] ?? '';
  if (firstLine.trim() === '') throw new UserError('commit message must start with a non-empty subject line');

  const paragraphs = normalized.split(/\n{2,}/);
  const lastParagraph = paragraphs.at(-1)!;
  const lastLines = lastParagraph.split('\n');
  const lastIsTrailerBlock = paragraphs.length >= 2 && lastLines.every((line) => TRAILER_LINE_RE.test(line));

  // Reject any Agent: line outside the final trailer block, or any conflicting Agent: value.
  for (let i = 0; i < paragraphs.length - 1; i += 1) {
    for (const line of paragraphs[i]!.split('\n')) {
      if (AGENT_LINE_RE.test(line)) {
        throw new UserError(`refused: misplaced Agent trailer outside the final trailer paragraph; authenticated seat is "${expectedTrailer}"`);
      }
    }
  }

  let matchingAgentCount = 0;
  for (const line of lastLines) {
    if (!AGENT_LINE_RE.test(line)) continue;
    if (!lastIsTrailerBlock) {
      throw new UserError(`refused: Agent trailer must be in a trailer-only final paragraph; authenticated seat is "${expectedTrailer}"`);
    }
    if (line !== expectedTrailer) {
      throw new UserError(`refused: commit message has conflicting Agent trailer "${line}"; authenticated seat is "${expectedTrailer}"`);
    }
    matchingAgentCount += 1;
  }

  if (matchingAgentCount > 1) {
    throw new UserError('refused: commit message contains duplicate Agent trailers');
  }
  if (matchingAgentCount === 1) {
    return `${normalized}\n`;
  }
  if (lastIsTrailerBlock) {
    return `${normalized}\n${expectedTrailer}\n`;
  }
  return `${normalized}\n\n${expectedTrailer}\n`;
}

/** Validates and deduplicates explicit worktree-relative file paths. */
export function validateRelativePaths(rawPaths: unknown): string[] {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new UserError('commit requires at least one worktree-relative file path');
  }
  if (rawPaths.length > MAX_PATHS) {
    throw new UserError(`refused: too many paths (${rawPaths.length}; maximum is ${MAX_PATHS})`);
  }
  const unique = new Set<string>();
  for (const entry of rawPaths) {
    if (typeof entry !== 'string' || entry === '') {
      throw new UserError('refused: every path must be a non-empty string');
    }
    if (/[\x00-\x1f\x7f]/.test(entry)) {
      throw new UserError(`refused: path "${entry}" contains control characters`);
    }
    if (entry.includes('\\')) {
      throw new UserError(`refused: path "${entry}" must use forward slashes`);
    }
    if (isAbsolute(entry) || entry.startsWith('/')) {
      throw new UserError(`refused: path "${entry}" is outside the worktree (must be relative)`);
    }
    if (entry.endsWith('/')) {
      throw new UserError(`refused: path "${entry}" must name a file, not a directory`);
    }
    const segments = entry.split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..') {
        throw new UserError(`refused: invalid path segment in "${entry}"`);
      }
      if (seg.toLowerCase() === '.git') {
        throw new UserError(`refused: path "${entry}" touches Git metadata`);
      }
    }
    unique.add(entry);
  }
  return [...unique].sort();
}

function assertNoSymlinkComponents(base: string, relPath: string): void {
  let current = base;
  for (const part of relPath.split('/')) {
    if (part === '') continue;
    current = join(current, part);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new UserError(`refused: Git metadata path "${relPath}" traverses a symbolic link`);
    }
  }
}

function checkIdentityValue(label: string, value: string): string {
  const clean = value.trim();
  if (clean === '' || /[\x00-\x1f\x7f<>]/.test(clean)) {
    throw new UserError(`refused: invalid ${label} for commit`);
  }
  return clean;
}

function resolveCommitAuthor(team: Team, seat: SeatConfig, role: Role, config: Config): { name: string; email: string } {
  const entity = config.entity(team.entity);
  const configured = role.author ?? entity.author;
  if (configured !== undefined) {
    return {
      name: checkIdentityValue('author name', configured.name),
      email: checkIdentityValue('author email', configured.email),
    };
  }
  return {
    name: `${seat.name}@${team.name}`,
    email: `${seat.name}@${team.name}.invalid`,
  };
}

function inspectWorktreeFiles(worktreeRoot: string, relPaths: string[]): PreparedFile[] {
  const prepared: PreparedFile[] = [];
  for (const rel of relPaths) {
    const segments = rel.split('/');
    let current = worktreeRoot;
    let missingParent = false;
    for (let i = 0; i < segments.length - 1; i += 1) {
      current = join(current, segments[i]!);
      const st = lstatSync(current, { throwIfNoEntry: false });
      if (st === undefined) {
        missingParent = true;
        break;
      }
      if (st.isSymbolicLink()) {
        throw new UserError(`refused: path "${rel}" traverses a symbolic link`);
      }
      if (!st.isDirectory()) {
        throw new UserError(`refused: parent of "${rel}" is not a directory`);
      }
    }
    const target = resolve(worktreeRoot, rel);
    if (!target.startsWith(worktreeRoot + sep)) {
      throw new UserError(`refused: path "${rel}" resolves outside the worktree`);
    }
    if (missingParent) {
      prepared.push({ path: rel, kind: 'delete' });
      continue;
    }
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (st === undefined) {
      prepared.push({ path: rel, kind: 'delete' });
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new UserError(`refused: symbolic link "${rel}" cannot be staged or committed`);
    }
    if (st.isDirectory()) {
      throw new UserError(`refused: "${rel}" is a directory; name files explicitly`);
    }
    if (!st.isFile()) {
      throw new UserError(`refused: "${rel}" is not a regular file`);
    }
    const expectedParent = dirname(target);
    let fd: number;
    try {
      fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new UserError(`refused: symbolic link "${rel}" cannot be staged or committed`);
      throw new UserError(`refused: cannot read "${rel}": ${(error as Error).message}`);
    }
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) {
        throw new UserError(`refused: "${rel}" is not a regular file`);
      }
      if (realpathSync(expectedParent) !== expectedParent) {
        throw new UserError(`refused: path "${rel}" traverses a symbolic link`);
      }
      const content = readFileSync(fd);
      const mode: '100644' | '100755' = (fst.mode & 0o111) !== 0 ? '100755' : '100644';
      prepared.push({ path: rel, kind: 'file', mode, content });
    } finally {
      closeSync(fd);
    }
  }
  return prepared;
}

function parseLsFilesStage(stdout: string): Map<string, { mode: string; sha: string }> {
  const entries = new Map<string, { mode: string; sha: string }>();
  for (const record of stdout.split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const meta = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    const mode = meta[0];
    const sha = meta[1];
    if (mode !== undefined && sha !== undefined) entries.set(path, { mode, sha });
  }
  return entries;
}

function parseRawDiffZ(stdout: string): RawDiffEntry[] {
  if (stdout === '') return [];
  const tokens = stdout.split('\0');
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]!;
    const path = tokens[i + 1]!;
    if (meta === '' || path === '') continue;
    const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMDT])$/.exec(meta);
    if (match === null) {
      throw new UserError(`unexpected diff-index entry: ${meta}`);
    }
    entries.push({
      oldMode: match[1]!,
      newMode: match[2]!,
      oldSha: match[3]!,
      newSha: match[4]!,
      status: match[5]! as 'A' | 'M' | 'D' | 'T',
      path,
    });
  }
  return entries;
}

function must(result: GitResult, action: string): string {
  if (!result.ok) {
    throw new UserError(`git ${action} failed${result.stderr ? `: ${result.stderr}` : ''}`);
  }
  return result.stdout;
}

function writeAllSync(fd: number, data: Buffer): void {
  let written = 0;
  while (written < data.length) {
    written += writeSync(fd, data, written, data.length - written);
  }
}

export class WorktreeCommitter {
  readonly #config: Config;
  readonly #store: Store;
  readonly #paths: Paths;
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(options: { config: Config; store: Store; paths: Paths }) {
    this.#config = options.config;
    this.#store = options.store;
    this.#paths = options.paths;
  }

  /** Computes the staged diff of explicit worktree files using an isolated index and temp object store. */
  async diff(request: WorktreeOperationRequest): Promise<WorktreeDiffResult> {
    const pre = await this.#verify(request);
    const relPaths = validateRelativePaths(request.paths);
    return this.#serialized(pre.commonGitDir, pre.ref, async () => {
      const verified = await this.#verify(request);
      const prepared = inspectWorktreeFiles(verified.worktreePath, relPaths);
      const scratch = mkdtempSync(join(tmpdir(), 'teamcli-stage-'));
      try {
        const emptyHome = join(scratch, 'home');
        const tempObjects = join(scratch, 'objects');
        const isolatedIndex = join(scratch, 'index');
        mkdirSync(emptyHome, { mode: 0o700 });
        mkdirSync(tempObjects, { mode: 0o700 });
        const env = gitBaseEnv({
          emptyHome,
          tmpDir: scratch,
          ownGitDir: verified.ownGitDir,
          commonGitDir: verified.commonGitDir,
          indexFile: isolatedIndex,
          objectDir: tempObjects,
          alternateObjectDir: join(verified.commonGitDir, 'objects'),
        });
        await this.#stageIntoIndex(env, verified.expectedHead, prepared);
        const raw = parseRawDiffZ(
          must(await runGit(['diff-index', '--cached', '--raw', '-z', '--no-renames', verified.expectedHead], env), 'diff-index'),
        );
        const patch = raw.length === 0
          ? ''
          : must(await runGit(['diff-index', '--cached', '-p', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', verified.expectedHead], env), 'diff-index');
        return {
          team: verified.team.name,
          seat: verified.seat.name,
          worktree: verified.worktreeName,
          branch: verified.branch,
          ref: verified.ref,
          head: verified.expectedHead,
          files: raw.map((entry) => ({
            path: entry.path,
            status: entry.status,
            mode: entry.status === 'D' ? null : entry.newMode,
          })),
          diff: patch,
        };
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }

  /**
   * Stages explicit worktree files into an isolated index, enforces the authenticated seat's own
   * `Agent` trailer, creates only the required Git objects, and atomically advances only the
   * seat's assigned branch ref with expected-old-SHA compare-and-swap.
   */
  async commit(request: WorktreeOperationRequest, hooks?: CommitTestHooks): Promise<WorktreeCommitResult> {
    const pre = await this.#verify(request);
    const relPaths = validateRelativePaths(request.paths);
    if (typeof request.message !== 'string') throw new UserError('commit needs a message');
    const rawMessage = request.message;
    const canonicalMessage = enforceAgentTrailer(rawMessage, pre.trailer);

    return this.#serialized(pre.commonGitDir, pre.ref, async () => {
      const verified = await this.#verify(request);
      const message = enforceAgentTrailer(rawMessage, verified.trailer);
      if (message !== canonicalMessage) {
        throw new UserError('refused: authenticated seat identity changed during commit');
      }
      const prepared = inspectWorktreeFiles(verified.worktreePath, relPaths);
      const preparedByPath = new Map(prepared.map((item) => [item.path, item]));
      const scratch = mkdtempSync(join(tmpdir(), 'teamcli-commit-'));
      const wtName = basename(verified.ownGitDir);
      const realIndexPath = join(verified.ownGitDir, 'index');
      const indexLockPath = join(verified.ownGitDir, 'index.lock');
      let ownsIndexLock = false;
      let indexLockFd: number | null = null;
      try {
        const emptyHome = join(scratch, 'home');
        const tempObjects = join(scratch, 'objects');
        const dryIndex = join(scratch, 'dry-index');
        const commitIndex = join(scratch, 'commit-index');
        mkdirSync(emptyHome, { mode: 0o700 });
        mkdirSync(tempObjects, { mode: 0o700 });

        // Phase 1: Stage into an isolated index with isolated temp objects (zero writes to shared .git).
        const dryEnv = gitBaseEnv({
          emptyHome,
          tmpDir: scratch,
          ownGitDir: verified.ownGitDir,
          commonGitDir: verified.commonGitDir,
          indexFile: dryIndex,
          objectDir: tempObjects,
          alternateObjectDir: join(verified.commonGitDir, 'objects'),
        });
        await this.#stageIntoIndex(dryEnv, verified.expectedHead, prepared);
        const rawChanges = parseRawDiffZ(
          must(await runGit(['diff-index', '--cached', '--raw', '-z', '--no-renames', verified.expectedHead], dryEnv), 'diff-index'),
        );
        if (rawChanges.length === 0) {
          throw new UserError('nothing to commit: staged paths match HEAD');
        }

        // Phase 2: Acquire the normal exclusive worktree index lock BEFORE writing shared objects or CAS.
        // Never remove a foreign lock if O_EXCL reports EEXIST.
        assertNoSymlinkComponents(verified.commonGitDir, `worktrees/${wtName}/index`);
        assertNoSymlinkComponents(verified.commonGitDir, `worktrees/${wtName}/index.lock`);
        try {
          indexLockFd = openSync(indexLockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          ownsIndexLock = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') {
            throw new UserError('refused: worktree index is locked (index.lock exists); aborting without changing HEAD or index');
          }
          if (code === 'ELOOP') {
            throw new UserError('refused: worktree index.lock is a symbolic link');
          }
          throw new UserError(`refused: cannot acquire worktree index lock: ${(error as Error).message}`);
        }

        // Refuse unfinished merge/rebase/cherry-pick/revert states and any pre-staged or unmerged entries
        // in the worktree's real index without modifying HEAD or the existing index.
        for (const stateFile of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
          if (existsSync(join(verified.ownGitDir, stateFile))) {
            throw new UserError(`refused: worktree has an unfinished Git operation (${stateFile}); finish or abort it before committing`);
          }
        }
        const realIndexStat = lstatSync(realIndexPath, { throwIfNoEntry: false });
        if (realIndexStat !== undefined) {
          if (!realIndexStat.isFile()) {
            throw new UserError('refused: worktree index is not a regular file');
          }
          const inspectEnv = gitBaseEnv({
            emptyHome,
            tmpDir: scratch,
            ownGitDir: verified.ownGitDir,
            commonGitDir: verified.commonGitDir,
            indexFile: realIndexPath,
          });
          const unmerged = must(await runGit(['ls-files', '--unmerged', '-z'], inspectEnv), 'ls-files');
          if (unmerged !== '') {
            throw new UserError('refused: worktree index has unmerged/conflicted entries; resolve conflicts before committing');
          }
          const preStaged = must(
            await runGit(['diff-index', '--cached', '--raw', '-z', '--no-renames', verified.expectedHead], inspectEnv),
            'diff-index',
          );
          if (preStaged !== '') {
            throw new UserError('refused: worktree index already has staged changes; unstage or commit them before using team commit');
          }
        }

        // Re-verify active turn, branch policy, gitdir links, and expected HEAD before writing shared objects.
        await this.#verify(request);

        const commitEnv = gitBaseEnv({
          emptyHome,
          tmpDir: scratch,
          ownGitDir: verified.ownGitDir,
          commonGitDir: verified.commonGitDir,
          indexFile: commitIndex,
          author: verified.author,
        });
        must(await runGit(['read-tree', verified.expectedHead], commitEnv), 'read-tree');

        // Apply deletions before additions/modifications to handle D/F replacements cleanly.
        for (const entry of rawChanges) {
          if (entry.status !== 'D') continue;
          must(await runGit(['update-index', '--force-remove', '--', entry.path], commitEnv), 'update-index');
        }
        for (const entry of rawChanges) {
          if (entry.status === 'D') continue;
          const item = preparedByPath.get(entry.path);
          if (item === undefined || item.kind !== 'file' || item.content === undefined || item.mode === undefined) {
            throw new UserError(`internal error: missing prepared file "${entry.path}"`);
          }
          // Only write a new blob object when the blob content actually differs from expected HEAD.
          const blobSha = entry.newSha === entry.oldSha
            ? entry.oldSha
            : must(await runGit(['hash-object', '-w', '--no-filters', '--stdin'], commitEnv, item.content), 'hash-object').trim();
          must(await runGit(['update-index', '--add', '--cacheinfo', item.mode, blobSha, entry.path], commitEnv), 'update-index');
        }

        const treeSha = must(await runGit(['write-tree'], commitEnv), 'write-tree').trim();
        if (!SHA_RE.test(treeSha)) throw new UserError('git write-tree did not return a valid tree SHA');

        const commitSha = must(
          await runGit(['commit-tree', treeSha, '-p', verified.expectedHead], commitEnv, message),
          'commit-tree',
        ).trim();
        if (!SHA_RE.test(commitSha)) throw new UserError('git commit-tree did not return a valid commit SHA');

        // Pre-write and fsync the prepared isolated index into our exclusively held index.lock BEFORE CAS
        // so write errors abort before HEAD moves and post-CAS publish is a single atomic rename.
        const preparedIndexBytes = readFileSync(commitIndex);
        writeAllSync(indexLockFd, preparedIndexBytes);
        fsyncSync(indexLockFd);
        closeSync(indexLockFd);
        indexLockFd = null;

        if (hooks?.beforeUpdateRef !== undefined) await hooks.beforeUpdateRef();

        // Final active-turn, per-turn branch policy, role capability, and metadata-link check right before CAS.
        const preCas = await this.#verify(request, { checkHead: false });
        if (
          preCas.turn.id !== verified.turn.id
          || preCas.branch !== verified.branch
          || preCas.ref !== verified.ref
          || preCas.worktreePath !== verified.worktreePath
          || preCas.commonGitDir !== verified.commonGitDir
          || preCas.ownGitDir !== verified.ownGitDir
          || preCas.trailer !== verified.trailer
        ) {
          throw new UserError('refused: turn, branch policy, or worktree binding changed before commit could complete');
        }

        const updated = await runGit(
          ['update-ref', '--no-deref', '-m', `team commit (${verified.seat.name}@${verified.team.name})`, verified.ref, commitSha, verified.expectedHead],
          commitEnv,
        );
        if (!updated.ok) {
          throw new UserError(`refused: ${verified.branch} moved before commit could complete${updated.stderr ? ` (${updated.stderr})` : ''}`);
        }

        // Atomically publish the prepared index under our lock. Any failure here happens AFTER CAS and
        // must clearly report the committed SHA rather than looking like an uncommitted failure.
        try {
          if (hooks?.beforeIndexPublish !== undefined) await hooks.beforeIndexPublish(commitSha);
          assertNoSymlinkComponents(verified.commonGitDir, `worktrees/${wtName}/index`);
          assertNoSymlinkComponents(verified.commonGitDir, `worktrees/${wtName}/index.lock`);
          renameSync(indexLockPath, realIndexPath);
          ownsIndexLock = false;
        } catch (error) {
          throw new UserError(
            `commit ${commitSha} succeeded on ${verified.branch} (${verified.ref}), but publishing worktree index failed: ${(error as Error).message}`,
            `HEAD is already at ${commitSha}; inspect the worktree index before retrying`,
          );
        }

        return {
          team: verified.team.name,
          seat: verified.seat.name,
          worktree: verified.worktreeName,
          branch: verified.branch,
          ref: verified.ref,
          parent: verified.expectedHead,
          sha: commitSha,
          files: rawChanges.map((entry) => ({
            path: entry.path,
            status: entry.status,
            mode: entry.status === 'D' ? null : entry.newMode,
          })),
          message,
          trailer: verified.trailer,
        };
      } finally {
        if (indexLockFd !== null) {
          try { closeSync(indexLockFd); } catch { /* ignore */ }
        }
        if (ownsIndexLock) {
          try { unlinkSync(indexLockPath); } catch { /* ignore */ }
        }
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }

  async #stageIntoIndex(env: Record<string, string>, expectedHead: string, prepared: PreparedFile[]): Promise<void> {
    must(await runGit(['read-tree', expectedHead], env), 'read-tree');
    const paths = prepared.map((item) => item.path);
    const existing = parseLsFilesStage(
      must(await runGit(['ls-files', '--stage', '-z', '--', ...paths], env), 'ls-files'),
    );
    for (const item of prepared) {
      const prior = existing.get(item.path);
      if (prior !== undefined && prior.mode !== '100644' && prior.mode !== '100755') {
        throw new UserError(`refused: "${item.path}" has unsupported Git mode ${prior.mode} in HEAD`);
      }
      if (item.kind === 'delete' && prior === undefined) {
        throw new UserError(`refused: path "${item.path}" does not exist in worktree or HEAD`);
      }
    }
    // Remove deleted files first so file/directory replacements succeed cleanly.
    for (const item of prepared) {
      if (item.kind !== 'delete') continue;
      must(await runGit(['update-index', '--force-remove', '--', item.path], env), 'update-index');
    }
    for (const item of prepared) {
      if (item.kind !== 'file' || item.content === undefined || item.mode === undefined) continue;
      const blobSha = must(await runGit(['hash-object', '-w', '--no-filters', '--stdin'], env, item.content), 'hash-object').trim();
      must(await runGit(['update-index', '--add', '--cacheinfo', item.mode, blobSha, item.path], env), 'update-index');
    }
  }

  async #verify(request: WorktreeOperationRequest, options: { checkHead?: boolean } = {}): Promise<VerifiedWorktree> {
    // 1. Strict active-turn & seat authentication, completely independent of `security.callers`.
    if (request.from !== undefined) {
      throw new UserError('refused: worktree commit cannot be forwarded over ssh');
    }
    if (request.client !== undefined) {
      throw new UserError('refused: a client may never run worktree commit');
    }
    if (typeof request.mark !== 'string' || request.mark === '') {
      throw new UserError('refused: commit requires an active seat turn (TEAM_TURN)');
    }
    const turn = this.#store.turnByMark(request.mark);
    if (turn === null || turn.ended !== null) {
      throw new UserError('refused: TEAM_TURN belongs to no active running turn');
    }
    if (request.caller.kind !== 'seat' || request.caller.team !== turn.team || request.caller.seat !== turn.seat) {
      throw new UserError('refused: commit is only for the authenticated seat of an active turn');
    }

    // 2. Validate explicit expected HEAD and branch arguments.
    if (typeof request.head !== 'string' || !SHA_RE.test(request.head) || request.head === ZERO_SHA) {
      throw new UserError('refused: --head must be a 40-character lowercase commit SHA');
    }
    if (typeof request.branch !== 'string' || request.branch.trim() === '') {
      throw new UserError('refused: --branch is required and must match the seat’s assigned branch');
    }

    // 3. Validate local team, seat, assigned worktree, and Git capability.
    const team = this.#config.team(turn.team);
    const entity = this.#config.entity(team.entity);
    const here = this.#config.thisMachine(entity);
    if (team.host !== here) {
      throw new UserError(`refused: ${team.name} runs on ${team.host}, not on this machine`);
    }
    const seat = team.seats[turn.seat];
    if (seat === undefined) {
      throw new UserError(`refused: ${team.name} has no seat "${turn.seat}"`);
    }
    if (seat.worktree === undefined) {
      throw new UserError(`refused: ${seat.name}@${team.name} has no assigned worktree`);
    }
    if (request.worktree !== undefined && (typeof request.worktree !== 'string' || request.worktree !== seat.worktree)) {
      throw new UserError(`refused: requested worktree "${String(request.worktree)}" does not match assigned worktree "${seat.worktree}"`);
    }

    const role = this.#config.role(team.entity, seat.role);
    const recipe = this.#config.recipe(team.entity, turn.lab);
    if (!role.write.includes('worktree')) {
      throw new UserError(`refused: role "${role.name}" cannot write to a worktree`);
    }
    if (!role.run.includes('git')) {
      throw new UserError(`refused: role "${role.name}" does not have git capability`);
    }
    if (role.deny.some((pattern) => matches(pattern, 'git commit') || matches(pattern, 'git add'))) {
      throw new UserError(`refused: role "${role.name}" denies git staging or committing`);
    }

    // 4. Bind assigned worktree folder, request cwd, and recorded turn binding.
    const worktreesRootStat = lstatSync(this.#paths.worktrees, { throwIfNoEntry: false });
    if (worktreesRootStat === undefined || !worktreesRootStat.isDirectory()) {
      throw new UserError('refused: worktrees folder is missing or invalid');
    }
    const teamWorktreesDir = join(this.#paths.worktrees, team.name);
    const teamWorktreesStat = lstatSync(teamWorktreesDir, { throwIfNoEntry: false });
    if (teamWorktreesStat === undefined || !teamWorktreesStat.isDirectory()) {
      throw new UserError(`refused: worktrees folder for ${team.name} is missing or invalid`);
    }
    const assignedWorktree = join(teamWorktreesDir, seat.worktree);
    const assignedStat = lstatSync(assignedWorktree, { throwIfNoEntry: false });
    if (assignedStat === undefined || !assignedStat.isDirectory()) {
      throw new UserError(`refused: assigned worktree ${assignedWorktree} is missing or is a symbolic link`);
    }
    const worktreePath = realpathSync(assignedWorktree);

    let cwdReal: string;
    try {
      cwdReal = realpathSync(request.cwd);
    } catch {
      throw new UserError('refused: request working directory does not exist');
    }
    if (cwdReal !== worktreePath) {
      throw new UserError('refused: commit must run from the seat’s assigned worktree root', `worktree root is ${assignedWorktree}`);
    }

    const binding = this.#store.turnBinding(turn.id);
    if (binding !== null && binding.realpath !== worktreePath) {
      throw new UserError('refused: active turn is not bound to the seat’s assigned worktree');
    }

    // 5. Bind trusted assigned seat branch (explicit seat.commitBranch or default team/worktree),
    //    reject protected or duplicate assignments, and verify both gitdir links + symlink-free metadata.
    const assignedBranch = seat.commitBranch ?? `${team.name}/${seat.worktree}`;
    checkCommitBranch(assignedBranch);
    const assignedRef = `refs/heads/${assignedBranch}`;
    if (request.branch !== assignedBranch) {
      throw new UserError(`refused: branch "${request.branch}" does not match assigned seat branch "${assignedBranch}"`);
    }
    const { commonGitDir, ownGitDir } = this.#verifyGitdirLinks(team, worktreePath, assignedBranch, assignedRef);
    this.#verifyUniqueBranchAssignment(team, seat, commonGitDir, assignedBranch);

    // 6. Verify expected HEAD matches current assigned branch commit AND HEAD commit.
    if (options.checkHead !== false) {
      const probeDir = mkdtempSync(join(tmpdir(), 'teamcli-probe-'));
      try {
        const emptyHome = join(probeDir, 'home');
        mkdirSync(emptyHome, { mode: 0o700 });
        const probeEnv = gitBaseEnv({
          emptyHome,
          tmpDir: probeDir,
          ownGitDir,
          commonGitDir,
          indexFile: join(probeDir, 'unused-index'),
        });
        const refRev = await runGit(['rev-parse', '--verify', '--end-of-options', `${assignedRef}^{commit}`], probeEnv);
        if (!refRev.ok) {
          throw new UserError(`refused: assigned branch "${assignedBranch}" has no valid commit`);
        }
        const actualRefHead = refRev.stdout.trim();
        const headRev = await runGit(['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], probeEnv);
        if (!headRev.ok || headRev.stdout.trim() !== actualRefHead) {
          throw new UserError('refused: worktree HEAD does not match assigned branch commit');
        }
        if (actualRefHead !== request.head) {
          throw new UserError(`refused: expected HEAD ${request.head} does not match current ${assignedBranch} (${actualRefHead})`);
        }
      } finally {
        rmSync(probeDir, { recursive: true, force: true });
      }
    }

    const model = turn.model !== null && turn.model.trim() !== '' ? turn.model.trim() : recipe.model;
    const trailer = formatAgentTrailer(model, role.name);
    const author = resolveCommitAuthor(team, seat, role, this.#config);

    return {
      turn,
      team,
      seat,
      role,
      worktreeName: seat.worktree,
      worktreePath,
      commonGitDir,
      ownGitDir,
      branch: assignedBranch,
      ref: assignedRef,
      expectedHead: request.head,
      author,
      trailer,
    };
  }

  #verifyGitdirLinks(
    team: Team,
    worktreePath: string,
    assignedBranch: string,
    assignedRef: string,
  ): { commonGitDir: string; ownGitDir: string } {
    const repoGit = join(team.root, '.git');
    const repoGitStat = lstatSync(repoGit, { throwIfNoEntry: false });
    if (repoGitStat === undefined || !repoGitStat.isDirectory()) {
      throw new UserError('refused: team repository .git directory is missing or invalid');
    }
    const commonGitDir = realpathSync(repoGit);
    if (basename(commonGitDir) !== '.git') {
      throw new UserError('refused: repository Git directory must be named .git');
    }

    // Forward link: <worktree>/.git -> gitdir: <common>/worktrees/<name>
    const dotGit = join(worktreePath, '.git');
    const dotGitStat = lstatSync(dotGit, { throwIfNoEntry: false });
    if (dotGitStat === undefined || !dotGitStat.isFile()) {
      throw new UserError('refused: worktree .git must be a regular linked-worktree file');
    }
    const dotGitText = readFileSync(dotGit, 'utf8').trim();
    const pointer = /^gitdir: ([^\0\r\n]+)$/.exec(dotGitText);
    if (pointer === null) {
      throw new UserError('refused: worktree .git does not contain a valid gitdir pointer');
    }
    const worktreesMetaDir = join(commonGitDir, 'worktrees');
    const worktreesMetaStat = lstatSync(worktreesMetaDir, { throwIfNoEntry: false });
    if (worktreesMetaStat === undefined || !worktreesMetaStat.isDirectory()) {
      throw new UserError('refused: shared Git worktrees directory is missing or invalid');
    }
    const ownCandidate = resolve(worktreePath, pointer[1]!);
    const ownStat = lstatSync(ownCandidate, { throwIfNoEntry: false });
    if (ownStat === undefined || !ownStat.isDirectory()) {
      throw new UserError('refused: linked worktree gitdir is missing or is a symbolic link');
    }
    const ownGitDir = realpathSync(ownCandidate);
    if (dirname(ownGitDir) !== worktreesMetaDir) {
      throw new UserError('refused: worktree gitdir does not belong to the team repository');
    }

    // Reverse link: <own>/gitdir -> <worktree>/.git
    const ownGitdirFile = join(ownGitDir, 'gitdir');
    const ownGitdirStat = lstatSync(ownGitdirFile, { throwIfNoEntry: false });
    if (ownGitdirStat === undefined || !ownGitdirStat.isFile()) {
      throw new UserError('refused: worktree reverse gitdir file is missing or invalid');
    }
    const backText = readFileSync(ownGitdirFile, 'utf8').trim();
    if (backText === '' || /[\0\r\n]/.test(backText)) {
      throw new UserError('refused: worktree reverse gitdir file is malformed');
    }
    const resolvedBack = resolve(ownGitDir, backText);
    let resolvedBackParent: string;
    try {
      resolvedBackParent = realpathSync(dirname(resolvedBack));
    } catch {
      throw new UserError('refused: worktree reverse gitdir points to a missing folder');
    }
    if (resolvedBackParent !== worktreePath || basename(resolvedBack) !== '.git') {
      throw new UserError('refused: worktree reverse gitdir link does not point back to the assigned worktree');
    }

    // Verify commondir if present points to the same commonGitDir without symlinks.
    const commondirFile = join(ownGitDir, 'commondir');
    const commondirStat = lstatSync(commondirFile, { throwIfNoEntry: false });
    if (commondirStat !== undefined) {
      if (!commondirStat.isFile()) {
        throw new UserError('refused: worktree commondir is not a regular file');
      }
      const commonRel = readFileSync(commondirFile, 'utf8').trim();
      if (commonRel === '' || /[\0\r\n]/.test(commonRel) || realpathSync(resolve(ownGitDir, commonRel)) !== commonGitDir) {
        throw new UserError('refused: worktree commondir does not point to the team repository .git');
      }
    }

    // Verify <own>/HEAD is a regular file pointing directly to the assigned seat branch ref.
    const ownHeadFile = join(ownGitDir, 'HEAD');
    const ownHeadStat = lstatSync(ownHeadFile, { throwIfNoEntry: false });
    if (ownHeadStat === undefined || !ownHeadStat.isFile()) {
      throw new UserError('refused: worktree HEAD is missing or is a symbolic link');
    }
    const headText = readFileSync(ownHeadFile, 'utf8').trim();
    const headMatch = /^ref: (refs\/heads\/[A-Za-z0-9._/-]+)$/.exec(headText);
    if (headMatch === null) {
      throw new UserError('refused: worktree HEAD is detached or does not point to a local branch');
    }
    const currentRef = headMatch[1]!;
    if (currentRef.split('/').some((part) => part === '' || part.startsWith('.') || part.endsWith('.lock'))) {
      throw new UserError('refused: worktree HEAD ref is invalid');
    }
    if (currentRef !== assignedRef) {
      const actualBranch = currentRef.slice('refs/heads/'.length);
      throw new UserError(`refused: worktree HEAD is on "${actualBranch}", not assigned branch "${assignedBranch}"`);
    }

    // Refuse if the shared repository root checkout itself has the assigned branch checked out.
    const rootHeadFile = join(commonGitDir, 'HEAD');
    const rootHeadStat = lstatSync(rootHeadFile, { throwIfNoEntry: false });
    if (rootHeadStat !== undefined && rootHeadStat.isFile()) {
      if (readFileSync(rootHeadFile, 'utf8').trim() === `ref: ${assignedRef}`) {
        throw new UserError(`refused: assigned branch "${assignedBranch}" is checked out in the main repository root`);
      }
    }

    // Verify no symlink components along any shared or worktree Git metadata path we touch.
    const wtName = basename(ownGitDir);
    for (const rel of [
      'objects',
      'packed-refs',
      'packed-refs.lock',
      assignedRef,
      `${assignedRef}.lock`,
      `logs/${assignedRef}`,
      `logs/${assignedRef}.lock`,
      `worktrees/${wtName}/HEAD`,
      `worktrees/${wtName}/HEAD.lock`,
      `worktrees/${wtName}/gitdir`,
      `worktrees/${wtName}/commondir`,
      `worktrees/${wtName}/index`,
      `worktrees/${wtName}/index.lock`,
      `worktrees/${wtName}/logs/HEAD`,
    ]) {
      assertNoSymlinkComponents(commonGitDir, rel);
    }

    return { commonGitDir, ownGitDir };
  }

  #verifyUniqueBranchAssignment(team: Team, seat: SeatConfig, commonGitDir: string, assignedBranch: string): void {
    const wanted = assignedBranch.toLowerCase();
    for (const otherTeam of this.#config.localTeams()) {
      let otherGitDir: string;
      try {
        otherGitDir = realpathSync(join(otherTeam.root, '.git'));
      } catch {
        continue;
      }
      if (otherGitDir !== commonGitDir) continue;
      for (const otherSeat of Object.values(otherTeam.seats)) {
        if (otherTeam.name === team.name && otherSeat.name === seat.name) continue;
        if (otherSeat.worktree === undefined) continue;
        const otherBranch = otherSeat.commitBranch ?? `${otherTeam.name}/${otherSeat.worktree}`;
        if (otherBranch.toLowerCase() !== wanted) continue;
        if (otherSeat.commitBranch !== undefined) {
          throw new UserError(`refused: branch "${assignedBranch}" is also assigned to ${otherSeat.name}@${otherTeam.name}`);
        }
        const otherRole = this.#config.role(otherTeam.entity, otherSeat.role);
        if (otherRole.write.includes('worktree') && otherRole.run.includes('git')) {
          throw new UserError(`refused: branch "${assignedBranch}" is also assigned to ${otherSeat.name}@${otherTeam.name}`);
        }
      }
    }
  }

  #serialized<T>(commonGitDir: string, ref: string, work: () => Promise<T>): Promise<T> {
    const key = `${commonGitDir}\0${ref}`;
    const next = (this.#locks.get(key) ?? Promise.resolve()).then(work, work);
    const quiet = next.catch(() => {});
    this.#locks.set(key, quiet);
    void quiet.then(() => { if (this.#locks.get(key) === quiet) this.#locks.delete(key); });
    return next;
  }
}
