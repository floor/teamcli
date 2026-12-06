// Out-of-tokens (parts 1, 2 and 4). The daemon reads each shipped CLI's limit screens and
// the state is "out of tokens", never idle or done. One message goes to the seat's lead.
// The seat is marked unavailable so a send and a review skip it and tell the sender.
// A weekly figure under the warning tells the lead before the wall.
//
// Part 3, the automatic swap onto the team's fallback list, waits for team swap. `tokenSwapHook`
// is the only place that swap will be called. It writes nothing and restarts nothing.
import { readFileSync } from 'node:fs';
import { mkdirSync, writeFileSync } from '../host/guarded-fs.ts';
import { join } from 'node:path';
import { stripSgr } from '../ansi.ts';

/** Shipped CLIs whose panes this reading knows. A CLI with no profile is not guessed. */
const CLIS = ['claude-code', 'codex', 'cursor', 'antigravity', 'grok', 'gemini', 'muse', 'jules', 'vibe'] as const;

// The live tail only. A sentence the pane has scrolled past, including one quoted inside a
// finished turn, sits above this window and is not the screen the seat is on.
const TAIL_LINES = 6;

// A Claude Code pane draws its box between two rules with status rows under it, so six rows from
// the bottom can be all chrome: md3io's Kimi seat showed "issue with the selected model" on the
// seventh row, and tester-glm's limit row sat there too, wrapped (both seen 2026-11-28). For a
// pane whose box can be found, the tail is the box and everything under it, plus the transcript
// row directly above the box: the last non-blank row and, when it is a wrapped row (indented to
// the text column, four spaces or more), the rows above it it continues and the `⎿`/`⏺`/`●`
// row that heads them. A sentence with
// any other row between it and the box — later prose, a completion row, a prompt echo — is not
// the live tail, and a prompt echo (`❯ …`, typed text) never is.
const CLAUDE_WRAP_ROWS = 8;
// The box's rules as the profile's composer reads them: an unbroken run, or one that carries the
// seat's label near its end (`──── Eumaeus ─`, md3io's operator, 2026-11-28).
const BOX_RULE = /^[─━]{8,}(?: [^─━]+ [─━]+)?$/;
const WRAP_ROW = /^\s{4,}\S/;
const HEAD_ROW = /^\s*[⎿⏺●]/;
const ECHO_ROW = /^[❯>](?:\s|$)/;
const COMPLETION_ROW = /^✻ /;

/** The rows a reading of the live tail sees, as one text. */
function liveTail(cli: string, text: string): string {
  const parts = claudeTail(cli, text);
  if (parts === null) return stripSgr(text).split('\n').map((line) => line.trimEnd()).slice(-TAIL_LINES).join('\n');
  return [...parts.turn, ...parts.box].join('\n');
}

/** A Claude Code pane's live tail in its two parts: the transcript row above the box (with its
 *  wrapped rows) and the box with everything under it. Null for any other pane, or one whose
 *  box cannot be found: that pane keeps the six-row tail. */
function claudeTail(cli: string, text: string): { turn: string[]; box: string[] } | null {
  if (cli !== 'claude-code') return null;
  const lines = stripSgr(text).split('\n').map((line) => line.trimEnd());
  const close = lines.findLastIndex((row) => BOX_RULE.test(row));
  const open = close <= 0 ? -1 : lines.slice(0, close).findLastIndex((row) => BOX_RULE.test(row));
  if (open < 0 || close - open > 12) return null;
  let last = open - 1;
  while (last >= 0 && (lines[last] ?? '').trim() === '') last -= 1;
  const turn: string[] = [];
  if (last >= 0 && !ECHO_ROW.test(lines[last] ?? '') && !COMPLETION_ROW.test(lines[last] ?? '')) {
    let at = last;
    while (at > 0 && last - at < CLAUDE_WRAP_ROWS && !HEAD_ROW.test(lines[at] ?? '') && WRAP_ROW.test(lines[at - 1] ?? '')) at -= 1;
    if (at > 0 && WRAP_ROW.test(lines[at] ?? '') && !HEAD_ROW.test(lines[at] ?? '') && HEAD_ROW.test(lines[at - 1] ?? '')) at -= 1;
    turn.push(...lines.slice(at, last + 1));
  }
  return { turn, box: lines.slice(open) };
}

const PHRASES: readonly RegExp[] = [
  /usage limit reached/i,
  /\blimit exhausted\b/i,
  /\brate limit\b/i,
  /weekly quota exhausted/i,
  /weekly limit reached/i,
];
const RATE_CODE = /\b429\b/;

// Not a limit: the CLI's turn failed on the model itself. On the 17 Nov restart every DeepSeek
// seat showed this sentence because the terminal host resumed the bare CLI without the endpoint
// and key its launcher sets; a provider refusing the model id reads the same. It is a launch or
// model fault, never quota: reading it as out of tokens marked the seats unavailable and told
// the lead to wait for a reset that would never fix them. `team up` relaunches a restored
// launcher seat the host restored bare (src/launch/restore-proof.ts restoredBypassesLauncher).
const MODEL_FAULT = /issue with the selected model/i;

/** The live tail of a shipped CLI's pane shows the turn failing on the model (a launch or model
 *  fault, not a limit). */
export function modelFaultTail(cli: string, text: string): boolean {
  if (!(CLIS as readonly string[]).includes(cli)) return false;
  return MODEL_FAULT.test(liveTail(cli, text));
}

// Not a limit either: the endpoint refuses the same request every turn, so the seat returns to its
// prompt and the terminal host calls it done. Only a client error counts: a 408, a 429 or a 5xx can
// pass on its own. The row layout comes from the printed text "API Error: <status>", or "API Error:
// Request rejected (<status>)" as a GLM endpoint's refusal prints (its 429 seen live, 2026-11-24);
// no capture of a failing seat is on file, so anything else between two errors reads as a seat
// that moved on. The error may follow the CLI's own compaction failure on the same row
// ("Prompt is too long · automatic compaction failed: API Error: …", seen 2026-11-28).
// A 429 is never this reading: it is a usage limit, and the out-of-tokens reading below takes
// it (its phrases read the same live tail); a 408 can pass on its own.
const API_ERROR_ROWS = 40;
const API_ERROR_ROW = /^\s*(?:[⎿⏺●]\s*)?(?:Prompt is too long · automatic compaction failed: )?API Error: (?:Request rejected \()?(4\d\d)\b/;
const API_ERROR_PASSES = new Set(['408', '429']);
const EMPTY_BOX_ROW = /^\s*[│|]?\s*[❯>]\s*[│|]?\s*$/;
const PROMPT_ROW = /^\s*[❯>](?:\s|$)/;
const ANSWER_ROW = /^\s*[⏺●]/;
const NEUTRAL_ROW = /^\s*(?:$|[─━]{3,}\s*$|[✢✳✶✻✼✽])/;

/** Two distinct wake echoes bracket two fresh refusals. An ordinary 429 stays eligible for the
 * provider's own retry, just like a timeout, without those wake boundaries. */
export function repeatedApiErrorTail(cli: string, text: string, wakesOnly = false): string | null {
  if (cli !== 'claude-code') return null;
  const rows = stripSgr(text).split('\n').map((line) => line.trimEnd()).slice(-API_ERROR_ROWS);
  const box = rows.findLastIndex((row) => EMPTY_BOX_ROW.test(row));
  let newest: string | null = null;
  let wake: string | null = null;
  let earlier = false;
  for (let index = box - 1; index >= 0; index -= 1) {
    const row = rows[index] ?? '';
    if (NEUTRAL_ROW.test(row)) continue;
    const status = API_ERROR_ROW.exec(row)?.[1];
    if (status !== undefined) {
      if (API_ERROR_PASSES.has(status) && !(wakesOnly && status === '429')) return null;
      if (newest !== null) {
        if (!wakesOnly) return status === newest ? status : null;
        if (status !== newest || wake === null || earlier) return null;
        earlier = true;
        continue;
      }
      newest = status;
      continue;
    }
    if (ANSWER_ROW.test(row)) return null;
    // Under the newest error only its own wrapped, indented rows may stand; a prompt there is a
    // turn that has not answered yet. Between the two errors, the prompt that started the turn.
    if (PROMPT_ROW.test(row)) {
      if (newest === null) return null;
      if (!wakesOnly) continue;
      const stamp = /\[w:([0-9a-f]{4})\]\s*$/.exec(row)?.[1];
      if (stamp === undefined) return null;
      if (earlier) return stamp === wake ? null : newest;
      if (wake !== null) return null;
      wake = stamp;
    } else if (!/^\s/.test(row)) return null;
  }
  return null;
}

/** Weekly quota left, in percent, under which the lead is warned. The file does not set another. */
export const TOKEN_WARN_PERCENT = 20;

/** What a refused send or review tells the sender. Nothing was written. */
export const TOKEN_SKIP = 'out of tokens and not taking a send or a review; nothing was sent';

export type HeldWork = 'task' | 'review';

/** `reset` is the reset the screen prints and `since` when a pass first read it there; `past` says
 *  that reset is past and unproven (src/quota/limit-reset.ts): the mark no longer stops a send. */
export type TokenMark = { vendor: string; held: HeldWork; at: number; reset?: string; since?: number; past?: true };

export type TokenSwap = { kind: 'waiting'; why: string };

const FILE = 'out-of-tokens.json';

/** The live tail of a shipped CLI's pane is one of its out-of-tokens screens. */
export function outOfTokensTail(cli: string, text: string): boolean {
  if (!(CLIS as readonly string[]).includes(cli)) return false;
  const tail = liveTail(cli, text);
  if (PHRASES.some((phrase) => phrase.test(tail))) return true;
  // Claude's bare HTTP rejection can clear on its own. A captured quota sentence or two
  // distinct failed wakes proves the wall, while the code alone no longer does.
  return RATE_CODE.test(tail) && (cli !== 'claude-code' || !tail.split('\n').some((row) => API_ERROR_ROW.exec(row)?.[1] === '429'));
}

/** The reset a limit sentence prints, without its preposition: `until 2026-11-08 16:33` and
 *  `resets at 3pm` both yield the time. A GLM refusal brackets the sentence
 *  (`[… Your limit will reset at 2026-11-29 16:33:28][<request id>]`): the time ends at the
 *  bracket, and no zone is assumed. Null when the sentence names none. */
const LIMIT_RESET = /(?:resets?|resetting|try again|until)\s+(?:at\s+)?(.+?)\s*(?:\].*)?$/i;

export function outOfTokensReset(text: string, cli = ''): string | null {
  // A Claude Code pane is read on the same live tail the limit was found on; every other pane
  // on its last six non-blank lines, as before.
  const parts = claudeTail(cli, text);
  const rows = (parts === null ? stripSgr(text).split('\n') : [...parts.turn, ...parts.box]).map((line) => line.trim()).filter((line) => line !== '');
  // The transcript row above the box is read whole, its wrapped rows joined: a reset the pane
  // wrapped off the limit's row is still that row's reset.
  const joined = parts === null || parts.turn.length < 2 ? [] : [parts.turn.map((line) => line.trim()).join(' ')];
  const lines = parts === null ? rows.slice(-TAIL_LINES) : [...joined, ...rows];
  for (const line of lines) {
    if (!RATE_CODE.test(line) && !PHRASES.some((phrase) => phrase.test(line))) continue;
    const value = LIMIT_RESET.exec(line)?.[1]?.trim().replace(/^at\s+/i, '');
    if (value) return value;
  }
  return null;
}

/** The status word for that screen, or null for every other reading. Never idle, never done. */
export function outOfTokensState(screen: { kind: string; reason?: string }): string | null {
  if (screen.kind === 'rate limit' && screen.reason === 'out of tokens') return 'out of tokens';
  return null;
}

/** A reviewer was holding a review. Every other seat was holding a task. */
export function heldWork(role: string | undefined): HeldWork {
  return role === 'reviewer' ? 'review' : 'task';
}

/** The one line to the seat's lead: the seat, the vendor, and what it was holding. */
export function tokenLeadLine(seat: string, vendor: string, held: HeldWork): string {
  const maker = vendor === '' ? 'its vendor' : vendor;
  return `${seat} (${maker}) is out of tokens, holding a ${held}`;
}

/** True when the weekly figure has dropped below the warning. Exactly the threshold is not below it. */
export function weeklyBelowWarning(left: number): boolean {
  return left < TOKEN_WARN_PERCENT;
}

/** The early-warning line. `left` is the weekly percent still remaining. */
export function tokenWarnLine(account: string, left: number): string {
  return `${account} weekly quota is ${left}% left, below the ${TOKEN_WARN_PERCENT}% warning`;
}

/**
 * Part 3. The automatic swap waits for team swap. Callers invoke this when a seat is out of
 * tokens and then do not swap, restart, or re-send.
 */
export function tokenSwapHook(_input: { seat: string; vendor: string; held: HeldWork }): TokenSwap {
  return { kind: 'waiting', why: 'the automatic swap waits for team swap' };
}

function marksPath(agentsDir: string): string {
  return join(agentsDir, FILE);
}

function marksOf(agentsDir: string): Record<string, TokenMark> {
  try {
    const parsed = JSON.parse(readFileSync(marksPath(agentsDir), 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const marks: Record<string, TokenMark> = {};
    for (const [seat, value] of Object.entries(parsed)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
      const mark = value as { vendor?: unknown; held?: unknown; at?: unknown };
      if (typeof mark.vendor !== 'string' || (mark.held !== 'task' && mark.held !== 'review') || typeof mark.at !== 'number') continue;
      const more = value as { reset?: unknown; since?: unknown; past?: unknown };
      marks[seat] = {
        vendor: mark.vendor,
        held: mark.held,
        at: mark.at,
        ...(typeof more.reset === 'string' ? { reset: more.reset } : {}),
        ...(typeof more.since === 'number' && Number.isFinite(more.since) ? { since: more.since } : {}),
        ...(more.past === true ? { past: true as const } : {}),
      };
    }
    return marks;
  } catch {
    return {};
  }
}

function writeMarks(agentsDir: string, marks: Record<string, TokenMark>): void {
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(marksPath(agentsDir), `${JSON.stringify(marks)}\n`);
}

/** Record the seat unavailable, or clear it once the screen has left the state. */
export function recordTokenMark(agentsDir: string, seat: string, mark: TokenMark | null): void {
  const marks = marksOf(agentsDir);
  if (mark === null) {
    if (marks[seat] === undefined) return;
    delete marks[seat];
  } else {
    // The same reset keeps the instant it was first read: a clock with no date is counted from it.
    const prior = marks[seat];
    const since = mark.reset === undefined ? undefined
      : prior?.reset === mark.reset && prior.since !== undefined ? prior.since : mark.at;
    marks[seat] = { ...mark, ...(since === undefined ? {} : { since }) };
  }
  writeMarks(agentsDir, marks);
}

/** The sender's sentence when the seat is marked unavailable, or null when it is not. */
export function tokenUnavailable(agentsDir: string, seat: string): string | null {
  const mark = marksOf(agentsDir)[seat];
  return mark === undefined || mark.past === true ? null : TOKEN_SKIP;
}

/** The reset a standing mark names, and when a pass first read it, or null. */
export function tokenMarkSeen(agentsDir: string, seat: string): { reset: string; since: number } | null {
  const mark = marksOf(agentsDir)[seat];
  return mark?.reset === undefined || mark.since === undefined ? null : { reset: mark.reset, since: mark.since };
}
