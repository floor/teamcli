// Fire-and-forget evidence outbox (`<uuid>.log.json` in `<dir>/seat-state/<session>/<seat>/outbox-v2/`).
// Confined seats whose sandbox denies writes to `<root>/.agents/` (EPERM/EROFS/EACCES) stage
// bounded evidence lines into their own launch-granted seat-state folder with zero network access.
// The daemon's existing outbox relay lane verifies folder confinement, regular single-link file
// ownership, seat/session/pane standing, freshness, tag allow-rules, and per-seat rate caps before
// appending a daemon-stamped, `seat-log:<tag>`-namespaced, `plainLine`-cleaned line to `team.log`.
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { SEAT_NAME } from '../file/sections/seats.ts';
import { renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { OWN_FOLDER_MODE, makeOwnFolder } from '../own-folder.ts';
import { plainLine } from '../launch/plain.ts';
import { readStateShared } from '../state.ts';

/** Filename pattern for fire-and-forget evidence records inside `outbox-v2/`. */
export const EVIDENCE_LOG_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.log\.json$/;
export const EVIDENCE_TAKING_SUFFIX = '.log.taking';

/** Hard byte limits enforced on both seat staging and daemon drain. */
export const EVIDENCE_MAX_REQUEST_BYTES = 2_048;
export const EVIDENCE_MAX_MESSAGE_BYTES = 1_024;
/** Separate per-pass budget from `RELAY_PER_PASS` so log lines can never starve send/reply/ack/drops. */
export const EVIDENCE_PER_PASS = 32;
/** Per-seat rate cap: at most 30 evidence lines per 60-second window, with one drop notice per window. */
export const EVIDENCE_RATE_LIMIT = 30;
export const EVIDENCE_RATE_WINDOW_MS = 60_000;
export const EVIDENCE_FRESH_MAX_AGE_MS = 10 * 60_000;
export const EVIDENCE_FRESH_MAX_FUTURE_MS = 60_000;

const VALID_EVIDENCE_TAG = /^[a-z][a-z0-9._ -]{0,63}$/;
const FORBIDDEN_EVIDENCE_TAGS = new Set([
  'lead-churn',
  'grant',
  'approve',
  'delegate',
  'record-write',
]);

export type EvidenceOutboxRecord = {
  v: 2;
  id: string;
  command: 'log';
  tag: string;
  what: string;
  seat: string;
  session: string;
  pane: string;
  at: string;
};

/** Same percent-encoding as `cli-hook.ts` and `presence/spool.ts` (`[A-Za-z0-9_-]` kept). */
function encodeSessionFolder(session: string): string | null {
  if (session.length === 0) return null;
  let encoded = '';
  for (const byte of Buffer.from(session, 'utf8')) {
    const kept = (byte >= 0x30 && byte <= 0x39)
      || (byte >= 0x41 && byte <= 0x5a)
      || (byte >= 0x61 && byte <= 0x7a)
      || byte === 0x5f
      || byte === 0x2d;
    encoded += kept ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return Buffer.byteLength(encoded) <= 255 ? encoded : null;
}

/** Validates and normalizes an evidence command tag; returns null for malformed or privileged tags. */
export function validateEvidenceTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const cleaned = plainLine(trimmed).replace(/\s+/g, ' ').trim();
  if (cleaned === '' || cleaned !== trimmed) return null;
  if (!VALID_EVIDENCE_TAG.test(cleaned)) return null;
  if (cleaned.startsWith('seat-log:')) return null;
  if (FORBIDDEN_EVIDENCE_TAGS.has(cleaned)) return null;
  return cleaned;
}

/** UTF-8 safe truncation to at most `maxBytes` bytes. */
export function truncateEvidenceUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

/** True only for OS sandbox/filesystem permission refusals (`EPERM`, `EROFS`, `EACCES`). */
export function isSandboxWriteRefusal(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EROFS' || code === 'EACCES';
}

/**
 * Seat-side fallback invoked by `logLine` ONLY when direct writing to `<dir>/team.log` fails with
 * `EPERM`, `EROFS`, or `EACCES`. Stages a fire-and-forget `<uuid>.log.json` in the seat's own
 * launch-granted `seat-state/<session>/<seat>/outbox-v2/` folder without waiting or fsyncing.
 * Returns true when staged, false when no confined seat outbox can be proved or written.
 */
export function stageConfinedEvidence(
  dir: string,
  command: string,
  what: string,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const tag = validateEvidenceTag(command);
  if (tag === null) return false;
  const pane = env.HERDR_PANE_ID?.trim() ?? '';
  if (pane === '') return false;
  const cleanWhat = truncateEvidenceUtf8(plainLine(what).replace(/\s+/g, ' ').trim(), EVIDENCE_MAX_MESSAGE_BYTES);
  if (cleanWhat === '') return false;

  let match: { session: string; seat: string } | null = null;
  try {
    const state = readStateShared(dir);
    for (const [session, sessionState] of Object.entries(state.sessions)) {
      for (const [seat, seatState] of Object.entries(sessionState.seats)) {
        if (seatState?.pane === pane) {
          if (match !== null) return false; // Ambiguous pane proves nothing.
          match = { session, seat };
        }
      }
    }
  } catch {
    return false;
  }
  if (match === null) return false;
  const { session, seat } = match;
  if (!SEAT_NAME.test(seat)) return false;
  const sessionFolder = encodeSessionFolder(session);
  if (sessionFolder === null) return false;

  let temp: string | null = null;
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    const realDir = realpathSync(dir);
    const seatDir = join(dir, 'seat-state', sessionFolder, seat);
    if (!lstatSync(seatDir).isDirectory()) return false;
    if (realpathSync(seatDir) !== join(realDir, 'seat-state', sessionFolder, seat)) return false;

    const folder = join(seatDir, 'outbox-v2');
    makeOwnFolder(folder, OWN_FOLDER_MODE);
    if (!lstatSync(folder).isDirectory()) return false;
    if (realpathSync(folder) !== join(realDir, 'seat-state', sessionFolder, seat, 'outbox-v2')) return false;

    const id = randomUUID();
    const record: EvidenceOutboxRecord = {
      v: 2,
      id,
      command: 'log',
      tag,
      what: cleanWhat,
      seat,
      session,
      pane,
      at: now.toISOString(),
    };
    let text = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(text, 'utf8') > EVIDENCE_MAX_REQUEST_BYTES) {
      const overhead = Buffer.byteLength(text, 'utf8') - Buffer.byteLength(record.what, 'utf8');
      const budget = Math.max(0, Math.min(EVIDENCE_MAX_MESSAGE_BYTES, EVIDENCE_MAX_REQUEST_BYTES - overhead));
      if (budget === 0) return false;
      record.what = truncateEvidenceUtf8(record.what, budget);
      text = `${JSON.stringify(record)}\n`;
      if (Buffer.byteLength(text, 'utf8') > EVIDENCE_MAX_REQUEST_BYTES) return false;
    }

    temp = join(folder, `.${id}.log.tmp`);
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, join(folder, `${id}.log.json`));
    temp = null;
    return true;
  } catch {
    if (temp !== null) {
      try { unlinkSync(temp); } catch { /* best effort */ }
    }
    return false;
  }
}

type RateBucket = { windowStart: number; count: number; noted: boolean };
const RATE_BUCKETS_MAX = 1_024;
const rateBuckets = new Map<string, RateBucket>();

/** Checks and updates the per-seat 60-second evidence rate cap. Returns:
 *  - `'allow'` when under `EVIDENCE_RATE_LIMIT`,
 *  - `'note-once'` on the first over-cap line in the window (caller logs one rate-limit notice),
 *  - `'drop'` for subsequent over-cap lines in the same window. */
export function checkEvidenceRate(key: string, nowMs: number): 'allow' | 'note-once' | 'drop' {
  const existing = rateBuckets.get(key);
  if (
    existing === undefined
    || nowMs - existing.windowStart >= EVIDENCE_RATE_WINDOW_MS
    || nowMs < existing.windowStart
  ) {
    if (existing === undefined && rateBuckets.size >= RATE_BUCKETS_MAX) {
      const oldest = rateBuckets.keys().next().value;
      if (oldest !== undefined) rateBuckets.delete(oldest);
    }
    rateBuckets.set(key, { windowStart: nowMs, count: 1, noted: false });
    return 'allow';
  }
  if (existing.count < EVIDENCE_RATE_LIMIT) {
    existing.count += 1;
    return 'allow';
  }
  if (!existing.noted) {
    existing.noted = true;
    return 'note-once';
  }
  return 'drop';
}
