// The out-of-tokens mark beside the team. Send and the watch read it; they do
// not detect screens themselves. Absent file, absent seat, or a mark that is not that shape is
// none. Tests inject the observation and do not need this file.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readScreen } from '../watch/screen.ts';

const FILE = 'out-of-tokens.json';

/** A seat marked out of tokens. `at` is when the watch wrote the mark (ms since the epoch), when
 *  the mark records it; an injected observation carries none. */
export type TokenMarkRead = { reason: 'out of tokens'; at?: number };

export function tokenMark(dir: string, seat: string): TokenMarkRead | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, FILE), 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const mark = (parsed as Record<string, unknown>)[seat];
    if (mark === null || typeof mark !== 'object' || Array.isArray(mark)) return undefined;
    // A mark whose reset is past, unproven, stops nothing (src/quota/limit-reset.ts).
    if ((mark as { past?: unknown }).past === true) return undefined;
    const held = (mark as { held?: unknown }).held;
    if (held !== 'task' && held !== 'review') return undefined;
    const at = (mark as { at?: unknown }).at;
    return typeof at === 'number' && Number.isFinite(at) ? { reason: 'out of tokens', at } : { reason: 'out of tokens' };
  } catch {
    return undefined;
  }
}

/**
 * The mark, unless a reading of the seat's own screen taken after it is clear. The watch clears a
 * mark only on its next pass, on the same evidence: a readable screen that is not a rate-limit
 * screen. A send that has just read such a screen does not wait for that pass. A mark with no time,
 * an unreadable screen, or a reading not later than the mark leaves the mark standing. `at` is when
 * the reading was taken, before the read, so a mark written during it is never outranked.
 */
export function markAfterReading(
  mark: TokenMarkRead | undefined,
  cli: string,
  reading: { text: string | null | undefined; at: number },
): TokenMarkRead | undefined {
  if (mark?.at === undefined) return mark;
  if (typeof reading.text !== 'string' || reading.text.trim() === '') return mark;
  if (reading.at <= mark.at) return mark;
  return readScreen(cli, reading.text).kind === 'rate limit' ? mark : undefined;
}
