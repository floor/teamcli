// Held-work summary and redaction helpers for quota/usage-block alarms.
// Reads existing on-disk records (leases, state temporary task/worktrees, open work.claimed events,
// and verified unread drops) without creating any second notifier or leaking secrets, account
// names, or private paths.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripSgr } from '../ansi.ts';
import type { TeamFile } from '../file/types.ts';
import { plainLine } from '../launch/plain.ts';
import { listUnread } from '../mcp/inbox.ts';
import { seatListingDirs, seatMailDirIn } from '../queue/mail-tree.ts';
import { readRecord, verifyRecord } from '../send/record.ts';
import { isSystemNotice } from '../send/system-notice.ts';
import { readStateShared } from '../state.ts';
import { messageKeyState } from '../store/keys.ts';

export type SeatHeldMergeQueue = {
  count: number;
  tips: string[];
  source: 'unread-merge-drops';
};

export type SeatHeldSummary = {
  task: string | null;
  unread: number;
  mergeQueue: SeatHeldMergeQueue | null;
  /** Account home directory used for path redaction; never emitted in alarm text. */
  home?: string;
};

const SECRET_PATTERNS =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g;
const KV_SECRET_PATTERNS =
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*[^\s,;]+/gi;
const TILDE_AND_DOT_PATHS =
  /(?:~\/[^\s,;'"()]+|\.(?:config|agents|gemini|claude|codex|cursor)\/[^\s,;'"()]+)/g;
const ABS_MULTI_SEGMENT_PATH =
  /(?:^|(?<=[\s(='"]))\/[^\s,;'"()]+\/[^\s,;'"()]+/g;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Strips styling, secrets, paths under the account home (and other private paths), and
 *  (when different from vendor) private account names so quota/usage alarms never leak
 *  sensitive local identifiers. */
export function sanitizeAlarmText(
  raw: string,
  options?: { account?: string | null; vendor?: string | null; home?: string | null },
): string {
  let out = plainLine(stripSgr(raw)).replace(/\s+/g, ' ').trim();
  out = out.replace(SECRET_PATTERNS, '[redacted]');
  out = out.replace(KV_SECRET_PATTERNS, '[redacted]');
  const homes = new Set<string>();
  const optHome = options?.home?.trim().replace(/\/+$/, '') ?? '';
  if (optHome !== '') homes.add(optHome);
  const osHome = homedir().trim().replace(/\/+$/, '');
  if (osHome !== '') homes.add(osHome);
  for (const h of homes) {
    const homePattern = new RegExp(`${escapeRegex(h)}(?:/[^\\s,;'"()]*)?`, 'g');
    out = out.replace(homePattern, '[path]');
  }
  out = out.replace(TILDE_AND_DOT_PATHS, '[path]');
  out = out.replace(ABS_MULTI_SEGMENT_PATH, '[path]');
  const account = options?.account?.trim() ?? '';
  const vendor = options?.vendor?.trim() ?? '';
  if (account !== '' && account.toLowerCase() !== vendor.toLowerCase()) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(account)}(?![A-Za-z0-9_-])`, 'gi');
    out = out.replace(pattern, '[account]');
  }
  return out;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Formats the held-work clause appended to quota/usage-block alarms. */
export function formatHeldSummary(
  held: SeatHeldSummary,
  options?: { account?: string | null; vendor?: string | null; home?: string | null },
): string {
  const redactOpts = { ...options, home: options?.home ?? held.home };
  const parts: string[] = [];
  if (held.task !== null && held.task.trim() !== '') {
    const cleanTask = truncate(sanitizeAlarmText(held.task, redactOpts), 80);
    if (cleanTask !== '') parts.push(`task "${cleanTask}"`);
  }
  parts.push(`${String(held.unread)} unread`);
  if (held.mergeQueue !== null) {
    const n = held.mergeQueue.count;
    const noun = n === 1 ? 'merge' : 'merges';
    const cleanTips = held.mergeQueue.tips
      .map((tip) => sanitizeAlarmText(tip, redactOpts))
      .filter((tip) => tip !== '' && !tip.includes('[path]') && !tip.includes('[redacted]'))
      .slice(0, 3);
    const tipSuffix = cleanTips.length > 0 ? `; tips: ${cleanTips.join(', ')}` : '';
    parts.push(`${String(n)} queued ${noun} (from unread Work-Kind: merge drops${tipSuffix})`);
  }
  return `holding: ${parts.join(', ')}`;
}

const SENDER_HEADER_LINE = /^(?:Message from |From:|Sender:|\[from )/i;
const WORK_KIND_MERGE = /^Work-Kind:\s*merge\b/i;
const TIP_SHA = /\btip\s+([0-9a-f]{7,12})\b/i;
const HEX_SHA = /(?<![0-9a-f-])([0-9a-f]{7,12})(?![0-9a-f-])/g;
const BRANCH_REF = /\b((?:fix|feat|chore|merge|int)\/[A-Za-z0-9._-]+)\b/;

function isMergeBrief(body: string): boolean {
  const lines = body.replace(/\r\n/g, '\n').split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0) return false;
  if (WORK_KIND_MERGE.test(lines[0]!)) return true;
  if (lines.length >= 2 && SENDER_HEADER_LINE.test(lines[0]!) && WORK_KIND_MERGE.test(lines[1]!)) return true;
  return false;
}

function extractMergeTip(body: string, home?: string): string | null {
  const clean = sanitizeAlarmText(body, { home });
  const explicit = TIP_SHA.exec(clean);
  if (explicit?.[1] !== undefined) return explicit[1];
  for (const match of clean.matchAll(HEX_SHA)) {
    const token = match[1];
    if (token !== undefined && /[0-9]/.test(token) && /[a-f]/.test(token)) return token;
  }
  const branch = BRANCH_REF.exec(clean);
  if (branch?.[1] !== undefined) return branch[1];
  return null;
}

function currentTaskOnDisk(dir: string, session: string, seat: string, now: number): string | null {
  // 1. Live lease in `.agents/leases/*.json`.
  const leasesDir = join(dir, 'leases');
  if (existsSync(leasesDir)) {
    try {
      for (const entry of readdirSync(leasesDir).sort()) {
        if (!entry.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(leasesDir, entry), 'utf8')) as {
            seat?: unknown;
            task?: unknown;
            id?: unknown;
            until?: unknown;
          };
          if (parsed.seat !== seat) continue;
          const untilMs = typeof parsed.until === 'string' ? Date.parse(parsed.until) : Number.POSITIVE_INFINITY;
          if (Number.isNaN(untilMs) || untilMs <= now) continue;
          if (typeof parsed.task === 'string' && parsed.task.trim() !== '') return parsed.task.trim();
          if (typeof parsed.id === 'string' && parsed.id.trim() !== '') return parsed.id.trim();
          return 'a live lease';
        } catch {
          // Ignore malformed lease files.
        }
      }
    } catch {
      // Ignore unreadable lease directory.
    }
  }

  // 2. Temporary task or assigned worktree name (never filesystem path).
  try {
    const state = readStateShared(dir);
    const sessionState = state.sessions[session];
    const tempTask = sessionState?.seats?.[seat]?.temporary?.task;
    if (typeof tempTask === 'string' && tempTask.trim() !== '') return tempTask.trim();
    for (const [taskName, wt] of Object.entries(sessionState?.worktrees ?? {})) {
      if (wt.seat === seat && taskName.trim() !== '') return taskName.trim();
    }
  } catch {
    // Ignore unreadable state.
  }

  // 3. Most recent open `work.claimed` event in `.agents/events.jsonl`.
  const eventsPath = join(dir, 'events.jsonl');
  if (existsSync(eventsPath)) {
    try {
      const open = new Map<string, string>();
      const lines = readFileSync(eventsPath, 'utf8').split('\n');
      for (const raw of lines) {
        if (raw.trim() === '') continue;
        try {
          const event = JSON.parse(raw) as { kind?: unknown; seat?: unknown; subject?: unknown; task?: unknown; id?: unknown };
          if (event.seat !== seat) continue;
          const key = typeof event.task === 'string' ? event.task : typeof event.subject === 'string' ? event.subject : typeof event.id === 'string' ? event.id : '';
          if (key === '') continue;
          if (event.kind === 'work.claimed') open.set(key, key);
          else if (event.kind === 'work.done' || event.kind === 'work.released') open.delete(key);
        } catch {
          // Ignore malformed lines.
        }
      }
      const last = [...open.values()].at(-1);
      if (last !== undefined) return last;
    } catch {
      // Ignore unreadable events file.
    }
  }

  return null;
}

/** Reads what a seat currently holds: its current task line, verified unread drop count, and
 *  (for an operator seat) the count and first tips from unread `Work-Kind: merge` drops. */
export function readSeatHeldSummary(input: {
  dir: string;
  root: string;
  home: string;
  team: Pick<TeamFile, 'project' | 'orchestrator' | 'operator' | 'seats'>;
  session: string;
  seat: string;
  now: number;
}): SeatHeldSummary {
  const { dir, root, home, team, session, seat, now } = input;
  const declared = team.seats.find((one) => one.name === seat);
  const isOperator = seat === team.operator || declared?.role === 'operator';
  const rawTask = currentTaskOnDisk(dir, session, seat, now);
  const task = rawTask === null ? null : sanitizeAlarmText(rawTask, {
    account: declared?.account,
    vendor: declared?.vendor,
    home,
  }) || null;

  let unread = 0;
  let mergeCount = 0;
  const tips: string[] = [];

  try {
    const dropDir = seatMailDirIn(dir, session, seat);
    const listed = listUnread(
      dropDir,
      { root, session, to: seat, ...(team.orchestrator !== '' ? { lead: team.orchestrator } : {}) },
      home,
      undefined,
      undefined,
      { queue: 'skip' },
    );
    const key = messageKeyState(home);
    if (listed.length > 0 && key.kind === 'key') {
      const folders = seatListingDirs(dropDir);
      for (const msg of listed) {
        if (msg.legacy === true) continue;
        let verified = null;
        for (const folder of folders) {
          const read = readRecord(join(folder, msg.id), msg.id);
          if (read.ok && read.record !== null && verifyRecord(read.record, key.key)) {
            verified = read.record.payload;
            break;
          }
        }
        if (verified === null) continue;
        if (verified.to !== seat) continue;
        if (verified.from === seat) continue;
        if (isSystemNotice(verified)) continue;
        if (/\bbroadcast\b/i.test(verified.rule)) continue;
        unread += 1;
        if (isOperator && isMergeBrief(verified.body)) {
          mergeCount += 1;
          if (tips.length < 3) {
            const tip = extractMergeTip(verified.body, home);
            if (tip !== null && !tips.includes(tip)) tips.push(tip);
          }
        }
      }
    }
  } catch {
    // Best-effort read of unread drops; task still reports if available.
  }

  return {
    task,
    unread,
    mergeQueue: isOperator ? { count: mergeCount, tips, source: 'unread-merge-drops' } : null,
    home,
  };
}
