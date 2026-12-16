import { fallbackParse } from '../diagnostics/fallback-stats.ts';
import { fallbackFstatSync as fstatSync, fallbackLstatSync as lstatSync, fallbackOpendirSync as opendirSync, fallbackReaddirSync as readdirSync } from '../diagnostics/fallback-stats.ts';
import { fallbackRead, fallbackEntries, fallbackCheck, fallbackSync } from '../diagnostics/fallback-stats.ts';
// Automatic transport-drop archive and reclamation pass for the chores child.
//
// Slice 1 moves retired drops and their companion sidecars from `<root>/.agents/send-drops/<session>/<seat>/`
// into `<root>/.agents/send-drops/.archive/<YYYY-MM-DD>/<session>/<seat>/`, accompanied by a signed
// manifest record under `<root>/.agents/send-drops/.archive/<YYYY-MM-DD>/manifest-<stamp>.json`.
// Slice 3 reclaims archived drop families inside `<root>/.agents/send-drops/.archive/<YYYY-MM-DD>/<session>/<seat>/`
// once they pass the long archive window, verifying the signed manifest and every file's SHA-256
// digest and byte length before unlinking via held directory descriptors while keeping the signed
// manifest record intact.
//
// Safety rules:
// 1. Only a verified message record with a verified read or replied receipt (`isRead`) and no
//    `.pending`, `.taken`, `.fallback.json` or `.fallback-note-*` marker, whose signed `at`
//    timestamps (record and verified receipts) are older than the resolved retention window, may
//    move. Unread drops, general briefs and client records never move.
// 2. Never follow a symbolic link or leave `<root>/.agents/send-drops`. Validate each seat
//    namespace before moving its families; unknown companions hold their family in place.
//    A later refusal never invalidates an earlier completed, signed archive transaction.
// 3. Source and destination directories are opened step-by-step from `send-drops` with
//    `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` (`openat`/`mkdirat` via the host C library FFI in both
//    supported JS runtimes) and held open across the pass; moves use `renameatx_np(..., RENAME_EXCL)`
//    / `renameat2(..., RENAME_NOREPLACE)` relative to the held directory descriptors (and the
//    manifest is created with `openat(..., O_CREAT | O_EXCL | O_NOFOLLOW)` plus `fchmodSync(fd, 0o600)`),
//    with parent-chain `(dev, ino)` re-verification and automatic rollback if any directory in the
//    chain was swapped after the check. When relative directory-descriptor moves are unavailable on
//    the current runtime, the pass refuses before any folder creation or rename.
// 4. Within each family, the record and non-receipt sidecars move first and the read/replied
//    receipts move last. If the pass stops at a slice boundary or fails on a later family, every
//    family that left the live folder is recorded in a signed manifest and named in the report.
import { AsyncLocalStorage } from 'node:async_hooks';
import { RetirementIndex, RetirementNames } from './drop-retirement-index.ts';
import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { closeSync, constants, readFileSync, readSync  } from 'node:fs';
import { fchmodSync, openSync, writeSync } from '../host/guarded-fs.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { openWrites } from '../host/guarded-fs.ts';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { SweepSlices } from '../daemon/fallback-sweep.ts';
import { projectIdOfTeam } from '../dev_mode.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import { folderProblem, folderProblemAt } from '../held.ts';
import { GENERAL_BRIEF_FROM, GENERAL_BRIEF_RULE, isGeneralBriefRecord } from '../launch/general-brief.ts';
import { heldAt } from '../launch/rules-file.ts';
import { channelCommitActive } from '../mcp/channel.ts';
import { currentClaimIn } from '../mcp/inbox.ts';
import { DAEMON_BACKLOG_DEFAULTS, eventThresholdsInForce } from '../policy/index.ts';
import { messageKeyState, signDomain, verifyDomain, type Json } from '../store/keys.ts';
import type { MovedFile } from './message-archive.ts';
import {
  closeAuthOf,
  receiptAuthOf,
  recordAuthOf,
  sameFolder,
  type ReceiptStatus,
  type RecordPayload,
} from './record.ts';
import { LEGACY_TREE, mailTreeIn } from '../queue/mail-tree.ts';

export const DROP_ARCHIVE_DOMAIN = 'teamcli-drop-archive-v1\0';
export const DROP_ARCHIVE_DIR = '.archive';

/** The daily inbox-archive run's file at the top of send-drops. Named here, not imported, so the
 *  store module does not load the daemon's chores; inbox-archive.ts uses this one name. */
export const INBOX_ARCHIVE_RUN_FILE = '.drops-archive-run.json';

/** Default steady-state limit per pass, matching `FALLBACK_STORE_PASS_LIMIT`. */
export const DROP_ARCHIVE_PASS_LIMIT = 256;

/** Multiplier applied to the live retention window to compute the long archive window. */
export const DROP_ARCHIVE_LONG_WINDOW_MULTIPLIER = 3;

/** Minimum long archive window (90 days) before archived drops are eligible for reclamation. */
export const DROP_ARCHIVE_MIN_LONG_WINDOW_MS = 90 * 86_400_000;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0x0100;
const DIRECTORY = constants.O_DIRECTORY ?? 0x100000;
const EEXIST = 17;
const ENOTDIR = 20;
const ELOOP = process.platform === 'linux' ? 40 : 62;
const RENAME_EXCL = 0x00000004;
const RENAME_NOREPLACE = 1;
const AT_REMOVEDIR = process.platform === 'linux' ? 0x200 : 0x0080;

const RECORD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const WORK_PREFIX = 'work-';

/** How many skipped entries one pass names before it only counts them. */
const SKIP_DETAILS = 20;

/** Sidecars moved after the message record and before the read/replied receipts. */
const PRE_RECEIPT_SUFFIXES: readonly string[] = [
  '.wake',
  '.wake-try',
  '.wake-result',
  '.reported',
  '.draft',
  '.closed.json',
  '.channel-push.json',
  '.channel-abort',
  '.channel-emitted',
  '.held.json',
  '.delivered.json',
  '.held',
  '.delivered',
];

/** Terminal receipts moved last so a crash never leaves the message record without its receipt. */
const RECEIPT_SUFFIXES: readonly string[] = [
  '.replied',
  '.read',
  '.replied.json',
  '.read.json',
];

/** Known fixed sidecar suffixes that may legitimately sit beside a message id in a seat folder. */
const KNOWN_SIDECAR_SUFFIXES: readonly string[] = [
  ...PRE_RECEIPT_SUFFIXES,
  ...RECEIPT_SUFFIXES,
  '.pending',
  '.taken',
  '.fallback.json',
  // The commit lock is a synchronization file. It is expected beside a record and it is never
  // moved: archiving it would free the name while a holder still has the inode.
  '.channel-commit.lock',
];

const FALLBACK_NOTE_SUFFIX = /^\.fallback-note-[0-9a-f]{16}\.json$/;
const RECEIPT_TEMP_SUFFIX = /^\.(?:read|replied|delivered|held)\.json\.[0-9]+\.[0-9a-f]+\.new$/;
const UNREAD_TEMP_NAME = /^\.unread\.json\.[0-9]+\.tmp$/;
const RESERVE_TEMP_NAME = /^\.[0-9]+\.[0-9a-f]+\.tmp$/;

export type DropArchiveFamily = {
  session: string;
  seat: string;
  id: string;
  files: MovedFile[];
};

export type DropArchivePayload = {
  kind: 'drop-archive';
  format: 1;
  root: string;
  date: string;
  at: string;
  families: DropArchiveFamily[];
};

export type SignedDropArchive = {
  payload: DropArchivePayload;
  signature: string;
};

/**
 * Relative directory-descriptor operations bound from the host C library via FFI (`bun:ffi` or
 * `node:ffi`). When unavailable (`null`), the archive pass refuses before any rename.
 */
export type RelativeDirOps = {
  openat: (dirfd: number, name: string, flags: number, mode?: number) => { fd: number; errno: number };
  mkdirat: (dirfd: number, name: string, mode: number) => { ok: boolean; errno: number };
  renameatExcl: (fromfd: number, fromName: string, tofd: number, toName: string) => { ok: boolean; errno: number };
  renameatReplace: (fromfd: number, fromName: string, tofd: number, toName: string) => { ok: boolean; errno: number };
  unlinkat: (dirfd: number, name: string) => { ok: boolean; errno: number };
  rmdirat?: (dirfd: number, name: string) => { ok: boolean; errno: number };
};

export type DropRetirementInput = {
  root: string;
  home: string;
  team?: TeamFile;
  at: Date;
  /** Override the retention window in ms; absent, resolves `event-retention-days` for the root. */
  olderThanMs?: number;
  /** Override the long archive window in ms before archived drops are reclaimed; absent, uses `max(retentionMs * 3, 90d)`. */
  archiveOlderThanMs?: number;
  limit?: number;
  backlogAbove?: number;
  backlogLimit?: number;
  /** Override or disable relative directory-descriptor operations (`null` forces the unavailable-FFI refusal). */
  atFfi?: RelativeDirOps | null;
};

// Source: the owner's relayed 2026-12-16 04:12Z request for bounded, resumable
// drop retirement, matching the existing two-second compaction turn. Internal budgets,
// not a configuration or admission surface. A signed move transaction finishes first.
export const DROP_RETIREMENT_TURN_MS = 2_000;
export const DROP_RETIREMENT_ENTRY_BUDGET = 4_096;
export const DROP_RETIREMENT_BYTE_BUDGET = 4 * 1024 * 1024;
const DROP_TRANSACTION_FAMILIES = 8;
type DirectoryNames = string[] | RetirementNames;
type NameSet = Set<string> | RetirementNames;
type TurnControl = { entries: number; bytes: number; atomic: boolean; generation: number; nextBytes: number; entryLimit: number; byteLimit: number; index?: RetirementIndex; releaseResults?: () => void };
const retirementTurn = new AsyncLocalStorage<TurnControl>();
function visitEntry(): void { const turn = retirementTurn.getStore(); if (turn) turn.entries++; }


export type DropRetirementReport = {
  at: string;
  archived: DropArchiveFamily[];
  reclaimed: DropArchiveFamily[];
  manifestPath: string | null;
  scanned: number;
  stayed: number;
  refused: string | null;
  /** Entries the pass did not know and left where they were, each said once by the caller. */
  skipped: string[];
  /** More work remains in this caller-owned cursor; no move lacks its manifest. */
  pending?: boolean;
};

/** Shape of `bun:ffi` used when running under Bun, so `tsc -p tsconfig.build.json` compiles without Bun types. */
interface BunFfi {
  dlopen: (
    library: string,
    symbols: Record<string, { args: unknown[]; returns: unknown }>,
  ) => {
    symbols: {
      openat: (dirfd: number, path: Buffer, flags: number, mode: number) => number;
      mkdirat: (dirfd: number, path: Buffer, mode: number) => number;
      renameat: (fromfd: number, from: Buffer, tofd: number, to: Buffer) => number;
      renameatx_np?: (fromfd: number, from: Buffer, tofd: number, to: Buffer, flags: number) => number;
      renameat2?: (fromfd: number, from: Buffer, tofd: number, to: Buffer, flags: number) => number;
      unlinkat: (dirfd: number, path: Buffer, flags: number) => number;
      __errno_location?: () => number;
      __error?: () => number;
    };
  };
  read: { i32(address: number, offset: number): number };
  FFIType: { i32: unknown; u32: unknown; cstring: unknown; ptr: unknown };
}

/** Shape of `node:ffi` when available in the host Node runtime. */
interface NodeFfi {
  dlopen: (
    library: string,
    definitions: Record<string, { arguments: string[]; return: string }>,
  ) => {
    functions: {
      openat: (dirfd: number, path: string, flags: number, mode: number) => number;
      mkdirat: (dirfd: number, path: string, mode: number) => number;
      renameat: (fromfd: number, from: string, tofd: number, to: string) => number;
      renameatx_np?: (fromfd: number, from: string, tofd: number, to: string, flags: number) => number;
      renameat2?: (fromfd: number, from: string, tofd: number, to: string, flags: number) => number;
      unlinkat: (dirfd: number, path: string, flags: number) => number;
      __errno_location?: () => bigint;
      __error?: () => bigint;
    };
  };
  getInt32: (address: bigint, offset: number) => number;
}

let cachedDirOps: RelativeDirOps | null | undefined;

function cstr(name: string): Buffer {
  return Buffer.from(`${name}\0`, 'utf8');
}

function loadBunDirOps(req: NodeRequire): RelativeDirOps {
  const ffi = req('bun:ffi') as BunFfi;
  const hasErrnoLocation = process.platform === 'linux';
  const lib = hasErrnoLocation
    ? ffi.dlopen('libc.so.6', {
        openat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.i32],
          returns: ffi.FFIType.i32,
        },
        mkdirat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32],
          returns: ffi.FFIType.i32,
        },
        renameat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.cstring],
          returns: ffi.FFIType.i32,
        },
        renameat2: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.u32],
          returns: ffi.FFIType.i32,
        },
        unlinkat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32],
          returns: ffi.FFIType.i32,
        },
        __errno_location: { args: [], returns: ffi.FFIType.ptr },
      })
    : ffi.dlopen('libSystem.B.dylib', {
        openat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.i32],
          returns: ffi.FFIType.i32,
        },
        mkdirat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32],
          returns: ffi.FFIType.i32,
        },
        renameat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.cstring],
          returns: ffi.FFIType.i32,
        },
        renameatx_np: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.u32],
          returns: ffi.FFIType.i32,
        },
        unlinkat: {
          args: [ffi.FFIType.i32, ffi.FFIType.cstring, ffi.FFIType.i32],
          returns: ffi.FFIType.i32,
        },
        __error: { args: [], returns: ffi.FFIType.ptr },
      });
  const errnoFn = hasErrnoLocation ? lib.symbols.__errno_location! : lib.symbols.__error!;
  const readErrno = (): number => ffi.read.i32(errnoFn(), 0);
  return {
    openat: (dirfd, name, flags, mode = 0) => {
      const fd = lib.symbols.openat(dirfd, cstr(name), flags, mode);
      return { fd, errno: fd < 0 ? readErrno() : 0 };
    },
    mkdirat: (dirfd, name, mode) => {
      const rc = lib.symbols.mkdirat(dirfd, cstr(name), mode);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    renameatExcl: (fromfd, fromName, tofd, toName) => {
      const rc = hasErrnoLocation
        ? lib.symbols.renameat2!(fromfd, cstr(fromName), tofd, cstr(toName), RENAME_NOREPLACE)
        : lib.symbols.renameatx_np!(fromfd, cstr(fromName), tofd, cstr(toName), RENAME_EXCL);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    renameatReplace: (fromfd, fromName, tofd, toName) => {
      const rc = lib.symbols.renameat(fromfd, cstr(fromName), tofd, cstr(toName));
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    unlinkat: (dirfd, name) => {
      const rc = lib.symbols.unlinkat(dirfd, cstr(name), 0);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    rmdirat: (dirfd, name) => {
      const rc = lib.symbols.unlinkat(dirfd, cstr(name), AT_REMOVEDIR);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
  };
}

function loadNodeDirOps(req: NodeRequire): RelativeDirOps {
  const ffi = req('node:ffi') as NodeFfi;
  const hasErrnoLocation = process.platform === 'linux';
  const lib = hasErrnoLocation
    ? ffi.dlopen('libc.so.6', {
        openat: { arguments: ['int32', 'string', 'int32', 'int32'], return: 'int32' },
        mkdirat: { arguments: ['int32', 'string', 'int32'], return: 'int32' },
        renameat: { arguments: ['int32', 'string', 'int32', 'string'], return: 'int32' },
        renameat2: { arguments: ['int32', 'string', 'int32', 'string', 'uint32'], return: 'int32' },
        unlinkat: { arguments: ['int32', 'string', 'int32'], return: 'int32' },
        __errno_location: { arguments: [], return: 'pointer' },
      })
    : ffi.dlopen('libSystem.B.dylib', {
        openat: { arguments: ['int32', 'string', 'int32', 'int32'], return: 'int32' },
        mkdirat: { arguments: ['int32', 'string', 'int32'], return: 'int32' },
        renameat: { arguments: ['int32', 'string', 'int32', 'string'], return: 'int32' },
        renameatx_np: { arguments: ['int32', 'string', 'int32', 'string', 'uint32'], return: 'int32' },
        unlinkat: { arguments: ['int32', 'string', 'int32'], return: 'int32' },
        __error: { arguments: [], return: 'pointer' },
      });
  const errnoFn = hasErrnoLocation ? lib.functions.__errno_location! : lib.functions.__error!;
  const readErrno = (): number => ffi.getInt32(errnoFn(), 0);
  return {
    openat: (dirfd, name, flags, mode = 0) => {
      const fd = lib.functions.openat(dirfd, name, flags, mode);
      return { fd, errno: fd < 0 ? readErrno() : 0 };
    },
    mkdirat: (dirfd, name, mode) => {
      const rc = lib.functions.mkdirat(dirfd, name, mode);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    renameatExcl: (fromfd, fromName, tofd, toName) => {
      const rc = hasErrnoLocation
        ? lib.functions.renameat2!(fromfd, fromName, tofd, toName, RENAME_NOREPLACE)
        : lib.functions.renameatx_np!(fromfd, fromName, tofd, toName, RENAME_EXCL);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    renameatReplace: (fromfd, fromName, tofd, toName) => {
      const rc = lib.functions.renameat(fromfd, fromName, tofd, toName);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    unlinkat: (dirfd, name) => {
      const rc = lib.functions.unlinkat(dirfd, name, 0);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
    rmdirat: (dirfd, name) => {
      const rc = lib.functions.unlinkat(dirfd, name, AT_REMOVEDIR);
      return { ok: rc === 0, errno: rc < 0 ? readErrno() : 0 };
    },
  };
}

/**
 * Returns the relative directory-descriptor operations for the current runtime (`bun:ffi` or
 * `node:ffi`), or `null` when unavailable.
 */
/** The operations behind the warm send host's effect guard (review round 1, finding 1): every
 *  change through a directory descriptor passes `hostedCommit` first; an `openat` passes it only
 *  when its flags can change a file. A no-op outside the host. */
function guardedDirOps(raw: RelativeDirOps): RelativeDirOps {
  const out: RelativeDirOps = {
    openat: (dirfd, name, flags, mode) => {
      if (openWrites(flags)) hostedCommit('ffi openat');
      return raw.openat(dirfd, name, flags, mode);
    },
    mkdirat: (dirfd, name, mode) => { hostedCommit('ffi mkdirat'); return raw.mkdirat(dirfd, name, mode); },
    renameatExcl: (a, b, c, d) => { hostedCommit('ffi renameat'); return raw.renameatExcl(a, b, c, d); },
    renameatReplace: (a, b, c, d) => { hostedCommit('ffi renameat'); return raw.renameatReplace(a, b, c, d); },
    unlinkat: (dirfd, name) => { hostedCommit('ffi unlinkat'); return raw.unlinkat(dirfd, name); },
  };
  const rmdirat = raw.rmdirat;
  if (rmdirat !== undefined) out.rmdirat = (dirfd, name) => { hostedCommit('ffi rmdirat'); return rmdirat(dirfd, name); };
  return out;
}

export function getRelativeDirOps(): RelativeDirOps | null {
  if (cachedDirOps !== undefined) return cachedDirOps;
  const req = createRequire(import.meta.url);
  try {
    const raw = process.versions.bun !== undefined ? loadBunDirOps(req) : loadNodeDirOps(req);
    cachedDirOps = raw === null ? null : guardedDirOps(raw);
  } catch {
    cachedDirOps = null;
  }
  return cachedDirOps;
}

type ChainStep = {
  name: string;
  path: string;
  dev: number;
  ino: number;
};

type HeldDir = {
  fd: number;
  path: string;
  dev: number;
  ino: number;
  chain: readonly ChainStep[];
};

function validSegment(part: string): boolean {
  return part !== '' && part !== '.' && part !== '..' && !part.includes('/') && !part.includes('\0');
}

function openRootDirNoFollow(
  dirPath: string,
): { ok: true; fd: number; dev: number; ino: number } | { ok: false; reason: string } {
  const held = heldAt(dirPath);
  if (held.kind === 'link') return { ok: false, reason: `${dirPath}: a symbolic link was found and not followed` };
  const problem = folderProblem(held);
  if (problem !== null) return { ok: false, reason: `${dirPath}: ${problem}` };
  if (held.kind !== 'folder') return { ok: false, reason: `${dirPath}: unexpected ${held.kind}` };

  let fd = -1;
  try {
    fd = openSync(dirPath, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR' || heldAt(dirPath).kind === 'link') {
      return { ok: false, reason: `${dirPath}: a symbolic link was found and not followed` };
    }
    return { ok: false, reason: `${dirPath}: the state folder could not be opened` };
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory()) {
      closeSync(fd);
      return { ok: false, reason: `${dirPath}: the state folder path is not a directory` };
    }
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      closeSync(fd);
      return { ok: false, reason: `${dirPath}: another user's folder` };
    }
    const lstat = lstatSync(dirPath);
    if (!lstat.isDirectory() || lstat.dev !== stat.dev || lstat.ino !== stat.ino) {
      closeSync(fd);
      return { ok: false, reason: `${dirPath}: a symbolic link was found and not followed` };
    }
    return { ok: true, fd, dev: stat.dev, ino: stat.ino };
  } catch {
    try {
      closeSync(fd);
    } catch {}
    return { ok: false, reason: `${dirPath}: the state folder could not be verified` };
  }
}

function openChildDirNoFollow(
  atFfi: RelativeDirOps,
  parentFd: number,
  childPath: string,
  childName: string,
): { ok: true; fd: number; dev: number; ino: number } | { ok: false; reason: string } {
  const held = heldAt(childPath);
  if (held.kind === 'link') return { ok: false, reason: `${childPath}: a symbolic link was found and not followed` };
  const problem = folderProblem(held);
  if (problem !== null) return { ok: false, reason: `${childPath}: ${problem}` };
  if (held.kind !== 'folder') return { ok: false, reason: `${childPath}: unexpected ${held.kind}` };

  const opened = atFfi.openat(parentFd, childName, constants.O_RDONLY | DIRECTORY | NOFOLLOW, 0);
  if (opened.fd < 0) {
    if (opened.errno === ELOOP || opened.errno === ENOTDIR || heldAt(childPath).kind === 'link') {
      return { ok: false, reason: `${childPath}: a symbolic link was found and not followed` };
    }
    return { ok: false, reason: `${childPath}: the state folder could not be opened` };
  }
  const fd = opened.fd;

  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory()) {
      closeSync(fd);
      return { ok: false, reason: `${childPath}: the state folder path is not a directory` };
    }
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      closeSync(fd);
      return { ok: false, reason: `${childPath}: another user's folder` };
    }
    const lstat = lstatSync(childPath);
    if (!lstat.isDirectory() || lstat.dev !== stat.dev || lstat.ino !== stat.ino) {
      closeSync(fd);
      return { ok: false, reason: `${childPath}: a symbolic link was found and not followed` };
    }
    return { ok: true, fd, dev: stat.dev, ino: stat.ino };
  } catch {
    try {
      closeSync(fd);
    } catch {}
    return { ok: false, reason: `${childPath}: the state folder could not be verified` };
  }
}

/**
 * Opens or creates a chain of subdirectories below `baseHeld` (`send-drops`), one component at a
 * time via `mkdirat` and `openat(..., O_RDONLY | O_DIRECTORY | O_NOFOLLOW)`, without ever
 * following a symbolic link. Every opened descriptor is registered in `pool` so the caller closes
 * all held descriptors in `finally`.
 */
function openSubdirChain(
  atFfi: RelativeDirOps,
  baseHeld: HeldDir,
  parts: readonly string[],
  createMissing: boolean,
  pool: number[],
): { ok: true; dir: HeldDir } | { ok: false; reason: string } {
  let curFd = baseHeld.fd;
  let curPath = baseHeld.path;
  const chain: ChainStep[] = [...baseHeld.chain];
  const intermediateFds: number[] = [];

  try {
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (!validSegment(part)) {
        return { ok: false, reason: `${join(curPath, part)}: invalid directory component` };
      }
      const nextPath = join(curPath, part);
      const before = heldAt(nextPath);
      if (before.kind === 'link') {
        return { ok: false, reason: `${nextPath}: a symbolic link was found and not followed` };
      }
      if (before.kind === 'missing') {
        if (!createMissing) {
          return { ok: false, reason: `${nextPath}: missing folder` };
        }
        const mk = atFfi.mkdirat(curFd, part, 0o700);
        if (!mk.ok && mk.errno !== EEXIST) {
          return { ok: false, reason: `${nextPath}: the state folder could not be created` };
        }
      }
      const step = openChildDirNoFollow(atFfi, curFd, nextPath, part);
      if (!step.ok) return step;
      if (createMissing) {
        try {
          fchmodSync(step.fd, 0o700);
        } catch {
          closeSync(step.fd);
          return { ok: false, reason: `${nextPath}: the state folder permissions could not be set to 0700` };
        }
      }
      chain.push({ name: part, path: nextPath, dev: step.dev, ino: step.ino });
      curPath = nextPath;
      curFd = step.fd;
      if (i < parts.length - 1) {
        intermediateFds.push(step.fd);
      } else {
        pool.push(step.fd);
      }
    }
    const last = chain[chain.length - 1];
    return {
      ok: true,
      dir: {
        fd: curFd,
        path: curPath,
        dev: last !== undefined ? last.dev : baseHeld.dev,
        ino: last !== undefined ? last.ino : baseHeld.ino,
        chain,
      },
    };
  } finally {
    for (const fd of intermediateFds) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Re-verifies that `baseHeld` (`send-drops`) and every component in `target.chain` still resolve
 * without symlinks to the exact same `(dev, ino)` as when `target` was opened.
 */
function verifyHeldDirChain(atFfi: RelativeDirOps, baseHeld: HeldDir, target: HeldDir): string | null {
  try {
    const baseStat = fstatSync(baseHeld.fd);
    const baseLstat = lstatSync(baseHeld.path);
    if (
      !baseStat.isDirectory() ||
      !baseLstat.isDirectory() ||
      baseStat.dev !== baseHeld.dev ||
      baseStat.ino !== baseHeld.ino ||
      baseLstat.dev !== baseHeld.dev ||
      baseLstat.ino !== baseHeld.ino
    ) {
      return `${baseHeld.path}: a symbolic link was found and not followed`;
    }
  } catch {
    return `${baseHeld.path}: a symbolic link was found and not followed`;
  }

  let curFd = baseHeld.fd;
  const opened: number[] = [];
  try {
    for (const step of target.chain) {
      const checked = openChildDirNoFollow(atFfi, curFd, step.path, step.name);
      if (!checked.ok) return checked.reason;
      opened.push(checked.fd);
      if (checked.dev !== step.dev || checked.ino !== step.ino) {
        return `${step.path}: a symbolic link was found and not followed`;
      }
      curFd = checked.fd;
    }
    const targetStat = fstatSync(target.fd);
    if (!targetStat.isDirectory() || targetStat.dev !== target.dev || targetStat.ino !== target.ino) {
      return `${target.path}: a symbolic link was found and not followed`;
    }
    return null;
  } catch {
    return `${target.path}: a symbolic link was found and not followed`;
  } finally {
    for (const fd of opened) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function moveFileBetweenHeldDirs(
  atFfi: RelativeDirOps,
  baseHeld: HeldDir,
  srcHeld: HeldDir,
  destHeld: HeldDir,
  fileName: string,
  root: string,
): { ok: true } | { ok: false; reason: string } {
  const srcPath = join(srcHeld.path, fileName);
  const destPath = join(destHeld.path, fileName);

  const srcChainProblem = verifyHeldDirChain(atFfi, baseHeld, srcHeld);
  if (srcChainProblem !== null) return { ok: false, reason: srcChainProblem };
  const destChainProblem = verifyHeldDirChain(atFfi, baseHeld, destHeld);
  if (destChainProblem !== null) return { ok: false, reason: destChainProblem };

  const existingDest = heldAt(destPath);
  if (existingDest.kind === 'link') {
    return { ok: false, reason: `${destPath}: a symbolic link was found and not followed` };
  }
  if (existingDest.kind !== 'missing') {
    return { ok: false, reason: `${destPath}: destination already holds ${fileName}` };
  }

  const moved = atFfi.renameatExcl(srcHeld.fd, fileName, destHeld.fd, fileName);
  if (!moved.ok) {
    if (heldAt(destPath).kind === 'link') {
      return { ok: false, reason: `${destPath}: a symbolic link was found and not followed` };
    }
    if (moved.errno === EEXIST) {
      return { ok: false, reason: `${destPath}: destination already holds ${fileName}` };
    }
    return {
      ok: false,
      reason: `cannot move ${relative(root, srcPath)}: errno ${String(moved.errno)}`,
    };
  }

  // Re-verify the destination parent chain after the rename; if any parent was swapped between
  // the pre-check and the rename, undo the move immediately using the held directory descriptors.
  const postChainProblem = verifyHeldDirChain(atFfi, baseHeld, destHeld);
  const postHeld = heldAt(destPath);
  if (postChainProblem !== null || postHeld.kind !== 'file') {
    const undone = undoMovedFile(atFfi, destHeld, srcHeld, fileName);
    const why = postChainProblem ?? `${destPath}: a symbolic link was found and not followed`;
    return { ok: false, reason: undone.ok ? why : `${why}; ${undone.reason}` };
  }
  return { ok: true };
}

/** Move an archived name back with no replacement. A live file that appeared stays, and so does the archive copy. */
function undoMovedFile(
  atFfi: RelativeDirOps,
  destHeld: HeldDir,
  srcHeld: HeldDir,
  fileName: string,
): { ok: true } | { ok: false; reason: string } {
  const restored = atFfi.renameatExcl(destHeld.fd, fileName, srcHeld.fd, fileName);
  if (restored.ok) return { ok: true };
  const live = join(srcHeld.path, fileName);
  const archived = join(destHeld.path, fileName);
  if (restored.errno === EEXIST) {
    return {
      ok: false,
      reason: `${live}: the live file stayed, and the archived copy stayed at ${archived}`,
    };
  }
  return {
    ok: false,
    reason: `${live}: the restore failed (errno ${String(restored.errno)}), and the archived copy stayed at ${archived}`,
  };
}

function unlinkInHeldDir(atFfi: RelativeDirOps, dirHeld: HeldDir, fileName: string): void {
  atFfi.unlinkat(dirHeld.fd, fileName);
}

function unlinkFileInHeldDir(
  atFfi: RelativeDirOps,
  baseHeld: HeldDir,
  dirHeld: HeldDir,
  fileName: string,
  root: string,
): { ok: true } | { ok: false; reason: string } {
  const fullPath = join(dirHeld.path, fileName);
  const preProblem = verifyHeldDirChain(atFfi, baseHeld, dirHeld);
  if (preProblem !== null) return { ok: false, reason: preProblem };

  const held = heldAt(fullPath);
  if (held.kind === 'link') {
    return { ok: false, reason: `${fullPath}: a symbolic link was found and not followed` };
  }
  if (held.kind !== 'file') {
    return { ok: false, reason: `${fullPath}: unexpected ${held.kind}` };
  }

  const unlinked = atFfi.unlinkat(dirHeld.fd, fileName);
  if (!unlinked.ok) {
    const postProblem = verifyHeldDirChain(atFfi, baseHeld, dirHeld);
    if (postProblem !== null) return { ok: false, reason: postProblem };
    if (heldAt(fullPath).kind === 'link') {
      return { ok: false, reason: `${fullPath}: a symbolic link was found and not followed` };
    }
    return {
      ok: false,
      reason: `cannot unlink ${relative(root, fullPath)}: errno ${String(unlinked.errno)}`,
    };
  }

  const postProblem = verifyHeldDirChain(atFfi, baseHeld, dirHeld);
  if (postProblem !== null) {
    return { ok: false, reason: postProblem };
  }
  return { ok: true };
}

function restoreUnlinkedInHeldDir(
  atFfi: RelativeDirOps,
  dirHeld: HeldDir,
  fileName: string,
  bytes: Buffer,
): { ok: true } | { ok: false; reason: string } {
  const existing = atFfi.openat(dirHeld.fd, fileName, constants.O_RDONLY | NOFOLLOW, 0);
  if (existing.fd >= 0) {
    let matches = false;
    try {
      const stat = fstatSync(existing.fd);
      if (stat.isFile()) {
        const current = readFileSync(existing.fd);
        fallbackRead(current.length, 1);
        matches = current.byteLength === bytes.byteLength && current.equals(bytes);
      }
    } catch {}
    try {
      closeSync(existing.fd);
    } catch {}
    if (matches) return { ok: true };
    return {
      ok: false,
      reason: `cannot restore ${fileName}: existing file does not match verified bytes`,
    };
  }

  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW;
  const opened = atFfi.openat(dirHeld.fd, fileName, flags, 0o600);
  if (opened.fd < 0) {
    return {
      ok: false,
      reason: `cannot restore ${fileName}: openat errno ${String(opened.errno)}`,
    };
  }
  const fd = opened.fd;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: `cannot restore ${fileName}: not a regular file` };
    }
    fchmodSync(fd, 0o600);
    for (let wrote = 0; wrote < bytes.length;) {
      const n = writeSync(fd, bytes, wrote, bytes.length - wrote);
      if (n <= 0) {
        throw new Error('short write');
      }
      wrote += n;
    }
  } catch (error) {
    try {
      closeSync(fd);
    } catch {}
    atFfi.unlinkat(dirHeld.fd, fileName);
    return {
      ok: false,
      reason: `cannot restore ${fileName}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    closeSync(fd);
  } catch (error) {
    return {
      ok: false,
      reason: `cannot restore ${fileName}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { ok: true };
}

/**
 * Creates a new file with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` relative to `dirHeld.fd`,
 * sets mode `0600` on the descriptor before writing (`openat`'s 4th parameter is variadic in the
 * host C library ABI), writes `bytes`, and re-verifies the parent directory chain.
 */
function writeNewFileInHeldDir(
  atFfi: RelativeDirOps,
  baseHeld: HeldDir,
  dirHeld: HeldDir,
  fileName: string,
  bytes: Buffer,
): { ok: true; path: string } | { ok: false; code: 'eexist' | 'error'; reason: string } {
  const fullPath = join(dirHeld.path, fileName);
  const preProblem = verifyHeldDirChain(atFfi, baseHeld, dirHeld);
  if (preProblem !== null) return { ok: false, code: 'error', reason: preProblem };

  const held = heldAt(fullPath);
  if (held.kind === 'link') {
    return { ok: false, code: 'error', reason: `${fullPath}: a symbolic link was found and not followed` };
  }
  if (held.kind !== 'missing') {
    return { ok: false, code: 'eexist', reason: `${fullPath}: file already exists` };
  }

  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW;
  const opened = atFfi.openat(dirHeld.fd, fileName, flags, 0o600);
  if (opened.fd < 0) {
    if (opened.errno === EEXIST) {
      return { ok: false, code: 'eexist', reason: `${fullPath}: file already exists` };
    }
    if (opened.errno === ELOOP || heldAt(fullPath).kind === 'link') {
      return { ok: false, code: 'error', reason: `${fullPath}: a symbolic link was found and not followed` };
    }
    return { ok: false, code: 'error', reason: `${fullPath}: errno ${String(opened.errno)}` };
  }
  const fd = opened.fd;

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, code: 'error', reason: `${fullPath}: not a regular file` };
    }
    fchmodSync(fd, 0o600);
    for (let wrote = 0; wrote < bytes.length;) {
      wrote += writeSync(fd, bytes, wrote, bytes.length - wrote);
    }
  } catch (error) {
    try {
      closeSync(fd);
    } catch {}
    unlinkInHeldDir(atFfi, dirHeld, fileName);
    return {
      ok: false,
      code: 'error',
      reason: `${fullPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  closeSync(fd);

  const postProblem = verifyHeldDirChain(atFfi, baseHeld, dirHeld);
  if (postProblem !== null || heldAt(fullPath).kind !== 'file') {
    unlinkInHeldDir(atFfi, dirHeld, fileName);
    return {
      ok: false,
      code: 'error',
      reason: postProblem ?? `${fullPath}: a symbolic link was found and not followed`,
    };
  }
  return { ok: true, path: fullPath };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMovedFile(value: unknown): value is MovedFile {
  if (!isRecord(value)) return false;
  return (
    typeof value.digest === 'string' &&
    value.digest !== '' &&
    typeof value.bytes === 'number' &&
    Number.isInteger(value.bytes) &&
    value.bytes >= 0 &&
    typeof value.source === 'string' &&
    value.source !== '' &&
    typeof value.dest === 'string' &&
    value.dest !== ''
  );
}

function isArchiveFamily(value: unknown): value is DropArchiveFamily {
  if (!isRecord(value)) return false;
  if (typeof value.session !== 'string' || !RECORD_NAME.test(value.session)) return false;
  if (typeof value.seat !== 'string' || !RECORD_NAME.test(value.seat)) return false;
  if (typeof value.id !== 'string' || !RECORD_NAME.test(value.id)) return false;
  if (!Array.isArray(value.files) || value.files.length === 0) return false;
  return value.files.every(isMovedFile);
}

/** Verifies a signed drop-archive manifest against `key`, returning its payload or null. */
export function verifyDropArchive(raw: unknown, key: KeyObject): DropArchivePayload | null {
  if (!isRecord(raw) || typeof raw.signature !== 'string' || raw.signature === '') return null;
  const payload = raw.payload;
  if (!isRecord(payload)) return null;
  if (payload.kind !== 'drop-archive' || payload.format !== 1) return null;
  if (typeof payload.root !== 'string' || payload.root === '') return null;
  if (typeof payload.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.date)) return null;
  if (typeof payload.at !== 'string' || !Number.isFinite(Date.parse(payload.at))) return null;
  if (!Array.isArray(payload.families) || !payload.families.every(isArchiveFamily)) return null;
  if (!verifyDomain(DROP_ARCHIVE_DOMAIN, payload as unknown as Json, raw.signature, key)) return null;
  return payload as unknown as DropArchivePayload;
}

/** The fixed names TeamCLI writes in a seat's drop folder that are not a message's family, each
 *  from its writer: the inbox listener (src/mcp/inbox.ts LISTENER_FILE), the unread hint an
 *  earlier build wrote (`.unread.json`, no longer written), the wake retry's line record (src/watch/unread.ts
 *  `wakeLinesPath`), the stuck-episode marker (src/watch/mail-pass.ts STUCK_MARKER), and
 *  Finder's folder file. test/drop-retention.test.ts holds this list to the writers. */
export const SEAT_DROP_FIXED_FILES: readonly string[] = ['.inbox-listener', '.unread.json', '.wake-lines.json', '.wake-clear.json', '.wake-held.json', '.stuck', '.DS_Store'];

/** Sidecars other movers own: a message carrying one is left whole for them, silently. `team
 *  ack`'s note (src/send/inbox-retention.ts `ackNotePath`, moved by inbox retention into the
 *  seat's month archive), a webhook post in flight and done (src/bus/webhook.ts), and the unread
 *  wake's lead episode (src/watch/unread.ts). They are never taken as this pass's sidecars: a
 *  record whose own name ends so would otherwise be moved as another's. */
export const SEAT_DROP_LEFT_SUFFIXES: readonly string[] = ['.ack.json', '.posting', '.posted', '.lead-episode'];

/** Folders TeamCLI keeps in a seat's drop folder: the month archive inbox retention writes
 *  (src/send/drop-folder.ts DROP_MONTH_ARCHIVE). Never walked or moved here. */
export const SEAT_DROP_KNOWN_FOLDERS: readonly string[] = ['archive'];

/** Folder names an earlier build left in seat drop folders: the quarantine of plain-text drops
 *  it could not sign (`legacy-unsigned-<YYYY-MM-DD>`). Never walked or moved here. */
export const SEAT_DROP_LEGACY_FOLDER = /^legacy-unsigned-\d{4}-\d{2}-\d{2}$/;

/** Record names the daemon's own notices use whose length can exceed a record name here: the
 *  blocked-episode notice (src/commands/watch.ts, `blocked-episode-<seat>-<…>`). Such a record
 *  and its sidecars are left whole, silently; the notice's own retention is its sender's. */
export const SEAT_DROP_LEFT_PREFIXES: readonly string[] = ['blocked-episode-'];

/** Entries TeamCLI keeps in a session's drop folder beside the seats: a client's own inbox
 *  (src/client/inbox.ts, `.clients/<client>`), and Finder's folder file. Never walked here. */
export const SESSION_DROP_KNOWN_ENTRIES: readonly string[] = ['.clients', '.DS_Store'];

/** Whether `name` is an expected regular file name inside `.agents/send-drops/<session>/<seat>/`. */
function isExpectedSeatDropFile(name: string): boolean {
  if (SEAT_DROP_FIXED_FILES.includes(name)) return true;
  if (UNREAD_TEMP_NAME.test(name) || RESERVE_TEMP_NAME.test(name)) return true;
  if (!name.includes('.')) return RECORD_NAME.test(name);
  const dot = name.indexOf('.');
  const id = name.slice(0, dot);
  const suffix = name.slice(dot);
  if (id === '' || !RECORD_NAME.test(id) || id.startsWith(WORK_PREFIX)) return false;
  if (KNOWN_SIDECAR_SUFFIXES.includes(suffix)) return true;
  if (/^\.channel-commit\.prep-[0-9]+-[0-9a-f]+$/.test(suffix)) return true;
  if (suffix === '.channel-commit.reclaim') return true;
  if (suffix === '.channel-commit.reclaim.stall') return true;
  if (FALLBACK_NOTE_SUFFIX.test(suffix) || RECEIPT_TEMP_SUFFIX.test(suffix)) return true;
  return false;
}

/** Reads a regular file with `O_NOFOLLOW` relative to `dirHeld.fd` and returns its bytes, or throws. */
function readRegularNoFollowInDir(atFfi: RelativeDirOps, dirHeld: HeldDir, name: string): Buffer {
  const path = join(dirHeld.path, name);
  const held = heldAt(path);
  if (held.kind === 'link') throw new Error(`${path}: a symbolic link was found and not followed`);
  if (held.kind !== 'file') throw new Error(`${path}: not a regular file`);
  if (process.getuid !== undefined && held.uid !== process.getuid()) {
    throw new Error(`${path}: another user's file`);
  }
  const opened = atFfi.openat(dirHeld.fd, name, constants.O_RDONLY | NOFOLLOW, 0);
  if (opened.fd < 0) {
    throw new Error(
      opened.errno === ELOOP
        ? `${path}: a symbolic link was found and not followed`
        : `${path}: cannot open file`,
    );
  }
  const fd = opened.fd;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path}: not a regular file`);
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      throw new Error(`${path}: another user's file`);
    }
    const turn = retirementTurn.getStore();
    let bytes: Buffer;
    if (turn) {
      if (stat.size > turn.byteLimit - turn.bytes) throw new Error("the drop file exceeds this turn's remaining read budget; left in place");
      // A file growing after fstat cannot turn a bounded read into an unbounded allocation.
      bytes = Buffer.alloc(stat.size); let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, length);
        if (count === 0) break;
        length += count;
      }
      turn.bytes += length; fallbackRead(length, 1);
      const after = fstatSync(fd);
      if (length !== stat.size || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size
        || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('the drop file changed while being read');
    } else { bytes = readFileSync(fd); fallbackRead(bytes.length, 1); }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function insideSendDrops(sendDropsDir: string, target: string): boolean {
  const rel = relative(sendDropsDir, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveRetentionMs(
  root: string,
  home: string,
  team: TeamFile | undefined,
  at: Date,
  explicitMs: number | undefined,
): { ms: number; keepAll: boolean; refusal: null } | { ms: null; keepAll: false; refusal: string } {
  if (explicitMs !== undefined) {
    return Number.isFinite(explicitMs) && explicitMs >= 0
      ? { ms: explicitMs, keepAll: explicitMs === 0, refusal: null }
      : { ms: null, keepAll: false, refusal: 'the drop retention window is not a valid duration' };
  }
  let resolvedTeam = team;
  if (resolvedTeam === undefined) {
    const loaded = readTeamConfig(root, { home });
    if (!loaded.ok) {
      return { ms: null, keepAll: false, refusal: loaded.errors[0]?.message ?? 'the team file cannot be read' };
    }
    resolvedTeam = loaded.team;
  }
  const inForce = eventThresholdsInForce({
    home,
    entity: resolvedTeam.entity ?? '',
    projectId: projectIdOfTeam(home, resolvedTeam, root) ?? '',
    root,
    team: resolvedTeam,
    now: at,
    upToLevel: 'team',
  });
  if (!inForce.ok) {
    const why = inForce.refusals.map((r) => r.message).join('; ');
    return { ms: null, keepAll: false, refusal: why === '' ? 'the retention policy could not be read' : why };
  }
  const days = inForce.thresholds.retention_days;
  return { ms: days * 86_400_000, keepAll: days === 0, refusal: null };
}

function isClientRecord(payload: RecordPayload): boolean {
  return payload.from_client !== undefined || payload.to_client !== undefined;
}

/**
 * Verifies a receipt file in `seatHeld` for `(id, status, seat, root, session)` and returns its
 * signed `at` timestamp in ms, or null when missing, unverified, or carrying a non-finite `at`.
 */
function verifiedReceiptAtMs(
  atFfi: RelativeDirOps,
  seatHeld: HeldDir,
  id: string,
  status: ReceiptStatus,
  context: { to: string; root: string; session: string },
  key: KeyObject,
): number | null {
  let data: Buffer;
  try {
    data = fallbackSync('receipts', () => readRegularNoFollowInDir(atFfi, seatHeld, `${id}.${status}.json`));
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = fallbackParse(data.toString('utf8')) as unknown;
  } catch {
    return null;
  }
  const auth = receiptAuthOf(parsed, key);
  if (auth.kind !== 'ok') return null;
  const payload = auth.value.payload;
  if (payload.id !== id || payload.status !== status) return null;
  if (payload.to !== context.to || payload.session !== context.session) return null;
  if (!sameFolder(payload.root, context.root)) return null;
  const ms = Date.parse(payload.at);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Verifies a `.closed.json` file in `seatHeld` for `(id, root, session)` and returns its signed
 * `at` timestamp in ms, or null when missing, unverified, or carrying a non-finite `at`.
 */
function verifiedCloseAtMs(
  atFfi: RelativeDirOps,
  seatHeld: HeldDir,
  id: string,
  context: { root: string; session: string },
  key: KeyObject,
): number | null {
  let data: Buffer;
  try {
    data = fallbackSync('receipts', () => readRegularNoFollowInDir(atFfi, seatHeld, `${id}.closed.json`));
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = fallbackParse(data.toString('utf8')) as unknown;
  } catch {
    return null;
  }
  const auth = closeAuthOf(parsed, key);
  if (auth.kind !== 'ok') return null;
  const payload = auth.value.payload;
  if (payload.id !== id || payload.session !== context.session) return null;
  if (!sameFolder(payload.root, context.root)) return null;
  const ms = Date.parse(payload.at);
  return Number.isFinite(ms) ? ms : null;
}

type CandidateFamily = {
  session: string;
  seat: string;
  id: string;
  seatHeld: HeldDir;
  files: string[];
  newestMs: number;
  proofStamp?: string;
};

function familyReadBytes(folder: string, id: string, names: Iterable<string>): number {
  let bytes = 0;
  for (const name of names instanceof RetirementNames ? names.family(id) : names) if (name === id || name.startsWith(`${id}.`)) bytes += Number(lstatSync(join(folder, name)).size);
  return bytes;
}

function familyProofStamp(folder: string, id: string, names: Iterable<string>): string {
  const digest = createHash('sha256');
  for (const name of names instanceof RetirementNames ? names.family(id) : names) if (name === id || name.startsWith(`${id}.`)) {
    const value = lstatSync(join(folder, name), { bigint: true });
    digest.update(`${name}\0${value.dev}:${value.ino}:${value.mode}:${value.uid}:${value.nlink}:${value.size}:${value.mtimeNs}:${value.ctimeNs}\0`);
  }
  return digest.digest('hex');
}

function writeArchiveManifestInHeldDir(
  atFfi: RelativeDirOps,
  baseHeld: HeldDir,
  archiveDateHeld: HeldDir,
  root: string,
  date: string,
  at: Date,
  atIso: string,
  families: DropArchiveFamily[],
  key: KeyObject,
): { ok: true; manifestPath: string } | { ok: false; reason: string } {
  if (!insideSendDrops(baseHeld.path, archiveDateHeld.path)) {
    return { ok: false, reason: 'manifest path escapes send-drops archive' };
  }
  const payload: DropArchivePayload = {
    kind: 'drop-archive',
    format: 1,
    root,
    date,
    at: atIso,
    families,
  };
  const signed: SignedDropArchive = {
    payload,
    signature: signDomain(DROP_ARCHIVE_DOMAIN, payload as unknown as Json, key),
  };
  const bytes = Buffer.from(`${JSON.stringify(signed, null, 2)}\n`, 'utf8');
  const stamp = at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  for (let n = 1; n <= 10_000; n += 1) {
    const fileName = n === 1 ? `manifest-${stamp}.json` : `manifest-${stamp}-${String(n)}.json`;
    const candidatePath = join(archiveDateHeld.path, fileName);
    if (!insideSendDrops(baseHeld.path, candidatePath) || dirname(candidatePath) !== archiveDateHeld.path) {
      return { ok: false, reason: 'manifest path escapes send-drops archive' };
    }
    const wrote = writeNewFileInHeldDir(atFfi, baseHeld, archiveDateHeld, fileName, bytes);
    if (wrote.ok) return { ok: true, manifestPath: wrote.path };
    if (wrote.code === 'eexist') continue;
    return { ok: false, reason: `${candidatePath}: the archive manifest could not be written: ${wrote.reason}` };
  }
  return {
    ok: false,
    reason: `${archiveDateHeld.path}: the archive manifest could not be written: no free manifest name`,
  };
}

/** Directory entries read or non-candidate files skipped before yielding to the slice clock. */
const DIR_SCAN_CHUNK = 64;

function* sortedDirEntriesSteps(dirPath: string): Generator<void, DirectoryNames> {
  const names: DirectoryNames = retirementTurn.getStore()?.index?.names() ?? [];
  const opened = opendirSync(dirPath);
  try {
    let scanned = 0;
    for (;;) {
      const turn = retirementTurn.getStore();
      if (turn && turn.entries >= turn.entryLimit) yield;
      const entry = opened.readSync();
      if (entry === null) break;
      fallbackEntries(); visitEntry();
      if (names instanceof RetirementNames) names.add(entry.name); else names.push(entry.name);
      scanned += 1;
      if (scanned % DIR_SCAN_CHUNK === 0) yield;
    }
  } finally {
    try {
      opened.closeSync();
    } catch {}
  }
  if (names instanceof RetirementNames) yield;
  else { if (names.length >= DIR_SCAN_CHUNK) yield; names.sort(); }
  return names;
}

/**
 * Generator driving one root's drop-archive pass a step at a time. Yields between directory and
 * candidate inspections so the chores child's slice clock can yield to the event loop and answer
 * heartbeats without stalling.
 */
export function* dropRetirementSteps(
  input: DropRetirementInput,
  stateSink?: { report: DropRetirementReport },
): Generator<void, DropRetirementReport> {
  const { root, home, at } = input;
  const turn = retirementTurn.getStore();
  const atIso = at.toISOString();
  const date = atIso.slice(0, 10);

  const openedFds: number[] = [];
  const archived: DropArchiveFamily[] = [];
  const reclaimed: DropArchiveFamily[] = [];
  const movedRecords: { srcHeld: HeldDir; destHeld: HeldDir; files: string[] }[] = [];
  let manifestPath: string | null = null;
  let scanned = 0;
  let stayed = 0;
  let refused: string | null = null;
  let sendDropsHeld: HeldDir | null = null;
  let archiveDateHeld: HeldDir | null = null;
  let key: KeyObject | null = null;
  let finalized = false;
  let manifestStart = 0;
  let index: RetirementIndex | undefined;
  if (turn) turn.releaseResults = () => {
    if (movedRecords.length === 0 && manifestStart === archived.length) { archived.length = 0; reclaimed.length = 0; manifestStart = 0; }
  };

  const atFfi = input.atFfi !== undefined ? input.atFfi : getRelativeDirOps();

  // At most `SKIP_DETAILS` entries are named; the rest are counted.
  const skipped: string[] = [];
  const skippedSet = new Set<string>();
  let skippedMore = 0;
  const skip = (why: string): void => {
    if (skippedSet.has(why)) return;
    if (skipped.length >= SKIP_DETAILS) {
      skippedMore += 1;
      return;
    }
    skippedSet.add(why);
    skipped.push(why);
  };
  const snapshot = (): DropRetirementReport => {
    const report: DropRetirementReport = {
      at: atIso,
      archived: [...archived],
      reclaimed: [...reclaimed],
      manifestPath,
      scanned,
      stayed,
      refused,
      skipped: skippedMore === 0 ? [...skipped] : [...skipped, `and ${String(skippedMore)} more`],
    };
    if (stateSink !== undefined) stateSink.report = report;
    return report;
  };

  const fail = (reason: string): DropRetirementReport => {
    refused = reason;
    return snapshot();
  };

  const rollbackAllMoved = (): void => {
    if (atFfi === null) return;
    const stuck: string[] = [];
    for (let i = movedRecords.length - 1; i >= 0; i -= 1) {
      const rec = movedRecords[i]!;
      for (let j = rec.files.length - 1; j >= 0; j -= 1) {
        const undone = undoMovedFile(atFfi, rec.destHeld, rec.srcHeld, rec.files[j]!);
        if (!undone.ok) stuck.push(undone.reason);
      }
    }
    if (stuck.length > 0) {
      const detail = stuck.join('; ');
      refused = refused === null ? detail : `${refused}; ${detail}`;
      return;
    }
    movedRecords.length = 0;
    archived.splice(manifestStart);
  };

  const finalizeMoved = (): void => {
    if (finalized) {
      snapshot();
      return;
    }
    finalized = true;
    if (
      atFfi === null ||
      archived.length === manifestStart ||
      sendDropsHeld === null ||
      archiveDateHeld === null ||
      key === null
    ) {
      snapshot();
      return;
    }

    // Before writing the signed manifest, verify that `.archive/<date>`
    // and every moved family's destination folder still resolve inside `send-drops` without any
    // symbolic link. If any archive parent was swapped for a link, roll back all moved files so no
    // family escapes or sits without a manifest.
    const dateChainProblem = verifyHeldDirChain(atFfi, sendDropsHeld, archiveDateHeld);
    if (dateChainProblem !== null) {
      if (refused === null) refused = dateChainProblem;
      rollbackAllMoved();
      snapshot();
      return;
    }
    for (const rec of movedRecords) {
      const destProblem = verifyHeldDirChain(atFfi, sendDropsHeld, rec.destHeld);
      if (destProblem !== null) {
        if (refused === null) refused = destProblem;
        rollbackAllMoved();
        snapshot();
        return;
      }
    }

    const wrote = writeArchiveManifestInHeldDir(
      atFfi,
      sendDropsHeld,
      archiveDateHeld,
      root,
      date,
      at,
      atIso,
      archived.slice(manifestStart),
      key,
    );
    if (!wrote.ok) {
      if (refused === null) refused = wrote.reason;
      rollbackAllMoved();
      snapshot();
      return;
    }
    manifestPath = wrote.manifestPath;
    manifestStart = archived.length;
    movedRecords.length = 0;
    snapshot();
  };

  snapshot();
  try {
    yield;
    const agentsDir = join(root, '.agents');
    if (heldAt(agentsDir).kind === 'missing') return snapshot();
    const agentsProblem = folderProblemAt(agentsDir);
    if (agentsProblem !== null) return fail(`${agentsDir}: ${agentsProblem}`);

    const sendDropsDir = mailTreeIn(agentsDir);
    if (heldAt(sendDropsDir).kind === 'missing') return snapshot();
    const sendDropsProblem = folderProblemAt(sendDropsDir);
    if (sendDropsProblem !== null) return fail(`${sendDropsDir}: ${sendDropsProblem}`);

    if (atFfi === null) {
      return fail(process.versions.bun === undefined
        ? 'relative directory-descriptor moves (openat/renameat) are unavailable: this Node needs --experimental-ffi'
        : 'relative directory-descriptor moves (openat/renameat) are unavailable on this runtime');
    }

    const agentsStep = openRootDirNoFollow(agentsDir);
    if (!agentsStep.ok) return fail(agentsStep.reason);
    openedFds.push(agentsStep.fd);
    const sendDropsStep = openChildDirNoFollow(atFfi, agentsStep.fd, sendDropsDir, LEGACY_TREE);
    if (!sendDropsStep.ok) return fail(sendDropsStep.reason);
    openedFds.push(sendDropsStep.fd);
    sendDropsHeld = {
      fd: sendDropsStep.fd,
      path: sendDropsDir,
      dev: sendDropsStep.dev,
      ino: sendDropsStep.ino,
      chain: [],
    };

    // Pre-check `.archive` if it already stands in `send-drops`: a link or non-folder refuses the pass.
    const archiveRoot = join(sendDropsDir, DROP_ARCHIVE_DIR);
    if (heldAt(archiveRoot).kind !== 'missing') {
      const archiveProblem = folderProblemAt(archiveRoot);
      if (archiveProblem !== null) return fail(`${archiveRoot}: ${archiveProblem}`);
    }

    const retention = resolveRetentionMs(root, home, input.team, at, input.olderThanMs);
    if (retention.ms === null) return fail(retention.refusal);
    if (retention.keepAll) return snapshot();
    const cutoff = at.getTime() - retention.ms;
    const archiveWindowMs =
      input.archiveOlderThanMs !== undefined
        ? input.archiveOlderThanMs
        : Math.max(retention.ms * DROP_ARCHIVE_LONG_WINDOW_MULTIPLIER, DROP_ARCHIVE_MIN_LONG_WINDOW_MS);
    if (!Number.isFinite(archiveWindowMs) || archiveWindowMs < 0) {
      return fail('the drop archive retention window is not a valid duration');
    }
    const archiveCutoff = at.getTime() - archiveWindowMs;

    const keyState = messageKeyState(home);
    if (keyState.kind === 'missing') return snapshot();
    if (keyState.kind === 'unreadable') return fail(`the message key is unreadable: ${keyState.why}`);
    key = keyState.key;
    if (turn) {
      try { index = new RetirementIndex(); turn.index = index; }
      catch (error) { return fail(`the bounded retirement metadata index is unavailable: ${error instanceof Error ? error.message : String(error)}`); }
    }

    // Phase 1: Inspect each seat namespace before deciding and committing its families.
    // Cursor calls retain paged disk metadata and commit small durable batches before moving
    // to the next seat. The one-shot API keeps its existing global candidate ordering.
    let sessionEntries: DirectoryNames;
    try {
      sessionEntries = yield* sortedDirEntriesSteps(sendDropsDir);
    } catch (error) {
      return fail(`${sendDropsDir}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const steadyLimit = input.limit ?? DROP_ARCHIVE_PASS_LIMIT;
    const backlogAbove = input.backlogAbove ?? DAEMON_BACKLOG_DEFAULTS.above;
    const backlogLimit = input.backlogLimit ?? DAEMON_BACKLOG_DEFAULTS.limit;
    let eligible = 0, selectedTotal = 0;
    const namesBySeat = new Map<string, { generation: number; names: DirectoryNames }>();
    const destHeldBySeat = new Map<string, HeldDir>();
    const moveFfi = atFfi, moveRootHeld = sendDropsHeld;
    function* moveChosen(chosen: CandidateFamily[]): Generator<void, DropRetirementReport | null> {
      for (let batchAt = 0; batchAt < chosen.length;) {
      let selected = chosen.slice(batchAt, turn ? batchAt + DROP_TRANSACTION_FAMILIES : chosen.length);
      if (turn) while (selected.length > 1 && selected.reduce((sum,item) => sum + familyReadBytes(item.seatHeld.path,item.id,item.files),0) > turn.byteLimit) selected.pop();
      batchAt += selected.length;
      if (turn) {
        // Refresh on each resumed turn, not for every eight-file transaction. Our own moves
        // only remove live names. Keep per-family inode/change checks and current holds below;
        // never turn one directory into an O(families * entries) re-list within a turn.
        for (const item of selected) if (namesBySeat.get(item.seatHeld.path)?.generation !== turn.generation) {
          const names = yield* sortedDirEntriesSteps(item.seatHeld.path);
          namesBySeat.set(item.seatHeld.path, {generation:turn.generation,names});
        }
        // A proof or companion changed while this cursor waited: leave that family for the next
        // fresh discovery. Unchanged signed decisions still hold; live claims always win.
        selected = selected.filter(item => currentClaimIn(root, item.session, item.seat)?.id !== item.id
          && ['.pending','.taken','.fallback.json'].every(suffix => heldAt(join(item.seatHeld.path,`${item.id}${suffix}`)).kind === 'missing')
          && item.proofStamp === familyProofStamp(item.seatHeld.path, item.id, namesBySeat.get(item.seatHeld.path)!.names));
        turn.nextBytes = selected.reduce((sum,item) => sum + familyReadBytes(item.seatHeld.path,item.id,item.files),0);
        if (turn.nextBytes > turn.byteLimit) { skip('an archive family exceeds the turn read budget; left in place'); turn.nextBytes=0; continue; }
        yield;
        turn.nextBytes=0;turn.atomic = true;
      }
      finalized = false;

      // Phase 2: Open and hold destination archive directories (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW`)
      // and hash every source file before moving anything.
      if (archiveDateHeld === null) {
        const openedDateDir = openSubdirChain(moveFfi, moveRootHeld, [DROP_ARCHIVE_DIR, date], true, openedFds);
        if (!openedDateDir.ok) return fail(openedDateDir.reason);
        archiveDateHeld = openedDateDir.dir;
      }
      for (const item of selected) {
        const seatKey = `${item.session}/${item.seat}`;
        if (destHeldBySeat.has(seatKey)) continue;
        const absDest = join(sendDropsDir, DROP_ARCHIVE_DIR, date, item.session, item.seat);
        if (!insideSendDrops(sendDropsDir, absDest)) {
          return fail(`${absDest}: destination escapes send-drops`);
        }
        const openedDest = openSubdirChain(
          moveFfi,
          moveRootHeld,
          [DROP_ARCHIVE_DIR, date, item.session, item.seat],
          true,
          openedFds,
        );
        if (!openedDest.ok) return fail(openedDest.reason);
        destHeldBySeat.set(seatKey, openedDest.dir);
      }

      type PreparedFamily = {
        candidate: CandidateFamily;
        destHeld: HeldDir;
        hashed: { name: string; digest: string; bytes: number }[];
      };
      const prepared: PreparedFamily[] = [];

      for (const item of selected) {
        yield;
        const destHeld = destHeldBySeat.get(`${item.session}/${item.seat}`)!;
        for (const file of item.files) {
          const destPath = join(destHeld.path, file);
          const existing = heldAt(destPath);
          if (existing.kind === 'link') {
            return fail(`${destPath}: a symbolic link was found and not followed`);
          }
          if (existing.kind !== 'missing') {
            return fail(`${destPath}: destination already holds ${file}`);
          }
        }
        const hashed: { name: string; digest: string; bytes: number }[] = [];
        for (const file of item.files) {
          try {
            const data = readRegularNoFollowInDir(moveFfi, item.seatHeld, file);
            hashed.push({
              name: file,
              digest: createHash('sha256').update(data).digest('hex'),
              bytes: data.byteLength,
            });
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
        prepared.push({ candidate: item, destHeld, hashed });
      }

      // Phase 3: Move each family relative to the held `seatHeld.fd` and `destHeld.fd` descriptors
      // (record and non-receipt sidecars first, receipts last). If the pass stops at a slice boundary
      // or fails on a later family, `finalizeMoved()` in `finally` writes the signed manifest for every family that completed its move.
      for (const item of prepared) {
        yield;
        const { candidate, destHeld, hashed } = item;
        const movedFiles: MovedFile[] = [];
        const movedNames: string[] = [];
        let familyFailed: string | null = null;
        for (const file of hashed) {
          const source = join(candidate.seatHeld.path, file.name);
          const dest = join(destHeld.path, file.name);
          if (!insideSendDrops(sendDropsDir, source) || !insideSendDrops(sendDropsDir, dest)) {
            familyFailed = 'archive move path escapes send-drops';
            break;
          }
          const moveRes = moveFileBetweenHeldDirs(
            moveFfi,
            moveRootHeld,
            candidate.seatHeld,
            destHeld,
            file.name,
            root,
          );
          if (!moveRes.ok) {
            familyFailed = moveRes.reason;
            break;
          }
          movedNames.push(file.name);
          movedFiles.push({
            digest: file.digest,
            bytes: file.bytes,
            source: relative(root, source).split(sep).join('/'),
            dest: relative(root, dest).split(sep).join('/'),
          });
        }
        if (familyFailed !== null) {
          const stuck: string[] = [];
          for (let i = movedNames.length - 1; i >= 0; i -= 1) {
            const undone = undoMovedFile(moveFfi, destHeld, candidate.seatHeld, movedNames[i]!);
            if (!undone.ok) stuck.push(undone.reason);
          }
          refused = stuck.length === 0 ? familyFailed : `${familyFailed}; ${stuck.join('; ')}`;
          break;
        }
        movedRecords.push({ srcHeld: candidate.seatHeld, destHeld, files: movedNames });
        archived.push({
          session: candidate.session,
          seat: candidate.seat,
          id: candidate.id,
          files: movedFiles,
        });
        snapshot();
      }

      finalizeMoved();
      if (turn) turn.atomic = false;
      if (refused !== null) return snapshot();
      yield;
      }
      return null;
    }

    const candidates: CandidateFamily[] = [];
    // If a custom backlog threshold exceeds the steady allowance, defer only metadata
    // until the threshold is crossed. Do not lose that original backlog allowance or
    // accumulate the deferred candidates in the suspended generator heap.
    const deferred = index?.values<CandidateFamily>();
    let deferredDrained = false;

    for (const session of sessionEntries) {
      yield;
      if (session === DROP_ARCHIVE_DIR) continue;
      // Finder's folder file is no team entry: it never stops the archive (teamcli, 2026-11-15).
      if (session === '.DS_Store') continue;
      // The daemon's daily inbox-archive run keeps its day and totals here (src/daemon/chores/inbox-archive.ts).
      if (session === INBOX_ARCHIVE_RUN_FILE) continue;
      const sessionDir = join(sendDropsDir, session);
      if (!insideSendDrops(sendDropsDir, sessionDir)) {
        return fail(`${sessionDir}: path escapes send-drops`);
      }
      if (!RECORD_NAME.test(session)) {
        skip(`${sessionDir}: unexpected entry in send-drops`);
        continue;
      }
      const sessionHeld = heldAt(sessionDir);
      if (sessionHeld.kind === 'link') {
        skip(`${sessionDir}: a symbolic link was found and not followed`);
        continue;
      }
      if (sessionHeld.kind !== 'folder') {
        skip(`${sessionDir}: unexpected ${sessionHeld.kind} in send-drops`);
        continue;
      }
      const sessionProblem = folderProblemAt(sessionDir);
      if (sessionProblem !== null) return fail(`${sessionDir}: ${sessionProblem}`);

      let seatEntries: DirectoryNames;
      try {
        seatEntries = yield* sortedDirEntriesSteps(sessionDir);
      } catch (error) {
        return fail(`${sessionDir}: ${error instanceof Error ? error.message : String(error)}`);
      }

      for (const seat of seatEntries) {
        yield;
        // A client's own inbox and Finder's folder file are known and left alone.
        if (SESSION_DROP_KNOWN_ENTRIES.includes(seat)) continue;
        const seatDir = join(sessionDir, seat);
        if (!insideSendDrops(sendDropsDir, seatDir)) {
          return fail(`${seatDir}: path escapes send-drops`);
        }
        if (!RECORD_NAME.test(seat)) {
          skip(`${seatDir}: unexpected entry in session drop folder`);
          continue;
        }
        const seatHeldCheck = heldAt(seatDir);
        if (seatHeldCheck.kind === 'link') {
          skip(`${seatDir}: a symbolic link was found and not followed`);
          continue;
        }
        if (seatHeldCheck.kind !== 'folder') {
          skip(`${seatDir}: unexpected ${seatHeldCheck.kind} in session drop folder`);
          continue;
        }
        const seatProblem = folderProblemAt(seatDir);
        if (seatProblem !== null) return fail(`${seatDir}: ${seatProblem}`);

        const openedSeat = openSubdirChain(atFfi, sendDropsHeld, [session, seat], false, openedFds);
        if (!openedSeat.ok) return fail(openedSeat.reason);
        const seatHeld = openedSeat.dir;

        let fileNames: DirectoryNames;
        try {
          fileNames = yield* sortedDirEntriesSteps(seatDir);
        } catch (error) {
          return fail(`${seatDir}: ${error instanceof Error ? error.message : String(error)}`);
        }

        const fileSet: NameSet = index?.names() ?? new Set<string>();
        const fallbackNoteIds: NameSet = index?.names() ?? new Set<string>();
        // An entry the pass does not know is skipped and said, never moved: the message it may
        // belong to (the name before its first dot) stays where it is with all its files, and the
        // rest of the team's mail is archived as usual. Before 2026-11-15 one such entry switched
        // archiving off for the whole team.
        const heldBack: NameSet = index?.names() ?? new Set<string>();
        const holdBack = (name: string, why: string): void => {
          skip(`${join(seatDir, name)}: ${why}`);
          const dot = name.indexOf('.');
          heldBack.add(dot > 0 ? name.slice(0, dot) : name);
        };
        for (const name of fileNames) {
          visitEntry();
          yield;
          const filePath = join(seatDir, name);
          if (!insideSendDrops(sendDropsDir, filePath)) {
            return fail(`${filePath}: path escapes send-drops`);
          }
          const held = heldAt(filePath);
          if (held.kind === 'folder' && (SEAT_DROP_KNOWN_FOLDERS.includes(name) || SEAT_DROP_LEGACY_FOLDER.test(name))) continue;
          if (SEAT_DROP_LEFT_PREFIXES.some((prefix) => name.startsWith(prefix))) {
            const dot = name.indexOf('.');
            heldBack.add(dot > 0 ? name.slice(0, dot) : name);
            continue;
          }
          if (held.kind === 'link') {
            holdBack(name, 'a symbolic link was found and not followed');
            continue;
          }
          if (held.kind !== 'file') {
            holdBack(name, `unexpected ${held.kind} in seat drop folder`);
            continue;
          }
          if (process.getuid !== undefined && held.uid !== process.getuid()) {
            holdBack(name, "another user's file");
            continue;
          }
          const leftFor = SEAT_DROP_LEFT_SUFFIXES.find((suffix) => name.endsWith(suffix) && name.length > suffix.length);
          if (leftFor !== undefined) {
            // Known, and another mover's: the message stays whole, and nothing is said.
            heldBack.add(name.slice(0, name.length - leftFor.length));
            continue;
          }
          if (!isExpectedSeatDropFile(name)) {
            holdBack(name, 'unexpected file in seat drop folder');
            continue;
          }
          fileSet.add(name);
          const dot = name.indexOf('.');
          if (dot > 0 && FALLBACK_NOTE_SUFFIX.test(name.slice(dot))) {
            fallbackNoteIds.add(name.slice(0, dot));
          }
        }

        if (turn) namesBySeat.set(seatDir, { generation: turn.generation, names: fileNames });
        const activeClaim = currentClaimIn(root, session, seat);

        let candidateCheckCount = 0;
        for (const name of fileNames) {
          candidateCheckCount += 1;
          if (candidateCheckCount % DIR_SCAN_CHUNK === 0) yield;
          if (name.includes('.') || name.startsWith(WORK_PREFIX) || !RECORD_NAME.test(name)) continue;
          // Only an accepted regular file is a candidate: a skipped entry (a folder such as the
          // month archive, a link, another user's file) never is.
          if (!fileSet.has(name)) continue;
          // A message with an entry the pass does not know, or another mover's sidecar, stays whole.
          if (heldBack.has(name)) continue;
          yield;
          scanned += 1;
          // Names prove these cannot retire, regardless of record text or age. In particular,
          // unread mail has no terminal receipt. Never use mtime as proof of signed age.
          if ((!fileSet.has(`${name}.read.json`) && !fileSet.has(`${name}.replied.json`))
            || activeClaim?.id === name || fileSet.has(`${name}.pending`) || fileSet.has(`${name}.taken`)
            || fileSet.has(`${name}.fallback.json`) || fallbackNoteIds.has(name)
            || (fileSet.has(`${name}.channel-commit.lock`) && channelCommitActive(seatDir, name))) {
            stayed += 1; continue;
          }
          if (turn) {
            turn.nextBytes = familyReadBytes(seatDir, name, fileNames);
            if (turn.nextBytes > turn.byteLimit) { skip(`${join(seatDir, name)}: family exceeds the turn read budget; left in place`); stayed++; turn.nextBytes=0; continue; }
            yield;
            turn.nextBytes = 0;
          }
          const discoveryProof = turn ? familyProofStamp(seatDir, name, fileNames) : undefined;
          let recordData: Buffer;
          try {
            recordData = readRegularNoFollowInDir(atFfi, seatHeld, name);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
          let parsed: unknown;
          try {
            parsed = fallbackParse(recordData.toString('utf8')) as unknown;
          } catch {
            stayed += 1;
            continue;
          }
          const auth = recordAuthOf(parsed, key);
          if (auth.kind !== 'ok') {
            stayed += 1;
            continue;
          }
          const payload = auth.value.payload;
          if (
            payload.id !== name ||
            payload.to !== seat ||
            payload.session !== session ||
            !sameFolder(payload.root, root)
          ) {
            stayed += 1;
            continue;
          }
          if (
            isGeneralBriefRecord(payload) ||
            (payload.from === GENERAL_BRIEF_FROM && payload.rule === GENERAL_BRIEF_RULE) ||
            activeClaim?.id === name
          ) {
            stayed += 1;
            continue;
          }
          if (isClientRecord(payload)) {
            stayed += 1;
            continue;
          }
          if (
            fileSet.has(`${name}.pending`) ||
            fileSet.has(`${name}.taken`) ||
            fileSet.has(`${name}.fallback.json`) ||
            fallbackNoteIds.has(name)
          ) {
            stayed += 1;
            continue;
          }
          // A live, initializing, or malformed commit lock owns the name. Moving the family
          // would not move that lock, and a new taker could publish another lock while the
          // holder still has the inode. An abandoned dead pid is not active and does not stay.
          if (fileSet.has(`${name}.channel-commit.lock`) && channelCommitActive(seatDir, name)) {
            stayed += 1;
            continue;
          }

          // Age uses the signed `at` timestamps only (the verified message record and its verified
          // receipts/close), never `mtime`, so a same-user `utimes` cannot retire a fresh read.
          let newestMs = Date.parse(payload.at);
          if (!Number.isFinite(newestMs)) {
            stayed += 1;
            continue;
          }
          const context = { to: seat, root, session };
          const readMs = fileSet.has(`${name}.read.json`)
            ? verifiedReceiptAtMs(atFfi, seatHeld, name, 'read', context, key)
            : null;
          const repliedMs = fileSet.has(`${name}.replied.json`)
            ? verifiedReceiptAtMs(atFfi, seatHeld, name, 'replied', context, key)
            : null;
          if (readMs === null && repliedMs === null) {
            stayed += 1;
            continue;
          }
          if (readMs !== null && readMs > newestMs) newestMs = readMs;
          if (repliedMs !== null && repliedMs > newestMs) newestMs = repliedMs;
          for (const extraStatus of ['held', 'delivered'] as const) {
            if (!fileSet.has(`${name}.${extraStatus}.json`)) continue;
            const extraMs = verifiedReceiptAtMs(atFfi, seatHeld, name, extraStatus, context, key);
            if (extraMs !== null && extraMs > newestMs) newestMs = extraMs;
          }
          if (fileSet.has(`${name}.closed.json`)) {
            const closeMs = verifiedCloseAtMs(atFfi, seatHeld, name, context, key);
            if (closeMs !== null && closeMs > newestMs) newestMs = closeMs;
          }
          if (newestMs > cutoff) {
            stayed += 1;
            continue;
          }

          const familyFiles: string[] = [
            name,
            ...PRE_RECEIPT_SUFFIXES.map((suffix) => `${name}${suffix}`).filter((f) => fileSet.has(f)),
            ...RECEIPT_SUFFIXES.map((suffix) => `${name}${suffix}`).filter((f) => fileSet.has(f)),
          ];
          if (discoveryProof !== undefined && discoveryProof !== familyProofStamp(seatDir, name, fileNames)) {
            stayed += 1; continue;
          }
          eligible++;
          const passLimit = eligible > backlogAbove ? Math.max(steadyLimit,backlogLimit) : steadyLimit;
          if (turn && !deferredDrained && eligible > backlogAbove) {
            deferredDrained = true;
            for (const earlier of deferred!) {
              if (selectedTotal >= passLimit) break;
              candidates.push(earlier); selectedTotal++;
              if (candidates.length >= DROP_TRANSACTION_FAMILIES) {
                const issue = yield* moveChosen(candidates.splice(0));
                if (issue !== null) return issue;
              }
            }
          }
          const candidate = { session, seat, id: name, seatHeld, files: familyFiles, newestMs,
            ...(discoveryProof === undefined ? {} : {proofStamp: discoveryProof}) };
          if (!turn || selectedTotal < passLimit) {
            candidates.push(candidate); selectedTotal++;
          } else if (!deferredDrained) deferred?.push(candidate);
          if (turn && candidates.length >= DROP_TRANSACTION_FAMILIES) {
            const issue = yield* moveChosen(candidates.splice(0));
            if (issue !== null) return issue;
          }
        }
        if (turn && candidates.length > 0) {
          const issue = yield* moveChosen(candidates.splice(0));
          if (issue !== null) return issue;
        }
      }
    }

    if (turn) {
      const passLimit = eligible > backlogAbove ? Math.max(steadyLimit,backlogLimit) : steadyLimit;
      fallbackCheck('drop-retirement-limit', eligible > passLimit, passLimit);
    }
    if (candidates.length > 0) {
      candidates.sort((a,b) => a.newestMs-b.newestMs || a.session.localeCompare(b.session) || a.seat.localeCompare(b.seat) || a.id.localeCompare(b.id));
      const passLimit = candidates.length > backlogAbove ? Math.max(steadyLimit,backlogLimit) : steadyLimit;
      fallbackCheck('drop-retirement-limit', candidates.length > passLimit, passLimit);
      const issue = yield* moveChosen(candidates.splice(0,passLimit));
      if (issue !== null) return issue;
    }

    // Phase 4 (Slice 3): Reclaim archived drop families inside `.archive/<YYYY-MM-DD>/<session>/<seat>/`
    // once they pass the long archive window, verifying the signed manifest and every file's SHA-256
    // digest and byte length before unlinking via held directory descriptors while keeping the signed
    // manifest intact.
    const archiveRootHeld = heldAt(archiveRoot);
    if (archiveRootHeld.kind === 'missing') return snapshot();
    if (archiveRootHeld.kind === 'link') {
      return fail(`${archiveRoot}: a symbolic link was found and not followed`);
    }
    const archiveRootProblem = folderProblem(archiveRootHeld);
    if (archiveRootProblem !== null) return fail(`${archiveRoot}: ${archiveRootProblem}`);
    if (archiveRootHeld.kind !== 'folder') {
      return fail(`${archiveRoot}: unexpected ${archiveRootHeld.kind}`);
    }

    const openedArchiveBase = openSubdirChain(atFfi, sendDropsHeld, [DROP_ARCHIVE_DIR], false, openedFds);
    if (!openedArchiveBase.ok) return fail(openedArchiveBase.reason);
    const archiveBaseHeld = openedArchiveBase.dir;

    let dateEntries: DirectoryNames;
    try {
      dateEntries = yield* sortedDirEntriesSteps(archiveBaseHeld.path);
    } catch (error) {
      return fail(`${archiveBaseHeld.path}: ${error instanceof Error ? error.message : String(error)}`);
    }

    for (const dateEntry of dateEntries) {
      yield;
      const dateDirPath = join(archiveBaseHeld.path, dateEntry);
      if (!insideSendDrops(sendDropsDir, dateDirPath) || !/^\d{4}-\d{2}-\d{2}$/.test(dateEntry)) {
        return fail(`${dateDirPath}: unexpected entry in send-drops archive`);
      }
      const dateDirHeldCheck = heldAt(dateDirPath);
      if (dateDirHeldCheck.kind === 'link') {
        return fail(`${dateDirPath}: a symbolic link was found and not followed`);
      }
      if (dateDirHeldCheck.kind !== 'folder') {
        return fail(`${dateDirPath}: unexpected ${dateDirHeldCheck.kind} in send-drops archive`);
      }
      const dateDirProblem = folderProblemAt(dateDirPath);
      if (dateDirProblem !== null) return fail(`${dateDirPath}: ${dateDirProblem}`);

      const openedDate = openSubdirChain(
        atFfi,
        sendDropsHeld,
        [DROP_ARCHIVE_DIR, dateEntry],
        false,
        openedFds,
      );
      if (!openedDate.ok) return fail(openedDate.reason);
      const dateHeld = openedDate.dir;

      let dateChildren: DirectoryNames;
      try {
        dateChildren = yield* sortedDirEntriesSteps(dateHeld.path);
      } catch (error) {
        return fail(`${dateHeld.path}: ${error instanceof Error ? error.message : String(error)}`);
      }

      const manifestNames: NameSet = index?.names() ?? new Set<string>();
      const archiveSessionNames: NameSet = index?.names() ?? new Set<string>();
      let dateChildCount = 0;
      for (const child of dateChildren) {
        dateChildCount += 1;
        if (dateChildCount % DIR_SCAN_CHUNK === 0) yield;
        const childPath = join(dateHeld.path, child);
        if (!insideSendDrops(sendDropsDir, childPath)) {
          return fail(`${childPath}: path escapes send-drops`);
        }
        if (/^manifest-[A-Za-z0-9_-]+\.json$/.test(child)) {
          manifestNames.add(child);
        } else if (RECORD_NAME.test(child)) {
          archiveSessionNames.add(child);
        } else {
          return fail(`${childPath}: unexpected entry in archive date folder`);
        }
      }

      type VerifiedManifest = { name: string; payload: DropArchivePayload; atMs: number };
      const verifiedManifests = index?.values<VerifiedManifest>() ?? [] as VerifiedManifest[];
      const manifestedFileSet: NameSet = index?.names() ?? new Set<string>();

      for (const manifestName of manifestNames) {
        if (turn) turn.nextBytes = Number(lstatSync(join(dateHeld.path,manifestName)).size);
        yield;
        if (turn) turn.nextBytes=0;
        const manifestFullPath = join(dateHeld.path, manifestName);
        const mHeld = heldAt(manifestFullPath);
        if (mHeld.kind === 'link') {
          return fail(`${manifestFullPath}: a symbolic link was found and not followed`);
        }
        if (mHeld.kind !== 'file') {
          return fail(`${manifestFullPath}: unexpected ${mHeld.kind} in archive date folder`);
        }
        if (process.getuid !== undefined && mHeld.uid !== process.getuid()) {
          return fail(`${manifestFullPath}: another user's file`);
        }
        let manifestBytes: Buffer;
        try {
          manifestBytes = readRegularNoFollowInDir(atFfi, dateHeld, manifestName);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
        let parsedManifest: unknown;
        try {
          parsedManifest = fallbackParse(manifestBytes.toString('utf8')) as unknown;
        } catch {
          return fail(`${manifestFullPath}: archive manifest is not valid JSON`);
        }
        const verified = verifyDropArchive(parsedManifest, key);
        if (
          verified === null ||
          !sameFolder(verified.root, root) ||
          verified.date !== dateEntry
        ) {
          return fail(`${manifestFullPath}: archive manifest did not verify`);
        }
        for (const family of verified.families) {
          const expectedPrefix = `.agents/send-drops/${DROP_ARCHIVE_DIR}/${dateEntry}/${family.session}/${family.seat}/`;
          for (const mf of family.files) {
            if (!mf.dest.startsWith(expectedPrefix)) {
              return fail(`${manifestFullPath}: archive manifest destination path is invalid`);
            }
            const fileName = mf.dest.slice(expectedPrefix.length);
            if (!validSegment(fileName) || !isExpectedSeatDropFile(fileName)) {
              return fail(`${manifestFullPath}: archive manifest file name is invalid`);
            }
            manifestedFileSet.add(`${family.session}/${family.seat}/${fileName}`);
          }
        }
        verifiedManifests.push({
          name: manifestName,
          payload: verified,
          atMs: Date.parse(verified.at),
        });
      }

      const archiveSessionHelds = new Map<string, HeldDir>();
      const archiveSeatHelds = new Map<string, HeldDir>();
      const presentFilesBySeat = new Map<string, NameSet>();

      for (const session of archiveSessionNames) {
        yield;
        const sessionPath = join(dateHeld.path, session);
        const sHeldCheck = heldAt(sessionPath);
        if (sHeldCheck.kind === 'link') {
          return fail(`${sessionPath}: a symbolic link was found and not followed`);
        }
        if (sHeldCheck.kind !== 'folder') {
          return fail(`${sessionPath}: unexpected ${sHeldCheck.kind} in archive date folder`);
        }
        const sProblem = folderProblemAt(sessionPath);
        if (sProblem !== null) return fail(`${sessionPath}: ${sProblem}`);

        const openedSession = openSubdirChain(
          atFfi,
          sendDropsHeld,
          [DROP_ARCHIVE_DIR, dateEntry, session],
          false,
          openedFds,
        );
        if (!openedSession.ok) return fail(openedSession.reason);
        const sessionHeld = openedSession.dir;
        archiveSessionHelds.set(session, sessionHeld);

        let seatNames: DirectoryNames;
        try {
          seatNames = yield* sortedDirEntriesSteps(sessionHeld.path);
        } catch (error) {
          return fail(`${sessionHeld.path}: ${error instanceof Error ? error.message : String(error)}`);
        }

        for (const seat of seatNames) {
          yield;
          const seatPath = join(sessionHeld.path, seat);
          if (!insideSendDrops(sendDropsDir, seatPath) || !RECORD_NAME.test(seat)) {
            return fail(`${seatPath}: unexpected entry in archive session folder`);
          }
          const seatCheck = heldAt(seatPath);
          if (seatCheck.kind === 'link') {
            return fail(`${seatPath}: a symbolic link was found and not followed`);
          }
          if (seatCheck.kind !== 'folder') {
            return fail(`${seatPath}: unexpected ${seatCheck.kind} in archive session folder`);
          }
          const seatProb = folderProblemAt(seatPath);
          if (seatProb !== null) return fail(`${seatPath}: ${seatProb}`);

          const openedSeat = openSubdirChain(
            atFfi,
            sendDropsHeld,
            [DROP_ARCHIVE_DIR, dateEntry, session, seat],
            false,
            openedFds,
          );
          if (!openedSeat.ok) return fail(openedSeat.reason);
          const seatHeld = openedSeat.dir;
          const seatKey = `${session}/${seat}`;
          archiveSeatHelds.set(seatKey, seatHeld);

          let archivedFiles: DirectoryNames;
          try {
            archivedFiles = yield* sortedDirEntriesSteps(seatHeld.path);
          } catch (error) {
            return fail(`${seatHeld.path}: ${error instanceof Error ? error.message : String(error)}`);
          }

          const presentSet: NameSet = index?.names() ?? new Set<string>();
          for (const fileName of archivedFiles) {
            yield;
            const filePath = join(seatHeld.path, fileName);
            if (!insideSendDrops(sendDropsDir, filePath)) {
              return fail(`${filePath}: path escapes send-drops`);
            }
            const fHeld = heldAt(filePath);
            if (fHeld.kind === 'link') {
              return fail(`${filePath}: a symbolic link was found and not followed`);
            }
            if (fHeld.kind !== 'file') {
              return fail(`${filePath}: unexpected ${fHeld.kind} in archive seat folder`);
            }
            if (process.getuid !== undefined && fHeld.uid !== process.getuid()) {
              return fail(`${filePath}: another user's file`);
            }
            if (!isExpectedSeatDropFile(fileName)) {
              return fail(`${filePath}: unexpected file in archive seat folder`);
            }
            if (!manifestedFileSet.has(`${session}/${seat}/${fileName}`)) {
              return fail(`${filePath}: archived file is not listed in a verified archive manifest`);
            }
            presentSet.add(fileName);
          }
          presentFilesBySeat.set(seatKey, presentSet);
        }
      }

      for (const manifest of verifiedManifests) {
        if (manifest.atMs > archiveCutoff) continue;
        for (const family of manifest.payload.families) {
          if (turn) turn.nextBytes = family.files.reduce((sum,file) => sum+file.bytes,0)*2;
          yield;
          if (turn) turn.nextBytes=0;
          const seatKey = `${family.session}/${family.seat}`;
          const presentSet = presentFilesBySeat.get(seatKey);
          if (presentSet === undefined || presentSet.size === 0) continue;

          const expectedPrefix = `.agents/send-drops/${DROP_ARCHIVE_DIR}/${dateEntry}/${family.session}/${family.seat}/`;
          const familyEntries = family.files.map((mf) => ({
            name: mf.dest.slice(expectedPrefix.length),
            mf,
          }));
          const presentCount = familyEntries.filter((e) => presentSet.has(e.name)).length;
          if (presentCount === 0) continue;

          const seatHeld = archiveSeatHelds.get(seatKey);
          if (presentCount !== familyEntries.length || seatHeld === undefined) {
            return fail(
              `${join(dateHeld.path, family.session, family.seat, family.id)}: archived family is incomplete against its signed manifest`,
            );
          }

          const verifiedBytes = new Map<string, Buffer>();
          for (const entry of familyEntries) {
            const validFamilySidecar =
              entry.name === family.id ||
              (entry.name.startsWith(`${family.id}.`) &&
                (PRE_RECEIPT_SUFFIXES.includes(entry.name.slice(family.id.length)) ||
                  RECEIPT_SUFFIXES.includes(entry.name.slice(family.id.length))));
            if (!validFamilySidecar) {
              return fail(
                `${join(seatHeld.path, entry.name)}: unexpected file name in archived family ${family.id}`,
              );
            }
            let data: Buffer;
            try {
              data = readRegularNoFollowInDir(atFfi, seatHeld, entry.name);
            } catch (error) {
              return fail(error instanceof Error ? error.message : String(error));
            }
            const digest = createHash('sha256').update(data).digest('hex');
            if (data.byteLength !== entry.mf.bytes || digest !== entry.mf.digest) {
              return fail(
                `${join(seatHeld.path, entry.name)}: archived file digest or size does not match the signed manifest`,
              );
            }
            verifiedBytes.set(entry.name, data);
          }

          // Every signed file in the family (record, read/replied/held/delivered receipts, and
          // thread-close) must verify, at least one of read or replied must be present, and every
          // verified timestamp in the family must precede `archiveCutoff` or the family is kept whole.
          const recBytes = verifiedBytes.get(family.id);
          if (recBytes === undefined) {
            return fail(
              `${join(seatHeld.path, family.id)}: archived family is missing its message record in the signed manifest`,
            );
          }
          let parsedRecord: unknown;
          try {
            parsedRecord = fallbackParse(recBytes.toString('utf8')) as unknown;
          } catch {
            return fail(`${join(seatHeld.path, family.id)}: archived record is not valid JSON`);
          }
          const recAuth = recordAuthOf(parsedRecord, key);
          if (
            recAuth.kind !== 'ok' ||
            recAuth.value.payload.id !== family.id ||
            recAuth.value.payload.to !== family.seat ||
            recAuth.value.payload.session !== family.session ||
            !sameFolder(recAuth.value.payload.root, root)
          ) {
            return fail(`${join(seatHeld.path, family.id)}: archived record did not verify`);
          }
          const recAtMs = Date.parse(recAuth.value.payload.at);
          if (!Number.isFinite(recAtMs)) {
            return fail(`${join(seatHeld.path, family.id)}: archived record timestamp is not valid`);
          }
          let newestFamilyMs = recAtMs;

          const context = { to: family.seat, root, session: family.session };
          let hasTerminalReceipt = false;
          for (const status of ['read', 'replied', 'held', 'delivered'] as const) {
            const receiptFileName = `${family.id}.${status}.json`;
            if (!verifiedBytes.has(receiptFileName)) continue;
            const receiptMs = verifiedReceiptAtMs(atFfi, seatHeld, family.id, status, context, key);
            if (receiptMs === null) {
              return fail(
                `${join(seatHeld.path, receiptFileName)}: archived receipt did not verify`,
              );
            }
            if (status === 'read' || status === 'replied') {
              hasTerminalReceipt = true;
            }
            if (receiptMs > newestFamilyMs) newestFamilyMs = receiptMs;
          }
          if (!hasTerminalReceipt) {
            return fail(
              `${join(seatHeld.path, family.id)}: archived family has no verified read or replied receipt`,
            );
          }
          const closeFileName = `${family.id}.closed.json`;
          if (verifiedBytes.has(closeFileName)) {
            const closeMs = verifiedCloseAtMs(atFfi, seatHeld, family.id, context, key);
            if (closeMs === null) {
              return fail(
                `${join(seatHeld.path, closeFileName)}: archived close record did not verify`,
              );
            }
            if (closeMs > newestFamilyMs) newestFamilyMs = closeMs;
          }

          if (newestFamilyMs > archiveCutoff) {
            continue;
          }

          // Unlink in crash-safe order: record and non-receipt sidecars first, terminal receipts last.
          // Each file name is recorded before its unlink so a swap detected after `unlinkat` removes
          // the entry still restores that file from `verifiedBytes`; any restore error stops the pass
          // and is reported in `refused`.
          const orderedNames = [
            ...familyEntries
              .map((e) => e.name)
              .filter((n) => !RECEIPT_SUFFIXES.some((s) => n === `${family.id}${s}`)),
            ...familyEntries
              .map((e) => e.name)
              .filter((n) => RECEIPT_SUFFIXES.some((s) => n === `${family.id}${s}`)),
          ];

          const unlinkedNames: string[] = [];
          let unlinkFailed: string | null = null;
          for (const fileName of orderedNames) {
            unlinkedNames.push(fileName);
            const unlinkRes = unlinkFileInHeldDir(atFfi, sendDropsHeld, seatHeld, fileName, root);
            if (!unlinkRes.ok) {
              unlinkFailed = unlinkRes.reason;
              break;
            }
          }
          if (unlinkFailed !== null) {
            const restoreErrors: string[] = [];
            for (let i = unlinkedNames.length - 1; i >= 0; i -= 1) {
              const name = unlinkedNames[i]!;
              const data = verifiedBytes.get(name);
              if (data === undefined) {
                restoreErrors.push(`cannot restore ${name}: missing verified bytes`);
                continue;
              }
              const restored = restoreUnlinkedInHeldDir(atFfi, seatHeld, name, data);
              if (!restored.ok) {
                restoreErrors.push(restored.reason);
              }
            }
            const reason =
              restoreErrors.length > 0
                ? `${unlinkFailed} (restore failed: ${restoreErrors.join('; ')})`
                : unlinkFailed;
            return fail(reason);
          }

          for (const fileName of orderedNames) {
            presentSet.delete(fileName);
          }
          reclaimed.push(family);
          snapshot();
        }
      }

      if (atFfi.rmdirat !== undefined) {
        for (const [seatKey, presentSet] of presentFilesBySeat.entries()) {
          if (presentSet.size > 0) continue;
          const [session, seat] = seatKey.split('/') as [string, string];
          const sessionHeld = archiveSessionHelds.get(session);
          const seatHeld = archiveSeatHelds.get(seatKey);
          if (
            sessionHeld !== undefined &&
            seatHeld !== undefined &&
            verifyHeldDirChain(atFfi, sendDropsHeld, sessionHeld) === null &&
            heldAt(seatHeld.path).kind === 'folder'
          ) {
            atFfi.rmdirat(sessionHeld.fd, seat);
          }
        }
        for (const [session, sessionHeld] of archiveSessionHelds.entries()) {
          if (
            verifyHeldDirChain(atFfi, sendDropsHeld, dateHeld) === null &&
            heldAt(sessionHeld.path).kind === 'folder'
          ) {
            try {
              if (readdirSync(sessionHeld.path).length === 0) {
                atFfi.rmdirat(dateHeld.fd, session);
              }
            } catch {}
          }
        }
      }
    }

    return snapshot();
  } finally {
    finalizeMoved();
    index?.close();
    if (turn) { turn.index = undefined; turn.releaseResults = undefined; }
    for (let i = openedFds.length - 1; i >= 0; i -= 1) {
      try {
        closeSync(openedFds[i]!);
      } catch {}
    }
  }
}

/**
 * Runs the drop-archive pass a slice at a time under `input.slices`, yielding to the chores
 * child's event loop whenever `sliceMs` elapses. Stops cleanly at the next slice boundary when
 * `slices.stopping()` is true, writing the manifest and reporting any families already moved.
 */
async function retireDropsOnePass(
  input: DropRetirementInput & { slices: SweepSlices; sliceClock?: () => number },
): Promise<DropRetirementReport> {
  const clock = input.sliceClock ?? Date.now;
  const stateSink: { report: DropRetirementReport } = {
    report: {
      at: input.at.toISOString(),
      archived: [],
      reclaimed: [],
      manifestPath: null,
      scanned: 0,
      stayed: 0,
      refused: null,
      skipped: [],
    },
  };
  const steps = dropRetirementSteps(input, stateSink);
  let sliceStart = clock();
  let step = steps.next();
  while (!step.done) {
    if (clock() - sliceStart >= input.slices.sliceMs) {
      const more = await input.slices.yield();
      if (!more || input.slices.stopping()) {
        steps.return(stateSink.report);
        return stateSink.report;
      }
      sliceStart = clock();
    }
    step = steps.next();
  }
  return step.value;
}


type SlicedRetirementInput = DropRetirementInput & { slices: SweepSlices; sliceClock?: () => number;
  /** An opaque caller-owned token retains progress across housekeeping turns. */
  cursor?: object; turnBudgetMs?: number; entryBudget?: number; byteBudget?: number; turnClock?: () => number };
type RetirementWork = { signature: string; ffi: RelativeDirOps | null | undefined; steps: Generator<void, DropRetirementReport>;
  sink: {report: DropRetirementReport}; control: TurnControl; archived: number; reclaimed: number; scanned: number; stayed: number; skipped: number; busy: boolean };
const retirementCursors = new WeakMap<object, RetirementWork>();

/** A turn resumes at its last safe yield, instead of re-enumerating and parsing the prefix. */
export async function retireDropsSliced(input: SlicedRetirementInput): Promise<DropRetirementReport> {
  if (input.cursor === undefined) return retireDropsOnePass(input);
  const clock = input.turnClock ?? performance.now.bind(performance);
  const started = clock(), deadline = started + (input.turnBudgetMs ?? DROP_RETIREMENT_TURN_MS);
  const entryLimit = input.entryBudget ?? DROP_RETIREMENT_ENTRY_BUDGET;
  const byteLimit = input.byteBudget ?? DROP_RETIREMENT_BYTE_BUDGET;
  const retention = resolveRetentionMs(input.root, input.home, input.team, input.at, input.olderThanMs);
  const key = messageKeyState(input.home);
  const publicKey = key.kind === 'key' ? createPublicKey(key.key).export({format:'der',type:'spki'}).toString('base64') : key.kind;
  const signature = JSON.stringify([input.root,input.home,input.team,retention,input.archiveOlderThanMs,input.limit,input.backlogAbove,input.backlogLimit,publicKey]);
  let work = retirementCursors.get(input.cursor);
  if (work?.busy) throw new Error('the drop retirement cursor already has an active turn');
  if (work && (work.signature !== signature || work.ffi !== input.atFfi || input.at.getTime() < Date.parse(work.sink.report.at))) {
    retirementTurn.run(work.control, () => work!.steps.return(work!.sink.report));
    retirementCursors.delete(input.cursor); work = undefined;
  }
  if (!work) {
    const sink = {report:{at:input.at.toISOString(),archived:[],reclaimed:[],manifestPath:null,scanned:0,stayed:0,refused:null,skipped:[]} as DropRetirementReport};
    const control = {entries:0,bytes:0,atomic:false,generation:0,nextBytes:0,entryLimit,byteLimit};
    work = {signature,ffi:input.atFfi,steps:dropRetirementSteps(input,sink),sink,control,archived:0,reclaimed:0,scanned:0,stayed:0,skipped:0,busy:false};
    retirementCursors.set(input.cursor,work);
  }
  const held = work; held.busy = true; held.control.entries=0;held.control.bytes=0;
  held.control.entryLimit=entryLimit;held.control.byteLimit=byteLimit;held.control.generation++;
  let pending = true, sliceStart = clock();
  try {
    for (;;) {
      if (input.slices.stopping()) { retirementTurn.run(held.control,()=>held.steps.return(held.sink.report)); pending=false; break; }
      if (!held.control.atomic && (clock() >= deadline || held.control.entries >= entryLimit || held.control.bytes >= byteLimit
        || (held.control.bytes > 0 && held.control.bytes + held.control.nextBytes > byteLimit))) break;
      if (!held.control.atomic && held.control.nextBytes > byteLimit) throw new Error('a drop archive proof exceeds the per-turn read budget; left in place');
      const next = retirementTurn.run(held.control,()=>held.steps.next());
      if (next.done) {held.sink.report=next.value;pending=false;break;}
      if (clock()-sliceStart >= input.slices.sliceMs) {
        const more=await input.slices.yield();sliceStart=clock();
        if (!more || input.slices.stopping()) {retirementTurn.run(held.control,()=>held.steps.return(held.sink.report));pending=false;break;}
      }
    }
    const report=held.sink.report;
    const result={...report,at:input.at.toISOString(),archived:report.archived.slice(held.archived),reclaimed:report.reclaimed.slice(held.reclaimed),
      scanned:report.scanned-held.scanned,stayed:report.stayed-held.stayed,skipped:report.skipped.slice(held.skipped),pending};
    held.archived=report.archived.length;held.reclaimed=report.reclaimed.length;held.scanned=report.scanned;held.stayed=report.stayed;held.skipped=report.skipped.length;
    if (pending) {
      held.control.releaseResults?.();
      held.sink.report = {...report, archived: [], reclaimed: []};
      held.archived = 0; held.reclaimed = 0;
    }
    return result;
  } catch(error) {
    try {retirementTurn.run(held.control,()=>held.steps.return(held.sink.report));} finally {pending=false;}
    throw error;
  } finally { held.busy=false;if(!pending)retirementCursors.delete(input.cursor); }
}
