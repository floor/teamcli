// The wake marker beside a message: the reservation a typed wake takes before it types, and the
// record it leaves of what the wake was seen to become.
//
// The marker is `<dropDir>/<id>.wake`, linked into place exclusively before a line is typed, so
// exactly one wake owns an attempt and a second request for the same message is coalesced rather
// than typed twice. A marker already at the name belongs to an earlier attempt whose effect is
// unknown — a crash after Enter leaves no other trace — and is never typed over. This module
// holds the three operations every wake caller shares (the watch's unread pass, the watch's
// retry, and the daemon's wake child); each caller passes the path it resolved with `wakePath`.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, readFileSync } from 'node:fs';
import { readStateFile, stateFileStat, writeStateFile } from '../file-write.ts';
import { linkSync, openSync, unlinkSync, writeSync } from '../host/guarded-fs.ts';
import { plainLine } from '../launch/plain.ts';
import { basename, dirname, join } from 'node:path';
import { dropMessage } from './native.ts';

/** The marker beside a message whose one wake line was typed. */
export function wakePath(dropDir: string, id: string): string {
  return join(dropDir, `${id}.wake`);
}

export const WAKE_RESULT_SUFFIX = '.wake-result';
const WAKE_RESULT_MAX_BYTES = 4_096;
const WAKE_RESULT_REASON_MAX = 2_048;

/** The per-drop delivery outcome sidecar written by the wake child before releasing `.wake`. */
export function wakeResultPath(dropDir: string, id: string): string {
  return join(dropDir, `${id}${WAKE_RESULT_SUFFIX}`);
}

export type WakeResult = {
  v: 1;
  id: string;
  at: string;
  outcome: 'failed' | 'queued';
  reason: string;
};

/** What a wake reservation says, when it can be read. A marker written before reservations
 *  existed carried no state and records a wake line that was sent; an unknown state reads as
 *  `sent`, never as a reservation another pass may overwrite. `evidence` names the leg the wake
 *  took (`typed`, `typed-wake`, `webhook`, or `blocked`): the report's words keep a posted
 *  adapter or a dialog block apart from a typed line. */
export type WakeMark = {
  at: string;
  state: 'reserved' | 'sent' | 'read' | 'blocked';
  evidence?: string;
  screen?: string;
  outcome?: string;
  to?: string;
  report?: string;
};

/** The marker's record, when the file exists and can be read; null otherwise. */
export function wakeMarkAt(path: string): WakeMark | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      at?: unknown;
      state?: unknown;
      evidence?: unknown;
      screen?: unknown;
      outcome?: unknown;
      to?: unknown;
      report?: unknown;
    };
    if (typeof parsed.at !== 'string') return null;
    const state = parsed.state === 'reserved'
      ? 'reserved'
      : parsed.state === 'read'
        ? 'read'
        : parsed.state === 'blocked'
          ? 'blocked'
          : 'sent';
    return {
      at: parsed.at,
      state,
      ...(typeof parsed.evidence === 'string' ? { evidence: parsed.evidence } : {}),
      ...(typeof parsed.screen === 'string' ? { screen: parsed.screen } : {}),
      ...(typeof parsed.outcome === 'string' ? { outcome: parsed.outcome } : {}),
      ...(typeof parsed.to === 'string' ? { to: parsed.to } : {}),
      ...(typeof parsed.report === 'string' ? { report: parsed.report } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Takes a marker name exclusively, before the effect it guards: the record is written whole, 0600,
 * to a temporary file and linked into place. `link` fails when the name exists, so exactly one
 * pass — or one crash's predecessor — owns the attempt. `true` means this call wrote the
 * reservation; `false` means someone else's is there (or the name could not be written at all),
 * and the caller must not perform the effect. The temporary file never shares a name with a
 * message: the scan reads UUID names only.
 */
export function reserveWake(path: string, record: Record<string, unknown>): boolean {
  const dir = dirname(path);
  const temp = join(dir, `.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeSync(fd, `${JSON.stringify(record)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    linkSync(temp, path);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Already closed; the error that ended the attempt is the answer.
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // Never written, or linked and unlinked above: nothing is left to remove.
    }
  }
}

/** Gives back a reservation this pass wrote, after a delivery the seam says took nothing. A
 *  reservation found on disk is never removed by a later pass. */
export function releaseWake(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone: nothing is claimed by its absence.
  }
}

/** Rewrites a reservation with what it was seen to become. This is a record update, never the
 *  reservation itself: the marker was linked into place before the effect, and a failed update
 *  leaves `reserved`, which is the truth at that point. */
export function markWake(path: string, record: Record<string, unknown>): void {
  try {
    dropMessage(dirname(path), basename(path), `${JSON.stringify(record)}\n`);
  } catch {
    // The reservation stands; only the note about its outcome is missing.
  }
}

/** Writes the wake child's delivery outcome sidecar atomically (`0600`, `O_NOFOLLOW`, single-link)
 *  beside the drop before releasing `.wake`, so a waiting caller reads the outcome from the
 *  delivery store instead of `.agents/team.log`. Best-effort: never throws. */
export function writeWakeResult(
  path: string,
  record: { id: string; at: string; outcome: 'failed' | 'queued'; reason: string },
): void {
  const cleanReason = plainLine(record.reason).replace(/\s+/g, ' ').trim().slice(0, WAKE_RESULT_REASON_MAX);
  const payload: WakeResult = {
    v: 1,
    id: record.id,
    at: record.at,
    outcome: record.outcome,
    reason: cleanReason,
  };
  try {
    writeStateFile(path, `${JSON.stringify(payload)}\n`);
  } catch {
    // Best-effort sidecar; a missing sidecar leaves the caller with no extra reason detail.
  }
}

/** Reads a verified per-drop wake outcome sidecar (`O_NOFOLLOW`, regular single-link file owned by
 *  this user, bounded to 4 KiB). Returns null on absence, symlink, foreign owner, or mismatch. */
export function readWakeResult(path: string, expectedId: string): WakeResult | null {
  try {
    const stat = stateFileStat(path);
    if (stat === null) return null;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return null;
    const raw = readStateFile(path, WAKE_RESULT_MAX_BYTES);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const keys = Object.keys(parsed);
    if (
      keys.length !== 5
      || parsed.v !== 1
      || parsed.id !== expectedId
      || typeof parsed.at !== 'string'
      || !Number.isFinite(Date.parse(parsed.at))
      || (parsed.outcome !== 'failed' && parsed.outcome !== 'queued')
      || typeof parsed.reason !== 'string'
    ) {
      return null;
    }
    const reason = plainLine(parsed.reason).replace(/\s+/g, ' ').trim();
    if (reason === '' || reason.length > WAKE_RESULT_REASON_MAX) return null;
    return { v: 1, id: parsed.id, at: parsed.at, outcome: parsed.outcome, reason };
  } catch {
    return null;
  }
}

/** Removes any stale failure sidecar once a wake succeeds or is read. */
export function clearWakeResult(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already absent: nothing to clear.
  }
}

export const WAKE_HOLD_FILE = '.wake-hold.json';
const WAKE_HOLD_MAX_BYTES = 4_096;
const WAKE_HOLD_REASON_MAX = 512;

export type WakeHoldKind = 'working' | 'status' | 'deferred' | 'screen';

export type WakeHoldRecord = {
  v: 1;
  since: string;
  at: string;
  kind: WakeHoldKind;
  reason: string;
};

/** Per-seat sidecar recording why wakes are currently held and when the uninterrupted hold began. */
export function wakeHoldPath(dropDir: string): string {
  return join(dropDir, WAKE_HOLD_FILE);
}

/** Reads a verified per-seat wake hold sidecar (`O_NOFOLLOW`, regular single-link file owned by
 *  this user, bounded to 4 KiB). Returns null on absence, symlink, foreign owner, or mismatch. */
export function readWakeHold(dropDir: string): WakeHoldRecord | null {
  try {
    const path = wakeHoldPath(dropDir);
    const stat = stateFileStat(path);
    if (stat === null) return null;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return null;
    const raw = readStateFile(path, WAKE_HOLD_MAX_BYTES);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (
      parsed.v !== 1
      || typeof parsed.since !== 'string'
      || !Number.isFinite(Date.parse(parsed.since))
      || typeof parsed.at !== 'string'
      || !Number.isFinite(Date.parse(parsed.at))
      || (parsed.kind !== 'working' && parsed.kind !== 'status' && parsed.kind !== 'deferred' && parsed.kind !== 'screen')
      || typeof parsed.reason !== 'string'
    ) {
      return null;
    }
    const reason = plainLine(parsed.reason).replace(/\s+/g, ' ').trim();
    if (reason === '' || reason.length > WAKE_HOLD_REASON_MAX) return null;
    return { v: 1, since: parsed.since, at: parsed.at, kind: parsed.kind, reason };
  } catch {
    return null;
  }
}

/** Records a per-seat wake hold without consuming any retry budget, preserving `since` across
 *  consecutive held passes (including working/ready flips) until cleared on delivery or receipt. */
export function recordWakeHold(
  dropDir: string,
  input: { kind: WakeHoldKind; reason: string; at: string },
): WakeHoldRecord | null {
  const cleanReason = plainLine(input.reason).replace(/\s+/g, ' ').trim().slice(0, WAKE_HOLD_REASON_MAX);
  if (cleanReason === '') return null;
  const existing = readWakeHold(dropDir);
  const since = existing !== null && Date.parse(existing.since) <= Date.parse(input.at)
    ? existing.since
    : input.at;
  const payload: WakeHoldRecord = {
    v: 1,
    since,
    at: input.at,
    kind: input.kind,
    reason: cleanReason,
  };
  try {
    writeStateFile(wakeHoldPath(dropDir), `${JSON.stringify(payload)}\n`);
    return payload;
  } catch {
    return null;
  }
}

/** Clears the per-seat wake hold sidecar once a wake delivers or unread drops are read. */
export function clearWakeHold(dropDir: string): void {
  try {
    unlinkSync(wakeHoldPath(dropDir));
  } catch {
    // Already absent.
  }
}

export type WakeTryRecord = {
  tries: number;
  typed: boolean;
  next_at: string;
  reason?: string;
};

/** Reads a per-drop `.wake-try` retry ledger written by watch/unread.ts. */
export function readWakeTry(dropDir: string, id: string): WakeTryRecord | null {
  try {
    const raw = readStateFile(join(dropDir, `${id}.wake-try`), WAKE_RESULT_MAX_BYTES);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as { tries?: unknown; typed?: unknown; next_at?: unknown; reason?: unknown };
    if (typeof parsed.tries !== 'number' || !Number.isInteger(parsed.tries) || parsed.tries < 0) return null;
    const reason = typeof parsed.reason === 'string'
      ? plainLine(parsed.reason).replace(/\s+/g, ' ').trim().slice(0, WAKE_RESULT_REASON_MAX)
      : '';
    return {
      tries: parsed.tries,
      typed: parsed.typed === true,
      next_at: typeof parsed.next_at === 'string' ? parsed.next_at : '',
      ...(reason === '' ? {} : { reason }),
    };
  } catch {
    return null;
  }
}
