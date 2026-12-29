// Once-per-day per-user deprecation notice on interactive stderr.
//
// Emits a single plain line to stderr at most once per local calendar day per user, keeping
// stdout, --json output, non-interactive scripts, CI, hooks, MCP servers, and background daemons
// untouched. Deduplication uses POSIX O_CREAT | O_EXCL | O_NOFOLLOW on a dated marker file under
// `<home>/.config/team/notices/`, so concurrent invocations race cleanly in the kernel with no
// lock files, no network calls, and graceful skipping whenever state cannot be accessed safely.
import { closeSync, constants, lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { openSync, unlinkSync, writeSync } from './host/guarded-fs.ts';
import type { Io } from './io.ts';
import { makeOwnFolder, OWN_FOLDER_MODE } from './own-folder.ts';

export const DEPRECATION_NOTICE =
  'TeamCLI 0.5 is deprecated. Try 1.0 with npm i -g team@next. Migration guide: https://teamcli.io/docs/migrating/';

const MARKER_PREFIX = 'deprecation-0.5-';
const MARKER_SUFFIX = '.stamp';
const MARKER_FILENAME_RE = /^deprecation-0\.5-(\d{4})-(\d{2})-(\d{2})\.stamp$/;

/** Commands that run as daemons, servers, hooks, or machine protocols and must never print notices. */
const SUPPRESSED_COMMANDS: readonly string[] = [
  'conformance-adapter',
  'presence-hook',
  'daemon',
  'watch',
  'broker',
  'bus',
  'mcp',
];

/** Local calendar date (`YYYY-MM-DD`) so a user sees at most one notice per local day. */
export function localDayStamp(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isTruthyCi(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

/** Whether this invocation is an interactive human CLI run eligible to show the deprecation notice. */
export function shouldConsiderDeprecationNotice(argv: readonly string[], io: Pick<Io, 'env' | 'stderrIsTTY' | 'handoverOwner' | 'legacyRelay'>): boolean {
  if (io.stderrIsTTY !== true) return false;
  if (io.handoverOwner !== undefined || io.legacyRelay === true) return false;
  if (isTruthyCi(io.env.CI)) return false;
  if (argv.includes('--json')) return false;
  const first = argv[0];
  if (first !== undefined && SUPPRESSED_COMMANDS.includes(first)) return false;
  return true;
}

/** Resolves the per-user state root (`<home>/.config/team`), or null if no safe absolute home exists. */
export function resolveNoticeTeamDir(env: Record<string, string | undefined>): string | null {
  const fromEnv = env.HOME;
  if (fromEnv !== undefined) {
    if (fromEnv === '' || !isAbsolute(fromEnv)) return null;
    return join(fromEnv, '.config', 'team');
  }
  try {
    const fallback = homedir();
    return fallback !== '' && isAbsolute(fallback) ? join(fallback, '.config', 'team') : null;
  } catch {
    return null;
  }
}

function isOwnedRealDir(path: string): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined || !st.isDirectory() || st.isSymbolicLink()) return false;
  const uid = process.getuid?.();
  return uid === undefined || st.uid === uid;
}

function parseStrictMarkerDate(entry: string): string | null {
  const match = MARKER_FILENAME_RE.exec(entry);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function pruneOldMarkers(noticesDir: string, currentDay: string): void {
  try {
    const uid = process.getuid?.();
    for (const entry of readdirSync(noticesDir)) {
      const entryDay = parseStrictMarkerDate(entry);
      if (entryDay === null || entryDay >= currentDay) continue;
      const target = join(noticesDir, entry);
      const st = lstatSync(target, { throwIfNoEntry: false });
      if (st !== undefined && st.isFile() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid)) {
        try { unlinkSync(target); } catch { /* best-effort cleanup */ }
      }
    }
  } catch {
    // Cleanup is best-effort only.
  }
}

/**
 * Atomically claims today's per-user deprecation notice marker using `O_CREAT | O_EXCL | O_NOFOLLOW`.
 * Returns `true` only for the single winning invocation of the day; returns `false` when already
 * shown today or when the state directory is inaccessible, read-only, or unsafe (skip gracefully).
 */
export function claimDailyDeprecationNotice(options: {
  env: Record<string, string | undefined>;
  now?: Date;
}): boolean {
  const teamDir = resolveNoticeTeamDir(options.env);
  if (teamDir === null) return false;
  const noticesDir = join(teamDir, 'notices');
  const day = localDayStamp(options.now);
  const fileName = `${MARKER_PREFIX}${day}${MARKER_SUFFIX}`;
  const markerPath = join(noticesDir, fileName);

  try {
    // Reject symlinked or non-directory team/notices paths before creating any subdirectory.
    const existingTeam = lstatSync(teamDir, { throwIfNoEntry: false });
    if (existingTeam !== undefined && !isOwnedRealDir(teamDir)) return false;
    const existingNotices = lstatSync(noticesDir, { throwIfNoEntry: false });
    if (existingNotices !== undefined && !isOwnedRealDir(noticesDir)) return false;

    makeOwnFolder(noticesDir, OWN_FOLDER_MODE);
    if (!isOwnedRealDir(teamDir) || !isOwnedRealDir(noticesDir)) return false;

    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(markerPath, flags, 0o600);
    try {
      const payload = Buffer.from(`${day}\n`, 'utf8');
      writeSync(fd, payload, 0, payload.byteLength);
    } finally {
      closeSync(fd);
    }
    pruneOldMarkers(noticesDir, day);
    return true;
  } catch {
    // EEXIST (already emitted today), EACCES/EROFS/ENOTDIR/ELOOP, or symlink refusal: skip gracefully.
    return false;
  }
}

/**
 * Emits the single-line 0.5 deprecation notice to `io.stderr` at most once per day per user on
 * interactive CLI invocations. Never writes to `io.stdout`, never throws, and never alters exit codes.
 */
export function maybeEmitDeprecationNotice(
  argv: readonly string[],
  io: Pick<Io, 'stderr' | 'env' | 'stderrIsTTY' | 'handoverOwner' | 'legacyRelay'>,
  now?: Date,
): boolean {
  if (!shouldConsiderDeprecationNotice(argv, io)) return false;
  if (!claimDailyDeprecationNotice({ env: io.env, now })) return false;
  try {
    io.stderr(`${DEPRECATION_NOTICE}\n`);
    return true;
  } catch {
    return false;
  }
}
