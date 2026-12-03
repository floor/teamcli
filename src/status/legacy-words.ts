// Deprecated: the words `team status --json` (`rows[].state`, `rows[].seen`), `team seats --json`
// and `team seat --json` (`status`) carried before STATE became a closed set. They stay in the
// documents for one build, so a reader and a writer of different builds still agree; nothing here
// is printed in a table and no decision reads it. `seat_condition` (`seat-condition.ts`) replaces
// them.
import { herdrUnreliable } from '../profiles/index.ts';
import { outOfTokensState } from '../quota/token-fallback.ts';
import { ownBoxText, ownBoxWords } from '../watch/own-box.ts';
import { readScreen, screenWord, type Screen } from '../watch/screen.ts';

/** `state` is the old table's word; `stored` the word the old document carried in its place, where
 *  the two differed; `seen` the old flag, on a quiet seat read by herdr's word. */
export type LegacyWords = { state: string; stored?: string; seen?: boolean };

export const LEGACY_RESTORED: LegacyWords = { state: 'restored, not launched by team' };
export const LEGACY_WRONG_NAME: LegacyWords = { state: 'wrong name' };

const DONE_WORDS = 'finished, not yet seen';

function quotaOutText(screen: Screen): string | null {
  if (screen.kind !== 'rate limit') return null;
  if (screen.reset === null) return 'blocked: quota, no reset time named';
  return `blocked: quota, resets ${screen.reset.kind} ${screen.reset.value}`;
}

const shownWord = (word: string, fromScreen: boolean): string => (word === 'done' && !fromScreen ? DONE_WORDS : word);

/** A declared live seat's old words. */
export function legacyLive(input: {
  cli: string;
  name: string;
  status: string;
  screenText: string | undefined;
  parked: boolean;
  /** A draft past the unsent limit while a message waits. */
  blockedUnsent: boolean;
}): LegacyWords {
  const screen = readScreen(input.cli, input.screenText);
  const theirWord = herdrUnreliable(input.cli);
  const switchReason = screen.kind === 'rate limit' ? screen.reason : undefined;
  const herdrQuietNow = input.status === 'idle' || input.status === 'done';
  const failing = screen.kind === 'provider error' && screen.reason === 'repeated-api-error' && herdrQuietNow ? screen.status : undefined;
  const modelFault = screen.kind === 'provider error' && screen.reason === 'model' && herdrQuietNow;
  const word = switchReason !== undefined || failing !== undefined || modelFault ? 'blocked' : theirWord ? screenWord(screen) : input.status;
  const quiet = word === 'idle' || word === 'done';
  const ownBox = quiet && screen.kind === 'unsent' ? ownBoxText(input.cli, input.name, input.screenText) : null;
  const unsent = quiet && screen.kind === 'unsent' && ownBox === null;
  const quotaOut = quiet && switchReason === undefined ? quotaOutText(screen) : null;
  const reset = screen.kind === 'rate limit' && screen.reset !== null ? `, resets ${screen.reset.kind} ${screen.reset.value}` : '';
  const mark = failing !== undefined ? ` (API Error ${failing} on repeated turns)`
    : modelFault ? ' (model error)'
      : ownBox !== null ? ` (${ownBoxWords(ownBox.kind)}; the watch clears it)`
        : unsent ? ' (unsent text)'
          : quiet && screen.kind === 'unknown' ? ' (screen not recognised)'
            : switchReason !== undefined && switchReason !== 'out of tokens' ? ` (${switchReason}${reset})` : '';
  const tail = input.parked ? ', parked' : '';
  if (input.blockedUnsent) return { state: `blocked: unsent input${tail}` };
  const tokens = outOfTokensState(screen);
  if (tokens !== null || quotaOut !== null) return { state: `${tokens ?? quotaOut}${tail}` };
  const state = `${shownWord(word, theirWord)}${mark}${tail}`;
  const raw = `${word}${mark}${tail}`;
  return { state, ...(raw === state ? {} : { stored: raw }), ...(!theirWord && quiet ? { seen: word === 'idle' } : {}) };
}

/** A temporary seat's old words. */
export function legacyTemporary(cli: string, status: string, screenText: string | undefined): LegacyWords {
  const screen = readScreen(cli, screenText);
  const theirWord = herdrUnreliable(cli);
  const word = theirWord ? screenWord(screen) : status;
  const quiet = word === 'idle' || word === 'done';
  const unread = quiet && screen.kind === 'unknown' ? ' (screen not recognised)' : '';
  const wall = outOfTokensState(screen) ?? (quiet ? quotaOutText(screen) : null);
  if (wall !== null) return { state: `${wall}, temporary` };
  const state = `${shownWord(word, theirWord)}${unread}, temporary`;
  const raw = `${word}${unread}, temporary`;
  return { state, ...(raw === state ? {} : { stored: raw }), ...(!theirWord && quiet ? { seen: word === 'idle' } : {}) };
}

/** The old words of a row with none of its own: its closed-set word folded back. */
export function legacyOf(row: { state: string; stored?: string; legacy?: LegacyWords }): LegacyWords {
  if (row.legacy !== undefined) return row.legacy;
  if (row.state === 'exited' || row.state === 'not running') return { state: 'missing' };
  if (row.state === 'unknown') return LEGACY_RESTORED;
  const state = row.state.replace(/^blocked: (?=waiting for owner|trust sent|question sent)/, '');
  return { state, ...(row.stored === undefined ? {} : { stored: row.stored }) };
}

/** The word the old document carried: a seat whose wakes a pause holds said so, where the
 *  document carried the table's own word. */
export function legacyDocumentWord(row: { state: string; stored?: string; legacy?: LegacyWords; paused?: true }): string {
  const words = legacyOf(row);
  return words.stored ?? `${words.state}${row.paused === true ? ', paused — wakes held' : ''}`;
}
