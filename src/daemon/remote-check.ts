// Machine daemon `remote-check` engine: dispatches allowlisted checks to the check server set in machine config.
//
// Seats keep no network. A seat asks the machine daemon over its local socket (`daemon.sock`)
// to run an allowlisted heavy check (`typecheck`, `build`, or `test <files...>`) on the one
// fixed check server configured in machine config (`check_server` in
// `<home>/.config/team/config.yaml` or `config.json`).
//
// The seat never chooses the host, never chooses an arbitrary command, and never names a test
// path outside `test/`. The daemon bundles the seat's worktree `HEAD` only, copies the bundle
// to the check server over `scp`, unpacks a scratch clone over `ssh`, runs `bun install` and
// the allowlisted check, returns the log and real exit code, and always removes both the
// scratch clone and the remote bundle when the run finishes. One run at a time is queued per
// canonical worktree.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { entityFolders } from '../entities.ts';
import type { TeamFile } from '../file/types.ts';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from '../host/guarded-fs.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { readState, type State } from '../state.ts';
import { parseYaml, toValue } from '../yaml.ts';
import { machineConfigDir } from './paths.ts';
import type { HostedRoute } from './routes.ts';

export const REMOTE_CHECK_KINDS = ['typecheck', 'build', 'test', 'memory-gate'] as const;
export type RemoteCheckKind = (typeof REMOTE_CHECK_KINDS)[number];

/** Maximum test files in one `remote-check` request. */
export const REMOTE_CHECK_MAX_FILES = 64;

/** Maximum combined output captured in memory per run (2 MiB). */
export const REMOTE_CHECK_MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

/** Maximum log text returned inline over the daemon socket (256 KiB; full log stays on disk). */
export const REMOTE_CHECK_INLINE_LOG_BYTES = 256 * 1024;

/** Default run timeout for heavy remote checks (10 minutes). */
export const REMOTE_CHECK_DEADLINE_MS = 10 * 60_000;

/** Run timeout for the 20-minute pre-release memory gate (30 minutes). */
export const REMOTE_CHECK_MEMORY_GATE_DEADLINE_MS = 30 * 60_000;

/** Strict SSH target syntax for `check_server`: no leading dash, no spaces, no shell chars. */
export const CHECK_SERVER_TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;

/** Strict relative path inside `test/`: alphanumeric, `.`, `_`, `-`, `/` only. */
export const REMOTE_TEST_FILE_PATTERN = /^test\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;

/** Safe per-run identifier derived from sanitized branch/sha/random hex. */
export const REMOTE_RUN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/;

/** Full 40-hex commit object id. */
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

/** Request keys that attempt to override or pick the check server. Always refused. */
export const FORBIDDEN_HOST_FIELDS = [
  'host',
  'server',
  'target',
  'remote',
  'check_server',
  'checkServer',
] as const;

/** Shared SSH options: no prompts, no unknown/changed host keys, bounded connect wait. */
export const SSH_COMMON_OPTIONS = [
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', 'ConnectTimeout=10',
] as const;

export type RemoteCheckErrorCode =
  | 'remote-check.unconfigured'
  | 'remote-check.config'
  | 'remote-check.invalid'
  | 'remote-check.worktree'
  | 'remote-check.ssh'
  | 'remote-check.bundle'
  | 'remote-check.failed';

export type RemoteCheckResult = {
  exitCode: number;
  sha: string;
  check: RemoteCheckKind;
  files: string[];
  log: string;
  logPath: string | null;
  truncated: boolean;
  durationMs: number;
};

export type RemoteCheckAnswer =
  | { ok: true; result: RemoteCheckResult }
  | { ok: false; code: RemoteCheckErrorCode; message: string };

export type CheckServerConfig =
  | { ok: true; host: string; source: string }
  | { ok: false; code: 'remote-check.unconfigured' | 'remote-check.config'; message: string };

export type RemoteCheckExecOptions = {
  stdin?: string;
  timeoutMs?: number;
  maxCaptureBytes?: number;
};

export type RemoteCheckExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  error?: string;
};

export type RemoteCheckExec = (
  command: string,
  args: readonly string[],
  options?: RemoteCheckExecOptions,
) => Promise<RemoteCheckExecResult>;

export type RemoteCheckRunInput = {
  worktree: string;
  check: RemoteCheckKind;
  files?: readonly string[];
};

export type RemoteCheckRunner = {
  run(input: RemoteCheckRunInput): Promise<RemoteCheckAnswer>;
};

export type RemoteCheckPrincipalCheck = (input: {
  route: HostedRoute;
  team: TeamFile;
  claim: { seat: string; pane: string };
  now: Date;
}) => Promise<{ kind: 'verified'; seat: string; pane: string } | { kind: 'refused'; why: string }>;

/**
 * Static remote runner script fed over stdin to `/bin/sh -s -- <runId> <sha> <check> [files...]`.
 * Positional arguments are never interpolated into source text, and the EXIT trap removes both
 * the scratch clone and the transferred bundle whether the check passes, fails, or is interrupted.
 */
export const REMOTE_CHECK_SCRIPT = `set -u
export PATH="$HOME/.local/node/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH"
run_id="$1"
sha="$2"
check="$3"
shift 3
base="$HOME/worktrees/teamcli-runs"
bundle="$base/bundles/$run_id.bundle"
scratch="$base/$run_id"
cleanup() {
  rm -rf -- "$scratch" "$bundle"
}
trap cleanup EXIT INT TERM HUP
git clone -q -- "$bundle" "$scratch" || { printf '%s\\n' 'check server: clone failed' >&2; exit 2; }
git -C "$scratch" -c advice.detachedHead=false checkout -q --detach "$sha" -- || { printf '%s\\n' 'check server: checkout failed' >&2; exit 2; }
cd "$scratch" || exit 2
bun install >/dev/null 2>&1 || { printf '%s\\n' 'check server: bun install failed' >&2; exit 2; }
case "$check" in
  typecheck)
    bun run typecheck
    exit $?
    ;;
  build)
    bun run build
    exit $?
    ;;
  memory-gate)
    bun scripts/memory-gate.ts
    exit $?
    ;;
  test)
    if [ "$#" -lt 1 ]; then
      printf '%s\\n' 'check server: test requires at least one file' >&2
      exit 2
    fi
    overall=0
    for f in "$@"; do
      printf '=== %s ===\\n' "$f"
      bun test "$f"
      rc=$?
      printf 'exit %s\\n' "$rc"
      if [ "$rc" -ne 0 ] && [ "$overall" -eq 0 ]; then
        overall="$rc"
      fi
    done
    exit "$overall"
    ;;
  *)
    printf '%s\\n' 'check server: unsupported check' >&2
    exit 2
    ;;
esac
`;

/** The machine config files searched in order for `check_server`. */
export function checkServerConfigPaths(home: string = homedir()): readonly [string, string] {
  const dir = machineConfigDir(home);
  return [join(dir, 'config.yaml'), join(dir, 'config.json')];
}

/** Where the daemon keeps per-run remote-check logs (`0600` inside `0700`). */
export function remoteCheckLogsDir(home: string = homedir()): string {
  return join(machineConfigDir(home), 'remote-check-logs');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the one fixed check server target (`check_server`) from machine config
 * (`<home>/.config/team/config.yaml` or `config.json`). Never reads credentials or SSH keys.
 * Refuses symlinks, group/world-writable files, and invalid target syntax.
 */
export function readCheckServerConfig(home: string = homedir()): CheckServerConfig {
  const candidates = checkServerConfigPaths(home);
  const ownUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const path of candidates) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return {
        ok: false,
        code: 'remote-check.config',
        message: `machine config (${basename(path)}) could not be read for the check server`,
      };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        ok: false,
        code: 'remote-check.config',
        message: `machine config (${basename(path)}) must be a regular file, not a link`,
      };
    }
    if (ownUid !== null && stat.uid !== ownUid) {
      return {
        ok: false,
        code: 'remote-check.config',
        message: `machine config (${basename(path)}) is not owned by this user`,
      };
    }
    if ((stat.mode & 0o022) !== 0) {
      return {
        ok: false,
        code: 'remote-check.config',
        message: `machine config (${basename(path)}) is writable by group or other; fix its mode before using the check server`,
      };
    }
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      return {
        ok: false,
        code: 'remote-check.config',
        message: `machine config (${basename(path)}) could not be read for the check server`,
      };
    }
    let parsed: unknown;
    try {
      if (path.endsWith('.json')) {
        parsed = JSON.parse(raw);
      } else {
        parsed = toValue(parseYaml(raw));
      }
    } catch {
      return {
        ok: false,
        code: 'remote-check.config',
        message: `machine config (${basename(path)}) could not be parsed for the check server`,
      };
    }
    if (!isRecord(parsed)) {
      if (parsed === null || parsed === undefined) continue;
      return {
        ok: false,
        code: 'remote-check.config',
        message: `machine config (${basename(path)}) must be a map`,
      };
    }
    const value = parsed.check_server;
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || !CHECK_SERVER_TARGET_PATTERN.test(value)) {
      return {
        ok: false,
        code: 'remote-check.config',
        message: 'check_server in machine config must be a plain SSH host target (letters, digits, ., _, -, @)',
      };
    }
    return { ok: true, host: value, source: path };
  }
  return {
    ok: false,
    code: 'remote-check.unconfigured',
    message: 'the check server is not configured; set check_server in ~/.config/team/config.yaml or config.json',
  };
}

/** Validates that `raw` is one of the allowlisted checks: `typecheck`, `build`, `test`, or `memory-gate`. */
export function validateRemoteCheckKind(raw: unknown): { ok: true; check: RemoteCheckKind } | { ok: false; message: string } {
  if (raw === 'typecheck' || raw === 'build' || raw === 'test' || raw === 'memory-gate') {
    return { ok: true, check: raw };
  }
  return {
    ok: false,
    message: 'remote check must be one of: typecheck, build, test <files...>, memory-gate',
  };
}

/** Validates one relative test file path under `test/`. No traversal, no shell chars, no leading dash. */
export function validateRemoteTestPath(raw: unknown): { ok: true; path: string } | { ok: false; message: string } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 300) {
    return { ok: false, message: 'each test path must be a non-empty relative path under test/' };
  }
  if (!REMOTE_TEST_FILE_PATTERN.test(raw)) {
    return { ok: false, message: `invalid test path "${raw}"; only paths inside test/ with safe characters are allowed` };
  }
  const segments = raw.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment.startsWith('-')) {
      return { ok: false, message: `invalid test path "${raw}"; traversal and option-like segments are refused` };
    }
  }
  return { ok: true, path: raw };
}

/** Validates a `(check, files)` pair against the strict allowlist. */
export function validateRemoteCheckSpec(
  checkRaw: unknown,
  filesRaw: unknown,
): { ok: true; check: RemoteCheckKind; files: string[] } | { ok: false; message: string } {
  const kind = validateRemoteCheckKind(checkRaw);
  if (!kind.ok) return kind;
  if (kind.check === 'typecheck' || kind.check === 'build' || kind.check === 'memory-gate') {
    if (filesRaw === undefined) return { ok: true, check: kind.check, files: [] };
    if (!Array.isArray(filesRaw) || filesRaw.length > 0) {
      return { ok: false, message: `remote check "${kind.check}" takes no file paths` };
    }
    return { ok: true, check: kind.check, files: [] };
  }
  if (!Array.isArray(filesRaw) || filesRaw.length === 0) {
    return { ok: false, message: 'remote check "test" requires at least one file under test/' };
  }
  if (filesRaw.length > REMOTE_CHECK_MAX_FILES) {
    return { ok: false, message: `remote check "test" accepts at most ${REMOTE_CHECK_MAX_FILES} files per run` };
  }
  const validated: string[] = [];
  for (const item of filesRaw) {
    const one = validateRemoteTestPath(item);
    if (!one.ok) return one;
    validated.push(one.path);
  }
  return { ok: true, check: 'test', files: validated };
}

function pathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonicalExisting(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Verifies every named test file exists inside `<worktree>/test` and does not escape via symlinks.
 */
export function verifyTestFilesInWorktree(
  worktree: string,
  files: readonly string[],
): { ok: true } | { ok: false; message: string } {
  if (files.length === 0) return { ok: true };
  const testDir = canonicalExisting(join(worktree, 'test'));
  if (testDir === null) {
    return { ok: false, message: 'worktree has no test/ directory' };
  }
  for (const file of files) {
    const valid = validateRemoteTestPath(file);
    if (!valid.ok) return valid;
    const target = join(worktree, file);
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      return { ok: false, message: `test file not found in worktree: ${file}` };
    }
    if (!pathWithin(testDir, real) || real === testDir) {
      return { ok: false, message: `test path "${file}" resolves outside test/` };
    }
    try {
      if (!lstatSync(real).isFile()) {
        return { ok: false, message: `test path "${file}" is not a regular file` };
      }
    } catch {
      return { ok: false, message: `test path "${file}" could not be read` };
    }
  }
  return { ok: true };
}

function gitCommonDirOf(dir: string): string | null {
  const dotGit = join(dir, '.git');
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return canonicalExisting(dotGit);
  if (!stat.isFile()) return null;
  try {
    const raw = readFileSync(dotGit, 'utf8').trim();
    const match = raw.match(/^gitdir:\s*(.+)$/);
    if (!match?.[1]) return null;
    const gitDir = resolve(dir, match[1].trim());
    const commondirFile = join(gitDir, 'commondir');
    if (existsSync(commondirFile)) {
      const common = readFileSync(commondirFile, 'utf8').trim();
      return canonicalExisting(resolve(gitDir, common));
    }
    return canonicalExisting(gitDir);
  } catch {
    return null;
  }
}

/**
 * Verifies that `worktree` is an existing git worktree belonging to `seatName` / `route`, and
 * does not point into another seat's worktree folder or an unrelated directory on the machine.
 */
export function verifyWorktreeForSeat(input: {
  home: string;
  route: HostedRoute;
  team: TeamFile;
  seatName: string;
  worktree: string;
  state?: State | null;
}): { ok: true; worktree: string } | { ok: false; message: string } {
  const { home, route, team, seatName } = input;
  if (!isAbsolute(input.worktree) || input.worktree.includes('\0') || /[\r\n]/.test(input.worktree)) {
    return { ok: false, message: 'worktree must be an absolute path' };
  }
  const canonical = canonicalExisting(input.worktree);
  if (canonical === null) {
    return { ok: false, message: 'worktree path does not exist' };
  }
  try {
    if (!lstatSync(canonical).isDirectory()) {
      return { ok: false, message: 'worktree path is not a directory' };
    }
  } catch {
    return { ok: false, message: 'worktree path could not be read' };
  }
  const wtCommon = gitCommonDirOf(canonical);
  if (wtCommon === null) {
    return { ok: false, message: 'worktree is not a git repository or worktree' };
  }

  const state = input.state ?? readState(join(route.root, '.agents'));
  const sessionState = state.sessions[route.session];
  const otherSeats = new Set(team.seats.map((seat) => seat.name).filter((name) => name !== seatName));

  // Explicit denial: never allow another seat's recorded worktree in this session.
  if (sessionState?.worktrees) {
    for (const record of Object.values(sessionState.worktrees)) {
      const recPath = canonicalExisting(record.path);
      if (recPath !== null && pathWithin(recPath, canonical) && record.seat !== undefined && record.seat !== seatName) {
        return { ok: false, message: `worktree belongs to another seat (${record.seat})` };
      }
    }
  }

  // Explicit denial: under entity worktrees, never allow another seat's `<worktrees>/<otherSeat>` tree.
  let entityWorktreesDir: string | null = null;
  if (team.entity) {
    const folders = entityFolders(home, team.entity);
    if (folders.ok && folders.worktrees !== null) {
      entityWorktreesDir = canonicalExisting(folders.worktrees);
    }
  }
  if (entityWorktreesDir !== null) {
    for (const other of otherSeats) {
      const otherDir = canonicalExisting(join(entityWorktreesDir, other));
      if (otherDir !== null && pathWithin(otherDir, canonical)) {
        return { ok: false, message: `worktree belongs to another seat (${other})` };
      }
    }
  }

  // Allowed match 1: the team's own canonical root.
  const teamRoot = canonicalExisting(route.root);
  if (teamRoot !== null && canonical === teamRoot) {
    return { ok: true, worktree: canonical };
  }

  // Allowed match 2: the seat's declared cwd (when set explicitly).
  const declaredSeat = team.seats.find((seat) => seat.name === seatName);
  if (declaredSeat && declaredSeat.cwd && declaredSeat.cwd !== '.') {
    const seatCwd = canonicalExisting(resolve(route.root, declaredSeat.cwd));
    if (seatCwd !== null && pathWithin(seatCwd, canonical)) {
      return { ok: true, worktree: canonical };
    }
  }

  // Allowed match 3: a worktree recorded in session state for this seat (or unowned).
  if (sessionState?.worktrees) {
    for (const record of Object.values(sessionState.worktrees)) {
      const recPath = canonicalExisting(record.path);
      if (recPath !== null && pathWithin(recPath, canonical) && (record.seat === undefined || record.seat === seatName)) {
        return { ok: true, worktree: canonical };
      }
    }
  }

  // Allowed match 4: inside `<entity.worktrees>/<seatName>` (or `<entity.worktrees>` for worktree-mode teams).
  if (entityWorktreesDir !== null) {
    const ownDir = canonicalExisting(join(entityWorktreesDir, seatName));
    if (ownDir !== null && pathWithin(ownDir, canonical)) {
      return { ok: true, worktree: canonical };
    }
    if (team.workspace.mode === 'worktree' && pathWithin(entityWorktreesDir, canonical)) {
      return { ok: true, worktree: canonical };
    }
  }

  // Allowed match 5: inside `team.workspace.path` when declared.
  if (team.workspace.path !== null && team.workspace.path !== '') {
    const wsPath = canonicalExisting(resolve(route.root, team.workspace.path));
    if (wsPath !== null && pathWithin(wsPath, canonical)) {
      return { ok: true, worktree: canonical };
    }
  }

  // Allowed match 6: a git worktree sharing its git common dir with the team's checkout root.
  if (teamRoot !== null) {
    const rootCommon = gitCommonDirOf(teamRoot);
    if (rootCommon !== null && rootCommon === wtCommon) {
      return { ok: true, worktree: canonical };
    }
  }

  return { ok: false, message: 'worktree does not belong to this seat or team' };
}

/** Exact argv for `git` to resolve `HEAD` in `worktree`. */
export function buildGitHeadArgs(worktree: string): string[] {
  return ['-C', worktree, 'rev-parse', '--verify', 'HEAD'];
}

/** Exact argv for `git` to bundle `HEAD` only (no remotes, no untracked files). */
export function buildGitBundleArgs(worktree: string, localBundlePath: string): string[] {
  return ['-C', worktree, 'bundle', 'create', localBundlePath, 'HEAD'];
}

/** Exact argv for `ssh` to ensure the remote bundle staging folder exists on the check server. */
export function buildRemotePrepArgs(host: string): string[] {
  assertValidHost(host);
  return [...SSH_COMMON_OPTIONS, '--', host, 'mkdir -p -- "$HOME/worktrees/teamcli-runs/bundles"'];
}

/** Exact argv for `scp` to copy the worktree bundle to the check server. */
export function buildRemoteScpArgs(host: string, localBundlePath: string, runId: string): string[] {
  assertValidHost(host);
  assertValidRunId(runId);
  return [
    '-q',
    ...SSH_COMMON_OPTIONS,
    '--',
    localBundlePath,
    `${host}:worktrees/teamcli-runs/bundles/${runId}.bundle`,
  ];
}

/**
 * Exact argv for `ssh` to run `REMOTE_CHECK_SCRIPT` (supplied on stdin) on the check server.
 * Re-validates every parameter so no caller can inject shell syntax or options.
 */
export function buildRemoteRunSshArgs(
  host: string,
  runId: string,
  sha: string,
  check: RemoteCheckKind,
  files: readonly string[],
): string[] {
  assertValidHost(host);
  assertValidRunId(runId);
  if (!GIT_SHA_PATTERN.test(sha)) {
    throw new Error('invalid commit sha for remote check');
  }
  const spec = validateRemoteCheckSpec(check, files);
  if (!spec.ok) {
    throw new Error(spec.message);
  }
  return [
    ...SSH_COMMON_OPTIONS,
    '--',
    host,
    '/bin/sh',
    '-s',
    '--',
    runId,
    sha,
    spec.check,
    ...spec.files,
  ];
}

function assertValidHost(host: string): void {
  if (!CHECK_SERVER_TARGET_PATTERN.test(host)) {
    throw new Error('invalid check server target');
  }
}

function assertValidRunId(runId: string): void {
  if (!REMOTE_RUN_ID_PATTERN.test(runId)) {
    throw new Error('invalid remote check run id');
  }
}

/** Builds a safe, collision-free per-run identifier from a SHA and random nonce. */
export function makeRemoteRunId(sha: string, nonce: string = randomBytes(6).toString('hex')): string {
  const shortSha = sha.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 9) || 'head';
  const safeNonce = nonce.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 12) || '000000';
  return `rc-${shortSha}-${safeNonce}`;
}

/** Replaces any literal occurrence of the configured host target so errors name only "the check server". */
function redactHost(text: string, host: string): string {
  if (!host) return text;
  const parts = new Set<string>([host]);
  const at = host.indexOf('@');
  if (at >= 0 && at + 1 < host.length) parts.add(host.slice(at + 1));
  let out = text;
  for (const part of parts) {
    if (part.length > 0) out = out.split(part).join('the check server');
  }
  return out;
}

/** Classifies SSH/SCP transport failures into clear role-named diagnostics without reading keys. */
export function classifySshFailure(stderr: string, host: string): string {
  const lower = stderr.toLowerCase();
  if (lower.includes('host key verification failed') || lower.includes('remote host identification has changed')) {
    return 'SSH host key for the check server is not trusted; set up SSH access to the check server before running remote checks';
  }
  if (
    lower.includes('permission denied')
    || lower.includes('authentication failed')
    || lower.includes('no more authentication methods')
    || lower.includes('publickey')
  ) {
    return 'SSH authentication to the check server is not set up (non-interactive SSH was refused); configure your SSH agent or key config for the check server';
  }
  if (
    lower.includes('could not resolve hostname')
    || lower.includes('connection refused')
    || lower.includes('operation timed out')
    || lower.includes('connection timed out')
    || lower.includes('no route to host')
  ) {
    return 'could not reach the check server over SSH; check SSH configuration and connectivity';
  }
  const firstLine = redactHost(stderr.trim().split('\n')[0] ?? '', host).trim();
  return firstLine
    ? `SSH to the check server failed: ${firstLine}`
    : 'SSH to the check server failed; verify SSH access to the check server is set up';
}

/** Default async process runner (`shell: false`, bounded capture, stdin support, hard timeout). */
export const realRemoteCheckExec: RemoteCheckExec = (command, args, options = {}) => {
  hostedCommit('node:child_process.spawn');
  const maxCapture = options.maxCaptureBytes ?? REMOTE_CHECK_MAX_CAPTURE_BYTES;
  const timeoutMs = options.timeoutMs ?? REMOTE_CHECK_DEADLINE_MS;
  return new Promise((resolveDone) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let captured = 0;

    const append = (which: 'stdout' | 'stderr', chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      if (captured >= maxCapture) return;
      const remaining = maxCapture - captured;
      const slice = text.length <= remaining ? text : text.slice(0, remaining);
      captured += slice.length;
      if (which === 'stdout') stdout += slice;
      else stderr += slice;
    };

    const child = spawn(command, [...args], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref();

    const finish = (result: RemoteCheckExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone(result);
    };

    child.stdout.on('data', (chunk: Buffer) => append('stdout', chunk));
    child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
    child.stdin.on('error', () => {
      // A remote process that closes early raises EPIPE on stdin; exit code reports the failure.
    });
    child.on('error', (error: Error) => {
      finish({ exitCode: null, stdout, stderr, timedOut, error: error.message });
    });
    child.on('close', (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut });
    });

    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin, 'utf8');
    } else {
      child.stdin.end();
    }
  });
};

function persistRemoteCheckLog(home: string, runId: string, content: string): string | null {
  try {
    const dir = remoteCheckLogsDir(home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const path = join(dir, `${runId}.log`);
    writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  } catch {
    return null;
  }
}

function boundInlineLog(full: string): { log: string; truncated: boolean } {
  if (full.length <= REMOTE_CHECK_INLINE_LOG_BYTES) {
    return { log: full, truncated: false };
  }
  const kept = full.slice(full.length - REMOTE_CHECK_INLINE_LOG_BYTES);
  return { log: kept, truncated: true };
}

/**
 * Creates a daemon-side remote-check runner that serializes runs per canonical worktree (FIFO)
 * while allowing distinct worktrees to progress independently.
 */
export function createRemoteCheckRunner(deps: {
  home: string;
  exec?: RemoteCheckExec;
  now?: () => Date;
  nonce?: () => string;
  timeoutMs?: number;
}): RemoteCheckRunner {
  const exec = deps.exec ?? realRemoteCheckExec;
  const now = deps.now ?? (() => new Date());
  const nextNonce = deps.nonce ?? (() => randomBytes(6).toString('hex'));
  const timeoutMs = deps.timeoutMs ?? REMOTE_CHECK_DEADLINE_MS;
  const perWorktree = new Map<string, Promise<void>>();

  const executeOne = async (worktree: string, check: RemoteCheckKind, files: string[]): Promise<RemoteCheckAnswer> => {
    const startedAt = now().getTime();

    const server = readCheckServerConfig(deps.home);
    if (!server.ok) {
      return { ok: false, code: server.code, message: server.message };
    }

    const filesOk = verifyTestFilesInWorktree(worktree, files);
    if (!filesOk.ok) {
      return { ok: false, code: 'remote-check.invalid', message: filesOk.message };
    }

    const head = await exec('git', buildGitHeadArgs(worktree), { timeoutMs: 30_000 });
    if (head.error || head.exitCode !== 0) {
      return {
        ok: false,
        code: 'remote-check.worktree',
        message: 'worktree has no valid HEAD commit to bundle',
      };
    }
    const sha = head.stdout.trim();
    if (!GIT_SHA_PATTERN.test(sha)) {
      return {
        ok: false,
        code: 'remote-check.worktree',
        message: 'worktree HEAD could not be resolved to a commit hash',
      };
    }

    const runId = makeRemoteRunId(sha, nextNonce());
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'teamcli-remote-check-'));
      chmodSync(tempDir, 0o700);
      const localBundle = join(tempDir, `${runId}.bundle`);

      const bundled = await exec('git', buildGitBundleArgs(worktree, localBundle), { timeoutMs: 60_000 });
      if (bundled.error || bundled.exitCode !== 0) {
        return {
          ok: false,
          code: 'remote-check.bundle',
          message: 'failed to create git bundle for worktree HEAD',
        };
      }

      const prep = await exec('ssh', buildRemotePrepArgs(server.host), { timeoutMs: 30_000 });
      if (prep.error || prep.exitCode !== 0) {
        return {
          ok: false,
          code: 'remote-check.ssh',
          message: classifySshFailure(prep.stderr || prep.error || '', server.host),
        };
      }

      const copied = await exec('scp', buildRemoteScpArgs(server.host, localBundle, runId), { timeoutMs: 120_000 });
      if (copied.error || copied.exitCode !== 0) {
        return {
          ok: false,
          code: 'remote-check.ssh',
          message: classifySshFailure(copied.stderr || copied.error || '', server.host),
        };
      }

      const runTimeoutMs = deps.timeoutMs ?? (check === 'memory-gate' ? REMOTE_CHECK_MEMORY_GATE_DEADLINE_MS : REMOTE_CHECK_DEADLINE_MS);
      const ran = await exec(
        'ssh',
        buildRemoteRunSshArgs(server.host, runId, sha, check, files),
        { stdin: REMOTE_CHECK_SCRIPT, timeoutMs: runTimeoutMs },
      );

      if (ran.timedOut) {
        return {
          ok: false,
          code: 'remote-check.failed',
          message: 'the remote check timed out on the check server',
        };
      }
      if (ran.error) {
        return {
          ok: false,
          code: 'remote-check.ssh',
          message: classifySshFailure(ran.error, server.host),
        };
      }
      if (ran.exitCode === 255) {
        return {
          ok: false,
          code: 'remote-check.ssh',
          message: classifySshFailure(ran.stderr, server.host),
        };
      }

      const combined = ran.stderr
        ? (ran.stdout && !ran.stdout.endsWith('\n') ? `${ran.stdout}\n${ran.stderr}` : `${ran.stdout}${ran.stderr}`)
        : ran.stdout;
      const logPath = persistRemoteCheckLog(deps.home, runId, combined);
      const { log, truncated } = boundInlineLog(combined);
      const exitCode = ran.exitCode ?? 2;

      return {
        ok: true,
        result: {
          exitCode,
          sha,
          check,
          files: [...files],
          log,
          logPath,
          truncated,
          durationMs: Math.max(0, now().getTime() - startedAt),
        },
      };
    } finally {
      if (tempDir !== null) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort local scratch cleanup.
        }
      }
    }
  };

  return {
    async run(input: RemoteCheckRunInput): Promise<RemoteCheckAnswer> {
      const spec = validateRemoteCheckSpec(input.check, input.files);
      if (!spec.ok) {
        return { ok: false, code: 'remote-check.invalid', message: spec.message };
      }
      if (!isAbsolute(input.worktree) || input.worktree.includes('\0') || /[\r\n]/.test(input.worktree)) {
        return { ok: false, code: 'remote-check.worktree', message: 'worktree must be an absolute path' };
      }
      const canonical = canonicalExisting(input.worktree);
      if (canonical === null) {
        return { ok: false, code: 'remote-check.worktree', message: 'worktree path does not exist' };
      }

      // Queue one run at a time per canonical worktree (FIFO).
      const prior = perWorktree.get(canonical) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
      });
      const tail = prior.then(() => gate);
      perWorktree.set(canonical, tail);

      await prior;
      try {
        return await executeOne(canonical, spec.check, spec.files);
      } finally {
        release();
        if (perWorktree.get(canonical) === tail) {
          perWorktree.delete(canonical);
        }
      }
    },
  };
}
